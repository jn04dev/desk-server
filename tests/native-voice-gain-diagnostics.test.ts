import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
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
  startNativeAudioBridge,
  type DeskServerHandle,
  type EngineEvent,
  type NativeAudioBridgeDiagnostic,
  type NativeCliExecDeps,
  type VoiceConfig,
  type VoiceDiagnosticEntry,
  type VoiceEngine,
  type VoiceEngineContext,
} from "@desk-v2/server";
import { packAudioFrame, TICKET_PREFIX, VOICE_SUBPROTOCOL } from "@desk-v2/schema";
import { Effect } from "effect";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  invalidateMacAudioRouteCache();
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

class GainTestBridgeProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  readonly stdinWrites: Uint8Array[] = [];

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      this.stdinWrites.push(new Uint8Array(Buffer.from(chunk)));
    });
  }

  emitSpeech(amplitude = 4000, sampleCount = 160): void {
    const buf = Buffer.allocUnsafe(sampleCount * 2);
    for (let i = 0; i < sampleCount; i++) {
      buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
    }
    this.stdout.write(buf);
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

function makeNonZeroPcm16(sampleCount = 64): Uint8Array {
  const buf = new Uint8Array(sampleCount * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < sampleCount; i++) {
    view.setInt16(i * 2, i % 2 === 0 ? 1800 : -1800, true);
  }
  return buf;
}

function makeVoiceConfig(engine: VoiceConfig["engine"] = "native_cli"): VoiceConfig {
  return {
    enabled: true,
    engine,
    idleResetS: 360,
    sampleRateIn: 16000,
    sampleRateOut: 24000,
    gemini: {
      model: "gemini-2.5-flash-native-audio-preview",
      voiceName: "Aoede",
      apiKeyEnv: "GEMINI_API_KEY",
      apiKeyFile: null,
      keychainService: "unused",
      wsUrl:
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    },
    lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 10 },
    nativeCli: defaultNativeCliConfig(),
  };
}

async function waitFor<T>(
  check: () => T | null | undefined | false,
  timeoutMs = 3000,
  stepMs = 15
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = check();
    if (res) return res;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("Timed out waiting for condition");
}

async function listenPort0(): Promise<number> {
  const pre = http.createServer();
  const port = await new Promise<number>((resolve, reject) => {
    pre.once("error", reject);
    pre.listen(0, "127.0.0.1", () => {
      const addr = pre.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
  await new Promise<void>((r) => pre.close(() => r()));
  return port;
}

function makeNativeDeps(opts: {
  stickyPath: string;
  clock: () => number;
  logger: { log: (entry: VoiceDiagnosticEntry) => void };
  onBridgeSpawned: (proc: GainTestBridgeProcess) => void;
}): NativeCliExecDeps {
  let currentInput = "External Microphone";
  let currentOutput = "External Headphones";
  return {
    platform: "darwin",
    switchDelayMs: 5,
    speakEndDebounceMs: 25,
    clock: opts.clock,
    stickyFilePath: opts.stickyPath,
    logger: opts.logger,
    accessExecutable: () => true,
    execFile: async (_file, args) => {
      if (args[0] === "list") {
        return {
          stdout: JSON.stringify([
            { id: 1, name: "BlackHole 2ch", inputChannels: 2, outputChannels: 2, sampleRate: 48000 },
            { id: 2, name: "BlackHole 16ch", inputChannels: 16, outputChannels: 16, sampleRate: 48000 },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "pane" && args[1] === "read") {
        return { stdout: ">\nGemini 4 Neon\n", stderr: "" };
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
      const proc = new GainTestBridgeProcess();
      opts.onBridgeSpawned(proc);
      return proc as unknown as ChildProcess;
    },
  };
}

class ControlledMockEngine implements VoiceEngine {
  readonly isCloud = true;
  readonly audioOut = "pcm16" as const;
  readonly label: string;
  private emit: (ev: EngineEvent) => void = () => {};
  rxCount = 0;

  constructor(readonly name: "native_cli" | "gemini_live") {
    this.label = name === "native_cli" ? "Mock Native CLI" : "Mock Gemini Live";
  }

  async status() {
    return {
      engine: this.name,
      label: this.label,
      ready: true,
      isCloud: true,
      audioOut: "pcm16" as const,
      hint: "mock ready",
    };
  }

  async open(_ctx: VoiceEngineContext, emit: (ev: EngineEvent) => void): Promise<void> {
    this.emit = emit;
    emit({ type: "state", state: "listening", detail: "mock listening" });
  }

  emitOutboundAudio(): void {
    this.emit({ type: "audio", pcm16: makeNonZeroPcm16(64), sampleRate: 24000 });
  }

  updateContext(): void {}
  sendAudio(): void {
    this.rxCount++;
  }
  sendText(): void {}
  speakText(): void {}
  sendToolResult(): void {}
  bargeIn(): void {}
  endTurn(): void {}
  close(): void {}
}

describe("BlackHole unity gain & zero-tx voice diagnostics", () => {
  it("parses startup and mid-call gain_restored stderr events once without breaking ready or audio streaming", async () => {
    const proc = new GainTestBridgeProcess();
    const diagnostics: NativeAudioBridgeDiagnostic[] = [];
    const audioChunks: Uint8Array[] = [];
    const runtimeErrors: string[] = [];
    let speaking = false;

    const bridgePromise = startNativeAudioBridge({
      nativeCfg: defaultNativeCliConfig(),
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      speakEndDebounceMs: 30,
      isClosed: () => false,
      isLive: () => true,
      spawnBridge: () => proc as unknown as ChildProcess,
      onSpeakingChanged: (s) => {
        speaking = s;
      },
      onAudio: (pcm16) => {
        audioChunks.push(pcm16);
      },
      onDiagnostic: (diag) => {
        diagnostics.push(diag);
      },
      onRuntimeError: (code) => {
        runtimeErrors.push(code);
      },
    });

    // Split startup gain_restored JSON across two chunks and append ready on the next line
    const startupEvent = JSON.stringify({
      event: "gain_restored",
      phase: "startup",
      device: "BlackHole 16ch",
      scope: "out",
      previousScalar: 0.0625,
      previousMuted: false,
    });
    proc.stderr.write(startupEvent.slice(0, 40));
    proc.stderr.write(
      startupEvent.slice(40) +
        "\n" +
        JSON.stringify({ event: "ready", inDevice: "BlackHole 16ch", outDevice: "BlackHole 2ch" }) +
        "\n"
    );

    const handle = await bridgePromise;
    cleanupHandles.push(() => handle.stopAsync());

    expect(diagnostics).toEqual([
      {
        event: "gain_restored",
        phase: "startup",
        device: "BlackHole 16ch",
        scope: "out",
        previousScalar: 0.0625,
        previousMuted: false,
      },
    ]);

    // Audio streaming works both directions before and after a mid-call gain_restored event
    handle.writePcm16(makeNonZeroPcm16(32), 16000);
    proc.emitSpeech(3500, 120);
    await waitFor(() => audioChunks.length >= 1);
    expect(speaking).toBe(true);

    proc.stderr.write(
      JSON.stringify({
        event: "gain_restored",
        phase: "live",
        device: "BlackHole 16ch",
        scope: "out",
        previousScalar: 0.25,
        previousMuted: true,
      }) + "\n"
    );

    await waitFor(() => diagnostics.length >= 2);
    // Earlier startup event must NOT be re-emitted when new stderr chunks arrive
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[1]).toEqual({
      event: "gain_restored",
      phase: "live",
      device: "BlackHole 16ch",
      scope: "out",
      previousScalar: 0.25,
      previousMuted: true,
    });

    proc.emitSpeech(3500, 120);
    await waitFor(() => audioChunks.length >= 2);
    expect(proc.stdinWrites.length).toBeGreaterThanOrEqual(1);
    expect(runtimeErrors).toEqual([]);
  });

  it("isolates throwing onDiagnostic callbacks so ready handshake and audio streaming continue", async () => {
    const proc = new GainTestBridgeProcess();
    const audioChunks: Uint8Array[] = [];

    const bridgePromise = startNativeAudioBridge({
      nativeCfg: defaultNativeCliConfig(),
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      speakEndDebounceMs: 30,
      isClosed: () => false,
      isLive: () => true,
      spawnBridge: () => proc as unknown as ChildProcess,
      onSpeakingChanged: () => {},
      onAudio: (pcm16) => audioChunks.push(pcm16),
      onDiagnostic: () => {
        throw new Error("logger failure");
      },
      onRuntimeError: () => {},
    });

    proc.stderr.write(
      JSON.stringify({
        event: "gain_restored",
        phase: "startup",
        device: "BlackHole 16ch",
        scope: "in",
        previousScalar: 0.125,
        previousMuted: false,
      }) +
        "\n" +
        JSON.stringify({ event: "ready" }) +
        "\n"
    );

    const handle = await bridgePromise;
    cleanupHandles.push(() => handle.stopAsync());

    proc.emitSpeech(3000, 100);
    await waitFor(() => audioChunks.length >= 1);
    expect(audioChunks).toHaveLength(1);
  });

  it("forwards bridge gain_restored events through NativeCliVoiceEngine to VoiceDiagnosticsLogger as voice_audio_warning", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-gain-eng-"));
    const stickyPath = path.join(tmpDir, "sticky");
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const logs: VoiceDiagnosticEntry[] = [];
    const events: EngineEvent[] = [];
    let bridge: GainTestBridgeProcess | null = null;
    const now = 100_000;

    const fixture = buildDemoFixture();
    const voiceCfg = makeVoiceConfig("native_cli");
    const snapshot = {
      schemaVersion: "desk-v2-1" as const,
      generatedAt: now,
      port: 8765,
      herdrOnline: true,
      herdrError: null,
      spaces: fixture.spaces,
      decisions: fixture.decisions,
      permissions: [],
      telemetry: fixture.telemetry,
      checklist: { updatedAt: now, items: [] },
      promptQueue: [],
      reviewQueue: { openCount: 0, highPriorityCount: 0, items: [] },
      spaceOrder: [],
    };

    const deps = makeNativeDeps({
      stickyPath,
      clock: () => now,
      logger: { log: (entry) => logs.push(entry) },
      onBridgeSpawned: (proc) => {
        bridge = proc;
        queueMicrotask(() => {
          proc.stderr.write(
            JSON.stringify({
              event: "gain_restored",
              phase: "startup",
              device: "BlackHole 16ch",
              scope: "out",
              previousScalar: 0.0625,
              previousMuted: false,
            }) +
              "\n" +
              JSON.stringify({ event: "ready", inDevice: "BlackHole 16ch", outDevice: "BlackHole 2ch" }) +
              "\n"
          );
        });
      },
    });
    const controller = createNativeCliController({
      stateDir: tmpDir,
      nativeCfg: voiceCfg.nativeCli!,
      deps,
    });
    const engine = new NativeCliVoiceEngine(voiceCfg, tmpDir, () => snapshot, controller, deps);
    cleanupHandles.push(() => engine.closeAsync());

    const athena = fixture.spaces.find((s) => s.isAthena)!;
    await engine.open(
      {
        sessionId: "sess-gain-1",
        mode: "live",
        targetSpaceKey: athena.spaceKey,
        targetPaneId: athena.primaryPaneId,
        targetLabel: athena.label,
        userName: "Alice",
        origin: "local",
      },
      (ev) => events.push(ev)
    );

    const startupWarnings = logs.filter((l) => l.kind === "voice_audio_warning");
    expect(startupWarnings).toHaveLength(1);
    expect(startupWarnings[0]!.level).toBe("warn");
    expect(startupWarnings[0]!.payload).toMatchObject({
      sessionId: "sess-gain-1",
      paneId: athena.primaryPaneId,
      event: "gain_restored",
      phase: "startup",
      device: "BlackHole 16ch",
      scope: "out",
      previousScalar: 0.0625,
      previousMuted: false,
    });

    // Mid-call attenuation recovery logs a second warning while audio keeps flowing
    bridge!.stderr.write(
      JSON.stringify({
        event: "gain_restored",
        phase: "live",
        device: "BlackHole 16ch",
        scope: "out",
        previousScalar: 0.5,
        previousMuted: true,
      }) + "\n"
    );
    bridge!.emitSpeech(3200, 120);

    await waitFor(() => logs.filter((l) => l.kind === "voice_audio_warning").length === 2);
    await waitFor(() => events.some((e) => e.type === "audio"));

    const liveWarn = logs.filter((l) => l.kind === "voice_audio_warning")[1]!;
    expect(liveWarn.payload).toMatchObject({
      phase: "live",
      device: "BlackHole 16ch",
      scope: "out",
      previousScalar: 0.5,
      previousMuted: true,
    });
  });

  async function openVoiceSessionServer(opts: {
    engineKind: "native_cli" | "gemini_live";
    clock: () => number;
    logs: VoiceDiagnosticEntry[];
  }): Promise<{
    server: DeskServerHandle;
    ws: WebSocket;
    engine: ControlledMockEngine;
    readyMsg: Record<string, unknown>;
  }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-zero-tx-"));
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const port = await listenPort0();
    const fixture = buildDemoFixture();
    const voiceCfg = makeVoiceConfig(opts.engineKind);
    const cfg = await Effect.runPromise(loadConfig({ port, stateDir: tmpDir, voice: voiceCfg }));
    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());

    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      store,
      fixture,
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: tmpDir,
      store,
      herdr,
      getSpaces: () => fixture.spaces,
      fixtureDecisions: fixture.decisions,
    });
    const rollover = makeRolloverAdapter({ seatsDir: tmpDir, store, fixtureMode: true });
    const guard = makeSecurityGuard({ localPort: port, devOrigins: [], tailnet: cfg.tailnet });

    const mockEngine = new ControlledMockEngine(opts.engineKind);
    let serverRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: voiceCfg,
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => serverRef!.getSnapshot(),
      herdr,
      askJake,
      store,
      clock: opts.clock,
      nativeCliDeps: {
        logger: {
          log: (entry) => opts.logs.push(entry),
        },
      },
      engineFactory: () => mockEngine,
    });

    const server = createDeskServer(
      {
        cfg,
        guard,
        store,
        deviceLookup: () => null,
        herdr,
        askJake,
        rollover,
        voice,
      },
      { portKind: "local", pollMs: 0 }
    );
    serverRef = server;
    await server.refreshSnapshot();
    await new Promise<void>((resolve, reject) => {
      server.server.once("error", reject);
      server.server.listen(port, "127.0.0.1", () => resolve());
    });
    cleanupHandles.push(() => server.close());

    const athena = fixture.spaces.find((s) => s.isAthena)!;
    const ticketRes = await fetch(`http://127.0.0.1:${port}/api/voice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({
        action: "session",
        mode: "live",
        spaceKey: athena.spaceKey,
        paneId: athena.primaryPaneId,
      }),
    });
    expect(ticketRes.status).toBe(200);
    const ticketJson = (await ticketRes.json()) as { ok: boolean; ticket: string };
    expect(ticketJson.ok).toBe(true);
    expect(ticketJson.ticket).toBeTruthy();

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/voicews`,
      [VOICE_SUBPROTOCOL, `${TICKET_PREFIX}${ticketJson.ticket}`],
      {
        headers: { Origin: `http://127.0.0.1:${port}` },
      }
    );
    cleanupHandles.push(
      () =>
        new Promise<void>((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) return resolve();
          ws.once("close", () => resolve());
          ws.close();
        })
    );

    const messages: Array<Record<string, unknown>> = [];
    ws.on("message", (raw, isBinary) => {
      if (!isBinary) {
        messages.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      }
    });

    const readyMsg = await waitFor(() => messages.find((m) => m.type === "ready"));
    return { server, ws, engine: mockEngine, readyMsg };
  }

  it("emits one-shot voice_zero_tx_warning for native_cli when rxAudioFrames >= 100 and txAudioFrames === 0 after 15s", async () => {
    let now = 50_000;
    const logs: VoiceDiagnosticEntry[] = [];
    const { ws, engine } = await openVoiceSessionServer({
      engineKind: "native_cli",
      clock: () => now,
      logs,
    });

    const frame = packAudioFrame(makeNonZeroPcm16(32), 16000);

    // 99 frames after 20s must NOT warn yet
    now += 20_000;
    for (let i = 0; i < 99; i++) {
      ws.send(frame);
    }
    await waitFor(() => engine.rxCount === 99);
    expect(logs.filter((l) => l.kind === "voice_zero_tx_warning")).toHaveLength(0);

    // 100th frame triggers one-shot warning
    ws.send(frame);
    await waitFor(() => logs.filter((l) => l.kind === "voice_zero_tx_warning").length === 1);

    const warn = logs.find((l) => l.kind === "voice_zero_tx_warning")!;
    expect(warn.level).toBe("warn");
    expect(warn.summary).toContain("BlackHole 16ch");
    expect(warn.payload).toMatchObject({
      engine: "native_cli",
      rxAudioFrames: 100,
      txAudioFrames: 0,
      elapsedMs: 20_000,
    });

    // Sending 25 more frames must NOT fire a second warning (strictly one-shot)
    now += 10_000;
    for (let i = 0; i < 25; i++) {
      ws.send(frame);
    }
    await waitFor(() => engine.rxCount === 125);
    expect(logs.filter((l) => l.kind === "voice_zero_tx_warning")).toHaveLength(1);
  });

  it("does NOT emit voice_zero_tx_warning before 15s elapsed or when outbound txAudioFrames > 0", async () => {
    let now = 80_000;
    const logs: VoiceDiagnosticEntry[] = [];
    const { ws, engine } = await openVoiceSessionServer({
      engineKind: "native_cli",
      clock: () => now,
      logs,
    });

    const frame = packAudioFrame(makeNonZeroPcm16(32), 16000);

    // 110 frames at 10s elapsed must NOT warn yet
    now += 10_000;
    for (let i = 0; i < 110; i++) {
      ws.send(frame);
    }
    await waitFor(() => engine.rxCount === 110);
    expect(logs.filter((l) => l.kind === "voice_zero_tx_warning")).toHaveLength(0);

    // Emit one outbound audio frame before 15s passes -> txAudioFrames > 0
    engine.emitOutboundAudio();
    now += 10_000; // total 20s elapsed
    for (let i = 0; i < 20; i++) {
      ws.send(frame);
    }
    await waitFor(() => engine.rxCount === 130);
    expect(logs.filter((l) => l.kind === "voice_zero_tx_warning")).toHaveLength(0);
  });

  it("emits voice_zero_tx_warning via pollFeed when >= 100 rx frames arrived early and 15s later elapses with 0 tx frames", async () => {
    let now = 150_000;
    const logs: VoiceDiagnosticEntry[] = [];
    const { ws, engine } = await openVoiceSessionServer({
      engineKind: "native_cli",
      clock: () => now,
      logs,
    });

    const frame = packAudioFrame(makeNonZeroPcm16(32), 16000);
    now += 4_000;
    for (let i = 0; i < 100; i++) {
      ws.send(frame);
    }
    await waitFor(() => engine.rxCount === 100);
    expect(logs.filter((l) => l.kind === "voice_zero_tx_warning")).toHaveLength(0);

    // Advance clock past 15s without sending any more audio frames; pollFeed (1500ms interval) fires the warning
    now += 12_000;
    await waitFor(() => logs.filter((l) => l.kind === "voice_zero_tx_warning").length === 1, 3500);
    expect(logs.filter((l) => l.kind === "voice_zero_tx_warning")[0]!.payload).toMatchObject({
      rxAudioFrames: 100,
      txAudioFrames: 0,
      elapsedMs: 16_000,
    });
  });

  it("does NOT emit voice_zero_tx_warning for non-native_cli sessions", async () => {
    let now = 120_000;
    const logs: VoiceDiagnosticEntry[] = [];
    const { ws, engine } = await openVoiceSessionServer({
      engineKind: "gemini_live",
      clock: () => now,
      logs,
    });

    const frame = packAudioFrame(makeNonZeroPcm16(32), 16000);
    now += 20_000;
    for (let i = 0; i < 110; i++) {
      ws.send(frame);
    }
    await waitFor(() => engine.rxCount === 110);
    expect(logs.filter((l) => l.kind === "voice_zero_tx_warning")).toHaveLength(0);
  });
});
