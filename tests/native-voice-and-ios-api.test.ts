import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  buildDemoFixture,
  createDeskServer,
  createNativeCliController,
  createSqliteEventStore,
  defaultNativeCliConfig,
  invalidateMacAudioRouteCache,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  NativeCliVoiceEngine,
  normalizeRestoreOutput,
  readAudioRestoreState,
  readMacAudioRoute,
  recoverStaleAudioState,
  REMOTE_REDACTED_FEED_TEXT,
  spaceKey,
  validateNativeCliTarget,
  writeAudioRestoreState,
  type DeskServerHandle,
  type NativeCliExecDeps,
  type VoiceConfig,
} from "@desk-v2/server";
import { packAudioFrame, unpackAudioFrame, VOICE_SUBPROTOCOL, type Space } from "@desk-v2/schema";
import { removeTempDir, waitFor } from "./support/sync.js";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  invalidateMacAudioRouteCache();
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

async function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

async function nativeHttpPostJson(
  port: number,
  urlPath: string,
  headers: Record<string, string>,
  body: Record<string, unknown>
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
          });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

class FakeBridgeProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  readonly receivedStdin: Buffer[] = [];

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      this.receivedStdin.push(Buffer.from(chunk));
    });
  }

  emitReady(): void {
    this.stderr.write(JSON.stringify({ event: "ready", input: "BlackHole 16ch", output: "BlackHole 2ch" }) + "\n");
  }

  emitAudioPcm16(samples: Int16Array): void {
    const buf = Buffer.allocUnsafe(samples.length * 2);
    for (let i = 0; i < samples.length; i++) {
      buf.writeInt16LE(samples[i]!, i * 2);
    }
    this.stdout.write(buf);
  }

  crash(code = 1): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit("close", code, null);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    if (this.exitCode === null) {
      this.exitCode = 0;
      queueMicrotask(() => {
        this.emit("close", 0, typeof signal === "string" ? signal : "SIGTERM");
      });
    }
    return true;
  }
}

function makeNativeSpaces(): Space[] {
  const demo = buildDemoFixture();
  const spaces: Space[] = demo.spaces.map((s) => ({
    ...s,
    panes: s.panes.map((p) => ({ ...p })),
    feed: s.feed.map((f) => ({ ...f })),
    artifacts: s.artifacts.map((a) => ({ ...a })),
  }));
  const now = Date.now();
  // Add a protected DESK workspace (shell), an idle claude-only workspace, and a private local:true Space
  spaces.push({
    spaceKey: spaceKey("DESK"),
    workspaceId: "w4D",
    number: 99,
    label: "DESK",
    isAthena: false,
    focused: false,
    local: false,
    status: "working",
    summary: "Desk v2 server",
    checklist: [],
    checklistSource: "live",
    ctxPct: null,
    activeOffload: null,
    paneCount: 1,
    tabCount: 1,
    openDecisionCount: 0,
    blockedCount: 0,
    primaryPaneId: "w4D:p1",
    panes: [
      {
        paneId: "w4D:p1",
        workspaceId: "w4D",
        tabId: "w4D:t1",
        title: "desk-v2",
        agent: "shell",
        role: null,
        status: "working",
        cwd: "/Users/alice/Code/desk-v2",
        local: false,
        ctxPct: null,
        quota5h: null,
        quotaWk: null,
        model: null,
        focused: false,
        updatedAt: now,
      },
    ],
    feed: [],
    artifacts: [],
    updatedAt: now,
  });
  spaces.push({
    spaceKey: spaceKey("CLAUDE-ONLY"),
    workspaceId: "w9C",
    number: 5,
    label: "CLAUDE-ONLY",
    isAthena: false,
    focused: false,
    local: false,
    status: "idle",
    summary: "Claude pane",
    checklist: [],
    checklistSource: "live",
    ctxPct: 12,
    activeOffload: null,
    paneCount: 1,
    tabCount: 1,
    openDecisionCount: 0,
    blockedCount: 0,
    primaryPaneId: "w9C:p1",
    panes: [
      {
        paneId: "w9C:p1",
        workspaceId: "w9C",
        tabId: "w9C:t1",
        title: "claude-lead",
        agent: "claude",
        role: "coordinator",
        status: "idle",
        cwd: "/Users/alice/Code/demo",
        local: false,
        ctxPct: 12,
        quota5h: null,
        quotaWk: null,
        model: "claude-opus-5",
        focused: false,
        updatedAt: now,
      },
    ],
    feed: [],
    artifacts: [],
    updatedAt: now,
  });
  spaces.push({
    spaceKey: spaceKey("PERSONAL TAX"),
    workspaceId: "w9T",
    number: 6,
    label: "PERSONAL TAX",
    isAthena: false,
    focused: false,
    local: true,
    status: "idle",
    summary: "Private personal tax workspace",
    checklist: [],
    checklistSource: "live",
    ctxPct: 20,
    activeOffload: null,
    paneCount: 1,
    tabCount: 1,
    openDecisionCount: 0,
    blockedCount: 0,
    primaryPaneId: "w9T:p1",
    panes: [
      {
        paneId: "w9T:p1",
        workspaceId: "w9T",
        tabId: "w9T:t1",
        title: "tax-lead",
        agent: "agy",
        role: "coordinator",
        status: "idle",
        cwd: "/Users/alice/Documents/Tax",
        local: true,
        ctxPct: 20,
        quota5h: null,
        quotaWk: null,
        model: "Gemini 4 Neon (XHigh)",
        focused: false,
        updatedAt: now,
      },
    ],
    feed: [
      {
        id: "f-tax-1",
        paneId: "w9T:p1",
        role: "assistant",
        text: "Private 2026 tax return summary $42,000",
        at: new Date(now).toISOString(),
        local: true,
      },
    ],
    artifacts: [
      {
        id: "art-tax-1",
        spaceKey: spaceKey("PERSONAL TAX"),
        kind: "markdown",
        title: "TAX-2026.md",
        relativePath: "TAX-2026.md",
        sizeBytes: 128,
        updatedAt: now,
        local: true,
      },
    ],
    updatedAt: now,
  });
  return spaces;
}

const ATHENA_KEY = spaceKey("ATHENA");
const DESK_V2_KEY = spaceKey("DESK V2");
const DESK_PROT_KEY = spaceKey("DESK");
const CLAUDE_ONLY_KEY = spaceKey("CLAUDE-ONLY");
const PERSONAL_TAX_KEY = spaceKey("PERSONAL TAX");

describe("Phase 2 Engine C (native_cli), Interactive Terminal API, Bearer Auth, Face-ID Unlock, Space Lifecycle", () => {
  it("validates agy-only targets, normalizes restore output, and recovers SIGKILL audio-restore.json", async () => {
    const spaces = makeNativeSpaces();

    // Accepts live agy pane
    const okAthena = validateNativeCliTarget(spaces, ATHENA_KEY, null, true);
    expect(okAthena.ok).toBe(true);
    if (okAthena.ok) expect(okAthena.target.paneId).toBe("w2D:p8S");

    // Refuses claude-only pane
    const badClaude = validateNativeCliTarget(spaces, CLAUDE_ONLY_KEY, null, true);
    expect(badClaude.ok).toBe(false);
    expect(badClaude).toMatchObject({ errorCode: "unsupported_agent", foundAgent: "claude", spaceLabel: "CLAUDE-ONLY" });
    if (!badClaude.ok) expect(badClaude.error).toMatch(/because it runs Claude, not Gemini/);

    // Refuses explicit shell pane
    const badShell = validateNativeCliTarget(spaces, null, "w4D:p1", true);
    expect(badShell.ok).toBe(false);
    expect(badShell).toMatchObject({ errorCode: "unsupported_agent", foundAgent: "shell" });
    if (!badShell.ok) expect(badShell.error).toMatch(/isn't available in terminal sessions/);

    // Refuses private local:true Space
    const badPrivate = validateNativeCliTarget(spaces, PERSONAL_TAX_KEY, null, true);
    expect(badPrivate.ok).toBe(false);
    if (!badPrivate.ok) expect(badPrivate.error).toMatch(/private local/i);
    expect(badPrivate).toMatchObject({ errorCode: "private_space" });
    expect(badPrivate).not.toHaveProperty("spaceLabel");

    // normalizeRestoreOutput guards against BlackHole or unsafe device names
    expect(normalizeRestoreOutput("External Headphones", "External Headphones")).toBe("External Headphones");
    expect(normalizeRestoreOutput("BlackHole 16ch", "External Headphones")).toBe("External Headphones");
    expect(normalizeRestoreOutput("BlackHole 2ch", "External Headphones")).toBe("External Headphones");
    expect(normalizeRestoreOutput("-evil", "External Headphones")).toBe("External Headphones");
    expect(normalizeRestoreOutput("", "External Headphones")).toBe("External Headphones");

    // Crash recovery on startup from audio-restore.json
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-restore-"));
    cleanupHandles.push(() => removeTempDir(tmpDir));

    writeAudioRestoreState(tmpDir, {
      active: true,
      pid: 99999,
      paneId: "w2D:p8S",
      previousOutput: "MacBook Pro Speakers",
      startedAt: Date.now() - 5000,
    });
    const st = fs.statSync(path.join(tmpDir, "audio-restore.json"));
    expect(st.mode & 0o077).toBe(0);
    expect(readAudioRestoreState(tmpDir)?.paneId).toBe("w2D:p8S");

    const calls: Array<{ file: string; args: ReadonlyArray<string> }> = [];
    const nativeCfg = defaultNativeCliConfig();
    // Skips recovery if recorded PID is still alive (sibling process safety)
    const skippedAlive = await recoverStaleAudioState(tmpDir, nativeCfg, {
      isPidAlive: () => true,
      execFile: async (file, args) => {
        calls.push({ file, args });
        return { stdout: "", stderr: "" };
      },
    });
    expect(skippedAlive).toBe(false);
    expect(calls.length).toBe(0);

    const recovered = await recoverStaleAudioState(tmpDir, nativeCfg, {
      isPidAlive: () => false,
      execFile: async (file, args) => {
        calls.push({ file, args });
        return { stdout: "", stderr: "" };
      },
    });
    expect(recovered).toBe(true);
    expect(calls.map((c) => c.args)).toEqual([
      ["pane", "send-keys", "w2D:p8S", "f7"],
      ["desk"],
      ["-s", "MacBook Pro Speakers", "-t", "output"],
    ]);
    expect(readAudioRestoreState(tmpDir)).toBeNull();

    // Tampered 0644 restore file is ignored fail-closed
    const restoreFile = path.join(tmpDir, "audio-restore.json");
    fs.writeFileSync(restoreFile, JSON.stringify({ active: true, pid: 1, paneId: "w2D:p8S", previousOutput: "X", startedAt: 1 }));
    fs.chmodSync(restoreFile, 0o644);
    expect(readAudioRestoreState(tmpDir)).toBeNull();
  });

  it("runs Engine C full duplex audio, Space switch (f7->f6), singleton lock + takeover, silence gate, and crash restore", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-engine-c-"));
    cleanupHandles.push(() => removeTempDir(tmpDir));

    const execCalls: Array<{ file: string; args: ReadonlyArray<string> }> = [];
    let currentInput = "External Microphone";
    let currentOutput = "External Headphones";
    const bridges: FakeBridgeProcess[] = [];

    const mockDeps: NativeCliExecDeps = {
      platform: "darwin",
      switchDelayMs: 10,
      speakEndDebounceMs: 40,
      accessExecutable: () => true,
      execFile: async (file, args) => {
        execCalls.push({ file, args });
        if (args[0] === "list") {
          return {
            stdout: JSON.stringify([
              { id: 1, name: "BlackHole 2ch", inputChannels: 2, outputChannels: 2, sampleRate: 48000 },
              { id: 2, name: "BlackHole 16ch", inputChannels: 16, outputChannels: 16, sampleRate: 48000 },
            ]),
            stderr: "",
          };
        }
        if (args[0] === "-c" && args[2] === "input") return { stdout: `${currentInput}\n`, stderr: "" };
        if (args[0] === "-c" && args[2] === "output") return { stdout: `${currentOutput}\n`, stderr: "" };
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
        bridges.push(proc);
        queueMicrotask(() => proc.emitReady());
        return proc as unknown as ChildProcess;
      },
    };

    const demo = buildDemoFixture();
    const fixture = { ...demo, spaces: makeNativeSpaces() };
    const store = createSqliteEventStore(":memory:");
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
        wsUrl: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
      },
      lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 10 },
      nativeCli: defaultNativeCliConfig(),
    };

    const cfg = await Effect.runPromise(loadConfig({ port: 0, stateDir: tmpDir, voice: voiceCfg }));
    const herdr = makeHerdrAdapter({
      deskV1StateDir: "/tmp/desk-v2-unused",
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: "Alice",
      privacy: { shareableRoots: [os.homedir(), "/Users/alice/Code"], allowSyntheticPaths: true },
      store,
      fixture,
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: "/tmp/desk-v2-unused",
      store,
      fixtureDecisions: fixture.decisions,
    });
    const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });

    let srvRef: DeskServerHandle | null = null;
    const controller = createNativeCliController({
      stateDir: tmpDir,
      nativeCfg: voiceCfg.nativeCli!,
      deps: mockDeps,
    });
    const voice = makeVoiceService({
      cfg: voiceCfg,
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
      nativeCliController: controller,
      nativeCliDeps: mockDeps,
      engineFactory: (c) =>
        new NativeCliVoiceEngine(c, tmpDir, () => srvRef!.getSnapshot(), controller, mockDeps),
    });

    const pre = http.createServer();
    const chosenPort = await listenServer(pre);
    await new Promise<void>((r) => pre.close(() => r()));

    const guard = makeSecurityGuard({ localPort: chosenPort, devOrigins: [], tailnet: cfg.tailnet });
    const srv = createDeskServer(
      { cfg: { ...cfg, port: chosenPort }, guard, store, herdr, askJake, rollover, voice },
      { portKind: "local", pollMs: 0 }
    );
    srvRef = srv;
    await srv.refreshSnapshot();
    await new Promise<void>((resolve, reject) => {
      srv.server.once("error", reject);
      srv.server.listen(chosenPort, "127.0.0.1", () => resolve());
    });
    cleanupHandles.push(async () => {
      await srv.close();
      store.close();
    });

    const base = `http://127.0.0.1:${chosenPort}`;
    const postHdrs = { "Content-Type": "application/json", Origin: base };

    // GET /api/voice reports engine native_cli, ready:true, agy-only targets, and audioRoute
    const statusRes = await fetch(`${base}/api/voice`);
    const statusJson = (await statusRes.json()) as {
      engine: { engine: string; ready: boolean };
      audioRoute: { input: string; output: string; blackholeActive: boolean };
      targets: Array<{ spaceKey: string }>;
    };
    expect(statusJson.engine.engine).toBe("native_cli");
    expect(statusJson.engine.ready).toBe(true);
    expect(statusJson.audioRoute.input).toBe("External Microphone");
    expect(statusJson.audioRoute.output).toBe("External Headphones");
    expect(statusJson.audioRoute.blackholeActive).toBe(false);
    expect(statusJson.targets.some((t) => t.spaceKey === ATHENA_KEY)).toBe(true);
    expect(statusJson.targets.some((t) => t.spaceKey === CLAUDE_ONLY_KEY)).toBe(false);
    expect(statusJson.targets.some((t) => t.spaceKey === PERSONAL_TAX_KEY)).toBe(false);

    // Refuses claude-only and private Spaces on POST /api/voice
    const badClaudeRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: postHdrs,
      body: JSON.stringify({ action: "session", spaceKey: CLAUDE_ONLY_KEY }),
    });
    const badClaudeJson = (await badClaudeRes.json()) as { ok: boolean; error?: string };
    expect(badClaudeJson.ok).toBe(false);

    const badPrivRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: postHdrs,
      body: JSON.stringify({ action: "session", spaceKey: PERSONAL_TAX_KEY }),
    });
    expect(((await badPrivRes.json()) as { ok: boolean }).ok).toBe(false);

    // Start valid Engine C session on ATHENA
    const sess1Res = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: postHdrs,
      body: JSON.stringify({ action: "session", spaceKey: ATHENA_KEY, mode: "live" }),
    });
    const sess1 = (await sess1Res.json()) as { ok: boolean; ticket: string };
    expect(sess1.ok).toBe(true);

    const ws1Events: Array<Record<string, unknown>> = [];
    const ws1Audio: Buffer[] = [];
    const ws1 = new WebSocket(`ws://127.0.0.1:${chosenPort}/api/voicews`, [VOICE_SUBPROTOCOL, `desk-ticket-${sess1.ticket}`], {
      headers: { Origin: base },
    });
    await new Promise<void>((resolve, reject) => {
      ws1.once("error", reject);
      ws1.on("message", (data, isBin) => {
        if (isBin) {
          ws1Audio.push(Buffer.from(data as Buffer));
          return;
        }
        const ev = JSON.parse(data.toString()) as Record<string, unknown>;
        ws1Events.push(ev);
        if (ev.type === "ready") resolve();
      });
    });

    // Verify BlackHole switched, audio-restore.json persisted, and F6 sent to ATHENA pane
    expect(currentInput).toBe("BlackHole 2ch");
    expect(currentOutput).toBe("BlackHole 16ch");
    expect(readAudioRestoreState(tmpDir)?.paneId).toBe("w2D:p8S");
    expect(execCalls.some((c) => c.args.join(" ") === "pane send-keys w2D:p8S f6")).toBe(true);
    expect(bridges.length).toBe(1);

    // Mac audio route telemetry now shows blackholeActive: true
    const activeRoute = await readMacAudioRoute(voiceCfg.nativeCli!.switchAudioBin, {
      execFile: mockDeps.execFile,
      platform: "darwin",
      forceRefresh: true,
    });
    expect(activeRoute.blackholeActive).toBe(true);

    // Bidirectional audio: client -> bridge stdin
    const micSamples = new Uint8Array([10, 0, 20, 0, 30, 0, 40, 0]);
    ws1.send(packAudioFrame(micSamples, 16000));
    await waitFor(
      () => Buffer.concat(bridges[0]!.receivedStdin).length >= micSamples.length,
      "the mic frame to reach the bridge"
    );
    expect(Buffer.concat(bridges[0]!.receivedStdin)).toEqual(Buffer.from(micSamples));

    // Silence on BlackHole 16ch does NOT trigger "speaking" or spam audio frames
    bridges[0]!.emitAudioPcm16(new Int16Array(160));
    // Frames arrive in order, so anything the silence set off is here before the answer to a later ping.
    await new Promise((r) => setImmediate(r));
    ws1.send(JSON.stringify({ type: "ping" }));
    await waitFor(() => ws1Events.some((e) => e.type === "pong"), "the pong after the silence");
    expect(ws1Audio.length).toBe(0);
    expect(ws1Events.some((e) => e.type === "state" && e.state === "speaking")).toBe(false);

    // Real speech signal triggers "speaking", forwards 24kHz audio frame, then debounces back to "listening"
    const speech = new Int16Array(160);
    for (let i = 0; i < speech.length; i++) speech[i] = 4000;
    bridges[0]!.emitAudioPcm16(speech);
    await waitFor(() => {
      const seen = ws1Events.filter((e) => e.type === "state").map((e) => e.state);
      return ws1Audio.length > 0 && seen.includes("speaking") && seen[seen.length - 1] === "listening";
    }, "the speech frame, then speaking and listening again");
    expect(ws1Audio.length).toBeGreaterThan(0);
    expect(unpackAudioFrame(new Uint8Array(ws1Audio[0]!)).sampleRate).toBe(24000);
    expect(ws1Events.some((e) => e.type === "state" && e.state === "speaking")).toBe(true);
    const states = ws1Events.filter((e) => e.type === "state").map((e) => e.state);
    expect(states[states.length - 1]).toBe("listening");

    // Space switch: refuse claude-only without dropping active session
    ws1.send(JSON.stringify({ type: "set_target", spaceKey: CLAUDE_ONLY_KEY }));
    await waitFor(() => ws1Events.some((e) => e.code === "no_target"), "the refusal of the claude-only Space");
    expect(ws1Events.some((e) => e.type === "error" && e.code === "no_target")).toBe(true);
    expect(readAudioRestoreState(tmpDir)?.paneId).toBe("w2D:p8S");

    // Space switch to another live agy Space (DESK V2 -> w3A:p1): f7 old -> f6 new
    ws1.send(JSON.stringify({ type: "set_target", spaceKey: DESK_V2_KEY }));
    // The server sends `target` once the whole switch is done.
    await waitFor(() => ws1Events.some((e) => e.type === "target"), "the Space switch to finish");
    expect(execCalls.some((c) => c.args.join(" ") === "pane send-keys w2D:p8S f7")).toBe(true);
    expect(execCalls.some((c) => c.args.join(" ") === "pane send-keys w3A:p1 f6")).toBe(true);
    expect(readAudioRestoreState(tmpDir)?.paneId).toBe("w3A:p1");

    // Singleton lock refuses second client without takeover
    const busyRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: postHdrs,
      body: JSON.stringify({ action: "session", spaceKey: ATHENA_KEY }),
    });
    const busyJson = (await busyRes.json()) as { ok: boolean; busy?: boolean };
    expect(busyJson.ok).toBe(false);
    expect(busyJson.busy).toBe(true);

    // Takeover cleanly closes ws1 (f7 + restores audio) and starts session 2
    const ws1Closed = new Promise<void>((resolve) => ws1.once("close", () => resolve()));
    const takeRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: postHdrs,
      body: JSON.stringify({ action: "session", spaceKey: ATHENA_KEY, takeover: true }),
    });
    const takeJson = (await takeRes.json()) as { ok: boolean; ticket: string };
    expect(takeJson.ok).toBe(true);
    await ws1Closed;
    expect(currentInput).toBe("External Microphone");
    expect(currentOutput).toBe("External Headphones");

    // Connect session 2 and simulate unexpected bridge crash -> must restore desk audio automatically
    const ws2Events: Array<Record<string, unknown>> = [];
    const ws2 = new WebSocket(`ws://127.0.0.1:${chosenPort}/api/voicews`, [VOICE_SUBPROTOCOL, `desk-ticket-${takeJson.ticket}`], {
      headers: { Origin: base },
    });
    await new Promise<void>((resolve, reject) => {
      ws2.once("error", reject);
      ws2.on("message", (data, isBin) => {
        if (isBin) return;
        const ev = JSON.parse(data.toString()) as Record<string, unknown>;
        ws2Events.push(ev);
        if (ev.type === "ready") resolve();
      });
    });
    expect(currentInput).toBe("BlackHole 2ch");
    // Two for session 1, which got a new bridge when it moved to another Space, and one for session 2.
    expect(bridges.length).toBe(3);

    bridges[2]!.crash(1);
    await waitFor(
      () =>
        ws2Events.some((e) => e.code === "native_bridge_crashed") &&
        readAudioRestoreState(tmpDir) === null &&
        currentInput === "External Microphone" &&
        currentOutput === "External Headphones",
      "the crash report and the restored desk audio"
    );
    expect(ws2Events.some((e) => e.type === "error" && e.code === "native_bridge_crashed")).toBe(true);
    expect(currentInput).toBe("External Microphone");
    expect(currentOutput).toBe("External Headphones");
    expect(readAudioRestoreState(tmpDir)).toBeNull();
    ws2.close();
  });

  it("supports Bearer auth, Face-ID local:true text/terminal unlock with voice hard-blocked, terminal WS/input, and Space lifecycle", async () => {
    const demo = buildDemoFixture();
    const fixture = {
      ...demo,
      spaces: makeNativeSpaces(),
      terminals: {
        ...demo.terminals,
        "w2D:p8S": `\x1b[32mREADY\x1b[0m \x1b]52;c;evil\x07\x1b[2J\u009b31mC1\u009d0;title secret=${["sk", "ant", "api03", "12345678901234567890"].join("-")} \u202eBIDI`,
        "w9T:p1": "\x1b[31mPRIVATE TAX TERMINAL\x1b[0m balance=$42,000",
      },
      artifactContents: {
        ...demo.artifactContents,
        "art-tax-1": {
          ok: true,
          id: "art-tax-1",
          kind: "markdown",
          title: "TAX-2026.md",
          local: true,
          content: "# Personal Tax 2026\nBalance: $42,000",
        },
      },
    };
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
    const herdr = makeHerdrAdapter({
      deskV1StateDir: "/tmp/desk-v2-unused",
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: "Alice",
      privacy: { shareableRoots: [os.homedir(), "/Users/alice/Code"], allowSyntheticPaths: true },
      store,
      fixture,
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: "/tmp/desk-v2-unused",
      store,
      fixtureDecisions: fixture.decisions,
    });
    const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });

    let remoteSrvRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      getSnapshot: () => remoteSrvRef!.getSnapshot(),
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
        onDeviceRevoked: (id) => remoteSrvRef?.sweepRevokedSessions(id),
      },
      { portKind: "local", pollMs: 0 }
    );
    const remoteSrv = createDeskServer(
      { cfg: { ...cfg, port: localPort }, guard, store, herdr, askJake, rollover, voice },
      { portKind: "remote", pollMs: 0 }
    );
    remoteSrvRef = remoteSrv;

    await localSrv.refreshSnapshot();
    await remoteSrv.refreshSnapshot();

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

    const localBase = `http://127.0.0.1:${localPort}`;
    const remoteBase = `http://127.0.0.1:${remotePort}`;

    // 1a) Browser claim (default / Sec-Fetch-Mode) does NOT return raw token or localUnlockSecret (HttpOnly preserved)
    const browserPairRes = await fetch(`${localBase}/api/devices/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localBase },
      body: JSON.stringify({ label: "Safari Browser" }),
    });
    const browserPairJson = (await browserPairRes.json()) as { ok: boolean; code: string };
    const browserClaimRes = await fetch(`${remoteBase}/api/claim`, {
      method: "POST",
      headers: {
        Host: tailnet.host,
        Origin: `https://${tailnet.host}`,
        "Tailscale-User-Login": "owner@example.com",
        "Sec-Fetch-Mode": "cors",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ code: browserPairJson.code, returnToken: true }),
    });
    expect(browserClaimRes.status).toBe(200);
    const browserClaimJson = (await browserClaimRes.json()) as { ok: boolean; token?: string; localUnlockSecret?: string };
    expect(browserClaimJson.ok).toBe(true);
    expect(browserClaimJson.token).toBeUndefined();
    expect(browserClaimJson.localUnlockSecret).toBeUndefined();

    // 1b) Create pairing code on local Mac, native iOS claim (returnToken: true, no Sec-Fetch-*) -> returns token + localUnlockSecret
    const pairRes = await fetch(`${localBase}/api/devices/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localBase },
      body: JSON.stringify({ label: "My iPhone SwiftUI" }),
    });
    const pairJson = (await pairRes.json()) as { ok: boolean; code: string };
    expect(pairJson.ok).toBe(true);

    const claimRes = await nativeHttpPostJson(
      remotePort,
      "/api/claim",
      {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
      },
      { code: pairJson.code, label: "iPhone 16 Pro", returnToken: true }
    );
    expect(claimRes.status).toBe(200);
    expect(claimRes.headers["cache-control"]).toBe("no-store");
    const claimJson = claimRes.json as {
      ok: boolean;
      token: string;
      localUnlockSecret: string;
      device: { id: string };
    };
    expect(claimJson.ok).toBe(true);
    expect(claimJson.token.length).toBeGreaterThan(20);
    expect(claimJson.localUnlockSecret.length).toBeGreaterThan(20);

    // 2) Native iOS Bearer headers (NO Origin header!) work for GET, POST, DELETE, WS; Cookie still enforces Origin
    const bearerHdrs = {
      Host: tailnet.host,
      "Tailscale-User-Login": "owner@example.com",
      Authorization: `Bearer ${claimJson.token}`,
    };

    // Cookie without Origin on POST is STILL blocked (CSRF defense intact)
    const cookieNoOrigin = await fetch(`${remoteBase}/api/terminal/w2D:p8S/input`, {
      method: "POST",
      headers: {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
        Cookie: `desk_v2=${claimJson.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ keys: ["enter"] }),
    });
    expect(cookieNoOrigin.status).toBe(403);

    // Conflicting Cookie + Bearer is rejected
    const conflictRes = await fetch(`${remoteBase}/api/snapshot`, {
      headers: { ...bearerHdrs, Cookie: `desk_v2=other-key-value` },
    });
    expect(conflictRes.status).toBe(403);

    // Bearer with bogus Origin is rejected
    const badOriginBearer = await fetch(`${remoteBase}/api/snapshot`, {
      headers: { ...bearerHdrs, Origin: "https://evil.example" },
    });
    expect(badOriginBearer.status).toBe(403);

    // 3) Default remote Bearer snapshot & endpoints REDACT local:true Spaces
    const defaultSnapRes = await fetch(`${remoteBase}/api/snapshot`, { headers: bearerHdrs });
    expect(defaultSnapRes.status).toBe(200);
    const defaultSnap = (await defaultSnapRes.json()) as { spaces: Space[] };
    const defaultPriv = defaultSnap.spaces.find((s) => s.spaceKey === PERSONAL_TAX_KEY)!;
    expect(defaultPriv.feed[0]?.text).toBe(REMOTE_REDACTED_FEED_TEXT);

    const lockedTerm = await fetch(`${remoteBase}/api/terminal/w9T:p1?format=ansi`, { headers: bearerHdrs });
    expect(lockedTerm.status).toBe(403);

    const lockedArt = await fetch(`${remoteBase}/api/artifacts/art-tax-1`, { headers: bearerHdrs });
    expect(lockedArt.status).toBe(403);

    const lockedPrompt = await fetch(`${remoteBase}/api/prompt`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ paneId: "w9T:p1", text: "Hi", requestId: "p-lock-1" }),
    });
    expect(lockedPrompt.status).toBe(403);

    // 4) Interactive terminal GET (SGR ANSI preserved, OSC/non-SGR stripped, credentials redacted, bidi stripped) + POST allowlist
    const ansiRes = await fetch(`${remoteBase}/api/terminal/w2D:p8S?format=ansi&source=visible`, {
      headers: bearerHdrs,
    });
    expect(ansiRes.status).toBe(200);
    const ansiJson = (await ansiRes.json()) as { ok: boolean; lines: string; format: string; source: string };
    expect(ansiJson.ok).toBe(true);
    expect(ansiJson.format).toBe("ansi");
    expect(ansiJson.source).toBe("visible");
    expect(ansiJson.lines).toContain("\x1b[32mREADY\x1b[0m");
    expect(ansiJson.lines).not.toContain("52;c;evil");
    expect(ansiJson.lines).not.toContain("\x1b[2J");
    expect(ansiJson.lines).not.toContain("\u009b");
    expect(ansiJson.lines).not.toContain("\u009d");
    expect(ansiJson.lines).not.toContain("sk-ant-api03");
    expect(ansiJson.lines).not.toContain("\u202e");

    // Non-numeric lines query does not produce NaN failure
    const nanLinesRes = await fetch(`${remoteBase}/api/terminal/w2D:p8S?format=text&lines=abc`, {
      headers: bearerHdrs,
    });
    expect(nanLinesRes.status).toBe(200);

    // Remote input into DESK workspace / shell pane, job-control keys (ctrl+z/ctrl+d), and '!' shell escape are hard-refused 403
    const deskShellInput = await fetch(`${remoteBase}/api/terminal/w4D:p1/input`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ keys: ["ctrl+c"] }),
    });
    expect(deskShellInput.status).toBe(403);

    const ctrlZInput = await fetch(`${remoteBase}/api/terminal/w2D:p8S/input`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ keys: ["ctrl+z"] }),
    });
    expect(ctrlZInput.status).toBe(403);

    const bangEscapeInput = await fetch(`${remoteBase}/api/terminal/w2D:p8S/input`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ text: " !uname -a", keys: ["enter"] }),
    });
    expect(bangEscapeInput.status).toBe(403);

    const okInput = await fetch(`${remoteBase}/api/terminal/w2D:p8S/input`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "ls -la", keys: ["enter"], requestId: "term-dedupe-1" }),
    });
    expect(okInput.status).toBe(200);
    expect(((await okInput.json()) as { ok: boolean }).ok).toBe(true);
    // Retrying with same requestId returns cached deduped response cleanly
    const dedupeInput = await fetch(`${remoteBase}/api/terminal/w2D:p8S/input`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "ls -la", keys: ["enter"], requestId: "term-dedupe-1" }),
    });
    expect(dedupeInput.status).toBe(200);

    const badKey = await fetch(`${remoteBase}/api/terminal/w2D:p8S/input`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ keys: ["f12"] }),
    });
    expect(badKey.status).toBe(400);

    const badCtrl = await fetch(`${remoteBase}/api/terminal/w2D:p8S/input`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "bad\x1b[2J" }),
    });
    expect(badCtrl.status).toBe(400);

    // 5) Face-ID Local Unlock: wrong secret refused, Cookie refused, valid Bearer + secret returns token
    const badUnlock = await fetch(`${remoteBase}/api/local-unlock`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ localUnlockSecret: "wrong-secret-0123456789" }),
    });
    expect(badUnlock.status).toBe(403);

    const cookieUnlock = await fetch(`${remoteBase}/api/local-unlock`, {
      method: "POST",
      headers: {
        Host: tailnet.host,
        Origin: `https://${tailnet.host}`,
        "Tailscale-User-Login": "owner@example.com",
        Cookie: `desk_v2=${claimJson.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ localUnlockSecret: claimJson.localUnlockSecret }),
    });
    expect(cookieUnlock.status).toBe(403);

    const unlockRes = await fetch(`${remoteBase}/api/local-unlock`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ localUnlockSecret: claimJson.localUnlockSecret }),
    });
    expect(unlockRes.status).toBe(200);
    expect(unlockRes.headers.get("cache-control")).toBe("no-store");
    const unlockJson = (await unlockRes.json()) as { ok: boolean; localUnlockToken: string; expiresAt: number };
    expect(unlockJson.ok).toBe(true);

    const unlockedHdrs = { ...bearerHdrs, "X-Desk-Local-Unlock": unlockJson.localUnlockToken };

    // Unlocked text & terminal endpoints allow local:true Spaces
    const unlockedSnapRes = await fetch(`${remoteBase}/api/snapshot`, { headers: unlockedHdrs });
    expect(unlockedSnapRes.status).toBe(200);
    expect(unlockedSnapRes.headers.get("cache-control")).toBe("no-store");
    const unlockedSnap = (await unlockedSnapRes.json()) as { spaces: Space[] };
    const unlockedPriv = unlockedSnap.spaces.find((s) => s.spaceKey === PERSONAL_TAX_KEY)!;
    expect(unlockedPriv.feed[0]?.text).not.toBe(REMOTE_REDACTED_FEED_TEXT);

    const unlockedTerm = await fetch(`${remoteBase}/api/terminal/w9T:p1?format=ansi`, { headers: unlockedHdrs });
    expect(unlockedTerm.status).toBe(200);
    expect(((await unlockedTerm.json()) as { lines: string }).lines).toContain("PRIVATE TAX TERMINAL");

    const unlockedArt = await fetch(`${remoteBase}/api/artifacts/art-tax-1`, { headers: unlockedHdrs });
    expect(unlockedArt.status).toBe(200);
    expect(((await unlockedArt.json()) as { content: string }).content).toContain("Personal Tax 2026");

    const unlockedPrompt = await fetch(`${remoteBase}/api/prompt`, {
      method: "POST",
      headers: { ...unlockedHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ paneId: "w9T:p1", text: "Check tax file", requestId: "p-unlock-1" }),
    });
    expect(unlockedPrompt.status).toBe(200);

    // CRITICAL SECURITY INVARIANT: /api/voice AND terminal f6/f7 MUST STILL HARD-BLOCK local:true even with valid X-Desk-Local-Unlock!
    const voicePrivRes = await fetch(`${remoteBase}/api/voice`, {
      method: "POST",
      headers: { ...unlockedHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "session", spaceKey: PERSONAL_TAX_KEY }),
    });
    const voicePrivJson = (await voicePrivRes.json()) as { ok: boolean; error?: string };
    expect(voicePrivJson.ok).toBe(false);
    expect(voicePrivJson.error).toMatch(/private local/i);

    const privF6Res = await fetch(`${remoteBase}/api/terminal/w9T:p1/input`, {
      method: "POST",
      headers: { ...unlockedHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ keys: ["f6"] }),
    });
    expect(privF6Res.status).toBe(403);

    // Unlocked WS /api/terminal/w9T:p1/ws streams private ANSI, accepts input, then closes 4403 on DELETE /api/local-unlock
    const termWs = new WebSocket(`ws://127.0.0.1:${remotePort}/api/terminal/w9T:p1/ws?format=ansi`, {
      headers: unlockedHdrs,
    });
    const termFrames: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      termWs.once("error", reject);
      termWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        termFrames.push(msg);
        if (msg.type === "terminal") resolve();
      });
    });
    expect(String(termFrames[0]?.lines)).toContain("PRIVATE TAX TERMINAL");

    const wsInputDone = new Promise<Record<string, unknown>>((resolve) => {
      termWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === "input_result") resolve(msg);
      });
    });
    termWs.send(JSON.stringify({ type: "input", keys: ["ctrl+c"] }));
    const wsInputRes = await wsInputDone;
    expect(wsInputRes.ok).toBe(true);

    // DELETE /api/local-unlock revokes immediately and closes unlocked terminal WS with 4403
    const termCloseCode = new Promise<number>((resolve) => termWs.once("close", (code) => resolve(code)));
    const lockRes = await fetch(`${remoteBase}/api/local-unlock`, {
      method: "DELETE",
      headers: bearerHdrs,
    });
    expect(lockRes.status).toBe(200);
    expect(await termCloseCode).toBe(4403);

    // Subsequent request with revoked unlock header is redacted again
    const relockedTerm = await fetch(`${remoteBase}/api/terminal/w9T:p1`, { headers: unlockedHdrs });
    expect(relockedTerm.status).toBe(403);

    // 6) Space lifecycle endpoints: create, rename (refuse ATHENA & DESK), close (refuse ATHENA, DESK, working unless force:true)
    const createRes = await fetch(`${remoteBase}/api/spaces/create`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "IOS-APP", cwd: path.join(os.homedir(), "Code/desk-ios") }),
    });
    expect(createRes.status).toBe(200);
    expect(((await createRes.json()) as { ok: boolean; label: string }).label).toBe("IOS-APP");

    // Create refuses private cwd AND absolute brief paths remotely
    const createPrivRes = await fetch(`${remoteBase}/api/spaces/create`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "TAX-NEW", cwd: path.join(os.homedir(), "Documents/Tax") }),
    });
    expect(createPrivRes.status).toBe(400);

    const createBriefPathRes = await fetch(`${remoteBase}/api/spaces/create`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({
        label: "BRIEF-PATH",
        cwd: path.join(os.homedir(), "Code/desk-ios"),
        brief: path.join(os.homedir(), ".ssh/id_ed25519"),
      }),
    });
    expect(createBriefPathRes.status).toBe(400);

    // Rename normal Space succeeds; ATHENA and DESK refused 403
    const renameOk = await fetch(`${remoteBase}/api/spaces/${CLAUDE_ONLY_KEY}/rename`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "CLAUDE-RENAMED" }),
    });
    expect(renameOk.status).toBe(200);

    const renameAthena = await fetch(`${remoteBase}/api/spaces/${ATHENA_KEY}/rename`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "NOPE" }),
    });
    expect(renameAthena.status).toBe(403);

    const renameDesk = await fetch(`${remoteBase}/api/spaces/${DESK_PROT_KEY}/rename`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "NOPE" }),
    });
    expect(renameDesk.status).toBe(403);

    // Close ATHENA / DESK hard-refused even with force:true
    for (const protectedKey of [ATHENA_KEY, DESK_PROT_KEY]) {
      const closeProt = await fetch(`${remoteBase}/api/spaces/${protectedKey}/close`, {
        method: "POST",
        headers: { ...bearerHdrs, "Content-Type": "application/json" },
        body: JSON.stringify({ force: true }),
      });
      expect(closeProt.status).toBe(403);
    }

    // Close working Space (DESK V2) refused 409 without force:true, allowed 200 with force:true
    const closeWorkingNoForce = await fetch(`${remoteBase}/api/spaces/${DESK_V2_KEY}/close`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(closeWorkingNoForce.status).toBe(409);

    const closeWorkingForce = await fetch(`${remoteBase}/api/spaces/${DESK_V2_KEY}/close`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    expect(closeWorkingForce.status).toBe(200);

    // Close idle Space succeeds without force
    const closeIdle = await fetch(`${remoteBase}/api/spaces/${CLAUDE_ONLY_KEY}/close`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(closeIdle.status).toBe(200);

    // 7) Forgetting device closes non-private terminal WS with 4401
    const pubTermWs = new WebSocket(`ws://127.0.0.1:${remotePort}/api/terminal/w2D:p8S/ws?format=ansi`, {
      headers: bearerHdrs,
    });
    await new Promise<void>((resolve, reject) => {
      pubTermWs.once("error", reject);
      pubTermWs.once("message", () => resolve());
    });
    const pubCloseCode = new Promise<number>((resolve) => pubTermWs.once("close", (code) => resolve(code)));
    const forgetRes = await fetch(`${localBase}/api/devices/${claimJson.device.id}/forget`, {
      method: "POST",
      headers: { Origin: localBase },
    });
    expect(forgetRes.status).toBe(200);
    expect(await pubCloseCode).toBe(4401);
  });
});
