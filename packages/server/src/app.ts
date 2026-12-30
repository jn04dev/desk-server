import http from "node:http";
import { getRequestListener } from "@hono/node-server";
import { Effect } from "effect";
import { Hono } from "hono";
import {
  EMPTY_FLEET_TELEMETRY,
  type DeskSnapshot,
  type ServerIdentity,
} from "@desk-v2/schema";
import type { AskJakeAdapterApi } from "./adapters/askJake.js";
import type { ChecklistServiceApi } from "./adapters/checklist.js";
import type { FeedReaderApi } from "./adapters/feedReader.js";
import type { LiveVoicePaneTailerApi } from "./adapters/liveVoicePaneTailer.js";
import { createFilePreviewService, type FilePreviewServiceApi } from "./adapters/filePreview.js";
import type { HerdrAdapterApi } from "./adapters/herdr.js";
import { patchSnapshotSpacesFeed } from "./adapters/herdrArtifacts.js";
import { createPromptQueueService, type PromptQueueServiceApi } from "./adapters/promptQueue.js";
import type { LicensePoolAdapterApi } from "./adapters/licensePool.js";
import type { LinearRoadmapAdapterApi } from "./adapters/linearRoadmap.js";
import type { LinearWriteAdapterApi } from "./adapters/linearWrite.js";
import type { MasterFileIndexApi } from "./adapters/masterFileIndex.js";
import type { QuotaBurnServiceApi } from "./adapters/quotaBurn.js";
import { createReviewQueueService, type ReviewQueueServiceApi } from "./adapters/reviewQueue.js";
import type { RolloverAdapterApi } from "./adapters/rollover.js";
import { createSpaceStateTracker, type SpaceStateTrackerApi } from "./adapters/spaceStateTracker.js";
import type { FleetTelemetryAdapterApi } from "./adapters/telemetry.js";
import type { TokenLedger30dAdapterApi } from "./adapters/tokenLedger30d.js";
import type { AthenaIndexServiceApi } from "./athena/service.js";
import type { Attendance } from "./attendance/attendance.js";
import { createClientSnapshotView } from "./clientSnapshot.js";
import {
  createSecuritySettingsController,
  DEFAULT_LOCAL_LOCK_MODE,
  type DeskConfig,
  type SecuritySettingsController,
} from "./config.js";
import { createFleetRefresh, type FleetRefresh, type RefreshJob } from "./fleetRefresh.js";
import { registerActionRoutes } from "./http/actionRoutes.js";
import { registerAdminPageRoutes } from "./http/adminPage.js";
import { registerArtifactRoutes } from "./http/artifactRoutes.js";
import { registerAthenaRoutes } from "./http/athenaRoutes.js";
import { registerAttendanceRoutes } from "./http/attendanceRoutes.js";
import { registerAuditRoutes } from "./http/auditRoutes.js";
import type { BackendControl } from "./http/backendRoutes.js";
import { registerAuthHandshakeRoutes } from "./http/authHandshakeRoutes.js";
import type { CompletionWatcherApi } from "./events/completionWatcher.js";
import { registerCompletionRoutes } from "./http/completionRoutes.js";
import { createCompressionMiddleware } from "./http/compressionMiddleware.js";
import { registerDeviceAuthRoutes } from "./http/deviceAuthRoutes.js";
import { registerFilePreviewRoutes } from "./http/filePreviewRoutes.js";
import { registerLinearRoutes } from "./http/linearRoutes.js";
import { registerMasterFileIndexRoutes } from "./http/masterFileIndexRoutes.js";
import { registerMemoryRoutes } from "./http/memoryRoutes.js";
import { registerPermissionRoutes } from "./http/permissionRoutes.js";
import { registerQueueRoutes } from "./http/queueRoutes.js";
import { registerReviewQueueRoutes } from "./http/reviewQueueRoutes.js";
import { registerAgendaRoutes } from "./http/agendaRoutes.js";
import type { AgendaServiceApi } from "./adapters/agendaService.js";
import type { ApprovalService } from "./approvals/approvalService.js";
import type { AutoDeferral } from "./approvals/autoDeferral.js";
import { registerApprovalRoutes } from "./http/approvalRoutes.js";
import type { DecisionThreads } from "./decisions/decisionThreads.js";
import { registerDecisionThreadRoutes } from "./http/decisionThreadRoutes.js";
import { registerInboxRoutes } from "./http/inboxRoutes.js";
import type { SpaceInbox } from "./inbox/spaceInbox.js";
import type { SpaceGroups } from "./groups/spaceGroups.js";
import { registerSpaceGroupRoutes } from "./http/spaceGroupRoutes.js";
import { registerRolloverRoutes } from "./http/rolloverRoutes.js";
import { registerSecuritySettingsRoutes } from "./http/securitySettingsRoutes.js";
import { makeSendRefresh } from "./http/sendRefresh.js";
import { registerSpaceRoutes } from "./http/spaceRoutes.js";
import { registerSystemRoutes } from "./http/systemRoutes.js";
import { registerTerminalRoutes } from "./http/terminalRoutes.js";
import { registerVoiceSpeakerGateRoutes } from "./http/voiceSpeakerGateRoutes.js";
import { attachDeskWebSockets, type DeskWebSocketsApi } from "./http/wsUpgrade.js";
import { withoutHeldSpaces } from "./heldSpaces.js";
import type { MemoryServiceApi } from "./memory/service.js";
import { createMemoryMonitor } from "./memoryGuard.js";
import {
  createMacReleaseService,
  registerMacReleaseRoutes,
  resolveMacReleaseBundleId,
  resolveMacReleaseDir,
  type MacReleaseServiceApi,
} from "./releases/macRelease.js";
import {
  parseActiveSpaceParam,
  parseDeskCapabilities,
} from "./snapshotDelta.js";
import { createSnapshotBuilder } from "./snapshotBuilder.js";
import {
  createHardwareAuthController,
  type HardwareAuthController,
} from "./security/cryptoAuth.js";
import type { DeviceLookup, PortKind, SecurityGuardApi } from "./security/guard.js";
import type { EventStoreApi } from "./store/sqlite.js";
import { createServerIdentity } from "./version.js";
import type { VoiceServiceApi } from "./voice/hub.js";
import { createSpeakerGateController, type SpeakerGateController } from "./voice/speakerVerifier.js";
import type { StaleAgyGuardApi } from "./voice/staleAgyGuard.js";
import { extractVoiceClientMeta, extractVoiceRequestedCapabilities } from "./voice/voiceDiagnostics.js";

export interface DeskServerDeps {
  readonly cfg: DeskConfig;
  /** Both listeners get the same one. */
  readonly identity?: ServerIdentity;
  readonly backendControl?: BackendControl;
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
  /** Both listeners must get the same one whenever they share a state tracker or a prompt queue. */
  readonly fleetRefresh?: FleetRefresh;
  readonly promptQueue?: PromptQueueServiceApi;
  readonly checklist?: ChecklistServiceApi;
  readonly macReleases?: MacReleaseServiceApi;
  readonly filePreview?: FilePreviewServiceApi;
  readonly masterFileIndex?: MasterFileIndexApi;
  /** Tiered agent history. Both listeners get the same one; the local one stops it. */
  readonly memory?: MemoryServiceApi;
  readonly reviewQueue?: ReviewQueueServiceApi;
  readonly agenda?: AgendaServiceApi;
  readonly approvals?: ApprovalService;
  readonly autoDeferral?: AutoDeferral;
  /** Both listeners get the same one of each. */
  readonly attendance?: Attendance;
  readonly inbox?: SpaceInbox;
  readonly spaceGroups?: SpaceGroups;
  readonly decisionThreads?: DecisionThreads;
  readonly athenaIndex?: AthenaIndexServiceApi;
  readonly liveVoiceTailer?: LiveVoicePaneTailerApi;
  readonly linearRoadmap?: LinearRoadmapAdapterApi;
  readonly linearWrite?: LinearWriteAdapterApi;
  /** Both listeners get the same one, fed from `onSnapshot`. */
  readonly completions?: CompletionWatcherApi;
  readonly onSnapshot?: (snap: DeskSnapshot) => void;
  readonly onDeviceRevoked?: (deviceId: string) => void;
}

export interface DeskServerHandle {
  readonly server: http.Server;
  readonly app: Hono;
  readonly refreshSnapshot: () => Promise<DeskSnapshot>;
  readonly refreshFeedForSpaces?: (spaceKeys: ReadonlyArray<string>) => boolean;
  /** Sends the stored queues (agenda, review queue, approvals, attendance, inbox, groups, decision threads) again on the current Spaces, without reading Herdr. */
  readonly publishQueues: () => void;
  readonly pushExternalSnapshot: (snap: DeskSnapshot) => void;
  readonly sweepRevokedSessions: (revokedDeviceId?: string) => void;
  readonly getWsClientCount: () => number;
  readonly getMaxWsBufferedBytes: () => number;
  readonly getSnapshot: () => DeskSnapshot;
  readonly close: () => Promise<void>;
}

const DEVICE_SWEEP_MS = 30_000;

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
    wsCloseGraceMs?: number;
    wsClock?: () => number;
    memoryMonitorIntervalMs?: number;
    maxConcurrentMediaStreams?: number;
  } = {}
): DeskServerHandle {
  const portKind: PortKind = opts.portKind ?? "local";
  const pollMs = opts.pollMs ?? 2500;
  const serverStartedAtMs = deps.serverStartedAtMs ?? Date.now();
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
      requireBiometricForRemoteShell: deps.cfg.security?.requireBiometricForRemoteShell,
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

  /** For everything but the display: Spaces held after a failed Herdr read are not in it. */
  const liveSnapshot = () => withoutHeldSpaces(latestSnapshot);
  const findPaneOwner = (paneId: string) =>
    liveSnapshot().spaces.find((s) => s.panes.some((p) => p.paneId === paneId));

  const isDeviceCredentialActive = (id: string, source: "sqlite" | "legacy_v1", tokenHash?: string | null) =>
    deps.guard.isDeviceCredentialActive(id, source, deviceLookup, tokenHash);

  const clientSnapshot = createClientSnapshotView(portKind);

  const publish = (snap: DeskSnapshot): DeskSnapshot => {
    latestSnapshot = snap;
    wsRef?.broadcastSnapshot(snap);
    deps.onSnapshot?.(snap);
    return snap;
  };

  const fleetRefresh = deps.fleetRefresh ?? createFleetRefresh();
  const shutdownController = new AbortController();
  const pendingFastFeedSpaces = new Set<string>();
  const triggerRefresh = () => {
    if (stopping) return;
    void refreshSnapshot().catch(() => {
      // keep background refresh non-fatal
    });
  };
  const refreshAfterSend = makeSendRefresh(
    deps.herdr,
    fleetRefresh.waitingPanes,
    () => {
      if (stopping) return;
      void fleetRefresh.refreshFromNow(refreshJob).catch(() => {
        // non-fatal: the next poll reads again
      });
    },
    shutdownController.signal
  );

  const refreshFeedForSpaces = (spaceKeys: ReadonlyArray<string>): boolean => {
    if (stopping || spaceKeys.length === 0 || liveSnapshot().spaces.length === 0) return false;
    if (fleetRefresh.isRunning()) {
      if (pendingFastFeedSpaces.size === 0) {
        fleetRefresh.afterCurrent(() => {
          const queued = Array.from(pendingFastFeedSpaces);
          pendingFastFeedSpaces.clear();
          refreshFeedForSpaces(queued);
        });
      }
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
    publish({ ...latestSnapshot, generatedAt: nowMs, spaces: patched.spaces });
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
      deskWorkspaceLabel: deps.cfg.deskWorkspaceLabel,
    });

  const wsClientCounts = () => {
    const own = wsRef?.getClientCount() ?? 0;
    return portKind === "local"
      ? { local: own, remote: deps.getRemoteWsClientCount?.() ?? 0 }
      : { local: 0, remote: own };
  };
  const builder = createSnapshotBuilder(deps, {
    spaceState,
    promptQueue,
    reviewQueue,
    serverStartedAtMs,
    wsClientCounts,
    securityState: currentSecurityState,
  });

  const refreshJob: RefreshJob = {
    read: builder.read,
    publish: (read) => {
      if (stopping) return latestSnapshot;
      const snap = publish(builder.build(read, latestSnapshot));
      if (portKind === "local") {
        if (read.herdr.online) deps.memory?.noteLiveSessions(read.herdr.paneSessionIds?.values() ?? []);
        try {
          deps.athenaIndex?.syncLiveState(liveSnapshot());
        } catch {
          // non-fatal: never block or fail Desk snapshot refresh
        }
      }
      return snap;
    },
  };
  const refreshSnapshot = async (): Promise<DeskSnapshot> =>
    stopping ? latestSnapshot : fleetRefresh.refresh(refreshJob);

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

  const publishQueues = () => {
    if (stopping) return;
    const snap = { ...latestSnapshot, generatedAt: Date.now(), ...builder.projectQueues(latestSnapshot) };
    pushExternalSnapshot(snap);
    deps.onSnapshot?.(snap);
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
  });

  registerSecuritySettingsRoutes(app, {
    portKind,
    securitySettings,
    hardwareAuth,
    store: deps.store,
    isDeviceCredentialActive,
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

  if (deps.masterFileIndex) {
    registerMasterFileIndexRoutes(app, {
      portKind,
      masterFileIndex: deps.masterFileIndex,
      localUnlock,
      isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
        deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
    });
  }

  if (deps.memory) {
    registerMemoryRoutes(app, {
      portKind,
      memory: deps.memory,
      localUnlock,
      isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
        deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
    });
  }

  registerReviewQueueRoutes(app, {
    portKind,
    reviewQueue,
    getSnapshot: liveSnapshot,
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
      getSnapshot: liveSnapshot,
      localUnlock,
      publish: publishQueues,
    });
  }

  if (deps.approvals) {
    registerApprovalRoutes(app, {
      portKind,
      approvals: deps.approvals,
      getSnapshot: liveSnapshot,
      localUnlock,
      isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
        deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
    });
  }

  if (deps.attendance) {
    registerAttendanceRoutes(app, {
      portKind,
      attendance: deps.attendance,
      localUnlock,
      isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
        deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
    });
  }

  if (deps.inbox) {
    registerInboxRoutes(app, {
      portKind,
      inbox: deps.inbox,
      getSnapshot: liveSnapshot,
      localUnlock,
      isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
        deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
      publish: publishQueues,
    });
  }

  if (deps.spaceGroups) {
    registerSpaceGroupRoutes(app, {
      portKind,
      groups: deps.spaceGroups,
      getSnapshot: liveSnapshot,
      localUnlock,
      isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
        deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
      publish: publishQueues,
    });
  }

  if (deps.decisionThreads) {
    registerDecisionThreadRoutes(app, {
      portKind,
      threads: deps.decisionThreads,
      getSnapshot: liveSnapshot,
      localUnlock,
      isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
        deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
      publish: publishQueues,
      refreshAfterSend,
    });
  }

  registerAthenaRoutes(app, {
    portKind,
    athenaIndex: portKind === "local" ? deps.athenaIndex : undefined,
    getSnapshot: liveSnapshot,
  });

  registerAuditRoutes(app, {
    portKind,
    store: deps.store,
    getSnapshot: liveSnapshot,
    findPaneOwner,
    localUnlock,
  });

  registerLinearRoutes(app, {
    portKind,
    linearRoadmap: deps.linearRoadmap,
    linearWrite: deps.linearWrite,
  });

  registerSystemRoutes(app, {
    portKind,
    port: portKind === "remote" ? deps.cfg.tailnet.port : deps.cfg.port,
    identity: deps.identity ?? createServerIdentity(deps.cfg.backendMode),
    herdr: deps.herdr,
    localUnlock,
    isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
      deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
    getShownSnapshot: () => latestSnapshot,
    getSnapshot: liveSnapshot,
    refreshSnapshot,
    triggerRefresh,
    control: deps.backendControl,
    refreshFromNow: () => fleetRefresh.refreshFromNow(refreshJob),
  });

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
    getSnapshot: liveSnapshot,
    findPaneOwner,
    localUnlock,
    hardwareAuth,
    securitySettings,
    isDeviceCredentialActive,
    deskWorkspaceLabel: deps.cfg.deskWorkspaceLabel,
    triggerRefresh,
  });

  registerArtifactRoutes(app, {
    portKind,
    herdr: deps.herdr,
    localUnlock,
    getSnapshot: liveSnapshot,
  });

  registerSpaceRoutes(app, {
    portKind,
    herdr: deps.herdr,
    localUnlock,
    hardwareAuth,
    securitySettings,
    isDeviceCredentialActive,
    deskWorkspaceLabel: deps.cfg.deskWorkspaceLabel,
    getSnapshot: liveSnapshot,
    refreshSnapshot,
    triggerRefresh,
  });

  registerActionRoutes(app, {
    portKind,
    herdr: deps.herdr,
    askJake: deps.askJake,
    localUnlock,
    getSnapshot: liveSnapshot,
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
    getSnapshot: liveSnapshot,
    findPaneOwner,
    localUnlock,
    triggerRefresh,
  });

  registerQueueRoutes(app, {
    portKind,
    queue: promptQueue,
    deskWorkspaceLabel: deps.cfg.deskWorkspaceLabel,
    getSnapshot: liveSnapshot,
    localUnlock,
    triggerRefresh,
    refreshAfterSend,
  });

  registerRolloverRoutes(app, {
    portKind,
    rollover: deps.rollover,
    deskWorkspaceLabel: deps.cfg.deskWorkspaceLabel,
    getSnapshot: liveSnapshot,
    triggerRefresh,
  });

  registerVoiceSpeakerGateRoutes(app, {
    portKind,
    store: deps.store,
    speakerGate,
    isDeviceCredentialActive: (deviceId, source, expectedTokenHash) =>
      deps.guard.isDeviceCredentialActive(deviceId, source, deviceLookup, expectedTokenHash),
  });

  if (deps.completions) {
    registerCompletionRoutes(app, {
      portKind,
      completions: deps.completions,
      deviceLookup,
      shutdown: shutdownController.signal,
    });
  }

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
    securitySettings,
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
    closeGraceMs: opts.wsCloseGraceMs,
    deskWorkspaceLabel: deps.cfg.deskWorkspaceLabel,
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
            localWsClients: wsClientCounts().local,
            remoteWsClients: wsClientCounts().remote,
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
    publishQueues,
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
    getSnapshot: liveSnapshot,
    async close() {
      stopping = true;
      shutdownController.abort();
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
        await deps.memory?.stop();
        deps.linearRoadmap?.stop();
      }
      await promptQueue.flushPendingDrains();
      await (deps.voice.stopAsync ? deps.voice.stopAsync() : Promise.resolve(deps.voice.stop()));
      if (ownedSpeakerGate) {
        await speakerGate.close();
      }
      wsRef?.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
