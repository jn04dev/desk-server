import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import type {
  AgentChoicesResponse,
  AgentKind,
  ArtifactContentResponse,
  ArtifactPreview,
  Pane,
  PaneStatus,
  PermissionPrompt,
  PromptOption,
  SendPromptResponse,
  Space,
  TerminalAllowedKey,
  TerminalFormat,
  TerminalInputResponse,
  TerminalReadResponse,
  TerminalSource,
} from "@desk-v2/schema";
import {
  isExactCanonicalPathMatch,
  isPrivatePath,
  sanitizeForDisplay,
  spaceKey,
  type PrivacyPathPolicy,
} from "../privacy.js";
import type { VisibleHookPrompt } from "../approvals/autoDeferral.js";
import type { AgentDiscovery } from "../backend/agentDiscovery.js";
import type { LaunchTiming } from "../backend/agentLaunch.js";
import { createHerdrBackend } from "../backend/herdrBackend.js";
import { createLivePanes, type LivePanes } from "../backend/livePanes.js";
import type { SessionBackend } from "../backend/sessionBackend.js";
import { makeStopAllAgents, type StopAllAgentsInput, type StopAllAgentsOutcome } from "../backend/stopAllAgents.js";
import type { EventStoreApi } from "../store/sqlite.js";
import type { FeedReaderApi, LivePaneSessionRef } from "./feedReader.js";
import type { LiveVoicePaneCandidate, LiveVoicePaneTailerApi } from "./liveVoicePaneTailer.js";
import {
  DEFAULT_SPACE_FEED_ITEMS,
  readIndexedArtifactContent,
  readSpaceFeed,
  scanDirectoryArtifacts,
  type IndexedArtifact,
} from "./herdrArtifacts.js";
import {
  buildSpaceSummary,
  computeAggregateStatus,
  extractPaneRole,
  isRetiredPane,
  normalizeAgent,
  normalizeStatus,
  selectWorkspacePanes,
  spaceSlug,
} from "./herdrPanes.js";
import { readFixtureHerdrSnapshot } from "./herdrFixtureSnapshot.js";
import { createHerdrPermissionProber } from "./herdrPermissionProbe.js";
import { makeHerdrSpaceLifecycle, type CreateSpaceInput, type SpaceLifecycleResult } from "./herdrSpaceLifecycle.js";
import { resolveStablePaneUpdatedAt, resolveStableSpaceUpdatedAt } from "./herdrStability.js";
import { makeHerdrTerminalActions, MAX_SNAPSHOT_AGE_MS, type HerdrRuntimeState } from "./herdrTerminal.js";
import type { PermissionAuthCheckResult } from "./permissionResponder.js";
import {
  createPaneMetadataResolver,
  detectOffloadBadge,
  readPaneStatusMap,
  type PaneMetadataProbeTarget,
} from "./sessionMetadata.js";

export type { CreateSpaceInput, SpaceLifecycleResult } from "./herdrSpaceLifecycle.js";
export {
  buildSpaceSummary,
  extractPaneRole,
  isCoordinatorPane,
  isRetiredPane,
  selectWorkspacePanes,
} from "./herdrPanes.js";
export {
  BLOCKED_BY_PERMISSION_ERROR,
  extractExecErrorDetail,
  isBlockedByPermissionError,
  PROMPT_ALREADY_ANSWERED_ERROR,
  PROMPT_CHANGED_ERROR,
  PROMPT_IDENTITY_REQUIRED_ERROR,
  STILL_BLOCKED_PERMISSION_ERROR,
  UNCERTAIN_PERMISSION_VERIFY_ERROR,
} from "./herdrTerminal.js";
export {
  computeContextPct,
  contextWindowForModel,
  DEFAULT_CONTEXT_WINDOW,
  detectOffloadBadge,
  GEMINI_4_NEON_CONTEXT_WINDOW,
  readAgyStatusMap,
  readPaneStatusMap,
} from "./sessionMetadata.js";

export interface HerdrSnapshotResult {
  readonly online: boolean;
  readonly error: string | null;
  readonly spaces: ReadonlyArray<Space>;
  readonly permissions: ReadonlyArray<PermissionPrompt>;
  readonly hookPrompts?: ReadonlyArray<VisibleHookPrompt>;
  readonly paneSessionIds?: ReadonlyMap<string, string | null>;
  /** Set on a failed read while the last good one is still recent enough to keep on screen. */
  readonly keepLastGood?: boolean;
}

export interface HerdrAdapterApi {
  readonly readSnapshot: (
    openDecisionCounts: ReadonlyMap<string, number>
  ) => Effect.Effect<HerdrSnapshotResult>;
  readonly sendPrompt: (
    paneId: string,
    text: string,
    requestId: string,
    audit?: {
      readonly deviceId?: string | null;
      readonly portKind?: "local" | "remote";
      readonly spaceKey?: string | null;
      readonly isPrivate?: boolean;
      /** Desk itself writes this message, not the user. */
      readonly automatic?: boolean;
    }
  ) => Effect.Effect<SendPromptResponse>;
  /** Resolves once the agent works or blocks, after 5 s without that, or at once if Herdr cannot tell. */
  readonly awaitAgentReaction: (paneId: string, signal?: AbortSignal) => Promise<void>;
  readonly respondPermission: (
    paneId: string,
    input: {
      responseText?: string;
      optionKey?: string;
      parsedOptions?: ReadonlyArray<PromptOption>;
      keys?: ReadonlyArray<TerminalAllowedKey>;
      expectedPromptFingerprint?: string;
      assertAuthorized?: () => PermissionAuthCheckResult;
      requestId: string;
      dedupeScope?: string;
      agent?: AgentKind;
      remotePort?: boolean;
      deviceId?: string | null;
      portKind?: "local" | "remote";
      spaceKey?: string | null;
      isPrivate?: boolean;
      requireBiometricForAlways?: boolean;
      biometricVerified?: boolean;
      cancelOnlyConfirmTag?: string;
    }
  ) => Effect.Effect<SendPromptResponse>;
  /** Longest time `respondPermission` gives a pane to move on after an answer. */
  readonly permissionPostSendWaitMs: number;
  readonly readTerminal: (paneId: string, lines?: number) => Effect.Effect<TerminalReadResponse>;
  readonly readPaneTerminal: (
    paneId: string,
    opts?: { format?: TerminalFormat; source?: TerminalSource; lines?: number; liveSocket?: string | null }
  ) => Effect.Effect<TerminalReadResponse>;
  /** Shared by both listeners, so a pane has one controller. Without it terminals are polled. */
  readonly livePanes?: LivePanes;
  readonly sendTerminalInput: (
    paneId: string,
    input: {
      text?: string;
      keys?: ReadonlyArray<TerminalAllowedKey>;
      requestId?: string;
      dedupeScope?: string;
      /** Look again just before typing, and refuse unless an agent, or a plain shell, still has the pane. */
      verifyLiveAgent?: boolean;
      verifyPlainShell?: boolean;
      deviceId?: string | null;
      portKind?: "local" | "remote";
      spaceKey?: string | null;
      isPrivate?: boolean;
    }
  ) => Effect.Effect<TerminalInputResponse>;
  readonly createSpace: (input: CreateSpaceInput) => Effect.Effect<SpaceLifecycleResult>;
  /** The agents a new Space can have, the default first. */
  readonly listAgentChoices: () => Promise<AgentChoicesResponse>;
  readonly stopAllAgents: (input: StopAllAgentsInput) => Promise<StopAllAgentsOutcome>;
  readonly renameSpace: (
    workspaceId: string,
    label: string,
    audit?: { readonly deviceId?: string | null; readonly portKind?: "local" | "remote"; readonly isPrivate?: boolean }
  ) => Effect.Effect<SpaceLifecycleResult>;
  readonly closeSpace: (
    workspaceId: string,
    audit?: {
      readonly deviceId?: string | null;
      readonly portKind?: "local" | "remote";
      readonly spaceKey?: string | null;
      readonly isPrivate?: boolean;
    }
  ) => Effect.Effect<SpaceLifecycleResult>;
  readonly reorderSpaces: (
    workspaceIds: ReadonlyArray<string>,
    opts?: {
      readonly liveWorkspaceIds?: ReadonlyArray<string>;
      readonly deviceId?: string | null;
      readonly portKind?: "local" | "remote";
    }
  ) => Effect.Effect<SpaceLifecycleResult>;
  readonly readArtifactContent: (artifactId: string) => Effect.Effect<ArtifactContentResponse>;
}

export function makeHerdrAdapter(opts: {
  deskV1StateDir: string;
  stateDir?: string;
  seatsDir: string;
  scratchDir: string;
  userName: string;
  store: EventStoreApi;
  feedReader?: FeedReaderApi;
  liveVoiceTailer?: LiveVoicePaneTailerApi;
  getActiveVoicePaneIds?: () => ReadonlySet<string>;
  backend?: SessionBackend;
  /** Used when no `backend` is given. */
  herdrBin?: string;
  herdrOrderBin?: string;
  ffBinDir?: string;
  /** Where else to look for the `ff-*` scripts; the server's own PATH by default. */
  launcherPathEnv?: string;
  agentDiscovery?: AgentDiscovery;
  launchTiming?: LaunchTiming;
  /** The Space Desk Server itself runs in. */
  protectedWorkspaceId?: string;
  deskWorkspaceLabel?: string;
  privacy?: PrivacyPathPolicy;
  homeDir?: string;
  clock?: () => number;
  permissionPostSendWaitMs?: number;
  onHookRetryNeeded?: () => void;
  fixture?: {
    spaces: ReadonlyArray<Space>;
    permissions: ReadonlyArray<PermissionPrompt>;
    terminals?: Record<string, string>;
    artifactContents?: Record<string, ArtifactContentResponse>;
  };
}): HerdrAdapterApi {
  const backend = opts.backend ?? createHerdrBackend({ herdrBin: opts.herdrBin });
  const deskLabelUpper = (opts.deskWorkspaceLabel ?? "DESK").trim().toUpperCase();
  const privacyPolicy: PrivacyPathPolicy = opts.privacy ?? {
    shareableRoots: [],
    privatePathPatterns: [],
  };
  const permissionPostSendWaitMs = opts.permissionPostSendWaitMs ?? 400;
  const metadataResolver = createPaneMetadataResolver({
    backend,
    homeDir: opts.homeDir,
    clock: opts.clock,
  });
  const artifactIndex = new Map<string, IndexedArtifact>();
  let prevPanesById = new Map<string, Pane>();
  let prevSpacesByKey = new Map<string, Space>();
  const runtimeState: HerdrRuntimeState = {
    livePaneIds: new Set<string>(),
    shellPaneIds: new Set<string>(),
    blockedPermissionPaneIds: new Set<string>(),
    paneStateSeqs: new Map<string, string>(),
    lastLiveSnapshotAt: 0,
    lastDisplaySnapshotAt: 0,
    visiblePromptCache: new Map(),
  };
  const permissionProber = createHerdrPermissionProber({
    backend,
    stateDir: opts.stateDir,
    homeDir: opts.homeDir,
    privacyPolicy,
    runtimeState,
    clock: opts.clock,
  });

  const verifyLiveAgentPane = async (
    paneId: string
  ): Promise<{ ok: boolean; agent: AgentKind; status: PaneStatus; stateSeq: string | null }> => {
    try {
      for (const rec of await backend.listAgents()) {
        if (String(rec.pane_id ?? rec.paneId ?? "") !== paneId) continue;
        const agent = normalizeAgent(rec.agent ?? rec.kind ?? rec.program);
        const status = normalizeStatus(rec.agent_status ?? rec.status ?? rec.state);
        const role = extractPaneRole({}, rec);
        const rawSeq = rec.state_change_seq ?? rec.stateChangeSeq;
        const stateSeq =
          rawSeq !== undefined && rawSeq !== null && String(rawSeq).trim() !== ""
            ? String(rawSeq).trim()
            : null;
        const ok = agent !== "shell" && agent !== "unknown" && status !== "stopped" && role !== "retired";
        return { ok, agent, status, stateSeq };
      }
      return { ok: false, agent: "unknown", status: "unknown", stateSeq: null };
    } catch {
      return { ok: false, agent: "unknown", status: "unknown", stateSeq: null };
    }
  };

  const terminalActions = makeHerdrTerminalActions({
    backend,
    userName: opts.userName,
    store: opts.store,
    stateDir: opts.stateDir,
    permissionPostSendWaitMs,
    state: runtimeState,
    isRetiredPane,
    verifyLiveAgentPane,
    fixture: opts.fixture,
  });

  let fixtureWorkspaceOrder: ReadonlyArray<string> | null = null;
  const stopAllAgents = makeStopAllAgents({
    backend,
    store: opts.store,
    protectedWorkspaceId: opts.protectedWorkspaceId,
    deskWorkspaceLabel: opts.deskWorkspaceLabel,
    isFixture: Boolean(opts.fixture),
  });
  const spaceLifecycle = makeHerdrSpaceLifecycle({
    backend,
    herdrOrderBin: opts.herdrOrderBin,
    ffBinDir: opts.ffBinDir,
    launcherPathEnv: opts.launcherPathEnv,
    agentDiscovery: opts.agentDiscovery,
    launchTiming: opts.launchTiming,
    seatsDir: opts.seatsDir,
    privacy: privacyPolicy,
    store: opts.store,
    isFixture: Boolean(opts.fixture),
    onFixtureReorder: (ids) => {
      fixtureWorkspaceOrder = [...ids];
    },
  });

  return {
    readSnapshot(openDecisionCounts) {
      return Effect.gen(function* () {
        if (opts.fixture) {
          return readFixtureHerdrSnapshot({
            fixture: opts.fixture,
            fixtureWorkspaceOrder,
            openDecisionCounts,
            runtimeState,
          });
        }

        const raw = yield* Effect.tryPromise({
          try: () => backend.readSnapshot(),
          catch: (err) => (err instanceof Error ? err.message : String(err)),
        }).pipe(Effect.either);

        if (raw._tag === "Left") {
          // Nothing may be written to a pane until Herdr has confirmed again that it is there.
          runtimeState.livePaneIds = new Set();
          runtimeState.shellPaneIds = new Set();
          runtimeState.lastLiveSnapshotAt = 0;
          return {
            online: false,
            error: sanitizeForDisplay(raw.left),
            spaces: [],
            permissions: [],
            keepLastGood: Date.now() - runtimeState.lastDisplaySnapshotAt <= MAX_SNAPSHOT_AGE_MS,
          };
        }

        const snap = raw.right;
        const snapshotNowMs = opts.clock ? opts.clock() : Date.now();
        const pendingHookHints = permissionProber.readPendingHints(snapshotNowMs);
        const seenHookHintPaneIds = new Set<string>();
        let needsQuickHookRetry = false;
        const activeRawPaneIds = new Set<string>();
        for (const rawPane of snap.panes ?? []) {
          if (typeof rawPane.pane_id === "string" && rawPane.pane_id) {
            activeRawPaneIds.add(rawPane.pane_id);
          }
        }
        const paneStatusMap = readPaneStatusMap(
          opts.deskV1StateDir,
          activeRawPaneIds.size > 0 ? activeRawPaneIds : undefined
        );
        const agentByPane = new Map<string, Record<string, unknown>>();
        for (const a of snap.agents ?? []) {
          if (typeof a.pane_id === "string") agentByPane.set(a.pane_id, a);
        }

        const deskWorkspaceIds = new Set<string>();
        const workspaceLabelById = new Map<string, string>();
        for (const ws of snap.workspaces ?? []) {
          const workspaceId = typeof ws.workspace_id === "string" ? ws.workspace_id : "";
          const rawLabel = typeof ws.label === "string" ? ws.label.trim() : "";
          if (workspaceId && rawLabel) {
            workspaceLabelById.set(workspaceId, rawLabel);
            if (rawLabel.toUpperCase() === deskLabelUpper) {
              deskWorkspaceIds.add(workspaceId);
            }
          }
        }

        const tabOrderByWs = new Map<string, Map<string, number>>();
        for (const rawTab of snap.tabs ?? []) {
          const workspaceId = typeof rawTab.workspace_id === "string" ? rawTab.workspace_id : "";
          const tabId = typeof rawTab.tab_id === "string" ? rawTab.tab_id : "";
          if (!workspaceId || !tabId) continue;
          let map = tabOrderByWs.get(workspaceId);
          if (!map) {
            map = new Map<string, number>();
            tabOrderByWs.set(workspaceId, map);
          }
          if (!map.has(tabId)) {
            map.set(tabId, map.size);
          }
        }

        const panesByWs = new Map<string, Pane[]>();
        const paneSessionIds = new Map<string, string | null>();
        const paneStateSeqs = new Map<string, string>();
        const nextLivePanes = new Set<string>();
        const nextShellPanes = new Set<string>();
        const activePermissionPaneIds = new Set<string>();
        const probedPromptPaneIds = new Set<string>();
        const permissions: PermissionPrompt[] = [];
        const hookPrompts: VisibleHookPrompt[] = [];

        interface RawPreparedPane {
          readonly paneId: string;
          readonly workspaceId: string;
          readonly tabId: string;
          readonly title: string;
          readonly agent: AgentKind;
          readonly status: PaneStatus;
          readonly role: Pane["role"];
          readonly cwd: string | null;
          readonly isPriv: boolean;
          readonly focused: boolean;
          readonly statusFile: ReturnType<typeof paneStatusMap.get>;
        }

        const preparedPanes: RawPreparedPane[] = [];
        const metadataTargets: PaneMetadataProbeTarget[] = [];

        for (const rawPane of snap.panes ?? []) {
          const paneId = typeof rawPane.pane_id === "string" ? rawPane.pane_id : "";
          const workspaceId = typeof rawPane.workspace_id === "string" ? rawPane.workspace_id : "";
          if (!paneId || !workspaceId) continue;
          const ag = agentByPane.get(paneId);
          const statusFile = paneStatusMap.get(paneId);
          const rawSess = (rawPane.agent_session ?? ag?.agent_session) as Record<string, unknown> | undefined;
          const sessId = typeof rawSess?.value === "string" && rawSess.value.trim() ? rawSess.value.trim() : null;
          const stateSeq = String(rawPane.state_change_seq ?? ag?.state_change_seq ?? "");
          paneSessionIds.set(paneId, sessId);
          paneStateSeqs.set(paneId, stateSeq);
          const rawCwd = typeof rawPane.foreground_cwd === "string"
            ? rawPane.foreground_cwd
            : typeof rawPane.cwd === "string"
            ? rawPane.cwd
            : null;
          const rawAgent = rawPane.agent ?? ag?.agent;
          const agent = normalizeAgent(rawAgent);
          const status = normalizeStatus(rawPane.agent_status ?? ag?.agent_status);
          const role = extractPaneRole(rawPane, ag);
          const isAthenaWs = (workspaceLabelById.get(workspaceId) ?? "").toUpperCase() === "ATHENA";
          const isPriv = isPrivatePath(rawCwd, privacyPolicy, {
            isAthenaWorkspace: isAthenaWs,
            homeDir: opts.homeDir,
          });
          const title = sanitizeForDisplay(String(rawPane.title ?? ag?.title ?? ""));
          const retired = isRetiredPane({ role, title });
          // Herdr names no agent at all for a bare shell; an unrecognised agent name is not one of these.
          // The pane that runs Desk Server is one too, and ctrl+c there would stop the server.
          const isOwn = deskWorkspaceIds.has(workspaceId) || workspaceId === opts.protectedWorkspaceId;
          if ((agent === "shell" || !rawAgent) && !retired && !isOwn) nextShellPanes.add(paneId);
          if (agent !== "shell" && agent !== "unknown" && !retired) {
            nextLivePanes.add(paneId);
            if ((agent === "claude" || agent === "codex") && !deskWorkspaceIds.has(workspaceId)) {
              metadataTargets.push({
                paneId,
                agent,
                status,
                sessionId: sessId,
                stateSeq,
                cwd: rawCwd,
                statusFile,
              });
            }
          }
          preparedPanes.push({
            paneId,
            workspaceId,
            tabId: typeof rawPane.tab_id === "string" ? rawPane.tab_id : "",
            title,
            agent,
            status,
            role,
            cwd: isPriv ? null : rawCwd,
            isPriv,
            focused: rawPane.focused === true,
            statusFile,
          });
        }

        const resolvedMeta = yield* Effect.tryPromise({
          try: () => metadataResolver.resolveForPanes(metadataTargets, nextLivePanes),
          catch: () => new Map<string, ReturnType<typeof paneStatusMap.get>>(),
        }).pipe(Effect.merge);

        const nextPanesById = new Map<string, Pane>();
        for (const p of preparedPanes) {
          const meta = resolvedMeta.get(p.paneId) ?? p.statusFile;
          const draftPane: Pane = {
            paneId: p.paneId,
            workspaceId: p.workspaceId,
            tabId: p.tabId,
            title: p.title,
            agent: p.agent,
            status: p.status,
            role: p.role,
            cwd: p.cwd,
            model: meta?.model ?? null,
            effort: meta?.effort ?? null,
            ctxPct: meta?.ctxPct ?? null,
            quota5h: meta?.quota5h ?? null,
            quotaWk: meta?.quotaWk ?? null,
            local: p.isPriv,
            focused: p.focused,
            updatedAt: snapshotNowMs,
          };
          const stableUpdatedAt = resolveStablePaneUpdatedAt(
            prevPanesById.get(p.paneId),
            draftPane,
            meta?.updatedAt,
            snapshotNowMs
          );
          const pane: Pane =
            stableUpdatedAt === draftPane.updatedAt ? draftPane : { ...draftPane, updatedAt: stableUpdatedAt };
          nextPanesById.set(p.paneId, pane);
          const list = panesByWs.get(p.workspaceId) ?? [];
          list.push(pane);
          panesByWs.set(p.workspaceId, list);
        }
        prevPanesById = nextPanesById;

        const spaces: Space[] = [];
        const nextSpacesByKey = new Map<string, Space>();
        const workspaces = [...(snap.workspaces ?? [])].sort(
          (a, b) => Number(a.number ?? 999) - Number(b.number ?? 999)
        );

        artifactIndex.clear();

        // Sync native live transcript feed reader + live voice pane tailer before reading per-Space feeds
        const activeVoicePanes = opts.getActiveVoicePaneIds?.() ?? new Set<string>();
        if (opts.feedReader || opts.liveVoiceTailer) {
          const refs: LivePaneSessionRef[] = [];
          const lvCandidates: LiveVoicePaneCandidate[] = [];
          for (const ws of workspaces) {
            const workspaceId = typeof ws.workspace_id === "string" ? ws.workspace_id : "";
            const label = typeof ws.label === "string" && ws.label.trim() ? ws.label.trim() : "";
            if (!workspaceId || !label || label.toUpperCase() === deskLabelUpper) continue;
            const sKey = spaceKey(label);
            const isAthenaWs = label.toUpperCase() === "ATHENA";
            const wsFocused = ws.focused === true;
            const wsPanes = panesByWs.get(workspaceId) ?? [];
            const wsLocal = wsPanes.some((p) => p.local);
            for (const p of wsPanes) {
              if (isRetiredPane(p)) continue;
              const isVoiceActive = activeVoicePanes.has(p.paneId);
              if (p.agent === "agy" || p.agent === "claude" || p.agent === "codex") {
                refs.push({
                  spaceKey: sKey,
                  paneId: p.paneId,
                  agent: p.agent,
                  sessionId: paneSessionIds.get(p.paneId) ?? null,
                  cwd: p.cwd,
                  local: p.local,
                  isAthena: isAthenaWs,
                  focused: wsFocused || p.focused,
                  status: p.status,
                  isVoiceActive,
                });
              }
              if (opts.liveVoiceTailer && p.agent === "agy") {
                lvCandidates.push({
                  spaceKey: sKey,
                  paneId: p.paneId,
                  agent: p.agent,
                  role: p.role,
                  status: p.status,
                  model: p.model,
                  title: p.title,
                  cwd: p.cwd,
                  sessionId: paneSessionIds.get(p.paneId) ?? null,
                  local: p.local,
                  spaceLocal: wsLocal,
                  isVoiceActive,
                });
              }
            }
          }
          if (opts.feedReader) {
            yield* Effect.tryPromise({
              try: () => opts.feedReader!.syncFromPanes(refs),
              catch: () => false,
            }).pipe(Effect.merge);
          }
          if (opts.liveVoiceTailer) {
            yield* Effect.tryPromise({
              try: () => opts.liveVoiceTailer!.syncPanes(lvCandidates),
              catch: () => [] as ReadonlyArray<string>,
            }).pipe(Effect.merge);
          }
        }

        for (const ws of workspaces) {
          const workspaceId = typeof ws.workspace_id === "string" ? ws.workspace_id : "";
          const label = typeof ws.label === "string" && ws.label.trim() ? ws.label.trim() : "";
          if (!workspaceId || !label) continue;
          if (label.toUpperCase() === deskLabelUpper) continue; // Do not mirror Desk own pane as a target Space

          const sKey = spaceKey(label);
          const rawWsPanes = panesByWs.get(workspaceId) ?? [];
          const tabOrder = tabOrderByWs.get(workspaceId) ?? new Map<string, number>();
          const { activePanes, primaryPane, ctxPct } = selectWorkspacePanes(rawWsPanes, tabOrder);
          const isAthena = label.toUpperCase() === "ATHENA";
          // Fail-closed privacy: keep Space local if ANY raw pane (including retired) touched a private path
          const isSpaceLocal = rawWsPanes.some((p) => p.local);
          const liveVoiceExtras = !isSpaceLocal ? opts.liveVoiceTailer?.getItemsForSpace(sKey) : undefined;
          const feed = readSpaceFeed(opts.deskV1StateDir, opts.stateDir, sKey, DEFAULT_SPACE_FEED_ITEMS, liveVoiceExtras);
          const openDecisions = openDecisionCounts.get(sKey) ?? 0;

          const probeRes = yield* Effect.tryPromise({
            try: () =>
              permissionProber.inspectWorkspacePanes({
                activePanes,
                spaceKey: sKey,
                spaceLabel: label,
                isSpaceLocal,
                paneStateSeqs,
                pendingHookHints,
                nowMs: snapshotNowMs,
              }),
            catch: () => ({
              effectiveActivePanes: activePanes,
              permissions: [] as ReadonlyArray<PermissionPrompt>,
              hookPrompts: [] as ReadonlyArray<VisibleHookPrompt>,
              blockedCount: 0,
              activePermissionPaneIds: [] as ReadonlyArray<string>,
              probedPaneIds: [] as ReadonlyArray<string>,
              seenHookHintPaneIds: activePanes.map((p) => p.paneId),
              needsQuickHookRetry: false,
            }),
          }).pipe(Effect.merge);

          const effectiveActivePanes = probeRes.effectiveActivePanes;
          const blockedCount = probeRes.blockedCount;
          for (const pid of probeRes.activePermissionPaneIds) activePermissionPaneIds.add(pid);
          for (const pid of probeRes.probedPaneIds) probedPromptPaneIds.add(pid);
          for (const pid of probeRes.seenHookHintPaneIds) seenHookHintPaneIds.add(pid);
          for (const perm of probeRes.permissions) permissions.push(perm);
          hookPrompts.push(...probeRes.hookPrompts);
          if (probeRes.needsQuickHookRetry) needsQuickHookRetry = true;

          // Discover seat briefs/handovers + workspace root artifacts safely
          const seatDir = path.join(opts.seatsDir, `${spaceSlug(label)}-lead`);
          const seatAltDir = path.join(opts.seatsDir, spaceSlug(label));
          const discovered: IndexedArtifact[] = [
            ...scanDirectoryArtifacts(seatDir, sKey, isSpaceLocal, 6),
            ...scanDirectoryArtifacts(seatAltDir, sKey, isSpaceLocal, 4),
          ];
          const primaryCwd = primaryPane?.cwd ?? activePanes.find((p) => p.cwd)?.cwd;
          const resolvedHome = opts.homeDir ?? os.homedir();
          if (
            primaryCwd &&
            primaryCwd !== path.dirname(opts.seatsDir) &&
            !isExactCanonicalPathMatch(primaryCwd, resolvedHome)
          ) {
            discovered.push(...scanDirectoryArtifacts(primaryCwd, sKey, isSpaceLocal, 4));
          }
          const dedupedArtifacts: ArtifactPreview[] = [];
          const seenArt = new Set<string>();
          for (const item of discovered) {
            if (seenArt.has(item.preview.id)) continue;
            seenArt.add(item.preview.id);
            artifactIndex.set(item.preview.id, item);
            dedupedArtifacts.push(item.preview);
          }

          const aggStatus: PaneStatus = computeAggregateStatus(
            effectiveActivePanes,
            rawWsPanes.length,
            normalizeStatus(ws.agent_status)
          );

          const activeTabIds = new Set(effectiveActivePanes.map((p) => p.tabId).filter(Boolean));

          const draftSpace: Space = {
            spaceKey: sKey,
            workspaceId,
            number: Number(ws.number ?? spaces.length + 1),
            label: sanitizeForDisplay(label),
            isAthena,
            focused: ws.focused === true,
            status: aggStatus,
            summary: buildSpaceSummary(aggStatus, effectiveActivePanes, feed, openDecisions),
            checklist: [],
            checklistSource: "live",
            ctxPct,
            activeOffload: detectOffloadBadge(primaryPane?.title ?? "", feed),
            paneCount: effectiveActivePanes.length,
            tabCount:
              effectiveActivePanes.length === 0
                ? rawWsPanes.length > 0
                  ? 0
                  : Number(ws.tab_count ?? 0)
                : activeTabIds.size > 0
                ? activeTabIds.size
                : Number(ws.tab_count ?? 1),
            openDecisionCount: openDecisions,
            blockedCount,
            local: isSpaceLocal,
            primaryPaneId: primaryPane?.paneId ?? null,
            panes: effectiveActivePanes,
            feed,
            artifacts: dedupedArtifacts.slice(0, 8),
            updatedAt: snapshotNowMs,
          };
          const stableSpaceUpdatedAt = resolveStableSpaceUpdatedAt(
            prevSpacesByKey.get(sKey),
            draftSpace,
            snapshotNowMs
          );
          const space: Space =
            stableSpaceUpdatedAt === draftSpace.updatedAt
              ? draftSpace
              : { ...draftSpace, updatedAt: stableSpaceUpdatedAt };
          nextSpacesByKey.set(sKey, space);
          spaces.push(space);
        }
        prevSpacesByKey = nextSpacesByKey;

        if (
          permissionProber.reconcileMissingPaneHints({
            pendingHookHints,
            seenHookHintPaneIds,
            nowMs: snapshotNowMs,
          })
        ) {
          needsQuickHookRetry = true;
        }
        if (needsQuickHookRetry) {
          opts.onHookRetryNeeded?.();
        }

        for (const cachedPaneId of Array.from(runtimeState.visiblePromptCache.keys())) {
          // Keep probed panes' entries (e.g. a stale agy needs-you title) so idle polling stays cheap.
          if (!activePermissionPaneIds.has(cachedPaneId) && !probedPromptPaneIds.has(cachedPaneId)) {
            runtimeState.visiblePromptCache.delete(cachedPaneId);
          }
        }
        runtimeState.livePaneIds = nextLivePanes;
        runtimeState.shellPaneIds = nextShellPanes;
        runtimeState.blockedPermissionPaneIds = activePermissionPaneIds;
        runtimeState.paneStateSeqs = paneStateSeqs;
        runtimeState.lastLiveSnapshotAt = Date.now();
        runtimeState.lastDisplaySnapshotAt = runtimeState.lastLiveSnapshotAt;
        return { online: true, error: null, spaces, permissions, hookPrompts, paneSessionIds };
      });
    },

    sendPrompt: terminalActions.sendPrompt,
    awaitAgentReaction: terminalActions.awaitAgentReaction,
    respondPermission: terminalActions.respondPermission,
    permissionPostSendWaitMs,
    readTerminal: terminalActions.readTerminal,
    readPaneTerminal: terminalActions.readPaneTerminal,
    livePanes: opts.fixture ? undefined : createLivePanes(backend),
    sendTerminalInput: terminalActions.sendTerminalInput,
    stopAllAgents,
    listAgentChoices: spaceLifecycle.listAgentChoices,
    createSpace: spaceLifecycle.createSpace,
    renameSpace: spaceLifecycle.renameSpace,
    closeSpace: spaceLifecycle.closeSpace,
    reorderSpaces: spaceLifecycle.reorderSpaces,

    readArtifactContent(artifactId) {
      return Effect.sync(() => readIndexedArtifactContent(artifactId, artifactIndex, opts.fixture));
    },
  };
}
