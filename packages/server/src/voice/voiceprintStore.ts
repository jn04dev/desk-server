import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const VOICEPRINT_CONDITIONS = ["mac_close", "mac_far", "iphone", "airpods", "car"] as const;
export type VoiceprintCondition = (typeof VOICEPRINT_CONDITIONS)[number];

export const SPEAKER_GATE_MODES = ["off", "shadow", "fast", "strict"] as const;
export type SpeakerGateMode = (typeof SPEAKER_GATE_MODES)[number];

export const MAX_CLIPS_PER_CONDITION = 10;
export const DEFAULT_SPEAKER_THRESHOLD = 0.55;
export const MIN_SPEAKER_THRESHOLD = 0.2;
export const MAX_SPEAKER_THRESHOLD = 0.9;
const MAX_VOICEPRINT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_EMBEDDING_DIM = 4096;

export interface VoiceprintConditionSummary {
  readonly condition: VoiceprintCondition;
  readonly clipCount: number;
  readonly updatedAt: string;
}

export interface StoredConditionRecord {
  readonly condition: VoiceprintCondition;
  readonly clips: ReadonlyArray<ReadonlyArray<number>>;
  readonly centroid: ReadonlyArray<number>;
  readonly updatedAt: string;
}

export interface VoiceprintSettings {
  readonly mode: SpeakerGateMode;
  readonly allowOwnerInterrupt: boolean;
  readonly threshold: number;
}

export interface VoiceprintScoreResult {
  readonly score: number;
  readonly matchedCondition: VoiceprintCondition;
}

interface PersistedVoiceprintFile {
  readonly version: 1;
  readonly mode: SpeakerGateMode;
  readonly allowOwnerInterrupt: boolean;
  readonly threshold: number;
  readonly conditions: Partial<Record<VoiceprintCondition, StoredConditionRecord>>;
}

export function isVoiceprintCondition(value: unknown): value is VoiceprintCondition {
  return typeof value === "string" && (VOICEPRINT_CONDITIONS as readonly string[]).includes(value);
}

export function isSpeakerGateMode(value: unknown): value is SpeakerGateMode {
  return typeof value === "string" && (SPEAKER_GATE_MODES as readonly string[]).includes(value);
}

export function normalizeUnitVector(vec: ArrayLike<number>): number[] | null {
  const len = vec.length;
  if (len === 0 || len > MAX_EMBEDDING_DIM) return null;
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = vec[i]!;
    if (typeof v !== "number" || !Number.isFinite(v)) return null;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 1e-8) return null;
  const out = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    out[i] = vec[i]! / norm;
  }
  return out;
}

export function cosineSimilarityUnit(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return -1;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
  }
  if (!Number.isFinite(dot)) return -1;
  return Math.max(-1, Math.min(1, dot));
}

function computeCentroid(clips: ReadonlyArray<ReadonlyArray<number>>): number[] | null {
  if (clips.length === 0) return null;
  const dim = clips[0]!.length;
  const sum = new Float64Array(dim);
  for (const clip of clips) {
    if (clip.length !== dim) return null;
    for (let i = 0; i < dim; i++) {
      sum[i] = sum[i]! + clip[i]!;
    }
  }
  return normalizeUnitVector(sum);
}

function defaultFileState(): PersistedVoiceprintFile {
  return {
    version: 1,
    mode: "off",
    allowOwnerInterrupt: false,
    threshold: DEFAULT_SPEAKER_THRESHOLD,
    conditions: {},
  };
}

function sanitizePersisted(raw: unknown): PersistedVoiceprintFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultFileState();
  const obj = raw as Record<string, unknown>;
  const mode: SpeakerGateMode = isSpeakerGateMode(obj.mode) ? obj.mode : "off";
  const allowOwnerInterrupt = obj.allowOwnerInterrupt === true;
  const rawThreshold =
    typeof obj.threshold === "number" &&
    Number.isFinite(obj.threshold) &&
    obj.threshold >= MIN_SPEAKER_THRESHOLD &&
    obj.threshold <= MAX_SPEAKER_THRESHOLD
      ? obj.threshold
      : DEFAULT_SPEAKER_THRESHOLD;

  const conditions: Partial<Record<VoiceprintCondition, StoredConditionRecord>> = {};
  const rawConds =
    obj.conditions && typeof obj.conditions === "object" && !Array.isArray(obj.conditions)
      ? (obj.conditions as Record<string, unknown>)
      : {};
  let expectedDim: number | null = null;
  for (const cond of VOICEPRINT_CONDITIONS) {
    const entry = rawConds[cond];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (!Array.isArray(rec.clips) || rec.clips.length === 0) continue;
    const validClips: number[][] = [];
    for (const c of rec.clips.slice(-MAX_CLIPS_PER_CONDITION)) {
      if (!Array.isArray(c)) continue;
      const unit = normalizeUnitVector(c as number[]);
      if (!unit) continue;
      if (expectedDim === null) expectedDim = unit.length;
      if (unit.length !== expectedDim) continue;
      validClips.push(unit);
    }
    if (validClips.length === 0) continue;
    const centroid = computeCentroid(validClips);
    if (!centroid) continue;
    const updatedAt =
      typeof rec.updatedAt === "string" && rec.updatedAt.trim()
        ? rec.updatedAt.trim()
        : new Date(0).toISOString();
    conditions[cond] = {
      condition: cond,
      clips: validClips,
      centroid,
      updatedAt,
    };
  }

  const hasEnrolled = Object.keys(conditions).length > 0;
  const safeMode: SpeakerGateMode =
    !hasEnrolled && (mode === "fast" || mode === "strict") ? "off" : mode;
  return {
    version: 1,
    mode: safeMode,
    allowOwnerInterrupt,
    threshold: rawThreshold,
    conditions,
  };
}

function readVoiceprintFile(filePath: string): PersistedVoiceprintFile {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch {
    return defaultFileState();
  }
  try {
    const st = fs.fstatSync(fd);
    const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
    if (!st.isFile() || st.uid !== uid || st.size <= 0 || st.size > MAX_VOICEPRINT_FILE_BYTES) {
      return defaultFileState();
    }
    const buf = Buffer.alloc(st.size);
    const n = fs.readSync(fd, buf, 0, st.size, 0);
    const parsed: unknown = JSON.parse(buf.subarray(0, n).toString("utf8"));
    return sanitizePersisted(parsed);
  } catch {
    return defaultFileState();
  } finally {
    fs.closeSync(fd);
  }
}

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_TIMEOUT_MS = 2_000;

function isPidRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function sleepSyncMs(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

/**
 * Cross-process advisory lock around read-modify-write mutations on voiceprint.json
 * (O_CREAT | O_EXCL | O_NOFOLLOW lockfile with dead-PID stale lock recovery).
 */
function withVoiceprintLockSync<T>(filePath: string, fn: () => T): T {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(
        lockPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
        0o600
      );
      try {
        fs.writeSync(fd, `${process.pid} ${Date.now()}\n`, 0, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err;
      }
      // Check for stale lock from a dead process or expired timestamp
      try {
        const st = fs.lstatSync(lockPath);
        const raw = st.isFile() && st.size <= 128 ? fs.readFileSync(lockPath, "utf8").trim() : "";
        const pid = Number(raw.split(/\s+/)[0]);
        const ageMs = Date.now() - st.mtimeMs;
        if ((!isPidRunning(pid) && ageMs > 50) || ageMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock disappeared between checks; retry acquire
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out acquiring voiceprint store lock");
      }
      sleepSyncMs(15);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

function writeVoiceprintFileAtomic(filePath: string, state: PersistedVoiceprintFile): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.voiceprint-${crypto.randomBytes(6).toString("hex")}.tmp`);
  const payload = JSON.stringify(state, null, 2) + "\n";
  const fd = fs.openSync(
    tmp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
    0o600
  );
  try {
    fs.writeSync(fd, payload, 0, "utf8");
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

export interface VoiceprintStoreApi {
  readonly filePath: string;
  readonly getSettings: () => VoiceprintSettings;
  readonly getConditionSummaries: () => ReadonlyArray<VoiceprintConditionSummary>;
  readonly hasEnrolledConditions: () => boolean;
  readonly getEmbeddingDim: () => number | null;
  readonly updateSettings: (patch: {
    readonly mode?: unknown;
    readonly allowOwnerInterrupt?: unknown;
    readonly threshold?: unknown;
  }) => { ok: true; settings: VoiceprintSettings } | { ok: false; error: string };
  readonly addClip: (
    condition: VoiceprintCondition,
    rawVector: ArrayLike<number>,
    nowIso?: string
  ) => { ok: true; clipCount: number; updatedAt: string } | { ok: false; error: string };
  readonly clearCondition: (condition: VoiceprintCondition) => void;
  readonly clearAll: () => void;
  readonly scoreEmbedding: (rawVector: ArrayLike<number>) => VoiceprintScoreResult | null;
}

export function createVoiceprintStore(opts: {
  readonly stateDir: string;
  readonly fileName?: string;
}): VoiceprintStoreApi {
  const filePath = path.join(opts.stateDir, opts.fileName ?? "voiceprint.json");
  let state: PersistedVoiceprintFile = defaultFileState();
  let lastDiskSig = "";
  let lastStatCheckedAt = 0;

  const readDiskSig = (): string => {
    try {
      const st = fs.lstatSync(filePath);
      if (!st.isFile()) return "invalid";
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return "missing";
    }
  };

  const syncFromDisk = (force = false): void => {
    const now = Date.now();
    if (!force && now - lastStatCheckedAt < 1000) return;
    lastStatCheckedAt = now;
    const sig = readDiskSig();
    if (sig === lastDiskSig) return;
    state = sig === "missing" || sig === "invalid" ? defaultFileState() : readVoiceprintFile(filePath);
    lastDiskSig = sig;
  };

  syncFromDisk(true);

  const enrolledCount = (): number => Object.keys(state.conditions).length;

  const getExistingDim = (): number | null => {
    for (const cond of VOICEPRINT_CONDITIONS) {
      const rec = state.conditions[cond];
      if (rec && rec.centroid.length > 0) return rec.centroid.length;
    }
    return null;
  };

  const persist = (next: PersistedVoiceprintFile): void => {
    writeVoiceprintFileAtomic(filePath, next);
    state = next;
    lastDiskSig = readDiskSig();
    lastStatCheckedAt = Date.now();
  };

  return {
    filePath,

    getSettings() {
      syncFromDisk();
      return {
        mode: state.mode,
        allowOwnerInterrupt: state.allowOwnerInterrupt,
        threshold: state.threshold,
      };
    },

    getConditionSummaries() {
      syncFromDisk();
      const out: VoiceprintConditionSummary[] = [];
      for (const cond of VOICEPRINT_CONDITIONS) {
        const rec = state.conditions[cond];
        if (rec && rec.clips.length > 0) {
          out.push({
            condition: cond,
            clipCount: rec.clips.length,
            updatedAt: rec.updatedAt,
          });
        }
      }
      return out;
    },

    hasEnrolledConditions() {
      syncFromDisk();
      return enrolledCount() > 0;
    },

    getEmbeddingDim() {
      syncFromDisk();
      return getExistingDim();
    },

    updateSettings(patch) {
      return withVoiceprintLockSync(filePath, () => {
        syncFromDisk(true);
        let nextMode = state.mode;
        let nextInterrupt = state.allowOwnerInterrupt;
        let nextThreshold = state.threshold;

        if (patch.mode !== undefined) {
          if (!isSpeakerGateMode(patch.mode)) {
            return { ok: false as const, error: "mode must be one of: off, shadow, fast, strict" };
          }
          if ((patch.mode === "fast" || patch.mode === "strict") && enrolledCount() === 0) {
            return {
              ok: false as const,
              error: "Enroll at least one voice clip before enabling fast or strict mode.",
            };
          }
          nextMode = patch.mode;
        }

        if (patch.allowOwnerInterrupt !== undefined) {
          if (typeof patch.allowOwnerInterrupt !== "boolean") {
            return { ok: false as const, error: "allowOwnerInterrupt must be a boolean" };
          }
          nextInterrupt = patch.allowOwnerInterrupt;
        }

        if (patch.threshold !== undefined) {
          if (
            typeof patch.threshold !== "number" ||
            !Number.isFinite(patch.threshold) ||
            patch.threshold < MIN_SPEAKER_THRESHOLD ||
            patch.threshold > MAX_SPEAKER_THRESHOLD
          ) {
            return {
              ok: false as const,
              error: `threshold must be a number between ${MIN_SPEAKER_THRESHOLD} and ${MAX_SPEAKER_THRESHOLD}`,
            };
          }
          nextThreshold = Number(patch.threshold.toFixed(4));
        }

        const nextState: PersistedVoiceprintFile = {
          ...state,
          mode: nextMode,
          allowOwnerInterrupt: nextInterrupt,
          threshold: nextThreshold,
        };
        persist(nextState);
        return {
          ok: true as const,
          settings: {
            mode: nextState.mode,
            allowOwnerInterrupt: nextState.allowOwnerInterrupt,
            threshold: nextState.threshold,
          },
        };
      });
    },

    addClip(condition, rawVector, nowIso = new Date().toISOString()) {
      return withVoiceprintLockSync(filePath, () => {
        syncFromDisk(true);
        const unit = normalizeUnitVector(rawVector);
        if (!unit) {
          return { ok: false as const, error: "Invalid speaker embedding vector" };
        }
        const existingDim = getExistingDim();
        if (existingDim !== null && existingDim !== unit.length) {
          return {
            ok: false as const,
            error: `Embedding dimension mismatch (${unit.length} vs ${existingDim}); clear existing voiceprints before switching models.`,
          };
        }
        const prev = state.conditions[condition];
        const nextClips = [...(prev?.clips ?? []), unit].slice(-MAX_CLIPS_PER_CONDITION);
        const centroid = computeCentroid(nextClips);
        if (!centroid) {
          return { ok: false as const, error: "Could not compute voiceprint centroid" };
        }
        const nextConditions: Partial<Record<VoiceprintCondition, StoredConditionRecord>> = {
          ...state.conditions,
          [condition]: {
            condition,
            clips: nextClips,
            centroid,
            updatedAt: nowIso,
          },
        };
        persist({
          ...state,
          conditions: nextConditions,
        });
        return { ok: true as const, clipCount: nextClips.length, updatedAt: nowIso };
      });
    },

    clearCondition(condition) {
      withVoiceprintLockSync(filePath, () => {
        syncFromDisk(true);
        if (!state.conditions[condition]) return;
        const nextConditions: Partial<Record<VoiceprintCondition, StoredConditionRecord>> = {
          ...state.conditions,
        };
        delete nextConditions[condition];
        const remaining = Object.keys(nextConditions).length;
        persist({
          ...state,
          mode: remaining === 0 ? "off" : state.mode,
          conditions: nextConditions,
        });
      });
    },

    clearAll() {
      withVoiceprintLockSync(filePath, () => {
        syncFromDisk(true);
        persist({
          ...state,
          mode: "off",
          conditions: {},
        });
      });
    },

    scoreEmbedding(rawVector) {
      syncFromDisk();
      const unit = normalizeUnitVector(rawVector);
      if (!unit) return null;
      let bestScore = -Infinity;
      let bestCond: VoiceprintCondition | null = null;
      for (const cond of VOICEPRINT_CONDITIONS) {
        const rec = state.conditions[cond];
        if (!rec || rec.centroid.length !== unit.length) continue;
        const sim = cosineSimilarityUnit(unit, rec.centroid);
        if (sim > bestScore) {
          bestScore = sim;
          bestCond = cond;
        }
      }
      if (!bestCond || !Number.isFinite(bestScore)) return null;
      return { score: bestScore, matchedCondition: bestCond };
    },
  };
}
