import { spawn, type ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import type { NativeCliVoiceConfig } from "../config.js";
import { hideCredentials, sanitizeForDisplay } from "../privacy.js";
import { computePcm16Rms, frameDurationMs, TAIL_SPEECH_RMS_THRESHOLD } from "./micGate.js";
import type { NativeCliExecDeps } from "./nativeCliAudio.js";
import { resamplePcm16Mono } from "./nativeCliAudio.js";
import { AUDIO_BRIDGE_CRASHED_ERROR, AUDIO_BRIDGE_START_ERROR, AUDIO_BRIDGE_TIMEOUT_ERROR } from "./voiceErrors.js";

/** A start failure a person can read; the technical reason rides along as `cause` for the diagnostics log. */
function bridgeStartError(detail: string): Error {
  return new Error(AUDIO_BRIDGE_START_ERROR, { cause: detail });
}

const BRIDGE_READY_TIMEOUT_MS = 6_000;
const SPEAK_END_DEBOUNCE_MS = 650;
const MAX_STDIN_BACKPRESSURE_BYTES = 64 * 1024;
const SIGNAL_PEAK_THRESHOLD = 120;
/** `agy` cannot stop mid-reply on command, so an interrupted reply is dropped here for at most this long. */
const INTERRUPTED_REPLY_MAX_MS = 15_000;
/** Mic speech after Interrupt that counts as a new user turn (longer than the click of the tap itself). */
const NEW_TURN_SPEECH_MS = 120;
/** Once the user has spoken, sound after this much quiet is taken as the answer rather than the old reply. */
const NEW_ANSWER_GAP_MS = 300;

export interface NativeAudioBridgeHandle {
  readonly writePcm16: (pcm16: Uint8Array, sampleRate: number) => void;
  /** Drops the rest of the reply being spoken, until it goes quiet. No-op when nothing is being spoken. */
  readonly dropCurrentReply: () => void;
  readonly stopAsync: () => Promise<void>;
}

export interface NativeAudioBridgeDiagnostic {
  readonly event: "gain_restored";
  readonly phase: string;
  readonly device: string;
  readonly scope: string;
  readonly previousScalar: number | null;
  readonly previousMuted: boolean;
}

/**
 * Spawns and manages the native Swift CoreAudio duplex helper (`bin/desk-audio-bridge`):
 * - Waits for JSON `{"event":"ready"}` handshake on stderr.
 * - Parses structured `gain_restored` stderr diagnostics without disrupting streaming.
 * - Handles odd-byte stdout PCM16 alignment and digital-silence gating so quiet buses do not spam frames.
 * - Guards stdin writes against backpressure and tears down cleanly via stdin EOF -> SIGTERM -> SIGKILL.
 */
export function startNativeAudioBridge(opts: {
  readonly nativeCfg: NativeCliVoiceConfig;
  readonly sampleRateIn: number;
  readonly sampleRateOut: number;
  readonly spawnBridge?: NativeCliExecDeps["spawnBridge"];
  readonly speakEndDebounceMs?: number;
  readonly isClosed: () => boolean;
  /** While false, everything the bridge hears is dropped: no audio goes out and nobody is "speaking". */
  readonly isLive: () => boolean;
  readonly onSpeakingChanged: (speaking: boolean) => void;
  readonly onAudio: (pcm16: Uint8Array, sampleRate: number) => void;
  readonly onDiagnostic?: (diag: NativeAudioBridgeDiagnostic) => void;
  readonly onRuntimeError: (code: "native_bridge_error" | "native_bridge_crashed", message: string, detail: Record<string, unknown>) => void;
}): Promise<NativeAudioBridgeHandle> {
  const spawnFn =
    opts.spawnBridge ??
    ((file, args, spawnOpts) => spawn(file, [...args], { env: spawnOpts.env, stdio: spawnOpts.stdio }));
  const speakEndDebounceMs = opts.speakEndDebounceMs ?? SPEAK_END_DEBOUNCE_MS;

  return new Promise<NativeAudioBridgeHandle>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const k of ["HOME", "PATH", "TMPDIR", "USER"]) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    const args = [
      "duplex",
      "--in",
      opts.nativeCfg.speakerDevice,
      "--out",
      opts.nativeCfg.micDevice,
      "--in-rate",
      String(opts.sampleRateIn),
      "--out-rate",
      String(opts.sampleRateOut),
    ];

    let child: ChildProcess;
    try {
      child = spawnFn(opts.nativeCfg.bridgeBin, args, {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    let settled = false;
    let stopped = false;
    let stderrBuf = "";
    let stderrLineBuf = "";
    let oddByteCarry: Uint8Array | null = null;
    let isSpeaking = false;
    let speakTimer: ReturnType<typeof setTimeout> | null = null;
    let lastSignalAt = 0;
    let dropping: { readonly until: number; userSpeechMs: number } | null = null;

    const clearSpeakTimer = () => {
      if (speakTimer) {
        clearTimeout(speakTimer);
        speakTimer = null;
      }
      isSpeaking = false;
      dropping = null;
    };

    const stopAsync = async (): Promise<void> => {
      stopped = true;
      clearSpeakTimer();
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        await new Promise<void>((done) => {
          const killTimer = setTimeout(() => {
            try {
              if (child.exitCode === null) child.kill("SIGKILL");
            } catch {
              // ignore
            }
            done();
          }, 400);
          child.once("close", () => {
            clearTimeout(killTimer);
            done();
          });
        });
      }
    };

    const handle: NativeAudioBridgeHandle = {
      writePcm16(pcm16, sampleRate) {
        if (stopped || opts.isClosed() || pcm16.byteLength < 2) return;
        const stdin = child.stdin;
        if (!stdin || !stdin.writable || stdin.destroyed) return;
        if (stdin.writableLength > MAX_STDIN_BACKPRESSURE_BYTES) return;
        const aligned = pcm16.byteLength % 2 === 0 ? pcm16 : pcm16.subarray(0, pcm16.byteLength - 1);
        const ready =
          sampleRate === opts.sampleRateIn
            ? aligned
            : resamplePcm16Mono(aligned, sampleRate, opts.sampleRateIn);
        if (ready.byteLength < 2) return;
        if (dropping && computePcm16Rms(ready) >= TAIL_SPEECH_RMS_THRESHOLD) {
          dropping.userSpeechMs += frameDurationMs(ready.byteLength, opts.sampleRateIn);
        }
        try {
          stdin.write(Buffer.from(ready.buffer, ready.byteOffset, ready.byteLength));
        } catch {
          // ignore broken pipe; close listener handles teardown
        }
      },
      dropCurrentReply() {
        if (isSpeaking) dropping ??= { until: performance.now() + INTERRUPTED_REPLY_MAX_MS, userSpeechMs: 0 };
      },
      stopAsync,
    };

    const readyTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void stopAsync();
      reject(new Error(AUDIO_BRIDGE_TIMEOUT_ERROR));
    }, BRIDGE_READY_TIMEOUT_MS);

    child.stdin?.on("error", () => {
      // prevent unhandled EPIPE
    });

    const processStderrLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("{")) return;
      let parsed: Record<string, unknown>;
      try {
        const candidate: unknown = JSON.parse(line);
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return;
        parsed = candidate as Record<string, unknown>;
      } catch {
        return;
      }
      if (parsed.event === "ready" && !settled) {
        settled = true;
        clearTimeout(readyTimer);
        resolve(handle);
      } else if (parsed.event === "error" && !settled) {
        settled = true;
        clearTimeout(readyTimer);
        void stopAsync();
        const message = typeof parsed.message === "string" ? parsed.message : "Audio bridge error";
        reject(bridgeStartError(sanitizeForDisplay(hideCredentials(message))));
      } else if (parsed.event === "gain_restored" && !stopped && !opts.isClosed()) {
        const phase =
          typeof parsed.phase === "string" && parsed.phase.trim()
            ? sanitizeForDisplay(hideCredentials(parsed.phase.trim())).slice(0, 32)
            : "unknown";
        const device =
          typeof parsed.device === "string" && parsed.device.trim()
            ? sanitizeForDisplay(hideCredentials(parsed.device.trim())).slice(0, 80)
            : "BlackHole";
        const scope =
          typeof parsed.scope === "string" && parsed.scope.trim()
            ? sanitizeForDisplay(hideCredentials(parsed.scope.trim())).slice(0, 16)
            : "unknown";
        const previousScalar =
          typeof parsed.previousScalar === "number" && Number.isFinite(parsed.previousScalar)
            ? parsed.previousScalar
            : null;
        const previousMuted = parsed.previousMuted === true;
        try {
          opts.onDiagnostic?.({
            event: "gain_restored",
            phase,
            device,
            scope,
            previousScalar,
            previousMuted,
          });
        } catch {
          // never let diagnostic callback disrupt ready handshake or audio streaming
        }
      }
    };

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = String(chunk);
      stderrBuf = (stderrBuf + text).slice(-4096);
      stderrLineBuf += text;
      let nlIdx = stderrLineBuf.indexOf("\n");
      while (nlIdx !== -1) {
        const line = stderrLineBuf.slice(0, nlIdx);
        stderrLineBuf = stderrLineBuf.slice(nlIdx + 1);
        processStderrLine(line);
        nlIdx = stderrLineBuf.indexOf("\n");
      }
      if (stderrLineBuf.length > 4096) {
        stderrLineBuf = stderrLineBuf.slice(-4096);
      }
    });

    child.stderr?.on("end", () => {
      if (stderrLineBuf.trim()) {
        const tail = stderrLineBuf;
        stderrLineBuf = "";
        processStderrLine(tail);
      }
    });

    child.stdout?.on("data", (rawChunk: Buffer | string) => {
      if (stopped || opts.isClosed() || !Buffer.isBuffer(rawChunk) || rawChunk.byteLength === 0) return;
      let combined: Uint8Array;
      if (oddByteCarry) {
        const merged = new Uint8Array(oddByteCarry.byteLength + rawChunk.byteLength);
        merged.set(oddByteCarry, 0);
        merged.set(rawChunk, oddByteCarry.byteLength);
        oddByteCarry = null;
        combined = merged;
      } else {
        combined = new Uint8Array(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
      }
      if (combined.byteLength % 2 !== 0) {
        oddByteCarry = combined.slice(combined.byteLength - 1);
        combined = combined.subarray(0, combined.byteLength - 1);
      }
      if (combined.byteLength < 2 || !opts.isLive()) return;

      const view = new DataView(combined.buffer, combined.byteOffset, combined.byteLength);
      let peak = 0;
      const sampleCount = combined.byteLength >> 1;
      for (let i = 0; i < sampleCount; i++) {
        const v = Math.abs(view.getInt16(i * 2, true));
        if (v > peak) {
          peak = v;
          if (peak >= SIGNAL_PEAK_THRESHOLD) break;
        }
      }
      const hasSignal = peak >= SIGNAL_PEAK_THRESHOLD;
      if (!hasSignal && !isSpeaking) return;

      if (hasSignal) {
        const now = performance.now();
        if (dropping) {
          const answered = dropping.userSpeechMs >= NEW_TURN_SPEECH_MS && now - lastSignalAt >= NEW_ANSWER_GAP_MS;
          if (answered || now >= dropping.until) {
            // Heard again from here on, so report `speaking` again: it shuts the mic gate and shows in the app.
            dropping = null;
            isSpeaking = false;
          }
        }
        lastSignalAt = now;
        if (!isSpeaking) {
          isSpeaking = true;
          opts.onSpeakingChanged(true);
        }
        if (speakTimer) clearTimeout(speakTimer);
        speakTimer = setTimeout(() => {
          speakTimer = null;
          dropping = null;
          if (!stopped && !opts.isClosed() && isSpeaking) {
            isSpeaking = false;
            opts.onSpeakingChanged(false);
          }
        }, speakEndDebounceMs);
      }
      if (!dropping) opts.onAudio(combined, opts.sampleRateOut);
    });

    child.on("error", (err) => {
      const msg = sanitizeForDisplay(hideCredentials(err instanceof Error ? err.message : String(err)));
      if (!settled) {
        settled = true;
        clearTimeout(readyTimer);
        void stopAsync();
        reject(bridgeStartError(msg || "desk-audio-bridge failed to spawn"));
        return;
      }
      if (!stopped && !opts.isClosed()) {
        stopped = true;
        clearSpeakTimer();
        opts.onRuntimeError("native_bridge_error", AUDIO_BRIDGE_CRASHED_ERROR, { error: msg });
      }
    });

    child.on("close", (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(readyTimer);
        const detail = sanitizeForDisplay(hideCredentials(stderrBuf.trim())).slice(-180);
        reject(
          bridgeStartError(
            `desk-audio-bridge exited early (code=${code ?? "null"}, signal=${signal ?? "none"})${
              detail ? `: ${detail}` : ""
            }`
          )
        );
        return;
      }
      if (!stopped && !opts.isClosed()) {
        stopped = true;
        clearSpeakTimer();
        opts.onRuntimeError("native_bridge_crashed", AUDIO_BRIDGE_CRASHED_ERROR, {
          code,
          signal,
        });
      }
    });
  });
}
