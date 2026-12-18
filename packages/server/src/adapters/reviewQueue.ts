import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DecisionCard,
  LinearRoadmapSnapshot,
  PermissionPrompt,
  ReviewQueueItem,
  ReviewQueueItemKind,
  ReviewQueueItemStatus,
  ReviewQueuePriority,
  ReviewQueueSummary,
  Space,
} from "@desk-v2/schema";
import { isLocalRecord, refuseControlChars, sanitizeForDisplay } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import { isDenylistedPreviewPath, normalizePreviewInputPath } from "./filePreview.js";
import { extractNamesJakeLinearItems } from "./linearWatcher.js";
import type { AgendaServiceApi } from "./agendaService.js";
import * as bridge from "./agendaReviewQueueBridge.js";

const MAX_PERSISTED_ITEMS = 200;
const MAX_PERSISTED_FILE_BYTES = 1024 * 1024; // 1 MiB
const TITLE_SNIPPET_BYTES = 4096;
const ARTIFACT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const ARTIFACT_MAX_COUNT = 12;
const ARTIFACT_REOPEN_MTIME_DELTA_MS = 60_000;
const DEFAULT_ARTIFACT_SCAN_CACHE_MS = 15_000;

export const DEFAULT_SCRATCH_REVIEW_DIR = path.join(os.homedir(), "scratch");
export const DEFAULT_WEEKLY_REPORTS_DIR = "";

export interface ReviewQueueLiveContext {
  readonly spaces: ReadonlyArray<Space>;
  readonly decisions: ReadonlyArray<DecisionCard>;
  readonly permissions: ReadonlyArray<PermissionPrompt>;
  readonly staleAgyInodes?: ReadonlyMap<string, string>;
  readonly linearSnapshot?: LinearRoadmapSnapshot | null;
}

interface PersistedOverride {
  readonly status: ReviewQueueItemStatus;
  readonly updatedAt: string;
  readonly sourceMtimeMs?: number | null;
  readonly sourceFingerprint?: string | null;
}

interface PersistedReviewQueueFile {
  readonly version: 1;
  readonly manualItems: ReviewQueueItem[];
  readonly overrides: Record<string, PersistedOverride>;
}

interface DiscoveredArtifactItem {
  readonly item: ReviewQueueItem;
  readonly mtimeMs: number;
}

export interface ReviewQueueCreateInput {
  readonly title: string;
  readonly subtitle?: string | null;
  readonly kind?: "task" | "review";
  readonly priority?: ReviewQueuePriority;
  readonly linkPath?: string | null;
  readonly spaceId?: string | null;
}

export interface ReviewQueuePatchInput {
  readonly status?: ReviewQueueItemStatus;
  readonly title?: string;
  readonly priority?: ReviewQueuePriority;
}

export type ReviewQueueCreateResult =
  | { readonly ok: true; readonly item: ReviewQueueItem; readonly queue: ReviewQueueSummary }
  | { readonly ok: false; readonly status: 400 | 403 | 404 | 409; readonly error: string };

export type ReviewQueuePatchResult =
  | { readonly ok: true; readonly queue: ReviewQueueSummary }
  | { readonly ok: false; readonly status: 400 | 403 | 404 | 409; readonly error: string };

export type ReviewQueueDeleteResult =
  | { readonly ok: true; readonly queue: ReviewQueueSummary }
  | { readonly ok: false; readonly status: 400 | 403 | 404 | 409; readonly error: string };

export interface ReviewQueueServiceApi {
  readonly getQueue: (
    ctx: ReviewQueueLiveContext,
    opts?: { readonly includeDismissed?: boolean }
  ) => ReviewQueueSummary;
  readonly findItem: (id: string, ctx: ReviewQueueLiveContext) => ReviewQueueItem | null;
  readonly createManualItem: (
    input: ReviewQueueCreateInput,
    ctx: ReviewQueueLiveContext
  ) => ReviewQueueCreateResult;
  readonly patchItem: (
    id: string,
    patch: ReviewQueuePatchInput,
    ctx: ReviewQueueLiveContext
  ) => ReviewQueuePatchResult;
  readonly deleteItem: (id: string, ctx: ReviewQueueLiveContext) => ReviewQueueDeleteResult;
  readonly invalidateArtifactCache: () => void;
}

function sha12(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex").slice(0, 12);
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&mdash;|&#8212;|\u2014/gi, " - ")
    .replace(/&ndash;|&#8211;|\u2013/gi, "-");
}

function cleanDisplayText(raw: string, maxLen: number): string {
  return sanitizeForDisplay(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\u2014/g, " - ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function prettifyFolderName(folderName: string): string {
  const words = folderName
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  if (words.length === 0) return folderName;
  return words
    .map((w) => (/^[0-9]+$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

function readHeadSnippet(filePath: string, maxBytes: number): string | null {
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const toRead = Math.min(st.size, maxBytes);
    if (toRead <= 0) return "";
    const buf = Buffer.allocUnsafe(toRead);
    const n = fs.readSync(fd, buf, 0, toRead, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export function extractHtmlTitleSafe(htmlHead: string, fallbackFolder: string): string {
  const match = /<title[^>]*>([\s\S]{1,400}?)<\/title>/i.exec(htmlHead);
  if (match?.[1]) {
    const stripped = match[1].replace(/<[^>]*>/g, " ");
    const cleaned = cleanDisplayText(decodeHtmlEntities(stripped), 120);
    if (cleaned.length > 0) return cleaned;
  }
  return cleanDisplayText(prettifyFolderName(fallbackFolder), 120);
}

function extractMarkdownHeadingSafe(mdHead: string, fileName: string): string {
  for (const line of mdHead.split(/\r?\n/)) {
    const m = /^#\s+(.+)$/.exec(line.trim());
    if (m?.[1]) {
      const cleaned = cleanDisplayText(m[1], 120);
      if (cleaned.length > 0) return cleaned;
    }
  }
  const stem = path.basename(fileName, path.extname(fileName));
  return cleanDisplayText(`Weekly Setup Review (${stem})`, 120);
}

function readPersistedState(filePath: string): PersistedReviewQueueFile {
  const empty: PersistedReviewQueueFile = { version: 1, manualItems: [], overrides: {} };
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch {
    return empty;
  }
  let raw = "";
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_PERSISTED_FILE_BYTES) return empty;
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    raw = buf.subarray(0, offset).toString("utf8");
  } catch {
    return empty;
  } finally {
    fs.closeSync(fd);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
  const doc = parsed as Record<string, unknown>;

  const manualItems: ReviewQueueItem[] = [];
  if (Array.isArray(doc.manualItems)) {
    for (const rawItem of doc.manualItems) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const r = rawItem as Record<string, unknown>;
      if (typeof r.id !== "string" || typeof r.title !== "string" || typeof r.updatedAt !== "string") continue;
      const kind: ReviewQueueItemKind =
        r.kind === "review" || r.kind === "decision" || r.kind === "blocker" || r.kind === "task"
          ? r.kind
          : "task";
      const status: ReviewQueueItemStatus =
        r.status === "open" || r.status === "done" || r.status === "dismissed" ? r.status : "open";
      const priority: ReviewQueuePriority = r.priority === "high" ? "high" : "normal";
      const linkPath =
        typeof r.linkPath === "string" && r.linkPath.trim() && !isDenylistedPreviewPath(r.linkPath)
          ? r.linkPath.trim()
          : null;
      manualItems.push({
        id: r.id,
        title: cleanDisplayText(r.title, 200),
        subtitle: typeof r.subtitle === "string" ? cleanDisplayText(r.subtitle, 300) : null,
        kind,
        source: "manual",
        status,
        priority,
        spaceId: typeof r.spaceId === "string" ? r.spaceId : null,
        spaceLabel: typeof r.spaceLabel === "string" ? cleanDisplayText(r.spaceLabel, 80) : null,
        linkPath,
        updatedAt: r.updatedAt,
        local: r.local === true || Boolean(linkPath),
      });
    }
  }

  const overrides: Record<string, PersistedOverride> = {};
  if (doc.overrides && typeof doc.overrides === "object" && !Array.isArray(doc.overrides)) {
    for (const [id, val] of Object.entries(doc.overrides as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      const status =
        rec.status === "open" || rec.status === "done" || rec.status === "dismissed"
          ? rec.status
          : null;
      if (!status || typeof rec.updatedAt !== "string") continue;
      overrides[id] = {
        status,
        updatedAt: rec.updatedAt,
        sourceMtimeMs:
          typeof rec.sourceMtimeMs === "number" && Number.isFinite(rec.sourceMtimeMs)
            ? rec.sourceMtimeMs
            : null,
        sourceFingerprint:
          typeof rec.sourceFingerprint === "string" ? rec.sourceFingerprint.slice(0, 64) : null,
      };
    }
  }

  return { version: 1, manualItems: manualItems.slice(0, MAX_PERSISTED_ITEMS), overrides };
}

function writePersistedStateAtomic(filePath: string, state: PersistedReviewQueueFile): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.review-queue.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  const payload = JSON.stringify(state, null, 2) + "\n";
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
    0o600
  );
  try {
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, 0o600);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

function pruneBoundedState(state: PersistedReviewQueueFile): PersistedReviewQueueFile {
  let manualItems = [...state.manualItems];
  const overrides: Record<string, PersistedOverride> = { ...state.overrides };

  const totalCount = () => manualItems.length + Object.keys(overrides).length;
  if (totalCount() <= MAX_PERSISTED_ITEMS) {
    return { version: 1, manualItems, overrides };
  }

  // First trim oldest overrides beyond cap
  const overrideEntries = Object.entries(overrides).sort(
    (a, b) => Date.parse(a[1].updatedAt) - Date.parse(b[1].updatedAt)
  );
  while (totalCount() > MAX_PERSISTED_ITEMS && overrideEntries.length > 0) {
    const oldest = overrideEntries.shift();
    if (oldest) delete overrides[oldest[0]];
  }

  // Then trim oldest done/dismissed manual items, then oldest open if still over
  if (manualItems.length > MAX_PERSISTED_ITEMS) {
    manualItems.sort((a, b) => {
      const sa = a.status === "open" ? 0 : 1;
      const sb = b.status === "open" ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
    manualItems = manualItems.slice(0, MAX_PERSISTED_ITEMS);
  }

  return { version: 1, manualItems, overrides };
}

function sortReviewQueueItems(items: ReadonlyArray<ReviewQueueItem>): ReviewQueueItem[] {
  const statusRank = (s: ReviewQueueItemStatus): number =>
    s === "open" ? 0 : s === "done" ? 1 : 2;
  const prioRank = (p: ReviewQueuePriority): number => (p === "high" ? 0 : 1);

  return [...items].sort((a, b) => {
    const sr = statusRank(a.status) - statusRank(b.status);
    if (sr !== 0) return sr;
    const pr = prioRank(a.priority) - prioRank(b.priority);
    if (pr !== 0) return pr;
    const tb = Date.parse(b.updatedAt) || 0;
    const ta = Date.parse(a.updatedAt) || 0;
    if (tb !== ta) return tb - ta;
    return a.id.localeCompare(b.id);
  });
}

export function buildReviewQueueSummary(items: ReadonlyArray<ReviewQueueItem>): ReviewQueueSummary {
  const sorted = sortReviewQueueItems(items);
  let openCount = 0;
  let highPriorityCount = 0;
  for (const it of sorted) {
    if (it.status === "open") {
      openCount++;
      if (it.priority === "high") highPriorityCount++;
    }
  }
  return { openCount, highPriorityCount, items: sorted };
}

export function createReviewQueueService(opts: {
  readonly stateDir?: string;
  readonly scratchDir?: string;
  readonly weeklyReportsDir?: string;
  readonly homeDir?: string;
  readonly artifactScanCacheMs?: number;
  readonly clock?: () => number;
  readonly fixture?: ReviewQueueSummary;
  /** `features.autoScanScratchArtifacts`: opt-in scan of scratch dashboards (default off). */
  readonly autoScanScratchArtifacts?: boolean;
  /** Agenda v2: manual tasks become today's objectives; today's objectives appear in this queue. */
  readonly agenda?: AgendaServiceApi;
} = {}): ReviewQueueServiceApi {
  const homeDir = opts.homeDir ?? os.homedir();
  const scratchDir = opts.scratchDir ?? DEFAULT_SCRATCH_REVIEW_DIR;
  const weeklyReportsDir = opts.weeklyReportsDir ?? DEFAULT_WEEKLY_REPORTS_DIR;
  const artifactScanCacheMs = opts.artifactScanCacheMs ?? DEFAULT_ARTIFACT_SCAN_CACHE_MS;
  const clock = opts.clock ?? Date.now;
  const persistPath = opts.stateDir ? path.join(opts.stateDir, "review-queue.json") : null;

  let persisted: PersistedReviewQueueFile = persistPath
    ? readPersistedState(persistPath)
    : { version: 1, manualItems: [], overrides: {} };

  let lastArtifactScanAt = 0;
  let cachedArtifacts: ReadonlyArray<DiscoveredArtifactItem> = [];

  const savePersisted = () => {
    persisted = pruneBoundedState(persisted);
    if (!persistPath) return;
    try {
      writePersistedStateAtomic(persistPath, persisted);
    } catch {
      // keep in-memory state non-fatal if disk write fails
    }
  };

  if (opts.agenda && persisted.manualItems.length > 0) {
    bridge.migrateLegacyManualItems(opts.agenda, persisted.manualItems);
    persisted = { ...persisted, manualItems: [] };
    savePersisted();
  }

  const scanRecentArtifacts = (nowMs: number): ReadonlyArray<DiscoveredArtifactItem> => {
    if (opts.fixture) return [];
    if (lastArtifactScanAt > 0 && nowMs - lastArtifactScanAt < artifactScanCacheMs) {
      return cachedArtifacts;
    }
    lastArtifactScanAt = nowMs;
    const cutoffMs = nowMs - ARTIFACT_MAX_AGE_MS;
    const found: DiscoveredArtifactItem[] = [];

    // 1) <scratchDir>/*/index.html (excluding desk-* build dirs), opt-in only
    if (opts.autoScanScratchArtifacts === true) try {
      const entries = fs.readdirSync(scratchDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (entry.name.startsWith(".") || entry.name.toLowerCase().startsWith("desk-")) continue;
        const indexPath = path.join(scratchDir, entry.name, "index.html");
        if (isDenylistedPreviewPath(indexPath)) continue;
        let lst: fs.Stats;
        try {
          lst = fs.lstatSync(indexPath);
        } catch {
          continue;
        }
        if (!lst.isFile() || lst.isSymbolicLink()) continue;
        if (lst.mtimeMs < cutoffMs) continue;
        let realPath: string;
        try {
          realPath = fs.realpathSync(indexPath);
        } catch {
          continue;
        }
        if (isDenylistedPreviewPath(realPath)) continue;
        const head = readHeadSnippet(realPath, TITLE_SNIPPET_BYTES) ?? "";
        const title = extractHtmlTitleSafe(head, entry.name);
        found.push({
          mtimeMs: Math.round(lst.mtimeMs),
          item: {
            id: `auto-art-${sha12(realPath)}`,
            title,
            subtitle: `scratch/${entry.name}`,
            kind: "review",
            source: "auto_artifact",
            status: "open",
            priority: "normal",
            spaceId: null,
            spaceLabel: null,
            linkPath: indexPath,
            updatedAt: new Date(lst.mtimeMs).toISOString(),
            local: true,
          },
        });
      }
    } catch {
      // scratch dir absent or unreadable
    }

    // 2) Latest weekly setup review report (newest 1 .md file within 7 days)
    if (weeklyReportsDir && weeklyReportsDir.trim().length > 0) try {
      const entries = fs.readdirSync(weeklyReportsDir, { withFileTypes: true });
      let newestReport: { fullPath: string; realPath: string; name: string; mtimeMs: number } | null = null;
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        if (!entry.name.toLowerCase().endsWith(".md")) continue;
        const fullPath = path.join(weeklyReportsDir, entry.name);
        if (isDenylistedPreviewPath(fullPath)) continue;
        let lst: fs.Stats;
        try {
          lst = fs.lstatSync(fullPath);
        } catch {
          continue;
        }
        if (!lst.isFile() || lst.mtimeMs < cutoffMs) continue;
        let realPath: string;
        try {
          realPath = fs.realpathSync(fullPath);
        } catch {
          continue;
        }
        if (isDenylistedPreviewPath(realPath)) continue;
        if (!newestReport || lst.mtimeMs > newestReport.mtimeMs) {
          newestReport = { fullPath, realPath, name: entry.name, mtimeMs: lst.mtimeMs };
        }
      }
      if (newestReport) {
        const head = readHeadSnippet(newestReport.realPath, TITLE_SNIPPET_BYTES) ?? "";
        const title = extractMarkdownHeadingSafe(head, newestReport.name);
        found.push({
          mtimeMs: Math.round(newestReport.mtimeMs),
          item: {
            id: `auto-art-${sha12(newestReport.realPath)}`,
            title,
            subtitle: `weekly-setup/${newestReport.name}`,
            kind: "review",
            source: "auto_artifact",
            status: "open",
            priority: "normal",
            spaceId: null,
            spaceLabel: null,
            linkPath: newestReport.fullPath,
            updatedAt: new Date(newestReport.mtimeMs).toISOString(),
            local: true,
          },
        });
      }
    } catch {
      // weekly reports dir absent or unreadable
    }

    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    cachedArtifacts = found.slice(0, ARTIFACT_MAX_COUNT);
    return cachedArtifacts;
  };

  const buildAllItems = (
    ctx: ReviewQueueLiveContext
  ): {
    readonly items: ReviewQueueItem[];
    readonly artifactMtimes: Map<string, number>;
    readonly itemFingerprints: Map<string, string>;
  } => {
    if (opts.fixture) {
      return { items: [...opts.fixture.items], artifactMtimes: new Map(), itemFingerprints: new Map() };
    }

    const nowMs = clock();
    const spaceByKey = new Map(ctx.spaces.map((s) => [s.spaceKey, s]));
    const spaceByWorkspace = new Map(ctx.spaces.map((s) => [s.workspaceId, s]));
    const autoItems: ReviewQueueItem[] = [];
    const artifactMtimes = new Map<string, number>();
    const itemFingerprints = new Map<string, string>();

    // 1) Live blocked permission prompts
    for (const perm of ctx.permissions) {
      const ownerSpace = spaceByKey.get(perm.spaceKey);
      const firstLine =
        perm.promptText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0) ?? "";
      const title = cleanDisplayText(
        firstLine ? `${perm.spaceLabel}: ${firstLine}` : `${perm.spaceLabel}: approval needed`,
        140
      );
      const id = `auto-blk-${sha12(perm.id)}`;
      const isPrivate = Boolean(isLocalRecord(perm) || (ownerSpace && isSpacePrivateForRemote(ownerSpace)));
      itemFingerprints.set(id, sha12(`${perm.detectedAt}:${perm.promptText.slice(0, 200)}`));
      autoItems.push({
        id,
        title,
        subtitle: `${perm.agent} · ${perm.paneId}`,
        kind: "blocker",
        source: "auto_blocker",
        status: "open",
        priority: "high",
        spaceId: ownerSpace?.workspaceId ?? null,
        spaceLabel: perm.spaceLabel,
        linkPath: null,
        updatedAt: new Date(perm.detectedAt || nowMs).toISOString(),
        local: isPrivate,
      });
    }

    // 1b) Stale agy binary warnings (post-auto-update Live Voice F6 blockers)
    for (const space of ctx.spaces) {
      const spacePrivate = isSpacePrivateForRemote(space);
      for (const pane of space.panes) {
        if (pane.staleAgyBinary !== true) continue;
        const id = `auto-agy-${sha12(pane.paneId)}`;
        const liveInode = ctx.staleAgyInodes?.get(pane.paneId) ?? "stale";
        itemFingerprints.set(id, sha12(`${pane.paneId}:${liveInode}`));
        autoItems.push({
          id,
          title: cleanDisplayText(
            `${space.label}: agy updated on disk, roll over to restore Live Voice`,
            140
          ),
          subtitle: `stale agy binary · ${pane.paneId}`,
          kind: "blocker",
          source: "auto_blocker",
          status: "open",
          priority: "high",
          spaceId: space.workspaceId,
          spaceLabel: space.label,
          linkPath: null,
          updatedAt: new Date(pane.updatedAt || nowMs).toISOString(),
          local: Boolean(spacePrivate || pane.local),
        });
      }
    }

    // 2) Open ask-jake decision cards
    for (const dec of ctx.decisions) {
      if (dec.status !== "open") continue;
      const ownerSpace = spaceByKey.get(dec.spaceKey);
      const id = `auto-dec-${sha12(dec.id)}`;
      const parsedSince = dec.since ? Date.parse(dec.since) : NaN;
      const updatedAt = Number.isFinite(parsedSince)
        ? new Date(parsedSince).toISOString()
        : new Date(nowMs).toISOString();
      const isPrivate = Boolean(isLocalRecord(dec) || (ownerSpace && isSpacePrivateForRemote(ownerSpace)));
      itemFingerprints.set(id, sha12(`${dec.since ?? ""}:${dec.question || dec.text}`));
      autoItems.push({
        id,
        title: cleanDisplayText(dec.question || dec.text || `Decision ${dec.id}`, 140),
        subtitle: `${dec.id} · ${dec.space}`,
        kind: "decision",
        source: "auto_decision",
        status: "open",
        priority: "high",
        spaceId: ownerSpace?.workspaceId ?? null,
        spaceLabel: dec.space,
        linkPath: null,
        updatedAt,
        local: isPrivate,
      });
    }

    // 3) Auto-discovered review artifacts (HTML dashboards + weekly setup report)
    const artifacts = scanRecentArtifacts(nowMs);
    for (const art of artifacts) {
      artifactMtimes.set(art.item.id, art.mtimeMs);
      autoItems.push(art.item);
    }

    // 4) Read-only Linear watcher for shared team issues naming/assigned to owner
    const watchedLinear = extractNamesJakeLinearItems(ctx.linearSnapshot, { nowMs });
    for (const watched of watchedLinear) {
      itemFingerprints.set(watched.item.id, watched.fingerprint);
      autoItems.push(watched.item);
    }

    // Apply persisted overrides (auto-reopen artifacts on >60s mtime bump, blockers/decisions on fingerprint change)
    let overridesChanged = false;
    const mergedAuto: ReviewQueueItem[] = autoItems.map((item) => {
      const ov = persisted.overrides[item.id];
      if (!ov) return item;
      if (item.source === "auto_artifact") {
        const curMtime = artifactMtimes.get(item.id);
        if (
          curMtime !== undefined &&
          ov.sourceMtimeMs !== null &&
          ov.sourceMtimeMs !== undefined &&
          curMtime - ov.sourceMtimeMs > ARTIFACT_REOPEN_MTIME_DELTA_MS
        ) {
          delete persisted.overrides[item.id];
          overridesChanged = true;
          return { ...item, status: "open" };
        }
      } else {
        const curFp = itemFingerprints.get(item.id);
        if (curFp && ov.sourceFingerprint && curFp !== ov.sourceFingerprint) {
          delete persisted.overrides[item.id];
          overridesChanged = true;
          return { ...item, status: "open" };
        }
      }
      return { ...item, status: ov.status };
    });

    if (overridesChanged) {
      savePersisted();
    }

    // Refresh spaceLabel/local dynamically for manual items tied to a Space
    const manualItems: ReviewQueueItem[] = persisted.manualItems.map((m) => {
      const ownerSpace = m.spaceId ? spaceByWorkspace.get(m.spaceId) : undefined;
      return {
        ...m,
        spaceLabel: ownerSpace ? ownerSpace.label : m.spaceLabel ?? null,
        local: Boolean(m.local || m.linkPath || (ownerSpace && isSpacePrivateForRemote(ownerSpace))),
      };
    });

    const agendaItems = opts.agenda?.reviewQueueItems(ctx, { includeDismissed: true }) ?? [];
    return { items: [...mergedAuto, ...manualItems, ...agendaItems], artifactMtimes, itemFingerprints };
  };

  const getQueue = (
    ctx: ReviewQueueLiveContext,
    qOpts: { readonly includeDismissed?: boolean } = {}
  ): ReviewQueueSummary => {
    const { items } = buildAllItems(ctx);
    const filtered = qOpts.includeDismissed ? items : items.filter((i) => i.status !== "dismissed");
    return buildReviewQueueSummary(filtered);
  };

  const findItem = (id: string, ctx: ReviewQueueLiveContext): ReviewQueueItem | null => {
    const { items } = buildAllItems(ctx);
    return items.find((i) => i.id === id) ?? null;
  };

  const createManualItem = (
    input: ReviewQueueCreateInput,
    ctx: ReviewQueueLiveContext
  ): ReviewQueueCreateResult => {
    if (opts.agenda) {
      const r = bridge.createReviewQueueTaskInAgenda(opts.agenda, input, ctx);
      if (!r.ok) return r;
      if (r.item) return { ok: true, item: r.item, queue: getQueue(ctx) };
    }
    const rawTitle = typeof input.title === "string" ? input.title.trim() : "";
    if (rawTitle.length < 1 || rawTitle.length > 200) {
      return { ok: false, status: 400, error: "Task title must be between 1 and 200 characters." };
    }
    const badTitle = refuseControlChars(rawTitle);
    if (badTitle) {
      return { ok: false, status: 400, error: `Task title contains ${badTitle}.` };
    }

    let subtitle: string | null = null;
    if (typeof input.subtitle === "string" && input.subtitle.trim().length > 0) {
      const rawSub = input.subtitle.trim();
      if (rawSub.length > 300 || refuseControlChars(rawSub)) {
        return { ok: false, status: 400, error: "Subtitle is invalid or too long." };
      }
      subtitle = cleanDisplayText(rawSub, 300);
    }

    let linkPath: string | null = null;
    if (typeof input.linkPath === "string" && input.linkPath.trim().length > 0) {
      const norm = normalizePreviewInputPath(input.linkPath, homeDir);
      if (!norm.ok) {
        return { ok: false, status: norm.status, error: norm.error };
      }
      if (isDenylistedPreviewPath(norm.normalizedPath)) {
        return { ok: false, status: 403, error: "Sensitive or private paths cannot be added to the queue." };
      }
      linkPath = norm.normalizedPath;
    }

    const spaceId =
      typeof input.spaceId === "string" && input.spaceId.trim().length > 0
        ? input.spaceId.trim().slice(0, 64)
        : null;
    const ownerSpace = spaceId ? ctx.spaces.find((s) => s.workspaceId === spaceId) : undefined;
    const isLocal = Boolean(linkPath || (ownerSpace && isSpacePrivateForRemote(ownerSpace)));

    const nowIso = new Date(clock()).toISOString();
    const item: ReviewQueueItem = {
      id: `task-${crypto.randomBytes(6).toString("hex")}`,
      title: cleanDisplayText(rawTitle, 200),
      subtitle,
      kind: input.kind === "review" ? "review" : "task",
      source: "manual",
      status: "open",
      priority: input.priority === "high" ? "high" : "normal",
      spaceId,
      spaceLabel: ownerSpace?.label ?? null,
      linkPath,
      updatedAt: nowIso,
      local: isLocal,
    };

    persisted.manualItems.unshift(item);
    savePersisted();
    return { ok: true, item, queue: getQueue(ctx) };
  };

  const patchItem = (
    id: string,
    patch: ReviewQueuePatchInput,
    ctx: ReviewQueueLiveContext
  ): ReviewQueuePatchResult => {
    if (opts.agenda?.isBridgedItem(id, ctx)) {
      const r = bridge.patchReviewQueueTaskInAgenda(opts.agenda, id, patch, ctx);
      return r.ok ? { ok: true, queue: getQueue(ctx) } : r;
    }
    const manualIdx = persisted.manualItems.findIndex((m) => m.id === id);
    const nowIso = new Date(clock()).toISOString();

    if (manualIdx >= 0) {
      const cur = persisted.manualItems[manualIdx]!;
      let nextTitle = cur.title;
      if (patch.title !== undefined) {
        const trimmed = patch.title.trim();
        if (trimmed.length < 1 || trimmed.length > 200 || refuseControlChars(trimmed)) {
          return { ok: false, status: 400, error: "Task title must be between 1 and 200 valid characters." };
        }
        nextTitle = cleanDisplayText(trimmed, 200);
      }
      const nextStatus: ReviewQueueItemStatus = patch.status ?? cur.status;
      const nextPriority: ReviewQueuePriority = patch.priority ?? cur.priority;
      persisted.manualItems[manualIdx] = {
        ...cur,
        title: nextTitle,
        status: nextStatus,
        priority: nextPriority,
        updatedAt: nowIso,
      };
      savePersisted();
      return { ok: true, queue: getQueue(ctx) };
    }

    const { items, artifactMtimes, itemFingerprints } = buildAllItems(ctx);
    const autoItem = items.find((i) => i.id === id);
    if (!autoItem) {
      return { ok: false, status: 404, error: "Review queue item not found." };
    }
    if (!patch.status) {
      return { ok: false, status: 400, error: "Status is required when updating an auto-discovered item." };
    }
    persisted.overrides[id] = {
      status: patch.status,
      updatedAt: nowIso,
      sourceMtimeMs: artifactMtimes.get(id) ?? null,
      sourceFingerprint: itemFingerprints.get(id) ?? null,
    };
    savePersisted();
    return { ok: true, queue: getQueue(ctx) };
  };

  const deleteItem = (id: string, ctx: ReviewQueueLiveContext): ReviewQueueDeleteResult => {
    if (opts.agenda?.isBridgedItem(id, ctx)) {
      const r = bridge.dismissReviewQueueTaskInAgenda(opts.agenda, id, ctx);
      return r.ok ? { ok: true, queue: getQueue(ctx) } : r;
    }
    const manualIdx = persisted.manualItems.findIndex((m) => m.id === id);
    if (manualIdx >= 0) {
      persisted.manualItems.splice(manualIdx, 1);
      savePersisted();
      return { ok: true, queue: getQueue(ctx) };
    }

    const { items, artifactMtimes, itemFingerprints } = buildAllItems(ctx);
    const autoItem = items.find((i) => i.id === id);
    if (!autoItem) {
      return { ok: false, status: 404, error: "Review queue item not found." };
    }
    persisted.overrides[id] = {
      status: "dismissed",
      updatedAt: new Date(clock()).toISOString(),
      sourceMtimeMs: artifactMtimes.get(id) ?? null,
      sourceFingerprint: itemFingerprints.get(id) ?? null,
    };
    savePersisted();
    return { ok: true, queue: getQueue(ctx) };
  };

  return {
    getQueue,
    findItem,
    createManualItem,
    patchItem,
    deleteItem,
    invalidateArtifactCache() {
      lastArtifactScanAt = 0;
    },
  };
}
