import type {
  AgendaItem,
  AgendaSummary,
  ApprovalsSummary,
  ArtifactContentResponse,
  ArtifactPreview,
  ChecklistItem,
  DecisionCard,
  DeferredApproval,
  DeskSnapshot,
  FeedItem,
  FleetTechStatsTelemetry,
  FleetTelemetry,
  LicensePoolTelemetry,
  LinearRoadmapSnapshot,
  Pane,
  PermissionPrompt,
  ReviewQueueItem,
  ReviewQueueSummary,
  RolloverCandidate,
  Space,
  TerminalReadResponse,
  TokenSummary30dTelemetry,
} from "@desk-v2/schema";
import { extractDeterministicChecklist } from "./adapters/checklist.js";
import { extractLastLine } from "./adapters/spaceStateTracker.js";
import {
  sanitizeLicenseAccountId,
  sanitizeLicenseAccountLabel,
  scrubSensitiveText,
} from "./adapters/licensePool.js";
import {
  sanitizeExternalUrl,
  scrubLinearError,
  scrubLinearName,
} from "./adapters/linearRoadmapParser.js";
import { redactDecisionThreadsForRemote } from "./decisions/redaction.js";
import { redactSpaceGroupsForRemote } from "./groups/redaction.js";
import { redactInboxForRemote } from "./inbox/redaction.js";
import { hideCredentials, isLocalRecord, summarizePlainEnglish } from "./privacy.js";

export const REMOTE_REDACTED_PRIVATE_SPACE_LABEL = "Private Space";

export const REMOTE_REDACTED_FEED_TEXT = "[Private local message hidden on remote view]";
export const REMOTE_REDACTED_TERMINAL_TEXT = "[Private local terminal output hidden on remote view]";
export const REMOTE_REDACTED_ARTIFACT_ERROR = "Private local artifact content is hidden on remote view.";
export const REMOTE_REDACTED_ARTIFACT_TITLE = "[Private local artifact]";
export const REMOTE_REDACTED_SPACE_SUMMARY = "Private local Space (content hidden on remote view)";
export const REMOTE_REDACTED_CHECKLIST_TEXT = "Private local content hidden on remote view";
export const REMOTE_REDACTED_PANE_TITLE = "[Private local pane]";
export const REMOTE_REDACTED_DECISION_TEXT = "[Private local decision hidden on remote view]";
export const REMOTE_REDACTED_PERMISSION_TEXT = "[Private local permission prompt hidden on remote view]";
export const REMOTE_ARTIFACT_UNAVAILABLE_ERROR = "Artifact content is unavailable.";

/**
 * Single shared privacy check for remote endpoints that inspect Space-level content
 * (terminal scrollback, rollover, permissions, voice): returns true ONLY
 * if the Space is missing, marked local (sealed), or has any live local/sealed pane.
 * Historical `local: true` feed rows never poison an otherwise non-sealed Space.
 */
export function isSpacePrivateForRemote(space: Space | null | undefined): boolean {
  if (!space) return true;
  return space.local || space.panes.some((p) => p.local);
}

/** The live Spaces of a decision: the one it names, and the one of the agent that asked, a retired one included. */
const spacesOfDecision = (decision: DecisionCard, spaces: ReadonlyArray<Space>): ReadonlyArray<Space> =>
  spaces.filter((s) => s.spaceKey === decision.spaceKey || s.panes.some((p) => p.paneId === decision.paneId));

/**
 * The card itself, for seeing and for answering: private by its own mark or by one of its Spaces. A decision
 * of a closed Space stays visible and can be answered (Jake, 2026-12-27).
 */
export function isDecisionCardPrivateForRemote(decision: DecisionCard, spaces: ReadonlyArray<Space>): boolean {
  return isLocalRecord(decision) || spacesOfDecision(decision, spaces).some(isSpacePrivateForRemote);
}

/**
 * The facts, messages and draft of a decision. Stricter than the card: when no live Space has the decision,
 * nobody can tell any more, so they count as private.
 */
export function isDecisionThreadPrivateForRemote(decision: DecisionCard, spaces: ReadonlyArray<Space>): boolean {
  return isDecisionCardPrivateForRemote(decision, spaces) || spacesOfDecision(decision, spaces).length === 0;
}

function buildSafeRemoteSummary(space: Space, safeFeed: ReadonlyArray<FeedItem>, openDecisions: number): string {
  if (openDecisions > 0) {
    return `${openDecisions} decision${openDecisions === 1 ? "" : "s"} waiting for review`;
  }
  const latestMsg = [...safeFeed].reverse().find((f) => f.role === "assistant" && f.text.trim().length > 8);
  if (latestMsg) {
    return summarizePlainEnglish(latestMsg.text, 130);
  }
  const firstTitle = space.panes[0]?.title?.trim();
  if (firstTitle) {
    return summarizePlainEnglish(firstTitle, 110);
  }
  if (space.status === "working") return "Working on active tasks";
  if (space.status === "waiting" || space.status === "blocked") return "Waiting for input";
  return "Idle and ready";
}

function buildRedactedDecision(d: DecisionCard): DecisionCard {
  return {
    id: d.id,
    space: d.space,
    spaceKey: d.spaceKey,
    boundary: d.boundary,
    paneId: d.paneId,
    question: REMOTE_REDACTED_DECISION_TEXT,
    text: REMOTE_REDACTED_DECISION_TEXT,
    ifYes: d.ifYes ? REMOTE_REDACTED_DECISION_TEXT : null,
    ifNo: d.ifNo ? REMOTE_REDACTED_DECISION_TEXT : null,
    recommendation: d.recommendation ? REMOTE_REDACTED_DECISION_TEXT : null,
    reason: d.reason ? REMOTE_REDACTED_DECISION_TEXT : null,
    yesDefault: null,
    group: d.group,
    groupLabel: d.groupLabel,
    status: d.status,
    local: true,
    since: d.since,
    answeredBy: null,
    answer: d.answer ? REMOTE_REDACTED_DECISION_TEXT : null,
    answeredAt: d.answeredAt,
  };
}

function buildRedactedPermission(perm: PermissionPrompt): PermissionPrompt {
  return {
    // Use an opaque non-content-derived ID when locked so zero hash of private prompt text leaks
    id: `perm-private-${perm.paneId}`,
    spaceKey: perm.spaceKey,
    spaceLabel: perm.spaceLabel,
    paneId: perm.paneId,
    agent: perm.agent,
    promptText: REMOTE_REDACTED_PERMISSION_TEXT,
    kind: perm.kind,
    detectedAt: perm.detectedAt,
    local: true,
    options: [],
    allowOther: false,
  };
}

function buildRedactedPane(p: Pane): Pane {
  return {
    paneId: p.paneId,
    workspaceId: p.workspaceId,
    tabId: p.tabId,
    title: REMOTE_REDACTED_PANE_TITLE,
    agent: p.agent,
    status: p.status,
    role: p.role,
    cwd: null,
    model: null,
    effort: null,
    ctxPct: p.ctxPct,
    quota5h: p.quota5h,
    quotaWk: p.quotaWk,
    local: true,
    focused: p.focused,
    updatedAt: p.updatedAt,
  };
}

function buildRedactedFeedItem(item: FeedItem): FeedItem {
  return {
    id: item.id,
    paneId: item.paneId,
    role: item.role,
    text: REMOTE_REDACTED_FEED_TEXT,
    at: item.at,
    local: true,
  };
}

function buildRedactedArtifact(art: ArtifactPreview): ArtifactPreview {
  return {
    id: art.id,
    spaceKey: art.spaceKey,
    kind: art.kind,
    title: REMOTE_REDACTED_ARTIFACT_TITLE,
    relativePath: "[redacted]",
    sizeBytes: 0,
    updatedAt: art.updatedAt,
    local: true,
  };
}

function buildRedactedSpace(
  space: Space,
  safePanes: ReadonlyArray<Pane>,
  safeFeed: ReadonlyArray<FeedItem>,
  safeArtifacts: ReadonlyArray<ArtifactPreview>
): Space {
  const checklist: ReadonlyArray<ChecklistItem> = [
    {
      id: `redacted-${space.spaceKey}`,
      text: REMOTE_REDACTED_CHECKLIST_TEXT,
      status: "pending",
      source: "live",
    },
  ];
  return {
    spaceKey: space.spaceKey,
    workspaceId: space.workspaceId,
    number: space.number,
    label: space.label,
    isAthena: space.isAthena,
    focused: space.focused,
    status: space.status,
    summary: REMOTE_REDACTED_SPACE_SUMMARY,
    checklist,
    checklistSource: "live",
    ctxPct: space.ctxPct,
    activeOffload: null,
    paneCount: space.paneCount,
    tabCount: space.tabCount,
    openDecisionCount: space.openDecisionCount,
    blockedCount: space.blockedCount,
    local: true,
    primaryPaneId: space.primaryPaneId,
    panes: safePanes,
    feed: safeFeed,
    artifacts: safeArtifacts,
    updatedAt: space.updatedAt,
    lastFinishedAt: space.lastFinishedAt ?? null,
    blockedSince: space.blockedSince ?? null,
    lastLine: null,
    gitBranch: null,
    queuedPrompts: [],
  };
}

function sanitizeLicensePoolForRemote(pool: LicensePoolTelemetry): LicensePoolTelemetry {
  return {
    updatedAt: pool.updatedAt,
    error: pool.error ? scrubSensitiveText(pool.error) : null,
    providers: pool.providers.map((prov) => ({
      provider: prov.provider,
      displayName: prov.displayName,
      mode: prov.mode ? scrubSensitiveText(prov.mode) : null,
      readyCount: prov.readyCount,
      totalCount: prov.totalCount,
      accounts: prov.accounts.map((acct) => {
        const safeAccountId = sanitizeLicenseAccountId(acct.accountId) || "account";
        return {
        accountId: safeAccountId,
        label: sanitizeLicenseAccountLabel(acct.label, safeAccountId),
        planLabel: acct.planLabel ? scrubSensitiveText(acct.planLabel) : null,
        ready: acct.ready,
        reason: acct.reason ? scrubSensitiveText(acct.reason) : null,
        subscriptionState: acct.subscriptionState ? scrubSensitiveText(acct.subscriptionState) : null,
        subscriptionExpiresAt: acct.subscriptionExpiresAt,
        fiveHourPct: acct.fiveHourPct,
        fiveHourResetsAt: acct.fiveHourResetsAt,
        weeklyPct: acct.weeklyPct,
        weeklyResetsAt: acct.weeklyResetsAt,
        modelPct: acct.modelPct,
        modelResetsAt: acct.modelResetsAt,
        bankedResetCount: acct.bankedResetCount,
        cappedModels: acct.cappedModels.map((m) => scrubSensitiveText(m)),
        observedAt: acct.observedAt,
        stale: acct.stale,
      };
      }),
    })),
  };
}

function sanitizeTokenSummary30dForRemote(summary: TokenSummary30dTelemetry): TokenSummary30dTelemetry {
  return {
    windowDays: summary.windowDays,
    totalTokens: summary.totalTokens,
    claudeTokens: summary.claudeTokens,
    codexTokens: summary.codexTokens,
    agyTokens: summary.agyTokens,
    activeDays: summary.activeDays,
    avgDailyTokens: summary.avgDailyTokens,
    peakDay: summary.peakDay ? { day: summary.peakDay.day, totalTokens: summary.peakDay.totalTokens } : null,
    days: summary.days.map((d) => ({
      day: d.day,
      claudeTokens: d.claudeTokens,
      codexTokens: d.codexTokens,
      agyTokens: d.agyTokens,
      totalTokens: d.totalTokens,
      partial: d.partial,
    })),
    reason: summary.reason ? scrubSensitiveText(summary.reason) : null,
  };
}

function sanitizeTechStatsForRemote(stats: FleetTechStatsTelemetry): FleetTechStatsTelemetry {
  return {
    serverUptimeS: stats.serverUptimeS,
    serverGitSha: stats.serverGitSha,
    nodeVersion: stats.nodeVersion,
    serverRssMb: stats.serverRssMb,
    ...(stats.serverHeapUsedMb !== undefined ? { serverHeapUsedMb: stats.serverHeapUsedMb } : {}),
    ...(stats.serverHeapLimitMb !== undefined ? { serverHeapLimitMb: stats.serverHeapLimitMb } : {}),
    localWsClients: stats.localWsClients,
    remoteWsClients: stats.remoteWsClients,
    pairedDeviceCount: stats.pairedDeviceCount,
    snapshotRefreshMs: stats.snapshotRefreshMs,
    spacesTotal: stats.spacesTotal,
    panesByAgent: {
      agy: stats.panesByAgent.agy,
      claude: stats.panesByAgent.claude,
      codex: stats.panesByAgent.codex,
      shell: stats.panesByAgent.shell,
      unknown: stats.panesByAgent.unknown,
    },
    panesByStatus: {
      working: stats.panesByStatus.working,
      blocked: stats.panesByStatus.blocked,
      waiting: stats.panesByStatus.waiting,
      idle: stats.panesByStatus.idle,
      stopped: stats.panesByStatus.stopped,
      unknown: stats.panesByStatus.unknown,
    },
    herdrOnline: stats.herdrOnline,
    voiceEngine: stats.voiceEngine,
    activeVoiceSessions: stats.activeVoiceSessions,
  };
}

function redactTelemetryForRemote(
  telemetry: FleetTelemetry,
  privateSpaceKeys: ReadonlySet<string>,
  allowLocalSpaces: boolean
): FleetTelemetry {
  const safeQuotaBurn =
    !allowLocalSpaces && telemetry.quotaBurn
      ? {
          ...telemetry.quotaBurn,
          spaces: telemetry.quotaBurn.spaces.map((sp) =>
            sp.local || privateSpaceKeys.has(sp.spaceKey)
              ? { ...sp, label: REMOTE_REDACTED_PRIVATE_SPACE_LABEL, local: true }
              : sp
          ),
        }
      : telemetry.quotaBurn;

  const safeLicensePool = telemetry.licensePool
    ? sanitizeLicensePoolForRemote(telemetry.licensePool)
    : telemetry.licensePool;

  const safeTokenSummary30d = telemetry.tokenSummary30d
    ? sanitizeTokenSummary30dForRemote(telemetry.tokenSummary30d)
    : telemetry.tokenSummary30d;

  const safeTechStats = telemetry.techStats
    ? sanitizeTechStatsForRemote(telemetry.techStats)
    : telemetry.techStats;

  return {
    ...telemetry,
    ...(safeQuotaBurn !== undefined ? { quotaBurn: safeQuotaBurn } : {}),
    ...(safeLicensePool !== undefined ? { licensePool: safeLicensePool } : {}),
    ...(safeTokenSummary30d !== undefined ? { tokenSummary30d: safeTokenSummary30d } : {}),
    ...(safeTechStats !== undefined ? { techStats: safeTechStats } : {}),
  };
}

export function redactReviewQueueForRemote(
  queue: ReviewQueueSummary | null | undefined,
  privateWorkspaceIds: ReadonlySet<string>,
  allowLocalSpaces: boolean
): ReviewQueueSummary | null | undefined {
  if (allowLocalSpaces || !queue) return queue;
  const visibleItems: ReviewQueueItem[] = queue.items
    .filter(
      (item) =>
        !item.local &&
        !item.linkPath &&
        !(item.spaceId && privateWorkspaceIds.has(item.spaceId))
    )
    .map((item) =>
      item.externalUrl
        ? { ...item, externalUrl: sanitizeExternalUrl(item.externalUrl) || null }
        : item
    );
  let openCount = 0;
  let highPriorityCount = 0;
  for (const item of visibleItems) {
    if (item.status === "open") {
      openCount++;
      if (item.priority === "high") highPriorityCount++;
    }
  }
  return { openCount, highPriorityCount, items: visibleItems };
}

/** Locked remote view of a visible agenda item: local file paths stripped, URL links re-sanitized. */
export function redactAgendaItemLinksForRemote(item: AgendaItem): AgendaItem {
  const links = item.links.flatMap((l) => {
    if (l.kind === "file") return [];
    if (l.kind !== "url" && !(l.kind === "linear" && /^https?:/i.test(l.target))) return [l];
    const safe = sanitizeExternalUrl(l.target);
    return safe ? [{ ...l, target: safe }] : [];
  });
  return { ...item, links };
}

/** An agenda item is private for locked remote callers when local, tied to, or linking a private Space. */
export function isAgendaItemPrivateForRemote(item: AgendaItem, privateWorkspaceIds: ReadonlySet<string>): boolean {
  return (
    item.local ||
    Boolean(item.spaceId && privateWorkspaceIds.has(item.spaceId)) ||
    item.links.some((l) => l.kind === "space" && privateWorkspaceIds.has(l.target))
  );
}

/**
 * Agenda v2 on a locked remote caller: drop `local: true` items, items tied to (or linking) a private Space,
 * and sub-tasks whose objective was dropped; strip local file paths (as the legacy queue hides `linkPath`
 * items); re-sanitize URL links and recount.
 */
export function redactAgendaForRemote(
  agenda: AgendaSummary | null | undefined,
  privateWorkspaceIds: ReadonlySet<string>,
  allowLocalSpaces: boolean
): AgendaSummary | null | undefined {
  if (allowLocalSpaces || !agenda) return agenda;
  const isHidden = (it: AgendaItem) => isAgendaItemPrivateForRemote(it, privateWorkspaceIds);
  const visibleObjectives = new Set(agenda.items.filter((i) => !i.parentId && !isHidden(i)).map((i) => i.id));
  const items: AgendaItem[] = [];
  let openObjectiveCount = 0;
  let openSubtaskCount = 0;
  for (const it of agenda.items) {
    if (isHidden(it) || (it.parentId ? !visibleObjectives.has(it.parentId) : !visibleObjectives.has(it.id))) continue;
    items.push(redactAgendaItemLinksForRemote(it));
    if (!it.dismissedAt && (it.status === "open" || it.status === "in_progress" || it.status === "waiting")) {
      if (it.parentId) openSubtaskCount++;
      else openObjectiveCount++;
    }
  }
  return {
    version: 2,
    openObjectiveCount,
    openSubtaskCount,
    items,
    ...(agenda.truncated ? { truncated: true } : {}),
  };
}

/** The Spaces a locked remote caller may see into. None while Herdr is offline: nobody can tell then. */
export function publicWorkspaceIds(snap: Pick<DeskSnapshot, "herdrOnline" | "spaces">): ReadonlySet<string> {
  if (!snap.herdrOnline) return new Set();
  return new Set(snap.spaces.filter((s) => !isSpacePrivateForRemote(s)).map((s) => s.workspaceId));
}

/** A queued command is private when it is local itself, or when its Space is private or no longer live. */
export function isApprovalPrivateForRemote(item: DeferredApproval, publicIds: ReadonlySet<string>): boolean {
  return isLocalRecord(item) || !publicIds.has(item.spaceId);
}

/** A locked remote caller never learns that a private command is waiting, so the count leaves it out too. */
export function redactApprovalsForRemote(
  approvals: ApprovalsSummary | null | undefined,
  publicIds: ReadonlySet<string>,
  allowLocalSpaces: boolean
): ApprovalsSummary | null | undefined {
  if (allowLocalSpaces || !approvals) return approvals;
  const items = approvals.items.filter((item) => !isApprovalPrivateForRemote(item, publicIds));
  return {
    version: 1,
    openCount: items.filter((a) => a.status === "pending" || a.status === "stale").length,
    // Without `truncated`: it would tell that there are more items, which can be private ones.
    items,
  };
}

/**
 * Redacts all `local !== false` content from a DeskSnapshot before sending it over
 * the remote Tailscale HTTP or WebSocket listener (portKind === "remote").
 * Redacted records are rebuilt from explicit allowlisted fields so future schema
 * fields cannot leak unintentionally.
 * Local desktop views (127.0.0.1:8765, portKind === "local") stay unredacted.
 */
export function redactSnapshotForRemote(
  snap: DeskSnapshot,
  opts: { readonly allowLocalSpaces?: boolean } = {}
): DeskSnapshot {
  const allowLocalSpaces = opts.allowLocalSpaces === true;
  const localSpaceKeys = new Set<string>();
  const privateSpaceKeys = new Set<string>();
  const privateWorkspaceIds = new Set<string>();
  for (const s of snap.spaces) {
    if (s.local || s.panes.some((p) => p.local)) {
      localSpaceKeys.add(s.spaceKey);
    }
    if (isSpacePrivateForRemote(s)) {
      privateSpaceKeys.add(s.spaceKey);
      privateWorkspaceIds.add(s.workspaceId);
    }
  }

  // Not `publicWorkspaceIds`: Spaces held after a failed read stay on screen, and so does their place in the inbox and in a group.
  const shownWorkspaceIds = new Set(snap.spaces.map((s) => s.workspaceId).filter((id) => !privateWorkspaceIds.has(id)));

  const redactedDecisions: DecisionCard[] = allowLocalSpaces
    ? [...snap.decisions]
    : snap.decisions.map((d) => (isDecisionCardPrivateForRemote(d, snap.spaces) ? buildRedactedDecision(d) : d));

  const redactedPermissions: PermissionPrompt[] = allowLocalSpaces
    ? [...snap.permissions]
    : snap.permissions.map((perm) =>
        isLocalRecord(perm) || localSpaceKeys.has(perm.spaceKey) ? buildRedactedPermission(perm) : perm
      );

  const redactedSpaces: Space[] = allowLocalSpaces
    ? [...snap.spaces]
    : snap.spaces.map((space) => {
    const spaceIsLocal = localSpaceKeys.has(space.spaceKey);
    const hasLocalFeed = space.feed.some((item) => isLocalRecord(item));
    const spaceDecisions = redactedDecisions.filter((d) => d.spaceKey === space.spaceKey && d.status === "open");
    const hasLocalDecision = spaceDecisions.some((d) => d.local);

    const safePanes: Pane[] = space.panes.map((p) =>
      spaceIsLocal || p.local ? buildRedactedPane(p) : p
    );

    const safeFeed: FeedItem[] = space.feed.map((item) =>
      spaceIsLocal || isLocalRecord(item) ? buildRedactedFeedItem(item) : item
    );

    const safeArtifacts: ArtifactPreview[] = space.artifacts.map((art) =>
      spaceIsLocal || art.local ? buildRedactedArtifact(art) : art
    );

    if (spaceIsLocal) {
      return buildRedactedSpace(space, safePanes, safeFeed, safeArtifacts);
    }

    if (!hasLocalFeed && !hasLocalDecision) {
      return {
        ...space,
        panes: safePanes,
        feed: safeFeed,
        artifacts: safeArtifacts,
        queuedPrompts: (space.queuedPrompts ?? []).filter((q) => !isLocalRecord(q)),
      };
    }

    const nonLocalFeed = space.feed.filter((item) => !isLocalRecord(item));
    const nonLocalDecisions = spaceDecisions.filter((d) => !d.local);
    const safeSummary = buildSafeRemoteSummary(space, nonLocalFeed, space.openDecisionCount);
    // Always rebuild checklist deterministically from non-local items only
    const safeChecklist = extractDeterministicChecklist(
      {
        ...space,
        summary: safeSummary,
        panes: safePanes,
        feed: nonLocalFeed,
      },
      nonLocalDecisions
    );

    return {
      ...space,
      summary: safeSummary,
      activeOffload: null,
      checklist: safeChecklist,
      checklistSource: "live",
      panes: safePanes,
      feed: safeFeed,
      artifacts: safeArtifacts,
      lastLine: hasLocalFeed ? extractLastLine(nonLocalFeed, 120, { includeLocal: false }) : space.lastLine ?? null,
      gitBranch: space.gitBranch ?? null,
      queuedPrompts: (space.queuedPrompts ?? []).filter((q) => !isLocalRecord(q)),
    };
  });

  // Filter private local Spaces out of rolloverCandidates so local seat paths never leave the Mac
  const safeRolloverCandidates: ReadonlyArray<RolloverCandidate> = snap.rolloverCandidates.filter(
    (c) => !localSpaceKeys.has(c.spaceKey)
  );

  return {
    schemaVersion: snap.schemaVersion,
    generatedAt: snap.generatedAt,
    port: snap.port,
    portKind: "remote",
    herdrOnline: snap.herdrOnline,
    herdrError: snap.herdrError ? "Herdr snapshot unavailable" : null,
    spaces: redactedSpaces,
    decisions: redactedDecisions,
    permissions: redactedPermissions,
    rolloverCandidates: safeRolloverCandidates,
    voice: {
      engine: snap.voice.engine,
      label: snap.voice.label,
      ready: snap.voice.ready,
      isCloud: snap.voice.isCloud,
      audioOut: snap.voice.audioOut,
      hint: snap.voice.hint,
      ...(snap.voice.voiceName !== undefined ? { voiceName: snap.voice.voiceName } : {}),
      ...(snap.voice.voices !== undefined ? { voices: snap.voice.voices } : {}),
      ...(snap.voice.speakingRate !== undefined ? { speakingRate: snap.voice.speakingRate } : {}),
      ...(snap.voice.speakingRates !== undefined ? { speakingRates: snap.voice.speakingRates } : {}),
    },
    telemetry: redactTelemetryForRemote(snap.telemetry, privateSpaceKeys, allowLocalSpaces),
    ...(snap.reviewQueue !== undefined
      ? {
          reviewQueue: redactReviewQueueForRemote(
            snap.reviewQueue,
            privateWorkspaceIds,
            allowLocalSpaces
          ),
        }
      : {}),
    ...(snap.agenda !== undefined
      ? { agenda: redactAgendaForRemote(snap.agenda, privateWorkspaceIds, allowLocalSpaces) }
      : {}),
    ...(snap.approvals !== undefined
      ? { approvals: redactApprovalsForRemote(snap.approvals, publicWorkspaceIds(snap), allowLocalSpaces) }
      : {}),
    ...(snap.attendance !== undefined ? { attendance: snap.attendance } : {}),
    ...(snap.inbox !== undefined
      ? { inbox: redactInboxForRemote(snap.inbox, shownWorkspaceIds, allowLocalSpaces) }
      : {}),
    ...(snap.spaceGroups !== undefined
      ? { spaceGroups: redactSpaceGroupsForRemote(snap.spaceGroups, shownWorkspaceIds, allowLocalSpaces) }
      : {}),
    ...(snap.decisionThreads !== undefined
      ? {
          decisionThreads: redactDecisionThreadsForRemote(
            snap.decisionThreads,
            new Set(snap.decisions.filter((d) => !isDecisionThreadPrivateForRemote(d, snap.spaces)).map((d) => d.id)),
            allowLocalSpaces
          ),
        }
      : {}),
    ...(snap.security !== undefined
      ? {
          security: {
            localLockMode: snap.security.localLockMode,
            requireBiometricStepUp: snap.security.requireBiometricStepUp,
            ...(snap.security.revision !== undefined ? { revision: snap.security.revision } : {}),
          },
        }
      : {}),
  };
}

const scrubbedTerminalResponses = new WeakSet<TerminalReadResponse>();

/**
 * Mark a `TerminalReadResponse` as already passed through `hideCredentials`
 * (e.g. via `sanitizeForDisplay` / `sanitizeAnsiForDisplay` in `herdrTerminal.ts`)
 * so `redactTerminalForRemote` avoids a duplicate regex scan on every frame.
 */
export function markTerminalCredentialsScrubbed<T extends TerminalReadResponse>(res: T): T {
  scrubbedTerminalResponses.add(res);
  return res;
}

export function isTerminalCredentialsScrubbed(res: TerminalReadResponse): boolean {
  return scrubbedTerminalResponses.has(res);
}

export function redactTerminalForRemote(res: TerminalReadResponse, spaceIsLocal: boolean): TerminalReadResponse {
  if (!res.ok) return res;
  if (!spaceIsLocal) {
    if (scrubbedTerminalResponses.has(res)) return res;
    const scrubbed = hideCredentials(res.lines);
    return scrubbed === res.lines ? res : { ...res, lines: scrubbed };
  }
  return {
    ok: true,
    paneId: res.paneId,
    lines: REMOTE_REDACTED_TERMINAL_TEXT,
    local: true,
  };
}

/**
 * Redacts a single Space's feed for `GET /api/spaces/:spaceKey/feed` on the remote listener.
 * Fails closed: returns `blocked: true` whenever the Space is private (`isSpacePrivateForRemote`)
 * and `allowLocalSpaces !== true`, and redacts individual `local !== false` feed items inside
 * otherwise non-private Spaces while locked.
 */
export function redactSpaceFeedForRemote(
  space: Space,
  opts: { readonly allowLocalSpaces?: boolean } = {}
): { readonly blocked: boolean; readonly feed: ReadonlyArray<FeedItem> } {
  if (opts.allowLocalSpaces === true) {
    return { blocked: false, feed: space.feed };
  }
  if (isSpacePrivateForRemote(space)) {
    return { blocked: true, feed: [] };
  }
  return {
    blocked: false,
    feed: space.feed.map((item) => (isLocalRecord(item) ? buildRedactedFeedItem(item) : item)),
  };
}

export function redactArtifactForRemote(
  res: ArtifactContentResponse,
  artifactIsLocal: boolean
): { readonly blocked: boolean; readonly response: ArtifactContentResponse } {
  if (artifactIsLocal || isLocalRecord(res)) {
    return {
      blocked: true,
      response: {
        ok: false,
        id: res.id,
        kind: res.kind,
        title: REMOTE_REDACTED_ARTIFACT_TITLE,
        local: true,
        error: REMOTE_REDACTED_ARTIFACT_ERROR,
      },
    };
  }
  if (!res.ok) {
    return {
      blocked: false,
      response: {
        ok: false,
        id: res.id,
        kind: res.kind,
        title: res.title,
        local: false,
        error: REMOTE_ARTIFACT_UNAVAILABLE_ERROR,
      },
    };
  }
  return { blocked: false, response: res };
}

/**
 * Rebuilds a LinearRoadmapSnapshot from explicit allowlisted fields for remote Tailscale clients:
 * omits any raw viewer.email or extra fields, scrubs secrets/emails from errors, and enforces http(s) URLs.
 */
export function sanitizeLinearRoadmapForRemote(
  snap: LinearRoadmapSnapshot
): LinearRoadmapSnapshot {
  const safeViewerName = snap.viewer ? scrubLinearName(snap.viewer.name) : null;
  return {
    version: 1,
    available: snap.available,
    updatedAt: snap.updatedAt,
    error: snap.error ? scrubLinearError(snap.error) : null,
    viewer: snap.viewer
      ? {
          id: snap.viewer.id,
          name: safeViewerName ?? "Viewer",
        }
      : null,
    defaultTeamKey: snap.defaultTeamKey,
    teams: snap.teams.map((t) => ({
      id: t.id,
      key: t.key,
      name: t.name,
      isPersonal: t.isPersonal,
    })),
    ...(snap.projectsTruncated !== undefined ? { projectsTruncated: snap.projectsTruncated } : {}),
    ...(snap.totalProjectsFetched !== undefined ? { totalProjectsFetched: snap.totalProjectsFetched } : {}),
    ...(snap.maxProjectsLimit !== undefined ? { maxProjectsLimit: snap.maxProjectsLimit } : {}),
    projects: snap.projects.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      url: sanitizeExternalUrl(p.url),
      state: p.state,
      progress: p.progress,
      color: p.color,
      startDate: p.startDate,
      targetDate: p.targetDate,
      ...(p.startDateResolution !== undefined ? { startDateResolution: p.startDateResolution } : {}),
      ...(p.targetDateResolution !== undefined ? { targetDateResolution: p.targetDateResolution } : {}),
      ...(p.health !== undefined ? { health: p.health } : {}),
      ...(p.healthUpdatedAt !== undefined ? { healthUpdatedAt: p.healthUpdatedAt } : {}),
      ...(p.baselineDate !== undefined ? { baselineDate: p.baselineDate } : {}),
      ...(p.slipCount !== undefined ? { slipCount: p.slipCount } : {}),
      ...(p.issuesTruncated !== undefined ? { issuesTruncated: p.issuesTruncated } : {}),
      teamIds: [...p.teamIds],
      teamKeys: [...p.teamKeys],
      leadId: p.leadId,
      leadName: scrubLinearName(p.leadName),
      isMine: p.isMine,
      milestones: p.milestones.map((m) => ({
        id: m.id,
        name: m.name,
        description: m.description,
        targetDate: m.targetDate,
        sortOrder: m.sortOrder,
        ...(m.status !== undefined ? { status: m.status } : {}),
        ...(m.progress !== undefined ? { progress: m.progress } : {}),
        ...(m.baselineDate !== undefined ? { baselineDate: m.baselineDate } : {}),
        ...(m.slipCount !== undefined ? { slipCount: m.slipCount } : {}),
      })),
      issues: p.issues.map((i) => ({
        id: i.id,
        identifier: i.identifier,
        title: i.title,
        url: sanitizeExternalUrl(i.url),
        teamKey: i.teamKey,
        stateName: i.stateName,
        stateType: i.stateType,
        priority: i.priority,
        priorityLabel: i.priorityLabel,
        assigneeId: i.assigneeId,
        assigneeName: scrubLinearName(i.assigneeName),
        isMine: i.isMine,
        milestoneId: i.milestoneId,
        parentId: i.parentId,
        createdAt: i.createdAt,
        startedAt: i.startedAt,
        completedAt: i.completedAt,
        dueDate: i.dueDate,
        cycleStartsAt: i.cycleStartsAt,
        cycleEndsAt: i.cycleEndsAt,
        blockedByIds: [...i.blockedByIds],
        ...(i.blocksIds !== undefined ? { blocksIds: [...i.blocksIds] } : {}),
        ...(i.labels !== undefined
          ? {
              labels: i.labels
                .map((l) => scrubLinearName(l))
                .filter((l): l is string => l !== null),
            }
          : {}),
        ...(i.description !== undefined
          ? { description: i.description ? scrubLinearError(i.description) : null }
          : {}),
      })),
    })),
  };
}
