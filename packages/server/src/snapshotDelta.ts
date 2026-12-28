import {
  CAP_FEED_PATCH_TAIL_V1,
  CAP_FEED_SPLICE_V1,
  CAP_LAZY_FEEDS_V1,
  CAP_SNAPSHOT_DELTA_V1,
  DESK_CAPABILITIES_HEADER,
  LAZY_BACKGROUND_FEED_TAIL,
  type DeskSnapshot,
  type FeedItem,
  type FeedSplice,
  type Space,
  type SpaceFeedDelta,
  type WsSnapshotDeltaMessage,
} from "@desk-v2/schema";
import { DEFAULT_SPACE_FEED_ITEMS } from "./adapters/herdrArtifacts.js";
import { isSpacePrivateForRemote } from "./remotePrivacy.js";

export const SNAPSHOT_DELTA_FALLBACK_RATIO = 0.8;

const MAX_CAP_HEADER_CHARS = 512;
const MAX_CAP_TOKENS = 16;
const MAX_ACTIVE_SPACE_KEY_LEN = 256;

export interface DeskClientCapabilities {
  readonly snapshotDelta: boolean;
  readonly lazyFeeds: boolean;
  readonly feedPatchTail: boolean;
  readonly feedSplice?: boolean;
}

export const NO_DESK_CAPABILITIES: DeskClientCapabilities = {
  snapshotDelta: false,
  lazyFeeds: false,
  feedPatchTail: false,
};

function readHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string {
  if (!headers) return "";
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== target) continue;
    if (Array.isArray(v)) return v.join(",");
    return v ?? "";
  }
  return "";
}

export function parseDeskCapabilities(
  headers?: Record<string, string | string[] | undefined>,
  searchParams?: URLSearchParams | null
): DeskClientCapabilities {
  const parts: string[] = [];
  const headerRaw = readHeaderValue(headers, DESK_CAPABILITIES_HEADER);
  if (headerRaw) parts.push(headerRaw.slice(0, MAX_CAP_HEADER_CHARS));
  const queryRaw = searchParams?.get("caps");
  if (queryRaw) parts.push(queryRaw.slice(0, MAX_CAP_HEADER_CHARS));
  if (parts.length === 0) return NO_DESK_CAPABILITIES;

  let snapshotDelta = false;
  let lazyFeeds = false;
  let feedPatchTail = false;
  let feedSplice: boolean | undefined;
  const tokens = parts.join(",").split(",");
  let seen = 0;
  for (const raw of tokens) {
    if (seen >= MAX_CAP_TOKENS) break;
    const tok = raw.trim().toLowerCase();
    if (!tok) continue;
    seen += 1;
    if (tok === CAP_SNAPSHOT_DELTA_V1) snapshotDelta = true;
    else if (tok === CAP_LAZY_FEEDS_V1) lazyFeeds = true;
    else if (tok === CAP_FEED_PATCH_TAIL_V1) feedPatchTail = true;
    else if (tok === CAP_FEED_SPLICE_V1) feedSplice = true;
  }
  return { snapshotDelta, lazyFeeds, feedPatchTail, feedSplice };
}

export function parseActiveSpaceParam(searchParams?: URLSearchParams | null): string | null {
  const raw = searchParams?.get("activeSpace");
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ACTIVE_SPACE_KEY_LEN) return null;
  return trimmed;
}

export function jsonValueEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonValueEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!(k in objB) || objB[k] === undefined) return false;
    if (!jsonValueEqual(objA[k], objB[k])) return false;
  }
  return true;
}

function feedItemEqual(a: FeedItem, b: FeedItem): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.paneId !== b.paneId ||
    a.role !== b.role ||
    a.text !== b.text ||
    a.at !== b.at ||
    a.local !== b.local
  ) {
    return false;
  }
  return jsonValueEqual(a.turnReceipt ?? null, b.turnReceipt ?? null);
}

function feedArrayEqual(a: ReadonlyArray<FeedItem>, b: ReadonlyArray<FeedItem>): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!feedItemEqual(a[i]!, b[i]!)) return false;
  }
  return true;
}

/**
 * The rows that differ between two feeds, as splices of `prev`. A row is kept only when it is equal
 * and still in order, and every other row of `next` is carried, so the result is always `next`.
 */
function computeFeedSplices(
  prev: ReadonlyArray<FeedItem>,
  next: ReadonlyArray<FeedItem>
): FeedSplice[] {
  const nextIndexById = new Map(next.map((item, i) => [item.id, i]));
  const splices: FeedSplice[] = [];
  let prevPos = 0;
  let nextPos = 0;
  const keepRow = (prevIndex: number, nextIndex: number): void => {
    if (prevIndex > prevPos || nextIndex > nextPos) {
      splices.push({
        index: prevPos,
        deleteCount: prevIndex - prevPos,
        items: next.slice(nextPos, nextIndex),
      });
    }
    prevPos = prevIndex + 1;
    nextPos = nextIndex + 1;
  };
  prev.forEach((item, i) => {
    const match = nextIndexById.get(item.id) ?? -1;
    if (match >= nextPos && feedItemEqual(item, next[match]!)) keepRow(i, match);
  });
  keepRow(prev.length, next.length);
  return splices;
}

export function resolveLazyActiveSpaceKey(
  spaces: ReadonlyArray<Space>,
  preferredSpaceKey: string | null | undefined
): string | null {
  if (spaces.length === 0) return null;
  if (preferredSpaceKey) {
    const match = spaces.find((s) => s.spaceKey === preferredSpaceKey);
    if (match) return match.spaceKey;
  }
  const athena = spaces.find((s) => s.isAthena);
  if (athena) return athena.spaceKey;
  const focused = spaces.find((s) => s.focused);
  if (focused) return focused.spaceKey;
  return spaces[0]!.spaceKey;
}

/**
 * Projects a (already privacy-redacted) DeskSnapshot for `lazy-feeds-v1` clients:
 * the client's active Space retains its full feed while background Spaces keep only
 * a lightweight tail preview plus `feedTotalCount` / `feedTruncated` metadata.
 */
export function projectSnapshotForLazyFeeds(
  snapshot: DeskSnapshot,
  activeSpaceKey: string | null | undefined,
  tailCount = LAZY_BACKGROUND_FEED_TAIL
): DeskSnapshot {
  if (snapshot.spaces.length === 0) return snapshot;
  const clampedTail = Math.max(1, Math.min(tailCount, DEFAULT_SPACE_FEED_ITEMS));
  const resolvedActiveKey = resolveLazyActiveSpaceKey(snapshot.spaces, activeSpaceKey);
  const projectedSpaces: Space[] = snapshot.spaces.map((space) => {
    const totalCount = space.feed.length;
    if (space.spaceKey === resolvedActiveKey) {
      return {
        ...space,
        feedTotalCount: totalCount,
        feedTruncated: false,
      };
    }
    if (totalCount > clampedTail) {
      return {
        ...space,
        feed: space.feed.slice(-clampedTail),
        feedTotalCount: totalCount,
        feedTruncated: true,
      };
    }
    return {
      ...space,
      feedTotalCount: totalCount,
      feedTruncated: false,
    };
  });
  return {
    ...snapshot,
    spaces: projectedSpaces,
  };
}

function hasDisappearedOptionalKey(prev: object, next: object): boolean {
  const prevObj = prev as Record<string, unknown>;
  const nextObj = next as Record<string, unknown>;
  for (const k of Object.keys(prevObj)) {
    if (prevObj[k] !== undefined && nextObj[k] === undefined) {
      return true;
    }
  }
  return false;
}

function computeSpaceDelta(
  prev: Space,
  next: Space,
  opts: { readonly feedPatchTail?: boolean; readonly feedSplice?: boolean } = {}
): { readonly kind: "unchanged" } | { readonly kind: "delta"; readonly delta: SpaceFeedDelta } | { readonly kind: "full_required" } {
  if (prev === next) return { kind: "unchanged" };

  // Any optional field transitioning from present (including null/[]) to undefined cannot be cleared by omission.
  if (hasDisappearedOptionalKey(prev, next)) {
    return { kind: "full_required" };
  }

  const patch: Record<string, unknown> = { spaceKey: next.spaceKey };
  let changed = false;

  if (prev.workspaceId !== next.workspaceId) {
    patch.workspaceId = next.workspaceId;
    changed = true;
  }
  if (prev.number !== next.number) {
    patch.number = next.number;
    changed = true;
  }
  if (prev.label !== next.label) {
    patch.label = next.label;
    changed = true;
  }
  if (prev.isAthena !== next.isAthena) {
    patch.isAthena = next.isAthena;
    changed = true;
  }
  if (prev.focused !== next.focused) {
    patch.focused = next.focused;
    changed = true;
  }
  if (prev.status !== next.status) {
    patch.status = next.status;
    changed = true;
  }
  if (prev.summary !== next.summary) {
    patch.summary = next.summary;
    changed = true;
  }
  if (!jsonValueEqual(prev.checklist, next.checklist)) {
    patch.checklist = next.checklist;
    changed = true;
  }
  if (prev.checklistSource !== next.checklistSource) {
    patch.checklistSource = next.checklistSource;
    changed = true;
  }
  if (prev.ctxPct !== next.ctxPct) {
    patch.ctxPct = next.ctxPct;
    changed = true;
  }
  if (prev.activeOffload !== next.activeOffload) {
    patch.activeOffload = next.activeOffload;
    changed = true;
  }
  if (prev.paneCount !== next.paneCount) {
    patch.paneCount = next.paneCount;
    changed = true;
  }
  if (prev.tabCount !== next.tabCount) {
    patch.tabCount = next.tabCount;
    changed = true;
  }
  if (prev.openDecisionCount !== next.openDecisionCount) {
    patch.openDecisionCount = next.openDecisionCount;
    changed = true;
  }
  if (prev.blockedCount !== next.blockedCount) {
    patch.blockedCount = next.blockedCount;
    changed = true;
  }
  if (prev.local !== next.local) {
    patch.local = next.local;
    changed = true;
  }
  if (prev.primaryPaneId !== next.primaryPaneId) {
    patch.primaryPaneId = next.primaryPaneId;
    changed = true;
  }
  if (!jsonValueEqual(prev.panes, next.panes)) {
    patch.panes = next.panes;
    changed = true;
  }
  if (!jsonValueEqual(prev.artifacts, next.artifacts)) {
    patch.artifacts = next.artifacts;
    changed = true;
  }
  if (prev.updatedAt !== next.updatedAt) {
    patch.updatedAt = next.updatedAt;
    changed = true;
  }
  if ((prev.lastFinishedAt ?? null) !== (next.lastFinishedAt ?? null)) {
    patch.lastFinishedAt = next.lastFinishedAt ?? null;
    changed = true;
  }
  if ((prev.blockedSince ?? null) !== (next.blockedSince ?? null)) {
    patch.blockedSince = next.blockedSince ?? null;
    changed = true;
  }
  if ((prev.lastLine ?? null) !== (next.lastLine ?? null)) {
    patch.lastLine = next.lastLine ?? null;
    changed = true;
  }
  if ((prev.gitBranch ?? null) !== (next.gitBranch ?? null)) {
    patch.gitBranch = next.gitBranch ?? null;
    changed = true;
  }
  if (!jsonValueEqual(prev.queuedPrompts ?? [], next.queuedPrompts ?? [])) {
    patch.queuedPrompts = next.queuedPrompts ?? [];
    changed = true;
  }
  if (prev.feedTotalCount !== next.feedTotalCount && next.feedTotalCount !== undefined) {
    patch.feedTotalCount = next.feedTotalCount;
    changed = true;
  }
  if (prev.feedTruncated !== next.feedTruncated && next.feedTruncated !== undefined) {
    patch.feedTruncated = next.feedTruncated;
    changed = true;
  }

  if (!feedArrayEqual(prev.feed, next.feed)) {
    changed = true;
    let encodedFeed = false;
    let carriedRows = next.feed.length;
    if (prev.feed.length > 0 && next.feed.length > 0) {
      const firstNextId = next.feed[0]!.id;
      const dropHead = prev.feed.findIndex((item) => item.id === firstNextId);
      if (dropHead >= 0) {
        const maxCommon = Math.min(prev.feed.length - dropHead, next.feed.length);
        let commonLen = 0;
        while (
          commonLen < maxCommon &&
          feedItemEqual(prev.feed[dropHead + commonLen]!, next.feed[commonLen]!)
        ) {
          commonLen += 1;
        }
        const prevRemaining = prev.feed.length - dropHead;
        if (commonLen === prevRemaining && commonLen > 0 && commonLen < next.feed.length) {
          patch.feedAppend = next.feed.slice(commonLen);
          patch.feedWindowCap =
            dropHead > 0 ? next.feed.length : Math.max(DEFAULT_SPACE_FEED_ITEMS, next.feed.length);
          encodedFeed = true;
        } else if (opts.feedPatchTail && commonLen > 0) {
          const dropCount = prev.feed.length - (dropHead + commonLen);
          const tailItems = next.feed.slice(commonLen);
          if (tailItems.length < next.feed.length) {
            patch.feedPatchTail =
              dropHead > 0
                ? { dropCount, items: tailItems, windowCap: next.feed.length }
                : { dropCount, items: tailItems };
            carriedRows = tailItems.length;
            encodedFeed = true;
          }
        }
      }
    }
    // The window sheds old tool rows from mid-feed, after which a tail patch carries every later row.
    const splices =
      opts.feedSplice && patch.feedAppend === undefined ? computeFeedSplices(prev.feed, next.feed) : null;
    if (splices && splices.reduce((rows, splice) => rows + splice.items.length, 0) < carriedRows) {
      delete patch.feedPatchTail;
      patch.feedSplices = splices;
    } else if (!encodedFeed) {
      patch.feedReplace = next.feed;
    }
  }

  return changed ? { kind: "delta", delta: patch as unknown as SpaceFeedDelta } : { kind: "unchanged" };
}

export interface ComputeSnapshotDeltaResult {
  readonly hasChanges: boolean;
  /** `null` when `!hasChanges` OR when a removed optional field requires a full snapshot fallback. */
  readonly delta: WsSnapshotDeltaMessage | null;
  readonly effectiveNext: DeskSnapshot;
}

/**
 * Computes a minimal `WsSnapshotDeltaMessage` transforming `prev` into `effectiveNext`.
 * Returns `hasChanges: true, delta: null` when an optional field disappears (e.g. `security`
 * present -> absent) and cannot be cleared via omission, signaling a clean full-snapshot fallback.
 * When `suppressLocalSpaceUpdates` is true (locked remote client), in-place changes to
 * private Spaces (`isSpacePrivateForRemote`) are withheld so private activity never triggers a delta.
 */
export function computeSnapshotDelta(
  prev: DeskSnapshot,
  next: DeskSnapshot,
  opts: {
    readonly baseSeq: number;
    readonly seq: number;
    readonly suppressLocalSpaceUpdates?: boolean;
    readonly feedPatchTail?: boolean;
    readonly feedSplice?: boolean;
  }
): ComputeSnapshotDeltaResult {
  const delta: Record<string, unknown> = {
    type: "snapshot_delta",
    baseSeq: opts.baseSeq,
    seq: opts.seq,
    generatedAt: next.generatedAt,
  };
  let hasChanges = false;
  let requiresFullSnapshot = false;

  if (hasDisappearedOptionalKey(prev, next)) {
    hasChanges = true;
    requiresFullSnapshot = true;
  }

  if (prev.schemaVersion !== next.schemaVersion) {
    delta.schemaVersion = next.schemaVersion;
    hasChanges = true;
  }
  if (prev.port !== next.port) {
    delta.port = next.port;
    hasChanges = true;
  }
  if (prev.portKind !== next.portKind) {
    hasChanges = true;
    if (next.portKind === undefined) {
      requiresFullSnapshot = true;
    } else {
      delta.portKind = next.portKind;
    }
  }
  if (prev.herdrOnline !== next.herdrOnline) {
    delta.herdrOnline = next.herdrOnline;
    hasChanges = true;
  }
  if (prev.herdrError !== next.herdrError) {
    delta.herdrError = next.herdrError;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.decisions, next.decisions)) {
    delta.decisions = next.decisions;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.permissions, next.permissions)) {
    delta.permissions = next.permissions;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.rolloverCandidates, next.rolloverCandidates)) {
    delta.rolloverCandidates = next.rolloverCandidates;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.voice, next.voice)) {
    delta.voice = next.voice;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.telemetry, next.telemetry)) {
    delta.telemetry = next.telemetry;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.reviewQueue ?? null, next.reviewQueue ?? null)) {
    delta.reviewQueue = next.reviewQueue ?? null;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.agenda ?? null, next.agenda ?? null)) {
    delta.agenda = next.agenda ?? null;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.approvals ?? null, next.approvals ?? null)) {
    delta.approvals = next.approvals ?? null;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.attendance ?? null, next.attendance ?? null)) {
    delta.attendance = next.attendance ?? null;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.inbox ?? null, next.inbox ?? null)) {
    delta.inbox = next.inbox ?? null;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.spaceGroups ?? null, next.spaceGroups ?? null)) {
    delta.spaceGroups = next.spaceGroups ?? null;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.decisionThreads ?? null, next.decisionThreads ?? null)) {
    delta.decisionThreads = next.decisionThreads ?? null;
    hasChanges = true;
  }
  if (!jsonValueEqual(prev.security ?? null, next.security ?? null)) {
    hasChanges = true;
    if (next.security === undefined) {
      requiresFullSnapshot = true;
    } else {
      delta.security = next.security;
    }
  }

  const prevByKey = new Map<string, Space>();
  for (const s of prev.spaces) prevByKey.set(s.spaceKey, s);
  const nextByKey = new Map<string, Space>();
  for (const s of next.spaces) nextByKey.set(s.spaceKey, s);

  const removedSpaceKeys: string[] = [];
  for (const s of prev.spaces) {
    if (!nextByKey.has(s.spaceKey)) {
      removedSpaceKeys.push(s.spaceKey);
    }
  }

  const updatedSpaces: SpaceFeedDelta[] = [];
  const effectiveSpaces: Space[] = [];
  for (const nextSpace of next.spaces) {
    const prevSpace = prevByKey.get(nextSpace.spaceKey);
    if (!prevSpace) {
      updatedSpaces.push({ spaceKey: nextSpace.spaceKey, space: nextSpace });
      effectiveSpaces.push(nextSpace);
      hasChanges = true;
      continue;
    }
    if (
      opts.suppressLocalSpaceUpdates &&
      isSpacePrivateForRemote(prevSpace) &&
      isSpacePrivateForRemote(nextSpace)
    ) {
      effectiveSpaces.push(prevSpace);
      continue;
    }
    const spaceDeltaRes = computeSpaceDelta(prevSpace, nextSpace, {
      feedPatchTail: opts.feedPatchTail === true,
      feedSplice: opts.feedSplice === true,
    });
    if (spaceDeltaRes.kind === "full_required") {
      requiresFullSnapshot = true;
      hasChanges = true;
    } else if (spaceDeltaRes.kind === "delta") {
      updatedSpaces.push(spaceDeltaRes.delta);
      hasChanges = true;
    }
    effectiveSpaces.push(nextSpace);
  }

  if (removedSpaceKeys.length > 0) {
    delta.removedSpaceKeys = removedSpaceKeys;
    hasChanges = true;
  }
  if (updatedSpaces.length > 0) {
    delta.updatedSpaces = updatedSpaces;
    hasChanges = true;
  }

  const prevOrder = prev.spaces.map((s) => s.spaceKey);
  const nextOrder = effectiveSpaces.map((s) => s.spaceKey);
  const orderChanged =
    prevOrder.length !== nextOrder.length || prevOrder.some((k, idx) => k !== nextOrder[idx]);
  if (orderChanged) {
    delta.spaceOrder = nextOrder;
    hasChanges = true;
  }

  const effectiveNext: DeskSnapshot = hasChanges
    ? { ...next, spaces: effectiveSpaces }
    : prev;

  return {
    hasChanges,
    delta: hasChanges && !requiresFullSnapshot ? (delta as unknown as WsSnapshotDeltaMessage) : null,
    effectiveNext,
  };
}

/**
 * Pure reference patcher applying a `WsSnapshotDeltaMessage` onto `base`.
 * Mirrors Desk OS `DeskSnapshot.applying(delta:)`.
 */
export function applySnapshotDelta(base: DeskSnapshot, delta: WsSnapshotDeltaMessage): DeskSnapshot {
  const removed = new Set(delta.removedSpaceKeys ?? []);
  const spaceMap = new Map<string, Space>();
  const existingOrder: string[] = [];
  for (const sp of base.spaces) {
    if (removed.has(sp.spaceKey)) continue;
    spaceMap.set(sp.spaceKey, sp);
    existingOrder.push(sp.spaceKey);
  }

  for (const sd of delta.updatedSpaces ?? []) {
    if (sd.space) {
      if (!spaceMap.has(sd.spaceKey)) existingOrder.push(sd.spaceKey);
      spaceMap.set(sd.spaceKey, sd.space);
      continue;
    }
    const cur = spaceMap.get(sd.spaceKey);
    if (!cur) continue;

    let nextFeed: ReadonlyArray<FeedItem> = cur.feed;
    if (sd.feedReplace !== undefined) {
      nextFeed = sd.feedReplace;
    } else if (sd.feedSplices !== undefined) {
      const merged = [...cur.feed];
      for (const { index, deleteCount, items } of sd.feedSplices.toReversed()) {
        merged.splice(index, deleteCount, ...items);
      }
      nextFeed = merged;
    } else if (sd.feedPatchTail !== undefined) {
      const keepCount = Math.max(0, cur.feed.length - Math.max(0, sd.feedPatchTail.dropCount));
      const merged = [...cur.feed.slice(0, keepCount), ...sd.feedPatchTail.items];
      const cap = sd.feedPatchTail.windowCap ?? sd.feedWindowCap;
      nextFeed = cap !== undefined && cap >= 0 && merged.length > cap ? merged.slice(merged.length - cap) : merged;
    } else if (sd.feedAppend !== undefined) {
      const merged = [...cur.feed, ...sd.feedAppend];
      if (sd.feedWindowCap !== undefined && sd.feedWindowCap >= 0 && merged.length > sd.feedWindowCap) {
        nextFeed = merged.slice(merged.length - sd.feedWindowCap);
      } else {
        nextFeed = merged;
      }
    }

    const patched: Space = {
      ...cur,
      workspaceId: sd.workspaceId ?? cur.workspaceId,
      number: sd.number ?? cur.number,
      label: sd.label ?? cur.label,
      isAthena: sd.isAthena ?? cur.isAthena,
      focused: sd.focused ?? cur.focused,
      status: sd.status ?? cur.status,
      summary: sd.summary ?? cur.summary,
      checklist: sd.checklist ?? cur.checklist,
      checklistSource: sd.checklistSource ?? cur.checklistSource,
      ctxPct: sd.ctxPct !== undefined ? sd.ctxPct : cur.ctxPct,
      activeOffload: sd.activeOffload !== undefined ? sd.activeOffload : cur.activeOffload,
      paneCount: sd.paneCount ?? cur.paneCount,
      tabCount: sd.tabCount ?? cur.tabCount,
      openDecisionCount: sd.openDecisionCount ?? cur.openDecisionCount,
      blockedCount: sd.blockedCount ?? cur.blockedCount,
      local: sd.local ?? cur.local,
      primaryPaneId: sd.primaryPaneId !== undefined ? sd.primaryPaneId : cur.primaryPaneId,
      panes: sd.panes ?? cur.panes,
      feed: nextFeed,
      artifacts: sd.artifacts ?? cur.artifacts,
      updatedAt: sd.updatedAt ?? cur.updatedAt,
      ...(sd.lastFinishedAt !== undefined
        ? { lastFinishedAt: sd.lastFinishedAt }
        : cur.lastFinishedAt !== undefined
        ? { lastFinishedAt: cur.lastFinishedAt }
        : {}),
      ...(sd.blockedSince !== undefined
        ? { blockedSince: sd.blockedSince }
        : cur.blockedSince !== undefined
        ? { blockedSince: cur.blockedSince }
        : {}),
      ...(sd.lastLine !== undefined
        ? { lastLine: sd.lastLine }
        : cur.lastLine !== undefined
        ? { lastLine: cur.lastLine }
        : {}),
      ...(sd.gitBranch !== undefined
        ? { gitBranch: sd.gitBranch }
        : cur.gitBranch !== undefined
        ? { gitBranch: cur.gitBranch }
        : {}),
      ...(sd.queuedPrompts !== undefined
        ? { queuedPrompts: sd.queuedPrompts }
        : cur.queuedPrompts !== undefined
        ? { queuedPrompts: cur.queuedPrompts }
        : {}),
      ...(sd.feedTotalCount !== undefined
        ? { feedTotalCount: sd.feedTotalCount }
        : cur.feedTotalCount !== undefined
        ? { feedTotalCount: cur.feedTotalCount }
        : {}),
      ...(sd.feedTruncated !== undefined
        ? { feedTruncated: sd.feedTruncated }
        : cur.feedTruncated !== undefined
        ? { feedTruncated: cur.feedTruncated }
        : {}),
    };
    spaceMap.set(sd.spaceKey, patched);
  }

  let nextSpaces: Space[];
  if (delta.spaceOrder) {
    nextSpaces = [];
    const seen = new Set<string>();
    for (const key of delta.spaceOrder) {
      const sp = spaceMap.get(key);
      if (sp && !seen.has(key)) {
        nextSpaces.push(sp);
        seen.add(key);
      }
    }
    for (const key of existingOrder) {
      if (!seen.has(key)) {
        const sp = spaceMap.get(key);
        if (sp) nextSpaces.push(sp);
      }
    }
  } else {
    nextSpaces = existingOrder.map((k) => spaceMap.get(k)!).filter(Boolean);
  }

  return {
    ...base,
    schemaVersion: delta.schemaVersion ?? base.schemaVersion,
    generatedAt: delta.generatedAt,
    port: delta.port ?? base.port,
    ...(delta.portKind !== undefined
      ? { portKind: delta.portKind }
      : base.portKind !== undefined
      ? { portKind: base.portKind }
      : {}),
    herdrOnline: delta.herdrOnline ?? base.herdrOnline,
    herdrError: delta.herdrError !== undefined ? delta.herdrError : base.herdrError,
    spaces: nextSpaces,
    decisions: delta.decisions ?? base.decisions,
    permissions: delta.permissions ?? base.permissions,
    rolloverCandidates: delta.rolloverCandidates ?? base.rolloverCandidates,
    voice: delta.voice ?? base.voice,
    telemetry: delta.telemetry ?? base.telemetry,
    ...(delta.reviewQueue !== undefined
      ? { reviewQueue: delta.reviewQueue }
      : base.reviewQueue !== undefined
      ? { reviewQueue: base.reviewQueue }
      : {}),
    ...(delta.agenda !== undefined
      ? { agenda: delta.agenda }
      : base.agenda !== undefined
      ? { agenda: base.agenda }
      : {}),
    ...(delta.approvals !== undefined
      ? { approvals: delta.approvals }
      : base.approvals !== undefined
      ? { approvals: base.approvals }
      : {}),
    ...(delta.attendance !== undefined
      ? { attendance: delta.attendance }
      : base.attendance !== undefined
      ? { attendance: base.attendance }
      : {}),
    ...(delta.inbox !== undefined
      ? { inbox: delta.inbox }
      : base.inbox !== undefined
      ? { inbox: base.inbox }
      : {}),
    ...(delta.spaceGroups !== undefined
      ? { spaceGroups: delta.spaceGroups }
      : base.spaceGroups !== undefined
      ? { spaceGroups: base.spaceGroups }
      : {}),
    ...(delta.decisionThreads !== undefined
      ? { decisionThreads: delta.decisionThreads }
      : base.decisionThreads !== undefined
      ? { decisionThreads: base.decisionThreads }
      : {}),
    ...(delta.security !== undefined
      ? { security: delta.security }
      : base.security !== undefined
      ? { security: base.security }
      : {}),
  };
}
