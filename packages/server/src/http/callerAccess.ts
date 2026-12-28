import type { Context } from "hono";
import type { PortKind } from "../security/guard.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

export interface CallerContext {
  readonly portKind: PortKind;
  readonly localUnlock: LocalUnlockController;
  readonly isDeviceCredentialActive: (
    deviceId: string,
    source: "sqlite" | "legacy_v1",
    expectedTokenHash?: string | null
  ) => boolean;
}

export interface CallerAccess {
  readonly deviceId: string | null;
  readonly isPaired: () => boolean;
  /** May see private Spaces: the Mac itself, or a device with a live unlock. */
  readonly isUnlocked: () => boolean;
}

/** Reads the caller once. Its answers are live: they follow a revoked device or a withdrawn unlock. */
export function readCaller(c: Context, ctx: CallerContext): CallerAccess {
  const { portKind, localUnlock, isDeviceCredentialActive } = ctx;
  const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
  const source = (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? "sqlite";
  const tokenHash = (c.get("authDeviceTokenHash" as never) as string | null) ?? null;
  const unlockHash = portKind === "remote" ? localUnlock.getRequestUnlockHash(c) : null;
  return {
    deviceId,
    isPaired: () =>
      portKind === "local" || (deviceId !== null && isDeviceCredentialActive(deviceId, source, tokenHash)),
    isUnlocked: () =>
      portKind === "local" || (unlockHash !== null && localUnlock.isUnlockHashActive(unlockHash, deviceId)),
  };
}
