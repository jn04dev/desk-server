import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  ArtifactContentResponse,
  ArtifactPreview,
  DeskSnapshot,
  FeedItem,
  Space,
  TurnReceipt,
} from "@desk-v2/schema";
import { isLocalRecord, isPrivatePath, sanitizeForDisplay, stripAnsi } from "../privacy.js";
import { DEFAULT_FEED_WINDOW_ITEMS, orderAndCoalesceFeed } from "./feedOrdering.js";
import { MAX_EVENT_TEXT, truncateEventText } from "./feedReader.js";
import { buildSpaceSummary } from "./herdrPanes.js";
import { extractLastLine } from "./spaceStateTracker.js";

function parseTurnReceipt(raw: unknown): TurnReceipt | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const numOrNull = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  if (typeof r.toolCount !== "number" || !Number.isFinite(r.toolCount)) return null;
  const files = Array.isArray(r.filesTouched)
    ? r.filesTouched
        .filter((f): f is string => typeof f === "string" && f.trim().length > 0 && !isPrivatePath(f))
        .map((f) => sanitizeForDisplay(f).slice(0, 64))
        .slice(0, 20)
    : [];
  return {
    durationMs: numOrNull(r.durationMs),
    toolCount: Math.max(0, Math.trunc(r.toolCount)),
    filesTouched: files,
    linesAdded: numOrNull(r.linesAdded),
    linesRemoved: numOrNull(r.linesRemoved),
    ctxBeforePct: numOrNull(r.ctxBeforePct),
    ctxAfterPct: numOrNull(r.ctxAfterPct),
    ...(typeof r.turnKey === "string" || r.turnKey === null ? { turnKey: r.turnKey } : {}),
  };
}

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_ARTIFACT_BYTES = 256 * 1024;
const MAX_FEED_TAIL_READ_BYTES = 1024 * 1024;
const MAX_FEED_CACHE_ENTRIES = 64;
export const DEFAULT_SPACE_FEED_ITEMS = DEFAULT_FEED_WINDOW_ITEMS;
export const DEFAULT_FEED_READ_MAX_LINES = 300;
export const SNAPSHOT_MAX_BYTES = 380 * 1024;
const SNAPSHOT_MIN_ITEM_BYTES = 256;
const SNAPSHOT_BUDGET_SUFFIX = "\n\n... [Truncated to fit snapshot budget; open Terminal for full output]";
const MIN_RECENT_ACTIVITY_KEEP = 2;

interface FeedFileCacheEntry {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly maxLines: number;
  readonly trustedNative: boolean;
  readonly parsedOffset: number;
  readonly committedItems: ReadonlyArray<FeedItem>;
  readonly returnedItems: ReadonlyArray<FeedItem>;
}

const feedFileCache = new Map<string, FeedFileCacheEntry>();

export function clearFeedFileCache(): void {
  feedFileCache.clear();
}

export interface IndexedArtifact {
  readonly preview: ArtifactPreview;
  readonly realPath: string;
  readonly rootDir: string;
}

function readFileSliceSync(fd: number, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = fs.readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
    if (n <= 0) break;
    totalRead += n;
  }
  return buf.subarray(0, totalRead);
}

function parseFeedJsonLine(line: string, mtimeMs: number, trustedNative: boolean): FeedItem | null {
  if (!line.trimStart().startsWith("{")) return null;
  try {
    const rec = JSON.parse(line) as Record<string, unknown>;
    const rawText = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!rawText) return null;
    const rawRole = String(rec.role ?? "assistant").toLowerCase();
    const role: FeedItem["role"] =
      rawRole === "you" || rawRole === "user"
        ? "user"
        : rawRole === "activity"
        ? "activity"
        : rawRole === "system"
        ? "system"
        : "assistant";
    const turnReceipt = parseTurnReceipt(rec.turnReceipt);
    // Skip redundant hideCredentials/stripAnsi regex passes only for native ~/.desk-v2/feeds/*.jsonl
    // records explicitly marked `_s: 1` by transcriptParser/spaceStateTracker on write.
    const alreadySanitized = trustedNative && rec._s === 1;
    const text = alreadySanitized
      ? rawText.length > MAX_EVENT_TEXT
        ? truncateEventText(rawText, MAX_EVENT_TEXT)
        : rawText
      : truncateEventText(sanitizeForDisplay(stripAnsi(rawText)), MAX_EVENT_TEXT);
    if (!text) return null;
    return {
      id: typeof rec.id === "string" ? rec.id : crypto.createHash("sha1").update(line).digest("hex").slice(0, 12),
      paneId: typeof rec.paneId === "string" ? rec.paneId : typeof rec.pane_id === "string" ? rec.pane_id : null,
      role,
      text,
      at: typeof rec.at === "string" ? rec.at : typeof rec.ts === "string" ? rec.ts : new Date(mtimeMs).toISOString(),
      local: isLocalRecord(rec),
      ...(turnReceipt ? { turnReceipt } : {}),
    };
  } catch {
    return null;
  }
}

function storeFeedFileCache(feedPath: string, entry: FeedFileCacheEntry): void {
  if (feedFileCache.size >= MAX_FEED_CACHE_ENTRIES && !feedFileCache.has(feedPath)) {
    const oldestKey = feedFileCache.keys().next().value;
    if (oldestKey !== undefined) feedFileCache.delete(oldestKey);
  }
  feedFileCache.set(feedPath, entry);
}

export function readFeedFileItems(
  feedPath: string,
  maxLines: number,
  opts?: { readonly trustedNative?: boolean }
): ReadonlyArray<FeedItem> {
  const safeMaxLines = Math.max(1, Math.floor(maxLines));
  const trustedNative = opts?.trustedNative === true;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(feedPath);
  } catch {
    feedFileCache.delete(feedPath);
    return [];
  }
  try {
    const cached = feedFileCache.get(feedPath);
    if (
      cached &&
      cached.dev === stat.dev &&
      cached.ino === stat.ino &&
      cached.size === stat.size &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.maxLines === safeMaxLines &&
      cached.trustedNative === trustedNative
    ) {
      return cached.returnedItems;
    }

    const canIncremental = Boolean(
      cached &&
        cached.dev === stat.dev &&
        cached.ino === stat.ino &&
        stat.size > cached.size &&
        cached.maxLines === safeMaxLines &&
        cached.trustedNative === trustedNative &&
        cached.parsedOffset >= 0 &&
        cached.parsedOffset <= stat.size &&
        stat.size - cached.parsedOffset <= MAX_FEED_TAIL_READ_BYTES
    );

    if (canIncremental && cached) {
      const unreadBytes = stat.size - cached.parsedOffset;
      const fd = fs.openSync(feedPath, "r");
      let slice: Buffer;
      let boundaryValid = true;
      try {
        if (cached.parsedOffset > 0) {
          const prevByte = readFileSliceSync(fd, cached.parsedOffset - 1, 1);
          boundaryValid = prevByte.length === 1 && prevByte[0] === 0x0a;
        }
        slice = boundaryValid ? readFileSliceSync(fd, cached.parsedOffset, unreadBytes) : Buffer.alloc(0);
      } finally {
        fs.closeSync(fd);
      }

      if (boundaryValid) {
        const lastNl = slice.lastIndexOf(0x0a);
        const newCommitted: FeedItem[] = [];
        let nextParsedOffset = cached.parsedOffset;
        if (lastNl >= 0) {
          const completeLines = slice.subarray(0, lastNl).toString("utf8").split("\n");
          for (const line of completeLines) {
            const item = parseFeedJsonLine(line, stat.mtimeMs, trustedNative);
            if (item) newCommitted.push(item);
          }
          nextParsedOffset = cached.parsedOffset + lastNl + 1;
        }

        let trailingItem: FeedItem | null = null;
        if (lastNl + 1 < slice.length) {
          trailingItem = parseFeedJsonLine(
            slice.subarray(lastNl + 1).toString("utf8"),
            stat.mtimeMs,
            trustedNative
          );
        }

        const mergedCommitted =
          newCommitted.length > 0 ? [...cached.committedItems, ...newCommitted] : cached.committedItems;
        const committedItems =
          mergedCommitted.length > safeMaxLines
            ? mergedCommitted.slice(mergedCommitted.length - safeMaxLines)
            : mergedCommitted;
        const returnedItems = trailingItem
          ? committedItems.length >= safeMaxLines
            ? [...committedItems.slice(committedItems.length - safeMaxLines + 1), trailingItem]
            : [...committedItems, trailingItem]
          : committedItems;

        storeFeedFileCache(feedPath, {
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          maxLines: safeMaxLines,
          trustedNative,
          parsedOffset: nextParsedOffset,
          committedItems,
          returnedItems,
        });
        return returnedItems;
      }
    }

    const readSize = Math.min(stat.size, MAX_FEED_TAIL_READ_BYTES);
    const readStart = Math.max(0, stat.size - readSize);
    const fd = fs.openSync(feedPath, "r");
    let slice: Buffer;
    try {
      slice = readFileSliceSync(fd, readStart, readSize);
    } finally {
      fs.closeSync(fd);
    }

    let effectiveStart = 0;
    if (readStart > 0) {
      const firstNl = slice.indexOf(0x0a);
      effectiveStart = firstNl >= 0 ? firstNl + 1 : slice.length;
    }

    const lastNl = slice.lastIndexOf(0x0a);
    const committedItems: FeedItem[] = [];
    let parsedOffset = readStart + effectiveStart;
    if (lastNl >= effectiveStart) {
      const rawLines = slice.subarray(effectiveStart, lastNl).toString("utf8").split("\n");
      const candidateLines: string[] = [];
      for (let i = rawLines.length - 1; i >= 0 && candidateLines.length < safeMaxLines; i--) {
        const line = rawLines[i]!;
        if (line.trimStart().startsWith("{")) {
          candidateLines.push(line);
        }
      }
      candidateLines.reverse();
      for (const line of candidateLines) {
        const item = parseFeedJsonLine(line, stat.mtimeMs, trustedNative);
        if (item) committedItems.push(item);
      }
      parsedOffset = readStart + lastNl + 1;
    }

    const trailingStart = lastNl >= 0 ? Math.max(effectiveStart, lastNl + 1) : effectiveStart;
    let trailingItem: FeedItem | null = null;
    if (trailingStart < slice.length) {
      trailingItem = parseFeedJsonLine(
        slice.subarray(trailingStart).toString("utf8"),
        stat.mtimeMs,
        trustedNative
      );
    }

    const returnedItems = trailingItem
      ? committedItems.length >= safeMaxLines
        ? [...committedItems.slice(committedItems.length - safeMaxLines + 1), trailingItem]
        : [...committedItems, trailingItem]
      : committedItems;

    storeFeedFileCache(feedPath, {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      maxLines: safeMaxLines,
      trustedNative,
      parsedOffset,
      committedItems,
      returnedItems,
    });
    return returnedItems;
  } catch {
    return [];
  }
}

export function readSpaceFeed(
  deskV1StateDir: string,
  stateDir: string | undefined,
  key: string,
  maxItems = DEFAULT_SPACE_FEED_ITEMS,
  extraItems?: ReadonlyArray<FeedItem>
): ReadonlyArray<FeedItem> {
  const maxLines = Math.max(maxItems * 2, DEFAULT_FEED_READ_MAX_LINES);
  const legacyItems = readFeedFileItems(path.join(deskV1StateDir, "spaces", key, "feed.jsonl"), maxLines, {
    trustedNative: false,
  });
  const nativeItems = stateDir
    ? readFeedFileItems(path.join(stateDir, "feeds", `${key}.jsonl`), maxLines, { trustedNative: true })
    : [];
  const merged = extraItems && extraItems.length > 0 ? [...legacyItems, ...nativeItems, ...extraItems] : [...legacyItems, ...nativeItems];
  return orderAndCoalesceFeed(merged, maxItems);
}

function feedItemsEqual(a: ReadonlyArray<FeedItem>, b: ReadonlyArray<FeedItem>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.role !== y.role ||
      x.text !== y.text ||
      x.at !== y.at ||
      x.local !== y.local ||
      x.paneId !== y.paneId ||
      (x.turnReceipt?.turnKey ?? null) !== (y.turnReceipt?.turnKey ?? null)
    ) {
      return false;
    }
  }
  return true;
}

export function patchSnapshotSpacesFeed(
  spaces: ReadonlyArray<Space>,
  targetSpaceKeys: ReadonlySet<string>,
  deskV1StateDir: string,
  stateDir: string | undefined,
  nowMs = Date.now(),
  getExtraItems?: (spaceKey: string) => ReadonlyArray<FeedItem>
): { readonly changed: boolean; readonly spaces: ReadonlyArray<Space> } {
  let changed = false;
  const updated = spaces.map((space) => {
    if (!targetSpaceKeys.has(space.spaceKey)) return space;
    const spaceHasLocalPane = space.local || space.panes.some((p) => p.local);
    const liveExtras = !spaceHasLocalPane && getExtraItems ? getExtraItems(space.spaceKey) : undefined;
    const diskFeed = readSpaceFeed(deskV1StateDir, stateDir, space.spaceKey, DEFAULT_SPACE_FEED_ITEMS, liveExtras);
    const diskIds = new Set(diskFeed.map((f) => f.id));
    const inMemReceipts = space.feed.filter((f) => Boolean(f.turnReceipt) && !diskIds.has(f.id));
    const nextFeed =
      inMemReceipts.length > 0
        ? orderAndCoalesceFeed([...diskFeed, ...inMemReceipts], DEFAULT_SPACE_FEED_ITEMS)
        : diskFeed;
    const nextLastLine = extractLastLine(nextFeed, 120, { includeLocal: spaceHasLocalPane });
    const nextSummary = buildSpaceSummary(space.status, space.panes, nextFeed, space.openDecisionCount);
    if (
      feedItemsEqual(space.feed, nextFeed) &&
      space.lastLine === nextLastLine &&
      space.summary === nextSummary
    ) {
      return space;
    }
    changed = true;
    return {
      ...space,
      feed: nextFeed,
      summary: nextSummary,
      lastLine: nextLastLine,
      updatedAt: nowMs,
    };
  });
  return { changed, spaces: changed ? updated : spaces };
}

function truncateUtf8WithSuffix(text: string, maxBytes: number, suffix: string): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const bodyBudget = Math.max(0, maxBytes - suffixBytes);
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= bodyBudget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let cut = lo;
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
  }
  return `${text.slice(0, cut).trimEnd()}${suffix}`;
}

export function measureWsSnapshotBytes(snapshot: DeskSnapshot): number {
  return Buffer.byteLength(JSON.stringify({ type: "snapshot", snapshot }), "utf8");
}

/**
 * Bound total serialized WebSocket snapshot payload safely under `maxBytes` (default 380 KB,
 * well below the 512 KB DeskProtocolConstants.maxWsMessageBytes frame limit).
 * Preserves the newest replies intact by dropping oldest feed items from the heaviest Spaces first,
 * falling back to clean per-item trimming only if single-item feeds still exceed the budget.
 */
export function enforceSnapshotByteBudget(
  snapshot: DeskSnapshot,
  maxBytes = SNAPSHOT_MAX_BYTES
): DeskSnapshot {
  let totalBytes = measureWsSnapshotBytes(snapshot);
  if (totalBytes <= maxBytes) return snapshot;

  const feeds: FeedItem[][] = snapshot.spaces.map((s) => [...s.feed]);
  const itemBytes: number[][] = feeds.map((f) =>
    f.map((it) => Buffer.byteLength(JSON.stringify(it), "utf8") + 1)
  );
  const spaceFeedBytes: number[] = itemBytes.map((arr) => arr.reduce((sum, n) => sum + n, 0));
  const spaceActivityCounts: number[] = feeds.map((f) => f.filter((it) => it.role === "activity").length);
  const spaceActivityBytes: number[] = feeds.map((f, i) =>
    f.reduce((sum, it, j) => (it.role === "activity" ? sum + itemBytes[i]![j]! : sum), 0)
  );

  // Stage 1a: Shed oldest historical activity chips/receipts first (keeping the newest 2 per Space)
  // so tool noise never evicts real conversation turns across the fleet.
  const dropExcessActivityPass = () => {
    while (totalBytes > maxBytes) {
      let victimIdx = -1;
      let victimScore = -1;
      for (let i = 0; i < feeds.length; i++) {
        if (spaceActivityCounts[i]! <= MIN_RECENT_ACTIVITY_KEEP) continue;
        const score = spaceActivityBytes[i]! * (snapshot.spaces[i]!.isAthena ? 0.5 : 1);
        if (
          score > victimScore ||
          (score === victimScore &&
            victimIdx >= 0 &&
            snapshot.spaces[victimIdx]!.isAthena &&
            !snapshot.spaces[i]!.isAthena)
        ) {
          victimScore = score;
          victimIdx = i;
        }
      }
      if (victimIdx < 0) break;
      const dropPos = feeds[victimIdx]!.findIndex((it) => it.role === "activity");
      if (dropPos < 0) {
        spaceActivityCounts[victimIdx] = 0;
        spaceActivityBytes[victimIdx] = 0;
        continue;
      }
      feeds[victimIdx]!.splice(dropPos, 1);
      const removed = itemBytes[victimIdx]!.splice(dropPos, 1)[0] ?? 0;
      spaceFeedBytes[victimIdx] = Math.max(0, spaceFeedBytes[victimIdx]! - removed);
      spaceActivityCounts[victimIdx] = Math.max(0, spaceActivityCounts[victimIdx]! - 1);
      spaceActivityBytes[victimIdx] = Math.max(0, spaceActivityBytes[victimIdx]! - removed);
      totalBytes -= removed;
    }
  };

  // Stage 1b: Drop oldest remaining feed items from the heaviest Spaces first while keeping >= 1 recent item per Space.
  // Weight ATHENA at 0.5x so background Spaces shed older history before ATHENA's active conversation evicts.
  const dropOldestPass = () => {
    while (totalBytes > maxBytes) {
      let victimIdx = -1;
      let victimScore = -1;
      for (let i = 0; i < feeds.length; i++) {
        if (feeds[i]!.length <= 1) continue;
        const score = spaceFeedBytes[i]! * (snapshot.spaces[i]!.isAthena ? 0.5 : 1);
        if (
          score > victimScore ||
          (score === victimScore &&
            victimIdx >= 0 &&
            snapshot.spaces[victimIdx]!.isAthena &&
            !snapshot.spaces[i]!.isAthena)
        ) {
          victimScore = score;
          victimIdx = i;
        }
      }
      if (victimIdx < 0) break;
      const dropped = feeds[victimIdx]!.shift();
      const removed = itemBytes[victimIdx]!.shift() ?? 0;
      spaceFeedBytes[victimIdx] = Math.max(0, spaceFeedBytes[victimIdx]! - removed);
      if (dropped?.role === "activity") {
        spaceActivityCounts[victimIdx] = Math.max(0, spaceActivityCounts[victimIdx]! - 1);
        spaceActivityBytes[victimIdx] = Math.max(0, spaceActivityBytes[victimIdx]! - removed);
      }
      totalBytes -= removed;
    }
  };

  const buildCandidate = (): DeskSnapshot => ({
    ...snapshot,
    spaces: snapshot.spaces.map((s, i) => (feeds[i]!.length === s.feed.length && feeds[i]!.every((it, j) => it === s.feed[j]) ? s : { ...s, feed: feeds[i]! })),
  });

  dropExcessActivityPass();
  dropOldestPass();
  let candidate = buildCandidate();
  totalBytes = measureWsSnapshotBytes(candidate);
  if (totalBytes > maxBytes && feeds.some((f) => f.length > 1)) {
    dropExcessActivityPass();
    dropOldestPass();
    candidate = buildCandidate();
    totalBytes = measureWsSnapshotBytes(candidate);
  }
  if (totalBytes <= maxBytes) return candidate;

  // Stage 2: Extreme fallback when every Space is already at <= 1 feed item.
  const maxPasses = Math.max(128, snapshot.spaces.length * 4);
  for (let pass = 0; pass < maxPasses && totalBytes > maxBytes; pass++) {
    const excess = totalBytes - maxBytes;
    const trimmable: Array<{ idx: number; bytes: number }> = [];
    for (let i = 0; i < feeds.length; i++) {
      const item = feeds[i]![0];
      if (!item) continue;
      const b = Buffer.byteLength(item.text, "utf8");
      if (b > SNAPSHOT_MIN_ITEM_BYTES) {
        trimmable.push({ idx: i, bytes: b });
      }
    }

    if (trimmable.length > 0) {
      trimmable.sort((a, b) => {
        if (b.bytes !== a.bytes) return b.bytes - a.bytes;
        const aAthena = snapshot.spaces[a.idx]!.isAthena ? 1 : 0;
        const bAthena = snapshot.spaces[b.idx]!.isAthena ? 1 : 0;
        return aAthena - bAthena;
      });
      const victim = trimmable[0]!;
      const item = feeds[victim.idx]![0]!;
      const stepTrim = Math.min(
        victim.bytes - SNAPSHOT_MIN_ITEM_BYTES,
        Math.max(256, Math.ceil(excess / trimmable.length) + 128)
      );
      const targetBytes = Math.max(SNAPSHOT_MIN_ITEM_BYTES, victim.bytes - stepTrim);
      const trimmed = truncateUtf8WithSuffix(item.text, targetBytes, SNAPSHOT_BUDGET_SUFFIX);
      feeds[victim.idx] = [{ ...item, text: trimmed }];
    } else {
      let dropIdx = -1;
      for (let i = 0; i < feeds.length; i++) {
        if (feeds[i]!.length === 0) continue;
        if (
          dropIdx < 0 ||
          (snapshot.spaces[dropIdx]!.isAthena && !snapshot.spaces[i]!.isAthena)
        ) {
          dropIdx = i;
        }
      }
      if (dropIdx < 0) break;
      feeds[dropIdx] = [];
    }

    candidate = buildCandidate();
    totalBytes = measureWsSnapshotBytes(candidate);
  }

  return candidate;
}

function classifyArtifactExt(fileName: string): ArtifactPreview["kind"] | null {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".md" || ext === ".markdown") return "markdown";
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp") return "image";
  if (ext === ".html" || ext === ".htm") return "html";
  return null;
}

/**
 * The real path and fresh stat of a listed file, or null when it may not be shown. Resolved in full every
 * time: any folder above the root can be swapped for a link while the scan runs, and then a plain file at
 * `full` is somewhere else entirely. The inode check ties what was listed to what was resolved.
 */
function resolveInsideRoot(
  full: string,
  realRoot: string,
  listed: fs.Stats
): { readonly realPath: string; readonly st: fs.Stats } | null {
  try {
    const realPath = fs.realpathSync(full);
    if (!realPath.startsWith(realRoot + path.sep) || isPrivatePath(realPath)) return null;
    const st = fs.lstatSync(realPath);
    return st.isFile() && st.dev === listed.dev && st.ino === listed.ino ? { realPath, st } : null;
  } catch {
    return null;
  }
}

export function scanDirectoryArtifacts(
  dir: string,
  sKey: string,
  isSpaceLocal: boolean,
  maxCount = 8
): ReadonlyArray<IndexedArtifact> {
  if (!dir || !fs.existsSync(dir) || isPrivatePath(dir)) return [];
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(dir);
  } catch {
    return [];
  }
  if (isPrivatePath(realRoot)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  // One stat per file is enough to pick the newest few. It proves nothing about where a file really is.
  const candidates: Array<{ name: string; kind: ArtifactPreview["kind"]; full: string; st: fs.Stats }> = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const kind = classifyArtifactExt(entry.name);
    if (!kind) continue;
    const full = path.join(realRoot, entry.name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) candidates.push({ name: entry.name, kind, full, st });
    } catch {
      continue;
    }
  }
  candidates.sort((a, b) => Math.round(b.st.mtimeMs) - Math.round(a.st.mtimeMs));

  const found: IndexedArtifact[] = [];
  for (const { name, kind, full, st: listed } of candidates) {
    if (found.length >= maxCount) break;
    const checked = resolveInsideRoot(full, realRoot, listed);
    if (!checked) continue;
    const { realPath, st } = checked;
    const id = crypto.createHash("sha256").update(`${sKey}:${realPath}`).digest("hex").slice(0, 16);
    found.push({
      preview: {
        id,
        spaceKey: sKey,
        kind,
        title: sanitizeForDisplay(name),
        relativePath: name,
        sizeBytes: st.size,
        updatedAt: Math.round(st.mtimeMs),
        local: isSpaceLocal,
      },
      realPath,
      rootDir: realRoot,
    });
  }
  return found;
}

export function readIndexedArtifactContent(
  artifactId: string,
  artifactIndex: ReadonlyMap<string, IndexedArtifact>,
  fixture?: {
    spaces: ReadonlyArray<Space>;
    artifactContents?: Record<string, ArtifactContentResponse>;
  }
): ArtifactContentResponse {
  if (fixture?.artifactContents?.[artifactId]) {
    const rawArt = fixture.artifactContents[artifactId]!;
    const ownerSpace = fixture.spaces.find((s) => s.artifacts.some((a) => a.id === artifactId));
    const preview = ownerSpace?.artifacts.find((a) => a.id === artifactId);
    // Fail-closed: only false when owning Space, preview, and fixture response are all explicitly non-local
    const isLocal =
      !ownerSpace ||
      ownerSpace.local ||
      ownerSpace.panes.some((p) => p.local) ||
      preview?.local !== false ||
      rawArt.local === true;
    return { ...rawArt, local: isLocal };
  }
  const entry = artifactIndex.get(artifactId);
  if (!entry) {
    return { ok: false, id: artifactId, kind: "markdown", title: "", local: true, error: "artifact not found" };
  }
  const entryLocal = entry.preview.local !== false;
  try {
    const real = fs.realpathSync(entry.realPath);
    if (real !== entry.rootDir && !real.startsWith(entry.rootDir + path.sep)) {
      return {
        ok: false,
        id: artifactId,
        kind: entry.preview.kind,
        title: entry.preview.title,
        local: entry.preview.local,
        error: "path outside allowed root",
      };
    }
    if (isPrivatePath(real)) {
      return {
        ok: false,
        id: artifactId,
        kind: entry.preview.kind,
        title: entry.preview.title,
        local: true,
        error: "private path refused",
      };
    }
    const st = fs.statSync(real);
    if (entry.preview.kind === "image") {
      if (st.size > MAX_IMAGE_BYTES) {
        return {
          ok: false,
          id: artifactId,
          kind: "image",
          title: entry.preview.title,
          local: entry.preview.local,
          error: "image exceeds 4 MB preview limit",
        };
      }
      const ext = path.extname(real).toLowerCase().slice(1);
      const mime = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
      const b64 = fs.readFileSync(real).toString("base64");
      return {
        ok: true,
        id: artifactId,
        kind: "image",
        title: entry.preview.title,
        local: entryLocal,
        dataUrl: `data:${mime};base64,${b64}`,
      };
    }
    if (st.size > MAX_TEXT_ARTIFACT_BYTES) {
      return {
        ok: false,
        id: artifactId,
        kind: entry.preview.kind,
        title: entry.preview.title,
        local: entryLocal,
        error: "artifact exceeds 256 KB preview limit",
      };
    }
    const text = fs.readFileSync(real, "utf8");
    return {
      ok: true,
      id: artifactId,
      kind: entry.preview.kind,
      title: entry.preview.title,
      local: entryLocal,
      content: sanitizeForDisplay(text),
    };
  } catch (err) {
    return {
      ok: false,
      id: artifactId,
      kind: entry.preview.kind,
      title: entry.preview.title,
      local: entry.preview.local,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
