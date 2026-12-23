import type http from "node:http";
import type { Duplex } from "node:stream";
import { Effect } from "effect";
import WebSocket, { WebSocketServer } from "ws";
import {
  MAX_WS_MESSAGE_BYTES,
  VOICE_SUBPROTOCOL,
  type DeskSnapshot,
  type Space,
} from "@desk-v2/schema";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import {
  parseActiveSpaceParam,
  parseDeskCapabilities,
} from "../snapshotDelta.js";
import type { HardwareAuthController } from "../security/cryptoAuth.js";
import {
  extractRemoteDeviceCredential,
  type DeviceLookup,
  type PortKind,
  type SecurityGuardApi,
} from "../security/guard.js";
import type { VoiceServiceApi } from "../voice/hub.js";
import { extractVoiceClientMeta, extractVoiceRequestedCapabilities } from "../voice/voiceDiagnostics.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";
import {
  createSnapshotBroadcastTracker,
  resolveSnapshotBroadcastScope,
  type SnapshotBroadcastScope,
} from "./snapshotBroadcastDiff.js";
import { handleTerminalWsUpgrade, type TerminalClientMeta } from "./terminalWsHandler.js";
import {
  sendFullSnapshotToPushClient,
  sendUpdateToCapablePushClient,
  type PushClientMeta,
} from "./wsPushDelivery.js";

const MAX_PUSH_WS = 32;
export const DEFAULT_WS_HEARTBEAT_MS = 30_000;
export const DEFAULT_MAX_PUSH_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_PUSH_WS_CONSECUTIVE_DROPS = 20;
export const DEFAULT_MAX_TERMINAL_WS_BUFFERED_BYTES = 1 * 1024 * 1024;
export const DEFAULT_MAX_TERMINAL_WS_CONSECUTIVE_DROPS = 20;

/**
 * Memory-safe RFC 7692 permessage-deflate options for remote JSON/text WebSockets
 * (/api/ws, /api/terminal/:paneId/ws). Disabled on local loopback (`portKind === "local"`).
 * - zlib level 1 minimizes server CPU while preserving >65% JSON/ANSI compression ratio.
 * - clientNoContextTakeover & serverNoContextTakeover reset the deflate/inflate sliding-window state
 *   after each message (disabling cross-message LZ77 context retention across long-lived sockets).
 * - serverMaxWindowBits is omitted (defaults to 15 per RFC 7692) so Apple URLSessionWebSocketTask
 *   on macOS 15+ and iOS 18+ negotiates cleanly without rejecting explicit window-bits params.
 */
export const TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS: WebSocket.PerMessageDeflateOptions = {
  zlibDeflateOptions: { level: 1, memLevel: 7 },
  zlibInflateOptions: { chunkSize: 10 * 1024 },
  clientNoContextTakeover: true,
  serverNoContextTakeover: true,
  concurrencyLimit: 10,
  threshold: 1024,
};

export interface DeskWebSocketsApi {
  readonly broadcastSnapshot: (snap: DeskSnapshot) => void;
  readonly closeUnlockedClientsForDevice: (deviceId: string) => void;
  readonly closeAllUnlockedClients: () => void;
  readonly sweepRevokedSessions: (revokedDeviceId?: string) => void;
  readonly getClientCount: () => number;
  readonly getMaxBufferedBytes: () => number;
  readonly closeAll: () => void;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  const label = status === 426 ? "Upgrade Required" : status === 503 ? "Service Unavailable" : "Forbidden";
  const body = JSON.stringify({ error: reason });
  socket.write(
    `HTTP/1.1 ${status} ${label}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
  );
  socket.destroy();
}

function extractRemoteRawKey(hdrs: Record<string, string | string[] | undefined>): string | null {
  const cred = extractRemoteDeviceCredential(hdrs);
  if (!cred || "conflict" in cred) return null;
  return cred.rawKey;
}

export function attachDeskWebSockets(
  server: http.Server,
  ctx: {
    readonly portKind: PortKind;
    readonly guard: SecurityGuardApi;
    readonly deviceLookup: DeviceLookup;
    readonly herdr: HerdrAdapterApi;
    readonly voice: VoiceServiceApi;
    readonly localUnlock: LocalUnlockController;
    readonly hardwareAuth?: HardwareAuthController;
    readonly isStopping: () => boolean;
    readonly getSnapshot: () => DeskSnapshot;
    readonly clientSnapshot: (
      snap: DeskSnapshot,
      localUnlocked?: boolean,
      opts?: { readonly lazyFeeds?: boolean; readonly activeSpaceKey?: string | null }
    ) => DeskSnapshot;
    readonly findPaneOwner: (paneId: string) => Space | undefined;
    readonly triggerRefresh: () => void;
    readonly heartbeatIntervalMs?: number;
    readonly maxPushClients?: number;
    readonly maxPushBufferedBytes?: number;
    readonly maxPushConsecutiveDrops?: number;
    readonly maxTerminalBufferedBytes?: number;
    readonly maxTerminalConsecutiveDrops?: number;
    readonly volatileTelemetryThrottleMs?: number;
    readonly clock?: () => number;
  }
): DeskWebSocketsApi {
  const { portKind, guard, deviceLookup, herdr, voice, localUnlock } = ctx;
  const clock = ctx.clock ?? (() => Date.now());
  const broadcastTracker = createSnapshotBroadcastTracker({
    volatileTelemetryThrottleMs: ctx.volatileTelemetryThrottleMs,
    clock,
  });
  const maxPushClients = Math.max(1, ctx.maxPushClients ?? MAX_PUSH_WS);
  const maxPushBufferedBytes = Math.max(1024, ctx.maxPushBufferedBytes ?? DEFAULT_MAX_PUSH_WS_BUFFERED_BYTES);
  const maxPushConsecutiveDrops = Math.max(1, ctx.maxPushConsecutiveDrops ?? DEFAULT_MAX_PUSH_WS_CONSECUTIVE_DROPS);
  const maxTerminalBufferedBytes = Math.max(
    1024,
    ctx.maxTerminalBufferedBytes ?? DEFAULT_MAX_TERMINAL_WS_BUFFERED_BYTES
  );
  const maxTerminalConsecutiveDrops = Math.max(
    1,
    ctx.maxTerminalConsecutiveDrops ?? DEFAULT_MAX_TERMINAL_WS_CONSECUTIVE_DROPS
  );
  const heartbeatIntervalMs = ctx.heartbeatIntervalMs ?? DEFAULT_WS_HEARTBEAT_MS;

  const pushClients = new Map<WebSocket, PushClientMeta>();
  const terminalClients = new Map<WebSocket, TerminalClientMeta>();

  const pruneUnusedScopes = () => {
    if (pushClients.size === 0) {
      broadcastTracker.clearAll();
      return;
    }
    const activeScopes = new Set<SnapshotBroadcastScope>();
    for (const meta of pushClients.values()) {
      activeScopes.add(resolveSnapshotBroadcastScope(portKind, isPushClientUnlocked(meta)));
      if (meta.lastSentScope) activeScopes.add(meta.lastSentScope);
    }
    broadcastTracker.retainScopes(activeScopes);
  };

  const removePushClient = (ws: WebSocket) => {
    if (pushClients.delete(ws)) {
      pruneUnusedScopes();
    }
  };

  const terminatePushClient = (ws: WebSocket, reason: string) => {
    removePushClient(ws);
    console.warn(`[desk-server ws] terminating stalled ${portKind} /api/ws client (${reason})`);
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  };

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  if (heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (ctx.isStopping()) return;
      for (const [ws, meta] of Array.from(pushClients.entries())) {
        if (ws.readyState !== WebSocket.OPEN) {
          removePushClient(ws);
          continue;
        }
        if (!meta.alive) {
          terminatePushClient(ws, "missed pong heartbeat");
          continue;
        }
        meta.alive = false;
        try {
          ws.ping();
        } catch {
          terminatePushClient(ws, "ping failed");
        }
      }
      for (const [ws, meta] of Array.from(terminalClients.entries())) {
        if (ws.readyState !== WebSocket.OPEN) {
          meta.terminate("socket no longer open");
          continue;
        }
        if (!meta.alive) {
          meta.terminate("missed pong heartbeat");
          continue;
        }
        meta.alive = false;
        try {
          ws.ping();
        } catch {
          meta.terminate("ping failed");
        }
      }
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  const textPerMessageDeflate: WebSocket.PerMessageDeflateOptions | false =
    portKind === "local" ? false : TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS;

  const pushWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_MESSAGE_BYTES,
    perMessageDeflate: textPerMessageDeflate,
  });
  const terminalWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_MESSAGE_BYTES,
    perMessageDeflate: textPerMessageDeflate,
  });
  const voiceWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_MESSAGE_BYTES,
    // Raw PCM16 audio frames must remain uncompressed (no added latency or wasted CPU).
    perMessageDeflate: false,
    handleProtocols: (protocols) => (protocols.has(VOICE_SUBPROTOCOL) ? VOICE_SUBPROTOCOL : false),
  });

  const makeLiveCheck = (
    hdrs: Record<string, string | string[] | undefined>,
    deviceId: string | null
  ): (() => boolean) => {
    const deviceRawKey = portKind === "remote" ? extractRemoteRawKey(hdrs) : null;
    if (portKind === "remote" && deviceRawKey && deviceId) {
      // A session token (15 min) proves the device when it connects. After that the connection lives as long as
      // that pairing: 4401 makes the app unpair, so an expired token alone must not cause it.
      const session = deviceLookup.lookupSessionToken?.(deviceRawKey);
      const admitted = session && session.status !== "unknown" ? deviceLookup.getDeviceById?.(deviceId) : null;
      if (admitted) {
        return () => {
          if (ctx.isStopping()) return false;
          const device = deviceLookup.getDeviceById?.(deviceId);
          return Boolean(
            device &&
              device.expiresAt > Date.now() &&
              device.keyHash === admitted.keyHash &&
              device.devicePublicKey === admitted.devicePublicKey
          );
        };
      }
      return () => {
        if (ctx.isStopping()) return false;
        const found = deviceLookup.lookupByRawKey(deviceRawKey);
        if (!found || found.id !== deviceId || found.expiresAt <= Date.now()) {
          return false;
        }
        // S1: hardware-enrolled devices must keep an active session token (never static pairing token)
        if (found.devicePublicKey) {
          return false;
        }
        return true;
      };
    }
    return () => !ctx.isStopping();
  };

  const closeUnlockedClientsForDevice = (deviceId: string) => {
    for (const [ws, meta] of Array.from(pushClients.entries())) {
      if (meta.deviceId === deviceId && meta.explicitUnlockCheck) {
        removePushClient(ws);
        try {
          ws.close(4403, "local unlock revoked");
        } catch {
          // ignore
        }
      }
    }
    for (const [, meta] of Array.from(terminalClients.entries())) {
      if (meta.deviceId === deviceId && meta.localUnlocked) {
        meta.close(4403, "local unlock revoked");
      }
    }
  };

  const closeAllUnlockedClients = () => {
    for (const [ws, meta] of Array.from(pushClients.entries())) {
      if (meta.explicitUnlockCheck) {
        removePushClient(ws);
        try {
          ws.close(4403, "local unlock revoked");
        } catch {
          // ignore
        }
      }
    }
    for (const [, meta] of Array.from(terminalClients.entries())) {
      if (meta.localUnlocked) {
        meta.close(4403, "local unlock revoked");
      }
    }
  };

  const isPushClientUnlocked = (meta: {
    readonly deviceId: string | null;
    readonly authMethod: string | undefined;
    readonly explicitUnlockCheck: (() => boolean) | null;
  }): boolean => {
    if (portKind !== "remote") return true;
    if (meta.explicitUnlockCheck) return true;
    return localUnlock.isModeOffUnlockedForDevice(meta.deviceId, meta.authMethod);
  };

  const sweepRevokedSessions = (revokedDeviceId?: string) => {
    localUnlock.pruneLocalUnlockTokens();
    if (revokedDeviceId) {
      localUnlock.revokeLocalUnlockForDevice(revokedDeviceId);
    }
    const stopping = ctx.isStopping();
    for (const [ws, meta] of Array.from(pushClients.entries())) {
      if (stopping) {
        removePushClient(ws);
        try {
          ws.close(1001, "Desk Server stopping");
        } catch {
          // ignore
        }
        continue;
      }
      const revokedMatch = Boolean(revokedDeviceId && meta.deviceId === revokedDeviceId);
      if (revokedMatch || !meta.liveCheck()) {
        removePushClient(ws);
        try {
          ws.close(4401, "device revoked or expired");
        } catch {
          // ignore
        }
        continue;
      }
      if (meta.explicitUnlockCheck && !meta.explicitUnlockCheck()) {
        removePushClient(ws);
        try {
          ws.close(4403, "local unlock expired");
        } catch {
          // ignore
        }
      }
    }
    for (const [, meta] of Array.from(terminalClients.entries())) {
      if (stopping) {
        meta.close(1001, "Desk Server stopping");
        continue;
      }
      const revokedMatch = Boolean(revokedDeviceId && meta.deviceId === revokedDeviceId);
      if (revokedMatch || !meta.liveCheck()) {
        meta.close(4401, "device revoked or expired");
        continue;
      }
      if (meta.localUnlockCheck && !meta.localUnlockCheck()) {
        meta.close(4403, "local unlock expired");
      }
    }
    if (revokedDeviceId) {
      voice.revokeOrigin(revokedDeviceId);
    }
  };

  const sendFullSnapshotToClient = (
    ws: WebSocket,
    meta: PushClientMeta,
    rawSnap: DeskSnapshot,
    unlocked: boolean,
    getClientSnap?: (meta: PushClientMeta, unlocked: boolean) => DeskSnapshot
  ): DeskSnapshot =>
    sendFullSnapshotToPushClient({
      ws,
      meta,
      rawSnap,
      unlocked,
      clientSnapshot: ctx.clientSnapshot,
      getClientSnap,
    });

  const sendUpdateToCapableClient = (
    ws: WebSocket,
    meta: PushClientMeta,
    rawSnap: DeskSnapshot,
    unlocked: boolean,
    getClientSnap?: (meta: PushClientMeta, unlocked: boolean) => DeskSnapshot
  ): void =>
    sendUpdateToCapablePushClient({
      ws,
      meta,
      rawSnap,
      unlocked,
      portKind,
      clientSnapshot: ctx.clientSnapshot,
      getClientSnap,
    });

  const guardPushClientForSend = (
    ws: WebSocket,
    meta: PushClientMeta,
    opts: { readonly isClientTriggered?: boolean } = {}
  ): { readonly ok: true; readonly unlocked: boolean } | { readonly ok: false } => {
    if (ctx.isStopping()) {
      removePushClient(ws);
      try {
        ws.close(1001, "Desk Server stopping");
      } catch {
        // ignore
      }
      return { ok: false };
    }
    if (!meta.liveCheck()) {
      removePushClient(ws);
      try {
        ws.close(4401, "device revoked or expired");
      } catch {
        // ignore
      }
      return { ok: false };
    }
    if (meta.explicitUnlockCheck && !meta.explicitUnlockCheck()) {
      removePushClient(ws);
      try {
        ws.close(4403, "local unlock expired");
      } catch {
        // ignore
      }
      return { ok: false };
    }
    if (ws.readyState !== WebSocket.OPEN) {
      if (ws.readyState >= WebSocket.CLOSING) {
        removePushClient(ws);
      }
      return { ok: false };
    }

    const currentlyUnlocked = isPushClientUnlocked(meta);
    const lostUnlockAccess = portKind === "remote" && meta.lastUnlocked && !currentlyUnlocked;
    const socketBuffered = meta.socket.writableLength;
    const buffered = ws.bufferedAmount;

    // Use socket.writableLength (actual TCP backlog) for severe-backpressure eviction so a single
    // in-flight async permessage-deflate compression job on a healthy client never triggers a false kill.
    if (socketBuffered > maxPushBufferedBytes * 4) {
      terminatePushClient(
        ws,
        lostUnlockAccess
          ? `relock under severe backpressure (${socketBuffered} socket bytes buffered)`
          : `severe backpressure (${socketBuffered} socket bytes buffered)`
      );
      return { ok: false };
    }
    if (buffered > maxPushBufferedBytes) {
      if (lostUnlockAccess) {
        // Never flush queued unlocked frames over a backed-up socket when unlock access is revoked.
        terminatePushClient(ws, `local unlock expired under backpressure (${buffered} bytes buffered)`);
        return { ok: false };
      }
      if (socketBuffered > maxPushBufferedBytes) {
        meta.backpressureDrops += 1;
        if (meta.caps.snapshotDelta) {
          meta.forceFullNext = true;
        }
        if (meta.backpressureDrops >= maxPushConsecutiveDrops) {
          terminatePushClient(
            ws,
            `sustained backpressure (${buffered} bytes buffered, ${socketBuffered} socket bytes across ${meta.backpressureDrops} ${
              opts.isClientTriggered ? "requests" : "snapshots"
            })`
          );
        }
      } else if (meta.caps.snapshotDelta) {
        meta.forceFullNext = true;
      }
      return { ok: false };
    }

    meta.backpressureDrops = 0;
    return { ok: true, unlocked: currentlyUnlocked };
  };

  const broadcastSnapshot = (snap: DeskSnapshot) => {
    if (ctx.isStopping() || pushClients.size === 0) {
      if (pushClients.size === 0) broadcastTracker.clearAll();
      return;
    }

    const clientsByScope = new Map<
      SnapshotBroadcastScope,
      {
        readonly isUnlocked: boolean;
        readonly clients: Array<{ readonly ws: WebSocket; readonly meta: PushClientMeta }>;
      }
    >();

    for (const [ws, meta] of Array.from(pushClients.entries())) {
      if (!meta.liveCheck()) {
        removePushClient(ws);
        try {
          ws.close(4401, "device revoked or expired");
        } catch {
          // ignore
        }
        continue;
      }
      if (meta.explicitUnlockCheck && !meta.explicitUnlockCheck()) {
        removePushClient(ws);
        try {
          ws.close(4403, "local unlock expired");
        } catch {
          // ignore
        }
        continue;
      }
      if (ws.readyState !== WebSocket.OPEN) {
        if (ws.readyState >= WebSocket.CLOSING) {
          removePushClient(ws);
        }
        continue;
      }
      const isUnlocked = isPushClientUnlocked(meta);
      const scope = resolveSnapshotBroadcastScope(portKind, isUnlocked);
      const entry = clientsByScope.get(scope);
      if (entry) {
        entry.clients.push({ ws, meta });
      } else {
        clientsByScope.set(scope, { isUnlocked, clients: [{ ws, meta }] });
      }
    }

    if (clientsByScope.size === 0) {
      if (pushClients.size === 0) broadcastTracker.clearAll();
      return;
    }

    broadcastTracker.retainScopes(new Set(clientsByScope.keys()));
    const nowMs = clock();

    for (const [scope, { isUnlocked, clients: scopeClients }] of clientsByScope.entries()) {
      const snapshotCache = new Map<string, DeskSnapshot>();
      const makeSnapshotCacheKey = (
        unlocked: boolean,
        lazyFeeds: boolean,
        activeSpaceKey: string | null
      ): string => (lazyFeeds ? `${unlocked ? 1 : 0}:1:${activeSpaceKey ?? ""}` : `${unlocked ? 1 : 0}:0`);

      const getCachedClientSnapshot = (meta: PushClientMeta, unlocked: boolean): DeskSnapshot => {
        const lazyFeeds = meta.caps.lazyFeeds === true;
        const activeSpaceKey = lazyFeeds ? meta.activeSpaceKey : null;
        const cacheKey = makeSnapshotCacheKey(unlocked, lazyFeeds, activeSpaceKey);
        const cached = snapshotCache.get(cacheKey);
        if (cached) return cached;
        const clientSnap = ctx.clientSnapshot(snap, unlocked, {
          lazyFeeds,
          activeSpaceKey,
        });
        snapshotCache.set(cacheKey, clientSnap);
        return clientSnap;
      };
      const scopedSnap = ctx.clientSnapshot(snap, isUnlocked);
      snapshotCache.set(makeSnapshotCacheKey(isUnlocked, false, null), scopedSnap);
      const decision = broadcastTracker.evaluateBroadcast(scope, scopedSnap, nowMs);
      const targets = decision.shouldBroadcast
        ? scopeClients
        : scopeClients.filter(
            ({ meta }) =>
              meta.lastSentHash !== decision.semanticHash ||
              meta.lastSentScope !== scope ||
              meta.pendingExplicitRefresh ||
              meta.forceFullNext ||
              meta.lastUnlocked !== isUnlocked
          );
      if (targets.length === 0) continue;

      let legacyPayloadBuf: Buffer | null = null;

      for (const { ws, meta } of targets) {
        const ready = guardPushClientForSend(ws, meta);
        if (!ready.ok) continue;
        try {
          const unlocked = ready.unlocked;
          if (meta.caps.snapshotDelta || meta.caps.lazyFeeds) {
            sendUpdateToCapableClient(ws, meta, snap, unlocked, getCachedClientSnapshot);
          } else {
            if (!legacyPayloadBuf) {
              legacyPayloadBuf = Buffer.from(
                JSON.stringify({ type: "snapshot", snapshot: scopedSnap }),
                "utf8"
              );
            }
            meta.lastUnlocked = unlocked;
            ws.send(legacyPayloadBuf, { binary: false });
          }
          meta.lastSentScope = scope;
          meta.lastSentHash = decision.semanticHash;
          meta.pendingExplicitRefresh = false;
        } catch {
          // leave lastSentHash unchanged so next tick retries if client stays open
        }
      }
    }

    pruneUnusedScopes();
  };

  server.on("upgrade", async (req, socket, head) => {
    if (ctx.isStopping()) {
      rejectUpgrade(socket, 503, "Desk Server is stopping");
      return;
    }
    const urlPath = (req.url ?? "").split("?")[0] ?? "";
    const hdrs = req.headers;

    if (urlPath === "/api/ws") {
      const checked = await Effect.runPromise(
        guard.checkWsUpgrade(portKind, urlPath, hdrs, false, deviceLookup).pipe(Effect.either)
      );
      if (checked._tag === "Left") {
        rejectUpgrade(socket, checked.left.status, checked.left.reason);
        return;
      }
      const deviceId = checked.right.deviceId;
      const authMethod = checked.right.authMethod;
      const liveCheck = makeLiveCheck(hdrs, deviceId);
      const unlockHeader = typeof hdrs["x-desk-local-unlock"] === "string" ? hdrs["x-desk-local-unlock"] : undefined;
      const explicitUnlockCheck = localUnlock.createExplicitUnlockCheck(
        unlockHeader,
        deviceId,
        authMethod
      );

      if (pushClients.size >= maxPushClients) {
        rejectUpgrade(socket, 503, "too many snapshot stream clients");
        return;
      }

      const wsQuery = new URL(req.url ?? urlPath, "http://127.0.0.1").searchParams;
      const clientCaps = parseDeskCapabilities(hdrs, wsQuery);
      const initialActiveSpaceKey = parseActiveSpaceParam(wsQuery);

      pushWss.handleUpgrade(req, socket, head, (ws) => {
        const sock = socket as Duplex & { setKeepAlive?: (enable?: boolean, initialDelay?: number) => void };
        sock.setKeepAlive?.(true, 30_000);
        const meta: PushClientMeta = {
          socket,
          deviceId,
          authMethod,
          liveCheck,
          explicitUnlockCheck,
          caps: clientCaps,
          activeSpaceKey: initialActiveSpaceKey,
          seq: 0,
          lastSentSnapshot: null,
          lastSentFullBytes: null,
          lastUnlocked: false,
          forceFullNext: false,
          alive: true,
          backpressureDrops: 0,
          lastSentScope: null,
          lastSentHash: null,
          pendingExplicitRefresh: false,
        };
        pushClients.set(ws, meta);
        ws.on("pong", () => {
          meta.alive = true;
        });
        try {
          const initialUnlocked = isPushClientUnlocked(meta);
          const initialScope = resolveSnapshotBroadcastScope(portKind, initialUnlocked);
          const rawInitialSnap = ctx.getSnapshot();
          const sentInitialSnap = sendFullSnapshotToClient(ws, meta, rawInitialSnap, initialUnlocked);
          const initialScopedSnap = meta.caps.lazyFeeds
            ? ctx.clientSnapshot(rawInitialSnap, initialUnlocked)
            : sentInitialSnap;
          meta.lastSentScope = initialScope;
          meta.lastSentHash = broadcastTracker.observeInitialClientSend(initialScope, initialScopedSnap, clock());
        } catch {
          // leave lastSentHash null so next tick catches up if client stays open
        }
        ws.on("message", (raw) => {
          meta.alive = true;
          if (ctx.isStopping()) {
            removePushClient(ws);
            try {
              ws.close(1001, "Desk Server stopping");
            } catch {
              // ignore
            }
            return;
          }
          if (!liveCheck()) {
            removePushClient(ws);
            try {
              ws.close(4401, "device revoked or expired");
            } catch {
              // ignore
            }
            return;
          }
          if (explicitUnlockCheck && !explicitUnlockCheck()) {
            removePushClient(ws);
            try {
              ws.close(4403, "local unlock expired");
            } catch {
              // ignore
            }
            return;
          }
          try {
            const msg = JSON.parse(raw.toString()) as { type?: string; spaceKey?: unknown };
            if (msg.type === "ping") {
              ws.send(JSON.stringify({ type: "pong", at: Date.now() }));
            } else if (msg.type === "refresh") {
              const ready = guardPushClientForSend(ws, meta, { isClientTriggered: true });
              if (!ready.ok) return;
              meta.pendingExplicitRefresh = true;
              if (meta.caps.snapshotDelta) {
                meta.forceFullNext = true;
              }
              ctx.triggerRefresh();
            } else if (msg.type === "resync") {
              const ready = guardPushClientForSend(ws, meta, { isClientTriggered: true });
              if (!ready.ok) return;
              sendFullSnapshotToClient(ws, meta, ctx.getSnapshot(), ready.unlocked);
            } else if (msg.type === "select_space") {
              if (typeof msg.spaceKey === "string") {
                const cleanKey = msg.spaceKey.trim();
                if (cleanKey.length > 0 && cleanKey.length <= 256) {
                  meta.activeSpaceKey = cleanKey;
                  if (meta.caps.lazyFeeds) {
                    const ready = guardPushClientForSend(ws, meta, { isClientTriggered: true });
                    if (!ready.ok) return;
                    sendUpdateToCapableClient(ws, meta, ctx.getSnapshot(), ready.unlocked);
                  }
                }
              }
            }
          } catch {
            // ignore
          }
        });
        ws.on("close", () => removePushClient(ws));
        ws.on("error", () => removePushClient(ws));
      });
      return;
    }

    if (urlPath === "/api/voicews") {
      const checked = await Effect.runPromise(
        guard.checkWsUpgrade(portKind, urlPath, hdrs, true, deviceLookup).pipe(Effect.either)
      );
      if (checked._tag === "Left") {
        rejectUpgrade(socket, checked.left.status, checked.left.reason);
        return;
      }
      const ticketRec = voice.consumeTicket(checked.right.wsTicket ?? "", portKind, checked.right.origin);
      if (!ticketRec) {
        rejectUpgrade(socket, 403, "invalid or expired single-use voice ticket");
        return;
      }
      const liveCheck = makeLiveCheck(hdrs, checked.right.deviceId);
      const wsClientMeta = extractVoiceClientMeta(hdrs);
      const wsRequestedCaps = extractVoiceRequestedCapabilities(hdrs, req.url);
      voiceWss.handleUpgrade(req, socket, head, (ws) => {
        voice.attachSession(ws, ticketRec, liveCheck, wsClientMeta, wsRequestedCaps);
      });
      return;
    }

    const termMatch = /^\/api\/terminal\/([^/]+)\/ws$/.exec(urlPath);
    if (termMatch) {
      await handleTerminalWsUpgrade({
        req,
        socket,
        head,
        rawPaneParam: termMatch[1]!,
        urlPath,
        portKind,
        guard,
        deviceLookup,
        herdr,
        localUnlock,
        terminalWss,
        terminalClients,
        maxTerminalBufferedBytes,
        maxTerminalConsecutiveDrops,
        isStopping: ctx.isStopping,
        findPaneOwner: ctx.findPaneOwner,
        triggerRefresh: ctx.triggerRefresh,
        makeLiveCheck,
        rejectUpgrade,
        clock,
      });
      return;
    }

    rejectUpgrade(socket, 404, "unknown WebSocket route");
  });

  return {
    broadcastSnapshot,
    closeUnlockedClientsForDevice,
    closeAllUnlockedClients,
    sweepRevokedSessions,
    getClientCount() {
      return pushClients.size + terminalClients.size;
    },
    getMaxBufferedBytes() {
      let maxBytes = 0;
      for (const ws of pushClients.keys()) {
        if (ws.bufferedAmount > maxBytes) maxBytes = ws.bufferedAmount;
      }
      for (const ws of terminalClients.keys()) {
        if (ws.bufferedAmount > maxBytes) maxBytes = ws.bufferedAmount;
      }
      return maxBytes;
    },
    closeAll() {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const meta of Array.from(terminalClients.values())) {
        meta.close(1001, "Desk Server stopping");
      }
      terminalClients.clear();
      for (const ws of pushClients.keys()) {
        try {
          ws.close(1001, "Desk Server stopping");
        } catch {
          // ignore
        }
      }
      pushClients.clear();
      broadcastTracker.clearAll();
      pushWss.close();
      terminalWss.close();
      voiceWss.close();
    },
  };
}
