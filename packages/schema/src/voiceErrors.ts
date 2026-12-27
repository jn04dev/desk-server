import { Schema } from "effect";

/**
 * Stable machine-readable reason a Live Voice start or switch was refused (JND-128).
 * Clients (Desk 1.5.2+) branch on this for 1-tap recovery; older clients ignore it and show `error`.
 */
export const VoiceErrorCode = Schema.Literal(
  "unsupported_agent",
  "no_agy_pane",
  "router_agy_unsupported",
  "private_space",
  "stale_agy_binary",
  "mac_voice_active",
  "private_mac_voice_active",
  "desk_session_active",
  "pane_stopped",
  "pane_not_live",
  "voice_unavailable",
  "unknown_voice_name",
  "unknown_speaking_rate"
);
export type VoiceErrorCode = typeof VoiceErrorCode.Type;

/** The non-Gemini agent a refused target runs. */
export const VoiceFoundAgent = Schema.Literal("claude", "codex", "shell", "unknown");
export type VoiceFoundAgent = typeof VoiceFoundAgent.Type;

/**
 * `POST /api/voice` rejection body. `ok` and `error` are what Desk 1.4.x to 1.5.1 read; every other field is
 * additive and optional. `spaceLabel` is the Space the message names, and is never set for a private Space.
 */
export const VoiceSessionRejection = Schema.Struct({
  ok: Schema.Literal(false),
  error: Schema.String,
  errorCode: Schema.optional(VoiceErrorCode),
  foundAgent: Schema.optional(VoiceFoundAgent),
  spaceLabel: Schema.optional(Schema.String),
  busy: Schema.optional(Schema.Boolean),
  staleAgyBinary: Schema.optional(Schema.Boolean),
});
export type VoiceSessionRejection = typeof VoiceSessionRejection.Type;
