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
  type NativeCliExecDeps,
} from "../packages/server/src/index.js";
import { createStaleAgyGuard } from "../packages/server/src/voice/staleAgyGuard.js";
import { makeVoiceService } from "../packages/server/src/voice/hub.js";

const PANE = "w2D:p8S";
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
  kill() {
    this.killed = true;
    this.exitCode = 0;
    queueMicrotask(() => this.emit("close", 0, null));
    return true;
  }
}

/** Runs the real voice service or engine and records every external command as it starts and ends. */
function makeRig(opts: { failOutputSwitch?: boolean; devicesMissingOnce?: boolean; macVoiceActive?: () => boolean } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-call-start-"));
  cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const spaces = buildDemoFixture().spaces;
  const log: string[] = [];
  const bridges: FakeBridge[] = [];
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
    if (args[1] === "send-keys") return { name: String(args[3]), stdout: "" };
    if (args[0] === "-c") return { name: "read-device", stdout: "External\n" };
    if (args[0] === "roam") return { name: "roam", stdout: "" };
    return { name: args[0] === "-s" ? "output-switch" : args.join(" "), stdout: "" };
  };
  let mappedInode = "1001";
  let liveInode = "1001";
  let pidAlive = true;

  const execFile: NonNullable<NativeCliExecDeps["execFile"]> = async (_file, args) => {
    const { name, stdout } = reply(args);
    log.push(name);
    await new Promise((r) => setTimeout(r, 5));
    log.push(`${name} done`);
    if (name === "output-switch" && opts.failOutputSwitch) throw new Error("switch failed");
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
      const bridge = new FakeBridge();
      bridges.push(bridge);
      setTimeout(() => bridge.stderr.write('{"event":"ready"}\n'), 5);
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
    engine,
    controller,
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
        () => {}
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

  it("stops the bridge when the output switch fails", async () => {
    const rig = makeRig({ failOutputSwitch: true });
    await expect(rig.open()).rejects.toThrow("switch failed");
    expect(rig.bridges).toHaveLength(1);
    expect(rig.bridges[0]!.killed).toBe(true);
    expect(rig.log).not.toContain("f6");
    expect(rig.controller.getActiveSession()).toBeNull();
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
