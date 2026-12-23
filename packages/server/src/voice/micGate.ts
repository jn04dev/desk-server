import type { VoiceDtxReason } from "@desk-v2/schema";

export type MicVerdict = "pass" | "echo_guard" | "rejected";

export type SpeakerCheckVerdict = "owner" | "other" | "undecided";

export interface SpeakerCheckOptions {
  readonly duringEcho?: boolean;
  readonly episodeSeq?: number;
}

export interface SpeakerVerifier {
  check(pcm16: Uint8Array, rate: number, nowMs: number, opts?: SpeakerCheckOptions): SpeakerCheckVerdict;
  reset(): void;
  transform?(pcm16: Uint8Array, rate: number, nowMs: number, verdict: SpeakerCheckVerdict): Uint8Array;
  allowOwnerInterrupt?(): boolean;
}

export interface MicGateStats {
  readonly echoGuardedFrames: number;
  readonly rejectedFrames: number;
  readonly tailClippedSpeechMs: number;
  readonly speakingEpisodes: number;
  readonly shortSpeakingEpisodes: number;
  readonly micGapsOver120Ms: number;
}

export interface MicGateOptions {
  readonly clock: () => number;
  readonly echoGuardTailMs: number;
  readonly bargeInBypassMs: number;
  readonly speakEndDebounceMs: number;
  readonly verifier?: SpeakerVerifier;
  readonly allowOwnerInterrupt?: boolean | (() => boolean);
}

export interface MicGate {
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  onSpeakingChanged(speaking: boolean): void;
  onPlayoutDrained(nowMs?: number): void;
  onDtxStateChanged(paused: boolean, reason?: VoiceDtxReason): void;
  bargeIn(): void;
  resetForSwitch(): void;
  stats(): MicGateStats;
  process(pcm16: Uint8Array, rate: number): { readonly out: Uint8Array; readonly verdict: MicVerdict };
}

export const TAIL_SPEECH_RMS_THRESHOLD = 450;
export const SHORT_SPEAKING_EPISODE_MS = 700;
export const MIC_GAP_THRESHOLD_MS = 120;

export function computePcm16Rms(pcm16: Uint8Array): number {
  const samples = pcm16.byteLength >> 1;
  if (samples === 0) return 0;
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const s = view.getInt16(i * 2, true);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
}

export function frameDurationMs(byteLength: number, rate: number): number {
  const samples = byteLength >> 1;
  if (samples <= 0 || !Number.isFinite(rate) || rate <= 0) return 0;
  return (samples / rate) * 1000;
}

/**
 * Pure inbound microphone gate for Engine C.
 * Zero I/O, zero timers: all interval math derives strictly from the injected monotonic clock.
 */
export function createMicGate(opts: MicGateOptions): MicGate {
  const clock = opts.clock;
  const echoGuardTailMs = Math.max(0, opts.echoGuardTailMs);
  const bargeInBypassMs = Math.max(0, opts.bargeInBypassMs);
  const speakEndDebounceMs = Math.max(0, opts.speakEndDebounceMs);
  const verifier = opts.verifier;

  let enabled = true;
  let speaking = false;
  let speakingEpisodeSeq = 0;
  let speakingStartedAt: number | null = null;
  let speakingEndedAt: number | null = null;
  let bargeInBypassUntil: number | null = null;
  let lastFrameAt: number | null = null;
  let dtxPaused = false;

  let echoGuardedFrames = 0;
  let rejectedFrames = 0;
  let tailClippedSpeechMsRaw = 0;
  let speakingEpisodes = 0;
  let shortSpeakingEpisodes = 0;
  let micGapsOver120Ms = 0;

  const isOwnerInterruptAllowed = (): boolean => {
    if (typeof opts.allowOwnerInterrupt === "function") {
      return opts.allowOwnerInterrupt();
    }
    if (opts.allowOwnerInterrupt === true) return true;
    return Boolean(verifier?.allowOwnerInterrupt?.());
  };

  return {
    setEnabled(next: boolean): void {
      const val = Boolean(next);
      if (enabled === val) return;
      enabled = val;
      lastFrameAt = null;
    },

    isEnabled(): boolean {
      return enabled;
    },

    onSpeakingChanged(nextSpeaking: boolean): void {
      const now = clock();
      if (nextSpeaking) {
        if (!speaking) {
          speaking = true;
          speakingEpisodeSeq++;
          speakingStartedAt = now;
          speakingEndedAt = null;
          if (enabled) {
            speakingEpisodes++;
          }
        }
        return;
      }
      if (speaking) {
        speaking = false;
        speakingEndedAt = now;
        if (enabled && speakingStartedAt !== null) {
          const audibleMs = now - speakingStartedAt - speakEndDebounceMs;
          if (audibleMs < SHORT_SPEAKING_EPISODE_MS) {
            shortSpeakingEpisodes++;
          }
        }
        speakingStartedAt = null;
      }
    },

    onPlayoutDrained(_nowMs?: number): void {
      if (!enabled) return;
      if (!speaking && speakingEndedAt !== null) {
        speakingEndedAt = null;
      }
    },

    onDtxStateChanged(paused: boolean, _reason?: VoiceDtxReason): void {
      const next = Boolean(paused);
      if (next) {
        dtxPaused = true;
        lastFrameAt = null;
      } else if (dtxPaused) {
        dtxPaused = false;
        lastFrameAt = null;
      }
    },

    bargeIn(): void {
      const now = clock();
      bargeInBypassUntil = now + bargeInBypassMs;
      speakingEndedAt = null;
      if (dtxPaused) {
        dtxPaused = false;
        lastFrameAt = null;
      }
    },

    resetForSwitch(): void {
      speaking = false;
      speakingStartedAt = null;
      speakingEndedAt = null;
      bargeInBypassUntil = null;
      lastFrameAt = null;
      dtxPaused = false;
      verifier?.reset();
    },

    stats(): MicGateStats {
      return {
        echoGuardedFrames,
        rejectedFrames,
        tailClippedSpeechMs: Math.round(tailClippedSpeechMsRaw),
        speakingEpisodes,
        shortSpeakingEpisodes,
        micGapsOver120Ms,
      };
    },

    process(pcm16: Uint8Array, rate: number): { readonly out: Uint8Array; readonly verdict: MicVerdict } {
      const now = clock();
      if (dtxPaused) {
        dtxPaused = false;
        lastFrameAt = null;
      }
      if (enabled) {
        if (lastFrameAt !== null && now - lastFrameAt > MIC_GAP_THRESHOLD_MS) {
          micGapsOver120Ms++;
        }
        lastFrameAt = now;

        const inBypass = bargeInBypassUntil !== null && now < bargeInBypassUntil;
        const inSpeaking = !inBypass && speaking;
        const inTail =
          !inBypass &&
          !speaking &&
          speakingEndedAt !== null &&
          now < speakingEndedAt + echoGuardTailMs;

        if (inSpeaking || inTail) {
          if (verifier && isOwnerInterruptAllowed()) {
            const sv = verifier.check(pcm16, rate, now, {
              duringEcho: true,
              episodeSeq: speakingEpisodeSeq,
            });
            if (sv === "owner") {
              speakingEndedAt = null;
              const out = verifier.transform ? verifier.transform(pcm16, rate, now, sv) : pcm16;
              return { out, verdict: "pass" };
            }
          }
          echoGuardedFrames++;
          if (inTail && computePcm16Rms(pcm16) >= TAIL_SPEECH_RMS_THRESHOLD) {
            tailClippedSpeechMsRaw += frameDurationMs(pcm16.byteLength, rate);
          }
          return { out: new Uint8Array(pcm16.byteLength), verdict: "echo_guard" };
        }
      }

      if (verifier) {
        const sv = verifier.check(pcm16, rate, now);
        if (sv === "other") {
          rejectedFrames++;
          return { out: new Uint8Array(pcm16.byteLength), verdict: "rejected" };
        }
        const out = verifier.transform ? verifier.transform(pcm16, rate, now, sv) : pcm16;
        return { out, verdict: "pass" };
      }

      return { out: pcm16, verdict: "pass" };
    },
  };
}
