import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TokenDayTelemetry, TokenPeakDayTelemetry, TokenSummary30dTelemetry } from "@desk-v2/schema";
import { scanLiveAgyDayTokensStreamingAsync } from "./liveAgyTokens.js";

export const TOKEN_SUMMARY_WINDOW_DAYS = 30;
const DAY_STARTS_HOUR = 3;
const LEDGER_MAX_BYTES = 4 * 1024 * 1024;
const FAST_CACHE_MS = 10_000;
const LIVE_AGY_POLL_MS = 60_000;

export interface TokenLedger30dAdapterApi {
  readonly start: () => void;
  readonly stop: () => void;
  readonly getSummary: () => TokenSummary30dTelemetry;
}

function logicalDayIso(nowMs: number): string {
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

function readSmallRegularFile(filePath: string, maxBytes: number): string | null {
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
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

export async function scanLiveAgyDayTokensAsync(
  brainDir: string,
  dayIso: string
): Promise<{ readonly total: number; readonly turns: number } | null> {
  return scanLiveAgyDayTokensStreamingAsync(brainDir, dayIso);
}

function whole(rec: Record<string, unknown> | undefined, key: string): number | null {
  const v = rec?.[key];
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER
    ? v
    : null;
}

export function readTokenSummary30d(
  homeDir: string,
  liveAgyToday: { readonly day: string; readonly total: number } | null = null,
  nowMs = Date.now(),
  windowDays = TOKEN_SUMMARY_WINDOW_DAYS
): TokenSummary30dTelemetry {
  const safeWindow = Math.max(1, Math.min(90, Math.trunc(windowDays)));
  const todayIso = logicalDayIso(nowMs);
  const ledgerPath = path.join(homeDir, ".orchestration-dashboard", "usage-ledger.json");
  const byDay = new Map<string, Record<string, unknown>>();
  let reason: string | null = null;

  let text: string | null = null;
  try {
    text = readSmallRegularFile(ledgerPath, LEDGER_MAX_BYTES);
  } catch {
    reason = "usage-ledger.json unreadable";
  }

  if (text === null && reason === null) {
    reason = "usage-ledger.json missing";
  } else if (text !== null) {
    try {
      const rows = JSON.parse(text);
      if (!Array.isArray(rows)) {
        reason = "usage-ledger.json invalid";
      } else {
        for (const row of rows) {
          if (row && typeof row === "object" && typeof (row as Record<string, unknown>).day === "string") {
            byDay.set(String((row as Record<string, unknown>).day), row as Record<string, unknown>);
          }
        }
      }
    } catch {
      reason = "usage-ledger.json unreadable";
    }
  }

  const days: TokenDayTelemetry[] = [];
  for (let i = safeWindow - 1; i >= 0; i--) {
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
    const claudeTokens =
      clIn !== null && clOut !== null && clCw !== null ? clIn + clOut + clCw : null;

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
    if (reason === "usage-ledger.json missing") {
      reason = "live Neon today (daily ledger not yet written)";
    }
  }

  let totalTokens = 0;
  let claudeTokens = 0;
  let codexTokens = 0;
  let agyTokens = 0;
  let activeDays = 0;
  let peakDay: TokenPeakDayTelemetry | null = null;

  for (const d of days) {
    const dayClaude = d.claudeTokens ?? 0;
    const dayCodex = d.codexTokens ?? 0;
    const dayAgy = d.agyTokens ?? 0;
    const dayTotal = d.totalTokens ?? 0;

    claudeTokens += dayClaude;
    codexTokens += dayCodex;
    agyTokens += dayAgy;
    totalTokens += dayTotal;

    if (dayTotal > 0) {
      activeDays++;
      if (!peakDay || dayTotal > peakDay.totalTokens) {
        peakDay = { day: d.day, totalTokens: dayTotal };
      }
    }
  }

  const avgDailyTokens = activeDays > 0 ? Math.round(totalTokens / activeDays) : 0;

  return {
    windowDays: safeWindow,
    totalTokens,
    claudeTokens,
    codexTokens,
    agyTokens,
    activeDays,
    avgDailyTokens,
    peakDay,
    days,
    reason,
  };
}

export function makeTokenLedger30dAdapter(opts: {
  readonly homeDir?: string;
  readonly brainDir?: string | null;
  readonly clock?: () => number;
  readonly pollMs?: number;
  readonly onUpdated?: () => void;
  readonly fixture?: TokenSummary30dTelemetry;
} = {}): TokenLedger30dAdapterApi {
  if (opts.fixture) {
    return {
      start() {},
      stop() {},
      getSummary() {
        return opts.fixture!;
      },
    };
  }

  const homeDir = opts.homeDir ?? os.homedir();
  const brainDir =
    opts.brainDir === undefined
      ? path.join(homeDir, ".gemini", "antigravity-cli", "brain")
      : opts.brainDir;
  const clock = opts.clock ?? Date.now;
  const pollMs = opts.pollMs ?? LIVE_AGY_POLL_MS;

  let stopped = false;
  let liveAgySnapshot: { readonly day: string; readonly total: number } | null = null;
  let liveInFlight = false;
  let lastReadAt = 0;
  let cached: TokenSummary30dTelemetry = readTokenSummary30d(homeDir, null, clock());
  const timers: Array<ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>> = [];

  const refreshLiveAgy = async () => {
    if (stopped || !brainDir || liveInFlight) return;
    liveInFlight = true;
    try {
      const nowMs = clock();
      const today = logicalDayIso(nowMs);
      const res = await scanLiveAgyDayTokensStreamingAsync(brainDir, today, { sharedTtlMs: 30_000 });
      if (res && !stopped) {
        liveAgySnapshot = { day: today, total: res.total };
        lastReadAt = clock();
        cached = readTokenSummary30d(homeDir, liveAgySnapshot, lastReadAt);
        opts.onUpdated?.();
      }
    } finally {
      liveInFlight = false;
    }
  };

  return {
    start() {
      stopped = false;
      lastReadAt = clock();
      cached = readTokenSummary30d(homeDir, liveAgySnapshot, lastReadAt);
      timers.push(
        setTimeout(() => {
          void refreshLiveAgy();
        }, 75)
      );
      if (pollMs > 0) {
        timers.push(
          setInterval(() => {
            void refreshLiveAgy();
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
    },

    getSummary() {
      const nowMs = clock();
      if (nowMs - lastReadAt >= FAST_CACHE_MS) {
        lastReadAt = nowMs;
        cached = readTokenSummary30d(homeDir, liveAgySnapshot, nowMs);
      }
      return cached;
    },
  };
}
