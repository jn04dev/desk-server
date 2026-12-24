import path from "node:path";
import { Effect, Schema } from "effect";
import type { Hono } from "hono";
import { RolloverRequest, type DeskSnapshot } from "@desk-v2/schema";
import type { RolloverAdapterApi } from "../adapters/rollover.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import type { PortKind } from "../security/guard.js";

export function registerRolloverRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly rollover: RolloverAdapterApi;
    readonly deskWorkspaceLabel?: string;
    readonly getSnapshot: () => DeskSnapshot;
    readonly triggerRefresh: () => void;
  }
): void {
  const { portKind, rollover, getSnapshot, triggerRefresh } = ctx;
  const protectedLabel = ctx.deskWorkspaceLabel?.trim().toUpperCase() || "DESK";

  app.post("/api/rollover", async (c) => {
    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(RolloverRequest)(body);
    if (decoded._tag === "Left") {
      return c.json(
        { ok: false, dryRun: false, workspaceId: "", error: "explicit confirmed:true rollover payload required" },
        400
      );
    }
    const req = decoded.right;
    const dryRun = req.dryRun === true;
    const latestSnapshot = getSnapshot();
    const ownerSpace = latestSnapshot.spaces.find((s) => s.workspaceId === req.workspaceId);
    const paneInOwner = Boolean(ownerSpace && ownerSpace.panes.some((p) => p.paneId === req.paneId));
    if (ownerSpace && ownerSpace.label.trim().toUpperCase() === protectedLabel) {
      return c.json(
        {
          ok: false,
          dryRun,
          workspaceId: req.workspaceId,
          error: `${protectedLabel} workspace is protected and cannot be rolled over.`,
        },
        403
      );
    }
    if (portKind === "remote") {
      const targetPane = ownerSpace?.panes.find((p) => p.paneId === req.paneId);
      if (
        !ownerSpace ||
        !paneInOwner ||
        !targetPane ||
        ownerSpace.local ||
        ownerSpace.panes.some((p) => p.local) ||
        isSpacePrivateForRemote(ownerSpace)
      ) {
        return c.json(
          {
            ok: false,
            dryRun,
            workspaceId: req.workspaceId,
            error: "Remote rollover requires a live non-private Space matching workspace and pane.",
          },
          403
        );
      }
      if (targetPane.agent === "shell" || targetPane.agent === "unknown" || targetPane.role === "retired") {
        return c.json(
          {
            ok: false,
            dryRun,
            workspaceId: req.workspaceId,
            error: "Shell, unknown, or retired panes cannot be rolled over remotely.",
          },
          403
        );
      }
      if (typeof req.statePath === "string" && req.statePath.trim().length > 0) {
        const canonicalPath = path.resolve(rollover.resolveCanonicalSeatPath(ownerSpace));
        const suppliedPath = path.resolve(req.statePath.trim());
        if (suppliedPath !== canonicalPath) {
          return c.json(
            {
              ok: false,
              dryRun,
              workspaceId: req.workspaceId,
              error: "Remote rollover statePath must match the Space's canonical handover path.",
            },
            403
          );
        }
      }
    }
    const safeOwnerSpace =
      ownerSpace && paneInOwner && !isSpacePrivateForRemote(ownerSpace) ? ownerSpace : undefined;
    const res = await Effect.runPromise(rollover.triggerHandover(req, safeOwnerSpace));
    if (res.ok && !dryRun) {
      triggerRefresh();
    }
    const status = res.ok ? 200 : res.error?.includes("already in progress") ? 409 : 400;
    return c.json(res, status);
  });
}
