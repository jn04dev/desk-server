import crypto from "node:crypto";
import { hashDeviceKey, timingSafeEqualHex, type PairedDevice } from "./guard.js";
import type { EventStoreApi } from "../store/sqlite.js";

const P256_SPKI_PREFIX = Buffer.from(
  "3059301306072a8648ce3d020106082a8648ce3d030107034200",
  "hex"
);

export const AUTH_CHALLENGE_TTL_MS = 60_000;
export const DEVICE_SESSION_TTL_MS = 15 * 60 * 1000;
const EXPIRED_SESSION_GRACE_MS = 60 * 60 * 1000;
const MAX_ACTIVE_CHALLENGES = 1024;
const MAX_CHALLENGES_PER_DEVICE = 16;
const MAX_UNAUTH_CHALLENGES_PER_DEVICE = 8;
const MAX_SESSIONS_PER_DEVICE = 8;
const PRUNE_SESSIONS_MIN_INTERVAL_MS = 30_000;

export const BIOMETRIC_CHALLENGE_HEADER = "x-desk-biometric-challenge";
export const BIOMETRIC_SIGNATURE_HEADER = "x-desk-biometric-signature";

function decodeBase64Flexible(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (!/^[A-Za-z0-9+/_-]+=*$/.test(trimmed)) return null;
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  try {
    const buf = Buffer.from(normalized + "=".repeat(padLen), "base64");
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

/**
 * Validates and canonicalizes an ECDSA P-256 public key to standard base64 DER SPKI.
 * Accepts base64/base64url DER SPKI (matching Apple CryptoKit `derRepresentation.base64EncodedString()`)
 * or raw 65-byte uncompressed SEC1 point (`0x04 || X || Y`).
 */
export function normalizeP256PublicKeySpkiBase64(raw: string): string | null {
  const decoded = decodeBase64Flexible(raw);
  if (!decoded) return null;

  let spkiDer: Buffer;
  if (decoded.length === 65 && decoded[0] === 0x04) {
    spkiDer = Buffer.concat([P256_SPKI_PREFIX, decoded]);
  } else if (decoded.length >= 80 && decoded.length <= 140) {
    spkiDer = decoded;
  } else {
    return null;
  }

  try {
    const keyObj = crypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
    if (keyObj.asymmetricKeyType !== "ec") return null;
    if (keyObj.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
    const exported = keyObj.export({ format: "der", type: "spki" });
    return Buffer.from(exported).toString("base64");
  } catch {
    return null;
  }
}

/**
 * Verifies an ECDSA P-256 SHA-256 signature in either IEEE P1363 64-byte `r || s`
 * (Apple CryptoKit `rawRepresentation`, primary) or ASN.1 DER format.
 */
export function verifyEs256Signature(
  spkiBase64: string,
  message: string,
  signatureBase64: string
): boolean {
  const spkiBuf = decodeBase64Flexible(spkiBase64);
  const sigBuf = decodeBase64Flexible(signatureBase64);
  if (!spkiBuf || !sigBuf) return false;
  try {
    const keyObj = crypto.createPublicKey({ key: spkiBuf, format: "der", type: "spki" });
    if (keyObj.asymmetricKeyType !== "ec" || keyObj.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
      return false;
    }
    const payload = Buffer.from(message, "utf8");
    if (sigBuf.length === 64) {
      return crypto.verify("sha256", payload, { key: keyObj, dsaEncoding: "ieee-p1363" }, sigBuf);
    }
    if (sigBuf.length >= 8 && sigBuf.length <= 80 && sigBuf[0] === 0x30) {
      return crypto.verify("sha256", payload, { key: keyObj, dsaEncoding: "der" }, sigBuf);
    }
    return false;
  } catch {
    return false;
  }
}

interface StoredChallenge {
  readonly deviceId: string;
  readonly nonce: string;
  readonly expiresAt: number;
  readonly authenticated: boolean;
}

interface StoredSession {
  readonly deviceId: string;
  readonly deviceKeyHash: string;
  readonly expiresAt: number;
}

export type SessionTokenLookupResult =
  | { readonly status: "valid"; readonly device: PairedDevice; readonly expiresAt: number }
  | { readonly status: "expired" }
  | { readonly status: "unknown" };

export type BiometricStepUpResult =
  | { readonly ok: true; readonly verified: boolean }
  | { readonly ok: false; readonly status: 403; readonly reason: string; readonly error: string };

export interface HardwareAuthController {
  readonly issueChallenge: (
    deviceId: string,
    opts?: { readonly authenticated?: boolean }
  ) => { readonly ok: true; readonly challengeId: string; readonly nonce: string; readonly expiresAt: number } | { readonly ok: false; readonly status: number; readonly error: string };

  readonly exchangeDeviceSession: (input: {
    readonly deviceId: string;
    readonly challengeId: string;
    readonly signature: string;
  }) => { readonly ok: true; readonly sessionToken: string; readonly expiresAt: number } | { readonly ok: false; readonly status: number; readonly error: string };

  readonly lookupSessionToken: (rawToken: string) => SessionTokenLookupResult;

  readonly verifyBiometricStepUp: (input: {
    readonly deviceId: string | null;
    readonly deviceSource?: "sqlite" | "legacy_v1" | null;
    readonly isLegacyDeviceActive?: () => boolean;
    readonly challengeId: string | undefined;
    readonly signature: string | undefined;
    readonly method: string;
    readonly paths: ReadonlyArray<string>;
  }) => BiometricStepUpResult;

  readonly deviceHasBiometricKey: (deviceId: string | null) => boolean;
  readonly revokeDevice: (deviceId: string) => void;
  readonly prune: () => void;
}

export function createHardwareAuthController(opts: {
  readonly store: EventStoreApi;
  readonly requireHardwareKeys?: boolean;
  readonly challengeTtlMs?: number;
  readonly sessionTtlMs?: number;
  readonly now?: () => number;
}): HardwareAuthController {
  const { store } = opts;
  const requireHardwareKeys = opts.requireHardwareKeys === true;
  const challengeTtlMs = opts.challengeTtlMs ?? AUTH_CHALLENGE_TTL_MS;
  const sessionTtlMs = opts.sessionTtlMs ?? DEVICE_SESSION_TTL_MS;
  const now = opts.now ?? (() => Date.now());

  const challenges = new Map<string, StoredChallenge>();
  let lastSessionPruneMs = 0;

  const prune = (forceSessionPrune = false) => {
    const ts = now();
    for (const [id, ch] of challenges) {
      if (ch.expiresAt <= ts) challenges.delete(id);
    }
    if (forceSessionPrune || ts - lastSessionPruneMs >= PRUNE_SESSIONS_MIN_INTERVAL_MS) {
      lastSessionPruneMs = ts;
      store.pruneDeviceSessions(ts, EXPIRED_SESSION_GRACE_MS);
    }
  };

  const getActiveDevice = (deviceId: string): PairedDevice | null => {
    const dev = store.getDeviceById(deviceId);
    if (!dev || dev.expiresAt <= now()) return null;
    return dev;
  };

  const consumeChallenge = (challengeId: string, expectedDeviceId: string): StoredChallenge | null => {
    prune();
    const cleanId = challengeId.trim();
    if (!cleanId) return null;
    const ch = challenges.get(cleanId);
    if (!ch) return null;
    // Always consume atomically on lookup attempt so replay or cross-device probing burns the challenge.
    challenges.delete(cleanId);
    if (ch.expiresAt <= now() || ch.deviceId !== expectedDeviceId) {
      return null;
    }
    return ch;
  };

  return {
    prune,

    issueChallenge(deviceId, issueOpts) {
      prune();
      const authenticated = issueOpts?.authenticated !== false;
      const cleanId = deviceId.trim();
      const dev = getActiveDevice(cleanId);
      if (!dev) {
        return { ok: false, status: 403, error: "device is not paired or has expired" };
      }
      if (!dev.devicePublicKey && !dev.biometricPublicKey) {
        return {
          ok: false,
          status: 400,
          error: "device has no registered hardware public keys",
        };
      }

      // Astra R2 MEDIUM #1: Partition challenge eviction by provenance so unauthenticated requests
      // can NEVER evict an authenticated device's pending session or biometric challenges.
      const cap = authenticated ? MAX_CHALLENGES_PER_DEVICE : MAX_UNAUTH_CHALLENGES_PER_DEVICE;
      const perBucket = Array.from(challenges.entries())
        .filter(([, c]) => c.deviceId === dev.id && c.authenticated === authenticated)
        .sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      while (perBucket.length >= cap) {
        const oldest = perBucket.shift();
        if (oldest) challenges.delete(oldest[0]);
      }
      while (challenges.size >= MAX_ACTIVE_CHALLENGES) {
        const unauthOldest = Array.from(challenges.entries()).find(([, c]) => !c.authenticated);
        const evictKey = unauthOldest?.[0] ?? (authenticated ? challenges.keys().next().value : undefined);
        if (evictKey !== undefined) challenges.delete(evictKey);
        else return { ok: false, status: 429, error: "challenge queue full; retry shortly" };
      }

      const challengeId = `ch-${crypto.randomBytes(16).toString("hex")}`;
      const nonce = crypto.randomBytes(32).toString("base64url");
      const expiresAt = now() + challengeTtlMs;
      challenges.set(challengeId, { deviceId: dev.id, nonce, expiresAt, authenticated });
      return { ok: true, challengeId, nonce, expiresAt };
    },

    exchangeDeviceSession({ deviceId, challengeId, signature }) {
      const cleanId = deviceId.trim();
      const dev = getActiveDevice(cleanId);
      if (!dev || !dev.devicePublicKey) {
        return { ok: false, status: 403, error: "device is not enrolled with a hardware P-256 device key" };
      }
      const ch = consumeChallenge(challengeId, dev.id);
      if (!ch) {
        return { ok: false, status: 403, error: "challenge is invalid, already used, or expired" };
      }
      const message = `${challengeId.trim()}:${ch.nonce}:${dev.id}`;
      if (!verifyEs256Signature(dev.devicePublicKey, message, signature)) {
        return { ok: false, status: 403, error: "invalid device challenge signature" };
      }

      const sessionToken = crypto.randomBytes(32).toString("base64url");
      const tokenHash = hashDeviceKey(sessionToken);
      const expiresAt = now() + sessionTtlMs;
      store.upsertDeviceSession(tokenHash, dev.id, dev.keyHash, expiresAt, MAX_SESSIONS_PER_DEVICE);
      store.touchDevice(dev.id);
      return { ok: true, sessionToken, expiresAt };
    },

    lookupSessionToken(rawToken) {
      if (!rawToken) return { status: "unknown" };
      prune();
      const wantHash = hashDeviceKey(rawToken);
      const matched = store.getDeviceSessionByHash(wantHash);
      if (!matched) {
        return { status: "unknown" };
      }
      const dev = getActiveDevice(matched.deviceId);
      if (!dev || !timingSafeEqualHex(dev.keyHash, matched.deviceKeyHash)) {
        return { status: "unknown" };
      }
      if (matched.expiresAt <= now()) {
        return { status: "expired" };
      }
      return { status: "valid", device: dev, expiresAt: matched.expiresAt };
    },

    verifyBiometricStepUp({
      deviceId,
      deviceSource,
      isLegacyDeviceActive,
      challengeId,
      signature,
      method,
      paths,
    }) {
      if (!deviceId) {
        return {
          ok: false,
          status: 403,
          reason: "biometric_required",
          error: "Paired device identity is required for biometric verification.",
        };
      }
      // Astra R2 HIGH #2: Only allow legacy exemption for an explicitly verified, currently-active
      // legacy_v1 device (never for a missing, revoked, or expired SQLite device!).
      if (deviceSource === "legacy_v1") {
        if (requireHardwareKeys) {
          return {
            ok: false,
            status: 403,
            reason: "hardware_key_required",
            error: "Hardware biometric key enrollment is required. Re-pair this device.",
          };
        }
        if (isLegacyDeviceActive && !isLegacyDeviceActive()) {
          return {
            ok: false,
            status: 403,
            reason: "device_revoked",
            error: "Legacy paired device was revoked or expired.",
          };
        }
        return { ok: true, verified: false };
      }

      const dev = getActiveDevice(deviceId);
      if (!dev) {
        return {
          ok: false,
          status: 403,
          reason: "device_revoked",
          error: "Paired device is revoked or expired.",
        };
      }
      if (!dev.biometricPublicKey) {
        // Astra R2 HIGH #1: Reject partial hardware enrollment (devicePublicKey present without biometricPublicKey)
        // as well as keyless devices when requireHardwareKeys is enabled.
        if (dev.devicePublicKey || requireHardwareKeys) {
          return {
            ok: false,
            status: 403,
            reason: "hardware_key_required",
            error: "Hardware biometric key enrollment is required. Re-pair this device.",
          };
        }
        return { ok: true, verified: false };
      }
      const cleanChallengeId = (challengeId ?? "").trim();
      const cleanSig = (signature ?? "").trim();
      if (!cleanChallengeId || !cleanSig) {
        return {
          ok: false,
          status: 403,
          reason: "biometric_required",
          error: "Fresh biometric step-up signature (X-Desk-Biometric-Challenge / X-Desk-Biometric-Signature) is required.",
        };
      }
      const ch = consumeChallenge(cleanChallengeId, dev.id);
      if (!ch) {
        return {
          ok: false,
          status: 403,
          reason: "biometric_invalid",
          error: "Biometric challenge is invalid, already used, or expired.",
        };
      }
      const upperMethod = method.toUpperCase();
      const candidatePaths = Array.from(new Set(paths.filter((p) => p.length > 0)));
      const valid = candidatePaths.some((p) =>
        verifyEs256Signature(dev.biometricPublicKey!, `${cleanChallengeId}:${ch.nonce}:${upperMethod}:${p}`, cleanSig)
      );
      if (!valid) {
        return {
          ok: false,
          status: 403,
          reason: "biometric_invalid",
          error: "Biometric step-up signature verification failed.",
        };
      }
      return { ok: true, verified: true };
    },

    deviceHasBiometricKey(deviceId) {
      if (!deviceId) return false;
      const dev = getActiveDevice(deviceId);
      return Boolean(dev?.biometricPublicKey);
    },

    revokeDevice(deviceId) {
      for (const [id, ch] of Array.from(challenges.entries())) {
        if (ch.deviceId === deviceId) challenges.delete(id);
      }
      store.deleteDeviceSessionsForDevice(deviceId);
    },
  };
}
