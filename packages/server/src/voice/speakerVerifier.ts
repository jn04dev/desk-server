import type { NativeCliVoiceConfig } from "../config.js";
import type { SpeakerCheckOptions, SpeakerCheckVerdict, SpeakerVerifier } from "./micGate.js";
import { resamplePcm16Mono } from "./nativeCliAudio.js";
import {
  createSherpaSpeakerEmbeddingProvider,
  isVoicedPcm16Frame,
  trimSilencePcm16,
  type SpeakerEmbeddingProvider,
} from "./speakerModelLoader.js";
import type { VoiceDiagnosticsLogger } from "./voiceDiagnostics.js";
import {
  createVoiceprintStore,
  isVoiceprintCondition,
  type SpeakerGateMode,
  type VoiceprintCondition,
  type VoiceprintConditionSummary,
  type VoiceprintStoreApi,
} from "./voiceprintStore.js";

export const ENROLL_SAMPLE_RATE = 16000;
export const MAX_ENROLL_PCM_BYTES = 960_000; // 30s at 16 kHz mono PCM16
export const MIN_ENROLL_VOICED_SECONDS = 2.0;

const TARGET_RATE = 16000;
const COLD_SCORE_MIN_VOICED_SAMPLES = Math.round(TARGET_RATE * 0.9); // 0.9s voiced for Strict/Fast cold start
const SHADOW_SCORE_MIN_VOICED_SAMPLES = Math.round(TARGET_RATE * 1.5); // 1.5s sliding window
const SLIDING_WINDOW_SAMPLES = Math.round(TARGET_RATE * 1.5);
const RESCORE_STRIDE_SAMPLES = Math.round(TARGET_RATE * 0.5);
const DEFAULT_SILENCE_TTL_MS = 15_000;
const REJECTED_SILENCE_RESET_MS = 1_500;
const STRICT_MAX_DELAY_SECONDS = 1.2;

export interface SpeakerGateLastScore {
  readonly score: number;
  readonly matchedCondition: VoiceprintCondition | null;
  readonly verdict: SpeakerCheckVerdict;
  readonly at: string;
}

export interface SpeakerGateStatusPayload {
  readonly available: boolean;
  readonly modelReady: boolean;
  readonly mode: SpeakerGateMode;
  readonly allowOwnerInterrupt: boolean;
  readonly threshold: number;
  readonly conditions: ReadonlyArray<VoiceprintConditionSummary>;
  readonly lastScore: SpeakerGateLastScore | null;
}

export interface SpeakerEnrollResult {
  readonly ok: true;
  readonly condition: VoiceprintCondition;
  readonly clipCount: number;
  readonly voicedSeconds: number;
  readonly state: SpeakerGateStatusPayload;
}

export interface SpeakerGateController {
  readonly getStatus: () => SpeakerGateStatusPayload;
  readonly ensureModelReady: () => Promise<boolean>;
  readonly updateSettings: (patch: {
    readonly mode?: unknown;
    readonly allowOwnerInterrupt?: unknown;
    readonly threshold?: unknown;
  }) => { ok: true; state: SpeakerGateStatusPayload } | { ok: false; status: number; error: string };
  readonly enrollClip: (input: {
    readonly condition: unknown;
    readonly sampleRate: unknown;
    readonly pcm16: Uint8Array;
    readonly beforeCommit?: () => boolean;
  }) => Promise<SpeakerEnrollResult | { ok: false; status: number; error: string }>;
  readonly deleteCondition: (condition: VoiceprintCondition) => SpeakerGateStatusPayload;
  readonly deleteAll: () => SpeakerGateStatusPayload;
  readonly scoreClip: (
    pcm16: Uint8Array,
    sampleRate?: number
  ) => Promise<
    | { ok: true; score: number; matchedCondition: VoiceprintCondition; verdict: SpeakerCheckVerdict; voicedSeconds: number }
    | { ok: false; error: string }
  >;
  readonly createSessionVerifier: (opts?: {
    readonly sessionId?: string;
    readonly logger?: VoiceDiagnosticsLogger;
    readonly silenceTtlMs?: number;
  }) => SpeakerVerifier;
  readonly close: () => Promise<void>;
}

function pcm16ToFloat32Normalized(pcm16: Uint8Array): Float32Array {
  const count = pcm16.byteLength >> 1;
  const out = new Float32Array(count);
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

/**
 * Bounded circular delay queue for Strict mode cold start.
 * Stores raw PCM16 chunks capped to STRICT_MAX_DELAY_SECONDS at the active sample rate,
 * draining 1:1 with incoming frame size (skipping silent frames to catch up with zero silence padding).
 */
class BoundedDelayBuffer {
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;
  private sampleRate = TARGET_RATE;

  push(frame: Uint8Array, sampleRate: number): void {
    const safeRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : TARGET_RATE;
    if (this.totalBytes > 0 && safeRate !== this.sampleRate) {
      this.clear();
    }
    this.sampleRate = safeRate;
    const maxBytes = Math.max(frame.byteLength, Math.round(safeRate * STRICT_MAX_DELAY_SECONDS) * 2);
    const copy = new Uint8Array(frame.byteLength);
    copy.set(frame);
    this.chunks.push(copy);
    this.totalBytes += copy.byteLength;
    while (this.totalBytes > maxBytes && this.chunks.length > 0) {
      const dropped = this.chunks.shift()!;
      this.totalBytes -= dropped.byteLength;
      dropped.fill(0);
    }
  }

  popExact(targetBytes: number): Uint8Array {
    const out = new Uint8Array(targetBytes);
    let written = 0;
    while (written < targetBytes && this.chunks.length > 0) {
      const head = this.chunks[0]!;
      const needed = targetBytes - written;
      if (head.byteLength <= needed) {
        out.set(head, written);
        written += head.byteLength;
        this.totalBytes -= head.byteLength;
        head.fill(0);
        this.chunks.shift();
      } else {
        out.set(head.subarray(0, needed), written);
        const rest = head.slice(needed);
        head.fill(0);
        this.chunks[0] = rest;
        this.totalBytes -= needed;
        written += needed;
      }
    }
    return out;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  clear(): void {
    for (const c of this.chunks) c.fill(0);
    this.chunks = [];
    this.totalBytes = 0;
  }
}

export function createSpeakerGateController(opts: {
  readonly stateDir: string;
  readonly nativeCfg?: Pick<NativeCliVoiceConfig, "speakerModelPath" | "speakerModelSha256">;
  readonly store?: VoiceprintStoreApi;
  readonly embeddingProvider?: SpeakerEmbeddingProvider;
  readonly logger?: VoiceDiagnosticsLogger;
  readonly wallClock?: () => number;
  readonly autoWarmUp?: boolean;
}): SpeakerGateController {
  const store = opts.store ?? createVoiceprintStore({ stateDir: opts.stateDir });
  const provider =
    opts.embeddingProvider ??
    createSherpaSpeakerEmbeddingProvider({
      stateDir: opts.stateDir,
      nativeCfg: opts.nativeCfg,
      logger: opts.logger,
    });
  const wallClock = opts.wallClock ?? Date.now;
  let lastScore: SpeakerGateLastScore | null = null;

  if (opts.autoWarmUp === true && !opts.embeddingProvider) {
    // Only spawn the ONNX runtime worker eagerly if the gate is actively configured and enrolled;
    // otherwise just verify SHA-256 availability lazily with zero idle ONNX memory footprint.
    if (store.getSettings().mode !== "off" && store.hasEnrolledConditions()) {
      void provider.ensureReady().catch(() => {});
    } else if (provider.checkAvailability) {
      void provider.checkAvailability().catch(() => {});
    }
  }

  const getStatus = (): SpeakerGateStatusPayload => {
    const settings = store.getSettings();
    const readyNow = provider.isModelAvailable ? provider.isModelAvailable() : provider.isReady();
    return {
      available: true,
      modelReady: readyNow,
      mode: settings.mode,
      allowOwnerInterrupt: settings.allowOwnerInterrupt,
      threshold: settings.threshold,
      conditions: store.getConditionSummaries(),
      lastScore,
    };
  };

  return {
    getStatus,

    ensureModelReady: () => provider.ensureReady(),

    updateSettings(patch) {
      const res = store.updateSettings(patch);
      if (!res.ok) {
        return { ok: false, status: 400, error: res.error };
      }
      if (res.settings.mode !== "off" && store.hasEnrolledConditions() && !provider.isReady()) {
        void provider.ensureReady().catch(() => {});
      }
      return { ok: true, state: getStatus() };
    },

    async enrollClip(input) {
      try {
        if (!isVoiceprintCondition(input.condition)) {
          return {
            ok: false,
            status: 400,
            error: "condition must be one of: mac_close, mac_far, iphone, airpods, car",
          };
        }
        if (input.sampleRate !== ENROLL_SAMPLE_RATE) {
          return {
            ok: false,
            status: 400,
            error: `sampleRate must be ${ENROLL_SAMPLE_RATE}`,
          };
        }
        if (input.pcm16.byteLength > MAX_ENROLL_PCM_BYTES) {
          return {
            ok: false,
            status: 413,
            error: `Enrollment clip exceeds maximum length (${MAX_ENROLL_PCM_BYTES} bytes / 30s)`,
          };
        }
        if (input.pcm16.byteLength < 2 || input.pcm16.byteLength % 2 !== 0) {
          return { ok: false, status: 400, error: "pcm16 must be non-empty 16-bit aligned PCM" };
        }
        const trimmed = trimSilencePcm16(input.pcm16, ENROLL_SAMPLE_RATE);
        try {
          if (trimmed.voicedSeconds < MIN_ENROLL_VOICED_SECONDS) {
            return {
              ok: false,
              status: 400,
              error: `Need at least ${MIN_ENROLL_VOICED_SECONDS.toFixed(1)}s of voiced speech (detected ${trimmed.voicedSeconds.toFixed(2)}s). Speak clearly and retry.`,
            };
          }
          const modelOk = await provider.ensureReady();
          if (!modelOk) {
            return {
              ok: false,
              status: 503,
              error: provider.getDiagnostic() ?? "CAM++ speaker model is not ready on this server.",
            };
          }
          const embedding = await provider.computeEmbedding(trimmed.voicedSamples, ENROLL_SAMPLE_RATE);
          try {
            // Astra R2 HIGH #4: Re-verify credential immediately before committing after async extraction.
            if (input.beforeCommit && !input.beforeCommit()) {
              return { ok: false, status: 403, error: "Device credential is no longer active." };
            }
            const added = store.addClip(input.condition, embedding, new Date(wallClock()).toISOString());
            if (!added.ok) {
              return { ok: false, status: 400, error: added.error };
            }
            return {
              ok: true,
              condition: input.condition,
              clipCount: added.clipCount,
              voicedSeconds: Number(trimmed.voicedSeconds.toFixed(2)),
              state: getStatus(),
            };
          } finally {
            embedding.fill(0);
          }
        } finally {
          trimmed.voicedSamples.fill(0);
        }
      } finally {
        input.pcm16.fill(0);
      }
    },

    deleteCondition(condition) {
      store.clearCondition(condition);
      if (!store.hasEnrolledConditions()) {
        lastScore = null;
      }
      return getStatus();
    },

    deleteAll() {
      store.clearAll();
      lastScore = null;
      return getStatus();
    },

    async scoreClip(pcm16, sampleRate = ENROLL_SAMPLE_RATE) {
      const aligned = sampleRate === TARGET_RATE ? pcm16 : resamplePcm16Mono(pcm16, sampleRate, TARGET_RATE);
      const trimmed = trimSilencePcm16(aligned, TARGET_RATE);
      try {
        if (trimmed.voicedSamples.length < COLD_SCORE_MIN_VOICED_SAMPLES) {
          return { ok: false, error: "Clip has insufficient voiced speech (< 0.9s) to score." };
        }
        if (!store.hasEnrolledConditions()) {
          return { ok: false, error: "No enrolled voiceprints yet." };
        }
        const modelOk = await provider.ensureReady();
        if (!modelOk) {
          return { ok: false, error: provider.getDiagnostic() ?? "CAM++ speaker model is not ready." };
        }
        const emb = await provider.computeEmbedding(trimmed.voicedSamples, TARGET_RATE);
        const scored = store.scoreEmbedding(emb);
        if (!scored) {
          return { ok: false, error: "Could not score embedding against enrolled voiceprints." };
        }
        const threshold = store.getSettings().threshold;
        const verdict: SpeakerCheckVerdict = scored.score >= threshold ? "owner" : "other";
        return {
          ok: true,
          score: Number(scored.score.toFixed(4)),
          matchedCondition: scored.matchedCondition,
          verdict,
          voicedSeconds: Number(trimmed.voicedSeconds.toFixed(2)),
        };
      } finally {
        trimmed.voicedSamples.fill(0);
      }
    },

    createSessionVerifier(sessionOpts = {}): SpeakerVerifier {
      const silenceTtlMs = sessionOpts.silenceTtlMs ?? DEFAULT_SILENCE_TTL_MS;
      const logger = sessionOpts.logger ?? opts.logger;
      const sessionId = sessionOpts.sessionId ?? "";

      let state: "cold" | "trusted" | "rejected" = "cold";
      let consecutiveNonOwner = 0;
      let lastVoicedAt: number | null = null;
      let lastMode: SpeakerGateMode = store.getSettings().mode;
      let echoBlocked = false;
      let echoVerifiedOwner = false;
      let inEchoEpisode = false;
      let echoEpisodeId = 0;
      let activeEchoSeq: number | null = null;

      // Sliding voiced-speech ring buffer (max 1.5s at 16 kHz)
      const voicedRing = new Float32Array(SLIDING_WINDOW_SAMPLES);
      let voicedCount = 0;
      let voicedSinceLastScore = 0;

      // Dedicated echo-period ring buffer so assistant echo never pollutes voicedRing or revokes owner trust
      const echoRing = new Float32Array(SLIDING_WINDOW_SAMPLES);
      let echoCount = 0;
      let echoSinceLastScore = 0;

      // Non-blocking bounded async queue: max 1 in-flight + 1 latest pending snapshot
      let inFlight = false;
      let pendingSnapshot: {
        samples: Float32Array;
        mode: SpeakerGateMode;
        nowMs: number;
        fromEcho: boolean;
        episodeId: number;
      } | null = null;
      let generation = 0;

      const delayBuf = new BoundedDelayBuffer();

      const clearEchoEpisode = (): void => {
        echoEpisodeId++;
        echoRing.fill(0);
        echoCount = 0;
        echoSinceLastScore = 0;
        echoBlocked = false;
        echoVerifiedOwner = false;
        inEchoEpisode = false;
        activeEchoSeq = null;
      };

      const clearVoicedWindow = (): void => {
        voicedRing.fill(0);
        voicedCount = 0;
        voicedSinceLastScore = 0;
        clearEchoEpisode();
      };

      const appendToRing = (
        ring: Float32Array,
        curCount: number,
        samples: Float32Array
      ): number => {
        if (samples.length === 0) return curCount;
        if (samples.length >= SLIDING_WINDOW_SAMPLES) {
          ring.set(samples.subarray(samples.length - SLIDING_WINDOW_SAMPLES), 0);
          return SLIDING_WINDOW_SAMPLES;
        }
        if (curCount + samples.length <= SLIDING_WINDOW_SAMPLES) {
          ring.set(samples, curCount);
          return curCount + samples.length;
        }
        const overflow = curCount + samples.length - SLIDING_WINDOW_SAMPLES;
        ring.copyWithin(0, overflow, curCount);
        ring.set(samples, curCount - overflow);
        return SLIDING_WINDOW_SAMPLES;
      };

      const applyScore = (
        score: number,
        matchedCondition: VoiceprintCondition,
        modeAtDispatch: SpeakerGateMode,
        fromEcho: boolean,
        episodeId: number,
        gen: number
      ): void => {
        if (gen !== generation) return;
        const settings = store.getSettings();
        const isOwner = score >= settings.threshold;
        const verdict: SpeakerCheckVerdict = isOwner ? "owner" : "other";
        const roundedScore = Number(score.toFixed(4));
        lastScore = {
          score: roundedScore,
          matchedCondition,
          verdict,
          at: new Date(wallClock()).toISOString(),
        };

        if (modeAtDispatch === "shadow" || settings.mode === "shadow") {
          logger?.log({
            kind: "voice_speaker_gate_shadow",
            spaceKey: null,
            summary: `Speaker gate shadow score=${roundedScore} (${matchedCondition}, hypothetical=${verdict})`,
            payload: {
              sessionId,
              score: roundedScore,
              matchedCondition,
              threshold: settings.threshold,
              hypotheticalVerdict: verdict,
            },
          });
          return;
        }

        // Astra R3 HIGH #2: Discard stale echo-episode scores BEFORE mutating any trust state!
        if (fromEcho) {
          if (!inEchoEpisode || episodeId !== echoEpisodeId) {
            return;
          }
          if (isOwner) {
            state = "trusted";
            consecutiveNonOwner = 0;
            echoBlocked = false;
            echoVerifiedOwner = true;
          } else {
            echoBlocked = true;
            echoVerifiedOwner = false;
          }
          return;
        }

        if (isOwner) {
          state = "trusted";
          consecutiveNonOwner = 0;
          return;
        }

        // Non-owner score during normal listening
        if (state === "trusted") {
          consecutiveNonOwner++;
          if (consecutiveNonOwner >= 2) {
            state = settings.mode === "strict" ? "cold" : "rejected";
            consecutiveNonOwner = 0;
            delayBuf.clear();
          }
        } else {
          state = "rejected";
          consecutiveNonOwner = 0;
          delayBuf.clear();
        }
      };

      const drainScoringQueue = (): void => {
        if (inFlight || !pendingSnapshot) return;
        const job = pendingSnapshot;
        pendingSnapshot = null;
        inFlight = true;
        const gen = generation;
        void provider
          .computeEmbedding(job.samples, TARGET_RATE)
          .then((emb) => {
            const scored = store.scoreEmbedding(emb);
            if (scored) {
              applyScore(scored.score, scored.matchedCondition, job.mode, job.fromEcho, job.episodeId, gen);
            }
          })
          .catch(() => {
            // fail-open on transient worker error; never block live voice
          })
          .finally(() => {
            job.samples.fill(0);
            inFlight = false;
            if (pendingSnapshot) {
              drainScoringQueue();
            }
          });
      };

      const scheduleScore = (mode: SpeakerGateMode, nowMs: number, fromEcho: boolean): void => {
        const ring = fromEcho ? echoRing : voicedRing;
        const count = fromEcho ? echoCount : voicedCount;
        const snap = new Float32Array(count);
        snap.set(ring.subarray(0, count));
        if (pendingSnapshot) {
          pendingSnapshot.samples.fill(0);
        }
        pendingSnapshot = { samples: snap, mode, nowMs, fromEcho, episodeId: echoEpisodeId };
        if (fromEcho) echoSinceLastScore = 0;
        else voicedSinceLastScore = 0;
        drainScoringQueue();
      };

      const resetInternal = (): void => {
        generation++;
        state = "cold";
        consecutiveNonOwner = 0;
        lastVoicedAt = null;
        clearVoicedWindow();
        delayBuf.clear();
        if (pendingSnapshot) {
          pendingSnapshot.samples.fill(0);
          pendingSnapshot = null;
        }
      };

      return {
        allowOwnerInterrupt(): boolean {
          const settings = store.getSettings();
          return (
            settings.allowOwnerInterrupt &&
            (settings.mode === "fast" || settings.mode === "strict") &&
            provider.isReady() &&
            store.hasEnrolledConditions()
          );
        },

        reset(): void {
          resetInternal();
        },

        check(
          pcm16: Uint8Array,
          rate: number,
          nowMs: number,
          checkOpts?: SpeakerCheckOptions
        ): SpeakerCheckVerdict {
          const duringEcho = checkOpts?.duringEcho === true;
          const settings = store.getSettings();
          const mode = settings.mode;
          if (mode !== lastMode) {
            lastMode = mode;
            resetInternal();
          }

          if (mode === "off" || !store.hasEnrolledConditions()) {
            return "undecided";
          }
          if (!provider.isReady()) {
            void provider.ensureReady().catch(() => {});
            return "undecided";
          }

          const incomingSeq = checkOpts?.episodeSeq ?? null;
          if (duringEcho) {
            if (!inEchoEpisode || (incomingSeq !== null && incomingSeq !== activeEchoSeq)) {
              // Entering a new echo episode: clear stale delay buffer & require fresh echo-window verification
              clearEchoEpisode();
              inEchoEpisode = true;
              activeEchoSeq = incomingSeq;
              delayBuf.clear();
            }
          } else if (inEchoEpisode) {
            clearEchoEpisode();
          }

          // Check silence TTL transitions before processing frame
          if (!duringEcho && lastVoicedAt !== null) {
            const silentMs = nowMs - lastVoicedAt;
            if (state === "trusted" && silentMs >= silenceTtlMs) {
              state = "cold";
              consecutiveNonOwner = 0;
              clearVoicedWindow();
              delayBuf.clear();
            } else if (state === "rejected" && silentMs >= REJECTED_SILENCE_RESET_MS) {
              state = "cold";
              consecutiveNonOwner = 0;
              clearVoicedWindow();
              delayBuf.clear();
            }
          }

          const pcm16At16k = rate === TARGET_RATE ? pcm16 : resamplePcm16Mono(pcm16, rate, TARGET_RATE);
          const voiced = isVoicedPcm16Frame(pcm16At16k);
          if (voiced) {
            const f32 = pcm16ToFloat32Normalized(pcm16At16k);
            if (duringEcho) {
              echoCount = appendToRing(echoRing, echoCount, f32);
              echoSinceLastScore += f32.length;
            } else {
              lastVoicedAt = nowMs;
              voicedCount = appendToRing(voicedRing, voicedCount, f32);
              voicedSinceLastScore += f32.length;
            }
            f32.fill(0);
          }

          if (mode === "shadow") {
            if (!duringEcho && voicedCount >= SHADOW_SCORE_MIN_VOICED_SAMPLES && voicedSinceLastScore >= RESCORE_STRIDE_SAMPLES) {
              scheduleScore("shadow", nowMs, false);
            }
            return "undecided";
          }

          if (duringEcho) {
            if (echoCount >= COLD_SCORE_MIN_VOICED_SAMPLES && echoSinceLastScore >= RESCORE_STRIDE_SAMPLES) {
              scheduleScore(mode, nowMs, true);
            }
            if (echoBlocked) return "other";
            // Opus R2 HIGH fix: NEVER pass echo based on prior pre-speech trust; require fresh owner verification in this echo episode.
            return echoVerifiedOwner ? "owner" : "undecided";
          }

          // Fast or Strict scoring cadence
          const minWindow = state === "trusted" ? SLIDING_WINDOW_SAMPLES : COLD_SCORE_MIN_VOICED_SAMPLES;
          if (voicedCount >= minWindow && voicedSinceLastScore >= RESCORE_STRIDE_SAMPLES) {
            scheduleScore(mode, nowMs, false);
          }

          if (state === "trusted") return "owner";
          if (state === "rejected") return "other";
          return "undecided";
        },

        transform(
          pcm16: Uint8Array,
          rate: number,
          _nowMs: number,
          verdict: SpeakerCheckVerdict
        ): Uint8Array {
          const settings = store.getSettings();
          if (settings.mode !== "strict" || !store.hasEnrolledConditions()) {
            if (delayBuf.byteLength > 0) delayBuf.clear();
            return pcm16;
          }

          // Astra R3 HIGH #1: In Strict mode with enrolled voiceprints, never forward unverified audio while model is starting up.
          if (!provider.isReady()) {
            delayBuf.push(pcm16, rate);
            return new Uint8Array(pcm16.byteLength);
          }

          if (verdict === "other") {
            delayBuf.clear();
            return new Uint8Array(pcm16.byteLength);
          }

          if (state === "cold") {
            // Hold cold audio in bounded delay buffer; forward silence until verified as owner
            delayBuf.push(pcm16, rate);
            return new Uint8Array(pcm16.byteLength);
          }

          // state === "trusted": pace out any queued delay buffer at real-time cadence
          if (delayBuf.byteLength > 0) {
            const pcm16At16k = rate === TARGET_RATE ? pcm16 : resamplePcm16Mono(pcm16, rate, TARGET_RATE);
            const voiced = isVoicedPcm16Frame(pcm16At16k);
            // Drop incoming silent frames while backlog exists so live delay smoothly catches up to 0ms
            if (voiced) {
              delayBuf.push(pcm16, rate);
            }
            return delayBuf.popExact(pcm16.byteLength);
          }

          return pcm16;
        },
      };
    },

    close: () => provider.close(),
  };
}
