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

/**
 * How fast Gemini Live talks. Gemini has no speed setting, and an unknown field in its setup closes the call
 * with code 1007, so a preset is a sentence in the system instruction and never a setup field.
 */
export const GEMINI_SPEAKING_RATES = ["relaxed", "normal", "brisk", "fast"] as const;

export const GeminiSpeakingRate = Schema.Literal(...GEMINI_SPEAKING_RATES);
export type GeminiSpeakingRate = typeof GeminiSpeakingRate.Type;

export const DEFAULT_GEMINI_SPEAKING_RATE: GeminiSpeakingRate = "normal";

/** The preset `raw` names, ignoring case and outer spaces, or null. */
export function parseGeminiSpeakingRate(raw: unknown): GeminiSpeakingRate | null {
  if (typeof raw !== "string") return null;
  const wanted = raw.trim().toLowerCase();
  return GEMINI_SPEAKING_RATES.find((r) => r === wanted) ?? null;
}
