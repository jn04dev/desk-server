/**
 * Opens a preview file for reading only when it is a regular file inside its allowed root, reached
 * through no symlink, and within the size limit for its type.
 */
import fs from "node:fs";
import path from "node:path";

export const FILE_PREVIEW_STREAM_MAX_BYTES = 25 * 1024 * 1024; // 25 MiB (non-media)
export const FILE_PREVIEW_MEDIA_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB (video/* and audio/*)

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

export function isWithinRoot(realTarget: string, realRoot: string): boolean {
  if (realTarget === realRoot) return true;
  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  return realTarget.startsWith(prefix);
}

export type VerifiedPathResult =
  | { readonly ok: true; readonly leafStat: fs.Stats }
  | { readonly ok: false; readonly status: 403 | 404; readonly error: string };

/**
 * Walks every path component from a canonical allowed root down to `targetReal` using `lstatSync`,
 * rejecting any symlink component (ancestor directory or leaf), and verifies `realpathSync(targetReal) === targetReal`.
 * Defeats ancestor-directory symlink swap TOCTOU attacks that bypass `O_NOFOLLOW` on the final component.
 */
export function verifyNoSymlinkPathInsideRoot(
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
export function openValidatedRegularFd(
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
