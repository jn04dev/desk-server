import { Schema } from "effect";
import type { Hono } from "hono";
import {
  ReviewQueueCreateRequest,
  ReviewQueuePatchRequest,
  type DeskSnapshot,
  type LinearRoadmapSnapshot,
  type ReviewQueueSummary,
} from "@desk-v2/schema";
import type { ReviewQueueServiceApi } from "../adapters/reviewQueue.js";
import { isSpacePrivateForRemote, redactReviewQueueForRemote } from "../remotePrivacy.js";
import type { PortKind } from "../security/guard.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

const REMOTE_LOCKED_QUEUE_ERROR =
  "Unlock private local access to modify private or local review queue items.";

export function registerReviewQueueRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly reviewQueue: ReviewQueueServiceApi;
    readonly getSnapshot: () => DeskSnapshot;
    readonly getStaleAgyInodes?: () => ReadonlyMap<string, string> | undefined;
    readonly getLinearSnapshot?: () => LinearRoadmapSnapshot | null;
    readonly localUnlock: LocalUnlockController;
    readonly triggerRefresh: () => void;
  }
): void {
  const {
    portKind,
    reviewQueue,
    getSnapshot,
    getStaleAgyInodes,
    getLinearSnapshot,
    localUnlock,
    triggerRefresh,
  } = ctx;

  const getLiveCtx = () => {
    const snap = getSnapshot();
    return {
      spaces: snap.spaces,
      decisions: snap.decisions,
      permissions: snap.permissions,
      staleAgyInodes: getStaleAgyInodes?.(),
      linearSnapshot: getLinearSnapshot?.() ?? null,
    };
  };

  const getPrivateWorkspaceIds = (): Set<string> => {
    const ids = new Set<string>();
    for (const s of getSnapshot().spaces) {
      if (isSpacePrivateForRemote(s)) ids.add(s.workspaceId);
    }
    return ids;
  };

  const filterQueueForCaller = (queue: ReviewQueueSummary, unlocked: boolean): ReviewQueueSummary => {
    if (portKind !== "remote" || unlocked) return queue;
    return redactReviewQueueForRemote(queue, getPrivateWorkspaceIds(), false) ?? queue;
  };

  app.get("/api/review-queue", (c) => {
    const unlocked = localUnlock.isRequestLocalUnlocked(c);
    if (portKind === "remote" && unlocked) {
      c.header("Cache-Control", "private, no-store");
    }
    const includeDismissed = c.req.query("includeDismissed") === "1";
    const queue = reviewQueue.getQueue(getLiveCtx(), { includeDismissed });
    return c.json(filterQueueForCaller(queue, unlocked));
  });

  app.post("/api/review-queue", async (c) => {
    const unlocked = localUnlock.isRequestLocalUnlocked(c);
    if (portKind === "remote" && unlocked) {
      c.header("Cache-Control", "private, no-store");
    }
    const rawBody = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(ReviewQueueCreateRequest)(rawBody);
    if (decoded._tag === "Left") {
      return c.json({ ok: false, error: "Valid JSON body with 'title' is required." }, 400);
    }

    const req = decoded.right;
    if (typeof req.spaceId === "string" && req.spaceId.trim().length > 64) {
      return c.json({ ok: false, error: "spaceId exceeds 64 character limit." }, 400);
    }
    if (portKind === "remote" && !unlocked) {
      const hasLink = typeof req.linkPath === "string" && req.linkPath.trim().length > 0;
      const targetSpace =
        typeof req.spaceId === "string" && req.spaceId.trim().length > 0
          ? getSnapshot().spaces.find((s) => s.workspaceId === req.spaceId!.trim())
          : undefined;
      if (hasLink || (targetSpace && isSpacePrivateForRemote(targetSpace))) {
        return c.json({ ok: false, locked: true, error: REMOTE_LOCKED_QUEUE_ERROR }, 403);
      }
    }

    const res = reviewQueue.createManualItem(req, getLiveCtx());
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, res.status);
    }
    triggerRefresh();
    return c.json(
      {
        ok: true,
        item: res.item,
        queue: filterQueueForCaller(res.queue, unlocked),
      },
      201
    );
  });

  app.patch("/api/review-queue/:id", async (c) => {
    const unlocked = localUnlock.isRequestLocalUnlocked(c);
    if (portKind === "remote" && unlocked) {
      c.header("Cache-Control", "private, no-store");
    }
    const id = (c.req.param("id") ?? "").trim();
    if (!id) {
      return c.json({ ok: false, error: "Item id is required." }, 400);
    }
    const rawBody = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(ReviewQueuePatchRequest)(rawBody);
    if (decoded._tag === "Left") {
      return c.json({ ok: false, error: "Invalid review queue patch payload." }, 400);
    }

    const liveCtx = getLiveCtx();
    if (portKind === "remote" && !unlocked) {
      const existing = reviewQueue.findItem(id, liveCtx);
      if (!existing) {
        return c.json({ ok: false, error: "Review queue item not found." }, 404);
      }
      const privateWs = getPrivateWorkspaceIds();
      if (existing.local || Boolean(existing.linkPath) || (existing.spaceId && privateWs.has(existing.spaceId))) {
        return c.json({ ok: false, locked: true, error: REMOTE_LOCKED_QUEUE_ERROR }, 403);
      }
    }

    const res = reviewQueue.patchItem(id, decoded.right, liveCtx);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, res.status);
    }
    triggerRefresh();
    return c.json({ ok: true, queue: filterQueueForCaller(res.queue, unlocked) });
  });

  app.delete("/api/review-queue/:id", (c) => {
    const unlocked = localUnlock.isRequestLocalUnlocked(c);
    if (portKind === "remote" && unlocked) {
      c.header("Cache-Control", "private, no-store");
    }
    const id = (c.req.param("id") ?? "").trim();
    if (!id) {
      return c.json({ ok: false, error: "Item id is required." }, 400);
    }

    const liveCtx = getLiveCtx();
    if (portKind === "remote" && !unlocked) {
      const existing = reviewQueue.findItem(id, liveCtx);
      if (!existing) {
        return c.json({ ok: false, error: "Review queue item not found." }, 404);
      }
      const privateWs = getPrivateWorkspaceIds();
      if (existing.local || Boolean(existing.linkPath) || (existing.spaceId && privateWs.has(existing.spaceId))) {
        return c.json({ ok: false, locked: true, error: REMOTE_LOCKED_QUEUE_ERROR }, 403);
      }
    }

    const res = reviewQueue.deleteItem(id, liveCtx);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, res.status);
    }
    triggerRefresh();
    return c.json({ ok: true, queue: filterQueueForCaller(res.queue, unlocked) });
  });
}
