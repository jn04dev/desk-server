import type { FeedItem } from "@desk-v2/schema";
import { parseAgyFeedId, type ParsedAgyFeedId } from "./agyFeedIds.js";
import { dropSupersededLiveTurns, joinSplitTalkerReplies } from "./liveVoiceFeedMerge.js";

export { normalizeVoiceTurnText, parseAgyFeedId, type ParsedAgyFeedId } from "./agyFeedIds.js";

interface SortEntry {
  readonly item: FeedItem;
  readonly meta: ParsedAgyFeedId | null;
  readonly seq: number;
  readonly ms: number;
  effMs: number;
}

function samePaneOrUnknown(a: FeedItem, b: FeedItem): boolean {
  return !a.paneId || !b.paneId || a.paneId === b.paneId;
}

function isSameTurnTailForAgyResponse(response: SortEntry, candidate: SortEntry): boolean {
  const respMeta = response.meta;
  if (!respMeta || respMeta.kind !== "a") return false;
  const candMeta = candidate.meta;

  if (candidate.item.role === "activity") {
    if (!samePaneOrUnknown(response.item, candidate.item)) return false;
    if (candidate.item.turnReceipt) return true;
    // Non-step-indexed activity (or legacy activity) occurring in the same turn
    return candMeta === null || candMeta.stepIndex === null;
  }

  if (
    candidate.item.role === "assistant" &&
    (candMeta?.kind === "v" || candMeta?.kind === "lv") &&
    respMeta.sessionKey.length > 0 &&
    candMeta.sessionKey === respMeta.sessionKey
  ) {
    return true;
  }

  return false;
}

function isTurnTailStopBoundary(response: SortEntry, candidate: SortEntry): boolean {
  const respMeta = response.meta;
  if (!respMeta || respMeta.kind !== "a") return true;
  const candMeta = candidate.meta;

  if (candMeta?.kind === "a") return true;
  if (
    candMeta &&
    respMeta.sessionKey.length > 0 &&
    candMeta.sessionKey === respMeta.sessionKey &&
    candMeta.stepIndex !== null &&
    respMeta.stepIndex !== null &&
    candMeta.stepIndex > respMeta.stepIndex
  ) {
    return true;
  }
  if (
    candidate.item.role === "assistant" &&
    !((candMeta?.kind === "v" || candMeta?.kind === "lv") && respMeta.sessionKey.length > 0 && candMeta.sessionKey === respMeta.sessionKey)
  ) {
    return true;
  }
  return false;
}

function reorderNonUserTurnSegment(segment: ReadonlyArray<SortEntry>): SortEntry[] {
  if (segment.length <= 1) return [...segment];
  const arr = [...segment];
  const processed = new Set<string>();

  let i = 0;
  while (i < arr.length) {
    const cur = arr[i]!;
    if (cur.meta?.kind !== "a" || processed.has(cur.item.id)) {
      i++;
      continue;
    }
    processed.add(cur.item.id);

    const pullBefore: SortEntry[] = [];
    const stayAfter: SortEntry[] = [];
    let stopIdx = arr.length;

    for (let j = i + 1; j < arr.length; j++) {
      const cand = arr[j]!;
      if (isTurnTailStopBoundary(cur, cand)) {
        stopIdx = j;
        break;
      }
      if (isSameTurnTailForAgyResponse(cur, cand)) {
        pullBefore.push(cand);
      } else {
        stayAfter.push(cand);
      }
    }

    if (pullBefore.length > 0) {
      arr.splice(i, stopIdx - i, ...pullBefore, cur, ...stayAfter);
      i += pullBefore.length + 1;
    } else {
      i++;
    }
  }

  return arr;
}

export const DEFAULT_FEED_WINDOW_ITEMS = 150;

function sliceFeedPreservingConversation(
  coalesced: ReadonlyArray<FeedItem>,
  maxItems: number
): ReadonlyArray<FeedItem> {
  if (maxItems <= 0) return [];
  if (coalesced.length <= maxItems) return coalesced;

  const convIndices: number[] = [];
  const actIndices: number[] = [];
  for (let i = 0; i < coalesced.length; i++) {
    if (coalesced[i]!.role === "activity") {
      actIndices.push(i);
    } else {
      convIndices.push(i);
    }
  }

  // Reserve a small tail budget for the newest live/recent activity items inside the natural tail
  // so current-turn tool chips and latest turn receipts remain visible without starving conversation turns.
  const naturalTailStart = coalesced.length - maxItems;
  const reserveCap = Math.min(6, Math.floor(maxItems / 10));
  const recentTailAct =
    reserveCap > 0
      ? actIndices.filter((idx) => idx >= naturalTailStart).slice(-reserveCap)
      : [];

  const keep = new Set<number>();
  if (convIndices.length <= maxItems - recentTailAct.length) {
    for (const idx of convIndices) keep.add(idx);
    const remaining = maxItems - keep.size;
    if (remaining > 0) {
      for (const idx of actIndices.slice(-remaining)) keep.add(idx);
    }
  } else {
    for (const idx of recentTailAct) keep.add(idx);
    const remaining = maxItems - keep.size;
    if (remaining > 0) {
      for (const idx of convIndices.slice(-remaining)) keep.add(idx);
    }
  }

  return coalesced.filter((_, idx) => keep.has(idx));
}

/**
 * Deduplicate, chronologically order, enforce Antigravity step_index monotonicity and
 * finalized Live Voice PLANNER_RESPONSE placement at the bottom of its turn segment,
 * and coalesce consecutive non-receipt activity lines.
 */
export function orderAndCoalesceFeed(
  rawItems: ReadonlyArray<FeedItem>,
  maxItems = DEFAULT_FEED_WINDOW_ITEMS
): ReadonlyArray<FeedItem> {
  const byId = new Map<string, { item: FeedItem; seq: number; ms: number }>();
  let seq = 0;

  for (const item of rawItems) {
    const parsedMs = Date.parse(item.at);
    const ms = Number.isFinite(parsedMs) ? parsedMs : 0;
    const prev = byId.get(item.id);
    if (!prev) {
      byId.set(item.id, { item, seq: seq++, ms });
    } else {
      const bestText = item.text.length >= prev.item.text.length ? item.text : prev.item.text;
      const mergedReceipt = item.turnReceipt ?? prev.item.turnReceipt;
      const bestAt = ms >= prev.ms && ms > 0 ? item.at : prev.item.at;
      const bestMs = ms >= prev.ms && ms > 0 ? ms : prev.ms;
      byId.set(item.id, {
        item: {
          ...item,
          at: bestAt,
          text: bestText,
          local: prev.item.local || item.local,
          ...(mergedReceipt ? { turnReceipt: mergedReceipt } : {}),
        },
        seq: prev.seq,
        ms: bestMs,
      });
    }
  }

  let entries: SortEntry[] = Array.from(byId.values()).map(({ item, seq: itemSeq, ms }) => ({
    item,
    meta: parseAgyFeedId(item.id),
    seq: itemSeq,
    ms,
    effMs: ms,
  }));

  // Join split replies first, so a live row is compared with the whole spoken line and not with half of it.
  entries = dropSupersededLiveTurns(joinSplitTalkerReplies(entries));

  // Enforce per-session Antigravity step_index monotonicity so a-<idx> never sorts earlier
  // than intermediate tool activity act-<smallerIdx> when created_at holds turn start time.
  // Skip legacy IDs without a sessionKey so separate historical conversations never interleave.
  const stepsBySession = new Map<string, SortEntry[]>();
  for (const entry of entries) {
    if (entry.meta && entry.meta.sessionKey.length > 0 && entry.meta.stepIndex !== null) {
      const list = stepsBySession.get(entry.meta.sessionKey) ?? [];
      list.push(entry);
      stepsBySession.set(entry.meta.sessionKey, list);
    }
  }
  for (const group of stepsBySession.values()) {
    group.sort((a, b) => {
      const stepDiff = (a.meta!.stepIndex ?? 0) - (b.meta!.stepIndex ?? 0);
      return stepDiff !== 0 ? stepDiff : a.seq - b.seq;
    });
    let prevEffMs = -Infinity;
    let prevStep = -1;
    for (const entry of group) {
      const step = entry.meta!.stepIndex ?? 0;
      if (prevEffMs > -Infinity) {
        const minEff = step > prevStep ? prevEffMs + 1 : prevEffMs;
        if (entry.effMs < minEff) {
          entry.effMs = minEff;
        }
      }
      prevEffMs = entry.effMs;
      prevStep = step;
    }
  }

  entries.sort((a, b) => (a.effMs !== b.effMs ? a.effMs - b.effMs : a.seq - b.seq));

  // Partition on user messages and keep finalized PLANNER_RESPONSE (a-<idx>) at the bottom
  // of its turn segment (after Turn complete receipts and same-turn talker fragments).
  const ordered: FeedItem[] = [];
  let segment: SortEntry[] = [];
  const flushSegment = () => {
    if (segment.length === 0) return;
    for (const entry of reorderNonUserTurnSegment(segment)) {
      ordered.push(entry.item);
    }
    segment = [];
  };

  for (const entry of entries) {
    if (entry.item.role === "user") {
      flushSegment();
      ordered.push(entry.item);
    } else {
      segment.push(entry);
    }
  }
  flushSegment();

  const coalesced: FeedItem[] = [];
  for (const item of ordered) {
    const prev = coalesced[coalesced.length - 1];
    if (
      item.role === "activity" &&
      !item.turnReceipt &&
      prev &&
      prev.role === "activity" &&
      !prev.turnReceipt
    ) {
      coalesced[coalesced.length - 1] = item;
    } else {
      coalesced.push(item);
    }
  }
  return sliceFeedPreservingConversation(coalesced, maxItems);
}
