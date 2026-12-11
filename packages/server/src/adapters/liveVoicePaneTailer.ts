import { execFile as execFileCb } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";
import type { AgentKind, FeedItem, Pane, PaneStatus } from "@desk-v2/schema";
import { isPrivatePath, sanitizeForDisplay, stripAnsi, stripBidi } from "../privacy.js";
import { detectAgyLiveVoiceInScreen, isRouterAgyPane } from "../voice/nativeCliAudio.js";
import { normalizeVoiceTurnText } from "./feedOrdering.js";
import { MAX_EVENT_TEXT, redactSecrets, truncateEventText } from "./transcriptParser.js";

export { normalizeVoiceTurnText } from "./feedOrdering.js";

const execFileAsync = promisify(execFileCb);

const PANE_ID_RE = /^[A-Za-z0-9:_-]{2,64}$/;
const RULE_LINE_RE = /^[─━═\-_=]{4,}$/;
const BOX_BORDER_RE = /^[┌┐└┘├┤┬┴┼╭╮╰╯│┃║─━═\s]+$/;
const SPINNER_LINE_RE = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣽⣻⢿⡿⣟⣯⣷]\s*/;
const SHELL_PROMPT_RE = /^(?:\([^)]+\)\s+)?[A-Za-z0-9._-]+@[A-Za-z0-9._-]+\s+.*[%$#](?:\s|$)/;
const BANNER_ART_RE = /[▄▀█]{2,}/;
const BANNER_META_RE = /^(?:Antigravity CLI\s+\d|Gemini API key\b|~\/|\/Users\/)/;
const LIVE_FOOTER_RE = /^(?:●|•|\*)\s*Live\s+\d{1,2}:\d{2}\b/;
const MODEL_STATUS_RE = /^(?:Gemini|Claude|GPT|Codex)\b.*(?:·\s*ctx\s+\d+%|ctx\s+\d+%)/i;
const THOUGHT_CHROME_RE = /^[○●▸▾]\s+Thought\s+for\b/i;
const TOOL_CHROME_RE =
  /^[●○]\s+(?:Explored|Exploring|Ran|Running|Edited|Editing|Wrote|Writing|Read|Reading|Spawned|Spawning|Searched|Searching|Listed|Listing|Checked|Checking|Called|Calling|Updated|Updating|Created|Creating|Deleted|Deleting|Fixed|Fixing|Built|Building|Fetched|Fetching|Analyzed|Analyzing|Completed|Started|Waiting|Killed|Killing)\b/;
const MORE_ACTIONS_RE = /^…\s+\d+\s+more\s+actions?\b/i;
const SUBTREE_CHROME_RE = /^\s*⎿\s*/;
const TIP_CHROME_RE = /^\s*(?:[└╰⎿]\s*Tip:\s|Tip:\s+(?:Press|Use|Run|Type)\s)/i;
const BG_TASK_CHROME_RE = /^\s*●\s+(?:\[\d{2}:\d{2}:\d{2}\]\s|Agent\()/;
const CTRL_EXPAND_ONLY_RE = /^\s*\(ctrl\+o\s+to\s+expand\)\s*$/i;
const CTRL_EXPAND_TRAIL_RE = /\s*\(ctrl\+o\s+to\s+expand\)\s*$/i;
const CHECKLIST_ITEM_RE = /^\s{2,}[●○✓✗]\s+\S/;
const STEP_STATUS_RE = /^\s*\d+\/\d+\s+steps?\s*·/i;

const EXPLICIT_USER_EMOJI_RE = /^(?:🎤|🎙️?|👤)\s*(?:(?:You|User):\s*)?(.+)$/i;
const EXPLICIT_USER_LABEL_RE = /^(?:You|User):\s+(.+)$/i;
const PROMPT_USER_RE = /^>\s+(.+)$/;
const EXPLICIT_ASST_EMOJI_RE = /^(?:🔊|🤖|◆|◇|✦|✧)\s*(?:(?:Antigravity|Athena|Talker|Assistant|Voice|Agent):\s*)?(.+)$/i;
const EXPLICIT_ASST_LABEL_RE = /^(?:Antigravity|Athena|Talker|Assistant|Voice):\s+(.+)$/i;

const DEFAULT_POLL_MS = 1_000;
const DEFAULT_GRACE_MS = 15_000;
const DEFAULT_READ_TIMEOUT_MS = 1_500;
const MAX_TRACKED_TURNS_PER_PANE = 120;

export interface ParsedLiveVoiceTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly hadSecret: boolean;
}

export interface ParsedLiveVoiceScreen {
  readonly active: boolean;
  readonly muted: boolean;
  readonly turns: ReadonlyArray<ParsedLiveVoiceTurn>;
}

export interface LiveVoicePaneCandidate {
  readonly spaceKey: string;
  readonly paneId: string;
  readonly agent: AgentKind;
  readonly role?: Pane["role"];
  readonly status: PaneStatus;
  readonly model?: string | null;
  readonly title?: string | null;
  readonly cwd?: string | null;
  readonly sessionId?: string | null;
  readonly local: boolean;
  readonly spaceLocal: boolean;
  readonly isVoiceActive: boolean;
}

export type LiveVoiceExecFn = (
  file: string,
  args: ReadonlyArray<string>,
  options: { readonly timeout?: number; readonly maxBuffer?: number }
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface LiveVoicePaneTailerOptions {
  readonly herdrBin?: string;
  readonly pollMs?: number;
  readonly graceMs?: number;
  readonly clock?: () => number;
  readonly execFile?: LiveVoiceExecFn;
  readonly onFastFeedUpdate?: (spaceKeys: ReadonlyArray<string>) => void;
}

export interface LiveVoicePaneTailerApi {
  readonly syncPanes: (panes: ReadonlyArray<LiveVoicePaneCandidate>) => Promise<ReadonlyArray<string>>;
  readonly getItemsForSpace: (spaceKey: string) => ReadonlyArray<FeedItem>;
  readonly getActivePaneIds: () => ReadonlyArray<string>;
  readonly stop: () => void;
}

interface TrackedTurn {
  readonly id: string;
  readonly slotIndex: number;
  readonly role: "user" | "assistant";
  text: string;
  norm: string;
  at: string;
  atMs: number;
  local: boolean;
}

interface ActivePaneState {
  spaceKey: string;
  paneId: string;
  sessionId: string;
  readonly callTag: string;
  nextSlot: number;
  lastTurnMs: number;
  turns: TrackedTurn[];
  endedAtMs: number | null;
}

function isRuleOrBorder(trimmed: string): boolean {
  if (!trimmed) return false;
  if (RULE_LINE_RE.test(trimmed)) return true;
  if (/^[│┃║].*[│┃║]$/.test(trimmed)) return true;
  if (trimmed.length >= 4 && BOX_BORDER_RE.test(trimmed) && /[┌┐└┘├┤┬┴┼╭╮╰╯│┃║─━═]/.test(trimmed)) {
    return true;
  }
  return false;
}

function isChromeLine(trimmed: string): boolean {
  if (!trimmed) return false;
  if (isRuleOrBorder(trimmed)) return true;
  if (SPINNER_LINE_RE.test(trimmed)) return true;
  if (BANNER_ART_RE.test(trimmed) || BANNER_META_RE.test(trimmed)) return true;
  if (SHELL_PROMPT_RE.test(trimmed)) return true;
  if (LIVE_FOOTER_RE.test(trimmed) || MODEL_STATUS_RE.test(trimmed)) return true;
  if (
    MORE_ACTIONS_RE.test(trimmed) ||
    SUBTREE_CHROME_RE.test(trimmed) ||
    TIP_CHROME_RE.test(trimmed) ||
    BG_TASK_CHROME_RE.test(trimmed) ||
    CTRL_EXPAND_ONLY_RE.test(trimmed)
  ) {
    return true;
  }
  if (STEP_STATUS_RE.test(trimmed)) return true;
  return false;
}

function isChromeBlockStarter(trimmed: string): boolean {
  return THOUGHT_CHROME_RE.test(trimmed) || TOOL_CHROME_RE.test(trimmed);
}

function isFooterStatusLine(trimmed: string): boolean {
  const hasLiveClock = LIVE_FOOTER_RE.test(trimmed);
  const hasFooterKeys = /\bf6\s+(?:un)?mute\b/i.test(trimmed) && /\bf7\s+hang\s*up\b/i.test(trimmed);
  return hasLiveClock && (hasFooterKeys || /[·•|]/.test(trimmed));
}

function stripBottomPromptChrome(lines: ReadonlyArray<string>): string[] {
  // Find the Live Voice footer line near the bottom of the screen
  let liveLineIdx = -1;
  let nonEmptySeen = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i]!.trim();
    if (!t || RULE_LINE_RE.test(t)) continue;
    nonEmptySeen++;
    if (isFooterStatusLine(t)) {
      liveLineIdx = i;
      break;
    }
    if (nonEmptySeen >= 8) break;
  }
  if (liveLineIdx < 0) return [];

  let end = liveLineIdx;

  // Strip blank lines and bottom horizontal rules directly above the Live footer
  while (end > 0) {
    const t = lines[end - 1]!.trim();
    if (!t || isRuleOrBorder(t)) {
      end--;
    } else {
      break;
    }
  }

  // Strip the active bottom input prompt box (`>` or `> partial draft` + wrapped lines) right above the footer rule.
  // Walk back past any wrapped draft lines (2-space indented or plain) to see if they belong to a bottom `>` box.
  if (end > 0) {
    let probe = end - 1;
    let draftLines = 0;
    while (probe >= 0 && draftLines < 6) {
      const raw = lines[probe]!;
      const t = raw.trim();
      if (!t || isRuleOrBorder(t)) break;
      if (/^>(?:\s|$)/.test(t)) {
        // Confirm this `>` sits inside a bottom prompt frame (bare `>` or framed above by a horizontal rule)
        const prevNonBlank = probe > 0 ? lines[probe - 1]!.trim() : "";
        const isEmptyPrompt = t === ">";
        const framedAbove = isRuleOrBorder(prevNonBlank);
        if (isEmptyPrompt || framedAbove) {
          end = probe;
          while (end > 0 && (!lines[end - 1]!.trim() || isRuleOrBorder(lines[end - 1]!.trim()))) {
            end--;
          }
        }
        break;
      }
      if (/^\s{2}\S/.test(raw)) {
        probe--;
        draftLines++;
        continue;
      }
      break;
    }
  }

  // Strip any trailing live checklist / spinner widget sitting right above the prompt box
  while (end > 0) {
    const raw = lines[end - 1]!;
    const t = raw.trim();
    if (
      !t ||
      isRuleOrBorder(t) ||
      SPINNER_LINE_RE.test(t) ||
      SUBTREE_CHROME_RE.test(raw) ||
      TIP_CHROME_RE.test(raw) ||
      BG_TASK_CHROME_RE.test(raw) ||
      CHECKLIST_ITEM_RE.test(raw) ||
      STEP_STATUS_RE.test(t)
    ) {
      end--;
    } else {
      break;
    }
  }

  return lines.slice(0, end);
}

function finalizeParsedTurn(role: "user" | "assistant", rawParts: ReadonlyArray<string>): ParsedLiveVoiceTurn | null {
  const joined = rawParts
    .join("\n")
    .replace(CTRL_EXPAND_TRAIL_RE, "")
    .trim();
  if (!joined) return null;
  const bidiClean = stripBidi(joined);
  const redacted = redactSecrets(joined);
  const sanitized = sanitizeForDisplay(redacted);
  const hadSecret = redacted !== joined || sanitized !== bidiClean;
  const clean = truncateEventText(sanitized.trim(), MAX_EVENT_TEXT);
  if (!clean || normalizeVoiceTurnText(clean).length === 0) return null;
  return { role, text: clean, hadSecret };
}

/**
 * Parse live spoken conversation turns from a visible Antigravity (`agy`) Herdr pane.
 * Activates strictly when `detectAgyLiveVoiceInScreen` confirms an active `● Live` footer;
 * returns `{ active: false, muted: false, turns: [] }` otherwise.
 */
export function parseAgyLiveVoicePane(screenText: string): ParsedLiveVoiceScreen {
  const liveState = detectAgyLiveVoiceInScreen(screenText);
  if (!liveState.active) {
    return { active: false, muted: false, turns: [] };
  }

  const cleanScreen = stripAnsi(screenText);
  const rawLines = cleanScreen.split(/\r?\n/);
  const bodyLines = stripBottomPromptChrome(rawLines);
  if (bodyLines.length === 0) {
    return { active: true, muted: liveState.muted, turns: [] };
  }

  const turns: ParsedLiveVoiceTurn[] = [];
  const state: { mode: "none" | "skip_chrome" | "user" | "assistant" } = { mode: "none" };
  let curRole: "user" | "assistant" | null = null;
  let curParagraphs: string[] = [];
  let curLineBuf = "";
  let pendingBlank = false;
  let seenAnyTurn = false;

  const flushLineBuf = () => {
    if (curLineBuf.trim()) {
      curParagraphs.push(curLineBuf.trim());
    }
    curLineBuf = "";
  };

  const flushTurn = () => {
    flushLineBuf();
    if (curRole && curParagraphs.length > 0) {
      const finalized = finalizeParsedTurn(curRole, curParagraphs);
      if (finalized) {
        turns.push(finalized);
        seenAnyTurn = true;
      }
    }
    curRole = null;
    curParagraphs = [];
    pendingBlank = false;
  };

  const startTurn = (role: "user" | "assistant", firstChunk: string) => {
    flushTurn();
    state.mode = role;
    curRole = role;
    curLineBuf = firstChunk.trim();
    pendingBlank = false;
  };

  for (const rawLine of bodyLines) {
    const trimmed = rawLine.trim();

    if (!trimmed) {
      if (state.mode === "skip_chrome") {
        state.mode = "none";
      } else if (state.mode === "user") {
        flushTurn();
        state.mode = "none";
      } else if (state.mode === "assistant") {
        flushLineBuf();
        pendingBlank = true;
      }
      continue;
    }

    if (isChromeBlockStarter(trimmed)) {
      flushTurn();
      state.mode = "skip_chrome";
      continue;
    }

    if (isChromeLine(trimmed)) {
      flushTurn();
      state.mode = "none";
      continue;
    }

    // Check explicit user/assistant turn starters first
    const userEmoji = EXPLICIT_USER_EMOJI_RE.exec(trimmed);
    if (userEmoji) {
      startTurn("user", userEmoji[1]!);
      continue;
    }
    const userLabel = EXPLICIT_USER_LABEL_RE.exec(trimmed);
    if (userLabel) {
      startTurn("user", userLabel[1]!);
      continue;
    }
    // Column-0 `> ...` only: indented `  > quote` inside assistant replies stays assistant text
    const promptUser = PROMPT_USER_RE.exec(rawLine);
    if (promptUser) {
      startTurn("user", promptUser[1]!);
      continue;
    }

    const asstEmoji = EXPLICIT_ASST_EMOJI_RE.exec(trimmed);
    if (asstEmoji) {
      startTurn("assistant", asstEmoji[1]!);
      continue;
    }
    const asstLabel = EXPLICIT_ASST_LABEL_RE.exec(trimmed);
    if (asstLabel) {
      startTurn("assistant", asstLabel[1]!);
      continue;
    }

    // Continuation lines inside skipped chrome blocks stay ignored
    if (state.mode === "skip_chrome") {
      continue;
    }

    const isIndented = /^  \S/.test(rawLine);

    if (state.mode === "user") {
      // Wrapped user turn line (no blank line between `> ...` and `  continuation`)
      curLineBuf = curLineBuf ? `${curLineBuf} ${trimmed}` : trimmed;
      continue;
    }

    if (state.mode === "assistant") {
      if (pendingBlank) {
        curLineBuf = trimmed;
        pendingBlank = false;
      } else {
        curLineBuf = curLineBuf ? `${curLineBuf} ${trimmed}` : trimmed;
      }
      continue;
    }

    // state.mode === "none": indented assistant text block (Antigravity CLI standard) or plain reply after a user turn
    if (isIndented || seenAnyTurn) {
      startTurn("assistant", trimmed);
    }
  }

  flushTurn();
  return { active: true, muted: liveState.muted, turns };
}

function hasLiveTitleHint(title: string | null | undefined): boolean {
  if (!title) return false;
  return /(?:●|•)\s*Live\b/i.test(title);
}

function defaultExec(
  file: string,
  args: ReadonlyArray<string>,
  options: { readonly timeout?: number; readonly maxBuffer?: number }
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return execFileAsync(file, [...args], {
    timeout: options.timeout ?? DEFAULT_READ_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? 1024 * 1024,
  }) as Promise<{ readonly stdout: string; readonly stderr: string }>;
}

function turnMatchesForAlignment(
  prev: TrackedTurn,
  incoming: ParsedLiveVoiceTurn,
  incomingNorm: string,
  allowClippedLeadingFragment = false
): boolean {
  if (allowClippedLeadingFragment) {
    // Top of visible viewport can slice partway through a wrapped user prompt (which may merge
    // into the following indented assistant turn so `incomingNorm.endsWith(prev.norm)`)
    // or partway through an assistant paragraph (`prev.norm.endsWith(incomingNorm)`).
    if (
      prev.norm === incomingNorm ||
      (incomingNorm.length >= 6 && prev.norm.endsWith(incomingNorm)) ||
      (incomingNorm.length >= 10 && prev.norm.includes(incomingNorm)) ||
      (prev.role === incoming.role && prev.norm.length >= 10 && incomingNorm.endsWith(prev.norm))
    ) {
      return true;
    }
  }
  if (prev.role !== incoming.role) return false;
  if (prev.norm === incomingNorm) return true;
  if (prev.norm.length >= 6 && incomingNorm.startsWith(prev.norm)) return true;
  if (incomingNorm.length >= 6 && prev.norm.startsWith(incomingNorm)) return true;
  return false;
}

function findOverlapAnchor(
  existing: ReadonlyArray<TrackedTurn>,
  incoming: ReadonlyArray<{ readonly turn: ParsedLiveVoiceTurn; readonly norm: string }>
): number {
  if (existing.length === 0 || incoming.length === 0) return -1;
  // Find the longest suffix of `existing` that aligns with a prefix of `incoming`
  const maxOverlap = Math.min(existing.length, incoming.length);
  for (let overlap = maxOverlap; overlap >= 1; overlap--) {
    const startIdx = existing.length - overlap;
    let allMatch = true;
    for (let k = 0; k < overlap; k++) {
      const ex = existing[startIdx + k]!;
      const inc = incoming[k]!;
      if (!turnMatchesForAlignment(ex, inc.turn, inc.norm, k === 0)) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return startIdx;
  }
  return -1;
}

function isLeadingClippedFragmentOfStored(
  existing: ReadonlyArray<TrackedTurn>,
  inc: { readonly turn: ParsedLiveVoiceTurn; readonly norm: string }
): boolean {
  if (!inc.norm) return false;
  for (let i = existing.length - 1; i >= 0; i--) {
    const prev = existing[i]!;
    if (
      (inc.norm.length >= 6 && prev.norm.endsWith(inc.norm)) ||
      (inc.norm.length >= 10 && prev.norm.includes(inc.norm))
    ) {
      return true;
    }
  }
  return false;
}

function findLastStoredAnchor(
  existing: ReadonlyArray<TrackedTurn>,
  incoming: ReadonlyArray<{ readonly turn: ParsedLiveVoiceTurn; readonly norm: string }>
): { readonly existingIdx: number; readonly incomingIdx: number } | null {
  for (let j = incoming.length - 1; j >= 0; j--) {
    const inc = incoming[j]!;
    for (let i = existing.length - 1; i >= 0; i--) {
      const prev = existing[i]!;
      if (turnMatchesForAlignment(prev, inc.turn, inc.norm, j === 0)) {
        return { existingIdx: i, incomingIdx: j };
      }
    }
  }
  return null;
}

function makeLiveVoiceItemId(sessionId: string, callTag: string, slotIndex: number): string {
  const cleanSid = sessionId.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 16);
  const sidPrefix = cleanSid ? `agy:${cleanSid}:` : "agy:";
  return `${sidPrefix}lv-${callTag}-${slotIndex}`;
}

export function createLiveVoicePaneTailer(opts: LiveVoicePaneTailerOptions = {}): LiveVoicePaneTailerApi {
  const herdrBin = opts.herdrBin ?? "herdr";
  const pollMs = Math.max(250, opts.pollMs ?? DEFAULT_POLL_MS);
  const graceMs = Math.max(0, opts.graceMs ?? DEFAULT_GRACE_MS);
  const clock = opts.clock ?? (() => Date.now());
  const runExec = opts.execFile ?? defaultExec;

  const paneStates = new Map<string, ActivePaneState>();
  let lastCandidates = new Map<string, LiveVoicePaneCandidate>();
  let pollTimer: NodeJS.Timeout | null = null;
  let pollInFlight: Promise<ReadonlyArray<string>> | null = null;
  let stopped = false;

  const pruneExpiredStates = (nowMs: number): boolean => {
    let removed = false;
    for (const [paneId, st] of paneStates.entries()) {
      if (st.endedAtMs !== null && nowMs - st.endedAtMs >= graceMs) {
        paneStates.delete(paneId);
        removed = true;
      }
    }
    return removed;
  };

  const stopTimer = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const isEligibleCandidate = (p: LiveVoicePaneCandidate): boolean => {
    if (p.agent !== "agy") return false;
    if (p.role === "retired" || p.status === "stopped") return false;
    if (!PANE_ID_RE.test(p.paneId)) return false;
    if (isRouterAgyPane({ agent: p.agent, model: p.model ?? null })) return false;
    // Fail-closed privacy: never read, stream, or cache sealed/private Space pane output
    if (p.local || p.spaceLocal || isPrivatePath(p.cwd ?? null)) return false;
    const state = paneStates.get(p.paneId);
    const isCurrentlyLive = Boolean(state && state.endedAtMs === null);
    return p.isVoiceActive || isCurrentlyLive || hasLiveTitleHint(p.title);
  };

  const reconcileTimer = () => {
    if (stopped) {
      stopTimer();
      return;
    }
    const shouldPoll =
      Array.from(paneStates.values()).some((s) => s.endedAtMs === null) ||
      Array.from(lastCandidates.values()).some((c) => isEligibleCandidate(c));
    if (!shouldPoll) {
      stopTimer();
      return;
    }
    if (!pollTimer && opts.onFastFeedUpdate) {
      pollTimer = setInterval(() => {
        if (stopped || pollInFlight) return;
        const candidates = Array.from(lastCandidates.values());
        void syncPanesInternal(candidates, true);
      }, pollMs);
      pollTimer.unref?.();
    }
  };

  const applyParsedTurns = (
    cand: LiveVoicePaneCandidate,
    parsed: ParsedLiveVoiceScreen,
    nowMs: number
  ): boolean => {
    let st = paneStates.get(cand.paneId);
    if (!parsed.active) {
      if (st && st.endedAtMs === null) {
        st.endedAtMs = nowMs;
        if (graceMs === 0) {
          paneStates.delete(cand.paneId);
        }
      }
      return false;
    }

    const sid = cand.sessionId?.trim() ?? "";
    if (!st || st.spaceKey !== cand.spaceKey || (sid && st.sessionId && st.sessionId !== sid)) {
      const callTag = crypto
        .createHash("sha1")
        .update(`${cand.paneId}:${sid}:${nowMs}`)
        .digest("hex")
        .slice(0, 8);
      st = {
        spaceKey: cand.spaceKey,
        paneId: cand.paneId,
        sessionId: sid,
        callTag,
        nextSlot: 0,
        lastTurnMs: nowMs - 1,
        turns: [],
        endedAtMs: null,
      };
      paneStates.set(cand.paneId, st);
    } else {
      st.endedAtMs = null;
      if (!st.sessionId && sid) st.sessionId = sid;
    }

    if (parsed.turns.length === 0) return false;

    let incoming = parsed.turns
      .map((turn) => ({ turn, norm: normalizeVoiceTurnText(turn.text) }))
      .filter((x) => x.norm.length > 0);
    if (incoming.length === 0) return false;

    const appendNewTurns = (items: ReadonlyArray<{ readonly turn: ParsedLiveVoiceTurn; readonly norm: string }>) => {
      for (const inc of items) {
        const slotIndex = st!.nextSlot++;
        const turnMs = Math.max(nowMs, st!.lastTurnMs + 1);
        st!.lastTurnMs = turnMs;
        st!.turns.push({
          id: makeLiveVoiceItemId(st!.sessionId, st!.callTag, slotIndex),
          slotIndex,
          role: inc.turn.role,
          text: inc.turn.text,
          norm: inc.norm,
          at: new Date(turnMs).toISOString(),
          atMs: turnMs,
          local: inc.turn.hadSecret,
        });
        changed = true;
      }
    };

    const updateTurnInPlace = (
      prev: TrackedTurn,
      inc: { readonly turn: ParsedLiveVoiceTurn; readonly norm: string },
      isLeadingClippedAnchor = false
    ) => {
      if (inc.turn.hadSecret && !prev.local) {
        prev.local = true;
        changed = true;
      }
      if (prev.role !== inc.turn.role) return;
      // Never overwrite a clean stored turn with a viewport-clipped top fragment (e.g. clipped user tail merged into assistant)
      if (isLeadingClippedAnchor && !inc.norm.startsWith(prev.norm)) return;
      if (inc.turn.text.length > prev.text.length) {
        prev.text = inc.turn.text;
        prev.norm = inc.norm;
        changed = true;
      }
    };

    let changed = false;
    let anchor = findOverlapAnchor(st.turns, incoming);
    // If top line of viewport clipped partway through a stored turn, drop the leading fragment before re-matching
    if (anchor < 0 && st.turns.length > 0 && incoming.length > 1 && isLeadingClippedFragmentOfStored(st.turns, incoming[0]!)) {
      incoming = incoming.slice(1);
      anchor = findOverlapAnchor(st.turns, incoming);
    }

    if (anchor >= 0) {
      const overlapCount = st.turns.length - anchor;
      for (let k = 0; k < overlapCount; k++) {
        updateTurnInPlace(st.turns[anchor + k]!, incoming[k]!, k === 0);
      }
      if (overlapCount < incoming.length) {
        appendNewTurns(incoming.slice(overlapCount));
      }
    } else if (st.turns.length > 0) {
      // Fallback: find the latest visible turn that already exists in this call so mid-scroll edits/clips never duplicate
      const lastMatch = findLastStoredAnchor(st.turns, incoming);
      if (lastMatch) {
        updateTurnInPlace(st.turns[lastMatch.existingIdx]!, incoming[lastMatch.incomingIdx]!, lastMatch.incomingIdx === 0);
        if (lastMatch.incomingIdx + 1 < incoming.length) {
          appendNewTurns(incoming.slice(lastMatch.incomingIdx + 1));
        }
      } else if (incoming.length === 1 && isLeadingClippedFragmentOfStored(st.turns, incoming[0]!)) {
        // Entire visible screen is a clipped tail fragment of an already stored turn
      } else {
        appendNewTurns(incoming);
      }
    } else {
      appendNewTurns(incoming);
    }

    if (st.turns.length > MAX_TRACKED_TURNS_PER_PANE) {
      st.turns = st.turns.slice(-MAX_TRACKED_TURNS_PER_PANE);
    }
    return changed;
  };

  const syncPanesInternal = async (
    panes: ReadonlyArray<LiveVoicePaneCandidate>,
    fromFastTimer: boolean
  ): Promise<ReadonlyArray<string>> => {
    if (stopped) return [];
    while (pollInFlight) {
      await pollInFlight;
    }
    if (stopped) return [];

    const task = (async (): Promise<ReadonlyArray<string>> => {
      const nowMs = clock();
      pruneExpiredStates(nowMs);

      const currentPaneIds = new Set<string>();
      const nextCandidateMap = new Map<string, LiveVoicePaneCandidate>();
      const eligible: LiveVoicePaneCandidate[] = [];

      for (const p of panes) {
        currentPaneIds.add(p.paneId);
        // Immediately drop any tracked state if a pane became private/sealed
        if (p.local || p.spaceLocal || isPrivatePath(p.cwd ?? null)) {
          paneStates.delete(p.paneId);
          continue;
        }
        if (isEligibleCandidate(p)) {
          nextCandidateMap.set(p.paneId, p);
          eligible.push(p);
        }
      }

      // Mark disappeared panes as ended
      for (const [paneId, st] of paneStates.entries()) {
        if (!currentPaneIds.has(paneId) && st.endedAtMs === null) {
          st.endedAtMs = nowMs;
          if (graceMs === 0) paneStates.delete(paneId);
        }
      }

      lastCandidates = nextCandidateMap;

      if (eligible.length === 0) {
        reconcileTimer();
        return [];
      }

      const changedSpaces = new Set<string>();
      await Promise.all(
        eligible.map(async (cand) => {
          try {
            const { stdout } = await runExec(
              herdrBin,
              ["pane", "read", cand.paneId, "--source", "visible", "--format", "text"],
              { timeout: DEFAULT_READ_TIMEOUT_MS }
            );
            const parsed = parseAgyLiveVoicePane(stdout);
            if (applyParsedTurns(cand, parsed, clock())) {
              changedSpaces.add(cand.spaceKey);
            }
          } catch {
            // Non-fatal: transient herdr read failure never crashes feed sync
          }
        })
      );

      reconcileTimer();
      const changedList = Array.from(changedSpaces);
      if (fromFastTimer && changedList.length > 0 && !stopped) {
        opts.onFastFeedUpdate?.(changedList);
      }
      return changedList;
    })();

    pollInFlight = task;
    try {
      return await task;
    } finally {
      pollInFlight = null;
    }
  };

  return {
    syncPanes(panes) {
      return syncPanesInternal(panes, false);
    },

    getItemsForSpace(spaceKey) {
      const nowMs = clock();
      pruneExpiredStates(nowMs);
      if (paneStates.size === 0) return [];
      const out: FeedItem[] = [];
      for (const st of paneStates.values()) {
        if (st.spaceKey !== spaceKey) continue;
        for (const t of st.turns) {
          out.push({
            id: t.id,
            paneId: st.paneId,
            role: t.role,
            text: t.text,
            at: t.at,
            local: t.local,
          });
        }
      }
      return out;
    },

    getActivePaneIds() {
      const nowMs = clock();
      pruneExpiredStates(nowMs);
      const ids: string[] = [];
      for (const st of paneStates.values()) {
        if (st.endedAtMs === null) ids.push(st.paneId);
      }
      return ids;
    },

    stop() {
      stopped = true;
      stopTimer();
      paneStates.clear();
      lastCandidates.clear();
    },
  };
}
