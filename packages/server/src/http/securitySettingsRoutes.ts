import { Schema } from "effect";
import type { Hono } from "hono";
import { UpdateSecuritySettingsRequest, type SecuritySettingsResponse } from "@desk-v2/schema";
import type { SecuritySettingsController } from "../configPersistence.js";
import { debugCatch } from "../privacy.js";
import type { HardwareAuthController } from "../security/cryptoAuth.js";
import type { PortKind } from "../security/guard.js";
import type { EventStoreApi } from "../store/sqlite.js";
import { refuseRemoteShellRequest } from "./remoteShellGate.js";

export function registerSecuritySettingsRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly securitySettings: SecuritySettingsController;
    readonly hardwareAuth?: HardwareAuthController;
    readonly store?: EventStoreApi;
    readonly isDeviceCredentialActive?: (
      deviceId: string,
      source: "sqlite" | "legacy_v1",
      expectedTokenHash?: string | null
    ) => boolean;
  }
): void {
  const { portKind, securitySettings, store, isDeviceCredentialActive } = ctx;

  const checkRemoteDeviceStillActive = (c: { get: (k: never) => unknown }): boolean => {
    if (portKind !== "remote") return true;
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    if (!isDeviceCredentialActive || !deviceId) return false;
    const deviceSource: "sqlite" | "legacy_v1" =
      (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? "sqlite";
    const deviceTokenHash = (c.get("authDeviceTokenHash" as never) as string | null) ?? null;
    return isDeviceCredentialActive(deviceId, deviceSource, deviceTokenHash);
  };

  const answer = (ok: boolean, problem: Pick<SecuritySettingsResponse, "reason" | "error"> = {}): SecuritySettingsResponse => ({
    ok,
    ...problem,
    localLockMode: securitySettings.getLocalLockMode(),
    requireBiometricStepUp: false,
    requireBiometricForRemoteShell: securitySettings.getRequireBiometricForRemoteShell(),
    revision: securitySettings.getRevision(),
  });

  app.get("/api/settings/security", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(answer(true));
  });

  app.patch("/api/settings/security", async (c) => {
    c.header("Cache-Control", "no-store");
    const rawBody = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(UpdateSecuritySettingsRequest)(rawBody);
    const patch: UpdateSecuritySettingsRequest = decoded._tag === "Right" ? decoded.right : {};
    const { localLockMode, requireBiometricForRemoteShell: shellGate } = patch;
    if (localLockMode === undefined && shellGate === undefined) {
      return c.json(
        {
          ok: false,
          error:
            "Send localLockMode (one of: off, timeout_15m, background), requireBiometricForRemoteShell (true or false), or both.",
        },
        400
      );
    }

    if (!checkRemoteDeviceStillActive(c)) {
      return c.json({ ok: false, error: "Device credential is no longer active." }, 403);
    }

    // The Face ID lock is retired. Older apps may still send a mode: confirm the one in force and
    // refuse any other, so an app never shows a lock that is not there.
    if (localLockMode !== undefined && localLockMode !== securitySettings.getLocalLockMode()) {
      return c.json(
        answer(false, { error: "The Face ID lock was removed from Desk. The lock mode cannot be changed." }),
        409
      );
    }

    if (shellGate !== undefined && shellGate !== securitySettings.getRequireBiometricForRemoteShell()) {
      // Otherwise whoever holds a stolen token turns the gate off first. The Mac itself always can.
      const refusal = shellGate ? null : refuseRemoteShellRequest(c, ctx);
      if (refusal) return c.json(answer(false, refusal), 403);
      try {
        securitySettings.setRequireBiometricForRemoteShell(shellGate);
      } catch (err) {
        debugCatch("securitySettings.save", err);
        return c.json(answer(false, { error: "The setting could not be saved in config.json. Nothing was changed." }), 500);
      }
      store?.logEvent(
        "security_settings_updated",
        null,
        `Biometric check for remote shells turned ${shellGate ? "on" : "off"}`,
        { requireBiometricForRemoteShell: shellGate },
        { deviceId: (c.get("authDeviceId" as never) as string | null) ?? null, portKind, isPrivate: false }
      );
    }
    return c.json(answer(true));
  });
}
