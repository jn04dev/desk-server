import WebSocket from "ws";
import {
  DEFAULT_GEMINI_LIVE_VOICE,
  DEFAULT_GEMINI_SPEAKING_RATE,
  GEMINI_LIVE_VOICES,
  GEMINI_SPEAKING_RATES,
  MAX_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
  type VoiceDtxReason,
  type VoiceEngineStatus,
} from "@desk-v2/schema";
import {
  DEFAULT_GEMINI_WS_URL,
  hasKeychainSecret,
  isSafeGeminiWsUrl,
  readKeychainSecret,
  readSecretFile,
  type VoiceConfig,
} from "../config.js";
import { DEFAULT_GEMINI_VAD } from "../geminiVoiceConfig.js";
import { hideCredentials, sanitizeForDisplay } from "../privacy.js";
import type { EngineEvent, VoiceEngine, VoiceEngineContext, VoiceEngineStats } from "./engines.js";
import { buildGeminiInstruction } from "./geminiInstruction.js";
import { TurnPlayout, type TurnStamp } from "./turnPlayout.js";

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
      name: "dispatch_work",
      description:
        "Propose a task the owner asked for to the live agent of a Space: edits, tests, builds, deploys, research. It starts only after the owner taps Approve on screen; then the agent works on by itself.",
      parameters: {
        type: "OBJECT",
        properties: {
          task: { type: "STRING", description: "The complete task in plain words, with every detail the owner gave." },
          space: { type: "STRING", description: "Name of the Space, from list_spaces. Leave out for the active Space." },
        },
        required: ["task"],
      },
    },
    {
      name: "check_space_status",
      description:
        "See what the agent of a Space is doing: its state (idle, working, blocked or done), its newest messages and the end of its terminal.",
      parameters: {
        type: "OBJECT",
        properties: {
          space: { type: "STRING", description: "Name of the Space, from list_spaces. Leave out for the active Space." },
        },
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
 * Engine A: Gemini Live BidiGenerateContent over wss:// (server-side API key via x-goog-api-key header).
 * Implements ALL blind Opus 5.5 security fixes:
 *   - NEVER sends untrusted feed replies via clientContent role: "user" to the tool-bearing session.
 *   - Uses realtimeInput.audio (not deprecated mediaChunks).
 *   - Keeps automatic activity detection enabled (no invalid activityStart on barge-in; audioStreamEnd on endTurn).
 *   - Enforces wss:// (ws:// allowed strictly for loopback tests).
 *
 * What the client is still playing, and so whether its mic is heard, is `TurnPlayout`'s job.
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
  private lastChunkDropped = false;
  private lastOutboundAudioAt = 0;
  private readonly playout: TurnPlayout;

  constructor(
    private readonly cfg: VoiceConfig,
    private readonly wsFactory: (url: string, headers: Record<string, string>) => WebSocket = (url, headers) =>
      new WebSocket(url, { headers }),
    private readonly clock: () => number = () => performance.now()
  ) {
    this.playout = new TurnPlayout(
      {
        onSpeaking: (stamp) => this.emit({ type: "state", state: "speaking", ...stamp }),
        onListening: () => this.emit({ type: "state", state: "listening" }),
      },
      clock
    );
  }

  async status(forceCheck = false): Promise<VoiceEngineStatus> {
    const keyInfo = await resolveGeminiApiKeyStatus(this.cfg, forceCheck);
    return {
      engine: this.name,
      label: this.label,
      ready: keyInfo.ready,
      isCloud: true,
      audioOut: this.audioOut,
      hint: keyInfo.hint,
      voiceName: this.cfg.gemini.voiceName || DEFAULT_GEMINI_LIVE_VOICE,
      voices: [...GEMINI_LIVE_VOICES],
      speakingRate: this.cfg.gemini.speakingRate ?? DEFAULT_GEMINI_SPEAKING_RATE,
      speakingRates: [...GEMINI_SPEAKING_RATES],
    };
  }

  async open(ctx: VoiceEngineContext, emit: (ev: EngineEvent) => void): Promise<void> {
    this.ctx = ctx;
    this.emit = emit;
    this.dtxPaused = false;
    if (typeof ctx.echoGuardEnabled === "boolean") this.playout.gate.setEnabled(ctx.echoGuardEnabled);

    const wsUrl = this.cfg.gemini.wsUrl || DEFAULT_GEMINI_WS_URL;
    if (!isSafeGeminiWsUrl(wsUrl)) {
      throw new Error("voice.gemini.wsUrl must use wss:// (ws:// allowed only for loopback)");
    }
    const apiKey = await resolveGeminiApiKey(this.cfg);
    if (this.closed) throw new Error("Voice session closed");
    this.emit({ type: "state", state: "connecting", detail: "Connecting to Engine A" });

    const ws = this.wsFactory(wsUrl, { "x-goog-api-key": apiKey });
    this.ws = ws;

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
        this.playout.close(); // nothing may report `listening` after the call has ended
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

      ws.once("open", () => ws.send(JSON.stringify({ setup: this.setupPayload(ctx) })));
    });
  }

  private setupPayload(ctx: VoiceEngineContext): Record<string, unknown> {
    const { model, voiceName, speakingRate, vad = DEFAULT_GEMINI_VAD } = this.cfg.gemini;
    return {
      model: model.startsWith("models/") ? model : `models/${model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: voiceName || DEFAULT_GEMINI_LIVE_VOICE },
          },
        },
      },
      systemInstruction: { parts: [{ text: buildGeminiInstruction(ctx, speakingRate) }] },
      tools: [{ functionDeclarations: deskToolDeclarations() }],
      realtimeInputConfig: {
        automaticActivityDetection: {
          startOfSpeechSensitivity: vad.startSensitivity,
          endOfSpeechSensitivity: vad.endSensitivity,
          prefixPaddingMs: vad.prefixPaddingMs,
          silenceDurationMs: vad.silenceDurationMs,
        },
        activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    };
  }

  private handleMessage(data: Record<string, unknown>): void {
    if ("setupComplete" in data) {
      this.emit({ type: "state", state: "listening", detail: "Engine A live" });
      return;
    }
    const toolCall = data.toolCall as { functionCalls?: Array<Record<string, unknown>> } | undefined;
    if (toolCall && Array.isArray(toolCall.functionCalls)) {
      this.playout.continueTurn();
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
      this.playout.interrupted();
      this.emit({ type: "turn_end" });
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
          this.playout.audio(new Uint8Array(Buffer.from(inline.data, "base64")), sampleRate, (pcm16) =>
            this.sendToClient(pcm16, sampleRate)
          );
        } else if (!part.thought && typeof part.text === "string" && part.text.trim()) {
          this.emit({ type: "transcript", role: "assistant", text: part.text, final: false });
        }
      }
    }
    // Gemini may hold back `turnComplete` until it thinks playback has ended; the audio is complete before that.
    if (sc.turnComplete || sc.generationComplete) this.playout.complete();
    // Not at `generationComplete`: pieces of the transcript often arrive after it.
    if (sc.turnComplete) this.emit({ type: "turn_end" });
  }

  /** False when the session dropped the chunk (`notifyOutboundAudioDropped`, called while it is emitted). */
  private sendToClient(pcm16: Uint8Array, sampleRate: number): boolean {
    this.lastChunkDropped = false;
    this.emit({ type: "audio", pcm16, sampleRate });
    if (!this.lastChunkDropped) this.lastOutboundAudioAt = this.clock();
    return !this.lastChunkDropped;
  }

  notifyOutboundAudioDropped(): void {
    this.lastChunkDropped = true;
  }

  updateContext(patch: Partial<VoiceEngineContext>): void {
    if (this.ctx) this.ctx = { ...this.ctx, ...patch };
  }

  setEchoGuard(enabled: boolean): void {
    this.playout.gate.setEnabled(Boolean(enabled));
  }

  notifyPlayoutDrained(stamp?: Partial<TurnStamp>): void {
    this.playout.drained(stamp);
  }

  getStats(): VoiceEngineStats {
    return {
      ...this.playout.gate.stats(),
      echoGuardEnabled: this.playout.gate.isEnabled(),
      lastOutboundAudioAt: this.lastOutboundAudioAt,
    };
  }

  private upstream(): WebSocket | null {
    return !this.closed && this.ws?.readyState === WebSocket.OPEN ? this.ws : null;
  }

  /** Uses the modern realtimeInput.audio field (never deprecated mediaChunks). */
  private sendRealtimeAudio(ws: WebSocket, pcm16: Uint8Array, sampleRate: number): void {
    const data = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).toString("base64");
    ws.send(
      JSON.stringify({ realtimeInput: { audio: { mimeType: `audio/pcm;rate=${Math.round(sampleRate)}`, data } } })
    );
  }

  sendAudio(pcm16: Uint8Array, sampleRate = 16000): void {
    this.dtxPaused = false;
    const ws = this.upstream();
    if (!ws || pcm16.byteLength === 0) return;
    // While the reply is playing, Gemini hears silence of the same length instead of the speaker.
    this.sendRealtimeAudio(ws, this.playout.gate.process(pcm16, sampleRate).out, sampleRate);
  }

  onDtxStateChanged(
    paused: boolean,
    reason: VoiceDtxReason = "silence",
    sampleRate?: number
  ): { readonly synthesizedTailFrames: number; readonly synthesizedTailMs: number } {
    const none = { synthesizedTailFrames: 0, synthesizedTailMs: 0 };
    this.playout.gate.onDtxStateChanged(paused, reason);
    if (!paused) {
      this.dtxPaused = false;
      return none;
    }
    if (this.dtxPaused) return none;
    this.dtxPaused = true;
    const ws = this.upstream();
    if (!ws) return none;
    const rawRate = typeof sampleRate === "number" && Number.isFinite(sampleRate)
      ? Math.round(sampleRate)
      : this.cfg.sampleRateIn;
    const safeRate = Math.max(MIN_SAMPLE_RATE, Math.min(MAX_SAMPLE_RATE, rawRate));
    const tailMs = reason === "echo_guard" ? 200 : 300;
    this.sendRealtimeAudio(ws, new Uint8Array(Math.round((safeRate * tailMs) / 1000) * 2), safeRate);
    return { synthesizedTailFrames: Math.round(tailMs / 20), synthesizedTailMs: tailMs };
  }

  sendText(text: string): void {
    const clean = text.trim();
    const ws = this.upstream();
    if (!ws || !clean) return;
    ws.send(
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
    const ws = this.upstream();
    if (!ws) return;
    this.playout.continueTurn();
    ws.send(
      JSON.stringify({
        toolResponse: {
          functionResponses: [{ id: callId, name, response: result }],
        },
      })
    );
  }

  bargeIn(): void {
    // Keep Gemini automatic activity detection on: cancel local playback without invalid activityStart.
    this.playout.bargeIn();
    this.emit({ type: "barge_in_ack" });
    this.emit({ type: "state", state: "listening" });
  }

  endTurn(): void {
    this.upstream()?.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
  }

  close(): void {
    this.closed = true;
    this.playout.close();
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
