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
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  NativeCliVoiceEngine,
  readAudioRestoreState,
  spaceKey,
  type DeskServerHandle,
  type EngineEvent,
  type NativeCliExecDeps,
  type StaleAgyGuardApi,
  type VoiceConfig,
} from "@desk-v2/server";
import { packAudioFrame, VOICE_DIRECT_CAPABILITY, VOICE_SUBPROTOCOL, type DeskSnapshot } from "@desk-v2/schema";

const NATIVE = defaultNativeCliConfig();
const DIRECT = [VOICE_DIRECT_CAPABILITY];
const ATHENA_PANE = "w2D:p8S";
const DESK_PANE = "w3A:p1";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-direct-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function voiceConfig(): VoiceConfig {
  return {
    enabled: true,
    engine: "native_cli",
    idleResetS: 360,
    sampleRateIn: 16000,
    sampleRateOut: 24000,
    gemini: {
      model: "unused",
      voiceName: "unused",
      apiKeyEnv: "UNUSED_KEY_ENV",
      apiKeyFile: null,
      keychainService: "unused",
      wsUrl: "wss://example.invalid",
    },
    lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 10 },
    nativeCli: NATIVE,
  };
}

function snapshot(herdrOnline = true, spaces = buildDemoFixture().spaces): DeskSnapshot {
  return {
    schemaVersion: "desk-v2-1",
    generatedAt: Date.now(),
    port: 8765,
    herdrOnline,
    herdrError: null,
    spaces,
    decisions: [],
    permissions: [],
    rolloverCandidates: [],
    voice: { engine: "native_cli", label: "Engine C", ready: true, isCloud: true, audioOut: "pcm16", hint: "" },
    telemetry: {
      updatedAt: 0,
      host: { hostname: "mac", memUsedGb: 1, memTotalGb: 24, memPct: 4, load1m: 1, cpuCores: 10 },
      minis: [],
      gcpSpot: { activeCount: 0, estimatedMonthUsd: 0, capUsd: 290, vms: [] },
      quotas: [],
    },
  } as DeskSnapshot;
}

/** A Mac with no BlackHole, no desk-audio-bridge, no mic script and no SwitchAudioSource installed. */
function bareMac(opts: { blackHole?: boolean } = {}) {
  const calls: Array<{ file: string; args: ReadonlyArray<string> }> = [];
  const live = new Set<string>();
  let bridgeSpawns = 0;
  const deps: NativeCliExecDeps = {
    platform: "darwin",
    switchDelayMs: 5,
    stickyFilePath: path.join(tmpDir(), "sticky"),
    accessExecutable: () => opts.blackHole === true,
    execFile: async (file, args) => {
      calls.push({ file, args });
      if (args[0] === "list") {
        return {
          stdout: JSON.stringify(
            opts.blackHole
              ? [
                  { name: NATIVE.micDevice, inputChannels: 2, outputChannels: 2 },
                  { name: NATIVE.speakerDevice, inputChannels: 16, outputChannels: 16 },
                ]
              : []
          ),
          stderr: "",
        };
      }
      if (args[0] === "pane" && args[1] === "send-keys") {
        if (args[3] === "f6") live.add(args[2]!);
        if (args[3] === "f7") live.delete(args[2]!);
      }
      if (args[0] === "pane" && args[1] === "read" && live.has(args[2]!)) {
        return { stdout: ">\n● Live 00:12 · listening · f6 mute · f7 hang up\nGemini 4 Neon\n", stderr: "" };
      }
      return { stdout: ">\nGemini 4 Neon\n", stderr: "" };
    },
    spawnBridge: () => {
      bridgeSpawns++;
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null,
        kill() {
          proc.exitCode = 0;
          queueMicrotask(() => proc.emit("close", 0, "SIGTERM"));
          return true;
        },
      });
      queueMicrotask(() => proc.stderr.write(JSON.stringify({ event: "ready" }) + "\n"));
      return proc as unknown as ChildProcess;
    },
  };
  const audioCalls = () =>
    calls.filter((c) => c.file === NATIVE.switchAudioBin || c.file === NATIVE.micScript || c.file === NATIVE.bridgeBin);
  const keys = () => calls.filter((c) => c.args[1] === "send-keys").map((c) => `${c.args[2]} ${c.args[3]}`);
  return { deps, calls, audioCalls, keys, bridgeSpawns: () => bridgeSpawns };
}

function makeHub(mac: ReturnType<typeof bareMac>, stateDir: string, getSnapshot: () => DeskSnapshot, extra = {}) {
  const store = createSqliteEventStore(":memory:");
  cleanups.push(() => store.close());
  const fixture = buildDemoFixture();
  return makeVoiceService({
    cfg: voiceConfig(),
    userName: "Alice",
    stateDir,
    getSnapshot,
    herdr: makeHerdrAdapter({ deskV1StateDir: "/tmp/unused", seatsDir: "/tmp/unused", scratchDir: "/tmp", userName: "Alice", store, fixture }),
    askJake: makeAskJakeAdapter({ deskV1StateDir: "/tmp/unused", store, fixtureDecisions: [] }),
    store,
    stderrLog: () => {},
    nativeCliDeps: mac.deps,
    ...extra,
  });
}

function ctx(paneId: string, key: string, sessionId = "sess-direct") {
  return { sessionId, mode: "live" as const, targetSpaceKey: key, targetPaneId: paneId, targetLabel: "ATHENA", userName: "Alice", origin: "local" };
}

describe("Engine C direct local transport (same-Mac F6 passthrough)", () => {
  it("is ready without BlackHole on the local port, while remote tunnel still requires it", async () => {
    const mac = bareMac();
    const stateDir = tmpDir();
    let herdrOnline = true;
    const controller = createNativeCliController({ stateDir, nativeCfg: NATIVE, deps: mac.deps, isHerdrOnline: () => herdrOnline });
    const direct = new NativeCliVoiceEngine(voiceConfig(), stateDir, () => snapshot(), controller, mac.deps, "direct");
    const tunnel = new NativeCliVoiceEngine(voiceConfig(), stateDir, () => snapshot(), controller, mac.deps);

    expect(await direct.status(true)).toMatchObject({ ready: true, hint: "Engine C ready (direct Mac audio)" });
    const tunnelStatus = await tunnel.status(true);
    expect(tunnelStatus.ready).toBe(false);
    expect(tunnelStatus.hint).toMatch(/desk-audio-bridge/);
    herdrOnline = false;
    expect(await direct.status(true)).toMatchObject({ ready: false, hint: "Herdr is offline" });
    expect(mac.audioCalls()).toEqual([]);

    const voice = makeHub(mac, stateDir, () => snapshot());
    const ATHENA = spaceKey("ATHENA");
    const local = await voice.handlePost({ action: "session", spaceKey: ATHENA }, "local", "local", undefined, DIRECT);
    expect(local).toMatchObject({ ok: true, audioTransport: "direct", engine: { ready: true } });
    // Older clients that do not ask for direct audio keep the BlackHole tunnel on the local port.
    const legacy = await voice.handlePost({ action: "session", spaceKey: ATHENA }, "local", "local");
    expect(legacy).toMatchObject({ ok: true, audioTransport: "tunnel", engine: { ready: false } });
    const remote = await voice.handlePost({ action: "session", spaceKey: ATHENA }, "dev-iphone", "remote", undefined, DIRECT);
    expect(remote).toMatchObject({ ok: true, audioTransport: "tunnel", engine: { ready: false } });
    expect(await voice.getStatusPayload("local", "local")).toMatchObject({ engine: { ready: true } });
    expect(await voice.getStatusPayload("dev-iphone", "remote")).toMatchObject({ engine: { ready: false } });
  });

  it("sends F6, ignores PCM, switches F7 -> F6 and hangs up with F7 without touching Mac audio", async () => {
    const mac = bareMac();
    const stateDir = tmpDir();
    const controller = createNativeCliController({ stateDir, nativeCfg: NATIVE, deps: mac.deps });
    const engine = new NativeCliVoiceEngine(voiceConfig(), stateDir, () => snapshot(), controller, mac.deps, "direct");
    const events: EngineEvent[] = [];

    await engine.open(ctx(ATHENA_PANE, spaceKey("ATHENA")), (ev) => events.push(ev));
    expect(mac.keys()).toEqual([`${ATHENA_PANE} f6`]);
    expect(events.at(-1)).toMatchObject({ type: "state", state: "listening" });
    expect(controller.getActiveSession()?.sessionId).toBe("sess-direct");

    expect(() => engine.sendAudio(new Uint8Array(640), 16000)).not.toThrow();
    expect(engine.onDtxStateChanged(true, "silence", 16000)).toEqual({ synthesizedTailFrames: 0, synthesizedTailMs: 0 });

    expect(await engine.switchTarget({ spaceKey: spaceKey("DESK V2"), paneId: DESK_PANE, label: "DESK V2" })).toEqual({ ok: true });
    expect(mac.keys()).toEqual([`${ATHENA_PANE} f6`, `${ATHENA_PANE} f7`, `${DESK_PANE} f6`]);

    await engine.closeAsync();
    expect(mac.keys().at(-1)).toBe(`${DESK_PANE} f7`);
    expect(controller.getActiveSession()).toBeNull();
    expect(mac.audioCalls()).toEqual([]);
    expect(mac.bridgeSpawns()).toBe(0);
    expect(readAudioRestoreState(stateDir)).toBeNull();
  });

  it("keeps the stale-agy and private-Space guards on direct sessions", async () => {
    const mac = bareMac();
    const stateDir = tmpDir();
    const controller = createNativeCliController({ stateDir, nativeCfg: NATIVE, deps: mac.deps });
    const staleAgyGuard = { checkPaneForVoice: async () => ({ stale: true, pid: 42 }) } as unknown as StaleAgyGuardApi;
    const stale = new NativeCliVoiceEngine(voiceConfig(), stateDir, () => snapshot(), controller, { ...mac.deps, staleAgyGuard }, "direct");
    await expect(stale.open(ctx(ATHENA_PANE, spaceKey("ATHENA")), () => {})).rejects.toThrow();

    const spaces = buildDemoFixture().spaces.map((s) => (s.label === "ATHENA" ? { ...s, local: true } : s));
    const sealed = new NativeCliVoiceEngine(voiceConfig(), stateDir, () => snapshot(true, spaces), controller, mac.deps, "direct");
    await expect(sealed.open(ctx(ATHENA_PANE, spaceKey("ATHENA")), () => {})).rejects.toThrow(/private local Spaces/);

    expect(mac.keys()).toEqual([]);
    expect(controller.getActiveSession()).toBeNull();
  });

  it("blocks sealed Spaces locally and lets a remote takeover end a direct call with F7 before BlackHole", async () => {
    const mac = bareMac({ blackHole: true });
    const stateDir = tmpDir();
    const fixture = buildDemoFixture();
    let spaces = fixture.spaces.map((s) => (s.label === "ATHENA" ? { ...s, local: true } : s));
    const controller = createNativeCliController({ stateDir, nativeCfg: NATIVE, deps: mac.deps });
    const voice = makeHub(mac, stateDir, () => snapshot(true, spaces), { nativeCliController: controller });
    const ATHENA = spaceKey("ATHENA");

    expect(await voice.handlePost({ action: "session", spaceKey: ATHENA }, "local", "local", undefined, DIRECT)).toMatchObject({ ok: false });
    spaces = fixture.spaces;

    // Direct call live on the Mac (what a local ticket opens).
    const direct = new NativeCliVoiceEngine(voiceConfig(), stateDir, () => snapshot(), controller, mac.deps, "direct");
    await direct.open(ctx(ATHENA_PANE, ATHENA), () => {});
    expect(mac.audioCalls()).toEqual([]);

    const busy = await voice.handlePost({ action: "session", spaceKey: ATHENA }, "dev-iphone", "remote");
    expect(busy).toMatchObject({ ok: false, busy: true, errorCode: "desk_session_active" });
    const remote = await voice.handlePost({ action: "session", spaceKey: ATHENA, takeover: true }, "dev-iphone", "remote", undefined, DIRECT);
    expect(remote).toMatchObject({ ok: true, audioTransport: "tunnel" });
    expect(mac.keys()).toEqual([`${ATHENA_PANE} f6`, `${ATHENA_PANE} f7`]);
    expect(controller.getActiveSession()).toBeNull();
    expect(mac.audioCalls().filter((c) => c.args[0] === "-s" || c.args[0] === "roam")).toEqual([]);

    // The remote ticket opens a tunnel engine that takes the lock and routes through BlackHole.
    const tunnel = new NativeCliVoiceEngine(voiceConfig(), stateDir, () => snapshot(), controller, mac.deps);
    await tunnel.open({ ...ctx(ATHENA_PANE, ATHENA, "sess-remote"), origin: "dev-iphone", takeover: true }, () => {});
    expect(controller.getActiveSession()?.sessionId).toBe("sess-remote");
    expect(mac.calls.some((c) => c.file === NATIVE.micScript && c.args[0] === "roam")).toBe(true);
    expect(mac.bridgeSpawns()).toBe(1);
    expect(readAudioRestoreState(stateDir)?.sessionId).toBe("sess-remote");
    await tunnel.closeAsync();
    expect(readAudioRestoreState(stateDir)).toBeNull();
  });

  it("keeps a direct session alive on keepalive, ignores uplink PCM, and idles out with F7 only", async () => {
    const mac = bareMac();
    const stateDir = tmpDir();
    const store = createSqliteEventStore(":memory:");
    const fixture = buildDemoFixture();
    const cfg = await Effect.runPromise(loadConfig({ port: 0, stateDir, voice: voiceConfig() }));
    const herdr = makeHerdrAdapter({ deskV1StateDir: "/tmp/unused", seatsDir: cfg.seatsDir, scratchDir: cfg.scratchDir, userName: "Alice", store, fixture });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: "/tmp/unused", store, fixtureDecisions: [] });
    let now = 1_000_000;
    let srv: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: voiceConfig(),
      userName: "Alice",
      stateDir,
      getSnapshot: () => srv!.getSnapshot(),
      herdr,
      askJake,
      store,
      stderrLog: () => {},
      nativeCliDeps: mac.deps,
      clock: () => now,
    });
    const pre = http.createServer();
    await new Promise<void>((r) => pre.listen(0, "127.0.0.1", () => r()));
    const port = (pre.address() as { port: number }).port;
    await new Promise<void>((r) => pre.close(() => r()));
    const guard = makeSecurityGuard({ localPort: port, devOrigins: [], tailnet: cfg.tailnet });
    srv = createDeskServer(
      { cfg: { ...cfg, port }, guard, store, herdr, askJake, rollover: makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true }), voice },
      { portKind: "local", pollMs: 0 }
    );
    await srv.refreshSnapshot();
    await new Promise<void>((r) => srv!.server.listen(port, "127.0.0.1", () => r()));
    cleanups.push(async () => {
      await srv!.close();
      store.close();
    });
    const base = `http://127.0.0.1:${port}`;
    const res = await fetch(`${base}/api/voice`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base, "X-Desk-Capabilities": VOICE_DIRECT_CAPABILITY },
      body: JSON.stringify({ action: "session", spaceKey: spaceKey("ATHENA"), mode: "live" }),
    });
    const body = (await res.json()) as { ok: boolean; ticket: string; audioTransport?: string };
    expect(body).toMatchObject({ ok: true, audioTransport: "direct" });

    const states: string[] = [];
    let pongs = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voicews`, [VOICE_SUBPROTOCOL, `desk-ticket-${body.ticket}`], {
      headers: { Origin: base },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("error", reject);
      ws.on("message", (data, isBin) => {
        if (isBin) return;
        const ev = JSON.parse(data.toString()) as { type?: string; state?: string };
        if (ev.type === "state" && ev.state) states.push(ev.state);
        if (ev.type === "pong") pongs++;
        if (ev.type === "ready") resolve();
      });
    });
    expect(mac.keys()).toEqual([`${ATHENA_PANE} f6`]);

    const settle = () => new Promise((r) => setTimeout(r, 30));
    ws.send(packAudioFrame(new Uint8Array(640), 16000));
    await settle();
    now += 300_000;
    ws.send(JSON.stringify({ type: "keepalive" }));
    await settle();
    now += 300_000;
    await new Promise((r) => setTimeout(r, 1700));
    expect(states).not.toContain("idle_reset");

    // ping is not activity: once the server has answered it, crossing the keepalive's idle deadline still resets.
    ws.send(JSON.stringify({ type: "ping" }));
    while (pongs === 0) await settle();
    now += 100_000;
    const deadline = Date.now() + 3000;
    while (!states.includes("idle_reset") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(states).toContain("idle_reset");
    await new Promise((r) => setTimeout(r, 50));
    expect(mac.keys()).toEqual([`${ATHENA_PANE} f6`, `${ATHENA_PANE} f7`]);
    expect(mac.audioCalls()).toEqual([]);
    expect(store.recentEvents(50).some((e) => e.kind === "voice_zero_tx_warning")).toBe(false);
    ws.close();
  });
});
