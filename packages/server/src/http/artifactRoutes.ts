import { Effect } from "effect";
import type { Context, Hono } from "hono";
import type { DeskSnapshot } from "@desk-v2/schema";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import {
  redactArtifactForRemote,
  REMOTE_REDACTED_ARTIFACT_ERROR,
  REMOTE_REDACTED_ARTIFACT_TITLE,
} from "../remotePrivacy.js";
import type { PortKind } from "../security/guard.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";
import {
  computeEntityTag,
  ifNoneMatchMatches,
  sanitizeHeaderToken,
  wantsBinaryArtifactPayload,
} from "./httpCache.js";

const IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;

export function registerArtifactRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly herdr: HerdrAdapterApi;
    readonly localUnlock: LocalUnlockController;
    readonly getSnapshot: () => DeskSnapshot;
  }
): void {
  const { portKind, herdr, localUnlock, getSnapshot } = ctx;

  const handleArtifactRead = async (c: Context) => {
    const id = c.req.param("id") ?? "";
    const snapshot = getSnapshot();
    let artOwner: {
      space: DeskSnapshot["spaces"][number];
      artifact: DeskSnapshot["spaces"][number]["artifacts"][number];
    } | null = null;
    for (const s of snapshot.spaces) {
      const match = s.artifacts.find((a) => a.id === id);
      if (match) {
        artOwner = { space: s, artifact: match };
        break;
      }
    }
    const artIsLocal =
      !artOwner ||
      artOwner.space.local ||
      artOwner.space.panes.some((p) => p.local) ||
      artOwner.artifact.local;
    const localUnlocked = localUnlock.isRequestLocalUnlocked(c);
    if (portKind === "remote" && artIsLocal) {
      c.header("Cache-Control", "no-store");
    }
    if (portKind === "remote" && artIsLocal && !localUnlocked) {
      return c.json(
        {
          ok: false,
          id,
          kind: artOwner?.artifact.kind ?? "markdown",
          title: REMOTE_REDACTED_ARTIFACT_TITLE,
          local: true,
          error: REMOTE_REDACTED_ARTIFACT_ERROR,
        },
        403
      );
    }
    const rawRes = await Effect.runPromise(herdr.readArtifactContent(id));
    if (portKind === "remote" && rawRes.local === true) {
      c.header("Cache-Control", "no-store");
    }
    let effectiveRes = rawRes;
    if (portKind === "remote" && !localUnlocked) {
      const checked = redactArtifactForRemote(rawRes, artIsLocal);
      if (checked.blocked) {
        c.header("Cache-Control", "no-store");
        return c.json(checked.response, 403);
      }
      effectiveRes = checked.response;
    }
    if (!effectiveRes.ok) {
      return c.json(effectiveRes, 404);
    }

    const isRemotePrivateUnlocked =
      portKind === "remote" && (artIsLocal || effectiveRes.local === true) && localUnlocked;
    const wantRaw = wantsBinaryArtifactPayload(
      c.req.header("accept"),
      c.req.header("x-desk-capabilities")
    );

    if (wantRaw) {
      let bodyBytes: Uint8Array<ArrayBuffer> | null = null;
      let contentType = "text/plain; charset=utf-8";
      let payloadFormat: "binary" | "raw" = "raw";

      if (effectiveRes.kind === "image" && typeof effectiveRes.dataUrl === "string") {
        const match = IMAGE_DATA_URL_RE.exec(effectiveRes.dataUrl);
        if (match) {
          contentType = match[1]!.toLowerCase();
          const decoded = Buffer.from(match[2]!, "base64");
          bodyBytes = new Uint8Array(decoded);
          payloadFormat = "binary";
        }
      } else if (typeof effectiveRes.content === "string") {
        // Always serve markdown/html raw artifacts as text/plain + nosniff (never unsandboxed text/html)
        contentType = "text/plain; charset=utf-8";
        bodyBytes = new Uint8Array(Buffer.from(effectiveRes.content, "utf8"));
        payloadFormat = "raw";
      }

      if (bodyBytes !== null) {
        c.header("X-Content-Type-Options", "nosniff");
        c.header("X-Desk-Artifact-Id", sanitizeHeaderToken(effectiveRes.id));
        c.header("X-Desk-Artifact-Kind", effectiveRes.kind);
        c.header("X-Desk-Artifact-Title", encodeURIComponent(effectiveRes.title));
        c.header("X-Desk-Artifact-Local", effectiveRes.local === true ? "true" : "false");
        c.header("X-Desk-Payload-Format", payloadFormat);
        c.header("Vary", "Accept, X-Desk-Capabilities, Accept-Encoding");

        if (isRemotePrivateUnlocked) {
          c.header("Cache-Control", "no-store");
        } else {
          const metaPrefix = Buffer.from(
            `raw:${effectiveRes.kind}:${effectiveRes.title}:${effectiveRes.local === true ? "1" : "0"}:`,
            "utf8"
          );
          const etag = computeEntityTag(Buffer.concat([metaPrefix, bodyBytes]));
          c.header("Cache-Control", "private, no-cache");
          c.header("ETag", etag);
          if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) {
            return c.body(null, 304);
          }
        }
        c.header("Content-Type", contentType);
        return c.body(bodyBytes, 200);
      }
    }

    const jsonBody = JSON.stringify(effectiveRes);
    c.header("Vary", "Accept, X-Desk-Capabilities, Accept-Encoding");
    if (isRemotePrivateUnlocked) {
      c.header("Cache-Control", "no-store");
    } else {
      const etag = computeEntityTag(jsonBody);
      c.header("Cache-Control", "private, no-cache");
      c.header("ETag", etag);
      if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) {
        return c.body(null, 304);
      }
    }
    c.header("Content-Type", "application/json; charset=UTF-8");
    return c.body(jsonBody, 200);
  };

  app.get("/api/artifacts/:id/content", handleArtifactRead);
  app.get("/api/artifacts/:id", handleArtifactRead);
}
