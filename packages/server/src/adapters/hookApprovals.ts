import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PromptOption } from "@desk-v2/schema";
import {
  isPrivatePath,
  sanitizeForDisplay,
  stripAnsi,
  type PrivacyPathPolicy,
} from "../privacy.js";
import { exactHookCommand } from "../approvals/exactCommand.js";
import { stripBoxBorder } from "./permissionKeys.js";
import { AGY_APPROVAL_QUESTION_LINE_RE } from "./agyApprovalDialogs.js";

export const PENDING_HOOK_APPROVALS_SUBDIR = "pending-hook-approvals";
export const HOOK_HINT_MAX_BYTES = 8192;
export const HOOK_HINT_MAX_FILES = 64;
const HOOK_HINT_MAX_SCAN_ENTRIES = 256;
export const HOOK_HINT_TTL_MS = 2 * 60 * 60 * 1000;
export const HOOK_HINT_STALE_CLEAR_GRACE_MS = 5_000;
export const HOOK_HINT_ACTIVE_PROTECT_MS = 60_000;

const PANE_ID_RE = /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/;
const CONFIRM_TAG_RE = /^([0-9a-f]{6})-([0-9a-f]{8})$/;
const VISIBLE_CONFIRM_TAG_RE = /\[#([0-9a-f]{6}-[0-9a-f]{8})\]/gi;
const DECORATION_ONLY_LINE_RE = /^[\s─━═\-_|│┃║┌┐└┘├┤┬┴┼╭╮╰╯·•]+$/;
const DIALOG_OPTION_LINE_RE = /^\s*(?:(?:[❯›>*•▸▶]\s*)?[1-9][.)]\s+\S|[❯›▸▶>]\s+\S)/;
const DIALOG_YN_PROMPT_RE =
  /\[[yY]\/[nN](?:\/[aA])?\]|\([yY]\/[nN](?:\/[aA])?\)|\byes\s*\(y\)|\bproceed\?\s*\([yY]\/[nN]\)/i;
const OUTER_TOOL_HEADER_RE =
  /^(?:bash\s+command\b|requesting permission for:|(?:edit|write|create|update|delete)\s+file\b|would\s+you\s+like\s+to\s+run|run this command\?|allow command\?|do you trust|trust this folder|trust this workspace|mcp server\s+["“].+["”]\s+requests)/i;
const HOOK_PRETOOLUSE_LINE_RE = /^hook\s+pretooluse\b/i;
const DIALOG_QUESTION_LINE_RE = /^do you want to proceed\b/i;
const DIALOG_FOOTER_RE =
  /esc to cancel|enter to confirm|enter confirm|enter to select|tab amend|tab to amend|↑\/↓\s*navigate|arrow keys to navigate/i;
const SHELL_TOOL_NAMES = new Set([
  "Bash",
  "exec_command",
  "shell",
  "shell_command",
  "run_command",
  "manage_task",
]);
const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "x-api-key",
  "cookie",
  "x-auth-token",
]);

const HEADER_FLAG_RE = /(?:^|(?<=[\s;|&(]))(-H|--header)(?:(=)|([ \t]+))/g;

const SHELL_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\b((?:https?|postgres|postgresql|mysql|mongodb|redis)(?:\+srv)?:\/\/[^:\s/@]+:)(?!\[secret hidden\])[^@\s/]+(@)/gi,
    "$1[secret hidden]$2",
  ],
  [
    /\b((?:[A-Za-z_][A-Za-z0-9_]*)?(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|AUTH_?KEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|COOKIE|CREDENTIAL|DATABASE_URL|SIGNING_KEY)[A-Za-z0-9_]*=)(?!\[secret hidden\])(?:'[^'\n]*'|"[^"\n]*"|[^\s'"|;&]+)+/gi,
    "$1[secret hidden]",
  ],
  [
    /(--(?:password|passwd|token|api-?key|secret|auth|bearer|cookie|client-secret)(?:=|\s+))(?!\[secret hidden\])(?:'[^'\n]*'|"[^"\n]*"|[^\s'"|;&]+)+/gi,
    "$1[secret hidden]",
  ],
  [
    /((?:^|\s)(?:-u|--user)\s+)([^:\s'"]+:)(?!\[secret hidden\])(?:'[^'\n]*'|"[^"\n]*"|[^\s'"|;&]+)+/gi,
    "$1$2[secret hidden]",
  ],
];

const HTTP_URL_RE = /https?:\/\/\S+/gi;
const SEALED_SECRET_PATH_RE =
  /(?:^|[\s/'":=\\])(?:\.[a-z0-9._-]*m365[a-z0-9._-]*|\.ssh|\.gnupg|\.aws|\.netrc|\.kube|\.docker|Keychains|\.env(?:\.[A-Za-z0-9._-]+)?|id_(?:rsa|ed25519)(?!\.pub\b)|\.desk[\\/]web[\\/]key)(?:$|[\s/'":;,&|\\])/i;
// Require a path separator (/ or \) before or after personal boundary names so plain prose
// like "Run health probe?" is not falsely sealed (Lean Security Model). Same names as privacy.ts,
// plus shell-escaped spaces. "24/7 health" is sealed too: it reads the same as the path "2026/05 Health".
const PERSONAL_NAME = String.raw`(?:\d+[ ._\\-]+)*(?:health|tax|taxes|compensation|payroll|personal[ _\\-]+finances?)`;
const SEALED_PERSONAL_PATH_RE = new RegExp(
  String.raw`[\\/]${PERSONAL_NAME}(?:$|[\\/\s'":;,&|])|(?:^|[\s'":=])${PERSONAL_NAME}[\\/]`,
  "i"
);

interface ActiveDialogLine {
  readonly raw: string;
  readonly trimmed: string;
  readonly indent: number;
}

export interface PendingHookApprovalHint {
  readonly paneId: string;
  readonly workspaceId: string;
  readonly confirmTag: string;
  readonly toolName: string;
  readonly command: string;
  readonly exactCommand: string | null;
  readonly reason: string;
  readonly cwd: string;
  readonly isPrivate: boolean;
  readonly app: string;
  readonly createdAt: number;
  readonly filePath: string;
}

export function sanitizePaneIdForHookFile(paneId: string): string {
  return paneId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
}

export function getPendingHookApprovalsDir(stateDir: string): string {
  return path.join(stateDir, PENDING_HOOK_APPROVALS_SUBDIR);
}

function consumeShellWord(text: string, start: number): { readonly end: number; readonly unquoted: string } {
  const n = text.length;
  let i = start;
  let unquoted = "";
  let quote: "'" | '"' | null = null;
  while (i < n) {
    const ch = text[i]!;
    if (quote === null) {
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "|" || ch === ";" || ch === "&" || ch === ")") {
        break;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        i++;
        continue;
      }
      if (ch === "\\" && i + 1 < n) {
        unquoted += text[i + 1]!;
        i += 2;
        continue;
      }
      unquoted += ch;
      i++;
    } else if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        unquoted += ch;
      }
      i++;
    } else {
      if (ch === '"') {
        quote = null;
        i++;
        continue;
      }
      if (ch === "\\" && i + 1 < n && (text[i + 1] === '"' || text[i + 1] === "\\" || text[i + 1] === "$" || text[i + 1] === "`")) {
        unquoted += text[i + 1]!;
        i += 2;
        continue;
      }
      unquoted += ch;
      i++;
    }
  }
  return { end: i, unquoted };
}

/**
 * Redacts `-H` / `--header` values across arbitrary adjacent quoted and unquoted shell fragments
 * (e.g. `-H 'X-Api-Key:'"secret"`, `-H X-Api-Key:"secret"`, `-H X-Api-Key:secret`) without consuming
 * subsequent shell arguments or operators.
 */
function redactSensitiveHeaderArgs(text: string): string {
  let out = "";
  let pos = 0;
  HEADER_FLAG_RE.lastIndex = 0;
  while (pos < text.length) {
    HEADER_FLAG_RE.lastIndex = pos;
    const m = HEADER_FLAG_RE.exec(text);
    if (!m) {
      out += text.slice(pos);
      break;
    }
    const valStart = m.index + m[0].length;
    const { end: valEnd, unquoted } = consumeShellWord(text, valStart);
    const colonIdx = unquoted.indexOf(":");
    if (colonIdx > 0) {
      const headerName = unquoted.slice(0, colonIdx).trim();
      if (SENSITIVE_HEADER_NAMES.has(headerName.toLowerCase())) {
        out += text.slice(pos, valStart);
        out += `'${headerName}: [secret hidden]'`;
        pos = valEnd;
        continue;
      }
    }
    out += text.slice(pos, valEnd);
    pos = valEnd;
  }
  return out;
}

/**
 * Scrubs shell credentials on top of `sanitizeForDisplay` (which already redacts PEM keys,
 * `sk-`, `ghp_`/`github_pat_`, `xox*`, `AKIA`, `AIza`, JWTs, `Bearer`, and DB URI passwords).
 */
export function redactShellCommandSecrets(text: string): string {
  let out = sanitizeForDisplay(stripAnsi(text)).replace(/\0/g, "");
  out = redactSensitiveHeaderArgs(out);
  for (const [rx, repl] of SHELL_SECRET_PATTERNS) {
    out = out.replace(rx, repl);
  }
  return out;
}

export function containsSealedPathText(text: string): boolean {
  if (!text) return false;
  if (SEALED_SECRET_PATH_RE.test(text)) return true;
  const withoutUrls = text.replace(HTTP_URL_RE, " ");
  return SEALED_PERSONAL_PATH_RE.test(withoutUrls);
}

/**
 * Computes an unambiguous length-prefixed UTF-8 SHA-256 digest (8 hex chars) for prompt binding
 * and accidental-corruption detection (screen cross-check + column alignment enforce UI truth).
 */
export function computeHookHintDigest(
  nonce: string,
  command: string,
  reason: string,
  cwd = "",
  isPrivate = false
): string {
  const h = crypto.createHash("sha256");
  for (const field of [nonce, command, reason, cwd, isPrivate ? "1" : "0"]) {
    const buf = Buffer.from(field, "utf8");
    h.update(`${buf.length}:`, "ascii");
    h.update(buf);
    h.update(";", "ascii");
  }
  return h.digest("hex").slice(0, 8);
}

export function verifyHookHintIntegrity(
  confirmTag: string,
  command: string,
  reason: string,
  cwd = "",
  isPrivate = false
): boolean {
  const m = CONFIRM_TAG_RE.exec(confirmTag.trim().toLowerCase());
  if (!m) return false;
  const expected = computeHookHintDigest(m[1]!, command, reason, cwd, isPrivate);
  return expected === m[2]!;
}

export function isHookHintPrivate(
  hint: PendingHookApprovalHint,
  policy: PrivacyPathPolicy,
  homeDir?: string
): boolean {
  if (hint.isPrivate) return true;
  if (hint.cwd && isPrivatePath(hint.cwd, policy, { homeDir })) {
    return true;
  }
  if (hint.command && containsSealedPathText(hint.command)) {
    return true;
  }
  if (hint.command && policy.privatePathPatterns && policy.privatePathPatterns.length > 0) {
    for (const token of hint.command.split(/[\s'"|;&=]+/)) {
      if ((token.includes("/") || token.includes("\\")) && isPrivatePath(token, policy, { homeDir })) {
        return true;
      }
    }
  }
  return false;
}

function isSymlinkPath(targetPath: string): boolean {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function readBoundedRegularFile(
  filePath: string,
  maxBytes: number
):
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly shouldUnlink: boolean } {
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch {
    return { ok: false, shouldUnlink: false };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, shouldUnlink: false };
    if (st.size <= 0 || st.size > maxBytes) {
      return { ok: false, shouldUnlink: true };
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { ok: true, text: buf.subarray(0, offset).toString("utf8") };
  } catch {
    return { ok: false, shouldUnlink: false };
  } finally {
    fs.closeSync(fd);
  }
}

export function clearPendingHookHintFile(filePath: string): boolean {
  try {
    const lst = fs.lstatSync(filePath);
    if (!lst.isFile() || lst.isSymbolicLink()) return false;
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Clears ONLY the specifically identified tagged hint file for `paneId`.
 * Never wipes sibling tagged hints when `confirmTag` is missing/null.
 */
export function clearPendingHookHint(
  stateDir: string | undefined,
  paneId: string,
  confirmTag: string | null | undefined
): boolean {
  if (!stateDir || !PANE_ID_RE.test(paneId) || !confirmTag) return false;
  const cleanTag = confirmTag.trim().toLowerCase();
  if (!CONFIRM_TAG_RE.test(cleanTag)) return false;
  if (isSymlinkPath(stateDir)) return false;
  const dir = getPendingHookApprovalsDir(stateDir);
  if (isSymlinkPath(dir)) return false;
  const safePane = sanitizePaneIdForHookFile(paneId);
  const tagged = path.join(dir, `${safePane}__${cleanTag}.json`);
  return clearPendingHookHintFile(tagged);
}

/**
 * Isolates the full bottom-most active permission dialog across all prompt styles
 * (numbered/cursor menus AND [y/N] prompts), preserving BOTH any `Bash command` section
 * AND `Hook PreToolUse:` section with their exact inner indentation after `stripBoxBorder`.
 */
export function extractActiveDialogBlock(visibleText: string): {
  readonly lines: ReadonlyArray<ActiveDialogLine>;
  readonly isYnPrompt: boolean;
  readonly isHookDialog: boolean;
  readonly hookHeaderIdx: number;
  readonly questionIndent: number;
} {
  const clean = stripAnsi(visibleText);
  const rawLines = clean.split(/\r?\n/);
  const tail = rawLines.slice(-48);

  let lastAnchorIdx = -1;
  let isYnPrompt = false;
  for (let i = tail.length - 1; i >= 0; i--) {
    const stripped = stripBoxBorder(tail[i]!).trimEnd();
    const trimmed = stripped.trim();
    if (!trimmed || DECORATION_ONLY_LINE_RE.test(trimmed)) continue;
    if (DIALOG_OPTION_LINE_RE.test(stripped)) {
      lastAnchorIdx = i;
      isYnPrompt = false;
      break;
    }
    if (DIALOG_YN_PROMPT_RE.test(trimmed)) {
      lastAnchorIdx = i;
      isYnPrompt = true;
      break;
    }
  }
  if (lastAnchorIdx < 0) {
    return { lines: [], isYnPrompt: false, isHookDialog: false, hookHeaderIdx: -1, questionIndent: 0 };
  }
  if (isYnPrompt) {
    const stripped = stripBoxBorder(tail[lastAnchorIdx]!).trimEnd();
    const trimmed = stripped.trim();
    return {
      lines: [{ raw: stripped, trimmed, indent: stripped.length - stripped.trimStart().length }],
      isYnPrompt: true,
      isHookDialog: false,
      hookHeaderIdx: -1,
      questionIndent: 0,
    };
  }

  let firstOptIdx = lastAnchorIdx;
  while (firstOptIdx > 0) {
    const prev = stripBoxBorder(tail[firstOptIdx - 1]!).trimEnd();
    if (!prev.trim() || DECORATION_ONLY_LINE_RE.test(prev.trim())) break;
    if (DIALOG_OPTION_LINE_RE.test(prev) || /^\s{3,}\S/.test(prev)) {
      firstOptIdx--;
      continue;
    }
    break;
  }

  // Determine the chrome column of "Do you want to proceed?" (defaults to 0 when absent)
  let questionIndent = 0;
  for (let i = firstOptIdx - 1; i >= Math.max(0, firstOptIdx - 4); i--) {
    const stripped = stripBoxBorder(tail[i]!).trimEnd();
    const trimmed = stripped.trim();
    if (!trimmed) continue;
    if (DIALOG_QUESTION_LINE_RE.test(trimmed) || AGY_APPROVAL_QUESTION_LINE_RE.test(trimmed)) {
      questionIndent = stripped.length - stripped.trimStart().length;
    }
    break;
  }

  // Walk upward through BOTH Hook PreToolUse: AND Bash command sections up to outer box border
  // or outer tool header (NEVER stopping early at Hook PreToolUse: so Bash command is retained!).
  const minIdx = Math.max(0, firstOptIdx - 24);
  let startIdx = firstOptIdx;
  for (let i = firstOptIdx - 1; i >= minIdx; i--) {
    const rawLine = tail[i]!;
    const trimmedRaw = rawLine.trim();
    if (/^[╭┌╰└─━═]{4,}/.test(trimmedRaw)) {
      break;
    }
    const stripped = stripBoxBorder(rawLine).trimEnd();
    const trimmed = stripped.trim();
    if (!trimmed) {
      startIdx = i;
      continue;
    }
    if (
      DIALOG_FOOTER_RE.test(trimmed) ||
      DIALOG_OPTION_LINE_RE.test(stripped) ||
      DIALOG_YN_PROMPT_RE.test(trimmed)
    ) {
      break;
    }
    startIdx = i;
    const indent = stripped.length - stripped.trimStart().length;
    // Indent-gated so a header-like line inside indented command/diff text never cuts context.
    if (
      indent <= questionIndent &&
      (OUTER_TOOL_HEADER_RE.test(trimmed) || AGY_APPROVAL_QUESTION_LINE_RE.test(trimmed))
    ) {
      break;
    }
  }

  const lines: ActiveDialogLine[] = [];
  for (let i = startIdx; i <= lastAnchorIdx; i++) {
    const stripped = stripBoxBorder(tail[i]!).trimEnd();
    const trimmed = stripped.trim();
    if (trimmed && !DECORATION_ONLY_LINE_RE.test(trimmed)) {
      lines.push({
        raw: stripped,
        trimmed,
        indent: stripped.length - stripped.trimStart().length,
      });
    }
  }

  // Locate the LAST unindented `Hook PreToolUse:` header aligned with dialog chrome (indent <= questionIndent)
  let hookHeaderIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (l.indent <= questionIndent && HOOK_PRETOOLUSE_LINE_RE.test(l.trimmed)) {
      hookHeaderIdx = i;
      break;
    }
  }

  return {
    lines,
    isYnPrompt: false,
    isHookDialog: hookHeaderIdx >= 0,
    hookHeaderIdx,
    questionIndent,
  };
}

/**
 * Returns `true` when the bottom-most active dialog contains an unindented `Hook PreToolUse:` header.
 */
export function isActiveHookDialogVisible(visibleText: string): boolean {
  return extractActiveDialogBlock(visibleText).isHookDialog;
}

/**
 * Extracts a safe fallback snippet strictly from the bottom-most active dialog block
 * (both `[y/N]` and numbered/cursor menus) so unrelated scrollback above a short prompt
 * is not republished to remote devices.
 */
export function extractActiveDialogFallbackText(
  visibleText: string,
  fallback: string,
  maxLines = 12,
  maxChars = 900
): string | null {
  const block = extractActiveDialogBlock(visibleText);
  if (block.lines.length === 0) return null;
  const text = block.lines
    .slice(-maxLines)
    .map((l) => l.trimmed)
    .join("\n")
    .trim();
  if (!text) return fallback;
  const clean = redactShellCommandSecrets(text);
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 3).trimEnd()}...`;
}

/**
 * Extracts the unique `[#<nonce6>-<digest8>]` confirmation tag strictly from the unindented
 * `Hook PreToolUse:` reason section (handling terminal line-wraps inside the tag).
 * Indented command lines, untagged native prompts, and scrollback above newer prompts return `null`.
 */
export function extractVisibleConfirmTag(visibleText: string): string | null {
  const block = extractActiveDialogBlock(visibleText);
  if (block.isYnPrompt || !block.isHookDialog || block.hookHeaderIdx < 0) return null;

  let endIdx = block.lines.length;
  for (let i = block.hookHeaderIdx + 1; i < block.lines.length; i++) {
    const l = block.lines[i]!;
    if (DIALOG_QUESTION_LINE_RE.test(l.trimmed) || DIALOG_OPTION_LINE_RE.test(l.raw)) {
      endIdx = i;
      break;
    }
  }
  const reasonSlice = block.lines.slice(block.hookHeaderIdx + 1, endIdx).map((l) => l.trimmed);
  if (reasonSlice.length === 0) return null;

  const found = new Set<string>();
  // Check space-joined first, then wrap-collapsed (catches terminal wrap breaking mid-tag)
  for (const candidate of [reasonSlice.join(" "), reasonSlice.join("")]) {
    VISIBLE_CONFIRM_TAG_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = VISIBLE_CONFIRM_TAG_RE.exec(candidate)) !== null) {
      found.add(m[1]!.toLowerCase());
    }
    if (found.size > 0) break;
  }
  if (found.size !== 1) return null;
  return Array.from(found)[0] ?? null;
}

const HINT_MIDDLE_TRUNC_RE = /\.\.\.\s*\[\+\d+\s+chars\]\s*\.\.\./;
const VISIBLE_FOLD_LINE_RE =
  /^(?:\.{3}|…|\(\+\d+\b|(?:…|\.{3})\s*\(?\+\d+\s+lines?\b)/i;
const SHELL_CONTROL_SYNTAX_RE = /(?:&&|\|\||[|;&`]|\$\(|<<|>>)/;

function normalizeForCmdMatch(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function stripTrailingEllipsis(line: string): string {
  return line.replace(/(?:\.{3}|…)$/, "").trim();
}

function visibleLineMatchesHint(
  normVis: string,
  normHint: string,
  compactHint: string
): boolean {
  if (normHint.includes(normVis)) return true;
  const compactVis = normVis.replace(/\s+/g, "");
  return compactVis.length >= 6 && compactHint.includes(compactVis);
}

/**
 * Binds a verified pending hook hint to the bottom-most active permission dialog:
 * 1. Requires an unindented `Hook PreToolUse:` header with a unique `[#<nonce6>-<digest8>]` tag.
 * 2. Matches ONLY the pre-verified hint carrying that exact `confirmTag`.
 * 3. When a `Bash command` / `Requesting permission for:` block is visible above `Hook PreToolUse:`,
 *    redacts the joined block (so multi-line PEM/secrets match the hint) and cross-checks visible
 *    command lines while allowing real Claude Code trailing tool `description` prose and
 *    middle-truncated (>2,048 char) heredoc previews.
 */
export function matchHookHintToVisibleScreen(
  hints: ReadonlyArray<PendingHookApprovalHint>,
  visibleText: string
): PendingHookApprovalHint | null {
  if (hints.length === 0 || !visibleText.trim()) return null;
  const block = extractActiveDialogBlock(visibleText);
  if (!block.isHookDialog || block.hookHeaderIdx < 0) return null;

  const visibleTag = extractVisibleConfirmTag(visibleText);
  if (!visibleTag) return null;
  const matched = hints.find((h) => h.confirmTag === visibleTag) ?? null;
  if (!matched) return null;

  const toolHdrIdx = block.lines.findIndex(
    (l, idx) =>
      idx < block.hookHeaderIdx &&
      l.indent <= block.questionIndent &&
      /^(?:bash\s+command\b|requesting permission for:)/i.test(l.trimmed)
  );
  if (toolHdrIdx >= 0 && block.hookHeaderIdx > toolHdrIdx + 1) {
    const rawVisBlock = block.lines
      .slice(toolHdrIdx + 1, block.hookHeaderIdx)
      .map((l) => l.trimmed)
      .join("\n");
    const redactedVisLines = redactShellCommandSecrets(rawVisBlock).split(/\r?\n/);

    const visCmdLines: string[] = [];
    let foldAfterIdx = -1;
    for (const rawLine of redactedVisLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (VISIBLE_FOLD_LINE_RE.test(trimmed)) {
        foldAfterIdx = visCmdLines.length - 1;
        continue;
      }
      const norm = normalizeForCmdMatch(stripTrailingEllipsis(trimmed));
      if (norm.length >= 2) {
        visCmdLines.push(norm);
      }
    }
    if (visCmdLines.length === 0) return matched;

    const redactedHint = redactShellCommandSecrets(matched.command);
    const middleMatch = HINT_MIDDLE_TRUNC_RE.exec(redactedHint);
    if (middleMatch) {
      const normHead = normalizeForCmdMatch(redactedHint.slice(0, middleMatch.index));
      const compactHead = normHead.replace(/\s+/g, "");
      if (!visibleLineMatchesHint(visCmdLines[0]!, normHead, compactHead)) {
        return null;
      }
      return matched;
    }

    const normHint = normalizeForCmdMatch(redactedHint);
    const compactHint = normHint.replace(/\s+/g, "");
    const matchFlags = visCmdLines.map((line) =>
      visibleLineMatchesHint(line, normHint, compactHint)
    );
    if (!matchFlags[0]) return null;

    let lastMatchedIdx = 0;
    for (let i = matchFlags.length - 1; i >= 0; i--) {
      if (matchFlags[i]) {
        lastMatchedIdx = i;
        break;
      }
    }
    for (let i = 1; i < lastMatchedIdx; i++) {
      if (!matchFlags[i]) return null;
    }

    const trailingLines = visCmdLines.slice(lastMatchedIdx + 1);
    if (trailingLines.length > 0) {
      const lastMatched = visCmdLines[lastMatchedIdx]!;
      const reachedHintEnd =
        normHint.endsWith(lastMatched) ||
        compactHint.endsWith(lastMatched.replace(/\s+/g, ""));
      const sawFoldAtCommandEnd = foldAfterIdx >= lastMatchedIdx;
      const looksLikeDescription =
        trailingLines.length <= 2 &&
        (reachedHintEnd || sawFoldAtCommandEnd) &&
        trailingLines.every((line) => !SHELL_CONTROL_SYNTAX_RE.test(line));
      if (!looksLikeDescription) {
        return null;
      }
    }
  }
  return matched;
}

/**
 * Reads all valid, non-expired, integrity-verified pending hook approval hints grouped by `paneId`.
 * Auto-unlinks corrupt, zero-byte, oversized, mismatched, or expired regular files
 * (never following or unlinking symlinks) and counts only valid hints toward the cap.
 * Hints present in `protectedFilePaths` (actively matched on screen recently) are never TTL-expired
 * so remote approvals remain actionable even when the user returns after hours away.
 */
export function readPendingHookHints(
  stateDir: string | undefined,
  nowMs = Date.now(),
  protectedFilePaths?: ReadonlySet<string>
): Map<string, ReadonlyArray<PendingHookApprovalHint>> {
  const grouped = new Map<string, PendingHookApprovalHint[]>();
  if (!stateDir || isSymlinkPath(stateDir)) return grouped;
  const dir = getPendingHookApprovalsDir(stateDir);
  if (isSymlinkPath(dir)) return grouped;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return grouped;
  }

  let scannedEntries = 0;
  let validCount = 0;
  for (const entry of entries) {
    if (validCount >= HOOK_HINT_MAX_FILES || scannedEntries >= HOOK_HINT_MAX_SCAN_ENTRIES) break;
    if (!entry.name.endsWith(".json") || entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    scannedEntries++;

    const filePath = path.join(dir, entry.name);
    const readRes = readBoundedRegularFile(filePath, HOOK_HINT_MAX_BYTES);
    if (!readRes.ok) {
      if (readRes.shouldUnlink) clearPendingHookHintFile(filePath);
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(readRes.text);
    } catch {
      clearPendingHookHintFile(filePath);
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      clearPendingHookHintFile(filePath);
      continue;
    }
    const rec = parsed as Record<string, unknown>;
    const paneId = typeof rec.paneId === "string" ? rec.paneId.trim() : "";
    const confirmTag =
      typeof rec.confirmTag === "string" ? rec.confirmTag.trim().toLowerCase() : "";
    if (!PANE_ID_RE.test(paneId) || !CONFIRM_TAG_RE.test(confirmTag)) {
      clearPendingHookHintFile(filePath);
      continue;
    }

    const safePane = sanitizePaneIdForHookFile(paneId);
    const expectedFile = `${safePane}__${confirmTag}.json`;
    if (entry.name !== expectedFile) {
      clearPendingHookHintFile(filePath);
      continue;
    }

    const createdAt =
      typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)
        ? rec.createdAt
        : NaN;
    if (!Number.isFinite(createdAt) || createdAt <= 0 || createdAt > nowMs + 60_000) {
      clearPendingHookHintFile(filePath);
      continue;
    }
    if (nowMs - createdAt > HOOK_HINT_TTL_MS && !protectedFilePaths?.has(filePath)) {
      clearPendingHookHintFile(filePath);
      continue;
    }

    if (typeof rec.private !== "boolean") {
      clearPendingHookHintFile(filePath);
      continue;
    }
    const isPrivate = rec.private;
    const rawCommand = typeof rec.command === "string" ? rec.command : "";
    const rawReason = typeof rec.reason === "string" ? rec.reason : "";
    const rawCwd = typeof rec.cwd === "string" ? rec.cwd : "";

    if (!verifyHookHintIntegrity(confirmTag, rawCommand, rawReason, rawCwd, isPrivate)) {
      clearPendingHookHintFile(filePath);
      continue;
    }

    const workspaceId =
      typeof rec.workspaceId === "string" && rec.workspaceId.trim()
        ? sanitizeForDisplay(rec.workspaceId.trim()).slice(0, 64)
        : paneId.split(":")[0] ?? "";
    const toolName =
      typeof rec.toolName === "string" && rec.toolName.trim()
        ? sanitizeForDisplay(rec.toolName.trim()).slice(0, 64)
        : "Bash";
    const command = redactShellCommandSecrets(rawCommand).trim();
    const reason = rawReason.trim()
      ? redactShellCommandSecrets(rawReason).replace(/\s+/g, " ").trim().slice(0, 512)
      : "Confirmation required";
    const cwd = sanitizeForDisplay(stripAnsi(rawCwd)).trim().slice(0, 512);
    const app =
      typeof rec.app === "string" && rec.app.trim()
        ? sanitizeForDisplay(rec.app.trim()).slice(0, 32)
        : "claude";

    const list = grouped.get(paneId) ?? [];
    list.push({
      paneId,
      workspaceId,
      confirmTag,
      toolName,
      command,
      exactCommand: exactHookCommand(rec, command),
      reason,
      cwd,
      isPrivate,
      app,
      createdAt,
      filePath,
    });
    grouped.set(paneId, list);
    validCount++;
  }

  for (const list of grouped.values()) {
    list.sort((a, b) => b.createdAt - a.createdAt);
  }
  return grouped;
}

function truncateLine(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  return `${line.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function truncateCommandLinePreservingTail(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  const headLen = Math.max(20, Math.floor(maxChars * 0.42));
  const tailLen = Math.max(20, Math.floor(maxChars * 0.34));
  const hidden = Math.max(1, line.length - headLen - tailLen);
  const marker = ` ... [+${hidden} chars] ... `;
  const avail = maxChars - marker.length;
  if (avail < 20) return truncateLine(line, maxChars);
  const h = Math.min(headLen, Math.ceil(avail * 0.54));
  const t = Math.min(tailLen, avail - h);
  return `${line.slice(0, h).trimEnd()}${marker}${line.slice(line.length - t).trimStart()}`;
}

export function formatBashApprovalPromptText(
  hint: PendingHookApprovalHint,
  options: ReadonlyArray<PromptOption> = []
): string {
  const toolBadge = SHELL_TOOL_NAMES.has(hint.toolName) ? "Bash" : hint.toolName || "Tool";
  const reasonLine = truncateLine(`[${toolBadge} Approval] ${hint.reason}`, 130);

  const lines: string[] = [reasonLine];
  if (hint.command) {
    const rawCmdLines = redactShellCommandSecrets(hint.command)
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    const maxCmdLines = 6;
    const perLineMax = 100;
    if (rawCmdLines.length <= maxCmdLines) {
      rawCmdLines.forEach((line, idx) => {
        const prefix = idx === 0 ? "$ " : "  ";
        lines.push(truncateCommandLinePreservingTail(`${prefix}${line.trimStart()}`, perLineMax));
      });
    } else {
      const headLines = rawCmdLines.slice(0, 3);
      const tailLines = rawCmdLines.slice(-2);
      const hiddenCount = rawCmdLines.length - headLines.length - tailLines.length;
      headLines.forEach((line, idx) => {
        const prefix = idx === 0 ? "$ " : "  ";
        lines.push(truncateCommandLinePreservingTail(`${prefix}${line.trimStart()}`, perLineMax));
      });
      lines.push(`  ... (+${hiddenCount} middle lines hidden; open Terminal) ...`);
      tailLines.forEach((line) => {
        lines.push(truncateCommandLinePreservingTail(`  ${line.trimStart()}`, perLineMax));
      });
    }
  }

  const optionFooter =
    options.length > 0
      ? options
          .slice(0, 4)
          .map((o) => `${o.key}. ${truncateLine(o.label, 28)}`)
          .join("  ·  ")
      : "1. Yes  ·  2. No";
  lines.push(truncateLine(optionFooter, 100));

  return lines.join("\n").trim();
}

export interface HookApprovalWatcherHandle {
  readonly stop: () => void;
}

export function createHookApprovalWatcher(opts: {
  readonly stateDir: string | undefined;
  readonly onChanged: () => void;
  readonly debounceMs?: number;
  readonly watchFn?: typeof fs.watch;
}): HookApprovalWatcherHandle {
  const { stateDir, onChanged } = opts;
  const debounceMs = Math.max(20, opts.debounceMs ?? 140);
  const watchFn = opts.watchFn ?? fs.watch;
  let stopped = false;
  let watcher: fs.FSWatcher | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  if (!stateDir || isSymlinkPath(stateDir)) {
    return { stop() {} };
  }
  const dir = getPendingHookApprovalsDir(stateDir);
  if (isSymlinkPath(dir)) {
    return { stop() {} };
  }

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const schedule = () => {
      if (stopped) return;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (stopped) return;
        try {
          onChanged();
        } catch {
          // non-fatal
        }
      }, debounceMs);
      timer.unref?.();
    };
    watcher = watchFn(dir, { persistent: false }, (_eventType, fileName) => {
      if (stopped) return;
      if (typeof fileName === "string" && fileName.startsWith(".")) return;
      schedule();
    });
    watcher.on("error", () => {
      try {
        watcher?.close();
      } catch {
        // ignore
      }
      watcher = null;
    });
  } catch {
    watcher = null;
  }

  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        watcher = null;
      }
    },
  };
}
