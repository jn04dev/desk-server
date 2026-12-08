import { Schema } from "effect";
import type { Hono } from "hono";
import { UpdateSecuritySettingsRequest } from "@desk-v2/schema";
import type { SecuritySettingsController } from "../configPersistence.js";
import {
  BIOMETRIC_CHALLENGE_HEADER,
  BIOMETRIC_SIGNATURE_HEADER,
  type HardwareAuthController,
} from "../security/cryptoAuth.js";
import type { PortKind } from "../security/guard.js";
import type { EventStoreApi } from "../store/sqlite.js";

export function registerSecuritySettingsRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly store: EventStoreApi;
    readonly securitySettings: SecuritySettingsController;
    readonly hardwareAuth?: HardwareAuthController;
    readonly requireHardwareKeys?: boolean;
    readonly isDeviceCredentialActive?: (
      deviceId: string,
      source: "sqlite" | "legacy_v1",
      expectedTokenHash?: string | null
    ) => boolean;
  }
): void {
  const { portKind, store, securitySettings, hardwareAuth, requireHardwareKeys, isDeviceCredentialActive } = ctx;

  const checkRemoteDeviceStillActive = (c: { get: (k: never) => unknown }): boolean => {
    if (portKind !== "remote") return true;
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    if (!isDeviceCredentialActive || !deviceId) return false;
    const deviceSource: "sqlite" | "legacy_v1" =
      (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? "sqlite";
    const deviceTokenHash = (c.get("authDeviceTokenHash" as never) as string | null) ?? null;
    return isDeviceCredentialActive(deviceId, deviceSource, deviceTokenHash);
  };

  app.get("/api/settings/security", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true,
      localLockMode: securitySettings.getLocalLockMode(),
      requireBiometricStepUp: false,
      revision: securitySettings.getRevision(),
    });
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

    const current = securitySettings.getLocalLockMode();
    const next = decoded.right.localLockMode;

    if (next === current) {
      return c.json({
        ok: true,
        localLockMode: current,
        requireBiometricStepUp: false,
        revision: securitySettings.getRevision(),
      });
    }

    if (portKind === "remote" && next === "off") {
      const authMethod = (c.get("authMethod" as never) as string | null) ?? null;
      if (authMethod !== "bearer") {
        return c.json(
          {
            ok: false,
            error: "Cookie sessions cannot disable local lock mode; use a paired Bearer client or the local port.",
          },
          403
        );
      }
      if (requireHardwareKeys) {
        if (!hardwareAuth) {
          return c.json(
            { ok: false, error: "Disabling local lock mode remotely requires biometric step-up verification." },
            403
          );
        }
        const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
        const deviceSource: "sqlite" | "legacy_v1" | null =
          (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? null;
        const deviceTokenHash = (c.get("authDeviceTokenHash" as never) as string | null) ?? null;
        const bio = hardwareAuth.verifyBiometricStepUp({
          deviceId,
          deviceSource,
          isLegacyDeviceActive:
            deviceSource === "legacy_v1" && deviceId && isDeviceCredentialActive
              ? () => isDeviceCredentialActive(deviceId, "legacy_v1", deviceTokenHash)
              : undefined,
          challengeId: c.req.header(BIOMETRIC_CHALLENGE_HEADER),
          signature: c.req.header(BIOMETRIC_SIGNATURE_HEADER),
          method: "PATCH",
          paths: ["/api/settings/security"],
        });
        if (!bio.ok) {
          return c.json({ ok: false, error: bio.error, reason: bio.reason }, bio.status);
        }
      }
    }

    let updated;
    try {
      updated = securitySettings.updateLocalLockMode(next);
    } catch {
      return c.json({ ok: false, error: "Failed to persist security settings." }, 500);
    }

    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    if (updated.changed) {
      store.logEvent(
        "security_settings_updated",
        null,
        `Updated Face ID lock mode from ${updated.previous} to ${updated.current}`,
        {
          from: updated.previous,
          to: updated.current,
          deviceId,
          portKind,
        },
        { deviceId, portKind, isPrivate: false }
      );
    }

    return c.json({
      ok: true,
      localLockMode: updated.current,
      requireBiometricStepUp: false,
      revision: updated.revision,
    });
  });
}
