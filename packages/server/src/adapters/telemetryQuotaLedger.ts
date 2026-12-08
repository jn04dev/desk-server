import fs from "node:fs";
import path from "node:path";
import type {
  LicenceRouteTelemetry,
  QuotaAccountTelemetry,
  TokenDayTelemetry,
} from "@desk-v2/schema";
import { scanLiveAgyDayTokensStreamingAsync } from "./liveAgyTokens.js";

const USAGE_MAX_BYTES = 64 * 1024;
const LEDGER_MAX_BYTES = 4 * 1024 * 1024;
const USAGE_STALE_S = 600;
const USAGE_AHEAD_S = 60;
const DAY_STARTS_HOUR = 3;

function readSmallRegularFile(filePath: string, maxBytes: number): string | null {
  let fd: number;
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      throw new Error("not a small regular file");
    }
    const buf = Buffer.alloc(Math.min(st.size + 1, maxBytes + 1));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > maxBytes) throw new Error("over size cap");
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function parseIsoWithTz(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

function parsePct(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return Math.min(100, Math.round(raw));
}

export function readQuotaAccountFile(
  homeDir: string,
  account: "g" | "c" | "cx",
  nowMs = Date.now()
): QuotaAccountTelemetry {
  const label = account === "g" ? "Neon" : account === "c" ? "Claude (c)" : "Codex (cx)";
  const filePath = path.join(homeDir, ".cache", "claude-usage", `${account}.json`);
  const missingState = account === "c" ? "not_set" : "not_known";
  const staleAfterS = account === "c" ? USAGE_STALE_S : null;

  let text: string | null;
  try {
    text = readSmallRegularFile(filePath, USAGE_MAX_BYTES);
  } catch {
    return {
      account,
      label,
      state: "unreadable",
      sessionPct: null,
      sessionResetAt: null,
      weekPct: null,
      weekResetAt: null,
      ageS: null,
      stale: true,
      reason: "usage file unreadable",
    };
  }
  if (text === null) {
    return {
      account,
      label,
      state: missingState,
      sessionPct: null,
      sessionResetAt: null,
      weekPct: null,
      weekResetAt: null,
      ageS: null,
      stale: false,
      reason: "no reading yet",
    };
  }

  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return {
      account,
      label,
      state: "unreadable",
      sessionPct: null,
      sessionResetAt: null,
      weekPct: null,
      weekResetAt: null,
      ageS: null,
      stale: true,
      reason: "invalid JSON",
    };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return {
      account,
      label,
      state: "unreadable",
      sessionPct: null,
      sessionResetAt: null,
      weekPct: null,
      weekResetAt: null,
      ageS: null,
      stale: true,
      reason: "not an object",
    };
  }
  const rec = doc as Record<string, unknown>;
  if (rec.account !== account) {
    return {
      account,
      label,
      state: "unreadable",
      sessionPct: null,
      sessionResetAt: null,
      weekPct: null,
      weekResetAt: null,
      ageS: null,
      stale: true,
      reason: "account mismatch",
    };
  }
  const seenMs = parseIsoWithTz(rec.seenAt);
  if (seenMs === null) {
    return {
      account,
      label,
      state: "unreadable",
      sessionPct: null,
      sessionResetAt: null,
      weekPct: null,
      weekResetAt: null,
      ageS: null,
      stale: true,
      reason: "missing seenAt",
    };
  }

  const deltaS = (nowMs - seenMs) / 1000;
  const ahead = staleAfterS !== null && deltaS < -USAGE_AHEAD_S;
  const ageS = ahead ? Math.trunc(deltaS) : Math.max(0, Math.trunc(deltaS));

  const weekResetMs = parseIsoWithTz(rec.weeklyResetAt);
  const weekExpired = weekResetMs !== null && weekResetMs < nowMs;
  const rawWeekPct = parsePct(rec.weeklyUsage);
  const weekPct = weekExpired ? 0 : rawWeekPct;
  const weekResetAt = weekResetMs !== null ? new Date(weekResetMs).toISOString() : null;

  let sessionPct: number | null = null;
  let sessionResetAt: string | null = null;
  if (account === "g" && rec.sessionUsage !== undefined && rec.sessionUsage !== null) {
    const sessResetMs = parseIsoWithTz(rec.sessionResetAt);
    const sessExpired = sessResetMs !== null && sessResetMs < nowMs;
    sessionPct = sessExpired ? 0 : parsePct(rec.sessionUsage);
    sessionResetAt = sessResetMs !== null ? new Date(sessResetMs).toISOString() : null;
  }

  const stale = staleAfterS !== null ? ageS >= staleAfterS || ageS < 0 : false;
  return {
    account,
    label,
    state: "ok",
    sessionPct,
    sessionResetAt,
    weekPct,
    weekResetAt,
    ageS,
    stale,
    reason: null,
  };
}

/**
 * Inspect swap records via lstat ONLY (never followed, never opened) matching Desk v1 licences.py.
 */
export function readLicenceRoutes(
  homeDir: string,
  quotas: ReadonlyArray<QuotaAccountTelemetry>
): ReadonlyArray<LicenceRouteTelemetry> {
  const byAcct = new Map(quotas.map((q) => [q.account, q]));

  const lstatExists = (relParts: ReadonlyArray<string>): boolean | null => {
    try {
      fs.lstatSync(path.join(homeDir, ...relParts));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      return null;
    }
  };

  const gQ = byAcct.get("g");
  const neonRoute: LicenceRouteTelemetry = {
    route: "g",
    label: "Neon (Antigravity)",
    status: gQ?.state === "ok" ? "active" : "unknown",
    goesTo: gQ?.state === "ok" ? "Antigravity primary" : "not known",
    account: gQ?.state === "ok" ? "own login" : "not known",
    weekPct: gQ?.weekPct ?? null,
    weekResetAt: gQ?.weekResetAt ?? null,
    ageS: gQ?.ageS ?? null,
  };

  const swapRoute = (
    route: "c" | "cx",
    label: string,
    fileName: string
  ): LicenceRouteTelemetry => {
    const found = lstatExists([".claude-pool", fileName]);
    const q = byAcct.get(route);
    if (found === null) {
      return {
        route,
        label,
        status: "unknown",
        goesTo: "not known",
        account: "not known",
        weekPct: q?.weekPct ?? null,
        weekResetAt: q?.weekResetAt ?? null,
        ageS: q?.ageS ?? null,
      };
    }
    if (found) {
      return {
        route,
        label,
        status: "swapped",
        goesTo: "swap record found (unopened)",
        account: "not known",
        weekPct: q?.weekPct ?? null,
        weekResetAt: q?.weekResetAt ?? null,
        ageS: q?.ageS ?? null,
      };
    }
    return {
      route,
      label,
      status: "own",
      goesTo: "own login",
      account: "own login",
      weekPct: q?.weekPct ?? null,
      weekResetAt: q?.weekResetAt ?? null,
      ageS: q?.ageS ?? null,
    };
  };

  return [
    neonRoute,
    swapRoute("c", "Claude (c)", ".active-default.json"),
    swapRoute("cx", "Codex (cx)", ".active-codex.json"),
  ];
}

export function logicalDayIso(nowMs: number): string {
  const d = new Date(nowMs);
  if (d.getHours() < DAY_STARTS_HOUR) {
    d.setDate(d.getDate() - 1);
  }
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function addDaysIso(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(y!, m! - 1, d! + deltaDays, 12, 0, 0);
  const yyyy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export async function scanLiveAgyTodayAsync(
  brainDir: string,
  todayIso: string
): Promise<{ total: number; turns: number } | null> {
  return scanLiveAgyDayTokensStreamingAsync(brainDir, todayIso, { sharedTtlMs: 30_000 });
}

export function readWeeklyTokenLedger(
  homeDir: string,
  liveAgyToday: { readonly day: string; readonly total: number } | null = null,
  nowMs = Date.now()
): {
  readonly tokenDays: ReadonlyArray<TokenDayTelemetry>;
  readonly weeklyTotalTokens: number;
  readonly ledgerReason: string | null;
} {
  const todayIso = logicalDayIso(nowMs);
  const ledgerPath = path.join(homeDir, ".orchestration-dashboard", "usage-ledger.json");
  const byDay = new Map<string, Record<string, unknown>>();
  let ledgerReason: string | null = null;

  let text: string | null = null;
  try {
    text = readSmallRegularFile(ledgerPath, LEDGER_MAX_BYTES);
  } catch {
    ledgerReason = "usage-ledger.json unreadable";
  }

  if (text === null && ledgerReason === null) {
    ledgerReason = "usage-ledger.json missing";
  } else if (text !== null) {
    try {
      const rows = JSON.parse(text);
      if (!Array.isArray(rows)) {
        ledgerReason = "usage-ledger.json invalid";
      } else {
        for (const row of rows) {
          if (row && typeof row === "object" && typeof (row as Record<string, unknown>).day === "string") {
            byDay.set(String((row as Record<string, unknown>).day), row as Record<string, unknown>);
          }
        }
      }
    } catch {
      ledgerReason = "usage-ledger.json unreadable";
    }
  }

  const whole = (rec: Record<string, unknown> | undefined, k: string): number | null => {
    const v = rec?.[k];
    return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER ? v : null;
  };

  const days: TokenDayTelemetry[] = [];
  for (let i = 6; i >= 0; i--) {
    const day = addDaysIso(todayIso, -i);
    const row = byDay.get(day);
    if (!row) {
      days.push({
        day,
        claudeTokens: null,
        codexTokens: null,
        agyTokens: null,
        totalTokens: null,
        partial: day === todayIso,
      });
      continue;
    }
    const clIn = whole(row, "cl_input");
    const clOut = whole(row, "cl_output");
    const clCw = whole(row, "cl_cache_write");
    const claudeTokens = clIn !== null && clOut !== null && clCw !== null ? clIn + clOut + clCw : null;

    const cxIn = whole(row, "cx_input");
    const cxCache = whole(row, "cx_cached_input");
    const cxOut = whole(row, "cx_output");
    const codexTokens =
      cxIn !== null && cxCache !== null && cxOut !== null && cxIn >= cxCache
        ? cxIn - cxCache + cxOut
        : null;

    const agIn = whole(row, "ag_input");
    const agOut = whole(row, "ag_output");
    const agyTokens = agIn !== null && agOut !== null ? agIn + agOut : null;

    const knownParts = [claudeTokens, codexTokens, agyTokens].filter((n): n is number => n !== null);
    const totalTokens = knownParts.length > 0 ? knownParts.reduce((a, b) => a + b, 0) : null;
    days.push({
      day,
      claudeTokens,
      codexTokens,
      agyTokens,
      totalTokens,
      partial: day === todayIso,
    });
  }

  // Overlay async-scanned today Antigravity/Neon token count when fresher than morning ledger
  const todayIdx = days.length - 1;
  if (liveAgyToday && liveAgyToday.day === todayIso && liveAgyToday.total > 0 && todayIdx >= 0) {
    const cur = days[todayIdx]!;
    const nextAgy = Math.max(cur.agyTokens ?? 0, liveAgyToday.total);
    const nextTotal = (cur.claudeTokens ?? 0) + (cur.codexTokens ?? 0) + nextAgy;
    days[todayIdx] = {
      ...cur,
      agyTokens: nextAgy,
      totalTokens: nextTotal,
      partial: true,
    };
    if (ledgerReason === "usage-ledger.json missing") {
      ledgerReason = "live Neon today (daily ledger not yet written)";
    }
  }

  const weeklyTotalTokens = days.reduce((sum, d) => sum + (d.totalTokens ?? 0), 0);
  return { tokenDays: days, weeklyTotalTokens, ledgerReason };
}
