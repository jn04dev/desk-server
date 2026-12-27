import { Schema } from "effect";
import type { Context, Hono } from "hono";
import {
  ApproveBatchRequest,
  ApproveDeferredRequest,
  DeferApprovalRequest,
  type DeferredApproval,
  type DeskSnapshot,
} from "@desk-v2/schema";
import type { ApprovalCaller, ApprovalResult, ApprovalService } from "../approvals/approvalService.js";
import { isApprovalPrivateForRemote, publicWorkspaceIds, redactApprovalsForRemote } from "../remotePrivacy.js";
import type { PortKind } from "../security/guard.js";
import { readJsonBounded } from "./agendaRoutes.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

const MAX_BODY_BYTES = 64 * 1024;

/**
 * Deferred Approvals API on the local (8765) and remote (8766) listeners. The `/api/*` guard has already
 * checked the host, the `Origin` of every mutation and the paired device. Here a remote caller is checked
 * again after the body arrived and once more right before a command starts, and a locked one can neither
 * see nor act on private items. Commands can only be queued on the local port.
 */
export function registerApprovalRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly approvals: ApprovalService;
    readonly getSnapshot: () => DeskSnapshot;
    readonly localUnlock: LocalUnlockController;
    readonly isDeviceCredentialActive: (
      deviceId: string,
      source: "sqlite" | "legacy_v1",
      expectedTokenHash?: string | null
    ) => boolean;
  }
): void {
  const { portKind, approvals, getSnapshot, localUnlock, isDeviceCredentialActive } = ctx;

  /** Reads the caller once. Its answers are live: they follow a revoked device or a withdrawn unlock. */
  const callerOf = (c: Context) => {
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const source = (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? "sqlite";
    const tokenHash = (c.get("authDeviceTokenHash" as never) as string | null) ?? null;
    const unlockHash = portKind === "remote" ? localUnlock.getRequestUnlockHash(c) : null;
    const isPaired = () =>
      portKind === "local" || (deviceId !== null && isDeviceCredentialActive(deviceId, source, tokenHash));
    const isUnlocked = () =>
      portKind === "local" || (unlockHash !== null && localUnlock.isUnlockHashActive(unlockHash, deviceId));
    const maySee = (item: DeferredApproval): boolean =>
      isPaired() && (isUnlocked() || !isApprovalPrivateForRemote(item, publicWorkspaceIds(getSnapshot())));
    const caller: ApprovalCaller = {
      actor: { portKind, deviceId },
      mayAct: (id) => {
        const item = approvals.get(id);
        return item !== null && maySee(item);
      },
    };
    return { isPaired, isUnlocked, maySee, caller };
  };

  const send = (c: Context, res: ApprovalResult) => {
    c.header("Cache-Control", "private, no-store");
    const { status, ...body } = res;
    return c.json(body, status);
  };
  const act = async (c: Context, run: () => ApprovalResult | Promise<ApprovalResult>) => {
    try {
      return send(c, await run());
    } catch (err) {
      console.warn(`[desk-server] approvals: ${String(err)}`);
      return send(c, { ok: false, status: 500, error: "Desk could not save the approvals queue. Nothing was run." });
    }
  };
  const missing = (c: Context) =>
    send(c, { ok: false, status: 404, error: "This approval is not in the queue any more." });

  app.get("/api/approvals", (c) => {
    c.header("Cache-Control", "private, no-store");
    const { isPaired, isUnlocked } = callerOf(c);
    const seesAll = isPaired() && isUnlocked();
    return c.json(redactApprovalsForRemote(approvals.getSummary(), publicWorkspaceIds(getSnapshot()), seesAll));
  });

  app.post("/api/approvals/defer", async (c) => {
    if (portKind === "remote") {
      return c.json({ ok: false, error: "Commands can only be queued on the local Desk port." }, 403);
    }
    const body = await readJsonBounded(c.req.raw, MAX_BODY_BYTES);
    if (!body.ok) return c.json({ ok: false, error: "A valid JSON body is required." }, body.status);
    const decoded = Schema.decodeUnknownEither(DeferApprovalRequest)(body.value);
    if (decoded._tag === "Left") return c.json({ ok: false, error: "'command' and 'cwd' are required." }, 400);
    return act(c, () => approvals.defer(decoded.right, getSnapshot().spaces));
  });

  app.post("/api/approvals/batch", async (c) => {
    const body = await readJsonBounded(c.req.raw, MAX_BODY_BYTES);
    if (!body.ok) return c.json({ ok: false, error: "A valid JSON body is required." }, body.status);
    const decoded = Schema.decodeUnknownEither(ApproveBatchRequest)(body.value, { onExcessProperty: "error" });
    // An unknown field is refused, so `allowStale` can never be thought to work here.
    if (decoded._tag === "Left") return c.json({ ok: false, error: "The body must hold 1 to 50 'ids' and nothing else." }, 400);
    const { ids } = decoded.right;
    const { caller, maySee } = callerOf(c);
    // One answer for ids that do not exist and ids this caller may not know about.
    const missingIds = ids.filter((id) => {
      const item = approvals.get(id);
      return item === null || !maySee(item);
    });
    if (missingIds.length > 0) {
      return send(c, { ok: false, status: 404, error: "Some approvals are not in the queue any more.", rejected: missingIds });
    }
    return act(c, () => approvals.approveBatch(ids, caller));
  });

  app.post("/api/approvals/:id/approve", async (c) => {
    const body = await readJsonBounded(c.req.raw, MAX_BODY_BYTES);
    if (!body.ok) return c.json({ ok: false, error: "A valid JSON body is required." }, body.status);
    const decoded = Schema.decodeUnknownEither(ApproveDeferredRequest)(body.value);
    if (decoded._tag === "Left") return c.json({ ok: false, error: "Invalid approval body." }, 400);
    const { caller, maySee } = callerOf(c);
    const item = approvals.get(c.req.param("id"));
    if (!item || !maySee(item)) return missing(c);
    const { allowStale, reviewedAt } = decoded.right;
    return act(c, () => approvals.approve(item.id, allowStale === true, caller, reviewedAt));
  });

  app.post("/api/approvals/:id/dismiss", (c) => {
    const { caller, maySee } = callerOf(c);
    const item = approvals.get(c.req.param("id"));
    if (!item || !maySee(item)) return missing(c);
    return act(c, () => approvals.dismiss(item.id, caller));
  });
}
