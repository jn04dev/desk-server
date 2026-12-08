import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentKind, PaneStatus } from "@desk-v2/schema";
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

export * from "./sessionMetadataParsers.js";

const execFileAsync = promisify(execFile);

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STATUS_FILE_MAX_BYTES = 64 * 1024;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const TRANSCRIPT_HEAD_BYTES = 512 * 1024;
const MAX_CLAUDE_PROJECT_DIRS = 500;
const MAX_CODEX_DAY_DIRS = 400;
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

function readSmallStatusJson(filePath: string): Record<string, unknown> | null {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > STATUS_FILE_MAX_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    const bytesRead = fs.readSync(fd, buf, 0, st.size, 0);
    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function scanStatusDirectory(
  dir: string,
  defaultAgent: AgentKind | undefined,
  out: Map<string, PaneStatusRecord>
): void {
  if (!fs.existsSync(dir)) return;
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of files) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const rec = readSmallStatusJson(path.join(dir, name));
    if (!rec) continue;
    const pid = typeof rec.pane_id === "string" ? rec.pane_id.trim() : "";
    if (!pid) continue;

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

    out.set(pid, {
      model: formatted.model,
      effort: formatted.effort,
      ctxPct: computeContextPct(rec, agent),
      quota5h: parseStrictPct(rec.quota_5h),
      quotaWk: parseStrictPct(rec.quota_wk),
      updatedAt: updatedRaw,
    });
  }
}

/**
 * Read every ~/.desk/agy-status/<pane>.json file WITHOUT expiring idle entries after 120s.
 * Uses 1,000,000-token context window fallback for Gemini 4 Neon when ctx_pct is omitted.
 */
export function readAgyStatusMap(deskV1StateDir: string): Map<string, PaneStatusRecord> {
  const out = new Map<string, PaneStatusRecord>();
  scanStatusDirectory(path.join(deskV1StateDir, "agy-status"), "agy", out);
  return out;
}

/**
 * Read all pane status files under ~/.desk/ (agy-status plus optional claude-status,
 * codex-status, and pane-status) without expiring idle entries.
 */
export function readPaneStatusMap(deskV1StateDir: string): Map<string, PaneStatusRecord> {
  const out = new Map<string, PaneStatusRecord>();
  scanStatusDirectory(path.join(deskV1StateDir, "agy-status"), "agy", out);
  scanStatusDirectory(path.join(deskV1StateDir, "claude-status"), "claude", out);
  scanStatusDirectory(path.join(deskV1StateDir, "codex-status"), "codex", out);
  scanStatusDirectory(path.join(deskV1StateDir, "pane-status"), undefined, out);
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

/**
 * Encode a working directory into Claude Code's ~/.claude/projects/<dir> slug
 * (e.g. "/Users/alice/Code/desk-v2" -> "-Users-alice-Code-desk-v2").
 */
export function encodeClaudeProjectDirName(cwd: string): string | null {
  const trimmed = cwd.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  const slug = trimmed.replace(/[^A-Za-z0-9-]/g, "-");
  return slug && slug !== "." && slug !== ".." ? slug : null;
}

/**
 * Locate a Claude session transcript directly via encoded cwd first (O(1)),
 * then fall back to checking direct `<sid>.jsonl` stat across project directories
 * sorted by newest directory mtime without ever enumerating thousands of old session files.
 */
async function findClaudeTranscriptPathAsync(
  homeDir: string,
  sessionId: string,
  cwd: string | null | undefined
): Promise<string | null> {
  const projectsRoot = path.join(homeDir, ".claude", "projects");
  const fileName = `${sessionId}.jsonl`;

  if (cwd) {
    const encoded = encodeClaudeProjectDirName(cwd);
    if (encoded) {
      const direct = path.join(projectsRoot, encoded, fileName);
      if (await isRegularNonSymlinkFileAsync(direct)) return direct;
    }
  }

  let dirEntries: fs.Dirent[];
  try {
    dirEntries = await fs.promises.readdir(projectsRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  const dirsWithMtime: Array<{ readonly full: string; readonly mtimeMs: number }> = [];
  for (const entry of dirEntries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const full = path.join(projectsRoot, entry.name);
    try {
      const st = await fs.promises.lstat(full);
      if (st.isDirectory()) {
        dirsWithMtime.push({ full, mtimeMs: st.mtimeMs });
      }
    } catch {
      // ignore unreadable entry
    }
  }
  dirsWithMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const dir of dirsWithMtime.slice(0, MAX_CLAUDE_PROJECT_DIRS)) {
    const candidate = path.join(dir.full, fileName);
    if (await isRegularNonSymlinkFileAsync(candidate)) return candidate;
  }
  return null;
}

/**
 * Locate a Codex rollout transcript by walking ~/.codex/sessions/YYYY/MM/DD in
 * reverse chronological order (newest date folders first) and stopping at the first match.
 */
async function findCodexTranscriptPathAsync(homeDir: string, sessionId: string): Promise<string | null> {
  const sessionsRoot = path.join(homeDir, ".codex", "sessions");
  const suffix = `-${sessionId}.jsonl`;

  const listSubdirsDesc = async (dir: string): Promise<string[]> => {
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      return entries
        .filter((e) => !e.isSymbolicLink() && e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a));
    } catch {
      return [];
    }
  };

  let daysScanned = 0;
  for (const year of await listSubdirsDesc(sessionsRoot)) {
    const yearDir = path.join(sessionsRoot, year);
    for (const month of await listSubdirsDesc(yearDir)) {
      const monthDir = path.join(yearDir, month);
      for (const day of await listSubdirsDesc(monthDir)) {
        if (daysScanned >= MAX_CODEX_DAY_DIRS) return null;
        daysScanned++;
        const dayDir = path.join(monthDir, day);
        let files: fs.Dirent[];
        try {
          files = await fs.promises.readdir(dayDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const f of files) {
          if (f.isSymbolicLink() || !f.isFile()) continue;
          if (!f.name.startsWith("rollout-") || !f.name.endsWith(suffix)) continue;
          const candidate = path.join(dayDir, f.name);
          if (await isRegularNonSymlinkFileAsync(candidate)) return candidate;
        }
      }
    }
  }
  return null;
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
