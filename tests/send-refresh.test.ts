import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDeskServer,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  spaceKey,
  type DeskServerHandle,
} from "@desk-v2/server";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

function listen(server: http.Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

async function until(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
  for (let waited = 0; waited < timeoutMs; waited += 10) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return check();
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Desk with polling off, over a stand-in `herdr` whose one idle agent starts working when told to. */
async function startDesk(opts: { hasAgentWait?: boolean; snapshotSeconds?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-send-refresh-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name: string) => path.join(dir, name);
  fs.mkdirSync(file("project"));
  const fleet = (status: string) => {
    const pane = { pane_id: "w1A:p1", workspace_id: "w1A", agent: "claude", agent_status: status };
    return JSON.stringify({
      result: {
        snapshot: {
          workspaces: [{ workspace_id: "w1A", number: 1, label: "ALPHA", focused: true, tab_count: 1 }],
          tabs: [{ tab_id: "w1A:t1", workspace_id: "w1A" }],
          panes: [{ ...pane, tab_id: "w1A:t1", title: "Alpha lead", cwd: file("project"), focused: true }],
          agents: [pane],
        },
      },
    });
  };
  fs.writeFileSync(file("idle.json"), fleet("idle"));
  fs.writeFileSync(file("working.json"), fleet("working"));
  const waitBranch =
    opts.hasAgentWait === false
      ? `echo "unrecognized subcommand 'wait'" >&2; exit 2`
      : `echo "$$" > "${file("wait.pid")}"; i=0; while [ -d "${dir}" ] && [ ! -e "${file("working")}" ] && [ "$i" -lt 250 ]; do sleep 0.02; i=$((i + 1)); done`;
  fs.writeFileSync(
    file("herdr"),
    `#!/bin/sh
echo "$*" >> "${file("calls.log")}"
case "$1 $2" in
  "api snapshot") f="${file("idle.json")}"; [ -e "${file("working")}" ] && f="${file("working.json")}"; sleep ${opts.snapshotSeconds ?? 0}; cat "$f" ;;
  "agent prompt") [ -e "${file("refuse")}" ] && { echo "pane is gone" >&2; exit 1; }; exit 0 ;;
  "agent wait") ${waitBranch} ;;
esac
`,
    { mode: 0o755 }
  );
  const calls = (prefix: string) =>
    fs.readFileSync(file("calls.log"), "utf8").split("\n").filter((l) => l.startsWith(prefix)).length;

  const store = createSqliteEventStore(":memory:");
  const base = { deskV1StateDir: dir, stateDir: dir, seatsDir: dir, scratchDir: dir };
  const pre = http.createServer();
  const port = await listen(pre);
  await new Promise<void>((r) => pre.close(() => r()));
  const cfg = { ...(await Effect.runPromise(loadConfig(base))), port };
  const herdr = makeHerdrAdapter({ ...base, userName: "Alice", store, herdrBin: file("herdr"), homeDir: dir });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: dir, store, fixtureDecisions: [] });
  let desk!: DeskServerHandle;
  const voice = makeVoiceService({ cfg: cfg.voice, userName: "Alice", getSnapshot: () => desk.getSnapshot(), herdr, askJake });
  desk = createDeskServer(
    {
      cfg,
      guard: makeSecurityGuard({ localPort: port, devOrigins: [], tailnet: cfg.tailnet }),
      store,
      herdr,
      askJake,
      rollover: makeRolloverAdapter({ seatsDir: dir, store, fixtureMode: true }),
      voice,
    },
    { portKind: "local", pollMs: 0, wsHeartbeatMs: 0 }
  );
  await desk.refreshSnapshot();
  await listen(desk.server, port);
  cleanup.push(async () => {
    if (fs.existsSync(dir)) fs.writeFileSync(file("working"), "");
    await desk.close();
    store.close();
  });

  const post = (route: string, body: object) =>
    fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify(body),
    });
  const refreshesBefore = calls("api snapshot");
  return {
    desk,
    calls,
    refreshes: () => calls("api snapshot") - refreshesBefore,
    status: () => desk.getSnapshot().spaces[0]?.panes[0]?.status,
    startWorking: () => fs.writeFileSync(file("working"), ""),
    refuseNextPrompt: () => fs.writeFileSync(file("refuse"), ""),
    waitPid: () => {
      try {
        const raw = fs.readFileSync(file("wait.pid"), "utf8").trim();
        const pid = Number(raw);
        return Number.isInteger(pid) && pid > 0 ? pid : null;
      } catch {
        return null;
      }
    },
    sendPrompt: (requestId = "r1") => post("/api/prompt", { paneId: "w1A:p1", text: "hello", requestId }),
    queuePrompt: () => post(`/api/spaces/${spaceKey("ALPHA")}/queue`, { text: "hello", requestId: "q1" }),
  };
}

describe("refresh after a prompt is sent", () => {
  it.each(["sendPrompt", "queuePrompt"] as const)(
    "%s: answers at once, then refreshes once, when the agent starts working",
    async (send) => {
      const t = await startDesk();
      const res = await t[send]();
      expect(res.status).toBe(200);
      expect(((await res.json()) as { delivered: boolean }).delivered).toBe(true);
      await pause(200);
      expect(t.refreshes()).toBe(0);

      t.startWorking();
      expect(await until(() => t.status() === "working", 1500)).toBe(true);
      await pause(150);
      expect(t.refreshes()).toBe(1);
    }
  );

  it("refreshes at once, as before, on a Herdr without `agent wait`", async () => {
    const t = await startDesk({ hasAgentWait: false });
    expect((await t.sendPrompt()).status).toBe(200);
    expect(await until(() => t.refreshes() === 1, 1500)).toBe(true);
  });

  it("drops a refresh that had already read the agent as idle when it reacts, and reads again", async () => {
    const t = await startDesk({ snapshotSeconds: 0.3 });
    expect((await t.sendPrompt()).status).toBe(200);
    const running = t.desk.refreshSnapshot();
    await pause(150);
    t.startWorking();
    // The running refresh answers with the newer read; the idle one never shows.
    expect((await running).spaces[0]!.panes[0]!.status).toBe("working");
    expect(t.status()).toBe("working");
    expect(t.refreshes()).toBe(2);
  });

  it("waits once per pane when several prompts are sent before the agent reacts", async () => {
    const t = await startDesk();
    await Promise.all([t.sendPrompt("a"), t.sendPrompt("b"), t.sendPrompt("c")]);
    await pause(100);
    expect(t.calls("agent wait")).toBe(1);
    t.startWorking();
    expect(await until(() => t.status() === "working", 1500)).toBe(true);
  });

  it("does not wait for a prompt that was not delivered", async () => {
    const t = await startDesk();
    t.refuseNextPrompt();
    expect((await t.sendPrompt()).status).toBe(500);
    expect(await until(() => t.refreshes() === 1, 1500)).toBe(true);
    expect(t.calls("agent wait")).toBe(0);
  });

  it("aborts an in-flight agent wait child when the server closes", async () => {
    const t = await startDesk();
    expect((await t.sendPrompt()).status).toBe(200);
    expect(await until(() => t.waitPid() !== null, 1500)).toBe(true);
    const pid = t.waitPid()!;
    expect(isPidAlive(pid)).toBe(true);

    await t.desk.close();
    expect(await until(() => !isPidAlive(pid), 1500)).toBe(true);
  });
});
