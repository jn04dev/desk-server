import crypto from "node:crypto";
import { Schema } from "effect";
import type { Hono } from "hono";
import {
  ClaimDeviceRequest,
  CreatePairingRequest,
  LocalUnlockRequest,
  type LocalLockMode,
} from "@desk-v2/schema";
import { DEFAULT_LOCAL_LOCK_MODE, type DeskConfig } from "../config.js";
import { refuseControlChars, sanitizeForDisplay } from "../privacy.js";
import {
  normalizeP256PublicKeySpkiBase64,
  type HardwareAuthController,
} from "../security/cryptoAuth.js";
import {
  buildDeviceCookie,
  hashDeviceKey,
  timingSafeEqualHex,
  type PortKind,
} from "../security/guard.js";
import type { EventStoreApi } from "../store/sqlite.js";
import type { VoiceServiceApi } from "../voice/hub.js";
import { requireRemoteBiometricStepUp } from "./authHandshakeRoutes.js";
import { buildQrSvgModel, getPairingQrPayload } from "./qr.js";

const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
const CLAIM_WINDOW_MS = 5 * 60 * 1000;
const MAX_CLAIM_FAILURES = 10;
const LOCAL_UNLOCK_TTL_MS = 15 * 60 * 1000;
const MAX_UNLOCK_TOKENS_PER_DEVICE = 4;
const MODE_OFF_UNLOCK_PREFIX = "__local_lock_mode_off__:";

function isAuthenticatedRemoteDevice(deviceId: string | null, authMethod: string | undefined): boolean {
  return Boolean(deviceId && (authMethod === "bearer" || authMethod === "cookie"));
}

export interface LocalUnlockController {
  readonly pruneLocalUnlockTokens: () => void;
  readonly isLocalLockModeOff: () => boolean;
  readonly isModeOffUnlockedForDevice: (
    deviceId: string | null,
    authMethod: string | undefined
  ) => boolean;
  readonly verifyLocalUnlockHeader: (
    rawToken: string | undefined,
    deviceId: string | null,
    authMethod: string | undefined
  ) => string | null;
  readonly createExplicitUnlockCheck: (
    rawToken: string | undefined,
    deviceId: string | null,
    authMethod: string | undefined
  ) => (() => boolean) | null;
  readonly createLocalUnlockCheck: (
    rawToken: string | undefined,
    deviceId: string | null,
    authMethod: string | undefined
  ) => (() => boolean) | null;
  readonly isRequestLocalUnlocked: (c: {
    req: { header: (name: string) => string | undefined };
    get: (k: never) => unknown;
  }) => boolean;
  readonly getRequestUnlockHash: (c: {
    req: { header: (name: string) => string | undefined };
    get: (k: never) => unknown;
  }) => string | null;
  readonly isUnlockHashActive: (unlockHash: string | null, deviceId: string | null) => boolean;
  readonly getRevokeGeneration: (deviceId: string) => number;
  readonly revokeLocalUnlockForDevice: (deviceId: string) => void;
  readonly revokeAllLocalUnlocks: () => void;
}

export function registerDeviceAuthRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly cfg: DeskConfig;
    readonly store: EventStoreApi;
    readonly voice: VoiceServiceApi;
    readonly hardwareAuth?: HardwareAuthController;
    readonly getLocalLockMode?: () => LocalLockMode;
    readonly onDeviceRevoked?: (deviceId: string) => void;
    readonly onLocalUnlockRevoked: (deviceId: string) => void;
    readonly onAllLocalUnlocksRevoked?: () => void;
  }
): LocalUnlockController {
  const { portKind, cfg, store, voice, hardwareAuth } = ctx;
  const getLocalLockMode: () => LocalLockMode =
    ctx.getLocalLockMode ?? (() => cfg.security?.localLockMode ?? DEFAULT_LOCAL_LOCK_MODE);
  const isLocalLockModeOff = (): boolean => getLocalLockMode() === "off";
  const isModeOffUnlockedForDevice = (
    deviceId: string | null,
    authMethod: string | undefined
  ): boolean => portKind === "remote" && isLocalLockModeOff() && isAuthenticatedRemoteDevice(deviceId, authMethod);
  const localUnlockTokens = new Map<string, { readonly deviceId: string; readonly expiresAt: number }>();
  const revokeGenerationByDevice = new Map<string, number>();
  let globalRevokeGeneration = 0;
  const localUnlockFailuresByDevice = new Map<string, number[]>();
  const claimFailuresByLogin = new Map<string, number[]>();

  const getRevokeGeneration = (deviceId: string): number =>
    globalRevokeGeneration + (revokeGenerationByDevice.get(deviceId) ?? 0);

  const bumpRevokeGeneration = (deviceId: string): number => {
    const next = (revokeGenerationByDevice.get(deviceId) ?? 0) + 1;
    revokeGenerationByDevice.set(deviceId, next);
    return globalRevokeGeneration + next;
  };

  const pruneLocalUnlockTokens = () => {
    const now = Date.now();
    for (const [k, entry] of localUnlockTokens) {
      if (entry.expiresAt <= now) localUnlockTokens.delete(k);
    }
  };

  const verifyLocalUnlockHeader = (
    rawToken: string | undefined,
    deviceId: string | null,
    authMethod: string | undefined
  ): string | null => {
    if (portKind !== "remote" || authMethod !== "bearer" || !deviceId || !rawToken) return null;
    const clean = rawToken.trim();
    if (clean.length < 16 || clean.length > 256) return null;
    pruneLocalUnlockTokens();
    const wantHash = hashDeviceKey(clean);
    const now = Date.now();
    let matchedHash: string | null = null;
    for (const [storedHash, entry] of localUnlockTokens) {
      if (timingSafeEqualHex(storedHash, wantHash) && entry.deviceId === deviceId && entry.expiresAt > now) {
        matchedHash = storedHash;
      }
    }
    return matchedHash;
  };

  const createExplicitUnlockCheck = (
    rawToken: string | undefined,
    deviceId: string | null,
    authMethod: string | undefined
  ): (() => boolean) | null => {
    if (portKind !== "remote" || !deviceId) return null;
    const unlockHash = verifyLocalUnlockHeader(rawToken, deviceId, authMethod);
    if (!unlockHash) return null;
    return () => {
      const entry = localUnlockTokens.get(unlockHash);
      return Boolean(entry && entry.deviceId === deviceId && entry.expiresAt > Date.now());
    };
  };

  const createLocalUnlockCheck = (
    rawToken: string | undefined,
    deviceId: string | null,
    authMethod: string | undefined
  ): (() => boolean) | null => {
    if (portKind !== "remote" || !deviceId) return null;
    const explicit = createExplicitUnlockCheck(rawToken, deviceId, authMethod);
    if (explicit) return explicit;
    if (isLocalLockModeOff() && isAuthenticatedRemoteDevice(deviceId, authMethod)) {
      return () => isLocalLockModeOff();
    }
    return null;
  };

  const getRequestUnlockHash = (c: {
    req: { header: (name: string) => string | undefined };
    get: (k: never) => unknown;
  }): string | null => {
    if (portKind !== "remote") return null;
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const authMethod = String(c.get("authMethod" as never) ?? "");
    const explicit = verifyLocalUnlockHeader(c.req.header("x-desk-local-unlock"), deviceId, authMethod);
    if (explicit) return explicit;
    if (isLocalLockModeOff() && isAuthenticatedRemoteDevice(deviceId, authMethod)) {
      return `${MODE_OFF_UNLOCK_PREFIX}${globalRevokeGeneration}`;
    }
    return null;
  };

  const isRequestLocalUnlocked = (c: {
    req: { header: (name: string) => string | undefined };
    get: (k: never) => unknown;
  }): boolean => {
    if (portKind !== "remote") return true;
    return getRequestUnlockHash(c) !== null;
  };

  const isUnlockHashActive = (unlockHash: string | null, deviceId: string | null): boolean => {
    if (portKind !== "remote") return true;
    if (!unlockHash || !deviceId) return false;
    if (unlockHash.startsWith(MODE_OFF_UNLOCK_PREFIX)) {
      return isLocalLockModeOff() && unlockHash === `${MODE_OFF_UNLOCK_PREFIX}${globalRevokeGeneration}`;
    }
    pruneLocalUnlockTokens();
    const entry = localUnlockTokens.get(unlockHash);
    return Boolean(entry && entry.deviceId === deviceId && entry.expiresAt > Date.now());
  };

  const revokeLocalUnlockForDevice = (deviceId: string) => {
    bumpRevokeGeneration(deviceId);
    for (const [k, entry] of Array.from(localUnlockTokens.entries())) {
      if (entry.deviceId === deviceId) localUnlockTokens.delete(k);
    }
    ctx.onLocalUnlockRevoked(deviceId);
  };

  const revokeAllLocalUnlocks = () => {
    globalRevokeGeneration += 1;
    localUnlockTokens.clear();
    ctx.onAllLocalUnlocksRevoked?.();
  };

  app.get("/api/devices", (c) => {
    if (portKind !== "local") {
      return c.json({ ok: false, error: "device management is only available on the local Mac" }, 403);
    }
    c.header("Cache-Control", "no-store");
    const tailnetScheme = cfg.tailnet.https ? "https" : "http";
    const remoteUrl =
      cfg.tailnet.enabled && cfg.tailnet.host
        ? `${tailnetScheme}://${cfg.tailnet.host}/`
        : null;
    return c.json({
      ok: true,
      tailnet: {
        enabled: cfg.tailnet.enabled,
        host: cfg.tailnet.host,
        https: cfg.tailnet.https,
        remoteUrl,
      },
      devices: store.listDevices().map(({ id, label, pairedAt, lastUsedAt, expiresAt, devicePublicKey, biometricPublicKey }) => ({
        id,
        label,
        pairedAt,
        lastUsedAt,
        expiresAt,
        hasDeviceKey: Boolean(devicePublicKey),
        hasBiometricKey: Boolean(biometricPublicKey),
      })),
    });
  });

  app.post("/api/devices/pair", async (c) => {
    if (portKind !== "local") {
      return c.json({ ok: false, error: "pairing codes can only be created on the local Mac" }, 403);
    }
    c.header("Cache-Control", "no-store");
    const rawBody = await c.req.json().catch(() => ({}));
    const decoded = Schema.decodeUnknownEither(CreatePairingRequest)(rawBody ?? {});
    if (decoded._tag === "Left") {
      return c.json({ ok: false, error: "invalid pairing request" }, 400);
    }
    const rawLabel = (decoded.right.label ?? "Remote device").trim() || "Remote device";
    const bad = refuseControlChars(rawLabel);
    if (bad) {
      return c.json({ ok: false, error: `device label refused: contains ${bad}` }, 400);
    }
    const label = sanitizeForDisplay(rawLabel).slice(0, 64);
    const rawCode = crypto.randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + PAIRING_CODE_TTL_MS;
    store.createPairingToken(rawCode, label, expiresAt);
    store.logEvent(
      "device_pair_created",
      null,
      `Created one-time pairing code for ${label}`,
      {
        label,
        expiresAt,
      },
      { deviceId: null, portKind, isPrivate: false }
    );
    const tailnetScheme = cfg.tailnet.https ? "https" : "http";
    const pairUrl =
      cfg.tailnet.enabled && cfg.tailnet.host
        ? `${tailnetScheme}://${cfg.tailnet.host}/#pair=${rawCode}`
        : null;
    const qr = buildQrSvgModel(getPairingQrPayload({ pairUrl, code: rawCode }));
    return c.json({
      ok: true,
      code: rawCode,
      label,
      expiresAt,
      pairUrl,
      qr,
    });
  });

  app.post("/api/devices/:id/forget", (c) => {
    if (portKind !== "local") {
      return c.json({ ok: false, error: "device revocation is only available on the local Mac" }, 403);
    }
    const id = c.req.param("id");
    const removed = store.forgetDevice(id);
    if (removed) {
      store.logEvent(
        "device_forgotten",
        null,
        `Revoked paired device ${id}`,
        { deviceId: id },
        { deviceId: id, portKind, isPrivate: false }
      );
      hardwareAuth?.revokeDevice(id);
      voice.revokeOrigin(id);
      ctx.onDeviceRevoked?.(id);
    }
    return c.json({ ok: true, removed });
  });

  app.post("/api/claim", async (c) => {
    if (portKind !== "remote") {
      return c.json({ ok: false, error: "device claim is only available on the remote Tailscale port" }, 403);
    }
    c.header("Cache-Control", "no-store");
    const loginKey = (c.req.header("tailscale-user-login") ?? "unknown").trim().toLowerCase() || "unknown";
    const now = Date.now();
    for (const [k, list] of claimFailuresByLogin) {
      const fresh = list.filter((ts) => now - ts <= CLAIM_WINDOW_MS);
      if (fresh.length === 0) claimFailuresByLogin.delete(k);
      else claimFailuresByLogin.set(k, fresh);
    }
    const failures = claimFailuresByLogin.get(loginKey) ?? [];
    if (failures.length >= MAX_CLAIM_FAILURES) {
      return c.json({ ok: false, error: "Too many failed pairing attempts. Try again in a few minutes." }, 429);
    }
    // Reserve an attempt slot synchronously before awaiting JSON so parallel requests cannot bypass the cap
    const attemptTs = Date.now();
    failures.push(attemptTs);
    claimFailuresByLogin.set(loginKey, failures);
    const releaseAttemptSlot = () => {
      const cur = claimFailuresByLogin.get(loginKey);
      if (!cur) return;
      const idx = cur.indexOf(attemptTs);
      if (idx >= 0) cur.splice(idx, 1);
      if (cur.length === 0) claimFailuresByLogin.delete(loginKey);
    };

    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(ClaimDeviceRequest)(body);
    if (decoded._tag === "Left") {
      releaseAttemptSlot();
      return c.json({ ok: false, error: "Pairing code is required." }, 400);
    }
    const bad = refuseControlChars(decoded.right.code, decoded.right.label ?? "");
    if (bad) {
      releaseAttemptSlot();
      return c.json({ ok: false, error: `pairing request refused: contains ${bad}` }, 400);
    }
    const code = decoded.right.code.trim();
    if (code.length < 16 || code.length > 128) {
      return c.json({ ok: false, error: "Pairing code is invalid or expired. Generate a new code on your Mac." }, 403);
    }

    const isNativeClaim =
      decoded.right.returnToken === true &&
      !c.req.header("cookie") &&
      !c.req.header("sec-fetch-mode") &&
      !c.req.header("sec-fetch-site") &&
      !c.req.header("sec-fetch-dest");

    // Validate optional ES256 hardware public keys and strict-mode requirements BEFORE consuming the one-time pairing code.
    let devicePublicKey: string | null = null;
    let biometricPublicKey: string | null = null;
    if (decoded.right.devicePublicKey !== undefined && decoded.right.devicePublicKey.trim() !== "") {
      const normalized = normalizeP256PublicKeySpkiBase64(decoded.right.devicePublicKey);
      if (!normalized) {
        releaseAttemptSlot();
        return c.json({ ok: false, error: "Invalid ES256 P-256 devicePublicKey format." }, 400);
      }
      devicePublicKey = normalized;
    }
    if (decoded.right.biometricPublicKey !== undefined && decoded.right.biometricPublicKey.trim() !== "") {
      const normalized = normalizeP256PublicKeySpkiBase64(decoded.right.biometricPublicKey);
      if (!normalized) {
        releaseAttemptSlot();
        return c.json({ ok: false, error: "Invalid ES256 P-256 biometricPublicKey format." }, 400);
      }
      biometricPublicKey = normalized;
    }
    // Astra HIGH #1 + Astra R2 HIGH #1: Whenever either hardware key is supplied, REQUIRE BOTH
    // distinct P-256 keys (no partial hardware enrollment), and disallow enrollment on browser claims.
    if ((devicePublicKey || biometricPublicKey) && !isNativeClaim) {
      releaseAttemptSlot();
      return c.json({ ok: false, error: "Hardware P-256 keys can only be enrolled by native clients." }, 400);
    }
    if ((devicePublicKey && !biometricPublicKey) || (biometricPublicKey && !devicePublicKey)) {
      releaseAttemptSlot();
      return c.json(
        { ok: false, error: "Hardware enrollment requires both a distinct devicePublicKey and biometricPublicKey." },
        400
      );
    }
    if (devicePublicKey && biometricPublicKey && devicePublicKey === biometricPublicKey) {
      releaseAttemptSlot();
      return c.json(
        { ok: false, error: "devicePublicKey and biometricPublicKey must be distinct P-256 keys." },
        400
      );
    }
    // Astra MEDIUM #1: When requireHardwareKeys is enabled, refuse keyless claims BEFORE consuming the pairing code.
    if (cfg.security?.requireHardwareKeys && (!isNativeClaim || !devicePublicKey || !biometricPublicKey)) {
      releaseAttemptSlot();
      return c.json(
        {
          ok: false,
          error:
            "This server requires distinct ES256 devicePublicKey and biometricPublicKey enrollment on native claim.",
        },
        400
      );
    }
    const keyAlgorithm =
      devicePublicKey || biometricPublicKey ? (decoded.right.keyAlgorithm ?? "ES256") : null;

    const consumed = store.consumePairingToken(code);
    if (!consumed) {
      return c.json({ ok: false, error: "Pairing code is invalid or expired. Generate a new code on your Mac." }, 403);
    }
    releaseAttemptSlot();

    const deviceId = `dev-${crypto.randomBytes(6).toString("hex")}`;
    const rawKey = crypto.randomBytes(32).toString("base64url");
    // Only native (non-browser) clients explicitly requesting returnToken: true receive a raw Bearer token.
    // Devices enrolling a Secure Enclave biometricPublicKey use server-verified biometric signatures instead
    // of a static localUnlockSecret; legacy native devices without biometricPublicKey keep localUnlockSecret.
    const rawLocalUnlockSecret =
      isNativeClaim && !biometricPublicKey ? crypto.randomBytes(32).toString("base64url") : undefined;
    const deviceDays = Math.max(1, Math.min(365, Math.floor(cfg.tailnet.deviceDays || 30)));
    const expiresAt = Date.now() + deviceDays * 86_400_000;
    const rawLabel = (decoded.right.label?.trim() || consumed.label || "Paired device").trim();
    const label = sanitizeForDisplay(rawLabel).slice(0, 64);
    const device = store.upsertDevice(deviceId, label, rawKey, expiresAt, rawLocalUnlockSecret, {
      devicePublicKey: isNativeClaim ? devicePublicKey : null,
      biometricPublicKey: isNativeClaim ? biometricPublicKey : null,
      keyAlgorithm: isNativeClaim ? keyAlgorithm : null,
    });
    const isHttps = Boolean(c.get("authIsHttps" as never));
    c.header("Set-Cookie", buildDeviceCookie(rawKey, isHttps, deviceDays));
    store.logEvent(
      "device_paired",
      null,
      `Paired remote device ${label}`,
      {
        deviceId: device.id,
        label: device.label,
        expiresAt: device.expiresAt,
        nativeClaim: isNativeClaim,
        hasDeviceKey: Boolean(device.devicePublicKey),
        hasBiometricKey: Boolean(device.biometricPublicKey),
      },
      { deviceId: device.id, portKind, isPrivate: false }
    );
    const payload: Record<string, unknown> = {
      ok: true,
      device: {
        id: device.id,
        label: device.label,
        pairedAt: device.pairedAt,
        lastUsedAt: device.lastUsedAt,
        expiresAt: device.expiresAt,
        hasDeviceKey: Boolean(device.devicePublicKey),
        hasBiometricKey: Boolean(device.biometricPublicKey),
      },
    };
    if (isNativeClaim) {
      payload.token = rawKey;
      if (rawLocalUnlockSecret) {
        payload.localUnlockSecret = rawLocalUnlockSecret;
      }
    }
    return c.json(payload);
  });

  app.post("/api/local-unlock", async (c) => {
    if (portKind !== "remote") {
      return c.json({ ok: false, error: "local unlock is only needed on the remote Tailscale port" }, 403);
    }
    c.header("Cache-Control", "no-store");
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const authMethod = String(c.get("authMethod" as never) ?? "");
    if (!deviceId || authMethod !== "bearer") {
      return c.json({ ok: false, error: "paired native Bearer authentication is required for local unlock" }, 403);
    }
    const now = Date.now();
    for (const [k, list] of localUnlockFailuresByDevice) {
      const fresh = list.filter((ts) => now - ts <= CLAIM_WINDOW_MS);
      if (fresh.length === 0) localUnlockFailuresByDevice.delete(k);
      else localUnlockFailuresByDevice.set(k, fresh);
    }
    const fails = localUnlockFailuresByDevice.get(deviceId) ?? [];
    if (fails.length >= MAX_CLAIM_FAILURES) {
      return c.json({ ok: false, error: "Too many failed unlock attempts. Try again in a few minutes." }, 429);
    }
    const attemptTs = Date.now();
    fails.push(attemptTs);
    localUnlockFailuresByDevice.set(deviceId, fails);
    const releaseSlot = () => {
      const cur = localUnlockFailuresByDevice.get(deviceId);
      if (!cur) return;
      const idx = cur.indexOf(attemptTs);
      if (idx >= 0) cur.splice(idx, 1);
      if (cur.length === 0) localUnlockFailuresByDevice.delete(deviceId);
    };

    // F-C2: Snapshot monotonic revoke generation BEFORE awaiting the request body so a concurrent
    // lock (DELETE /api/local-unlock) or device forget cannot be overwritten by an in-flight unlock.
    const startGeneration = getRevokeGeneration(deviceId);

    const body = await c.req.json().catch(() => ({}));
    const decoded = Schema.decodeUnknownEither(LocalUnlockRequest)(body ?? {});
    if (decoded._tag === "Left") {
      releaseSlot();
      return c.json({ ok: false, error: "invalid local unlock payload" }, 400);
    }
    if (getRevokeGeneration(deviceId) !== startGeneration) {
      releaseSlot();
      return c.json(
        { ok: false, locked: true, error: "Local unlock was revoked while this request was in flight." },
        409
      );
    }

    // Lean Security: paired native Bearer auth over Tailscale suffices by default without
    // forcing biometric step-up. When strict requireHardwareKeys is explicitly enabled, keep biometric
    // step-up enforcement; if a legacy device supplies localUnlockSecret, still validate it.
    if (cfg.security?.requireHardwareKeys) {
      const bio = requireRemoteBiometricStepUp(c, portKind, hardwareAuth);
      if (!bio.ok || !bio.verified) {
        return c.json(
          {
            ok: false,
            reason: !bio.ok ? bio.reason : "biometric_required",
            error: !bio.ok ? bio.error : "Verified biometric step-up signature is required for local unlock.",
          },
          403
        );
      }
    }
    const rawSecret = typeof decoded.right.localUnlockSecret === "string" ? decoded.right.localUnlockSecret.trim() : "";
    if (rawSecret) {
      if (rawSecret.length < 16 || rawSecret.length > 256 || !store.verifyLocalUnlockSecret(deviceId, rawSecret)) {
        return c.json({ ok: false, error: "invalid localUnlockSecret" }, 403);
      }
    }
    releaseSlot();

    pruneLocalUnlockTokens();
    const perDevice = Array.from(localUnlockTokens.entries())
      .filter(([, v]) => v.deviceId === deviceId)
      .sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    while (perDevice.length >= MAX_UNLOCK_TOKENS_PER_DEVICE) {
      const oldest = perDevice.shift();
      if (oldest) localUnlockTokens.delete(oldest[0]);
    }
    const rawUnlockToken = crypto.randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + LOCAL_UNLOCK_TTL_MS;
    localUnlockTokens.set(hashDeviceKey(rawUnlockToken), { deviceId, expiresAt });
    store.logEvent(
      "local_unlock",
      null,
      `Face-ID local unlock granted for ${deviceId}`,
      {
        deviceId,
        expiresAt,
      },
      { deviceId, portKind, isPrivate: false }
    );
    return c.json({ ok: true, localUnlockToken: rawUnlockToken, expiresAt });
  });

  app.delete("/api/local-unlock", (c) => {
    if (portKind !== "remote") {
      return c.json({ ok: false, error: "local unlock is only used on the remote Tailscale port" }, 403);
    }
    c.header("Cache-Control", "no-store");
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    if (!deviceId) {
      return c.json({ ok: false, error: "paired device required" }, 403);
    }
    revokeLocalUnlockForDevice(deviceId);
    store.logEvent(
      "local_lock",
      null,
      `Local unlock revoked for ${deviceId}`,
      { deviceId },
      { deviceId, portKind, isPrivate: false }
    );
    return c.json({ ok: true, locked: true });
  });

  return {
    pruneLocalUnlockTokens,
    isLocalLockModeOff,
    isModeOffUnlockedForDevice,
    verifyLocalUnlockHeader,
    createExplicitUnlockCheck,
    createLocalUnlockCheck,
    isRequestLocalUnlocked,
    getRequestUnlockHash,
    isUnlockHashActive,
    getRevokeGeneration,
    revokeLocalUnlockForDevice,
    revokeAllLocalUnlocks,
  };
}
