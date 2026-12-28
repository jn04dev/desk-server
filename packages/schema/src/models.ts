import { Schema } from "effect";
import { AgendaSummary } from "./agenda.js";
import { ApprovalsSummary } from "./approvals.js";
import { AttendanceSummary } from "./attendance.js";
import { DecisionThread } from "./decisionThreads.js";
import { SpaceInboxSummary } from "./inbox.js";
import { SpaceGroupsSummary } from "./spaceGroups.js";

export const AgentKind = Schema.Literal("agy", "claude", "codex", "shell", "unknown");
export type AgentKind = typeof AgentKind.Type;

export const PaneStatus = Schema.Literal(
  "working",
  "waiting",
  "idle",
  "blocked",
  "stopped",
  "unknown"
);
export type PaneStatus = typeof PaneStatus.Type;

export const ChecklistStatus = Schema.Literal("done", "in_progress", "pending", "blocked");
export type ChecklistStatus = typeof ChecklistStatus.Type;

export const ChecklistSource = Schema.Literal("live", "hydrogen");
export type ChecklistSource = typeof ChecklistSource.Type;

export const ChecklistItem = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  status: ChecklistStatus,
  source: ChecklistSource,
});
export type ChecklistItem = typeof ChecklistItem.Type;

export const PaneRole = Schema.Literal("retired", "coordinator");
export type PaneRole = typeof PaneRole.Type;

export const Pane = Schema.Struct({
  paneId: Schema.String,
  workspaceId: Schema.String,
  tabId: Schema.String,
  title: Schema.String,
  agent: AgentKind,
  status: PaneStatus,
  role: Schema.optional(Schema.NullOr(PaneRole)),
  cwd: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  effort: Schema.optional(Schema.NullOr(Schema.String)),
  ctxPct: Schema.NullOr(Schema.Number),
  quota5h: Schema.NullOr(Schema.Number),
  quotaWk: Schema.NullOr(Schema.Number),
  local: Schema.Boolean,
  focused: Schema.Boolean,
  staleAgyBinary: Schema.optional(Schema.Boolean),
  updatedAt: Schema.Number,
});
export type Pane = typeof Pane.Type;

export const FeedRole = Schema.Literal("user", "assistant", "system", "activity");
export type FeedRole = typeof FeedRole.Type;

export const TurnReceipt = Schema.Struct({
  durationMs: Schema.NullOr(Schema.Number),
  toolCount: Schema.Number,
  filesTouched: Schema.Array(Schema.String),
  linesAdded: Schema.NullOr(Schema.Number),
  linesRemoved: Schema.NullOr(Schema.Number),
  ctxBeforePct: Schema.NullOr(Schema.Number),
  ctxAfterPct: Schema.NullOr(Schema.Number),
  turnKey: Schema.optional(Schema.NullOr(Schema.String)),
});
export type TurnReceipt = typeof TurnReceipt.Type;

export const FeedItem = Schema.Struct({
  id: Schema.String,
  paneId: Schema.NullOr(Schema.String),
  role: FeedRole,
  text: Schema.String,
  at: Schema.String,
  local: Schema.Boolean,
  turnReceipt: Schema.optional(Schema.NullOr(TurnReceipt)),
});
export type FeedItem = typeof FeedItem.Type;

export const PromptQueueMode = Schema.Literal("queue", "steer");
export type PromptQueueMode = typeof PromptQueueMode.Type;

export const QueuedPromptItem = Schema.Struct({
  id: Schema.String,
  spaceKey: Schema.String,
  paneId: Schema.NullOr(Schema.String),
  text: Schema.String,
  mode: PromptQueueMode,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  local: Schema.Boolean,
});
export type QueuedPromptItem = typeof QueuedPromptItem.Type;

export const ArtifactKind = Schema.Literal("markdown", "image", "html");
export type ArtifactKind = typeof ArtifactKind.Type;

export const ArtifactPreview = Schema.Struct({
  id: Schema.String,
  spaceKey: Schema.String,
  kind: ArtifactKind,
  title: Schema.String,
  relativePath: Schema.String,
  sizeBytes: Schema.Number,
  updatedAt: Schema.Number,
  local: Schema.Boolean,
});
export type ArtifactPreview = typeof ArtifactPreview.Type;

export const Space = Schema.Struct({
  spaceKey: Schema.String,
  workspaceId: Schema.String,
  number: Schema.Number,
  label: Schema.String,
  isAthena: Schema.Boolean,
  focused: Schema.Boolean,
  status: PaneStatus,
  summary: Schema.String,
  checklist: Schema.Array(ChecklistItem),
  checklistSource: ChecklistSource,
  ctxPct: Schema.NullOr(Schema.Number),
  activeOffload: Schema.NullOr(Schema.String),
  paneCount: Schema.Number,
  tabCount: Schema.Number,
  openDecisionCount: Schema.Number,
  blockedCount: Schema.Number,
  local: Schema.Boolean,
  primaryPaneId: Schema.NullOr(Schema.String),
  panes: Schema.Array(Pane),
  feed: Schema.Array(FeedItem),
  artifacts: Schema.Array(ArtifactPreview),
  updatedAt: Schema.Number,
  lastFinishedAt: Schema.optional(Schema.NullOr(Schema.String)),
  blockedSince: Schema.optional(Schema.NullOr(Schema.String)),
  lastLine: Schema.optional(Schema.NullOr(Schema.String)),
  gitBranch: Schema.optional(Schema.NullOr(Schema.String)),
  queuedPrompts: Schema.optional(Schema.Array(QueuedPromptItem)),
  feedTotalCount: Schema.optional(Schema.Number),
  feedTruncated: Schema.optional(Schema.Boolean),
});
export type Space = typeof Space.Type;

export const DecisionStatus = Schema.Literal("open", "answered", "withdrawn");
export type DecisionStatus = typeof DecisionStatus.Type;

export const DecisionCard = Schema.Struct({
  id: Schema.String,
  space: Schema.String,
  spaceKey: Schema.String,
  boundary: Schema.NullOr(Schema.String),
  paneId: Schema.NullOr(Schema.String),
  question: Schema.String,
  text: Schema.String,
  ifYes: Schema.NullOr(Schema.String),
  ifNo: Schema.NullOr(Schema.String),
  recommendation: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  yesDefault: Schema.NullOr(Schema.String),
  group: Schema.Number,
  groupLabel: Schema.String,
  status: DecisionStatus,
  local: Schema.Boolean,
  since: Schema.NullOr(Schema.String),
  answeredBy: Schema.NullOr(Schema.String),
  answer: Schema.NullOr(Schema.String),
  answeredAt: Schema.NullOr(Schema.String),
});
export type DecisionCard = typeof DecisionCard.Type;

export const PromptOption = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  selected: Schema.optional(Schema.Boolean),
});
export type PromptOption = typeof PromptOption.Type;

export const PermissionPrompt = Schema.Struct({
  id: Schema.String,
  spaceKey: Schema.String,
  spaceLabel: Schema.String,
  paneId: Schema.String,
  agent: AgentKind,
  promptText: Schema.String,
  kind: Schema.Literal("approval", "input", "error"),
  detectedAt: Schema.Number,
  local: Schema.Boolean,
  options: Schema.optional(Schema.Array(PromptOption)),
  allowOther: Schema.optional(Schema.Boolean),
  promptFingerprint: Schema.optional(Schema.String),
});
export type PermissionPrompt = typeof PermissionPrompt.Type;

export const RolloverCandidate = Schema.Struct({
  spaceKey: Schema.String,
  workspaceId: Schema.String,
  label: Schema.String,
  paneId: Schema.String,
  ctxPct: Schema.NullOr(Schema.Number),
  staleMinutes: Schema.Number,
  reason: Schema.String,
  handoverPath: Schema.String,
  hasHandoverFile: Schema.Boolean,
  suggestedLabel: Schema.String,
});
export type RolloverCandidate = typeof RolloverCandidate.Type;

export const VoiceEngineKind = Schema.Literal("unconfigured", "gemini_live", "lan_worker", "native_cli");
export type VoiceEngineKind = typeof VoiceEngineKind.Type;

export const VoiceEngineStatus = Schema.Struct({
  engine: VoiceEngineKind,
  label: Schema.String,
  ready: Schema.Boolean,
  isCloud: Schema.Boolean,
  audioOut: Schema.Literal("pcm16", "browser_tts"),
  hint: Schema.String,
  /** Engine A only: the voice in use, and the ones a client may ask for (`voiceName` in `/api/voice` session). */
  voiceName: Schema.optional(Schema.String),
  voices: Schema.optional(Schema.Array(Schema.String)),
  /** Engine A only: the speaking rate in use, and the presets a client may ask for (`speakingRate`). */
  speakingRate: Schema.optional(Schema.String),
  speakingRates: Schema.optional(Schema.Array(Schema.String)),
});
export type VoiceEngineStatus = typeof VoiceEngineStatus.Type;

export const VoicePendingConfirm = Schema.Struct({
  confirmId: Schema.String,
  kind: Schema.Literal("decision", "send"),
  space: Schema.String,
  paneId: Schema.NullOr(Schema.String),
  decisionId: Schema.NullOr(Schema.String),
  question: Schema.NullOr(Schema.String),
  text: Schema.String,
  yes: Schema.Boolean,
  boundary: Schema.NullOr(Schema.String),
  expiresAt: Schema.Number,
});
export type VoicePendingConfirm = typeof VoicePendingConfirm.Type;

export const VoiceStatus = Schema.Literal(
  "off",
  "connecting",
  "ready",
  "listening",
  "thinking",
  "speaking",
  "muted",
  "idle_reset",
  "error"
);
export type VoiceStatus = typeof VoiceStatus.Type;

export const VoiceMode = Schema.Literal("live", "dictate");
export type VoiceMode = typeof VoiceMode.Type;

// ---------- Fleet, Weekly Token Usage, and Licences Telemetry ----------

export const MachineMode = Schema.Literal("day", "night", "no_work");
export type MachineMode = typeof MachineMode.Type;

export const MachineHealth = Schema.Literal("ok", "busy", "warn", "idle");
export type MachineHealth = typeof MachineHealth.Type;

export const MachineAgentCounts = Schema.Struct({
  total: Schema.Number,
  working: Schema.Number,
  waiting: Schema.Number,
  blocked: Schema.Number,
  idle: Schema.Number,
  byKind: Schema.Struct({
    agy: Schema.Number,
    claude: Schema.Number,
    codex: Schema.Number,
    other: Schema.Number,
  }),
});
export type MachineAgentCounts = typeof MachineAgentCounts.Type;

export const MachineTelemetry = Schema.Struct({
  label: Schema.String,
  isLocal: Schema.Boolean,
  reachable: Schema.Boolean,
  health: MachineHealth,
  mode: Schema.NullOr(MachineMode),
  memFreeGb: Schema.NullOr(Schema.Number),
  diskFreeGb: Schema.NullOr(Schema.Number),
  floorGb: Schema.NullOr(Schema.Number),
  load1m: Schema.NullOr(Schema.Number),
  cpus: Schema.NullOr(Schema.Number),
  jobs: Schema.NullOr(Schema.Number),
  suites: Schema.NullOr(Schema.Number),
  containers: Schema.NullOr(Schema.Number),
  agents: Schema.NullOr(MachineAgentCounts),
  runningWork: Schema.Array(Schema.String),
  error: Schema.NullOr(Schema.String),
  ageS: Schema.NullOr(Schema.Number),
});
export type MachineTelemetry = typeof MachineTelemetry.Type;

export const GcpBurstTelemetry = Schema.Struct({
  configured: Schema.Boolean,
  running: Schema.Number,
  stopped: Schema.Number,
  hourlyUsd: Schema.Number,
  mtdUsd: Schema.Number,
  capUsd: Schema.Number,
  error: Schema.NullOr(Schema.String),
  ageS: Schema.NullOr(Schema.Number),
});
export type GcpBurstTelemetry = typeof GcpBurstTelemetry.Type;

export const QuotaAccountTelemetry = Schema.Struct({
  account: Schema.Literal("g", "c", "cx"),
  label: Schema.String,
  state: Schema.Literal("ok", "not_set", "not_known", "unreadable"),
  sessionPct: Schema.NullOr(Schema.Number),
  sessionResetAt: Schema.NullOr(Schema.String),
  weekPct: Schema.NullOr(Schema.Number),
  weekResetAt: Schema.NullOr(Schema.String),
  ageS: Schema.NullOr(Schema.Number),
  stale: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
});
export type QuotaAccountTelemetry = typeof QuotaAccountTelemetry.Type;

export const LicenceRouteTelemetry = Schema.Struct({
  route: Schema.Literal("g", "c", "cx"),
  label: Schema.String,
  status: Schema.Literal("own", "swapped", "active", "unknown"),
  goesTo: Schema.String,
  account: Schema.String,
  weekPct: Schema.NullOr(Schema.Number),
  weekResetAt: Schema.NullOr(Schema.String),
  ageS: Schema.NullOr(Schema.Number),
});
export type LicenceRouteTelemetry = typeof LicenceRouteTelemetry.Type;

export const TokenDayTelemetry = Schema.Struct({
  day: Schema.String,
  claudeTokens: Schema.NullOr(Schema.Number),
  codexTokens: Schema.NullOr(Schema.Number),
  agyTokens: Schema.NullOr(Schema.Number),
  totalTokens: Schema.NullOr(Schema.Number),
  partial: Schema.Boolean,
});
export type TokenDayTelemetry = typeof TokenDayTelemetry.Type;

export const MacAudioRoute = Schema.Struct({
  input: Schema.NullOr(Schema.String),
  output: Schema.NullOr(Schema.String),
  blackholeActive: Schema.Boolean,
  updatedAt: Schema.Number,
});
export type MacAudioRoute = typeof MacAudioRoute.Type;

export const SpaceBurnTelemetry = Schema.Struct({
  spaceKey: Schema.String,
  label: Schema.String,
  agent: AgentKind,
  tokens5h: Schema.Number,
  tokens30m: Schema.Number,
  sharePct: Schema.Number,
  local: Schema.Boolean,
});
export type SpaceBurnTelemetry = typeof SpaceBurnTelemetry.Type;

export const QuotaBurnWindow = Schema.Struct({
  account: Schema.Literal("g", "c", "cx"),
  label: Schema.String,
  currentPct: Schema.NullOr(Schema.Number),
  burnPctPerHour: Schema.NullOr(Schema.Number),
  projectedRunOutAt: Schema.NullOr(Schema.String),
  minutesToRunOut: Schema.NullOr(Schema.Number),
  resetAt: Schema.NullOr(Schema.String),
});
export type QuotaBurnWindow = typeof QuotaBurnWindow.Type;

export const QuotaBurnTelemetry = Schema.Struct({
  updatedAt: Schema.Number,
  windowHours: Schema.Number,
  paceMinutes: Schema.Number,
  totalTokens5h: Schema.Number,
  spaces: Schema.Array(SpaceBurnTelemetry),
  windows: Schema.Array(QuotaBurnWindow),
  partial: Schema.Boolean,
});
export type QuotaBurnTelemetry = typeof QuotaBurnTelemetry.Type;

export const LicensePoolProviderKind = Schema.Literal("anthropic", "openai", "google");
export type LicensePoolProviderKind = typeof LicensePoolProviderKind.Type;

export const LicensePoolAccountTelemetry = Schema.Struct({
  accountId: Schema.String,
  label: Schema.String,
  planLabel: Schema.NullOr(Schema.String),
  ready: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
  subscriptionState: Schema.NullOr(Schema.String),
  subscriptionExpiresAt: Schema.NullOr(Schema.String),
  fiveHourPct: Schema.NullOr(Schema.Number),
  fiveHourResetsAt: Schema.NullOr(Schema.String),
  weeklyPct: Schema.NullOr(Schema.Number),
  weeklyResetsAt: Schema.NullOr(Schema.String),
  modelPct: Schema.NullOr(Schema.Number),
  modelResetsAt: Schema.NullOr(Schema.String),
  bankedResetCount: Schema.NullOr(Schema.Number),
  cappedModels: Schema.Array(Schema.String),
  observedAt: Schema.NullOr(Schema.String),
  stale: Schema.Boolean,
});
export type LicensePoolAccountTelemetry = typeof LicensePoolAccountTelemetry.Type;

export const LicensePoolProviderTelemetry = Schema.Struct({
  provider: LicensePoolProviderKind,
  displayName: Schema.String,
  mode: Schema.NullOr(Schema.String),
  readyCount: Schema.Number,
  totalCount: Schema.Number,
  accounts: Schema.Array(LicensePoolAccountTelemetry),
});
export type LicensePoolProviderTelemetry = typeof LicensePoolProviderTelemetry.Type;

export const LicensePoolTelemetry = Schema.Struct({
  updatedAt: Schema.Number,
  error: Schema.NullOr(Schema.String),
  providers: Schema.Array(LicensePoolProviderTelemetry),
});
export type LicensePoolTelemetry = typeof LicensePoolTelemetry.Type;

export const TokenPeakDayTelemetry = Schema.Struct({
  day: Schema.String,
  totalTokens: Schema.Number,
});
export type TokenPeakDayTelemetry = typeof TokenPeakDayTelemetry.Type;

export const TokenSummary30dTelemetry = Schema.Struct({
  windowDays: Schema.Number,
  totalTokens: Schema.Number,
  claudeTokens: Schema.Number,
  codexTokens: Schema.Number,
  agyTokens: Schema.Number,
  activeDays: Schema.Number,
  avgDailyTokens: Schema.Number,
  peakDay: Schema.NullOr(TokenPeakDayTelemetry),
  days: Schema.Array(TokenDayTelemetry),
  reason: Schema.NullOr(Schema.String),
});
export type TokenSummary30dTelemetry = typeof TokenSummary30dTelemetry.Type;

export const PanesByAgentCounts = Schema.Struct({
  agy: Schema.Number,
  claude: Schema.Number,
  codex: Schema.Number,
  shell: Schema.Number,
  unknown: Schema.Number,
});
export type PanesByAgentCounts = typeof PanesByAgentCounts.Type;

export const PanesByStatusCounts = Schema.Struct({
  working: Schema.Number,
  blocked: Schema.Number,
  waiting: Schema.Number,
  idle: Schema.Number,
  stopped: Schema.Number,
  unknown: Schema.Number,
});
export type PanesByStatusCounts = typeof PanesByStatusCounts.Type;

export const FleetTechStatsTelemetry = Schema.Struct({
  serverUptimeS: Schema.Number,
  serverGitSha: Schema.NullOr(Schema.String),
  nodeVersion: Schema.String,
  serverRssMb: Schema.Number,
  serverHeapUsedMb: Schema.optional(Schema.Number),
  serverHeapLimitMb: Schema.optional(Schema.Number),
  localWsClients: Schema.Number,
  remoteWsClients: Schema.Number,
  pairedDeviceCount: Schema.Number,
  snapshotRefreshMs: Schema.Number,
  spacesTotal: Schema.Number,
  panesByAgent: PanesByAgentCounts,
  panesByStatus: PanesByStatusCounts,
  herdrOnline: Schema.Boolean,
  voiceEngine: VoiceEngineKind,
  activeVoiceSessions: Schema.Number,
});
export type FleetTechStatsTelemetry = typeof FleetTechStatsTelemetry.Type;

export const FleetTelemetry = Schema.Struct({
  updatedAt: Schema.Number,
  machines: Schema.Array(MachineTelemetry),
  gcpBurst: GcpBurstTelemetry,
  quotas: Schema.Array(QuotaAccountTelemetry),
  licences: Schema.Array(LicenceRouteTelemetry),
  tokenDays: Schema.Array(TokenDayTelemetry),
  weeklyTotalTokens: Schema.Number,
  ledgerReason: Schema.NullOr(Schema.String),
  audioRoute: Schema.optional(Schema.NullOr(MacAudioRoute)),
  quotaBurn: Schema.optional(Schema.NullOr(QuotaBurnTelemetry)),
  licensePool: Schema.optional(Schema.NullOr(LicensePoolTelemetry)),
  tokenSummary30d: Schema.optional(Schema.NullOr(TokenSummary30dTelemetry)),
  techStats: Schema.optional(Schema.NullOr(FleetTechStatsTelemetry)),
});
export type FleetTelemetry = typeof FleetTelemetry.Type;

export const EMPTY_FLEET_TELEMETRY: FleetTelemetry = {
  updatedAt: 0,
  machines: [],
  gcpBurst: {
    configured: false,
    running: 0,
    stopped: 0,
    hourlyUsd: 0,
    mtdUsd: 0,
    capUsd: 0,
    error: null,
    ageS: null,
  },
  quotas: [],
  licences: [],
  tokenDays: [],
  weeklyTotalTokens: 0,
  ledgerReason: null,
};

export const ReviewQueueItemKind = Schema.Literal("review", "decision", "blocker", "task");
export type ReviewQueueItemKind = typeof ReviewQueueItemKind.Type;

export const ReviewQueueItemSource = Schema.Literal(
  "auto_decision",
  "auto_blocker",
  "auto_artifact",
  "auto_linear",
  "manual"
);
export type ReviewQueueItemSource = typeof ReviewQueueItemSource.Type;

export const ReviewQueueItemStatus = Schema.Literal("open", "done", "dismissed");
export type ReviewQueueItemStatus = typeof ReviewQueueItemStatus.Type;

export const ReviewQueuePriority = Schema.Literal("high", "normal");
export type ReviewQueuePriority = typeof ReviewQueuePriority.Type;

export const ReviewQueueItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  subtitle: Schema.optional(Schema.NullOr(Schema.String)),
  kind: ReviewQueueItemKind,
  source: ReviewQueueItemSource,
  status: ReviewQueueItemStatus,
  priority: ReviewQueuePriority,
  spaceId: Schema.optional(Schema.NullOr(Schema.String)),
  spaceLabel: Schema.optional(Schema.NullOr(Schema.String)),
  linkPath: Schema.optional(Schema.NullOr(Schema.String)),
  externalUrl: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: Schema.String,
  local: Schema.Boolean,
});
export type ReviewQueueItem = typeof ReviewQueueItem.Type;

export const ReviewQueueSummary = Schema.Struct({
  openCount: Schema.Number,
  highPriorityCount: Schema.Number,
  items: Schema.Array(ReviewQueueItem),
});
export type ReviewQueueSummary = typeof ReviewQueueSummary.Type;

export const LocalLockMode = Schema.Literal("off", "timeout_15m", "background");
export type LocalLockMode = typeof LocalLockMode.Type;

export const SnapshotSecurityState = Schema.Struct({
  localLockMode: LocalLockMode,
  requireBiometricStepUp: Schema.Boolean,
  revision: Schema.optional(Schema.Number),
});
export type SnapshotSecurityState = typeof SnapshotSecurityState.Type;

export const DeskSnapshot = Schema.Struct({
  schemaVersion: Schema.Literal("desk-v2-1"),
  generatedAt: Schema.Number,
  port: Schema.Number,
  portKind: Schema.optional(Schema.Literal("local", "remote")),
  herdrOnline: Schema.Boolean,
  herdrError: Schema.NullOr(Schema.String),
  spaces: Schema.Array(Space),
  decisions: Schema.Array(DecisionCard),
  permissions: Schema.Array(PermissionPrompt),
  rolloverCandidates: Schema.Array(RolloverCandidate),
  voice: VoiceEngineStatus,
  telemetry: FleetTelemetry,
  reviewQueue: Schema.optional(Schema.NullOr(ReviewQueueSummary)),
  agenda: Schema.optional(Schema.NullOr(AgendaSummary)),
  approvals: Schema.optional(Schema.NullOr(ApprovalsSummary)),
  attendance: Schema.optional(Schema.NullOr(AttendanceSummary)),
  inbox: Schema.optional(Schema.NullOr(SpaceInboxSummary)),
  spaceGroups: Schema.optional(Schema.NullOr(SpaceGroupsSummary)),
  decisionThreads: Schema.optional(Schema.NullOr(Schema.Array(DecisionThread))),
  security: Schema.optional(SnapshotSecurityState),
});
export type DeskSnapshot = typeof DeskSnapshot.Type;
