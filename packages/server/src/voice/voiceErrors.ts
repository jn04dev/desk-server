import type { VoiceErrorCode, VoiceFoundAgent } from "@desk-v2/schema";
import { sanitizeForDisplay } from "../privacy.js";

/**
 * Every Live Voice refusal a person can see, in one place (JND-128): plain-English copy that says what happened and
 * what to do next, plus additive metadata (`errorCode`, `foundAgent`, `spaceLabel`) for 1-tap recovery in Desk 1.5.2+.
 * `ok: false` + `error` stay the contract older Desk clients read.
 *
 * Privacy: callers pass `null` as the label whenever the Space is private (`local: true`), so neither `error` nor
 * `spaceLabel` ever names it.
 */
export interface VoiceRejection {
  readonly ok: false;
  readonly error: string;
  readonly errorCode: VoiceErrorCode;
  readonly foundAgent?: VoiceFoundAgent;
  readonly spaceLabel?: string;
  readonly busy?: true;
  readonly staleAgyBinary?: true;
}

export const ROUTER_AGY_VOICE_ERROR =
  "This Gemini Space uses the shared API router, which doesn't support Live Voice. Switch to a direct Gemini Space, like ATHENA or Command, to use Live Voice.";

export const AUDIO_BRIDGE_TIMEOUT_ERROR =
  "Your Mac's audio bridge took too long to connect. Please wait a second and try starting Live Voice again.";

export const AUDIO_BRIDGE_START_ERROR =
  "Your Mac's audio bridge stopped while Live Voice was starting. Please wait a second and try again.";

export const AUDIO_BRIDGE_CRASHED_ERROR =
  "Your Mac's audio bridge stopped unexpectedly, so Live Voice ended and your Mac's sound is back to normal. Start Live Voice again to reconnect.";

export const AUDIO_ROUTE_BUSY_ERROR =
  "Your Mac's audio is already in use by another Live Voice call. Hang up that call first, then try again.";

const SWITCH_TO_GEMINI = "switch to a Gemini (Antigravity) Space to use Live Voice.";
const SESSION_GONE =
  "That session is no longer running. Switch to an active Gemini (Antigravity) Space to start Live Voice.";
const TAKE_OVER_HINT = "Hang up there first, or tap Take Over to move the call here.";

/** How each agent is named in "Live Voice isn't available in ___ sessions". */
const SESSION_NAME: Readonly<Record<VoiceFoundAgent, string>> = {
  claude: "Claude",
  codex: "Codex",
  shell: "terminal",
  unknown: "non-Gemini",
};

/** How each agent is named in "because it runs ___, not Gemini". `unknown` has no honest wording, so it is absent. */
const RUNS_NAME: Readonly<Partial<Record<VoiceFoundAgent, string>>> = {
  claude: "Claude",
  codex: "Codex",
  shell: "a terminal",
};

function cleanLabel(label: string | null | undefined): string | null {
  if (typeof label !== "string") return null;
  const clean = sanitizeForDisplay(label).replace(/\s+/g, " ").trim();
  return clean || null;
}

function reject(
  errorCode: VoiceErrorCode,
  error: string,
  extra: { label?: string | null; foundAgent?: VoiceFoundAgent; busy?: true; staleAgyBinary?: true } = {}
): VoiceRejection {
  const spaceLabel = cleanLabel(extra.label);
  return {
    ok: false,
    ...(extra.busy ? { busy: true as const } : {}),
    ...(extra.staleAgyBinary ? { staleAgyBinary: true as const } : {}),
    error,
    errorCode,
    ...(extra.foundAgent ? { foundAgent: extra.foundAgent } : {}),
    ...(spaceLabel ? { spaceLabel } : {}),
  };
}

export function asFoundAgent(agent: string): VoiceFoundAgent {
  return agent === "claude" || agent === "codex" || agent === "shell" ? agent : "unknown";
}

export function formatStaleAgyVoiceError(spaceLabel: string | null | undefined): string {
  const label = cleanLabel(spaceLabel) ?? "This Space";
  return `${label} is running an older Gemini session after an update. Restart that Space (or roll it over) to use Live Voice.`;
}

export const voiceRejection = {
  /** A non-Gemini pane was targeted directly. */
  unsupportedAgent(agent: VoiceFoundAgent, label: string | null): VoiceRejection {
    const name = SESSION_NAME[agent];
    const where = cleanLabel(label);
    const error = where
      ? `Live Voice isn't available in ${name} sessions. You're in ${where} (${name}), so ${SWITCH_TO_GEMINI}`
      : `Live Voice isn't available in ${name} sessions. Switch to a Gemini (Antigravity) Space to use Live Voice.`;
    return reject("unsupported_agent", error, { label: where, foundAgent: agent });
  },
  /** A Space whose live sessions all run one non-Gemini agent was targeted. */
  spaceRunsOtherAgent(agent: VoiceFoundAgent, label: string | null): VoiceRejection {
    const runs = RUNS_NAME[agent];
    const where = cleanLabel(label);
    if (!where) return voiceRejection.unsupportedAgent(agent, null);
    if (!runs) return { ...voiceRejection.noAgyPane(where), foundAgent: agent };
    return reject(
      "unsupported_agent",
      `Live Voice isn't available in ${where} because it runs ${runs}, not Gemini (Antigravity). Switch to a Gemini Space to start Live Voice.`,
      { label: where, foundAgent: agent }
    );
  },
  /** A Space (or the whole Desk, when `label` is null) has no live Gemini session. */
  noAgyPane(label: string | null): VoiceRejection {
    const where = cleanLabel(label);
    return reject(
      "no_agy_pane",
      where
        ? `${where} doesn't have an active Gemini (Antigravity) session. Switch to a Gemini Space to start Live Voice.`
        : "No Gemini (Antigravity) Space is open right now. Open or switch to a Gemini Space to start Live Voice.",
      { label: where }
    );
  },
  routerAgy(label: string | null): VoiceRejection {
    return reject("router_agy_unsupported", ROUTER_AGY_VOICE_ERROR, { label });
  },
  privateSpace(): VoiceRejection {
    return reject(
      "private_space",
      "Live Voice is turned off in private local Spaces to keep sensitive files on your Mac. Switch to a regular Gemini Space to start Live Voice."
    );
  },
  /** A private Space is never named, in the copy or in `spaceLabel`. */
  staleAgy(label: string | null, isPrivate: boolean): VoiceRejection {
    const visible = isPrivate ? null : label;
    return reject("stale_agy_binary", formatStaleAgyVoiceError(visible), { label: visible, staleAgyBinary: true });
  },
  macVoiceActive(label: string): VoiceRejection {
    const where = cleanLabel(label);
    return reject("mac_voice_active", `Live Voice is already running on your Mac in ${where ?? "another Space"}. ${TAKE_OVER_HINT}`, {
      label: where,
      busy: true,
    });
  },
  privateMacVoiceActive(): VoiceRejection {
    return reject(
      "private_mac_voice_active",
      "Live Voice is already running on your Mac in a private Space. Hang up on your Mac first, then try again."
    );
  },
  deskSessionActive(): VoiceRejection {
    return reject("desk_session_active", `Live Voice is already running on another device. ${TAKE_OVER_HINT}`, { busy: true });
  },
  paneStopped(): VoiceRejection {
    return reject("pane_stopped", SESSION_GONE);
  },
  paneNotLive(): VoiceRejection {
    return reject("pane_not_live", SESSION_GONE);
  },
  voiceUnavailable(): VoiceRejection {
    return reject(
      "voice_unavailable",
      "Live Voice isn't available right now because voice is turned off or Desk is restarting. Please try again in a moment."
    );
  },
  /** The name the client sent is not repeated: it is not on the list, so it could be anything. */
  unknownVoiceName(): VoiceRejection {
    return reject("unknown_voice_name", "That voice isn't available. Pick another voice in Settings, then try again.");
  },
  unknownSpeakingRate(): VoiceRejection {
    return reject("unknown_speaking_rate", "That speaking speed isn't available. Pick another one in Settings, then try again.");
  },
} as const;
