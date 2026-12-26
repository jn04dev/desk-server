import crypto from "node:crypto";
import type { FeedItem } from "@desk-v2/schema";
import { endsSentence, hasTrailingEllipsis, normalizeVoiceTurnText, stripTrailingEllipsis } from "./agyFeedIds.js";
import { finalizeLiveTurn, type ParsedLiveVoiceTurn } from "./liveVoiceScreenParser.js";

const MAX_TRACKED_TURNS_PER_PANE = 120;
/** Text this long, found in both readings, marks them as two readings of one turn. */
const STITCH_HEAD_CHARS = 32;
const MIN_STITCH_CHARS = 12;

export interface SettleWindows {
  /** Unchanged for this long: a turn that ends a sentence is complete. */
  readonly settleMs: number;
  /** Unchanged for this long: a turn that stops mid-sentence is taken as final all the same. */
  readonly unfinishedSettleMs: number;
}

interface TrackedTurn {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly at: string;
  text: string;
  norm: string;
  local: boolean;
  changedMs: number;
  /** The row the feed shows. Follows `text` only once the turn has settled. */
  shown: FeedItem | null;
}

interface IncomingTurn {
  readonly turn: ParsedLiveVoiceTurn;
  readonly norm: string;
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let n = 0;
  while (n < max && a.charCodeAt(n) === b.charCodeAt(n)) n++;
  return n;
}

/**
 * Join two readings of one turn when the later one starts partway through the earlier: the top may have scrolled
 * off, and the tail may have grown or been reprinted (agy collapses a link once it is complete). `null` when they
 * share no opening. `mayLeadWithOther` also accepts a later reading that starts with the end of the turn above it.
 */
export function stitchReadings(earlier: string, later: string, mayLeadWithOther = false): string | null {
  const next = stripTrailingEllipsis(later);
  const known = stripTrailingEllipsis(earlier);
  const head = next.slice(0, STITCH_HEAD_CHARS);
  if (head.length < MIN_STITCH_CHARS) return null;
  let bestPos = -1;
  let bestShared = 0;
  for (let pos = known.indexOf(head); pos >= 0; pos = known.indexOf(head, pos + 1)) {
    const shared = commonPrefixLength(known.slice(pos), next);
    if (shared > bestShared) {
      bestShared = shared;
      bestPos = pos;
    }
  }
  if (bestPos >= 0) {
    // The later reading only repeats what is already known, unless it shows that the text stops here after all
    const addsNothing = bestShared === next.length && (next !== later || bestPos + next.length < known.length);
    return addsNothing ? earlier : known.slice(0, bestPos) + later;
  }
  if (mayLeadWithOther) {
    const opening = known.slice(0, STITCH_HEAD_CHARS);
    const pos = opening.length >= MIN_STITCH_CHARS ? later.indexOf(opening) : -1;
    if (pos > 0) return later.slice(pos);
  }
  return null;
}

function matchesStored(prev: TrackedTurn, inc: IncomingTurn, allowClippedLeadingFragment: boolean): boolean {
  if (allowClippedLeadingFragment) {
    // Top of visible viewport can slice partway through a wrapped user prompt (which may merge
    // into the following indented assistant turn so `inc.norm.endsWith(prev.norm)`)
    // or partway through an assistant paragraph (`prev.norm.endsWith(inc.norm)`).
    if (
      prev.norm === inc.norm ||
      (inc.norm.length >= 6 && prev.norm.endsWith(inc.norm)) ||
      (inc.norm.length >= 10 && prev.norm.includes(inc.norm)) ||
      (prev.role === inc.turn.role && prev.norm.length >= 10 && inc.norm.endsWith(prev.norm))
    ) {
      return true;
    }
  }
  if (prev.role !== inc.turn.role) return false;
  if (prev.norm === inc.norm) return true;
  if (prev.norm.length >= 6 && inc.norm.startsWith(prev.norm)) return true;
  if (inc.norm.length >= 6 && prev.norm.startsWith(inc.norm)) return true;
  return false;
}

/**
 * The newest stored turn may have been reprinted since the last reading. While it is still being printed, one in
 * the same place is the same turn whatever it says now. Once shown, or alone on screen, it must share text: a short
 * answer such as "Yes." said twice looks like the same place.
 */
function newestTurnWasReprinted(prev: TrackedTurn, inc: IncomingTurn, isFirstOnScreen: boolean): boolean {
  if (prev.role !== inc.turn.role) return false;
  if (!isFirstOnScreen && prev.shown === null) return true;
  return stitchReadings(prev.text, inc.turn.text, isFirstOnScreen) !== null;
}

/** Start of the longest run of newest stored turns that lines up with the top of the screen, or -1. */
function findOverlapStart(stored: ReadonlyArray<TrackedTurn>, incoming: ReadonlyArray<IncomingTurn>): number {
  const maxOverlap = Math.min(stored.length, incoming.length);
  for (const allowReprint of [false, true]) {
    for (let overlap = maxOverlap; overlap >= 1; overlap--) {
      const start = stored.length - overlap;
      let allMatch = true;
      for (let k = 0; k < overlap && allMatch; k++) {
        const prev = stored[start + k]!;
        const inc = incoming[k]!;
        allMatch =
          matchesStored(prev, inc, k === 0) ||
          (allowReprint && k === overlap - 1 && newestTurnWasReprinted(prev, inc, k === 0));
      }
      if (allMatch) return start;
    }
  }
  return -1;
}

function isClippedFragmentOfStored(stored: ReadonlyArray<TrackedTurn>, inc: IncomingTurn): boolean {
  return stored.some(
    (prev) =>
      (inc.norm.length >= 6 && prev.norm.endsWith(inc.norm)) ||
      (inc.norm.length >= 10 && prev.norm.includes(inc.norm))
  );
}

function findNewestStoredMatch(
  stored: ReadonlyArray<TrackedTurn>,
  incoming: ReadonlyArray<IncomingTurn>
): { readonly storedIdx: number; readonly incomingIdx: number } | null {
  for (let j = incoming.length - 1; j >= 0; j--) {
    for (let i = stored.length - 1; i >= 0; i--) {
      if (matchesStored(stored[i]!, incoming[j]!, j === 0)) return { storedIdx: i, incomingIdx: j };
    }
  }
  return null;
}

/**
 * Turns of one live call, read off the screen again and again. Each spoken turn keeps one id for the whole call and
 * reaches the feed only when it is complete: another turn follows it, it stopped changing, or the call ended.
 */
export class LiveVoiceTurnTracker {
  private readonly callTag: string;
  private sessionId: string;
  private nextSlot = 0;
  private lastTurnMs: number;
  private turns: TrackedTurn[] = [];

  constructor(
    private readonly paneId: string,
    sessionId: string,
    private readonly windows: SettleWindows,
    nowMs: number
  ) {
    this.sessionId = sessionId;
    this.lastTurnMs = nowMs - 1;
    this.callTag = crypto.createHash("sha1").update(`${paneId}:${sessionId}:${nowMs}`).digest("hex").slice(0, 8);
  }

  /** False when `sessionId` names another conversation, which needs a tracker of its own. */
  adoptSession(sessionId: string): boolean {
    if (sessionId && this.sessionId && sessionId !== this.sessionId) return false;
    if (sessionId) this.sessionId = sessionId;
    return true;
  }

  /** Take in one reading of the screen. Shows nothing by itself: call `settle` afterwards. */
  read(parsed: ReadonlyArray<ParsedLiveVoiceTurn>, nowMs: number): void {
    let incoming: ReadonlyArray<IncomingTurn> = parsed
      .map((turn) => ({ turn, norm: normalizeVoiceTurnText(turn.text) }))
      .filter((x) => x.norm.length > 0);
    if (incoming.length === 0) return;
    if (this.turns.length === 0) {
      this.append(incoming, nowMs);
      return;
    }

    let start = findOverlapStart(this.turns, incoming);
    // If top line of viewport clipped partway through a stored turn, drop the leading fragment before re-matching
    if (start < 0 && incoming.length > 1 && isClippedFragmentOfStored(this.turns, incoming[0]!)) {
      incoming = incoming.slice(1);
      start = findOverlapStart(this.turns, incoming);
    }
    if (start >= 0) {
      const overlap = this.turns.length - start;
      for (let k = 0; k < overlap; k++) this.update(start + k, incoming[k]!, k === 0, nowMs);
      this.append(incoming.slice(overlap), nowMs);
      return;
    }

    // Fallback: find the latest visible turn that already exists in this call so mid-scroll edits/clips never duplicate
    const match = findNewestStoredMatch(this.turns, incoming);
    if (match) {
      // The same words from the user, now with another answer under them, were said a second time
      const answer = this.turns[match.storedIdx + 1];
      const saidAgain =
        incoming[match.incomingIdx]!.turn.role === "user" &&
        incoming[match.incomingIdx + 1]?.turn.role === "assistant" &&
        answer?.role === "assistant" &&
        answer.shown !== null;
      if (!saidAgain) this.update(match.storedIdx, incoming[match.incomingIdx]!, match.incomingIdx === 0, nowMs);
      this.append(incoming.slice(match.incomingIdx + (saidAgain ? 0 : 1)), nowMs);
    } else if (incoming.length > 1 || !isClippedFragmentOfStored(this.turns, incoming[0]!)) {
      this.append(incoming, nowMs);
    }
  }

  /** Move completed turns into the feed. `callEnded` completes them all. True when a feed row changed. */
  settle(nowMs: number, callEnded = false): boolean {
    let changed = false;
    this.turns.forEach((turn, i) => {
      if (turn.shown && turn.local && !turn.shown.local) {
        // Privacy never waits for the text to settle
        turn.shown = { ...turn.shown, local: true };
        changed = true;
      }
      const wait = endsSentence(turn.text) ? this.windows.settleMs : this.windows.unfinishedSettleMs;
      const complete = callEnded || i < this.turns.length - 1 || nowMs - turn.changedMs >= wait;
      if (!complete || (turn.shown && turn.shown.text === turn.text)) return;
      turn.shown = { id: turn.id, paneId: this.paneId, role: turn.role, text: turn.text, at: turn.at, local: turn.local };
      changed = true;
    });
    return changed;
  }

  items(): FeedItem[] {
    return this.turns.flatMap((turn) => (turn.shown ? [turn.shown] : []));
  }

  private append(items: ReadonlyArray<IncomingTurn>, nowMs: number): void {
    for (const { turn, norm } of items) {
      const turnMs = Math.max(nowMs, this.lastTurnMs + 1);
      this.lastTurnMs = turnMs;
      this.turns.push({
        id: this.makeItemId(this.nextSlot++),
        role: turn.role,
        at: new Date(turnMs).toISOString(),
        text: turn.text,
        norm,
        local: turn.hadSecret,
        changedMs: nowMs,
        shown: null,
      });
    }
    if (this.turns.length > MAX_TRACKED_TURNS_PER_PANE) this.turns = this.turns.slice(-MAX_TRACKED_TURNS_PER_PANE);
  }

  private update(index: number, inc: IncomingTurn, isFirstOnScreen: boolean, nowMs: number): void {
    const prev = this.turns[index]!;
    if (inc.turn.hadSecret) prev.local = true;
    if (prev.role !== inc.turn.role) return;
    let text = stitchReadings(prev.text, inc.turn.text, isFirstOnScreen);
    if (text === null) {
      const grew = inc.turn.text.length > prev.text.length;
      const extendsStored = inc.norm.startsWith(prev.norm);
      const finished = inc.norm === prev.norm && !hasTrailingEllipsis(inc.turn.text) && hasTrailingEllipsis(prev.text);
      // Never overwrite a clean stored turn with a viewport-clipped top fragment (e.g. clipped user tail merged into assistant)
      if (isFirstOnScreen && !extendsStored) return;
      // A stored turn with turns after it is finished; only the newest can still be rewritten to something shorter
      if (!grew && !finished && (index < this.turns.length - 1 || prev.norm.startsWith(inc.norm))) return;
      text = inc.turn.text;
    }
    if (text === prev.text) return;
    const clean = finalizeLiveTurn(prev.role, text);
    if (!clean) return;
    if (clean.hadSecret) prev.local = true;
    if (clean.text === prev.text) return;
    prev.text = clean.text;
    prev.norm = normalizeVoiceTurnText(clean.text);
    prev.changedMs = nowMs;
  }

  private makeItemId(slotIndex: number): string {
    const cleanSid = this.sessionId.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 16);
    return `${cleanSid ? `agy:${cleanSid}:` : "agy:"}lv-${this.callTag}-${slotIndex}`;
  }
}
