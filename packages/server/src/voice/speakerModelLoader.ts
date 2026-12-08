import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { DEFAULT_SPEAKER_MODEL_REL_PATH, type NativeCliVoiceConfig } from "../config.js";
import type { VoiceDiagnosticsLogger } from "./voiceDiagnostics.js";

/**
 * Verified SHA-256 of the re-uploaded (2026-11-19 fixed) 3D-Speaker CAM++ ONNX model
 * shipped locally by Escuchito:
 * 3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx
 */
export const TRUSTED_CAMPLUS_ZH_EN_SHA256 =
  "53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b";

export const TRUSTED_SPEAKER_MODEL_SHA256S: ReadonlySet<string> = new Set([
  TRUSTED_CAMPLUS_ZH_EN_SHA256,
]);

const MAX_MODEL_FILE_BYTES = 200 * 1024 * 1024;
const WORKER_CALL_TIMEOUT_MS = 10_000;
const DEFAULT_INIT_FAILURE_COOLDOWN_MS = 60_000;
const VAD_FRAME_MS = 20;
const VAD_RMS_THRESHOLD = 320;
const VAD_MIN_ZCR = 0.005;
const VAD_MAX_ZCR = 0.48;
const VAD_HANGOVER_FRAMES = 6; // 120 ms padding around active speech

export interface SpeakerEmbeddingProvider {
  readonly isReady: () => boolean;
  readonly isModelAvailable?: () => boolean;
  readonly getDiagnostic: () => string | null;
  readonly checkAvailability?: () => Promise<boolean>;
  readonly ensureReady: () => Promise<boolean>;
  readonly computeEmbedding: (samples: Float32Array, sampleRate: number) => Promise<Float32Array>;
  readonly close: () => Promise<void>;
}

export interface TrimmedVoicedAudio {
  readonly voicedSamples: Float32Array;
  readonly voicedSeconds: number;
  readonly activeFrameCount: number;
}

/**
 * Pure-TypeScript lightweight RMS + zero-crossing speech activity trimmer.
 * Keeps voiced speech plus 120 ms hangover padding, normalizes PCM16 to Float32 [-1, 1],
 * and requires zero external VAD model downloads.
 */
export function trimSilencePcm16(pcm16: Uint8Array, sampleRate = 16000): TrimmedVoicedAudio {
  const totalSamples = pcm16.byteLength >> 1;
  if (totalSamples === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return { voicedSamples: new Float32Array(0), voicedSeconds: 0, activeFrameCount: 0 };
  }
  const frameSamples = Math.max(1, Math.round((sampleRate * VAD_FRAME_MS) / 1000));
  const frameCount = Math.ceil(totalSamples / frameSamples);
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  const rawActive = new Uint8Array(frameCount);

  for (let f = 0; f < frameCount; f++) {
    const start = f * frameSamples;
    const end = Math.min(totalSamples, start + frameSamples);
    const len = end - start;
    if (len <= 0) continue;
    let sumSq = 0;
    let crossings = 0;
    let prevSign = 0;
    for (let i = start; i < end; i++) {
      const s = view.getInt16(i * 2, true);
      sumSq += s * s;
      const sign = s >= 0 ? 1 : -1;
      if (i > start && sign !== prevSign) crossings++;
      prevSign = sign;
    }
    const rms = Math.sqrt(sumSq / len);
    const zcr = len > 1 ? crossings / (len - 1) : 0;
    if (rms >= VAD_RMS_THRESHOLD && zcr >= VAD_MIN_ZCR && zcr <= VAD_MAX_ZCR) {
      rawActive[f] = 1;
    }
  }

  // Apply short symmetric hangover padding so word onsets and tails stay intact
  const keep = new Uint8Array(frameCount);
  let activeFrameCount = 0;
  for (let f = 0; f < frameCount; f++) {
    if (rawActive[f] === 1) {
      activeFrameCount++;
      const lo = Math.max(0, f - 2);
      const hi = Math.min(frameCount - 1, f + VAD_HANGOVER_FRAMES);
      for (let k = lo; k <= hi; k++) keep[k] = 1;
    }
  }

  let keptSamples = 0;
  for (let f = 0; f < frameCount; f++) {
    if (keep[f] !== 1) continue;
    const start = f * frameSamples;
    const end = Math.min(totalSamples, start + frameSamples);
    keptSamples += end - start;
  }

  if (keptSamples === 0) {
    return { voicedSamples: new Float32Array(0), voicedSeconds: 0, activeFrameCount: 0 };
  }

  const out = new Float32Array(keptSamples);
  let cursor = 0;
  for (let f = 0; f < frameCount; f++) {
    if (keep[f] !== 1) continue;
    const start = f * frameSamples;
    const end = Math.min(totalSamples, start + frameSamples);
    for (let i = start; i < end; i++) {
      out[cursor++] = view.getInt16(i * 2, true) / 32768;
    }
  }

  return {
    voicedSamples: out,
    voicedSeconds: activeFrameCount * (frameSamples / sampleRate),
    activeFrameCount,
  };
}

export function isVoicedPcm16Frame(pcm16: Uint8Array): boolean {
  const samples = pcm16.byteLength >> 1;
  if (samples === 0) return false;
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  let sumSq = 0;
  let crossings = 0;
  let prevSign = 0;
  for (let i = 0; i < samples; i++) {
    const s = view.getInt16(i * 2, true);
    sumSq += s * s;
    const sign = s >= 0 ? 1 : -1;
    if (i > 0 && sign !== prevSign) crossings++;
    prevSign = sign;
  }
  const rms = Math.sqrt(sumSq / samples);
  const zcr = samples > 1 ? crossings / (samples - 1) : 0;
  return rms >= VAD_RMS_THRESHOLD && zcr >= VAD_MIN_ZCR && zcr <= VAD_MAX_ZCR;
}

export function verifyModelFileSha256(
  filePath: string,
  allowedHashes: ReadonlySet<string>
): { ok: true; sha256: string } | { ok: false; reason: string } {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      reason:
        code === "ENOENT"
          ? `Speaker model not found at ${filePath}`
          : `Could not open speaker model (${code ?? "error"}): ${filePath}`,
    };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_MODEL_FILE_BYTES) {
      return { ok: false, reason: `Speaker model file is not a valid regular file (size=${st.size})` };
    }
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(256 * 1024);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (n <= 0) break;
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
      offset += n;
    }
    const digest = hash.digest("hex").toLowerCase();
    let matched = false;
    const digestBuf = Buffer.from(digest, "utf8");
    for (const allowed of allowedHashes) {
      const allowedBuf = Buffer.from(allowed.toLowerCase(), "utf8");
      if (allowedBuf.length === digestBuf.length && crypto.timingSafeEqual(digestBuf, allowedBuf)) {
        matched = true;
      }
    }
    if (!matched) {
      return {
        ok: false,
        reason: `Speaker model SHA-256 mismatch (got ${digest.slice(0, 16)}...); refusing unverified ONNX binary`,
      };
    }
    return { ok: true, sha256: digest };
  } catch (err) {
    return { ok: false, reason: `Failed verifying speaker model SHA-256: ${String(err)}` };
  } finally {
    fs.closeSync(fd);
  }
}

export async function verifyModelFileSha256Async(
  filePath: string,
  allowedHashes: ReadonlySet<string>
): Promise<{ ok: true; sha256: string } | { ok: false; reason: string }> {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      reason:
        code === "ENOENT"
          ? `Speaker model not found at ${filePath}`
          : `Could not open speaker model (${code ?? "error"}): ${filePath}`,
    };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0 || st.size > MAX_MODEL_FILE_BYTES) {
      return { ok: false, reason: `Speaker model file is not a valid regular file (size=${st.size})` };
    }
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(256 * 1024);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const digest = hash.digest("hex").toLowerCase();
    let matched = false;
    const digestBuf = Buffer.from(digest, "utf8");
    for (const allowed of allowedHashes) {
      const allowedBuf = Buffer.from(allowed.toLowerCase(), "utf8");
      if (allowedBuf.length === digestBuf.length && crypto.timingSafeEqual(digestBuf, allowedBuf)) {
        matched = true;
      }
    }
    if (!matched) {
      return {
        ok: false,
        reason: `Speaker model SHA-256 mismatch (got ${digest.slice(0, 16)}...); refusing unverified ONNX binary`,
      };
    }
    return { ok: true, sha256: digest };
  } catch (err) {
    return { ok: false, reason: `Failed verifying speaker model SHA-256: ${String(err)}` };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Single-pass async verify + private snapshot copy (eliminates TOCTOU between SHA-256 check and ONNX load).
 * Writes exact verified bytes into a mode-0600 file inside a mode-0700 private directory under stateDir;
 * unlinks the snapshot immediately if the digest does not match the allowlist.
 */
async function snapshotVerifiedModelFileAsync(
  srcPath: string,
  stateDir: string,
  allowedHashes: ReadonlySet<string>
): Promise<{ ok: true; snapshotPath: string; sha256: string } | { ok: false; reason: string }> {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let srcHandle: fs.promises.FileHandle;
  try {
    srcHandle = await fs.promises.open(srcPath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      reason:
        code === "ENOENT"
          ? `Speaker model not found at ${srcPath}`
          : `Could not open speaker model (${code ?? "error"}): ${srcPath}`,
    };
  }

  let snapPath: string | null = null;
  let dstHandle: fs.promises.FileHandle | null = null;
  try {
    const st = await srcHandle.stat();
    if (!st.isFile() || st.size <= 0 || st.size > MAX_MODEL_FILE_BYTES) {
      return { ok: false, reason: `Speaker model file is not a valid regular file (size=${st.size})` };
    }
    const snapDir = path.join(stateDir, ".verified-models");
    await fs.promises.mkdir(snapDir, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(snapDir, 0o700).catch(() => {});
    snapPath = path.join(snapDir, `campp-${process.pid}-${crypto.randomBytes(8).toString("hex")}.onnx`);
    dstHandle = await fs.promises.open(
      snapPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      0o600
    );

    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(256 * 1024);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await srcHandle.read(chunk, 0, chunk.length, offset);
      if (bytesRead <= 0) break;
      const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
      hash.update(slice);
      let written = 0;
      while (written < bytesRead) {
        const res = await dstHandle.write(slice, written, bytesRead - written, offset + written);
        if (res.bytesWritten <= 0) {
          throw new Error("Short write while snapshotting verified speaker model");
        }
        written += res.bytesWritten;
      }
      offset += bytesRead;
    }
    if (offset !== st.size) {
      throw new Error(`Incomplete speaker model copy (${offset} of ${st.size} bytes)`);
    }
    await dstHandle.sync();
    await dstHandle.close();
    dstHandle = null;

    const digest = hash.digest("hex").toLowerCase();
    let matched = false;
    const digestBuf = Buffer.from(digest, "utf8");
    for (const allowed of allowedHashes) {
      const allowedBuf = Buffer.from(allowed.toLowerCase(), "utf8");
      if (allowedBuf.length === digestBuf.length && crypto.timingSafeEqual(digestBuf, allowedBuf)) {
        matched = true;
      }
    }
    if (!matched) {
      await fs.promises.unlink(snapPath).catch(() => {});
      return {
        ok: false,
        reason: `Speaker model SHA-256 mismatch (got ${digest.slice(0, 16)}...); refusing unverified ONNX binary`,
      };
    }
    return { ok: true, snapshotPath: snapPath, sha256: digest };
  } catch (err) {
    if (dstHandle) await dstHandle.close().catch(() => {});
    if (snapPath) await fs.promises.unlink(snapPath).catch(() => {});
    return { ok: false, reason: `Failed verifying speaker model snapshot: ${String(err)}` };
  } finally {
    await srcHandle.close().catch(() => {});
  }
}

export function resolveCandidateModelPaths(
  stateDir: string,
  nativeCfg?: Pick<NativeCliVoiceConfig, "speakerModelPath">
): string[] {
  // Explicit null in config disables speaker model loading cleanly (opt-out).
  if (nativeCfg && nativeCfg.speakerModelPath === null) {
    return [];
  }
  const candidates: string[] = [];
  if (nativeCfg?.speakerModelPath) {
    candidates.push(nativeCfg.speakerModelPath);
  }
  const escuchitoDefault = path.join(os.homedir(), DEFAULT_SPEAKER_MODEL_REL_PATH);
  if (!candidates.includes(escuchitoDefault)) {
    candidates.push(escuchitoDefault);
  }
  const localFallback = path.join(
    stateDir,
    "models",
    "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
  );
  if (!candidates.includes(localFallback)) {
    candidates.push(localFallback);
  }
  return candidates;
}

const WORKER_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
let extractor = null;
try {
  const sherpa = require(workerData.sherpaPath);
  extractor = new sherpa.SpeakerEmbeddingExtractor({
    model: workerData.modelPath,
    numThreads: workerData.numThreads || 2,
    debug: 0,
    provider: "cpu",
  });
  parentPort.postMessage({ type: "ready", dim: extractor.dim });
} catch (err) {
  parentPort.postMessage({ type: "init_error", error: err && err.message ? err.message : String(err) });
}

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "extract") {
    const { id, samples, sampleRate } = msg;
    const f32 = samples instanceof Float32Array ? samples : new Float32Array(samples);
    try {
      if (!extractor) throw new Error("Speaker embedding extractor not initialized");
      const stream = extractor.createStream();
      stream.acceptWaveform({ sampleRate, samples: f32 });
      stream.inputFinished();
      if (!extractor.isReady(stream)) {
        throw new Error("Insufficient audio for speaker embedding");
      }
      const emb = extractor.compute(stream, false);
      const copy = new Float32Array(emb.length);
      copy.set(emb);
      parentPort.postMessage({ type: "result", id, embedding: copy }, [copy.buffer]);
    } catch (err) {
      parentPort.postMessage({ type: "error", id, error: err && err.message ? err.message : String(err) });
    } finally {
      f32.fill(0);
    }
  }
});
`;

/**
 * Lazy, fail-open sherpa-onnx-node CAM++ speaker embedding provider running off the main thread.
 * Verifies SHA-256 before loading; never throws during Desk Server boot if the model or native addon is absent.
 */
export function createSherpaSpeakerEmbeddingProvider(opts: {
  readonly stateDir: string;
  readonly nativeCfg?: Pick<NativeCliVoiceConfig, "speakerModelPath" | "speakerModelSha256">;
  readonly logger?: VoiceDiagnosticsLogger;
  readonly numThreads?: number;
  readonly failureCooldownMs?: number;
  readonly nowMs?: () => number;
}): SpeakerEmbeddingProvider {
  const failureCooldownMs = opts.failureCooldownMs ?? DEFAULT_INIT_FAILURE_COOLDOWN_MS;
  const nowMs = opts.nowMs ?? Date.now;
  let worker: Worker | null = null;
  let ready = false;
  let modelAvailable = false;
  let verifiedModelPath: string | null = null;
  let verifiedModelHash: string | null = null;
  let activeSnapshotPath: string | null = null;
  let diagnostic: string | null = null;
  let lastLoggedDiagnostic: string | null = null;
  let lastFailureAt: number | null = null;
  let initPromise: Promise<boolean> | null = null;
  let availPromise: Promise<boolean> | null = null;
  let closed = false;
  let nextReqId = 1;
  const pending = new Map<
    number,
    {
      resolve: (emb: Float32Array) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const rejectAllPending = (reason: string): void => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  };

  const allowedHashes = new Set<string>(TRUSTED_SPEAKER_MODEL_SHA256S);
  if (opts.nativeCfg?.speakerModelSha256) {
    allowedHashes.add(opts.nativeCfg.speakerModelSha256.toLowerCase());
  }

  const logDiag = (summary: string, payload?: Record<string, unknown>, level: "info" | "warn" = "warn") => {
    if (level === "warn" && lastLoggedDiagnostic === summary) return;
    lastLoggedDiagnostic = level === "warn" ? summary : null;
    opts.logger?.log({
      kind: "voice_speaker_model_status",
      spaceKey: null,
      summary,
      payload,
      level,
    });
  };

  const checkAvailabilityInternal = async (): Promise<boolean> => {
    if (closed) return false;
    if (ready && worker) {
      modelAvailable = true;
      return true;
    }
    const candidates = resolveCandidateModelPaths(opts.stateDir, opts.nativeCfg);
    if (candidates.length === 0) {
      modelAvailable = false;
      diagnostic = "Speaker model disabled by config (speakerModelPath: null)";
      return false;
    }
    let foundPath: string | null = null;
    let foundHash: string | null = null;
    let lastErr = "No CAM++ speaker model file found";

    for (const cand of candidates) {
      const check = await verifyModelFileSha256Async(cand, allowedHashes);
      if (check.ok) {
        foundPath = cand;
        foundHash = check.sha256;
        break;
      }
      lastErr = check.reason;
      if (!check.reason.includes("not found")) {
        break;
      }
    }

    if (!foundPath || !foundHash) {
      modelAvailable = false;
      verifiedModelPath = null;
      verifiedModelHash = null;
      diagnostic = lastErr;
      lastFailureAt = nowMs();
      logDiag(lastErr, { candidatesChecked: candidates.length }, "warn");
      return false;
    }

    try {
      const req = createRequire(import.meta.url);
      req.resolve("sherpa-onnx-node");
    } catch (err) {
      modelAvailable = false;
      diagnostic = `sherpa-onnx-node package unavailable: ${err instanceof Error ? err.message : String(err)}`;
      lastFailureAt = nowMs();
      logDiag(diagnostic, undefined, "warn");
      return false;
    }

    verifiedModelPath = foundPath;
    verifiedModelHash = foundHash;
    modelAvailable = true;
    diagnostic = null;
    return true;
  };

  const checkAvailability = (): Promise<boolean> => {
    if (closed) return Promise.resolve(false);
    if (ready && worker) return Promise.resolve(true);
    if (lastFailureAt !== null && nowMs() - lastFailureAt < failureCooldownMs) {
      return Promise.resolve(false);
    }
    if (!availPromise) {
      availPromise = checkAvailabilityInternal().finally(() => {
        availPromise = null;
      });
    }
    return availPromise;
  };

  const cleanupActiveSnapshot = async (): Promise<void> => {
    const p = activeSnapshotPath;
    activeSnapshotPath = null;
    if (p) {
      await fs.promises.unlink(p).catch(() => {});
    }
  };

  const init = async (): Promise<boolean> => {
    if (closed) return false;
    if (ready && worker) return true;

    const candidates = resolveCandidateModelPaths(opts.stateDir, opts.nativeCfg);
    if (candidates.length === 0) {
      ready = false;
      modelAvailable = false;
      diagnostic = "Speaker model disabled by config (speakerModelPath: null)";
      return false;
    }

    let sherpaPath: string;
    try {
      const req = createRequire(import.meta.url);
      sherpaPath = req.resolve("sherpa-onnx-node");
    } catch (err) {
      ready = false;
      modelAvailable = false;
      diagnostic = `sherpa-onnx-node package unavailable: ${err instanceof Error ? err.message : String(err)}`;
      lastFailureAt = nowMs();
      logDiag(diagnostic, undefined, "warn");
      return false;
    }

    await cleanupActiveSnapshot();
    let snapPath: string | null = null;
    let verifiedHash: string | null = null;
    let lastErr = "No CAM++ speaker model file found";

    for (const cand of candidates) {
      const snap = await snapshotVerifiedModelFileAsync(cand, opts.stateDir, allowedHashes);
      if (snap.ok) {
        snapPath = snap.snapshotPath;
        verifiedHash = snap.sha256;
        break;
      }
      lastErr = snap.reason;
      if (!snap.reason.includes("not found")) {
        break;
      }
    }

    if (!snapPath || !verifiedHash) {
      ready = false;
      modelAvailable = false;
      diagnostic = lastErr;
      lastFailureAt = nowMs();
      logDiag(lastErr, { candidatesChecked: candidates.length }, "warn");
      return false;
    }
    activeSnapshotPath = snapPath;
    const verifiedPath = snapPath;

    try {
      const started = await new Promise<{ w: Worker; dim: number }>((resolve, reject) => {
        const w = new Worker(WORKER_SCRIPT, {
          eval: true,
          workerData: {
            sherpaPath,
            modelPath: verifiedPath,
            numThreads: opts.numThreads ?? 2,
          },
        });
        let settled = false;
        const startupTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          void w.terminate();
          reject(new Error("Timed out loading CAM++ speaker embedding model"));
        }, WORKER_CALL_TIMEOUT_MS);
        startupTimer.unref?.();

        w.on("message", (msg: Record<string, unknown>) => {
          if (msg.type === "ready" && !settled) {
            settled = true;
            clearTimeout(startupTimer);
            resolve({ w, dim: Number(msg.dim ?? 0) });
            return;
          }
          if (msg.type === "init_error" && !settled) {
            settled = true;
            clearTimeout(startupTimer);
            void w.terminate();
            reject(new Error(String(msg.error ?? "Speaker model initialization failed")));
            return;
          }
          if (msg.type === "result" && typeof msg.id === "number") {
            const entry = pending.get(msg.id);
            if (!entry) return;
            pending.delete(msg.id);
            clearTimeout(entry.timer);
            const emb =
              msg.embedding instanceof Float32Array
                ? msg.embedding
                : new Float32Array(msg.embedding as ArrayLike<number>);
            entry.resolve(emb);
          } else if (msg.type === "error" && typeof msg.id === "number") {
            const entry = pending.get(msg.id);
            if (!entry) return;
            pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.reject(new Error(String(msg.error ?? "Speaker embedding extraction failed")));
          }
        });

        w.on("error", (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(startupTimer);
            reject(err);
            return;
          }
          ready = false;
          worker = null;
          lastFailureAt = nowMs();
          diagnostic = `Speaker embedding worker error: ${err.message}`;
          rejectAllPending(diagnostic);
        });

        w.on("exit", (code) => {
          if (!settled) {
            settled = true;
            clearTimeout(startupTimer);
            reject(new Error(`Speaker embedding worker exited during init (code=${code})`));
            return;
          }
          if (!closed) {
            ready = false;
            worker = null;
            lastFailureAt = nowMs();
            diagnostic = `Speaker embedding worker exited unexpectedly (code=${code})`;
            rejectAllPending(diagnostic);
          }
        });
      });

      if (closed) {
        await started.w.terminate();
        return false;
      }
      worker = started.w;
      ready = true;
      modelAvailable = true;
      diagnostic = null;
      lastFailureAt = null;
      // Worker has loaded the ONNX graph into memory; remove the temporary private snapshot now.
      await cleanupActiveSnapshot();
      logDiag(
        `Loaded verified CAM++ speaker model (dim=${started.dim})`,
        { sha256Prefix: verifiedHash.slice(0, 12), dim: started.dim },
        "info"
      );
      return true;
    } catch (err) {
      ready = false;
      await cleanupActiveSnapshot();
      diagnostic = err instanceof Error ? err.message : String(err);
      lastFailureAt = nowMs();
      logDiag(`Speaker model failed to load (failing open): ${diagnostic}`, undefined, "warn");
      return false;
    }
  };

  const ensureReady = (): Promise<boolean> => {
    if (closed) return Promise.resolve(false);
    if (ready && worker) return Promise.resolve(true);
    if (lastFailureAt !== null && nowMs() - lastFailureAt < failureCooldownMs) {
      return Promise.resolve(false);
    }
    if (!initPromise) {
      initPromise = init().finally(() => {
        initPromise = null;
      });
    }
    return initPromise;
  };

  return {
    isReady: () => ready && worker !== null && !closed,
    isModelAvailable: () => !closed && ((ready && worker !== null) || modelAvailable),
    getDiagnostic: () => diagnostic,
    checkAvailability,
    ensureReady,

    async computeEmbedding(samples: Float32Array, sampleRate: number): Promise<Float32Array> {
      const ok = await ensureReady();
      if (!ok || !worker) {
        throw new Error(diagnostic ?? "Speaker embedding model is not ready");
      }
      const id = nextReqId++;
      const copy = new Float32Array(samples.length);
      copy.set(samples);
      return new Promise<Float32Array>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Speaker embedding extraction timed out"));
        }, WORKER_CALL_TIMEOUT_MS);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        try {
          worker!.postMessage({ type: "extract", id, samples: copy, sampleRate }, [copy.buffer]);
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },

    async close(): Promise<void> {
      closed = true;
      ready = false;
      rejectAllPending("Speaker embedding provider closed");
      const w = worker;
      worker = null;
      if (w) {
        await w.terminate().catch(() => {});
      }
      await cleanupActiveSnapshot();
    },
  };
}
