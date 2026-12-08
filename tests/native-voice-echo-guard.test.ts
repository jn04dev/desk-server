import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  buildDemoFixture,
  createDeskServer,
  createNativeCliController,
  createSqliteEventStore,
  DEFAULT_ECHO_GUARD_TAIL_MS,
  defaultNativeCliConfig,
  ECHO_GUARD_BARGE_IN_BYPASS_MS,
  extractVoiceClientMeta,
  invalidateMacAudioRouteCache,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  NativeCliVoiceEngine,
  spaceKey,
  validateVoiceConfig,
  type DeskServerHandle,
  type EngineEvent,
  type NativeCliExecDeps,
  type VoiceConfig,
} from "@desk-v2/server";
import {
  packAudioFrame,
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

class EchoTestBridgeProcess extends EventEmitter {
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

function makeNonZeroPcm16(sampleCount = 64, seed = 1234): Uint8Array {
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

function makeNativeDeps(opts: {
  stickyPath: string;
  clock: () => number;
  speakEndDebounceMs?: number;
  echoGuardTailMs?: number;
  onBridgeSpawned: (proc: EchoTestBridgeProcess) => void;
}): NativeCliExecDeps {
  let currentInput = "External Microphone";
  let currentOutput = "External Headphones";
  return {
    platform: "darwin",
    switchDelayMs: 5,
    speakEndDebounceMs: opts.speakEndDebounceMs ?? 25,
    echoGuardTailMs: opts.echoGuardTailMs ?? DEFAULT_ECHO_GUARD_TAIL_MS,
    clock: opts.clock,
    stickyFilePath: opts.stickyPath,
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
      const proc = new EchoTestBridgeProcess();
      opts.onBridgeSpawned(proc);
      queueMicrotask(() => proc.emitReady());
      return proc as unknown as ChildProcess;
    },
  };
}

async function waitFor<T>(
  check: () => T | null | undefined | false,
  timeoutMs = 2000,
  stepMs = 10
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

describe("Engine C Server-Side Echo Guard & Client Metadata Diagnostics", () => {
  it("validates set_echo_guard command and echo_guard event schemas", () => {
    const cmd = Schema.decodeUnknownSync(VoiceCommand)({
      type: "set_echo_guard",
      enabled: false,
    });
    expect(cmd).toEqual({ type: "set_echo_guard", enabled: false });

    const ev = Schema.decodeUnknownSync(VoiceServerEvent)({
      type: "echo_guard",
      enabled: true,
    });
    expect(ev).toEqual({ type: "echo_guard", enabled: true });
  });

  it("zeroes inbound audio while bridgeSpeaking, holds through echoGuardTailMs, passes through after tail, and supports bargeIn 1.5s bypass + setEchoGuard toggle", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-echo-unit-"));
    const stickyPath = path.join(tmpDir, "sticky");
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    let now = 10_000;
    let bridge: EchoTestBridgeProcess | null = null;
    const events: EngineEvent[] = [];

    const fixture = buildDemoFixture();
    const voiceCfg = makeVoiceConfig("native_cli");
    const snapshot = {
      schemaVersion: "desk-v2-1" as const,
      generatedAt: now,
      port: 8765,
      herdrOnline: true,
      herdrError: null,
      spaces: fixture.spaces,
      decisions: [],
      permissions: [],
      rolloverCandidates: [],
      voice: {
        engine: "native_cli" as const,
        label: "Engine C",
        ready: true,
        isCloud: true,
        audioOut: "pcm16" as const,
        hint: "",
      },
      telemetry: {
        updatedAt: 0,
        host: { hostname: "mac", memUsedGb: 1, memTotalGb: 24, memPct: 4, load1m: 1, cpuCores: 10 },
        minis: [],
        gcpSpot: { activeCount: 0, estimatedMonthUsd: 0, capUsd: 290, vms: [] },
        quotas: [],
      },
    };

    const deps = makeNativeDeps({
      stickyPath,
      clock: () => now,
      speakEndDebounceMs: 80,
      echoGuardTailMs: 650,
      onBridgeSpawned: (proc) => {
        bridge = proc;
      },
    });
    const ctrl = createNativeCliController({ stateDir: tmpDir, nativeCfg: voiceCfg.nativeCli!, deps });
    const eng = new NativeCliVoiceEngine(voiceCfg, tmpDir, () => snapshot, ctrl, deps);
    cleanupHandles.push(() => eng.closeAsync());

    await eng.open(
      {
        sessionId: "s-echo-unit",
        mode: "live",
        targetSpaceKey: fixture.spaces[0]!.spaceKey,
        targetPaneId: "w2D:p8S",
        targetLabel: "ATHENA",
        userName: "Alice",
        origin: "dev-iphone",
      },
      (ev) => events.push(ev)
    );
    expect(bridge).not.toBeNull();

    // 1) Before any outbound speech: inbound PCM16 passes through unmodified
    const frame0 = makeNonZeroPcm16(64, 100);
    eng.sendAudio(frame0, 16000);
    const out0 = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frame0.byteLength ? b : null;
    });
    expect(Buffer.from(out0)).toEqual(Buffer.from(frame0));
    expect(eng.getStats().echoGuardedFrames).toBe(0);

    // 2) agy starts speaking -> bridgeSpeaking === true -> inbound PCM16 is replaced with digital silence (same byte length, all zeros)
    events.length = 0;
    bridge!.emitSpeech();
    await waitFor(() => events.some((e) => e.type === "state" && e.state === "speaking"));

    const frameDuringSpeech = makeNonZeroPcm16(80, 200);
    eng.sendAudio(frameDuringSpeech, 16000);
    const outDuringSpeech = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frameDuringSpeech.byteLength ? b : null;
    });
    expect(outDuringSpeech.byteLength).toBe(frameDuringSpeech.byteLength);
    expect(isAllZeros(outDuringSpeech)).toBe(true);
    expect(eng.getStats().echoGuardedFrames).toBe(1);

    // 3) Wait for speakEndDebounceMs to fire onSpeakingChanged(false) -> speakingEndedAt = now (10_000)
    await waitFor(() => events.some((e) => e.type === "state" && e.state === "listening"));

    // Still inside echoGuardTailMs (at now = 10_649 < 10_000 + 650) -> still zeroed
    now = 10_649;
    const frameDuringTail = makeNonZeroPcm16(64, 300);
    eng.sendAudio(frameDuringTail, 16000);
    const outDuringTail = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frameDuringTail.byteLength ? b : null;
    });
    expect(outDuringTail.byteLength).toBe(frameDuringTail.byteLength);
    expect(isAllZeros(outDuringTail)).toBe(true);
    expect(eng.getStats().echoGuardedFrames).toBe(2);

    // 4) Tail expires (now = 10_650 === 10_000 + 650) -> inbound PCM16 passes through unmodified
    now = 10_650;
    const frameAfterTail = makeNonZeroPcm16(64, 400);
    eng.sendAudio(frameAfterTail, 16000);
    const outAfterTail = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frameAfterTail.byteLength ? b : null;
    });
    expect(Buffer.from(outAfterTail)).toEqual(Buffer.from(frameAfterTail));
    expect(eng.getStats().echoGuardedFrames).toBe(2);

    // 5) bargeIn() immediately bypasses Echo Guard for 1.5s even while bridgeSpeaking === true
    events.length = 0;
    now = 20_000;
    bridge!.emitSpeech();
    await waitFor(() => events.some((e) => e.type === "state" && e.state === "speaking"));

    eng.bargeIn();
    expect(events.some((e) => e.type === "barge_in_ack")).toBe(true);
    events.length = 0;

    // Immediately after bargeIn and at +1499ms: passes straight through
    const frameBargeStart = makeNonZeroPcm16(64, 500);
    eng.sendAudio(frameBargeStart, 16000);
    const outBargeStart = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frameBargeStart.byteLength ? b : null;
    });
    expect(Buffer.from(outBargeStart)).toEqual(Buffer.from(frameBargeStart));

    now = 20_000 + ECHO_GUARD_BARGE_IN_BYPASS_MS - 1;
    const frameBargeLate = makeNonZeroPcm16(64, 550);
    eng.sendAudio(frameBargeLate, 16000);
    const outBargeLate = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frameBargeLate.byteLength ? b : null;
    });
    expect(Buffer.from(outBargeLate)).toEqual(Buffer.from(frameBargeLate));
    expect(eng.getStats().echoGuardedFrames).toBe(2);

    // Wait for bridge speakEndDebounceMs to finish, then trigger new speech past bypass expiry -> Echo Guard re-engages
    await waitFor(() => events.some((e) => e.type === "state" && e.state === "listening"));
    events.length = 0;
    now = 20_000 + ECHO_GUARD_BARGE_IN_BYPASS_MS;
    bridge!.emitSpeech();
    await waitFor(() => events.some((e) => e.type === "state" && e.state === "speaking"));

    const frameAfterBypass = makeNonZeroPcm16(64, 600);
    eng.sendAudio(frameAfterBypass, 16000);
    const outAfterBypass = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frameAfterBypass.byteLength ? b : null;
    });
    expect(isAllZeros(outAfterBypass)).toBe(true);
    expect(eng.getStats().echoGuardedFrames).toBe(3);

    // 6) bargeIn() during the tail window clears speakingEndedAt immediately
    await waitFor(() => events.some((e) => e.type === "state" && e.state === "listening"));
    now += 100; // inside tail
    eng.bargeIn();
    const frameTailBarge = makeNonZeroPcm16(64, 650);
    eng.sendAudio(frameTailBarge, 16000);
    const outTailBarge = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frameTailBarge.byteLength ? b : null;
    });
    expect(Buffer.from(outTailBarge)).toEqual(Buffer.from(frameTailBarge));

    // 7) setEchoGuard(false) passes inbound audio unmodified even while bridgeSpeaking === true
    events.length = 0;
    now += 3_000;
    eng.setEchoGuard(false);
    bridge!.emitSpeech();
    await waitFor(() => events.some((e) => e.type === "state" && e.state === "speaking"));

    const frameGuardOff = makeNonZeroPcm16(64, 700);
    eng.sendAudio(frameGuardOff, 16000);
    const outGuardOff = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frameGuardOff.byteLength ? b : null;
    });
    expect(Buffer.from(outGuardOff)).toEqual(Buffer.from(frameGuardOff));
    expect(eng.getStats().echoGuardedFrames).toBe(3);

    // Re-enabling setEchoGuard(true) while still speaking resumes gating immediately
    eng.setEchoGuard(true);
    const frameGuardBackOn = makeNonZeroPcm16(64, 750);
    eng.sendAudio(frameGuardBackOn, 16000);
    const outGuardBackOn = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frameGuardBackOn.byteLength ? b : null;
    });
    expect(isAllZeros(outGuardBackOn)).toBe(true);
    expect(eng.getStats().echoGuardedFrames).toBe(4);
  });

  it("handles WS set_echo_guard, logs echoGuardedFrames on voice_session_closed, and records sanitized client metadata on requested/opened", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-echo-ws-"));
    const stickyPath = path.join(tmpDir, "sticky");
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    let now = 50_000;
    let bridge: EchoTestBridgeProcess | null = null;
    const fixture = buildDemoFixture();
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
      clock: () => now,
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
      store,
      stderrLog: () => {},
      nativeCliDeps: makeNativeDeps({
        stickyPath,
        clock: () => now,
        speakEndDebounceMs: 600,
        echoGuardTailMs: 650,
        onBridgeSpawned: (proc) => {
          bridge = proc;
        },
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

    const base = `http://127.0.0.1:${chosenPort}`;
    const ATHENA_KEY = spaceKey("ATHENA");
    const rawUserAgent =
      "Desk/1.0.5 (iOS 18.2; alice@example.com) Bearer secretTokenValue1234567890abcdef";

    const sessRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: base,
        "User-Agent": rawUserAgent,
        "X-Desk-Client": "Desk-iOS",
        "X-Desk-Version": "1.0.5",
        "X-Desk-Build": "8",
      },
      body: JSON.stringify({ action: "session", spaceKey: ATHENA_KEY, mode: "live" }),
    });
    const sessJson = (await sessRes.json()) as { ok: boolean; ticket: string; sessionId: string };
    expect(sessJson.ok).toBe(true);

    const wsEvents: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${chosenPort}/api/voicews`,
      [VOICE_SUBPROTOCOL, `desk-ticket-${sessJson.ticket}`],
      {
        headers: {
          Origin: base,
          "User-Agent": "Desk-iOS/1.0.5 (build 8)",
        },
      }
    );
    ws.on("message", (data, isBin) => {
      if (isBin) return;
      wsEvents.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    await waitFor(() => wsEvents.some((e) => e.type === "ready"));
    expect(bridge).not.toBeNull();

    // Trigger speech on BlackHole 16ch -> bridgeSpeaking = true
    bridge!.emitSpeech();
    await waitFor(() => wsEvents.some((e) => e.type === "state" && e.state === "speaking"));

    // Send two non-zero frames while speaking -> both zeroed by default Echo Guard
    const frame1 = makeNonZeroPcm16(64, 111);
    const frame2 = makeNonZeroPcm16(64, 222);
    ws.send(packAudioFrame(frame1, 16000));
    ws.send(packAudioFrame(frame2, 16000));
    const guardedBytes = await waitFor(() => {
      const total = bridge!.stdinWrites.reduce((acc, c) => acc + c.byteLength, 0);
      return total >= frame1.byteLength + frame2.byteLength ? bridge!.takeStdinBytes() : null;
    });
    expect(guardedBytes.byteLength).toBe(frame1.byteLength + frame2.byteLength);
    expect(isAllZeros(guardedBytes)).toBe(true);

    // Disable Echo Guard over WS -> server acks { type: "echo_guard", enabled: false } and audio passes unmodified
    ws.send(JSON.stringify({ type: "set_echo_guard", enabled: false }));
    await waitFor(() => wsEvents.some((e) => e.type === "echo_guard" && e.enabled === false));

    const frame3 = makeNonZeroPcm16(64, 333);
    ws.send(packAudioFrame(frame3, 16000));
    const unguardedBytes = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frame3.byteLength ? b : null;
    });
    expect(Buffer.from(unguardedBytes)).toEqual(Buffer.from(frame3));

    // Close session and inspect SQLite diagnostics
    const closedDone = new Promise<void>((r) => ws.once("close", () => r()));
    ws.close(1000, "done");
    await closedDone;

    const closedEvent = await waitFor(() =>
      store.recentEvents(20).find((e) => e.kind === "voice_session_closed")
    );
    const closedPayload = JSON.parse(closedEvent.payloadJson) as {
      rxAudioFrames: number;
      txAudioFrames: number;
      echoGuardedFrames: number;
      rejectedFrames: number;
      tailClippedSpeechMs: number;
      speakingEpisodes: number;
      shortSpeakingEpisodes: number;
      micGapsOver120Ms: number;
    };
    expect(closedPayload.rxAudioFrames).toBe(3);
    expect(closedPayload.txAudioFrames).toBeGreaterThanOrEqual(1);
    expect(closedPayload.echoGuardedFrames).toBe(2);
    expect(closedPayload.rejectedFrames).toBe(0);
    expect(closedPayload.tailClippedSpeechMs).toBe(0);
    expect(closedPayload.speakingEpisodes).toBeGreaterThanOrEqual(1);
    expect(typeof closedPayload.shortSpeakingEpisodes).toBe("number");
    expect(typeof closedPayload.micGapsOver120Ms).toBe("number");

    // Verify sanitized client metadata on both voice_session_requested and voice_session_opened
    const events = store.recentEvents(20);
    const reqEvent = events.find((e) => e.kind === "voice_session_requested");
    const openEvent = events.find((e) => e.kind === "voice_session_opened");
    expect(reqEvent).toBeDefined();
    expect(openEvent).toBeDefined();

    const reqPayload = JSON.parse(reqEvent!.payloadJson) as Record<string, unknown>;
    expect(reqPayload.clientApp).toBe("Desk-iOS");
    expect(reqPayload.clientVersion).toBe("1.0.5");
    expect(reqPayload.clientBuild).toBe("8");
    expect(String(reqPayload.userAgent)).toContain("Desk/1.0.5");
    expect(String(reqPayload.userAgent)).toContain("[redacted]");
    expect(String(reqPayload.userAgent)).toContain("[secret hidden]");
    expect(String(reqPayload.userAgent)).not.toContain("alice@example.com");
    expect(String(reqPayload.userAgent)).not.toContain("secretTokenValue1234567890abcdef");
    expect(String(reqPayload.userAgent)).not.toContain("\x1b");

    const openPayload = JSON.parse(openEvent!.payloadJson) as Record<string, unknown>;
    expect(openPayload.userAgent).toBe("Desk-iOS/1.0.5 (build 8)");
    expect(openPayload.clientApp).toBe("Desk-iOS");
    expect(openPayload.clientVersion).toBe("1.0.5");
    expect(openPayload.clientBuild).toBe("8");
  });

  it("ignores set_echo_guard gracefully on non-native engines and strips control chars in extractVoiceClientMeta", async () => {
    // Unit check for extractVoiceClientMeta hygiene (control chars, ANSI, bidi, email, credentials)
    const meta = extractVoiceClientMeta({
      "User-Agent": "Desk/1.0.4\r\nFakeLine\u202E \x1b[31mANSI\x1b[0m Bearer\x00secretTokenValue1234567890abcdef",
      "X-Desk-App": "Desk-Mac\x00",
    });
    expect(meta?.userAgent).toBe("Desk/1.0.4 FakeLine ANSI Bearer [secret hidden]");
    expect(meta?.clientApp).toBe("Desk-Mac");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-echo-nonnative-"));
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const fixture = buildDemoFixture();
    const store = createSqliteEventStore(":memory:");
    const voiceCfg = makeVoiceConfig("unconfigured");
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
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
      store,
      stderrLog: () => {},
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

    const base = `http://127.0.0.1:${chosenPort}`;
    const sessRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ action: "session", mode: "live" }),
    });
    const sessJson = (await sessRes.json()) as { ok: boolean; ticket: string };
    expect(sessJson.ok).toBe(true);

    const wsEvents: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${chosenPort}/api/voicews`,
      [VOICE_SUBPROTOCOL, `desk-ticket-${sessJson.ticket}`],
      { headers: { Origin: base } }
    );
    ws.on("message", (data, isBin) => {
      if (isBin) return;
      wsEvents.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    await waitFor(() => wsEvents.some((e) => e.type === "ready"));

    ws.send(JSON.stringify({ type: "set_echo_guard", enabled: false }));
    ws.send(JSON.stringify({ type: "ping" }));
    await waitFor(() => wsEvents.some((e) => e.type === "pong"));

    expect(wsEvents.some((e) => e.type === "error")).toBe(false);
    expect(wsEvents.some((e) => e.type === "echo_guard")).toBe(false);

    const closedDone = new Promise<void>((r) => ws.once("close", () => r()));
    ws.close(1000, "done");
    await closedDone;

    const closedEvent = await waitFor(() =>
      store.recentEvents(20).find((e) => e.kind === "voice_session_closed")
    );
    const closedPayload = JSON.parse(closedEvent.payloadJson) as {
      echoGuardedFrames: number;
      rejectedFrames: number;
      tailClippedSpeechMs: number;
      speakingEpisodes: number;
      shortSpeakingEpisodes: number;
      micGapsOver120Ms: number;
    };
    expect(closedPayload.echoGuardedFrames).toBe(0);
    expect(closedPayload.rejectedFrames).toBe(0);
    expect(closedPayload.tailClippedSpeechMs).toBe(0);
    expect(closedPayload.speakingEpisodes).toBe(0);
    expect(closedPayload.shortSpeakingEpisodes).toBe(0);
    expect(closedPayload.micGapsOver120Ms).toBe(0);
  });

  it("uses monotonic performance.now() when deps.clock is omitted so a -1h Date.now() NTP jump never stretches the echo tail", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-echo-mono-"));
    const stickyPath = path.join(tmpDir, "sticky");
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    let bridge: EchoTestBridgeProcess | null = null;
    const events: EngineEvent[] = [];
    const fixture = buildDemoFixture();
    const voiceCfg = makeVoiceConfig("native_cli");
    const snapshot = {
      schemaVersion: "desk-v2-1" as const,
      generatedAt: Date.now(),
      port: 8765,
      herdrOnline: true,
      herdrError: null,
      spaces: fixture.spaces,
      decisions: [],
      permissions: [],
      rolloverCandidates: [],
      voice: {
        engine: "native_cli" as const,
        label: "Engine C",
        ready: true,
        isCloud: true,
        audioOut: "pcm16" as const,
        hint: "",
      },
      telemetry: {
        updatedAt: 0,
        host: { hostname: "mac", memUsedGb: 1, memTotalGb: 24, memPct: 4, load1m: 1, cpuCores: 10 },
        minis: [],
        gcpSpot: { activeCount: 0, estimatedMonthUsd: 0, capUsd: 290, vms: [] },
        quotas: [],
      },
    };

    // Deliberately omit deps.clock!
    const baseDeps = makeNativeDeps({
      stickyPath,
      clock: () => 0,
      speakEndDebounceMs: 30,
      echoGuardTailMs: 80,
      onBridgeSpawned: (proc) => {
        bridge = proc;
      },
    });
    const { clock: _omitted, ...depsWithoutClock } = baseDeps;
    const ctrl = createNativeCliController({ stateDir: tmpDir, nativeCfg: voiceCfg.nativeCli!, deps: depsWithoutClock });
    const eng = new NativeCliVoiceEngine(voiceCfg, tmpDir, () => snapshot, ctrl, depsWithoutClock);
    cleanupHandles.push(() => eng.closeAsync());

    await eng.open(
      {
        sessionId: "s-mono",
        mode: "live",
        targetSpaceKey: fixture.spaces[0]!.spaceKey,
        targetPaneId: "w2D:p8S",
        targetLabel: "ATHENA",
        userName: "Alice",
        origin: "local",
      },
      (ev) => events.push(ev)
    );

    events.length = 0;
    bridge!.emitSpeech();
    await waitFor(() => events.some((e) => e.type === "state" && e.state === "speaking"));
    await waitFor(() => events.some((e) => e.type === "state" && e.state === "listening"));

    // Simulate NTP stepping wall clock BACK by 1 hour during the 80ms echo tail
    const realDateNow = Date.now;
    Date.now = () => realDateNow() - 3_600_000;
    try {
      await new Promise((r) => setTimeout(r, 110));
      const frame = makeNonZeroPcm16(64, 999);
      eng.sendAudio(frame, 16000);
      const out = await waitFor(() => {
        const b = bridge!.takeStdinBytes();
        return b.byteLength === frame.byteLength ? b : null;
      });
      // Must pass unmodified because monotonic clock advanced 110ms > 80ms tail!
      expect(Buffer.from(out)).toEqual(Buffer.from(frame));
    } finally {
      Date.now = realDateNow;
    }
  });

  it("parses, defaults, and validates nativeCli echoGuardTailMs, speakEndDebounceMs, speakerModelPath, and speakerModelSha256", async () => {
    const def = await Effect.runPromise(validateVoiceConfig({ voice: { engine: "native_cli" } }));
    expect(def.nativeCli?.echoGuardTailMs).toBe(650);
    expect(def.nativeCli?.speakEndDebounceMs).toBe(650);

    const snake = await Effect.runPromise(
      validateVoiceConfig({
        voice: {
          engine: "native_cli",
          native_cli: {
            echo_guard_tail_ms: 0,
            speak_end_debounce_ms: 3000,
            speaker_model_path: "/tmp/model.onnx",
            speaker_model_sha256: "a".repeat(64),
          },
        },
      })
    );
    expect(snake.nativeCli?.echoGuardTailMs).toBe(0);
    expect(snake.nativeCli?.speakEndDebounceMs).toBe(3000);
    expect(snake.nativeCli?.speakerModelPath).toBe("/tmp/model.onnx");
    expect(snake.nativeCli?.speakerModelSha256).toBe("a".repeat(64));

    const badTailNeg = await Effect.runPromise(
      validateVoiceConfig({ voice: { nativeCli: { echoGuardTailMs: -1 } } }).pipe(Effect.either)
    );
    expect(badTailNeg._tag).toBe("Left");

    const badTailHigh = await Effect.runPromise(
      validateVoiceConfig({ voice: { nativeCli: { echoGuardTailMs: 3001 } } }).pipe(Effect.either)
    );
    expect(badTailHigh._tag).toBe("Left");

    const badDebounceLow = await Effect.runPromise(
      validateVoiceConfig({ voice: { nativeCli: { speakEndDebounceMs: 99 } } }).pipe(Effect.either)
    );
    expect(badDebounceLow._tag).toBe("Left");

    const badDebounceHigh = await Effect.runPromise(
      validateVoiceConfig({ voice: { nativeCli: { speakEndDebounceMs: 3001 } } }).pipe(Effect.either)
    );
    expect(badDebounceHigh._tag).toBe("Left");

    const optOut = await Effect.runPromise(
      validateVoiceConfig({ voice: { nativeCli: { speakerModelPath: null } } })
    );
    expect(optOut.nativeCli?.speakerModelPath).toBeNull();

    const badSha = await Effect.runPromise(
      validateVoiceConfig({ voice: { nativeCli: { speakerModelSha256: "not-hex" } } }).pipe(Effect.either)
    );
    expect(badSha._tag).toBe("Left");
  });

  it("handles playout_drained WS command cleanly to release echo tail early", async () => {
    const cmd = Schema.decodeUnknownSync(VoiceCommand)({
      type: "playout_drained",
      sessionId: "s-1",
    });
    expect(cmd).toEqual({ type: "playout_drained", sessionId: "s-1" });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-echo-drain-"));
    const stickyPath = path.join(tmpDir, "sticky");
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    let now = 30_000;
    let bridge: EchoTestBridgeProcess | null = null;
    const fixture = buildDemoFixture();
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
      clock: () => now,
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
      store,
      stderrLog: () => {},
      nativeCliDeps: makeNativeDeps({
        stickyPath,
        clock: () => now,
        speakEndDebounceMs: 25,
        echoGuardTailMs: 2000,
        onBridgeSpawned: (proc) => {
          bridge = proc;
        },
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

    const base = `http://127.0.0.1:${chosenPort}`;
    const sessRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ action: "session", spaceKey: spaceKey("ATHENA"), mode: "live" }),
    });
    const sessJson = (await sessRes.json()) as { ok: boolean; ticket: string; sessionId: string };
    const wsEvents: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${chosenPort}/api/voicews`,
      [VOICE_SUBPROTOCOL, `desk-ticket-${sessJson.ticket}`],
      { headers: { Origin: base } }
    );
    ws.on("message", (data, isBin) => {
      if (!isBin) wsEvents.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    await waitFor(() => wsEvents.some((e) => e.type === "ready"));

    wsEvents.length = 0;
    bridge!.emitSpeech();
    await waitFor(() => wsEvents.some((e) => e.type === "state" && e.state === "speaking"));
    await waitFor(() => wsEvents.some((e) => e.type === "state" && e.state === "listening"));

    // Inside 2000ms tail: send playout_drained -> next audio passes immediately
    now += 100;
    ws.send(JSON.stringify({ type: "playout_drained", sessionId: sessJson.sessionId }));
    ws.send(JSON.stringify({ type: "ping" }));
    await waitFor(() => wsEvents.some((e) => e.type === "pong"));

    const frame = makeNonZeroPcm16(64, 777);
    ws.send(packAudioFrame(frame, 16000));
    const out = await waitFor(() => {
      const b = bridge!.takeStdinBytes();
      return b.byteLength === frame.byteLength ? b : null;
    });
    expect(Buffer.from(out)).toEqual(Buffer.from(frame));

    const closedDone = new Promise<void>((r) => ws.once("close", () => r()));
    ws.close(1000, "done");
    await closedDone;
  });
});
