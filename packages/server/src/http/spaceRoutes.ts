import { Effect, Schema } from "effect";
import type { Hono } from "hono";
import {
  SpaceCloseRequest,
  SpaceCreateRequest,
  SpaceRenameRequest,
  SpaceReorderRequest,
  type DeskSnapshot,
} from "@desk-v2/schema";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import { DEFAULT_SPACE_FEED_ITEMS } from "../adapters/herdrArtifacts.js";
import type { SecuritySettingsController } from "../configPersistence.js";
import { isSpacePrivateForRemote, redactSpaceFeedForRemote } from "../remotePrivacy.js";
import type { HardwareAuthController } from "../security/cryptoAuth.js";
import type { PortKind } from "../security/guard.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";
import { refuseRemoteShellRequest } from "./remoteShellGate.js";

export function registerSpaceRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly herdr: HerdrAdapterApi;
    readonly localUnlock: LocalUnlockController;
    readonly hardwareAuth?: HardwareAuthController;
    readonly securitySettings?: SecuritySettingsController;
    readonly isDeviceCredentialActive?: (
      deviceId: string,
      source: "sqlite" | "legacy_v1",
      expectedTokenHash?: string | null
    ) => boolean;
    readonly deskWorkspaceLabel?: string;
    readonly getSnapshot: () => DeskSnapshot;
    readonly refreshSnapshot: () => Promise<DeskSnapshot>;
    readonly triggerRefresh: () => void;
  }
): void {
  const {
    portKind,
    herdr,
    localUnlock,
    isDeviceCredentialActive,
    deskWorkspaceLabel = "DESK",
    getSnapshot,
    refreshSnapshot,
    triggerRefresh,
  } = ctx;
  const protectedDeskLabel = deskWorkspaceLabel.trim().toUpperCase() || "DESK";
  const isReservedSpaceLabel = (label: string): boolean => {
    const upper = label.trim().toUpperCase();
    return upper === "ATHENA" || upper === "DESK" || upper === protectedDeskLabel;
  };
  const isProtectedSpace = (space: { readonly isAthena: boolean; readonly label: string }): boolean =>
    space.isAthena || isReservedSpaceLabel(space.label);
  const checkRemoteDeviceStillActive = (c: { get: (k: never) => unknown }): boolean => {
    if (portKind !== "remote") return true;
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    if (!isDeviceCredentialActive || !deviceId) return false;
    const deviceSource: "sqlite" | "legacy_v1" =
      (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? "sqlite";
    const deviceTokenHash = (c.get("authDeviceTokenHash" as never) as string | null) ?? null;
    return isDeviceCredentialActive(deviceId, deviceSource, deviceTokenHash);
  };

  app.get("/api/spaces/:spaceKey/feed", (c) => {
    const key = c.req.param("spaceKey");
    if (!checkRemoteDeviceStillActive(c)) {
      return c.json(
        {
          ok: false,
          spaceKey: key,
          feed: [],
          totalCount: 0,
          hasMore: false,
          error: "Device credential is no longer active.",
        },
        403
      );
    }
    const snap = getSnapshot();
    const space = snap.spaces.find((s) => s.spaceKey === key);
    if (!space) {
      return c.json(
        {
          ok: false,
          spaceKey: key,
          feed: [],
          totalCount: 0,
          hasMore: false,
          error: "Space not found",
        },
        404
      );
    }

    const rawLimit = Number(c.req.query("limit") ?? DEFAULT_SPACE_FEED_ITEMS);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(Math.trunc(rawLimit), DEFAULT_SPACE_FEED_ITEMS))
      : DEFAULT_SPACE_FEED_ITEMS;

    let visibleFeed = space.feed;
    if (portKind === "remote") {
      const unlocked = localUnlock.isRequestLocalUnlocked(c);
      const checked = redactSpaceFeedForRemote(space, { allowLocalSpaces: unlocked });
      if (checked.blocked) {
        return c.json(
          {
            ok: false,
            spaceKey: space.spaceKey,
            feed: [],
            totalCount: 0,
            hasMore: false,
            locked: true,
            error: "Private local Space feed requires local access or unlock.",
          },
          403
        );
      }
      if (unlocked) {
        c.header("Cache-Control", "no-store");
      }
      visibleFeed = checked.feed;
    }

    const totalCount = visibleFeed.length;
    const sliced = totalCount > limit ? visibleFeed.slice(-limit) : visibleFeed;
    return c.json({
      ok: true,
      spaceKey: space.spaceKey,
      feed: sliced,
      totalCount,
      hasMore: totalCount > sliced.length,
      updatedAt: space.updatedAt,
    });
  });

  app.get("/api/spaces/agents", async (c) => c.json(await herdr.listAgentChoices()));

  app.post("/api/spaces/create", async (c) => {
    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(SpaceCreateRequest)(body);
    if (decoded._tag === "Left") {
      return c.json({ ok: false, refused: true, error: "valid label is required" }, 400);
    }
    if (!checkRemoteDeviceStillActive(c)) {
      return c.json({ ok: false, refused: true, error: "Device credential is no longer active." }, 403);
    }
    if (isReservedSpaceLabel(decoded.right.label)) {
      return c.json(
        { ok: false, refused: true, error: `ATHENA and ${protectedDeskLabel} are reserved workspace labels.` },
        403
      );
    }
    const shellRefusal = decoded.right.mode === "shell" ? refuseRemoteShellRequest(c, ctx) : null;
    if (shellRefusal) {
      return c.json({ ok: false, refused: true, ...shellRefusal }, 403);
    }
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const res = await Effect.runPromise(
      herdr.createSpace({
        mode: decoded.right.mode,
        label: decoded.right.label,
        cwd: decoded.right.cwd,
        brief: decoded.right.brief,
        model: decoded.right.model,
        agent: decoded.right.agent,
        remotePort: portKind === "remote",
        deviceId,
        portKind,
      })
    );
    if (res.ok) triggerRefresh();
    return c.json(res, res.ok ? 200 : res.refused ? 400 : 500);
  });

  app.post("/api/spaces/reorder", async (c) => {
    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(SpaceReorderRequest)(body);
    if (decoded._tag === "Left") {
      return c.json({ ok: false, refused: true, error: "workspaceIds array is required" }, 400);
    }
    const liveWorkspaceIds = getSnapshot().spaces.map((s) => s.workspaceId);
    if (liveWorkspaceIds.length === 0) {
      return c.json({ ok: false, refused: true, error: "No live Spaces available to reorder" }, 409);
    }
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const res = await Effect.runPromise(
      herdr.reorderSpaces(decoded.right.workspaceIds, { liveWorkspaceIds, deviceId, portKind })
    );
    if (res.ok) {
      await refreshSnapshot().catch(() => {
        // non-fatal; periodic poll will still pick up the new order
      });
    }
    return c.json(res, res.ok ? 200 : res.refused ? 400 : 500);
  });

  app.post("/api/spaces/:spaceKey/rename", async (c) => {
    const key = c.req.param("spaceKey");
    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(SpaceRenameRequest)(body);
    if (decoded._tag === "Left") {
      return c.json({ ok: false, refused: true, error: "valid label is required" }, 400);
    }
    if (!checkRemoteDeviceStillActive(c)) {
      return c.json({ ok: false, refused: true, error: "Device credential is no longer active." }, 403);
    }
    const space = getSnapshot().spaces.find((s) => s.spaceKey === key);
    if (!space) {
      return c.json({ ok: false, refused: true, error: "Space not found" }, 404);
    }
    if (isProtectedSpace(space)) {
      return c.json({ ok: false, refused: true, error: `ATHENA and ${protectedDeskLabel} workspaces cannot be renamed` }, 403);
    }
    if (isReservedSpaceLabel(decoded.right.label)) {
      return c.json(
        { ok: false, refused: true, error: `ATHENA and ${protectedDeskLabel} are reserved workspace labels.` },
        403
      );
    }
    if (portKind === "remote" && isSpacePrivateForRemote(space) && !localUnlock.isRequestLocalUnlocked(c)) {
      return c.json({ ok: false, refused: true, error: "Private local Spaces require local access." }, 403);
    }
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const res = await Effect.runPromise(
      herdr.renameSpace(space.workspaceId, decoded.right.label, {
        deviceId,
        portKind,
        isPrivate: isSpacePrivateForRemote(space),
      })
    );
    if (res.ok) triggerRefresh();
    return c.json(res, res.ok ? 200 : res.refused ? 400 : 500);
  });

  app.post("/api/spaces/:spaceKey/close", async (c) => {
    const key = c.req.param("spaceKey");
    const rawBody = await c.req.json().catch(() => ({}));
    const decoded = Schema.decodeUnknownEither(SpaceCloseRequest)(rawBody ?? {});
    const force = decoded._tag === "Right" && decoded.right.force === true;
    // Re-check device credential, live workspace state, unlock, and one-time biometric proof
    // synchronously AFTER awaiting the request body so a revocation during body read cannot close a Space.
    if (!checkRemoteDeviceStillActive(c)) {
      return c.json({ ok: false, refused: true, error: "Device credential is no longer active." }, 403);
    }
    const space = getSnapshot().spaces.find((s) => s.spaceKey === key);
    if (!space) {
      return c.json({ ok: false, refused: true, error: "Space not found" }, 404);
    }
    if (isProtectedSpace(space)) {
      return c.json({ ok: false, refused: true, error: `ATHENA and ${protectedDeskLabel} workspaces are protected and cannot be closed.` }, 403);
    }
    if (portKind === "remote" && isSpacePrivateForRemote(space) && !localUnlock.isRequestLocalUnlocked(c)) {
      return c.json({ ok: false, refused: true, error: "Private local Spaces require local access." }, 403);
    }
    const isWorking = space.status === "working" || space.panes.some((p) => p.status === "working");
    if (isWorking && !force) {
      return c.json(
        {
          ok: false,
          refused: true,
          error: `${space.label} has an active working pane. Pass force: true to confirm closing it.`,
        },
        409
      );
    }
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const res = await Effect.runPromise(
      herdr.closeSpace(space.workspaceId, {
        deviceId,
        portKind,
        spaceKey: space.spaceKey,
        isPrivate: isSpacePrivateForRemote(space),
      })
    );
    if (res.ok) triggerRefresh();
    return c.json(res, res.ok ? 200 : res.refused ? 400 : 500);
  });
}
