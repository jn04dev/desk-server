import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { DeskSnapshot, type ApprovalMutationResponse } from "@desk-v2/schema";
import {
  applySnapshotDelta,
  buildDemoFixture,
  computeSnapshotDelta,
  createDeskServer,
  createSqliteEventStore,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  redactSnapshotForRemote,
  type DeskConfig,
  type DeskServerHandle,
} from "@desk-v2/server";
import type { AutoDeferral, VisibleHookPrompt } from "../packages/server/src/approvals/autoDeferral.js";
import { postDirect, runDeskDeferApproval } from "../packages/server/src/cli/deskDeferApproval.js";
import { makeQueue } from "./support/approvalsKit.js";
import { listen, until, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

/** Both listeners in one process, with a real queue. The remote one starts locked. */
async function startPair(over: { prompts?: ReadonlyArray<VisibleHookPrompt>; autoDeferral?: AutoDeferral } = {}) {
  const q = makeQueue(cleanup);
  const fixture = buildDemoFixture();
  const cfg: DeskConfig = {
    port: 0,
    host: "127.0.0.1",
    stateDir: q.dir,
    deskV1StateDir: q.dir,
    seatsDir: q.dir,
    scratchDir: q.dir,
    userName: "Alice",
    devOrigins: [],
    tailnet: { enabled: true, port: 0, host: "desk.example.ts.net", https: true, logins: ["alice@example.com"], deviceDays: 30 },
    voice: {
      enabled: false,
      engine: "unconfigured",
      idleResetS: 360,
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      gemini: { model: "m", voiceName: "v", apiKeyEnv: "NONE", apiKeyFile: null, keychainService: "none", wsUrl: "wss://example.com" },
      lanWorker: { url: "", ttsVoice: "v", timeoutS: 20 },
    },
    security: { requireHardwareKeys: false, localLockMode: "timeout_15m" },
    fixturePath: null,
  };
  const store = createSqliteEventStore(":memory:");
  const herdr = makeHerdrAdapter({ deskV1StateDir: q.dir, seatsDir: q.dir, scratchDir: q.dir, userName: "Alice", store, fixture });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: q.dir, store, herdr, getSpaces: () => fixture.spaces, fixtureDecisions: [] });
  let local: DeskServerHandle | null = null;
  const voice = makeVoiceService({ cfg: cfg.voice, userName: "Alice", stateDir: q.dir, getSnapshot: () => local!.getSnapshot(), herdr, askJake, store });
  const deps = {
    cfg,
    guard: makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet }),
    store,
    herdr: over.prompts
      ? {
          ...herdr,
          readSnapshot: (counts: Parameters<typeof herdr.readSnapshot>[0]) =>
            Effect.map(herdr.readSnapshot(counts), (snap) => ({ ...snap, hookPrompts: over.prompts })),
        }
      : herdr,
    askJake,
    rollover: makeRolloverAdapter({ seatsDir: q.dir, store, fixtureMode: true }),
    voice,
    approvals: q.service,
    ...(over.autoDeferral ? { autoDeferral: over.autoDeferral } : {}),
  };
  local = createDeskServer({ ...deps, onSnapshot: (s) => remote.pushExternalSnapshot(s) }, { portKind: "local", pollMs: 0 });
  const remote: DeskServerHandle = createDeskServer(deps, { portKind: "remote", pollMs: 0 });
  await local.refreshSnapshot();
  const localUrl = `http://127.0.0.1:${await listen(local.server)}`;
  const remoteUrl = `http://127.0.0.1:${await listen(remote.server)}`;
  const key = "approvals-device-key-1234567890abcdef";
  store.upsertDevice("dev-1", "iPhone", key, Date.now() + 86_400_000, "approvals-unlock-1234567890abcdef");
  cleanup.push(async () => {
    await remote.close();
    await local!.close();
    store.close();
  });

  const call = async (base: string, headers: Record<string, string>, method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { ...headers, "Content-Type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    return { status: res.status, json: (await res.json()) as ApprovalMutationResponse & Record<string, unknown> };
  };
  const remoteHeaders = {
    Host: "desk.example.ts.net",
    "Tailscale-User-Login": "alice@example.com",
    Authorization: `Bearer ${key}`,
  };
  return {
    q,
    store,
    local,
    remote,
    localUrl,
    spaces: local.getSnapshot().spaces,
    onLocal: (method: string, url: string, body?: unknown) => call(localUrl, { Origin: localUrl }, method, url, body),
    onRemote: (method: string, url: string, body?: unknown) => call(remoteUrl, remoteHeaders, method, url, body),
    anonymous: (method: string, url: string, body?: unknown) =>
      call(remoteUrl, { Host: "desk.example.ts.net", "Tailscale-User-Login": "alice@example.com" }, method, url, body),
    noOrigin: (method: string, url: string, body?: unknown) => call(localUrl, {}, method, url, body),
  };
}

describe("approvals over HTTP", () => {
  it("hands every prompt that Herdr sees to the auto-deferral", async () => {
    const prompt: VisibleHookPrompt = {
      hint: {
        confirmTag: "abc123",
        paneId: "w1A:p1",
        workspaceId: "w1A",
        toolName: "Bash",
        command: "rm -rf dist",
        exactCommand: "rm -rf dist",
        reason: "Confirmation required: rm",
        cwd: "/tmp",
        isPrivate: false,
        app: "claude",
        createdAt: 0,
        filePath: "",
      },
      fingerprint: "f1",
      agent: "claude",
      spaceId: "w1A",
      spaceKey: "garage",
      spaceLabel: "GARAGE",
      local: false,
    };
    const seen: Array<ReadonlyArray<VisibleHookPrompt>> = [];
    const autoDeferral: AutoDeferral = { observe: (prompts) => void seen.push(prompts), settled: async () => {}, close: async () => {} };
    const p = await startPair({ prompts: [prompt], autoDeferral });
    const before = seen.length;
    await p.local.refreshSnapshot();
    expect(before).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThan(before);
    expect(seen.every((prompts) => prompts[0] === prompt)).toBe(true);
  });

  it("queues on the local port, runs a single approval and shows the outcome in the snapshot", async () => {
    const p = await startPair();
    const pane = p.spaces.find((s) => !s.local && s.panes.length > 0)!.panes[0]!;
    const made = await p.onLocal("POST", "/api/approvals/defer", { command: "touch a.txt", cwd: p.q.repo, paneId: pane.paneId, reason: "tidy" });
    expect(made).toMatchObject({ status: 201, json: { ok: true, item: { id: "DA-001", reason: "The Space says: tidy", paneId: pane.paneId } } });
    expect((await p.onLocal("GET", "/api/approvals")).json).toMatchObject({ openCount: 1, items: [{ id: "DA-001" }] });
    expect((await p.onLocal("POST", "/api/approvals/DA-001/approve")).status).toBe(202);
    expect(await until(() => p.q.service.get("DA-001")?.status === "succeeded")).toBe(true);
    expect(fs.existsSync(path.join(p.q.repo, "a.txt"))).toBe(true);
    expect((await p.onLocal("POST", "/api/approvals/DA-001/approve")).status).toBe(409);
    expect((await p.onLocal("POST", "/api/approvals/DA-404/approve")).status).toBe(404);

    const snap = await p.local.refreshSnapshot();
    expect(snap.approvals).toMatchObject({ openCount: 0, items: [{ id: "DA-001", status: "succeeded" }] });
    expect(Schema.decodeUnknownEither(DeskSnapshot)(JSON.parse(JSON.stringify(snap)))._tag).toBe("Right");
  });

  it("rejects production work in a batch with 400, and unknown fields such as allowStale", async () => {
    const p = await startPair();
    const defer = async (command: string) => (await p.onLocal("POST", "/api/approvals/defer", { command, cwd: p.q.repo })).json.item!.id;
    const safe = await defer("mkdir a");
    const live = await defer("git push origin main");
    expect(await p.onLocal("POST", "/api/approvals/batch", { ids: [safe, live] })).toMatchObject({
      status: 400,
      json: { ok: false, rejected: [live], reason: "not_bulk_eligible" },
    });
    for (const body of [{ ids: [safe], allowStale: true }, { ids: [] }, {}, { ids: "all" }]) {
      expect((await p.onLocal("POST", "/api/approvals/batch", body)).status).toBe(400);
    }
    expect(p.q.service.get(safe)?.status).toBe("pending");
    expect(await p.onLocal("POST", "/api/approvals/batch", { ids: [safe] })).toMatchObject({ status: 202, json: { accepted: [safe] } });
    expect(await until(() => p.q.service.get(safe)?.status === "succeeded")).toBe(true);
    expect((await p.onLocal("POST", `/api/approvals/${live}/dismiss`)).status).toBe(200);
  });

  it("refuses hard-denied commands, bad bodies, missing Origin and unpaired devices", async () => {
    const p = await startPair();
    expect(await p.onLocal("POST", "/api/approvals/defer", { command: "rm -rf ~", cwd: p.q.repo })).toMatchObject({
      status: 403,
      json: { reason: "hard_denied" },
    });
    expect((await p.onLocal("POST", "/api/approvals/defer", { command: "ls" })).status).toBe(400);
    expect((await p.noOrigin("POST", "/api/approvals/defer", { command: "ls", cwd: p.q.repo })).status).toBe(403);
    expect((await p.anonymous("GET", "/api/approvals")).status).toBeGreaterThanOrEqual(401);
    const item = await p.q.queue("touch a.txt");
    expect((await p.noOrigin("POST", `/api/approvals/${item.id}/approve`)).status).toBe(403);
    expect((await p.anonymous("POST", `/api/approvals/${item.id}/approve`)).status).toBeGreaterThanOrEqual(401);
    expect((await p.onRemote("POST", "/api/approvals/defer", { command: "ls", cwd: p.q.repo })).status).toBe(403);
    expect(p.q.service.get(item.id)?.status).toBe("pending");
  });

  it("hides private commands from a locked remote device and does not let it act on them", async () => {
    const p = await startPair();
    const open = p.spaces.find((s) => !s.local && s.panes.length > 0 && s.panes.every((x) => !x.local))!;
    const defer = async (command: string, paneId: string | null) =>
      (await p.onLocal("POST", "/api/approvals/defer", { command, cwd: p.q.repo, paneId })).json.item!.id;
    const shown = await defer("touch shown.txt", open.panes[0]!.paneId);
    const hidden = await defer("touch hidden.txt", null);
    await p.local.refreshSnapshot();

    expect((await p.onRemote("GET", "/api/approvals")).json).toMatchObject({ openCount: 1, items: [{ id: shown }] });
    const snap = (await p.onRemote("GET", "/api/snapshot")).json as unknown as DeskSnapshot;
    expect(snap.approvals).toMatchObject({ openCount: 1, items: [{ id: shown }] });
    expect(JSON.stringify(snap)).not.toContain("hidden.txt");
    for (const action of ["approve", "dismiss"]) {
      expect((await p.onRemote("POST", `/api/approvals/${hidden}/${action}`)).status).toBe(404);
    }
    // The same answer for a private id and for one that does not exist.
    expect(await p.onRemote("POST", "/api/approvals/batch", { ids: [shown, hidden, "DA-999"] })).toMatchObject({
      status: 404,
      json: { rejected: [hidden, "DA-999"] },
    });
    // A Space that Desk no longer knows counts as private.
    p.q.store.update(shown, { spaceId: "gone" });
    for (const url of [`/api/approvals/${shown}/approve`, `/api/approvals/${shown}/dismiss`]) {
      expect((await p.onRemote("POST", url)).status).toBe(404);
    }
    expect((await p.onRemote("POST", "/api/approvals/batch", { ids: [shown] })).status).toBe(404);
    p.q.store.update(shown, { spaceId: open.workspaceId });
    expect(p.q.service.get(shown)?.status).toBe("pending");
    expect((await p.onRemote("POST", `/api/approvals/${shown}/approve`)).status).toBe(202);
    expect(await until(() => p.q.service.get(shown)?.status === "succeeded")).toBe(true);
    expect((await p.onLocal("POST", `/api/approvals/${hidden}/dismiss`)).status).toBe(200);
    expect(p.q.audits).toEqual(expect.arrayContaining([`${shown} approved by remote dev-1`, `${hidden} dismissed by local null`]));
    expect(fs.existsSync(path.join(p.q.repo, "hidden.txt"))).toBe(false);
  });

  it("counts every command as private while Herdr is offline, and travels in snapshot deltas", async () => {
    const p = await startPair();
    const open = p.spaces.find((s) => !s.local && s.panes.length > 0 && s.panes.every((x) => !x.local))!;
    const before = await p.local.refreshSnapshot();
    await p.onLocal("POST", "/api/approvals/defer", { command: "ls", cwd: p.q.repo, paneId: open.panes[0]!.paneId });
    const after = await p.local.refreshSnapshot();
    expect(redactSnapshotForRemote(after).approvals?.items).toHaveLength(1);
    expect(redactSnapshotForRemote({ ...after, herdrOnline: false }).approvals).toEqual({ version: 1, openCount: 0, items: [] });
    expect(redactSnapshotForRemote({ ...after, spaces: [] }).approvals?.items).toEqual([]);
    const { delta } = computeSnapshotDelta(before, after, { baseSeq: 1, seq: 2 });
    expect(delta?.approvals).toEqual(after.approvals);
    expect(applySnapshotDelta(before, delta!).approvals).toEqual(after.approvals);
  });
});

describe("desk-defer-approval", () => {
  const run = async (argv: string[], over: { fetch?: typeof fetch; stdin?: string; env?: Record<string, string>; cwd?: string } = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runDeskDeferApproval(argv, {
      fetch: over.fetch ?? postDirect,
      env: over.env ?? {},
      cwd: () => over.cwd ?? "/tmp",
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      readStdin: async () => over.stdin ?? "",
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("queues a command against a real server and says what happens next", async () => {
    const p = await startPair();
    const env = { DESK_PORT: new URL(p.localUrl).port, HERDR_PANE_ID: p.spaces[0]!.panes[0]!.paneId };
    const first = await run(["--reason", "free space", "rm -rf dist"], { env, cwd: p.q.repo });
    expect(first).toMatchObject({ code: 0, out: expect.stringMatching(/^Queued as DA-001: rm dist\nIt has not run\./) });
    expect(p.q.service.get("DA-001")).toMatchObject({ cwd: p.q.repo, paneId: env.HERDR_PANE_ID, reason: "The Space says: free space" });
    expect(await run(["-"], { env, cwd: p.q.repo, stdin: "rm -rf dist\n" })).toMatchObject({ code: 0, out: expect.stringMatching(/^Already waiting as DA-001/) });
    expect((await run(["git push origin main"], { env, cwd: p.q.repo })).out).toMatch(/needs its own approval/);
    expect(await run(["rm -rf ~"], { env, cwd: p.q.repo })).toMatchObject({ code: 1, err: expect.stringMatching(/can never be queued/) });
    expect(JSON.parse((await run(["--json", "ls"], { env, cwd: p.q.repo })).out)).toMatchObject({ ok: true });
  });

  it("sends the command to this Mac only, whatever proxy or redirect is in the way", async () => {
    let asked = 0;
    const server = http.createServer((_, answer) => {
      asked += 1;
      answer.writeHead(307, { Location: "/elsewhere" }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    // A proxy from the environment works through this agent.
    const before = http.globalAgent;
    http.globalAgent = new http.Agent();
    http.globalAgent.createConnection = () => {
      throw new Error("the shared agent was used");
    };
    try {
      const env = { DESK_PORT: String((server.address() as { port: number }).port) };
      expect(await run(["ls"], { env })).toMatchObject({ code: 1, err: expect.stringMatching(/answered 307/) });
    } finally {
      http.globalAgent = before;
    }
    expect(asked).toBe(1);
  });

  it("explains wrong usage and an unreachable server", async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(["rm", "x"])).code).toBe(2);
    expect((await run(["--approve", "x"])).code).toBe(2);
    expect((await run(["-"], { stdin: " " })).code).toBe(2);
    for (const port of ["80;x", "0", "99999"]) expect((await run(["ls"], { env: { DESK_PORT: port } })).code).toBe(2);
    expect((await run(["--help"])).out).toMatch(/^Usage: desk-defer-approval/);
    const down = await run(["ls"], { fetch: () => Promise.reject(new Error("no")) });
    expect(down).toMatchObject({ code: 1, err: expect.stringMatching(/cannot reach Desk Server/) });
  });
});
