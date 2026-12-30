import fs from "node:fs";
import path from "node:path";
import type { LocalLockMode } from "@desk-v2/schema";
import { compilePrivatePathPatterns, refuseControlChars } from "./privacy.js";

export const DEFAULT_LOCAL_LOCK_MODE: LocalLockMode = "off";

export interface ParsedSecurityConfig {
  readonly requireHardwareKeys: boolean;
  readonly localLockMode?: LocalLockMode;
  readonly requireBiometricForRemoteShell?: boolean;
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
  // The Face ID lock is retired: no app has an unlock screen, so a stored lock mode or
  // DESK_LOCAL_LOCK_MODE is ignored. Startup warns because such a server used to hide private Spaces.
  const retiredLockMode = sRaw.localLockMode ?? sRaw.local_lock_mode ?? process.env.DESK_LOCAL_LOCK_MODE?.trim();
  if (retiredLockMode === "timeout_15m" || retiredLockMode === "background") {
    console.warn(
      "[desk-server] The Face ID lock is retired. The configured localLockMode is ignored; paired devices can open private Spaces."
    );
  }
  const rawShellGate = sRaw.requireBiometricForRemoteShell ?? false;
  if (typeof rawShellGate !== "boolean") {
    // A misspelt value must not leave the gate open without a word.
    return {
      ok: false,
      key: "security.requireBiometricForRemoteShell",
      message: "security.requireBiometricForRemoteShell must be a boolean",
    };
  }
  const security: ParsedSecurityConfig = securityOverride
    ? {
        ...securityOverride,
        localLockMode: securityOverride.localLockMode ?? DEFAULT_LOCAL_LOCK_MODE,
        requireBiometricForRemoteShell: securityOverride.requireBiometricForRemoteShell ?? rawShellGate,
      }
    : {
        requireHardwareKeys:
          envReqHw === "1" ||
          envReqHw === "true" ||
          sRaw.requireHardwareKeys === true ||
          sRaw.require_hardware_keys === true,
        localLockMode: DEFAULT_LOCAL_LOCK_MODE,
        requireBiometricForRemoteShell: rawShellGate,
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

/**
 * Writes one key of the `security` block of `<stateDir>/config.json` and leaves everything else in the file
 * as it is. Throws, and changes nothing, when the file cannot be read, understood or written.
 */
export function saveRequireBiometricForRemoteShell(stateDir: string, value: boolean): void {
  let file = path.join(stateDir, "config.json");
  let config: Record<string, unknown> = {};
  let mode = 0o600;
  if (fs.existsSync(file)) {
    // The user may keep the real file elsewhere and link to it. Replace that one, not the link.
    file = fs.realpathSync(file);
    mode = fs.statSync(file).mode & 0o777;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("config.json is not a JSON object");
    config = parsed as Record<string, unknown>;
  } else {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  }
  const { security } = config;
  const block = security && typeof security === "object" && !Array.isArray(security) ? security : {};
  const next = { ...config, security: { ...block, requireBiometricForRemoteShell: value } };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export interface SecuritySettingsController {
  readonly getLocalLockMode: () => LocalLockMode;
  readonly getRequireBiometricForRemoteShell: () => boolean;
  /** Throws when it cannot be saved, and then changes nothing. */
  readonly setRequireBiometricForRemoteShell: (value: boolean) => void;
  readonly getRevision: () => number;
}

/**
 * The security state sent to clients. Nothing at runtime can turn the retired lock on: `initialMode` exists
 * for code that must start a server with private Spaces sealed. Without `save` a change lasts until the server
 * stops. Both listeners must get the same controller.
 */
export function createSecuritySettingsController(
  opts: {
    readonly initialMode?: LocalLockMode;
    readonly requireBiometricForRemoteShell?: boolean;
    readonly save?: (requireBiometricForRemoteShell: boolean) => void;
  } = {}
): SecuritySettingsController {
  const mode = opts.initialMode ?? DEFAULT_LOCAL_LOCK_MODE;
  let shellGate = opts.requireBiometricForRemoteShell ?? false;
  // Epoch-ms revision never goes backwards across restarts, so clients accept the newest state.
  let revision = Date.now();
  return {
    getLocalLockMode: () => mode,
    getRequireBiometricForRemoteShell: () => shellGate,
    setRequireBiometricForRemoteShell(value) {
      if (value === shellGate) return;
      opts.save?.(value);
      shellGate = value;
      revision = Math.max(Date.now(), revision + 1);
    },
    getRevision: () => revision,
  };
}
