import zlib from "node:zlib";
import type { MiddlewareHandler } from "hono";

export const DEFAULT_COMPRESSION_THRESHOLD_BYTES = 1024;
export const DEFAULT_COMPRESSION_LEVEL = 6;
export const DEFAULT_COMPRESSION_MEM_LEVEL = 7;

export type SupportedContentEncoding = "gzip" | "deflate";

export interface CompressionMiddlewareOptions {
  readonly thresholdBytes?: number;
  readonly level?: number;
  readonly memLevel?: number;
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

function waitForZlibDrain(zlibStream: zlib.Gzip | zlib.Deflate): Promise<void> {
  return new Promise<void>((resolve) => {
    const onDone = () => {
      zlibStream.off("drain", onDone);
      zlibStream.off("close", onDone);
      zlibStream.off("error", onDone);
      resolve();
    };
    zlibStream.once("drain", onDone);
    zlibStream.once("close", onDone);
    zlibStream.once("error", onDone);
  });
}

/**
 * Streams initial probed chunks followed by all remaining upstream chunks through
 * a Node zlib Transform stream with O(1) memory, incremental Z_SYNC_FLUSH delivery,
 * downstream backpressure handling, and full cleanup on cancel/error.
 */
function createCompressedWebStream(
  initialChunks: ReadonlyArray<Uint8Array>,
  initialSourceDone: boolean,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  zlibStream: zlib.Gzip | zlib.Deflate
): ReadableStream<Uint8Array> {
  let closed = false;
  let pumping = false;
  let sourceDone = initialSourceDone;
  let initialIndex = 0;

  const cleanup = (cancelSource: boolean) => {
    if (closed) return;
    closed = true;
    zlibStream.removeAllListeners();
    if (!zlibStream.destroyed) {
      zlibStream.destroy();
    }
    if (cancelSource) {
      void reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        zlibStream.on("data", (chunk: Buffer) => {
          if (closed) return;
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          if ((controller.desiredSize ?? 1) <= 0) {
            zlibStream.pause();
          }
        });
        zlibStream.on("end", () => {
          if (closed) return;
          closed = true;
          try {
            reader.releaseLock();
          } catch {
            // already released
          }
          controller.close();
        });
        zlibStream.on("error", (err) => {
          if (closed) return;
          cleanup(true);
          controller.error(err);
        });
      },

      async pull(controller) {
        if (closed) return;
        if (zlibStream.isPaused()) {
          zlibStream.resume();
        }
        if (pumping) return;
        pumping = true;
        try {
          while (!closed && (controller.desiredSize ?? 1) > 0) {
            if (initialIndex < initialChunks.length) {
              const chunk = initialChunks[initialIndex++]!;
              if (!zlibStream.write(chunk)) {
                await waitForZlibDrain(zlibStream);
              }
              continue;
            }

            if (sourceDone) {
              if (!zlibStream.writableEnded) {
                zlibStream.end();
              }
              return;
            }

            const { done, value } = await reader.read();
            if (closed) return;
            if (done) {
              sourceDone = true;
              if (!zlibStream.writableEnded) {
                zlibStream.end();
              }
              return;
            }
            if (value && value.byteLength > 0) {
              if (!zlibStream.write(value)) {
                await waitForZlibDrain(zlibStream);
              }
            }
          }
        } catch (err) {
          if (!closed) {
            cleanup(true);
            controller.error(err);
          }
        } finally {
          pumping = false;
        }
      },

      cancel() {
        cleanup(true);
      },
    },
    { highWaterMark: 2 }
  );
}

/**
 * Hono middleware providing O(1)-memory streaming RFC 9110 gzip/deflate HTTP compression.
 */
export function createCompressionMiddleware(
  opts: CompressionMiddlewareOptions = {}
): MiddlewareHandler {
  const thresholdBytes = Math.max(0, opts.thresholdBytes ?? DEFAULT_COMPRESSION_THRESHOLD_BYTES);
  const level = opts.level ?? DEFAULT_COMPRESSION_LEVEL;
  const memLevel = opts.memLevel ?? DEFAULT_COMPRESSION_MEM_LEVEL;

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

    // 6. Fast-path Content-Length check before touching the body stream.
    const rawContentLength = res.headers.get("content-length");
    if (rawContentLength !== null) {
      const parsedLen = Number(rawContentLength);
      if (Number.isFinite(parsedLen) && parsedLen < thresholdBytes) {
        applyVaryOnly();
        return;
      }
    }

    // 7. Probe only up to thresholdBytes (never buffer full responses in heap).
    const reader = res.body.getReader();
    const initialChunks: Uint8Array[] = [];
    let initialBytes = 0;
    let sourceDone = false;
    try {
      while (initialBytes < thresholdBytes) {
        const { done, value } = await reader.read();
        if (done) {
          sourceDone = true;
          break;
        }
        if (value && value.byteLength > 0) {
          initialChunks.push(value);
          initialBytes += value.byteLength;
        }
      }
    } catch (err) {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
      throw err;
    }

    const headers = new Headers(res.headers);

    // Stream completed below thresholdBytes -> return tiny buffered body uncompressed.
    if (sourceDone && initialBytes < thresholdBytes) {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
      const smallBuf = initialBytes === 0 ? new Uint8Array(0) : Buffer.concat(initialChunks, initialBytes);
      c.res = new Response(
        new Uint8Array(smallBuf.buffer, smallBuf.byteOffset, smallBuf.byteLength),
        {
          status: res.status,
          statusText: res.statusText,
          headers,
        }
      );
      mergeVaryAcceptEncoding(c.res.headers);
      return;
    }

    // 8. Stream initial probed chunks + remaining upstream chunks through zlib in O(1) memory.
    const zlibOpts: zlib.ZlibOptions = {
      level,
      memLevel,
      flush: zlib.constants.Z_SYNC_FLUSH,
    };
    const zlibStream = encoding === "gzip" ? zlib.createGzip(zlibOpts) : zlib.createDeflate(zlibOpts);
    const compressedStream = createCompressedWebStream(initialChunks, sourceDone, reader, zlibStream);

    // Note: Hono's `c.res` setter copies headers from the prior Response onto the new Response.
    // Re-apply transformed headers on `c.res.headers` afterward so stale uncompressed
    // Content-Length is deleted (chunked transfer), Vary is merged, and strong ETag is weakened.
    c.res = new Response(compressedStream, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
    mergeVaryAcceptEncoding(c.res.headers);
    c.res.headers.set("Content-Encoding", encoding);
    c.res.headers.delete("Content-Length");
    weakenStrongEtag(c.res.headers);
  };
}
