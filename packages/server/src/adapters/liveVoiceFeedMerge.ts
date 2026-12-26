import type { FeedItem } from "@desk-v2/schema";
import { endsSentence, normalizeVoiceTurnText, type ParsedAgyFeedId } from "./agyFeedIds.js";
import { MAX_EVENT_TEXT, truncateEventText } from "./transcriptParser.js";

const LIVE_VOICE_DEDUPE_WINDOW_MS = 30 * 60_000;
/** Every real split of one spoken sentence in 649 recorded voice steps sits within this gap. */
const TALKER_SPLIT_GAP_MS = 3_000;
const STARTS_MID_SENTENCE_RE = /^\p{Ll}/u;
const MIN_PARTIAL_MATCH_CHARS = 12;
const MIN_REPRINT_CHARS = 24;
const REPRINT_WINDOW_MS = 2 * 60_000;
const MIN_RENDERED_WORD_PAIRS = 8;
const RENDERED_PAIR_SHARE = 0.7;

export interface VoiceFeedEntry {
  readonly item: FeedItem;
  readonly meta: ParsedAgyFeedId | null;
  readonly seq: number;
  readonly ms: number;
}

// Feed rows keep their identity between rebuilds, which come every second or so during a voice call.
// Weak keys, so what is remembered about a row goes away with the row itself.
const normCache = new WeakMap<FeedItem, string>();
const wordPairCache = new WeakMap<FeedItem, ReadonlySet<string>>();
const joinCache = new WeakMap<FeedItem, { readonly next: FeedItem; readonly joined: FeedItem }>();

function normOf(item: FeedItem): string {
  let norm = normCache.get(item);
  if (norm === undefined) {
    norm = normalizeVoiceTurnText(item.text);
    normCache.set(item, norm);
  }
  return norm;
}

function wordPairsOf(item: FeedItem): ReadonlySet<string> {
  let pairs = wordPairCache.get(item);
  if (!pairs) {
    const words = normOf(item).split(" ");
    pairs = new Set(words.slice(1).map((word, i) => `${words[i]} ${word}`));
    wordPairCache.set(item, pairs);
  }
  return pairs;
}

function joinFragments(first: FeedItem, next: FeedItem): FeedItem {
  const cached = joinCache.get(first);
  if (cached?.next === next) return cached.joined;
  const joined: FeedItem = {
    ...first,
    text: truncateEventText(`${first.text.trimEnd()} ${next.text.trimStart()}`, MAX_EVENT_TEXT),
    local: first.local || next.local,
  };
  joinCache.set(first, { next, joined });
  return joined;
}

/**
 * agy writes one spoken reply as several `talker:` lines when a tool call starts mid-sentence. Join a `v-*` reply
 * that stops mid-sentence with the one that follows it, under the first one's id. When the user spoke in between, only
 * a line that itself starts mid-sentence is the rest of the same reply: the user talked over it.
 */
export function joinSplitTalkerReplies<E extends VoiceFeedEntry>(entries: ReadonlyArray<E>): E[] {
  const spoken = entries
    .map((entry, idx) => ({ entry, idx }))
    // A live row is stamped when it was first seen, not when it was said, so it cannot tell who spoke in between
    .filter(({ entry }) => (entry.item.role === "user" ? entry.meta?.kind !== "lv" : entry.item.role === "assistant" && entry.meta?.kind === "v"))
    .sort((a, b) => a.entry.ms - b.entry.ms || a.entry.seq - b.entry.seq);
  const open = new Map<string, { idx: number; lastMs: number; userSpoke: boolean }>();
  const replaced = new Map<number, FeedItem>();
  const absorbed = new Set<number>();
  for (const { entry, idx } of spoken) {
    if (entry.item.role === "user") {
      for (const reply of open.values()) reply.userSpoke = true;
      continue;
    }
    const speaker = `${entry.meta?.sessionKey ?? ""}|${entry.item.paneId ?? ""}`;
    const prev = open.get(speaker);
    const prevItem = prev ? (replaced.get(prev.idx) ?? entries[prev.idx]!.item) : null;
    const continues =
      prev !== undefined &&
      entry.ms - prev.lastMs <= TALKER_SPLIT_GAP_MS &&
      (!prev.userSpoke || STARTS_MID_SENTENCE_RE.test(entry.item.text));
    if (prev && prevItem && continues && !endsSentence(prevItem.text)) {
      replaced.set(prev.idx, joinFragments(prevItem, entry.item));
      absorbed.add(idx);
      prev.lastMs = entry.ms;
    } else {
      open.set(speaker, { idx, lastMs: entry.ms, userSpoke: false });
    }
  }
  if (absorbed.size === 0) return [...entries];
  return entries.flatMap((entry, idx) => {
    if (absorbed.has(idx)) return [];
    const item = replaced.get(idx);
    return [item ? { ...entry, item } : entry];
  });
}

function sameSessionOrPane(lv: VoiceFeedEntry, auth: VoiceFeedEntry): boolean {
  const lvSid = lv.meta?.sessionKey ?? "";
  const authSid = auth.meta?.sessionKey ?? "";
  if (lvSid && authSid && lvSid !== authSid) return false;
  if (lv.item.paneId && auth.item.paneId && lv.item.paneId !== auth.item.paneId) return false;
  return true;
}

interface StoredTurn {
  readonly idx: number;
  /** How much of the text live rows have already accounted for, so a repeated sentence needs its own stored turn. */
  usedUpTo: number;
}

type LiveMatch = { readonly usedUpTo: number; readonly runsPastEnd: boolean };

function matchLiveTurn(live: FeedItem, stored: FeedItem, storedKind: string | undefined, usedUpTo: number): LiveMatch | null {
  const lv = normOf(live);
  const auth = normOf(stored);
  if (!lv || !auth) return null;
  if (lv === auth) return usedUpTo === 0 ? { usedUpTo: auth.length, runsPastEnd: false } : null;
  if (lv.length >= MIN_PARTIAL_MATCH_CHARS && auth.length >= MIN_PARTIAL_MATCH_CHARS) {
    const inside = auth.indexOf(lv, usedUpTo);
    if (inside >= 0) return { usedUpTo: inside + lv.length, runsPastEnd: false };
    // The stored line was cut off while the screen went on
    const head = lv.slice(0, MIN_PARTIAL_MATCH_CHARS);
    for (let pos = auth.indexOf(head, usedUpTo); pos >= 0; pos = auth.indexOf(head, pos + 1)) {
      if (lv.startsWith(auth.slice(pos))) return { usedUpTo: auth.length, runsPastEnd: true };
    }
    if (usedUpTo === 0 && lv.includes(auth)) return { usedUpTo: auth.length, runsPastEnd: false };
  }
  // A written reply on screen has its links and lists drawn differently, so compare neighbouring words instead
  if (storedKind === "a" && live.role === "assistant") {
    const shown = wordPairsOf(live);
    if (shown.size >= MIN_RENDERED_WORD_PAIRS) {
      const written = wordPairsOf(stored);
      let shared = 0;
      for (const pair of shown) if (written.has(pair)) shared++;
      if (shared / shown.size >= RENDERED_PAIR_SHARE) return { usedUpTo, runsPastEnd: false };
    }
  }
  return null;
}

/** The stored line plus what the screen shows after its cut, or null when the two do not line up exactly. */
function completeCutLine(stored: string, live: string): string | null {
  const head = live.slice(0, MIN_PARTIAL_MATCH_CHARS);
  // Earliest first: the longest overlap, so words said twice are not printed a third time
  for (let pos = stored.indexOf(head); pos >= 0; pos = stored.indexOf(head, pos + 1)) {
    if (live.startsWith(stored.slice(pos))) return truncateEventText(stored.slice(0, pos) + live, MAX_EVENT_TEXT);
  }
  return null;
}

/**
 * agy prints what the user said a second time, in full, when they go on talking. Only the fuller print counts.
 * Maps each shorter print to the fuller one after it.
 */
function findReprintedUserRows(entries: ReadonlyArray<VoiceFeedEntry>): Map<number, number> {
  const rows = entries.flatMap((e, idx) => (e.meta?.kind === "lv" && e.item.role === "user" ? [{ e, idx }] : []));
  const reprinted = new Map<number, number>();
  rows.forEach(({ e, idx }, i) => {
    const said = normOf(e.item);
    const next = rows[i + 1];
    if (!next) return;
    const fuller = next.e;
    if (said.length < MIN_REPRINT_CHARS || fuller.ms - e.ms > REPRINT_WINDOW_MS) return;
    if (sameSessionOrPane(e, fuller) && normOf(fuller.item).startsWith(`${said} `)) reprinted.set(idx, next.idx);
  });
  return reprinted;
}

/**
 * Suppress provisional pane-tailed live voice items (`lv-*`) once an authoritative transcript entry (`v-*`, `u-*`,
 * `a-*`, etc.) with matching role & text is present. One stored line can cover several on-screen parts.
 */
export function dropSupersededLiveTurns<E extends VoiceFeedEntry>(entries: ReadonlyArray<E>): E[] {
  if (!entries.some((e) => e.meta?.kind === "lv")) return [...entries];
  const out: E[] = [...entries];
  const stored: StoredTurn[] = [];
  entries.forEach((e, idx) => {
    if (e.meta?.kind === "lv" || (e.item.role !== "user" && e.item.role !== "assistant")) return;
    if (normOf(e.item)) stored.push({ idx, usedUpTo: 0 });
  });

  const markLocal = (idx: number) => {
    const entry = out[idx]!;
    if (!entry.item.local) out[idx] = { ...entry, item: { ...entry.item, local: true } };
  };

  const reprinted = findReprintedUserRows(entries);
  const dropped = new Set(reprinted.keys());
  entries.forEach((lv, i) => {
    if (lv.meta?.kind !== "lv") return;
    const fuller = reprinted.get(i);
    if (fuller !== undefined) {
      // The same words are in the fuller print and in any stored line that matches, so a secret here hides those too
      if (out[i]!.item.local) {
        markLocal(fuller);
        for (const { idx } of stored) {
          const auth = entries[idx]!;
          if (auth.item.role !== lv.item.role || !sameSessionOrPane(lv, auth)) continue;
          if (lv.ms > 0 && auth.ms > 0 && Math.abs(auth.ms - lv.ms) > LIVE_VOICE_DEDUPE_WINDOW_MS) continue;
          if (matchLiveTurn(lv.item, auth.item, auth.meta?.kind, 0)) markLocal(idx);
        }
      }
      return;
    }
    if (!normOf(lv.item)) {
      dropped.add(i);
      return;
    }
    let best: { readonly turn: StoredTurn; readonly match: LiveMatch } | null = null;
    let bestDeltaMs = Infinity;
    for (const turn of stored) {
      const auth = entries[turn.idx]!;
      if (auth.item.role !== lv.item.role || !sameSessionOrPane(lv, auth)) continue;
      const deltaMs = lv.ms > 0 && auth.ms > 0 ? Math.abs(auth.ms - lv.ms) : 0;
      if (deltaMs > LIVE_VOICE_DEDUPE_WINDOW_MS || deltaMs >= bestDeltaMs) continue;
      const match = matchLiveTurn(lv.item, auth.item, auth.meta?.kind, turn.usedUpTo);
      if (!match) continue;
      best = { turn, match };
      bestDeltaMs = deltaMs;
    }
    if (!best) return;
    const { turn, match } = best;
    turn.usedUpTo = match.usedUpTo;
    dropped.add(i);

    const target = out[turn.idx]!;
    let item = target.item;
    if (match.runsPastEnd && target.meta?.kind === "v" && !endsSentence(item.text)) {
      // Leave the cut line alone when the rest of it is already stored as a line of its own
      const restIsStored = stored.some(
        (other) =>
          other !== turn &&
          entries[other.idx]!.item.role === lv.item.role &&
          entries[other.idx]!.ms >= target.ms &&
          sameSessionOrPane(lv, entries[other.idx]!) &&
          normOf(lv.item).endsWith(normOf(entries[other.idx]!.item))
      );
      const whole = restIsStored ? null : completeCutLine(item.text, lv.item.text);
      if (whole) item = { ...item, text: whole };
    }
    // Preserve fail-closed local=true if the provisional item detected a secret or private scope
    if (out[i]!.item.local && !item.local) item = { ...item, local: true };
    if (item !== target.item) out[turn.idx] = { ...target, item };
  });
  return out.filter((_, idx) => !dropped.has(idx));
}
