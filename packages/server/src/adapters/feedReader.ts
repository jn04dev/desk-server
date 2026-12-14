import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentKind, FeedItem, PaneStatus } from "@desk-v2/schema";
import { setBoundedMapEntry } from "../memoryGuard.js";
import { isLocalRecord, isPrivatePath } from "../privacy.js";
import type { EventStoreApi } from "../store/sqlite.js";
import { createAgySubagentGuard } from "./agySubagentGuard.js";
import { findClaudeTranscriptPathAsync, findCodexTranscriptPathAsync } from "./claudeTranscriptLookup.js";
import { parseAgyFeedId } from "./feedOrdering.js";
import { extractTranscriptToolStats, type ExtractedTurnToolStats } from "./spaceStateTracker.js";
import {
  adjustAgyBatchTimestamps,
  parseTranscriptLine,
  type ParsedTranscriptEvent,
} from "./transcriptParser.js";
import { createTranscriptWatcher, type WatchedTranscriptTarget } from "./transcriptWatcher.js";

export {
  adjustAgyBatchTimestamps,
  cleanUserText,
  FEED_TRUNCATION_SUFFIX,
  MAX_EVENT_TEXT,
  parseTranscriptLine,
  redactSecrets,
  truncateEventText,
  type ParsedTranscriptEvent,
} from "./transcriptParser.js";

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const FIRST_READ_BYTES = 2_000_000;
const MAX_READ_BYTES = 2_000_000;
export const FEED_READER_FORMAT_VERSION = 2;
const FORMAT_VERSION_KEY = "__format_version__";
export const KEEP_FEED_LINES = 1200;
export const TRIM_THRESHOLD_LINES = 1400;
export const MAX_FEED_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_FEED_FILE_READ_BYTES = 4 * 1024 * 1024;
const MAX_PATH_CACHE_ENTRIES = 512;
const MAX_SEEN_SPACES = 128;
const REPATH_MS = 60_000;
const AGY_REGISTRY_WATCH_TTL_MS = 2_000;

function readBoundedTailSync(filePath: string, maxBytes: number): string | null {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return "";
    const toRead = Math.min(st.size, maxBytes);
    const start = Math.max(0, st.size - toRead);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = fs.readSync(fd, buf, offset, toRead - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = buf.subarray(0, offset).toString("utf8");
    if (start > 0) {
      const firstNl = text.indexOf("\n");
      return firstNl >= 0 ? text.slice(firstNl + 1) : "";
    }
    return text;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

async function readBoundedTailAsync(
  filePath: string,
  maxBytes: number
): Promise<{ readonly size: number; readonly text: string } | null> {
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
    if (st.size <= 0) return { size: 0, text: "" };
    const toRead = Math.min(st.size, maxBytes);
    const start = Math.max(0, st.size - toRead);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buf, offset, toRead - offset, start + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    let text = buf.subarray(0, offset).toString("utf8");
    if (start > 0) {
      const firstNl = text.indexOf("\n");
      text = firstNl >= 0 ? text.slice(firstNl + 1) : "";
    }
    return { size: st.size, text };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

export interface LivePaneSessionRef {
  readonly spaceKey: string;
  readonly paneId: string;
  readonly agent: AgentKind;
  readonly sessionId: string | null;
  readonly cwd: string | null;
  readonly local: boolean;
  readonly isAthena?: boolean;
  readonly focused?: boolean;
  readonly status?: PaneStatus;
  readonly isVoiceActive?: boolean;
}

interface AgySessionRegistryEntry {
  readonly paneId: string;
  readonly sessionId: string;
  readonly transcriptPath: string | null;
  readonly cwd: string | null;
}

interface CachedAgyRegistryFile {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly entry: AgySessionRegistryEntry | null;
}

function createAgySessionsRegistryReader(deskV1StateDir: string): {
  readonly read: (isWatchTrigger: boolean) => Map<string, AgySessionRegistryEntry>;
} {
  const dir = path.join(deskV1StateDir, "agy-sessions");
  const fileCache = new Map<string, CachedAgyRegistryFile>();
  let lastResult = new Map<string, AgySessionRegistryEntry>();
  let lastDirMtimeMs: number | null = null;
  let lastScanMs = 0;

  return {
    read(isWatchTrigger: boolean): Map<string, AgySessionRegistryEntry> {
      let dirStat: fs.Stats;
      try {
        dirStat = fs.statSync(dir);
      } catch {
        fileCache.clear();
        lastResult = new Map();
        lastDirMtimeMs = null;
        return lastResult;
      }
      const nowMs = Date.now();
      if (
        isWatchTrigger &&
        lastDirMtimeMs !== null &&
        lastDirMtimeMs === dirStat.mtimeMs &&
        nowMs - lastScanMs < AGY_REGISTRY_WATCH_TTL_MS
      ) {
        return lastResult;
      }

      let files: string[];
      try {
        files = fs.readdirSync(dir);
      } catch {
        return lastResult;
      }

      const out = new Map<string, AgySessionRegistryEntry>();
      const seenPaths = new Set<string>();
      for (const name of files) {
        if (!name.endsWith(".json")) continue;
        const full = path.join(dir, name);
        seenPaths.add(full);
        try {
          const st = fs.lstatSync(full);
          if (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024) {
            fileCache.delete(full);
            continue;
          }
          const cached = fileCache.get(full);
          if (
            cached &&
            cached.dev === st.dev &&
            cached.ino === st.ino &&
            cached.size === st.size &&
            cached.mtimeMs === st.mtimeMs &&
            cached.ctimeMs === st.ctimeMs
          ) {
            if (cached.entry) out.set(cached.entry.paneId, cached.entry);
            continue;
          }
          const rec = JSON.parse(fs.readFileSync(full, "utf8")) as Record<string, unknown>;
          const paneId = typeof rec.pane_id === "string" ? rec.pane_id : "";
          const sessionId = typeof rec.session_id === "string" ? rec.session_id : "";
          const entry: AgySessionRegistryEntry | null =
            paneId && SESSION_ID_RE.test(sessionId)
              ? {
                  paneId,
                  sessionId,
                  transcriptPath:
                    typeof rec.transcript_path === "string" && path.isAbsolute(rec.transcript_path)
                      ? rec.transcript_path
                      : null,
                  cwd: typeof rec.cwd === "string" ? rec.cwd : null,
                }
              : null;
          fileCache.set(full, {
            dev: st.dev,
            ino: st.ino,
            size: st.size,
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            entry,
          });
          if (entry) out.set(entry.paneId, entry);
        } catch {
          fileCache.delete(full);
          continue;
        }
      }
      for (const key of Array.from(fileCache.keys())) {
        if (!seenPaths.has(key)) fileCache.delete(key);
      }
      lastResult = out;
      lastDirMtimeMs = dirStat.mtimeMs;
      lastScanMs = nowMs;
      return out;
    },
  };
}

function computeWatchPriority(pane: LivePaneSessionRef): number {
  if (pane.isAthena || pane.isVoiceActive) return 100;
  if (pane.focused) return 80;
  if (pane.status === "working") {
    return pane.agent === "agy" ? 60 : 40;
  }
  return 0;
}

export interface FeedReaderApi {
  readonly syncFromPanes: (panes: ReadonlyArray<LivePaneSessionRef>) => Promise<boolean>;
  readonly getFeedPath: (spaceKey: string) => string;
  readonly getWatchedPaths?: () => ReadonlyArray<string>;
  readonly stop?: () => void;
}

export function makeNativeFeedReader(opts: {
  readonly stateDir: string;
  readonly deskV1StateDir: string;
  readonly store: EventStoreApi;
  readonly homeDir?: string;
  readonly onToolStats?: (spaceKey: string, paneId: string, stats: ExtractedTurnToolStats) => void;
  readonly onFastFeedUpdate?: (spaceKeys: ReadonlyArray<string>) => void;
  readonly watchDebounceMs?: number;
  readonly maxWatchers?: number;
}): FeedReaderApi {
  const homeDir = opts.homeDir ?? os.homedir();
  const feedsDir = path.join(opts.stateDir, "feeds");
  const pathCache = new Map<string, { path: string | null; checkedAt: number }>();
  const seenBySpace = new Map<string, Map<string, { len: number; local: boolean }>>();
  const subagentGuard = createAgySubagentGuard({ homeDir });
  const agyRegistryReader = createAgySessionsRegistryReader(opts.deskV1StateDir);
  let syncInFlight: Promise<unknown> | null = null;
  const pendingWatchPanes = new Map<string, LivePaneSessionRef>();
  let watchDrainScheduled = false;
  let stopped = false;
  let formatChecked = false;

  const getFeedPath = (spaceKey: string) => path.join(feedsDir, `${spaceKey}.jsonl`);

  const loadSeenMeta = (spaceKey: string): Map<string, { len: number; local: boolean }> => {
    let map = seenBySpace.get(spaceKey);
    if (map) {
      setBoundedMapEntry(seenBySpace, spaceKey, map, MAX_SEEN_SPACES);
      return map;
    }
    map = new Map<string, { len: number; local: boolean }>();
    const p = getFeedPath(spaceKey);
    const text = readBoundedTailSync(p, MAX_FEED_FILE_READ_BYTES);
    if (text) {
      for (const line of text.split("\n")) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const rec = JSON.parse(line) as { id?: unknown; text?: unknown; local?: unknown };
          if (typeof rec.id === "string") {
            const len = typeof rec.text === "string" ? rec.text.length : 0;
            const recLocal = isLocalRecord(rec);
            const prev = map.get(rec.id);
            map.set(rec.id, {
              len: prev ? Math.max(prev.len, len) : len,
              local: prev ? prev.local || recLocal : recLocal,
            });
          }
        } catch {
          // ignore
        }
      }
    }
    setBoundedMapEntry(seenBySpace, spaceKey, map, MAX_SEEN_SPACES);
    return map;
  };

  const resolveTranscriptPathAsync = async (
    agent: AgentKind,
    sessionId: string,
    agyEntry?: AgySessionRegistryEntry,
    cwd?: string | null
  ): Promise<string | null> => {
    if (!SESSION_ID_RE.test(sessionId)) return null;
    const cacheKey = `${agent}:${sessionId}`;
    const hit = pathCache.get(cacheKey);
    const now = Date.now();
    // Keep a found transcript path cached until it disappears; only re-walk misses after REPATH_MS
    if (hit) {
      if (hit.path && fs.existsSync(hit.path)) return hit.path;
      if (!hit.path && now - hit.checkedAt < REPATH_MS) return null;
    }

    let found: string | null = null;
    if (agent === "agy") {
      if (agyEntry?.transcriptPath && fs.existsSync(agyEntry.transcriptPath)) {
        found = agyEntry.transcriptPath;
      } else {
        const logs = path.join(homeDir, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
        for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
          const candidate = path.join(logs, name);
          if (fs.existsSync(candidate)) {
            found = candidate;
            break;
          }
        }
      }
    } else if (agent === "claude") {
      found = await findClaudeTranscriptPathAsync(homeDir, sessionId, cwd);
    } else if (agent === "codex") {
      found = await findCodexTranscriptPathAsync(homeDir, sessionId);
    }

    setBoundedMapEntry(pathCache, cacheKey, { path: found, checkedAt: now }, MAX_PATH_CACHE_ENTRIES);
    return found;
  };

  const appendEvents = async (
    spaceKey: string,
    paneId: string,
    events: ReadonlyArray<ParsedTranscriptEvent>
  ): Promise<number> => {
    if (events.length === 0) return 0;
    const seen = loadSeenMeta(spaceKey);
    const freshById = new Map<string, FeedItem>();
    for (const ev of events) {
      const diskPrev = seen.get(ev.id);
      const batchPrev = freshById.get(ev.id);
      const effectivePrevLen = Math.max(diskPrev?.len ?? -1, batchPrev?.text.length ?? -1);
      if (effectivePrevLen >= ev.text.length) continue;
      // Preserve fail-closed local=true if any previously cached or batched copy was marked local
      const effectiveLocal = (diskPrev?.local ?? false) || (batchPrev?.local ?? false) || ev.local;
      freshById.set(ev.id, {
        id: ev.id,
        paneId,
        role: ev.role,
        text: ev.text,
        at: ev.at,
        local: effectiveLocal,
      });
    }
    const fresh = Array.from(freshById.values());
    if (fresh.length === 0) return 0;

    await fs.promises.mkdir(feedsDir, { recursive: true, mode: 0o700 });
    const feedPath = getFeedPath(spaceKey);
    // Mark native records as pre-sanitized (_s: 1) since transcriptParser.ts:263-264 already runs
    // redactSecrets + stripAnsi + sanitizeForDisplay + truncateEventText before writing.
    const payload = fresh.map((item) => JSON.stringify({ ...item, _s: 1 })).join("\n") + "\n";

    let fileSizeAfterWrite = 0;
    const fd = fs.openSync(feedPath, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
    try {
      fs.writeSync(fd, payload, null, "utf8");
      fileSizeAfterWrite = fs.fstatSync(fd).size;
    } finally {
      fs.closeSync(fd);
    }

    // Record ID lengths + local flag ONLY after writeSync succeeds so a failed write is retried
    for (const item of fresh) {
      const prev = seen.get(item.id);
      seen.set(item.id, {
        len: prev ? Math.max(prev.len, item.text.length) : item.text.length,
        local: prev ? prev.local || item.local : item.local,
      });
    }

    // Trim oversized feed files atomically (bounded tail read) when either unique IDs OR file bytes exceed limits
    if (seen.size > TRIM_THRESHOLD_LINES || fileSizeAfterWrite > MAX_FEED_FILE_BYTES) {
      try {
        const tail = await readBoundedTailAsync(feedPath, MAX_FEED_FILE_READ_BYTES);
        if (tail) {
          const allLines = tail.text
            .split("\n")
            .filter((l) => l.trim().length > 0);
          if (allLines.length > TRIM_THRESHOLD_LINES || tail.size > MAX_FEED_FILE_BYTES) {
            const targetLines = tail.size > MAX_FEED_FILE_BYTES
              ? Math.min(KEEP_FEED_LINES, Math.max(200, Math.floor(allLines.length * 0.75)))
              : KEEP_FEED_LINES;
            const kept = allLines.slice(-targetLines);
            const tmp = `${feedPath}.tmp-${process.pid}`;
            await fs.promises.writeFile(tmp, kept.join("\n") + "\n", { mode: 0o600 });
            await fs.promises.rename(tmp, feedPath);
            const rebuilt = new Map<string, { len: number; local: boolean }>();
            for (const l of kept) {
              try {
                const rec = JSON.parse(l) as { id?: unknown; text?: unknown; local?: unknown };
                if (typeof rec.id === "string") {
                  const len = typeof rec.text === "string" ? rec.text.length : 0;
                  const recLocal = isLocalRecord(rec);
                  const prev = rebuilt.get(rec.id);
                  rebuilt.set(rec.id, {
                    len: prev ? Math.max(prev.len, len) : len,
                    local: prev ? prev.local || recLocal : recLocal,
                  });
                }
              } catch {
                // ignore
              }
            }
            setBoundedMapEntry(seenBySpace, spaceKey, rebuilt, MAX_SEEN_SPACES);
          }
        }
      } catch {
        // non-fatal; keep full file
      }
    }

    return fresh.length;
  };

  const syncBatchInternal = async (
    panes: ReadonlyArray<LivePaneSessionRef>,
    isWatchTrigger: boolean
  ): Promise<{ readonly anyWritten: boolean; readonly writtenSpaceKeys: ReadonlyArray<string> }> => {
    if (stopped || panes.length === 0) return { anyWritten: false, writtenSpaceKeys: [] };
    let anyWritten = false;
    const writtenSpaceKeys = new Set<string>();
    const watchTargets: WatchedTranscriptTarget[] = [];

    if (!formatChecked) {
      formatChecked = true;
      const fmt = opts.store.getTranscriptOffset(FORMAT_VERSION_KEY);
      if (!fmt || fmt.byteOffset < FEED_READER_FORMAT_VERSION) {
        opts.store.clearTranscriptOffsets();
        opts.store.setTranscriptOffset(FORMAT_VERSION_KEY, "format", FEED_READER_FORMAT_VERSION);
      }
    }
    const hasAgyPane = panes.some((p) => p.agent === "agy");
    const agyReg = hasAgyPane ? agyRegistryReader.read(isWatchTrigger) : new Map<string, AgySessionRegistryEntry>();
    const knownAgyRoots = hasAgyPane ? new Set<string>(subagentGuard.getKnownRootSessionIds()) : new Set<string>();
    if (hasAgyPane) {
      for (const entry of agyReg.values()) {
        knownAgyRoots.add(entry.sessionId);
      }
      for (const p of panes) {
        if (p.agent === "agy" && p.sessionId) knownAgyRoots.add(p.sessionId);
      }
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

    for (const pane of panes) {
      if (pane.agent !== "agy" && pane.agent !== "claude" && pane.agent !== "codex") continue;
      let agyEntry = pane.agent === "agy" ? agyReg.get(pane.paneId) : undefined;
      let sid = pane.sessionId ?? agyEntry?.sessionId ?? null;
      if (pane.agent === "agy") {
        const resolved = subagentGuard.resolveEffectiveSession({
          paneId: pane.paneId,
          candidateSessionId: sid,
          transcriptPath: agyEntry?.transcriptPath ?? null,
          cwd: agyEntry?.cwd ?? null,
          knownRootSessionIds: knownAgyRoots,
        });
        if (!resolved) continue;
        sid = resolved.sessionId;
        agyEntry = {
          paneId: pane.paneId,
          sessionId: resolved.sessionId,
          transcriptPath: resolved.transcriptPath,
          cwd: resolved.cwd,
        };
      }
      if (!sid) continue;

      const transcriptPath = await resolveTranscriptPathAsync(pane.agent, sid, agyEntry, pane.cwd);
      if (!transcriptPath) continue;

      if (!isWatchTrigger) {
        const priority = computeWatchPriority(pane);
        if (priority > 0) {
          watchTargets.push({ pane, transcriptPath, priority });
        }
      }

      let handle: fs.promises.FileHandle;
      try {
        handle = await fs.promises.open(transcriptPath, flags);
      } catch {
        continue;
      }

      try {
        const st = await handle.stat();
        if (!st.isFile()) continue;
        const inode = `${st.dev}:${st.ino}`;
        const sessionKey = `${pane.agent}:${sid}`;
        const saved = opts.store.getTranscriptOffset(sessionKey);

        let start = 0;
        let skipPartialFirst = false;
        const isLiveTail = Boolean(saved && saved.inode === inode && saved.byteOffset <= st.size);
        if (!isLiveTail) {
          start = Math.max(0, st.size - FIRST_READ_BYTES);
          skipPartialFirst = start > 0;
        } else {
          start = saved!.byteOffset;
        }

        if (start >= st.size) continue;

        const available = st.size - start;
        if (available > MAX_READ_BYTES) {
          start = st.size - MAX_READ_BYTES;
          skipPartialFirst = true;
        }
        const toRead = Math.min(MAX_READ_BYTES, st.size - start);
        const buf = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await handle.read(buf, 0, toRead, start);
        if (bytesRead <= 0) continue;

        const slice = buf.subarray(0, bytesRead);
        const lastNl = slice.lastIndexOf(0x0a);
        if (lastNl < 0) {
          // If a single oversized line exceeds the read window, advance past it so tailing never stalls
          if (toRead >= MAX_READ_BYTES || (!saved && toRead >= FIRST_READ_BYTES)) {
            opts.store.setTranscriptOffset(sessionKey, inode, start + bytesRead);
          }
          continue;
        }

        const completeChunk = slice.subarray(0, lastNl).toString("utf8");
        const nextOffset = start + lastNl + 1;
        const rawLines = completeChunk.split("\n");
        const linesToParse = skipPartialFirst ? rawLines.slice(1) : rawLines;

        const fallbackIso = new Date(st.mtimeMs).toISOString();
        const effectiveLocal = pane.local || isPrivatePath(pane.cwd) || isPrivatePath(agyEntry?.cwd);
        const effectiveCwd = effectiveLocal ? null : (pane.cwd ?? agyEntry?.cwd ?? null);
        let parsedEvents: ParsedTranscriptEvent[] = [];
        let lastNonEmptyLineProducedA = false;
        for (const l of linesToParse) {
          const hasContent = l.trim().length > 0;
          const evs = parseTranscriptLine(l, pane.agent, effectiveLocal, fallbackIso, sid);
          if (hasContent) {
            const lastEv = evs.length > 0 ? evs[evs.length - 1] : null;
            lastNonEmptyLineProducedA = Boolean(lastEv && parseAgyFeedId(lastEv.id)?.kind === "a");
          }
          if (evs.length > 0) parsedEvents.push(...evs);
          if (opts.onToolStats) {
            const toolStats = extractTranscriptToolStats(l, pane.agent, effectiveCwd, st.mtimeMs, sid);
            if (toolStats) {
              opts.onToolStats(pane.spaceKey, pane.paneId, toolStats);
            }
          }
        }
        if (pane.agent === "agy") {
          const allowMtimeAdvance = isLiveTail && lastNonEmptyLineProducedA && nextOffset === st.size;
          parsedEvents = adjustAgyBatchTimestamps(parsedEvents, allowMtimeAdvance, st.mtimeMs);
        }

        const written = await appendEvents(pane.spaceKey, pane.paneId, parsedEvents);
        if (written > 0) {
          anyWritten = true;
          writtenSpaceKeys.add(pane.spaceKey);
        }
        opts.store.setTranscriptOffset(sessionKey, inode, nextOffset);
      } finally {
        await handle.close();
      }
    }

    if (!isWatchTrigger && watcher) {
      watcher.reconcile(watchTargets);
    }
    return { anyWritten, writtenSpaceKeys: Array.from(writtenSpaceKeys) };
  };

  const runSerialized = async (
    panes: ReadonlyArray<LivePaneSessionRef>,
    isWatchTrigger: boolean
  ): Promise<{ readonly anyWritten: boolean; readonly writtenSpaceKeys: ReadonlyArray<string> }> => {
    while (syncInFlight) {
      await syncInFlight;
    }
    if (stopped || panes.length === 0) {
      return { anyWritten: false, writtenSpaceKeys: [] };
    }
    const task = syncBatchInternal(panes, isWatchTrigger);
    syncInFlight = task.then(
      () => undefined,
      () => undefined
    );
    try {
      return await task;
    } finally {
      syncInFlight = null;
      if (!stopped && pendingWatchPanes.size > 0 && !watchDrainScheduled) {
        scheduleWatchDrain();
      }
    }
  };

  const scheduleWatchDrain = () => {
    if (stopped || watchDrainScheduled || pendingWatchPanes.size === 0) return;
    watchDrainScheduled = true;
    void (async () => {
      try {
        while (!stopped && pendingWatchPanes.size > 0) {
          const batch = Array.from(pendingWatchPanes.values());
          pendingWatchPanes.clear();
          const res = await runSerialized(batch, true);
          if (!stopped && res.writtenSpaceKeys.length > 0) {
            opts.onFastFeedUpdate?.(res.writtenSpaceKeys);
          }
        }
      } catch {
        // non-fatal; 2.5s poll fallback remains active
      } finally {
        watchDrainScheduled = false;
        if (!stopped && pendingWatchPanes.size > 0) {
          scheduleWatchDrain();
        }
      }
    })();
  };

  const watcher = opts.onFastFeedUpdate
    ? createTranscriptWatcher({
        debounceMs: opts.watchDebounceMs,
        maxWatchers: opts.maxWatchers,
        onPathsChanged: (targets) => {
          if (stopped || targets.length === 0) return;
          // Bounded O(1) coalescing: merge into a single pending pane map instead of stacking promises
          for (const t of targets) {
            pendingWatchPanes.set(t.pane.paneId, t.pane);
          }
          scheduleWatchDrain();
        },
      })
    : null;

  return {
    getFeedPath,
    getWatchedPaths: () => watcher?.getWatchedPaths() ?? [],
    stop() {
      stopped = true;
      pendingWatchPanes.clear();
      watcher?.stop();
    },

    async syncFromPanes(panes) {
      // Full poll supersedes any queued watch targets for panes covered in this poll
      for (const p of panes) {
        pendingWatchPanes.delete(p.paneId);
      }
      const res = await runSerialized(panes, false);
      return res.anyWritten;
    },
  };
}
