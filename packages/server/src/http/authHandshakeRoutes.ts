import { Schema } from "effect";
import type { Context, Hono } from "hono";
import { AuthChallengeRequest, AuthSessionRequest } from "@desk-v2/schema";
import {
  BIOMETRIC_CHALLENGE_HEADER,
  BIOMETRIC_SIGNATURE_HEADER,
  type BiometricStepUpResult,
  type HardwareAuthController,
} from "../security/cryptoAuth.js";
import type { PortKind } from "../security/guard.js";
import type { EventStoreApi } from "../store/sqlite.js";

const HANDSHAKE_WINDOW_MS = 5 * 60 * 1000;
const MAX_HANDSHAKE_FAILURES = 20;

export function extractRequestPathCandidates(c: Context): ReadonlyArray<string> {
  const out: string[] = [];
  try {
    const rawPathname = new URL(c.req.url).pathname;
    if (rawPathname) out.push(rawPathname);
  } catch {
    // fallback to Hono req.path
  }
  if (c.req.path && !out.includes(c.req.path)) {
    out.push(c.req.path);
  }
  return out;
}

export function requireRemoteBiometricStepUp(
  c: Context,
  portKind: PortKind,
  hardwareAuth: HardwareAuthController | undefined,
  opts?: { readonly isLegacyDeviceActive?: (deviceId: string, tokenHash: string | null) => boolean }
): BiometricStepUpResult {
  if (portKind !== "remote") {
    return { ok: true, verified: false };
  }
  if (!hardwareAuth) {
    return {
      ok: false,
      status: 403,
      reason: "biometric_unavailable",
      error: "Hardware biometric authentication controller is unavailable on remote port.",
    };
  }
  const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
  const deviceSource = (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? null;
  const tokenHash = (c.get("authDeviceTokenHash" as never) as string | null) ?? null;
  return hardwareAuth.verifyBiometricStepUp({
    deviceId,
    deviceSource,
    isLegacyDeviceActive:
      deviceSource === "legacy_v1" && deviceId && opts?.isLegacyDeviceActive
        ? () => opts.isLegacyDeviceActive!(deviceId, tokenHash)
        : undefined,
    challengeId: c.req.header(BIOMETRIC_CHALLENGE_HEADER),
    signature: c.req.header(BIOMETRIC_SIGNATURE_HEADER),
    method: c.req.method,
    paths: extractRequestPathCandidates(c),
  });
}

export function registerAuthHandshakeRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly store: EventStoreApi;
    readonly hardwareAuth: HardwareAuthController;
  }
): void {
  const { portKind, store, hardwareAuth } = ctx;
  const failuresByKey = new Map<string, number[]>();
  const unauthChallengesByKey = new Map<string, number[]>();
  const MAX_UNAUTH_CHALLENGES_PER_WINDOW = 20;

  const pruneWindow = (map: Map<string, number[]>, key: string): number[] => {
    const now = Date.now();
    for (const [k, list] of map) {
      const fresh = list.filter((ts) => now - ts <= HANDSHAKE_WINDOW_MS);
      if (fresh.length === 0) map.delete(k);
      else map.set(k, fresh);
    }
    return map.get(key) ?? [];
  };

  const checkRateLimit = (key: string): boolean => pruneWindow(failuresByKey, key).length < MAX_HANDSHAKE_FAILURES;

  const recordFailure = (key: string): void => {
    const list = failuresByKey.get(key) ?? [];
    list.push(Date.now());
    failuresByKey.set(key, list);
  };

  const checkAndRecordUnauthChallenge = (key: string): boolean => {
    const existing = pruneWindow(unauthChallengesByKey, key);
    if (existing.length >= MAX_UNAUTH_CHALLENGES_PER_WINDOW) return false;
    existing.push(Date.now());
    unauthChallengesByKey.set(key, existing);
    return true;
  };

  app.post("/api/auth/challenge", async (c) => {
    if (portKind !== "remote") {
      return c.json({ ok: false, error: "auth challenge is only used on the remote Tailscale port" }, 403);
    }
    c.header("Cache-Control", "no-store");
    const loginKey = (c.req.header("tailscale-user-login") ?? "unknown").trim().toLowerCase() || "unknown";
    const authDeviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    // Astra HIGH #5: Separate authenticated per-device rate limit from unauthenticated per-login limit
    // so an unpaired client under the same Tailscale login cannot lock out paired devices.
    const rateKey = authDeviceId ? `device:${authDeviceId}` : `unauth:${loginKey}`;
    if (!checkRateLimit(rateKey)) {
      return c.json({ ok: false, error: "Too many failed auth attempts. Try again later." }, 429);
    }
    if (!authDeviceId && !checkAndRecordUnauthChallenge(rateKey)) {
      return c.json({ ok: false, error: "Too many unauthenticated challenge requests. Try again later." }, 429);
    }

    const rawBody = await c.req.json().catch(() => ({}));
    const decoded = Schema.decodeUnknownEither(AuthChallengeRequest)(rawBody ?? {});
    if (decoded._tag === "Left") {
      return c.json({ ok: false, error: "invalid auth challenge payload" }, 400);
    }
    const reqDeviceId = decoded.right.deviceId?.trim() || "";
    if (authDeviceId && reqDeviceId && authDeviceId !== reqDeviceId) {
      recordFailure(rateKey);
      return c.json({ ok: false, error: "deviceId does not match authenticated device credential" }, 403);
    }
    const resolvedDeviceId = authDeviceId || reqDeviceId;
    if (!resolvedDeviceId) {
      return c.json({ ok: false, error: "deviceId or paired Bearer credential is required" }, 400);
    }
    const issued = hardwareAuth.issueChallenge(resolvedDeviceId, { authenticated: Boolean(authDeviceId) });
    if (!issued.ok) {
      recordFailure(rateKey);
      return c.json({ ok: false, error: issued.error }, issued.status as 400 | 403);
    }
    return c.json({
      ok: true,
      challengeId: issued.challengeId,
      nonce: issued.nonce,
      expiresAt: issued.expiresAt,
    });
  });

  app.post("/api/auth/session", async (c) => {
    if (portKind !== "remote") {
      return c.json({ ok: false, error: "device session auth is only used on the remote Tailscale port" }, 403);
    }
    c.header("Cache-Control", "no-store");
    const loginKey = (c.req.header("tailscale-user-login") ?? "unknown").trim().toLowerCase() || "unknown";
    const authDeviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const rateKey = authDeviceId ? `device:${authDeviceId}` : `unauth:${loginKey}`;
    if (!checkRateLimit(rateKey)) {
      return c.json({ ok: false, error: "Too many failed auth attempts. Try again later." }, 429);
    }

    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(AuthSessionRequest)(body);
    if (decoded._tag === "Left") {
      return c.json({ ok: false, error: "deviceId, challengeId, and signature are required" }, 400);
    }
    if (authDeviceId && authDeviceId !== decoded.right.deviceId.trim()) {
      recordFailure(rateKey);
      return c.json({ ok: false, error: "deviceId does not match authenticated device credential" }, 403);
    }
    const exchanged = hardwareAuth.exchangeDeviceSession({
      deviceId: decoded.right.deviceId,
      challengeId: decoded.right.challengeId,
      signature: decoded.right.signature,
    });
    if (!exchanged.ok) {
      recordFailure(rateKey);
      return c.json({ ok: false, error: exchanged.error }, exchanged.status as 400 | 403);
    }
    store.logEvent(
      "auth_session_issued",
      null,
      `Issued hardware-bound session for ${decoded.right.deviceId}`,
      {
        deviceId: decoded.right.deviceId,
        expiresAt: exchanged.expiresAt,
      },
      { deviceId: decoded.right.deviceId, portKind, isPrivate: false }
    );
    return c.json({
      ok: true,
      sessionToken: exchanged.sessionToken,
      token: exchanged.sessionToken,
      expiresAt: exchanged.expiresAt,
    });
  });
}
