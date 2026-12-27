import dns from "node:dns/promises";
import net from "node:net";
import type { VoiceDtxReason, VoiceEngineStatus, VoiceMode, VoiceStatus } from "@desk-v2/schema";
import { isPrivateIp, isPrivateLanUrl, type VoiceConfig } from "../config.js";
import type { PortKind } from "../security/guard.js";
import { GeminiLiveEngine, resolveGeminiApiKeyStatus } from "./geminiLiveEngine.js";
import type { TurnStamp } from "./turnPlayout.js";

export { deskToolDeclarations, GeminiLiveEngine, resolveGeminiApiKeyStatus } from "./geminiLiveEngine.js";

export type EngineEvent =
  | ({ readonly type: "state"; readonly state: VoiceStatus; readonly detail?: string } & Partial<TurnStamp>)
  | { readonly type: "level"; readonly level: number; readonly speech: boolean }
  | { readonly type: "barge_in_ack" }
  | { readonly type: "transcript"; readonly role: "user" | "assistant"; readonly text: string; readonly final: boolean }
  | { readonly type: "audio"; readonly pcm16: Uint8Array; readonly sampleRate: number }
  | { readonly type: "speak_fallback"; readonly text: string; readonly source?: string }
  | { readonly type: "tool_call"; readonly callId: string; readonly name: string; readonly args: Record<string, unknown> }
  /** The model's turn is over or was cut off, so what both sides said in it is final. Not sent to the client. */
  | { readonly type: "turn_end" }
  | { readonly type: "error"; readonly code: string; readonly message: string };

export interface VoiceEngineContext {
  readonly sessionId: string;
  readonly mode: VoiceMode;
  readonly targetSpaceKey: string | null;
  readonly targetPaneId: string | null;
  readonly targetLabel: string;
  readonly userName: string;
  readonly origin: string;
  readonly portKind?: PortKind;
  readonly takeover?: boolean;
  readonly echoGuardEnabled?: boolean;
  /** Recent public messages and workspace notes of the target Space (`voiceContext.ts`). Untrusted text. */
  readonly workspaceContext?: string;
}

export interface VoiceEngineStats {
  readonly echoGuardedFrames?: number;
  readonly echoGuardEnabled?: boolean;
  readonly lastOutboundAudioAt?: number;
  readonly rejectedFrames?: number;
  readonly tailClippedSpeechMs?: number;
  readonly speakingEpisodes?: number;
  readonly shortSpeakingEpisodes?: number;
  readonly micGapsOver120Ms?: number;
}

export interface VoiceEngine {
  readonly name: VoiceEngineStatus["engine"];
  readonly label: string;
  readonly isCloud: boolean;
  readonly audioOut: VoiceEngineStatus["audioOut"];
  status(forceCheck?: boolean): Promise<VoiceEngineStatus>;
  open(ctx: VoiceEngineContext, emit: (ev: EngineEvent) => void): Promise<void>;
  updateContext(patch: Partial<VoiceEngineContext>): void;
  sendAudio(pcm16: Uint8Array, sampleRate?: number): void;
  sendText(text: string): void;
  /**
   * Speak completed agent replies aloud.
   * SECURITY INVARIANT: Cloud engines with acting tools MUST NEVER pass untrusted feed text
   * into the tool-bearing session as a user turn (`clientContent`).
   */
  speakText(text: string, source?: string): void;
  sendToolResult(callId: string, name: string, result: Record<string, unknown>): void;
  bargeIn(): void;
  endTurn(): void;
  setEchoGuard?(enabled: boolean): void;
  /** The client played all it had. `stamp` is the newest one it saw; clients up to 1.5.6 send none. */
  notifyPlayoutDrained?(stamp?: Partial<TurnStamp>): void;
  /** Called while the engine is emitting `audio` that the session drops because the client cannot keep up. */
  notifyOutboundAudioDropped?(): void;
  onDtxStateChanged?(
    paused: boolean,
    reason?: VoiceDtxReason,
    sampleRate?: number
  ): { readonly synthesizedTailFrames: number; readonly synthesizedTailMs: number } | void;
  getStats?(): VoiceEngineStats;
  switchTarget?(next: {
    spaceKey: string;
    paneId: string;
    label: string;
  }): Promise<{ ok: true } | { ok: false; error: string }>;
  close(): void;
  closeAsync?(): Promise<void>;
}

const VAD_RMS_THRESHOLD = 450;

function computePcm16Rms(pcm16: Uint8Array): number {
  const samples = Math.floor(pcm16.byteLength / 2);
  if (samples === 0) return 0;
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const s = view.getInt16(i * 2, true);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
}

/**
 * Safe Phase 1 / fallback engine when no Gemini key or LAN worker is configured yet.
 * Zero ML load; runs pure RMS VAD, browser dictation/text routing, and local browser TTS.
 */
export class RelayVoiceEngine implements VoiceEngine {
  readonly name = "unconfigured" as const;
  readonly label = "Voice standby";
  readonly isCloud = false;
  readonly audioOut = "browser_tts" as const;
  private emit: (ev: EngineEvent) => void = () => {};
  private ctx: VoiceEngineContext | null = null;
  private closed = false;

  constructor(private readonly cfg: VoiceConfig) {}

  async status(forceCheck = false): Promise<VoiceEngineStatus> {
    const gem = await resolveGeminiApiKeyStatus(this.cfg, forceCheck);
    return {
      engine: this.name,
      label: this.label,
      ready: false,
      isCloud: false,
      audioOut: this.audioOut,
      hint: gem.ready ? "Gemini key detected; switch voice.engine to gemini_live" : "Voice ready when Gemini key is set",
    };
  }

  async open(ctx: VoiceEngineContext, emit: (ev: EngineEvent) => void): Promise<void> {
    this.ctx = ctx;
    this.emit = emit;
    this.closed = false;
    this.emit({
      type: "state",
      state: ctx.mode === "live" ? "listening" : "ready",
      detail: "Voice ready when Gemini key is set",
    });
  }

  updateContext(patch: Partial<VoiceEngineContext>): void {
    if (this.ctx) this.ctx = { ...this.ctx, ...patch };
  }

  sendAudio(pcm16: Uint8Array): void {
    if (this.closed || pcm16.byteLength === 0) return;
    const rms = computePcm16Rms(pcm16);
    if (rms >= VAD_RMS_THRESHOLD) {
      this.emit({ type: "level", level: Math.min(1, Number((rms / 8000).toFixed(3))), speech: true });
    }
  }

  sendText(text: string): void {
    const clean = text.trim();
    if (this.closed || !clean) return;
    this.emit({ type: "transcript", role: "user", text: clean, final: true });
    this.emit({ type: "tool_call", callId: `relay-${Date.now()}`, name: "send_chat", args: { text: clean } });
  }

  speakText(text: string, source?: string): void {
    const clean = text.trim();
    if (this.closed || !clean) return;
    this.emit({ type: "speak_fallback", text: clean, source });
  }

  sendToolResult(): void {}

  bargeIn(): void {
    this.emit({ type: "barge_in_ack" });
    this.emit({ type: "state", state: this.ctx?.mode === "live" ? "listening" : "ready" });
  }

  endTurn(): void {
    this.emit({ type: "state", state: "ready" });
  }

  close(): void {
    this.closed = true;
  }
}

export async function verifyLanDnsPrivate(rawUrl: string): Promise<boolean> {
  if (!isPrivateLanUrl(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(host) !== 0) return isPrivateIp(host);
  try {
    const addrs = await dns.lookup(host, { all: true });
    return addrs.length > 0 && addrs.every((a) => isPrivateIp(a.address));
  } catch {
    return false;
  }
}

/**
 * Engine B: Remote LAN voice worker (Parakeet Ultra STT + Kokoro-82M TTS on an office mini).
 * Enforces private LAN/Tailnet DNS validation and disables HTTP redirects (`redirect: "error"`).
 */
export class LanWorkerEngine implements VoiceEngine {
  readonly name = "lan_worker" as const;
  readonly label = "Engine B (LAN Parakeet + Kokoro)";
  readonly isCloud = false;
  readonly audioOut = "pcm16" as const;
  private emit: (ev: EngineEvent) => void = () => {};
  private ctx: VoiceEngineContext | null = null;
  private pcmChunks: Uint8Array[] = [];
  private pcmBytes = 0;
  private sampleRate = 16000;
  private speakGen = 0;
  private closed = false;

  constructor(
    private readonly cfg: VoiceConfig,
    private readonly fetcher: typeof fetch = fetch,
    private readonly verifyDns: (url: string) => Promise<boolean> = verifyLanDnsPrivate
  ) {}

  async status(): Promise<VoiceEngineStatus> {
    const ok = isPrivateLanUrl(this.cfg.lanWorker.url);
    return {
      engine: this.name,
      label: this.label,
      ready: ok,
      isCloud: false,
      audioOut: this.audioOut,
      hint: ok ? "Connected to private LAN voice worker" : "Set private LAN worker URL to enable Engine B",
    };
  }

  async open(ctx: VoiceEngineContext, emit: (ev: EngineEvent) => void): Promise<void> {
    this.ctx = ctx;
    this.emit = emit;
    this.closed = false;
    if (!(await this.verifyDns(this.cfg.lanWorker.url))) {
      throw new Error("voice.lanWorker.url must resolve strictly to a private LAN or tailnet IP");
    }
    this.emit({
      type: "state",
      state: ctx.mode === "live" ? "listening" : "ready",
      detail: "Engine B LAN worker ready",
    });
  }

  updateContext(patch: Partial<VoiceEngineContext>): void {
    if (this.ctx) this.ctx = { ...this.ctx, ...patch };
  }

  sendAudio(pcm16: Uint8Array, sampleRate = 16000): void {
    if (this.closed || pcm16.byteLength === 0) return;
    this.sampleRate = sampleRate;
    if (this.pcmBytes + pcm16.byteLength <= 1_920_000) {
      this.pcmChunks.push(new Uint8Array(pcm16));
      this.pcmBytes += pcm16.byteLength;
    }
    const rms = computePcm16Rms(pcm16);
    if (rms >= VAD_RMS_THRESHOLD) {
      this.emit({ type: "level", level: Math.min(1, Number((rms / 8000).toFixed(3))), speech: true });
    }
  }

  endTurn(): void {
    if (this.closed || this.pcmBytes === 0) {
      this.emit({ type: "state", state: "ready" });
      return;
    }
    const joined = Buffer.concat(this.pcmChunks);
    const rate = this.sampleRate;
    this.pcmChunks = [];
    this.pcmBytes = 0;

    void this.runStt(joined, rate);
  }

  private async runStt(audio: Buffer, rate: number): Promise<void> {
    this.emit({ type: "state", state: "thinking", detail: "Transcribing on LAN worker" });
    try {
      const base = this.cfg.lanWorker.url.replace(/\/+$/, "");
      if (!(await this.verifyDns(base))) throw new Error("worker resolved outside private LAN");
      const resp = await this.fetcher(`${base}/stt?sample_rate=${Math.round(rate)}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(audio),
        redirect: "error",
        signal: AbortSignal.timeout(this.cfg.lanWorker.timeoutS * 1000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const got = (await resp.json()) as { text?: string };
      const text = String(got.text ?? "").trim();
      if (text && !this.closed) {
        this.emit({ type: "transcript", role: "user", text, final: true });
        this.emit({ type: "tool_call", callId: `lan-${this.speakGen}`, name: "send_chat", args: { text } });
      }
    } catch (err) {
      if (!this.closed) {
        this.emit({
          type: "error",
          code: "lan_stt_failed",
          message: `LAN transcription failed (${err instanceof Error ? err.name : "Error"})`,
        });
      }
    }
    if (!this.closed) {
      this.emit({ type: "state", state: this.ctx?.mode === "live" ? "listening" : "ready" });
    }
  }

  sendText(text: string): void {
    const clean = text.trim();
    if (this.closed || !clean) return;
    this.emit({ type: "transcript", role: "user", text: clean, final: true });
    this.emit({ type: "tool_call", callId: `lan-txt-${this.speakGen}`, name: "send_chat", args: { text: clean } });
  }

  speakText(text: string): void {
    const clean = text.trim();
    if (this.closed || !clean) return;
    const myGen = ++this.speakGen;
    void this.runTts(clean, myGen);
  }

  private async runTts(text: string, myGen: number): Promise<void> {
    this.emit({ type: "state", state: "speaking" });
    try {
      const base = this.cfg.lanWorker.url.replace(/\/+$/, "");
      if (!(await this.verifyDns(base))) throw new Error("worker resolved outside private LAN");
      const resp = await this.fetcher(`${base}/tts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, voice: this.cfg.lanWorker.ttsVoice, format: "pcm16" }),
        redirect: "error",
        signal: AbortSignal.timeout(this.cfg.lanWorker.timeoutS * 1000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const rateHdr = Number(resp.headers.get("x-sample-rate") ?? 24000);
      const sampleRate = Number.isFinite(rateHdr) && rateHdr >= 8000 && rateHdr <= 48000 ? rateHdr : 24000;
      const body = resp.body;
      if (body) {
        const reader = body.getReader();
        while (!this.closed && myGen === this.speakGen) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength >= 2) {
            const aligned = value.byteLength % 2 === 0 ? value : value.subarray(0, value.byteLength - 1);
            this.emit({ type: "audio", pcm16: aligned, sampleRate });
          }
        }
      } else {
        const buf = new Uint8Array(await resp.arrayBuffer());
        if (!this.closed && myGen === this.speakGen && buf.byteLength >= 2) {
          const aligned = buf.byteLength % 2 === 0 ? buf : buf.subarray(0, buf.byteLength - 1);
          this.emit({ type: "audio", pcm16: aligned, sampleRate });
        }
      }
    } catch (err) {
      if (!this.closed && myGen === this.speakGen) {
        this.emit({
          type: "error",
          code: "lan_tts_failed",
          message: `LAN speech failed (${err instanceof Error ? err.name : "Error"})`,
        });
      }
    }
    if (!this.closed && myGen === this.speakGen) {
      this.emit({ type: "state", state: this.ctx?.mode === "live" ? "listening" : "ready" });
    }
  }

  sendToolResult(): void {}

  bargeIn(): void {
    this.speakGen++;
    this.emit({ type: "barge_in_ack" });
    this.emit({ type: "state", state: this.ctx?.mode === "live" ? "listening" : "ready" });
  }

  close(): void {
    this.closed = true;
    this.speakGen++;
    this.pcmChunks = [];
    this.pcmBytes = 0;
  }
}

export function createVoiceEngine(cfg: VoiceConfig): VoiceEngine {
  switch (cfg.engine) {
    case "gemini_live":
      return new GeminiLiveEngine(cfg);
    case "lan_worker":
      return new LanWorkerEngine(cfg);
    case "unconfigured":
    default:
      return new RelayVoiceEngine(cfg);
  }
}
