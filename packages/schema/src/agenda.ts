import { Schema } from "effect";

/**
 * Agenda v2 (JND-125): a source-agnostic, two-level hierarchy (Objectives -> Sub-Tasks) curated by one
 * Chief-of-Staff agent per user through `desk-agenda`, with human edits protected from agent overwrites.
 */

export const AGENDA_MAX_TITLE_CHARS = 200;
export const AGENDA_MAX_SUBTITLE_CHARS = 300;
export const AGENDA_MAX_DETAILS_BYTES = 16 * 1024;
export const AGENDA_MAX_LINKS = 12;
export const AGENDA_MAX_LINK_LABEL_CHARS = 120;
export const AGENDA_MAX_LINK_TARGET_CHARS = 2048;
export const AGENDA_MAX_SOURCE_REF_CHARS = 200;
export const AGENDA_MAX_CURATOR_CHARS = 40;
export const AGENDA_MAX_RECONCILE_ITEMS = 300;
export const AGENDA_MIN_RANK = -1_000_000;
export const AGENDA_MAX_RANK = 1_000_000;

export const AgendaLinkKind = Schema.Literal("file", "url", "linear", "space");
export type AgendaLinkKind = typeof AgendaLinkKind.Type;

export const AgendaLink = Schema.Struct({
  id: Schema.String,
  label: Schema.String.pipe(Schema.maxLength(AGENDA_MAX_LINK_LABEL_CHARS)),
  kind: AgendaLinkKind,
  target: Schema.String.pipe(Schema.maxLength(AGENDA_MAX_LINK_TARGET_CHARS)),
});
export type AgendaLink = typeof AgendaLink.Type;

export const AgendaItemKind = Schema.Literal("objective", "subtask");
export type AgendaItemKind = typeof AgendaItemKind.Type;

export const AgendaItemStatus = Schema.Literal("open", "in_progress", "waiting", "done", "snoozed");
export type AgendaItemStatus = typeof AgendaItemStatus.Type;

export const AgendaHorizon = Schema.Literal("today", "this_week", "later");
export type AgendaHorizon = typeof AgendaHorizon.Type;

export const AgendaPriority = Schema.Literal("high", "normal");
export type AgendaPriority = typeof AgendaPriority.Type;

export const AgendaOwner = Schema.Literal("user", "agent");
export type AgendaOwner = typeof AgendaOwner.Type;

/** Who is making a mutation. Human edits (`user`) stamp `userEditedAt`; agent edits never overwrite them. */
export const AgendaActor = Schema.Literal("user", "agent");
export type AgendaActor = typeof AgendaActor.Type;

const AgendaRank = Schema.Int.pipe(Schema.between(AGENDA_MIN_RANK, AGENDA_MAX_RANK));

export const AgendaItem = Schema.Struct({
  id: Schema.String,
  parentId: Schema.NullOr(Schema.String),
  kind: AgendaItemKind,
  title: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(AGENDA_MAX_TITLE_CHARS)),
  subtitle: Schema.NullOr(Schema.String.pipe(Schema.maxLength(AGENDA_MAX_SUBTITLE_CHARS))),
  /** Full body on `GET /api/agenda` and `GET /api/agenda/items/:id`; always null inside `DeskSnapshot.agenda`. */
  detailsMarkdown: Schema.NullOr(Schema.String.pipe(Schema.maxLength(AGENDA_MAX_DETAILS_BYTES))),
  /** True when the item has a details body (lets the compact snapshot show a disclosure affordance). */
  hasDetails: Schema.optional(Schema.Boolean),
  status: AgendaItemStatus,
  horizon: AgendaHorizon,
  priority: AgendaPriority,
  rank: AgendaRank,
  owner: AgendaOwner,
  curator: Schema.NullOr(Schema.String),
  spaceId: Schema.NullOr(Schema.String),
  spaceLabel: Schema.NullOr(Schema.String),
  links: Schema.Array(AgendaLink).pipe(Schema.maxItems(AGENDA_MAX_LINKS)),
  sourceRef: Schema.NullOr(Schema.String),
  userEditedAt: Schema.NullOr(Schema.String),
  dismissedAt: Schema.NullOr(Schema.String),
  local: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type AgendaItem = typeof AgendaItem.Type;

export const AgendaSummary = Schema.Struct({
  version: Schema.Literal(2),
  openObjectiveCount: Schema.Number,
  openSubtaskCount: Schema.Number,
  items: Schema.Array(AgendaItem),
  /** True when the snapshot projection dropped lowest-ranked objectives to stay inside its byte budget. */
  truncated: Schema.optional(Schema.Boolean),
});
export type AgendaSummary = typeof AgendaSummary.Type;

export const AgendaLinkInput = Schema.Struct({
  id: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  kind: AgendaLinkKind,
  target: Schema.String,
});
export type AgendaLinkInput = typeof AgendaLinkInput.Type;

const AgendaEditableFields = {
  title: Schema.optional(Schema.String),
  subtitle: Schema.optional(Schema.NullOr(Schema.String)),
  detailsMarkdown: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(AgendaItemStatus),
  horizon: Schema.optional(AgendaHorizon),
  priority: Schema.optional(AgendaPriority),
  rank: Schema.optional(AgendaRank),
  /** Space key, workspace id, or label; resolved against live Spaces and stored as the workspace id. */
  space: Schema.optional(Schema.NullOr(Schema.String)),
  curator: Schema.optional(Schema.NullOr(Schema.String)),
  links: Schema.optional(Schema.Array(AgendaLinkInput)),
  /** Explicitly mark the item private to this Mac (hidden from locked remote callers). */
  local: Schema.optional(Schema.Boolean),
};

const AgendaCallerFields = {
  actor: Schema.optional(AgendaActor),
  /** Agent-only escape hatch: overwrite protected fields on a user-edited item. Never resurrects a tombstone. */
  force: Schema.optional(Schema.Boolean),
};

/** `POST /api/agenda/items`: create, or idempotently upsert by `id` or `sourceRef`. */
export const AgendaUpsertRequest = Schema.Struct({
  id: Schema.optional(Schema.String),
  sourceRef: Schema.optional(Schema.NullOr(Schema.String)),
  /** Parent objective id or sourceRef (null or absent for a top-level objective). */
  parent: Schema.optional(Schema.NullOr(Schema.String)),
  ...AgendaEditableFields,
  ...AgendaCallerFields,
});
export type AgendaUpsertRequest = typeof AgendaUpsertRequest.Type;

/** `PATCH /api/agenda/items/:ref` (ref = id or sourceRef). */
export const AgendaPatchRequest = Schema.Struct({
  parent: Schema.optional(Schema.NullOr(Schema.String)),
  /** `true` dismisses (tombstones); `false` restores a dismissed item (human callers only). */
  dismissed: Schema.optional(Schema.Boolean),
  ...AgendaEditableFields,
  ...AgendaCallerFields,
});
export type AgendaPatchRequest = typeof AgendaPatchRequest.Type;

export const AgendaReconcileItem = Schema.Struct({
  sourceRef: Schema.String,
  /** sourceRef of the parent objective, in this payload or already stored. */
  parentSourceRef: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.String,
  subtitle: AgendaEditableFields.subtitle,
  detailsMarkdown: AgendaEditableFields.detailsMarkdown,
  status: AgendaEditableFields.status,
  horizon: AgendaEditableFields.horizon,
  priority: AgendaEditableFields.priority,
  rank: AgendaEditableFields.rank,
  space: AgendaEditableFields.space,
  links: AgendaEditableFields.links,
  local: AgendaEditableFields.local,
});
export type AgendaReconcileItem = typeof AgendaReconcileItem.Type;

/** `POST /api/agenda/reconcile`: batch Chief-of-Staff sync (always `actor: "agent"`, local port only). */
export const AgendaReconcileRequest = Schema.Struct({
  curator: Schema.String,
  items: Schema.Array(AgendaReconcileItem),
  pruneMissingAgentItems: Schema.optional(Schema.Boolean),
  force: Schema.optional(Schema.Boolean),
});
export type AgendaReconcileRequest = typeof AgendaReconcileRequest.Type;

export const AgendaMutationResponse = Schema.Struct({
  ok: Schema.Boolean,
  item: Schema.optional(AgendaItem),
  created: Schema.optional(Schema.Boolean),
  changed: Schema.optional(Schema.Boolean),
  skippedByUserOverride: Schema.optional(Schema.Boolean),
  skippedTombstoned: Schema.optional(Schema.Boolean),
  protectedFields: Schema.optional(Schema.Array(Schema.String)),
  removedIds: Schema.optional(Schema.Array(Schema.String)),
  agenda: Schema.optional(AgendaSummary),
  locked: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
});
export type AgendaMutationResponse = typeof AgendaMutationResponse.Type;

export const AgendaReconcileResponse = Schema.Struct({
  ok: Schema.Boolean,
  created: Schema.Number,
  updated: Schema.Number,
  unchanged: Schema.Number,
  skippedUserEdited: Schema.Number,
  skippedTombstoned: Schema.Number,
  /** Items skipped because a human reshaped the hierarchy (e.g. the parent is now a sub-task) or the agenda is full. */
  skippedConflicts: Schema.optional(Schema.Number),
  pruned: Schema.Number,
  agenda: Schema.optional(AgendaSummary),
  error: Schema.optional(Schema.String),
});
export type AgendaReconcileResponse = typeof AgendaReconcileResponse.Type;
