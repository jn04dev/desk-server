import { Schema } from "effect";
import type { Context, Hono } from "hono";
import {
  PromptQueueAddRequest,
  PromptQueueUpdateRequest,
  type DeskSnapshot,
  type Space,
} from "@desk-v2/schema";
import type { PromptQueueServiceApi } from "../adapters/promptQueue.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import type { PortKind } from "../security/guard.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

const QUEUE_ITEM_ID_RE = /^q-[0-9a-f]{8,32}$/;

export function registerQueueRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly queue: PromptQueueServiceApi;
    readonly deskWorkspaceLabel?: string;
    readonly getSnapshot: () => DeskSnapshot;
    readonly localUnlock: LocalUnlockController;
    readonly triggerRefresh: () => void;
    readonly refreshAfterSend: (paneId: string) => void;
  }
): void {
  const { portKind, queue, getSnapshot, localUnlock, triggerRefresh, refreshAfterSend } = ctx;
  const protectedLabel = ctx.deskWorkspaceLabel?.trim().toUpperCase() || "DESK";

  const authorizeSpace = (
    c: Context
  ): { ok: true; space: Space } | { ok: false; status: 403 | 404; error: string } => {
    const key = c.req.param("spaceKey") ?? "";
    const space = getSnapshot().spaces.find((s) => s.spaceKey === key);
    if (!space) {
      return { ok: false, status: 404, error: "Space not found" };
    }
    if (space.label.trim().toUpperCase() === protectedLabel) {
      return { ok: false, status: 403, error: `${protectedLabel} workspace cannot receive prompt queue input.` };
    }
    if (portKind === "remote") {
      const isPriv = isSpacePrivateForRemote(space);
      const unlocked = localUnlock.isRequestLocalUnlocked(c);
      if (isPriv && !unlocked) {
        return {
          ok: false,
          status: 403,
          error: "Private local Spaces require local access or Face ID unlock.",
        };
      }
      if (isPriv && unlocked) {
        c.header("Cache-Control", "no-store");
      }
    }
    return { ok: true, space };
  };

  app.post("/api/spaces/:spaceKey/queue", async (c) => {
    const auth = authorizeSpace(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, delivered: false, queued: false, item: null, refused: true, error: auth.error },
        auth.status
      );
    }
    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(PromptQueueAddRequest)(body);
    if (decoded._tag === "Left") {
      return c.json(
        { ok: false, delivered: false, queued: false, item: null, refused: true, error: "valid text is required" },
        400
      );
    }
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const res = await queue.enqueueOrDeliver({
      space: auth.space,
      text: decoded.right.text,
      paneId: decoded.right.paneId,
      mode: decoded.right.mode,
      requestId: decoded.right.requestId,
      dedupeScope: deviceId ?? "local",
      remotePort: portKind === "remote",
    });
    if (res.deliveredPaneId) refreshAfterSend(res.deliveredPaneId);
    else if (res.body.ok) triggerRefresh();
    return c.json(res.body, res.status as 200);
  });

  app.patch("/api/spaces/:spaceKey/queue/:itemId", async (c) => {
    const auth = authorizeSpace(c);
    if (!auth.ok) {
      return c.json({ ok: false, item: null, error: auth.error }, auth.status);
    }
    const itemId = c.req.param("itemId") ?? "";
    if (!QUEUE_ITEM_ID_RE.test(itemId)) {
      return c.json({ ok: false, item: null, error: "Queued prompt not found" }, 404);
    }
    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(PromptQueueUpdateRequest)(body);
    if (decoded._tag === "Left") {
      return c.json({ ok: false, item: null, error: "valid text is required" }, 400);
    }
    const res = queue.updateItem(auth.space.spaceKey, itemId, decoded.right.text, {
      remotePort: portKind === "remote",
    });
    if (res.body.ok) triggerRefresh();
    return c.json(res.body, res.status as 200);
  });

  app.delete("/api/spaces/:spaceKey/queue/:itemId", (c) => {
    const auth = authorizeSpace(c);
    if (!auth.ok) {
      return c.json({ ok: false, deleted: false, error: auth.error }, auth.status);
    }
    const itemId = c.req.param("itemId") ?? "";
    if (!QUEUE_ITEM_ID_RE.test(itemId)) {
      return c.json({ ok: false, deleted: false, error: "Queued prompt not found" }, 404);
    }
    const res = queue.deleteItem(auth.space.spaceKey, itemId);
    if (res.body.ok) triggerRefresh();
    return c.json(res.body, res.status as 200);
  });
}
