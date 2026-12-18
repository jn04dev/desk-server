import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";
import {
  TERMINAL_ALLOWED_KEYS,
  type AgentKind,
  type PaneStatus,
  type TerminalAllowedKey,
} from "@desk-v2/schema";
import { hasRemoteShellEscape, refuseControlChars, sanitizeForDisplay, stripAnsi } from "../privacy.js";
import { AGY_APPROVAL_QUESTION_SOURCE, ESC_DISABLED_FILE_REVIEW_RE } from "./agyApprovalDialogs.js";

const execFileAsync = promisify(execFile);
const PROMPT_HMAC_SECRET = crypto.randomBytes(32);

export function extractExecErrorDetail(err: unknown): { readonly detail: string; readonly timedOut: boolean } {
  const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const stderr = typeof rec?.stderr === "string" ? rec.stderr.trim() : "";
  const stdout = typeof rec?.stdout === "string" ? rec.stdout.trim() : "";
  const message = err instanceof Error ? err.message : String(err);
  const killed = rec?.killed === true;
  const code = typeof rec?.code === "string" ? rec.code : "";
  const combined = [stderr, stdout, message].filter(Boolean).join(" | ");
  const timedOut = killed || code === "ETIMEDOUT" || /timed out|ETIMEDOUT|\btimeout\b/i.test(combined);
  const rawDetail = stderr || stdout || message;
  return {
    detail: sanitizeForDisplay(stripAnsi(rawDetail)).slice(0, 400),
    timedOut,
  };
}

/**
 * Shared single-source-of-truth helper for reading a pane's visible text screen so snapshot
 * prompt hashing (`herdr.ts`) and live verification (`permissionResponder.ts`) always run
 * identical `herdr pane read` CLI arguments.
 */
export async function readVisiblePaneScreen(
  herdrBin: string,
  paneId: string,
  timeoutMs = 3000
): Promise<{ readonly ok: boolean; readonly text: string }> {
  try {
    const { stdout } = await execFileAsync(
      herdrBin,
      ["pane", "read", paneId, "--source", "visible", "--format", "text"],
      { timeout: timeoutMs, maxBuffer: 512 * 1024 }
    );
    return { ok: true, text: stdout };
  } catch {
    return { ok: false, text: "" };
  }
}

const TERMINAL_ALLOWED_KEYS_SET = new Set<string>(TERMINAL_ALLOWED_KEYS);
export const PERMISSION_DISALLOWED_KEYS = new Set<string>(["ctrl+d", "ctrl+z", "f6", "f7"]);
const MAX_PERMISSION_TEXT_CHARS = 1000;
const MAX_PERMISSION_KEYS = 16;

const DECORATION_ONLY_LINE_RE = /^[\s─━═\-_|│┃║┌┐└┘├┤┬┴┼╭╮╰╯·•]+$/;
const PROMPT_HEADER_RE = new RegExp(
  `${/requesting permission for:|would\s+you\s+like\s+to\s+run|do you want to proceed|run this command\?|allow command\?|allow access|do you trust|trust this folder|trust this workspace|mcp server\s+["“].+["”]\s+requests|waiting for user confirmation|\[[yY]\/[nN](?:\/[aA])?\]|\([yY]\/[nN]\)/.source}|${AGY_APPROVAL_QUESTION_SOURCE}`,
  "i"
);
const SNIPPET_OUTER_HEADER_RE =
  /^\s*(?:bash\s+command\b|hook\s+pretooluse\b|(?:edit|write|create|update|delete)\s+file\b)/i;
const NUMBERED_OPTION_RE = /^\s*(?:([❯›>*•▸▶])\s*)?([1-9])[.)]\s+(.+)$/;
const CURSOR_OPTION_RE = /^\s*([❯›▸▶>])\s+(.+)$/;
const FOOTER_HINT_RE =
  /esc to cancel|enter to confirm|enter confirm|enter to select|tab amend|tab to amend|↑\/↓\s*navigate|arrow keys to navigate/i;
const YN_PROMPT_RE =
  /\[[yY]\/[nN](?:\/[aA])?\]|\([yY]\/[nN](?:\/[aA])?\)|\byes\s*\(y\)|\bproceed\?\s*\([yY]\/[nN]\)/i;
const YNA_PROMPT_RE = /\[[yY]\/[nN]\/[aA]\]|\([yY]\/[nN]\/[aA]\)/i;
const TUI_INDICATOR_RE =
  /do you want to proceed|do you trust|yes,\s*i trust|requesting permission for:|enter to confirm|enter confirm|enter to select|esc to cancel|↑\/↓\s*navigate|tab amend|tab to amend|allow once|allow for this conversation|allow globally|allow this stage once|always allow|yes, don'?t ask again|run this command\?|allow command\?|accept\s+\/\s+decline/i;

/**
 * Strips leading/trailing vertical TUI box borders (`│`, `┃`, `║`) used by Claude Code
 * PreToolUse confirmation dialogs while preserving inner indentation.
 */
export function stripBoxBorder(line: string): string {
  let out = line.replace(/^\s*[│┃║](?:[ \t])?/, "");
  out = out.replace(/[ \t]+[│┃║]\s*$/, "");
  return out;
}

const SCOPED_ALWAYS_OPTION_RE =
  /\bthis\s+(?:conversation|session|workspace)\b/i;
const BROAD_ALWAYS_OPTION_RE =
  /\ballow\s+globally\b|\balways\b|don'?t\s+ask\s+again|\ballow\s+all\b|\bremember\b|\bauto-?accept\b|\bbypass\s+permissions\b|\bskip\s+permissions\b|\bpermanently\b|\bfrom\s+now\s+on\b|\bfor\s+all\b/i;
const ALLOW_ONCE_EXACT_RE =
  /\ballow\s+once\b|\ballow\s+this\b.*\bonce\b/i;
const ALLOW_ONCE_OPTION_RE =
  /\ballow\s+once\b|\ballow\s+this\b|\byes\b(?!.*don'?t\s+ask|.*always|.*session|.*conversation|.*workspace|.*globally)|\bapprove\b|\baccept\b|\bproceed\b/i;
const DENY_OPTION_RE = /^(?:no\b|deny\b|reject\b|cancel\b|decline\b|abort\b)/i;

export function isAlwaysOptionLabel(label: string): boolean {
  return SCOPED_ALWAYS_OPTION_RE.test(label) || BROAD_ALWAYS_OPTION_RE.test(label);
}

function isAlwaysOption(label: string): boolean {
  return isAlwaysOptionLabel(label);
}

export function isAlwaysPermissionResponseText(text: string): boolean {
  return ALLOW_ALWAYS_TOKENS.has(text.trim().toLowerCase());
}

function findAllowOnceOption(options: ReadonlyArray<ParsedMenuOption>): ParsedMenuOption | undefined {
  return (
    options.find((o) => ALLOW_ONCE_EXACT_RE.test(o.label) && !isAlwaysOption(o.label)) ??
    options.find((o) => ALLOW_ONCE_OPTION_RE.test(o.label) && !isAlwaysOption(o.label))
  );
}

function findAllowAlwaysOption(options: ReadonlyArray<ParsedMenuOption>): ParsedMenuOption | undefined {
  return (
    options.find((o) => SCOPED_ALWAYS_OPTION_RE.test(o.label)) ??
    options.find((o) => BROAD_ALWAYS_OPTION_RE.test(o.label))
  );
}

const APPROVE_ONCE_TOKENS = new Set([
  "approve",
  "yes",
  "allow",
  "allow_once",
  "once",
  "confirm",
  "accept",
]);
const ALLOW_ALWAYS_TOKENS = new Set([
  "always",
  "allow_always",
  "always_allow",
  "session",
  "allow_session",
  "conversation",
  "allow_conversation",
]);
const DENY_TOKENS = new Set(["deny", "no", "reject", "cancel", "decline"]);

export interface ParsedMenuOption {
  readonly num: string | null;
  readonly label: string;
  readonly highlighted: boolean;
  readonly lineIndex: number;
}

export const NO_VISIBLE_PERMISSION_PROMPT_ERROR =
  "No visible permission prompt detected on screen. Refresh or open Terminal to confirm.";
export const CANNOT_IDENTIFY_ALLOW_OPTION_ERROR =
  "Could not identify an Allow option in the visible prompt. Answer in the Terminal view.";

export interface DetectedPromptStyle {
  readonly style: "tui_menu" | "yn_prompt";
  readonly hasVisiblePrompt: boolean;
  readonly hasAlwaysChar: boolean;
  readonly hasEscCancelHint: boolean;
  readonly numberedOptions: ReadonlyArray<ParsedMenuOption>;
  readonly cursorOptions: ReadonlyArray<ParsedMenuOption>;
}

export type PermissionInputPlan =
  | {
      readonly ok: true;
      readonly mode: string;
      readonly text: string;
      readonly keys: ReadonlyArray<TerminalAllowedKey>;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly reason?: string;
    };

/**
 * Parses `herdr agent list` JSON output across current (`{ result: { agents: [...] } }`)
 * and fallback array shapes.
 */
export function parseAgentListEntries(stdout: string): ReadonlyArray<Record<string, unknown>> {
  const raw = JSON.parse(stdout) as {
    result?: { agents?: unknown } | unknown[];
    agents?: unknown;
  } | unknown[];
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.result)
    ? raw.result
    : Array.isArray((raw?.result as { agents?: unknown } | undefined)?.agents)
    ? ((raw.result as { agents: unknown[] }).agents)
    : Array.isArray(raw?.agents)
    ? raw.agents
    : [];
  return list.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
}

function normalizeAgentStatusString(raw: unknown): PaneStatus | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const v = raw.trim().toLowerCase();
  if (v === "working" || v === "running" || v === "busy" || v === "thinking") return "working";
  if (v === "waiting" || v === "needs_input" || v === "approval" || v === "permission") return "waiting";
  if (v === "blocked" || v === "error" || v === "failed") return "blocked";
  if (v === "idle" || v === "ready" || v === "done") return "idle";
  if (v === "stopped" || v === "exited") return "stopped";
  return "unknown";
}

/**
 * Parses `herdr agent get <paneId>` JSON output across `{ result: { agent: {...} } }`
 * and fallback shapes, returning both the normalized `PaneStatus` and live `state_change_seq`.
 */
export function parseAgentGetInfo(stdout: string): {
  readonly status: PaneStatus | null;
  readonly stateSeq: string | null;
} {
  try {
    const raw = JSON.parse(stdout) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") return { status: null, stateSeq: null };
    const result = raw.result && typeof raw.result === "object" ? (raw.result as Record<string, unknown>) : null;
    const agentObj =
      result?.agent && typeof result.agent === "object"
        ? (result.agent as Record<string, unknown>)
        : raw.agent && typeof raw.agent === "object"
        ? (raw.agent as Record<string, unknown>)
        : result ?? raw;
    const status = normalizeAgentStatusString(agentObj.agent_status ?? agentObj.status ?? agentObj.state);
    const rawSeq = agentObj.state_change_seq ?? agentObj.stateChangeSeq;
    const stateSeq =
      rawSeq !== undefined && rawSeq !== null && String(rawSeq).trim() !== ""
        ? String(rawSeq).trim()
        : null;
    return { status, stateSeq };
  } catch {
    return { status: null, stateSeq: null };
  }
}

export function parseAgentGetStatus(stdout: string): PaneStatus | null {
  return parseAgentGetInfo(stdout).status;
}

/**
 * Builds an exact Herdr key sequence for selecting a numbered menu option:
 * - When a single cursor-highlighted option is present and `matched` is already highlighted -> `["enter"]`
 * - When a single cursor-highlighted option is present elsewhere -> exact `up`/`down` delta + `"enter"`
 * - When no unique cursor highlight is visible -> `[matched.num]` (letting post-send verify handle confirmation)
 */
export function buildNumberedOptionKeys(
  numberedOptions: ReadonlyArray<ParsedMenuOption>,
  matched: ParsedMenuOption
): ReadonlyArray<TerminalAllowedKey> {
  const highlighted = numberedOptions.filter((o) => o.highlighted);
  if (highlighted.length === 1) {
    if (matched.highlighted) {
      return ["enter"];
    }
    const isContiguous =
      numberedOptions.length >= 2 &&
      numberedOptions.every((o, idx) => o.num !== null && Number(o.num) === idx + 1);
    const curNum = Number(highlighted[0]!.num);
    const targetNum = Number(matched.num);
    if (isContiguous && Number.isInteger(curNum) && Number.isInteger(targetNum)) {
      const delta = targetNum - curNum;
      const nav: TerminalAllowedKey[] =
        delta > 0
          ? Array<TerminalAllowedKey>(delta).fill("down")
          : delta < 0
          ? Array<TerminalAllowedKey>(-delta).fill("up")
          : [];
      return [...nav, "enter"];
    }
  }
  return [matched.num as TerminalAllowedKey];
}

/**
 * Computes a normalized prompt fingerprint from visible terminal text for post-send verification.
 * Captures the prompt command/header and options while stripping ANSI codes, box borders,
 * trailing status-bar clock lines below the prompt, and cursor-highlight glyphs (`❯`/`>`).
 */
export function normalizePermissionPromptFingerprint(visibleText: string): string {
  const clean = sanitizeForDisplay(stripAnsi(visibleText));
  const lines = clean
    .split(/\r?\n/)
    .map((line) => stripBoxBorder(line).trimEnd())
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !DECORATION_ONLY_LINE_RE.test(trimmed);
    });
  if (lines.length === 0) return "";

  const viewport = lines.slice(-48);
  let endIdx = -1;
  for (let i = viewport.length - 1; i >= 0; i--) {
    const line = viewport[i]!;
    if (
      FOOTER_HINT_RE.test(line) ||
      NUMBERED_OPTION_RE.test(line) ||
      CURSOR_OPTION_RE.test(line) ||
      YN_PROMPT_RE.test(line)
    ) {
      endIdx = i;
      break;
    }
  }
  const window =
    endIdx >= 0 ? viewport.slice(Math.max(0, endIdx - 35), endIdx + 1) : viewport.slice(-24);

  return window
    .map((line) =>
      line
        .replace(/^\s*[❯›>*•▸▶]\s+(?=[1-9][.)]\s+)/, "")
        .replace(/^\s*[❯›▸▶>]\s+/, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
    )
    .filter(Boolean)
    .join("\n");
}

/**
 * Per-process keyed HMAC-SHA256 identity (12 hex chars) derived from a normalized permission
 * prompt fingerprint and optional Herdr `state_change_seq` so:
 * - successive prompts with identical screen text at different `state_change_seq` get distinct IDs
 * - offline dictionary guessing against private prompt text is impossible.
 */
export function hashPermissionPromptFingerprint(
  fingerprint: string,
  stateSeq?: string | null
): string {
  const clean = fingerprint.trim();
  if (!clean) return "";
  const seq = typeof stateSeq === "string" ? stateSeq.trim() : "";
  const payload = seq ? `seq:${seq}\n${clean}` : clean;
  return crypto
    .createHmac("sha256", PROMPT_HMAC_SECRET)
    .update(payload, "utf8")
    .digest("hex")
    .slice(0, 12);
}

export function makePermissionPromptId(paneId: string, promptFingerprintHash?: string | null): string {
  const hash = typeof promptFingerprintHash === "string" ? promptFingerprintHash.trim().toLowerCase() : "";
  return hash ? `perm-${paneId}-${hash}` : `perm-${paneId}`;
}

export function extractPromptFingerprintHashFromPermId(permId: string, paneId: string): string | null {
  const prefix = `perm-${paneId}-`;
  if (!permId.startsWith(prefix)) return null;
  const suffix = permId.slice(prefix.length).trim().toLowerCase();
  return /^[0-9a-f]{8,64}$/.test(suffix) ? suffix : null;
}

/**
 * Fail-closed check verifying that sending a single fallback `"enter"` after a bare digit
 * keystroke cannot confirm a different highlighted option than the digit the user selected.
 * Returns `true` ONLY when the post-send screen unambiguously shows exactly one highlighted
 * non-deny option matching `digit`. Returns `false` when no cursor highlight is visible,
 * when no options are parsed, or when the chosen option reads as deny/cancel.
 */
export function isDigitFallbackEnterSafe(
  digit: string,
  visibleText: string,
  agent?: AgentKind
): boolean {
  if (!/^[1-9]$/.test(digit)) return false;
  const detected = detectPermissionPromptStyle(visibleText, agent);
  if (detected.numberedOptions.length >= 2) {
    const target = detected.numberedOptions.find((o) => o.num === digit);
    if (!target || DENY_OPTION_RE.test(target.label)) return false;
    const highlighted = detected.numberedOptions.filter((o) => o.highlighted);
    return highlighted.length === 1 && highlighted[0]!.num === digit;
  }
  if (detected.cursorOptions.length >= 2) {
    const highlighted = detected.cursorOptions.filter((o) => o.highlighted);
    if (highlighted.length !== 1) return false;
    const curIdx = detected.cursorOptions.indexOf(highlighted[0]!);
    const target = detected.cursorOptions[Number(digit) - 1];
    if (!target || DENY_OPTION_RE.test(target.label)) return false;
    return curIdx === Number(digit) - 1;
  }
  return false;
}

/**
 * Extracts a compact, display-safe snippet (last ~6 meaningful visible lines, or from the
 * recognized permission header) from `herdr pane read <paneId> --source visible --format text`.
 */
export function extractVisiblePermissionSnippet(
  visibleText: string,
  fallback: string,
  maxLines = 6,
  maxChars = 480
): string {
  const clean = sanitizeForDisplay(stripAnsi(visibleText));
  const lines = clean
    .split(/\r?\n/)
    .map((line) => stripBoxBorder(line).trimEnd())
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !DECORATION_ONLY_LINE_RE.test(trimmed);
    });

  if (lines.length === 0) return fallback;

  const tailWindow = Math.max(16, maxLines + 8);
  const tail = lines.slice(-tailWindow);
  // Look forward within the recent prompt window so outer headers like
  // "Bash command", "Hook PreToolUse:Bash", or "Requesting permission for: ..."
  // are preferred over inner lines like "Do you want to proceed?".
  const searchFloor = Math.max(0, tail.length - maxLines - 4);
  let startIdx = Math.max(0, tail.length - maxLines);
  for (let i = searchFloor; i < tail.length; i++) {
    if (PROMPT_HEADER_RE.test(tail[i]!) || SNIPPET_OUTER_HEADER_RE.test(tail[i]!)) {
      startIdx = i;
      break;
    }
  }

  let selected = tail.slice(startIdx, startIdx + maxLines);
  if (selected.length < Math.min(3, tail.length)) {
    selected = tail.slice(-maxLines);
  }
  const joined = selected.map((l) => l.trim()).join("\n").trim();
  if (!joined) return fallback;
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 3).trimEnd()}...`;
}

/** Last `count` meaningful visible lines (ANSI, box borders and decoration-only lines removed). */
function visibleTailLines(visibleText: string, count = 18): string[] {
  return stripAnsi(visibleText)
    .split(/\r?\n/)
    .map((l) => stripBoxBorder(l).trimEnd())
    .filter((l) => l.trim().length > 0 && !DECORATION_ONLY_LINE_RE.test(l.trim()))
    .slice(-count);
}

/**
 * Stricter than `hasVisiblePrompt`, for panes Herdr does NOT report blocked (JND-122): an
 * active menu or [y/N] prompt counts only with a recognized approval header ("approval") or a
 * menu footer hint ("input"), so a normal `>` prompt line or numbered prose stays `null`.
 */
export function classifyVisibleDialog(
  visibleText: string,
  agent?: AgentKind
): "approval" | "input" | null {
  const detected = detectPermissionPromptStyle(visibleText, agent);
  if (!detected.hasVisiblePrompt) return null;
  const tailJoined = visibleTailLines(visibleText).join("\n");
  const hasMenu = detected.numberedOptions.length >= 2 || detected.cursorOptions.length >= 2;
  if (YN_PROMPT_RE.test(tailJoined)) return "approval";
  if (!hasMenu) return null;
  if (PROMPT_HEADER_RE.test(tailJoined)) return "approval";
  return FOOTER_HINT_RE.test(tailJoined) ? "input" : null;
}

export function detectPermissionPromptStyle(
  visibleText: string,
  agent?: AgentKind
): DetectedPromptStyle {
  const tail = visibleTailLines(visibleText);

  const numberedOptions: ParsedMenuOption[] = [];
  for (let i = 0; i < tail.length; i++) {
    const m = NUMBERED_OPTION_RE.exec(tail[i]!);
    if (!m) continue;
    numberedOptions.push({
      num: m[2]!,
      label: m[3]!.trim(),
      highlighted: Boolean(m[1]),
      lineIndex: i,
    });
  }

  // Keep only the bottom-most contiguous numbered block (avoids matching numbered prose earlier on screen)
  const activeNumbered: ParsedMenuOption[] = [];
  if (numberedOptions.length > 0) {
    let lastLine = numberedOptions[numberedOptions.length - 1]!.lineIndex;
    for (let i = numberedOptions.length - 1; i >= 0; i--) {
      const opt = numberedOptions[i]!;
      if (lastLine - opt.lineIndex <= 2) {
        activeNumbered.unshift(opt);
        lastLine = opt.lineIndex;
      } else {
        break;
      }
    }
  }

  const cursorOptions: ParsedMenuOption[] = [];
  if (activeNumbered.length === 0) {
    const cursorIdx = tail.findLastIndex((l) => CURSOR_OPTION_RE.test(l));
    if (cursorIdx >= 0) {
      const m = CURSOR_OPTION_RE.exec(tail[cursorIdx]!)!;
      // Collect contiguous option lines starting at or right around the cursor
      let start = cursorIdx;
      while (
        start > 0 &&
        /^\s{2,}\S/.test(tail[start - 1]!) &&
        !PROMPT_HEADER_RE.test(tail[start - 1]!)
      ) {
        start--;
      }
      let end = cursorIdx;
      while (
        end + 1 < tail.length &&
        /^\s{2,}\S/.test(tail[end + 1]!) &&
        !FOOTER_HINT_RE.test(tail[end + 1]!)
      ) {
        end++;
      }
      if (end > start) {
        for (let i = start; i <= end; i++) {
          const line = tail[i]!;
          const cm = CURSOR_OPTION_RE.exec(line);
          cursorOptions.push({
            num: null,
            label: cm ? cm[2]!.trim() : line.trim(),
            highlighted: i === cursorIdx,
            lineIndex: i,
          });
        }
      } else if (m && m[1] !== ">") {
        cursorOptions.push({ num: null, label: m[2]!.trim(), highlighted: true, lineIndex: cursorIdx });
      }
    }
  }

  const tailJoined = tail.join("\n");
  const hasNumberedMenu = activeNumbered.length >= 2;
  const hasCursorMenu = cursorOptions.length >= 2;
  const hasTuiIndicator = TUI_INDICATOR_RE.test(tailJoined);
  const hasPromptHeader = PROMPT_HEADER_RE.test(tailJoined);
  const hasEscCancelHint = /\besc\s+to\s+cancel\b/i.test(tailJoined);
  const hasYnPrompt = YN_PROMPT_RE.test(tailJoined);
  const hasAlwaysChar = YNA_PROMPT_RE.test(tailJoined);
  const hasVisiblePrompt =
    hasNumberedMenu || hasCursorMenu || hasYnPrompt || hasTuiIndicator || hasPromptHeader;

  if (hasNumberedMenu || hasCursorMenu) {
    return {
      style: "tui_menu",
      hasVisiblePrompt: true,
      hasAlwaysChar: false,
      hasEscCancelHint,
      numberedOptions: activeNumbered,
      cursorOptions,
    };
  }
  if (hasYnPrompt) {
    return {
      style: "yn_prompt",
      hasVisiblePrompt: true,
      hasAlwaysChar,
      hasEscCancelHint,
      numberedOptions: [],
      cursorOptions: [],
    };
  }
  if (hasTuiIndicator || agent === "agy" || agent === "claude" || agent === "codex") {
    return {
      style: "tui_menu",
      hasVisiblePrompt,
      hasAlwaysChar: false,
      hasEscCancelHint,
      numberedOptions: activeNumbered,
      cursorOptions,
    };
  }
  return {
    style: "yn_prompt",
    hasVisiblePrompt,
    hasAlwaysChar,
    hasEscCancelHint,
    numberedOptions: [],
    cursorOptions: [],
  };
}

/**
 * agy 1.6.0 disables Esc on file-edit and file-creation reviews, so deny must select the
 * numbered reject option by its label. Returns `null` on every other prompt (Esc stays), and
 * fails closed when such a review shows no recognizable reject option.
 */
export function resolveEscDisabledRejectKeys(
  visibleText: string,
  detected: DetectedPromptStyle
): PermissionInputPlan | null {
  if (detected.numberedOptions.length < 2) return null;
  if (!ESC_DISABLED_FILE_REVIEW_RE.test(visibleTailLines(visibleText).join("\n"))) return null;
  const reject = detected.numberedOptions.find((o) => DENY_OPTION_RE.test(o.label));
  if (!reject?.num) {
    return { ok: false, error: "Could not identify the reject option on this file review. Answer in the Terminal view." };
  }
  return { ok: true, mode: "tui_deny", text: "", keys: buildNumberedOptionKeys(detected.numberedOptions, reject) };
}

/**
 * Translates semantic permission responses (`allow_once`, `allow_always`, `deny`, etc.),
 * explicit `keys`, numeric choices (`1`..`9`), raw `y`/`n`, or custom text into direct
 * `herdr pane send-text` / `herdr pane send-keys` actions.
 */
export function resolvePermissionInput(input: {
  readonly responseText?: string;
  readonly keys?: ReadonlyArray<TerminalAllowedKey>;
  readonly visibleText?: string;
  readonly agent?: AgentKind;
  readonly remotePort?: boolean;
}): PermissionInputPlan {
  const explicitKeys = Array.isArray(input.keys) ? input.keys : [];
  if (explicitKeys.length > 0) {
    if (explicitKeys.length > MAX_PERMISSION_KEYS) {
      return { ok: false, error: `at most ${MAX_PERMISSION_KEYS} keys allowed per permission response` };
    }
    for (const key of explicitKeys) {
      if (!TERMINAL_ALLOWED_KEYS_SET.has(key) || PERMISSION_DISALLOWED_KEYS.has(key)) {
        return { ok: false, error: `disallowed key for permission response: ${sanitizeForDisplay(String(key))}` };
      }
    }
    return { ok: true, mode: "explicit_keys", text: "", keys: [...explicitKeys] };
  }

  const trimmed = typeof input.responseText === "string" ? input.responseText.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "responseText or keys is required" };
  }
  if (trimmed.length > MAX_PERMISSION_TEXT_CHARS) {
    return { ok: false, error: `permission response exceeds ${MAX_PERMISSION_TEXT_CHARS} character limit` };
  }
  const bad = refuseControlChars(trimmed);
  if (bad) {
    return { ok: false, error: `permission response refused: contains ${bad}` };
  }
  if (input.remotePort && hasRemoteShellEscape(trimmed)) {
    return { ok: false, error: "Shell-escape prefix ('!') is blocked remotely." };
  }

  const lower = trimmed.toLowerCase();
  const detected = detectPermissionPromptStyle(input.visibleText ?? "", input.agent);

  // F-B3: Fail closed whenever no permission prompt is visible on screen so late replies
  // never fall through to stray ["enter"], raw digit, or free-text keystrokes.
  if (!detected.hasVisiblePrompt) {
    return { ok: false, error: NO_VISIBLE_PERMISSION_PROMPT_ERROR };
  }

  // Single digit "1".."9": navigate unnumbered cursor menus via up/down + enter;
  // otherwise select numbered menu choice directly via send-keys <digit>
  if (/^[1-9]$/.test(lower)) {
    if (detected.numberedOptions.length === 0 && detected.cursorOptions.length >= 2) {
      const targetIdx = Number(lower) - 1;
      if (targetIdx < 0 || targetIdx >= detected.cursorOptions.length) {
        return { ok: false, error: `Option '${lower}' is out of range for the current menu.` };
      }
      const curIdx = detected.cursorOptions.findIndex((o) => o.highlighted);
      if (curIdx < 0) {
        return { ok: false, error: "Could not determine active cursor position in prompt menu." };
      }
      const delta = targetIdx - curIdx;
      const nav: TerminalAllowedKey[] =
        delta > 0
          ? Array<TerminalAllowedKey>(delta).fill("down")
          : delta < 0
          ? Array<TerminalAllowedKey>(-delta).fill("up")
          : [];
      return { ok: true, mode: "tui_choice", text: "", keys: [...nav, "enter"] };
    }
    if (detected.numberedOptions.length > 0 && !detected.numberedOptions.some((o) => o.num === lower)) {
      return { ok: false, error: `Option '${lower}' is not available in the current prompt menu.` };
    }
    return { ok: true, mode: "tui_choice", text: "", keys: [lower as TerminalAllowedKey] };
  }

  // Raw single-character "y" / "n": on [y/N] prompts send raw key + enter;
  // on TUI menus route safely through the approve/deny menu handlers so "n" NEVER hits Enter on highlighted option 1.
  if (lower === "y" && detected.style === "yn_prompt") {
    return { ok: true, mode: "raw_y", text: "", keys: ["y", "enter"] };
  }
  if (lower === "n" && detected.style === "yn_prompt") {
    return { ok: true, mode: "raw_n", text: "", keys: ["n", "enter"] };
  }

  if (APPROVE_ONCE_TOKENS.has(lower) || lower === "y") {
    if (detected.style === "yn_prompt") {
      return { ok: true, mode: "yn_approve", text: "", keys: ["y", "enter"] };
    }
    if (detected.numberedOptions.length > 0) {
      const highlighted = detected.numberedOptions.find((o) => o.highlighted);
      const allowOnceOpt = findAllowOnceOption(detected.numberedOptions);
      if (allowOnceOpt?.num) {
        if (highlighted && highlighted.num === allowOnceOpt.num) {
          return { ok: true, mode: "tui_allow_once", text: "", keys: ["enter"] };
        }
        return { ok: true, mode: "tui_allow_once", text: "", keys: [allowOnceOpt.num as TerminalAllowedKey] };
      }
    }
    if (detected.cursorOptions.length >= 2) {
      const curIdx = detected.cursorOptions.findIndex((o) => o.highlighted);
      const allowOpt = findAllowOnceOption(detected.cursorOptions);
      const allowIdx = allowOpt ? detected.cursorOptions.indexOf(allowOpt) : -1;
      if (curIdx >= 0 && allowIdx >= 0) {
        const delta = allowIdx - curIdx;
        const nav: TerminalAllowedKey[] =
          delta > 0
            ? Array<TerminalAllowedKey>(delta).fill("down")
            : delta < 0
            ? Array<TerminalAllowedKey>(-delta).fill("up")
            : [];
        return { ok: true, mode: "tui_allow_once", text: "", keys: [...nav, "enter"] };
      }
    }
    return {
      ok: false,
      reason: "cannot_identify_allow_option",
      error: CANNOT_IDENTIFY_ALLOW_OPTION_ERROR,
    };
  }

  if (ALLOW_ALWAYS_TOKENS.has(lower)) {
    if (detected.style === "yn_prompt") {
      if (detected.hasAlwaysChar) {
        return { ok: true, mode: "yn_always", text: "a", keys: ["enter"] };
      }
      return {
        ok: false,
        error: "This prompt does not offer an Always Allow option. Use Allow once or open Terminal.",
      };
    }
    if (detected.numberedOptions.length > 0) {
      const alwaysOpt = findAllowAlwaysOption(detected.numberedOptions);
      if (alwaysOpt?.num) {
        return { ok: true, mode: "tui_allow_always", text: "", keys: [alwaysOpt.num as TerminalAllowedKey] };
      }
    }
    if (detected.cursorOptions.length >= 2) {
      const curIdx = detected.cursorOptions.findIndex((o) => o.highlighted);
      const alwaysOpt = findAllowAlwaysOption(detected.cursorOptions);
      const alwaysIdx = alwaysOpt ? detected.cursorOptions.indexOf(alwaysOpt) : -1;
      if (curIdx >= 0 && alwaysIdx >= 0) {
        const delta = alwaysIdx - curIdx;
        const nav: TerminalAllowedKey[] =
          delta > 0
            ? Array<TerminalAllowedKey>(delta).fill("down")
            : delta < 0
            ? Array<TerminalAllowedKey>(-delta).fill("up")
            : [];
        return { ok: true, mode: "tui_allow_always", text: "", keys: [...nav, "enter"] };
      }
    }
    // Never fire an arbitrary "2" when no option explicitly matched a scoped or broad Always Allow option.
    return {
      ok: false,
      error: "This prompt does not offer an Always Allow option. Use Allow once or open Terminal.",
    };
  }

  if (DENY_TOKENS.has(lower) || lower === "n") {
    if (detected.style === "yn_prompt") {
      return { ok: true, mode: "yn_deny", text: "", keys: ["n", "enter"] };
    }
    if (!detected.hasEscCancelHint && detected.cursorOptions.length >= 2) {
      const curIdx = detected.cursorOptions.findIndex((o) => o.highlighted);
      const denyIdx = detected.cursorOptions.findIndex((o) => DENY_OPTION_RE.test(o.label));
      if (curIdx >= 0 && denyIdx >= 0) {
        const delta = denyIdx - curIdx;
        const nav: TerminalAllowedKey[] =
          delta > 0
            ? Array<TerminalAllowedKey>(delta).fill("down")
            : delta < 0
            ? Array<TerminalAllowedKey>(-delta).fill("up")
            : [];
        return { ok: true, mode: "tui_deny", text: "", keys: [...nav, "enter"] };
      }
    }
    const fileReviewReject = resolveEscDisabledRejectKeys(input.visibleText ?? "", detected);
    if (fileReviewReject) return fileReviewReject;
    return { ok: true, mode: "tui_deny", text: "", keys: ["esc"] };
  }

  // Never send free text + enter into a selection menu, where letters are ignored and Enter confirms option 1.
  if (detected.style === "tui_menu") {
    return {
      ok: false,
      error: "Free-text replies are not supported on selection-menu prompts. Use Allow once, Always allow, Deny, a choice number (1-9), or open Terminal.",
    };
  }

  // Custom free-text reply on non-menu prompts -> send-text + enter
  return { ok: true, mode: "custom_text", text: trimmed, keys: ["enter"] };
}
