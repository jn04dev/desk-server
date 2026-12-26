import { sanitizeForDisplay, stripAnsi, stripBidi } from "../privacy.js";
import { detectAgyLiveVoiceInScreen } from "../voice/nativeCliAudio.js";
import { normalizeVoiceTurnText } from "./agyFeedIds.js";
import { MAX_EVENT_TEXT, redactSecrets, truncateEventText } from "./transcriptParser.js";

const RULE_LINE_RE = /^[─━═\-_=]{4,}$/;
const DRAWN_RULE_RE = /^[─━═]{4,}$/;
const BOX_BORDER_RE = /^[┌┐└┘├┤┬┴┼╭╮╰╯│┃║─━═\s]+$/;
// Any braille cell: agy cycles through frames, and a frame missing from a list leaks as a reply
const SPINNER_LINE_RE = /^[\u2800-\u28FF]/;
const SHELL_PROMPT_RE = /^(?:\([^)]+\)\s+)?[A-Za-z0-9._-]+@[A-Za-z0-9._-]+\s+.*[%$#](?:\s|$)/;
const BANNER_ART_RE = /[▄▀█]{2,}/;
const BANNER_META_RE = /^(?:Antigravity CLI\s+\d|Gemini API key\b|~\/|\/Users\/)/;
const LIVE_FOOTER_RE = /^(?:●|•|\*)\s*Live\s+\d{1,2}:\d{2}\b/;
const MODEL_STATUS_RE = /^(?:Gemini|Claude|GPT|Codex)\b.*(?:·\s*ctx\s+\d+%|ctx\s+\d+%)/i;
// agy prints its own status rows at column 0 and indents every reply, so the glyph alone decides, whatever the verb
const STATUS_ROW_RE = /^[○●◌◍◎◉◐◑◒◓▸▾]\s/;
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
const VOICE_COMMAND_RE = /^\/voice\b\s*\S*$/i;

const EXPLICIT_USER_EMOJI_RE = /^(?:🎤|🎙️?|👤)\s*(?:(?:You|User):\s*)?(.+)$/i;
const EXPLICIT_USER_LABEL_RE = /^(?:You|User):\s+(.+)$/i;
const PROMPT_USER_RE = /^>\s+(.+)$/;
const EXPLICIT_ASST_EMOJI_RE = /^(?:🔊|🤖|◆|◇|✦|✧)\s*(?:(?:Antigravity|Athena|Talker|Assistant|Voice|Agent):\s*)?(.+)$/i;
const EXPLICIT_ASST_LABEL_RE = /^(?:Antigravity|Athena|Talker|Assistant|Voice):\s+(.+)$/i;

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

function isRuleOrBorder(trimmed: string): boolean {
  if (!trimmed) return false;
  if (RULE_LINE_RE.test(trimmed)) return true;
  if (/^[│┃║].*[│┃║]$/.test(trimmed)) return true;
  if (trimmed.length >= 4 && BOX_BORDER_RE.test(trimmed) && /[┌┐└┘├┤┬┴┼╭╮╰╯│┃║─━═]/.test(trimmed)) {
    return true;
  }
  return false;
}

/** Chrome that is always exactly one line, so the line after it is judged on its own. */
function isSingleChromeLine(trimmed: string): boolean {
  return (
    isRuleOrBorder(trimmed) ||
    BANNER_ART_RE.test(trimmed) ||
    BANNER_META_RE.test(trimmed) ||
    SHELL_PROMPT_RE.test(trimmed) ||
    LIVE_FOOTER_RE.test(trimmed) ||
    MODEL_STATUS_RE.test(trimmed) ||
    CTRL_EXPAND_ONLY_RE.test(trimmed) ||
    STEP_STATUS_RE.test(trimmed)
  );
}

/** Chrome whose text can wrap: everything up to the next blank line or drawn rule belongs to it. */
function startsChromeBlock(rawLine: string, trimmed: string): boolean {
  return (
    STATUS_ROW_RE.test(rawLine) ||
    SPINNER_LINE_RE.test(trimmed) ||
    THOUGHT_CHROME_RE.test(trimmed) ||
    TOOL_CHROME_RE.test(trimmed) ||
    MORE_ACTIONS_RE.test(trimmed) ||
    SUBTREE_CHROME_RE.test(trimmed) ||
    TIP_CHROME_RE.test(trimmed) ||
    BG_TASK_CHROME_RE.test(trimmed)
  );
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

/** Scrub, bound and classify turn text read off a screen. `null` when nothing readable is left. */
export function finalizeLiveTurn(role: "user" | "assistant", rawText: string): ParsedLiveVoiceTurn | null {
  const joined = rawText.replace(CTRL_EXPAND_TRAIL_RE, "").trim();
  if (!joined) return null;
  if (role === "user" && VOICE_COMMAND_RE.test(joined)) return null;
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
  // Only text straight after what the user said may be an unindented reply; after agy's own rows it is leftover chrome
  let plainReplyAllowed = false;

  const flushLineBuf = () => {
    if (curLineBuf.trim()) {
      curParagraphs.push(curLineBuf.trim());
    }
    curLineBuf = "";
  };

  const flushTurn = () => {
    flushLineBuf();
    if (curRole && curParagraphs.length > 0) {
      const finalized = finalizeLiveTurn(curRole, curParagraphs.join("\n"));
      if (finalized) turns.push(finalized);
      plainReplyAllowed = finalized !== null && curRole === "user";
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

    // A wrapped command or thought can hold any text, `> file` and `You: ...` included
    if (state.mode === "skip_chrome") {
      if (DRAWN_RULE_RE.test(trimmed)) state.mode = "none";
      continue;
    }

    if (startsChromeBlock(rawLine, trimmed)) {
      flushTurn();
      plainReplyAllowed = false;
      state.mode = "skip_chrome";
      continue;
    }

    if (isSingleChromeLine(trimmed)) {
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
    if (/^  \S/.test(rawLine) || plainReplyAllowed) {
      startTurn("assistant", trimmed);
    }
  }

  flushTurn();
  return { active: true, muted: liveState.muted, turns };
}
