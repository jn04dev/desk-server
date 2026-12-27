import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { DEFAULT_GEMINI_WS_URL, GeminiLiveEngine, type EngineEvent, type VoiceConfig } from "@desk-v2/server";

const KEY_ENV = "DESK_TEST_GEMINI_KEY";

export const RATE = 24_000;

export function geminiVoiceTestConfig(gemini: Partial<VoiceConfig["gemini"]> = {}): VoiceConfig {
  return {
    enabled: true,
    engine: "gemini_live",
    idleResetS: 360,
    sampleRateIn: 16_000,
    sampleRateOut: RATE,
    gemini: {
      model: "gemini-test",
      voiceName: "Aoede",
      apiKeyEnv: KEY_ENV,
      apiKeyFile: null,
      keychainService: "desk-v2-test-unused",
      wsUrl: DEFAULT_GEMINI_WS_URL,
      ...gemini,
    },
    lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 5 },
  };
}

/** Stands in for a `ws` socket, on either side of the desk server. */
export class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: Array<string | Buffer> = [];
  closedWith: { code?: number; reason?: string } | null = null;

  send(data: string | Buffer): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closedWith ??= { code, reason };
    this.readyState = WebSocket.CLOSED;
  }
  terminate(): void {
    this.close(1006);
  }
  json(): Array<Record<string, unknown>> {
    return this.sent.flatMap((raw) => {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      return text.startsWith("{") ? [JSON.parse(text) as Record<string, unknown>] : [];
    });
  }
}

type State = Extract<EngineEvent, { type: "state" }>;

/** A GeminiLiveEngine on fake timers (`Date.now()` is its clock), with this object playing Gemini. */
export class GeminiPeer {
  readonly upstream = new FakeSocket();
  readonly events: EngineEvent[] = [];
  readonly engine: GeminiLiveEngine;
  /** Called for every event as it is emitted, as the voice session would be. */
  onEvent: (ev: EngineEvent) => void = () => {};

  constructor(cfg: VoiceConfig = geminiVoiceTestConfig()) {
    process.env[KEY_ENV] = "test-only";
    this.engine = new GeminiLiveEngine(cfg, () => this.upstream as unknown as WebSocket, () => Date.now());
  }

  async open(): Promise<this> {
    const opened = this.engine.open(
      {
        sessionId: "s-1",
        mode: "live",
        targetSpaceKey: null,
        targetPaneId: null,
        targetLabel: "ATHENA",
        userName: "Alice",
        origin: "local",
      },
      (ev) => {
        this.events.push(ev);
        this.onEvent(ev);
      }
    );
    await Promise.resolve();
    await Promise.resolve();
    this.upstream.emit("open");
    this.say({ setupComplete: {} });
    await opened;
    this.events.length = 0;
    return this;
  }

  say(message: Record<string, unknown>): void {
    this.upstream.emit("message", Buffer.from(JSON.stringify(message)));
  }

  /** `ms` of model speech in one chunk. */
  audio(ms: number, extraBytes = 0): void {
    const data = Buffer.alloc((RATE * 2 * ms) / 1000 + extraBytes, 1).toString("base64");
    this.say({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: `audio/pcm;rate=${RATE}`, data } }] } } });
  }
  generationComplete(): void {
    this.say({ serverContent: { generationComplete: true } });
  }
  turnComplete(): void {
    this.say({ serverContent: { turnComplete: true } });
  }
  interrupted(): void {
    this.say({ serverContent: { interrupted: true } });
  }

  states(): string[] {
    return this.events.flatMap((e) => (e.type === "state" ? [e.state] : []));
  }
  audioBytes(): number[] {
    return this.events.flatMap((e) => (e.type === "audio" ? [e.pcm16.byteLength] : []));
  }
  /** What a new client puts in `playout_drained`. */
  newestStamp(): { turnId: number; turnGen: number } {
    const last = this.events.filter((e): e is State => e.type === "state" && e.state === "speaking").at(-1);
    if (last?.turnId === undefined || last.turnGen === undefined) throw new Error("no tagged speaking state yet");
    return { turnId: last.turnId, turnGen: last.turnGen };
  }
  /** Sends one 20 ms mic frame and says whether Gemini heard it or silence. */
  micHeard(): boolean {
    const before = this.upstream.sent.length;
    this.engine.sendAudio(new Uint8Array(640).fill(7), 16_000);
    const frame = JSON.parse(String(this.upstream.sent[before])) as {
      realtimeInput: { audio: { data: string } };
    };
    const pcm = Buffer.from(frame.realtimeInput.audio.data, "base64");
    if (pcm.byteLength !== 640) throw new Error("a guarded frame must keep its length");
    return pcm.some((b) => b !== 0);
  }
}
