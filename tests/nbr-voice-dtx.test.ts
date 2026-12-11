import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  buildDemoFixture,
  createDeskServer,
  createMicGate,
  createSqliteEventStore,
  defaultNativeCliConfig,
  extractVoiceRequestedCapabilities,
  GeminiLiveEngine,
  invalidateMacAudioRouteCache,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  negotiateVoiceCapabilities,
  spaceKey,
  type DeskServerHandle,
  type NativeCliExecDeps,
  type SpeakerCheckVerdict,
  type SpeakerVerifier,
  type VoiceConfig,
} from "@desk-v2/server";
import {
  packAudioFrame,
  VOICE_DTX_CAPABILITY,
  VOICE_SUBPROTOCOL,
  VoiceCommand,
  VoiceServerEvent,
} from "@desk-v2/schema";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  invalidateMacAudioRouteCache();
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

class DtxTestBridgeProcess extends EventEmitter {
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

  totalStdinBytes(): number {
    return this.stdinWrites.reduce((acc, c) => acc + c.byteLength, 0);
  }

  takeStdinBytes(): Uint8Array {
    const joined = Buffer.concat(this.stdinWrites.map((c) => Buffer.from(c)));
    this.stdinWrites.length = 0;
    return new Uint8Array(joined);
  }

  emitReady(): void {
    this.stderr.write(
      JSON.stringify({ event: "ready", inDevice: "BlackHole 16ch", outDevice: "BlackHole 2ch" }) + "\n"
    );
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

function makeNonZeroPcm16(sampleCount = 320, seed = 1234): Uint8Array {
  const buf = new Uint8Array(sampleCount * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < sampleCount; i++) {
    const sample = ((seed + i * 97) % 10000) + 500;
    view.setInt16(i * 2, i % 2 === 0 ? sample : -sample, true);
  }
  return buf;
}

function isAllZeros(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function makeVoiceConfig(engine: VoiceConfig["engine"] = "native_cli"): VoiceConfig {
  return {
    enabled: true,
    engine,
    idleResetS: 360,
    sampleRateIn: 16000,
    sampleRateOut: 24000,
    gemini: {
      model: "gemini-2.5-flash-native-audio-preview-12-2025",
      voiceName: "Aoede",
      apiKeyEnv: "GEMINI_API_KEY",
      apiKeyFile: null,
      keychainService: "desk-v2-test-unused",
      wsUrl: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.BidiGenerateContent",
    },
    lanWorker: {
      url: "",
      sttModel: "parakeet-tdt-0.6b-v3",
      ttsVoice: "af_heart",
      timeoutS: 12,
    },
    nativeCli: {
      ...defaultNativeCliConfig(),
      bridgeBin: "/bin/echo",
      switchAudioBin: "/usr/bin/true",
      micScript: "/usr/bin/true",
    },
  };
}

function makeNativeDeps(opts: {
  stickyPath: string;
  clock: () => number;
  speakEndDebounceMs?: number;
  echoGuardTailMs?: number;
  speakerVerifier?: SpeakerVerifier;
  onBridgeSpawned?: (proc: DtxTestBridgeProcess) => void;
}): NativeCliExecDeps {
  let currentInput = "External Microphone";
  let currentOutput = "External Headphones";
  return {
    platform: "darwin",
    accessExecutable: () => true,
    switchDelayMs: 5,
    stickyFilePath: opts.stickyPath,
    clock: opts.clock,
    speakEndDebounceMs: opts.speakEndDebounceMs ?? 600,
    echoGuardTailMs: opts.echoGuardTailMs ?? 650,
    ...(opts.speakerVerifier ? { speakerVerifier: opts.speakerVerifier } : {}),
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
      const proc = new DtxTestBridgeProcess();
      opts.onBridgeSpawned?.(proc);
      queueMicrotask(() => proc.emitReady());
      return proc as unknown as ChildProcess;
    },
  };
}

async function listenPort0(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = http.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const addr = probe.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

async function startLocalNativeVoiceServer(opts: {
  clock: () => number;
  speakerVerifier?: SpeakerVerifier;
  onBridgeSpawned?: (proc: DtxTestBridgeProcess) => void;
  includePrivateSpace?: boolean;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-dtx-"));
  const stickyPath = path.join(tmpDir, "sticky");
  cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const baseFixture = buildDemoFixture();
  const fixture = opts.includePrivateSpace
    ? {
        ...baseFixture,
        spaces: [
          ...baseFixture.spaces,
          {
            ...baseFixture.spaces[0]!,
            spaceKey: spaceKey("PRIVATE TAX"),
            workspaceId: "w9P",
            number: 9,
            label: "PRIVATE TAX",
            isAthena: false,
            focused: false,
            local: true,
            primaryPaneId: "w9P:p1",
            panes: [
              {
                ...baseFixture.spaces[0]!.panes[0]!,
                paneId: "w9P:p1",
                workspaceId: "w9P",
                tabId: "w9P:t1",
                local: true,
              },
            ],
            feed: [],
            artifacts: [],
          },
        ],
      }
    : baseFixture;
  const store = createSqliteEventStore(":memory:");
  const voiceCfg = makeVoiceConfig("native_cli");
  const cfg = await Effect.runPromise(loadConfig({ port: 0, stateDir: tmpDir, voice: voiceCfg }));
  const herdr = makeHerdrAdapter({
    deskV1StateDir: "/tmp/desk-v2-unused",
    seatsDir: cfg.seatsDir,
    scratchDir: cfg.scratchDir,
    userName: "Alice",
    store,
    fixture,
  });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: "/tmp/desk-v2-unused", store, fixtureDecisions: [] });
  const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });

  let srvRef: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: voiceCfg,
    userName: "Alice",
    stateDir: tmpDir,
    clock: opts.clock,
    getSnapshot: () => srvRef!.getSnapshot(),
    herdr,
    askJake,
    store,
    stderrLog: () => {},
    nativeCliDeps: makeNativeDeps({
      stickyPath,
      clock: opts.clock,
      speakerVerifier: opts.speakerVerifier,
      onBridgeSpawned: opts.onBridgeSpawned,
    }),
  });

  const chosenPort = await listenPort0();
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

  return {
    port: chosenPort,
    base: `http://127.0.0.1:${chosenPort}`,
    store,
    srv,
  };
}

describe("NBR PR 8: voice uplink DTX & Echo Guard zero-frame elision (voice-dtx-v1)", () => {
  it("validates DTX protocol schemas and capability negotiation helpers", () => {
    expect(VOICE_DTX_CAPABILITY).toBe("voice-dtx-v1");
    expect(
      Schema.decodeUnknownSync(VoiceCommand)({
        type: "dtx_pause",
        reason: "echo_guard",
        sampleRate: 16000,
      })
    ).toEqual({ type: "dtx_pause", reason: "echo_guard", sampleRate: 16000 });
    expect(Schema.decodeUnknownSync(VoiceCommand)({ type: "dtx_resume" })).toEqual({ type: "dtx_resume" });
    expect(
      Schema.decodeUnknownSync(VoiceCommand)({
        type: "dtx_state",
        active: true,
        reason: "silence",
        sampleRate: 16000,
      })
    ).toEqual({ type: "dtx_state", active: true, reason: "silence", sampleRate: 16000 });

    const decodedReady = Schema.decodeUnknownSync(VoiceServerEvent)({
      type: "ready",
      sessionId: "s1",
      mode: "live",
      muted: false,
      speakReplies: true,
      targetSpaceKey: "athena",
      targetLabel: "ATHENA",
      targetPaneId: "w1:p1",
      engine: {
        engine: "native_cli",
        label: "Engine C",
        ready: true,
        isCloud: true,
        audioOut: "pcm16",
        hint: "",
      },
      idleResetS: 300,
      capabilities: ["voice-dtx-v1"],
    });
    expect(decodedReady.type).toBe("ready");
    if (decodedReady.type === "ready") {
      expect(decodedReady.capabilities).toEqual(["voice-dtx-v1"]);
    }

    const extracted = extractVoiceRequestedCapabilities(
      { "x-desk-capabilities": "voice-dtx-v1, unknown-future-cap, bad cap!" },
      "/api/voicews?caps=voice-dtx-v1,other-cap"
    );
    expect(extracted).toEqual(["voice-dtx-v1", "unknown-future-cap", "other-cap"]);
    expect(negotiateVoiceCapabilities(extracted)).toEqual(["voice-dtx-v1"]);
    expect(negotiateVoiceCapabilities(["unknown-cap"])).toEqual([]);
  });

  it("negotiates voice-dtx-v1 ONLY when requested; legacy clients without caps get unchanged wire format", async () => {
    let now = 10_000;
    const { port, base } = await startLocalNativeVoiceServer({ clock: () => now });
    const ATHENA_KEY = spaceKey("ATHENA");

    // 1) Legacy client (Desk OS 1.4.3) - no X-Desk-Capabilities and no ?caps=
    const legacyPostRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ action: "session", spaceKey: ATHENA_KEY, mode: "live" }),
    });
    const legacyPostJson = (await legacyPostRes.json()) as Record<string, unknown>;
    expect(legacyPostJson.ok).toBe(true);
    expect("capabilities" in legacyPostJson).toBe(false);

    const legacyEvents: Array<Record<string, unknown>> = [];
    const legacyWs = new WebSocket(
      `ws://127.0.0.1:${port}/api/voicews`,
      [VOICE_SUBPROTOCOL, `desk-ticket-${String(legacyPostJson.ticket)}`],
      { headers: { Origin: base } }
    );
    legacyWs.on("message", (data, isBin) => {
      if (!isBin) legacyEvents.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    const legacyReady = await waitFor(() => legacyEvents.find((e) => e.type === "ready"));
    expect("capabilities" in legacyReady).toBe(false);

    const legacyClosed = new Promise<void>((r) => legacyWs.once("close", () => r()));
    legacyWs.close(1000, "done");
    await legacyClosed;

    // 2) Opt-in client via WS ?caps=voice-dtx-v1 & POST X-Desk-Capabilities
    const dtxPostRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: base,
        "X-Desk-Capabilities": `${VOICE_DTX_CAPABILITY}, future-unknown-v9`,
      },
      body: JSON.stringify({ action: "session", spaceKey: ATHENA_KEY, mode: "live", takeover: true }),
    });
    const dtxPostJson = (await dtxPostRes.json()) as Record<string, unknown>;
    expect(dtxPostJson.ok).toBe(true);
    expect(dtxPostJson.capabilities).toEqual([VOICE_DTX_CAPABILITY]);

    const dtxEvents: Array<Record<string, unknown>> = [];
    const dtxWs = new WebSocket(
      `ws://127.0.0.1:${port}/api/voicews?caps=${VOICE_DTX_CAPABILITY}`,
      [VOICE_SUBPROTOCOL, `desk-ticket-${String(dtxPostJson.ticket)}`],
      { headers: { Origin: base } }
    );
    dtxWs.on("message", (data, isBin) => {
      if (!isBin) dtxEvents.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    const dtxReady = await waitFor(() => dtxEvents.find((e) => e.type === "ready"));
    expect(dtxReady.capabilities).toEqual([VOICE_DTX_CAPABILITY]);

    const dtxClosed = new Promise<void>((r) => dtxWs.once("close", () => r()));
    dtxWs.close(1000, "done");
    await dtxClosed;
  });

  it("suppresses false micGapsOver120Ms and voice_zero_tx_warning during DTX pause, synthesizes local silence tail (0 wire bytes), and forwards speech immediately on resume", async () => {
    let now = 50_000;
    let bridge: DtxTestBridgeProcess | null = null;
    const { port, base, store } = await startLocalNativeVoiceServer({
      clock: () => now,
      onBridgeSpawned: (proc) => {
        bridge = proc;
      },
    });
    const ATHENA_KEY = spaceKey("ATHENA");

    const postRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: base,
        "X-Desk-Capabilities": VOICE_DTX_CAPABILITY,
      },
      body: JSON.stringify({ action: "session", spaceKey: ATHENA_KEY, mode: "live" }),
    });
    const postJson = (await postRes.json()) as { ok: boolean; ticket: string; sessionId: string };
    expect(postJson.ok).toBe(true);

    const events: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/voicews?caps=${VOICE_DTX_CAPABILITY}`,
      [VOICE_SUBPROTOCOL, `desk-ticket-${postJson.ticket}`],
      { headers: { Origin: base } }
    );
    ws.on("message", (data, isBin) => {
      if (!isBin) events.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    await waitFor(() => events.find((e) => e.type === "ready"));
    expect(bridge).not.toBeNull();

    // 1) Stream 105 live 20ms speech frames (>= ZERO_TX_WARN_MIN_RX_FRAMES) over 2.1s with 0 outbound tx frames
    const speechFrame = makeNonZeroPcm16(320, 42);
    for (let i = 0; i < 105; i++) {
      now += 20;
      ws.send(packAudioFrame(speechFrame, 16000));
    }
    await waitFor(() => bridge!.totalStdinBytes() >= 105 * speechFrame.byteLength);
    bridge!.takeStdinBytes();

    // 2) Enter silence DTX pause -> server synthesizes 300ms local zero PCM16 tail (9600 bytes at 16kHz) with 0 wire bytes!
    now += 20;
    ws.send(JSON.stringify({ type: "dtx_pause", reason: "silence", sampleRate: 16000 }));
    const silenceTail = await waitFor(() => {
      const n = bridge!.totalStdinBytes();
      return n >= 9600 ? bridge!.takeStdinBytes() : null;
    });
    expect(silenceTail.byteLength).toBe(9600);
    expect(isAllZeros(silenceTail)).toBe(true);

    // 3) Advance clock by 20 seconds while intentionally DTX-paused (> 15s ZERO_TX_WARN_ELAPSED_MS)
    // Wait long enough for pollFeed (1500ms) to tick -> MUST NOT emit false voice_zero_tx_warning!
    now += 20_000;
    await new Promise((r) => setTimeout(r, 1700));
    const zeroTxWarnings = store.recentEvents(30).filter((e) => e.kind === "voice_zero_tx_warning");
    expect(zeroTxWarnings).toHaveLength(0);

    // 4) First live speech frame arrives after 20s DTX pause -> forwarded immediately with ZERO added latency and ZERO micGapsOver120Ms!
    const resumeSpeech = makeNonZeroPcm16(320, 777);
    ws.send(packAudioFrame(resumeSpeech, 16000));
    const forwardedSpeech = await waitFor(() => {
      const n = bridge!.totalStdinBytes();
      return n >= resumeSpeech.byteLength ? bridge!.takeStdinBytes() : null;
    });
    expect(Buffer.from(forwardedSpeech)).toEqual(Buffer.from(resumeSpeech));

    // 5) Echo Guard DTX pause via dtx_state alias -> synthesizes 200ms local zero tail (6400 bytes), then explicit dtx_resume + speech
    now += 20;
    ws.send(JSON.stringify({ type: "dtx_state", active: true, reason: "echo_guard", sampleRate: 16000 }));
    const echoTail = await waitFor(() => {
      const n = bridge!.totalStdinBytes();
      return n >= 6400 ? bridge!.takeStdinBytes() : null;
    });
    expect(echoTail.byteLength).toBe(6400);
    expect(isAllZeros(echoTail)).toBe(true);

    now += 4_000; // 4s Echo Guard playback pause
    ws.send(JSON.stringify({ type: "dtx_resume" }));
    const postEchoSpeech = makeNonZeroPcm16(320, 999);
    ws.send(packAudioFrame(postEchoSpeech, 16000));
    const forwardedPostEcho = await waitFor(() => {
      const n = bridge!.totalStdinBytes();
      return n >= postEchoSpeech.byteLength ? bridge!.takeStdinBytes() : null;
    });
    expect(Buffer.from(forwardedPostEcho)).toEqual(Buffer.from(postEchoSpeech));

    // 6) Close and inspect SQLite voice_session_closed diagnostics
    const closedDone = new Promise<void>((r) => ws.once("close", () => r()));
    ws.close(1000, "done");
    await closedDone;

    const closedEvent = await waitFor(() =>
      store.recentEvents(30).find((e) => e.kind === "voice_session_closed")
    );
    const payload = JSON.parse(closedEvent.payloadJson) as {
      rxAudioFrames: number;
      micGapsOver120Ms: number;
      dtxNegotiated: boolean;
      dtxPaused: boolean;
      dtxPauseCount: number;
      dtxElidedFrames: number;
      dtxPausedMs: number;
      dtxTailFramesSynthesized: number;
    };
    expect(payload.rxAudioFrames).toBe(107);
    expect(payload.micGapsOver120Ms).toBe(0);
    expect(payload.dtxNegotiated).toBe(true);
    expect(payload.dtxPaused).toBe(false);
    expect(payload.dtxPauseCount).toBe(2);
    expect(payload.dtxPausedMs).toBe(24_000);
    expect(payload.dtxElidedFrames).toBe(1200);
    expect(payload.dtxTailFramesSynthesized).toBe(25); // 15 (300ms silence) + 10 (200ms echo_guard)
  });

  it("MicGate suppresses gap counting during DTX pause while still detecting real network stalls and enforcing Echo Guard + CAM++ speaker verification", () => {
    let now = 1_000;
    let speakerVerdict: SpeakerCheckVerdict = "owner";
    const verifier: SpeakerVerifier = {
      check: () => speakerVerdict,
      reset: () => {},
    };
    const gate = createMicGate({
      clock: () => now,
      echoGuardTailMs: 650,
      bargeInBypassMs: 1_500,
      speakEndDebounceMs: 650,
      verifier,
    });

    const speech = makeNonZeroPcm16(320, 55);
    expect(gate.process(speech, 16000).verdict).toBe("pass");

    // Intentional 5-second DTX pause -> 0 micGapsOver120Ms
    gate.onDtxStateChanged(true, "silence");
    now += 5_000;
    expect(gate.process(speech, 16000).verdict).toBe("pass");
    expect(gate.stats().micGapsOver120Ms).toBe(0);

    // Real unintended 250ms network stall while NOT in DTX pause -> MUST still count as 1 gap!
    now += 250;
    expect(gate.process(speech, 16000).verdict).toBe("pass");
    expect(gate.stats().micGapsOver120Ms).toBe(1);

    // CAM++ speaker rejection stays 100% enforced right after DTX resume
    gate.onDtxStateChanged(true, "silence");
    now += 3_000;
    speakerVerdict = "other";
    const rejected = gate.process(speech, 16000);
    expect(rejected.verdict).toBe("rejected");
    expect(isAllZeros(rejected.out)).toBe(true);
    expect(gate.stats().rejectedFrames).toBe(1);
    expect(gate.stats().micGapsOver120Ms).toBe(1);

    // Echo Guard stays 100% enforced even if client sends audio during speaking
    speakerVerdict = "owner";
    gate.onSpeakingChanged(true);
    now += 20;
    const guarded = gate.process(speech, 16000);
    expect(guarded.verdict).toBe("echo_guard");
    expect(isAllZeros(guarded.out)).toBe(true);
    expect(gate.stats().echoGuardedFrames).toBe(1);
  });

  it("GeminiLiveEngine synthesizes local zero-PCM16 VAD silence tail on dtx_pause and immediately forwards speech on resume", async () => {
    const receivedUpstream: Array<Record<string, unknown>> = [];
    const upstreamWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => upstreamWss.once("listening", () => resolve()));
    const addr = upstreamWss.address();
    const upstreamPort = typeof addr === "object" && addr ? addr.port : 0;
    cleanupHandles.push(() => new Promise<void>((r) => upstreamWss.close(() => r())));

    upstreamWss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        receivedUpstream.push(parsed);
        if ("setup" in parsed) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        }
      });
    });

    const cfg: VoiceConfig = {
      ...makeVoiceConfig("gemini_live"),
      gemini: {
        ...makeVoiceConfig("gemini_live").gemini,
        wsUrl: `ws://127.0.0.1:${upstreamPort}`,
        apiKeyEnv: "DESK_TEST_DTX_GEMINI_KEY",
      },
    };
    process.env.DESK_TEST_DTX_GEMINI_KEY = "test-key-dtx-only";
    cleanupHandles.push(() => {
      delete process.env.DESK_TEST_DTX_GEMINI_KEY;
    });

    const engine = new GeminiLiveEngine(cfg);
    cleanupHandles.push(() => engine.close());

    await engine.open(
      {
        sessionId: "gem-dtx-1",
        mode: "live",
        targetSpaceKey: "athena",
        targetPaneId: "w1:p1",
        targetLabel: "ATHENA",
        userName: "Alice",
        origin: "local",
      },
      () => {}
    );

    // Pause for silence -> synthesizes 300ms local zero PCM16 (9600 bytes at 16 kHz)
    const tailRes = engine.onDtxStateChanged(true, "silence", 16000);
    expect(tailRes).toEqual({ synthesizedTailFrames: 15, synthesizedTailMs: 300 });
    // Duplicate pause does not emit a second tail
    expect(engine.onDtxStateChanged(true, "silence", 16000)).toEqual({
      synthesizedTailFrames: 0,
      synthesizedTailMs: 0,
    });

    await waitFor(() => receivedUpstream.length >= 2);
    const tailMsg = receivedUpstream[1] as {
      realtimeInput?: { audio?: { mimeType?: string; data?: string } };
    };
    expect(tailMsg.realtimeInput?.audio?.mimeType).toBe("audio/pcm;rate=16000");
    const decodedTail = Buffer.from(tailMsg.realtimeInput?.audio?.data ?? "", "base64");
    expect(decodedTail.byteLength).toBe(9600);
    expect(isAllZeros(new Uint8Array(decodedTail))).toBe(true);

    // Immediate speech frame after DTX pause passes straight through unchanged
    const speech = makeNonZeroPcm16(320, 888);
    engine.sendAudio(speech, 16000);
    await waitFor(() => receivedUpstream.length >= 3);
    const speechMsg = receivedUpstream[2] as {
      realtimeInput?: { audio?: { data?: string } };
    };
    const decodedSpeech = Buffer.from(speechMsg.realtimeInput?.audio?.data ?? "", "base64");
    expect(decodedSpeech).toEqual(Buffer.from(speech));
  });

  it("preserves hard local:true Space blocking even when client requests voice-dtx-v1", async () => {
    let now = 20_000;
    const { base, srv } = await startLocalNativeVoiceServer({
      clock: () => now,
      includePrivateSpace: true,
    });
    const localSpace = srv.getSnapshot().spaces.find((s) => s.local);
    expect(localSpace).toBeDefined();

    const res = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: base,
        "X-Desk-Capabilities": VOICE_DTX_CAPABILITY,
      },
      body: JSON.stringify({
        action: "session",
        spaceKey: localSpace!.spaceKey,
        mode: "live",
      }),
    });
    const json = (await res.json()) as { ok: boolean; error?: string };
    expect(json.ok).toBe(false);
    expect((json.error ?? "").toLowerCase()).toContain("private");
  });
});
