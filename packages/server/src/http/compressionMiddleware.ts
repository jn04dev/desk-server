import { promisify } from "node:util";
import zlib from "node:zlib";
import type { MiddlewareHandler } from "hono";

const gzipAsync = promisify(zlib.gzip);
const deflateAsync = promisify(zlib.deflate);

export const DEFAULT_COMPRESSION_THRESHOLD_BYTES = 1024;
export const DEFAULT_COMPRESSION_LEVEL = 6;
export const DEFAULT_COMPRESSION_MEM_LEVEL = 7;
export const DEFAULT_MAX_COMPRESS_BODY_BYTES = 16 * 1024 * 1024;

export type SupportedContentEncoding = "gzip" | "deflate";

export interface CompressionMiddlewareOptions {
  readonly thresholdBytes?: number;
  readonly level?: number;
  readonly memLevel?: number;
  readonly maxBodyBytes?: number;
}

const QUALITY_RE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

const NON_COMPRESSIBLE_APPLICATION_TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-gzip",
  "application/zstd",
  "application/br",
  "application/brotli",
  "application/octet-stream",
  "application/x-bzip2",
  "application/x-xz",
  "application/x-7z-compressed",
]);

/**
 * Negotiates gzip or deflate from an HTTP Accept-Encoding header per RFC 9110 §12.5.3.
 * Respects q=0 exclusions and prefers gzip over deflate when both share the highest weight.
 */
export function negotiateContentEncoding(
  acceptEncoding: string | null | undefined
): SupportedContentEncoding | null {
  if (!acceptEncoding || !acceptEncoding.trim()) return null;

  let gzipQ: number | undefined;
  let deflateQ: number | undefined;
  let wildcardQ: number | undefined;

  for (const rawPart of acceptEncoding.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const segments = part.split(";").map((s) => s.trim());
    const coding = segments[0]?.toLowerCase() ?? "";
    if (!coding) continue;

    let q = 1;
    let valid = true;
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i]!;
      const eq = seg.indexOf("=");
      if (eq < 0) continue;
      const key = seg.slice(0, eq).trim().toLowerCase();
      const val = seg.slice(eq + 1).trim();
      if (key === "q") {
        if (!QUALITY_RE.test(val)) {
          valid = false;
          break;
        }
        q = Number(val);
      }
    }
    if (!valid || !Number.isFinite(q) || q < 0 || q > 1) continue;

    if (coding === "gzip" || coding === "x-gzip") {
      gzipQ = gzipQ === undefined ? q : Math.max(gzipQ, q);
    } else if (coding === "deflate") {
      deflateQ = deflateQ === undefined ? q : Math.max(deflateQ, q);
    } else if (coding === "*") {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
    }
  }

  const effectiveGzip = gzipQ !== undefined ? gzipQ : (wildcardQ ?? 0);
  const effectiveDeflate = deflateQ !== undefined ? deflateQ : (wildcardQ ?? 0);

  if (effectiveGzip <= 0 && effectiveDeflate <= 0) return null;
  return effectiveGzip >= effectiveDeflate ? "gzip" : "deflate";
}

/**
 * Returns true only for text/structured MIME types that benefit from HTTP compression.
 * Excludes SSE (text/event-stream), already-compressed archives, binary streams, and media.
 */
export function isCompressibleContentType(contentTypeHeader: string | null | undefined): boolean {
  if (!contentTypeHeader) return false;
  const mime = contentTypeHeader.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime) return false;
  if (mime === "text/event-stream") return false;
  if (mime === "image/svg+xml") return true;
  if (
    mime.startsWith("image/") ||
    mime.startsWith("audio/") ||
    mime.startsWith("video/") ||
    mime.startsWith("font/")
  ) {
    return false;
  }
  if (NON_COMPRESSIBLE_APPLICATION_TYPES.has(mime)) {
    return false;
  }
  if (mime.startsWith("text/")) return true;
  if (
    mime === "application/json" ||
    mime.endsWith("+json") ||
    mime === "application/javascript" ||
    mime === "application/ecmascript" ||
    mime === "application/xml" ||
    mime.endsWith("+xml") ||
    mime === "application/x-www-form-urlencoded"
  ) {
    return true;
  }
  return false;
}

export function hasNoTransformDirective(cacheControlHeader: string | null | undefined): boolean {
  if (!cacheControlHeader) return false;
  return cacheControlHeader
    .split(",")
    .some((directive) => directive.trim().toLowerCase() === "no-transform");
}

export function mergeVaryAcceptEncoding(headers: Headers): void {
  const existing = headers.get("vary");
  if (!existing || !existing.trim()) {
    headers.set("Vary", "Accept-Encoding");
    return;
  }
  const tokens = existing
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.some((t) => t === "*" || t.toLowerCase() === "accept-encoding")) {
    return;
  }
  headers.set("Vary", [...tokens, "Accept-Encoding"].join(", "));
}

/**
 * Weakens a strong ETag per RFC 9110 §8.8.3.3 when applying a content-coding.
 */
export function weakenStrongEtag(headers: Headers): void {
  const etag = headers.get("etag");
  if (!etag) return;
  const trimmed = etag.trim();
  if (!trimmed || trimmed.startsWith("W/")) return;
  headers.set("ETag", `W/${trimmed}`);
}

/**
 * Hono middleware providing bounded, RFC 9110-compliant gzip/deflate HTTP compression.
 */
export function createCompressionMiddleware(
  opts: CompressionMiddlewareOptions = {}
): MiddlewareHandler {
  const thresholdBytes = Math.max(0, opts.thresholdBytes ?? DEFAULT_COMPRESSION_THRESHOLD_BYTES);
  const level = opts.level ?? DEFAULT_COMPRESSION_LEVEL;
  const memLevel = opts.memLevel ?? DEFAULT_COMPRESSION_MEM_LEVEL;
  const maxBodyBytes = Math.max(thresholdBytes, opts.maxBodyBytes ?? DEFAULT_MAX_COMPRESS_BODY_BYTES);

  return async (c, next) => {
    await next();

    const res = c.res;
    if (!res) return;

    // 1. Skip responses that cannot carry a compressed body or are partial ranges.
    if (
      res.status < 200 ||
      res.status === 204 ||
      res.status === 205 ||
      res.status === 206 ||
      res.status === 304 ||
      res.headers.has("content-range")
    ) {
      return;
    }

    // 2. Skip if already content-encoded or explicitly marked no-transform.
    if (res.headers.get("content-encoding") || hasNoTransformDirective(res.headers.get("cache-control"))) {
      return;
    }

    // 3. Skip non-compressible / binary / streaming types BEFORE reading the body.
    if (!isCompressibleContentType(res.headers.get("content-type"))) {
      return;
    }

    const applyVaryOnly = () => {
      try {
        mergeVaryAcceptEncoding(res.headers);
      } catch {
        const headers = new Headers(res.headers);
        c.res = new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
        mergeVaryAcceptEncoding(c.res.headers);
      }
    };

    // 4. Skip HEAD or bodiless responses while preserving Vary: Accept-Encoding.
    if (c.req.method === "HEAD" || !res.body) {
      applyVaryOnly();
      return;
    }

    // 5. Negotiate encoding before touching the response body stream.
    const encoding = negotiateContentEncoding(c.req.header("accept-encoding"));
    if (!encoding) {
      applyVaryOnly();
      return;
    }

    // 6. Fast-path Content-Length bounds check before buffering.
    const rawContentLength = res.headers.get("content-length");
    if (rawContentLength !== null) {
      const parsedLen = Number(rawContentLength);
      if (Number.isFinite(parsedLen) && (parsedLen < thresholdBytes || parsedLen > maxBodyBytes)) {
        applyVaryOnly();
        return;
      }
    }

    // 7. Read response bytes and verify size threshold.
    const arrayBuf = await res.arrayBuffer();
    const rawBuf = Buffer.from(arrayBuf);
    const headers = new Headers(res.headers);

    if (rawBuf.byteLength < thresholdBytes || rawBuf.byteLength > maxBodyBytes) {
      c.res = new Response(new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength), {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
      mergeVaryAcceptEncoding(c.res.headers);
      return;
    }

    // 8. Compress asynchronously via Node's zlib threadpool with bounded memory.
    const zlibOpts: zlib.ZlibOptions = { level, memLevel };
    const compressed =
      encoding === "gzip" ? await gzipAsync(rawBuf, zlibOpts) : await deflateAsync(rawBuf, zlibOpts);

    if (compressed.byteLength >= rawBuf.byteLength) {
      c.res = new Response(new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength), {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
      mergeVaryAcceptEncoding(c.res.headers);
      return;
    }

    // Note: Hono's `c.res` setter copies headers from the prior Response onto the new Response.
    // Re-apply transformed headers on `c.res.headers` afterward so Content-Length, Vary,
    // Content-Encoding, and weakened ETag are never overwritten by original route headers.
    c.res = new Response(
      new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
      {
        status: res.status,
        statusText: res.statusText,
        headers,
      }
    );
    mergeVaryAcceptEncoding(c.res.headers);
    c.res.headers.set("Content-Encoding", encoding);
    c.res.headers.set("Content-Length", String(compressed.byteLength));
    weakenStrongEtag(c.res.headers);
  };
}
