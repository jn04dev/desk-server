import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Context, Effect, Layer } from "effect";
import type {
  AgentKind,
  ArtifactContentResponse,
  ArtifactPreview,
  FeedItem,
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
  isCoordinatorPane,
  isRetiredPane,
  normalizeAgent,
  normalizeStatus,
  selectWorkspacePanes,
  spaceSlug,
} from "./herdrPanes.js";
import { createHerdrPermissionProber } from "./herdrPermissionProbe.js";
import { makeHerdrSpaceLifecycle, type SpaceLifecycleResult } from "./herdrSpaceLifecycle.js";
import { makeHerdrTerminalActions, type HerdrRuntimeState } from "./herdrTerminal.js";
import {
  hashPermissionPromptFingerprint,
  normalizePermissionPromptFingerprint,
  parseAgentListEntries,
} from "./permissionKeys.js";
import type { PermissionAuthCheckResult } from "./permissionResponder.js";
import { extractStructuredPromptOptions } from "./permissionOptions.js";
import {
  createPaneMetadataResolver,
  detectOffloadBadge,
  readPaneStatusMap,
  type PaneMetadataProbeTarget,
} from "./sessionMetadata.js";

export type { SpaceLifecycleResult } from "./herdrSpaceLifecycle.js";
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

const execFileAsync = promisify(execFile);

export interface HerdrSnapshotResult {
  readonly online: boolean;
  readonly error: string | null;
  readonly spaces: ReadonlyArray<Space>;
  readonly permissions: ReadonlyArray<PermissionPrompt>;
  readonly paneSessionIds?: ReadonlyMap<string, string | null>;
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
    }
  ) => Effect.Effect<SendPromptResponse>;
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
    }
  ) => Effect.Effect<SendPromptResponse>;
  readonly readTerminal: (paneId: string, lines?: number) => Effect.Effect<TerminalReadResponse>;
  readonly readPaneTerminal: (
    paneId: string,
    opts?: { format?: TerminalFormat; source?: TerminalSource; lines?: number }
  ) => Effect.Effect<TerminalReadResponse>;
  readonly sendTerminalInput: (
    paneId: string,
    input: {
      text?: string;
      keys?: ReadonlyArray<TerminalAllowedKey>;
      requestId?: string;
      dedupeScope?: string;
      verifyLiveAgent?: boolean;
      deviceId?: string | null;
      portKind?: "local" | "remote";
      spaceKey?: string | null;
      isPrivate?: boolean;
    }
  ) => Effect.Effect<TerminalInputResponse>;
  readonly createSpace: (input: {
    label: string;
    cwd?: string;
    brief?: string;
    model?: string;
    remotePort?: boolean;
    deviceId?: string | null;
    portKind?: "local" | "remote";
  }) => Effect.Effect<SpaceLifecycleResult>;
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

export class HerdrAdapter extends Context.Tag("@desk-v2/HerdrAdapter")<
  HerdrAdapter,
  HerdrAdapterApi
>() {}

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
  herdrBin?: string;
  herdrOrderBin?: string;
  ffBinDir?: string;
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
  const herdrBin = opts.herdrBin ?? "herdr";
  const deskLabelUpper = (opts.deskWorkspaceLabel ?? "DESK").trim().toUpperCase();
  const privacyPolicy: PrivacyPathPolicy = opts.privacy ?? {
    shareableRoots: [],
    privatePathPatterns: [],
  };
  const permissionPostSendWaitMs = opts.permissionPostSendWaitMs ?? 400;
  const metadataResolver = createPaneMetadataResolver({
    herdrBin,
    homeDir: opts.homeDir,
    clock: opts.clock,
  });
  const artifactIndex = new Map<string, IndexedArtifact>();
  const runtimeState: HerdrRuntimeState = {
    livePaneIds: new Set<string>(),
    blockedPermissionPaneIds: new Set<string>(),
    paneStateSeqs: new Map<string, string>(),
    lastSnapshotAt: 0,
    visiblePromptCache: new Map(),
  };
  const permissionProber = createHerdrPermissionProber({
    herdrBin,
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
      const { stdout } = await execFileAsync(herdrBin, ["agent", "list"], { timeout: 3000 });
      for (const rec of parseAgentListEntries(stdout)) {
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
    herdrBin,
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
  const spaceLifecycle = makeHerdrSpaceLifecycle({
    herdrBin,
    herdrOrderBin: opts.herdrOrderBin,
    ffBinDir: opts.ffBinDir,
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
          const retiredPaneIds = new Set<string>();
          const orderedFixtureSpaces = fixtureWorkspaceOrder
            ? [...opts.fixture.spaces]
                .sort((a, b) => {
                  const ia = fixtureWorkspaceOrder!.indexOf(a.workspaceId);
                  const ib = fixtureWorkspaceOrder!.indexOf(b.workspaceId);
                  return (ia >= 0 ? ia : 999) - (ib >= 0 ? ib : 999);
                })
                .map((s, idx) => ({ ...s, number: idx + 1 }))
            : opts.fixture.spaces;
          const spaces = orderedFixtureSpaces.map((s) => {
            for (const p of s.panes) {
              if (isRetiredPane(p)) retiredPaneIds.add(p.paneId);
            }
            const isSpaceLocal = s.local || s.panes.some((p) => p.local);
            const { activePanes, primaryPane, ctxPct } = selectWorkspacePanes(s.panes);
            const hasRetired = activePanes.length !== s.panes.length;
            const activeTabIds = new Set(activePanes.map((p) => p.tabId).filter(Boolean));
            const blockedCount = activePanes.filter(
              (p) => p.status === "blocked" || p.status === "waiting"
            ).length;
            const aggStatus = computeAggregateStatus(activePanes, s.panes.length, s.status);
            return {
              ...s,
              local: isSpaceLocal,
              status: s.panes.length > 0 ? aggStatus : s.status,
              panes: activePanes,
              paneCount: s.panes.length > 0 ? activePanes.length : s.paneCount,
              tabCount:
                s.panes.length > 0
                  ? activePanes.length === 0
                    ? 0
                    : activeTabIds.size > 0
                    ? activeTabIds.size
                    : s.tabCount
                  : s.tabCount,
              blockedCount: s.panes.length > 0 ? blockedCount : s.blockedCount,
              primaryPaneId: primaryPane?.paneId ?? null,
              ctxPct: ctxPct ?? (hasRetired ? null : s.ctxPct),
              openDecisionCount: openDecisionCounts.get(s.spaceKey) ?? s.openDecisionCount,
            };
          });
          const permissions = opts.fixture.permissions
            .filter((perm) => !retiredPaneIds.has(perm.paneId))
            .map((perm) => {
              const termText = opts.fixture?.terminals?.[perm.paneId];
              const computedFp =
                perm.promptFingerprint ??
                (termText
                  ? hashPermissionPromptFingerprint(normalizePermissionPromptFingerprint(termText)) || undefined
                  : undefined);
              if (perm.options !== undefined) {
                return computedFp && !perm.promptFingerprint ? { ...perm, promptFingerprint: computedFp } : perm;
              }
              if (!termText) {
                return computedFp && !perm.promptFingerprint ? { ...perm, promptFingerprint: computedFp } : perm;
              }
              const parsed = extractStructuredPromptOptions(termText, perm.agent);
              return {
                ...perm,
                options: parsed.options,
                allowOther: perm.allowOther ?? parsed.allowOther,
                ...(computedFp ? { promptFingerprint: computedFp } : {}),
              };
            });
          const blockedIds = new Set<string>(permissions.map((perm) => perm.paneId));
          for (const sp of spaces) {
            for (const p of sp.panes) {
              if (p.status === "blocked" || p.status === "waiting") blockedIds.add(p.paneId);
            }
          }
          runtimeState.livePaneIds = new Set(spaces.flatMap((s) => s.panes.map((p) => p.paneId)));
          runtimeState.blockedPermissionPaneIds = blockedIds;
          runtimeState.lastSnapshotAt = Date.now();
          return {
            online: true,
            error: null,
            spaces,
            permissions,
          };
        }

        const raw = yield* Effect.tryPromise({
          try: async () => {
            const { stdout } = await execFileAsync(herdrBin, ["api", "snapshot"], {
              timeout: 8000,
              maxBuffer: 4 * 1024 * 1024,
            });
            const parsed = JSON.parse(stdout) as {
              result?: {
                snapshot?: {
                  workspaces?: Array<Record<string, unknown>>;
                  tabs?: Array<Record<string, unknown>>;
                  panes?: Array<Record<string, unknown>>;
                  agents?: Array<Record<string, unknown>>;
                };
              };
            };
            const snap = parsed?.result?.snapshot;
            if (!snap || !Array.isArray(snap.workspaces) || !Array.isArray(snap.panes)) {
              throw new Error("herdr api snapshot returned unexpected shape");
            }
            return snap;
          },
          catch: (err) => (err instanceof Error ? err.message : String(err)),
        }).pipe(Effect.either);

        if (raw._tag === "Left") {
          return {
            online: false,
            error: sanitizeForDisplay(raw.left),
            spaces: [],
            permissions: [],
          };
        }

        const snap = raw.right;
        const snapshotNowMs = opts.clock ? opts.clock() : Date.now();
        const pendingHookHints = permissionProber.readPendingHints(snapshotNowMs);
        const seenHookHintPaneIds = new Set<string>();
        let needsQuickHookRetry = false;
        const paneStatusMap = readPaneStatusMap(opts.deskV1StateDir);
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
        const activePermissionPaneIds = new Set<string>();
        const permissions: PermissionPrompt[] = [];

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
          const agent = normalizeAgent(rawPane.agent ?? ag?.agent);
          const status = normalizeStatus(rawPane.agent_status ?? ag?.agent_status);
          const role = extractPaneRole(rawPane, ag);
          const isAthenaWs = (workspaceLabelById.get(workspaceId) ?? "").toUpperCase() === "ATHENA";
          const isPriv = isPrivatePath(rawCwd, privacyPolicy, {
            isAthenaWorkspace: isAthenaWs,
            homeDir: opts.homeDir,
          });
          const title = sanitizeForDisplay(String(rawPane.title ?? ag?.title ?? ""));
          const retired = isRetiredPane({ role, title });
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

        for (const p of preparedPanes) {
          const meta = resolvedMeta.get(p.paneId) ?? p.statusFile;
          const pane: Pane = {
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
            updatedAt: meta?.updatedAt ?? Date.now(),
          };
          const list = panesByWs.get(p.workspaceId) ?? [];
          list.push(pane);
          panesByWs.set(p.workspaceId, list);
        }

        const spaces: Space[] = [];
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
              blockedCount: 0,
              activePermissionPaneIds: [] as ReadonlyArray<string>,
              seenHookHintPaneIds: activePanes.map((p) => p.paneId),
              needsQuickHookRetry: false,
            }),
          }).pipe(Effect.merge);

          const effectiveActivePanes = probeRes.effectiveActivePanes;
          const blockedCount = probeRes.blockedCount;
          for (const pid of probeRes.activePermissionPaneIds) activePermissionPaneIds.add(pid);
          for (const pid of probeRes.seenHookHintPaneIds) seenHookHintPaneIds.add(pid);
          for (const perm of probeRes.permissions) permissions.push(perm);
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

          spaces.push({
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
            updatedAt: Date.now(),
          });
        }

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
          if (!activePermissionPaneIds.has(cachedPaneId)) {
            runtimeState.visiblePromptCache.delete(cachedPaneId);
          }
        }
        runtimeState.livePaneIds = nextLivePanes;
        runtimeState.blockedPermissionPaneIds = activePermissionPaneIds;
        runtimeState.paneStateSeqs = paneStateSeqs;
        runtimeState.lastSnapshotAt = Date.now();
        return { online: true, error: null, spaces, permissions, paneSessionIds };
      });
    },

    sendPrompt: terminalActions.sendPrompt,
    respondPermission: terminalActions.respondPermission,
    readTerminal: terminalActions.readTerminal,
    readPaneTerminal: terminalActions.readPaneTerminal,
    sendTerminalInput: terminalActions.sendTerminalInput,
    createSpace: spaceLifecycle.createSpace,
    renameSpace: spaceLifecycle.renameSpace,
    closeSpace: spaceLifecycle.closeSpace,
    reorderSpaces: spaceLifecycle.reorderSpaces,

    readArtifactContent(artifactId) {
      return Effect.sync(() => readIndexedArtifactContent(artifactId, artifactIndex, opts.fixture));
    },
  };
}

export const HerdrAdapterLive = (opts: Parameters<typeof makeHerdrAdapter>[0]) =>
  Layer.succeed(HerdrAdapter, makeHerdrAdapter(opts));
