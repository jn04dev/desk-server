import type http from "node:http";
import type { Duplex } from "node:stream";
import { Effect, Schema } from "effect";
import WebSocket, { WebSocketServer } from "ws";
import {
  MAX_WS_MESSAGE_BYTES,
  TerminalInputRequest,
  VOICE_SUBPROTOCOL,
  type DeskSnapshot,
  type Space,
  type TerminalFormat,
  type TerminalSource,
} from "@desk-v2/schema";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import { isSpacePrivateForRemote, redactTerminalForRemote } from "../remotePrivacy.js";
import {
  computeSnapshotDelta,
  parseActiveSpaceParam,
  parseDeskCapabilities,
  SNAPSHOT_DELTA_FALLBACK_RATIO,
  type DeskClientCapabilities,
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
import {
  buildTerminalWsPayload,
  hasTerminalDiffCapability,
  normalizeTerminalOutput,
  splitTerminalLines,
} from "./terminalLineDiff.js";
import { checkRemoteTerminalInputPolicy, PANE_ID_RE } from "./terminalRoutes.js";

const MAX_PUSH_WS = 32;
const MAX_TERMINAL_WS = 8;
const TERMINAL_WS_POLL_MS = 250;
export const DEFAULT_WS_HEARTBEAT_MS = 30_000;
export const DEFAULT_MAX_PUSH_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_PUSH_WS_CONSECUTIVE_DROPS = 20;
export const DEFAULT_MAX_TERMINAL_WS_BUFFERED_BYTES = 1 * 1024 * 1024;
export const DEFAULT_MAX_TERMINAL_WS_CONSECUTIVE_DROPS = 20;

/**
 * Memory-safe RFC 7692 permessage-deflate options for JSON/text WebSockets (/api/ws, /api/terminal/:paneId/ws).
 * - clientNoContextTakeover & serverNoContextTakeover reset the deflate/inflate sliding-window state
 *   after each message (disabling cross-message LZ77 context retention across long-lived sockets).
 * - serverMaxWindowBits is omitted (defaults to 15 per RFC 7692) so Apple URLSessionWebSocketTask
 *   on macOS 15+ and iOS 18+ negotiates cleanly without rejecting explicit window-bits params.
 */
export const TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS: WebSocket.PerMessageDeflateOptions = {
  zlibDeflateOptions: { level: 6, memLevel: 7 },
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

  interface PushClientMeta {
    readonly socket: Duplex;
    readonly deviceId: string | null;
    readonly authMethod: string | undefined;
    readonly liveCheck: () => boolean;
    readonly explicitUnlockCheck: (() => boolean) | null;
    readonly caps: DeskClientCapabilities;
    activeSpaceKey: string | null;
    seq: number;
    lastSentSnapshot: DeskSnapshot | null;
    lastUnlocked: boolean;
    forceFullNext: boolean;
    alive: boolean;
    backpressureDrops: number;
    lastSentScope: SnapshotBroadcastScope | null;
    lastSentHash: string | null;
    pendingExplicitRefresh: boolean;
  }

  const pushClients = new Map<WebSocket, PushClientMeta>();
  const terminalClients = new Map<
    WebSocket,
    {
      readonly deviceId: string | null;
      readonly liveCheck: () => boolean;
      readonly localUnlocked: boolean;
      readonly localUnlockCheck: (() => boolean) | null;
      readonly close: (code: number, reason: string) => void;
      readonly terminate: (reason: string) => void;
      alive: boolean;
    }
  >();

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

  const pushWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_MESSAGE_BYTES,
    perMessageDeflate: TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS,
  });
  const terminalWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_MESSAGE_BYTES,
    perMessageDeflate: TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS,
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
      return () => {
        if (ctx.isStopping()) return false;
        const sess = deviceLookup.lookupSessionToken?.(deviceRawKey);
        if (sess && sess.status === "valid") {
          return sess.device.id === deviceId && sess.device.expiresAt > Date.now();
        }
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
    getClientSnap: (meta: PushClientMeta, unlocked: boolean) => DeskSnapshot = (clientMeta, isUnlocked) =>
      ctx.clientSnapshot(rawSnap, isUnlocked, {
        lazyFeeds: clientMeta.caps.lazyFeeds,
        activeSpaceKey: clientMeta.activeSpaceKey,
      })
  ): void => {
    const clientSnap = getClientSnap(meta, unlocked);
    if (meta.caps.snapshotDelta) {
      meta.seq += 1;
      meta.forceFullNext = false;
      meta.lastUnlocked = unlocked;
      meta.lastSentSnapshot = clientSnap;
      const buf = Buffer.from(
        JSON.stringify({ type: "snapshot", seq: meta.seq, snapshot: clientSnap }),
        "utf8"
      );
      ws.send(buf, { binary: false });
      return;
    }
    meta.lastUnlocked = unlocked;
    const buf = Buffer.from(JSON.stringify({ type: "snapshot", snapshot: clientSnap }), "utf8");
    ws.send(buf, { binary: false });
  };

  const sendUpdateToCapableClient = (
    ws: WebSocket,
    meta: PushClientMeta,
    rawSnap: DeskSnapshot,
    unlocked: boolean,
    getClientSnap?: (meta: PushClientMeta, unlocked: boolean) => DeskSnapshot
  ): void => {
    if (!meta.caps.snapshotDelta) {
      sendFullSnapshotToClient(ws, meta, rawSnap, unlocked, getClientSnap);
      return;
    }
    const lockFlipped = meta.lastUnlocked !== unlocked;
    if (meta.forceFullNext || lockFlipped || !meta.lastSentSnapshot) {
      sendFullSnapshotToClient(ws, meta, rawSnap, unlocked, getClientSnap);
      return;
    }
    const nextClientSnap = getClientSnap?.(meta, unlocked) ?? ctx.clientSnapshot(rawSnap, unlocked, {
      lazyFeeds: meta.caps.lazyFeeds,
      activeSpaceKey: meta.activeSpaceKey,
    });
    const nextSeq = meta.seq + 1;
    const diff = computeSnapshotDelta(meta.lastSentSnapshot, nextClientSnap, {
      baseSeq: meta.seq,
      seq: nextSeq,
      suppressLocalSpaceUpdates: portKind === "remote" && !unlocked,
    });
    if (!diff.hasChanges) {
      return;
    }
    const fullJson = JSON.stringify({
      type: "snapshot",
      seq: nextSeq,
      snapshot: diff.effectiveNext,
    });
    if (!diff.delta) {
      meta.seq = nextSeq;
      meta.lastSentSnapshot = diff.effectiveNext;
      meta.lastUnlocked = unlocked;
      ws.send(Buffer.from(fullJson, "utf8"), { binary: false });
      return;
    }
    const deltaJson = JSON.stringify(diff.delta);
    const deltaBytes = Buffer.byteLength(deltaJson, "utf8");
    const fullBytes = Buffer.byteLength(fullJson, "utf8");
    meta.seq = nextSeq;
    meta.lastSentSnapshot = diff.effectiveNext;
    meta.lastUnlocked = unlocked;
    if (deltaBytes >= fullBytes * SNAPSHOT_DELTA_FALLBACK_RATIO) {
      ws.send(Buffer.from(fullJson, "utf8"), { binary: false });
    } else {
      ws.send(Buffer.from(deltaJson, "utf8"), { binary: false });
    }
  };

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
      const getCachedClientSnapshot = (meta: PushClientMeta, unlocked: boolean): DeskSnapshot => {
        const lazyFeeds = meta.caps.lazyFeeds;
        const activeSpaceKey = meta.activeSpaceKey;
        const cacheKey = JSON.stringify([
          unlocked,
          lazyFeeds === undefined ? ["undefined"] : ["value", lazyFeeds],
          activeSpaceKey === undefined ? ["undefined"] : ["value", activeSpaceKey],
        ]);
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
          sendFullSnapshotToClient(ws, meta, rawInitialSnap, initialUnlocked);
          const initialScopedSnap = ctx.clientSnapshot(rawInitialSnap, initialUnlocked);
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
      let paneId = "";
      try {
        paneId = decodeURIComponent(termMatch[1]!);
      } catch {
        rejectUpgrade(socket, 400, "invalid pane id");
        return;
      }
      if (!PANE_ID_RE.test(paneId)) {
        rejectUpgrade(socket, 400, "invalid pane id");
        return;
      }
      const checked = await Effect.runPromise(
        guard.checkWsUpgrade(portKind, urlPath, hdrs, false, deviceLookup).pipe(Effect.either)
      );
      if (checked._tag === "Left") {
        rejectUpgrade(socket, checked.left.status, checked.left.reason);
        return;
      }
      const ownerSpace = ctx.findPaneOwner(paneId);
      const unlockHeader = typeof hdrs["x-desk-local-unlock"] === "string" ? hdrs["x-desk-local-unlock"] : undefined;
      const termUnlockCheck = localUnlock.createLocalUnlockCheck(
        unlockHeader,
        checked.right.deviceId,
        checked.right.authMethod
      );
      if (portKind === "remote" && (!ownerSpace || (isSpacePrivateForRemote(ownerSpace) && !termUnlockCheck))) {
        rejectUpgrade(socket, 403, "Private or unknown pane terminal is unavailable remotely");
        return;
      }
      if (!ownerSpace) {
        rejectUpgrade(socket, 404, "pane not found");
        return;
      }
      if (terminalClients.size >= MAX_TERMINAL_WS) {
        rejectUpgrade(socket, 503, "too many live terminal streams");
        return;
      }

      const qs = new URL(req.url ?? urlPath, "http://127.0.0.1").searchParams;
      const format: TerminalFormat = qs.get("format") === "text" ? "text" : "ansi";
      const source: TerminalSource = qs.get("source") === "recent" ? "recent" : "visible";
      const rawWsLines = Number(qs.get("lines") ?? 80);
      const lines = Number.isFinite(rawWsLines) ? rawWsLines : 80;
      const supportsLineDiff = hasTerminalDiffCapability(qs, hdrs);
      const deviceId = checked.right.deviceId;
      const liveCheck = makeLiveCheck(hdrs, deviceId);

      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        const sock = socket as Duplex & { setKeepAlive?: (enable?: boolean, initialDelay?: number) => void };
        sock.setKeepAlive?.(true, 30_000);
        let closed = false;
        let inFlight = false;
        let lastSent: string | null = null;
        let lastSentLines: string[] | null = null;
        let currentSeq = 0;
        let forceQueuedWhileInFlight = false;
        let forceOnNextTick = false;
        let backpressureDrops = 0;
        let timer: ReturnType<typeof setInterval> | null = null;

        const closeClient = (code = 1000, reason = "closed") => {
          if (closed) return;
          closed = true;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          terminalClients.delete(ws);
          if (ws.readyState <= WebSocket.OPEN) {
            try {
              ws.close(code, reason);
            } catch {
              // ignore
            }
          }
        };

        const terminateClient = (reason: string) => {
          if (closed) return;
          closed = true;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          terminalClients.delete(ws);
          console.warn(`[desk-server ws] terminating stalled ${portKind} terminal client ${paneId} (${reason})`);
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        };

        const termMeta = {
          deviceId,
          liveCheck,
          localUnlocked: Boolean(termUnlockCheck),
          localUnlockCheck: termUnlockCheck,
          close: closeClient,
          terminate: terminateClient,
          alive: true,
        };
        terminalClients.set(ws, termMeta);
        ws.on("pong", () => {
          termMeta.alive = true;
        });

        const checkPrivacyStillAllowed = (): boolean => {
          if (portKind !== "remote") return true;
          const curOwner = ctx.findPaneOwner(paneId);
          if (!curOwner) return false;
          if (!isSpacePrivateForRemote(curOwner)) return true;
          return Boolean(termUnlockCheck && termUnlockCheck());
        };

        const pushFrame = async (force = false) => {
          if (closed || ws.readyState !== WebSocket.OPEN) return;
          if (inFlight) {
            if (force) forceQueuedWhileInFlight = true;
            return;
          }
          const mustSendFull = force || forceOnNextTick || forceQueuedWhileInFlight;
          forceQueuedWhileInFlight = false;
          forceOnNextTick = false;
          if (ctx.isStopping()) {
            closeClient(1001, "Desk Server stopping");
            return;
          }
          if (!liveCheck()) {
            closeClient(4401, "device revoked or expired");
            return;
          }
          if (!checkPrivacyStillAllowed()) {
            closeClient(4403, "Space requires local unlock");
            return;
          }
          inFlight = true;
          try {
            const rawRes = await Effect.runPromise(herdr.readPaneTerminal(paneId, { format, source, lines }));
            if (closed || ws.readyState !== WebSocket.OPEN) return;
            if (!liveCheck()) {
              closeClient(4401, "device revoked or expired");
              return;
            }
            if (!checkPrivacyStillAllowed()) {
              closeClient(4403, "Space requires local unlock");
              return;
            }
            const curOwner = ctx.findPaneOwner(paneId);
            const stillUnlocked = Boolean(termUnlockCheck && termUnlockCheck());
            const spaceIsPrivate = isSpacePrivateForRemote(curOwner);
            const res =
              portKind === "remote"
                ? { ...redactTerminalForRemote(rawRes, spaceIsPrivate && !stillUnlocked), format, source }
                : rawRes;
            if (!res.ok) {
              if (mustSendFull) {
                ws.send(JSON.stringify({ type: "error", message: res.error ?? "terminal read failed" }));
              }
              return;
            }
            if (!supportsLineDiff) {
              if (mustSendFull || res.lines !== lastSent) {
                const socketBuffered = sock.writableLength;
                const buffered = ws.bufferedAmount;
                if (socketBuffered > maxTerminalBufferedBytes * 4) {
                  terminateClient(`severe backpressure (${socketBuffered} socket bytes buffered)`);
                  return;
                }
                if (buffered > maxTerminalBufferedBytes) {
                  if (mustSendFull || forceQueuedWhileInFlight) {
                    forceOnNextTick = true;
                    forceQueuedWhileInFlight = false;
                  }
                  if (socketBuffered > maxTerminalBufferedBytes) {
                    backpressureDrops += 1;
                    if (backpressureDrops >= maxTerminalConsecutiveDrops) {
                      terminateClient(
                        `sustained backpressure (${buffered} bytes buffered, ${socketBuffered} socket bytes across ${backpressureDrops} frames)`
                      );
                    }
                  }
                  return;
                }
                backpressureDrops = 0;
                lastSent = res.lines;
                const frameBuf = Buffer.from(
                  JSON.stringify({
                    type: "terminal",
                    paneId,
                    format,
                    source,
                    lines: res.lines,
                    at: Date.now(),
                  }),
                  "utf8"
                );
                ws.send(frameBuf, { binary: false });
              }
            } else {
              const normalized = normalizeTerminalOutput(res.lines, format);
              const nextLines = splitTerminalLines(normalized);
              const nextSeq = currentSeq + 1;
              const built = buildTerminalWsPayload({
                paneId,
                format,
                source,
                capturedAt: Date.now(),
                prevLines: mustSendFull ? null : lastSentLines,
                nextLines,
                nextText: normalized,
                baseSeq: currentSeq,
                seq: nextSeq,
                forceFull: mustSendFull,
              });
              if (built.kind === "unchanged") {
                return;
              }
              const socketBuffered = sock.writableLength;
              const buffered = ws.bufferedAmount;
              if (socketBuffered > maxTerminalBufferedBytes * 4) {
                terminateClient(`severe backpressure (${socketBuffered} socket bytes buffered)`);
                return;
              }
              if (buffered > maxTerminalBufferedBytes) {
                if (mustSendFull || forceQueuedWhileInFlight) {
                  forceOnNextTick = true;
                  forceQueuedWhileInFlight = false;
                }
                if (socketBuffered > maxTerminalBufferedBytes) {
                  backpressureDrops += 1;
                  if (backpressureDrops >= maxTerminalConsecutiveDrops) {
                    terminateClient(
                      `sustained backpressure (${buffered} bytes buffered, ${socketBuffered} socket bytes across ${backpressureDrops} frames)`
                    );
                  }
                }
                return;
              }
              backpressureDrops = 0;
              currentSeq = nextSeq;
              lastSentLines = nextLines;
              lastSent = normalized;
              ws.send(Buffer.from(built.json, "utf8"), { binary: false });
            }
          } catch {
            // ignore transient poll errors
          } finally {
            inFlight = false;
            if (forceQueuedWhileInFlight && !closed && ws.readyState === WebSocket.OPEN) {
              forceQueuedWhileInFlight = false;
              void pushFrame(true);
            }
          }
        };

        void pushFrame(true);
        timer = setInterval(() => void pushFrame(false), TERMINAL_WS_POLL_MS);

        ws.on("message", (raw) => {
          termMeta.alive = true;
          if (closed) return;
          if (ctx.isStopping()) {
            closeClient(1001, "Desk Server stopping");
            return;
          }
          if (!liveCheck()) {
            closeClient(4401, "device revoked or expired");
            return;
          }
          if (!checkPrivacyStillAllowed()) {
            closeClient(4403, "Space requires local unlock");
            return;
          }
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          } catch {
            ws.send(JSON.stringify({ type: "error", message: "invalid JSON message" }));
            return;
          }
          if (msg.type === "ping") {
            ws.send(JSON.stringify({ type: "pong", at: Date.now() }));
            return;
          }
          if (msg.type === "refresh" || msg.type === "resync") {
            void pushFrame(true);
            return;
          }
          if (msg.type === "input") {
            const decoded = Schema.decodeUnknownEither(TerminalInputRequest)(msg);
            if (decoded._tag === "Left") {
              ws.send(JSON.stringify({ type: "input_result", ok: false, paneId, error: "invalid terminal input or disallowed key" }));
              return;
            }
            if (portKind === "remote") {
              const policyError = checkRemoteTerminalInputPolicy(
                ctx.findPaneOwner(paneId),
                paneId,
                decoded.right.text,
                decoded.right.keys
              );
              if (policyError) {
                ws.send(JSON.stringify({ type: "input_result", ok: false, paneId, error: policyError }));
                return;
              }
            }
            const curSpace = ctx.findPaneOwner(paneId);
            void Effect.runPromise(
              herdr.sendTerminalInput(paneId, {
                text: decoded.right.text,
                keys: decoded.right.keys,
                requestId: decoded.right.requestId,
                dedupeScope: deviceId ?? "local",
                verifyLiveAgent: portKind === "remote",
                deviceId,
                portKind,
                spaceKey: curSpace?.spaceKey ?? null,
                isPrivate: isSpacePrivateForRemote(curSpace),
              })
            )
              .then((res) => {
                if (closed || ws.readyState !== WebSocket.OPEN) return;
                ws.send(JSON.stringify({ type: "input_result", ok: res.ok, paneId, error: res.error }));
                if (res.ok) {
                  ctx.triggerRefresh();
                  void pushFrame(!supportsLineDiff);
                }
              })
              .catch(() => {
                if (!closed && ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: "input_result", ok: false, paneId, error: "terminal input failed" }));
                }
              });
          }
        });

        ws.on("close", () => closeClient(1000, "client closed"));
        ws.on("error", () => closeClient(1011, "socket error"));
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
