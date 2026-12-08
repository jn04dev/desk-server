import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Context, Data, Effect, Layer } from "effect";
import { TICKET_PREFIX, VOICE_SUBPROTOCOL } from "@desk-v2/schema";
import type { TailnetConfig } from "../config.js";

export type PortKind = "local" | "remote";

export interface PairedDevice {
  readonly id: string;
  readonly label: string;
  readonly keyHash: string;
  readonly localUnlockHash?: string | null;
  readonly devicePublicKey?: string | null;
  readonly biometricPublicKey?: string | null;
  readonly keyAlgorithm?: string | null;
  readonly pairedAt: number;
  readonly lastUsedAt: number;
  readonly expiresAt: number;
  readonly source?: "sqlite" | "legacy_v1";
}

export interface DeviceLookup {
  lookupByRawKey(rawKey: string): PairedDevice | null;
  lookupSessionToken?(
    rawToken: string
  ):
    | { readonly status: "valid"; readonly device: PairedDevice; readonly expiresAt: number }
    | { readonly status: "expired" }
    | { readonly status: "unknown" };
  getDeviceById?(id: string): PairedDevice | null;
  isDeviceActive?(
    deviceId: string,
    source?: "sqlite" | "legacy_v1",
    expectedTokenHash?: string | null
  ): boolean;
}

export class GuardRefusal extends Data.TaggedError("GuardRefusal")<{
  readonly status: number;
  readonly reason: string;
}> {}

export interface AuthContext {
  readonly portKind: PortKind;
  readonly origin: string; // "local" on local port, or device.id on remote port
  readonly isHttps: boolean;
  readonly deviceId: string | null;
  readonly wsTicket: string | null;
  readonly authMethod?: "local" | "cookie" | "bearer" | "unpaired";
  readonly deviceSource?: "sqlite" | "legacy_v1" | null;
  readonly deviceTokenHash?: string | null;
}

const TICKET_HEX_RE = /^[0-9a-f]{32,128}$/;
const WS_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
const BEARER_RE = /^Bearer\s+([A-Za-z0-9._~+/-]{16,256})$/i;
const FILE_PREVIEW_VIEW_PATH_RE = /^\/api\/files\/view\/[0-9a-f]{64}(?:\/.*)?$/;
const FILE_PREVIEW_UNSAFE_ENC_RE = /%(?:2e|2f|5c)|\\/i;

function isSafeFilePreviewViewPath(reqPath: string): boolean {
  const pathOnly = reqPath.split("?")[0] ?? reqPath;
  if (!FILE_PREVIEW_VIEW_PATH_RE.test(pathOnly)) return false;
  if (FILE_PREVIEW_UNSAFE_ENC_RE.test(pathOnly)) return false;
  const segments = pathOnly.split("/");
  return !segments.some((seg) => seg === "." || seg === "..");
}

function header(headers: Record<string, string | string[] | undefined>, name: string): string {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== lower) continue;
    if (Array.isArray(v)) return v.join(", ");
    return v ?? "";
  }
  return "";
}

function extractSingleNamedCookie(cookieHeader: string, cookieName: string): string | null {
  if (!cookieHeader) return null;
  const matches: string[] = [];
  for (const raw of cookieHeader.split(";")) {
    const eq = raw.indexOf("=");
    if (eq < 0) continue;
    const k = raw.slice(0, eq).trim();
    if (k === cookieName) {
      const val = raw.slice(eq + 1).trim();
      if (val) matches.push(val);
    }
  }
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Extract the paired device cookie on the remote port: checks Desk v2's `desk_v2` first,
 * then falls back to Desk v1's already-paired `desk` cookie (refusing duplicate cookie names).
 */
export function extractDeviceCookie(cookieHeader: string, cookieName?: string): string | null {
  if (cookieName) return extractSingleNamedCookie(cookieHeader, cookieName);
  return extractSingleNamedCookie(cookieHeader, "desk_v2") ?? extractSingleNamedCookie(cookieHeader, "desk");
}

/**
 * Extract `Authorization: Bearer <token>` for native iOS clients (URLSession / URLSessionWebSocketTask).
 */
export function extractBearerToken(authHeader: string): string | null {
  if (!authHeader) return null;
  const m = BEARER_RE.exec(authHeader.trim());
  return m ? m[1]! : null;
}

/**
 * Resolve remote paired device credentials from either `Authorization: Bearer <token>` or paired Cookie.
 * Refuses ambiguous requests that present two different credentials simultaneously.
 */
export function extractRemoteDeviceCredential(
  headers: Record<string, string | string[] | undefined>
): { rawKey: string; via: "bearer" | "cookie" } | { conflict: true } | null {
  const authRaw = header(headers, "authorization");
  const hasAuthHeader = authRaw.trim().length > 0;
  const bearer = hasAuthHeader ? extractBearerToken(authRaw) : null;
  if (hasAuthHeader && !bearer) {
    return { conflict: true };
  }
  const cookieKey = extractDeviceCookie(header(headers, "cookie"));
  if (bearer && cookieKey && bearer !== cookieKey) {
    return { conflict: true };
  }
  if (bearer) return { rawKey: bearer, via: "bearer" };
  if (cookieKey) return { rawKey: cookieKey, via: "cookie" };
  return null;
}

const V1_DEVICES_MAX_BYTES = 64 * 1024;

/**
 * Read-only compatibility bridge for already-paired Desk v1 devices in <deskV1StateDir>/web/devices.json.
 * Enforces O_NOFOLLOW, regular file, current user uid, mode 0600, <= 64 KiB, constant-time SHA-256 compare.
 */
export function createDeskV1DeviceLookup(deskV1StateDir: string, primary: DeviceLookup): DeviceLookup {
  const v1Path = path.join(deskV1StateDir, "web", "devices.json");

  const readV1Devices = (): ReadonlyArray<PairedDevice> => {
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0);
    let fd: number;
    try {
      fd = fs.openSync(v1Path, flags);
    } catch {
      return [];
    }
    let text: string;
    try {
      const st = fs.fstatSync(fd);
      const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
      if (!st.isFile() || st.uid !== uid || (st.mode & 0o777) !== 0o600 || st.size > V1_DEVICES_MAX_BYTES) {
        return [];
      }
      const buf = Buffer.alloc(st.size);
      const n = fs.readSync(fd, buf, 0, st.size, 0);
      text = buf.subarray(0, n).toString("utf8");
    } catch {
      return [];
    } finally {
      fs.closeSync(fd);
    }

    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      return [];
    }
    const list = (doc as { devices?: unknown })?.devices;
    if (!Array.isArray(list)) return [];

    const out: PairedDevice[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const r = entry as Record<string, unknown>;
      if (
        typeof r.id !== "string" ||
        typeof r.label !== "string" ||
        typeof r.sha256 !== "string" ||
        typeof r.expires !== "number" ||
        !Number.isFinite(r.expires)
      ) {
        continue;
      }
      out.push({
        id: r.id,
        label: r.label,
        keyHash: r.sha256,
        pairedAt: typeof r.created === "number" ? Math.round(r.created * 1000) : 0,
        lastUsedAt: typeof r.last_used === "number" ? Math.round(r.last_used * 1000) : 0,
        expiresAt: Math.round(r.expires * 1000),
        source: "legacy_v1",
      });
    }
    return out;
  };

  const lookupV1 = (rawKey: string): PairedDevice | null => {
    if (!rawKey) return null;
    const wantHash = hashDeviceKey(rawKey);
    let found: PairedDevice | null = null;
    for (const dev of readV1Devices()) {
      if (timingSafeEqualHex(dev.keyHash, wantHash)) {
        found = dev;
      }
    }
    return found;
  };

  return {
    lookupByRawKey(rawKey) {
      const sq = primary.lookupByRawKey(rawKey);
      if (sq) return sq.source ? sq : { ...sq, source: "sqlite" };
      return lookupV1(rawKey);
    },
    lookupSessionToken: primary.lookupSessionToken
      ? (rawToken) => primary.lookupSessionToken!(rawToken)
      : undefined,
    getDeviceById: primary.getDeviceById
      ? (id) => primary.getDeviceById!(id)
      : undefined,
    isDeviceActive(deviceId, source, expectedTokenHash) {
      if (!deviceId) return false;
      const nowMs = Date.now();
      const matchesV1 = () =>
        readV1Devices().some(
          (d) =>
            d.id === deviceId &&
            d.expiresAt > nowMs &&
            (!expectedTokenHash || timingSafeEqualHex(d.keyHash, expectedTokenHash))
        );
      if (source === "legacy_v1") {
        return matchesV1();
      }
      const inPrimary = Boolean(primary.isDeviceActive?.(deviceId, "sqlite", expectedTokenHash));
      if (source === "sqlite") return inPrimary;
      return inPrimary || matchesV1();
    },
  };
}

export function buildDeviceCookie(deviceKey: string, isHttps: boolean, maxAgeDays = 30): string {
  const maxAge = Math.max(1, Math.floor(maxAgeDays)) * 86400;
  const secure = isHttps ? "; Secure" : "";
  return `desk_v2=${deviceKey}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`;
}

export function hashDeviceKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function allowedRemoteOrigins(tailnet: TailnetConfig): ReadonlySet<string> {
  if (!tailnet.host) return new Set();
  if (tailnet.https) {
    return new Set([`https://${tailnet.host}`]);
  }
  return new Set([`https://${tailnet.host}`, `http://${tailnet.host}`]);
}

export function extractWsTicket(protocolHeader: string): string | null {
  if (!protocolHeader) return null;
  const tokens = protocolHeader
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!tokens.includes(VOICE_SUBPROTOCOL)) return null;
  const tickets = tokens.filter((t) => t.startsWith(TICKET_PREFIX));
  if (tickets.length !== 1) return null;
  const hex = tickets[0]!.slice(TICKET_PREFIX.length);
  return TICKET_HEX_RE.test(hex) ? hex : null;
}

export interface SecurityGuardApi {
  readonly checkHttp: (
    portKind: PortKind,
    method: string,
    path: string,
    headers: Record<string, string | string[] | undefined>,
    devices?: DeviceLookup
  ) => Effect.Effect<AuthContext, GuardRefusal>;

  readonly checkWsUpgrade: (
    portKind: PortKind,
    path: string,
    headers: Record<string, string | string[] | undefined>,
    requireTicket: boolean,
    devices?: DeviceLookup
  ) => Effect.Effect<AuthContext, GuardRefusal>;

  readonly isHttpsRequest: (
    headers: Record<string, string | string[] | undefined>
  ) => boolean;

  readonly isDeviceCredentialActive: (
    deviceId: string,
    source: "sqlite" | "legacy_v1",
    devices?: DeviceLookup,
    expectedTokenHash?: string | null
  ) => boolean;
}

export class SecurityGuard extends Context.Tag("@desk-v2/SecurityGuard")<
  SecurityGuard,
  SecurityGuardApi
>() {}

export function makeSecurityGuard(opts: {
  localPort: number;
  devOrigins: ReadonlyArray<string>;
  tailnet: TailnetConfig;
  requireHardwareKeys?: boolean;
}): SecurityGuardApi {
  const localAllowedOrigins = new Set<string>([
    `http://127.0.0.1:${opts.localPort}`,
    `http://localhost:${opts.localPort}`,
    ...opts.devOrigins,
  ]);
  const localAllowedHosts = new Set<string>([
    `127.0.0.1:${opts.localPort}`,
    `localhost:${opts.localPort}`,
    ...opts.devOrigins
      .map((o) => {
        try {
          return new URL(o).host.toLowerCase();
        } catch {
          return "";
        }
      })
      .filter(Boolean),
  ]);
  const remoteOrigins = allowedRemoteOrigins(opts.tailnet);
  const remoteLogins = new Set(opts.tailnet.logins.map((l) => l.trim().toLowerCase()));

  const checkHost = (portKind: PortKind, rawHost: string): GuardRefusal | null => {
    const h = rawHost.trim().toLowerCase();
    if (!h) {
      return new GuardRefusal({ status: 403, reason: "Host header is required" });
    }
    if (portKind === "local") {
      if (opts.localPort === 0) {
        if (/^(?:127\.0\.0\.1|localhost):\d{1,5}$/.test(h)) return null;
      } else if (localAllowedHosts.has(h)) {
        return null;
      }
      return new GuardRefusal({ status: 403, reason: "Host header is not an allowed loopback address" });
    }
    const tailHost = opts.tailnet.host.trim().toLowerCase();
    if (tailHost && (h === tailHost || h === `${tailHost}:443` || h === `${tailHost}:80`)) {
      return null;
    }
    if (opts.tailnet.port === 0 && /^127\.0\.0\.1:\d{1,5}$/.test(h)) return null;
    if (h === `127.0.0.1:${opts.tailnet.port}`) return null;
    return new GuardRefusal({ status: 403, reason: "Host header does not match configured Tailscale host" });
  };

  const isHttpsRequest = (headers: Record<string, string | string[] | undefined>): boolean => {
    const origin = header(headers, "origin").trim();
    if (opts.tailnet.https) return true;
    const hasTailscaleLogin = header(headers, "tailscale-user-login").trim().length > 0;
    if (opts.tailnet.enabled && hasTailscaleLogin) {
      const xfProto = header(headers, "x-forwarded-proto").split(",")[0]?.trim().toLowerCase() ?? "";
      if (xfProto === "https") return true;
    }
    return Boolean(opts.tailnet.host && origin === `https://${opts.tailnet.host}`);
  };

  const refuseFunnel = (headers: Record<string, string | string[] | undefined>): GuardRefusal | null => {
    const funnel = header(headers, "tailscale-funnel-request");
    if (funnel !== "") {
      return new GuardRefusal({ status: 403, reason: "Tailscale Funnel requests are refused" });
    }
    return null;
  };

  const checkLocalOrigin = (origin: string, requirePresent: boolean): GuardRefusal | null => {
    if (!origin) {
      return requirePresent
        ? new GuardRefusal({ status: 403, reason: "Origin header is required" })
        : null;
    }
    if (opts.localPort === 0 && /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}$/.test(origin)) {
      return null;
    }
    if (!localAllowedOrigins.has(origin)) {
      return new GuardRefusal({ status: 403, reason: "Origin is not allowed on local Desk port" });
    }
    return null;
  };

  const checkRemoteCommon = (
    headers: Record<string, string | string[] | undefined>,
    requireDevice: boolean,
    requireOriginPresent: boolean,
    devices?: DeviceLookup,
    allowNativeClaimWithoutOrigin = false,
    allowPairingBootstrapToken = false
  ): { device: PairedDevice | null; isHttps: boolean; authMethod: "cookie" | "bearer" | "unpaired" } | GuardRefusal => {
    const funnel = refuseFunnel(headers);
    if (funnel) return funnel;

    if (header(headers, "x-desk-token") !== "") {
      return new GuardRefusal({ status: 403, reason: "page token is refused on remote port" });
    }

    // SECURITY (S7): The remote listener binds strictly to 127.0.0.1:<tailnet.port> and relies on
    // Tailscale Serve being the ONLY reverse proxy forwarding to that loopback port.
    // Every remote mutation (except single-use POST /api/claim and signed auth handshake routes)
    // and every snapshot/API read additionally requires a valid paired device credential.
    const login = header(headers, "tailscale-user-login").trim().toLowerCase();
    if (!login || !remoteLogins.has(login)) {
      return new GuardRefusal({ status: 403, reason: "Tailscale-User-Login is not authorized" });
    }

    const cred = extractRemoteDeviceCredential(headers);
    if (cred && "conflict" in cred) {
      return new GuardRefusal({ status: 403, reason: "malformed or conflicting authentication credentials" });
    }

    let device: PairedDevice | null = null;
    let authMethod: "cookie" | "bearer" | "unpaired" = "unpaired";
    if (requireDevice || (allowPairingBootstrapToken && cred && devices)) {
      if (!cred || !devices) {
        return new GuardRefusal({ status: 403, reason: "paired device cookie or Bearer token is required" });
      }
      const sessionRes = devices.lookupSessionToken?.(cred.rawKey);
      if (sessionRes && sessionRes.status === "valid") {
        device = sessionRes.device;
        authMethod = cred.via;
      } else if (sessionRes && sessionRes.status === "expired") {
        if (!allowPairingBootstrapToken) {
          return new GuardRefusal({
            status: 401,
            reason: "device session token expired; re-authenticate via POST /api/auth/session",
          });
        }
        // On /api/auth/challenge and /api/auth/session, ignore an expired session Bearer so the
        // client can fall through to body deviceId / pairing exchange without a 401 refresh loop.
      } else {
        device = devices.lookupByRawKey(cred.rawKey);
        if (!device) {
          if (allowPairingBootstrapToken) {
            // On signed handshake routes (/api/auth/challenge, /api/auth/session), treat an unknown
            // bearer (such as an already-pruned/evicted session token) as unauthenticated so the
            // client can self-heal via body.deviceId + ES256 signature under the unauth rate limit.
          } else {
            return new GuardRefusal({ status: 403, reason: "device is not paired or has expired" });
          }
        } else if (device.expiresAt <= Date.now()) {
          return new GuardRefusal({ status: 403, reason: "device is not paired or has expired" });
        } else {
          // S1: If this device enrolled a hardware P-256 devicePublicKey, refuse static pairing tokens
          // on normal API/WS routes with HTTP 401 so clients exchange a signed challenge at /api/auth/session.
          if (!allowPairingBootstrapToken) {
            if (device.devicePublicKey) {
              return new GuardRefusal({
                status: 401,
                reason: "hardware device session required; sign challenge at POST /api/auth/session",
              });
            }
            if (opts.requireHardwareKeys) {
              return new GuardRefusal({
                status: 403,
                reason: "hardware P-256 device key is required; re-pair this device",
              });
            }
          }
          authMethod = cred.via;
        }
      }
    }

    const origin = header(headers, "origin").trim();
    const hasCookieHeader = header(headers, "cookie").trim().length > 0;
    const hasSecFetch =
      header(headers, "sec-fetch-site").trim().length > 0 ||
      header(headers, "sec-fetch-mode").trim().length > 0 ||
      header(headers, "sec-fetch-dest").trim().length > 0;
    const isBearerNative = authMethod === "bearer" && !hasCookieHeader;
    const isNativeClaim = allowNativeClaimWithoutOrigin && !hasCookieHeader && !hasSecFetch;

    if (!origin) {
      if (requireOriginPresent && !isBearerNative && !isNativeClaim) {
        return new GuardRefusal({ status: 403, reason: "Origin header is required on remote mutations and WebSockets" });
      }
    } else if (!remoteOrigins.has(origin)) {
      return new GuardRefusal({ status: 403, reason: "Origin does not match private Tailscale host" });
    }

    return { device, isHttps: isHttpsRequest(headers), authMethod };
  };

  return {
    isHttpsRequest,

    isDeviceCredentialActive(deviceId, source, devices, expectedTokenHash) {
      if (!deviceId || !devices || typeof devices.isDeviceActive !== "function") {
        return false;
      }
      try {
        return devices.isDeviceActive(deviceId, source, expectedTokenHash);
      } catch {
        return false;
      }
    },

    checkHttp(portKind, method, reqPath, headers, devices) {
      const funnel = refuseFunnel(headers);
      if (funnel) return Effect.fail(funnel);

      const badHost = checkHost(portKind, header(headers, "host"));
      if (badHost) return Effect.fail(badHost);

      if (portKind === "local") {
        // Never read Cookie on local port (TN-8).
        const pathOnly = (reqPath.split("?")[0] ?? reqPath).toLowerCase();
        if (pathOnly === "/api/athena" || pathOnly.startsWith("/api/athena/")) {
          if (
            header(headers, "tailscale-user-login").trim() !== "" ||
            header(headers, "x-forwarded-for").trim() !== "" ||
            header(headers, "x-forwarded-host").trim() !== ""
          ) {
            return Effect.fail(
              new GuardRefusal({ status: 403, reason: "ATHENA index endpoints are restricted to local loopback only" })
            );
          }
        }
        const origin = header(headers, "origin").trim();
        const isMutation = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
        const err = checkLocalOrigin(origin, isMutation);
        if (err) return Effect.fail(err);
        return Effect.succeed({
          portKind: "local",
          origin: "local",
          isHttps: false,
          deviceId: null,
          wsTicket: null,
          authMethod: "local",
        });
      }

      const remotePathOnly = (reqPath.split("?")[0] ?? reqPath).toLowerCase();
      if (remotePathOnly === "/api/athena" || remotePathOnly.startsWith("/api/athena/")) {
        return Effect.fail(
          new GuardRefusal({ status: 403, reason: "ATHENA index endpoints are restricted to local loopback only" })
        );
      }

      const isMutation = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
      const isFilePreviewView = !isMutation && isSafeFilePreviewViewPath(reqPath);
      const isKeylessRead =
        !isMutation &&
        (remotePathOnly === "/" ||
          remotePathOnly === "/api/health" ||
          isFilePreviewView);
      const isKeylessClaim = method === "POST" && remotePathOnly === "/api/claim";
      const isAuthHandshake =
        method === "POST" &&
        (remotePathOnly === "/api/auth/challenge" || remotePathOnly === "/api/auth/session");
      const requireDevice = !isKeylessRead && !isKeylessClaim && !isAuthHandshake;
      const res = checkRemoteCommon(
        headers,
        requireDevice,
        isMutation,
        devices,
        isKeylessClaim || isAuthHandshake,
        isAuthHandshake
      );
      if (res instanceof GuardRefusal) return Effect.fail(res);
      return Effect.succeed({
        portKind: "remote",
        origin: res.device ? res.device.id : "remote-unpaired",
        isHttps: res.isHttps,
        deviceId: res.device ? res.device.id : null,
        wsTicket: null,
        authMethod: res.authMethod,
        deviceSource: res.device ? (res.device.source ?? "sqlite") : null,
        deviceTokenHash: res.device ? res.device.keyHash : null,
      });
    },

    checkWsUpgrade(portKind, _reqPath, headers, requireTicket, devices) {
      const funnel = refuseFunnel(headers);
      if (funnel) return Effect.fail(funnel);

      const badHost = checkHost(portKind, header(headers, "host"));
      if (badHost) return Effect.fail(badHost);

      const upgrade = header(headers, "upgrade").trim().toLowerCase();
      const connection = header(headers, "connection").toLowerCase();
      const wsVersion = header(headers, "sec-websocket-version").trim();
      const wsKey = header(headers, "sec-websocket-key").trim();
      if (upgrade !== "websocket" || !connection.includes("upgrade") || wsVersion !== "13" || !WS_KEY_RE.test(wsKey)) {
        return Effect.fail(new GuardRefusal({ status: 426, reason: "valid RFC 6455 WebSocket upgrade required" }));
      }

      let wsTicket: string | null = null;
      if (requireTicket) {
        wsTicket = extractWsTicket(header(headers, "sec-websocket-protocol"));
        if (!wsTicket) {
          return Effect.fail(new GuardRefusal({ status: 403, reason: "valid single-use voice ticket subprotocol required" }));
        }
      }

      if (portKind === "local") {
        const origin = header(headers, "origin").trim();
        const err = checkLocalOrigin(origin, true); // Origin NEVER absent on WebSocket
        if (err) return Effect.fail(err);
        return Effect.succeed({
          portKind: "local",
          origin: "local",
          isHttps: false,
          deviceId: null,
          wsTicket,
          authMethod: "local",
        });
      }

      const res = checkRemoteCommon(headers, true, true, devices);
      if (res instanceof GuardRefusal) return Effect.fail(res);
      return Effect.succeed({
        portKind: "remote",
        origin: res.device!.id,
        isHttps: res.isHttps,
        deviceId: res.device!.id,
        wsTicket,
        authMethod: res.authMethod,
        deviceSource: res.device!.source ?? "sqlite",
        deviceTokenHash: res.device!.keyHash,
      });
    },
  };
}

export const SecurityGuardLive = (opts: {
  localPort: number;
  devOrigins: ReadonlyArray<string>;
  tailnet: TailnetConfig;
  requireHardwareKeys?: boolean;
}) => Layer.succeed(SecurityGuard, makeSecurityGuard(opts));
