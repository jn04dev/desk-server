import { Schema } from "effect";

/**
 * Deferred Approvals Queue (JND-167): gated commands that waited too long for an answer (or that a Space
 * queued ahead of time), kept until a person approves or dismisses them. Nothing here runs on its own.
 */

export const APPROVALS_MAX_COMMAND_CHARS = 4096;
export const APPROVALS_MAX_BATCH_IDS = 50;

export const DeferredApprovalStatus = Schema.Literal(
  "pending",
  "running",
  "succeeded",
  "failed",
  "stale",
  "dismissed"
);
export type DeferredApprovalStatus = typeof DeferredApprovalStatus.Type;

export const DeferredApprovalCategory = Schema.Literal(
  "cleanup",
  "git",
  "install",
  "local",
  "production",
  "other"
);
export type DeferredApprovalCategory = typeof DeferredApprovalCategory.Type;

export const DeferredApproval = Schema.Struct({
  /** `DA-001`, never reused. */
  id: Schema.String,
  status: DeferredApprovalStatus,
  category: DeferredApprovalCategory,
  /** False for live production work and for anything Desk cannot fully read. Enforced by the server. */
  bulkEligible: Schema.Boolean,
  /** `timeout`: a live prompt nobody answered. `planned`: queued ahead of time by a Space. */
  source: Schema.Literal("timeout", "planned"),
  /** One short line, for example `rm prototype/node_modules`. */
  title: Schema.String,
  /** What the command does, written by Desk from the command itself. */
  plainSummary: Schema.String,
  /** Why it was held: the guard's reason, or the reason the Space gave. */
  reason: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  gitHeadSha: Schema.NullOr(Schema.String),
  gitBranch: Schema.NullOr(Schema.String),
  /** Set when the repository moved on since the command was queued. */
  driftWarning: Schema.NullOr(Schema.String),
  /** False when the exact command is not stored (it held a secret, or was too long to keep whole). */
  replayable: Schema.Boolean,
  /** Approved, and waiting for another command in the same folder to finish. */
  queuedForRun: Schema.Boolean,
  confirmTag: Schema.NullOr(Schema.String),
  spaceId: Schema.String,
  spaceKey: Schema.String,
  spaceLabel: Schema.String,
  paneId: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  finishedAt: Schema.NullOr(Schema.Number),
  exitCode: Schema.NullOr(Schema.Number),
  /** Credential-free tail of the command's output. */
  outputExcerpt: Schema.NullOr(Schema.String),
  /** Why the item is stale, failed or not runnable, in plain words. */
  note: Schema.NullOr(Schema.String),
  local: Schema.Boolean,
});
export type DeferredApproval = typeof DeferredApproval.Type;

export const ApprovalsSummary = Schema.Struct({
  version: Schema.Literal(1),
  /** Items that still need a person: pending and stale. */
  openCount: Schema.Number,
  items: Schema.Array(DeferredApproval),
  /** True when older items were left out to keep the snapshot small. */
  truncated: Schema.optional(Schema.Boolean),
});
export type ApprovalsSummary = typeof ApprovalsSummary.Type;

/** `POST /api/approvals/defer` (local port only): queue a gated command without waiting on a prompt. */
export const DeferApprovalRequest = Schema.Struct({
  command: Schema.String,
  cwd: Schema.String,
  reason: Schema.optional(Schema.String),
  paneId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type DeferApprovalRequest = typeof DeferApprovalRequest.Type;

/**
 * `POST /api/approvals/:id/approve`. `allowStale` works only on an item already marked stale, and only with the
 * `updatedAt` of the item that the person looked at, so nobody approves a state that only another device showed.
 */
export const ApproveDeferredRequest = Schema.Struct({
  allowStale: Schema.optional(Schema.Boolean),
  reviewedAt: Schema.optional(Schema.Number),
});
export type ApproveDeferredRequest = typeof ApproveDeferredRequest.Type;

/** `POST /api/approvals/batch`: all or nothing. One item that is not bulk eligible refuses the whole call. */
export const ApproveBatchRequest = Schema.Struct({
  ids: Schema.Array(Schema.String).pipe(Schema.minItems(1), Schema.maxItems(APPROVALS_MAX_BATCH_IDS)),
});
export type ApproveBatchRequest = typeof ApproveBatchRequest.Type;

export const ApprovalMutationResponse = Schema.Struct({
  ok: Schema.Boolean,
  item: Schema.optional(DeferredApproval),
  /** Batch only: the ids that were accepted, in the order they run. */
  accepted: Schema.optional(Schema.Array(Schema.String)),
  /** Batch only: the ids that made the server refuse the whole call. */
  rejected: Schema.optional(Schema.Array(Schema.String)),
  reason: Schema.optional(Schema.String),
  locked: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
});
export type ApprovalMutationResponse = typeof ApprovalMutationResponse.Type;
