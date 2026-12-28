import type { MemoryChunk } from "./extract.js";

/**
 * The compact record of a session that outlives its full text: what was asked first, the last reply and
 * the lines that read like a decision or a handover. Picked by pattern, with no model call.
 */

const MAX_TITLE_CHARS = 160;
const MAX_SUMMARY_CHARS = 600;
const MAX_DECISION_CHARS = 200;
const MAX_DECISIONS = 8;
const DECISION_RE =
  /\b(?:decided|decision|ruled|approved|agreed|chose|chosen|recommend(?:ed|ation)?|handover|hand-off|next step)\b/i;

export interface Digest {
  readonly title: string;
  readonly summary: string;
  readonly decisions: ReadonlyArray<string>;
}

export const EMPTY_DIGEST: Digest = { title: "", summary: "", decisions: [] };

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Adds newly read chunks to a digest: the first request stays, the latest reply and decisions win. */
export function extendDigest(digest: Digest, chunks: ReadonlyArray<MemoryChunk>): Digest {
  let { title, summary } = digest;
  let decisions = [...digest.decisions];
  for (const chunk of chunks) {
    if (chunk.role === "user") {
      title ||= oneLine(chunk.text, MAX_TITLE_CHARS);
      continue;
    }
    summary = oneLine(chunk.text, MAX_SUMMARY_CHARS);
    for (const line of chunk.text.split("\n")) {
      if (!DECISION_RE.test(line)) continue;
      const entry = oneLine(line, MAX_DECISION_CHARS);
      decisions = [...decisions.filter((d) => d !== entry), entry].slice(-MAX_DECISIONS);
    }
  }
  return { title, summary, decisions };
}

export function digestText(digest: Digest): string {
  return [digest.title, ...digest.decisions, digest.summary].filter(Boolean).join("\n");
}
