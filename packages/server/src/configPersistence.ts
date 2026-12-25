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
  // The Face ID lock is retired: no app has an unlock screen, so a stored lock mode or
  // DESK_LOCAL_LOCK_MODE is ignored. Startup warns because such a server used to hide private Spaces.
  const retiredLockMode = sRaw.localLockMode ?? sRaw.local_lock_mode ?? process.env.DESK_LOCAL_LOCK_MODE?.trim();
  if (retiredLockMode === "timeout_15m" || retiredLockMode === "background") {
    console.warn(
      "[desk-server] The Face ID lock is retired. The configured localLockMode is ignored; paired devices can open private Spaces."
    );
  }
  const security: ParsedSecurityConfig = securityOverride
    ? {
        ...securityOverride,
        localLockMode: securityOverride.localLockMode ?? DEFAULT_LOCAL_LOCK_MODE,
      }
    : {
        requireHardwareKeys:
          envReqHw === "1" ||
          envReqHw === "true" ||
          sRaw.requireHardwareKeys === true ||
          sRaw.require_hardware_keys === true,
        localLockMode: DEFAULT_LOCAL_LOCK_MODE,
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

export interface SecuritySettingsController {
  readonly getLocalLockMode: () => LocalLockMode;
  readonly getRevision: () => number;
}

/**
 * Read-only security state sent to clients in `Snapshot.security`. Nothing at runtime can turn the
 * lock on. `initialMode` exists for code that must start a server with private Spaces sealed.
 */
export function createSecuritySettingsController(
  opts: { readonly initialMode?: LocalLockMode } = {}
): SecuritySettingsController {
  const mode = opts.initialMode ?? DEFAULT_LOCAL_LOCK_MODE;
  // Epoch-ms revision never goes backwards across restarts, so clients accept the newest state.
  const revision = Date.now();
  return {
    getLocalLockMode: () => mode,
    getRevision: () => revision,
  };
}
