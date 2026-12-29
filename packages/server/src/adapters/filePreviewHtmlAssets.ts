/**
 * Which files next to an HTML page its preview may load (S9): the paths the page names, and static
 * assets directly inside the folders it names. Pure text and path rules; the caller still applies
 * every root, denylist, symlink and size check to the file itself.
 */
import path from "node:path";

// `data-src` matches too: `\b` sits between "-" and "src".
const HTML_ATTR_REF_RE = /\b(?:src|href|poster)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi;
// `data-srcset` matches through `srcset`, as above.
const HTML_SRCSET_RE = /\b(?:imagesrcset|srcset)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi;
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
 * Yields the URL of each candidate in a `srcset` value, split the way browsers split it (WHATWG HTML,
 * "parse a srcset attribute"): a URL runs to the next whitespace, so commas inside it (`data:` URIs)
 * stay in it, and only trailing commas, or a comma after its descriptors, end the candidate.
 */
function* srcsetCandidateUrls(value: string): Generator<string> {
  const isSpace = (ch: string) => ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";
  let i = 0;
  while (i < value.length) {
    while (i < value.length && (isSpace(value[i]!) || value[i] === ",")) i++;
    const start = i;
    while (i < value.length && !isSpace(value[i]!)) i++;
    let end = i;
    while (end > start && value[end - 1] === ",") end--;
    if (end > start) yield value.slice(start, end);
    if (end < i) continue; // trailing comma: this candidate has no descriptors
    for (let inParens = false; i < value.length && (inParens || value[i] !== ","); i++) {
      if (value[i] === "(") inParens = true;
      else if (value[i] === ")") inParens = false;
    }
  }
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
  // Last, so a page with hundreds of candidates cannot push its other references past the cap.
  for (const m of htmlText.matchAll(HTML_SRCSET_RE)) {
    for (const url of srcsetCandidateUrls(m[1] ?? m[2] ?? m[3] ?? "")) {
      if (refs.size >= MAX_HTML_ASSET_REFS) return refs;
      addMatch(url);
    }
  }
  return refs;
}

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

/** The content type an HTML preview serves `filePath` with, or null when the type is never served. */
export function htmlAssetMimeType(filePath: string): string | null {
  return HTML_ASSET_MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? null;
}

/** Images, fonts, audio, video, CSS and JavaScript: what a page loads to draw itself, never a document or data. */
function isStaticAsset(filePath: string): boolean {
  return /^(?:image\/|font\/|audio\/|video\/|text\/css\b|application\/javascript\b)/.test(htmlAssetMimeType(filePath) ?? "");
}

/**
 * The folders a page draws static assets from: the folder of each static asset it names, and any folder
 * named on its own (`img.src = "assets/" + name`). A link to a document does not open its folder.
 */
export function referencedHtmlAssetDirs(refs: ReadonlySet<string>): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const ref of refs) {
    if (ref.endsWith("/")) dirs.add(ref.slice(0, -1));
    else if (ref.includes("/") && isStaticAsset(ref)) dirs.add(path.posix.dirname(ref));
  }
  return dirs;
}

/** True for a static asset directly inside one of `dirs`; its subfolders and siblings stay closed. */
export function isStaticAssetInReferencedDir(relPath: string, dirs: ReadonlySet<string> | undefined): boolean {
  return Boolean(dirs?.has(path.posix.dirname(relPath))) && isStaticAsset(relPath);
}
