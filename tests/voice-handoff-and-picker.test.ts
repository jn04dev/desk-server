import { Effect } from "effect";
import type WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDemoFixture,
  createNativeCliController,
  defaultNativeCliConfig,
  DEFAULT_GEMINI_VAD,
  makeVoiceService,
  validateVoiceConfig,
  type EngineEvent,
  type NativeCliController,
  type VoiceConfig,
  type VoiceEngine,
  type VoiceEngineContext,
  type VoiceServiceApi,
} from "@desk-v2/server";
import { GEMINI_LIVE_VOICES, type DeskSnapshot } from "@desk-v2/schema";
import { FakeSocket, geminiVoiceTestConfig } from "./helpers/geminiLiveHarness.js";

const services: VoiceServiceApi[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.stopAsync()));
});

/** An engine that opens at once and records what the session asks of it. */
class FakeEngine {
  readonly label = "fake";
  readonly isCloud = true;
  readonly audioOut = "pcm16" as const;
  ctx: VoiceEngineContext | null = null;
  emit: (ev: EngineEvent) => void = () => {};
  closed = false;
  dropped = 0;
  echoGuard: boolean | null = null;
  readonly drains: unknown[] = [];
  constructor(readonly cfg: VoiceConfig) {}
  get name() {
    return this.cfg.engine;
  }
  async status() {
    const { name: engine, label, isCloud, audioOut } = this;
    return { engine, label, ready: true, isCloud, audioOut, hint: "" };
  }
  async open(ctx: VoiceEngineContext, emit: (ev: EngineEvent) => void) {
    this.ctx = ctx;
    this.emit = emit;
  }
  updateContext() {}
  sendAudio() {}
  sendText() {}
  speakText() {}
  sendToolResult() {}
  bargeIn() {}
  endTurn() {}
  setEchoGuard(enabled: boolean) {
    this.echoGuard = enabled;
  }
  notifyPlayoutDrained(stamp?: unknown) {
    this.drains.push(stamp);
  }
  notifyOutboundAudioDropped() {
    this.dropped++;
  }
  close() {
    this.closed = true;
  }
}

function setup(cfg: VoiceConfig = geminiVoiceTestConfig(), nativeCliController?: NativeCliController) {
  const engines: FakeEngine[] = [];
  const snapshot = { herdrOnline: true, spaces: buildDemoFixture().spaces } as unknown as DeskSnapshot;
  const service = makeVoiceService({
    cfg,
    userName: "Alice",
    getSnapshot: () => snapshot,
    herdr: {} as never,
    askJake: {} as never,
    stderrLog: () => {},
    engineFactory: (c) => {
      const engine = new FakeEngine(c);
      engines.push(engine);
      return engine as unknown as VoiceEngine;
    },
    nativeCliController,
    nativeCliDeps: { platform: "darwin", execFile: async () => ({ stdout: ">\nGemini 4 Neon\n", stderr: "" }) },
  });
  services.push(service);

  const post = async (body: Record<string, unknown> = {}, origin = "phone", portKind: "local" | "remote" = "remote") =>
    (await service.handlePost({ action: "session", mode: "live", ...body }, origin, portKind)) as {
      ok: boolean;
      ticket: string;
      sessionId: string;
      resumed?: boolean;
      errorCode?: string;
      busy?: boolean;
    };
  const attach = async (ticket: string, origin = "phone", portKind: "local" | "remote" = "remote") => {
    const record = service.consumeTicket(ticket, portKind, origin);
    if (!record) return null;
    const socket = new FakeSocket();
    service.attachSession(socket as unknown as WebSocket, record);
    const engine = engines.at(-1)!;
    await vi.waitFor(() => expect(socket.json().some((e) => e.type === "ready")).toBe(true));
    return { socket, engine, send: (msg: unknown) => socket.emit("message", Buffer.from(JSON.stringify(msg)), false) };
  };
  return { service, engines, post, attach };
}

describe("reconnecting a call after the network changed (JND-168)", () => {
  it("ends the lost call first, then opens a new one", async () => {
    const { service, post, attach } = setup();
    const first = await post();
    const lost = (await attach(first.ticket))!;
    const second = await post({ resumeSessionId: first.sessionId });
    expect(second).toMatchObject({ ok: true, resumed: true });
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(lost.socket.closedWith?.code).toBe(1000);
    expect(lost.engine.closed).toBe(true);
    expect(await attach(second.ticket)).not.toBeNull();
    expect(service.getActiveSessionCount?.()).toBe(1);
  });

  it("does not let one device, or the other port, end a call it does not own", async () => {
    const { service, post, attach } = setup();
    const first = await post();
    const call = (await attach(first.ticket))!;
    expect((await post({ resumeSessionId: first.sessionId }, "another-phone")).ok).toBe(true);
    expect((await post({ resumeSessionId: first.sessionId }, "phone", "local")).ok).toBe(true);
    expect(call.socket.closedWith).toBeNull();
    expect(service.getActiveSessionCount?.()).toBe(1);
  });

  it("leaves the new call alone when an earlier reconnect request arrives late", async () => {
    const { post, attach } = setup();
    const first = await post();
    await attach(first.ticket);
    const second = await post({ resumeSessionId: first.sessionId });
    const live = (await attach(second.ticket))!;
    await post({ resumeSessionId: first.sessionId });
    expect(live.socket.closedWith).toBeNull();
  });

  it("honours only the newest ticket of one reconnect, and the lost call's own unused ticket not at all", async () => {
    const { post, attach } = setup();
    const lost = await post();
    const tryOne = await post({ resumeSessionId: lost.sessionId });
    const tryTwo = await post({ resumeSessionId: lost.sessionId });
    const other = await post({}, "another-phone");
    expect(await attach(lost.ticket)).toBeNull();
    expect(await attach(tryOne.ticket)).toBeNull();
    expect(await attach(tryTwo.ticket)).not.toBeNull();
    expect(await attach(other.ticket, "another-phone")).not.toBeNull();
  });

  it("is not told the Mac is busy with its own lost call, even while that call is still hanging up", async () => {
    const native: VoiceConfig = {
      ...geminiVoiceTestConfig(),
      engine: "native_cli",
      nativeCli: defaultNativeCliConfig(),
    };
    const controller = createNativeCliController({ stateDir: "/tmp/desk-v2-unused", nativeCfg: native.nativeCli! });
    const { post } = setup(native, controller);
    let hungUp = false;
    await controller.acquire("lost-call", "phone", async () => {
      await new Promise((r) => setTimeout(r, 20));
      hungUp = true;
    }, "remote");
    expect(await post({ resumeSessionId: "lost-call" }, "another-phone")).toMatchObject({ ok: false, busy: true });
    expect(await post({ resumeSessionId: "lost-call" }, "phone", "local")).toMatchObject({ ok: false, busy: true });
    expect(hungUp).toBe(false);
    expect(await post({ resumeSessionId: "lost-call" })).toMatchObject({ ok: true, resumed: true });
    expect(hungUp).toBe(true);
  });

  it("does not hang up the Mac for a call that belongs to the other port", async () => {
    const native: VoiceConfig = {
      ...geminiVoiceTestConfig(),
      engine: "native_cli",
      nativeCli: defaultNativeCliConfig(),
    };
    const controller = createNativeCliController({ stateDir: "/tmp/desk-v2-unused", nativeCfg: native.nativeCli! });
    const { post, attach } = setup(native, controller);
    const first = await post();
    const call = (await attach(first.ticket))!;
    let hungUp = false;
    await controller.acquire(first.sessionId, "phone", async () => {
      hungUp = true;
    }, call.engine.ctx?.portKind);
    await post({ resumeSessionId: first.sessionId }, "phone", "local");
    expect(hungUp).toBe(false);
    expect(call.socket.closedWith).toBeNull();
    await post({ resumeSessionId: first.sessionId });
    expect(hungUp).toBe(true);
  });

  it("answers a ping with the id it carried, and an old client's ping without one", async () => {
    const { post, attach } = setup();
    const { socket, send } = (await attach((await post()).ticket))!;
    send({ type: "ping", id: 42 });
    send({ type: "ping" });
    expect(socket.json().filter((e) => e.type === "pong")).toEqual([{ type: "pong", id: 42 }, { type: "pong" }]);
  });
});

describe("Gemini Live session wiring (JND-168)", () => {
  it("offers the echo guard on Gemini Live and passes the turn stamp of an ack on", async () => {
    const { post, attach } = setup();
    const { socket, engine, send } = (await attach((await post()).ticket))!;
    expect(engine.echoGuard).toBe(true);
    send({ type: "set_echo_guard", enabled: false });
    expect(engine.echoGuard).toBe(false);
    expect(socket.json()).toContainEqual({ type: "echo_guard", enabled: false });

    send({ type: "playout_drained", turnId: 3, turnGen: 7 });
    send({ type: "playout_drained" });
    send({ type: "playout_drained", sessionId: "someone-else", turnId: 3, turnGen: 7 });
    expect(engine.drains).toEqual([{ turnId: 3, turnGen: 7 }, undefined]);
  });

  it("sends the turn stamp to the client and tells the engine which audio it dropped", async () => {
    const { post, attach } = setup();
    const { socket, engine } = (await attach((await post()).ticket))!;
    engine.emit({ type: "state", state: "speaking", turnId: 3, turnGen: 7 });
    expect(socket.json()).toContainEqual({ type: "state", state: "speaking", turnId: 3, turnGen: 7 });

    const audio: EngineEvent = { type: "audio", pcm16: new Uint8Array(480), sampleRate: 24_000 };
    engine.emit(audio);
    expect(engine.dropped).toBe(0);
    socket.bufferedAmount = 600 * 1024;
    const frames = socket.sent.length;
    engine.emit(audio);
    expect(engine.dropped).toBe(1);
    expect(socket.sent).toHaveLength(frames);
  });
});

describe("Gemini voice allowlist (JND-168)", () => {
  it("uses the voice the client asked for, for that call only", async () => {
    const { post, attach } = setup();
    const asked = (await attach((await post({ voiceName: "charon" })).ticket))!;
    expect(asked.engine.cfg.gemini.voiceName).toBe("Charon");
    const plain = (await attach((await post()).ticket))!;
    expect(plain.engine.cfg.gemini.voiceName).toBe("Aoede");
  });

  it.each(["Fola", "", 7, { a: 1 }])("refuses the unlisted voice %j before anything starts", async (voiceName) => {
    const { post, engines } = setup();
    const refused = await post({ voiceName });
    expect(refused).toMatchObject({ ok: false, errorCode: "unknown_voice_name" });
    expect(engines).toHaveLength(0);
  });

  it("ignores a voice name on an engine that has no choice of voices", async () => {
    const { post } = setup({ ...geminiVoiceTestConfig(), engine: "lan_worker" });
    expect((await post({ voiceName: "Fola" })).ok).toBe(true);
  });

  const validate = (gemini: unknown) => Effect.runSync(Effect.either(validateVoiceConfig({ voice: { engine: "gemini_live", gemini } })));

  it("accepts each listed voice in config.json and names the key when it refuses one", () => {
    for (const voiceName of GEMINI_LIVE_VOICES) {
      expect(validate({ voiceName: ` ${voiceName.toLowerCase()} ` })).toMatchObject({ right: { gemini: { voiceName } } });
    }
    expect(validate({})).toMatchObject({ right: { gemini: { voiceName: "Aoede", vad: DEFAULT_GEMINI_VAD } } });
    expect(validate({ voiceName: "Fola" })).toMatchObject({ left: { key: "voice.gemini.voiceName" } });
  });

  it("reads speech detection overrides and refuses bad ones", () => {
    expect(validate({ vad: { startSensitivity: "high", silenceDurationMs: 900 } })).toMatchObject({
      right: {
        gemini: {
          vad: { ...DEFAULT_GEMINI_VAD, startSensitivity: "START_SENSITIVITY_HIGH", silenceDurationMs: 900 },
        },
      },
    });
    expect(validate({ vad: { endSensitivity: "medium" } })).toMatchObject({
      left: { key: "voice.gemini.vad.endSensitivity" },
    });
    expect(validate({ vad: { prefixPaddingMs: 9_000 } })).toMatchObject({
      left: { key: "voice.gemini.vad.prefixPaddingMs" },
    });
    expect(validate({ vad: [] })).toMatchObject({ left: { key: "voice.gemini.vad" } });
  });
});
