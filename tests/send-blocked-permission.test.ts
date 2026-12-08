import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  BLOCKED_BY_PERMISSION_ERROR,
  buildDemoFixture,
  createDeskServer,
  createSqliteEventStore,
  hashPermissionPromptFingerprint,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  normalizePermissionPromptFingerprint,
  type DeskServerHandle,
} from "@desk-v2/server";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupCallbacks.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") resolve(addr.port);
      else reject(new Error("failed to bind ephemeral port"));
    });
  });
}

async function startLocalTestServer(opts: {
  herdrBin?: string;
  fixture?: ReturnType<typeof buildDemoFixture>;
  stateDir: string;
}) {
  const store = createSqliteEventStore(":memory:");
  const cfg = await Effect.runPromise(
    loadConfig({
      port: 0,
      stateDir: opts.stateDir,
      deskV1StateDir: opts.stateDir,
      seatsDir: opts.stateDir,
      scratchDir: opts.stateDir,
    })
  );
  const herdr = makeHerdrAdapter({
    deskV1StateDir: opts.stateDir,
    seatsDir: opts.stateDir,
    scratchDir: opts.stateDir,
    userName: "Alice",
    store,
    herdrBin: opts.herdrBin,
    permissionPostSendWaitMs: 0,
    fixture: opts.fixture,
  });
  const askJake = makeAskJakeAdapter({
    deskV1StateDir: opts.stateDir,
    store,
    fixtureDecisions: opts.fixture?.decisions ?? [],
  });
  const rollover = makeRolloverAdapter({ seatsDir: opts.stateDir, store, fixtureMode: true });

  let srvRef: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    getSnapshot: () => srvRef!.getSnapshot(),
    herdr,
    askJake,
  });

  const pre = http.createServer();
  const port = await listenServer(pre);
  await new Promise<void>((r) => pre.close(() => r()));

  const guard = makeSecurityGuard({ localPort: port, devOrigins: [], tailnet: cfg.tailnet });
  const srv = createDeskServer(
    { cfg: { ...cfg, port }, guard, store, herdr, askJake, rollover, voice },
    { portKind: "local", pollMs: 0 }
  );
  srvRef = srv;
  await srv.refreshSnapshot();

  await new Promise<void>((resolve, reject) => {
    srv.server.once("error", reject);
    srv.server.listen(port, "127.0.0.1", () => resolve());
  });

  cleanupCallbacks.push(async () => {
    await srv.close();
    store.close();
  });

  return {
    base: `http://127.0.0.1:${port}`,
    store,
    srv,
  };
}

describe("Feed sendPrompt blocked-by-permission handling (HTTP 409)", () => {
  it("pre-checks pending permission panes with HTTP 409 without invoking herdr agent prompt, while active idle panes succeed 200", async () => {
    const tmp = makeTempDir("desk-v2-send-409-");
    const logFile = path.join(tmp, "prompt-calls.log");
    const fakeHerdr = path.join(tmp, "fake-herdr");

    fs.writeFileSync(
      fakeHerdr,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "api" && args[1] === "snapshot") {
  console.log(JSON.stringify({
    result: {
      snapshot: {
        workspaces: [
          { workspace_id: "w2D", number: 1, label: "ATHENA", focused: true, tab_count: 1 },
          { workspace_id: "w3A", number: 2, label: "DESK V2", focused: false, tab_count: 1 }
        ],
        tabs: [
          { workspace_id: "w2D", tab_id: "w2D:t1" },
          { workspace_id: "w3A", tab_id: "w3A:t1" }
        ],
        panes: [
          { pane_id: "w2D:p9B", workspace_id: "w2D", tab_id: "w2D:t1", agent: "agy", agent_status: "blocked", title: "COORDINATOR · blocked", focused: true, cwd: ${JSON.stringify(tmp)} },
          { pane_id: "w3A:p3", workspace_id: "w3A", tab_id: "w3A:t1", agent: "agy", agent_status: "idle", title: "COORDINATOR · idle", focused: false, cwd: ${JSON.stringify(tmp)} }
        ],
        agents: [
          { pane_id: "w2D:p9B", agent: "agy", agent_status: "blocked", tokens: { role: "coordinator" } },
          { pane_id: "w3A:p3", agent: "agy", agent_status: "idle", tokens: { role: "coordinator" } }
        ]
      }
    }
  }));
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "read") {
  console.log("Allow command?\\n> 1. Allow once\\n  2. Allow for this conversation\\n  3. Deny");
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "prompt") {
  fs.appendFileSync(${JSON.stringify(logFile)}, args[2] + "\\n");
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o700 }
    );
    fs.chmodSync(fakeHerdr, 0o700);

    const { base, store } = await startLocalTestServer({ herdrBin: fakeHerdr, stateDir: tmp });

    // 1) Sending to blocked pane w2D:p9B returns HTTP 409 and does NOT invoke herdr agent prompt
    const blockedRes = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ paneId: "w2D:p9B", text: "Can you check this?", requestId: "req-blocked-1" }),
    });
    expect(blockedRes.status).toBe(409);
    const blockedJson = (await blockedRes.json()) as {
      delivered: boolean;
      paneId: string;
      refused?: boolean;
      blockedByPermission?: boolean;
      reason?: string;
      error?: string;
    };
    expect(blockedJson.delivered).toBe(false);
    expect(blockedJson.paneId).toBe("w2D:p9B");
    expect(blockedJson.refused).toBe(true);
    expect(blockedJson.blockedByPermission).toBe(true);
    expect(blockedJson.reason).toBe("blocked_by_permission");
    expect(blockedJson.error).toBe(BLOCKED_BY_PERMISSION_ERROR);
    expect(fs.existsSync(logFile)).toBe(false);
    expect(store.getDedupe("send", "req-blocked-1")).toBeNull();

    // Event log includes reason and error for debugging
    const recent = store.recentEvents(5);
    const sendEvt = recent.find((e) => e.kind === "send");
    expect(sendEvt).toBeTruthy();
    expect(JSON.parse(sendEvt!.payloadJson)).toMatchObject({
      paneId: "w2D:p9B",
      delivered: false,
      reason: "blocked_by_permission",
      error: BLOCKED_BY_PERMISSION_ERROR,
    });

    // 2) Sending to active idle pane w3A:p3 succeeds with HTTP 200 and invokes herdr agent prompt once
    const okRes = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ paneId: "w3A:p3", text: "Ship it", requestId: "req-ok-1" }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ delivered: true, paneId: "w3A:p3" });
    expect(fs.readFileSync(logFile, "utf8").trim()).toBe("w3A:p3");
  });

  it("maps agent_blocked stderr fallback to HTTP 409, clears after permission approval, and maps stderr/timeout to 500/504", async () => {
    const tmp = makeTempDir("desk-v2-send-fallback-");
    const modeFile = path.join(tmp, "prompt-mode.txt");
    const callCountFile = path.join(tmp, "prompt-count.txt");
    const fakeHerdr = path.join(tmp, "fake-herdr");

    fs.writeFileSync(modeFile, "agent_blocked");
    fs.writeFileSync(
      fakeHerdr,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "api" && args[1] === "snapshot") {
  console.log(JSON.stringify({
    result: {
      snapshot: {
        workspaces: [{ workspace_id: "w2D", number: 1, label: "ATHENA", focused: true, tab_count: 1 }],
        tabs: [{ workspace_id: "w2D", tab_id: "w2D:t1" }],
        panes: [{ pane_id: "w2D:p9B", workspace_id: "w2D", tab_id: "w2D:t1", agent: "agy", agent_status: "working", title: "COORDINATOR · working", focused: true, cwd: ${JSON.stringify(tmp)} }],
        agents: [{ pane_id: "w2D:p9B", agent: "agy", agent_status: "working", tokens: { role: "coordinator" } }]
      }
    }
  }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "list") {
  console.log(JSON.stringify([{ pane_id: "w2D:p9B", agent: "agy", status: "blocked", tokens: { role: "coordinator" } }]));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "get") {
  console.log(JSON.stringify({ result: { agent: { pane_id: args[2], agent: "agy", agent_status: "working" } } }));
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "read") {
  const clearedFile = ${JSON.stringify(path.join(tmp, "perm-cleared.txt"))};
  if (fs.existsSync(clearedFile)) {
    console.log("Running approved command...");
  } else {
    console.log("Allow command?\\n> 1. Allow once\\n  2. Allow for this conversation\\n  3. Deny");
  }
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "send-keys") {
  fs.writeFileSync(${JSON.stringify(path.join(tmp, "perm-cleared.txt"))}, "1");
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "prompt") {
  const prev = fs.existsSync(${JSON.stringify(callCountFile)}) ? Number(fs.readFileSync(${JSON.stringify(callCountFile)}, "utf8")) : 0;
  fs.writeFileSync(${JSON.stringify(callCountFile)}, String(prev + 1));
  const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
  if (mode === "agent_blocked") {
    console.error("error: agent_blocked: pane w2D:p9B is waiting for permission");
    process.exit(1);
  }
  if (mode === "timeout") {
    console.error("error: timeout waiting for agent");
    process.exit(1);
  }
  if (mode === "socket_error") {
    console.error("herdr ipc socket disconnected");
    process.exit(1);
  }
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o700 }
    );
    fs.chmodSync(fakeHerdr, 0o700);

    const { base, store } = await startLocalTestServer({ herdrBin: fakeHerdr, stateDir: tmp });

    // 1) Pane blocked between snapshots -> herdr returns agent_blocked -> mapped to HTTP 409
    const r1 = await fetch(`${base}/api/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ paneId: "w2D:p9B", text: "Hello ATHENA", requestId: "req-race-1" }),
    });
    expect(r1.status).toBe(409);
    const j1 = (await r1.json()) as { blockedByPermission?: boolean; reason?: string; error?: string };
    expect(j1.blockedByPermission).toBe(true);
    expect(j1.reason).toBe("blocked_by_permission");
    expect(j1.error).toBe(BLOCKED_BY_PERMISSION_ERROR);
    expect(fs.readFileSync(callCountFile, "utf8")).toBe("1");

    // 2) Immediate second attempt is pre-checked without hitting herdr agent prompt again
    const r2 = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ paneId: "w2D:p9B", text: "Hello again", requestId: "req-race-2" }),
    });
    expect(r2.status).toBe(409);
    expect(fs.readFileSync(callCountFile, "utf8")).toBe("1");

    // 3) Approving permission clears blocked flag -> next send succeeds 200
    fs.writeFileSync(modeFile, "ok");
    const expectedFp = hashPermissionPromptFingerprint(
      normalizePermissionPromptFingerprint("Allow command?\n> 1. Allow once\n  2. Allow for this conversation\n  3. Deny")
    );
    const permRes = await fetch(`${base}/api/permissions/perm-w2D:p9B-${expectedFp}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({
        paneId: "w2D:p9B",
        responseText: "allow_once",
        promptFingerprint: expectedFp,
        confirmed: true,
        requestId: "perm-1",
      }),
    });
    expect(permRes.status).toBe(200);

    const r3 = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ paneId: "w2D:p9B", text: "Now proceed", requestId: "req-race-1" }),
    });
    expect(r3.status).toBe(200);
    expect(await r3.json()).toEqual({ delivered: true, paneId: "w2D:p9B" });
    expect(fs.readFileSync(callCountFile, "utf8")).toBe("2");

    // 4) Non-blocked herdr failure returns HTTP 500 with real stderr captured + logged
    fs.writeFileSync(modeFile, "socket_error");
    const r500 = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ paneId: "w2D:p9B", text: "Trigger socket err", requestId: "req-500" }),
    });
    expect(r500.status).toBe(500);
    const j500 = (await r500.json()) as { delivered: boolean; error?: string; reason?: string };
    expect(j500.delivered).toBe(false);
    expect(j500.reason).toBe("herdr_error");
    expect(j500.error).toContain("herdr ipc socket disconnected");
    const errEvt = store
      .recentEvents(10)
      .filter((e) => e.kind === "send")
      .map((e) => JSON.parse(e.payloadJson) as { reason?: string; error?: string })
      .find((p) => p.reason === "herdr_error");
    expect(errEvt?.error).toContain("herdr ipc socket disconnected");

    // 5) Timeout returns HTTP 504 with uncertain:true
    fs.writeFileSync(modeFile, "timeout");
    const r504 = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ paneId: "w2D:p9B", text: "Trigger timeout", requestId: "req-504" }),
    });
    expect(r504.status).toBe(504);
    const j504 = (await r504.json()) as { delivered: boolean; uncertain?: boolean; reason?: string };
    expect(j504.delivered).toBe(false);
    expect(j504.uncertain).toBe(true);
    expect(j504.reason).toBe("timeout");
  });

  it("returns 409 for blocked fixture panes and 200 for idle fixture panes", async () => {
    const tmp = makeTempDir("desk-v2-send-fixture-");
    const fixture = buildDemoFixture();
    const { base } = await startLocalTestServer({ fixture, stateDir: tmp });

    const blockedPermPane = fixture.permissions[0]?.paneId;
    expect(blockedPermPane).toBeTruthy();

    const blockedRes = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ paneId: blockedPermPane, text: "Ping blocked pane", requestId: "fix-409" }),
    });
    expect(blockedRes.status).toBe(409);
    const blockedJson = (await blockedRes.json()) as { blockedByPermission?: boolean; error?: string };
    expect(blockedJson.blockedByPermission).toBe(true);
    expect(blockedJson.error).toBe(BLOCKED_BY_PERMISSION_ERROR);

    const idleRes = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ paneId: "w2D:p8S", text: "Ping idle ATHENA", requestId: "fix-200" }),
    });
    expect(idleRes.status).toBe(200);
    expect(await idleRes.json()).toEqual({ delivered: true, paneId: "w2D:p8S" });
  });
});
