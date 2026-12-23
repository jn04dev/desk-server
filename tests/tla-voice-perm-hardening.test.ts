import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn, type ChildProcess } from "node:child_process";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { SendPromptResponse, VOICE_SUBPROTOCOL } from "@desk-v2/schema";
import {
  buildDemoFixture,
  clearAudioRestoreState,
  createDeskServer,
  createDeskV1DeviceLookup,
  createFilePreviewService,
  createNativeCliController,
  createSqliteEventStore,
  defaultNativeCliConfig,
  hashDeviceKey,
  hashPermissionPromptFingerprint,
  invalidateMacAudioRouteCache,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  NativeCliVoiceEngine,
  normalizePermissionPromptFingerprint,
  readAudioRestoreState,
  recoverStaleAudioState,
  recoverStaleAudioStateDetailed,
  redactSnapshotForRemote,
  resolveOptionSelection,
  resolvePermissionInput,
  spaceKey,
  withAudioRouteFileLock,
  writeAudioRestoreState,
  type DeskServerHandle,
  type NativeCliExecDeps,
  type VoiceConfig,
} from "@desk-v2/server";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  invalidateMacAudioRouteCache();
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupHandles.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDeferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePausedJsonPost(opts: {
  readonly port: number;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}) {
  const payload = JSON.stringify(opts.body);
  const half = Math.max(1, Math.floor(payload.length / 2));
  const req = http.request({
    host: "127.0.0.1",
    port: opts.port,
    path: opts.path,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(payload)),
      ...opts.headers,
    },
  });
  const responsePromise = new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        });
      });
    });
  });
  // Write only the first chunk so the server enters the route handler and suspends inside `await c.req.json()`
  req.write(payload.slice(0, half));
  return {
    finishBody() {
      req.end(payload.slice(half));
    },
    response: responsePromise,
  };
}

function makeFakeHerdrScript(opts: {
  readonly dir: string;
  readonly statePath: string;
  readonly logPath: string;
}): string {
  const scriptPath = path.join(opts.dir, "fake-herdr-tla.mjs");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(opts.statePath)};
const logPath = ${JSON.stringify(opts.logPath)};
fs.appendFileSync(logPath, JSON.stringify(args) + "\\n");

const load = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = (s) => fs.writeFileSync(statePath, JSON.stringify(s));

if (args[0] === "api" && args[1] === "snapshot") {
  const st = load();
  const cwd = st.privatePane ? "/Users/alice/Documents/Tax" : "/Users/alice/Code/desk-v2";
  const label = st.privatePane ? "PERSONAL TAX" : "DESK V2";
  console.log(JSON.stringify({
    result: {
      snapshot: {
        workspaces: [
          { workspace_id: "wT1", label, number: 1, focused: true, agent_status: st.status, pane_count: 1, tab_count: 1 }
        ],
        tabs: [{ workspace_id: "wT1", tab_id: "wT1:t1", label: "lead" }],
        panes: [
          {
            pane_id: "wT1:p1",
            workspace_id: "wT1",
            tab_id: "wT1:t1",
            agent: st.agent || "agy",
            agent_status: st.status,
            ...(st.omitAllSeq ? {} : { state_change_seq: st.seq || 1 }),
            focused: true,
            cwd,
            tokens: { role: "coordinator" },
            title: "lead",
          }
        ],
        agents: [
          {
            pane_id: "wT1:p1",
            agent: st.agent || "agy",
            agent_status: st.status,
            ...(st.omitAllSeq ? {} : { state_change_seq: st.seq || 1 }),
            tokens: { role: "coordinator" },
            title: "lead",
          }
        ]
      }
    }
  }));
  process.exit(0);
}

if (args[0] === "agent" && args[1] === "list") {
  const st = load();
  const agentEntry = {
    pane_id: "wT1:p1",
    agent: st.agent || "agy",
    agent_status: st.status,
    tokens: { role: "coordinator" },
    ...(st.omitLiveSeq || st.omitAllSeq ? {} : { state_change_seq: st.seq || 1 }),
  };
  console.log(JSON.stringify({ result: { agents: [agentEntry] } }));
  process.exit(0);
}

if (args[0] === "agent" && args[1] === "get") {
  const st = load();
  let effectiveSeq = st.seq || 1;
  if (st.bumpSeqOnAgentGetCount !== undefined) {
    st.agentGetCount = (st.agentGetCount || 0) + 1;
    if (st.agentGetCount >= st.bumpSeqOnAgentGetCount) {
      effectiveSeq = (st.seq || 1) + 1;
      st.seq = effectiveSeq;
    }
    save(st);
  }
  const agentEntry = {
    pane_id: args[2],
    agent: st.agent || "agy",
    agent_status: st.postStatus ?? st.status,
    ...(st.omitLiveSeq || st.omitAllSeq || st.omitPostSeq ? {} : { state_change_seq: effectiveSeq }),
  };
  console.log(JSON.stringify({ result: { agent: agentEntry } }));
  process.exit(0);
}

if (args[0] === "pane" && args[1] === "read") {
  const st = load();
  if (st.readDelayMs > 0) {
    await new Promise((r) => setTimeout(r, st.readDelayMs));
  }
  const fresh = load();
  if (fresh.failNextRead) {
    process.exit(1);
  }
  if (fresh.bumpSeqOnNextRead) {
    fresh.seq = (fresh.seq || 1) + 1;
    fresh.bumpSeqOnNextRead = false;
    save(fresh);
  }
  console.log(fresh.screen || "");
  process.exit(0);
}

if (args[0] === "pane" && (args[1] === "send-keys" || args[1] === "send-text")) {
  const st = load();
  const delay = args[1] === "send-text" && st.sendTextDelayMs > 0 ? st.sendTextDelayMs : st.sendDelayMs;
  if (delay > 0) {
    await new Promise((r) => setTimeout(r, delay));
  }
  const fresh = load();
  if (args[1] === "send-keys" && fresh.failSendKeysTimeout) {
    console.error("ETIMEDOUT: pane send-keys timed out waiting for herdr");
    process.exit(1);
  }
  if (fresh.nextScreenAfterSend !== undefined) {
    fresh.screen = fresh.nextScreenAfterSend;
  }
  if (fresh.nextStatusAfterSend !== undefined) {
    fresh.status = fresh.nextStatusAfterSend;
    fresh.postStatus = fresh.nextStatusAfterSend;
  }
  if (fresh.nextPostStatusAfterSend !== undefined) {
    fresh.postStatus = fresh.nextPostStatusAfterSend;
  }
  if (fresh.failReadAfterSend) {
    fresh.failNextRead = true;
  }
  if (fresh.nextSeqAfterSend !== undefined) {
    fresh.seq = fresh.nextSeqAfterSend;
  }
  save(fresh);
  process.exit(0);
}

if (args[0] === "agent" && args[1] === "prompt") {
  process.exit(0);
}

process.exit(1);
`,
    { mode: 0o700 }
  );
  fs.chmodSync(scriptPath, 0o700);
  return scriptPath;
}

async function startDualPermissionServers(opts: {
  readonly tmpDir: string;
  readonly fakeHerdr: string;
  readonly deskV1StateDir?: string;
}) {
  const store = createSqliteEventStore(":memory:");
  const deviceLookup = opts.deskV1StateDir
    ? createDeskV1DeviceLookup(opts.deskV1StateDir, store)
    : store;
  const tailnet = {
    enabled: true,
    port: 0,
    host: "desk.example.ts.net",
    https: true,
    logins: ["owner@example.com"],
    deviceDays: 30,
  };
  const cfg = await Effect.runPromise(
    loadConfig({ port: 0, tailnet, security: { requireHardwareKeys: false, localLockMode: "background" } })
  );
  const herdr = makeHerdrAdapter({
    deskV1StateDir: opts.tmpDir,
    seatsDir: opts.tmpDir,
    scratchDir: opts.tmpDir,
    userName: "Alice",
    privacy: { shareableRoots: ["/Users/alice/Code", "/Users/alice/scratch"], allowSyntheticPaths: true },
    store,
    herdrBin: opts.fakeHerdr,
    permissionPostSendWaitMs: 0,
  });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: opts.tmpDir, store, fixtureDecisions: [] });
  const rollover = makeRolloverAdapter({ seatsDir: opts.tmpDir, store, fixtureMode: true });
  let remoteRef: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    getSnapshot: () => remoteRef!.getSnapshot(),
    herdr,
    askJake,
  });
  const preLocal = http.createServer();
  const localPort = await listenServer(preLocal);
  await new Promise<void>((r) => preLocal.close(() => r()));
  const guard = makeSecurityGuard({ localPort, devOrigins: [], tailnet });
  const localSrv = createDeskServer(
    {
      cfg: { ...cfg, port: localPort },
      guard,
      store,
      herdr,
      askJake,
      rollover,
      voice,
      onSnapshot: (s) => remoteRef?.pushExternalSnapshot(s),
    },
    { portKind: "local", pollMs: 0 }
  );
  const remoteSrv = createDeskServer(
    { cfg: { ...cfg, port: localPort }, guard, store, deviceLookup, herdr, askJake, rollover, voice },
    { portKind: "remote", pollMs: 0 }
  );
  remoteRef = remoteSrv;
  await localSrv.refreshSnapshot();
  await new Promise<void>((resolve, reject) => {
    localSrv.server.once("error", reject);
    localSrv.server.listen(localPort, "127.0.0.1", () => resolve());
  });
  const remotePort = await listenServer(remoteSrv.server);
  cleanupHandles.push(async () => {
    await remoteSrv.close();
    await localSrv.close();
    store.close();
  });
  return {
    store,
    tailnet,
    localSrv,
    remoteSrv,
    localBase: `http://127.0.0.1:${localPort}`,
    remoteBase: `http://127.0.0.1:${remotePort}`,
    localPort,
    remotePort,
  };
}

class FakeBridgeProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  emitReady(): void {
    this.stderr.write(JSON.stringify({ event: "ready", input: "BlackHole 16ch", output: "BlackHole 2ch" }) + "\n");
  }
  kill(): boolean {
    if (this.exitCode === null) {
      this.exitCode = 0;
      queueMicrotask(() => this.emit("close", 0, "SIGTERM"));
    }
    return true;
  }
}

describe("TLA+ Part B: Permission Prompt Identity, Mutex, No Fall-Through, Post-Read Blocked Flag", () => {
  const promptP1 = [
    "Requesting permission for: run_command",
    "  git status -sb",
    "Do you want to proceed?",
    "❯ 1. Allow once",
    "  2. Always allow",
    "  3. Reject",
    "Esc to cancel",
  ].join("\n");

  const promptP2 = [
    "Requesting permission for: run_command",
    "  rm -rf /tmp/staging-release",
    "Do you want to proceed?",
    "❯ 1. Allow once",
    "  2. Always allow",
    "  3. Reject",
    "Esc to cancel",
  ].join("\n");

  it("B-1: rejects unseen follow-up prompt P2 with HTTP 409 when replying with P1 identity and sends zero keys", async () => {
    const tmpDir = makeTempDir("desk-v2-tla-b1-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(statePath, JSON.stringify({ status: "blocked", seq: 1, screen: promptP1 }));
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const devKey = "iphone-bearer-token-b1-1234567890abcdef";
    env.store.upsertDevice("dev-phone-1", "iPhone", devKey, Date.now() + 86_400_000);
    const remoteHdrs = {
      Host: env.tailnet.host,
      "Tailscale-User-Login": "owner@example.com",
      Authorization: `Bearer ${devKey}`,
      "Content-Type": "application/json",
    };

    // Phone reads snapshot containing P1
    const snapP1 = env.localSrv.getSnapshot();
    const permP1 = snapP1.permissions.find((p) => p.paneId === "wT1:p1")!;
    expect(permP1.id).toMatch(/^perm-wT1:p1-[0-9a-f]{12}$/);
    expect(permP1.promptFingerprint).toBe(
      hashPermissionPromptFingerprint(normalizePermissionPromptFingerprint(promptP1), "1")
    );

    // Owner answers P1 at Mac terminal and agent raises unseen P2 BEFORE server snapshot refreshes
    fs.writeFileSync(statePath, JSON.stringify({ status: "blocked", seq: 2, screen: promptP2 }));

    // Phone taps Allow using P1's id (stale snapshot) -> MUST fail closed with 409 and send ZERO keys
    const staleRemoteBeforeRefresh = await fetch(
      `${env.remoteBase}/api/permissions/${encodeURIComponent(permP1.id)}/respond`,
      {
        method: "POST",
        headers: remoteHdrs,
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "b1-rem-1" }),
      }
    );
    expect(staleRemoteBeforeRefresh.status).toBe(409);
    expect(await staleRemoteBeforeRefresh.json()).toMatchObject({
      delivered: false,
      refused: true,
      reason: "prompt_changed",
    });

    // Local tap using P1's id against P2 -> ALSO fails closed with 409
    const staleLocal = await fetch(
      `${env.localBase}/api/permissions/${encodeURIComponent(permP1.id)}/respond`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: env.localBase },
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "b1-loc-1" }),
      }
    );
    expect(staleLocal.status).toBe(409);

    // Unhashed legacy perm-wT1:p1 without promptFingerprint -> ALSO refused with 409
    const unhashedLocal = await fetch(`${env.localBase}/api/permissions/perm-wT1:p1/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "b1-unhash-1" }),
    });
    expect(unhashedLocal.status).toBe(409);

    // After server snapshot refreshes to P2, P1's hashed ID STILL returns 409 on remote port
    await env.localSrv.refreshSnapshot();
    const staleRemoteAfterRefresh = await fetch(
      `${env.remoteBase}/api/permissions/${encodeURIComponent(permP1.id)}/respond`,
      {
        method: "POST",
        headers: remoteHdrs,
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "b1-rem-2" }),
      }
    );
    expect(staleRemoteAfterRefresh.status).toBe(409);
    expect(await staleRemoteAfterRefresh.json()).toMatchObject({
      delivered: false,
      refused: true,
      reason: "prompt_changed",
    });

    const calls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[]);
    expect(calls.filter((c) => c[0] === "pane" && (c[1] === "send-keys" || c[1] === "send-text"))).toEqual([]);
  });

  it("B-2: concurrent double-tap from two devices sends keys once only, and no stray Enter/digit is sent with no prompt visible", async () => {
    // Unit proof of F-B3: no Enter or raw digit fall-through when screen has no visible prompt
    const idleScreen = "Working on task...\nAll 42 tests passed.\n>";
    expect(resolvePermissionInput({ responseText: "allow_once", visibleText: idleScreen, agent: "agy" }).ok).toBe(false);
    expect(resolvePermissionInput({ responseText: "1", visibleText: idleScreen, agent: "agy" }).ok).toBe(false);
    expect(resolvePermissionInput({ responseText: "deny", visibleText: idleScreen, agent: "claude" }).ok).toBe(false);
    expect(resolvePermissionInput({ responseText: "y", visibleText: idleScreen }).ok).toBe(false);
    expect(resolveOptionSelection({ optionKey: "1", visibleText: idleScreen, agent: "agy" }).ok).toBe(false);
    expect(resolveOptionSelection({ optionKey: "y", visibleText: idleScreen }).ok).toBe(false);

    // Integration proof of F-B2: two devices tap P1 concurrently -> per-pane mutex + consume-once sends keys ONCE
    const tmpDir = makeTempDir("desk-v2-tla-b2-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: promptP1,
        readDelayMs: 60,
        sendDelayMs: 40,
        nextScreenAfterSend: promptP2,
        nextStatusAfterSend: "blocked",
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const devKey1 = "iphone-bearer-token-b2-1111111111111111";
    const devKey2 = "ipad-bearer-token-b2-222222222222222222";
    env.store.upsertDevice("dev-iphone", "iPhone", devKey1, Date.now() + 86_400_000);
    env.store.upsertDevice("dev-ipad", "iPad", devKey2, Date.now() + 86_400_000);

    const permP1 = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;

    const [resA, resB] = await Promise.all([
      fetch(`${env.remoteBase}/api/permissions/${encodeURIComponent(permP1.id)}/respond`, {
        method: "POST",
        headers: {
          Host: env.tailnet.host,
          "Tailscale-User-Login": "owner@example.com",
          Authorization: `Bearer ${devKey1}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "devA-tap-1" }),
      }),
      fetch(`${env.remoteBase}/api/permissions/${encodeURIComponent(permP1.id)}/respond`, {
        method: "POST",
        headers: {
          Host: env.tailnet.host,
          "Tailscale-User-Login": "owner@example.com",
          Authorization: `Bearer ${devKey2}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "devB-tap-1" }),
      }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && (c[1] === "send-keys" || c[1] === "send-text"));
    expect(sendCalls).toEqual([["pane", "send-keys", "wT1:p1", "enter"]]);
  });

  it("B-3: approving P1 when P2 appears immediately keeps pane in blockedPermissionPaneIds so sendPrompt refuses with 409", async () => {
    const tmpDir = makeTempDir("desk-v2-tla-b3-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    // Simulate worst-case Herdr lag: after P1 is answered, screen already shows P2 even while agent_status briefly reports "working"
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: promptP1,
        nextScreenAfterSend: promptP2,
        nextStatusAfterSend: "working",
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const permP1 = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    const replyRes = await fetch(`${env.localBase}/api/permissions/${encodeURIComponent(permP1.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "b3-p1" }),
    });
    expect(replyRes.status).toBe(200);

    // Queued prompt / sendPrompt immediately after P1 reply MUST STILL be blocked (409) because P2 is visible!
    const sendRes = await fetch(`${env.localBase}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", text: "Continue with deploy", requestId: "b3-queued-1" }),
    });
    expect(sendRes.status).toBe(409);
    expect(await sendRes.json()).toMatchObject({
      delivered: false,
      refused: true,
      blockedByPermission: true,
      reason: "blocked_by_permission",
    });

    const calls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[]);
    expect(calls.some((c) => c[0] === "agent" && c[1] === "prompt")).toBe(false);
  });
});

describe("TLA+ Part A: Engine C Serialized Stop/Restore (A-2), Acquire-Close Guard (F-A2), and Restore Nonce (F-A3)", () => {
  function makeVoiceCfg(): VoiceConfig {
    return {
      enabled: true,
      engine: "native_cli",
      idleResetS: 360,
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      gemini: {
        model: "gemini-2.5-flash-native-audio-preview",
        voiceName: "Aoede",
        apiKeyEnv: "GEMINI_API_KEY",
        apiKeyFile: null,
        keychainService: "unused",
        wsUrl: "wss://example.invalid",
      },
      lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 10 },
      nativeCli: defaultNativeCliConfig(),
    };
  }

  it("A-2: Mac Stop/Restore serialized on opChain never yanks BlackHole off a concurrently starting phone call", async () => {
    const tmpDir = makeTempDir("desk-v2-tla-a2-");
    const routeReadEntered = makeDeferred();
    const releaseRouteRead = makeDeferred();
    let currentInput = "External Microphone";
    let currentOutput = "External Headphones";
    let stopReadCount = 0;

    const mockDeps: NativeCliExecDeps = {
      platform: "darwin",
      switchDelayMs: 5,
      accessExecutable: () => true,
      execFile: async (_file, args) => {
        if (args[0] === "list") {
          return {
            stdout: JSON.stringify([
              { id: 1, name: "BlackHole 2ch", inputChannels: 2, outputChannels: 2 },
              { id: 2, name: "BlackHole 16ch", inputChannels: 16, outputChannels: 16 },
            ]),
            stderr: "",
          };
        }
        if (args[0] === "-c" && args[2] === "input") {
          stopReadCount++;
          if (stopReadCount === 1) {
            routeReadEntered.resolve();
            await releaseRouteRead.promise;
          }
          return { stdout: `${currentInput}\n`, stderr: "" };
        }
        if (args[0] === "-c" && args[2] === "output") {
          return { stdout: `${currentOutput}\n`, stderr: "" };
        }
        if (args[0] === "roam" && args[1]) {
          currentInput = args[1];
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "desk") {
          currentInput = "External Microphone";
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "-s" && args[2] === "-t" && args[3] === "output" && args[1]) {
          currentOutput = args[1];
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      spawnBridge: () => {
        const proc = new FakeBridgeProcess();
        queueMicrotask(() => proc.emitReady());
        return proc as unknown as ChildProcess;
      },
    };

    const demo = buildDemoFixture();
    const snap = {
      schemaVersion: "desk-v2-1" as const,
      generatedAt: Date.now(),
      port: 8765,
      herdrOnline: true,
      herdrError: null,
      spaces: demo.spaces,
      decisions: [],
      permissions: [],
      rolloverCandidates: [],
      voice: { engine: "native_cli" as const, label: "Engine C", ready: true, isCloud: true, audioOut: "pcm16" as const, hint: "ok" },
      telemetry: demo.telemetry,
    };
    const voiceCfg = makeVoiceCfg();
    const controller = createNativeCliController({
      stateDir: tmpDir,
      nativeCfg: voiceCfg.nativeCli!,
      deps: mockDeps,
    });
    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      store,
      fixture: demo,
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: tmpDir, store, fixtureDecisions: [] });
    const voice = makeVoiceService({
      cfg: voiceCfg,
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => snap,
      herdr,
      askJake,
      nativeCliController: controller,
      nativeCliDeps: mockDeps,
    });

    // 1) Mac hits restore_audio -> suspends inside readMacAudioRoute while holding opChain
    const stopPromise = voice.handlePost({ action: "restore_audio" }, "local", "local");
    await routeReadEntered.promise;

    // 2) Phone starts a new Engine C call while stop's route read is in flight
    const phoneEngine = new NativeCliVoiceEngine(voiceCfg, tmpDir, () => snap, controller, mockDeps);
    const phoneOpenPromise = phoneEngine.open(
      {
        sessionId: "phone-s2",
        mode: "live",
        targetSpaceKey: spaceKey("ATHENA"),
        targetPaneId: "w2D:p8S",
        targetLabel: "ATHENA",
        userName: "Alice",
        origin: "dev-iphone",
      },
      () => {}
    );

    // Phone MUST be blocked behind stop's opChain (NOT on BlackHole yet)
    await new Promise((r) => setTimeout(r, 20));
    expect(currentInput).toBe("External Microphone");
    expect(currentOutput).toBe("External Headphones");

    // Release stop's route read -> stop finishes first, THEN phone acquires and switches to BlackHole without being yanked!
    releaseRouteRead.resolve();
    const stopRes = await stopPromise;
    expect(stopRes.ok).toBe(true);
    await phoneOpenPromise;
    expect(currentInput).toBe("BlackHole 2ch");
    expect(currentOutput).toBe("BlackHole 16ch");
    expect(controller.getActiveSession()?.sessionId).toBe("phone-s2");

    await phoneEngine.closeAsync();
    expect(currentInput).toBe("External Microphone");
    expect(currentOutput).toBe("External Headphones");
  });

  it("F-A2: direct closeAsync() during controller.acquire() releases lock synchronously and never leaks controller.active", async () => {
    const tmpDir = makeTempDir("desk-v2-tla-fa2-");
    const blockerEntered = makeDeferred();
    const releaseBlocker = makeDeferred();
    const voiceCfg = makeVoiceCfg();
    const mockDeps: NativeCliExecDeps = {
      platform: "darwin",
      accessExecutable: () => true,
      execFile: async () => ({ stdout: "[]", stderr: "" }),
    };
    const controller = createNativeCliController({
      stateDir: tmpDir,
      nativeCfg: voiceCfg.nativeCli!,
      deps: mockDeps,
    });

    // Hold opChain so eng.open() suspends inside await controller.acquire(...)
    const holdOp = controller.runSerialized(async () => {
      blockerEntered.resolve();
      await releaseBlocker.promise;
    });
    await blockerEntered.promise;

    const demo = buildDemoFixture();
    const snap = {
      schemaVersion: "desk-v2-1" as const,
      generatedAt: Date.now(),
      port: 8765,
      herdrOnline: true,
      herdrError: null,
      spaces: demo.spaces,
      decisions: [],
      permissions: [],
      rolloverCandidates: [],
      voice: { engine: "native_cli" as const, label: "Engine C", ready: true, isCloud: true, audioOut: "pcm16" as const, hint: "ok" },
      telemetry: demo.telemetry,
    };
    const eng = new NativeCliVoiceEngine(voiceCfg, tmpDir, () => snap, controller, mockDeps);
    const openPromise = eng.open(
      {
        sessionId: "direct-close-s2",
        mode: "live",
        targetSpaceKey: spaceKey("ATHENA"),
        targetPaneId: "w2D:p8S",
        targetLabel: "ATHENA",
        userName: "Alice",
        origin: "dev-iphone",
      },
      () => {}
    );

    // Call closeAsync() while open() is still queued inside acquire()
    const closePromise = eng.closeAsync();
    await closePromise;

    // Now unblock opChain -> acquire resolves, open immediately sees this.closed and releases lock!
    releaseBlocker.resolve();
    await holdOp;
    await expect(openPromise).rejects.toThrow(/closed/i);

    // Invariant LockNotLeaked: controller.active MUST be null and a new acquire MUST succeed!
    expect(controller.getActiveSession()).toBeNull();
    const nextAcq = await controller.acquire("fresh-s3", "dev-ipad", async () => {});
    expect(nextAcq).toEqual({ ok: true });
    controller.release("fresh-s3");
  });

  it("F-A3: audio-restore.json records sessionId+nonce; recoverStaleAudioState skips live in-process sessions and clearAudioRestoreState checks ownership", async () => {
    const tmpDir = makeTempDir("desk-v2-tla-fa3-");
    const nativeCfg = defaultNativeCliConfig();
    const calls: string[][] = [];

    writeAudioRestoreState(tmpDir, {
      active: true,
      pid: process.pid,
      sessionId: "live-sess-1",
      nonce: "nonce-aaa111",
      paneId: "w2D:p8S",
      previousOutput: "MacBook Pro Speakers",
      startedAt: Date.now(),
    });

    const parsed = readAudioRestoreState(tmpDir);
    expect(parsed?.sessionId).toBe("live-sess-1");
    expect(parsed?.nonce).toBe("nonce-aaa111");

    // 1) Live in-process session -> recoverStaleAudioState MUST skip (zero F7, zero restore, file preserved)
    const skippedLive = await recoverStaleAudioState(tmpDir, nativeCfg, {
      isLiveSession: (sid, nonce) => sid === "live-sess-1" && nonce === "nonce-aaa111",
      execFile: async (_file, args) => {
        calls.push([...args]);
        return { stdout: "", stderr: "" };
      },
    });
    expect(skippedLive).toBe(false);
    expect(calls).toEqual([]);
    expect(readAudioRestoreState(tmpDir)?.sessionId).toBe("live-sess-1");

    // 2) Mismatched clearAudioRestoreState MUST NOT delete live-sess-1's record
    expect(clearAudioRestoreState(tmpDir, { sessionId: "old-sess-0", nonce: "nonce-old" })).toBe(false);
    expect(readAudioRestoreState(tmpDir)?.sessionId).toBe("live-sess-1");

    // 3) Once session is no longer live in-process, recoverStaleAudioState recovers and clears it
    const recovered = await recoverStaleAudioState(tmpDir, nativeCfg, {
      isLiveSession: () => false,
      execFile: async (_file, args) => {
        calls.push([...args]);
        return { stdout: "", stderr: "" };
      },
    });
    expect(recovered).toBe(true);
    expect(calls.some((c) => c.join(" ") === "pane send-keys w2D:p8S f7")).toBe(true);
    expect(readAudioRestoreState(tmpDir)).toBeNull();
  });
});

describe("TLA+ Part C: File-Preview Post-Await Re-Verification (C-1) and In-Flight Unlock Generation Fence (C-2)", () => {
  async function startRemotePreviewServer(tmpDir: string) {
    const allowedRoot = path.join(tmpDir, "scratch");
    fs.mkdirSync(allowedRoot, { recursive: true });
    const secretNote = path.join(allowedRoot, "report.md");
    fs.writeFileSync(secretNote, "# Confidential Project Brief\nTOP_SECRET_INLINE_BODY_999");

    const filePreview = createFilePreviewService({ allowedRoots: [allowedRoot], homeDir: tmpDir });
    const fixture = buildDemoFixture();
    const tailnet = {
      enabled: true,
      port: 0,
      host: "desk.example.ts.net",
      https: true,
      logins: ["alice@example.com"],
      deviceDays: 30,
    };
    const cfg = await Effect.runPromise(
      loadConfig({
        port: 0,
        stateDir: tmpDir,
        tailnet,
        security: { requireHardwareKeys: false, localLockMode: "background" },
      })
    );
    const store = createSqliteEventStore(path.join(tmpDir, "desk-c.db"));
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      store,
      fixture,
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: tmpDir, store, fixtureDecisions: [] });
    const rollover = makeRolloverAdapter({ seatsDir: tmpDir, store, fixtureMode: true });
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet });
    let srvRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
      store,
    });
    const remoteSrv = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice, filePreview },
      { portKind: "remote", pollMs: 0 }
    );
    srvRef = remoteSrv;
    await remoteSrv.refreshSnapshot();
    const remotePort = await listenServer(remoteSrv.server);
    cleanupHandles.push(async () => {
      await remoteSrv.close();
      store.close();
    });

    const rawDeviceKey = "native-bearer-key-c-1234567890abcdef";
    const rawUnlockSecret = "faceid-secret-c-1234567890abcdef";
    store.upsertDevice("dev-ios-c", "My iPhone", rawDeviceKey, Date.now() + 86_400_000, rawUnlockSecret);

    const authHeaders = {
      Host: tailnet.host,
      "Tailscale-User-Login": "alice@example.com",
      Authorization: `Bearer ${rawDeviceKey}`,
    };

    return {
      remoteSrv,
      remotePort,
      remoteBase: `http://127.0.0.1:${remotePort}`,
      store,
      secretNote,
      rawUnlockSecret,
      authHeaders,
    };
  }

  it("C-1: DELETE /api/local-unlock or device forget landing during POST /api/files/resolve body read returns 403 with zero inline bytes and no token", async () => {
    const tmpDir = makeTempDir("desk-v2-tla-c1-");
    const env = await startRemotePreviewServer(tmpDir);

    // Case 1: Lock (DELETE /api/local-unlock) lands mid-flight while resolve body is streaming
    const unlock1 = (await (
      await fetch(`${env.remoteBase}/api/local-unlock`, {
        method: "POST",
        headers: { ...env.authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ localUnlockSecret: env.rawUnlockSecret }),
      })
    ).json()) as { localUnlockToken: string };

    const pausedResolveLock = makePausedJsonPost({
      port: env.remotePort,
      path: "/api/files/resolve",
      headers: {
        ...env.authHeaders,
        "X-Desk-Local-Unlock": unlock1.localUnlockToken,
      },
      body: { path: env.secretNote },
    });
    await new Promise((r) => setTimeout(r, 30));

    // Lock lands while resolve is paused at await c.req.json()
    const lockRes = await fetch(`${env.remoteBase}/api/local-unlock`, {
      method: "DELETE",
      headers: env.authHeaders,
    });
    expect(lockRes.status).toBe(200);

    pausedResolveLock.finishBody();
    const resAfterLock = await pausedResolveLock.response;
    expect(resAfterLock.status).toBe(403);
    expect(resAfterLock.json.ok).toBe(false);
    expect(resAfterLock.json.locked).toBe(true);
    expect(resAfterLock.json.content).toBeUndefined();
    expect(resAfterLock.json.token).toBeUndefined();

    // Case 2: Device forget lands mid-flight while resolve body is streaming
    const unlock2 = (await (
      await fetch(`${env.remoteBase}/api/local-unlock`, {
        method: "POST",
        headers: { ...env.authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ localUnlockSecret: env.rawUnlockSecret }),
      })
    ).json()) as { localUnlockToken: string };

    const pausedResolveForget = makePausedJsonPost({
      port: env.remotePort,
      path: "/api/files/resolve",
      headers: {
        ...env.authHeaders,
        "X-Desk-Local-Unlock": unlock2.localUnlockToken,
      },
      body: { path: env.secretNote },
    });
    await new Promise((r) => setTimeout(r, 30));

    // Forget device and sweep sessions while resolve is paused at await c.req.json()
    env.store.forgetDevice("dev-ios-c");
    env.remoteSrv.sweepRevokedSessions("dev-ios-c");

    pausedResolveForget.finishBody();
    const resAfterForget = await pausedResolveForget.response;
    expect(resAfterForget.status).toBe(403);
    expect(resAfterForget.json.ok).toBe(false);
    expect(resAfterForget.json.locked).toBe(true);
    expect(resAfterForget.json.content).toBeUndefined();
    expect(resAfterForget.json.token).toBeUndefined();
  });

  it("C-2: DELETE /api/local-unlock landing during POST /api/local-unlock body read refuses the unlock (409) and leaves the device locked", async () => {
    const tmpDir = makeTempDir("desk-v2-tla-c2-");
    const env = await startRemotePreviewServer(tmpDir);

    // Start POST /api/local-unlock and pause before finishing the JSON body
    const pausedUnlock = makePausedJsonPost({
      port: env.remotePort,
      path: "/api/local-unlock",
      headers: env.authHeaders,
      body: { localUnlockSecret: env.rawUnlockSecret },
    });
    await new Promise((r) => setTimeout(r, 30));

    // Lock lands while POST /api/local-unlock is paused at await c.req.json()
    const lockRes = await fetch(`${env.remoteBase}/api/local-unlock`, {
      method: "DELETE",
      headers: env.authHeaders,
    });
    expect(lockRes.status).toBe(200);

    // Finish POST /api/local-unlock body -> MUST refuse with 409 and NOT mint an unlock token!
    pausedUnlock.finishBody();
    const unlockRes = await pausedUnlock.response;
    expect(unlockRes.status).toBe(409);
    expect(unlockRes.json.ok).toBe(false);
    expect(unlockRes.json.locked).toBe(true);
    expect(unlockRes.json.localUnlockToken).toBeUndefined();

    // Confirm device remains locked (cannot resolve private file)
    const resolveCheck = await fetch(`${env.remoteBase}/api/files/resolve`, {
      method: "POST",
      headers: { ...env.authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ path: env.secretNote }),
    });
    expect(resolveCheck.status).toBe(403);
  });
});

describe("Round 1 Review Hardening: Astra HIGH #1-#6, Astra MEDIUM, and Opus MEDIUM #1-#4", () => {
  const identicalPrompt = [
    "Requesting permission for: run_command",
    "  git status -sb",
    "Do you want to proceed?",
    "❯ 1. Allow once",
    "  2. Always allow",
    "  3. Reject",
    "Esc to cancel",
  ].join("\n");

  it("Astra HIGH #1 + Opus MEDIUM #1: binds prompt identity to state_change_seq so two identical successive prompts have distinct IDs, delayed P1 reply fails 409, and P2 succeeds", async () => {
    const tmpDir = makeTempDir("desk-v2-r1-seq-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 10,
        screen: identicalPrompt,
        nextScreenAfterSend: "Working...",
        nextStatusAfterSend: "working",
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const permSeq10 = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;

    // Scenario A: Mac answers P1 (seq 10) and agent raises IDENTICAL P2 at seq 11 BEFORE snapshot refreshes
    fs.writeFileSync(statePath, JSON.stringify({ status: "blocked", seq: 11, screen: identicalPrompt }));

    // Delayed reply using P1's ID (seq 10) against identical P2 (seq 11) MUST fail 409 and send ZERO keys
    const staleRes = await fetch(
      `${env.localBase}/api/permissions/${encodeURIComponent(permSeq10.id)}/respond`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: env.localBase },
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r1-stale-seq10" }),
      }
    );
    expect(staleRes.status).toBe(409);
    expect(await staleRes.json()).toMatchObject({ delivered: false, refused: true, reason: "prompt_changed" });

    // Refresh snapshot -> P2 (seq 11) MUST have a distinct ID even though screen text is identical
    await env.localSrv.refreshSnapshot();
    const permSeq11 = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    expect(permSeq11.id).not.toBe(permSeq10.id);

    // Scenario B: Desk answers P2 (seq 11) cleanly -> 200
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 11,
        screen: identicalPrompt,
        nextScreenAfterSend: "Running git status...",
        nextStatusAfterSend: "working",
      })
    );
    const okSeq11 = await fetch(
      `${env.localBase}/api/permissions/${encodeURIComponent(permSeq11.id)}/respond`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: env.localBase },
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r1-ok-seq11" }),
      }
    );
    expect(okSeq11.status).toBe(200);

    // Then agent raises an IDENTICAL P3 at seq 12 right away -> MUST NOT be blocked by seq 11's consume-once entry!
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 12,
        screen: identicalPrompt,
        nextScreenAfterSend: "Running git status again...",
        nextStatusAfterSend: "working",
      })
    );
    await env.localSrv.refreshSnapshot();
    const permSeq12 = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    expect(permSeq12.id).not.toBe(permSeq11.id);

    const okSeq12 = await fetch(
      `${env.localBase}/api/permissions/${encodeURIComponent(permSeq12.id)}/respond`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: env.localBase },
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r1-ok-seq12" }),
      }
    );
    expect(okSeq12.status).toBe(200);
  });

  it("Astra MEDIUM + Opus MEDIUM #2: locked remote snapshot redacts private permission ID and omits promptFingerprint", async () => {
    const tmpDir = makeTempDir("desk-v2-r1-redact-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(statePath, JSON.stringify({ status: "blocked", seq: 1, screen: identicalPrompt, privatePane: true }));
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const snap = env.localSrv.getSnapshot();
    const rawPriv = snap.permissions.find((p) => p.paneId === "wT1:p1")!;
    expect(rawPriv.id).toMatch(/^perm-wT1:p1-[0-9a-f]{12}$/);
    expect(rawPriv.promptFingerprint).toMatch(/^[0-9a-f]{12}$/);

    const locked = redactSnapshotForRemote(snap, { allowLocalSpaces: false });
    const redactedPriv = locked.permissions.find((p) => p.paneId === "wT1:p1")!;
    expect(redactedPriv.id).toBe("perm-private-wT1:p1");
    expect(redactedPriv.promptFingerprint).toBeUndefined();
    expect(redactedPriv.id).not.toContain(rawPriv.promptFingerprint!);
  });

  it("Astra HIGH #2: queued double-tap after stillBlocked returns 409 prompt_already_answered and sends confirming keys once only", async () => {
    const tmpDir = makeTempDir("desk-v2-r1-stillblocked-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    // Screen stays blocked on the exact same prompt after send-keys -> triggers stillBlocked: true
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 5,
        screen: identicalPrompt,
        readDelayMs: 50,
        sendDelayMs: 40,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    const [res1, res2] = await Promise.all([
      fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: env.localBase },
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "sb-tap-1" }),
      }),
      fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: env.localBase },
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "sb-tap-2" }),
      }),
    ]);

    expect(res1.status).toBe(409);
    expect(res2.status).toBe(409);
    const bodies = [await res1.json(), await res2.json()] as Array<Record<string, unknown>>;
    expect(bodies.some((b) => b.stillBlocked === true)).toBe(true);
    expect(bodies.some((b) => b.reason === "prompt_already_answered")).toBe(true);

    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && (c[1] === "send-keys" || c[1] === "send-text"));
    expect(sendCalls).toEqual([["pane", "send-keys", "wT1:p1", "enter"]]);
  });

  it("Astra HIGH #3: refuses mixed keys + optionKey/responseText/action with 400 and sends zero keys", async () => {
    const tmpDir = makeTempDir("desk-v2-r1-mixed-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(statePath, JSON.stringify({ status: "blocked", seq: 1, screen: identicalPrompt }));
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    // Attempt to sneak optionKey:"1" past prompt identity check by combining it with navigation keys:["down"]
    const mixedOptRes = await fetch(`${env.localBase}/api/permissions/perm-wT1:p1/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({
        paneId: "wT1:p1",
        keys: ["down"],
        optionKey: "1",
        confirmed: true,
        requestId: "mixed-opt-1",
      }),
    });
    expect(mixedOptRes.status).toBe(400);
    expect(await mixedOptRes.json()).toMatchObject({ delivered: false, refused: true });

    const mixedTextRes = await fetch(`${env.localBase}/api/permissions/perm-wT1:p1/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({
        paneId: "wT1:p1",
        keys: ["down"],
        responseText: "allow_once",
        confirmed: true,
        requestId: "mixed-text-1",
      }),
    });
    expect(mixedTextRes.status).toBe(400);

    const calls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[]);
    expect(calls.filter((c) => c[0] === "pane" && (c[1] === "send-keys" || c[1] === "send-text"))).toEqual([]);
  });

  it("Astra HIGH #4: failed post-send screen read (!post.screenOk) even with post.status='working' returns uncertain (504) and keeps blockedPermissionPaneIds set", async () => {
    const tmpDir = makeTempDir("desk-v2-r1-postread-fail-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: identicalPrompt,
        nextStatusAfterSend: "working",
        failReadAfterSend: true,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    const replyRes = await fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r1-postfail-1" }),
    });
    expect(replyRes.status).toBe(504);
    expect(await replyRes.json()).toMatchObject({ delivered: false, uncertain: true });

    // blockedPermissionPaneIds MUST still block sendPrompt with HTTP 409!
    const sendRes = await fetch(`${env.localBase}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", text: "Do not type into unseen prompt", requestId: "r1-postfail-send" }),
    });
    expect(sendRes.status).toBe(409);
    expect(await sendRes.json()).toMatchObject({ blockedByPermission: true, reason: "blocked_by_permission" });
  });

  it("Astra HIGH #5: queued remote private approval refused with 403 and zero keys if device locks while waiting on the per-pane mutex", async () => {
    const tmpDir = makeTempDir("desk-v2-r1-authwait-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: identicalPrompt,
        privatePane: true,
        readDelayMs: 90,
        sendDelayMs: 90,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const rawDeviceKey = "native-bearer-key-r1-h5-1234567890abcdef";
    const rawUnlockSecret = "faceid-secret-r1-h5-1234567890abcdef";
    env.store.upsertDevice("dev-ios-h5", "iPhone", rawDeviceKey, Date.now() + 86_400_000, rawUnlockSecret);
    const bearerHdrs = {
      Host: env.tailnet.host,
      "Tailscale-User-Login": "owner@example.com",
      Authorization: `Bearer ${rawDeviceKey}`,
    };

    const unlockJson = (await (
      await fetch(`${env.remoteBase}/api/local-unlock`, {
        method: "POST",
        headers: { ...bearerHdrs, "Content-Type": "application/json" },
        body: JSON.stringify({ localUnlockSecret: rawUnlockSecret }),
      })
    ).json()) as { localUnlockToken: string };
    const unlockedHdrs = {
      ...bearerHdrs,
      "X-Desk-Local-Unlock": unlockJson.localUnlockToken,
      "Content-Type": "application/json",
    };

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;

    // 1) Local navigation request grabs the per-pane mutex first (holds it ~180ms while read/send runs)
    const navPromise = fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", keys: ["down"], confirmed: true, requestId: "r1-h5-nav" }),
    });
    await new Promise((r) => setTimeout(r, 25));

    // 2) Remote unlocked private approval arrives while mutex is held (passes route check, queues on pane mutex)
    const queuedApprovalPromise = fetch(
      `${env.remoteBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`,
      {
        method: "POST",
        headers: unlockedHdrs,
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r1-h5-approve" }),
      }
    );
    await new Promise((r) => setTimeout(r, 25));

    // 3) Device locks via DELETE /api/local-unlock WHILE the approval is still queued behind the pane mutex!
    const lockRes = await fetch(`${env.remoteBase}/api/local-unlock`, {
      method: "DELETE",
      headers: bearerHdrs,
    });
    expect(lockRes.status).toBe(200);

    const [navRes, queuedRes] = await Promise.all([navPromise, queuedApprovalPromise]);
    expect(navRes.status).toBe(200);
    expect(queuedRes.status).toBe(403);
    expect(await queuedRes.json()).toMatchObject({ delivered: false, refused: true, reason: "unauthorized" });

    // Only the local ["down"] navigation key ran; ZERO ["enter"] approval key was sent!
    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && (c[1] === "send-keys" || c[1] === "send-text"));
    expect(sendCalls).toEqual([["pane", "send-keys", "wT1:p1", "down"]]);
  });

  it("Astra HIGH #6: restore_audio skips fallback BlackHole restore when audio-restore.json belongs to a live sibling PID", async () => {
    const tmpDir = makeTempDir("desk-v2-r1-foreign-pid-");
    const nativeCfg = defaultNativeCliConfig();
    let currentInput = "BlackHole 2ch";
    let currentOutput = "BlackHole 16ch";
    const execCalls: string[][] = [];

    writeAudioRestoreState(tmpDir, {
      active: true,
      pid: 777777, // distinct live sibling process PID
      sessionId: "sibling-sess-1",
      nonce: "sibling-nonce-1",
      paneId: "w2D:p8S",
      previousOutput: "MacBook Pro Speakers",
      startedAt: Date.now(),
    });

    const mockDeps: NativeCliExecDeps = {
      platform: "darwin",
      isPidAlive: (pid) => pid === 777777,
      accessExecutable: () => true,
      execFile: async (_file, args) => {
        execCalls.push([...args]);
        if (args[0] === "-c" && args[2] === "input") return { stdout: `${currentInput}\n`, stderr: "" };
        if (args[0] === "-c" && args[2] === "output") return { stdout: `${currentOutput}\n`, stderr: "" };
        if (args[0] === "desk") {
          currentInput = "External Microphone";
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "-s" && args[2] === "-t" && args[3] === "output" && args[1]) {
          currentOutput = args[1];
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    };

    expect(await recoverStaleAudioStateDetailed(tmpDir, nativeCfg, mockDeps)).toBe("skipped_live");

    const demo = buildDemoFixture();
    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());
    const voiceCfg: VoiceConfig = {
      enabled: true,
      engine: "native_cli",
      idleResetS: 360,
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      gemini: {
        model: "gemini-2.5-flash-native-audio-preview",
        voiceName: "Aoede",
        apiKeyEnv: "GEMINI_API_KEY",
        apiKeyFile: null,
        keychainService: "unused",
        wsUrl: "wss://example.invalid",
      },
      lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 10 },
      nativeCli: nativeCfg,
    };
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      store,
      fixture: demo,
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: tmpDir, store, fixtureDecisions: [] });
    const voice = makeVoiceService({
      cfg: voiceCfg,
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => ({
        schemaVersion: "desk-v2-1",
        generatedAt: Date.now(),
        port: 8765,
        herdrOnline: true,
        herdrError: null,
        spaces: demo.spaces,
        decisions: [],
        permissions: [],
        rolloverCandidates: [],
        voice: { engine: "native_cli", label: "Engine C", ready: true, isCloud: true, audioOut: "pcm16", hint: "ok" },
        telemetry: demo.telemetry,
      }),
      herdr,
      askJake,
      nativeCliDeps: mockDeps,
    });

    const res = await voice.handlePost({ action: "restore_audio" }, "local", "local");
    expect(res.ok).toBe(true);
    expect(res.recovered).toBe(false);
    // Sibling PID's BlackHole route and restore record MUST remain untouched!
    expect(currentInput).toBe("BlackHole 2ch");
    expect(currentOutput).toBe("BlackHole 16ch");
    expect(readAudioRestoreState(tmpDir)?.pid).toBe(777777);
    expect(execCalls.some((c) => c[0] === "desk" || c[0] === "-s")).toBe(false);
  });

  it("Opus MEDIUM #3: VoiceSession queued in controller.acquire() during restore_audio completes promptly with zero deadlock and never switches audio to BlackHole", async () => {
    const tmpDir = makeTempDir("desk-v2-r1-no-deadlock-");
    const nativeCfg = defaultNativeCliConfig();
    const holdEntered = makeDeferred();
    const releaseHold = makeDeferred();
    let switchedToBlackHole = false;

    const mockDeps: NativeCliExecDeps = {
      platform: "darwin",
      switchDelayMs: 5,
      accessExecutable: () => true,
      execFile: async (_file, args) => {
        if (args[0] === "list") {
          return {
            stdout: JSON.stringify([
              { id: 1, name: "BlackHole 2ch", inputChannels: 2, outputChannels: 2 },
              { id: 2, name: "BlackHole 16ch", inputChannels: 16, outputChannels: 16 },
            ]),
            stderr: "",
          };
        }
        if (args[0] === "-c" && args[2] === "input") return { stdout: "External Microphone\n", stderr: "" };
        if (args[0] === "-c" && args[2] === "output") return { stdout: "External Headphones\n", stderr: "" };
        if (args[0] === "roam" && args[1]?.includes("BlackHole")) {
          switchedToBlackHole = true;
        }
        return { stdout: "", stderr: "" };
      },
      spawnBridge: () => {
        const proc = new FakeBridgeProcess();
        queueMicrotask(() => proc.emitReady());
        return proc as unknown as ChildProcess;
      },
    };

    const demo = buildDemoFixture();
    const voiceCfg: VoiceConfig = {
      enabled: true,
      engine: "native_cli",
      idleResetS: 360,
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      gemini: {
        model: "gemini-2.5-flash-native-audio-preview",
        voiceName: "Aoede",
        apiKeyEnv: "GEMINI_API_KEY",
        apiKeyFile: null,
        keychainService: "unused",
        wsUrl: "wss://example.invalid",
      },
      lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 10 },
      nativeCli: nativeCfg,
    };
    const controller = createNativeCliController({ stateDir: tmpDir, nativeCfg, deps: mockDeps });
    const store = createSqliteEventStore(":memory:");
    const cfg = await Effect.runPromise(loadConfig({ port: 0, stateDir: tmpDir, voice: voiceCfg }));
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      store,
      fixture: demo,
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: tmpDir, store, fixtureDecisions: [] });
    const rollover = makeRolloverAdapter({ seatsDir: tmpDir, store, fixtureMode: true });
    let srvRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: voiceCfg,
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
      nativeCliController: controller,
      nativeCliDeps: mockDeps,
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
    cleanupHandles.push(async () => {
      await srv.close();
      store.close();
    });

    const base = `http://127.0.0.1:${port}`;
    const postHdrs = { "Content-Type": "application/json", Origin: base };

    // Mint a ticket, then hold opChain BEFORE attaching the WS so the session's eng.open() blocks in acquire()
    const sessJson = (await (
      await fetch(`${base}/api/voice`, {
        method: "POST",
        headers: postHdrs,
        body: JSON.stringify({ action: "session", spaceKey: spaceKey("ATHENA") }),
      })
    ).json()) as { ok: boolean; ticket: string };
    expect(sessJson.ok).toBe(true);

    const holdOp = controller.runSerialized(async () => {
      holdEntered.resolve();
      await releaseHold.promise;
    });
    await holdEntered.promise;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voicews`, [VOICE_SUBPROTOCOL, `desk-ticket-${sessJson.ticket}`], {
      headers: { Origin: base },
    });
    cleanupHandles.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    await new Promise((r) => setTimeout(r, 20));

    // Fire restore_audio while the attached WS session is queued behind holdOp in controller.acquire()
    const stopPromise = voice.handlePost({ action: "restore_audio" }, "local", "local");
    await new Promise((r) => setTimeout(r, 20));

    // Release holdOp -> both holdOp and restore_audio MUST settle promptly without deadlock!
    releaseHold.resolve();
    await holdOp;
    const stopRes = await Promise.race([
      stopPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("restore_audio deadlocked")), 2000)),
    ]);
    expect(stopRes.ok).toBe(true);
    expect(switchedToBlackHole).toBe(false);
    expect(controller.getActiveSession()).toBeNull();
  });

  it("Opus MEDIUM #4 + LOW #3: SendPromptResponse schema accepts new reason values and demo fixture permission reply succeeds", async () => {
    for (const reason of ["prompt_changed", "prompt_already_answered", "unauthorized", "blocked_by_permission"]) {
      const decoded = Schema.decodeUnknownSync(SendPromptResponse)({
        delivered: false,
        paneId: "wT1:p1",
        refused: true,
        reason,
        error: `test ${reason}`,
      });
      expect(decoded.reason).toBe(reason);
    }

    const tmpDir = makeTempDir("desk-v2-r1-demo-perm-");
    const fixture = buildDemoFixture();
    const store = createSqliteEventStore(":memory:");
    const cfg = await Effect.runPromise(loadConfig({ port: 0, stateDir: tmpDir }));
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      store,
      fixture,
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: tmpDir, store, fixtureDecisions: fixture.decisions });
    const rollover = makeRolloverAdapter({ seatsDir: tmpDir, store, fixtureMode: true });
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
    cleanupHandles.push(async () => {
      await srv.close();
      store.close();
    });

    const base = `http://127.0.0.1:${port}`;
    const demoPerm = srv.getSnapshot().permissions[0]!;
    expect(demoPerm.promptFingerprint).toMatch(/^[0-9a-f]{12}$/);
    const demoRes = await fetch(`${base}/api/permissions/${encodeURIComponent(demoPerm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({
        paneId: demoPerm.paneId,
        responseText: "allow_once",
        confirmed: true,
        requestId: "demo-perm-1",
      }),
    });
    expect(demoRes.status).toBe(200);
    expect(await demoRes.json()).toMatchObject({ delivered: true, paneId: demoPerm.paneId });
  });
});

describe("Round 2 Review Hardening: Astra R2 HIGH #1-#5", () => {
  const codexUnhighlighted = [
    "Would you like to run the following command?",
    "  pnpm test",
    "1) Yes, proceed (y)",
    "2) Yes, and don't ask again for commands that start with pnpm (p)",
    "3) No, and tell Codex what to do differently (esc)",
  ].join("\n");

  const codexHighlightedIdentical = codexUnhighlighted.replace("1) Yes, proceed (y)", "❯ 1) Yes, proceed (y)");

  const ynPrivatePrompt = "Confirm private tax submission? [y/N]";

  it("Astra R2 HIGH #1: fallback Enter is NOT fired when an identical follow-up prompt P2 appears with a bumped state_change_seq, and pane stays blocked", async () => {
    const tmpDir = makeTempDir("desk-v2-r2-h1-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    // P1 is unhighlighted Codex menu at seq 10; after digit "1", an IDENTICAL prompt P2 appears
    // with option 1 highlighted and bumped seq 11 (status briefly reports "working" or "blocked")
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        agent: "codex",
        status: "blocked",
        seq: 10,
        screen: codexUnhighlighted,
        nextScreenAfterSend: codexHighlightedIdentical,
        nextStatusAfterSend: "blocked",
        nextSeqAfterSend: 11,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const permP1 = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    const replyRes = await fetch(`${env.localBase}/api/permissions/${encodeURIComponent(permP1.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ action: "option", optionKey: "1", requestId: "r2-h1-opt1" }),
    });
    expect(replyRes.status).toBe(200);
    expect(await replyRes.json()).toEqual({
      delivered: true,
      paneId: "wT1:p1",
      sentKeys: ["1"],
      mode: "tui_option",
    });

    // ONLY ["1"] was sent; fallback ["enter"] MUST NOT fire against bumped-seq P2!
    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && c[1] === "send-keys");
    expect(sendCalls).toEqual([["pane", "send-keys", "wT1:p1", "1"]]);

    // Pane MUST stay in blockedPermissionPaneIds so sendPrompt refuses with 409!
    const sendRes = await fetch(`${env.localBase}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", text: "Do not type into P2", requestId: "r2-h1-send" }),
    });
    expect(sendRes.status).toBe(409);
    expect(await sendRes.json()).toMatchObject({ blockedByPermission: true, reason: "blocked_by_permission" });
  });

  it("Astra R2 HIGH #2: refuses confirming reply fail-closed (409) when live Herdr omits state_change_seq instead of falling back to cached snapshot seq", async () => {
    const tmpDir = makeTempDir("desk-v2-r2-h2-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 20,
        screen: codexHighlightedIdentical,
        omitLiveSeq: true,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    // Snapshot had state_change_seq: 20 (stored in runtimeState.paneStateSeqs), but live `agent list`
    // and `agent get` both omit `state_change_seq` -> MUST refuse with 409 and send ZERO keys!
    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    const replyRes = await fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r2-h2-1" }),
    });
    expect(replyRes.status).toBe(409);
    expect(await replyRes.json()).toMatchObject({ delivered: false, refused: true, reason: "prompt_changed" });

    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && (c[1] === "send-keys" || c[1] === "send-text"));
    expect(sendCalls).toEqual([]);
  });

  it("Astra R2 HIGH #3: paired SQLite device forgotten during c.req.json() on a PUBLIC remote prompt is refused with 403 and sends zero keys", async () => {
    const tmpDir = makeTempDir("desk-v2-r2-h3-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: codexHighlightedIdentical,
        privatePane: false,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const devKey = "sqlite-device-key-r2-h3-1234567890abcdef";
    env.store.upsertDevice("dev-ios-h3", "iPhone", devKey, Date.now() + 86_400_000);
    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;

    // Start POST /api/permissions/:id/respond on a PUBLIC remote prompt and pause inside c.req.json()
    const paused = makePausedJsonPost({
      port: env.remotePort,
      path: `/api/permissions/${encodeURIComponent(perm.id)}/respond`,
      headers: {
        Host: env.tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
        Authorization: `Bearer ${devKey}`,
      },
      body: { paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r2-h3-pub" },
    });
    await new Promise((r) => setTimeout(r, 30));

    // Forget the paired SQLite device while the request is paused inside c.req.json()!
    env.store.forgetDevice("dev-ios-h3");
    env.remoteSrv.sweepRevokedSessions("dev-ios-h3");

    paused.finishBody();
    const res = await paused.response;
    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({ delivered: false, refused: true, reason: "unauthorized" });

    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && (c[1] === "send-keys" || c[1] === "send-text"));
    expect(sendCalls).toEqual([]);
  });

  it("keeps an open connection when its session token expires, and closes it when the device is forgotten or paired again", async () => {
    const tmpDir = makeTempDir("desk-v2-session-expiry-");
    const statePath = path.join(tmpDir, "state.json");
    fs.writeFileSync(
      statePath,
      JSON.stringify({ status: "blocked", seq: 1, screen: codexHighlightedIdentical, privatePane: false })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath: path.join(tmpDir, "calls.jsonl") });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });
    const hardwareKeys = { devicePublicKey: "device-key", biometricPublicKey: "face-id-key" };
    const pair = (rawKey: string) =>
      env.store.upsertDevice("dev-hw", "iPhone", rawKey, Date.now() + 86_400_000, null, hardwareKeys);
    const connect = async (token: string, rawKey: string, ttlMs: number) => {
      env.store.upsertDeviceSession(hashDeviceKey(token), "dev-hw", hashDeviceKey(rawKey), Date.now() + ttlMs, 8);
      const ws = new WebSocket(`ws://127.0.0.1:${env.remotePort}/api/ws`, {
        headers: {
          Host: env.tailnet.host,
          "Tailscale-User-Login": "owner@example.com",
          Authorization: `Bearer ${token}`,
        },
      });
      cleanupHandles.push(() => ws.terminate());
      const closed = new Promise<number>((resolve) => ws.once("close", resolve));
      await new Promise((resolve, reject) => {
        ws.once("message", resolve);
        ws.once("error", reject);
      });
      return { ws, closed };
    };

    const firstKey = "static-pairing-key-1-1234567890abcdef";
    const token = "session-token-1-1234567890abcdef";
    pair(firstKey);
    const first = await connect(token, firstKey, 400);
    await new Promise((r) => setTimeout(r, 450));

    // The token no longer opens a connection, but the one it opened stays, also once the record is pruned.
    await expect(connect(token, firstKey, -1)).rejects.toThrow("401");
    env.remoteSrv.sweepRevokedSessions();
    env.store.pruneDeviceSessions(Date.now(), 0);
    env.remoteSrv.sweepRevokedSessions();
    const pong = new Promise<string>((resolve) => {
      first.ws.on("message", (raw) => raw.toString().includes('"pong"') && resolve("pong"));
    });
    first.ws.send(JSON.stringify({ type: "ping" }));
    expect(await Promise.race([pong, first.closed])).toBe("pong");

    // Paired again: the old connection belongs to the old key.
    const secondKey = "static-pairing-key-2-1234567890abcdef";
    pair(secondKey);
    env.remoteSrv.sweepRevokedSessions();
    expect(await first.closed).toBe(4401);

    const second = await connect("session-token-2-1234567890abcdef", secondKey, 60_000);
    env.store.forgetDevice("dev-hw");
    env.remoteSrv.sweepRevokedSessions();
    expect(await second.closed).toBe(4401);
  });

  it("Astra R2 HIGH #4: revoking remote unlock during send-text aborts send-keys (Enter), returns 403, and preserves blockedPermissionPaneIds", async () => {
    const tmpDir = makeTempDir("desk-v2-r2-h4-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: ynPrivatePrompt,
        privatePane: true,
        sendTextDelayMs: 140,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const rawDeviceKey = "native-bearer-key-r2-h4-1234567890abcdef";
    const rawUnlockSecret = "faceid-secret-r2-h4-1234567890abcdef";
    env.store.upsertDevice("dev-ios-h4", "iPhone", rawDeviceKey, Date.now() + 86_400_000, rawUnlockSecret);
    const bearerHdrs = {
      Host: env.tailnet.host,
      "Tailscale-User-Login": "owner@example.com",
      Authorization: `Bearer ${rawDeviceKey}`,
    };
    const unlockJson = (await (
      await fetch(`${env.remoteBase}/api/local-unlock`, {
        method: "POST",
        headers: { ...bearerHdrs, "Content-Type": "application/json" },
        body: JSON.stringify({ localUnlockSecret: rawUnlockSecret }),
      })
    ).json()) as { localUnlockToken: string };

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;

    // Send custom text reply on [y/N] prompt -> executes `pane send-text` (140ms) THEN `pane send-keys enter`
    const replyPromise = fetch(`${env.remoteBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: {
        ...bearerHdrs,
        "X-Desk-Local-Unlock": unlockJson.localUnlockToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        paneId: "wT1:p1",
        responseText: "use --dry-run",
        confirmed: true,
        requestId: "r2-h4-custom",
      }),
    });

    // Wait until `send-text` has started (logged to calls.jsonl) then revoke unlock BEFORE `send-keys`!
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      if (fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes('"send-text"')) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const lockRes = await fetch(`${env.remoteBase}/api/local-unlock`, {
      method: "DELETE",
      headers: bearerHdrs,
    });
    expect(lockRes.status).toBe(200);

    const replyRes = await replyPromise;
    expect(replyRes.status).toBe(403);
    expect(await replyRes.json()).toMatchObject({ delivered: false, refused: true, reason: "unauthorized" });

    // `send-text` ran, but `send-keys` (Enter) MUST NOT have been invoked!
    const calls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[]);
    expect(calls.some((c) => c[0] === "pane" && c[1] === "send-text")).toBe(true);
    expect(calls.some((c) => c[0] === "pane" && c[1] === "send-keys")).toBe(false);

    // Pane MUST remain blocked in blockedPermissionPaneIds
    const sendCheck = await fetch(`${env.localBase}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", text: "Ping", requestId: "r2-h4-send" }),
    });
    expect(sendCheck.status).toBe(409);
  });

  it("Astra R2 HIGH #5: timed-out confirming send marks prompt consumed so queued second tap gets 409 prompt_already_answered and sends zero second keys", async () => {
    const tmpDir = makeTempDir("desk-v2-r2-h5-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: codexHighlightedIdentical,
        sendDelayMs: 60,
        failSendKeysTimeout: true,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;

    // Two concurrent taps with distinct requestIds: first hits send-keys timeout (504 uncertain),
    // second MUST get 409 prompt_already_answered and NEVER fire a second send-keys!
    const [r1, r2] = await Promise.all([
      fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: env.localBase },
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r2-h5-t1" }),
      }),
      fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: env.localBase },
        body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r2-h5-t2" }),
      }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([409, 504]);
    const bodies = [await r1.json(), await r2.json()] as Array<Record<string, unknown>>;
    expect(bodies.some((b) => b.uncertain === true)).toBe(true);
    expect(bodies.some((b) => b.reason === "prompt_already_answered")).toBe(true);

    // Exactly ONE `pane send-keys` attempt occurred across both requests
    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && c[1] === "send-keys");
    expect(sendCalls).toEqual([["pane", "send-keys", "wT1:p1", "enter"]]);
  });
});

describe("Round 3 Review Hardening: Astra R3 HIGH #1-#5", () => {
  const codexUnhighlighted = [
    "Would you like to run the following command?",
    "  pnpm test",
    "1) Yes, proceed (y)",
    "2) Yes, and don't ask again for commands that start with pnpm (p)",
    "3) No, and tell Codex what to do differently (esc)",
  ].join("\n");

  const codexHighlighted1 = codexUnhighlighted.replace("1) Yes, proceed (y)", "❯ 1) Yes, proceed (y)");

  it("Astra R3 HIGH #1: missing initial state_change_seq suppresses fallback Enter, returns 504 uncertain, keeps pane blocked, and marks prompt consumed", async () => {
    const tmpDir = makeTempDir("desk-v2-r3-h1-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    // Snapshot + live reads ALL omit state_change_seq -> effectiveStateSeq === "".
    // After digit "1", screen highlights option 1 with matching fingerprint (normally eligible for fallback Enter),
    // but without effectiveStateSeq the instance cannot be verified -> MUST NOT send fallback Enter and MUST return 504 uncertain!
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        agent: "codex",
        status: "blocked",
        omitAllSeq: true,
        screen: codexUnhighlighted,
        nextScreenAfterSend: codexHighlighted1,
        nextStatusAfterSend: "blocked",
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    const r1 = await fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ action: "option", optionKey: "1", requestId: "r3-h1-1" }),
    });
    expect(r1.status).toBe(504);
    expect(await r1.json()).toMatchObject({
      delivered: false,
      uncertain: true,
      sentKeys: ["1"],
    });

    // NO fallback Enter was sent!
    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && c[1] === "send-keys");
    expect(sendCalls).toEqual([["pane", "send-keys", "wT1:p1", "1"]]);

    // Prompt was marked consumed so a retry with a fresh requestId gets 409 prompt_already_answered
    const r2 = await fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ action: "option", optionKey: "1", requestId: "r3-h1-2" }),
    });
    expect(r2.status).toBe(409);
    expect(await r2.json()).toMatchObject({ reason: "prompt_already_answered" });

    // Pane MUST stay blocked
    const sendCheck = await fetch(`${env.localBase}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", text: "Ping", requestId: "r3-h1-send" }),
    });
    expect(sendCheck.status).toBe(409);
  });

  it("Astra R3 HIGH #2: post-send agent get omitting state_change_seq on a matching blocked screen returns 504 uncertain (not delivered:true), skips fallback Enter, and keeps pane blocked", async () => {
    const tmpDir = makeTempDir("desk-v2-r3-h2-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    // Initial snapshot + agent list have seq: 15, but post-send `agent get` omits state_change_seq
    // while screen stays blocked with matching fingerprint!
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        agent: "codex",
        status: "blocked",
        seq: 15,
        omitPostSeq: true,
        screen: codexUnhighlighted,
        nextScreenAfterSend: codexHighlighted1,
        nextStatusAfterSend: "blocked",
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    const r1 = await fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ action: "option", optionKey: "1", requestId: "r3-h2-1" }),
    });
    expect(r1.status).toBe(504);
    expect(await r1.json()).toMatchObject({
      delivered: false,
      uncertain: true,
      sentKeys: ["1"],
    });

    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && c[1] === "send-keys");
    expect(sendCalls).toEqual([["pane", "send-keys", "wT1:p1", "1"]]);

    const sendCheck = await fetch(`${env.localBase}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", text: "Ping", requestId: "r3-h2-send" }),
    });
    expect(sendCheck.status).toBe(409);
  });

  it("Astra R3 HIGH #3: remote reply queued behind pane mutex is refused 403 with zero keys if space flips to local:true while waiting", async () => {
    const tmpDir = makeTempDir("desk-v2-r3-h3-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: codexHighlighted1,
        privatePane: false,
        sendDelayMs: 140,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const devKey = "sqlite-device-key-r3-h3-1234567890abcdef";
    env.store.upsertDevice("dev-ios-r3-h3", "iPhone", devKey, Date.now() + 86_400_000);
    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;

    // 1) Start a local navigation key (`down`) that holds the per-pane mutex for ~140ms
    const localHold = fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", keys: ["down"], confirmed: true, requestId: "r3-h3-hold" }),
    });
    await new Promise((r) => setTimeout(r, 20));

    // 2) While mutex is held, queue a remote confirming reply from a LOCKED remote device (space is currently public!)
    const remoteQueued = fetch(`${env.remoteBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: {
        Host: env.tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
        Authorization: `Bearer ${devKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r3-h3-remote" }),
    });
    await new Promise((r) => setTimeout(r, 25));

    // 3) Flip the space to private (`local: true`) in the live snapshot BEFORE the mutex releases!
    const currentSnap = env.remoteSrv.getSnapshot();
    env.remoteSrv.pushExternalSnapshot({
      ...currentSnap,
      spaces: currentSnap.spaces.map((s) => ({
        ...s,
        local: true,
        panes: s.panes.map((p) => ({ ...p, local: true })),
      })),
    });

    const [holdRes, remoteRes] = await Promise.all([localHold, remoteQueued]);
    expect(holdRes.status).toBe(200);
    expect(remoteRes.status).toBe(403);
    expect(await remoteRes.json()).toMatchObject({ delivered: false, refused: true, reason: "unauthorized" });

    // Only the local navigation key (`down`) was sent; ZERO approving keys from the queued remote reply!
    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && c[1] === "send-keys");
    expect(sendCalls).toEqual([["pane", "send-keys", "wT1:p1", "down"]]);
  });

  it("Astra R3 HIGH #4: legacy_v1 device removed or expired during body read on a public prompt is refused 403 with zero keys sent", async () => {
    const tmpDir = makeTempDir("desk-v2-r3-h4-");
    const v1WebDir = path.join(tmpDir, "web");
    fs.mkdirSync(v1WebDir, { recursive: true, mode: 0o700 });
    const v1DevicesPath = path.join(v1WebDir, "devices.json");
    const legacyKey = "legacy-v1-cookie-key-r3-h4-1234567890abcdef";
    const writeV1Devices = (devices: Array<Record<string, unknown>>) => {
      fs.writeFileSync(v1DevicesPath, JSON.stringify({ devices }, null, 2), { mode: 0o600 });
      fs.chmodSync(v1DevicesPath, 0o600);
    };
    writeV1Devices([
      {
        id: "dev-v1-h4",
        label: "Legacy iPhone",
        sha256: hashDeviceKey(legacyKey),
        created: Math.floor(Date.now() / 1000) - 60,
        last_used: Math.floor(Date.now() / 1000),
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
    ]);

    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: codexHighlighted1,
        privatePane: false,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr, deskV1StateDir: tmpDir });

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;

    // Start POST with legacy_v1 `desk=` cookie and pause inside c.req.json()
    const paused = makePausedJsonPost({
      port: env.remotePort,
      path: `/api/permissions/${encodeURIComponent(perm.id)}/respond`,
      headers: {
        Host: env.tailnet.host,
        Origin: `https://${env.tailnet.host}`,
        "Tailscale-User-Login": "owner@example.com",
        Cookie: `desk=${legacyKey}`,
      },
      body: { paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r3-h4-v1" },
    });
    await new Promise((r) => setTimeout(r, 30));

    // Expire/remove the legacy_v1 device from devices.json while request is paused in c.req.json()!
    writeV1Devices([
      {
        id: "dev-v1-h4",
        label: "Legacy iPhone",
        sha256: hashDeviceKey(legacyKey),
        created: Math.floor(Date.now() / 1000) - 7200,
        last_used: Math.floor(Date.now() / 1000) - 3600,
        expires: Math.floor(Date.now() / 1000) - 10,
      },
    ]);

    paused.finishBody();
    const res = await paused.response;
    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({ delivered: false, refused: true, reason: "unauthorized" });

    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && (c[1] === "send-keys" || c[1] === "send-text"));
    expect(sendCalls).toEqual([]);
  });

  it("Astra R3 HIGH #5: legacy stale audio recovery preserves a newer session's audio-restore.json written while recovery is in flight", async () => {
    const tmpDir = makeTempDir("desk-v2-r3-h5-");
    const legacyStartedAt = Date.now() - 60_000;
    // Write a legacy audio-restore.json (no sessionId, no nonce, dead PID 999998)
    writeAudioRestoreState(tmpDir, {
      active: true,
      pid: 999998,
      paneId: "wLegacy:p1",
      previousOutput: "MacBook Pro Speakers",
      previousInput: "External Microphone",
      startedAt: legacyStartedAt,
    });

    let newSessionWritten = false;
    const cfg = defaultNativeCliConfig();
    const status = await recoverStaleAudioStateDetailed(tmpDir, cfg, {
      isPidAlive: () => false,
      execFile: async (_file, args) => {
        // Simulate a new session writing a fresh audio-restore.json right in the middle of stale recovery!
        if (!newSessionWritten && args.includes("desk")) {
          newSessionWritten = true;
          writeAudioRestoreState(tmpDir, {
            active: true,
            pid: process.pid,
            sessionId: "new-live-sess-r3",
            nonce: "new-nonce-r3",
            paneId: "wLive:p1",
            previousOutput: "AirPods Pro",
            previousInput: "AirPods Pro",
            startedAt: Date.now(),
          });
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(status).toBe("recovered");
    expect(newSessionWritten).toBe(true);

    // The new session's audio-restore.json MUST still be intact on disk!
    const after = readAudioRestoreState(tmpDir);
    expect(after).not.toBeNull();
    expect(after?.sessionId).toBe("new-live-sess-r3");
    expect(after?.nonce).toBe("new-nonce-r3");
    expect(after?.paneId).toBe("wLive:p1");

    // Direct legacyMatch call also refuses to unlink the new session's record, and lockfile is cleaned up
    expect(
      clearAudioRestoreState(tmpDir, { legacyMatch: { pid: 999998, startedAt: legacyStartedAt } })
    ).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "audio-restore.lock"))).toBe(false);

    // Cleaning up with the true sessionId + nonce succeeds
    expect(
      clearAudioRestoreState(tmpDir, { sessionId: "new-live-sess-r3", nonce: "new-nonce-r3" })
    ).toBe(true);
    expect(readAudioRestoreState(tmpDir)).toBeNull();
  });
});

describe("Round 4 Review Hardening: Opus R4 HIGH #1, MEDIUM #2/#3, and Astra R4 HIGH #1-#5", () => {
  const codexHighlighted1 = [
    "Would you like to run the following command?",
    "  pnpm test",
    "❯ 1) Yes, proceed (y)",
    "  2) Yes, and don't ask again for commands that start with pnpm (p)",
    "  3) No, and tell Codex what to do differently (esc)",
  ].join("\n");

  it("Opus R4 HIGH #1: explicit shift+tab and tab require matching prompt identity (409 without hash, zero keys sent)", async () => {
    const tmpDir = makeTempDir("desk-v2-r4-opus-h1-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: codexHighlighted1,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    for (const key of ["shift+tab", "tab"] as const) {
      const r = await fetch(`${env.localBase}/api/permissions/perm-wT1%3Ap1/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: env.localBase },
        body: JSON.stringify({ paneId: "wT1:p1", keys: [key], confirmed: true, requestId: `r4-nohash-${key}` }),
      });
      expect(r.status).toBe(409);
      expect(await r.json()).toMatchObject({ delivered: false, refused: true, reason: "prompt_changed" });
    }

    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && c[1] === "send-keys");
    expect(sendCalls).toEqual([]);
  });

  it("Astra R4 HIGH #1: bumps state_change_seq during readVisiblePaneScreen -> refuses fail-closed with 409 and sends zero keys", async () => {
    const tmpDir = makeTempDir("desk-v2-r4-h1-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 30,
        screen: codexHighlighted1,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    // Arm the mock so `pane read` bumps `state_change_seq` from 30 -> 31 while keeping identical text!
    const st = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
    st.bumpSeqOnNextRead = true;
    fs.writeFileSync(statePath, JSON.stringify(st));

    const r = await fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r4-h1-seqbump" }),
    });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ delivered: false, refused: true, reason: "prompt_changed" });

    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && (c[1] === "send-keys" || c[1] === "send-text"));
    expect(sendCalls).toEqual([]);
  });

  it("Astra R4 HIGH #2: empty post-send screen while status is blocked returns 504 uncertain and preserves blockedPermissionPaneIds", async () => {
    const tmpDir = makeTempDir("desk-v2-r4-h2-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: codexHighlighted1,
        nextScreenAfterSend: "   \n  ",
        nextStatusAfterSend: "blocked",
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    const r = await fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r4-h2-empty" }),
    });
    expect(r.status).toBe(504);
    expect(await r.json()).toMatchObject({ delivered: false, uncertain: true });

    // blockedPermissionPaneIds MUST remain intact
    const sendCheck = await fetch(`${env.localBase}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", text: "Ping", requestId: "r4-h2-send" }),
    });
    expect(sendCheck.status).toBe(409);
  });

  it("Astra R4 HIGH #3: rotating a device's token hash for the same deviceId during body read causes 403 with zero keys sent (both sqlite and legacy_v1)", async () => {
    const tmpDir = makeTempDir("desk-v2-r4-h3-");
    const v1WebDir = path.join(tmpDir, "web");
    fs.mkdirSync(v1WebDir, { recursive: true, mode: 0o700 });
    const v1DevicesPath = path.join(v1WebDir, "devices.json");
    const oldV1Key = "legacy-v1-old-key-r4-h3-1234567890abcdef";
    const newV1Key = "legacy-v1-NEW-key-r4-h3-abcdef1234567890";
    const writeV1 = (rawKey: string) => {
      fs.writeFileSync(
        v1DevicesPath,
        JSON.stringify(
          {
            devices: [
              {
                id: "dev-rotated-v1",
                label: "Legacy iPhone",
                sha256: hashDeviceKey(rawKey),
                created: Math.floor(Date.now() / 1000) - 60,
                last_used: Math.floor(Date.now() / 1000),
                expires: Math.floor(Date.now() / 1000) + 3600,
              },
            ],
          },
          null,
          2
        ),
        { mode: 0o600 }
      );
      fs.chmodSync(v1DevicesPath, 0o600);
    };
    writeV1(oldV1Key);

    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        status: "blocked",
        seq: 1,
        screen: codexHighlighted1,
        privatePane: false,
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr, deskV1StateDir: tmpDir });

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;

    // Case A: legacy_v1 key rotated in devices.json under the SAME deviceId while paused in c.req.json()
    const pausedV1 = makePausedJsonPost({
      port: env.remotePort,
      path: `/api/permissions/${encodeURIComponent(perm.id)}/respond`,
      headers: {
        Host: env.tailnet.host,
        Origin: `https://${env.tailnet.host}`,
        "Tailscale-User-Login": "owner@example.com",
        Cookie: `desk=${oldV1Key}`,
      },
      body: { paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r4-h3-v1-rot" },
    });
    await new Promise((r) => setTimeout(r, 30));
    writeV1(newV1Key); // SAME deviceId, rotated key hash!
    pausedV1.finishBody();
    const resV1 = await pausedV1.response;
    expect(resV1.status).toBe(403);
    expect(resV1.json).toMatchObject({ delivered: false, refused: true, reason: "unauthorized" });

    // Case B: SQLite device key rotated under the SAME deviceId while paused in c.req.json()
    const oldSqKey = "sqlite-old-key-r4-h3-1234567890abcdef";
    const newSqKey = "sqlite-NEW-key-r4-h3-abcdef1234567890";
    env.store.upsertDevice("dev-rotated-sq", "iPhone", oldSqKey, Date.now() + 86_400_000);
    const pausedSq = makePausedJsonPost({
      port: env.remotePort,
      path: `/api/permissions/${encodeURIComponent(perm.id)}/respond`,
      headers: {
        Host: env.tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
        Authorization: `Bearer ${oldSqKey}`,
      },
      body: { paneId: "wT1:p1", responseText: "allow_once", confirmed: true, requestId: "r4-h3-sq-rot" },
    });
    await new Promise((r) => setTimeout(r, 30));
    env.store.upsertDevice("dev-rotated-sq", "iPhone", newSqKey, Date.now() + 86_400_000); // SAME deviceId, rotated key hash!
    pausedSq.finishBody();
    const resSq = await pausedSq.response;
    expect(resSq.status).toBe(403);
    expect(resSq.json).toMatchObject({ delivered: false, refused: true, reason: "unauthorized" });

    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && (c[1] === "send-keys" || c[1] === "send-text"));
    expect(sendCalls).toEqual([]);
  });

  it("Astra R4 HIGH #4/#5 + Opus R4 MEDIUM #2: kernel flock on stable never-unlinked audio-route.lock serializes cross-process audio recovery", async () => {
    const tmpDir = makeTempDir("desk-v2-r4-flock-");
    const lockPath = path.join(tmpDir, "audio-route.lock");
    const events: string[] = [];

    // Spawn a real separate OS process holding fcntl.flock(LOCK_EX) on audio-route.lock
    const holder = spawn(
      "python3",
      [
        "-u",
        "-c",
        [
          "import fcntl, os, sys",
          'fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)',
          "fcntl.flock(fd, fcntl.LOCK_EX)",
          'sys.stdout.write("HELD\\n")',
          "sys.stdout.flush()",
          "sys.stdin.read()",
        ].join("\n"),
        lockPath,
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    );
    await new Promise<void>((resolve, reject) => {
      let buf = "";
      holder.stdout.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        if (buf.includes("HELD\n")) resolve();
      });
      holder.once("error", reject);
      holder.once("exit", (c) => reject(new Error(`holder exited early: ${String(c)}`)));
    });
    const inodeBefore = fs.statSync(lockPath).ino;

    // Start withAudioRouteFileLock while sibling OS process holds LOCK_EX -> MUST wait without blocking event loop!
    let acquired = false;
    const waiterPromise = withAudioRouteFileLock(tmpDir, async () => {
      acquired = true;
      events.push("acquired");
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(acquired).toBe(false);
    events.push("sibling_releasing");

    // Release sibling process lock -> waiter acquires cleanly
    holder.stdin.end();
    await new Promise<void>((resolve) => holder.once("exit", () => resolve()));
    await waiterPromise;

    expect(acquired).toBe(true);
    expect(events).toEqual(["sibling_releasing", "acquired"]);
    // Stable lockfile is NEVER unlinked (same inode!)
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.statSync(lockPath).ino).toBe(inodeBefore);
  });

  it("Opus R4 MEDIUM #3: Face-ID-unlocked remote snapshot preserves real unredacted hashed permission ID while locked remote view gets opaque perm-private id", () => {
    const demo = buildDemoFixture();
    const baseSpace = demo.spaces[0]!;
    const privateSpace = {
      ...baseSpace,
      local: true,
      panes: baseSpace.panes.map((p) => ({ ...p, local: true })),
    };
    const paneId = privateSpace.primaryPaneId ?? privateSpace.panes[0]!.paneId;
    const realHash = hashPermissionPromptFingerprint("approve private command", "7");
    const realId = `perm-${paneId}-${realHash}`;
    const snap = {
      schemaVersion: "desk-v2-1" as const,
      generatedAt: Date.now(),
      port: 8765,
      herdrOnline: true,
      herdrError: null,
      spaces: [privateSpace, ...demo.spaces.slice(1)],
      decisions: [],
      permissions: [
        {
          id: realId,
          spaceKey: privateSpace.spaceKey,
          spaceLabel: privateSpace.label,
          paneId,
          agent: "claude" as const,
          promptText: "Approve private tax upload?",
          kind: "permission" as const,
          detectedAt: new Date().toISOString(),
          local: true,
          options: [],
          allowOther: false,
          promptFingerprint: realHash,
        },
      ],
      rolloverCandidates: [],
      voice: {
        engine: "unconfigured" as const,
        label: "Voice",
        ready: false,
        isCloud: false,
        audioOut: "browser_tts" as const,
        hint: "",
      },
      telemetry: demo.telemetry,
    };

    const lockedSnap = redactSnapshotForRemote(snap, { allowLocalSpaces: false });
    expect(lockedSnap.permissions[0]?.id).toBe(`perm-private-${paneId}`);
    expect(lockedSnap.permissions[0]?.promptFingerprint).toBeUndefined();

    const unlockedSnap = redactSnapshotForRemote(snap, { allowLocalSpaces: true });
    expect(unlockedSnap.permissions[0]?.id).toBe(realId);
    expect(unlockedSnap.permissions[0]?.promptFingerprint).toBe(realHash);
  });
});

describe("Round 5 Review Hardening: Astra R5 HIGH #1-#4 + Opus R5 MEDIUM #4", () => {
  const codexUnhighlighted = [
    "Would you like to run the following command?",
    "  pnpm test",
    "1) Yes, proceed (y)",
    "2) Yes, and don't ask again for commands that start with pnpm (p)",
    "3) No, and tell Codex what to do differently (esc)",
  ].join("\n");

  const codexHighlighted1 = codexUnhighlighted.replace("1) Yes, proceed (y)", "❯ 1) Yes, proceed (y)");

  it("Astra R5 HIGH #1: state_change_seq bump between readPostSendState and pre-fallback re-check skips fallback Enter and returns 504 uncertain", async () => {
    const tmpDir = makeTempDir("desk-v2-r5-h1-");
    const statePath = path.join(tmpDir, "state.json");
    const logPath = path.join(tmpDir, "calls.jsonl");
    // 1st `agent get` (inside readPostSendState) returns seq 10 (matching effectiveStateSeq),
    // 2nd `agent get` (pre-fallback re-check AFTER screen read) bumps to seq 11!
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        agent: "codex",
        status: "blocked",
        seq: 10,
        bumpSeqOnAgentGetCount: 2,
        screen: codexUnhighlighted,
        nextScreenAfterSend: codexHighlighted1,
        nextStatusAfterSend: "blocked",
      })
    );
    const fakeHerdr = makeFakeHerdrScript({ dir: tmpDir, statePath, logPath });
    const env = await startDualPermissionServers({ tmpDir, fakeHerdr });

    const perm = env.localSrv.getSnapshot().permissions.find((p) => p.paneId === "wT1:p1")!;
    const r = await fetch(`${env.localBase}/api/permissions/${encodeURIComponent(perm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ action: "option", optionKey: "1", requestId: "r5-h1-prefb" }),
    });
    expect(r.status).toBe(504);
    expect(await r.json()).toMatchObject({
      delivered: false,
      uncertain: true,
      sentKeys: ["1"],
    });

    // ONLY ["1"] was sent; fallback ["enter"] MUST NOT fire!
    const sendCalls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[])
      .filter((c) => c[0] === "pane" && c[1] === "send-keys");
    expect(sendCalls).toEqual([["pane", "send-keys", "wT1:p1", "1"]]);

    // Pane stays blocked
    const sendCheck = await fetch(`${env.localBase}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.localBase },
      body: JSON.stringify({ paneId: "wT1:p1", text: "Ping", requestId: "r5-h1-send" }),
    });
    expect(sendCheck.status).toBe(409);
  });

  it("Astra R5 HIGH #2 + Opus R5 MEDIUM #4: open refuses when a live sibling owns audio-restore.json, and closeAsync skips restore under a live foreign owner while releasing controller in finally", async () => {
    const tmpDir = makeTempDir("desk-v2-r5-h2-");
    const nativeCfg = defaultNativeCliConfig();
    const demo = buildDemoFixture();
    const athenaSpace = demo.spaces.find((s) => s.isAthena)!;
    const execCalls: Array<{ file: string; args: ReadonlyArray<string> }> = [];

    // (a) Live sibling PID 777777 already owns audio-restore.json -> open() MUST refuse without switching BlackHole!
    writeAudioRestoreState(tmpDir, {
      active: true,
      pid: 777777,
      sessionId: "sibling-live-sess",
      nonce: "sibling-nonce",
      paneId: athenaSpace.primaryPaneId!,
      previousOutput: "MacBook Pro Speakers",
      previousInput: "External Microphone",
      startedAt: Date.now(),
    });

    const bridgeListJson = JSON.stringify([
      { name: nativeCfg.micDevice, inputChannels: 2, outputChannels: 2 },
      { name: nativeCfg.speakerDevice, inputChannels: 16, outputChannels: 16 },
    ]);
    const controllerA = createNativeCliController({
      stateDir: tmpDir,
      nativeCfg,
      deps: {
        platform: "darwin",
        accessExecutable: () => true,
        isPidAlive: (pid) => pid === 777777,
        execFile: async (file, args) => {
          execCalls.push({ file, args });
          if (args[0] === "list") return { stdout: bridgeListJson, stderr: "" };
          return { stdout: "", stderr: "" };
        },
      },
    });
    const makeVoiceCfg = (): VoiceConfig => ({
      engine: "native_cli",
      enabled: true,
      idleResetS: 180,
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      nativeCli: nativeCfg,
    });
    const makeSnap = () => ({
      schemaVersion: "desk-v2-1" as const,
      generatedAt: Date.now(),
      port: 8765,
      herdrOnline: true,
      herdrError: null,
      spaces: demo.spaces,
      decisions: [],
      permissions: [],
      rolloverCandidates: [],
      voice: { engine: "native_cli" as const, label: "Native", ready: true, isCloud: true, audioOut: "pcm16" as const, hint: "" },
      telemetry: demo.telemetry,
    });
    const engineA = new NativeCliVoiceEngine(
      makeVoiceCfg(),
      tmpDir,
      makeSnap,
      controllerA,
      {
        platform: "darwin",
        accessExecutable: () => true,
        isPidAlive: (pid) => pid === 777777,
        execFile: async (file, args) => {
          execCalls.push({ file, args });
          return { stdout: "", stderr: "" };
        },
        spawnBridge: () => {
          const p = new FakeBridgeProcess();
          setTimeout(() => p.emitReady(), 5);
          return p as unknown as ChildProcess;
        },
      }
    );

    await expect(
      engineA.open(
        {
          sessionId: "sess-a",
          origin: "local",
          portKind: "local",
          mode: "live",
          targetSpaceKey: athenaSpace.spaceKey,
          targetPaneId: athenaSpace.primaryPaneId!,
          speakReplies: true,
        },
        () => {}
      )
    ).rejects.toThrow(/already in use by another Live Voice call/i);

    // Zero BlackHole switch calls occurred, sibling record untouched, and controller released!
    expect(execCalls.some((c) => c.args.includes("roam") || c.args.includes(nativeCfg.speakerDevice))).toBe(false);
    expect(readAudioRestoreState(tmpDir)?.sessionId).toBe("sibling-live-sess");
    expect(controllerA.getActiveSession()).toBeNull();

    // (b) Engine B opens cleanly when no live owner exists; then a live foreign PID takes over audio-restore.json
    //     before closeAsync() -> closeAsync() MUST skip restoreMacAudioRoute, preserve the foreign record,
    //     and STILL release controllerB.getActiveSession() via finally!
    clearAudioRestoreState(tmpDir);
    const execCallsB: Array<{ file: string; args: ReadonlyArray<string> }> = [];
    const controllerB = createNativeCliController({
      stateDir: tmpDir,
      nativeCfg,
      deps: {
        platform: "darwin",
        accessExecutable: () => true,
        isPidAlive: (pid) => pid === 888888,
        execFile: async (_file, args) => {
          if (args[0] === "list") return { stdout: bridgeListJson, stderr: "" };
          return { stdout: "", stderr: "" };
        },
      },
    });
    const engineB = new NativeCliVoiceEngine(
      makeVoiceCfg(),
      tmpDir,
      makeSnap,
      controllerB,
      {
        platform: "darwin",
        accessExecutable: () => true,
        isPidAlive: (pid) => pid === 888888,
        execFile: async (file, args) => {
          execCallsB.push({ file, args });
          if (args.includes("-c") && args.includes("output")) return { stdout: "MacBook Pro Speakers\n", stderr: "" };
          if (args.includes("-c") && args.includes("input")) return { stdout: "External Microphone\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        spawnBridge: () => {
          const p = new FakeBridgeProcess();
          setTimeout(() => p.emitReady(), 5);
          return p as unknown as ChildProcess;
        },
      }
    );

    await engineB.open(
      {
        sessionId: "sess-b",
        origin: "local",
        portKind: "local",
        mode: "live",
        targetSpaceKey: athenaSpace.spaceKey,
        targetPaneId: athenaSpace.primaryPaneId!,
        speakReplies: true,
      },
      () => {}
    );
    expect(controllerB.getActiveSession()?.sessionId).toBe("sess-b");

    // Another live Desk process (PID 888888) now owns audio-restore.json
    writeAudioRestoreState(tmpDir, {
      active: true,
      pid: 888888,
      sessionId: "foreign-live-sess-b",
      nonce: "foreign-nonce-b",
      paneId: athenaSpace.primaryPaneId!,
      previousOutput: "AirPods Pro",
      previousInput: "AirPods Pro",
      startedAt: Date.now(),
    });
    const callsBeforeClose = execCallsB.length;
    await engineB.closeAsync();

    // closeAsync MUST NOT run `micScript desk` or `SwitchAudioSource -s` against foreign live owner!
    const callsDuringClose = execCallsB.slice(callsBeforeClose);
    expect(callsDuringClose.some((c) => c.args.includes("desk") || c.args.includes("-s"))).toBe(false);
    expect(readAudioRestoreState(tmpDir)?.sessionId).toBe("foreign-live-sess-b");
    expect(controllerB.getActiveSession()).toBeNull();
  });

  it("Astra R5 HIGH #3: withAudioRouteFileLock fails closed (rejects without running callback) when python3 binary is missing", async () => {
    const tmpDir = makeTempDir("desk-v2-r5-h3-");
    let ran = false;
    await expect(
      withAudioRouteFileLock(
        tmpDir,
        async () => {
          ran = true;
        },
        { pythonBin: "/nonexistent/path/to/python3-missing-r5" }
      )
    ).rejects.toThrow(/Unable to acquire cross-process kernel flock/i);
    expect(ran).toBe(false);
  });

  it("Astra R5 HIGH #4: rotating a device's token hash under the same deviceId during POST /api/files/resolve body read returns 403 with zero inline content or token", async () => {
    const tmpDir = makeTempDir("desk-v2-r5-h4-");
    const sampleFile = path.join(tmpDir, "secret-notes.md");
    fs.writeFileSync(sampleFile, "# TOP SECRET BODY SHOULD NOT LEAK\n");

    const store = createSqliteEventStore(":memory:");
    const tailnet = {
      enabled: true,
      port: 0,
      host: "desk.example.ts.net",
      https: true,
      logins: ["owner@example.com"],
      deviceDays: 30,
    };
    const cfg = await Effect.runPromise(
    loadConfig({ port: 0, tailnet, security: { requireHardwareKeys: false, localLockMode: "background" } })
  );
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet });
    const filePreview = createFilePreviewService({ allowedRoots: [tmpDir] });
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      store,
      fixture: buildDemoFixture(),
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: tmpDir, store, fixtureDecisions: [] });
    const rollover = makeRolloverAdapter({ seatsDir: tmpDir, store, fixtureMode: true });
    let srvRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
    });
    const srv = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice, filePreview },
      { portKind: "remote", pollMs: 0 }
    );
    srvRef = srv;
    const remotePort = await listenServer(srv.server);
    cleanupHandles.push(async () => {
      await srv.close();
      store.close();
    });

    const oldKey = "ios-old-bearer-key-r5-h4-1234567890abcdef";
    const newKey = "ios-NEW-bearer-key-r5-h4-abcdef1234567890";
    const unlockSecret = "faceid-secret-r5-h4-1234567890abcdef";
    store.upsertDevice("dev-r5-h4", "iPhone", oldKey, Date.now() + 86_400_000, unlockSecret);

    const unlockRes = await fetch(`http://127.0.0.1:${remotePort}/api/local-unlock`, {
      method: "POST",
      headers: {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
        Authorization: `Bearer ${oldKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ localUnlockSecret: unlockSecret }),
    });
    expect(unlockRes.status).toBe(200);
    const { localUnlockToken } = (await unlockRes.json()) as { localUnlockToken: string };

    // Start POST /api/files/resolve and pause inside c.req.json()
    const paused = makePausedJsonPost({
      port: remotePort,
      path: "/api/files/resolve",
      headers: {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
        Authorization: `Bearer ${oldKey}`,
        "X-Desk-Local-Unlock": localUnlockToken,
      },
      body: { path: sampleFile },
    });
    await new Promise((r) => setTimeout(r, 30));

    // Rotate device pairing key under the EXACT SAME deviceId while request body is paused!
    store.upsertDevice("dev-r5-h4", "iPhone", newKey, Date.now() + 86_400_000, unlockSecret);

    paused.finishBody();
    const res = await paused.response;
    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({ ok: false, locked: true });
    expect(res.json.content).toBeUndefined();
    expect(res.json.token).toBeUndefined();
    expect(filePreview.size()).toBe(0);
  });
});
