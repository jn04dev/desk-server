import { Schema } from "effect";
import { AgentCli } from "./system.js";

export const TERMINAL_MIN_COLS = 20;
export const TERMINAL_MAX_COLS = 500;
export const TERMINAL_MIN_ROWS = 5;
export const TERMINAL_MAX_ROWS = 200;

const cols = Schema.Int.pipe(Schema.between(TERMINAL_MIN_COLS, TERMINAL_MAX_COLS));
const rows = Schema.Int.pipe(Schema.between(TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS));

/**
 * What a client may send on `/api/terminal/:paneId/ws` about the size of the real terminal. A client that sends none
 * of these only watches, and never changes the size.
 */
export const TerminalControlMessage = Schema.Union(
  /** Asks to set the size. Without `takeover` a client waits for its turn while another one has control. */
  Schema.Struct({ type: Schema.Literal("control"), cols, rows, takeover: Schema.optional(Schema.Boolean) }),
  Schema.Struct({ type: Schema.Literal("resize"), cols, rows }),
  Schema.Struct({ type: Schema.Literal("release_control") })
);
export type TerminalControlMessage = typeof TerminalControlMessage.Type;

/** Sent to a client that asked for control, at every change. */
export const TerminalControlStateMessage = Schema.Struct({
  type: Schema.Literal("control_state"),
  paneId: Schema.String,
  /** "waiting" gets control when the controller leaves. */
  role: Schema.Literal("controller", "waiting", "observer"),
  /** Goes up whenever control changes hands, so a client can tell an old message from a new one. */
  generation: Schema.Number,
  /** The size the controller asked for; null when nobody has control. */
  cols: Schema.NullOr(Schema.Number),
  rows: Schema.NullOr(Schema.Number),
  /** False while Desk reads the screen by polling. The size then takes effect once the stream is up. */
  streaming: Schema.Boolean,
  reason: Schema.optional(Schema.Literal("taken_over", "held_elsewhere", "not_controller", "not_allowed", "invalid")),
});
export type TerminalControlStateMessage = typeof TerminalControlStateMessage.Type;

export const EmbeddedHerdrState = Schema.Literal(
  "starting",
  "running",
  /** Herdr ended; Desk starts it again after a delay. */
  "backing_off",
  /** The process is alive and does not answer. Desk does not touch it. */
  "unresponsive",
  /** Desk gave up starting it, until the next wake or restart of Desk Server. */
  "failed"
);
export type EmbeddedHerdrState = typeof EmbeddedHerdrState.Type;

/** `embeddedHerdr` in `GET /api/health`, only in embedded mode. */
export const EmbeddedHerdrStatus = Schema.Struct({
  state: EmbeddedHerdrState,
  /** Version of the running Herdr. */
  version: Schema.NullOr(Schema.String),
  /** Version Desk would start now. */
  bundledVersion: Schema.NullOr(Schema.String),
  /** The two differ. Agents keep running on the old one until the user restarts it. */
  restartNeeded: Schema.Boolean,
  /** How often this server started it again after it ended. */
  restarts: Schema.Number,
  /** This server found it running instead of starting it. */
  adopted: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
export type EmbeddedHerdrStatus = typeof EmbeddedHerdrStatus.Type;

/** `POST /api/system/refresh`, for example when the Mac wakes. */
export const SystemRefreshResponse = Schema.Struct({
  ok: Schema.Boolean,
  herdrOnline: Schema.Boolean,
  /** When the fleet was read, in ms since 1970. */
  refreshedAt: Schema.Number,
});
export type SystemRefreshResponse = typeof SystemRefreshResponse.Type;

/** `GET` and `PATCH /api/settings/backend`. */
export const BackendSettings = Schema.Struct({
  /** Embedded Herdr may fetch new rules for telling what an agent is doing. */
  detectionRuleUpdates: Schema.Boolean,
});
export type BackendSettings = typeof BackendSettings.Type;

export const HookAgent = AgentCli.pipe(Schema.pickLiteral("claude", "codex"));
export type HookAgent = typeof HookAgent.Type;

export const HookFileChange = Schema.Struct({
  /** Absolute path of the file that changes. A link is followed. */
  path: Schema.String,
  change: Schema.Literal("create", "modify", "unchanged"),
  added: Schema.Number,
  removed: Schema.Number,
  /** The changed lines, `+ ` or `- ` first, with credentials removed. */
  diff: Schema.Array(Schema.String),
  truncated: Schema.Boolean,
});
export type HookFileChange = typeof HookFileChange.Type;

/** `GET /api/system/agent-hooks/:agent`. Changes nothing. */
export const HookPreview = Schema.Struct({
  ok: Schema.Boolean,
  agent: HookAgent,
  /** Nothing would change. */
  installed: Schema.Boolean,
  files: Schema.Array(HookFileChange),
  /** Names exactly this change. An install has to send it back. */
  previewId: Schema.String,
});
export type HookPreview = typeof HookPreview.Type;

/** `POST /api/system/agent-hooks/:agent/install`. */
export const HookInstallRequest = Schema.Struct({
  consent: Schema.Literal(true),
  previewId: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(128)),
});
export type HookInstallRequest = typeof HookInstallRequest.Type;
