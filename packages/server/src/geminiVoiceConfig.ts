import {
  DEFAULT_GEMINI_LIVE_VOICE,
  DEFAULT_GEMINI_SPEAKING_RATE,
  GEMINI_LIVE_VOICES,
  GEMINI_SPEAKING_RATES,
  parseGeminiLiveVoice,
  parseGeminiSpeakingRate,
  type GeminiLiveVoice,
  type GeminiSpeakingRate,
} from "@desk-v2/schema";
import { ConfigError, DEFAULT_GEMINI_LIVE_MODEL, DEFAULT_GEMINI_WS_URL, isSafeGeminiWsUrl } from "./config.js";

/** When Gemini decides that the user started and stopped speaking. */
export interface GeminiVadConfig {
  readonly startSensitivity: "START_SENSITIVITY_LOW" | "START_SENSITIVITY_HIGH";
  readonly endSensitivity: "END_SENSITIVITY_LOW" | "END_SENSITIVITY_HIGH";
  readonly prefixPaddingMs: number;
  readonly silenceDurationMs: number;
}

export interface GeminiVoiceConfig {
  readonly model: string;
  readonly voiceName: string;
  readonly apiKeyEnv: string;
  readonly apiKeyFile: string | null;
  readonly keychainService: string;
  readonly wsUrl: string;
  readonly vad?: GeminiVadConfig;
  readonly speakingRate?: GeminiSpeakingRate;
}

/** What one call asks for in place of the configured voice and speaking rate. */
export interface GeminiCallChoice {
  readonly voiceName?: GeminiLiveVoice;
  readonly speakingRate?: GeminiSpeakingRate;
}

/** Reads the choice from a session request, or names the field whose value is not on its list. */
export function parseGeminiCallChoice(
  body: Record<string, unknown>
): { readonly ok: true; readonly choice: GeminiCallChoice } | { readonly ok: false; readonly field: keyof GeminiCallChoice } {
  const voiceName = body.voiceName == null ? undefined : parseGeminiLiveVoice(body.voiceName);
  if (voiceName === null) return { ok: false, field: "voiceName" };
  const speakingRate = body.speakingRate == null ? undefined : parseGeminiSpeakingRate(body.speakingRate);
  if (speakingRate === null) return { ok: false, field: "speakingRate" };
  return { ok: true, choice: { ...(voiceName ? { voiceName } : {}), ...(speakingRate ? { speakingRate } : {}) } };
}

/** Gemini's own default is high sensitivity, which takes speaker bleed for the user interrupting. */
export const DEFAULT_GEMINI_VAD: GeminiVadConfig = {
  startSensitivity: "START_SENSITIVITY_LOW",
  endSensitivity: "END_SENSITIVITY_LOW",
  prefixPaddingMs: 300,
  silenceDurationMs: 700,
};

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function asObject(raw: unknown, key: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError({ key, message: `${key} must be an object` });
  }
  return raw as Record<string, unknown>;
}

function parseVad(raw: unknown): GeminiVadConfig {
  const block = asObject(raw, "voice.gemini.vad");
  const level = (key: "startSensitivity" | "endSensitivity"): "LOW" | "HIGH" => {
    const value = String(block[key] ?? "low").toLowerCase();
    if (value !== "low" && value !== "high") {
      throw new ConfigError({ key: `voice.gemini.vad.${key}`, message: `${key} must be low or high` });
    }
    return value === "low" ? "LOW" : "HIGH";
  };
  const millis = (key: "prefixPaddingMs" | "silenceDurationMs", max: number): number => {
    const value = block[key] ?? DEFAULT_GEMINI_VAD[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
      throw new ConfigError({ key: `voice.gemini.vad.${key}`, message: `${key} must be an integer between 0 and ${max}` });
    }
    return value;
  };
  return {
    startSensitivity: `START_SENSITIVITY_${level("startSensitivity")}`,
    endSensitivity: `END_SENSITIVITY_${level("endSensitivity")}`,
    prefixPaddingMs: millis("prefixPaddingMs", 2_000),
    silenceDurationMs: millis("silenceDurationMs", 5_000),
  };
}

/** Reads the `voice.gemini` block of config.json. Throws `ConfigError` with the key at fault. */
export function parseGeminiVoiceConfig(raw: unknown): GeminiVoiceConfig {
  const block = asObject(raw ?? {}, "voice.gemini");
  if ("api_key" in block || "apiKey" in block) {
    throw new ConfigError({
      key: "voice.gemini.api_key",
      message: "literal api_key is not allowed in config.json; use env var, 0600 file, or Keychain",
    });
  }
  const apiKeyEnv = String(block.apiKeyEnv ?? block.api_key_env ?? "GEMINI_API_KEY");
  if (!ENV_NAME_RE.test(apiKeyEnv)) {
    throw new ConfigError({ key: "voice.gemini.apiKeyEnv", message: "must be a valid env var name" });
  }
  const apiKeyFile = block.apiKeyFile ?? block.api_key_file ?? null;
  if (apiKeyFile !== null && (typeof apiKeyFile !== "string" || !apiKeyFile.trim())) {
    throw new ConfigError({ key: "voice.gemini.apiKeyFile", message: "must be a file path or null" });
  }
  const wsUrl = String(block.wsUrl ?? block.ws_url ?? DEFAULT_GEMINI_WS_URL);
  if (!isSafeGeminiWsUrl(wsUrl)) {
    throw new ConfigError({
      key: "voice.gemini.wsUrl",
      message: "voice.gemini.wsUrl must use wss:// (ws:// allowed only for loopback)",
    });
  }
  const voiceName = parseGeminiLiveVoice(block.voiceName ?? block.voice_name ?? DEFAULT_GEMINI_LIVE_VOICE);
  if (!voiceName) {
    throw new ConfigError({
      key: "voice.gemini.voiceName",
      message: `voice.gemini.voiceName must be one of ${GEMINI_LIVE_VOICES.join(", ")}`,
    });
  }
  const speakingRate = parseGeminiSpeakingRate(
    block.speakingRate ?? block.speaking_rate ?? DEFAULT_GEMINI_SPEAKING_RATE
  );
  if (!speakingRate) {
    throw new ConfigError({
      key: "voice.gemini.speakingRate",
      message: `voice.gemini.speakingRate must be one of ${GEMINI_SPEAKING_RATES.join(", ")}`,
    });
  }
  return {
    model: String(block.model ?? DEFAULT_GEMINI_LIVE_MODEL).trim(),
    voiceName,
    apiKeyEnv,
    apiKeyFile: typeof apiKeyFile === "string" ? apiKeyFile.trim() : null,
    keychainService: String(block.keychainService ?? "desk-voice-gemini").trim(),
    wsUrl,
    vad: parseVad(block.vad ?? {}),
    speakingRate,
  };
}
