import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FilePreviewKind, FileResolveResponse } from "@desk-v2/schema";
import { compilePrivatePathPatterns, debugCatch, isPrivatePath, refuseControlChars } from "../privacy.js";
import type { PortKind } from "../security/guard.js";

export const FILE_PREVIEW_INLINE_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
export const FILE_PREVIEW_STREAM_MAX_BYTES = 25 * 1024 * 1024; // 25 MiB (non-media)
export const FILE_PREVIEW_MEDIA_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB (video/* and audio/*)
export const FILE_PREVIEW_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const FILE_PREVIEW_MAX_TOKENS = 128;

export function isStreamableMediaMime(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  return lower.startsWith("video/") || lower.startsWith("audio/");
}

export function maxBytesForPreviewMime(mimeType: string): number {
  return isStreamableMediaMime(mimeType)
    ? FILE_PREVIEW_MEDIA_MAX_BYTES
    : FILE_PREVIEW_STREAM_MAX_BYTES;
}

function previewSizeLimitError(maxBytes: number): string {
  return maxBytes >= FILE_PREVIEW_MEDIA_MAX_BYTES
    ? "Media file exceeds 100 MiB preview limit."
    : "File exceeds 25 MiB preview limit.";
}

export const FILE_PREVIEW_TOKEN_RE = /^[0-9a-f]{64}$/;

export const DEFAULT_ALLOWED_PREVIEW_ROOTS: ReadonlyArray<string> = [];

const HTML_ATTR_REF_RE = /\b(?:src|href|poster)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi;
const CSS_URL_REF_RE = /\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/gi;
const JS_IMPORT_REF_RE = /\b(?:from|import)\s*\(?\s*(?:"([^"]+)"|'([^']+)')/gi;
const MAX_HTML_ASSET_REFS = 512;

function normalizeRelativeAssetRef(rawRef: string): string | null {
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (/^(?:https?:|data:|blob:|mailto:|tel:|javascript:|#|\/\/)/i.test(trimmed)) return null;
  const withoutHash = trimmed.split("#")[0] ?? "";
  const withoutQuery = withoutHash.split("?")[0] ?? "";
  if (!withoutQuery || withoutQuery.startsWith("/") || withoutQuery.includes("\\")) return null;
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    return null;
  }
  const normalized = path.posix.normalize(decoded).replace(/^\.\//, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return null;
  }
  return normalized;
}

/**
 * Extracts explicit relative asset paths referenced by an HTML document so S9 can allow
 * referenced subdirectory assets (e.g. `assets/style.css`) while blocking arbitrary unreferenced files.
 */
export function extractReferencedHtmlAssets(htmlText: string): ReadonlySet<string> {
  const refs = new Set<string>();
  const addMatch = (raw: string | undefined) => {
    if (!raw || refs.size >= MAX_HTML_ASSET_REFS) return;
    const rel = normalizeRelativeAssetRef(raw);
    if (rel) refs.add(rel);
  };
  for (const rx of [HTML_ATTR_REF_RE, CSS_URL_REF_RE, JS_IMPORT_REF_RE]) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(htmlText)) !== null) {
      addMatch(m[1] ?? m[2] ?? m[3]);
      if (refs.size >= MAX_HTML_ASSET_REFS) break;
    }
  }
  return refs;
}

const DENY_EXACT_SEGMENTS = new Set<string>([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".git",
  ".m365-tokens",
  "license-router",
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".pgpass",
  ".htpasswd",
  "auth.json",
  "token",
  "tokens.json",
  "secrets",
  "credentials",
  "health",
  "tax",
  "taxes",
  "compensation",
  "payroll",
  "personal-finance",
]);

const DENY_SEGMENT_PATTERNS: ReadonlyArray<RegExp> = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|mobileprovision|keystore)$/i,
  /\.keychain(?:-db)?$/i,
  /^id_(?:rsa|ed25519)/i,
  /^service[-_]?account.*\.json$/i,
  /^(?:\.?secrets|\.?credentials)(?:\.[^/]+)?$/i,
];

const PRIMARY_KIND_BY_EXT: Record<string, { readonly kind: FilePreviewKind; readonly mimeType: string }> = {
  ".html": { kind: "html", mimeType: "text/html; charset=utf-8" },
  ".htm": { kind: "html", mimeType: "text/html; charset=utf-8" },
  ".md": { kind: "markdown", mimeType: "text/markdown; charset=utf-8" },
  ".markdown": { kind: "markdown", mimeType: "text/markdown; charset=utf-8" },
  ".mdx": { kind: "markdown", mimeType: "text/markdown; charset=utf-8" },
  ".png": { kind: "image", mimeType: "image/png" },
  ".jpg": { kind: "image", mimeType: "image/jpeg" },
  ".jpeg": { kind: "image", mimeType: "image/jpeg" },
  ".webp": { kind: "image", mimeType: "image/webp" },
  ".gif": { kind: "image", mimeType: "image/gif" },
  ".svg": { kind: "image", mimeType: "image/svg+xml" },
  ".pdf": { kind: "pdf", mimeType: "application/pdf" },
  ".txt": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".json": { kind: "text", mimeType: "application/json; charset=utf-8" },
  ".yaml": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".yml": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".toml": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".log": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".ts": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".tsx": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".swift": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".py": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".sh": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".css": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".js": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".sql": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".diff": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".patch": { kind: "text", mimeType: "text/plain; charset=utf-8" },
  ".mp4": { kind: "video", mimeType: "video/mp4" },
  ".m4v": { kind: "video", mimeType: "video/mp4" },
  ".mov": { kind: "video", mimeType: "video/quicktime" },
  ".webm": { kind: "video", mimeType: "video/webm" },
  ".ogv": { kind: "video", mimeType: "video/ogg" },
  ".mp3": { kind: "audio", mimeType: "audio/mpeg" },
  ".m4a": { kind: "audio", mimeType: "audio/mp4" },
  ".wav": { kind: "audio", mimeType: "audio/wav" },
  ".ogg": { kind: "audio", mimeType: "audio/ogg" },
  ".oga": { kind: "audio", mimeType: "audio/ogg" },
  ".aac": { kind: "audio", mimeType: "audio/aac" },
  ".flac": { kind: "audio", mimeType: "audio/flac" },
  ".opus": { kind: "audio", mimeType: "audio/opus" },
  ".weba": { kind: "audio", mimeType: "audio/webm" },
};

const HTML_ASSET_MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".opus": "audio/opus",
  ".weba": "audio/webm",
};

export interface FilePreviewTokenEntry {
  readonly token: string;
  readonly realPath: string;
  readonly baseDir: string;
  readonly fileName: string;
  readonly kind: FilePreviewKind;
  readonly mimeType: string;
  readonly title: string;
  readonly sizeBytes: number;
  readonly expiresAt: number;
  readonly portKind: PortKind;
  readonly deviceId: string | null;
  readonly unlockHash: string | null;
  readonly deviceSource?: "sqlite" | "legacy_v1" | null;
  readonly deviceTokenHash?: string | null;
  readonly allowedAssetRelPaths?: ReadonlySet<string>;
}

export interface FileResolveScope {
  readonly portKind: PortKind;
  readonly deviceId: string | null;
  readonly unlockHash: string | null;
  readonly deviceSource?: "sqlite" | "legacy_v1" | null;
  readonly deviceTokenHash?: string | null;
  readonly allowedAssetRelPaths?: ReadonlySet<string>;
}

export interface FileResolveResult {
  readonly status: 200 | 400 | 403 | 404 | 413;
  readonly body: FileResolveResponse;
}

export type FileViewAssetResult =
  | {
      readonly ok: true;
      readonly realPath: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly bytes: Buffer;
      readonly isHtml: boolean;
      readonly isSvg: boolean;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404 | 413;
      readonly error: string;
    };

export type FileViewOpenResult =
  | {
      readonly ok: true;
      readonly mode: "buffered";
      readonly realPath: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly dev: number;
      readonly ino: number;
      readonly mtimeMs: number;
      readonly bytes: Buffer;
      readonly isHtml: boolean;
      readonly isSvg: boolean;
      readonly isMedia: false;
    }
  | {
      readonly ok: true;
      readonly mode: "stream";
      /** Caller owns this fd and MUST close it or pass it to fs.createReadStream(..., { fd, autoClose: true }). */
      readonly fd: number;
      readonly realPath: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly dev: number;
      readonly ino: number;
      readonly mtimeMs: number;
      readonly isHtml: false;
      readonly isSvg: false;
      readonly isMedia: true;
    }
  | {
      readonly ok: true;
      readonly mode: "head";
      readonly realPath: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly dev: number;
      readonly ino: number;
      readonly mtimeMs: number;
      readonly isHtml: boolean;
      readonly isSvg: boolean;
      readonly isMedia: boolean;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404 | 413;
      readonly error: string;
    };

export interface FilePreviewServiceApi {
  readonly resolveFile: (rawPath: string, scope: FileResolveScope) => FileResolveResult;
  readonly lookupToken: (token: string) => FilePreviewTokenEntry | null;
  readonly resolveViewAsset: (entry: FilePreviewTokenEntry, subPath: string | null) => FileViewAssetResult;
  readonly openViewAsset: (
    entry: FilePreviewTokenEntry,
    subPath: string | null,
    opts?: {
      readonly headOnly?: boolean;
      readonly _beforeOpenForTest?: (realPath: string) => void;
    }
  ) => FileViewOpenResult;
  readonly revokeForDevice: (deviceId: string) => void;
  readonly size: () => number;
}

export function isDenylistedPreviewPath(candidatePath: string): boolean {
  if (!candidatePath) return true;
  if (isPrivatePath(candidatePath)) return true;

  const segments = candidatePath
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const lower = seg.toLowerCase();
    if (DENY_EXACT_SEGMENTS.has(lower)) return true;
    for (const rx of DENY_SEGMENT_PATTERNS) {
      if (rx.test(seg)) return true;
    }
    if (lower === "personal" && i + 1 < segments.length) {
      const next = segments[i + 1]!.toLowerCase();
      if (next === "health" || next === "tax" || next === "taxes") return true;
    }
  }
  return false;
}

export function classifyPreviewFile(
  fileName: string
): { readonly kind: FilePreviewKind; readonly mimeType: string } | null {
  const base = path.basename(fileName);
  if (/^dockerfile(?:\..+)?$/i.test(base)) {
    return { kind: "text", mimeType: "text/plain; charset=utf-8" };
  }
  const ext = path.extname(base).toLowerCase();
  return PRIMARY_KIND_BY_EXT[ext] ?? null;
}

export function normalizePreviewInputPath(
  rawInput: string,
  homeDir = os.homedir()
):
  | { readonly ok: true; readonly normalizedPath: string }
  | { readonly ok: false; readonly status: 400 | 403; readonly error: string } {
  if (typeof rawInput !== "string") {
    return { ok: false, status: 400, error: "File path is required." };
  }
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 4096) {
    return { ok: false, status: 400, error: "File path is empty or too long." };
  }
  const badCtrl = refuseControlChars(trimmed);
  if (badCtrl) {
    return { ok: false, status: 400, error: `File path contains ${badCtrl}.` };
  }

  let candidate: string;
  if (/^file:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, status: 400, error: "Invalid file:// URL." };
    }
    if (parsed.protocol !== "file:") {
      return { ok: false, status: 400, error: "Only file:// URLs or local paths are supported." };
    }
    if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
      return { ok: false, status: 403, error: "Remote file:// hosts are not allowed." };
    }
    try {
      candidate = decodeURIComponent(parsed.pathname);
    } catch {
      return { ok: false, status: 400, error: "Malformed URL encoding in file path." };
    }
  } else {
    // Strip trailing #fragment and ?query
    let stripped = trimmed;
    const hashIdx = stripped.indexOf("#");
    if (hashIdx >= 0) stripped = stripped.slice(0, hashIdx);
    const queryIdx = stripped.indexOf("?");
    if (queryIdx >= 0) stripped = stripped.slice(0, queryIdx);
    if (stripped === "~") {
      candidate = homeDir;
    } else if (stripped.startsWith("~/")) {
      candidate = path.join(homeDir, stripped.slice(2));
    } else {
      candidate = stripped;
    }
  }

  if (!candidate || refuseControlChars(candidate)) {
    return { ok: false, status: 400, error: "Invalid file path." };
  }
  if (candidate.includes("\\")) {
    return { ok: false, status: 403, error: "Backslashes are not allowed in file paths." };
  }
  const rawSegments = candidate.split("/");
  if (rawSegments.some((seg) => seg === "..")) {
    return { ok: false, status: 403, error: "Path traversal ('..') is not allowed." };
  }
  if (!path.isAbsolute(candidate)) {
    return { ok: false, status: 400, error: "File path must be absolute." };
  }

  return { ok: true, normalizedPath: path.normalize(candidate) };
}

function isWithinRoot(realTarget: string, realRoot: string): boolean {
  if (realTarget === realRoot) return true;
  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  return realTarget.startsWith(prefix);
}

function canonicalizeRoots(roots: ReadonlyArray<string>): ReadonlyArray<string> {
  const out: string[] = [];
  for (const r of roots) {
    try {
      out.push(fs.realpathSync(r));
    } catch {
      out.push(path.resolve(r));
    }
  }
  return out;
}

type VerifiedPathResult =
  | { readonly ok: true; readonly leafStat: fs.Stats }
  | { readonly ok: false; readonly status: 403 | 404; readonly error: string };

/**
 * Walks every path component from a canonical allowed root down to `targetReal` using `lstatSync`,
 * rejecting any symlink component (ancestor directory or leaf), and verifies `realpathSync(targetReal) === targetReal`.
 * Defeats ancestor-directory symlink swap TOCTOU attacks that bypass `O_NOFOLLOW` on the final component.
 */
function verifyNoSymlinkPathInsideRoot(
  rootReal: string,
  targetReal: string
): VerifiedPathResult {
  if (!isWithinRoot(targetReal, rootReal)) {
    return { ok: false, status: 403, error: "File is outside allowed preview directories." };
  }
  const rel = path.relative(rootReal, targetReal);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, status: 403, error: "File is outside allowed preview directories." };
  }

  let cur = rootReal;
  let lastStat: fs.Stats;
  try {
    lastStat = fs.lstatSync(cur);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, status: 404, error: "File not found." };
    }
    return { ok: false, status: 403, error: "File cannot be opened safely." };
  }
  if (lastStat.isSymbolicLink()) {
    return { ok: false, status: 403, error: "File cannot be opened safely." };
  }

  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { ok: false, status: 404, error: "File not found." };
      }
      return { ok: false, status: 403, error: "File cannot be opened safely." };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, status: 403, error: "File cannot be opened safely." };
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      return { ok: false, status: 403, error: "File cannot be opened safely." };
    }
    lastStat = st;
  }

  let confirmedReal: string;
  try {
    confirmedReal = fs.realpathSync(targetReal);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, status: 404, error: "File not found." };
    }
    return { ok: false, status: 403, error: "File cannot be opened safely." };
  }
  if (confirmedReal !== targetReal) {
    return { ok: false, status: 403, error: "File cannot be opened safely." };
  }
  if (!lastStat.isFile()) {
    return { ok: false, status: 403, error: "Only regular files can be previewed." };
  }
  return { ok: true, leafStat: lastStat };
}

/**
 * Safely opens `realPath` for bounded reading or streaming.
 *
 * Note: Node.js `node:fs` does not expose POSIX `openat(2)` / `O_RESOLVE_BENEATH`, so performing a
 * full no-symlink `lstatSync` ancestor-to-leaf walk inside the canonical allowed root both BEFORE
 * and AFTER `openSync(..., O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` and binding the opened `fd`'s
 * `(dev, ino)` to BOTH `preCheck.leafStat` and `postCheck.leafStat` is the strongest pure-Node
 * containment check available (strictly stronger than `readFileSync`).
 */
function openValidatedRegularFd(
  realPath: string,
  maxBytes: number,
  verifyPath: (target: string) => VerifiedPathResult,
  beforeOpenForTest?: (target: string) => void
):
  | {
      readonly ok: true;
      readonly fd: number;
      readonly sizeBytes: number;
      readonly dev: number;
      readonly ino: number;
      readonly mtimeMs: number;
    }
  | { readonly ok: false; readonly status: 403 | 404 | 413; readonly error: string } {
  const preCheck = verifyPath(realPath);
  if (!preCheck.ok) {
    return preCheck;
  }

  beforeOpenForTest?.(realPath);

  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(realPath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, status: 404, error: "File not found." };
    }
    return { ok: false, status: 403, error: "File cannot be opened safely." };
  }
  let keepOpen = false;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, status: 403, error: "Only regular files can be previewed." };
    }
    // Re-verify the entire no-symlink path from allowed root down to leaf AFTER openSync and
    // bind the opened fd's (dev, ino) to BOTH pre-open and post-open verified in-root leaf stats so
    // even a swapped-and-restored ancestor directory symlink race cannot serve out-of-root bytes.
    const postCheck = verifyPath(realPath);
    if (!postCheck.ok) {
      return postCheck;
    }
    if (
      st.dev !== preCheck.leafStat.dev ||
      st.ino !== preCheck.leafStat.ino ||
      st.dev !== postCheck.leafStat.dev ||
      st.ino !== postCheck.leafStat.ino
    ) {
      return { ok: false, status: 403, error: "File cannot be opened safely." };
    }
    if (st.size > maxBytes) {
      return { ok: false, status: 413, error: previewSizeLimitError(maxBytes) };
    }
    keepOpen = true;
    return {
      ok: true,
      fd,
      sizeBytes: st.size,
      dev: st.dev,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
    };
  } catch {
    return { ok: false, status: 403, error: "Failed to read file." };
  } finally {
    if (!keepOpen) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function readRegularFileBounded(
  realPath: string,
  maxBytes: number,
  verifyPath: (target: string) => VerifiedPathResult,
  beforeOpenForTest?: (target: string) => void
):
  | { readonly ok: true; readonly bytes: Buffer; readonly sizeBytes: number }
  | { readonly ok: false; readonly status: 403 | 404 | 413; readonly error: string } {
  const opened = openValidatedRegularFd(realPath, maxBytes, verifyPath, beforeOpenForTest);
  if (!opened.ok) return opened;
  const { fd, sizeBytes } = opened;
  try {
    const buf = Buffer.allocUnsafe(sizeBytes);
    let offset = 0;
    while (offset < sizeBytes) {
      const n = fs.readSync(fd, buf, offset, sizeBytes - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { ok: true, bytes: buf.subarray(0, offset), sizeBytes: offset };
  } catch {
    return { ok: false, status: 403, error: "Failed to read file." };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function resolveNearestExistingRealPath(candidatePath: string): string {
  const missingTail: string[] = [];
  let cur = path.resolve(candidatePath);
  for (let i = 0; i < 64; i++) {
    try {
      const realAncestor = fs.realpathSync(cur);
      return missingTail.length > 0 ? path.join(realAncestor, ...missingTail.reverse()) : realAncestor;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      missingTail.push(path.basename(cur));
      cur = parent;
    }
  }
  return path.resolve(candidatePath);
}

export function createFilePreviewService(opts: {
  readonly allowedRoots?: ReadonlyArray<string>;
  readonly extraPrivatePatterns?: ReadonlyArray<string>;
  readonly homeDir?: string;
  readonly ttlMs?: number;
  readonly maxTokens?: number;
  readonly clock?: () => number;
  readonly _beforeOpenForTest?: (realPath: string) => void;
} = {}): FilePreviewServiceApi {
  const rawRoots = opts.allowedRoots ?? DEFAULT_ALLOWED_PREVIEW_ROOTS;
  const homeDir = opts.homeDir ?? os.homedir();
  const ttlMs = opts.ttlMs ?? FILE_PREVIEW_TTL_MS;
  const maxTokens = Math.max(1, opts.maxTokens ?? FILE_PREVIEW_MAX_TOKENS);
  const clock = opts.clock ?? Date.now;
  const beforeOpenHook = opts._beforeOpenForTest;
  const compiledExtraPatterns = compilePrivatePathPatterns(opts.extraPrivatePatterns);
  const extraPatternsInvalid = !compiledExtraPatterns.ok;
  const extraPrivateRegexes: ReadonlyArray<RegExp> = compiledExtraPatterns.ok ? compiledExtraPatterns.regexes : [];
  const isBlockedPreviewPath = (targetPath: string): boolean => {
    if (extraPatternsInvalid) return true;
    if (isDenylistedPreviewPath(targetPath)) return true;
    return extraPrivateRegexes.some((rx) => rx.test(targetPath));
  };

  const registry = new Map<string, FilePreviewTokenEntry>();

  const pruneExpired = (nowMs: number) => {
    for (const [k, entry] of registry) {
      if (entry.expiresAt <= nowMs) {
        registry.delete(k);
      }
    }
  };

  const findMatchingAllowedRoot = (realPath: string): string | null => {
    const roots = canonicalizeRoots(rawRoots);
    return roots.find((root) => isWithinRoot(realPath, root)) ?? null;
  };

  const isInAllowedRoots = (realPath: string): boolean => findMatchingAllowedRoot(realPath) !== null;

  const verifySafePathInAllowedRoot = (
    targetReal: string,
    extraBoundaryRoot?: string | null,
    expectedExactPath?: string | null
  ): VerifiedPathResult => {
    if (expectedExactPath && targetReal !== expectedExactPath) {
      return { ok: false, status: 403, error: "File is no longer permitted for preview." };
    }
    if (isBlockedPreviewPath(targetReal)) {
      return { ok: false, status: 403, error: "Access to sensitive or private files is blocked." };
    }
    const matchingRoot = findMatchingAllowedRoot(targetReal);
    if (!matchingRoot) {
      return { ok: false, status: 403, error: "File is outside allowed preview directories." };
    }
    if (extraBoundaryRoot && !isWithinRoot(targetReal, extraBoundaryRoot)) {
      return { ok: false, status: 403, error: "Asset escapes HTML preview directory." };
    }
    return verifyNoSymlinkPathInsideRoot(matchingRoot, targetReal);
  };

  const storeToken = (entry: FilePreviewTokenEntry) => {
    const nowMs = clock();
    pruneExpired(nowMs);
    while (registry.size >= maxTokens) {
      const oldest = registry.keys().next().value;
      if (!oldest) break;
      registry.delete(oldest);
    }
    registry.set(entry.token, entry);
  };

  const resolveFile = (rawPath: string, scope: FileResolveScope): FileResolveResult => {
    const norm = normalizePreviewInputPath(rawPath, homeDir);
    if (!norm.ok) {
      return { status: norm.status, body: { ok: false, error: norm.error } };
    }

    // Fail-closed denylist check before touching filesystem so sensitive files never reveal existence
    if (isBlockedPreviewPath(norm.normalizedPath)) {
      return {
        status: 403,
        body: { ok: false, error: "Access to sensitive or private files is blocked." },
      };
    }

    let realPath: string;
    try {
      realPath = fs.realpathSync(norm.normalizedPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        // Resolve nearest existing ancestor so symlinked roots (e.g. /var -> /private/var) still match allowlist
        const resolvedCandidate = resolveNearestExistingRealPath(norm.normalizedPath);
        if (!isInAllowedRoots(resolvedCandidate)) {
          return {
            status: 403,
            body: { ok: false, error: "File is outside allowed preview directories." },
          };
        }
        return { status: 404, body: { ok: false, error: "File not found." } };
      }
      return { status: 403, body: { ok: false, error: "File path cannot be resolved." } };
    }

    if (!isInAllowedRoots(realPath)) {
      return {
        status: 403,
        body: { ok: false, error: "File is outside allowed preview directories." },
      };
    }

    if (isBlockedPreviewPath(realPath)) {
      return {
        status: 403,
        body: { ok: false, error: "Access to sensitive or private files is blocked." },
      };
    }

    const fileName = path.basename(realPath);
    const classified = classifyPreviewFile(fileName);
    if (!classified) {
      return {
        status: 400,
        body: { ok: false, error: "Unsupported file type for preview." },
      };
    }

    // Stat & check size/regular file via no-symlink ancestor walk + O_NOFOLLOW open + post-open (dev, ino) bind
    const maxBytes = maxBytesForPreviewMime(classified.mimeType);
    const opened = openValidatedRegularFd(
      realPath,
      maxBytes,
      (target) => verifySafePathInAllowedRoot(target, null, realPath),
      beforeOpenHook
    );
    if (!opened.ok) {
      const status =
        opened.status === 403 && opened.error === "Only regular files can be previewed."
          ? (400 as const)
          : opened.status;
      const error =
        status === 400 ? "Path must point to a regular file." : opened.error;
      return { status, body: { ok: false, error } };
    }

    const sizeBytes = opened.sizeBytes;
    let inlineContent: string | undefined;
    try {
      if (
        (classified.kind === "markdown" || classified.kind === "text" || classified.kind === "html") &&
        sizeBytes <= FILE_PREVIEW_INLINE_MAX_BYTES
      ) {
        const buf = Buffer.allocUnsafe(sizeBytes);
        let offset = 0;
        while (offset < sizeBytes) {
          const n = fs.readSync(opened.fd, buf, offset, sizeBytes - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        inlineContent = buf.subarray(0, offset).toString("utf8");
      }
    } finally {
      try {
        fs.closeSync(opened.fd);
      } catch {
        // ignore close error
      }
    }

    const token = crypto.randomBytes(32).toString("hex");
    const baseDir = path.dirname(realPath);
    const allowedAssetRelPaths =
      classified.kind === "html" && inlineContent !== undefined
        ? extractReferencedHtmlAssets(inlineContent)
        : undefined;
    const entry: FilePreviewTokenEntry = {
      token,
      realPath,
      baseDir,
      fileName,
      kind: classified.kind,
      mimeType: classified.mimeType,
      title: fileName,
      sizeBytes,
      expiresAt: clock() + ttlMs,
      portKind: scope.portKind,
      deviceId: scope.deviceId,
      unlockHash: scope.unlockHash,
      deviceSource: scope.deviceSource ?? null,
      deviceTokenHash: scope.deviceTokenHash ?? null,
      ...(allowedAssetRelPaths ? { allowedAssetRelPaths } : {}),
    };
    storeToken(entry);

    const viewUrl = `/api/files/view/${token}/${encodeURIComponent(fileName)}`;
    return {
      status: 200,
      body: {
        ok: true,
        token,
        kind: classified.kind,
        title: fileName,
        path: realPath,
        mimeType: classified.mimeType,
        sizeBytes,
        viewUrl,
        ...(inlineContent !== undefined ? { content: inlineContent } : {}),
      },
    };
  };

  const lookupToken = (token: string): FilePreviewTokenEntry | null => {
    if (!FILE_PREVIEW_TOKEN_RE.test(token)) return null;
    const entry = registry.get(token);
    if (!entry) return null;
    if (entry.expiresAt <= clock()) {
      registry.delete(token);
      return null;
    }
    // Refresh LRU position
    registry.delete(token);
    registry.set(token, entry);
    return entry;
  };

  const resolveValidatedViewTarget = (
    entry: FilePreviewTokenEntry,
    subPath: string | null
  ):
    | {
        readonly ok: true;
        readonly realPath: string;
        readonly mimeType: string;
        readonly isHtml: boolean;
        readonly isSvg: boolean;
        readonly isMedia: boolean;
        readonly isPrimary: boolean;
      }
    | {
        readonly ok: false;
        readonly status: 400 | 403 | 404 | 413;
        readonly error: string;
      } => {
    const cleanSub = subPath ? subPath.replace(/^\/+/, "") : "";
    const isPrimary = !cleanSub || cleanSub === entry.fileName;

    let targetReal: string;
    let mimeType: string;

    if (isPrimary) {
      try {
        targetReal = fs.realpathSync(entry.realPath);
      } catch {
        return { ok: false, status: 404, error: "File not found." };
      }
      if (
        targetReal !== entry.realPath ||
        !isWithinRoot(targetReal, entry.baseDir) ||
        !isInAllowedRoots(targetReal) ||
        isBlockedPreviewPath(targetReal)
      ) {
        return { ok: false, status: 403, error: "File is no longer permitted for preview." };
      }
      mimeType = entry.mimeType;
    } else {
      if (entry.kind !== "html") {
        return { ok: false, status: 403, error: "Relative asset serving is only enabled for HTML previews." };
      }
      if (cleanSub.length > 2048 || refuseControlChars(cleanSub) || cleanSub.includes("\\")) {
        return { ok: false, status: 403, error: "Invalid relative asset path." };
      }
      const segments = cleanSub.split("/");
      if (segments.some((s) => !s || s === "." || s === "..")) {
        return { ok: false, status: 403, error: "Path traversal is not allowed." };
      }
      // S9: Restrict HTML preview asset serving to the HTML file's own immediate directory
      // OR relative paths explicitly referenced in the served HTML document.
      const normalizedRel = segments.join("/");
      const inOwnDir = segments.length === 1;
      const explicitlyReferenced = Boolean(entry.allowedAssetRelPaths?.has(normalizedRel));
      if (!inOwnDir && !explicitlyReferenced) {
        return {
          ok: false,
          status: 403,
          error: "Asset must reside in the HTML file directory or be explicitly referenced by the HTML document.",
        };
      }
      const joined = path.join(entry.baseDir, ...segments);
      if (isBlockedPreviewPath(joined)) {
        return { ok: false, status: 403, error: "Access to sensitive or private files is blocked." };
      }
      try {
        targetReal = fs.realpathSync(joined);
      } catch (err) {
        debugCatch("filePreview.resolveViewAsset.realpath", err);
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return { ok: false, status: 404, error: "Asset not found." };
        }
        return { ok: false, status: 403, error: "Asset cannot be resolved." };
      }
      if (!isWithinRoot(targetReal, entry.baseDir) || !isInAllowedRoots(targetReal)) {
        return { ok: false, status: 403, error: "Asset escapes HTML preview directory." };
      }
      if (inOwnDir && !explicitlyReferenced && path.dirname(targetReal) !== entry.baseDir) {
        return { ok: false, status: 403, error: "Asset escapes HTML file directory." };
      }
      if (isBlockedPreviewPath(targetReal)) {
        return { ok: false, status: 403, error: "Access to sensitive or private files is blocked." };
      }
      const ext = path.extname(targetReal).toLowerCase();
      const assetMime = HTML_ASSET_MIME_BY_EXT[ext];
      if (!assetMime) {
        return { ok: false, status: 403, error: "Unsupported asset file type." };
      }
      mimeType = assetMime;
    }

    const isHtml = mimeType.startsWith("text/html");
    const isSvg = mimeType === "image/svg+xml";
    const isMedia = isStreamableMediaMime(mimeType);
    return { ok: true, realPath: targetReal, mimeType, isHtml, isSvg, isMedia, isPrimary };
  };

  const openViewAsset = (
    entry: FilePreviewTokenEntry,
    subPath: string | null,
    openOpts?: {
      readonly headOnly?: boolean;
      readonly _beforeOpenForTest?: (realPath: string) => void;
    }
  ): FileViewOpenResult => {
    const target = resolveValidatedViewTarget(entry, subPath);
    if (!target.ok) return target;

    const maxBytes = maxBytesForPreviewMime(target.mimeType);
    const opened = openValidatedRegularFd(
      target.realPath,
      maxBytes,
      (candidate) =>
        verifySafePathInAllowedRoot(
          candidate,
          entry.baseDir,
          target.isPrimary ? entry.realPath : null
        ),
      openOpts?._beforeOpenForTest ?? beforeOpenHook
    );
    if (!opened.ok) return opened;

    if (openOpts?.headOnly) {
      try {
        fs.closeSync(opened.fd);
      } catch {
        // ignore close error
      }
      return {
        ok: true,
        mode: "head",
        realPath: target.realPath,
        mimeType: target.mimeType,
        sizeBytes: opened.sizeBytes,
        dev: opened.dev,
        ino: opened.ino,
        mtimeMs: opened.mtimeMs,
        isHtml: target.isHtml,
        isSvg: target.isSvg,
        isMedia: target.isMedia,
      };
    }

    if (target.isMedia) {
      return {
        ok: true,
        mode: "stream",
        fd: opened.fd,
        realPath: target.realPath,
        mimeType: target.mimeType,
        sizeBytes: opened.sizeBytes,
        dev: opened.dev,
        ino: opened.ino,
        mtimeMs: opened.mtimeMs,
        isHtml: false,
        isSvg: false,
        isMedia: true,
      };
    }

    const { fd, sizeBytes } = opened;
    try {
      const buf = Buffer.allocUnsafe(sizeBytes);
      let offset = 0;
      while (offset < sizeBytes) {
        const n = fs.readSync(fd, buf, offset, sizeBytes - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      return {
        ok: true,
        mode: "buffered",
        realPath: target.realPath,
        mimeType: target.mimeType,
        sizeBytes: offset,
        dev: opened.dev,
        ino: opened.ino,
        mtimeMs: opened.mtimeMs,
        bytes: buf.subarray(0, offset),
        isHtml: target.isHtml,
        isSvg: target.isSvg,
        isMedia: false,
      };
    } catch {
      return { ok: false, status: 403, error: "Failed to read file." };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  };

  const resolveViewAsset = (
    entry: FilePreviewTokenEntry,
    subPath: string | null
  ): FileViewAssetResult => {
    const target = resolveValidatedViewTarget(entry, subPath);
    if (!target.ok) return target;

    const readRes = readRegularFileBounded(
      target.realPath,
      FILE_PREVIEW_STREAM_MAX_BYTES,
      (candidate) =>
        verifySafePathInAllowedRoot(
          candidate,
          entry.baseDir,
          target.isPrimary ? entry.realPath : null
        ),
      beforeOpenHook
    );
    if (!readRes.ok) {
      return readRes;
    }

    return {
      ok: true,
      realPath: target.realPath,
      mimeType: target.mimeType,
      sizeBytes: readRes.sizeBytes,
      bytes: readRes.bytes,
      isHtml: target.isHtml,
      isSvg: target.isSvg,
    };
  };

  return {
    resolveFile,
    lookupToken,
    resolveViewAsset,
    openViewAsset,
    revokeForDevice(deviceId: string) {
      for (const [token, entry] of Array.from(registry.entries())) {
        if (entry.deviceId === deviceId) {
          registry.delete(token);
        }
      }
    },
    size() {
      pruneExpired(clock());
      return registry.size;
    },
  };
}
