import http from "node:http";
import { getRequestListener } from "@hono/node-server";
import { Effect } from "effect";
import { Hono } from "hono";
import {
  EMPTY_FLEET_TELEMETRY,
  type DeskSnapshot,
} from "@desk-v2/schema";
import type { AskJakeAdapterApi } from "./adapters/askJake.js";
import { extractDeterministicChecklist, type ChecklistServiceApi } from "./adapters/checklist.js";
import type { FeedReaderApi } from "./adapters/feedReader.js";
import type { LiveVoicePaneTailerApi } from "./adapters/liveVoicePaneTailer.js";
import { createFilePreviewService, type FilePreviewServiceApi } from "./adapters/filePreview.js";
import type { HerdrAdapterApi } from "./adapters/herdr.js";
import { enforceSnapshotByteBudget, patchSnapshotSpacesFeed } from "./adapters/herdrArtifacts.js";
import { createPromptQueueService, type PromptQueueServiceApi } from "./adapters/promptQueue.js";
import type { LicensePoolAdapterApi } from "./adapters/licensePool.js";
import type { LinearRoadmapAdapterApi } from "./adapters/linearRoadmap.js";
import type { LinearWriteAdapterApi } from "./adapters/linearWrite.js";
import type { QuotaBurnServiceApi } from "./adapters/quotaBurn.js";
import { createReviewQueueService, type ReviewQueueServiceApi } from "./adapters/reviewQueue.js";
import type { RolloverAdapterApi } from "./adapters/rollover.js";
import { createSpaceStateTracker, type SpaceStateTrackerApi } from "./adapters/spaceStateTracker.js";
import { computeTechStats } from "./adapters/techStats.js";
import type { FleetTelemetryAdapterApi } from "./adapters/telemetry.js";
import type { TokenLedger30dAdapterApi } from "./adapters/tokenLedger30d.js";
import type { AthenaIndexServiceApi } from "./athena/service.js";
import {
  createSecuritySettingsController,
  DEFAULT_LOCAL_LOCK_MODE,
  persistLocalLockMode,
  type DeskConfig,
  type SecuritySettingsController,
} from "./config.js";
import { registerActionRoutes } from "./http/actionRoutes.js";
import { registerAdminPageRoutes } from "./http/adminPage.js";
import { registerArtifactRoutes } from "./http/artifactRoutes.js";
import { registerAthenaRoutes } from "./http/athenaRoutes.js";
import { registerAuditRoutes } from "./http/auditRoutes.js";
import { registerAuthHandshakeRoutes } from "./http/authHandshakeRoutes.js";
import { createCompressionMiddleware } from "./http/compressionMiddleware.js";
import { registerDeviceAuthRoutes } from "./http/deviceAuthRoutes.js";
import { registerFilePreviewRoutes } from "./http/filePreviewRoutes.js";
import { registerLinearRoutes } from "./http/linearRoutes.js";
import { registerPermissionRoutes } from "./http/permissionRoutes.js";
import { registerQueueRoutes } from "./http/queueRoutes.js";
import { registerReviewQueueRoutes } from "./http/reviewQueueRoutes.js";
import { registerAgendaRoutes } from "./http/agendaRoutes.js";
import type { AgendaServiceApi } from "./adapters/agendaService.js";
import { registerRolloverRoutes } from "./http/rolloverRoutes.js";
import { registerSecuritySettingsRoutes } from "./http/securitySettingsRoutes.js";
import { makeSendRefresh } from "./http/sendRefresh.js";
import { registerSpaceRoutes } from "./http/spaceRoutes.js";
import { registerTerminalRoutes } from "./http/terminalRoutes.js";
import { registerVoiceSpeakerGateRoutes } from "./http/voiceSpeakerGateRoutes.js";
import { attachDeskWebSockets, type DeskWebSocketsApi } from "./http/wsUpgrade.js";
import { createMemoryMonitor, readProcessMemoryStats } from "./memoryGuard.js";
import {
  createMacReleaseService,
  registerMacReleaseRoutes,
  resolveMacReleaseBundleId,
  resolveMacReleaseDir,
  type MacReleaseServiceApi,
} from "./releases/macRelease.js";
import { redactSnapshotForRemote } from "./remotePrivacy.js";
import {
  parseActiveSpaceParam,
  parseDeskCapabilities,
  projectSnapshotForLazyFeeds,
  resolveLazyActiveSpaceKey,
} from "./snapshotDelta.js";
import {
  createHardwareAuthController,
  type HardwareAuthController,
} from "./security/cryptoAuth.js";
import type { DeviceLookup, PortKind, SecurityGuardApi } from "./security/guard.js";
import type { EventStoreApi } from "./store/sqlite.js";
import type { VoiceServiceApi } from "./voice/hub.js";
import { createSpeakerGateController, type SpeakerGateController } from "./voice/speakerVerifier.js";
import type { StaleAgyGuardApi } from "./voice/staleAgyGuard.js";
import { extractVoiceClientMeta, extractVoiceRequestedCapabilities } from "./voice/voiceDiagnostics.js";

export interface DeskServerDeps {
  readonly cfg: DeskConfig;
  readonly guard: SecurityGuardApi;
  readonly store: EventStoreApi;
  readonly deviceLookup?: DeviceLookup;
  readonly hardwareAuth?: HardwareAuthController;
  readonly securitySettings?: SecuritySettingsController;
  readonly herdr: HerdrAdapterApi;
  readonly feedReader?: FeedReaderApi;
  readonly askJake: AskJakeAdapterApi;
  readonly rollover: RolloverAdapterApi;
  readonly voice: VoiceServiceApi;
  readonly speakerGate?: SpeakerGateController;
  readonly staleAgyGuard?: StaleAgyGuardApi;
  readonly telemetry?: FleetTelemetryAdapterApi;
  readonly licensePool?: LicensePoolAdapterApi;
  readonly tokenLedger30d?: TokenLedger30dAdapterApi;
  readonly quotaBurn?: QuotaBurnServiceApi;
  readonly getRemoteWsClientCount?: () => number;
  readonly getRemoteMaxWsBufferedBytes?: () => number;
  readonly serverStartedAtMs?: number;
  readonly serverGitSha?: string | null;
  readonly spaceState?: SpaceStateTrackerApi;
  readonly promptQueue?: PromptQueueServiceApi;
  readonly checklist?: ChecklistServiceApi;
  readonly macReleases?: MacReleaseServiceApi;
  readonly filePreview?: FilePreviewServiceApi;
  readonly reviewQueue?: ReviewQueueServiceApi;
  readonly agenda?: AgendaServiceApi;
  readonly athenaIndex?: AthenaIndexServiceApi;
  readonly liveVoiceTailer?: LiveVoicePaneTailerApi;
  readonly linearRoadmap?: LinearRoadmapAdapterApi;
  readonly linearWrite?: LinearWriteAdapterApi;
  readonly onSnapshot?: (snap: DeskSnapshot) => void;
  readonly onDeviceRevoked?: (deviceId: string) => void;
}

export interface DeskServerHandle {
  readonly server: http.Server;
  readonly app: Hono;
  readonly refreshSnapshot: () => Promise<DeskSnapshot>;
  readonly refreshFeedForSpaces?: (spaceKeys: ReadonlyArray<string>) => boolean;
  readonly pushExternalSnapshot: (snap: DeskSnapshot) => void;
  readonly sweepRevokedSessions: (revokedDeviceId?: string) => void;
  readonly getWsClientCount: () => number;
  readonly getMaxWsBufferedBytes: () => number;
  readonly getSnapshot: () => DeskSnapshot;
  readonly close: () => Promise<void>;
}

const DEVICE_SWEEP_MS = 30_000;
const canonicalBudgetedSnapshotCache = new WeakMap<DeskSnapshot, DeskSnapshot>();

function getCanonicalBudgetedSnapshot(snap: DeskSnapshot): DeskSnapshot {
  const cached = canonicalBudgetedSnapshotCache.get(snap);
  if (cached) return cached;
  const budgeted = enforceSnapshotByteBudget(snap);
  canonicalBudgetedSnapshotCache.set(snap, budgeted);
  return budgeted;
}

function normalizeHeaders(
  reqHeaders: Headers | http.IncomingHttpHeaders
): Record<string, string | string[] | undefined> {
  if (reqHeaders instanceof Headers) {
    const out: Record<string, string> = {};
    reqHeaders.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    return out;
  }
  return reqHeaders;
}

export function createDeskServer(
  deps: DeskServerDeps,
  opts: {
    portKind?: PortKind;
    pollMs?: number;
    wsHeartbeatMs?: number;
    wsMaxPushClients?: number;
    wsMaxPushBufferedBytes?: number;
    wsMaxPushConsecutiveDrops?: number;
    wsMaxTerminalBufferedBytes?: number;
    wsMaxTerminalConsecutiveDrops?: number;
    wsVolatileTelemetryThrottleMs?: number;
    wsClock?: () => number;
    memoryMonitorIntervalMs?: number;
    maxConcurrentMediaStreams?: number;
  } = {}
): DeskServerHandle {
  const portKind: PortKind = opts.portKind ?? "local";
  const pollMs = opts.pollMs ?? 2500;
  const serverStartedAtMs = deps.serverStartedAtMs ?? Date.now();
  const serverGitSha = deps.serverGitSha ?? null;
  const hardwareAuth: HardwareAuthController =
    deps.hardwareAuth ??
    createHardwareAuthController({
      store: deps.store,
      requireHardwareKeys: deps.cfg.security?.requireHardwareKeys,
    });
  const securitySettings: SecuritySettingsController =
    deps.securitySettings ??
    createSecuritySettingsController({
      initialMode: deps.cfg.security?.localLockMode ?? DEFAULT_LOCAL_LOCK_MODE,
      persist: (mode) => persistLocalLockMode(deps.cfg.stateDir, mode),
    });
  const currentSecurityState = () => ({
    localLockMode: securitySettings.getLocalLockMode(),
    requireBiometricStepUp: false as const,
    revision: securitySettings.getRevision(),
  });
  const baseDeviceLookup: DeviceLookup = deps.deviceLookup ?? deps.store;
  const deviceLookup: DeviceLookup = {
    lookupByRawKey: (rawKey) => baseDeviceLookup.lookupByRawKey(rawKey),
    lookupSessionToken: (rawToken) =>
      baseDeviceLookup.lookupSessionToken
        ? baseDeviceLookup.lookupSessionToken(rawToken)
        : hardwareAuth.lookupSessionToken(rawToken),
    getDeviceById: (id) =>
      baseDeviceLookup.getDeviceById ? baseDeviceLookup.getDeviceById(id) : deps.store.getDeviceById(id),
    isDeviceActive: baseDeviceLookup.isDeviceActive
      ? (id, src, expectedHash) => baseDeviceLookup.isDeviceActive!(id, src, expectedHash)
      : undefined,
  };
  const macReleases: MacReleaseServiceApi =
    deps.macReleases ??
    createMacReleaseService(resolveMacReleaseDir(deps.cfg), {
      expectedBundleId: resolveMacReleaseBundleId(deps.cfg),
    });
  const filePreview: FilePreviewServiceApi =
    deps.filePreview ??
    createFilePreviewService({
      allowedRoots: deps.cfg.privacy?.previewRoots,
      extraPrivatePatterns: deps.cfg.privacy?.privatePathPatterns,
    });
  const reviewQueue: ReviewQueueServiceApi =
    deps.reviewQueue ?? createReviewQueueService({ stateDir: deps.cfg.stateDir });
  const ownedSpeakerGate = !deps.speakerGate;
  const speakerGate: SpeakerGateController =
    deps.speakerGate ??
    createSpeakerGateController({
      stateDir: deps.cfg.stateDir,
      nativeCfg: deps.cfg.voice.nativeCli,
    });
  let stopping = false;

  let latestSnapshot: DeskSnapshot = {
    schemaVersion: "desk-v2-1",
    generatedAt: Date.now(),
    port: deps.cfg.port,
    herdrOnline: false,
    herdrError: null,
    spaces: [],
    decisions: [],
    permissions: [],
    rolloverCandidates: [],
    voice: {
      engine: deps.cfg.voice.engine,
      label: "Voice standby",
      ready: false,
      isCloud: deps.cfg.voice.engine === "gemini_live",
      audioOut: deps.cfg.voice.engine === "unconfigured" ? "browser_tts" : "pcm16",
      hint: "Voice ready when Gemini key is set",
    },
    telemetry: EMPTY_FLEET_TELEMETRY,
    security: currentSecurityState(),
  };

  let wsRef: DeskWebSocketsApi | null = null;

  const findPaneOwner = (paneId: string) =>
    latestSnapshot.spaces.find((s) => s.panes.some((p) => p.paneId === paneId));

  const snapshotProjectionCache = new WeakMap<DeskSnapshot, Map<string, DeskSnapshot>>();

  const clientSnapshot = (
    snap: DeskSnapshot,
    localUnlocked = false,
    clientOpts?: { readonly lazyFeeds?: boolean; readonly activeSpaceKey?: string | null }
  ): DeskSnapshot => {
    const lazyFeeds = clientOpts?.lazyFeeds === true;
    const resolvedActiveKey = lazyFeeds
      ? resolveLazyActiveSpaceKey(snap.spaces, clientOpts?.activeSpaceKey)
      : null;
    const cacheKey = lazyFeeds
      ? `${localUnlocked ? 1 : 0}:1:${resolvedActiveKey ?? ""}`
      : `${localUnlocked ? 1 : 0}:0`;

    let perSnap = snapshotProjectionCache.get(snap);
    const cached = perSnap?.get(cacheKey);
    if (cached) return cached;

    let result: DeskSnapshot;
    if (lazyFeeds) {
      const base =
        portKind === "remote"
          ? redactSnapshotForRemote(snap, { allowLocalSpaces: localUnlocked })
          : { ...snap, portKind: "local" as const };
      result = enforceSnapshotByteBudget(projectSnapshotForLazyFeeds(base, resolvedActiveKey));
    } else if (portKind === "remote") {
      const redacted = redactSnapshotForRemote(snap, { allowLocalSpaces: localUnlocked });
      result = enforceSnapshotByteBudget(redacted);
    } else {
      const canonical = getCanonicalBudgetedSnapshot(snap);
      result = { ...canonical, portKind: "local" as const };
    }

    if (!perSnap) {
      perSnap = new Map<string, DeskSnapshot>();
      snapshotProjectionCache.set(snap, perSnap);
    }
    perSnap.set(cacheKey, result);
    return result;
  };

  let refreshInFlight: Promise<DeskSnapshot> | null = null;
  const pendingFastFeedSpaces = new Set<string>();
  const triggerRefresh = () => {
    void refreshSnapshot().catch(() => {
      // keep background refresh non-fatal
    });
  };

  const refreshAfterSend = makeSendRefresh(deps.herdr, () => refreshInFlight, triggerRefresh);

  const refreshFeedForSpaces = (spaceKeys: ReadonlyArray<string>): boolean => {
    if (stopping || spaceKeys.length === 0 || latestSnapshot.spaces.length === 0) return false;
    if (refreshInFlight) {
      for (const key of spaceKeys) pendingFastFeedSpaces.add(key);
      return false;
    }
    const nowMs = Date.now();
    const patched = patchSnapshotSpacesFeed(
      latestSnapshot.spaces,
      new Set(spaceKeys),
      deps.cfg.deskV1StateDir,
      deps.cfg.stateDir,
      nowMs,
      deps.liveVoiceTailer ? (key) => deps.liveVoiceTailer!.getItemsForSpace(key) : undefined
    );
    if (!patched.changed) return false;
    latestSnapshot = {
      ...latestSnapshot,
      generatedAt: nowMs,
      spaces: patched.spaces,
    };
    wsRef?.broadcastSnapshot(latestSnapshot);
    deps.onSnapshot?.(latestSnapshot);
    return true;
  };

  const spaceState: SpaceStateTrackerApi =
    deps.spaceState ??
    createSpaceStateTracker({
      store: deps.store,
      onGitBranchResolved: triggerRefresh,
    });

  const promptQueue: PromptQueueServiceApi =
    deps.promptQueue ??
    createPromptQueueService({
      store: deps.store,
      herdr: deps.herdr,
      onDrained: triggerRefresh,
    });

  const refreshSnapshot = async (): Promise<DeskSnapshot> => {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      const refreshStartMs = Date.now();
      const [decisions, voiceStatus] = await Promise.all([
        Effect.runPromise(deps.askJake.readDecisions()),
        deps.voice.engineStatus(),
      ]);
      const openCounts = new Map<string, number>();
      for (const d of decisions) {
        if (d.status === "open") {
          openCounts.set(d.spaceKey, (openCounts.get(d.spaceKey) ?? 0) + 1);
        }
      }
      const herdrRes = await Effect.runPromise(deps.herdr.readSnapshot(openCounts));
      const trackedSpaces = spaceState.applyToSpaces(herdrRes.spaces);
      const enrichedSpaces = deps.checklist
        ? deps.checklist.enrichSpaces(trackedSpaces, decisions)
        : trackedSpaces.map((s) => ({
            ...s,
            checklist:
              s.checklist.length > 0
                ? s.checklist
                : extractDeterministicChecklist(
                    s,
                    decisions.filter((d) => d.spaceKey === s.spaceKey && d.status === "open")
                  ),
          }));
      promptQueue.observeAndDrain(enrichedSpaces);
      const guardedSpaces = deps.staleAgyGuard
        ? deps.staleAgyGuard.applyToSpaces(enrichedSpaces)
        : enrichedSpaces;
      const staleAgyInodes = deps.staleAgyGuard?.getStaleInodeMap();
      const rolloverCandidates = deps.rollover.computeCandidates(guardedSpaces);
      const baseTelemetry = deps.telemetry ? deps.telemetry.getTelemetry(guardedSpaces) : EMPTY_FLEET_TELEMETRY;
      const quotaBurn = deps.quotaBurn
        ? deps.quotaBurn.getQuotaBurn(guardedSpaces, baseTelemetry.quotas, herdrRes.paneSessionIds)
        : baseTelemetry.quotaBurn;
      const licensePool = deps.licensePool
        ? deps.licensePool.getLicensePool()
        : baseTelemetry.licensePool;
      const tokenSummary30d = deps.tokenLedger30d
        ? deps.tokenLedger30d.getSummary()
        : baseTelemetry.tokenSummary30d;
      const nowMs = Date.now();
      let pairedDeviceCount = 0;
      try {
        pairedDeviceCount = deps.store.listDevices().filter((d) => d.expiresAt > nowMs).length;
      } catch {
        pairedDeviceCount = 0;
      }
      const techStats = computeTechStats({
        startedAtMs: serverStartedAtMs,
        nowMs,
        serverGitSha,
        localWsClients: portKind === "local" ? wsRef?.getClientCount() ?? 0 : 0,
        remoteWsClients:
          portKind === "remote"
            ? wsRef?.getClientCount() ?? 0
            : deps.getRemoteWsClientCount?.() ?? 0,
        pairedDeviceCount,
        snapshotRefreshMs: nowMs - refreshStartMs,
        spaces: guardedSpaces,
        herdrOnline: herdrRes.online,
        voiceEngine: voiceStatus.engine,
        activeVoiceSessions: deps.voice.getActiveSessionCount?.() ?? 0,
      });
      const telemetry = {
        ...baseTelemetry,
        ...(quotaBurn !== undefined ? { quotaBurn } : {}),
        ...(licensePool !== undefined ? { licensePool } : {}),
        ...(tokenSummary30d !== undefined ? { tokenSummary30d } : {}),
        techStats,
      };
      const reviewQueueSummary = reviewQueue.getQueue({
        spaces: guardedSpaces,
        decisions,
        permissions: herdrRes.permissions,
        staleAgyInodes,
        linearSnapshot: deps.linearRoadmap?.getSnapshot() ?? null,
      });
      latestSnapshot = {
        schemaVersion: "desk-v2-1",
        generatedAt: nowMs,
        port: deps.cfg.port,
        herdrOnline: herdrRes.online,
        herdrError: herdrRes.error,
        spaces: guardedSpaces,
        decisions,
        permissions: herdrRes.permissions,
        rolloverCandidates,
        voice: voiceStatus,
        telemetry,
        reviewQueue: reviewQueueSummary,
        ...(deps.agenda ? { agenda: deps.agenda.getSummary({ spaces: guardedSpaces }, { compact: true }) } : {}),
        security: currentSecurityState(),
      };
      wsRef?.broadcastSnapshot(latestSnapshot);
      if (portKind === "local") {
        try {
          deps.athenaIndex?.syncLiveState(latestSnapshot);
        } catch {
          // non-fatal: never block or fail Desk snapshot refresh
        }
      }
      deps.onSnapshot?.(latestSnapshot);
      return latestSnapshot;
    })().finally(() => {
      refreshInFlight = null;
      if (!stopping && pendingFastFeedSpaces.size > 0) {
        const queued = Array.from(pendingFastFeedSpaces);
        pendingFastFeedSpaces.clear();
        refreshFeedForSpaces(queued);
      }
    });
    return refreshInFlight;
  };

  const pushExternalSnapshot = (snap: DeskSnapshot) => {
    const sec = currentSecurityState();
    const sameSecurity =
      snap.security !== undefined &&
      snap.security.localLockMode === sec.localLockMode &&
      snap.security.requireBiometricStepUp === sec.requireBiometricStepUp &&
      snap.security.revision === sec.revision;
    latestSnapshot = sameSecurity ? snap : { ...snap, security: sec };
    wsRef?.broadcastSnapshot(latestSnapshot);
  };

  const app = new Hono();

  // RFC 9110 HTTP gzip/deflate compression across API and HTML routes
  app.use("*", createCompressionMiddleware());

  // Security guard middleware on all /api/* routes
  app.use("/api/*", async (c, next) => {
    if (stopping) {
      return c.json({ error: "Desk Server is stopping" }, 503);
    }
    const hdrs = normalizeHeaders(c.req.raw.headers);
    const reqOrigin = typeof hdrs.origin === "string" ? hdrs.origin : "";
    if (portKind === "local" && reqOrigin && deps.cfg.devOrigins.includes(reqOrigin)) {
      c.header("Access-Control-Allow-Origin", reqOrigin);
      c.header("Access-Control-Allow-Methods", "GET, HEAD, POST, PATCH, DELETE, OPTIONS");
      c.header(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, Range, If-Range, If-None-Match, X-Desk-Local-Unlock, X-Desk-Biometric-Challenge, X-Desk-Biometric-Signature, X-Desk-Capabilities, X-Desk-Sample-Rate, X-Desk-Condition"
      );
      c.header(
        "Access-Control-Expose-Headers",
        "Content-Range, Accept-Ranges, Content-Length, ETag, Last-Modified, X-Desk-Artifact-Id, X-Desk-Artifact-Kind, X-Desk-Artifact-Title, X-Desk-Artifact-Local, X-Desk-Payload-Format"
      );
      if (c.req.method === "OPTIONS") {
        return c.body(null, 204);
      }
    }
    const checked = await Effect.runPromise(
      deps.guard.checkHttp(portKind, c.req.method, c.req.path, hdrs, deviceLookup).pipe(Effect.either)
    );
    if (checked._tag === "Left") {
      return c.json({ error: checked.left.reason }, checked.left.status as 403);
    }
    c.set("authOrigin" as never, checked.right.origin as never);
    c.set("authIsHttps" as never, checked.right.isHttps as never);
    c.set("authDeviceId" as never, checked.right.deviceId as never);
    c.set("authMethod" as never, (checked.right.authMethod ?? "local") as never);
    c.set("authDeviceSource" as never, (checked.right.deviceSource ?? null) as never);
    c.set("authDeviceTokenHash" as never, (checked.right.deviceTokenHash ?? null) as never);
    await next();
  });

  const localUnlock = registerDeviceAuthRoutes(app, {
    portKind,
    cfg: deps.cfg,
    store: deps.store,
    voice: deps.voice,
    hardwareAuth,
    getLocalLockMode: () => securitySettings.getLocalLockMode(),
    onDeviceRevoked: deps.onDeviceRevoked,
    onLocalUnlockRevoked: (deviceId) => {
      wsRef?.closeUnlockedClientsForDevice(deviceId);
    },
    onAllLocalUnlocksRevoked: () => {
      wsRef?.closeAllUnlockedClients();
    },
  });

  registerSecuritySettingsRoutes(app, {
    portKind,
    store: deps.store,
    securitySettings,
    hardwareAuth,
    requireHardwareKeys: deps.cfg.security?.requireHardwareKeys === true,
    isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
      deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
  });

  const unsubscribeSecurityMode = securitySettings.onModeChanged(({ previous, current }) => {
    if (stopping) return;
    if (portKind === "remote" && previous === "off" && current !== "off") {
      localUnlock.revokeAllLocalUnlocks();
    }
    latestSnapshot = {
      ...latestSnapshot,
      generatedAt: Date.now(),
      security: currentSecurityState(),
    };
    wsRef?.broadcastSnapshot(latestSnapshot);
  });

  registerAuthHandshakeRoutes(app, {
    portKind,
    store: deps.store,
    hardwareAuth,
  });

  registerFilePreviewRoutes(app, {
    portKind,
    store: deps.store,
    filePreview,
    localUnlock,
    maxConcurrentMediaStreams: opts.maxConcurrentMediaStreams,
    isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
      deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
  });

  registerReviewQueueRoutes(app, {
    portKind,
    reviewQueue,
    getSnapshot: () => latestSnapshot,
    getStaleAgyInodes: () => deps.staleAgyGuard?.getStaleInodeMap(),
    getLinearSnapshot: () => deps.linearRoadmap?.getSnapshot() ?? null,
    localUnlock,
    triggerRefresh,
  });

  if (deps.agenda) {
    const agenda = deps.agenda;
    registerAgendaRoutes(app, {
      portKind,
      agenda,
      getSnapshot: () => latestSnapshot,
      localUnlock,
      publish: () => {
        const s = latestSnapshot;
        const reviewQueueNow = reviewQueue.getQueue({
          spaces: s.spaces,
          decisions: s.decisions,
          permissions: s.permissions,
          staleAgyInodes: deps.staleAgyGuard?.getStaleInodeMap(),
          linearSnapshot: deps.linearRoadmap?.getSnapshot() ?? null,
        });
        const snap = { ...s, generatedAt: Date.now(), reviewQueue: reviewQueueNow, agenda: agenda.getSummary(s, { compact: true }) };
        pushExternalSnapshot(snap);
        deps.onSnapshot?.(snap);
      },
    });
  }

  registerAthenaRoutes(app, {
    portKind,
    athenaIndex: portKind === "local" ? deps.athenaIndex : undefined,
    getSnapshot: () => latestSnapshot,
  });

  registerAuditRoutes(app, {
    portKind,
    store: deps.store,
    getSnapshot: () => latestSnapshot,
    findPaneOwner,
    localUnlock,
  });

  registerLinearRoutes(app, {
    portKind,
    linearRoadmap: deps.linearRoadmap,
    linearWrite: deps.linearWrite,
  });

  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      service: "desk-v2",
      portKind,
      port: portKind === "remote" ? deps.cfg.tailnet.port : deps.cfg.port,
      herdrOnline: latestSnapshot.herdrOnline,
      spaces: latestSnapshot.spaces.length,
      memory: readProcessMemoryStats(),
    })
  );

  app.get("/api/snapshot", async (c) => {
    if (latestSnapshot.spaces.length === 0 && !latestSnapshot.herdrOnline) {
      await refreshSnapshot();
    }
    const unlocked = localUnlock.isRequestLocalUnlocked(c);
    if (portKind === "remote" && unlocked) {
      c.header("Cache-Control", "no-store");
    }
    const reqUrl = new URL(c.req.url, "http://127.0.0.1");
    const caps = parseDeskCapabilities(normalizeHeaders(c.req.raw.headers), reqUrl.searchParams);
    const activeSpaceKey = parseActiveSpaceParam(reqUrl.searchParams);
    return c.json(
      clientSnapshot(
        latestSnapshot,
        unlocked,
        caps.lazyFeeds ? { lazyFeeds: true, activeSpaceKey } : undefined
      )
    );
  });

  registerMacReleaseRoutes(app, macReleases);

  registerTerminalRoutes(app, {
    portKind,
    herdr: deps.herdr,
    getSnapshot: () => latestSnapshot,
    findPaneOwner,
    localUnlock,
    hardwareAuth,
    deskWorkspaceLabel: deps.cfg.deskWorkspaceLabel,
    triggerRefresh,
  });

  registerArtifactRoutes(app, {
    portKind,
    herdr: deps.herdr,
    localUnlock,
    getSnapshot: () => latestSnapshot,
  });

  registerSpaceRoutes(app, {
    portKind,
    herdr: deps.herdr,
    checklist: deps.checklist,
    localUnlock,
    hardwareAuth,
    isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
      deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
    deskWorkspaceLabel: deps.cfg.deskWorkspaceLabel,
    getSnapshot: () => latestSnapshot,
    refreshSnapshot,
    triggerRefresh,
  });

  registerActionRoutes(app, {
    portKind,
    herdr: deps.herdr,
    askJake: deps.askJake,
    localUnlock,
    getSnapshot: () => latestSnapshot,
    triggerRefresh,
    refreshAfterSend,
  });

  registerPermissionRoutes(app, {
    portKind,
    store: deps.store,
    guard: deps.guard,
    deviceLookup,
    hardwareAuth,
    deskWorkspaceLabel: deps.cfg.deskWorkspaceLabel,
    herdr: deps.herdr,
    getSnapshot: () => latestSnapshot,
    findPaneOwner,
    localUnlock,
    triggerRefresh,
  });

  registerQueueRoutes(app, {
    portKind,
    queue: promptQueue,
    getSnapshot: () => latestSnapshot,
    localUnlock,
    triggerRefresh,
    refreshAfterSend,
  });

  registerRolloverRoutes(app, {
    portKind,
    rollover: deps.rollover,
    getSnapshot: () => latestSnapshot,
    triggerRefresh,
  });

  registerVoiceSpeakerGateRoutes(app, {
    portKind,
    store: deps.store,
    speakerGate,
    isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
      deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
  });

  app.get("/api/voice", async (c) => {
    const authOrigin = String(c.get("authOrigin" as never) ?? "local");
    return c.json(await deps.voice.getStatusPayload(authOrigin, portKind));
  });

  app.post("/api/voice", async (c) => {
    const authOrigin = String(c.get("authOrigin" as never) ?? "local");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return c.json({ ok: false, error: "bad request" }, 400);
    }
    const rawHdrs = normalizeHeaders(c.req.raw.headers);
    const clientMeta = extractVoiceClientMeta(rawHdrs);
    const requestedCaps = extractVoiceRequestedCapabilities(rawHdrs, c.req.url);
    const res = await deps.voice.handlePost(body, authOrigin, portKind, clientMeta, requestedCaps);
    return c.json(res);
  });

  app.get("/api/voicews", (c) => c.json({ error: "WebSocket upgrade required" }, 426));
  app.get("/api/ws", (c) => c.json({ error: "WebSocket upgrade required" }, 426));

  // Lightweight self-contained local admin/pairing page (local) & minimal status page (remote)
  registerAdminPageRoutes(app, {
    portKind,
    guard: deps.guard,
    deviceLookup,
    isStopping: () => stopping,
  });

  const listener = getRequestListener(app.fetch);
  const server = http.createServer(listener);

  wsRef = attachDeskWebSockets(server, {
    portKind,
    guard: deps.guard,
    deviceLookup,
    herdr: deps.herdr,
    voice: deps.voice,
    localUnlock,
    hardwareAuth,
    isStopping: () => stopping,
    getSnapshot: () => latestSnapshot,
    clientSnapshot,
    findPaneOwner,
    triggerRefresh,
    heartbeatIntervalMs: opts.wsHeartbeatMs,
    maxPushClients: opts.wsMaxPushClients,
    maxPushBufferedBytes: opts.wsMaxPushBufferedBytes,
    maxPushConsecutiveDrops: opts.wsMaxPushConsecutiveDrops,
    maxTerminalBufferedBytes: opts.wsMaxTerminalBufferedBytes,
    maxTerminalConsecutiveDrops: opts.wsMaxTerminalConsecutiveDrops,
    volatileTelemetryThrottleMs: opts.wsVolatileTelemetryThrottleMs,
    clock: opts.wsClock,
  });

  const pollTimer = pollMs > 0 ? setInterval(() => triggerRefresh(), pollMs) : null;
  const deviceSweepTimer =
    portKind === "remote" ? setInterval(() => wsRef?.sweepRevokedSessions(), DEVICE_SWEEP_MS) : null;
  const memoryMonitorIntervalMs =
    opts.memoryMonitorIntervalMs ?? (portKind === "local" && pollMs > 0 ? 60_000 : 0);
  const memoryMonitor =
    memoryMonitorIntervalMs > 0
      ? createMemoryMonitor({
          intervalMs: memoryMonitorIntervalMs,
          getDiagnostics: () => ({
            localWsClients: portKind === "local" ? wsRef?.getClientCount() ?? 0 : 0,
            remoteWsClients:
              portKind === "remote"
                ? wsRef?.getClientCount() ?? 0
                : deps.getRemoteWsClientCount?.() ?? 0,
            maxWsBufferedBytes: Math.max(
              wsRef?.getMaxBufferedBytes() ?? 0,
              deps.getRemoteMaxWsBufferedBytes?.() ?? 0
            ),
            spaces: latestSnapshot.spaces.length,
          }),
        })
      : null;

  return {
    server,
    app,
    refreshSnapshot,
    refreshFeedForSpaces,
    pushExternalSnapshot,
    sweepRevokedSessions: (revokedDeviceId?: string) => {
      if (revokedDeviceId) {
        hardwareAuth.revokeDevice(revokedDeviceId);
        localUnlock.revokeLocalUnlockForDevice(revokedDeviceId);
        filePreview.revokeForDevice(revokedDeviceId);
      }
      wsRef?.sweepRevokedSessions(revokedDeviceId);
    },
    getWsClientCount: () => wsRef?.getClientCount() ?? 0,
    getMaxWsBufferedBytes: () => wsRef?.getMaxBufferedBytes() ?? 0,
    getSnapshot: () => latestSnapshot,
    async close() {
      stopping = true;
      unsubscribeSecurityMode();
      memoryMonitor?.stop();
      if (pollTimer) clearInterval(pollTimer);
      if (deviceSweepTimer) clearInterval(deviceSweepTimer);
      deps.telemetry?.stop();
      if (portKind === "local") {
        deps.feedReader?.stop?.();
        deps.liveVoiceTailer?.stop();
        deps.licensePool?.stop();
        deps.tokenLedger30d?.stop();
        deps.athenaIndex?.stop();
        deps.linearRoadmap?.stop();
      }
      deps.checklist?.stop();
      await (deps.voice.stopAsync ? deps.voice.stopAsync() : Promise.resolve(deps.voice.stop()));
      if (ownedSpeakerGate) {
        await speakerGate.close();
      }
      wsRef?.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
