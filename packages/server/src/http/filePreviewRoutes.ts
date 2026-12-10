import fs from "node:fs";
import { Readable } from "node:stream";
import { Schema } from "effect";
import type { Context, Hono } from "hono";
import { FileResolveRequest } from "@desk-v2/schema";
import type { FilePreviewServiceApi } from "../adapters/filePreview.js";
import { timingSafeEqualHex, type PortKind } from "../security/guard.js";
import type { EventStoreApi } from "../store/sqlite.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

const REMOTE_LOCKED_ERROR = "Unlock private local access to view Mac Mini files remotely.";
const SAFE_HOST_RE = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/;
const STREAM_HIGH_WATER_MARK = 64 * 1024;
export const MAX_CONCURRENT_MEDIA_STREAMS = 32;

const SVG_PREVIEW_CSP =
  "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'";

const PDF_PREVIEW_CSP = "default-src 'none'; frame-ancestors 'self'";

const MEDIA_PREVIEW_CSP = "default-src 'none'; media-src 'self'; frame-ancestors 'self'";

const BYTES_RANGE_UNIT_RE = /^bytes=/i;
const RANGE_START_END_RE = /^(\d+)-(\d+)$/;
const RANGE_OPEN_END_RE = /^(\d+)-$/;
const RANGE_SUFFIX_RE = /^-(\d+)$/;
const HTTP_DATE_ALPHA_RE = /[A-Za-z]{3}/;

export function buildStrongFileEtag(stat: {
  readonly dev: number;
  readonly ino: number;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}): string {
  return `"${stat.dev.toString(16)}-${stat.ino.toString(16)}-${stat.sizeBytes.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

/**
 * Evaluate RFC 9110 §13.1.5 `If-Range` against the current strong `ETag` and `mtimeMs`.
 *
 * - Missing/empty `If-Range` -> `true` (apply `Range` normally).
 * - Weak entity-tag (`W/...`) -> `false` (weak ETags MUST NOT match `If-Range`).
 * - Quoted strong entity-tag (`"..."`) -> strict byte-for-byte match against `currentEtag`.
 * - HTTP-date -> exact match at 1-second HTTP-date resolution against `Math.floor(mtimeMs / 1000)`.
 */
export function matchesIfRange(
  rawIfRange: string | undefined | null,
  currentEtag: string,
  mtimeMs: number
): boolean {
  if (!rawIfRange) return true;
  const trimmed = rawIfRange.trim();
  if (!trimmed) return true;

  if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
    return false;
  }
  if (trimmed.startsWith('"')) {
    return trimmed === currentEtag;
  }
  if (!HTTP_DATE_ALPHA_RE.test(trimmed)) {
    return false;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    return false;
  }
  return Math.floor(parsedMs / 1000) === Math.floor(mtimeMs / 1000);
}

export type ByteRangeParseResult =
  | { readonly kind: "none" }
  | { readonly kind: "ignore" }
  | { readonly kind: "unsatisfiable" }
  | { readonly kind: "range"; readonly start: number; readonly end: number };

/**
 * Parse an HTTP `Range` request header per RFC 9110 §14 for a resource of `totalSize` bytes.
 *
 * - Missing/empty header -> `{ kind: "none" }` (serve full 200 OK).
 * - Non-`bytes=` unit or multi-range (`bytes=0-10, 20-30`) -> `{ kind: "ignore" }` (serve full 200 OK per RFC 9110 §14.2).
 * - Valid single byte-range (`start-end`, `start-`, `-suffixLength`) -> `{ kind: "range", start, end }` with `end` clamped to `totalSize - 1`.
 * - Malformed `bytes=` syntax, 0-byte file, `start >= totalSize`, `start > end`, or `bytes=-0` -> `{ kind: "unsatisfiable" }` (serve 416 with `Content-Range: bytes *\/<totalSize>`).
 */
export function parseByteRangeHeader(
  rawHeader: string | undefined | null,
  totalSize: number
): ByteRangeParseResult {
  if (!rawHeader) return { kind: "none" };
  const trimmed = rawHeader.trim();
  if (!trimmed) return { kind: "none" };

  if (!BYTES_RANGE_UNIT_RE.test(trimmed)) {
    return { kind: "ignore" };
  }

  const rangeSet = trimmed.slice("bytes=".length).trim();
  if (!rangeSet) {
    return { kind: "unsatisfiable" };
  }
  if (rangeSet.includes(",")) {
    return { kind: "ignore" };
  }
  if (rangeSet.length > 128) {
    return { kind: "unsatisfiable" };
  }

  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    return { kind: "unsatisfiable" };
  }

  const startEnd = RANGE_START_END_RE.exec(rangeSet);
  if (startEnd) {
    const start = Number(startEnd[1]);
    const rawEnd = Number(startEnd[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(rawEnd) || start > rawEnd || start >= totalSize) {
      return { kind: "unsatisfiable" };
    }
    return { kind: "range", start, end: Math.min(rawEnd, totalSize - 1) };
  }

  const openEnd = RANGE_OPEN_END_RE.exec(rangeSet);
  if (openEnd) {
    const start = Number(openEnd[1]);
    if (!Number.isSafeInteger(start) || start >= totalSize) {
      return { kind: "unsatisfiable" };
    }
    return { kind: "range", start, end: totalSize - 1 };
  }

  const suffix = RANGE_SUFFIX_RE.exec(rangeSet);
  if (suffix) {
    const suffixLength = Number(suffix[1]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = suffixLength >= totalSize ? 0 : totalSize - suffixLength;
    return { kind: "range", start, end: totalSize - 1 };
  }

  return { kind: "unsatisfiable" };
}

function closeFdQuietly(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // ignore close error on abort/teardown
  }
}

/**
 * Convert an already-opened, validated regular-file `fd` into a Web `ReadableStream<Uint8Array>`
 * spanning `[start, end]` inclusive via `fs.createReadStream` + `Readable.toWeb`, ensuring the
 * underlying stream and file descriptor are destroyed/closed immediately on client cancel or abort
 * with zero leaked descriptors and zero unhandled `'error'` events (JND-41).
 */
export function createSafeRangeWebStream(
  fd: number,
  start: number,
  end: number,
  signal?: AbortSignal,
  onClosed?: () => void
): ReadableStream<Uint8Array> {
  let closedNotified = false;
  const notifyClosed = () => {
    if (closedNotified) return;
    closedNotified = true;
    onClosed?.();
  };

  if (signal?.aborted) {
    closeFdQuietly(fd);
    notifyClosed();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  }

  let readStream: fs.ReadStream;
  try {
    readStream = fs.createReadStream("", {
      fd,
      start,
      end,
      autoClose: true,
      emitClose: true,
      highWaterMark: STREAM_HIGH_WATER_MARK,
    });
  } catch (err) {
    closeFdQuietly(fd);
    notifyClosed();
    throw err;
  }

  // Prevent unhandled 'error' events from crashing the process during rapid seek/abort teardown.
  readStream.on("error", () => {});

  const cleanup = () => {
    signal?.removeEventListener("abort", onAbort);
    notifyClosed();
  };

  const onAbort = () => {
    cleanup();
    if (!readStream.destroyed) {
      readStream.destroy();
    }
  };

  readStream.once("close", cleanup);

  const webStream = Readable.toWeb(readStream) as unknown as ReadableStream<Uint8Array>;

  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  return webStream;
}

/**
 * Opaque-origin sandbox CSP for HTML previews (no allow-same-origin) so untrusted HTML
 * cannot access window.parent, Desk cookies, or Desk API endpoints, while still loading
 * relative images/styles/scripts strictly scoped to this preview token's URL prefix.
 */
function buildHtmlPreviewCsp(origin: string | null, token: string): string {
  const tokenPrefix = origin ? `${origin}/api/files/view/${token}/` : "";
  const imgSrc = tokenPrefix ? `${tokenPrefix} data: blob:` : "data: blob:";
  const styleSrc = tokenPrefix ? `${tokenPrefix} 'unsafe-inline'` : "'unsafe-inline'";
  const scriptSrc = tokenPrefix ? `${tokenPrefix} 'unsafe-inline'` : "'unsafe-inline'";
  const fontSrc = tokenPrefix ? `${tokenPrefix} data:` : "data:";
  const mediaSrc = tokenPrefix ? `${tokenPrefix} data: blob:` : "data: blob:";
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `img-src ${imgSrc}`,
    `style-src ${styleSrc}`,
    `script-src ${scriptSrc}`,
    `font-src ${fontSrc}`,
    `media-src ${mediaSrc}`,
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

function resolveRequestOriginForCsp(c: Context, portKind: PortKind): string | null {
  const rawHost = (c.req.header("host") ?? "").trim();
  if (!rawHost || !SAFE_HOST_RE.test(rawHost)) return null;
  const isHttps = portKind === "remote" && Boolean(c.get("authIsHttps" as never));
  return `${isHttps ? "https" : "http"}://${rawHost}`;
}

function extractRelativeSubPath(
  reqUrl: string,
  token: string
):
  | { readonly ok: true; readonly subPath: string | null }
  | { readonly ok: false; readonly status: 400 | 403; readonly error: string } {
  let rawPathname: string;
  try {
    rawPathname = new URL(reqUrl, "http://127.0.0.1").pathname;
  } catch {
    return { ok: false, status: 400, error: "Invalid preview URL." };
  }
  const prefix = `/api/files/view/${token}`;
  if (!rawPathname.startsWith(prefix)) {
    return { ok: false, status: 400, error: "Invalid preview path." };
  }
  const rest = rawPathname.slice(prefix.length);
  if (!rest || rest === "/") {
    return { ok: true, subPath: null };
  }
  if (!rest.startsWith("/")) {
    return { ok: false, status: 400, error: "Invalid preview path." };
  }
  const rawSegments = rest.slice(1).split("/");
  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    if (!rawSeg) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return { ok: false, status: 400, error: "Malformed URL encoding in asset path." };
    }
    if (decoded.includes("/") || decoded.includes("\\") || decoded === "." || decoded === "..") {
      return { ok: false, status: 403, error: "Path traversal is not allowed." };
    }
    decodedSegments.push(decoded);
  }
  return { ok: true, subPath: decodedSegments.length > 0 ? decodedSegments.join("/") : null };
}

export function registerFilePreviewRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly store: EventStoreApi;
    readonly filePreview: FilePreviewServiceApi;
    readonly localUnlock: LocalUnlockController;
    readonly maxConcurrentMediaStreams?: number;
    readonly isDeviceCredentialActive?: (
      deviceId: string,
      source: "sqlite" | "legacy_v1",
      expectedTokenHash?: string | null
    ) => boolean;
  }
): void {
  const { portKind, store, filePreview, localUnlock, isDeviceCredentialActive } = ctx;
  const maxConcurrentMediaStreams = Math.max(
    1,
    ctx.maxConcurrentMediaStreams ?? MAX_CONCURRENT_MEDIA_STREAMS
  );
  let activeMediaStreams = 0;

  const isRemoteDeviceAndUnlockActive = (
    unlockHash: string | null,
    deviceId: string | null,
    deviceSource: "sqlite" | "legacy_v1" | null = null,
    deviceTokenHash: string | null = null
  ): boolean => {
    const stillUnlocked = localUnlock.isUnlockHashActive(unlockHash, deviceId);
    if (!stillUnlocked || !deviceId) return false;
    const credSource: "sqlite" | "legacy_v1" = deviceSource ?? "sqlite";
    if (isDeviceCredentialActive) {
      return isDeviceCredentialActive(deviceId, credSource, deviceTokenHash);
    }
    const nowMs = Date.now();
    try {
      return store
        .listDevices()
        .some(
          (d) =>
            d.id === deviceId &&
            d.expiresAt > nowMs &&
            (!deviceTokenHash || timingSafeEqualHex(d.keyHash, deviceTokenHash))
        );
    } catch {
      return false;
    }
  };

  app.post("/api/files/resolve", async (c) => {
    c.header("Cache-Control", "private, no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");

    let deviceId: string | null = null;
    let authDeviceSource: "sqlite" | "legacy_v1" | null = null;
    let authDeviceTokenHash: string | null = null;
    let unlockHash: string | null = null;
    if (portKind === "remote") {
      deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
      authDeviceSource = (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? "sqlite";
      authDeviceTokenHash = (c.get("authDeviceTokenHash" as never) as string | null) ?? null;
      unlockHash = localUnlock.getRequestUnlockHash(c);
      if (!deviceId || !unlockHash) {
        return c.json({ ok: false, locked: true, error: REMOTE_LOCKED_ERROR }, 403);
      }
    }

    const rawBody = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(FileResolveRequest)(rawBody);
    if (decoded._tag === "Left") {
      return c.json({ ok: false, error: "Valid JSON body with string 'path' is required." }, 400);
    }

    // F-C1 + Astra R5 HIGH #4: Synchronously re-verify BOTH active unlock hash AND exact active
    // device credential source + token hash after awaiting body, immediately before resolveFile().
    if (
      portKind === "remote" &&
      !isRemoteDeviceAndUnlockActive(unlockHash, deviceId, authDeviceSource, authDeviceTokenHash)
    ) {
      return c.json({ ok: false, locked: true, error: REMOTE_LOCKED_ERROR }, 403);
    }

    const res = filePreview.resolveFile(decoded.right.path, {
      portKind,
      deviceId,
      unlockHash,
      deviceSource: authDeviceSource,
      deviceTokenHash: authDeviceTokenHash,
    });
    return c.json(res.body, res.status);
  });

  const handleView = (c: Context) => {
    const isHead = c.req.method === "HEAD";
    const viewError = (
      body: Record<string, unknown>,
      status: 400 | 403 | 404 | 413 | 503,
      extraHeaders?: Record<string, string>
    ) => {
      const errHeaders: Record<string, string> = {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Type": "application/json; charset=UTF-8",
        ...extraHeaders,
      };
      if (isHead) {
        return c.newResponse(null, status, errHeaders);
      }
      return c.newResponse(JSON.stringify(body), status, errHeaders);
    };

    const token = c.req.param("token") ?? "";
    const entry = filePreview.lookupToken(token);
    if (!entry) {
      return viewError({ ok: false, error: "Preview link expired or not found." }, 404);
    }
    if (entry.portKind !== portKind) {
      return viewError({ ok: false, error: "Preview token is not valid on this port." }, 403);
    }

    if (
      portKind === "remote" &&
      !isRemoteDeviceAndUnlockActive(
        entry.unlockHash,
        entry.deviceId,
        entry.deviceSource ?? null,
        entry.deviceTokenHash ?? null
      )
    ) {
      return viewError({ ok: false, locked: true, error: REMOTE_LOCKED_ERROR }, 403);
    }

    const parsedSub = extractRelativeSubPath(c.req.url, token);
    if (!parsedSub.ok) {
      return viewError({ ok: false, error: parsedSub.error }, parsedSub.status);
    }

    const asset = filePreview.openViewAsset(entry, parsedSub.subPath, { headOnly: isHead });
    if (!asset.ok) {
      return viewError({ ok: false, error: asset.error }, asset.status);
    }

    if (asset.isMedia) {
      let fdToClose: number | null = asset.mode === "stream" ? asset.fd : null;
      const releaseFd = () => {
        if (fdToClose !== null) {
          const fd = fdToClose;
          fdToClose = null;
          closeFdQuietly(fd);
        }
      };

      let slotHeld = false;
      const acquireStreamSlot = (): boolean => {
        if (activeMediaStreams >= maxConcurrentMediaStreams) {
          return false;
        }
        activeMediaStreams += 1;
        slotHeld = true;
        return true;
      };
      const releaseStreamSlot = () => {
        if (slotHeld) {
          slotHeld = false;
          activeMediaStreams = Math.max(0, activeMediaStreams - 1);
        }
      };

      try {
        const etag = buildStrongFileEtag(asset);
        const lastModified = new Date(Math.floor(asset.mtimeMs / 1000) * 1000).toUTCString();
        const mediaBaseHeaders: Record<string, string> = {
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "X-Frame-Options": "SAMEORIGIN",
          "Cache-Control": "private, no-store, no-transform",
          "Content-Security-Policy": MEDIA_PREVIEW_CSP,
          "Accept-Ranges": "bytes",
          ETag: etag,
          "Last-Modified": lastModified,
        };

        // RFC 9110 §14.2: Ignore Range / If-Range on HEAD; always return full 200 OK metadata with empty body.
        if (isHead || asset.mode !== "stream") {
          releaseFd();
          return c.newResponse(null, 200, {
            ...mediaBaseHeaders,
            "Content-Type": asset.mimeType,
            "Content-Length": String(asset.sizeBytes),
          });
        }

        // RFC 9110 §13.1.5: Evaluate If-Range before Range; if it fails to match, ignore Range and serve full 200 OK.
        const ifRangeOk = matchesIfRange(c.req.header("if-range"), etag, asset.mtimeMs);
        const rangeRes: ByteRangeParseResult = ifRangeOk
          ? parseByteRangeHeader(c.req.header("range"), asset.sizeBytes)
          : { kind: "ignore" };

        if (rangeRes.kind === "unsatisfiable") {
          releaseFd();
          return c.newResponse(null, 416, {
            ...mediaBaseHeaders,
            "Content-Range": `bytes */${asset.sizeBytes}`,
            "Content-Length": "0",
          });
        }

        if (rangeRes.kind === "range") {
          if (!acquireStreamSlot()) {
            releaseFd();
            return viewError(
              { ok: false, error: "Too many concurrent media streams." },
              503,
              { "Retry-After": "1" }
            );
          }
          const chunkLength = rangeRes.end - rangeRes.start + 1;
          const headers: Record<string, string> = {
            ...mediaBaseHeaders,
            "Content-Type": asset.mimeType,
            "Content-Range": `bytes ${rangeRes.start}-${rangeRes.end}/${asset.sizeBytes}`,
            "Content-Length": String(chunkLength),
          };
          const fd = asset.fd;
          fdToClose = null;
          const stream = createSafeRangeWebStream(
            fd,
            rangeRes.start,
            rangeRes.end,
            c.req.raw.signal,
            releaseStreamSlot
          );
          return c.newResponse(stream, 206, headers);
        }

        // Full 200 OK media representation (no Range, ignored non-bytes / multi-range, or unmatched If-Range)
        const headers: Record<string, string> = {
          ...mediaBaseHeaders,
          "Content-Type": asset.mimeType,
          "Content-Length": String(asset.sizeBytes),
        };
        if (asset.sizeBytes === 0) {
          releaseFd();
          return c.newResponse(null, 200, headers);
        }
        if (!acquireStreamSlot()) {
          releaseFd();
          return viewError(
            { ok: false, error: "Too many concurrent media streams." },
            503,
            { "Retry-After": "1" }
          );
        }
        const fd = asset.fd;
        fdToClose = null;
        const stream = createSafeRangeWebStream(
          fd,
          0,
          asset.sizeBytes - 1,
          c.req.raw.signal,
          releaseStreamSlot
        );
        return c.newResponse(stream, 200, headers);
      } catch (err) {
        releaseFd();
        releaseStreamSlot();
        throw err;
      }
    }

    const headers: Record<string, string> = {
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Type": asset.mimeType,
      "Content-Length": String(asset.sizeBytes),
    };
    if (asset.isHtml) {
      headers["Content-Security-Policy"] = buildHtmlPreviewCsp(resolveRequestOriginForCsp(c, portKind), token);
    } else if (asset.isSvg) {
      headers["Content-Security-Policy"] = SVG_PREVIEW_CSP;
    } else if (asset.mimeType === "application/pdf") {
      headers["Content-Security-Policy"] = PDF_PREVIEW_CSP;
    }

    if (isHead || asset.mode !== "buffered") {
      return c.newResponse(null, 200, headers);
    }
    return c.newResponse(new Uint8Array(asset.bytes), 200, headers);
  };

  app.on(["GET", "HEAD"], "/api/files/view/:token", handleView);
  app.on(["GET", "HEAD"], "/api/files/view/:token/*", handleView);
}
