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
  createVoiceDiagnosticsLogger,
  defaultNativeCliConfig,
  detectAgyLiveVoiceInScreen,
  invalidateMacAudioRouteCache,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  NativeCliVoiceEngine,
  readAudioInputSticky,
  readAudioRestoreState,
  recoverStaleAudioState,
  spaceKey,
  writeAudioInputSticky,
  writeAudioRestoreState,
  type DeskServerHandle,
  type NativeCliExecDeps,
  type VoiceConfig,
} from "@desk-v2/server";
import { packAudioFrame, VOICE_SUBPROTOCOL } from "@desk-v2/schema";
import { removeTempDir, waitFor } from "./support/sync.js";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  invalidateMacAudioRouteCache();
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

class FakeBridgeProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;

  emitReady(): void {
    this.stderr.write(JSON.stringify({ event: "ready", inDevice: "BlackHole 16ch", outDevice: "BlackHole 2ch" }) + "\n");
  }

  emitSpeech(): void {
    const samples = new Int16Array(160);
    samples.fill(3500);
    const buf = Buffer.allocUnsafe(samples.length * 2);
    for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i]!, i * 2);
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

function makeVoiceConfig(): VoiceConfig {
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
      wsUrl: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    },
    lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 10 },
    nativeCli: defaultNativeCliConfig(),
  };
}

describe("Engine C Mac <-> iPhone Seamless Handoff, Collision Guards & Diagnostics", () => {
  it("detects agy Live Voice footer accurately and ignores chat scrollback", () => {
    const liveFooter = [
      "Some assistant reply",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "  \x1b[32m● Live 08:48\x1b[0m · listening · You: hello · f6 mute · f7 hang up",
      "────────────────────────────────",
      "Gemini 4 Neon (XHigh) · ctx 37%",
    ].join("\n");
    expect(detectAgyLiveVoiceInScreen(liveFooter)).toEqual({ active: true, muted: false });

    const mutedFooter = [
      ">",
      "  ● Live 02:10 · muted · f6 unmute · f7 hang up",
      "Gemini 4 Neon (XHigh) · ctx 37%",
    ].join("\n");
    expect(detectAgyLiveVoiceInScreen(mutedFooter)).toEqual({ active: true, muted: true });

    // Transcript saying "muted" while listening must NOT misclassify as muted
    const transcriptWordMuted = [
      ">",
      "  ● Live 08:48 · listening · You: I muted the TV · f6 mute · f7 hang up",
      "Gemini 4 Neon (XHigh) · ctx 37%",
    ].join("\n");
    expect(detectAgyLiveVoiceInScreen(transcriptWordMuted)).toEqual({ active: true, muted: false });

    // Mentioning f6 mute / f7 hang up in chat right near the bottom WITHOUT a Live clock must NOT false-positive
    const chatNearBottom = [
      "Remember that f6 mute · f7 hang up controls voice.",
      ">",
      "Gemini 4 Neon (XHigh) · ctx 37%",
    ].join("\n");
    expect(detectAgyLiveVoiceInScreen(chatNearBottom)).toEqual({ active: false, muted: false });

    // Mentioning f6 mute / Live in scrollback far above the bottom bar must NOT trigger a false positive
    const chatScrollback = [
      "Earlier we noted that ● Live 08:48 shows f6 mute · f7 hang up in the footer.",
      "line 1",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8",
      ">",
      "Gemini 4 Neon (XHigh) · ctx 37%",
    ].join("\n");
    expect(detectAgyLiveVoiceInScreen(chatScrollback)).toEqual({ active: false, muted: false });
  });

  it("refuses Engine C when Mac agy Live Voice is active (without touching CoreAudio), transfers cleanly on takeover, and restores MDR-1000X input/output/sticky + logs SQLite events", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-handoff-"));
    const stickyPath = path.join(tmpDir, "sticky");
    cleanupHandles.push(() => removeTempDir(tmpDir));

    // Simulate owner actively talking on Mac with MDR-1000X headphones
    writeAudioInputSticky(stickyPath, { mode: "session", device: "MDR-1000X" }, 60);
    let currentInput = "MDR-1000X";
    let currentOutput = "MDR-1000X";
    let athenaVoiceLive = true;
    const execCalls: Array<{ file: string; args: ReadonlyArray<string> }> = [];
    const stderrLines: string[] = [];
    const bridges: FakeBridgeProcess[] = [];

    const mockDeps: NativeCliExecDeps = {
      platform: "darwin",
      switchDelayMs: 10,
      speakEndDebounceMs: 30,
      stickyFilePath: stickyPath,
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
        if (args[0] === "pane" && args[1] === "read") {
          if (args[2] === "w2D:p8S" && athenaVoiceLive) {
            return { stdout: ">\n● Live 01:56 · listening · f6 mute · f7 hang up\nGemini 4 Neon\n", stderr: "" };
          }
          return { stdout: ">\nGemini 4 Neon\n", stderr: "" };
        }
        if (args[0] === "pane" && args[1] === "send-keys" && args[2] === "w2D:p8S") {
          if (args[3] === "f7") athenaVoiceLive = false;
          if (args[3] === "f6") athenaVoiceLive = true;
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "-c" && args[2] === "input") return { stdout: `${currentInput}\n`, stderr: "" };
        if (args[0] === "-c" && args[2] === "output") return { stdout: `${currentOutput}\n`, stderr: "" };
        if (args[0] === "roam" && args[1]) {
          currentInput = args[1];
          fs.writeFileSync(stickyPath, `pinned ${args[1]}\n`, { mode: 0o600 });
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "desk") {
          currentInput = "External Microphone";
          try { fs.unlinkSync(stickyPath); } catch {}
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "-s" && args[2] === "-t" && args[3] === "output" && args[1]) {
          currentOutput = args[1];
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "-s" && args[2] === "-t" && args[3] === "input" && args[1]) {
          currentInput = args[1];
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

    const fixture = buildDemoFixture();
    const store = createSqliteEventStore(":memory:");
    const voiceCfg = makeVoiceConfig();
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
      stderrLog: (line) => stderrLines.push(line),
      nativeCliDeps: mockDeps,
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
    const postHdrs = { "Content-Type": "application/json", Origin: base };
    const ATHENA_KEY = spaceKey("ATHENA");

    // 1) First tap WITHOUT takeover must refuse busy:true and NEVER touch Mac audio or send f6/f7
    const busyRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: postHdrs,
      body: JSON.stringify({ action: "session", spaceKey: ATHENA_KEY, mode: "live" }),
    });
    const busyJson = (await busyRes.json()) as { ok: boolean; busy?: boolean; error?: string };
    expect(busyJson.ok).toBe(false);
    expect(busyJson.busy).toBe(true);
    expect(busyJson.error).toMatch(/already running on your Mac in ATHENA/i);
    expect(busyJson).toMatchObject({ errorCode: "mac_voice_active", spaceLabel: "ATHENA" });
    expect(currentInput).toBe("MDR-1000X");
    expect(currentOutput).toBe("MDR-1000X");
    expect(execCalls.some((c) => c.args[0] === "roam" || c.args[0] === "-s" || c.args[3] === "f6" || c.args[3] === "f7")).toBe(false);

    // 2) Tap Take Over (takeover: true) -> cleanly hangs up Mac call (f7), switches to BlackHole, sends f6
    const takeRes = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: postHdrs,
      body: JSON.stringify({ action: "session", spaceKey: ATHENA_KEY, mode: "live", takeover: true }),
    });
    const takeJson = (await takeRes.json()) as { ok: boolean; ticket: string };
    expect(takeJson.ok).toBe(true);

    const ws = new WebSocket(
      `ws://127.0.0.1:${chosenPort}/api/voicews`,
      [VOICE_SUBPROTOCOL, `desk-ticket-${takeJson.ticket}`],
      { headers: { Origin: base } }
    );
    let clientAudioFrames = 0;
    await new Promise<void>((resolve, reject) => {
      ws.once("error", reject);
      ws.on("message", (data, isBin) => {
        if (isBin) {
          clientAudioFrames++;
          return;
        }
        const ev = JSON.parse(data.toString()) as { type?: string };
        if (ev.type === "ready") resolve();
      });
    });

    // Verify BlackHole is active AND audio-restore.json saved BOTH MDR-1000X input/output + sticky
    expect(currentInput).toBe("BlackHole 2ch");
    expect(currentOutput).toBe("BlackHole 16ch");
    const savedState = readAudioRestoreState(tmpDir);
    expect(savedState?.previousInput).toBe("MDR-1000X");
    expect(savedState?.previousOutput).toBe("MDR-1000X");
    expect(savedState?.previousStickyMode).toBe("session");
    expect(savedState?.previousStickyDevice).toBe("MDR-1000X");

    // Verify F7 ran BEFORE switching to BlackHole, and F6 ran AFTER
    const callSeq = execCalls.map((c) => c.args.join(" "));
    const f7Idx = callSeq.indexOf("pane send-keys w2D:p8S f7");
    const roamIdx = callSeq.indexOf("roam BlackHole 2ch");
    const f6Idx = callSeq.indexOf("pane send-keys w2D:p8S f6");
    expect(f7Idx).toBeGreaterThan(-1);
    expect(roamIdx).toBeGreaterThan(f7Idx);
    expect(f6Idx).toBeGreaterThan(roamIdx);

    // One frame each way. The bridge speaks only now: whatever it hears before F6 is dropped on purpose.
    expect(bridges.length).toBe(1);
    const bridge = bridges[0]!;
    ws.send(packAudioFrame(new Uint8Array(64), 16000));
    await waitFor(() => bridge.stdin.readableLength > 0, "the mic frame to reach the bridge");
    bridge.emitSpeech();
    await waitFor(() => clientAudioFrames > 0, "the bridge speech to reach the client");

    // 3) Hang up -> restores BOTH MDR-1000X output AND input AND backdated session sticky (NOT mic desk!)
    const closedDone = new Promise<void>((r) => ws.once("close", () => r()));
    ws.close(1000, "done");
    await closedDone;
    await waitFor(
      () => store.recentEvents(30).some((e) => e.kind === "voice_session_closed"),
      "the voice_session_closed event"
    );

    expect(currentOutput).toBe("MDR-1000X");
    expect(currentInput).toBe("MDR-1000X");
    expect(readAudioRestoreState(tmpDir)).toBeNull();
    expect(readAudioInputSticky(stickyPath)).toEqual({ mode: "session", device: "MDR-1000X" });
    const stickyAgeSec = (Date.now() - fs.statSync(stickyPath).mtimeMs) / 1000;
    expect(stickyAgeSec).toBeGreaterThanOrEqual(20);

    // 4) Verify rich structured diagnostics in SQLite events + stderr with zero ticket/secret leaks
    const events = store.recentEvents(30);
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain("voice_session_rejected");
    expect(kinds).toContain("voice_session_requested");
    expect(kinds).toContain("voice_takeover_mac");
    expect(kinds).toContain("voice_audio_switched");
    expect(kinds).toContain("voice_session_opened");
    expect(kinds).toContain("voice_audio_restored");
    expect(kinds).toContain("voice_session_closed");

    const closedEvent = events.find((e) => e.kind === "voice_session_closed");
    const closedPayload = JSON.parse(closedEvent!.payloadJson) as { rxAudioFrames: number; txAudioFrames: number };
    expect(closedPayload.rxAudioFrames).toBeGreaterThanOrEqual(1);
    expect(closedPayload.txAudioFrames).toBeGreaterThanOrEqual(1);

    const allLogs = JSON.stringify(events) + "\n" + stderrLines.join("\n");
    expect(allLogs).not.toContain(takeJson.ticket);
  });

  it("preserves manual user audio rescue on close and falls back cleanly when Bluetooth headset disconnects", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-rescue-"));
    const stickyPath = path.join(tmpDir, "sticky");
    cleanupHandles.push(() => removeTempDir(tmpDir));

    // Case A: User manually rescued BOTH input & output to MDR-1000X while Engine C was open
    let currentInput = "MDR-1000X";
    let currentOutput = "MDR-1000X";
    let micDeskCalled = false;
    const fixture = buildDemoFixture();
    const voiceCfg = makeVoiceConfig();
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
      voice: { engine: "native_cli" as const, label: "Engine C", ready: true, isCloud: true, audioOut: "pcm16" as const, hint: "" },
      telemetry: { updatedAt: 0, host: { hostname: "mac", memUsedGb: 1, memTotalGb: 24, memPct: 4, load1m: 1, cpuCores: 10 }, minis: [], gcpSpot: { activeCount: 0, estimatedMonthUsd: 0, capUsd: 290, vms: [] }, quotas: [] },
    };

    const makeDeps = (btConnected: () => boolean, hasWiredHeadphones: () => boolean): NativeCliExecDeps => ({
      platform: "darwin",
      switchDelayMs: 5,
      stickyFilePath: stickyPath,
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
        if (args[0] === "-c" && args[2] === "input") return { stdout: `${currentInput}\n`, stderr: "" };
        if (args[0] === "-c" && args[2] === "output") return { stdout: `${currentOutput}\n`, stderr: "" };
        if (args[0] === "-a" && args[2] === "output") {
          return { stdout: "BlackHole 16ch\nMac mini Speakers\n", stderr: "" };
        }
        if (args[0] === "roam" && args[1]) {
          currentInput = args[1];
          fs.writeFileSync(stickyPath, `pinned ${args[1]}\n`, { mode: 0o600 });
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "desk") {
          micDeskCalled = true;
          currentInput = "External Microphone";
          try { fs.unlinkSync(stickyPath); } catch {}
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "-s" && args[2] === "-t" && args[3] === "output" && args[1]) {
          if (args[1] === "MDR-1000X" && !btConnected()) throw new Error("device disconnected");
          if (args[1] === "External Headphones" && !hasWiredHeadphones()) throw new Error("unplugged");
          currentOutput = args[1];
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "-s" && args[2] === "-t" && args[3] === "input" && args[1]) {
          if (args[1] === "MDR-1000X" && !btConnected()) throw new Error("device disconnected");
          currentInput = args[1];
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      spawnBridge: () => {
        const proc = new FakeBridgeProcess();
        queueMicrotask(() => proc.emitReady());
        return proc as unknown as ChildProcess;
      },
    });

    const depsA = makeDeps(() => true, () => true);
    const ctrlA = createNativeCliController({ stateDir: tmpDir, nativeCfg: voiceCfg.nativeCli!, deps: depsA });
    const engA = new NativeCliVoiceEngine(voiceCfg, tmpDir, () => snapshot, ctrlA, depsA);
    await engA.open(
      {
        sessionId: "s-rescue",
        mode: "live",
        targetSpaceKey: fixture.spaces[0]!.spaceKey,
        targetPaneId: "w2D:p8S",
        targetLabel: "ATHENA",
        userName: "Alice",
        origin: "dev-iphone",
      },
      () => {}
    );
    expect(currentInput).toBe("BlackHole 2ch");
    expect(currentOutput).toBe("BlackHole 16ch");

    // Simulate user manually switching BOTH input & output back to MDR-1000X while BlackHole pin lingers
    currentInput = "MDR-1000X";
    currentOutput = "MDR-1000X";
    await engA.closeAsync();

    // Must NOT call mic desk or clobber MDR-1000X, and must replace lingering BlackHole pin with session MDR-1000X
    expect(micDeskCalled).toBe(false);
    expect(currentInput).toBe("MDR-1000X");
    expect(currentOutput).toBe("MDR-1000X");
    expect(readAudioInputSticky(stickyPath)).toEqual({ mode: "session", device: "MDR-1000X" });

    // Case B: Bluetooth headphones AND wired headphones are both unavailable on close -> scans real output + mic desk
    let btOnline = true;
    const depsB = makeDeps(() => btOnline, () => false);
    const ctrlB = createNativeCliController({ stateDir: tmpDir, nativeCfg: voiceCfg.nativeCli!, deps: depsB });
    const engB = new NativeCliVoiceEngine(voiceCfg, tmpDir, () => snapshot, ctrlB, depsB);
    await engB.open(
      {
        sessionId: "s-bt-drop",
        mode: "live",
        targetSpaceKey: fixture.spaces[0]!.spaceKey,
        targetPaneId: "w2D:p8S",
        targetLabel: "ATHENA",
        userName: "Alice",
        origin: "dev-iphone",
      },
      () => {}
    );
    btOnline = false; // Headphones powered off while walking
    await engB.closeAsync();

    expect(currentInput).toBe("External Microphone");
    expect(currentOutput).toBe("Mac mini Speakers");
    expect(readAudioRestoreState(tmpDir)).toBeNull();
  });

  it("serializes concurrent closeAsync() during in-flight open() so audio never strands on BlackHole", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-race-"));
    const stickyPath = path.join(tmpDir, "sticky");
    cleanupHandles.push(() => removeTempDir(tmpDir));

    let currentInput = "External Microphone";
    let currentOutput = "MDR-1000X";
    let bridgeSpawned = false;
    let resolveRoam!: () => void;
    const roamStarted = new Promise<void>((resolveStarted) => {
      resolveRoam = resolveStarted;
    });
    let releaseRoam!: () => void;
    const roamGate = new Promise<void>((r) => {
      releaseRoam = r;
    });

    const fixture = buildDemoFixture();
    const voiceCfg = makeVoiceConfig();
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
      voice: { engine: "native_cli" as const, label: "Engine C", ready: true, isCloud: true, audioOut: "pcm16" as const, hint: "" },
      telemetry: { updatedAt: 0, host: { hostname: "mac", memUsedGb: 1, memTotalGb: 24, memPct: 4, load1m: 1, cpuCores: 10 }, minis: [], gcpSpot: { activeCount: 0, estimatedMonthUsd: 0, capUsd: 290, vms: [] }, quotas: [] },
    };

    const deps: NativeCliExecDeps = {
      platform: "darwin",
      stickyFilePath: stickyPath,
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
        if (args[0] === "-c" && args[2] === "input") return { stdout: `${currentInput}\n`, stderr: "" };
        if (args[0] === "-c" && args[2] === "output") return { stdout: `${currentOutput}\n`, stderr: "" };
        if (args[0] === "roam" && args[1]) {
          resolveRoam();
          await roamGate;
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
        bridgeSpawned = true;
        const proc = new FakeBridgeProcess();
        queueMicrotask(() => proc.emitReady());
        return proc as unknown as ChildProcess;
      },
    };

    const ctrl = createNativeCliController({ stateDir: tmpDir, nativeCfg: voiceCfg.nativeCli!, deps });
    const eng = new NativeCliVoiceEngine(voiceCfg, tmpDir, () => snapshot, ctrl, deps);

    const openPromise = eng.open(
      {
        sessionId: "s-race",
        mode: "live",
        targetSpaceKey: fixture.spaces[0]!.spaceKey,
        targetPaneId: "w2D:p8S",
        targetLabel: "ATHENA",
        userName: "Alice",
        origin: "dev-iphone",
      },
      () => {}
    );

    // Wait until mic roam is actively in flight, then trigger concurrent closeAsync()
    await roamStarted;
    const closePromise = eng.closeAsync();
    releaseRoam();

    await expect(openPromise).rejects.toThrow(/closed/i);
    await closePromise;

    // Must NOT have spawned bridge or left BlackHole active; singleton lock must be free
    expect(bridgeSpawned).toBe(false);
    expect(currentInput).toBe("External Microphone");
    expect(currentOutput).toBe("MDR-1000X");
    expect(readAudioRestoreState(tmpDir)).toBeNull();
    expect(ctrl.getActiveSession()).toBeNull();
  });

  it("recovers saved Bluetooth headset input + sticky on SIGKILL startup recovery and supports POST /api/voice action=stop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-recover-bt-"));
    const stickyPath = path.join(tmpDir, "sticky");
    cleanupHandles.push(() => removeTempDir(tmpDir));

    writeAudioRestoreState(tmpDir, {
      active: true,
      pid: 999999,
      paneId: "w2D:p8S",
      previousOutput: "MDR-1000X",
      previousInput: "MDR-1000X",
      previousStickyMode: "session",
      previousStickyDevice: "MDR-1000X",
      startedAt: Date.now() - 10_000,
    });

    let currentInput = "BlackHole 2ch";
    let currentOutput = "BlackHole 16ch";
    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());

    const recovered = await recoverStaleAudioState(tmpDir, defaultNativeCliConfig(), {
      isPidAlive: () => false,
      stickyFilePath: stickyPath,
      logger: createVoiceDiagnosticsLogger({ store, stderrLog: () => {} }),
      execFile: async (_file, args) => {
        if (args[0] === "-s" && args[2] === "-t" && args[3] === "output" && args[1]) currentOutput = args[1];
        if (args[0] === "-s" && args[2] === "-t" && args[3] === "input" && args[1]) currentInput = args[1];
        return { stdout: "", stderr: "" };
      },
    });

    expect(recovered).toBe(true);
    expect(currentOutput).toBe("MDR-1000X");
    expect(currentInput).toBe("MDR-1000X");
    expect(readAudioInputSticky(stickyPath)).toEqual({ mode: "session", device: "MDR-1000X" });
    expect(readAudioRestoreState(tmpDir)).toBeNull();
    expect(store.recentEvents(5).some((e) => e.kind === "voice_audio_recovered")).toBe(true);

    // Verify POST /api/voice action="stop" rescues a stranded BlackHole route even with 0 sessions
    currentInput = "BlackHole 2ch";
    currentOutput = "BlackHole 16ch";
    const fixture = buildDemoFixture();
    const voiceCfg = makeVoiceConfig();
    const herdr = makeHerdrAdapter({
      deskV1StateDir: "/tmp/unused",
      seatsDir: "/Users/alice/.desk-server/seats",
      scratchDir: "/tmp",
      userName: "Alice",
      store,
      fixture,
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: "/tmp/unused", store, fixtureDecisions: [] });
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
        spaces: fixture.spaces,
        decisions: [],
        permissions: [],
        rolloverCandidates: [],
        voice: { engine: "native_cli", label: "Engine C", ready: true, isCloud: true, audioOut: "pcm16", hint: "" },
        telemetry: { updatedAt: 0, host: { hostname: "mac", memUsedGb: 1, memTotalGb: 24, memPct: 4, load1m: 1, cpuCores: 10 }, minis: [], gcpSpot: { activeCount: 0, estimatedMonthUsd: 0, capUsd: 290, vms: [] }, quotas: [] },
      }),
      herdr,
      askJake,
      store,
      stderrLog: () => {},
      nativeCliDeps: {
        platform: "darwin",
        stickyFilePath: stickyPath,
        accessExecutable: () => true,
        execFile: async (_file, args) => {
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
      },
    });

    const stopRes = (await voice.handlePost({ action: "stop" }, "local", "local")) as {
      ok: boolean;
      recovered: boolean;
      audioRoute: { blackholeActive: boolean; input: string; output: string };
    };
    expect(stopRes.ok).toBe(true);
    expect(stopRes.recovered).toBe(true);
    expect(stopRes.audioRoute.blackholeActive).toBe(false);
    expect(currentInput).toBe("External Microphone");
    expect(currentOutput).toBe("External Headphones");

    // Remote clients cannot trigger local-only restore_audio
    const remoteRestore = (await voice.handlePost({ action: "restore_audio" }, "dev-other", "remote")) as {
      ok: boolean;
      error?: string;
    };
    expect(remoteRestore.ok).toBe(false);
    expect(remoteRestore.error).toMatch(/local Mac/i);
  });

  it("hard-blocks Engine C even with takeover=true when a private local:true Space has an active Mac voice call, without leaking the private Space label", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-priv-mac-"));
    cleanupHandles.push(() => removeTempDir(tmpDir));

    const fixture = buildDemoFixture();
    const privSpace = {
      ...fixture.spaces[0]!,
      spaceKey: spaceKey("PERSONAL TAX SECRET"),
      workspaceId: "w9T",
      label: "PERSONAL TAX SECRET",
      isAthena: false,
      local: true,
      primaryPaneId: "w9T:p1",
      panes: [
        {
          ...fixture.spaces[0]!.panes[0]!,
          paneId: "w9T:p1",
          workspaceId: "w9T",
          agent: "agy" as const,
          local: true,
        },
      ],
    };
    const allSpaces = [...fixture.spaces, privSpace];
    const execCalls: Array<ReadonlyArray<string>> = [];
    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());

    const herdr = makeHerdrAdapter({
      deskV1StateDir: "/tmp/unused",
      seatsDir: "/Users/alice/.desk-server/seats",
      scratchDir: "/tmp",
      userName: "Alice",
      store,
      fixture: { spaces: allSpaces, permissions: [] },
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: "/tmp/unused", store, fixtureDecisions: [] });
    const voice = makeVoiceService({
      cfg: makeVoiceConfig(),
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => ({
        schemaVersion: "desk-v2-1",
        generatedAt: Date.now(),
        port: 8765,
        herdrOnline: true,
        herdrError: null,
        spaces: allSpaces,
        decisions: [],
        permissions: [],
        rolloverCandidates: [],
        voice: { engine: "native_cli", label: "Engine C", ready: true, isCloud: true, audioOut: "pcm16", hint: "" },
        telemetry: { updatedAt: 0, host: { hostname: "mac", memUsedGb: 1, memTotalGb: 24, memPct: 4, load1m: 1, cpuCores: 10 }, minis: [], gcpSpot: { activeCount: 0, estimatedMonthUsd: 0, capUsd: 290, vms: [] }, quotas: [] },
      }),
      herdr,
      askJake,
      store,
      stderrLog: () => {},
      nativeCliDeps: {
        platform: "darwin",
        accessExecutable: () => true,
        execFile: async (_file, args) => {
          execCalls.push(args);
          if (args[0] === "pane" && args[1] === "read" && args[2] === "w9T:p1") {
            return { stdout: ">\n● Live 04:12 · listening · f6 mute · f7 hang up\nGemini 4 Neon\n", stderr: "" };
          }
          return { stdout: ">\nGemini 4 Neon\n", stderr: "" };
        },
      },
    });

    const resp = (await voice.handlePost(
      { action: "session", spaceKey: spaceKey("ATHENA"), takeover: true },
      "dev-iphone",
      "remote"
    )) as { ok: boolean; busy?: boolean; error?: string };

    expect(resp.ok).toBe(false);
    expect(resp.busy).toBeUndefined();
    expect(resp.error).toMatch(/private Space/i);
    expect(resp.error).not.toContain("PERSONAL TAX SECRET");
    expect(resp).toMatchObject({ errorCode: "private_mac_voice_active" });
    expect(resp).not.toHaveProperty("spaceLabel");
    // Must NEVER send f7, f6, mic roam, or SwitchAudioSource when private Mac call is active
    expect(execCalls.some((a) => a.includes("f7") || a.includes("f6") || a[0] === "roam" || a[0] === "-s")).toBe(false);
    expect(JSON.stringify(store.recentEvents(5))).not.toContain("PERSONAL TAX SECRET");
  });
});
