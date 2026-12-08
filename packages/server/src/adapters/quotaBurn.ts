import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgentKind,
  QuotaAccountTelemetry,
  QuotaBurnTelemetry,
  QuotaBurnWindow,
  Space,
  SpaceBurnTelemetry,
} from "@desk-v2/schema";
import { setBoundedMapEntry } from "../memoryGuard.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";

export const QUOTA_BURN_WINDOW_HOURS = 5;
export const QUOTA_BURN_PACE_MINUTES = 30;
const WINDOW_MS = QUOTA_BURN_WINDOW_HOURS * 3_600_000;
const PACE_MS = QUOTA_BURN_PACE_MINUTES * 60_000;
const DEFAULT_CACHE_MS = 30_000;
const MAX_TAIL_READ_BYTES = 2 * 1024 * 1024;
const PATH_MISS_TTL_MS = 60_000;
const MAX_PATH_CACHE_ENTRIES = 512;
const MAX_HISTORY_MS = 60 * 60_000;
const MIN_DELTA_SPAN_MS = 5 * 60_000;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface TranscriptBurnScanResult {
  readonly tokens5h: number;
  readonly tokens30m: number;
  readonly sawTokenFields: boolean;
}

export interface QuotaSample {
  readonly atMs: number;
  readonly pct: number;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

function posInt(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

/**
 * Scan the bounded tail (<= 2 MB) of a single agent JSONL transcript using O_NOFOLLOW
 * and sum rolling 5-hour and 30-minute token usage. Skips reading completely when file
 * mtime is older than the 5-hour window.
 */
export async function scanTranscriptBurnAsync(
  filePath: string,
  agent: AgentKind,
  nowMs = Date.now()
): Promise<TranscriptBurnScanResult | null> {
  if (agent !== "agy" && agent !== "claude" && agent !== "codex") return null;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, flags);
  } catch {
    return null;
  }

  try {
    const st = await handle.stat();
    if (!st.isFile()) return null;
    const cutoff5h = nowMs - WINDOW_MS;
    const cutoff30m = nowMs - PACE_MS;
    const futureCap = nowMs + 60_000;
    if (st.mtimeMs < cutoff5h) {
      return { tokens5h: 0, tokens30m: 0, sawTokenFields: true };
    }

    const toRead = Math.min(st.size, MAX_TAIL_READ_BYTES);
    if (toRead <= 0) {
      return { tokens5h: 0, tokens30m: 0, sawTokenFields: false };
    }
    const start = Math.max(0, st.size - toRead);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, start);
    if (bytesRead <= 0) {
      return { tokens5h: 0, tokens30m: 0, sawTokenFields: false };
    }
    const raw = buf.subarray(0, bytesRead).toString("utf8");
    const lines = raw.split("\n");
    const scanLines = start > 0 ? lines.slice(1) : lines;

    let tokens5h = 0;
    let tokens30m = 0;
    let sawTokenFields = false;

    if (agent === "agy") {
      const seenSteps = new Set<number>();
      for (const line of scanLines) {
        if (!line.includes("PLANNER_RESPONSE")) continue;
        let rec: Record<string, unknown>;
        try {
          rec = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (rec.type !== "PLANNER_RESPONSE") continue;
        const ts = parseTimestampMs(rec.created_at);
        if (ts === null || ts < cutoff5h || ts > futureCap) continue;
        if (typeof rec.step_index === "number" && Number.isInteger(rec.step_index)) {
          if (seenSteps.has(rec.step_index)) continue;
          seenSteps.add(rec.step_index);
        }
        const tot = posInt(rec.input_tokens) + posInt(rec.output_tokens);
        if (tot <= 0) continue;
        sawTokenFields = true;
        tokens5h += tot;
        if (ts >= cutoff30m) tokens30m += tot;
      }
      return { tokens5h, tokens30m, sawTokenFields };
    }

    if (agent === "claude") {
      // Deduplicate streaming assistant records by message.id (or requestId/uuid) keeping max usage per message
      const byMsg = new Map<string, { tot: number; ts: number }>();
      for (let i = 0; i < scanLines.length; i++) {
        const line = scanLines[i]!;
        if (!line.includes('"usage"')) continue;
        let rec: Record<string, unknown>;
        try {
          rec = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (rec.type !== "assistant") continue;
        const ts = parseTimestampMs(rec.timestamp);
        if (ts === null || ts < cutoff5h || ts > futureCap) continue;
        const msg = rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>) : null;
        const usage = msg?.usage && typeof msg.usage === "object" ? (msg.usage as Record<string, unknown>) : null;
        if (!usage) continue;
        const tot =
          posInt(usage.input_tokens) +
          posInt(usage.output_tokens) +
          posInt(usage.cache_creation_input_tokens);
        if (tot <= 0) continue;
        sawTokenFields = true;
        const key =
          typeof msg?.id === "string" && msg.id
            ? msg.id
            : typeof rec.requestId === "string" && rec.requestId
            ? rec.requestId
            : typeof rec.uuid === "string" && rec.uuid
            ? rec.uuid
            : `line:${i}`;
        const prev = byMsg.get(key);
        if (!prev || tot > prev.tot) {
          byMsg.set(key, { tot, ts: Math.max(prev?.ts ?? ts, ts) });
        }
      }
      for (const entry of byMsg.values()) {
        tokens5h += entry.tot;
        if (entry.ts >= cutoff30m) tokens30m += entry.tot;
      }
      return { tokens5h, tokens30m, sawTokenFields };
    }

    // codex
    let lastTotalSeen = -1;
    for (const line of scanLines) {
      if (!line.includes("token_count")) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (rec.type !== "event_msg") continue;
      const payload = rec.payload && typeof rec.payload === "object" ? (rec.payload as Record<string, unknown>) : null;
      if (!payload || payload.type !== "token_count") continue;
      const ts = parseTimestampMs(rec.timestamp);
      if (ts === null || ts < cutoff5h || ts > futureCap) continue;
      const info = payload.info && typeof payload.info === "object" ? (payload.info as Record<string, unknown>) : null;
      const last = info?.last_token_usage && typeof info.last_token_usage === "object"
        ? (info.last_token_usage as Record<string, unknown>)
        : null;
      if (!last) continue;
      const totalUsage = info?.total_token_usage && typeof info.total_token_usage === "object"
        ? (info.total_token_usage as Record<string, unknown>)
        : null;
      const runningTotal = posInt(totalUsage?.total_tokens);
      if (runningTotal > 0 && runningTotal === lastTotalSeen) continue;
      if (runningTotal > 0) lastTotalSeen = runningTotal;

      const inp = posInt(last.input_tokens);
      const cached = posInt(last.cached_input_tokens);
      const out = posInt(last.output_tokens);
      const tot = Math.max(0, inp - cached) + out;
      if (tot <= 0) continue;
      sawTokenFields = true;
      tokens5h += tot;
      if (ts >= cutoff30m) tokens30m += tot;
    }
    return { tokens5h, tokens30m, sawTokenFields };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Project burn pace (%/hr) and run-out timestamp for one quota account (`g`, `c`, `cx`).
 * Returns null for `minutesToRunOut` / `projectedRunOutAt` when pace is safe (won't exhaust
 * before reset or 5h horizon) or data is insufficient.
 */
export function projectQuotaBurnWindow(input: {
  readonly account: "g" | "c" | "cx";
  readonly label: string;
  readonly quota?: QuotaAccountTelemetry;
  readonly history: ReadonlyArray<QuotaSample>;
  readonly engineTokens5h: number;
  readonly engineTokens30m: number;
  readonly nowMs: number;
}): QuotaBurnWindow {
  const { account, label, quota, history, engineTokens5h, engineTokens30m, nowMs } = input;
  const currentPct = quota && quota.state === "ok" ? quota.sessionPct : null;
  const resetAt = quota && quota.state === "ok" ? quota.sessionResetAt : null;

  let burnPctPerHour: number | null = null;

  // Signal A: Observed sessionPct delta over the recent ~30m window (requires >= 5m span)
  const recentCutoff = nowMs - (PACE_MS + 5 * 60_000);
  const recent = history.filter((s) => s.atMs >= recentCutoff && s.atMs <= nowMs);
  if (recent.length >= 2) {
    const first = recent[0]!;
    const last = recent[recent.length - 1]!;
    const spanMs = last.atMs - first.atMs;
    if (spanMs >= MIN_DELTA_SPAN_MS && last.pct >= first.pct) {
      const deltaPct = last.pct - first.pct;
      if (deltaPct > 0) {
        burnPctPerHour = round1(Math.min(500, deltaPct / (spanMs / 3_600_000)));
      } else if (engineTokens30m === 0) {
        burnPctPerHour = 0;
      }
    }
  }

  // Signal B: Token-proportional pace fallback when we have currentPct and rolling tokens
  if (burnPctPerHour === null && currentPct !== null) {
    if (currentPct > 0 && engineTokens5h > 0) {
      if (engineTokens30m > 0) {
        const paceRate = currentPct * ((engineTokens30m * 2) / engineTokens5h);
        burnPctPerHour = round1(Math.min(500, paceRate));
      } else {
        burnPctPerHour = 0;
      }
    } else if (currentPct === 0 && engineTokens30m === 0) {
      burnPctPerHour = 0;
    }
  }

  if (currentPct === null || burnPctPerHour === null || burnPctPerHour <= 0) {
    return {
      account,
      label,
      currentPct,
      burnPctPerHour,
      projectedRunOutAt: null,
      minutesToRunOut: null,
      resetAt,
    };
  }

  if (currentPct >= 100) {
    return {
      account,
      label,
      currentPct,
      burnPctPerHour,
      projectedRunOutAt: new Date(nowMs).toISOString(),
      minutesToRunOut: 0,
      resetAt,
    };
  }

  const remainingPct = 100 - currentPct;
  const minutesToHit100 = Math.max(1, Math.round((remainingPct / burnPctPerHour) * 60));
  const projectedMs = nowMs + minutesToHit100 * 60_000;

  const parsedResetMs = resetAt ? parseTimestampMs(resetAt) : null;
  const horizonMs =
    parsedResetMs !== null && parsedResetMs > nowMs ? parsedResetMs : nowMs + WINDOW_MS;

  if (projectedMs >= horizonMs) {
    return {
      account,
      label,
      currentPct,
      burnPctPerHour,
      projectedRunOutAt: null,
      minutesToRunOut: null,
      resetAt,
    };
  }

  return {
    account,
    label,
    currentPct,
    burnPctPerHour,
    projectedRunOutAt: new Date(projectedMs).toISOString(),
    minutesToRunOut: minutesToHit100,
    resetAt,
  };
}

const MAX_ASYNC_WALK_ENTRIES = 600;

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function readAgyRegistryMapAsync(
  deskV1StateDir: string
): Promise<Map<string, { readonly sessionId: string; readonly transcriptPath: string | null }>> {
  const out = new Map<string, { readonly sessionId: string; readonly transcriptPath: string | null }>();
  const dir = path.join(deskV1StateDir, "agy-sessions");
  let files: string[];
  try {
    files = await fs.promises.readdir(dir);
  } catch {
    return out;
  }
  for (const name of files.slice(0, 200)) {
    if (!name.endsWith(".json")) continue;
    try {
      const full = path.join(dir, name);
      const st = await fs.promises.lstat(full);
      if (!st.isFile() || st.size > 64 * 1024) continue;
      const rec = JSON.parse(await fs.promises.readFile(full, "utf8")) as Record<string, unknown>;
      const paneId = typeof rec.pane_id === "string" ? rec.pane_id : "";
      const sessionId = typeof rec.session_id === "string" ? rec.session_id : "";
      if (!paneId || !SESSION_ID_RE.test(sessionId)) continue;
      const tp =
        typeof rec.transcript_path === "string" && path.isAbsolute(rec.transcript_path)
          ? rec.transcript_path
          : null;
      out.set(paneId, { sessionId, transcriptPath: tp });
    } catch {
      continue;
    }
  }
  return out;
}

async function findNewestMatchingFileAsync(
  rootDir: string,
  depth: number,
  predicate: (name: string) => boolean
): Promise<string | null> {
  let bestPath: string | null = null;
  let bestMtime = -1;
  let visited = 0;

  const walk = async (dir: string, remaining: number): Promise<void> => {
    if (visited >= MAX_ASYNC_WALK_ENTRIES) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= MAX_ASYNC_WALK_ENTRIES) return;
      if (entry.isSymbolicLink()) continue;
      visited++;
      const full = path.join(dir, entry.name);
      if (remaining > 0 && entry.isDirectory()) {
        await walk(full, remaining - 1);
      } else if (remaining === 0 && entry.isFile() && predicate(entry.name)) {
        try {
          const st = await fs.promises.lstat(full);
          if (st.isFile() && st.mtimeMs > bestMtime) {
            bestMtime = st.mtimeMs;
            bestPath = full;
          }
        } catch {
          // ignore
        }
      }
    }
  };

  await walk(rootDir, depth);
  return bestPath;
}

async function readSessionQuotaOverrideAsync(
  homeDir: string,
  account: "g" | "c" | "cx",
  nowMs: number
): Promise<{ readonly sessionPct: number | null; readonly sessionResetAt: string | null } | null> {
  const filePath = path.join(homeDir, ".cache", "claude-usage", `${account}.json`);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, flags);
  } catch {
    return null;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0 || st.size > 64 * 1024) return null;
    const raw = await handle.readFile("utf8");
    const rec = JSON.parse(raw) as Record<string, unknown>;
    if (!rec || typeof rec !== "object" || rec.account !== account) return null;
    if (typeof rec.sessionUsage !== "number" || !Number.isFinite(rec.sessionUsage) || rec.sessionUsage < 0) {
      return null;
    }
    const resetMs = parseTimestampMs(rec.sessionResetAt);
    const expired = resetMs !== null && resetMs < nowMs;
    return {
      sessionPct: expired ? 0 : Math.min(100, Math.round(rec.sessionUsage)),
      sessionResetAt: resetMs !== null ? new Date(resetMs).toISOString() : null,
    };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

function accountForAgent(agent: AgentKind): "g" | "c" | "cx" | null {
  if (agent === "agy") return "g";
  if (agent === "claude") return "c";
  if (agent === "codex") return "cx";
  return null;
}

export interface QuotaBurnServiceApi {
  readonly getQuotaBurn: (
    spaces: ReadonlyArray<Space>,
    quotas: ReadonlyArray<QuotaAccountTelemetry>,
    paneSessionIds?: ReadonlyMap<string, string | null>
  ) => QuotaBurnTelemetry | null;
  readonly refreshNow: (
    spaces: ReadonlyArray<Space>,
    quotas: ReadonlyArray<QuotaAccountTelemetry>,
    paneSessionIds?: ReadonlyMap<string, string | null>
  ) => Promise<QuotaBurnTelemetry>;
  readonly recordQuotaSamples: (quotas: ReadonlyArray<QuotaAccountTelemetry>, nowMs?: number) => void;
}

export function createQuotaBurnService(opts: {
  readonly deskV1StateDir: string;
  readonly homeDir?: string;
  readonly cacheMs?: number;
  readonly clock?: () => number;
  readonly onUpdated?: () => void;
}): QuotaBurnServiceApi {
  const homeDir = opts.homeDir ?? os.homedir();
  const cacheMs = opts.cacheMs ?? DEFAULT_CACHE_MS;
  const clock = opts.clock ?? Date.now;

  const pathCache = new Map<string, { path: string | null; checkedAt: number }>();
  const quotaHistory = new Map<"g" | "c" | "cx", QuotaSample[]>();
  let cached: QuotaBurnTelemetry | null = null;
  let inFlight: Promise<QuotaBurnTelemetry> | null = null;

  const recordQuotaSamples = (
    quotas: ReadonlyArray<QuotaAccountTelemetry>,
    nowMs = clock()
  ): void => {
    const keepAfter = nowMs - MAX_HISTORY_MS;
    for (const q of quotas) {
      if (q.state !== "ok" || q.sessionPct === null) continue;
      let list = quotaHistory.get(q.account) ?? [];
      list = list.filter((s) => s.atMs >= keepAfter);
      const prev = list[list.length - 1];
      // If sessionPct dropped sharply, the 5h window reset: start fresh history
      if (prev && q.sessionPct < prev.pct) {
        list = [{ atMs: nowMs, pct: q.sessionPct }];
      } else if (!prev || nowMs - prev.atMs >= 30_000 || prev.pct !== q.sessionPct) {
        list.push({ atMs: nowMs, pct: q.sessionPct });
      }
      quotaHistory.set(q.account, list.slice(-120));
    }
  };

  const resolveTranscriptForBurnAsync = async (
    agent: AgentKind,
    sessionId: string,
    registryPath: string | null,
    nowMs: number
  ): Promise<string | null> => {
    if (!SESSION_ID_RE.test(sessionId)) return null;
    const cacheKey = `${agent}:${sessionId}`;
    const hit = pathCache.get(cacheKey);
    if (hit) {
      if (hit.path && (await pathExistsAsync(hit.path))) return hit.path;
      if (!hit.path && nowMs - hit.checkedAt < PATH_MISS_TTL_MS) return null;
    }

    let found: string | null = null;
    if (agent === "agy") {
      // Prefer compact transcript.jsonl (has identical token counts at 5-10x lower I/O)
      const brainLogs = path.join(
        homeDir,
        ".gemini",
        "antigravity-cli",
        "brain",
        sessionId,
        ".system_generated",
        "logs"
      );
      const compactCandidate = path.join(brainLogs, "transcript.jsonl");
      if (await pathExistsAsync(compactCandidate)) {
        found = compactCandidate;
      } else if (registryPath) {
        const siblingCompact = path.join(path.dirname(registryPath), "transcript.jsonl");
        if (await pathExistsAsync(siblingCompact)) {
          found = siblingCompact;
        } else if (await pathExistsAsync(registryPath)) {
          found = registryPath;
        }
      } else {
        const fullCandidate = path.join(brainLogs, "transcript_full.jsonl");
        if (await pathExistsAsync(fullCandidate)) found = fullCandidate;
      }
    } else if (agent === "claude") {
      found = await findNewestMatchingFileAsync(
        path.join(homeDir, ".claude", "projects"),
        1,
        (name) => name === `${sessionId}.jsonl`
      );
    } else if (agent === "codex") {
      found = await findNewestMatchingFileAsync(
        path.join(homeDir, ".codex", "sessions"),
        3,
        (name) => name.startsWith("rollout-") && name.endsWith(`-${sessionId}.jsonl`)
      );
    }

    setBoundedMapEntry(pathCache, cacheKey, { path: found, checkedAt: nowMs }, MAX_PATH_CACHE_ENTRIES);
    return found;
  };

  const computeNow = async (
    spaces: ReadonlyArray<Space>,
    quotas: ReadonlyArray<QuotaAccountTelemetry>,
    paneSessionIds?: ReadonlyMap<string, string | null>
  ): Promise<QuotaBurnTelemetry> => {
    const nowMs = clock();
    recordQuotaSamples(quotas, nowMs);
    const agyReg = await readAgyRegistryMapAsync(opts.deskV1StateDir);

    const engineTokens5h: Record<"g" | "c" | "cx", number> = { g: 0, c: 0, cx: 0 };
    const engineTokens30m: Record<"g" | "c" | "cx", number> = { g: 0, c: 0, cx: 0 };
    const spaceEntries: Array<{
      spaceKey: string;
      label: string;
      agent: AgentKind;
      tokens5h: number;
      tokens30m: number;
      local: boolean;
    }> = [];
    let partial = false;

    for (const space of spaces) {
      if (space.label.trim().toUpperCase() === "DESK") continue;
      const primaryPane =
        (space.primaryPaneId ? space.panes.find((p) => p.paneId === space.primaryPaneId) : null) ??
        space.panes[0] ??
        null;
      const spaceAgent: AgentKind = primaryPane?.agent ?? "unknown";
      const isPrivate = isSpacePrivateForRemote(space);

      let spaceTokens5h = 0;
      let spaceTokens30m = 0;
      const seenPaths = new Set<string>();

      for (const pane of space.panes) {
        if (pane.agent !== "agy" && pane.agent !== "claude" && pane.agent !== "codex") continue;
        const agyEntry = pane.agent === "agy" ? agyReg.get(pane.paneId) : undefined;
        const sid = paneSessionIds?.get(pane.paneId) ?? agyEntry?.sessionId ?? null;
        if (!sid) {
          partial = true;
          continue;
        }
        const tPath = await resolveTranscriptForBurnAsync(
          pane.agent,
          sid,
          agyEntry?.transcriptPath ?? null,
          nowMs
        );
        if (!tPath) {
          partial = true;
          continue;
        }
        if (seenPaths.has(tPath)) continue;
        seenPaths.add(tPath);

        let scanned: TranscriptBurnScanResult | null = null;
        try {
          scanned = await scanTranscriptBurnAsync(tPath, pane.agent, nowMs);
        } catch {
          scanned = null;
        }
        if (!scanned) {
          partial = true;
          continue;
        }
        if (!scanned.sawTokenFields && (pane.status === "working" || space.feed.length > 0)) {
          partial = true;
        }
        spaceTokens5h += scanned.tokens5h;
        spaceTokens30m += scanned.tokens30m;
        const acct = accountForAgent(pane.agent);
        if (acct) {
          engineTokens5h[acct] += scanned.tokens5h;
          engineTokens30m[acct] += scanned.tokens30m;
        }
      }

      spaceEntries.push({
        spaceKey: space.spaceKey,
        label: space.label,
        agent: spaceAgent,
        tokens5h: spaceTokens5h,
        tokens30m: spaceTokens30m,
        local: isPrivate,
      });
    }

    const totalTokens5h = spaceEntries.reduce((sum, s) => sum + s.tokens5h, 0);
    const sortedSpaces: SpaceBurnTelemetry[] = spaceEntries
      .map((s) => ({
        spaceKey: s.spaceKey,
        label: s.label,
        agent: s.agent,
        tokens5h: s.tokens5h,
        tokens30m: s.tokens30m,
        sharePct: totalTokens5h > 0 ? round1((s.tokens5h / totalTokens5h) * 100) : 0,
        local: s.local,
      }))
      .sort((a, b) => {
        if (b.tokens5h !== a.tokens5h) return b.tokens5h - a.tokens5h;
        if (b.tokens30m !== a.tokens30m) return b.tokens30m - a.tokens30m;
        return a.label.localeCompare(b.label);
      });

    const quotaByAcct = new Map<string, QuotaAccountTelemetry>();
    for (const q of quotas) {
      if (q.state === "ok" && q.sessionPct === null) {
        const override = await readSessionQuotaOverrideAsync(homeDir, q.account, nowMs);
        quotaByAcct.set(
          q.account,
          override
            ? { ...q, sessionPct: override.sessionPct, sessionResetAt: override.sessionResetAt }
            : q
        );
      } else {
        quotaByAcct.set(q.account, q);
      }
    }
    recordQuotaSamples(Array.from(quotaByAcct.values()), nowMs);
    const accounts: ReadonlyArray<{ account: "g" | "c" | "cx"; label: string }> = [
      { account: "g", label: "Neon" },
      { account: "c", label: "Claude (c)" },
      { account: "cx", label: "Codex (cx)" },
    ];
    const windows: QuotaBurnWindow[] = accounts.map(({ account, label }) =>
      projectQuotaBurnWindow({
        account,
        label: quotaByAcct.get(account)?.label ?? label,
        quota: quotaByAcct.get(account),
        history: quotaHistory.get(account) ?? [],
        engineTokens5h: engineTokens5h[account],
        engineTokens30m: engineTokens30m[account],
        nowMs,
      })
    );

    const result: QuotaBurnTelemetry = {
      updatedAt: nowMs,
      windowHours: QUOTA_BURN_WINDOW_HOURS,
      paceMinutes: QUOTA_BURN_PACE_MINUTES,
      totalTokens5h,
      spaces: sortedSpaces,
      windows,
      partial,
    };
    cached = result;
    return result;
  };

  return {
    recordQuotaSamples,

    getQuotaBurn(spaces, quotas, paneSessionIds) {
      const nowMs = clock();
      recordQuotaSamples(quotas, nowMs);
      if (cached && nowMs - cached.updatedAt < cacheMs) {
        return cached;
      }
      if (!inFlight) {
        const hadPrev = cached !== null;
        inFlight = computeNow(spaces, quotas, paneSessionIds)
          .then((res) => {
            if (!hadPrev) {
              opts.onUpdated?.();
            }
            return res;
          })
          .catch(() => cached)
          .finally(() => {
            inFlight = null;
          }) as Promise<QuotaBurnTelemetry>;
      }
      return cached;
    },

    async refreshNow(spaces, quotas, paneSessionIds) {
      if (inFlight) {
        await inFlight.catch(() => {});
      }
      return computeNow(spaces, quotas, paneSessionIds);
    },
  };
}
