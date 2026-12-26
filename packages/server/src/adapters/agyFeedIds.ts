import { stripAnsi, stripBidi } from "../privacy.js";

const AGY_STEP_ID_RE = /^agy:(?:([A-Za-z0-9._-]+):)?(a|act|u)-(\d+)$/;
const AGY_VOICE_ID_RE = /^agy:(?:([A-Za-z0-9._-]+):)?v-[A-Za-z0-9._-]+$/;
const AGY_LIVE_VOICE_ID_RE = /^agy:(?:([A-Za-z0-9._-]+):)?lv-[A-Za-z0-9._-]+$/;
const SENTENCE_END_RE = /[.!?]["'”’)\]*_`]*$/;
const TRAILING_ELLIPSIS_RE = /\s*(?:\.{3,}|…)$/;

export interface ParsedAgyFeedId {
  readonly sessionKey: string;
  readonly kind: "a" | "act" | "u" | "v" | "lv";
  readonly stepIndex: number | null;
}

export function parseAgyFeedId(id: string): ParsedAgyFeedId | null {
  const stepMatch = AGY_STEP_ID_RE.exec(id);
  if (stepMatch) {
    const step = Number(stepMatch[3]);
    if (!Number.isSafeInteger(step)) return null;
    return {
      sessionKey: stepMatch[1] ?? "",
      kind: stepMatch[2] as "a" | "act" | "u",
      stepIndex: step,
    };
  }
  const voiceMatch = AGY_VOICE_ID_RE.exec(id);
  if (voiceMatch) {
    return {
      sessionKey: voiceMatch[1] ?? "",
      kind: "v",
      stepIndex: null,
    };
  }
  const liveVoiceMatch = AGY_LIVE_VOICE_ID_RE.exec(id);
  if (liveVoiceMatch) {
    return {
      sessionKey: liveVoiceMatch[1] ?? "",
      kind: "lv",
      stepIndex: null,
    };
  }
  return null;
}

export function normalizeVoiceTurnText(text: string): string {
  return stripBidi(stripAnsi(text))
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[^\p{L}\p{N}$%#]+/gu, " ")
    .trim();
}

export function hasTrailingEllipsis(text: string): boolean {
  return TRAILING_ELLIPSIS_RE.test(text);
}

export function stripTrailingEllipsis(text: string): string {
  return text.replace(TRAILING_ELLIPSIS_RE, "");
}

/** Whether spoken text ends where a sentence can end. A trailing ellipsis marks text still being printed. */
export function endsSentence(text: string): boolean {
  const trimmed = text.trimEnd();
  return !TRAILING_ELLIPSIS_RE.test(trimmed) && SENTENCE_END_RE.test(trimmed);
}
