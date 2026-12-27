import { Schema } from "effect";

/**
 * Threaded decision cards (JND-145). Around an open ask-jake decision, Desk adds facts that the server
 * read itself, a short thread to steer the agent without answering, and one draft that all devices share.
 */

export const DECISION_MAX_STEER_CHARS = 2000;
export const DECISION_MAX_DRAFT_CHARS = 4000;

export const DecisionFactTone = Schema.Literal("good", "warn", "bad", "neutral");
export type DecisionFactTone = typeof DecisionFactTone.Type;

/** Read by the server from git or GitHub. Never taken from what an agent wrote. */
export const DecisionFact = Schema.Struct({
  /** Stable name, so an app can tell which fact changed since the last look. */
  key: Schema.Literal("branch", "worktree", "diff", "push", "pr", "ci"),
  label: Schema.String,
  value: Schema.String,
  tone: DecisionFactTone,
});
export type DecisionFact = typeof DecisionFact.Type;

export const DecisionMessage = Schema.Struct({
  id: Schema.String,
  from: Schema.Literal("person", "agent"),
  text: Schema.String,
  at: Schema.String,
  local: Schema.Boolean,
});
export type DecisionMessage = typeof DecisionMessage.Type;

export const DecisionDraft = Schema.Struct({
  text: Schema.String,
  /** Grows with every saved change of this draft, a cleared one included. */
  revision: Schema.Number,
  /** The app that wrote it, so that app can ignore its own echo. */
  clientId: Schema.String,
  /** Written while the decision was private. */
  local: Schema.Boolean,
});
export type DecisionDraft = typeof DecisionDraft.Type;

export const DecisionThread = Schema.Struct({
  decisionId: Schema.String,
  facts: Schema.Array(DecisionFact),
  /** When the facts were last read, or null when they have not been. */
  factsCheckedAt: Schema.NullOr(Schema.Number),
  messages: Schema.Array(DecisionMessage),
  awaitingReply: Schema.Boolean,
  draft: Schema.NullOr(DecisionDraft),
});
export type DecisionThread = typeof DecisionThread.Type;

/** `POST /api/decisions/:id/steer`: a message to the agent. The decision stays open. */
export const DecisionSteerRequest = Schema.Struct({
  text: Schema.String,
  requestId: Schema.String,
});

/** `POST /api/decisions/:id/draft`: saves the unsent text. Empty text clears it. */
export const DecisionDraftRequest = Schema.Struct({
  text: Schema.String,
  clientId: Schema.String,
});

export const DecisionThreadResponse = Schema.Struct({
  ok: Schema.Boolean,
  thread: Schema.optional(DecisionThread),
  /** The message may have arrived, but Desk could not confirm it. */
  uncertain: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
});
export type DecisionThreadResponse = typeof DecisionThreadResponse.Type;
