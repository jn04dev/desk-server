import { Schema } from "effect";
import { AgendaSummary } from "./agenda.js";
import {
  ArtifactKind,
  ArtifactPreview,
  ChecklistItem,
  ChecklistSource,
  DecisionCard,
  DeskSnapshot,
  FeedItem,
  FleetTelemetry,
  LocalLockMode,
  Pane,
  PaneStatus,
  PermissionPrompt,
  PromptQueueMode,
  QueuedPromptItem,
  ReviewQueueItem,
  ReviewQueueItemStatus,
  ReviewQueuePriority,
  ReviewQueueSummary,
  RolloverCandidate,
  SnapshotSecurityState,
  Space,
  VoiceEngineStatus,
  VoiceMode,
  VoicePendingConfirm,
  VoiceStatus,
} from "./models.js";

export const VOICE_SUBPROTOCOL = "desk-voice-v1" as const;
export const VOICE_DTX_CAPABILITY = "voice-dtx-v1" as const;
export const VOICE_DIRECT_CAPABILITY = "voice-direct-v1" as const;
export const TERMINAL_DIFF_CAPABILITY = "terminal-diff-v1" as const;
export const TICKET_PREFIX = "desk-ticket-" as const;
export const AUDIO_MAGIC = 0x01;
export const MIN_SAMPLE_RATE = 8000;
export const MAX_SAMPLE_RATE = 48000;
export const MAX_WS_MESSAGE_BYTES = 512 * 1024;
export const DESK_CAPABILITIES_HEADER = "x-desk-capabilities" as const;
export const CAP_SNAPSHOT_DELTA_V1 = "snapshot-delta-v1" as const;
export const CAP_LAZY_FEEDS_V1 = "lazy-feeds-v1" as const;
export const CAP_FEED_PATCH_TAIL_V1 = "feed-patch-tail-v1" as const;
export const CAP_FEED_SPLICE_V1 = "feed-splice-v1" as const;
export const LAZY_BACKGROUND_FEED_TAIL = 3;

export const SendPromptRequest = Schema.Struct({
  paneId: Schema.String,
  text: Schema.String,
  requestId: Schema.String,
});
export type SendPromptRequest = typeof SendPromptRequest.Type;

export const SendPromptResponse = Schema.Struct({
  delivered: Schema.Boolean,
  paneId: Schema.String,
  refused: Schema.optional(Schema.Boolean),
  blockedByPermission: Schema.optional(Schema.Boolean),
  stillBlocked: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.String),
  uncertain: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
  sentKeys: Schema.optional(Schema.Array(Schema.String)),
  mode: Schema.optional(Schema.String),
});
export type SendPromptResponse = typeof SendPromptResponse.Type;

export const DecideRequest = Schema.Struct({
  decisionId: Schema.String,
  answer: Schema.optional(Schema.String),
  yes: Schema.optional(Schema.Boolean),
  requestId: Schema.String,
});
export type DecideRequest = typeof DecideRequest.Type;

export const DecideResponse = Schema.Struct({
  recorded: Schema.Boolean,
  decisionId: Schema.String,
  refused: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
  output: Schema.optional(Schema.String),
});
export type DecideResponse = typeof DecideResponse.Type;

export const TERMINAL_ALLOWED_KEYS = [
  "enter",
  "esc",
  "tab",
  "shift+tab",
  "backspace",
  "up",
  "down",
  "left",
  "right",
  "ctrl+c",
  "ctrl+d",
  "ctrl+z",
  "y",
  "n",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "space",
  "f6",
  "f7",
] as const;

export const TerminalAllowedKey = Schema.Literal(...TERMINAL_ALLOWED_KEYS);
export type TerminalAllowedKey = typeof TerminalAllowedKey.Type;

export const PermissionAction = Schema.Literal("allow", "always", "deny", "reply", "option");
export type PermissionAction = typeof PermissionAction.Type;

export const PermissionRespondRequest = Schema.Union(
  Schema.Struct({
    paneId: Schema.String,
    responseText: Schema.optional(Schema.String),
    keys: Schema.optional(Schema.Array(TerminalAllowedKey)),
    action: Schema.optional(PermissionAction),
    optionKey: Schema.optional(Schema.String),
    text: Schema.optional(Schema.String),
    promptFingerprint: Schema.optional(Schema.String),
    confirmed: Schema.Literal(true),
    requestId: Schema.String,
  }),
  Schema.Struct({
    action: PermissionAction,
    paneId: Schema.optional(Schema.String),
    optionKey: Schema.optional(Schema.String),
    text: Schema.optional(Schema.String),
    responseText: Schema.optional(Schema.String),
    promptFingerprint: Schema.optional(Schema.String),
    confirmed: Schema.optional(Schema.Literal(true)),
    requestId: Schema.optional(Schema.String),
  })
);
export type PermissionRespondRequest = typeof PermissionRespondRequest.Type;

export const PromptQueueAddRequest = Schema.Struct({
  text: Schema.String,
  paneId: Schema.optional(Schema.NullOr(Schema.String)),
  mode: Schema.optional(PromptQueueMode),
  requestId: Schema.optional(Schema.String),
});
export type PromptQueueAddRequest = typeof PromptQueueAddRequest.Type;

export const PromptQueueAddResponse = Schema.Struct({
  ok: Schema.Boolean,
  delivered: Schema.Boolean,
  queued: Schema.Boolean,
  item: Schema.NullOr(QueuedPromptItem),
  refused: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
});
export type PromptQueueAddResponse = typeof PromptQueueAddResponse.Type;

export const PromptQueueUpdateRequest = Schema.Struct({
  text: Schema.String,
});
export type PromptQueueUpdateRequest = typeof PromptQueueUpdateRequest.Type;

export const PromptQueueUpdateResponse = Schema.Struct({
  ok: Schema.Boolean,
  item: Schema.NullOr(QueuedPromptItem),
  error: Schema.optional(Schema.String),
});
export type PromptQueueUpdateResponse = typeof PromptQueueUpdateResponse.Type;

export const PromptQueueDeleteResponse = Schema.Struct({
  ok: Schema.Boolean,
  deleted: Schema.Boolean,
  error: Schema.optional(Schema.String),
});
export type PromptQueueDeleteResponse = typeof PromptQueueDeleteResponse.Type;

export const RolloverRequest = Schema.Struct({
  workspaceId: Schema.String,
  paneId: Schema.String,
  statePath: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  dryRun: Schema.optional(Schema.Boolean),
  confirmed: Schema.Literal(true),
  requestId: Schema.String,
});
export type RolloverRequest = typeof RolloverRequest.Type;

export const RolloverResponse = Schema.Struct({
  ok: Schema.Boolean,
  dryRun: Schema.Boolean,
  workspaceId: Schema.String,
  output: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  newPaneId: Schema.optional(Schema.String),
  newTabId: Schema.optional(Schema.String),
  oldTabAction: Schema.optional(Schema.String),
});
export type RolloverResponse = typeof RolloverResponse.Type;

export const TerminalFormat = Schema.Literal("text", "ansi");
export type TerminalFormat = typeof TerminalFormat.Type;

export const TerminalSource = Schema.Literal("visible", "recent");
export type TerminalSource = typeof TerminalSource.Type;

export const TerminalReadResponse = Schema.Struct({
  ok: Schema.Boolean,
  paneId: Schema.String,
  lines: Schema.String,
  local: Schema.Boolean,
  format: Schema.optional(TerminalFormat),
  source: Schema.optional(TerminalSource),
  error: Schema.optional(Schema.String),
});
export type TerminalReadResponse = typeof TerminalReadResponse.Type;

export const TerminalInputRequest = Schema.Struct({
  text: Schema.optional(Schema.String),
  keys: Schema.optional(Schema.Array(TerminalAllowedKey)),
  requestId: Schema.optional(Schema.String),
  biometricChallengeId: Schema.optional(Schema.String),
  biometricSignature: Schema.optional(Schema.String),
});
export type TerminalInputRequest = typeof TerminalInputRequest.Type;

export const TerminalInputResponse = Schema.Struct({
  ok: Schema.Boolean,
  paneId: Schema.String,
  refused: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
});
export type TerminalInputResponse = typeof TerminalInputResponse.Type;

export const TerminalLineDiffPatch = Schema.Struct({
  index: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
  text: Schema.String,
});
export type TerminalLineDiffPatch = typeof TerminalLineDiffPatch.Type;

export const WsTerminalDiffMessage = Schema.Struct({
  type: Schema.Literal("frame_diff"),
  paneId: Schema.String,
  baseSeq: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
  seq: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
  format: TerminalFormat,
  source: TerminalSource,
  lineCount: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
  changedLines: Schema.Array(TerminalLineDiffPatch),
  capturedAt: Schema.Number,
});
export type WsTerminalDiffMessage = typeof WsTerminalDiffMessage.Type;

export const TerminalWsServerMessage = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("terminal"),
    paneId: Schema.String,
    format: TerminalFormat,
    source: TerminalSource,
    lines: Schema.String,
    at: Schema.Number,
    seq: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.nonNegative())),
  }),
  WsTerminalDiffMessage,
  Schema.Struct({
    type: Schema.Literal("input_result"),
    ok: Schema.Boolean,
    paneId: Schema.String,
    error: Schema.optional(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("pong"), at: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String })
);
export type TerminalWsServerMessage = typeof TerminalWsServerMessage.Type;

export const ArtifactContentResponse = Schema.Struct({
  ok: Schema.Boolean,
  id: Schema.String,
  kind: ArtifactKind,
  title: Schema.String,
  local: Schema.optional(Schema.Boolean),
  content: Schema.optional(Schema.String),
  dataUrl: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
export type ArtifactContentResponse = typeof ArtifactContentResponse.Type;

export const FilePreviewKind = Schema.Literal("html", "markdown", "image", "pdf", "text", "video", "audio");
export type FilePreviewKind = typeof FilePreviewKind.Type;

export const FileResolveRequest = Schema.Struct({
  path: Schema.String,
});
export type FileResolveRequest = typeof FileResolveRequest.Type;

export const FileResolveResponse = Schema.Struct({
  ok: Schema.Boolean,
  token: Schema.optional(Schema.String),
  kind: Schema.optional(FilePreviewKind),
  title: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
  sizeBytes: Schema.optional(Schema.Number),
  viewUrl: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  locked: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
});
export type FileResolveResponse = typeof FileResolveResponse.Type;

export const ReviewQueueCreateRequest = Schema.Struct({
  title: Schema.String,
  subtitle: Schema.optional(Schema.NullOr(Schema.String)),
  kind: Schema.optional(Schema.Literal("task", "review")),
  priority: Schema.optional(ReviewQueuePriority),
  linkPath: Schema.optional(Schema.NullOr(Schema.String)),
  spaceId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ReviewQueueCreateRequest = typeof ReviewQueueCreateRequest.Type;

export const ReviewQueuePatchRequest = Schema.Struct({
  status: Schema.optional(ReviewQueueItemStatus),
  title: Schema.optional(Schema.String),
  priority: Schema.optional(ReviewQueuePriority),
});
export type ReviewQueuePatchRequest = typeof ReviewQueuePatchRequest.Type;

export const ReviewQueueMutationResponse = Schema.Struct({
  ok: Schema.Boolean,
  item: Schema.optional(ReviewQueueItem),
  queue: Schema.optional(ReviewQueueSummary),
  locked: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
});
export type ReviewQueueMutationResponse = typeof ReviewQueueMutationResponse.Type;

export const PairedDeviceSummary = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  pairedAt: Schema.Number,
  lastUsedAt: Schema.Number,
  expiresAt: Schema.Number,
  hasDeviceKey: Schema.optional(Schema.Boolean),
  hasBiometricKey: Schema.optional(Schema.Boolean),
});
export type PairedDeviceSummary = typeof PairedDeviceSummary.Type;

export const AuditLogEntry = Schema.Struct({
  id: Schema.Number,
  kind: Schema.String,
  spaceKey: Schema.NullOr(Schema.String),
  summary: Schema.String,
  deviceId: Schema.NullOr(Schema.String),
  portKind: Schema.NullOr(Schema.Literal("local", "remote")),
  createdAt: Schema.Number,
  redacted: Schema.optional(Schema.Boolean),
});
export type AuditLogEntry = typeof AuditLogEntry.Type;

export const AuditLogResponse = Schema.Struct({
  ok: Schema.Boolean,
  events: Schema.Array(AuditLogEntry),
});
export type AuditLogResponse = typeof AuditLogResponse.Type;

export const CreatePairingRequest = Schema.Struct({
  label: Schema.optional(Schema.String),
});
export type CreatePairingRequest = typeof CreatePairingRequest.Type;

export const ClaimDeviceRequest = Schema.Struct({
  code: Schema.String,
  label: Schema.optional(Schema.String),
  returnToken: Schema.optional(Schema.Boolean),
  devicePublicKey: Schema.optional(Schema.String),
  biometricPublicKey: Schema.optional(Schema.String),
  keyAlgorithm: Schema.optional(Schema.Literal("ES256")),
});
export type ClaimDeviceRequest = typeof ClaimDeviceRequest.Type;

export const AuthChallengeRequest = Schema.Struct({
  deviceId: Schema.optional(Schema.String),
});
export type AuthChallengeRequest = typeof AuthChallengeRequest.Type;

export const AuthChallengeResponse = Schema.Struct({
  ok: Schema.Boolean,
  challengeId: Schema.String,
  nonce: Schema.String,
  expiresAt: Schema.Number,
});
export type AuthChallengeResponse = typeof AuthChallengeResponse.Type;

export const AuthSessionRequest = Schema.Struct({
  deviceId: Schema.String,
  challengeId: Schema.String,
  signature: Schema.String,
});
export type AuthSessionRequest = typeof AuthSessionRequest.Type;

export const AuthSessionResponse = Schema.Struct({
  ok: Schema.Boolean,
  sessionToken: Schema.optional(Schema.String),
  token: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.Number),
  error: Schema.optional(Schema.String),
});
export type AuthSessionResponse = typeof AuthSessionResponse.Type;

export const LocalUnlockRequest = Schema.Struct({
  localUnlockSecret: Schema.optional(Schema.NullOr(Schema.String)),
});
export type LocalUnlockRequest = typeof LocalUnlockRequest.Type;

export const SecuritySettingsResponse = Schema.Struct({
  ok: Schema.Boolean,
  localLockMode: LocalLockMode,
  requireBiometricStepUp: Schema.Boolean,
  revision: Schema.optional(Schema.Number),
});
export type SecuritySettingsResponse = typeof SecuritySettingsResponse.Type;

export const UpdateSecuritySettingsRequest = Schema.Struct({
  localLockMode: LocalLockMode,
});
export type UpdateSecuritySettingsRequest = typeof UpdateSecuritySettingsRequest.Type;

export const SpaceCreateRequest = Schema.Struct({
  label: Schema.String,
  cwd: Schema.optional(Schema.String),
  brief: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
});
export type SpaceCreateRequest = typeof SpaceCreateRequest.Type;

export const SpaceRenameRequest = Schema.Struct({
  label: Schema.String,
});
export type SpaceRenameRequest = typeof SpaceRenameRequest.Type;

export const SpaceCloseRequest = Schema.Struct({
  force: Schema.optional(Schema.Boolean),
});
export type SpaceCloseRequest = typeof SpaceCloseRequest.Type;

export const SpaceReorderRequest = Schema.Struct({
  workspaceIds: Schema.Array(Schema.String),
});
export type SpaceReorderRequest = typeof SpaceReorderRequest.Type;

export const VoicePostRequest = Schema.Union(
  Schema.Struct({
    action: Schema.Literal("session"),
    mode: Schema.optional(VoiceMode),
    spaceKey: Schema.optional(Schema.NullOr(Schema.String)),
    paneId: Schema.optional(Schema.NullOr(Schema.String)),
    speakReplies: Schema.optional(Schema.Boolean),
    takeover: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("dictate_send"),
    text: Schema.String,
    spaceKey: Schema.optional(Schema.NullOr(Schema.String)),
    paneId: Schema.optional(Schema.NullOr(Schema.String)),
    requestId: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("confirm"),
    confirmId: Schema.String,
    approved: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("propose_decision"),
    decisionId: Schema.String,
    answer: Schema.optional(Schema.String),
    yes: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("stop"),
  }),
  Schema.Struct({
    action: Schema.Literal("restore_audio"),
  })
);
export type VoicePostRequest = typeof VoicePostRequest.Type;

export const VoiceDtxReason = Schema.Literal("echo_guard", "silence");
export type VoiceDtxReason = typeof VoiceDtxReason.Type;

/** `/api/voice` session `audioTransport`: "direct" (local port, Engine C, client sent `voice-direct-v1`) = agy keeps
 * the Mac's own mic/speakers and the client uploads no audio; omitted = "tunnel". */
export const VoiceAudioTransport = Schema.Literal("direct", "tunnel");
export type VoiceAudioTransport = typeof VoiceAudioTransport.Type;

export const VoiceCommand = Schema.Union(
  Schema.Struct({ type: Schema.Literal("ping") }),
  // Counts as activity for the idle reset (ping does not); sent by clients that upload no audio ("direct").
  Schema.Struct({ type: Schema.Literal("keepalive") }),
  Schema.Struct({ type: Schema.Literal("resume") }),
  Schema.Struct({ type: Schema.Literal("barge_in") }),
  Schema.Struct({ type: Schema.Literal("end_turn") }),
  Schema.Struct({
    type: Schema.Literal("dtx_pause"),
    reason: VoiceDtxReason,
    sampleRate: Schema.optional(Schema.Number),
  }),
  Schema.Struct({ type: Schema.Literal("dtx_resume") }),
  Schema.Struct({
    type: Schema.Literal("dtx_state"),
    active: Schema.Boolean,
    reason: Schema.optional(VoiceDtxReason),
    sampleRate: Schema.optional(Schema.Number),
  }),
  Schema.Struct({ type: Schema.Literal("set_mode"), mode: VoiceMode }),
  Schema.Struct({ type: Schema.Literal("set_mute"), muted: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("set_speak_replies"), enabled: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("set_echo_guard"), enabled: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("playout_drained"),
    sessionId: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("set_target"),
    spaceKey: Schema.optional(Schema.NullOr(Schema.String)),
    paneId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("text"),
    text: Schema.String,
    action: Schema.optional(Schema.Literal("send", "engine")),
    spaceKey: Schema.optional(Schema.NullOr(Schema.String)),
    paneId: Schema.optional(Schema.NullOr(Schema.String)),
    requestId: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("propose_decision"),
    decisionId: Schema.String,
    answer: Schema.optional(Schema.String),
    yes: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("confirm_decision"),
    confirmId: Schema.String,
    approved: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("confirm_send"),
    confirmId: Schema.String,
    approved: Schema.Boolean,
  })
);
export type VoiceCommand = typeof VoiceCommand.Type;

export const VoiceServerEvent = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("ready"),
    sessionId: Schema.String,
    mode: VoiceMode,
    muted: Schema.Boolean,
    speakReplies: Schema.Boolean,
    targetSpaceKey: Schema.NullOr(Schema.String),
    targetLabel: Schema.String,
    targetPaneId: Schema.NullOr(Schema.String),
    engine: VoiceEngineStatus,
    idleResetS: Schema.Number,
    capabilities: Schema.optional(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("state"),
    state: VoiceStatus,
    detail: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("level"),
    level: Schema.Number,
    speech: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literal("barge_in_ack") }),
  Schema.Struct({
    type: Schema.Literal("transcript"),
    role: Schema.Literal("user", "assistant"),
    text: Schema.String,
    final: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("feed_reply"),
    spaceKey: Schema.String,
    label: Schema.String,
    localOnly: Schema.Boolean,
    spokenText: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("speak_fallback"),
    text: Schema.String,
    source: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("confirm_decision"),
    confirm: VoicePendingConfirm,
  }),
  Schema.Struct({
    type: Schema.Literal("confirm_send"),
    confirm: VoicePendingConfirm,
  }),
  Schema.Struct({
    type: Schema.Literal("decision_result"),
    ok: Schema.Boolean,
    cancelled: Schema.optional(Schema.Boolean),
    recorded: Schema.optional(Schema.Boolean),
    decisionId: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("action_result"),
    action: Schema.String,
    delivered: Schema.optional(Schema.Boolean),
    cancelled: Schema.optional(Schema.Boolean),
    label: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("target"),
    spaceKey: Schema.String,
    label: Schema.String,
    paneId: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("mode"), mode: VoiceMode }),
  Schema.Struct({ type: Schema.Literal("mute"), muted: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("speak_replies"), enabled: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("echo_guard"), enabled: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("pong") }),
  Schema.Struct({
    type: Schema.Literal("error"),
    code: Schema.String,
    message: Schema.String,
  })
);
export type VoiceServerEvent = typeof VoiceServerEvent.Type;

export const SpaceFeedResponse = Schema.Struct({
  ok: Schema.Boolean,
  spaceKey: Schema.String,
  feed: Schema.Array(FeedItem),
  totalCount: Schema.Number,
  hasMore: Schema.Boolean,
  updatedAt: Schema.optional(Schema.Number),
  locked: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
});
export type SpaceFeedResponse = typeof SpaceFeedResponse.Type;

export const FeedPatchTail = Schema.Struct({
  dropCount: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
  items: Schema.Array(FeedItem),
  windowCap: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.nonNegative())),
});
export type FeedPatchTail = typeof FeedPatchTail.Type;

/** Replaces `deleteCount` rows at `index` with `items`. Indexes refer to the feed before the delta. */
export const FeedSplice = Schema.Struct({
  index: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
  deleteCount: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
  items: Schema.Array(FeedItem),
});
export type FeedSplice = typeof FeedSplice.Type;

export const SpaceFeedDelta = Schema.Struct({
  spaceKey: Schema.String,
  space: Schema.optional(Space),
  workspaceId: Schema.optional(Schema.String),
  number: Schema.optional(Schema.Number),
  label: Schema.optional(Schema.String),
  isAthena: Schema.optional(Schema.Boolean),
  focused: Schema.optional(Schema.Boolean),
  status: Schema.optional(PaneStatus),
  summary: Schema.optional(Schema.String),
  checklist: Schema.optional(Schema.Array(ChecklistItem)),
  checklistSource: Schema.optional(ChecklistSource),
  ctxPct: Schema.optional(Schema.NullOr(Schema.Number)),
  activeOffload: Schema.optional(Schema.NullOr(Schema.String)),
  paneCount: Schema.optional(Schema.Number),
  tabCount: Schema.optional(Schema.Number),
  openDecisionCount: Schema.optional(Schema.Number),
  blockedCount: Schema.optional(Schema.Number),
  local: Schema.optional(Schema.Boolean),
  primaryPaneId: Schema.optional(Schema.NullOr(Schema.String)),
  panes: Schema.optional(Schema.Array(Pane)),
  artifacts: Schema.optional(Schema.Array(ArtifactPreview)),
  updatedAt: Schema.optional(Schema.Number),
  lastFinishedAt: Schema.optional(Schema.NullOr(Schema.String)),
  blockedSince: Schema.optional(Schema.NullOr(Schema.String)),
  lastLine: Schema.optional(Schema.NullOr(Schema.String)),
  gitBranch: Schema.optional(Schema.NullOr(Schema.String)),
  queuedPrompts: Schema.optional(Schema.Array(QueuedPromptItem)),
  feedTotalCount: Schema.optional(Schema.Number),
  feedTruncated: Schema.optional(Schema.Boolean),
  feedAppend: Schema.optional(Schema.Array(FeedItem)),
  feedWindowCap: Schema.optional(Schema.Number),
  feedPatchTail: Schema.optional(FeedPatchTail),
  /** Ascending and non-overlapping. */
  feedSplices: Schema.optional(Schema.Array(FeedSplice)),
  feedReplace: Schema.optional(Schema.Array(FeedItem)),
});
export type SpaceFeedDelta = typeof SpaceFeedDelta.Type;

export const SnapshotDeltaFields = {
  baseSeq: Schema.Number,
  seq: Schema.Number,
  generatedAt: Schema.Number,
  schemaVersion: Schema.optional(Schema.Literal("desk-v2-1")),
  port: Schema.optional(Schema.Number),
  portKind: Schema.optional(Schema.Literal("local", "remote")),
  herdrOnline: Schema.optional(Schema.Boolean),
  herdrError: Schema.optional(Schema.NullOr(Schema.String)),
  spaceOrder: Schema.optional(Schema.Array(Schema.String)),
  removedSpaceKeys: Schema.optional(Schema.Array(Schema.String)),
  updatedSpaces: Schema.optional(Schema.Array(SpaceFeedDelta)),
  decisions: Schema.optional(Schema.Array(DecisionCard)),
  permissions: Schema.optional(Schema.Array(PermissionPrompt)),
  rolloverCandidates: Schema.optional(Schema.Array(RolloverCandidate)),
  voice: Schema.optional(VoiceEngineStatus),
  telemetry: Schema.optional(FleetTelemetry),
  reviewQueue: Schema.optional(Schema.NullOr(ReviewQueueSummary)),
  agenda: Schema.optional(Schema.NullOr(AgendaSummary)),
  security: Schema.optional(SnapshotSecurityState),
};

export const SnapshotDelta = Schema.Struct(SnapshotDeltaFields);
export type SnapshotDelta = typeof SnapshotDelta.Type;

export const WsSnapshotDeltaMessage = Schema.Struct({
  type: Schema.Literal("snapshot_delta"),
  ...SnapshotDeltaFields,
});
export type WsSnapshotDeltaMessage = typeof WsSnapshotDeltaMessage.Type;

export const DeskWsClientMessage = Schema.Union(
  Schema.Struct({ type: Schema.Literal("ping") }),
  Schema.Struct({ type: Schema.Literal("refresh") }),
  Schema.Struct({ type: Schema.Literal("resync") }),
  Schema.Struct({ type: Schema.Literal("select_space"), spaceKey: Schema.String })
);
export type DeskWsClientMessage = typeof DeskWsClientMessage.Type;

export const DeskPushMessage = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    seq: Schema.optional(Schema.Number),
    snapshot: DeskSnapshot,
  }),
  WsSnapshotDeltaMessage,
  Schema.Struct({ type: Schema.Literal("pong"), at: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String })
);
export type DeskPushMessage = typeof DeskPushMessage.Type;

export const MAC_RELEASE_BUNDLE_ID = "dev.jn04.desk.mac" as const;
export const MAC_RELEASE_BUNDLE_ID_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+){2,}$/;
export const MAC_RELEASE_DOWNLOAD_PATH = "/api/releases/mac/download" as const;
export const MAX_MAC_RELEASE_BYTES = 250_000_000;

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const MIN_OS_RE = /^\d+\.\d+(?:\.\d+)?$/;
const MAC_ZIP_FILENAME_RE = /^[A-Za-z0-9._-]+\.zip$/;
const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export const MacReleaseArch = Schema.Literal("arm64", "x86_64");
export type MacReleaseArch = typeof MacReleaseArch.Type;

const MacReleaseCommonFields = {
  version: Schema.String.pipe(Schema.pattern(SEMVER_RE)),
  build: Schema.Number.pipe(Schema.int(), Schema.positive()),
  minOsVersion: Schema.String.pipe(Schema.pattern(MIN_OS_RE)),
  arch: Schema.NonEmptyArray(MacReleaseArch).pipe(
    Schema.filter((arr) => new Set(arr).size === arr.length, {
      message: () => "arch entries must be unique",
    })
  ),
  filename: Schema.String.pipe(
    Schema.pattern(MAC_ZIP_FILENAME_RE),
    Schema.filter((name) => !name.includes("..") && !name.startsWith("."), {
      message: () => "filename must be a bare .zip name without '..' or leading '.'",
    })
  ),
  sha256: Schema.String.pipe(Schema.pattern(SHA256_LOWER_HEX_RE)),
  sizeBytes: Schema.Number.pipe(
    Schema.int(),
    Schema.positive(),
    Schema.lessThanOrEqualTo(MAX_MAC_RELEASE_BYTES)
  ),
  publishedAt: Schema.String.pipe(
    Schema.filter((s) => ISO_TIMESTAMP_RE.test(s) && Number.isFinite(Date.parse(s)), {
      message: () => "publishedAt must be a valid ISO-8601 timestamp",
    })
  ),
  notes: Schema.optionalWith(Schema.String.pipe(Schema.maxLength(2000)), {
    default: () => "",
  }),
  signature: Schema.optional(
    Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9+/=_-]{40,256}$/))
  ),
  keyId: Schema.optional(
    Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9._-]{1,64}$/))
  ),
  signedAt: Schema.optional(
    Schema.String.pipe(
      Schema.filter((s) => ISO_TIMESTAMP_RE.test(s) && Number.isFinite(Date.parse(s)), {
        message: () => "signedAt must be a valid ISO-8601 timestamp",
      })
    )
  ),
};

export function createMacReleaseManifestSchema(expectedBundleId: string = MAC_RELEASE_BUNDLE_ID) {
  return Schema.Struct({
    ...MacReleaseCommonFields,
    bundleId: Schema.String.pipe(
      Schema.pattern(MAC_RELEASE_BUNDLE_ID_RE),
      Schema.filter((id) => id === expectedBundleId, {
        message: () => `bundleId must match expected bundle ID (${expectedBundleId})`,
      })
    ),
  });
}

export const MacReleaseManifest = createMacReleaseManifestSchema(MAC_RELEASE_BUNDLE_ID);
export type MacReleaseManifest = typeof MacReleaseManifest.Type;

export const MacReleaseDescriptor = Schema.Struct({
  ...MacReleaseCommonFields,
  bundleId: Schema.String.pipe(Schema.pattern(MAC_RELEASE_BUNDLE_ID_RE)),
  downloadPath: Schema.Literal(MAC_RELEASE_DOWNLOAD_PATH),
});
export type MacReleaseDescriptor = typeof MacReleaseDescriptor.Type;

export const MacReleaseResponse = Schema.Union(
  Schema.Struct({
    available: Schema.Literal(false),
    release: Schema.Null,
  }),
  Schema.Struct({
    available: Schema.Literal(true),
    release: MacReleaseDescriptor,
  })
);
export type MacReleaseResponse = typeof MacReleaseResponse.Type;

export function packAudioFrame(
  pcm16: Uint8Array,
  sampleRate = 16000,
  flags = 0
): Uint8Array {
  if (sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
    throw new RangeError(`sampleRate out of range: ${sampleRate}`);
  }
  if (pcm16.byteLength % 2 !== 0) {
    throw new RangeError("PCM16 buffer must have even byte length");
  }
  const out = new Uint8Array(4 + pcm16.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, AUDIO_MAGIC);
  view.setUint16(1, sampleRate, false);
  view.setUint8(3, flags & 0xff);
  out.set(pcm16, 4);
  return out;
}

export function unpackAudioFrame(
  buf: Uint8Array
): { sampleRate: number; flags: number; pcm16: Uint8Array } {
  if (buf.byteLength < 4) {
    throw new RangeError("audio frame too short");
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = view.getUint8(0);
  if (magic !== AUDIO_MAGIC) {
    throw new RangeError(`unexpected audio magic: ${magic}`);
  }
  const sampleRate = view.getUint16(1, false);
  if (sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
    throw new RangeError(`sampleRate out of range: ${sampleRate}`);
  }
  const flags = view.getUint8(3);
  const pcm16 = buf.subarray(4);
  if (pcm16.byteLength % 2 !== 0) {
    throw new RangeError("PCM16 payload must have even byte length");
  }
  return { sampleRate, flags, pcm16 };
}
