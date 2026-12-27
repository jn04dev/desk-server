import { Schema } from "effect";

/**
 * The Gemini Live prebuilt voices Desk offers. Gemini closes the call with WebSocket code 1007 when it is
 * given a voice it does not have (`Fola`, the Mac's native voice, for example), so a name outside this list
 * is refused before a call starts.
 */
export const GEMINI_LIVE_VOICES = ["Aoede", "Zephyr", "Puck", "Kore", "Fenrir", "Leda", "Orus", "Charon"] as const;

export const GeminiLiveVoice = Schema.Literal(...GEMINI_LIVE_VOICES);
export type GeminiLiveVoice = typeof GeminiLiveVoice.Type;

export const DEFAULT_GEMINI_LIVE_VOICE: GeminiLiveVoice = "Aoede";

/** The listed voice `raw` names, ignoring case and outer spaces, or null. */
export function parseGeminiLiveVoice(raw: unknown): GeminiLiveVoice | null {
  if (typeof raw !== "string") return null;
  const wanted = raw.trim().toLowerCase();
  return GEMINI_LIVE_VOICES.find((v) => v.toLowerCase() === wanted) ?? null;
}
