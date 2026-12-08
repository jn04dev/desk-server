import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  LicensePoolAccountTelemetry,
  LicensePoolProviderKind,
  LicensePoolProviderTelemetry,
  LicensePoolTelemetry,
} from "@desk-v2/schema";

const DEFAULT_POLL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 8_000;
const CONFIG_MAX_BYTES = 64 * 1024;
const TOKEN_MAX_BYTES = 512;
const RESPONSE_MAX_BYTES = 512 * 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_CHAR_RE = /^[\x21-\x7e]{8,256}$/;
const PROVIDER_ORDER: ReadonlyArray<LicensePoolProviderKind> = ["anthropic", "openai", "google"];

const PROVIDER_DISPLAY_NAMES: Record<LicensePoolProviderKind, string> = {
  anthropic: "Claude",
  openai: "Codex",
  google: "Antigravity",
};

export const LICENSE_POOL_MODE_ROUTER_UNEXPOSED = "router_unexposed";

export function normalizeLicensePoolProvider(raw: unknown): LicensePoolProviderKind | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "anthropic") return "anthropic";
  if (norm === "openai") return "openai";
  if (norm === "google" || norm === "antigravity" || norm === "gemini") return "google";
  return null;
}

const PLAN_LABELS: Record<string, string> = {
  pro: "Pro",
  plus: "Plus",
  team: "Team",
  max: "Max",
  enterprise: "Enterprise",
  business: "Business",
  free: "Free",
};

const TOKEN_LEAK_RE = /\b(?:lpt_[A-Za-z0-9._~+/-]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,})/gi;
const EMAIL_RE = /([A-Za-z0-9._%+-]{1,64})@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export type LicensePoolFetch = (
  url: string,
  init: {
    readonly method: "GET";
    readonly headers: Record<string, string>;
    readonly redirect: "error";
    readonly signal: AbortSignal;
  }
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly arrayBuffer: () => Promise<ArrayBuffer>;
}>;

export interface LicensePoolAdapterApi {
  readonly start: () => void;
  readonly stop: () => void;
  readonly pollNow: () => Promise<LicensePoolTelemetry>;
  readonly getLicensePool: () => LicensePoolTelemetry;
}

class SafeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeConfigError";
  }
}

export function scrubSensitiveText(raw: string): string {
  return raw
    .replace(TOKEN_LEAK_RE, "[redacted]")
    .replace(EMAIL_RE, "$1")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeLicenseAccountId(rawId: unknown): string {
  if (typeof rawId !== "string") return "";
  const cleaned = scrubSensitiveText(rawId).trim();
  if (!cleaned) return "";
  if (cleaned.includes("@")) {
    const hash = crypto.createHash("sha256").update(cleaned).digest("hex").slice(0, 12);
    return `acct-${hash}`;
  }
  return cleaned.slice(0, 128);
}

/**
 * Derive a safe account label from an email address (strictly local-part before `@`)
 * or fallback to a short accountId prefix. Never exposes `@` or email domains.
 */
export function sanitizeLicenseAccountLabel(emailOrLabel: unknown, accountId: string): string {
  if (typeof emailOrLabel === "string") {
    const trimmed = emailOrLabel.trim();
    const atIdx = trimmed.indexOf("@");
    const localPart = (atIdx >= 0 ? trimmed.slice(0, atIdx) : trimmed)
      .replace(/[\x00-\x1f\x7f@]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (localPart.length > 0) {
      return localPart.slice(0, 40);
    }
  }
  const cleanId = accountId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8);
  return cleanId ? `acct-${cleanId}` : "account";
}

function sanitizeOptionalString(raw: unknown, maxLen = 120): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = scrubSensitiveText(raw);
  if (!cleaned) return null;
  return cleaned.slice(0, maxLen);
}

function normalizePlanLabel(raw: unknown): string | null {
  const cleaned = sanitizeOptionalString(raw, 64);
  if (!cleaned) return null;
  return PLAN_LABELS[cleaned.toLowerCase()] ?? cleaned;
}

function parsePct(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return Math.min(100, Math.round(raw));
}

function parseNonNegInt(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return Math.trunc(raw);
}

function parseIsoString(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return trimmed;
}

function parseCappedModels(raw: unknown): ReadonlyArray<string> {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = scrubSensitiveText(item).slice(0, 40);
    if (!cleaned || seen.has(cleaned.toLowerCase())) continue;
    seen.add(cleaned.toLowerCase());
    out.push(cleaned);
    if (out.length >= 16) break;
  }
  return out;
}

function assertPrivateDir(dirPath: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new SafeConfigError("License router not configured");
    }
    throw new SafeConfigError("License router directory unreadable");
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new SafeConfigError("License router directory must be a private regular directory");
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new SafeConfigError("License router directory must be owned by this user");
  }
  if ((st.mode & 0o077) !== 0) {
    throw new SafeConfigError("License router directory permissions must be 0700");
  }
}

/**
 * Open a private regular file with O_NOFOLLOW + O_NONBLOCK and verify ownership,
 * regular-file type, strict 0600/0400 permissions, and size cap before reading.
 */
export function readPrivateRegularFile(filePath: string, maxBytes: number, label: string): string {
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new SafeConfigError(`License router ${label} missing`);
    }
    if (code === "ELOOP") {
      throw new SafeConfigError(`License router ${label} must not be a symlink`);
    }
    throw new SafeConfigError(`License router ${label} unreadable`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new SafeConfigError(`License router ${label} must be a regular file`);
    }
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new SafeConfigError(`License router ${label} must be owned by this user`);
    }
    if ((st.mode & 0o177) !== 0) {
      throw new SafeConfigError(`License router ${label} permissions must be 0600`);
    }
    if (st.size > maxBytes) {
      throw new SafeConfigError(`License router ${label} exceeds size cap`);
    }
    const buf = Buffer.alloc(Math.min(st.size + 1, maxBytes + 1));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > maxBytes) {
      throw new SafeConfigError(`License router ${label} exceeds size cap`);
    }
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function deriveDeterministicDeviceUuid(seed: string): string {
  const digest = crypto.createHash("sha256").update(seed).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function resolveLicenseDeviceId(
  routerDir: string,
  homeDir: string,
  hostname = os.hostname()
): string {
  const devicePath = path.join(routerDir, "device.json");
  let exists = false;
  try {
    fs.lstatSync(devicePath);
    exists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new SafeConfigError("License router device.json unreadable");
    }
  }
  if (exists) {
    const raw = readPrivateRegularFile(devicePath, CONFIG_MAX_BYTES, "device.json");
    let doc: unknown;
    try {
      doc = JSON.parse(raw);
    } catch {
      throw new SafeConfigError("License router device.json invalid");
    }
    const id =
      doc && typeof doc === "object" && !Array.isArray(doc)
        ? (doc as Record<string, unknown>).id
        : null;
    if (typeof id !== "string" || !UUID_RE.test(id.trim())) {
      throw new SafeConfigError("License router device.json id invalid");
    }
    return id.trim().toLowerCase();
  }
  return deriveDeterministicDeviceUuid(`desk-v2-license-device:${hostname}:${homeDir}`);
}

export function deriveRoutingUrlFromEndpoint(endpoint: string): string {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new SafeConfigError("License router endpoint invalid");
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new SafeConfigError("License router endpoint must be a clean https URL");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (!cleanPath.endsWith("/inference")) {
    throw new SafeConfigError("License router endpoint path unsupported");
  }
  const basePath = cleanPath.slice(0, -"/inference".length);
  return `${parsed.origin}${basePath}/api/pool/routing?view=device`;
}

function loadRouterCredentials(
  routerDir: string,
  homeDir: string,
  routingUrlOverride?: string
): {
  readonly routingUrl: string;
  readonly token: string;
  readonly deviceId: string;
} {
  assertPrivateDir(routerDir);
  const rawConfig = readPrivateRegularFile(path.join(routerDir, "config.json"), CONFIG_MAX_BYTES, "config.json");
  let cfg: unknown;
  try {
    cfg = JSON.parse(rawConfig);
  } catch {
    throw new SafeConfigError("License router config.json invalid");
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new SafeConfigError("License router config.json invalid");
  }
  const rec = cfg as Record<string, unknown>;
  if (rec.version !== 1 || typeof rec.endpoint !== "string") {
    throw new SafeConfigError("License router config.json invalid");
  }
  const routingUrl = routingUrlOverride ?? deriveRoutingUrlFromEndpoint(rec.endpoint);
  const rawToken = readPrivateRegularFile(path.join(routerDir, "token"), TOKEN_MAX_BYTES, "token").trim();
  if (!TOKEN_CHAR_RE.test(rawToken)) {
    throw new SafeConfigError("License router token format invalid");
  }
  const deviceId = resolveLicenseDeviceId(routerDir, homeDir);
  return { routingUrl, token: rawToken, deviceId };
}

function parseAccount(raw: unknown): LicensePoolAccountTelemetry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const accountId = sanitizeLicenseAccountId(rec.accountId ?? rec.account_id);
  if (!accountId) return null;

  const usage =
    rec.usage && typeof rec.usage === "object" && !Array.isArray(rec.usage)
      ? (rec.usage as Record<string, unknown>)
      : {};
  const sub =
    rec.subscription && typeof rec.subscription === "object" && !Array.isArray(rec.subscription)
      ? (rec.subscription as Record<string, unknown>)
      : {};

  const label = sanitizeLicenseAccountLabel(rec.email ?? rec.label, accountId);
  const planLabel = normalizePlanLabel(rec.planLabel ?? rec.plan_label ?? rec.plan);
  const ready = rec.ready === true;
  const reason = sanitizeOptionalString(rec.reason, 120);
  const subscriptionState = sanitizeOptionalString(
    rec.subscriptionState ?? rec.subscription_state ?? sub.state ?? sub.status,
    48
  );
  const subscriptionExpiresAt = parseIsoString(
    rec.subscriptionExpiresAt ?? rec.subscription_expires_at ?? sub.expiresAt ?? sub.expires_at
  );

  const fiveHourPct = parsePct(
    usage.fiveHourPercentUsed ?? usage.fiveHourPct ?? usage.five_hour_percent_used ?? rec.fiveHourPct
  );
  const fiveHourResetsAt = parseIsoString(
    usage.fiveHourResetsAt ?? usage.five_hour_resets_at ?? rec.fiveHourResetsAt
  );
  const weeklyPct = parsePct(
    usage.weeklyPercentUsed ?? usage.weeklyPct ?? usage.weekly_percent_used ?? rec.weeklyPct
  );
  const weeklyResetsAt = parseIsoString(
    usage.weeklyResetsAt ?? usage.weekly_resets_at ?? rec.weeklyResetsAt
  );
  const modelPct = parsePct(
    usage.modelPercentUsed ??
      usage.modelPct ??
      usage.model_percent_used ??
      usage.opusPercentUsed ??
      usage.sonnetPercentUsed ??
      rec.modelPct
  );
  const modelResetsAt = parseIsoString(
    usage.modelResetsAt ??
      usage.model_resets_at ??
      usage.opusResetsAt ??
      usage.sonnetResetsAt ??
      rec.modelResetsAt
  );
  const bankedResetCount = parseNonNegInt(
    usage.bankedResetCount ?? usage.banked_reset_count ?? rec.bankedResetCount
  );
  const cappedModels = parseCappedModels(rec.cappedModels ?? rec.capped_models);
  const observedAt = parseIsoString(usage.observedAt ?? usage.observed_at ?? rec.observedAt);
  const stale = usage.stale === true || rec.stale === true;

  return {
    accountId,
    label,
    planLabel,
    ready,
    reason,
    subscriptionState,
    subscriptionExpiresAt,
    fiveHourPct,
    fiveHourResetsAt,
    weeklyPct,
    weeklyResetsAt,
    modelPct,
    modelResetsAt,
    bankedResetCount,
    cappedModels,
    observedAt,
    stale,
  };
}

export function parseLicensePoolResponse(doc: unknown, nowMs = Date.now()): LicensePoolTelemetry {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new SafeConfigError("License service returned invalid payload");
  }
  const root = doc as Record<string, unknown>;
  if (root.version !== undefined && root.version !== 1) {
    throw new SafeConfigError("License service returned unsupported schema version");
  }
  const rawProviders = root.providers;
  if (!Array.isArray(rawProviders)) {
    throw new SafeConfigError("License service response missing providers list");
  }

  const byProvider = new Map<LicensePoolProviderKind, LicensePoolProviderTelemetry>();
  for (const rawProv of rawProviders) {
    if (!rawProv || typeof rawProv !== "object" || Array.isArray(rawProv)) continue;
    const pRec = rawProv as Record<string, unknown>;
    const kind = normalizeLicensePoolProvider(pRec.provider);
    if (!kind) continue;

    const selection =
      pRec.selection && typeof pRec.selection === "object" && !Array.isArray(pRec.selection)
        ? (pRec.selection as Record<string, unknown>)
        : null;
    const mode = sanitizeOptionalString(selection?.mode ?? pRec.mode, 32);
    const rawAccounts = Array.isArray(pRec.accounts) ? pRec.accounts : [];
    const existing = byProvider.get(kind);
    const accounts: LicensePoolAccountTelemetry[] = existing ? [...existing.accounts] : [];
    const seenIds = new Set(accounts.map((a) => a.accountId));
    for (const rawAcct of rawAccounts) {
      const parsed = parseAccount(rawAcct);
      if (parsed && !seenIds.has(parsed.accountId)) {
        seenIds.add(parsed.accountId);
        accounts.push(parsed);
      }
    }
    const readyCount = accounts.filter((a) => a.ready).length;
    byProvider.set(kind, {
      provider: kind,
      displayName: PROVIDER_DISPLAY_NAMES[kind],
      mode: existing?.mode ?? mode,
      readyCount,
      totalCount: accounts.length,
      accounts,
    });
  }

  if (byProvider.size > 0 && !byProvider.has("google")) {
    byProvider.set("google", {
      provider: "google",
      displayName: PROVIDER_DISPLAY_NAMES.google,
      mode: LICENSE_POOL_MODE_ROUTER_UNEXPOSED,
      readyCount: 0,
      totalCount: 0,
      accounts: [],
    });
  }

  const providers: LicensePoolProviderTelemetry[] = [];
  for (const kind of PROVIDER_ORDER) {
    const found = byProvider.get(kind);
    if (found) providers.push(found);
  }

  return {
    updatedAt: nowMs,
    error: null,
    providers,
  };
}

export function makeLicensePoolAdapter(opts: {
  readonly homeDir?: string;
  readonly routerDir?: string;
  readonly routingUrlOverride?: string;
  readonly pollMs?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: LicensePoolFetch;
  readonly clock?: () => number;
  readonly onUpdated?: () => void;
  readonly fixture?: LicensePoolTelemetry;
} = {}): LicensePoolAdapterApi {
  if (opts.fixture) {
    return {
      start() {},
      stop() {},
      async pollNow() {
        return opts.fixture!;
      },
      getLicensePool() {
        return opts.fixture!;
      },
    };
  }

  const homeDir = opts.homeDir ?? os.homedir();
  const routerDir =
    opts.routerDir ??
    (process.env.DESK_LICENSE_ROUTER_DIR?.trim() || path.join(homeDir, ".config", "license-router"));
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const clock = opts.clock ?? Date.now;
  const fetchFn: LicensePoolFetch =
    opts.fetchImpl ??
    ((url, init) =>
      fetch(url, {
        method: init.method,
        headers: init.headers,
        redirect: init.redirect,
        signal: init.signal,
      }));

  let stopped = false;
  let inFlight: Promise<LicensePoolTelemetry> | null = null;
  let activeAbort: AbortController | null = null;
  const timers: Array<ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>> = [];

  let cached: LicensePoolTelemetry = {
    updatedAt: 0,
    error: null,
    providers: [],
  };

  const pollNow = async (): Promise<LicensePoolTelemetry> => {
    if (stopped) return cached;
    if (inFlight) return inFlight;

    inFlight = (async () => {
      let creds: { routingUrl: string; token: string; deviceId: string };
      try {
        creds = loadRouterCredentials(routerDir, homeDir, opts.routingUrlOverride);
      } catch (err) {
        const msg = err instanceof SafeConfigError ? err.message : "License router configuration error";
        cached = {
          updatedAt: cached.updatedAt,
          error: scrubSensitiveText(msg),
          providers: cached.providers,
        };
        return cached;
      }

      const ac = new AbortController();
      activeAbort = ac;
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const res = await fetchFn(creds.routingUrl, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${creds.token}`,
            "X-License-Device-Id": creds.deviceId,
            Accept: "application/json",
          },
          redirect: "error",
          signal: ac.signal,
        });
        if (!res.ok) {
          cached = {
            updatedAt: cached.updatedAt,
            error: `License service returned HTTP ${res.status}`,
            providers: cached.providers,
          };
          return cached;
        }
        const buf = await res.arrayBuffer();
        if (buf.byteLength > RESPONSE_MAX_BYTES) {
          cached = {
            updatedAt: cached.updatedAt,
            error: "License service response exceeded size cap",
            providers: cached.providers,
          };
          return cached;
        }
        const rawText = Buffer.from(buf).toString("utf8");
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          cached = {
            updatedAt: cached.updatedAt,
            error: "License service returned invalid JSON",
            providers: cached.providers,
          };
          return cached;
        }
        const next = parseLicensePoolResponse(parsedJson, clock());
        if (!stopped) {
          cached = next;
          opts.onUpdated?.();
        }
        return cached;
      } catch (err) {
        const isAbort =
          err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
        const msg =
          err instanceof SafeConfigError
            ? err.message
            : isAbort
            ? "License service request timed out"
            : "License service unreachable";
        cached = {
          updatedAt: cached.updatedAt,
          error: scrubSensitiveText(msg),
          providers: cached.providers,
        };
        return cached;
      } finally {
        clearTimeout(timer);
        if (activeAbort === ac) activeAbort = null;
      }
    })().finally(() => {
      inFlight = null;
    });

    return inFlight;
  };

  return {
    start() {
      stopped = false;
      timers.push(
        setTimeout(() => {
          void pollNow();
        }, 50)
      );
      if (pollMs > 0) {
        timers.push(
          setInterval(() => {
            void pollNow();
          }, pollMs)
        );
      }
    },

    stop() {
      stopped = true;
      for (const t of timers) {
        clearInterval(t as ReturnType<typeof setInterval>);
        clearTimeout(t as ReturnType<typeof setTimeout>);
      }
      timers.length = 0;
      try {
        activeAbort?.abort();
      } catch {
        // ignore
      }
      activeAbort = null;
    },

    pollNow,

    getLicensePool() {
      return cached;
    },
  };
}
