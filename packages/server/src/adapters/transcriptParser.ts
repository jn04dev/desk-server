import crypto from "node:crypto";
import path from "node:path";
import type { AgentKind, FeedRole } from "@desk-v2/schema";
import { isPrivatePath, sanitizeForDisplay, stripAnsi } from "../privacy.js";
import { parseAgyFeedId } from "./agyFeedIds.js";

export const MAX_EVENT_TEXT = 24_000;
export const FEED_TRUNCATION_SUFFIX = "\n\n... [Truncated at 24,000 chars; open Terminal for full output]";
const MAX_LIVE_COMPLETION_DRIFT_MS = 15 * 60_000;

export function truncateEventText(text: string, maxChars = MAX_EVENT_TEXT): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= FEED_TRUNCATION_SUFFIX.length) {
    return text.slice(0, Math.max(0, maxChars));
  }
  let cut = maxChars - FEED_TRUNCATION_SUFFIX.length;
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
  }
  const truncated = `${text.slice(0, cut).trimEnd()}${FEED_TRUNCATION_SUFFIX}`;
  // Detach from oversized parent strings so V8 SlicedString/ConsString cannot pin multi-MB buffers in caches
  return text.length > maxChars * 2 ? Buffer.from(truncated, "utf8").toString("utf8") : truncated;
}

const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const PASTED_RE = /<\/?pasted_content\b[^>]*>/g;
const AGY_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const AGY_VOICE_RE = /<voice_instructions>[\s\S]*?<\/voice_instructions>\s*/g;
const AGY_CONTEXT_SUMMARY_RE = /<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>\s*/g;
const AGY_META_RE = /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>\s*/g;
const AGY_TALKER_RE = /<talker_agent_context>([\s\S]*?)<\/talker_agent_context>/;
const TALKER_LINE_RE = /^(?:\[([^\]]+)\]\s+)?(user|talker):\s*(.*)$/i;
const COMMAND_NAME_RE = /^<command-name>([\s\S]*?)<\/command-name>/;
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;
const HARNESS_PREFIXES = [
  "<local-command",
  "Caveat:",
  "<task-notification",
  "<teammate-message",
  "<environment_context",
  "<user_instructions",
  "<permissions",
  "<CONTEXT_SUMMARY",
  "# AGENTS.md",
];

// Redact common secret/key formats before persisting any feed line to disk
const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{24,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{24,}\b/gi,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const rx of SECRET_PATTERNS) {
    out = out.replace(rx, "(key hidden)");
  }
  return out;
}

function stripPasted(text: string): string {
  return text.includes("pasted_content") ? text.replace(PASTED_RE, "").trim() : text;
}

export function cleanUserText(raw: string): string | null {
  const cleaned = raw.replace(REMINDER_RE, "").trim();
  if (!cleaned) return null;
  if (HARNESS_PREFIXES.some((p) => cleaned.startsWith(p))) return null;
  const cmdMatch = COMMAND_NAME_RE.exec(cleaned);
  if (cmdMatch) {
    const argsMatch = COMMAND_ARGS_RE.exec(cleaned);
    return `${cmdMatch[1] ?? ""} ${argsMatch?.[1] ?? ""}`.trim() || null;
  }
  return stripPasted(cleaned).trim() || null;
}

function normalizeIsoTimestamp(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace(/\.000Z$/, "Z");
}

function unwrapVoiceQuotes(rawBody: string): string {
  let text = rawBody.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return text.trim();
}

function cleanTalkerCutoff(text: string): string | null {
  if (!text.endsWith("-")) return text;
  const withoutDash = text.replace(/-+$/, "").trim();
  if (!withoutDash) return null;
  const hasSentencePunct = /[.!?](?:\s|$)/.test(withoutDash);
  const wordCount = withoutDash.split(/\s+/).filter(Boolean).length;
  if (!hasSentencePunct && (wordCount <= 8 || withoutDash.length < 60)) {
    return null;
  }
  return withoutDash;
}

interface ParsedTalkerTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly lineIso: string | null;
  readonly at: string | null;
}

function extractTalkerTurns(block: string): ReadonlyArray<ParsedTalkerTurn> {
  const rawTurns: Array<{ rawTs?: string; role: "user" | "assistant"; body: string }> = [];
  for (const rawLine of block.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = TALKER_LINE_RE.exec(trimmed);
    if (match) {
      const speaker = match[2]!.toLowerCase();
      rawTurns.push({
        rawTs: match[1],
        role: speaker === "talker" ? "assistant" : "user",
        body: match[3] ?? "",
      });
    } else if (rawTurns.length > 0) {
      rawTurns[rawTurns.length - 1]!.body += `\n${trimmed}`;
    }
  }

  let firstValidIso: string | null = null;
  for (const turn of rawTurns) {
    const iso = normalizeIsoTimestamp(turn.rawTs);
    if (iso) {
      firstValidIso = iso;
      break;
    }
  }

  const out: ParsedTalkerTurn[] = [];
  let lastValidIso: string | null = null;

  for (const turn of rawTurns) {
    const lineIso = normalizeIsoTimestamp(turn.rawTs);
    if (lineIso) lastValidIso = lineIso;
    // Words the user spoke always carry a timestamp. A bare `user:` line is the talker's own instruction to the planner.
    if (turn.role === "user" && turn.rawTs === undefined) continue;

    let text = unwrapVoiceQuotes(turn.body);
    text = stripPasted(text.replace(REMINDER_RE, "")).trim();
    if (!text) continue;

    if (turn.role === "assistant") {
      const cleaned = cleanTalkerCutoff(text);
      if (!cleaned) continue;
      text = cleaned;
    }

    out.push({
      role: turn.role,
      text,
      lineIso,
      at: lineIso ?? lastValidIso ?? firstValidIso,
    });
  }
  return out;
}

function stripAgyUserWrappers(raw: string): string {
  const reqMatch = AGY_REQUEST_RE.exec(raw);
  const inner = reqMatch ? reqMatch[1]! : raw;
  return inner
    .replace(AGY_CONTEXT_SUMMARY_RE, "")
    .replace(AGY_VOICE_RE, "")
    .replace(AGY_META_RE, "")
    .trim();
}

function summarizeAgyToolTarget(args: unknown): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const rec = args as Record<string, unknown>;
  for (const key of ["toolSummary", "Role", "Description", "query"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      const compact = val.replace(/\s+/g, " ").trim();
      return compact.length > 48 ? `${compact.slice(0, 48)}...` : compact;
    }
  }
  const p = rec.Path ?? rec.ScriptPath;
  if (typeof p === "string" && p.trim()) {
    if (isPrivatePath(p)) return "(private path)";
    return path.basename(p.replace(/\/+$/, "")) || p.slice(0, 48);
  }
  for (const key of ["Action", "action"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim().slice(0, 32);
  }
  if (typeof rec.CommandLine === "string" && rec.CommandLine.trim()) {
    const first = rec.CommandLine.trim().split(/\s+/)[0] ?? "";
    return path.basename(first).slice(0, 32);
  }
  return "";
}

function summarizeAgyActivity(toolCalls: unknown): string | null {
  if (!Array.isArray(toolCalls)) return null;
  const items: string[] = [];
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== "object") continue;
    const rec = tc as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!name) continue;
    const target = summarizeAgyToolTarget(rec.args);
    items.push(target ? `${name}(${target})` : name);
  }
  if (items.length === 0) return null;
  const head = items.slice(0, 4).join(", ");
  return items.length > 4 ? `${head} (+${items.length - 4} more)` : head;
}

export interface ParsedTranscriptEvent {
  readonly id: string;
  readonly role: FeedRole;
  readonly text: string;
  readonly at: string;
  readonly local: boolean;
}

function stableId(seed: string): string {
  return crypto.createHash("sha1").update(seed).digest("hex").slice(0, 16);
}

/**
 * Parse a single JSONL line from an Antigravity, Claude Code, or Codex transcript.
 * Includes sessionId in Antigravity IDs so new conversations or multiple panes never collide on step_index.
 */
export function parseTranscriptLine(
  line: string,
  agent: AgentKind,
  paneLocal: boolean,
  fallbackIso: string,
  sessionId = ""
): ReadonlyArray<ParsedTranscriptEvent> {
  if (!line.trim().startsWith("{")) return [];
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return [];
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const rec = obj as Record<string, unknown>;

  const finalize = (
    id: string,
    role: FeedRole,
    rawText: string,
    atRaw: unknown,
    recordCwd?: unknown
  ): ParsedTranscriptEvent | null => {
    const redacted = redactSecrets(stripAnsi(rawText));
    const clean = truncateEventText(sanitizeForDisplay(redacted).trim(), MAX_EVENT_TEXT);
    if (!clean) return null;
    const cwdPriv = typeof recordCwd === "string" && isPrivatePath(recordCwd);
    const hadSecret = redacted !== stripAnsi(rawText);
    const at = typeof atRaw === "string" && atRaw.trim() ? atRaw.trim() : fallbackIso;
    return {
      id,
      role,
      text: clean,
      at,
      local: paneLocal || cwdPriv || hadSecret,
    };
  };

  if (agent === "agy") {
    const kind = rec.type;
    const idx = typeof rec.step_index === "number" && Number.isInteger(rec.step_index) ? rec.step_index : null;
    const at = rec.created_at;
    const sidPrefix = sessionId ? `agy:${sessionId.slice(0, 16)}:` : "agy:";
    if (kind === "USER_INPUT") {
      const raw = typeof rec.content === "string" ? rec.content : "";
      const unwrapped = stripAgyUserWrappers(raw);
      if (!unwrapped) return [];
      const talkerMatch = AGY_TALKER_RE.exec(unwrapped);
      if (talkerMatch) {
        const events: ParsedTranscriptEvent[] = [];
        const turns = extractTalkerTurns(talkerMatch[1]!);
        for (const turn of turns) {
          const safeForId = sanitizeForDisplay(redactSecrets(stripAnsi(turn.text)))
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase()
            .slice(0, MAX_EVENT_TEXT);
          if (!safeForId) continue;
          const tsKey = turn.lineIso ?? "";
          const id = `${sidPrefix}v-${stableId(`${sidPrefix}v:${turn.role}:${tsKey}:${safeForId}`)}`;
          const ev = finalize(id, turn.role, turn.text, turn.at ?? at);
          if (ev) events.push(ev);
        }
        const remainder = cleanUserText(unwrapped.replace(AGY_TALKER_RE, "").trim());
        if (remainder) {
          const id = idx !== null ? `${sidPrefix}u-${idx}` : stableId(`${sidPrefix}u:${String(at ?? "")}:${remainder.slice(0, 200)}`);
          const ev = finalize(id, "user", remainder, at);
          if (ev) events.push(ev);
        }
        return events;
      }
      const text = cleanUserText(unwrapped);
      if (!text) return [];
      const id = idx !== null ? `${sidPrefix}u-${idx}` : stableId(`${sidPrefix}u:${String(at ?? "")}:${text.slice(0, 200)}`);
      const ev = finalize(id, "user", text, at);
      return ev ? [ev] : [];
    }
    if (kind === "PLANNER_RESPONSE") {
      const raw = typeof rec.content === "string" ? stripPasted(rec.content).trim() : "";
      if (raw) {
        const id = idx !== null ? `${sidPrefix}a-${idx}` : stableId(`${sidPrefix}a:${String(at ?? "")}:${raw.slice(0, 200)}`);
        const ev = finalize(id, "assistant", raw, at);
        return ev ? [ev] : [];
      }
      const act = summarizeAgyActivity(rec.tool_calls);
      if (act) {
        const id = idx !== null ? `${sidPrefix}act-${idx}` : stableId(`${sidPrefix}act:${String(at ?? "")}:${act.slice(0, 200)}`);
        const ev = finalize(id, "activity", act, at);
        return ev ? [ev] : [];
      }
    }
    return [];
  }

  if (agent === "claude") {
    const origin = rec.origin && typeof rec.origin === "object" ? (rec.origin as Record<string, unknown>) : null;
    const isPeer = origin?.kind === "peer";
    if (rec.isMeta && !isPeer) return [];
    if (rec.isCompactSummary || rec.isSidechain) return [];
    const kind = rec.type;
    const msg = rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>) : {};
    const uid = typeof rec.uuid === "string" && rec.uuid ? rec.uuid : stableId(line.slice(0, 240));
    const at = rec.timestamp;
    const cwd = rec.cwd;

    if (kind === "user" && msg.role === "user") {
      const content = msg.content;
      if (Array.isArray(content) && content.some((b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "tool_result")) {
        return [];
      }
      const raw = Array.isArray(content)
        ? content
            .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object" && (b as Record<string, unknown>).type === "text"))
            .map((b) => String(b.text ?? ""))
            .join("\n")
        : typeof content === "string"
        ? content
        : "";
      const text = cleanUserText(raw);
      if (!text) return [];
      const ev = finalize(uid, "user", text, at, cwd);
      return ev ? [ev] : [];
    }

    if (kind === "attachment") {
      const att = rec.attachment && typeof rec.attachment === "object" ? (rec.attachment as Record<string, unknown>) : {};
      if (att.type === "queued_command" && typeof att.prompt === "string") {
        const text = cleanUserText(att.prompt);
        if (!text) return [];
        const ev = finalize(uid, "user", text, at, cwd);
        return ev ? [ev] : [];
      }
      return [];
    }

    if (kind === "assistant" && Array.isArray(msg.content)) {
      const out: ParsedTranscriptEvent[] = [];
      for (let i = 0; i < msg.content.length; i++) {
        const block = msg.content[i];
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") {
          const text = stripPasted(b.text).trim();
          if (!text) continue;
          const ev = finalize(`${uid}:${i}`, "assistant", text, at, cwd);
          if (ev) out.push(ev);
        }
      }
      return out;
    }
    return [];
  }

  if (agent === "codex") {
    if (rec.type !== "response_item") return [];
    const payload = rec.payload && typeof rec.payload === "object" ? (rec.payload as Record<string, unknown>) : {};
    if (payload.type !== "message") return [];
    const role = payload.role;
    if (role !== "user" && role !== "assistant") return [];
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    const raw = blocks
      .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
      .map((b) => String(b.text ?? ""))
      .join("\n")
      .trim();
    const text = role === "user" ? cleanUserText(raw) : stripPasted(raw).trim();
    if (!text) return [];
    const at = rec.timestamp;
    const id = stableId(`cx:${role}:${String(at ?? "")}:${text.slice(0, 200)}`);
    const ev = finalize(id, role === "user" ? "user" : "assistant", text, at, payload.cwd);
    return ev ? [ev] : [];
  }

  return [];
}

/**
 * Enforce per-session Antigravity step_index timestamp monotonicity on a parsed batch,
 * and advance a trailing EOF live-tailed PLANNER_RESPONSE from turn-start created_at to
 * its actual completion file mtime when within the bounded turn drift window.
 */
export function adjustAgyBatchTimestamps(
  events: ParsedTranscriptEvent[],
  allowMtimeAdvance: boolean,
  fileMtimeMs: number
): ParsedTranscriptEvent[] {
  if (events.length === 0) return events;
  const maxStepMsBySession = new Map<string, { step: number; ms: number }>();
  const adjusted = events.map((ev) => {
    const meta = parseAgyFeedId(ev.id);
    if (!meta || meta.stepIndex === null || meta.sessionKey.length === 0) return ev;
    const rawMs = Date.parse(ev.at);
    let effMs = Number.isFinite(rawMs) ? rawMs : fileMtimeMs;
    const prev = maxStepMsBySession.get(meta.sessionKey);
    if (prev && meta.stepIndex > prev.step && effMs <= prev.ms) {
      effMs = prev.ms + 1;
      maxStepMsBySession.set(meta.sessionKey, { step: meta.stepIndex, ms: effMs });
      return { ...ev, at: new Date(effMs).toISOString() };
    }
    if (!prev || meta.stepIndex >= prev.step) {
      maxStepMsBySession.set(meta.sessionKey, {
        step: meta.stepIndex,
        ms: prev ? Math.max(prev.ms, effMs) : effMs,
      });
    }
    return ev;
  });

  if (allowMtimeAdvance && Number.isFinite(fileMtimeMs)) {
    const lastIdx = adjusted.length - 1;
    const last = adjusted[lastIdx];
    const lastMeta = last ? parseAgyFeedId(last.id) : null;
    if (last && lastMeta?.kind === "a") {
      const createdMs = Date.parse(last.at);
      if (
        Number.isFinite(createdMs) &&
        fileMtimeMs > createdMs &&
        fileMtimeMs - createdMs <= MAX_LIVE_COMPLETION_DRIFT_MS
      ) {
        adjusted[lastIdx] = { ...last, at: new Date(fileMtimeMs).toISOString() };
      }
    }
  }
  return adjusted;
}
