import { Schema } from "effect";

/** Who owns the Herdr that Desk talks to: the user's own ("external") or the one inside Desk.app ("embedded"). */
export const BackendMode = Schema.Literal("external", "embedded");
export type BackendMode = typeof BackendMode.Type;

/** Part of `GET /api/health`, so a client can tell which server answered on the port. */
export const ServerIdentity = Schema.Struct({
  /** New at every start of the server. */
  instanceId: Schema.String,
  version: Schema.String,
  backendMode: BackendMode,
});
export type ServerIdentity = typeof ServerIdentity.Type;

/** The agents Desk can start in a new Space. */
export const AgentCli = Schema.Literal("agy", "claude", "codex");
export type AgentCli = typeof AgentCli.Type;

export const AgentChoice = Schema.Struct({
  agent: AgentCli,
  label: Schema.String,
  /** What a new Space gets when it names no model. Null leaves the choice to the agent's own settings. */
  defaultModel: Schema.NullOr(Schema.String),
});
export type AgentChoice = typeof AgentChoice.Type;

/** `GET /api/spaces/agents`: the agents installed on the host, the default first. */
export const AgentChoicesResponse = Schema.Struct({
  ok: Schema.Boolean,
  agents: Schema.Array(AgentChoice),
  defaultAgent: Schema.NullOr(AgentCli),
});
export type AgentChoicesResponse = typeof AgentChoicesResponse.Type;

/** `POST /api/system/stop-all-agents`, behind "Quit and Stop All Agents" in the Mac app. */
export const StopAllAgentsRequest = Schema.Struct({
  confirmed: Schema.Literal(true),
  requestId: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(128)),
});
export type StopAllAgentsRequest = typeof StopAllAgentsRequest.Type;

/** A remote caller without an unlock does not reach private Spaces: agents there keep running, and no count shows them. */
export const StopAllAgentsResponse = Schema.Struct({
  /** False when nothing could be tried, or when an agent is still running. */
  ok: Schema.Boolean,
  /** Agents that are gone now. */
  stopped: Schema.Number,
  /** Of those, how many did not exit by themselves, so Desk closed their pane. */
  forced: Schema.Number,
  /** Agents left running on purpose, in the Space of Desk Server. */
  protected: Schema.Number,
  /** Panes without an agent. Desk leaves them alone. */
  skipped: Schema.Number,
  errors: Schema.Array(Schema.Struct({ paneId: Schema.String, error: Schema.String })),
  error: Schema.optional(Schema.String),
});
export type StopAllAgentsResponse = typeof StopAllAgentsResponse.Type;
