import dns from "node:dns/promises";
import net from "node:net";
import WebSocket from "ws";
import {
  MAX_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
  type VoiceDtxReason,
  type VoiceEngineStatus,
  type VoiceMode,
  type VoiceStatus,
} from "@desk-v2/schema";
import {
  DEFAULT_GEMINI_WS_URL,
  hasKeychainSecret,
  isPrivateIp,
  isPrivateLanUrl,
  isSafeGeminiWsUrl,
  readKeychainSecret,
  readSecretFile,
  type VoiceConfig,
} from "../config.js";
import { hideCredentials, sanitizeForDisplay } from "../privacy.js";

export type EngineEvent =
  | { readonly type: "state"; readonly state: VoiceStatus; readonly detail?: string }
  | { readonly type: "level"; readonly level: number; readonly speech: boolean }
  | { readonly type: "barge_in_ack" }
  | { readonly type: "transcript"; readonly role: "user" | "assistant"; readonly text: string; readonly final: boolean }
  | { readonly type: "audio"; readonly pcm16: Uint8Array; readonly sampleRate: number }
  | { readonly type: "speak_fallback"; readonly text: string; readonly source?: string }
  | { readonly type: "tool_call"; readonly callId: string; readonly name: string; readonly args: Record<string, unknown> }
  | { readonly type: "error"; readonly code: string; readonly message: string };

export interface VoiceEngineContext {
  readonly sessionId: string;
  readonly mode: VoiceMode;
  readonly targetSpaceKey: string | null;
  readonly targetPaneId: string | null;
  readonly targetLabel: string;
  readonly userName: string;
  readonly origin: string;
  readonly takeover?: boolean;
  readonly echoGuardEnabled?: boolean;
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
  notifyPlayoutDrained?(): void;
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

export function deskToolDeclarations() {
  return [
    {
      name: "send_chat",
      description:
        "Propose a direct chat message to the active Space pane. The owner confirms before delivery.",
      parameters: {
        type: "OBJECT",
        properties: {
          text: { type: "STRING", description: "Exact message to propose sending to the active Space." },
        },
        required: ["text"],
      },
    },
    {
      name: "propose_decision",
      description:
        "Stage a proposed answer for an open decision card. Always requires explicit owner confirmation.",
      parameters: {
        type: "OBJECT",
        properties: {
          decision_id: { type: "STRING", description: "Open decision card id." },
          answer: { type: "STRING", description: "Proposed reply text." },
          yes: { type: "BOOLEAN", description: "True to propose recording the yesDefault." },
        },
        required: ["decision_id"],
      },
    },
    {
      name: "list_spaces",
      description: "List live Herdr Spaces and their current statuses.",
    },
    {
      name: "read_queue",
      description: "Read open non-private decision cards waiting in the Desk queue.",
    },
  ];
}

export async function resolveGeminiApiKeyStatus(
  cfg: VoiceConfig,
  forceCheck = false
): Promise<{ ready: boolean; hint: string }> {
  if (cfg.gemini.apiKeyFile) {
    try {
      readSecretFile(cfg.gemini.apiKeyFile);
      return { ready: true, hint: "Engine A ready (0600 key file)" };
    } catch {
      // fall through
    }
  }
  const envVal = process.env[cfg.gemini.apiKeyEnv]?.trim();
  if (envVal) {
    return { ready: true, hint: "Engine A ready (server env key)" };
  }
  if (await hasKeychainSecret(cfg.gemini.keychainService, forceCheck)) {
    return { ready: true, hint: "Engine A ready (macOS Keychain)" };
  }
  return { ready: false, hint: "Voice ready when Gemini key is set" };
}

async function resolveGeminiApiKey(cfg: VoiceConfig): Promise<string> {
  if (cfg.gemini.apiKeyFile) {
    return readSecretFile(cfg.gemini.apiKeyFile);
  }
  const envVal = process.env[cfg.gemini.apiKeyEnv]?.trim();
  if (envVal) return envVal;
  const kc = await readKeychainSecret(cfg.gemini.keychainService);
  if (kc) return kc;
  throw new Error("Voice ready when Gemini key is set");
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

/**
 * Engine A: Gemini Live BidiGenerateContent over wss:// (server-side API key via x-goog-api-key header).
 * Implements ALL blind Opus 5.5 security fixes:
 *   - NEVER sends untrusted feed replies via clientContent role: "user" to the tool-bearing session.
 *   - Uses realtimeInput.audio (not deprecated mediaChunks).
 *   - Keeps automatic activity detection enabled (no invalid activityStart on barge-in; audioStreamEnd on endTurn).
 *   - Enforces wss:// (ws:// allowed strictly for loopback tests).
 */
export class GeminiLiveEngine implements VoiceEngine {
  readonly name = "gemini_live" as const;
  readonly label = "Engine A (Gemini Live)";
  readonly isCloud = true;
  readonly audioOut = "pcm16" as const;
  private emit: (ev: EngineEvent) => void = () => {};
  private ctx: VoiceEngineContext | null = null;
  private ws: WebSocket | null = null;
  private closed = false;
  private dtxPaused = false;

  constructor(
    private readonly cfg: VoiceConfig,
    private readonly wsFactory: (url: string, headers: Record<string, string>) => WebSocket = (url, headers) =>
      new WebSocket(url, { headers })
  ) {}

  async status(forceCheck = false): Promise<VoiceEngineStatus> {
    const keyInfo = await resolveGeminiApiKeyStatus(this.cfg, forceCheck);
    return {
      engine: this.name,
      label: this.label,
      ready: keyInfo.ready,
      isCloud: true,
      audioOut: this.audioOut,
      hint: keyInfo.hint,
    };
  }

  async open(ctx: VoiceEngineContext, emit: (ev: EngineEvent) => void): Promise<void> {
    this.ctx = ctx;
    this.emit = emit;
    this.closed = false;
    this.dtxPaused = false;

    const wsUrl = this.cfg.gemini.wsUrl || DEFAULT_GEMINI_WS_URL;
    if (!isSafeGeminiWsUrl(wsUrl)) {
      throw new Error("voice.gemini.wsUrl must use wss:// (ws:// allowed only for loopback)");
    }
    const apiKey = await resolveGeminiApiKey(this.cfg);
    const model = this.cfg.gemini.model.startsWith("models/")
      ? this.cfg.gemini.model
      : `models/${this.cfg.gemini.model}`;

    this.emit({ type: "state", state: "connecting", detail: "Connecting to Engine A" });

    const ws = this.wsFactory(wsUrl, { "x-goog-api-key": apiKey });
    this.ws = ws;

    const instruction =
      `You are Desk Voice for ${ctx.userName || "the owner"}. ` +
      `Active Space: ${ctx.targetLabel || "ATHENA"}. Keep spoken replies brief and clear. ` +
      "Use send_chat to propose a message to the active Space (the owner confirms before delivery). " +
      "Never record a decision directly; always call propose_decision so the owner can confirm.";

    const decodeRaw = (raw: WebSocket.RawData): string => {
      if (typeof raw === "string") return raw;
      if (Buffer.isBuffer(raw)) return raw.toString("utf8");
      if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
      if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
      return "";
    };

    const sanitizeUpstreamReason = (raw: unknown): string => {
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : raw instanceof Error
        ? raw.message
        : String(raw ?? "");
      return sanitizeForDisplay(hideCredentials(text)).replace(/\s+/g, " ").trim().slice(0, 180);
    };

    await new Promise<void>((resolve, reject) => {
      let setupSettled = false;
      const timer = setTimeout(() => {
        if (setupSettled) return;
        setupSettled = true;
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        reject(new Error("Gemini Live took too long to connect. Please wait a second and try starting Live Voice again."));
      }, 15000);

      ws.on("message", (raw) => {
        if (this.closed) return;
        try {
          const text = decodeRaw(raw);
          if (!text) return;
          const data = JSON.parse(text) as Record<string, unknown>;
          if ("setupComplete" in data && !setupSettled) {
            setupSettled = true;
            clearTimeout(timer);
            resolve();
          }
          this.handleMessage(data);
        } catch {
          // ignore malformed upstream JSON
        }
      });

      ws.on("close", (code, reasonBuf) => {
        const cleanReason = sanitizeUpstreamReason(reasonBuf);
        if (!setupSettled) {
          setupSettled = true;
          clearTimeout(timer);
          this.closed = true;
          reject(
            new Error(
              cleanReason
                ? `Gemini Live couldn't start the call (${code}): ${cleanReason}`
                : `Gemini Live hung up before the call started (code ${code}). Please try again in a moment.`
            )
          );
          return;
        }
        if (!this.closed) {
          if (code !== 1000) {
            this.emit({
              type: "error",
              code: "engine_a_closed",
              message: cleanReason
                ? `Gemini Live disconnected (${code}): ${cleanReason}`
                : `Gemini Live disconnected (code ${code}). Start Live Voice again to reconnect.`,
            });
          }
          this.emit({
            type: "state",
            state: "idle_reset",
            detail: cleanReason ? `Disconnected (${code}): ${cleanReason}` : "Gemini Live disconnected",
          });
        }
      });

      ws.on("error", (err) => {
        const cleanErr = sanitizeUpstreamReason(err);
        if (!setupSettled) {
          setupSettled = true;
          clearTimeout(timer);
          this.closed = true;
          reject(new Error(cleanErr || "Couldn't reach Gemini Live. Check your connection and try again."));
          return;
        }
        if (!this.closed) {
          this.emit({
            type: "error",
            code: "engine_a_ws_error",
            message: cleanErr || "The Gemini Live connection dropped. Start Live Voice again to reconnect.",
          });
        }
      });

      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            setup: {
              model,
              generationConfig: {
                responseModalities: ["AUDIO"],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: this.cfg.gemini.voiceName || "Aoede" },
                  },
                },
              },
              systemInstruction: { parts: [{ text: instruction }] },
              tools: [{ functionDeclarations: deskToolDeclarations() }],
              inputAudioTranscription: {},
              outputAudioTranscription: {},
            },
          })
        );
      });
    });
  }

  private handleMessage(data: Record<string, unknown>): void {
    if ("setupComplete" in data) {
      this.emit({ type: "state", state: "listening", detail: "Engine A live" });
      return;
    }
    const toolCall = data.toolCall as { functionCalls?: Array<Record<string, unknown>> } | undefined;
    if (toolCall && Array.isArray(toolCall.functionCalls)) {
      for (const fc of toolCall.functionCalls) {
        if (typeof fc.name !== "string") continue;
        this.emit({
          type: "tool_call",
          callId: String(fc.id ?? ""),
          name: fc.name,
          args: fc.args && typeof fc.args === "object" ? (fc.args as Record<string, unknown>) : {},
        });
      }
    }
    const sc = data.serverContent as Record<string, unknown> | undefined;
    if (!sc || typeof sc !== "object") return;
    if (sc.interrupted) {
      this.emit({ type: "barge_in_ack" });
      this.emit({ type: "state", state: "listening" });
      return;
    }
    const inTx = sc.inputTranscription as { text?: string; finished?: boolean } | undefined;
    if (inTx?.text?.trim()) {
      this.emit({ type: "transcript", role: "user", text: inTx.text, final: Boolean(inTx.finished) });
    }
    const outTx = sc.outputTranscription as { text?: string; finished?: boolean } | undefined;
    if (outTx?.text?.trim()) {
      this.emit({ type: "transcript", role: "assistant", text: outTx.text, final: Boolean(outTx.finished) });
    }
    const turn = sc.modelTurn as { parts?: Array<Record<string, unknown>> } | undefined;
    if (turn && Array.isArray(turn.parts)) {
      for (const part of turn.parts) {
        const inline = part.inlineData as { data?: string; mimeType?: string } | undefined;
        if (inline && typeof inline.data === "string") {
          const m = /rate=(\d{4,5})/.exec(inline.mimeType ?? "");
          const parsedRate = m ? Number(m[1]) : 24000;
          const sampleRate = parsedRate >= 8000 && parsedRate <= 48000 ? parsedRate : 24000;
          const pcm16 = new Uint8Array(Buffer.from(inline.data, "base64"));
          if (pcm16.byteLength > 0) {
            this.emit({ type: "state", state: "speaking" });
            this.emit({ type: "audio", pcm16, sampleRate });
          }
        } else if (!part.thought && typeof part.text === "string" && part.text.trim()) {
          this.emit({ type: "transcript", role: "assistant", text: part.text, final: false });
        }
      }
    }
    if (sc.turnComplete) {
      this.emit({ type: "state", state: "listening" });
    }
  }

  updateContext(patch: Partial<VoiceEngineContext>): void {
    if (this.ctx) this.ctx = { ...this.ctx, ...patch };
  }

  sendAudio(pcm16: Uint8Array, sampleRate = 16000): void {
    this.dtxPaused = false;
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN || pcm16.byteLength === 0) {
      return;
    }
    const encoded = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).toString("base64");
    // Uses modern realtimeInput.audio field (never deprecated mediaChunks).
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: `audio/pcm;rate=${Math.round(sampleRate)}`,
            data: encoded,
          },
        },
      })
    );
  }

  onDtxStateChanged(
    paused: boolean,
    reason: VoiceDtxReason = "silence",
    sampleRate?: number
  ): { readonly synthesizedTailFrames: number; readonly synthesizedTailMs: number } {
    if (!paused) {
      this.dtxPaused = false;
      return { synthesizedTailFrames: 0, synthesizedTailMs: 0 };
    }
    if (this.dtxPaused) {
      return { synthesizedTailFrames: 0, synthesizedTailMs: 0 };
    }
    this.dtxPaused = true;
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return { synthesizedTailFrames: 0, synthesizedTailMs: 0 };
    }
    const rawRate = typeof sampleRate === "number" && Number.isFinite(sampleRate)
      ? Math.round(sampleRate)
      : this.cfg.sampleRateIn;
    const safeRate = Math.max(MIN_SAMPLE_RATE, Math.min(MAX_SAMPLE_RATE, rawRate));
    const tailMs = reason === "echo_guard" ? 200 : 300;
    const sampleCount = Math.round((safeRate * tailMs) / 1000);
    const zeros = new Uint8Array(sampleCount * 2);
    const encoded = Buffer.from(zeros.buffer, zeros.byteOffset, zeros.byteLength).toString("base64");
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: `audio/pcm;rate=${safeRate}`,
            data: encoded,
          },
        },
      })
    );
    return { synthesizedTailFrames: Math.round(tailMs / 20), synthesizedTailMs: tailMs };
  }

  sendText(text: string): void {
    const clean = text.trim();
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN || !clean) return;
    this.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: clean }] }],
          turnComplete: true,
        },
      })
    );
  }

  /**
   * SECURITY FIX (Blind Opus HIGH): Never inject untrusted agent feed replies into the
   * tool-bearing Gemini Live session as clientContent role:"user". Speak via local browser TTS
   * (or a future dedicated tool-free TTS endpoint).
   */
  speakText(text: string, source?: string): void {
    const clean = text.trim();
    if (this.closed || !clean) return;
    this.emit({ type: "speak_fallback", text: clean, source });
  }

  sendToolResult(callId: string, name: string, result: Record<string, unknown>): void {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        toolResponse: {
          functionResponses: [{ id: callId, name, response: result }],
        },
      })
    );
  }

  bargeIn(): void {
    // Keep Gemini automatic activity detection on: cancel local playback without invalid activityStart.
    this.emit({ type: "barge_in_ack" });
    this.emit({ type: "state", state: "listening" });
  }

  endTurn(): void {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
  }

  close(): void {
    this.closed = true;
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) {
      try {
        ws.close(1000, "session closed");
      } catch {
        // ignore
      }
    }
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
