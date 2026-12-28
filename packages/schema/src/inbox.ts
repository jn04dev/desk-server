import { Schema } from "effect";

/**
 * Space inbox (JND-145): which Spaces are pinned, which ones a person settled, and the calendar history
 * that settling writes. Settling only moves a Space out of the inbox. Its agent and terminal keep running,
 * and new activity brings it back. Closing a Space is a separate action (`POST /api/spaces/:key/close`).
 */

export const CALENDAR_MAX_ENTRIES = 1000;

/** What the person said when they settled the Space. The apps colour it green, yellow or red. */
export const SpaceOutcome = Schema.Literal("finished", "paused", "dropped");
export type SpaceOutcome = typeof SpaceOutcome.Type;

export const SettledSpace = Schema.Struct({
  workspaceId: Schema.String,
  spaceKey: Schema.String,
  outcome: SpaceOutcome,
  settledAt: Schema.String,
  /** The calendar entry this settle wrote. */
  entryId: Schema.String,
});
export type SettledSpace = typeof SettledSpace.Type;

export const SpaceInboxSummary = Schema.Struct({
  version: Schema.Literal(1),
  pinnedWorkspaceIds: Schema.Array(Schema.String),
  settled: Schema.Array(SettledSpace),
  /** Grows with every calendar change, so an open calendar knows when to load again. */
  calendarRevision: Schema.Number,
});
export type SpaceInboxSummary = typeof SpaceInboxSummary.Type;

/** One stretch of work on a Space, from when it became active until it was settled. */
export const CalendarEntry = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  spaceKey: Schema.String,
  label: Schema.String,
  outcome: SpaceOutcome,
  startAt: Schema.String,
  endAt: Schema.String,
  /** The open agenda objective of this Space when it was settled. */
  agendaItemId: Schema.NullOr(Schema.String),
  local: Schema.Boolean,
  updatedAt: Schema.String,
});
export type CalendarEntry = typeof CalendarEntry.Type;

/** `POST /api/spaces/:spaceKey/settle`. */
export const SettleSpaceRequest = Schema.Struct({ outcome: SpaceOutcome });
/** `POST /api/spaces/:spaceKey/pin`. */
export const PinSpaceRequest = Schema.Struct({ pinned: Schema.Boolean });
/** `PATCH /api/calendar/:id`. */
export const CalendarPatchRequest = Schema.Struct({ outcome: SpaceOutcome });

export const SpaceInboxResponse = Schema.Struct({
  ok: Schema.Boolean,
  inbox: Schema.optional(SpaceInboxSummary),
  entry: Schema.optional(CalendarEntry),
  error: Schema.optional(Schema.String),
});
export type SpaceInboxResponse = typeof SpaceInboxResponse.Type;

/** `GET /api/calendar?from=<ISO>&to=<ISO>`: every entry that touches the range, oldest start first. */
export const CalendarResponse = Schema.Struct({
  ok: Schema.Boolean,
  revision: Schema.Number,
  entries: Schema.Array(CalendarEntry),
  truncated: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
});
export type CalendarResponse = typeof CalendarResponse.Type;
