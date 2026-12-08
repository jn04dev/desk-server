import type { Context, Hono } from "hono";
import type { AuditLogEntry, DeskSnapshot, Space } from "@desk-v2/schema";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import type { PortKind } from "../security/guard.js";
import type { EventStoreApi, StoredEvent } from "../store/sqlite.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

const REDACTED_SUMMARY = "Private local Space action (redacted on remote view)";
const SAFE_SYSTEM_EVENT_KINDS = new Set([
  "device_pair_created",
  "device_paired",
  "device_forgotten",
  "local_unlock",
  "local_lock",
  "auth_session_issued",
  "device_session_opened",
  "space_reorder",
  "security_settings_updated",
]);

function extractPaneIdFromPayload(payloadJson: string): string | null {
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    return typeof parsed?.paneId === "string" && parsed.paneId.trim() ? parsed.paneId.trim() : null;
  } catch {
    return null;
  }
}

function shouldRedactEventForRemote(
  ev: StoredEvent,
  spacesByKey: ReadonlyMap<string, Space>,
  findPaneOwner: (paneId: string) => Space | undefined
): boolean {
  // Astra HIGH #4: Persist privacy at event creation and fail closed when recorded private OR
  // historical classification is null/unknown, so a new public workspace reusing a former
  // private workspace's label can never expose older private audit history.
  if (ev.isPrivate === true) {
    return true;
  }
  if (ev.isPrivate === null) {
    // Only non-space system/device lifecycle events with no spaceKey/paneId can pass if untagged.
    if (ev.spaceKey || extractPaneIdFromPayload(ev.payloadJson)) {
      return true;
    }
    return !SAFE_SYSTEM_EVENT_KINDS.has(ev.kind);
  }
  // Even if recorded public at creation, also redact if the current Space/pane is now private or unknown.
  if (ev.spaceKey) {
    const space = spacesByKey.get(ev.spaceKey);
    if (!space || isSpacePrivateForRemote(space)) {
      return true;
    }
    return false;
  }
  const paneId = extractPaneIdFromPayload(ev.payloadJson);
  if (paneId) {
    const owner = findPaneOwner(paneId);
    if (!owner || isSpacePrivateForRemote(owner)) {
      return true;
    }
    return false;
  }
  return !SAFE_SYSTEM_EVENT_KINDS.has(ev.kind);
}

export function registerAuditRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly store: EventStoreApi;
    readonly getSnapshot: () => DeskSnapshot;
    readonly findPaneOwner: (paneId: string) => Space | undefined;
    readonly localUnlock: LocalUnlockController;
  }
): void {
  const { portKind, store, getSnapshot, findPaneOwner, localUnlock } = ctx;

  const handleAuditLog = (c: Context) => {
    c.header("Cache-Control", "no-store");
    const rawLimit = Number(c.req.query("limit") ?? 100);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 100;
    const rawEvents = store.recentEvents(limit);

    if (portKind === "local") {
      const events: AuditLogEntry[] = rawEvents.map((ev) => ({
        id: ev.id,
        kind: ev.kind,
        spaceKey: ev.spaceKey,
        summary: ev.summary,
        deviceId: ev.deviceId,
        portKind: ev.portKind,
        createdAt: ev.createdAt,
      }));
      return c.json({ ok: true, events });
    }

    const unlocked = localUnlock.isRequestLocalUnlocked(c);
    const snap = getSnapshot();
    const spacesByKey = new Map(snap.spaces.map((s) => [s.spaceKey, s] as const));

    const events: AuditLogEntry[] = rawEvents.map((ev) => {
      if (!unlocked && shouldRedactEventForRemote(ev, spacesByKey, findPaneOwner)) {
        return {
          id: ev.id,
          kind: ev.kind,
          spaceKey: null,
          summary: REDACTED_SUMMARY,
          deviceId: ev.deviceId,
          portKind: ev.portKind,
          createdAt: ev.createdAt,
          redacted: true,
        };
      }
      return {
        id: ev.id,
        kind: ev.kind,
        spaceKey: ev.spaceKey,
        summary: ev.summary,
        deviceId: ev.deviceId,
        portKind: ev.portKind,
        createdAt: ev.createdAt,
      };
    });
    return c.json({ ok: true, events });
  };

  app.get("/api/audit-log", (c) => handleAuditLog(c));
  app.get("/api/audit", (c) => handleAuditLog(c));
}
