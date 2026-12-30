import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { makeAskJakeAdapter } from "./adapters/askJake.js";
import { makeChecklistService } from "./adapters/checklist.js";
import { makeNativeFeedReader } from "./adapters/feedReader.js";
import { createLiveVoicePaneTailer } from "./adapters/liveVoicePaneTailer.js";
import { makeHerdrAdapter } from "./adapters/herdr.js";
import { createHerdrEvents, type HerdrEventsApi } from "./adapters/herdrEvents.js";
import { createHookApprovalWatcher } from "./adapters/hookApprovals.js";
import { makeLicensePoolAdapter } from "./adapters/licensePool.js";
import { makeLinearRoadmapAdapter } from "./adapters/linearRoadmap.js";
import { buildDemoLinearRoadmapFixture } from "./adapters/linearRoadmapParser.js";
import { makeLinearWriteAdapter } from "./adapters/linearWrite.js";
import { createPromptQueueService } from "./adapters/promptQueue.js";
import { createQuotaBurnService } from "./adapters/quotaBurn.js";
import { createMasterFileIndexService, defaultMasterFileRoots } from "./adapters/masterFileIndex.js";
import { createMemoryService } from "./memory/service.js";
import { createReviewQueueService } from "./adapters/reviewQueue.js";
import { createAgendaService } from "./adapters/agendaService.js";
import { createAgendaStore } from "./adapters/agendaStore.js";
import { makeRolloverAdapter } from "./adapters/rollover.js";
import { createSpaceStateTracker } from "./adapters/spaceStateTracker.js";
import { resolveServerGitSha } from "./adapters/techStats.js";
import { makeFleetTelemetryAdapter } from "./adapters/telemetry.js";
import { makeTokenLedger30dAdapter } from "./adapters/tokenLedger30d.js";
import { startVaultBackupTimer } from "./adapters/vaultBackup.js";
import { startApprovals } from "./approvals/startApprovals.js";
import { createAthenaIndexService } from "./athena/service.js";
import { createAgentDiscovery } from "./backend/agentDiscovery.js";
import { createAgentHooks } from "./backend/agentHooks.js";
import { createHerdrBackend } from "./backend/herdrBackend.js";
import { startBackend, type StartedBackend } from "./backend/startBackend.js";
import type { BackendControl } from "./http/backendRoutes.js";
import { startDecisionThreads } from "./decisions/startDecisionThreads.js";
import { createAttendance } from "./attendance/attendance.js";
import { createSpaceGroups } from "./groups/spaceGroups.js";
import { DEFAULT_SPACE_GROUPS_CONFIG } from "./groups/spaceGroupsConfig.js";
import { createSpaceInbox } from "./inbox/spaceInbox.js";
import { createDeskServer, type DeskServerHandle } from "./app.js";
import { createCompletionWatcher } from "./events/completionWatcher.js";
import { createFleetRefresh } from "./fleetRefresh.js";
import { isPrivatePath } from "./privacy.js";
import {
  createSecuritySettingsController,
  DEFAULT_LOCAL_LOCK_MODE,
  defaultNativeCliConfig,
  loadConfig,
  type DeskConfig,
} from "./config.js";
import { saveRequireBiometricForRemoteShell } from "./configPersistence.js";
import { buildDemoFixture } from "./fixtures.js";
import { createHardwareAuthController } from "./security/cryptoAuth.js";
import { createDeskV1DeviceLookup, makeSecurityGuard } from "./security/guard.js";
import { createSqliteEventStore } from "./store/sqlite.js";
import { holdInstance, type InstanceHold } from "./startup/instanceHold.js";
import { createServerIdentity } from "./version.js";
import { makeVoiceService, type VoiceServiceApi } from "./voice/hub.js";
import { recoverStaleAudioState } from "./voice/nativeCliEngine.js";
import { createSpeakerGateController } from "./voice/speakerVerifier.js";
import { createStaleAgyGuard } from "./voice/staleAgyGuard.js";
import { createVoiceDiagnosticsLogger } from "./voice/voiceDiagnostics.js";

export * from "./fleetRefresh.js";
export * from "./privacy.js";
export * from "./remotePrivacy.js";
export * from "./snapshotDelta.js";
export * from "./config.js";
export * from "./configPersistence.js";
export * from "./http/securitySettingsRoutes.js";
export * from "./security/cryptoAuth.js";
export * from "./security/guard.js";
export * from "./store/sqlite.js";
export * from "./adapters/agySubagentGuard.js";
export * from "./adapters/claudeTranscriptLookup.js";
export * from "./adapters/feedOrdering.js";
export * from "./adapters/feedReader.js";
export * from "./adapters/liveVoicePaneTailer.js";
export * from "./adapters/transcriptWatcher.js";
export * from "./adapters/herdr.js";
export * from "./adapters/herdrArtifacts.js";
export * from "./adapters/herdrEvents.js";
export * from "./adapters/herdrStability.js";
export * from "./adapters/exactHookCommand.js";
export * from "./adapters/hookApprovals.js";
export * from "./adapters/filePreview.js";
export * from "./adapters/sessionMetadata.js";
export * from "./adapters/permissionKeys.js";
export * from "./adapters/permissionOptions.js";
export * from "./adapters/permissionPromptPatterns.js";
export * from "./adapters/agyApprovalDialogs.js";
export * from "./adapters/herdrAgentInfo.js";
export * from "./adapters/promptQueue.js";
export * from "./adapters/quotaBurn.js";
export * from "./adapters/masterFileIndex.js";
export * from "./adapters/projectRegistry.js";
export * from "./adapters/reviewQueue.js";
export * from "./adapters/agendaStore.js";
export * from "./adapters/agendaService.js";
export * from "./adapters/agendaValidation.js";
export * from "./adapters/agendaProjection.js";
export * from "./adapters/agendaReviewQueueBridge.js";
export * from "./adapters/spaceStateTracker.js";
export * from "./adapters/askJake.js";
export * from "./adapters/rollover.js";
export * from "./adapters/licensePool.js";
export * from "./adapters/linearRoadmap.js";
export * from "./adapters/linearRoadmapParser.js";
export * from "./adapters/linearWatcher.js";
export * from "./adapters/linearWrite.js";
export * from "./adapters/liveAgyTokens.js";
export * from "./adapters/tokenLedger30d.js";
export * from "./adapters/techStats.js";
export * from "./adapters/telemetry.js";
export * from "./adapters/vaultBackup.js";
export * from "./adapters/checklist.js";
export * from "./approvals/index.js";
export * from "./attendance/attendance.js";
export * from "./decisions/index.js";
export * from "./inbox/index.js";
export * from "./groups/index.js";
export * from "./athena/queryPlanner.js";
export * from "./athena/service.js";
export * from "./http/adminPage.js";
export * from "./http/athenaRoutes.js";
export * from "./http/compressionMiddleware.js";
export {
  MAX_CONCURRENT_MEDIA_STREAMS,
  buildWeakMediaEtag,
  createSafeRangeWebStream,
  matchesIfRange,
  parseByteRangeHeader,
  type ByteRangeParseResult,
} from "./http/filePreviewRoutes.js";
export * from "./http/httpCache.js";
export * from "./http/linearRoutes.js";
export * from "./http/qr.js";
export * from "./http/snapshotBroadcastDiff.js";
export * from "./http/terminalLineDiff.js";
export * from "./http/terminalWsHandler.js";
export * from "./http/voiceSpeakerGateRoutes.js";
export { TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS } from "./http/wsUpgrade.js";
export * from "./geminiVoiceConfig.js";
export * from "./events/completionWatcher.js";
export * from "./http/completionRoutes.js";
export * from "./voice/geminiInstruction.js";
export * from "./voice/voiceContext.js";
export * from "./voice/voiceFeedLog.js";
export * from "./voice/voiceWorkTools.js";
export * from "./voice/engines.js";
export * from "./voice/turnPlayout.js";
export * from "./voice/micGate.js";
export * from "./voice/voiceprintStore.js";
export * from "./voice/speakerModelLoader.js";
export * from "./voice/speakerVerifier.js";
export * from "./voice/voiceDiagnostics.js";
export * from "./voice/nativeAudioBridge.js";
export * from "./voice/nativeCliEngine.js";
export * from "./voice/voiceSession.js";
export * from "./voice/staleAgyGuard.js";
export * from "./voice/voiceErrors.js";
export * from "./voice/hub.js";
export * from "./releases/macRelease.js";
export * from "./memoryGuard.js";
export * from "./memory/service.js";
export * from "./memory/settings.js";
export * from "./memory/store.js";
export * from "./backend/agentDiscovery.js";
export * from "./backend/agentLaunch.js";
export * from "./backend/agentHooks.js";
export * from "./backend/changedLines.js";
export * from "./backend/directRollover.js";
export * from "./backend/embeddedFiles.js";
export * from "./backend/embeddedHerdr.js";
export * from "./backend/herdrBackend.js";
export * from "./backend/launchers.js";
export * from "./backend/livePanes.js";
export * from "./backend/startBackend.js";
export * from "./backend/terminalArbiter.js";
export * from "./backend/terminalStream.js";
export * from "./backend/sessionBackend.js";
export * from "./backend/stopAllAgents.js";
export * from "./startup/instanceLock.js";
export * from "./startup/portReservation.js";
export * from "./version.js";
export * from "./app.js";
export * from "./fixtures.js";

type StartOverrides = Partial<DeskConfig> & {
  demoFixture?: boolean;
  pollMs?: number;
  wsVolatileTelemetryThrottleMs?: number;
};

export type RunningDeskServer = DeskServerHandle & {
  port: number;
  url: string;
  remotePort: number | null;
  remoteUrl: string | null;
};

export async function startDeskV2(overrides: StartOverrides = {}): Promise<RunningDeskServer> {
  const cfg = await Effect.runPromise(loadConfig(overrides));
  const useDemo = overrides.demoFixture === true || process.env.DESK_V2_DEMO === "1";
  const hold = await holdInstance(cfg, useDemo);
  try {
    return await runDeskServer(cfg, useDemo, hold, overrides);
  } catch (err) {
    await hold.release();
    throw err;
  }
}

/** The Space this server runs in, when it runs inside Herdr. */
const ownWorkspaceId = (): string | undefined =>
  process.env.HERDR_WORKSPACE_ID?.trim() || process.env.HERDR_PANE_ID?.split(":")[0]?.trim() || undefined;

async function runDeskServer(
  loadedCfg: DeskConfig,
  useDemo: boolean,
  hold: InstanceHold,
  overrides: StartOverrides
): Promise<RunningDeskServer> {
  const mode = loadedCfg.backendMode ?? "external";
  const herdrBin = loadedCfg.paths?.herdrBin ?? "herdr";
  const started = useDemo ? null : await startBackend({ mode, herdrBin, stateDir: loadedCfg.stateDir });
  try {
    return await runOnBackend(loadedCfg, started, hold, overrides);
  } catch (err) {
    started?.close();
    throw err;
  }
}

/** A voice call has to type into the same Herdr as everything else. */
function withVoiceIn(session: string | undefined, cfg: DeskConfig): DeskConfig {
  if (!session) return cfg;
  const nativeCli = cfg.voice.nativeCli ?? defaultNativeCliConfig();
  const herdrBin = cfg.paths?.herdrBin ?? nativeCli.herdrBin;
  return { ...cfg, voice: { ...cfg.voice, nativeCli: { ...nativeCli, herdrBin, herdrSession: session } } };
}

/** `started` is null for the demo, which has no backend. */
async function runOnBackend(
  loadedCfg: DeskConfig,
  started: StartedBackend | null,
  hold: InstanceHold,
  overrides: StartOverrides
): Promise<RunningDeskServer> {
  const useDemo = started === null;
  const cfg = withVoiceIn(started?.embedded?.session, loadedCfg);
  const fixture = useDemo ? buildDemoFixture() : undefined;
  const identity = createServerIdentity(cfg.backendMode);
  const backend = started?.backend ?? createHerdrBackend({ herdrBin: cfg.paths?.herdrBin, mode: cfg.backendMode });
  const agentDiscovery = createAgentDiscovery();
  // In embedded mode the id from the environment would belong to another Herdr.
  const protectedWorkspaceId = useDemo || started.embedded ? undefined : ownWorkspaceId();

  const dbPath = useDemo ? ":memory:" : path.join(cfg.stateDir, "desk-v2.db");
  const store = createSqliteEventStore(dbPath);
  if (!useDemo) {
    const startupLogger = createVoiceDiagnosticsLogger({ store });
    await recoverStaleAudioState(cfg.stateDir, cfg.voice.nativeCli ?? defaultNativeCliConfig(), {
      logger: startupLogger,
    });
  }
  const hardwareAuth = createHardwareAuthController({
    store,
    requireHardwareKeys: cfg.security?.requireHardwareKeys,
  });
  const securitySettings = createSecuritySettingsController({
    initialMode: cfg.security?.localLockMode ?? DEFAULT_LOCAL_LOCK_MODE,
    requireBiometricForRemoteShell: cfg.security?.requireBiometricForRemoteShell,
    // The demo shares the state folder with the real server and must not change its settings.
    save: useDemo ? undefined : (value) => saveRequireBiometricForRemoteShell(cfg.stateDir, value),
  });
  const deviceLookup = createDeskV1DeviceLookup(cfg.deskV1StateDir, {
    lookupByRawKey: (rawKey) => store.lookupByRawKey(rawKey),
    lookupSessionToken: (rawToken) => hardwareAuth.lookupSessionToken(rawToken),
    getDeviceById: (id) => store.getDeviceById(id),
    isDeviceActive: (id, src, expectedHash) => Boolean(store.isDeviceActive?.(id, src, expectedHash)),
  });
  const guard = makeSecurityGuard({
    localPort: cfg.port,
    devOrigins: cfg.devOrigins,
    tailnet: cfg.tailnet,
    requireHardwareKeys: cfg.security?.requireHardwareKeys,
  });
  let handleRef: DeskServerHandle | null = null;
  let remoteHandle: DeskServerHandle | null = null;
  let voiceRef: VoiceServiceApi | null = null;
  const triggerLocalRefresh = () => {
    void handleRef?.refreshSnapshot().catch(() => {});
  };
  let hookRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let serverClosed = false;
  const scheduleHookRetry = () => {
    if (serverClosed || hookRetryTimer) return;
    hookRetryTimer = setTimeout(() => {
      hookRetryTimer = null;
      if (!serverClosed) triggerLocalRefresh();
    }, 350);
    hookRetryTimer.unref?.();
  };
  const hookApprovalWatcher = useDemo
    ? undefined
    : createHookApprovalWatcher({
        stateDir: cfg.stateDir,
        onChanged: triggerLocalRefresh,
      });
  const spaceState = createSpaceStateTracker({
    store,
    stateDir: useDemo ? undefined : cfg.stateDir,
    onGitBranchResolved: triggerLocalRefresh,
  });
  const feedReader = useDemo
    ? undefined
    : makeNativeFeedReader({
        stateDir: cfg.stateDir,
        deskV1StateDir: cfg.deskV1StateDir,
        store,
        onToolStats: (sKey, paneId, stats) => spaceState.recordToolStats(sKey, paneId, stats),
        onFastFeedUpdate: (spaceKeys) => {
          handleRef?.refreshFeedForSpaces?.(spaceKeys);
        },
      });
  const liveVoiceTailer = useDemo
    ? undefined
    : createLiveVoicePaneTailer({
        backend,
        onFastFeedUpdate: (spaceKeys) => {
          handleRef?.refreshFeedForSpaces?.(spaceKeys);
        },
      });
  const herdr = makeHerdrAdapter({
    deskV1StateDir: cfg.deskV1StateDir,
    stateDir: useDemo ? undefined : cfg.stateDir,
    seatsDir: cfg.seatsDir,
    scratchDir: cfg.scratchDir,
    userName: cfg.userName,
    backend,
    ffBinDir: cfg.paths?.ffBinDir,
    agentDiscovery,
    protectedWorkspaceId,
    deskWorkspaceLabel: cfg.deskWorkspaceLabel,
    privacy: cfg.privacy,
    store,
    feedReader,
    liveVoiceTailer,
    getActiveVoicePaneIds: () => voiceRef?.getActiveTargetPaneIds?.() ?? new Set<string>(),
    onHookRetryNeeded: useDemo ? undefined : scheduleHookRetry,
    fixture,
  });
  const promptQueue = createPromptQueueService({
    store,
    herdr,
    onDrained: triggerLocalRefresh,
    deskWorkspaceLabel: cfg.deskWorkspaceLabel,
  });
  const fleetRefresh = createFleetRefresh();
  const quotaBurn = useDemo
    ? undefined
    : createQuotaBurnService({
        deskV1StateDir: cfg.deskV1StateDir,
        onUpdated: triggerLocalRefresh,
      });
  // Agenda v2 lives in the same desk-v2.db WAL file (memory-only in demo mode, where the store is :memory:).
  const agenda = createAgendaService({
    store: createAgendaStore(store.db ?? null),
    privatePathPatterns: cfg.privacy?.privatePathPatterns,
  });
  const { approvals, autoDeferral, ...approvalsRuntime } = startApprovals({
    cfg,
    herdr,
    events: store,
    demo: useDemo,
    onChanged: () => handleRef?.publishQueues(),
  });
  const attendance = createAttendance({ onChanged: () => handleRef?.publishQueues() });
  const inbox = createSpaceInbox({
    db: store.db ?? null,
    findAgendaItem: ({ workspaceId }) =>
      agenda.getSummary({ spaces: [] }).items.find((i) => i.kind === "objective" && i.spaceId === workspaceId)?.id ?? null,
    onFinished: ({ workspaceId }, lockedFleet) => void agenda.completeForSpace(workspaceId, lockedFleet),
  });
  const spaceGroups = createSpaceGroups({
    db: store.db ?? null,
    config: cfg.spaceGroups ?? DEFAULT_SPACE_GROUPS_CONFIG,
  });
  const decisionThreads = startDecisionThreads({
    cfg,
    herdr,
    store,
    demo: useDemo,
    onChanged: () => handleRef?.publishQueues(),
  });
  const reviewQueue = createReviewQueueService({
    agenda,
    autoScanScratchArtifacts: cfg.features?.autoScanScratchArtifacts === true,
    stateDir: useDemo ? undefined : cfg.stateDir,
    scratchDir: cfg.scratchDir,
    weeklyReportsDir: cfg.paths?.vaultDir
      ? path.join(cfg.paths.vaultDir, "00 Command Centre", "Reports", "weekly-setup")
      : "",
    fixture: useDemo ? { openCount: 0, highPriorityCount: 0, items: [] } : undefined,
  });
  // One index for both listeners: they share its cached scan and its pins.
  const masterFileIndex = createMasterFileIndexService({
    roots: useDemo
      ? []
      : defaultMasterFileRoots({ vaultDir: cfg.paths?.vaultDir ?? null, scratchDir: cfg.scratchDir }),
    stateDir: useDemo ? undefined : cfg.stateDir,
    previewRoots: cfg.privacy?.previewRoots,
    privatePathPatterns: cfg.privacy?.privatePathPatterns,
  });
  // Tiered agent history (JND-149). Off until the owner turns it on in Settings.
  const memory = useDemo ? undefined : createMemoryService({ stateDir: cfg.stateDir, privacy: cfg.privacy });
  const askJake = makeAskJakeAdapter({
    deskV1StateDir: cfg.deskV1StateDir,
    store,
    herdr,
    getSpaces: () => handleRef?.getSnapshot().spaces ?? [],
    fixtureDecisions: fixture?.decisions,
  });
  const rollover = makeRolloverAdapter({
    seatsDir: cfg.seatsDir,
    ffBinDir: cfg.paths?.ffBinDir,
    deskWorkspaceLabel: cfg.deskWorkspaceLabel,
    store,
    fixtureMode: Boolean(fixture),
    protectedWorkspaceId,
    backend,
    agentDiscovery,
  });
  const telemetry = makeFleetTelemetryAdapter({
    deskV1StateDir: cfg.deskV1StateDir,
    switchAudioBin: cfg.voice.nativeCli?.switchAudioBin,
    fixture: fixture?.telemetry,
  });
  const licensePool = useDemo
    ? fixture?.telemetry.licensePool
      ? makeLicensePoolAdapter({ fixture: fixture.telemetry.licensePool })
      : undefined
    : makeLicensePoolAdapter({
        onUpdated: triggerLocalRefresh,
      });
  const tokenLedger30d = useDemo
    ? fixture?.telemetry.tokenSummary30d
      ? makeTokenLedger30dAdapter({ fixture: fixture.telemetry.tokenSummary30d })
      : undefined
    : makeTokenLedger30dAdapter({
        onUpdated: triggerLocalRefresh,
      });
  const serverStartedAtMs = Date.now();
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../../..");
  const serverGitSha = resolveServerGitSha(repoRoot);
  const checklist = makeChecklistService({ enabled: !useDemo });
  const voiceLogger = createVoiceDiagnosticsLogger({ store });
  const speakerGate = createSpeakerGateController({
    stateDir: cfg.stateDir,
    nativeCfg: cfg.voice.nativeCli,
    logger: voiceLogger,
    autoWarmUp: !useDemo,
  });
  const staleAgyGuard = useDemo
    ? undefined
    : createStaleAgyGuard({
        backend,
        logger: voiceLogger,
        onStateChanged: triggerLocalRefresh,
      });
  const completions = createCompletionWatcher();
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: cfg.userName,
    stateDir: cfg.stateDir,
    getSnapshot: () => handleRef!.getSnapshot(),
    herdr,
    askJake,
    store,
    staleAgyGuard,
    speakerGate,
    spaceDeps: {
      feedStateDir: useDemo ? undefined : cfg.stateDir,
      completions,
      isSealedPath: (p) => isPrivatePath(p, cfg.privacy),
      deskWorkspaceLabel: cfg.deskWorkspaceLabel,
    },
  });
  voiceRef = voice;

  // S8 + Opus R2 MEDIUM #2: Athena indexer is opt-in via config.features.athenaIndexer (default false)
  // AND requires a configured, existing vaultDir so empty vaultRoot never resolves to process.cwd().
  const configuredVaultDir = cfg.paths?.vaultDir?.trim() || "";
  const hasValidVaultDir =
    configuredVaultDir.length > 0 &&
    (() => {
      try {
        return fs.statSync(configuredVaultDir).isDirectory();
      } catch {
        return false;
      }
    })();
  const athenaIndexerRequested =
    !useDemo && cfg.features?.athenaIndexer === true && process.env.DESK_V2_DISABLE_ATHENA_INDEX !== "1";
  if (athenaIndexerRequested && !hasValidVaultDir) {
    console.warn(
      "[desk-server] features.athenaIndexer is enabled but paths.vaultDir is missing or not a directory; skipping Athena indexer."
    );
  }
  const athenaIndex =
    athenaIndexerRequested && hasValidVaultDir
      ? createAthenaIndexService({
          autoIndex: true,
          vaultRoot: configuredVaultDir,
        })
      : undefined;

  const linearRoadmap =
    process.env.DESK_V2_DISABLE_LINEAR === "1"
      ? undefined
      : makeLinearRoadmapAdapter({
          defaultTeamKey: cfg.linear?.teamKey,
          keychainAccount: cfg.linear?.keychainAccount,
          fixture: useDemo ? buildDemoLinearRoadmapFixture() : undefined,
          onUpdated: () => triggerLocalRefresh(),
        });

  const linearWrite =
    process.env.DESK_V2_DISABLE_LINEAR === "1"
      ? undefined
      : makeLinearWriteAdapter({
          keychainAccount: cfg.linear?.keychainAccount,
          fixtureMode: useDemo,
          getSnapshot: () => linearRoadmap!.getSnapshot(),
          patchIssue: (issueId, patch) => Boolean(linearRoadmap?.patchIssue?.(issueId, patch)),
        });

  let herdrEvents: HerdrEventsApi | null = null;
  const backendControl: BackendControl | undefined = started
    ? {
        embedded: started.embedded,
        hooks: createAgentHooks({ herdrBin: cfg.paths?.herdrBin ?? "herdr" }),
        async wake() {
          await started.wake();
          herdrEvents?.wake();
          herdr.livePanes?.retryNow();
        },
      }
    : undefined;
  const handle = createDeskServer(
    {
      cfg,
      identity,
      backendControl,
      guard,
      store,
      deviceLookup,
      hardwareAuth,
      securitySettings,
      herdr,
      feedReader,
      liveVoiceTailer,
      askJake,
      rollover,
      voice,
      speakerGate,
      staleAgyGuard,
      telemetry,
      licensePool,
      tokenLedger30d,
      quotaBurn,
      reviewQueue,
      masterFileIndex,
      memory,
      agenda,
      approvals,
      autoDeferral,
      attendance,
      inbox,
      spaceGroups,
      decisionThreads,
      athenaIndex,
      linearRoadmap,
      linearWrite,
      getRemoteWsClientCount: () => remoteHandle?.getWsClientCount() ?? 0,
      getRemoteMaxWsBufferedBytes: () => remoteHandle?.getMaxWsBufferedBytes() ?? 0,
      serverStartedAtMs,
      serverGitSha,
      spaceState,
      promptQueue,
      fleetRefresh,
      checklist,
      completions,
      onSnapshot: (snap) => {
        remoteHandle?.pushExternalSnapshot(snap);
        herdrEvents?.onSnapshot(snap);
        completions.observe(snap);
      },
      onDeviceRevoked: (deviceId) => {
        remoteHandle?.sweepRevokedSessions(deviceId);
      },
    },
    {
      portKind: "local",
      pollMs: overrides.pollMs ?? (useDemo ? 0 : 2500),
      wsVolatileTelemetryThrottleMs: overrides.wsVolatileTelemetryThrottleMs,
    }
  );
  handleRef = handle;

  if (!useDemo) {
    telemetry.start();
    licensePool?.start();
    tokenLedger30d?.start();
    athenaIndex?.start();
    memory?.start();
    linearRoadmap?.start();
  }
  // S8: Vault backup hook is opt-in via config.features.vaultBackup (default false)
  const vaultBackupTimer = startVaultBackupTimer({
    enabled: !useDemo && cfg.features?.vaultBackup === true && process.env.DESK_V2_DISABLE_VAULT_BACKUP !== "1",
  });
  await handle.refreshSnapshot();
  if (!useDemo) {
    herdrEvents = createHerdrEvents({ backend, refresh: handle.refreshSnapshot });
  }

  const actualPort = hold.local.port;
  await hold.local.handTo(handle.server);

  // Start optional Tailscale remote listener on 127.0.0.1:<tailnet.port> (e.g. 8766)
  let remotePort: number | null = null;
  let remoteUrl: string | null = null;
  if (hold.remote) {
    if (!cfg.privacy?.previewRoots || cfg.privacy.previewRoots.length === 0) {
      console.warn(
        "[desk-server] privacy.previewRoots is empty; file preview requests are denied until previewRoots is configured in ~/.desk-v2/config.json."
      );
    }
    remoteHandle = createDeskServer(
      {
        cfg,
        identity,
        backendControl,
        guard,
        store,
        deviceLookup,
        hardwareAuth,
        securitySettings,
        herdr,
        askJake,
        rollover,
        voice,
        speakerGate,
        staleAgyGuard,
        telemetry,
        licensePool,
        tokenLedger30d,
        quotaBurn,
        reviewQueue,
        masterFileIndex,
        memory,
        agenda,
        approvals,
        attendance,
        inbox,
        spaceGroups,
        decisionThreads,
        linearRoadmap,
        linearWrite,
        serverStartedAtMs,
        serverGitSha,
        spaceState,
        promptQueue,
        fleetRefresh,
        checklist,
        completions,
        onSnapshot: (snap) => {
          handle.pushExternalSnapshot(snap);
          herdrEvents?.onSnapshot(snap);
          completions.observe(snap);
        },
      },
      {
        portKind: "remote",
        pollMs: 0,
        wsVolatileTelemetryThrottleMs: overrides.wsVolatileTelemetryThrottleMs,
      }
    );
    remoteHandle.pushExternalSnapshot(handle.getSnapshot());
    try {
      await hold.remote.handTo(remoteHandle.server);
      remotePort = hold.remote.port;
      const scheme = cfg.tailnet.https ? "https" : "http";
      remoteUrl = `${scheme}://${cfg.tailnet.host}/`;
    } catch (err) {
      await handle.close();
      store.close();
      throw err;
    }
  }

  // Both listeners are up and Herdr is started, so the first scan delays neither.
  if (!useDemo) void masterFileIndex.warm();

  const origClose = handle.close;
  const close = async () => {
    serverClosed = true;
    if (hookRetryTimer) {
      clearTimeout(hookRetryTimer);
      hookRetryTimer = null;
    }
    hookApprovalWatcher?.stop();
    herdrEvents?.stop();
    started?.close();
    vaultBackupTimer.stop();
    await approvalsRuntime.close();
    await decisionThreads.close();
    attendance.close();
    if (remoteHandle) {
      await remoteHandle.close();
    }
    await origClose();
    await speakerGate.close();
    store.close();
    await hold.release();
  };

  return {
    ...handle,
    close,
    port: actualPort,
    url: `http://${cfg.host}:${actualPort}`,
    remotePort,
    remoteUrl,
  };
}

export const startDeskServer = startDeskV2;

const isEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntry) {
  const demo = process.argv.includes("--demo") || process.env.DESK_V2_DEMO === "1";
  const portArgIdx = process.argv.indexOf("--port");
  const port = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) : undefined;

  startDeskServer({ port, demoFixture: demo })
    .then((running) => {
      console.log(`Desk Server listening on ${running.url}${demo ? " (demo fixture)" : " (live Herdr)"}`);
      if (running.remotePort && running.remoteUrl) {
        console.log(`Desk Server remote tailnet listening on http://127.0.0.1:${running.remotePort} (${running.remoteUrl})`);
      }
      const shutdown = () => {
        void running.close().then(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error("Desk Server failed to start:", err);
      process.exit(1);
    });
}
