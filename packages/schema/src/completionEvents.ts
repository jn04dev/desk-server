import { Schema } from "effect";
import { AgentKind } from "./models.js";

/**
 * A client that lists this gets `agent_completion` on its voice socket. An older Desk app shows an event it does
 * not know as an error in the call, so it is never sent unasked.
 */
export const VOICE_COMPLETIONS_CAPABILITY = "voice-completions-v1" as const;

/**
 * An agent went from working to idle. Sent on the voice socket and by `GET /api/events/completions`. Only ever
 * about a public Space and a public pane.
 */
export const AgentCompletionEvent = Schema.Struct({
  type: Schema.Literal("agent_completion"),
  id: Schema.String,
  spaceKey: Schema.String,
  label: Schema.String,
  paneId: Schema.String,
  agent: AgentKind,
  finishedAt: Schema.String,
  durationMs: Schema.Number,
  /** The start of the agent's newest reply in this turn, or null when it left none that may be shared. */
  snippet: Schema.NullOr(Schema.String),
});
export type AgentCompletionEvent = typeof AgentCompletionEvent.Type;
