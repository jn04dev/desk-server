import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { LocalLockMode } from "@desk-v2/schema";
import { compilePrivatePathPatterns, refuseControlChars } from "./privacy.js";

export const DEFAULT_LOCAL_LOCK_MODE: LocalLockMode = "off";

export interface ParsedSecurityConfig {
  readonly requireHardwareKeys: boolean;
  readonly localLockMode?: LocalLockMode;
}

export interface ParsedPrivacyConfig {
  readonly shareableRoots: ReadonlyArray<string>;
  readonly previewRoots: ReadonlyArray<string>;
  readonly privatePathPatterns: ReadonlyArray<string>;
  readonly shareableAthenaHome?: boolean;
}

function expandHome(raw: string, home: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return path.join(home, trimmed.slice(2));
  return trimmed;
}

function readStringArray(raw: unknown, home: string, expandPaths: boolean): ReadonlyArray<string> {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || refuseControlChars(trimmed)) continue;
    out.push(expandPaths ? path.resolve(expandHome(trimmed, home)) : trimmed);
  }
  return out;
}

export function resolveSecurityAndPrivacyConfig(opts: {
  readonly rawJson: Record<string, unknown>;
  readonly home: string;
  readonly securityOverride?: ParsedSecurityConfig;
  readonly privacyOverride?: ParsedPrivacyConfig;
}):
  | { readonly ok: true; readonly security: ParsedSecurityConfig; readonly privacy: ParsedPrivacyConfig }
  | { readonly ok: false; readonly key: string; readonly message: string } {
  const { rawJson, home, securityOverride, privacyOverride } = opts;

  const sRaw =
    rawJson.security && typeof rawJson.security === "object" && !Array.isArray(rawJson.security)
      ? (rawJson.security as Record<string, unknown>)
      : {};
  const envReqHw = (process.env.DESK_REQUIRE_HARDWARE_KEYS ?? "").trim().toLowerCase();
  const envLockMode = (process.env.DESK_LOCAL_LOCK_MODE ?? "").trim();
  const persistedLockMode = sRaw.localLockMode ?? sRaw.local_lock_mode;
  // Persisted config.json selection takes precedence over DESK_LOCAL_LOCK_MODE so a user
  // tightening Face ID lock via PATCH /api/settings/security is never silently undone on restart.
  const rawLockMode = persistedLockMode !== undefined ? persistedLockMode : (envLockMode || undefined);
  if (rawLockMode !== undefined && !isValidLocalLockMode(rawLockMode)) {
    return {
      ok: false,
      key: "security.localLockMode",
      message: "security.localLockMode must be off, timeout_15m, or background",
    };
  }
  const overrideLockMode = securityOverride?.localLockMode;
  if (overrideLockMode !== undefined && !isValidLocalLockMode(overrideLockMode)) {
    return {
      ok: false,
      key: "security.localLockMode",
      message: "security.localLockMode must be off, timeout_15m, or background",
    };
  }
  const security: ParsedSecurityConfig = securityOverride
    ? {
        ...securityOverride,
        localLockMode: overrideLockMode ?? rawLockMode ?? DEFAULT_LOCAL_LOCK_MODE,
      }
    : {
        requireHardwareKeys:
          envReqHw === "1" ||
          envReqHw === "true" ||
          sRaw.requireHardwareKeys === true ||
          sRaw.require_hardware_keys === true,
        localLockMode: rawLockMode ?? DEFAULT_LOCAL_LOCK_MODE,
      };

  const pRaw =
    rawJson.privacy && typeof rawJson.privacy === "object" && !Array.isArray(rawJson.privacy)
      ? (rawJson.privacy as Record<string, unknown>)
      : {};
  const envShareable = (process.env.DESK_SHAREABLE_ROOTS ?? "")
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  const envPreview = (process.env.DESK_PREVIEW_ROOTS ?? "")
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  const envAthenaHome = (process.env.DESK_SHAREABLE_ATHENA_HOME ?? "").trim().toLowerCase();
  const rawAthenaHome = pRaw.shareableAthenaHome ?? pRaw.shareable_athena_home;
  if (rawAthenaHome !== undefined && typeof rawAthenaHome !== "boolean") {
    return {
      ok: false,
      key: "privacy.shareableAthenaHome",
      message: "privacy.shareableAthenaHome must be a boolean",
    };
  }
  const shareableAthenaHome =
    rawAthenaHome !== undefined
      ? rawAthenaHome
      : envAthenaHome === "0" || envAthenaHome === "false"
      ? false
      : envAthenaHome === "1" || envAthenaHome === "true"
      ? true
      : true;

  const privacy: ParsedPrivacyConfig = privacyOverride
    ? {
        ...privacyOverride,
        shareableAthenaHome: privacyOverride.shareableAthenaHome ?? shareableAthenaHome,
      }
    : {
        shareableRoots:
          envShareable.length > 0
            ? envShareable.map((r) => path.resolve(expandHome(r, home)))
            : readStringArray(pRaw.shareableRoots ?? pRaw.shareable_roots ?? rawJson.shareableRoots, home, true),
        previewRoots:
          envPreview.length > 0
            ? envPreview.map((r) => path.resolve(expandHome(r, home)))
            : readStringArray(pRaw.previewRoots ?? pRaw.preview_roots ?? rawJson.previewRoots, home, true),
        privatePathPatterns: readStringArray(pRaw.privatePathPatterns ?? pRaw.private_path_patterns, home, false),
        shareableAthenaHome,
      };

  const compiled = compilePrivatePathPatterns(privacy.privatePathPatterns);
  if (!compiled.ok) {
    return {
      ok: false,
      key: "privacy.privatePathPatterns",
      message: `${compiled.reason} (${compiled.pattern})`,
    };
  }

  return { ok: true, security, privacy };
}

export const LOCK_MODE_STRICTNESS_RANK: Readonly<Record<LocalLockMode, number>> = {
  off: 0,
  timeout_15m: 1,
  background: 2,
};

export function isValidLocalLockMode(value: unknown): value is LocalLockMode {
  return value === "off" || value === "timeout_15m" || value === "background";
}

export function isLockModeWeakening(current: LocalLockMode, next: LocalLockMode): boolean {
  return LOCK_MODE_STRICTNESS_RANK[next] < LOCK_MODE_STRICTNESS_RANK[current];
}

export interface LocalLockModeChangeEvent {
  readonly previous: LocalLockMode;
  readonly current: LocalLockMode;
  readonly revision: number;
}

export interface SecuritySettingsController {
  readonly getLocalLockMode: () => LocalLockMode;
  readonly getRevision: () => number;
  readonly updateLocalLockMode: (next: LocalLockMode) => {
    readonly previous: LocalLockMode;
    readonly current: LocalLockMode;
    readonly revision: number;
    readonly changed: boolean;
  };
  readonly onModeChanged: (listener: (ev: LocalLockModeChangeEvent) => void) => () => void;
}

/**
 * Atomically updates `security.localLockMode` in `<stateDir>/config.json` (mode 0600,
 * O_NOFOLLOW read/write + fsync + rename) without clobbering unrelated fields.
 * Refuses symlinked or malformed config files instead of overwriting them.
 */
export function persistLocalLockMode(stateDir: string, mode: LocalLockMode): void {
  if (!isValidLocalLockMode(mode)) {
    throw new Error(`Invalid localLockMode: ${String(mode)}`);
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const configPath = path.join(stateDir, "config.json");

  let root: Record<string, unknown> = {};
  const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let readFd: number | null = null;
  try {
    readFd = fs.openSync(configPath, readFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      throw new Error(`Cannot safely read config.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (readFd !== null) {
    try {
      const st = fs.fstatSync(readFd);
      if (!st.isFile()) {
        throw new Error("config.json must be a regular file");
      }
      if (st.size > 1024 * 1024) {
        throw new Error("config.json exceeds 1 MiB limit");
      }
      const rawText = fs.readFileSync(readFd, "utf8");
      if (rawText.trim().length > 0) {
        const parsed = JSON.parse(rawText) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("config.json root must be a JSON object");
        }
        root = { ...(parsed as Record<string, unknown>) };
      }
    } finally {
      fs.closeSync(readFd);
    }
  }

  let existingSecurity: Record<string, unknown> = {};
  if (root.security !== undefined) {
    if (!root.security || typeof root.security !== "object" || Array.isArray(root.security)) {
      throw new Error("config.json security block must be a JSON object");
    }
    existingSecurity = { ...(root.security as Record<string, unknown>) };
  }
  delete existingSecurity.local_lock_mode;
  const nextRoot: Record<string, unknown> = {
    ...root,
    security: {
      ...existingSecurity,
      localLockMode: mode,
    },
  };
  const serialized = `${JSON.stringify(nextRoot, null, 2)}\n`;

  const tmpPath = path.join(
    stateDir,
    `.config.json.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  const writeFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let writeFd: number | null = null;
  try {
    writeFd = fs.openSync(tmpPath, writeFlags, 0o600);
    fs.writeFileSync(writeFd, serialized, "utf8");
    fs.fsyncSync(writeFd);
    fs.closeSync(writeFd);
    writeFd = null;
    fs.chmodSync(tmpPath, 0o600);
    // Re-check destination is not a symlink right before rename
    try {
      const dstStat = fs.lstatSync(configPath);
      if (dstStat.isSymbolicLink() || !dstStat.isFile()) {
        throw new Error("config.json destination must be a regular non-symlink file");
      }
    } catch (dstErr) {
      if ((dstErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw dstErr;
      }
    }
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    if (writeFd !== null) {
      try {
        fs.closeSync(writeFd);
      } catch {
        // ignore close failure
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function createSecuritySettingsController(opts: {
  readonly initialMode?: LocalLockMode;
  readonly persist?: (mode: LocalLockMode) => void;
}): SecuritySettingsController {
  let currentMode: LocalLockMode = isValidLocalLockMode(opts.initialMode)
    ? opts.initialMode
    : DEFAULT_LOCAL_LOCK_MODE;
  // Epoch-ms monotonic revision survives server restarts without resetting to 1 and freezing open tabs.
  let revision = Date.now();
  const listeners = new Set<(ev: LocalLockModeChangeEvent) => void>();

  return {
    getLocalLockMode() {
      return currentMode;
    },

    getRevision() {
      return revision;
    },

    updateLocalLockMode(next) {
      if (!isValidLocalLockMode(next)) {
        throw new Error(`Invalid localLockMode: ${String(next)}`);
      }
      const previous = currentMode;
      if (previous === next) {
        return { previous, current: currentMode, revision, changed: false };
      }
      // Persist atomically BEFORE updating live state so disk and memory stay consistent on failure.
      opts.persist?.(next);
      currentMode = next;
      revision = Math.max(Date.now(), revision + 1);
      const ev: LocalLockModeChangeEvent = { previous, current: currentMode, revision };
      for (const fn of Array.from(listeners)) {
        try {
          fn(ev);
        } catch {
          // isolate subscriber failures so all listeners receive the update
        }
      }
      return { previous, current: currentMode, revision, changed: true };
    },

    onModeChanged(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
