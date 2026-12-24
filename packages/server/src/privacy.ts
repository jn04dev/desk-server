import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Targeted debug logger for caught adapter/filesystem errors (enabled when DESK_DEBUG=1).
 */
export function debugCatch(scope: string, err: unknown): void {
  if (process.env.DESK_DEBUG === "1") {
    const msg = err instanceof Error ? err.message : String(err);
    console.debug(`[desk-v2 debug] ${scope}: ${msg}`);
  }
}

// Bidi embedding, override, and isolate controls (spoofing protection)
const BIDI_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

// ANSI escape sequences (CSI, OSC, and 2-byte escapes)
const ANSI_RE =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

// High-confidence credential patterns redacted before display, storage, or speech
const CREDENTIAL_PATTERNS: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
  // A key cut off before its end (`head`, a clipped reply): the marker and the key lines that follow it.
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:\s*\n[ \t]*[A-Za-z0-9+/=]{24,}(?=\s|$))*(?:\s*\n[ \t]*[A-Za-z0-9+/=]+\s*$)?/g,
  /\b(?:sk-(?:proj-|ant-api\d+-|live-|test-)?[A-Za-z0-9_-]{20,})\b/g,
  /\b(?:AIza[0-9A-Za-z_-]{30,})\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{25,})\b/g,
  /\b(?:github_pat_[A-Za-z0-9_]{30,})\b/g,
  /\b(?:xox[baprs]-[A-Za-z0-9-]{20,})\b/g,
  /\b(?:A(?:KIA|SIA)[0-9A-Z]{16})\b/g,
  /(\b(?:aws_)?secret_?access_?key["']?\s*[=:]\s*["']?)[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/gi,
  /\b(?:eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
  /\b(?:[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|ya29\.[A-Za-z0-9_-]{20,})\b/g,
  /\b(?:xapp-\d-[A-Z0-9]+-\d+-[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{30,}|lin_api_[A-Za-z0-9]{32,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{32,})\b/g,
  /\b(Authorization:\s*Basic\s+)[A-Za-z0-9+/]{8,}={0,2}/gi,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{24,}\b/gi,
  /\b((?:postgres|postgresql|mysql|mongodb|redis)(?:\+srv)?:\/\/[^:\s/]+:)[^@\s/]+(@)/gi,
];

export const DEFAULT_PRIVATE_PATH_PATTERN_SOURCES: ReadonlyArray<string> = [
  // Any dot-folder naming m365 holds Microsoft 365 tokens (`.m365-tokens`, `.<org>-m365`).
  "(?:^|[\\\\/])(?:\\.[a-z0-9._-]*m365[a-z0-9._-]*|\\.ssh|\\.gnupg|\\.aws|\\.netrc|\\.kube|\\.docker|Keychains)(?:[\\\\/]|$)",
  // Whole names only, with or without an ordering number or date in front (`Health`, `05 Health`).
  "(?:^|[\\\\/])(?:\\d+[ ._-]+)*(?:health|tax|taxes|compensation|payroll|personal[ _-]finances?)(?:[\\\\/]|$)",
  "(?:^|[\\\\/])\\.env(?:\\.[^\\\\/]+)?(?:[\\\\/]|$)",
  "(?:^|[\\\\/])(?:id_(?:rsa|ed25519)(?!\\.pub(?:[\\\\/]|$))(?:[^\\\\/]*)|[^\\\\/]+\\.(?:pem|key|p12|mobileprovision|keystore|keychain(?:-db)?))(?:[\\\\/]|$)",
  "(?:^|[\\\\/])\\.desk[\\\\/]web[\\\\/]key$",
];

// Personal/sealed path markers (matches Desk v1 DR-5 personal boundary)
const PRIVATE_PATH_PATTERNS: ReadonlyArray<RegExp> = DEFAULT_PRIVATE_PATH_PATTERN_SOURCES.map(
  (src) => new RegExp(src, "i")
);

export interface PrivacyPathPolicy {
  readonly shareableRoots?: ReadonlyArray<string>;
  readonly privatePathPatterns?: ReadonlyArray<string>;
  readonly shareableAthenaHome?: boolean;
  readonly allowSyntheticPaths?: boolean;
}

export interface PrivacyPathContext {
  readonly isAthenaWorkspace?: boolean;
  readonly homeDir?: string;
}

const FENCE_RE = /```[\s\S]*?```/g;
const TABLE_RE = /(?:^[ \t]*\|.*\|[ \t]*$\n?){2,}/gm;
const LINK_RE = /\[([^\]\n]+)\]\((?:https?:\/\/[^)\s]+)\)/g;
const URL_RE = /https?:\/\/\S+/g;
const MD_MARK_RE = /(?:^|\n)[ \t]*#{1,6}[ \t]+|[*_`~]+/g;
const SPACE_RE = /\s+/g;

export function spaceKey(label: string): string {
  return crypto
    .createHash("sha256")
    .update(label.trim().toLowerCase(), "utf8")
    .digest("hex")
    .slice(0, 16);
}

export function stripBidi(text: string): string {
  return text.replace(BIDI_RE, "");
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

const SECRET_MARK = "[secret hidden]";

/**
 * Where the secrets in `text` are, in order and without overlaps. What a pattern captures at its start or end
 * (a header or variable name, the scheme and user of a URI, its `@`) is not part of the secret.
 */
function credentialRanges(text: string): Array<[start: number, end: number]> {
  const found: Array<[number, number]> = [];
  for (const rx of CREDENTIAL_PATTERNS) {
    rx.lastIndex = 0;
    for (let m = rx.exec(text); m; m = rx.exec(text)) {
      found.push([m.index + (m[1]?.length ?? 0), m.index + m[0].length - (m[2]?.length ?? 0)]);
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  const ranges: Array<[number, number]> = [];
  for (const range of found) {
    const last = ranges[ranges.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else ranges.push(range);
  }
  return ranges;
}

export function hideCredentials(text: string): string {
  let out = "";
  let at = 0;
  for (const [start, end] of credentialRanges(text)) {
    out += text.slice(at, start) + SECRET_MARK;
    at = end;
  }
  return at === 0 ? text : out + text.slice(at);
}

const SGR_SPLIT_RE = /(\x1B\[[0-9;]*m)/;

/**
 * `hideCredentials` for text with colour codes. A code directly before or inside a secret would hide it from
 * the patterns, so they run on the text without codes. Every code stays, to keep the colours that follow.
 */
function hideCredentialsInAnsi(text: string): string {
  const parts = text.split(SGR_SPLIT_RE); // text, code, text, code, ...
  const ranges = credentialRanges(parts.filter((_, i) => i % 2 === 0).join(""));
  if (ranges.length === 0) return text;
  let out = "";
  let at = 0; // position in the text without codes
  let next = 0;
  parts.forEach((part, index) => {
    if (index % 2 === 1) {
      out += part;
      return;
    }
    const partEnd = at + part.length;
    const partStart = at;
    while (at < partEnd) {
      const [start, end] = ranges[next] ?? [Infinity, Infinity];
      if (at < start) {
        const stop = Math.min(start, partEnd);
        out += part.slice(at - partStart, stop - partStart);
        at = stop;
      } else {
        if (at === start) out += SECRET_MARK;
        at = Math.min(end, partEnd);
        if (at === end) next++;
      }
    }
  });
  return out;
}

// Non-SGR escape sequences and unsafe C0/DEL/C1 control chars (preserves CSI SGR color/style ESC[...m only)
const OSC_RE = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const DCS_ST_RE = /\x1B[PX^_][\s\S]*?(?:\x1B\\|\x07|$)/g;
const NON_SGR_CSI_RE = /\x1B\[(?![0-9;]*m)[0-?]*[ -/]*[@-~]/g;
const NON_SGR_ESC_RE = /\x1B(?!\[[0-9;]*m)[@-Z\\-_]?/g;
// eslint-disable-next-line no-control-regex
const UNSAFE_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1A\x1C-\x1F\x7F-\x9F]/g;

export function sanitizeForDisplay(text: string): string {
  return stripBidi(hideCredentials(text));
}

export function sanitizeAnsiForDisplay(text: string): string {
  const safeEsc = text
    .replace(OSC_RE, "")
    .replace(DCS_ST_RE, "")
    .replace(NON_SGR_CSI_RE, "")
    .replace(NON_SGR_ESC_RE, "")
    .replace(UNSAFE_CTRL_RE, "");
  return stripBidi(hideCredentialsInAnsi(safeEsc));
}

export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Refuse terminal control characters (Unicode Cc except \t, \n, \r), NUL, or lone surrogates
 * before typing into any live Herdr agent pane.
 */
export function refuseControlChars(...texts: ReadonlyArray<string>): string | null {
  for (const text of texts) {
    if (text.includes("\0")) return "a NUL byte (U+0000)";
    if (hasLoneSurrogate(text)) return "an incomplete UTF-16 surrogate";
    for (const ch of text) {
      const cp = ch.codePointAt(0) ?? 0;
      if (ch === "\t" || ch === "\n" || ch === "\r") continue;
      if ((cp >= 0x00 && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f)) {
        return `a control character (U+${cp.toString(16).toUpperCase().padStart(4, "0")})`;
      }
    }
  }
  return null;
}

/**
 * Refuse remote shell-escape prefixes (`!`) on ANY line (including after `\r`, `\n`, or Unicode line separators).
 */
export function hasRemoteShellEscape(text: string): boolean {
  if (!text) return false;
  return text.split(/[\r\n\u2028\u2029]+/).some((line) => /^\s*!/.test(line));
}

/**
 * Fail-closed privacy mark: anything without explicit `local === false` counts as local/private.
 */
export function isLocalRecord(record: { local?: unknown } | null | undefined): boolean {
  if (!record || typeof record !== "object") return true;
  return record.local !== false;
}

export type CompiledPrivatePatternsResult =
  | { readonly ok: true; readonly regexes: ReadonlyArray<RegExp> }
  | { readonly ok: false; readonly pattern: string; readonly reason: string };

export const MAX_PRIVATE_PATH_PATTERN_LENGTH = 256;

export function compilePrivatePathPatterns(
  patterns?: ReadonlyArray<string>
): CompiledPrivatePatternsResult {
  if (patterns === undefined) {
    return { ok: true, regexes: [] };
  }
  if (!Array.isArray(patterns)) {
    return { ok: false, pattern: String(patterns), reason: "privatePathPatterns must be an array of strings" };
  }
  if (patterns.length === 0) {
    return { ok: true, regexes: [] };
  }
  const out: RegExp[] = [];
  for (const raw of patterns) {
    if (typeof raw !== "string" || !raw.trim()) {
      return { ok: false, pattern: String(raw), reason: "privatePathPatterns entries must be non-empty strings" };
    }
    if (raw.length > MAX_PRIVATE_PATH_PATTERN_LENGTH) {
      return {
        ok: false,
        pattern: raw.slice(0, 48),
        reason: `privatePathPatterns entry exceeds maximum length (${MAX_PRIVATE_PATH_PATTERN_LENGTH} chars)`,
      };
    }
    try {
      out.push(new RegExp(raw, "i"));
    } catch (err) {
      debugCatch("privacy.compilePrivatePathPatterns", err);
      return {
        ok: false,
        pattern: raw,
        reason: `invalid regular expression in privatePathPatterns: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { ok: true, regexes: out };
}

function hasBidiChars(text: string): boolean {
  BIDI_RE.lastIndex = 0;
  return BIDI_RE.test(text);
}

function nativeRealpathSync(p: string): string {
  return typeof fs.realpathSync.native === "function"
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function resolveCanonicalPathForPrivacy(rawPath: string): {
  readonly path: string | null;
  readonly failedClosed: boolean;
} {
  try {
    // Use fs.realpathSync.native (OS realpath(3)) directly on rawPath BEFORE any lexical path.resolve()
    // so symlinks followed by ".." (e.g. ~/link/..) resolve via kernel traversal rather than collapsing lexically.
    return { path: nativeRealpathSync(rawPath), failedClosed: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // Check if the path itself is a dangling symlink -> fail closed as sealed
    try {
      const lst = fs.lstatSync(rawPath);
      if (lst.isSymbolicLink()) return { path: null, failedClosed: true };
    } catch {
      // does not exist
    }
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      debugCatch("privacy.resolveCanonicalPath", err);
      return { path: null, failedClosed: true };
    }
    const lexical = path.resolve(rawPath);
    // Walk up to nearest existing ancestor and resolve symlinks there so symlink traversal into
    // sealed roots is still caught even when the leaf directory does not yet exist.
    let cursor = lexical;
    const tail: string[] = [];
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      tail.unshift(path.basename(cursor));
      cursor = parent;
      try {
        const realAncestor = nativeRealpathSync(cursor);
        return { path: path.join(realAncestor, ...tail), failedClosed: false };
      } catch (ancErr) {
        try {
          const ancLst = fs.lstatSync(cursor);
          if (ancLst.isSymbolicLink()) return { path: null, failedClosed: true };
        } catch {
          // ancestor does not exist
        }
        const ancCode = (ancErr as NodeJS.ErrnoException)?.code;
        if (ancCode !== "ENOENT" && ancCode !== "ENOTDIR") {
          return { path: null, failedClosed: true };
        }
      }
    }
    return { path: lexical, failedClosed: false };
  }
}

export function isExactCanonicalPathMatch(
  rawPath: string | null | undefined,
  targetPath: string | null | undefined,
  preResolvedRaw?: string | null
): boolean {
  if (!rawPath || !targetPath || typeof rawPath !== "string" || typeof targetPath !== "string") {
    return false;
  }
  const cleanRaw = rawPath.trim();
  const cleanTarget = targetPath.trim();
  if (!cleanRaw || !cleanTarget || hasBidiChars(cleanRaw) || hasBidiChars(cleanTarget)) {
    return false;
  }
  if (!path.isAbsolute(cleanRaw) || !path.isAbsolute(cleanTarget)) {
    return false;
  }
  try {
    // Resolve original absolute inputs directly with OS realpath(3) (fs.realpathSync.native)
    // so `<home>/symlink/..` cannot falsely collapse lexically to `<home>`.
    const realRaw = preResolvedRaw ?? nativeRealpathSync(cleanRaw);
    const realTarget = nativeRealpathSync(cleanTarget);
    if (hasBidiChars(realRaw) || hasBidiChars(realTarget)) return false;
    if (realTarget === path.parse(realTarget).root) return false;
    return realRaw === realTarget;
  } catch (err) {
    debugCatch("privacy.isExactCanonicalPathMatch", err);
    return false;
  }
}

/**
 * Evaluates whether a path crosses a sealed personal or secret boundary (Lean Denylist Model).
 * Normal workspaces (ATHENA at ~, work repos, vault work/scout Spaces, scratch, etc.) default
 * to non-private (`false`). A path is classified private/sealed (`true`) ONLY when:
 * - It contains bidi control characters (spoofing protection, raw or after symlink resolution).
 * - It matches built-in sealed boundaries (Health, Tax, compensation/payroll/personal-finance,
 *   ~/.ssh, ~/.m365-tokens, ~/.aws, ~/.gnupg, .env*, private key files, .desk/web/key)
 *   either directly or after OS `fs.realpathSync.native` resolution.
 * - It matches any explicit user-configured `policy.privatePathPatterns` (or fails closed if invalid).
 * - It traverses a dangling symlink or triggers an unreadable filesystem error (`EACCES`/`EPERM`/`ELOOP`).
 * Empty or non-existent paths on normal workspaces return `false`.
 */
export function isPrivatePath(
  cwd: string | null | undefined,
  policy?: PrivacyPathPolicy,
  _context?: PrivacyPathContext
): boolean {
  if (!cwd || typeof cwd !== "string" || !cwd.trim()) {
    return false;
  }
  if (hasBidiChars(cwd)) {
    return true;
  }
  const stripped = stripBidi(cwd);
  if (PRIVATE_PATH_PATTERNS.some((rx) => rx.test(cwd) || rx.test(stripped))) {
    return true;
  }
  let extra: ReadonlyArray<RegExp> = [];
  if (policy) {
    const compiled = compilePrivatePathPatterns(policy.privatePathPatterns);
    if (!compiled.ok) {
      // Fail closed: an invalid or unsupported privacy exclusion must never silently fail open.
      return true;
    }
    extra = compiled.regexes;
    if (extra.some((rx) => rx.test(cwd) || rx.test(stripped))) {
      return true;
    }
  }
  const resolved = resolveCanonicalPathForPrivacy(cwd);
  if (resolved.failedClosed) {
    return true;
  }
  if (resolved.path) {
    if (hasBidiChars(resolved.path)) {
      return true;
    }
    if (
      PRIVATE_PATH_PATTERNS.some((rx) => rx.test(resolved.path!)) ||
      extra.some((rx) => rx.test(resolved.path!))
    ) {
      return true;
    }
  }
  return false;
}

export function formatForSpeech(text: string, maxChars = 420): string {
  if (!text || !text.trim()) return "";
  const safe = sanitizeForDisplay(stripAnsi(text));
  let spoken = safe
    .replace(FENCE_RE, " See the code block on screen. ")
    .replace(TABLE_RE, " See the table on screen. ")
    .replace(LINK_RE, "$1")
    .replace(URL_RE, "link on screen")
    .replace(MD_MARK_RE, " ")
    .replace(SPACE_RE, " ")
    .trim();
  if (spoken.length <= maxChars) return spoken;
  let cut = spoken.slice(0, maxChars);
  for (const sep of [". ", "! ", "? ", "; ", ", ", " "]) {
    const at = cut.lastIndexOf(sep);
    if (at >= Math.floor(maxChars / 2)) {
      cut = cut.slice(0, at + (sep === " " ? 0 : 1));
      break;
    }
  }
  return `${cut.replace(/[ ,;:-]+$/, "")}. Full details are on screen.`;
}

export function summarizePlainEnglish(text: string, maxChars = 140): string {
  if (!text || !text.trim()) return "Active session";
  const clean = sanitizeForDisplay(stripAnsi(text))
    .replace(FENCE_RE, " [code] ")
    .replace(TABLE_RE, " [table] ")
    .replace(LINK_RE, "$1")
    .replace(MD_MARK_RE, " ")
    .replace(SPACE_RE, " ")
    .trim();
  if (!clean) return "Active session";
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars);
  const space = cut.lastIndexOf(" ");
  return `${(space > 60 ? cut.slice(0, space) : cut).trim()}...`;
}
