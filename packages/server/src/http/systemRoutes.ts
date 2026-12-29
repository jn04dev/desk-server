import { Schema } from "effect";
import type { Hono } from "hono";
import { StopAllAgentsRequest, type DeskSnapshot, type ServerIdentity } from "@desk-v2/schema";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import { publicWorkspaceIds } from "../remotePrivacy.js";
import { readProcessMemoryStats } from "../memoryGuard.js";
import { registerBackendRoutes, type BackendControl } from "./backendRoutes.js";
import { readCaller, type CallerContext } from "./callerAccess.js";

export function registerSystemRoutes(
  app: Hono,
  ctx: CallerContext & {
    readonly port: number;
    readonly identity: ServerIdentity;
    readonly herdr: Pick<HerdrAdapterApi, "stopAllAgents">;
    /** What clients see now, with Spaces that are held after a failed Herdr read. */
    readonly getShownSnapshot: () => DeskSnapshot;
    readonly getSnapshot: () => DeskSnapshot;
    readonly refreshSnapshot: () => Promise<DeskSnapshot>;
    readonly triggerRefresh: () => void;
    readonly control?: BackendControl;
    /** A read that starts now, where `refreshSnapshot` may join an older one. */
    readonly refreshFromNow: () => Promise<DeskSnapshot>;
  }
): void {
  registerBackendRoutes(app, ctx);
  const { portKind, port, identity, herdr, getShownSnapshot, getSnapshot, refreshSnapshot, triggerRefresh } = ctx;

  app.get("/api/health", (c) => {
    const snap = getShownSnapshot();
    // Remotely this route also answers devices that are not paired, and an error can name local files.
    const embedded = portKind === "local" ? ctx.control?.embedded : null;
    return c.json({
      ok: true,
      service: "desk-v2",
      ...identity,
      ...(embedded ? { embeddedHerdr: embedded.status() } : {}),
      portKind,
      port,
      herdrOnline: snap.herdrOnline,
      spaces: snap.spaces.length,
      memory: readProcessMemoryStats(),
    });
  });

  app.post("/api/system/stop-all-agents", async (c) => {
    const caller = readCaller(c, ctx);
    const decoded = Schema.decodeUnknownEither(StopAllAgentsRequest)(await c.req.json().catch(() => null));
    if (decoded._tag === "Left") {
      return c.json({ ok: false, error: "confirmed: true and a requestId are required" }, 400);
    }
    // Which Spaces are private must be current before a remote caller may stop anything.
    if (portKind === "remote") await refreshSnapshot();
    if (!caller.isPaired()) {
      return c.json({ ok: false, error: "Device credential is no longer active." }, 403);
    }
    const { notTried, ...res } = await herdr.stopAllAgents({
      requestId: decoded.right.requestId,
      deviceId: caller.deviceId,
      portKind,
      unlocked: caller.isUnlocked(),
      isRefusedWorkspace: (workspaceId) =>
        !caller.isPaired() || (!caller.isUnlocked() && !publicWorkspaceIds(getSnapshot()).has(workspaceId)),
    });
    if (!notTried) triggerRefresh();
    if (!caller.isPaired()) {
      return c.json({ ok: false, error: "Device credential is no longer active." }, 403);
    }
    return c.json(res, notTried === "busy" ? 409 : notTried === "offline" ? 503 : res.ok ? 200 : 500);
  });
}
