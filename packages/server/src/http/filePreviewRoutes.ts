import { Schema } from "effect";
import type { Context, Hono } from "hono";
import { FileResolveRequest } from "@desk-v2/schema";
import type { FilePreviewServiceApi } from "../adapters/filePreview.js";
import { timingSafeEqualHex, type PortKind } from "../security/guard.js";
import type { EventStoreApi } from "../store/sqlite.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

const REMOTE_LOCKED_ERROR = "Unlock private local access to view Mac Mini files remotely.";
const SAFE_HOST_RE = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/;

const SVG_PREVIEW_CSP =
  "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'";

const PDF_PREVIEW_CSP = "default-src 'none'; frame-ancestors 'self'";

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
    readonly isDeviceCredentialActive?: (
      deviceId: string,
      source: "sqlite" | "legacy_v1",
      expectedTokenHash?: string | null
    ) => boolean;
  }
): void {
  const { portKind, store, filePreview, localUnlock, isDeviceCredentialActive } = ctx;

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
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");

    const token = c.req.param("token") ?? "";
    const entry = filePreview.lookupToken(token);
    if (!entry) {
      return c.json({ ok: false, error: "Preview link expired or not found." }, 404);
    }
    if (entry.portKind !== portKind) {
      return c.json({ ok: false, error: "Preview token is not valid on this port." }, 403);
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
      return c.json({ ok: false, locked: true, error: REMOTE_LOCKED_ERROR }, 403);
    }

    const parsedSub = extractRelativeSubPath(c.req.url, token);
    if (!parsedSub.ok) {
      return c.json({ ok: false, error: parsedSub.error }, parsedSub.status);
    }

    const asset = filePreview.resolveViewAsset(entry, parsedSub.subPath);
    if (!asset.ok) {
      return c.json({ ok: false, error: asset.error }, asset.status);
    }

    c.header("Content-Type", asset.mimeType);
    if (asset.isHtml) {
      c.header("Content-Security-Policy", buildHtmlPreviewCsp(resolveRequestOriginForCsp(c, portKind), token));
    } else if (asset.isSvg) {
      c.header("Content-Security-Policy", SVG_PREVIEW_CSP);
    } else if (asset.mimeType === "application/pdf") {
      c.header("Content-Security-Policy", PDF_PREVIEW_CSP);
    }
    return c.body(new Uint8Array(asset.bytes));
  };

  app.get("/api/files/view/:token", handleView);
  app.get("/api/files/view/:token/*", handleView);
}
