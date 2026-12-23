import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDemoFixture,
  createNativeCliController,
  defaultNativeCliConfig,
  NativeCliVoiceEngine,
  type EngineEvent,
  type NativeCliExecDeps,
  type VoiceConfig,
} from "@desk-v2/server";
import type { DeskSnapshot } from "@desk-v2/schema";

const CHUNK_MS = 50;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tone(ms: number, rate: number, amplitude: number): Buffer {
  const samples = Math.round((ms * rate) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
  return buf;
}

/** Bridge stand-in: `stdout` is what agy says, `micToAgy` what agy hears. */
class FakeBridge extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly micToAgy: Buffer[] = [];
  readonly stdin = Object.assign(new EventEmitter(), {
    writable: true,
    destroyed: false,
    writableLength: 0,
    write: (b: Buffer) => void this.micToAgy.push(Buffer.from(b)),
    end: () => {},
  });
  exitCode: number | null = null;
  killed = false;
  kill(): boolean {
    this.exitCode = 0;
    queueMicrotask(() => this.emit("close", 0, null));
    return true;
  }
}

/** The real engine and bridge reader on a virtual clock, with agy and the caller driven by the test. */
async function startCall() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-interrupt-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridge = new FakeBridge();
  const deps: NativeCliExecDeps = {
    platform: "darwin",
    clock: () => Date.now(),
    stickyFilePath: path.join(dir, "sticky"),
    accessExecutable: () => true,
    execFile: async (_file, args) => {
      if (args[0] === "list") {
        const device = (name: string, channels: number) => ({
          name,
          inputChannels: channels,
          outputChannels: channels,
          sampleRate: 48000,
        });
        return { stdout: JSON.stringify([device("BlackHole 2ch", 2), device("BlackHole 16ch", 16)]), stderr: "" };
      }
      return { stdout: args[0] === "-c" ? "External\n" : ">\n", stderr: "" };
    },
    spawnBridge: () => {
      queueMicrotask(() => bridge.stderr.emit("data", '{"event":"ready"}\n'));
      return bridge as unknown as ChildProcess;
    },
  };
  const nativeCli = defaultNativeCliConfig();
  const cfg = { enabled: true, engine: "native_cli", idleResetS: 360, sampleRateIn: 16000, sampleRateOut: 24000, nativeCli };
  const spaces = buildDemoFixture().spaces;
  const engine = new NativeCliVoiceEngine(
    cfg as unknown as VoiceConfig,
    dir,
    () => ({ spaces }) as unknown as DeskSnapshot,
    createNativeCliController({ stateDir: dir, nativeCfg: nativeCli, deps }),
    deps
  );
  const events: EngineEvent[] = [];
  await engine.open(
    {
      sessionId: "s-interrupt",
      mode: "live",
      targetSpaceKey: spaces[0]!.spaceKey,
      targetPaneId: "w2D:p8S",
      targetLabel: "ATHENA",
      userName: "Alice",
      origin: "dev-iphone",
    },
    (ev) => events.push(ev)
  );
  cleanups.push(() => engine.closeAsync());

  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());

  return {
    engine,
    /** Runs the call for `ms`; returns the reply audio the app got and the mic audio agy heard, in ms. */
    run(ms: number, who: { agy?: number; user?: number }) {
      events.length = 0;
      bridge.micToAgy.length = 0;
      for (let t = 0; t < ms; t += CHUNK_MS) {
        if (who.agy !== undefined) bridge.stdout.emit("data", tone(CHUNK_MS, 24000, who.agy));
        engine.sendAudio(new Uint8Array(tone(CHUNK_MS, 16000, who.user ?? 0)), 16000);
        vi.advanceTimersByTime(CHUNK_MS);
      }
      return {
        playedMs: events.filter((e) => e.type === "audio").length * CHUNK_MS,
        heardMs: bridge.micToAgy.filter((b) => b.some((byte) => byte !== 0)).length * CHUNK_MS,
        states: events.flatMap((e) => (e.type === "state" ? [e.state] : [])),
      };
    },
  };
}

const LOUD = 8000;

describe("Interrupt during a native agy reply", () => {
  it("drops the rest of the reply and keeps the mic open, however long agy keeps talking", async () => {
    const call = await startCall();
    expect(call.run(2_000, { agy: LOUD, user: 3000 })).toEqual({ playedMs: 2_000, heardMs: 0, states: ["speaking"] });

    call.engine.bargeIn();
    const rest = call.run(8_000, { agy: LOUD, user: 3000 });
    expect(rest.playedMs).toBe(0);
    expect(rest.heardMs).toBe(8_000);

    // The reply ends unheard, so no echo tail follows it either.
    expect(call.run(1_000, { user: 3000 })).toEqual({ playedMs: 0, heardMs: 1_000, states: ["listening"] });

    // The next reply plays from its first chunk and is guarded as usual.
    expect(call.run(1_000, { agy: LOUD, user: 3000 })).toEqual({ playedMs: 1_000, heardMs: 0, states: ["speaking"] });
  });

  it("plays an answer that follows the user's words sooner than the end-of-reply debounce", async () => {
    const call = await startCall();
    call.run(1_000, { agy: LOUD });
    call.engine.bargeIn();
    expect(call.run(1_200, { agy: LOUD, user: 3000 }).playedMs).toBe(0);
    call.run(300, { user: 3000 });

    expect(call.run(1_000, { agy: LOUD, user: 3000 })).toEqual({ playedMs: 1_000, heardMs: 0, states: ["speaking"] });
  });

  it("stays silent across a short pause in the old reply when the user has not spoken", async () => {
    const call = await startCall();
    call.run(1_000, { agy: LOUD });
    call.engine.bargeIn();
    call.run(500, { agy: LOUD });
    call.run(400, {});
    expect(call.run(1_000, { agy: LOUD }).playedMs).toBe(0);
  });

  it("gives up after 15 s so a missed answer is never hidden for good", async () => {
    const call = await startCall();
    call.run(1_000, { agy: LOUD });
    call.engine.bargeIn();
    expect(call.run(15_000, { agy: LOUD }).playedMs).toBe(0);
    expect(call.run(1_000, { agy: LOUD, user: 3000 })).toEqual({ playedMs: 1_000, heardMs: 0, states: ["speaking"] });
  });

  it("does not hide the next reply when Interrupt is pressed while agy is silent", async () => {
    const call = await startCall();
    call.engine.bargeIn();
    expect(call.run(1_000, { agy: LOUD }).playedMs).toBe(1_000);
  });
});
