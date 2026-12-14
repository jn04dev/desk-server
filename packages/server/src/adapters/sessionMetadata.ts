import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentKind, PaneStatus } from "@desk-v2/schema";
import {
  encodeClaudeProjectDirName,
  findClaudeTranscriptPathAsync,
  findCodexTranscriptPathAsync,
} from "./claudeTranscriptLookup.js";
import {
  computeContextPct,
  formatModelWithEffort,
  mergeSessionMetadata,
  parseClaudeTranscriptMetadata,
  parseCodexTranscriptMetadata,
  parseStrictPct,
  parseTerminalFooterMetadata,
  type ParsedSessionMeta,
} from "./sessionMetadataParsers.js";

export { encodeClaudeProjectDirName };
export * from "./sessionMetadataParsers.js";

const execFileAsync = promisify(execFile);

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STATUS_FILE_MAX_BYTES = 64 * 1024;
const STATUS_CACHE_MAX_ENTRIES = 512;
const STATUS_INACTIVE_RESTAT_MS = 60_000;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const TRANSCRIPT_HEAD_BYTES = 512 * 1024;
const PATH_MISS_TTL_MS = 60_000;
const IDLE_REFRESH_TTL_MS = 60_000;
const ACTIVE_REFRESH_TTL_MS = 6_000;
const MISSING_DATA_RETRY_MS = 15_000;
const STATE_CHANGE_DEBOUNCE_MS = 1_500;
const VISIBLE_READ_TIMEOUT_MS = 2_000;
const DEFAULT_PROBE_BUDGET_MS = 1_200;
const MAX_CONCURRENT_PROBES = 4;

export interface PaneStatusRecord {
  readonly model: string | null;
  readonly effort: string | null;
  readonly ctxPct: number | null;
  readonly quota5h: number | null;
  readonly quotaWk: number | null;
  readonly updatedAt: number;
}

interface CachedStatusFileEntry {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly defaultAgent: AgentKind | undefined;
  readonly paneId: string | null;
  readonly record: PaneStatusRecord | null;
  checkedAtMs: number;
}

const statusFileCache = new Map<string, CachedStatusFileEntry>();
const statusDirMtimeCache = new Map<string, number>();

function readSmallStatusJsonWithStat(filePath: string): {
  readonly stat: fs.Stats;
  readonly rec: Record<string, unknown> | null;
} | null {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > STATUS_FILE_MAX_BYTES) {
      return { stat: st, rec: null };
    }
    const buf = Buffer.alloc(st.size);
    const bytesRead = fs.readSync(fd, buf, 0, st.size, 0);
    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { stat: st, rec: null };
    }
    return { stat: st, rec: parsed as Record<string, unknown> };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function parsePaneStatusRecord(
  rec: Record<string, unknown>,
  defaultAgent: AgentKind | undefined
): { readonly paneId: string; readonly record: PaneStatusRecord } | null {
  const pid = typeof rec.pane_id === "string" ? rec.pane_id.trim() : "";
  if (!pid) return null;

  const rawAgent = typeof rec.agent === "string" ? rec.agent.toLowerCase() : "";
  const agent: AgentKind | undefined =
    rawAgent === "agy" || rawAgent === "claude" || rawAgent === "codex"
      ? rawAgent
      : defaultAgent;

  const formatted = formatModelWithEffort(
    typeof rec.model === "string" ? rec.model : null,
    typeof rec.effort === "string" ? rec.effort : null
  );
  const updatedRaw =
    typeof rec.updated_at === "number" && Number.isFinite(rec.updated_at) && rec.updated_at > 0
      ? rec.updated_at >= 1e12
        ? Math.round(rec.updated_at)
        : Math.round(rec.updated_at * 1000)
      : Date.now();

  return {
    paneId: pid,
    record: {
      model: formatted.model,
      effort: formatted.effort,
      ctxPct: computeContextPct(rec, agent),
      quota5h: parseStrictPct(rec.quota_5h),
      quotaWk: parseStrictPct(rec.quota_wk),
      updatedAt: updatedRaw,
    },
  };
}

function scanStatusDirectory(
  dir: string,
  defaultAgent: AgentKind | undefined,
  out: Map<string, PaneStatusRecord>,
  activePaneIds?: ReadonlySet<string>
): void {
  let dirStat: fs.Stats;
  try {
    dirStat = fs.statSync(dir);
  } catch {
    return;
  }
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return;
  }
  const nowMs = Date.now();
  const prevDirMtime = statusDirMtimeCache.get(dir);
  const dirUnchanged = prevDirMtime !== undefined && prevDirMtime === dirStat.mtimeMs;
  statusDirMtimeCache.set(dir, dirStat.mtimeMs);

  const seenPaths = new Set<string>();
  for (const name of files) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const fullPath = path.join(dir, name);
    seenPaths.add(fullPath);

    const cached = statusFileCache.get(fullPath);
    // When filtering by active panes, avoid even statSync on historical dead status files
    // whose directory has not changed within the restat window.
    if (
      activePaneIds &&
      cached &&
      cached.defaultAgent === defaultAgent &&
      (!cached.paneId || !activePaneIds.has(cached.paneId)) &&
      dirUnchanged &&
      nowMs - cached.checkedAtMs < STATUS_INACTIVE_RESTAT_MS
    ) {
      continue;
    }

    let st: fs.Stats;
    try {
      st = fs.lstatSync(fullPath);
    } catch {
      statusFileCache.delete(fullPath);
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink()) {
      statusFileCache.delete(fullPath);
      continue;
    }

    if (
      cached &&
      cached.dev === st.dev &&
      cached.ino === st.ino &&
      cached.size === st.size &&
      cached.mtimeMs === st.mtimeMs &&
      cached.ctimeMs === st.ctimeMs &&
      cached.defaultAgent === defaultAgent
    ) {
      cached.checkedAtMs = nowMs;
      if (cached.paneId && cached.record && (!activePaneIds || activePaneIds.has(cached.paneId))) {
        out.set(cached.paneId, cached.record);
      }
      continue;
    }

    const loaded = readSmallStatusJsonWithStat(fullPath);
    if (!loaded) {
      statusFileCache.delete(fullPath);
      continue;
    }
    const parsed = loaded.rec ? parsePaneStatusRecord(loaded.rec, defaultAgent) : null;
    if (statusFileCache.size >= STATUS_CACHE_MAX_ENTRIES && !statusFileCache.has(fullPath)) {
      const oldest = statusFileCache.keys().next().value;
      if (oldest !== undefined) statusFileCache.delete(oldest);
    }
    statusFileCache.set(fullPath, {
      dev: loaded.stat.dev,
      ino: loaded.stat.ino,
      size: loaded.stat.size,
      mtimeMs: loaded.stat.mtimeMs,
      ctimeMs: loaded.stat.ctimeMs,
      defaultAgent,
      paneId: parsed?.paneId ?? null,
      record: parsed?.record ?? null,
      checkedAtMs: nowMs,
    });
    if (parsed && (!activePaneIds || activePaneIds.has(parsed.paneId))) {
      out.set(parsed.paneId, parsed.record);
    }
  }

  // Prune deleted files under this directory from the cache
  const dirPrefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
  for (const key of Array.from(statusFileCache.keys())) {
    if (key.startsWith(dirPrefix) && !seenPaths.has(key)) {
      statusFileCache.delete(key);
    }
  }
}

export function clearPaneStatusCache(): void {
  statusFileCache.clear();
  statusDirMtimeCache.clear();
}

/**
 * Read every ~/.desk/agy-status/<pane>.json file WITHOUT expiring idle entries after 120s.
 * Uses 1,000,000-token context window fallback for Gemini 4 Neon when ctx_pct is omitted.
 */
export function readAgyStatusMap(
  deskV1StateDir: string,
  activePaneIds?: ReadonlySet<string>
): Map<string, PaneStatusRecord> {
  const out = new Map<string, PaneStatusRecord>();
  scanStatusDirectory(path.join(deskV1StateDir, "agy-status"), "agy", out, activePaneIds);
  return out;
}

/**
 * Read all pane status files under ~/.desk/ (agy-status plus optional claude-status,
 * codex-status, and pane-status) without expiring idle entries.
 * When `activePaneIds` is provided, historical status files for inactive panes are skipped.
 */
export function readPaneStatusMap(
  deskV1StateDir: string,
  activePaneIds?: ReadonlySet<string>
): Map<string, PaneStatusRecord> {
  const out = new Map<string, PaneStatusRecord>();
  scanStatusDirectory(path.join(deskV1StateDir, "agy-status"), "agy", out, activePaneIds);
  scanStatusDirectory(path.join(deskV1StateDir, "claude-status"), "claude", out, activePaneIds);
  scanStatusDirectory(path.join(deskV1StateDir, "codex-status"), "codex", out, activePaneIds);
  scanStatusDirectory(path.join(deskV1StateDir, "pane-status"), undefined, out, activePaneIds);
  return out;
}

async function isRegularNonSymlinkFileAsync(target: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(target);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function readBoundedSlice(
  handle: fs.promises.FileHandle,
  start: number,
  length: number
): Promise<string> {
  if (length <= 0) return "";
  const buf = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buf, 0, length, start);
  if (bytesRead <= 0) return "";
  const text = buf.subarray(0, bytesRead).toString("utf8");
  if (start > 0) {
    const firstNl = text.indexOf("\n");
    return firstNl >= 0 ? text.slice(firstNl + 1) : text;
  }
  return text;
}

export interface PaneMetadataProbeTarget {
  readonly paneId: string;
  readonly agent: AgentKind;
  readonly status: PaneStatus;
  readonly sessionId: string | null;
  readonly stateSeq: string;
  readonly cwd?: string | null;
  readonly statusFile: PaneStatusRecord | undefined;
}

interface CachedPaneMetadata {
  sessionId: string | null;
  stateSeq: string;
  fetchedAt: number;
  value: PaneStatusRecord;
}

interface CachedTranscriptScan {
  readonly inode: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly headModel: string | null;
  readonly headEffort: string | null;
  readonly parsed: ParsedSessionMeta;
}

export interface PaneMetadataResolverApi {
  readonly resolveForPanes: (
    targets: ReadonlyArray<PaneMetadataProbeTarget>,
    livePaneIds: ReadonlySet<string>
  ) => Promise<ReadonlyMap<string, PaneStatusRecord>>;
}

export function createPaneMetadataResolver(opts: {
  readonly herdrBin: string;
  readonly homeDir?: string;
  readonly clock?: () => number;
  readonly probeBudgetMs?: number;
  readonly readVisibleTerminal?: (paneId: string) => Promise<string | null>;
}): PaneMetadataResolverApi {
  const homeDir = opts.homeDir ?? os.homedir();
  const clock = opts.clock ?? Date.now;
  const probeBudgetMs = opts.probeBudgetMs ?? DEFAULT_PROBE_BUDGET_MS;
  const paneCache = new Map<string, CachedPaneMetadata>();
  const inFlightByPane = new Map<string, Promise<PaneStatusRecord>>();
  const pathCache = new Map<string, { path: string | null; checkedAt: number }>();
  const transcriptCache = new Map<string, CachedTranscriptScan>();

  const readVisibleTerminal =
    opts.readVisibleTerminal ??
    (async (paneId: string): Promise<string | null> => {
      try {
        const { stdout } = await execFileAsync(
          opts.herdrBin,
          ["pane", "read", paneId, "--source", "visible", "--format", "text"],
          { timeout: VISIBLE_READ_TIMEOUT_MS, maxBuffer: 512 * 1024 }
        );
        return stdout;
      } catch {
        return null;
      }
    });

  const resolveTranscriptPathAsync = async (
    agent: AgentKind,
    sessionId: string,
    cwd: string | null | undefined,
    nowMs: number
  ): Promise<string | null> => {
    if (!SESSION_ID_RE.test(sessionId)) return null;
    const key = `${agent}:${sessionId}`;
    const hit = pathCache.get(key);
    if (hit) {
      if (hit.path && (await isRegularNonSymlinkFileAsync(hit.path))) return hit.path;
      if (!hit.path && nowMs - hit.checkedAt < PATH_MISS_TTL_MS) return null;
    }

    let found: string | null = null;
    if (agent === "claude") {
      found = await findClaudeTranscriptPathAsync(homeDir, sessionId, cwd);
    } else if (agent === "codex") {
      found = await findCodexTranscriptPathAsync(homeDir, sessionId);
    }

    if (pathCache.size >= 200) {
      const oldestKey = pathCache.keys().next().value;
      if (oldestKey !== undefined) pathCache.delete(oldestKey);
    }
    pathCache.set(key, { path: found, checkedAt: nowMs });
    return found;
  };

  const readTranscriptMetaAsync = async (
    agent: AgentKind,
    sessionId: string | null,
    cwd: string | null | undefined,
    nowMs: number
  ): Promise<ParsedSessionMeta | null> => {
    if (!sessionId || (agent !== "claude" && agent !== "codex")) return null;
    const tPath = await resolveTranscriptPathAsync(agent, sessionId, cwd, nowMs);
    if (!tPath) return null;

    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(tPath, flags);
    } catch {
      return null;
    }

    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size <= 0) return null;
      const inode = `${st.dev}:${st.ino}`;
      const cacheKey = `${agent}:${sessionId}`;
      const prev = transcriptCache.get(cacheKey);
      if (prev && prev.inode === inode && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
        return prev.parsed;
      }

      const tailLen = Math.min(st.size, TRANSCRIPT_TAIL_BYTES);
      const tailStart = Math.max(0, st.size - tailLen);
      const tailChunk = await readBoundedSlice(handle, tailStart, tailLen);

      let headModel = prev && prev.inode === inode ? prev.headModel : null;
      let headEffort = prev && prev.inode === inode ? prev.headEffort : null;
      const parser = agent === "claude" ? parseClaudeTranscriptMetadata : parseCodexTranscriptMetadata;
      let parsed = parser(tailChunk);

      if (parsed.model === null && tailStart > 0) {
        if (headModel === null) {
          const headLen = Math.min(tailStart, TRANSCRIPT_HEAD_BYTES);
          const headChunk = await readBoundedSlice(handle, 0, headLen);
          const headMeta = parser(headChunk);
          headModel = headMeta.model;
          headEffort = headMeta.effort;
        }
        if (headModel !== null || headEffort !== null) {
          parsed = mergeSessionMetadata(parsed, {
            model: headModel,
            effort: headEffort,
            ctxPct: null,
            quota5h: null,
            quotaWk: null,
          });
        }
      }

      if (transcriptCache.size >= 200) {
        const oldestKey = transcriptCache.keys().next().value;
        if (oldestKey !== undefined) transcriptCache.delete(oldestKey);
      }
      transcriptCache.set(cacheKey, {
        inode,
        size: st.size,
        mtimeMs: st.mtimeMs,
        headModel,
        headEffort,
        parsed,
      });
      return parsed;
    } catch {
      return null;
    } finally {
      await handle.close().catch(() => {});
    }
  };

  const needsRefresh = (
    target: PaneMetadataProbeTarget,
    cached: CachedPaneMetadata | undefined,
    nowMs: number
  ): boolean => {
    if (!cached) return true;
    if (target.sessionId && cached.sessionId && target.sessionId !== cached.sessionId) {
      return true;
    }
    const ageMs = nowMs - cached.fetchedAt;
    if (target.stateSeq && target.stateSeq !== cached.stateSeq) {
      return ageMs >= STATE_CHANGE_DEBOUNCE_MS;
    }
    const hasCore = cached.value.model !== null && cached.value.ctxPct !== null;
    if (!hasCore) {
      return ageMs >= MISSING_DATA_RETRY_MS;
    }
    const ttl =
      target.status === "idle" || target.status === "stopped"
        ? IDLE_REFRESH_TTL_MS
        : ACTIVE_REFRESH_TTL_MS;
    return ageMs >= ttl;
  };

  const probeOne = async (target: PaneMetadataProbeTarget, nowMs: number): Promise<PaneStatusRecord> => {
    const prev = paneCache.get(target.paneId);
    const sameSession = !target.sessionId || !prev?.sessionId || target.sessionId === prev.sessionId;
    const retained: ParsedSessionMeta | null = sameSession && prev ? prev.value : null;

    const sf = target.statusFile;
    if (sf && sf.model !== null && sf.ctxPct !== null) {
      paneCache.set(target.paneId, {
        sessionId: target.sessionId,
        stateSeq: target.stateSeq,
        fetchedAt: nowMs,
        value: sf,
      });
      return sf;
    }

    const visibleRaw = await readVisibleTerminal(target.paneId);
    const fromFooter = visibleRaw ? parseTerminalFooterMetadata(visibleRaw, target.agent) : null;

    const partialMerged = mergeSessionMetadata(sf, fromFooter);
    let fromTranscript: ParsedSessionMeta | null = null;
    if (partialMerged.model === null || partialMerged.ctxPct === null) {
      fromTranscript = await readTranscriptMetaAsync(target.agent, target.sessionId, target.cwd, nowMs);
    }

    const combined = mergeSessionMetadata(fromFooter, fromTranscript);
    const finalMeta = mergeSessionMetadata(sf, combined, retained);
    const record: PaneStatusRecord = {
      model: finalMeta.model,
      effort: finalMeta.effort,
      ctxPct: finalMeta.ctxPct,
      quota5h: finalMeta.quota5h,
      quotaWk: finalMeta.quotaWk,
      updatedAt: sf?.updatedAt ?? nowMs,
    };

    paneCache.set(target.paneId, {
      sessionId: target.sessionId ?? (sameSession ? prev?.sessionId ?? null : null),
      stateSeq: target.stateSeq,
      fetchedAt: nowMs,
      value: record,
    });
    return record;
  };

  const startOrReuseProbe = (target: PaneMetadataProbeTarget, nowMs: number): Promise<PaneStatusRecord> => {
    const existing = inFlightByPane.get(target.paneId);
    if (existing) return existing;
    const p = probeOne(target, nowMs).finally(() => {
      if (inFlightByPane.get(target.paneId) === p) {
        inFlightByPane.delete(target.paneId);
      }
    });
    // Prevent unhandled rejections if a probe finishes after the snapshot budget expires
    p.catch(() => {});
    inFlightByPane.set(target.paneId, p);
    return p;
  };

  const fallbackForTarget = (
    target: PaneMetadataProbeTarget,
    cached: CachedPaneMetadata | undefined
  ): PaneStatusRecord | undefined => {
    if (target.statusFile && cached) {
      return {
        ...mergeSessionMetadata(target.statusFile, cached.value),
        updatedAt: target.statusFile.updatedAt,
      };
    }
    return target.statusFile ?? cached?.value;
  };

  return {
    async resolveForPanes(targets, livePaneIds) {
      const nowMs = clock();
      const out = new Map<string, PaneStatusRecord>();
      const pendingTargets: PaneMetadataProbeTarget[] = [];

      for (const target of targets) {
        if (target.agent !== "claude" && target.agent !== "codex") {
          if (target.statusFile) out.set(target.paneId, target.statusFile);
          continue;
        }
        const cached = paneCache.get(target.paneId);
        const inFlight = inFlightByPane.get(target.paneId);
        if (!inFlight && !needsRefresh(target, cached, nowMs) && cached) {
          const fb = fallbackForTarget(target, cached);
          if (fb) out.set(target.paneId, fb);
          continue;
        }
        // Populate immediate fallback so budget expiration still returns best-known values
        const fb = fallbackForTarget(target, cached);
        if (fb) out.set(target.paneId, fb);
        pendingTargets.push(target);
      }

      if (pendingTargets.length > 0) {
        let timedOut = false;
        const runBatches = async (): Promise<void> => {
          for (let i = 0; i < pendingTargets.length; i += MAX_CONCURRENT_PROBES) {
            const batch = pendingTargets.slice(i, i + MAX_CONCURRENT_PROBES);
            const results = await Promise.all(
              batch.map(async (target) => ({
                paneId: target.paneId,
                rec: await startOrReuseProbe(target, nowMs),
              }))
            );
            if (!timedOut) {
              for (const item of results) {
                out.set(item.paneId, item.rec);
              }
            }
          }
        };

        const batchPromise = runBatches().catch(() => {});
        if (probeBudgetMs > 0 && Number.isFinite(probeBudgetMs)) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            batchPromise,
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                timedOut = true;
                resolve();
              }, probeBudgetMs);
            }),
          ]);
          if (timer !== undefined) clearTimeout(timer);
        } else {
          await batchPromise;
        }
      }

      for (const cachedPaneId of Array.from(paneCache.keys())) {
        if (!livePaneIds.has(cachedPaneId)) {
          paneCache.delete(cachedPaneId);
        }
      }

      return out;
    },
  };
}
