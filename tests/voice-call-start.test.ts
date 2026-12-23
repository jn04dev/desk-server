import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDemoFixture,
  createNativeCliController,
  defaultNativeCliConfig,
  NativeCliVoiceEngine,
  readAudioRestoreState,
  spaceKey,
  type EngineEvent,
  type NativeCliExecDeps,
} from "../packages/server/src/index.js";
import { MacAudioRouteHold } from "../packages/server/src/voice/macAudioRouteHold.js";
import { createStaleAgyGuard } from "../packages/server/src/voice/staleAgyGuard.js";
import { makeVoiceService } from "../packages/server/src/voice/hub.js";

const PANE = "w2D:p8S";
const OTHER = { spaceKey: spaceKey("DESK V2"), paneId: "w3A:p1", label: "DESK V2" };
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

class FakeBridge extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  /** Mic audio the bridge has taken in but not played yet. */
  readonly backlog: Buffer[] = [];
  private readonly playing: ReturnType<typeof setInterval>;

  constructor(play: (chunk: Buffer) => void) {
    super();
    this.stdin.on("data", (chunk: Buffer) => this.backlog.push(chunk));
    this.playing = setInterval(() => {
      const next = this.backlog.shift();
      if (next) play(next);
    }, 5);
  }

  kill() {
    this.killed = true;
    clearInterval(this.playing);
    this.exitCode = 0;
    queueMicrotask(() => this.emit("close", 0, null));
    return true;
  }
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 20 ms of a loud tone at 24 kHz. */
function voicedPcm(): Buffer {
  const pcm = Buffer.alloc(960);
  for (let i = 0; i < 480; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 8)), i * 2);
  return pcm;
}

/** 20 ms of mic speech at 16 kHz, at a level that tells one sentence from another. */
function speech(level: number): Uint8Array {
  const pcm = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) pcm.writeInt16LE(i % 2 ? -level : level, i * 2);
  return new Uint8Array(pcm);
}

/** Runs the real voice service or engine and records every external command as it starts and ends. */
function makeRig(
  opts: {
    failOutputSwitch?: boolean;
    failBridge?: number;
    /** This F6 reports a failure although the pane did get it, as after a timeout. */
    failF6?: number;
    devicesMissingOnce?: boolean;
    macVoiceActive?: () => boolean;
    during?: (command: string, bridges: FakeBridge[]) => Promise<void>;
  } = {}
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-call-start-"));
  cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const spaces = buildDemoFixture().spaces;
  const log: string[] = [];
  const bridges: FakeBridge[] = [];
  const events: EngineEvent[] = [];
  /** The pane whose `agy` is listening to the Mac's mic now, and what each pane has heard. */
  let listening: string | null = null;
  const micHeard: Array<{ pane: string; level: number }> = [];
  /** The Mac's sound devices in use now. */
  const sound: Record<string, string> = { input: "External", output: "External" };
  let devicesMissing = opts.devicesMissingOnce === true;

  const reply = (args: ReadonlyArray<string>): { name: string; stdout: string } => {
    if (args[0] === "list") {
      const name = devicesMissing ? "Speakers" : "BlackHole";
      devicesMissing = false;
      return {
        name: "list",
        stdout: JSON.stringify([
          { id: 1, name: `${name} 2ch`, inputChannels: 2, outputChannels: 2 },
          { id: 2, name: `${name} 16ch`, inputChannels: 16, outputChannels: 16 },
        ]),
      };
    }
    if (args[1] === "process-info") {
      const processes = [{ pid: 4242, name: "agy", argv0: "agy", argv: ["agy"] }];
      return { name: "process-info", stdout: JSON.stringify({ result: { process_info: { foreground_processes: processes } } }) };
    }
    if (args[0] === "-a") return { name: "lsof", stdout: `p4242\nftxt\ni${mappedInode}\nn/opt/agy\n` };
    if (args[1] === "read") {
      return { name: "pane-read", stdout: opts.macVoiceActive?.() ? "● Live 00:12 · f6 mute · f7 hang up\n" : ">\n" };
    }
    if (args[1] === "send-keys") listening = args[3] === "f6" ? String(args[2]) : null;
    if (args[1] === "send-keys") return { name: String(args[3]), stdout: "" };
    if (args[0] === "-c") return { name: "read-device", stdout: `${sound[String(args[2])]}\n` };
    if (args[0] === "roam") sound.input = String(args[1]);
    if (args[0] === "roam") return { name: "roam", stdout: "" };
    if (args[0] === "-s") sound[String(args[3])] = String(args[1]);
    return { name: args[0] === "-s" ? "output-switch" : args.join(" "), stdout: "" };
  };
  let mappedInode = "1001";
  let liveInode = "1001";
  let pidAlive = true;

  const execFile: NonNullable<NativeCliExecDeps["execFile"]> = async (_file, args) => {
    const { name, stdout } = reply(args);
    log.push(name);
    if (name === "output-switch" || name === "f6") await opts.during?.(name, bridges);
    await new Promise((r) => setTimeout(r, 5));
    log.push(`${name} done`);
    if (name === "output-switch" && opts.failOutputSwitch) throw new Error("switch failed");
    if (name === "f6" && log.filter((l) => l === "f6").length === opts.failF6) throw new Error("pane is gone");
    return { stdout, stderr: "" };
  };
  let now = 1_000_000;
  const staleAgyGuard = createStaleAgyGuard({
    enabled: true,
    platform: "darwin",
    execFile,
    agyBinPath: "/opt/agy",
    statBinary: () => ({ inode: liveInode, mtimeMs: 0, realPath: "/opt/agy" }),
    isPidAlive: () => pidAlive,
    clock: () => now,
    notify: async () => {},
  });
  const deps: NativeCliExecDeps = {
    platform: "darwin",
    switchDelayMs: 1,
    stickyFilePath: path.join(tmpDir, "sticky"),
    accessExecutable: () => true,
    execFile,
    staleAgyGuard,
    spawnBridge: () => {
      log.push("bridge");
      const bridge = new FakeBridge((chunk) => {
        if (listening) micHeard.push({ pane: listening, level: chunk.readInt16LE(0) });
      });
      cleanups.push(() => void bridge.kill());
      bridges.push(bridge);
      const answer = bridges.length === opts.failBridge ? '{"event":"error","message":"no device"}' : '{"event":"ready"}';
      setTimeout(() => bridge.stderr.write(`${answer}\n`), 5);
      return bridge as unknown as ChildProcess;
    },
  };
  const nativeCli = defaultNativeCliConfig();
  const cfg = {
    enabled: true,
    engine: "native_cli",
    idleResetS: 360,
    sampleRateIn: 16000,
    sampleRateOut: 24000,
    nativeCli,
  } as unknown as ConstructorParameters<typeof NativeCliVoiceEngine>[0];
  const getSnapshot = () =>
    ({ spaces, herdrOnline: true }) as unknown as ReturnType<ConstructorParameters<typeof NativeCliVoiceEngine>[2]>;
  const controller = createNativeCliController({ stateDir: tmpDir, nativeCfg: nativeCli, deps });
  const service = makeVoiceService({
    cfg,
    userName: "Alice",
    stateDir: tmpDir,
    getSnapshot,
    herdr: {} as never,
    askJake: {} as never,
    nativeCliController: controller,
    nativeCliDeps: deps,
    staleAgyGuard,
  });
  const engine = new NativeCliVoiceEngine(cfg, tmpDir, getSnapshot, controller, deps);
  cleanups.push(() => engine.close());

  return {
    log,
    bridges,
    events,
    micHeard,
    heard: () => events.filter((e) => e.type === "audio" || (e.type === "state" && e.state === "speaking")),
    engine,
    controller,
    sound,
    listening: () => listening,
    restoreState: () => readAudioRestoreState(tmpDir),
    routeHold: (whileReading: () => Promise<void>) =>
      new MacAudioRouteHold({
        stateDir: tmpDir,
        nativeCfg: nativeCli,
        controller,
        runExec: async (file, args, execOpts) => {
          if (args[0] === "-c") await whileReading();
          return execFile(file, args, execOpts);
        },
        deps,
      }),
    staleAgyGuard,
    post: () => service.handlePost({ action: "session", spaceKey: spaces[0]!.spaceKey }, "dev-phone", "remote"),
    open: () =>
      engine.open(
        {
          sessionId: "s-1",
          mode: "live",
          targetSpaceKey: spaces[0]!.spaceKey,
          targetPaneId: PANE,
          targetLabel: "ATHENA",
          userName: "Alice",
          origin: "dev-phone",
        },
        (ev) => void events.push(ev)
      ),
    advance: (ms: number) => void (now += ms),
    replaceBinary: () => void (liveInode = "2002"),
    restartAgy: () => void (pidAlive = false),
    count: (name: string) => log.filter((l) => l === name).length,
  };
}

describe("Live Voice call start", () => {
  it("runs the session request's checks together and does not list the audio devices twice", async () => {
    const rig = makeRig();
    expect(await rig.post()).toMatchObject({ ok: true, engine: { ready: true } });
    const firstDone = rig.log.findIndex((l) => l.endsWith(" done"));
    const startedTogether = rig.log.slice(0, firstDone);
    expect(startedTogether).toContain("process-info");
    expect(startedTogether).toContain("pane-read");
    expect(startedTogether).toContain("list");

    const scansBefore = rig.count("pane-read");
    await rig.open();
    expect(rig.count("list")).toBe(1);
    // Someone may have started a call on the Mac since the request, so the panes are read again.
    expect(rig.count("pane-read")).toBeGreaterThan(scansBefore);
  });

  it("refuses a Mac call that started between the request and the open", async () => {
    let active = false;
    const rig = makeRig({ macVoiceActive: () => active });
    expect(await rig.post()).toMatchObject({ ok: true });
    active = true;
    await expect(rig.open()).rejects.toThrow(/already running on your Mac/);
    expect(rig.bridges).toHaveLength(0);
    expect(rig.log).not.toContain("roam");
  });

  it("starts the bridge while the output switches, and sends F6 only when both are done", async () => {
    const rig = makeRig();
    await rig.open();
    expect(rig.log.indexOf("bridge")).toBeGreaterThan(rig.log.indexOf("roam done"));
    expect(rig.log.indexOf("bridge")).toBeLessThan(rig.log.indexOf("output-switch done"));
    expect(rig.log.indexOf("f6")).toBeGreaterThan(rig.log.indexOf("output-switch done"));
  });

  it("stops the bridge when the output switch fails, and lets nothing it heard out", async () => {
    let spoken = 0;
    const rig = makeRig({
      failOutputSwitch: true,
      during: async (_command, bridges) => {
        await tick(15); // the bridge is ready by now, the switch is not
        for (; spoken < 5; spoken++) bridges[0]!.stdout.write(voicedPcm());
        await tick(5);
      },
    });
    await expect(rig.open()).rejects.toThrow("switch failed");
    await tick(20);
    expect(spoken).toBe(5);
    expect(rig.heard()).toEqual([]);
    expect(rig.bridges).toHaveLength(1);
    expect(rig.bridges[0]!.killed).toBe(true);
    expect(rig.log).not.toContain("f6");
    expect(rig.controller.getActiveSession()).toBeNull();
  });

  it("hangs up when F6 reports a failure, because the pane may have got it", async () => {
    const rig = makeRig({ failF6: 1 });
    await expect(rig.open()).rejects.toThrow("pane is gone");
    expect(rig.listening()).toBeNull();
    expect(rig.sound).toEqual({ input: "External", output: "External" });
    expect(rig.controller.getActiveSession()).toBeNull();
  });

  it("lets sound out only once F6 has gone through, starting with a fresh speaking state", async () => {
    const early: string[] = [];
    const rig = makeRig({
      during: async (command, bridges) => {
        await tick(15);
        bridges[0]!.stdout.write(voicedPcm());
        await tick(5);
        early.push(command);
      },
    });
    await rig.open();
    expect(early).toEqual(["output-switch", "f6"]);
    expect(rig.heard()).toEqual([]);

    // One odd byte on its own must not shift the samples that follow.
    const chunk = Buffer.from(voicedPcm());
    rig.bridges[0]!.stdout.write(chunk.subarray(0, 1));
    rig.bridges[0]!.stdout.write(chunk.subarray(1));
    await tick(5);
    expect(rig.heard().map((e) => e.type)).toEqual(["state", "audio"]);
    const audio = rig.heard()[1] as Extract<EngineEvent, { type: "audio" }>;
    expect(Buffer.from(audio.pcm16).equals(chunk)).toBe(true);
  });

  it("looks for the audio devices again when the last check did not find them", async () => {
    const rig = makeRig({ devicesMissingOnce: true });
    expect((await rig.engine.status(true)).ready).toBe(false);
    await rig.open();
    expect(rig.count("list")).toBe(2);
  });

  it("trusts a clean stale-binary result until agy restarts or its file on disk changes", async () => {
    const rig = makeRig();
    const check = () => rig.staleAgyGuard.checkPaneForVoice(PANE, "ATHENA");
    expect((await check()).status).toBe("clean");
    rig.advance(60 * 60 * 1000);
    expect((await check()).status).toBe("clean");
    expect(rig.count("lsof")).toBe(1);

    rig.replaceBinary();
    expect((await check()).stale).toBe(true);
    expect(rig.count("lsof")).toBe(2);
    // A stale result is still looked at again: the pane may have been restarted.
    rig.advance(3_000);
    await check();
    expect(rig.count("lsof")).toBe(3);
  });

  it("checks again when the agy process it knew is gone", async () => {
    const rig = makeRig();
    await rig.staleAgyGuard.checkPaneForVoice(PANE, "ATHENA");
    rig.restartAgy();
    await rig.staleAgyGuard.checkPaneForVoice(PANE, "ATHENA");
    expect(rig.count("lsof")).toBe(2);
  });
});

describe("moving a call to another Space", () => {
  it("never plays speech still waiting in the bridge to the next Space", async () => {
    const rig = makeRig();
    await rig.open();
    for (let i = 0; i < 60; i++) rig.engine.sendAudio(speech(5000), 16000);
    await tick(30);
    expect(rig.bridges[0]!.backlog.length).toBeGreaterThan(20);

    expect(await rig.engine.switchTarget(OTHER)).toEqual({ ok: true });
    expect(rig.bridges).toHaveLength(2);
    expect(rig.bridges[0]!.killed).toBe(true);
    await tick(60);
    expect(rig.micHeard.length).toBeGreaterThan(0);
    expect(rig.micHeard.filter((h) => h.pane === OTHER.paneId)).toEqual([]);

    for (let i = 0; i < 5; i++) rig.engine.sendAudio(speech(7000), 16000);
    await tick(60);
    const next = rig.micHeard.filter((h) => h.pane === OTHER.paneId);
    expect(next.length).toBeGreaterThan(0);
    expect(next.every((h) => h.level === 7000)).toBe(true);
    expect(rig.micHeard.filter((h) => h.pane === PANE).every((h) => h.level === 5000)).toBe(true);
  });

  it("starts the new bridge before F6, and lets nothing out until F6 has gone through", async () => {
    let moving = false;
    const rig = makeRig({
      during: async (_command, bridges) => {
        if (!moving) return;
        for (const bridge of bridges) if (!bridge.killed) bridge.stdout.write(voicedPcm());
        await tick(5);
      },
    });
    await rig.open();
    moving = true;
    const before = rig.log.length;
    expect(await rig.engine.switchTarget(OTHER)).toEqual({ ok: true });
    const steps = rig.log.slice(before);
    expect(steps.filter((l) => ["f7 done", "bridge", "f6"].includes(l))).toEqual(["f7 done", "bridge", "f6"]);
    expect(rig.heard()).toEqual([]);

    rig.bridges[1]!.stdout.write(voicedPcm());
    await tick(5);
    expect(rig.heard().map((e) => e.type)).toEqual(["state", "audio"]);
  });

  it("ends the call when the new bridge does not start", async () => {
    const rig = makeRig({ failBridge: 2 });
    await rig.open();
    expect(await rig.engine.switchTarget(OTHER)).toMatchObject({ ok: false });
    await rig.engine.closeAsync();
    expect(rig.count("f6")).toBe(1);
    expect(rig.events).toContainEqual(expect.objectContaining({ type: "error", code: "native_bridge_error" }));
    expect(rig.events.at(-1)).toMatchObject({ type: "state", state: "idle_reset" });
    expect(rig.controller.getActiveSession()).toBeNull();
  });

  it("ends the call and gives the sound back when F6 fails after the new bridge has started", async () => {
    const rig = makeRig({ failF6: 2 });
    const before = { ...rig.sound };
    await rig.open();
    expect(rig.sound).toEqual({ input: "BlackHole 2ch", output: "BlackHole 16ch" });
    expect(rig.restoreState()).not.toBeNull();

    expect(await rig.engine.switchTarget(OTHER)).toEqual({ ok: false, error: "pane is gone" });
    // Nobody else closes the engine here: the failed move has to do that itself.
    for (let i = 0; i < 100 && rig.controller.getActiveSession(); i++) await tick(10);
    expect(rig.controller.getActiveSession()).toBeNull();
    expect(rig.bridges).toHaveLength(2);
    expect(rig.bridges.every((b) => b.killed)).toBe(true);
    expect(rig.sound).toEqual(before);
    // The pane got F6 all the same. Left alone, it would now listen to the Mac's real microphone.
    expect(rig.listening()).toBeNull();
    expect(rig.log.lastIndexOf("f7")).toBeLessThan(rig.log.lastIndexOf("output-switch"));
    expect(rig.restoreState()).toBeNull();
    expect(rig.events.filter((e) => e.type === "error")).toEqual([
      { type: "error", code: "native_bridge_error", message: "pane is gone" },
    ]);
    expect(rig.events.at(-1)).toMatchObject({ type: "state", state: "idle_reset" });

    const commands = rig.log.length;
    await rig.engine.closeAsync();
    expect(rig.log).toHaveLength(commands);
    expect(await rig.engine.switchTarget(OTHER)).toMatchObject({ ok: false });
    expect(rig.bridges).toHaveLength(2);
  });

  it("leaves no bridge behind when the call is closed during the move", async () => {
    const rig = makeRig();
    await rig.open();
    const moving = rig.engine.switchTarget(OTHER);
    await tick(8);
    await rig.engine.closeAsync();
    expect(await moving).toMatchObject({ ok: false });
    expect(rig.bridges.every((b) => b.killed)).toBe(true);
    expect(rig.count("f6")).toBe(1);
    expect(rig.controller.getActiveSession()).toBeNull();
  });
});

it("leaves no restore file behind when the call closes while the sound devices are being read", async () => {
  const rig = makeRig();
  const before = { ...rig.sound };
  let closed = false;
  const hold = rig.routeHold(async () => {
    closed = true;
    await hold.release({ spaceKey: null, paneId: null });
  });
  const target = { sessionId: "s-1", spaceKey: OTHER.spaceKey, paneId: PANE };
  await expect(hold.acquire(target, () => closed, () => {})).rejects.toThrow("Voice session closed");
  expect(rig.count("read-device")).toBe(2);
  expect(rig.restoreState()).toBeNull();
  expect(rig.sound).toEqual(before);
});
