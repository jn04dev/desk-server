import { Schema } from "effect";
import type { Hono } from "hono";
import { UpdateSecuritySettingsRequest } from "@desk-v2/schema";
import type { SecuritySettingsController } from "../configPersistence.js";
import type { PortKind } from "../security/guard.js";

export function registerSecuritySettingsRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly securitySettings: SecuritySettingsController;
    readonly isDeviceCredentialActive?: (
      deviceId: string,
      source: "sqlite" | "legacy_v1",
      expectedTokenHash?: string | null
    ) => boolean;
  }
): void {
  const { portKind, securitySettings, isDeviceCredentialActive } = ctx;

  const checkRemoteDeviceStillActive = (c: { get: (k: never) => unknown }): boolean => {
    if (portKind !== "remote") return true;
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    if (!isDeviceCredentialActive || !deviceId) return false;
    const deviceSource: "sqlite" | "legacy_v1" =
      (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? "sqlite";
    const deviceTokenHash = (c.get("authDeviceTokenHash" as never) as string | null) ?? null;
    return isDeviceCredentialActive(deviceId, deviceSource, deviceTokenHash);
  };

  const currentState = () => ({
    localLockMode: securitySettings.getLocalLockMode(),
    requireBiometricStepUp: false,
    revision: securitySettings.getRevision(),
  });

  app.get("/api/settings/security", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, ...currentState() });
  });

  app.patch("/api/settings/security", async (c) => {
    c.header("Cache-Control", "no-store");
    const rawBody = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(UpdateSecuritySettingsRequest)(rawBody);
    if (decoded._tag === "Left") {
      return c.json(
        {
          ok: false,
          error: "localLockMode must be one of: off, timeout_15m, background",
        },
        400
      );
    }

    if (!checkRemoteDeviceStillActive(c)) {
      return c.json({ ok: false, error: "Device credential is no longer active." }, 403);
    }

    // The Face ID lock is retired. Older apps may still send a mode: confirm the one in force and
    // refuse any other, so an app never shows a lock that is not there.
    if (decoded.right.localLockMode !== securitySettings.getLocalLockMode()) {
      return c.json(
        { ok: false, error: "The Face ID lock was removed from Desk. The lock mode cannot be changed.", ...currentState() },
        409
      );
    }
    return c.json({ ok: true, ...currentState() });
  });
}
