import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AgentKind,
  FeedItem,
  PaneStatus,
  Space,
  TurnReceipt,
} from "@desk-v2/schema";
import { setBoundedMapEntry } from "../memoryGuard.js";
import {
  isLocalRecord,
  isPrivatePath,
  sanitizeForDisplay,
  stripAnsi,
} from "../privacy.js";
import type { EventStoreApi } from "../store/sqlite.js";
import { DEFAULT_FEED_WINDOW_ITEMS, orderAndCoalesceFeed } from "./feedOrdering.js";
import { readGitHeadBranch } from "./gitHeadBranch.js";

const execFileAsync = promisify(execFile);

const GIT_BRANCH_TTL_MS = 15_000;
const GIT_BRANCH_TIMEOUT_MS = 2_000;
const MAX_LAST_LINE_CHARS = 120;
const MAX_FILES_TOUCHED = 20;
const MAX_UNSAVED_RECEIPTS_PER_SPACE = 10;
const MAX_BUFFERED_TOOL_EVENTS = 120;
const MAX_GIT_CACHE_ENTRIES = 256;
const MAX_TOOL_BUFFER_PANES = 256;
const MAX_TRACKED_SPACES = 128;
const TOOL_BUFFER_WINDOW_MS = 30 * 60_000;
const MIN_EMPTY_TURN_DURATION_MS = 500;

const FENCE_RE = /```[\s\S]*?```/g;
const TABLE_RE = /(?:^[ \t]*\|.*\|[ \t]*$\n?){2,}/gm;
const LINK_RE = /\[([^\]\n]+)\]\((?:[^)\s]+)\)/g;
const MD_LINE_PREFIX_RE = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+|\d+\.[ \t]+)/g;
const MD_INLINE_RE = /[*_`~]+/g;
const WHITESPACE_RE = /\s+/g;

export interface ExtractedTurnToolStats {
  readonly toolCount: number;
  readonly toolKeys: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly hasDiffStats: boolean;
  readonly hasPrivatePath: boolean;
  readonly atMs: number;
}

/**
 * Extract the newest assistant message as a single normalized line <= maxChars (default 120),
 * stripping ANSI, bidi, secrets, markdown syntax, and newlines. Returns null if unavailable.
 */
export function extractLastLine(
  feed: ReadonlyArray<FeedItem>,
  maxChars = MAX_LAST_LINE_CHARS,
  opts: { readonly includeLocal?: boolean } = {}
): string | null {
  const includeLocal = opts.includeLocal === true;
  for (let i = feed.length - 1; i >= 0; i--) {
    const item = feed[i];
    if (!item || item.role !== "assistant") continue;
    if (!includeLocal && isLocalRecord(item)) continue;
    const cleaned = sanitizeForDisplay(stripAnsi(item.text))
      .replace(FENCE_RE, " ")
      .replace(TABLE_RE, " ")
      .replace(LINK_RE, "$1")
      .replace(MD_LINE_PREFIX_RE, " ")
      .replace(MD_INLINE_RE, "")
      .replace(/\u2014/g, ", ")
      .replace(WHITESPACE_RE, " ")
      .trim();
    if (!cleaned) continue;
    if (cleaned.length <= maxChars) return cleaned;
    const budget = Math.max(1, maxChars - 3);
    const slice = cleaned.slice(0, budget);
    const lastSpace = slice.lastIndexOf(" ");
    const cut = lastSpace >= Math.floor(budget * 0.5) ? slice.slice(0, lastSpace) : slice;
    return `${cut.replace(/[ ,;:.]+$/, "")}...`.slice(0, maxChars);
  }
  return null;
}

function countTextLines(text: string): number {
  if (!text) return 0;
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (!trimmed) return 0;
  return trimmed.split("\n").length;
}

function computeLineEditDelta(
  oldText: string,
  newText: string
): { readonly added: number; readonly removed: number } {
  const oldLines = oldText === "" ? [] : oldText.split("\n");
  const newLines = newText === "" ? [] : newText.split("\n");
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  return {
    removed: Math.max(0, oldLines.length - prefix - suffix),
    added: Math.max(0, newLines.length - prefix - suffix),
  };
}

function formatTouchedFile(rawPath: string, cwd: string | null): string | null {
  const clean = sanitizeForDisplay(rawPath).trim();
  if (!clean || isPrivatePath(clean)) return null;
  const normalized = clean.replace(/\\/g, "/");
  if (cwd) {
    const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normCwd && normalized.startsWith(`${normCwd}/`)) {
      const rel = normalized.slice(normCwd.length + 1);
      if (rel && rel.length <= 64) return rel;
    }
  }
  const base = path.posix.basename(normalized.replace(/\/+$/, ""));
  return base ? base.slice(0, 64) : null;
}

function parseCodexApplyPatch(
  patchText: string,
  cwd: string | null
): {
  readonly files: string[];
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly hasPrivatePath: boolean;
} {
  const files: string[] = [];
  let linesAdded = 0;
  let linesRemoved = 0;
  let hasPrivatePath = false;
  for (const line of patchText.split("\n")) {
    const fileMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/.exec(line.trim());
    if (fileMatch) {
      const p = fileMatch[1]!.trim();
      if (isPrivatePath(p)) {
        hasPrivatePath = true;
      } else {
        const formatted = formatTouchedFile(p, cwd);
        if (formatted) files.push(formatted);
      }
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      linesAdded++;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      linesRemoved++;
    }
  }
  return { files, linesAdded, linesRemoved, hasPrivatePath };
}

function extractFilePathsFromArgs(
  args: Record<string, unknown>,
  cwd: string | null
): { readonly files: string[]; readonly hasPrivatePath: boolean } {
  const files: string[] = [];
  let hasPrivatePath = false;
  for (const key of ["Path", "TargetFile", "AbsolutePath", "ScriptPath", "FilePath", "file_path", "path", "notebook_path"]) {
    const val = args[key];
    if (typeof val !== "string" || !val.trim()) continue;
    if (isPrivatePath(val)) {
      hasPrivatePath = true;
      continue;
    }
    const formatted = formatTouchedFile(val, cwd);
    if (formatted) files.push(formatted);
  }
  return { files, hasPrivatePath };
}

/**
 * Extract tool counts, touched files, and line edit stats from a single JSONL transcript line
 * across Antigravity (`agy`), Claude Code (`claude`), and Codex (`codex`).
 */
export function extractTranscriptToolStats(
  line: string,
  agent: AgentKind,
  cwd: string | null,
  fallbackMs = Date.now(),
  sessionId = ""
): ExtractedTurnToolStats | null {
  if (!line.trim().startsWith("{")) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;

  const parseTs = (raw: unknown): number => {
    if (typeof raw !== "string") return fallbackMs;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : fallbackMs;
  };

  if (agent === "agy") {
    if (rec.type !== "PLANNER_RESPONSE" || !Array.isArray(rec.tool_calls) || rec.tool_calls.length === 0) {
      return null;
    }
    const step = typeof rec.step_index === "number" ? String(rec.step_index) : "";
    const atMs = parseTs(rec.created_at);
    let toolCount = 0;
    const toolKeys: string[] = [];
    const files: string[] = [];
    let linesAdded = 0;
    let linesRemoved = 0;
    let hasDiffStats = false;
    let hasPrivatePath = false;

    for (let i = 0; i < rec.tool_calls.length; i++) {
      const tc = rec.tool_calls[i];
      if (!tc || typeof tc !== "object") continue;
      const call = tc as Record<string, unknown>;
      const name = typeof call.name === "string" ? call.name.trim() : "";
      if (!name) continue;
      toolCount++;
      toolKeys.push(step ? `agy:${sessionId}:${step}:${i}:${name}` : `agy:${sessionId}:${atMs}:${i}:${name}`);
      const args = call.args && typeof call.args === "object" && !Array.isArray(call.args)
        ? (call.args as Record<string, unknown>)
        : null;
      if (!args) continue;

      const extracted = extractFilePathsFromArgs(args, cwd);
      if (extracted.hasPrivatePath) hasPrivatePath = true;
      files.push(...extracted.files);

      if (typeof args.Target === "string" && typeof args.Replacement === "string") {
        const d = computeLineEditDelta(args.Target, args.Replacement);
        linesAdded += d.added;
        linesRemoved += d.removed;
        hasDiffStats = true;
      } else if (typeof args.TargetContent === "string" && typeof args.ReplacementContent === "string") {
        const d = computeLineEditDelta(args.TargetContent, args.ReplacementContent);
        linesAdded += d.added;
        linesRemoved += d.removed;
        hasDiffStats = true;
      } else if (Array.isArray(args.ReplacementChunks)) {
        for (const ch of args.ReplacementChunks) {
          if (!ch || typeof ch !== "object") continue;
          const chunk = ch as Record<string, unknown>;
          if (typeof chunk.TargetContent === "string" && typeof chunk.ReplacementContent === "string") {
            const d = computeLineEditDelta(chunk.TargetContent, chunk.ReplacementContent);
            linesAdded += d.added;
            linesRemoved += d.removed;
            hasDiffStats = true;
          }
        }
      } else if (
        (name === "write_file" || name === "write_to_file") &&
        (typeof args.Content === "string" || typeof args.CodeContent === "string")
      ) {
        const content = typeof args.Content === "string" ? args.Content : String(args.CodeContent);
        linesAdded += countTextLines(content);
        hasDiffStats = true;
      }
    }

    if (toolCount === 0) return null;
    return { toolCount, toolKeys, files, linesAdded, linesRemoved, hasDiffStats, hasPrivatePath, atMs };
  }

  if (agent === "claude") {
    if (rec.type !== "assistant") return null;
    const msg = rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>) : null;
    if (!msg || !Array.isArray(msg.content)) return null;
    const atMs = parseTs(rec.timestamp);
    const recCwd = typeof rec.cwd === "string" ? rec.cwd : cwd;
    let toolCount = 0;
    const toolKeys: string[] = [];
    const files: string[] = [];
    let linesAdded = 0;
    let linesRemoved = 0;
    let hasDiffStats = false;
    let hasPrivatePath = typeof rec.cwd === "string" && isPrivatePath(rec.cwd);

    for (let i = 0; i < msg.content.length; i++) {
      const b = msg.content[i];
      if (!b || typeof b !== "object") continue;
      const block = b as Record<string, unknown>;
      if (block.type !== "tool_use") continue;
      const name = typeof block.name === "string" ? block.name.trim() : "";
      if (!name) continue;
      const bid = typeof block.id === "string" && block.id ? block.id : `${String(rec.uuid ?? atMs)}:${i}`;
      toolCount++;
      toolKeys.push(`claude:${bid}`);
      const inp = block.input && typeof block.input === "object" && !Array.isArray(block.input)
        ? (block.input as Record<string, unknown>)
        : null;
      if (!inp) continue;

      const extracted = extractFilePathsFromArgs(inp, recCwd);
      if (extracted.hasPrivatePath) hasPrivatePath = true;
      files.push(...extracted.files);

      if (typeof inp.old_string === "string" && typeof inp.new_string === "string") {
        const d = computeLineEditDelta(inp.old_string, inp.new_string);
        linesAdded += d.added;
        linesRemoved += d.removed;
        hasDiffStats = true;
      } else if (Array.isArray(inp.edits)) {
        for (const ed of inp.edits) {
          if (!ed || typeof ed !== "object") continue;
          const edit = ed as Record<string, unknown>;
          if (typeof edit.old_string === "string" && typeof edit.new_string === "string") {
            const d = computeLineEditDelta(edit.old_string, edit.new_string);
            linesAdded += d.added;
            linesRemoved += d.removed;
            hasDiffStats = true;
          }
        }
      } else if (name === "Write" && typeof inp.content === "string") {
        linesAdded += countTextLines(inp.content);
        hasDiffStats = true;
      }
    }

    if (toolCount === 0) return null;
    return { toolCount, toolKeys, files, linesAdded, linesRemoved, hasDiffStats, hasPrivatePath, atMs };
  }

  if (agent === "codex") {
    if (rec.type !== "response_item") return null;
    const payload = rec.payload && typeof rec.payload === "object" ? (rec.payload as Record<string, unknown>) : null;
    if (!payload) return null;
    if (payload.type !== "function_call" && payload.type !== "custom_tool_call") return null;
    const name = typeof payload.name === "string" ? payload.name.trim() : "";
    if (!name) return null;
    const atMs = parseTs(rec.timestamp);
    const callId = typeof payload.call_id === "string" && payload.call_id
      ? payload.call_id
      : typeof payload.id === "string" && payload.id
      ? payload.id
      : `${atMs}:${name}`;
    const files: string[] = [];
    let linesAdded = 0;
    let linesRemoved = 0;
    let hasDiffStats = false;
    let hasPrivatePath = false;

    if (name === "apply_patch" && typeof payload.input === "string") {
      const parsed = parseCodexApplyPatch(payload.input, cwd);
      files.push(...parsed.files);
      linesAdded = parsed.linesAdded;
      linesRemoved = parsed.linesRemoved;
      hasPrivatePath = parsed.hasPrivatePath;
      hasDiffStats = true;
    } else if (typeof payload.arguments === "string") {
      try {
        const parsedArgs = JSON.parse(payload.arguments) as Record<string, unknown>;
        if (parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)) {
          const extracted = extractFilePathsFromArgs(parsedArgs, cwd);
          files.push(...extracted.files);
          hasPrivatePath = extracted.hasPrivatePath;
        }
      } catch {
        // ignore unparseable tool args
      }
    }

    return {
      toolCount: 1,
      toolKeys: [`codex:${callId}`],
      files,
      linesAdded,
      linesRemoved,
      hasDiffStats,
      hasPrivatePath,
      atMs,
    };
  }

  return null;
}

export function formatTurnReceiptSummary(receipt: TurnReceipt): string {
  const parts: string[] = ["Turn complete"];
  if (typeof receipt.durationMs === "number" && Number.isFinite(receipt.durationMs) && receipt.durationMs >= 0) {
    const secs = Math.round(receipt.durationMs / 1000);
    if (secs >= 60) {
      const mins = Math.floor(secs / 60);
      const rem = secs % 60;
      parts.push(rem > 0 ? `${mins}m ${rem}s` : `${mins}m`);
    } else {
      parts.push(`${Math.max(1, secs)}s`);
    }
  }
  if (receipt.toolCount > 0) {
    parts.push(`${receipt.toolCount} ${receipt.toolCount === 1 ? "tool" : "tools"}`);
  }
  if (receipt.filesTouched.length > 0) {
    parts.push(`${receipt.filesTouched.length} ${receipt.filesTouched.length === 1 ? "file" : "files"}`);
  }
  if (
    receipt.linesAdded !== null &&
    receipt.linesRemoved !== null &&
    (receipt.linesAdded > 0 || receipt.linesRemoved > 0)
  ) {
    parts.push(`+${receipt.linesAdded}/-${receipt.linesRemoved}`);
  }
  return parts.join(" · ");
}

export interface GitBranchCacheApi {
  readonly get: (cwd: string | null | undefined) => string | null;
  readonly flushPending: () => Promise<void>;
}

async function defaultResolveGitBranch(cwd: string): Promise<string | null> {
  try {
    // Spawning is synchronous on the main thread and every Space expires in the same tick, so git
    // itself is only the fallback for layouts the file reader does not recognise.
    let head = await readGitHeadBranch(cwd);
    if (head === undefined) {
      const { stdout } = await execFileAsync(
        "git",
        ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"],
        { timeout: GIT_BRANCH_TIMEOUT_MS, maxBuffer: 64 * 1024 }
      );
      head = stdout;
    }
    const branch = head ? sanitizeForDisplay(stripAnsi(head)).trim() : null;
    return branch || null;
  } catch {
    return null;
  }
}

export function createGitBranchCache(opts: {
  readonly ttlMs?: number;
  readonly clock?: () => number;
  readonly resolver?: (cwd: string) => Promise<string | null>;
  readonly onResolved?: () => void;
} = {}): GitBranchCacheApi {
  const ttlMs = opts.ttlMs ?? GIT_BRANCH_TTL_MS;
  const clock = opts.clock ?? Date.now;
  const resolver = opts.resolver ?? defaultResolveGitBranch;
  const entries = new Map<string, { branch: string | null; fetchedAt: number; inFlight: boolean }>();
  const pending = new Set<Promise<void>>();

  return {
    get(cwd) {
      if (!cwd || typeof cwd !== "string" || isPrivatePath(cwd)) return null;
      const now = clock();
      let entry = entries.get(cwd);
      if (entry && now - entry.fetchedAt < ttlMs) {
        return entry.branch;
      }
      if (!entry) {
        entry = { branch: null, fetchedAt: 0, inFlight: false };
        setBoundedMapEntry(entries, cwd, entry, MAX_GIT_CACHE_ENTRIES);
      }
      if (!entry.inFlight) {
        entry.inFlight = true;
        const targetEntry = entry;
        const prevBranch = entry.branch;
        const hadValue = entry.fetchedAt > 0;
        const task = Promise.resolve()
          .then(() => resolver(cwd))
          .then((branch) => {
            targetEntry.branch = branch ? sanitizeForDisplay(branch).trim().slice(0, 120) || null : null;
            targetEntry.fetchedAt = clock();
            targetEntry.inFlight = false;
            if ((hadValue && targetEntry.branch !== prevBranch) || (!hadValue && targetEntry.branch !== null)) {
              opts.onResolved?.();
            }
          })
          .catch(() => {
            targetEntry.branch = null;
            targetEntry.fetchedAt = clock();
            targetEntry.inFlight = false;
          })
          .finally(() => {
            pending.delete(task);
          });
        pending.add(task);
      }
      return entry.branch;
    },

    async flushPending() {
      await Promise.allSettled(Array.from(pending));
    },
  };
}

interface ActiveTurnState {
  readonly paneId: string;
  readonly startedAtMs: number;
  readonly turnKey: string;
  readonly ctxBeforePct: number | null;
  readonly startFeedIds: ReadonlySet<string>;
}

interface TrackedSpaceState {
  lastFinishedAt: string | null;
  blockedSince: string | null;
  prevPrimaryPaneId: string | null;
  prevPrimaryStatus: PaneStatus | null;
  activeTurn: ActiveTurnState | null;
  /** Receipts whose write to the feed file failed (or has no stateDir); saved ones come back through readSpaceFeed. */
  unsavedReceipts: FeedItem[];
}

export interface SpaceStateTrackerApi {
  readonly recordToolStats: (spaceKey: string, paneId: string, stats: ExtractedTurnToolStats) => void;
  readonly applyToSpaces: (spaces: ReadonlyArray<Space>) => ReadonlyArray<Space>;
  readonly flushGitLookups: () => Promise<void>;
}

export function createSpaceStateTracker(opts: {
  readonly store: EventStoreApi;
  readonly stateDir?: string;
  readonly clock?: () => number;
  readonly gitBranchTtlMs?: number;
  readonly resolveGitBranch?: (cwd: string) => Promise<string | null>;
  readonly onGitBranchResolved?: () => void;
}): SpaceStateTrackerApi {
  const clock = opts.clock ?? Date.now;
  const gitCache = createGitBranchCache({
    ttlMs: opts.gitBranchTtlMs,
    clock,
    resolver: opts.resolveGitBranch,
    onResolved: opts.onGitBranchResolved,
  });

  const tracked = new Map<string, TrackedSpaceState>();
  for (const row of opts.store.listSpaceStates()) {
    tracked.set(row.spaceKey, {
      lastFinishedAt: row.lastFinishedAt,
      blockedSince: row.blockedSince,
      prevPrimaryPaneId: null,
      prevPrimaryStatus: null,
      activeTurn: null,
      unsavedReceipts: [],
    });
  }

  const toolBufferByPane = new Map<string, ExtractedTurnToolStats[]>();

  /** Append the receipt to the Space's feed file. Returns false when it was not saved. */
  const persistReceiptToFeed = (spaceKey: string, item: FeedItem): boolean => {
    if (!opts.stateDir) return false;
    try {
      const feedsDir = path.join(opts.stateDir, "feeds");
      fs.mkdirSync(feedsDir, { recursive: true, mode: 0o700 });
      const feedPath = path.join(feedsDir, `${spaceKey}.jsonl`);
      const fd = fs.openSync(
        feedPath,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT,
        0o600
      );
      try {
        fs.writeSync(fd, `${JSON.stringify(item)}\n`, null, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch {
      // non-fatal; the in-memory receipt is still surfaced
      return false;
    }
  };

  const collectTurnTools = (
    paneId: string,
    startedAtMs: number
  ): {
    readonly toolCount: number;
    readonly filesTouched: ReadonlyArray<string>;
    readonly linesAdded: number | null;
    readonly linesRemoved: number | null;
    readonly hasPrivatePath: boolean;
  } => {
    const events = toolBufferByPane.get(paneId) ?? [];
    const seenKeys = new Set<string>();
    const files: string[] = [];
    const seenFiles = new Set<string>();
    let toolCount = 0;
    let linesAdded = 0;
    let linesRemoved = 0;
    let hasDiffStats = false;
    let hasPrivatePath = false;
    const cutoff = startedAtMs - 2_000;

    for (const ev of events) {
      if (ev.atMs < cutoff) continue;
      let addedNewCall = false;
      for (const k of ev.toolKeys) {
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          toolCount++;
          addedNewCall = true;
        }
      }
      if (!addedNewCall && ev.toolKeys.length > 0) continue;
      if (ev.hasPrivatePath) hasPrivatePath = true;
      for (const f of ev.files) {
        if (!seenFiles.has(f) && files.length < MAX_FILES_TOUCHED) {
          seenFiles.add(f);
          files.push(f);
        }
      }
      if (ev.hasDiffStats) {
        linesAdded += ev.linesAdded;
        linesRemoved += ev.linesRemoved;
        hasDiffStats = true;
      }
    }

    return {
      toolCount,
      filesTouched: files,
      linesAdded: hasDiffStats ? linesAdded : null,
      linesRemoved: hasDiffStats ? linesRemoved : null,
      hasPrivatePath,
    };
  };

  return {
    recordToolStats(_spaceKey, paneId, stats) {
      const now = clock();
      const list = toolBufferByPane.get(paneId) ?? [];
      list.push(stats);
      const minKeepMs = now - TOOL_BUFFER_WINDOW_MS;
      const pruned = list
        .filter((ev) => ev.atMs >= minKeepMs)
        .slice(-MAX_BUFFERED_TOOL_EVENTS);
      setBoundedMapEntry(toolBufferByPane, paneId, pruned, MAX_TOOL_BUFFER_PANES);
    },

    applyToSpaces(spaces) {
      const now = clock();
      const nowIso = new Date(now).toISOString();
      const livePaneIds = new Set<string>();
      const liveSpaceKeys = new Set<string>();
      for (const s of spaces) {
        liveSpaceKeys.add(s.spaceKey);
        for (const p of s.panes) livePaneIds.add(p.paneId);
      }
      if (spaces.length > 0) {
        for (const paneId of Array.from(toolBufferByPane.keys())) {
          if (!livePaneIds.has(paneId)) toolBufferByPane.delete(paneId);
        }
        if (tracked.size > MAX_TRACKED_SPACES) {
          for (const key of Array.from(tracked.keys())) {
            if (!liveSpaceKeys.has(key)) {
              tracked.delete(key);
              if (tracked.size <= MAX_TRACKED_SPACES) break;
            }
          }
        }
      }
      const allQueued = opts.store.listQueuedPrompts();
      const queuedBySpace = new Map<string, ReturnType<EventStoreApi["listQueuedPrompts"]>[number][]>();
      for (const item of allQueued) {
        const list = queuedBySpace.get(item.spaceKey) ?? [];
        list.push(item);
        queuedBySpace.set(item.spaceKey, list);
      }

      return spaces.map((space) => {
        let state = tracked.get(space.spaceKey);
        if (!state) {
          const persisted = opts.store.getSpaceState(space.spaceKey);
          state = {
            lastFinishedAt: persisted?.lastFinishedAt ?? null,
            blockedSince: persisted?.blockedSince ?? null,
            prevPrimaryPaneId: null,
            prevPrimaryStatus: null,
            activeTurn: null,
            unsavedReceipts: [],
          };
          tracked.set(space.spaceKey, state);
        }

        const primaryPane =
          (space.primaryPaneId
            ? space.panes.find((p) => p.paneId === space.primaryPaneId)
            : null) ?? space.panes[0] ?? null;
        const primaryPaneId = primaryPane?.paneId ?? null;
        const primaryStatus: PaneStatus = primaryPane?.status ?? space.status;
        const isBlocked =
          space.status === "blocked" || space.status === "waiting" || space.blockedCount > 0;

        const prevFinishedAt = state.lastFinishedAt;
        const prevBlockedSince = state.blockedSince;
        let newReceipt: FeedItem | null = null;

        // Track working turns & working -> idle transitions
        if (primaryStatus === "working") {
          if (!state.activeTurn || (primaryPaneId && state.activeTurn.paneId !== primaryPaneId)) {
            const turnPaneId = primaryPaneId ?? space.spaceKey;
            const turnKey = crypto
              .createHash("sha1")
              .update(`${turnPaneId}:${now}`)
              .digest("hex")
              .slice(0, 10);
            state.activeTurn = {
              paneId: turnPaneId,
              startedAtMs: now,
              turnKey,
              ctxBeforePct: primaryPane?.ctxPct ?? space.ctxPct,
              startFeedIds: new Set(space.feed.map((f) => f.id)),
            };
          }
        } else if (
          primaryStatus === "idle" &&
          (state.prevPrimaryStatus === "working" ||
            ((state.prevPrimaryStatus === "blocked" || state.prevPrimaryStatus === "waiting") &&
              state.activeTurn !== null))
        ) {
          state.lastFinishedAt = nowIso;
          if (state.activeTurn) {
            const turn = state.activeTurn;
            const durationMs = Math.max(0, now - turn.startedAtMs);
            const toolSummary = collectTurnTools(turn.paneId, turn.startedAtMs);
            const hasNewAssistant = space.feed.some(
              (f) => f.role === "assistant" && !turn.startFeedIds.has(f.id)
            );
            const actualWork =
              toolSummary.toolCount > 0 ||
              toolSummary.filesTouched.length > 0 ||
              hasNewAssistant ||
              durationMs >= MIN_EMPTY_TURN_DURATION_MS;

            if (actualWork) {
              const receipt: TurnReceipt = {
                durationMs,
                toolCount: toolSummary.toolCount,
                filesTouched: toolSummary.filesTouched,
                linesAdded: toolSummary.linesAdded,
                linesRemoved: toolSummary.linesRemoved,
                ctxBeforePct: turn.ctxBeforePct,
                ctxAfterPct: primaryPane?.ctxPct ?? space.ctxPct,
                turnKey: turn.turnKey,
              };
              const receiptItem: FeedItem = {
                id: `turn-${turn.paneId}-${turn.turnKey}`,
                paneId: primaryPaneId,
                role: "activity",
                text: formatTurnReceiptSummary(receipt),
                at: nowIso,
                local: space.local || Boolean(primaryPane?.local) || toolSummary.hasPrivatePath,
                turnReceipt: receipt,
              };
              newReceipt = receiptItem;
              if (!persistReceiptToFeed(space.spaceKey, receiptItem)) {
                state.unsavedReceipts = [
                  ...state.unsavedReceipts.filter((r) => r.id !== receiptItem.id),
                  receiptItem,
                ].slice(-MAX_UNSAVED_RECEIPTS_PER_SPACE);
              }
            }
          }
          state.activeTurn = null;
        } else if (primaryStatus === "stopped") {
          state.activeTurn = null;
        }

        if (isBlocked) {
          if (!state.blockedSince) {
            state.blockedSince = nowIso;
          }
        } else {
          state.blockedSince = null;
        }

        if (state.lastFinishedAt !== prevFinishedAt || state.blockedSince !== prevBlockedSince) {
          opts.store.upsertSpaceState(space.spaceKey, {
            lastFinishedAt: state.lastFinishedAt,
            blockedSince: state.blockedSince,
          });
        }

        state.prevPrimaryPaneId = primaryPaneId;
        state.prevPrimaryStatus = primaryStatus;

        // space.feed was read before this pass, so add the receipt written just now, plus any that never reached the
        // feed file. Saved receipts must not be re-added: once the feed window has evicted one, putting it back here
        // while the transcript fast path (patchSnapshotSpacesFeed) leaves it out makes the rows flap on every poll and
        // resends most of the window. Both paths share one window limit for the same reason.
        const pendingReceipts = newReceipt ? [...state.unsavedReceipts, newReceipt] : state.unsavedReceipts;
        let mergedFeed: ReadonlyArray<FeedItem> = space.feed;
        if (pendingReceipts.length > 0) {
          const existingIds = new Set(space.feed.map((f) => f.id));
          const missing = pendingReceipts.filter((r) => !existingIds.has(r.id));
          if (missing.length > 0) {
            mergedFeed = orderAndCoalesceFeed([...space.feed, ...missing], DEFAULT_FEED_WINDOW_ITEMS);
          }
        }

        const primaryCwd = primaryPane?.cwd ?? space.panes.find((p) => p.cwd)?.cwd ?? null;
        const gitBranch =
          space.gitBranch !== undefined && space.gitBranch !== null
            ? space.gitBranch
            : gitCache.get(primaryCwd);
        const spaceHasLocalPane = space.local || space.panes.some((p) => p.local);
        const lastLine =
          space.lastLine !== undefined
            ? space.lastLine
            : extractLastLine(mergedFeed, MAX_LAST_LINE_CHARS, { includeLocal: spaceHasLocalPane });
        const queuedPrompts = queuedBySpace.get(space.spaceKey) ?? space.queuedPrompts ?? [];

        return {
          ...space,
          feed: mergedFeed,
          lastFinishedAt: state.lastFinishedAt ?? space.lastFinishedAt ?? null,
          blockedSince: state.blockedSince,
          lastLine,
          gitBranch,
          queuedPrompts,
        };
      });
    },

    flushGitLookups() {
      return gitCache.flushPending();
    },
  };
}
