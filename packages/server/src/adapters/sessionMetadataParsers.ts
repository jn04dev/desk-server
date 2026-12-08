import type { AgentKind, FeedItem } from "@desk-v2/schema";
import { sanitizeForDisplay, stripAnsi, stripBidi } from "../privacy.js";

export const GEMINI_4_NEON_CONTEXT_WINDOW = 1_000_000;
export const DEFAULT_CONTEXT_WINDOW = 200_000;
export const CODEX_DEFAULT_CONTEXT_WINDOW = 258_400;
export const CODEX_CONTEXT_BASELINE_TOKENS = 12_000;

export interface ParsedSessionMeta {
  readonly model: string | null;
  readonly effort: string | null;
  readonly ctxPct: number | null;
  readonly quota5h: number | null;
  readonly quotaWk: number | null;
}

export function contextWindowForModel(model: string | null | undefined, agent?: AgentKind): number {
  const m = String(model ?? "").toLowerCase();
  if (m.includes("neon") || m.includes("gemini") || agent === "agy") {
    return GEMINI_4_NEON_CONTEXT_WINDOW;
  }
  if (m.includes("haiku") || m.includes("200k") || /claude-?3[.-]/.test(m)) {
    return DEFAULT_CONTEXT_WINDOW;
  }
  if (m.includes("1m") || m.includes("opus") || m.includes("sonnet") || m.includes("claude")) {
    return 1_000_000;
  }
  if (
    m.includes("gpt-5") ||
    m.includes("gpt-6") ||
    m.includes("astra") ||
    m.includes("codex") ||
    agent === "codex"
  ) {
    return CODEX_DEFAULT_CONTEXT_WINDOW;
  }
  return DEFAULT_CONTEXT_WINDOW;
}

export function parseStrictPct(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n);
}

function posInt(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
}

export function computeContextPct(
  rec: { ctx_pct?: unknown; tokens?: unknown; ctx_tokens?: unknown; model?: unknown } | null | undefined,
  agent?: AgentKind
): number | null {
  if (!rec) return null;
  if (typeof rec.ctx_pct === "number") {
    // Allow slight real-world overflow in status files (e.g. 100.4 or 101) capped to 100,
    // while rejecting negative or wildly malformed numbers (e.g. 150 or NaN).
    if (!Number.isFinite(rec.ctx_pct) || rec.ctx_pct < 0 || rec.ctx_pct > 110) return null;
    return Math.min(100, Math.round(rec.ctx_pct));
  }
  const rawTokens =
    typeof rec.ctx_tokens === "number" && Number.isFinite(rec.ctx_tokens)
      ? rec.ctx_tokens
      : typeof rec.tokens === "number" && Number.isFinite(rec.tokens)
      ? rec.tokens
      : null;
  if (rawTokens === null || rawTokens < 0) return null;
  const win = contextWindowForModel(typeof rec.model === "string" ? rec.model : null, agent);
  return Math.max(0, Math.min(100, Math.round((rawTokens / win) * 100)));
}

const EFFORT_DISPLAY: Record<string, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

export function normalizeEffortLevel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (norm === "minimal" || norm === "min") return "minimal";
  if (norm === "low") return "low";
  if (norm === "med" || norm === "medium") return "medium";
  if (norm === "high") return "high";
  if (norm === "xhigh" || norm === "extrahigh") return "xhigh";
  if (norm === "max") return "max";
  return null;
}

const TRAILING_EFFORT_PAREN_RE = /\s*\((minimal|low|med|medium|high|xhigh|x-high|extra high|max)\)\s*$/i;
const CONTEXT_SUFFIX_PAREN_RE = /\s*\([^)]*(?:context|1m|200k)[^)]*\)\s*$/i;

export function humanizeModelName(raw: string): string | null {
  const clean = sanitizeForDisplay(stripAnsi(raw)).replace(/\s+/g, " ").trim();
  if (!clean || clean === "<synthetic>") return null;

  // Claude API model IDs: claude-opus-5-5, claude-sonnet-4-6-20260101, claude-haiku-4-5
  const claudeId = /^claude-(opus|sonnet|haiku)-(\d+)(?:[.-](\d+))?(?:-\d{8})?$/i.exec(clean);
  if (claudeId) {
    const family = claudeId[1]!.charAt(0).toUpperCase() + claudeId[1]!.slice(1).toLowerCase();
    const version = claudeId[3] ? `${claudeId[2]}.${claudeId[3]}` : claudeId[2]!;
    return `${family} ${version}`;
  }

  // Claude display names: "Claude Opus 4.6", "Claude 3.7 Sonnet", "Opus 5.5", "Sonnet 4.5 (1M context)"
  const strippedCtx = clean.replace(CONTEXT_SUFFIX_PAREN_RE, "").trim();
  const claudeVerFirst = /^claude\s+(\d+(?:\.\d+)?)\s+(opus|sonnet|haiku)$/i.exec(strippedCtx);
  if (claudeVerFirst) {
    const family = claudeVerFirst[2]!.charAt(0).toUpperCase() + claudeVerFirst[2]!.slice(1).toLowerCase();
    return `${family} ${claudeVerFirst[1]}`;
  }
  const claudeDisplay = /^(?:claude\s+)?(opus|sonnet|haiku)(?:\s+(\d+(?:\.\d+)?))?(?:\s*\([^)]*\))?$/i.exec(
    strippedCtx
  );
  if (claudeDisplay) {
    const family = claudeDisplay[1]!.charAt(0).toUpperCase() + claudeDisplay[1]!.slice(1).toLowerCase();
    return claudeDisplay[2] ? `${family} ${claudeDisplay[2]}` : family;
  }

  // GPT / Codex IDs: gpt-6.2-astra, gpt-5.3-codex, gpt-5.4, gpt-5.4-mini-2026-03-01
  const gptId = /^gpt-(\d+(?:\.\d+)?)(?:[ -](astra|codex|mini|pro|nano|turbo))?(?:-\d{4}-\d{2}-\d{2})?$/i.exec(clean);
  if (gptId) {
    const suffix = gptId[2]
      ? ` ${gptId[2].charAt(0).toUpperCase()}${gptId[2].slice(1).toLowerCase()}`
      : "";
    return `GPT-${gptId[1]}${suffix}`;
  }

  // OpenAI o-series: o3, o4-mini, o3-pro
  const oSeries = /^(o[1-9](?:-(?:mini|pro|preview))?)(?:-\d{4}-\d{2}-\d{2})?$/i.exec(clean);
  if (oSeries) {
    return oSeries[1]!.toLowerCase();
  }

  if (/^codex-mini(?:-latest)?$/i.test(clean)) return "Codex Mini";
  if (/^codex-auto-review$/i.test(clean)) return "Codex Auto Review";

  return clean.slice(0, 64);
}

export function formatModelWithEffort(
  rawModel: string | null | undefined,
  rawEffort?: string | null
): { readonly model: string | null; readonly effort: string | null } {
  let effort = normalizeEffortLevel(rawEffort);
  if (!rawModel || !rawModel.trim()) {
    return { model: null, effort };
  }
  const clean = sanitizeForDisplay(stripAnsi(rawModel)).replace(/\s+/g, " ").trim();
  if (!clean) return { model: null, effort };

  const trailing = TRAILING_EFFORT_PAREN_RE.exec(clean);
  if (trailing) {
    const parsedEffort = normalizeEffortLevel(trailing[1]);
    if (!effort && parsedEffort) effort = parsedEffort;
    const base = humanizeModelName(clean.slice(0, trailing.index).trim());
    if (!base) return { model: null, effort };
    const displayEffort = effort ? EFFORT_DISPLAY[effort] : null;
    return {
      model: displayEffort ? `${base} (${displayEffort})` : base,
      effort,
    };
  }

  const base = humanizeModelName(clean);
  if (!base) return { model: null, effort };
  const displayEffort = effort ? EFFORT_DISPLAY[effort] : null;
  return {
    model: displayEffort ? `${base} (${displayEffort})` : base,
    effort,
  };
}

function stripEffortSuffix(model: string | null | undefined): string {
  if (!model) return "";
  return model.replace(TRAILING_EFFORT_PAREN_RE, "").trim().toLowerCase();
}

export function mergeSessionMetadata(
  primary: ParsedSessionMeta | null | undefined,
  secondary: ParsedSessionMeta | null | undefined,
  retained?: ParsedSessionMeta | null
): ParsedSessionMeta {
  const freshModel = primary?.model ?? secondary?.model ?? null;
  const freshEffort = primary?.effort ?? secondary?.effort ?? null;
  const retainedEffortAllowed =
    !freshModel ||
    !retained?.model ||
    stripEffortSuffix(freshModel) === stripEffortSuffix(retained.model);
  const effort = freshEffort ?? (retainedEffortAllowed ? retained?.effort ?? null : null);
  const rawModel = freshModel ?? retained?.model ?? null;
  const formatted = formatModelWithEffort(rawModel, effort);
  return {
    model: formatted.model,
    effort: formatted.effort,
    ctxPct: primary?.ctxPct ?? secondary?.ctxPct ?? retained?.ctxPct ?? null,
    quota5h: primary?.quota5h ?? secondary?.quota5h ?? retained?.quota5h ?? null,
    quotaWk: primary?.quotaWk ?? secondary?.quotaWk ?? retained?.quotaWk ?? null,
  };
}

// ---------- Visible Terminal Footer Parser ----------

const DIVIDER_LINE_RE = /[─━═]{12,}|^-{16,}$/;
const PROSE_PREFIX_RE = /^(?:[⏺●✻※>]|Thinking|Thought for\b)/;
const EFFORT_ONLY_RE = /^(?:effort[:\s]+)?(minimal|low|med|medium|high|xhigh|x-high|max)$/i;

const CTX_USED_PATTERNS: ReadonlyArray<RegExp> = [
  /\bctx[:\s]+(-?\d+(?:\.\d+)?)%/i,
  /(?:^|[\s·•|(\[])(-?\d+(?:\.\d+)?)%\s*ctx\b/i,
  /\bcontext(?:\s+window)?[:\s]+(-?\d+(?:\.\d+)?)%\s*(?:used|full)\b/i,
  /(?:^|[\s·•|(\[])(-?\d+(?:\.\d+)?)%\s*context\s*(?:used|full)\b/i,
];

const CTX_LEFT_PATTERNS: ReadonlyArray<RegExp> = [
  /\bcontext\s+left(?:\s+until\s+auto-?compact)?[:\s]+(-?\d+(?:\.\d+)?)%/i,
  /(?:^|[\s·•|(\[])(-?\d+(?:\.\d+)?)%\s*context\s*(?:left|remaining)\b/i,
  /(?:^|[\s·•|(\[])(-?\d+(?:\.\d+)?)%\s*(?:left|remaining)\b/i,
];

const QUOTA_PREFIX_GUARD_RE = /(?:5h|wk|week|weekly|quota|limit)\s*$/i;

const CLAUDE_MODEL_SEG_RE =
  /^(?:claude\s+)?(?:(\d+(?:\.\d+)?)\s+(opus|sonnet|haiku)|((?:opus|sonnet|haiku)(?:\s+\d+(?:\.\d+)?)?))(?:\s*\([^)]*(?:context|1m|200k)[^)]*\))?(?:\s+\(?(minimal|low|med|medium|high|xhigh|x-high|max)\)?)?$/i;
const CLAUDE_ID_SEG_RE =
  /^(claude-(?:opus|sonnet|haiku)-[a-z0-9.-]+)(?:\s+\(?(minimal|low|med|medium|high|xhigh|x-high|max)\)?)?$/i;

const CODEX_MODEL_SEG_RE =
  /^(?:openai\s+)?((?:gpt-\d+(?:\.\d+)?(?:[ -](?:astra|codex|mini|pro|nano|turbo))?(?:-\d{4}-\d{2}-\d{2})?|o[1-9](?:-(?:mini|pro|preview))?|codex(?:-[a-z0-9]+)*))(?:\s+\(?(minimal|low|med|medium|high|xhigh|x-high|max)\)?)?$/i;

const AGY_MODEL_SEG_RE =
  /^(gemini\s+\d+(?:\.\d+)?\s+[a-z0-9 ]+?)(?:\s*\(?(minimal|low|med|medium|high|xhigh|x-high|max)\)?)?$/i;

function parseCtxFromLine(line: string): number | null {
  for (const rx of CTX_USED_PATTERNS) {
    const m = rx.exec(line);
    if (m) return parseStrictPct(m[1]);
  }
  for (const rx of CTX_LEFT_PATTERNS) {
    const m = rx.exec(line);
    if (!m) continue;
    if (QUOTA_PREFIX_GUARD_RE.test(line.slice(0, m.index))) continue;
    const left = parseStrictPct(m[1]);
    if (left !== null) return 100 - left;
  }
  return null;
}

function parseModelAndEffortFromSegment(
  seg: string,
  agent: AgentKind
): { readonly model: string | null; readonly effort: string | null } {
  const trimmed = seg.trim();
  if (!trimmed || trimmed.length > 80) return { model: null, effort: null };

  if (agent === "claude") {
    const idMatch = CLAUDE_ID_SEG_RE.exec(trimmed);
    if (idMatch) {
      return { model: idMatch[1]!, effort: normalizeEffortLevel(idMatch[2]) };
    }
    const dispMatch = CLAUDE_MODEL_SEG_RE.exec(trimmed);
    if (dispMatch) {
      const model = dispMatch[3] ?? `${dispMatch[2]} ${dispMatch[1]}`;
      return { model, effort: normalizeEffortLevel(dispMatch[4]) };
    }
    return { model: null, effort: null };
  }

  if (agent === "codex") {
    const cxMatch = CODEX_MODEL_SEG_RE.exec(trimmed);
    if (cxMatch) {
      return { model: cxMatch[1]!, effort: normalizeEffortLevel(cxMatch[2]) };
    }
    return { model: null, effort: null };
  }

  if (agent === "agy") {
    const agyMatch = AGY_MODEL_SEG_RE.exec(trimmed);
    if (agyMatch) {
      return { model: agyMatch[1]!, effort: normalizeEffortLevel(agyMatch[2]) };
    }
  }
  return { model: null, effort: null };
}

function parseQuotasFromLine(
  line: string,
  agent: AgentKind
): { readonly quota5h: number | null; readonly quotaWk: number | null } {
  if (agent === "claude") {
    const q5 = /\bc\s+5h\s+(-?\d+(?:\.\d+)?)%/i.exec(line);
    const qw = /\bc\s+wk\s+(-?\d+(?:\.\d+)?)%/i.exec(line);
    return {
      quota5h: q5 ? parseStrictPct(q5[1]) : null,
      quotaWk: qw ? parseStrictPct(qw[1]) : null,
    };
  }
  if (agent === "codex") {
    const q5 = /\bcx\s+5h\s+(-?\d+(?:\.\d+)?)%/i.exec(line);
    const qw = /\bcx\s+wk\s+(-?\d+(?:\.\d+)?)%/i.exec(line);
    return {
      quota5h: q5 ? parseStrictPct(q5[1]) : null,
      quotaWk: qw ? parseStrictPct(qw[1]) : null,
    };
  }
  return { quota5h: null, quotaWk: null };
}

function scanFooterLines(lines: ReadonlyArray<string>, agent: AgentKind): ParsedSessionMeta {
  let rawModel: string | null = null;
  let effort: string | null = null;
  let ctxPct: number | null = null;
  let quota5h: number | null = null;
  let quotaWk: number | null = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line || DIVIDER_LINE_RE.test(line) || PROSE_PREFIX_RE.test(line)) continue;
    if (/^[❯›]\s*(?:Ask Codex\b.*)?$/i.test(line)) continue;

    const lineCtx = parseCtxFromLine(line);
    const lineQuotas = parseQuotasFromLine(line, agent);
    const segments = line
      .split(/[·•|]/)
      .map((s) => s.trim())
      .filter(Boolean);

    let lineModel: string | null = null;
    let lineEffort: string | null = null;
    let standaloneEffort: string | null = null;

    for (const seg of segments) {
      if (!lineModel) {
        const parsed = parseModelAndEffortFromSegment(seg, agent);
        if (parsed.model) {
          lineModel = parsed.model;
          if (parsed.effort) lineEffort = parsed.effort;
          continue;
        }
      }
      if (!standaloneEffort) {
        const effMatch = EFFORT_ONLY_RE.exec(seg);
        if (effMatch) standaloneEffort = normalizeEffortLevel(effMatch[1]);
      }
    }

    const isStructuredFooterLine =
      lineModel !== null ||
      lineCtx !== null ||
      lineQuotas.quota5h !== null ||
      lineQuotas.quotaWk !== null;

    if (!isStructuredFooterLine) continue;

    if (rawModel === null && lineModel !== null) rawModel = lineModel;
    if (effort === null && (lineEffort !== null || standaloneEffort !== null)) {
      effort = lineEffort ?? standaloneEffort;
    }
    if (ctxPct === null && lineCtx !== null) ctxPct = lineCtx;
    if (quota5h === null && lineQuotas.quota5h !== null) quota5h = lineQuotas.quota5h;
    if (quotaWk === null && lineQuotas.quotaWk !== null) quotaWk = lineQuotas.quotaWk;
  }

  const formatted = formatModelWithEffort(rawModel, effort);
  return {
    model: formatted.model,
    effort: formatted.effort,
    ctxPct,
    quota5h,
    quotaWk,
  };
}

/**
 * Pure read-only parser for live visible terminal footers across Claude Code, Codex, and agy.
 * Strips ANSI escapes, restricts scanning to the bottom footer region so chat prose cannot
 * spoof model/context values, and rejects malformed or out-of-range percentages.
 */
export function parseTerminalFooterMetadata(rawText: string, agent: AgentKind): ParsedSessionMeta {
  if (!rawText || typeof rawText !== "string") {
    return { model: null, effort: null, ctxPct: null, quota5h: null, quotaWk: null };
  }
  const clean = stripBidi(stripAnsi(rawText)).replace(/\r\n?/g, "\n");
  const nonEmpty = clean
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (nonEmpty.length === 0) {
    return { model: null, effort: null, ctxPct: null, quota5h: null, quotaWk: null };
  }

  const tail = nonEmpty.slice(-14);
  let lastDividerIdx = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (DIVIDER_LINE_RE.test(tail[i]!)) {
      lastDividerIdx = i;
      break;
    }
  }

  if (lastDividerIdx >= 0 && lastDividerIdx < tail.length - 1) {
    const primary = scanFooterLines(tail.slice(lastDividerIdx + 1), agent);
    if (primary.model !== null || primary.ctxPct !== null || primary.quota5h !== null || primary.quotaWk !== null) {
      return primary;
    }
  }

  return scanFooterLines(tail.slice(-8), agent);
}

// ---------- Transcript Metadata Parsers (Claude & Codex) ----------

export function parseClaudeTranscriptMetadata(chunk: string): ParsedSessionMeta {
  let rawModel: string | null = null;
  let lastContextTokens: number | null = null;

  for (const line of chunk.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    if (!trimmed.includes('"assistant"') && !trimmed.includes('"model"') && !trimmed.includes('"usage"')) {
      continue;
    }
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (rec.type !== "assistant") continue;
    const msg =
      rec.message && typeof rec.message === "object" && !Array.isArray(rec.message)
        ? (rec.message as Record<string, unknown>)
        : null;
    if (!msg) continue;

    if (typeof msg.model === "string" && msg.model.trim() && msg.model !== "<synthetic>") {
      rawModel = msg.model.trim();
    }
    const usage =
      msg.usage && typeof msg.usage === "object" && !Array.isArray(msg.usage)
        ? (msg.usage as Record<string, unknown>)
        : null;
    if (usage) {
      const ctxTokens =
        posInt(usage.input_tokens) +
        posInt(usage.cache_creation_input_tokens) +
        posInt(usage.cache_read_input_tokens);
      if (ctxTokens > 0) lastContextTokens = ctxTokens;
    }
  }

  const formatted = formatModelWithEffort(rawModel, null);
  let ctxPct: number | null = null;
  if (lastContextTokens !== null) {
    const win = contextWindowForModel(rawModel, "claude");
    ctxPct = Math.max(0, Math.min(100, Math.round((lastContextTokens / win) * 100)));
  }

  return {
    model: formatted.model,
    effort: formatted.effort,
    ctxPct,
    quota5h: null,
    quotaWk: null,
  };
}

export function computeCodexContextPct(tokensUsed: number, contextWindow: number): number | null {
  if (!Number.isFinite(tokensUsed) || tokensUsed < 0 || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return null;
  }
  if (contextWindow > CODEX_CONTEXT_BASELINE_TOKENS) {
    const effectiveUsed = Math.max(0, tokensUsed - CODEX_CONTEXT_BASELINE_TOKENS);
    const effectiveWindow = contextWindow - CODEX_CONTEXT_BASELINE_TOKENS;
    return Math.max(0, Math.min(100, Math.round((effectiveUsed / effectiveWindow) * 100)));
  }
  return Math.max(0, Math.min(100, Math.round((tokensUsed / contextWindow) * 100)));
}

export function parseCodexTranscriptMetadata(chunk: string): ParsedSessionMeta {
  let rawModel: string | null = null;
  let effort: string | null = null;
  let ctxPct: number | null = null;
  let quota5h: number | null = null;
  let quotaWk: number | null = null;

  for (const line of chunk.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    if (
      !trimmed.includes("turn_context") &&
      !trimmed.includes("token_count") &&
      !trimmed.includes("session_meta")
    ) {
      continue;
    }
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload =
      rec.payload && typeof rec.payload === "object" && !Array.isArray(rec.payload)
        ? (rec.payload as Record<string, unknown>)
        : null;
    if (!payload) continue;

    if (rec.type === "session_meta") {
      if (!rawModel && typeof payload.model === "string" && payload.model.trim()) {
        rawModel = payload.model.trim();
      }
      continue;
    }

    if (rec.type === "turn_context") {
      const collab =
        payload.collaboration_mode && typeof payload.collaboration_mode === "object"
          ? (payload.collaboration_mode as Record<string, unknown>)
          : null;
      const settings =
        collab?.settings && typeof collab.settings === "object"
          ? (collab.settings as Record<string, unknown>)
          : null;

      const m =
        typeof payload.model === "string" && payload.model.trim()
          ? payload.model.trim()
          : typeof settings?.model === "string" && settings.model.trim()
          ? settings.model.trim()
          : null;
      if (m) rawModel = m;

      const e =
        normalizeEffortLevel(payload.effort) ??
        normalizeEffortLevel(payload.reasoning_effort) ??
        normalizeEffortLevel(settings?.reasoning_effort);
      if (e) effort = e;
      continue;
    }

    if (rec.type === "event_msg" && payload.type === "token_count") {
      const info =
        payload.info && typeof payload.info === "object" && !Array.isArray(payload.info)
          ? (payload.info as Record<string, unknown>)
          : null;
      if (info) {
        const win = posInt(info.model_context_window);
        const lastUsage =
          info.last_token_usage && typeof info.last_token_usage === "object"
            ? (info.last_token_usage as Record<string, unknown>)
            : null;
        if (lastUsage) {
          const totalTokens =
            posInt(lastUsage.total_tokens) ||
            posInt(lastUsage.input_tokens) + posInt(lastUsage.output_tokens);
          if (totalTokens > 0) {
            const effectiveWin = win > 0 ? win : contextWindowForModel(rawModel, "codex");
            const computed = computeCodexContextPct(totalTokens, effectiveWin);
            if (computed !== null) ctxPct = computed;
          }
        }
      }
      const rateLimits =
        payload.rate_limits && typeof payload.rate_limits === "object"
          ? (payload.rate_limits as Record<string, unknown>)
          : null;
      if (rateLimits) {
        const primary =
          rateLimits.primary && typeof rateLimits.primary === "object"
            ? (rateLimits.primary as Record<string, unknown>)
            : null;
        const secondary =
          rateLimits.secondary && typeof rateLimits.secondary === "object"
            ? (rateLimits.secondary as Record<string, unknown>)
            : null;
        const p5 = parseStrictPct(primary?.used_percent);
        const pw = parseStrictPct(secondary?.used_percent);
        if (p5 !== null) quota5h = p5;
        if (pw !== null) quotaWk = pw;
      }
    }
  }

  const formatted = formatModelWithEffort(rawModel, effort);
  return {
    model: formatted.model,
    effort: formatted.effort,
    ctxPct,
    quota5h,
    quotaWk,
  };
}

// ---------- Offload Badge Detection ----------

const OFFLOAD_PATTERNS: ReadonlyArray<{ readonly label: string; readonly rx: RegExp }> = [
  { label: "Worker A", rx: /\bworker-a\b|\b(?:mini-run|remote-suite)\b[^\n]*\bworker-a\b/gi },
  { label: "Worker B", rx: /\bworker-b\b|\b(?:mini-run|remote-suite)\b[^\n]*\bworker-b\b/gi },
  { label: "GCP Spot", rx: /\bff-gcp-burst\b|\bspot vm\b|\bc2d-standard\b/gi },
  { label: "Astra review", rx: /\bff-astra-review\b|\bastra review\b/gi },
  { label: "Opus review", rx: /\bff-opus-review\b|\bopus(?:\s+\d+(?:\.\d+)?)?\s+review\b|\bblind\s+opus\b/gi },
];

function detectOffloadInText(text: string): string | null {
  if (!text) return null;
  let bestLabel: string | null = null;
  let bestEnd = -1;
  for (const { label, rx } of OFFLOAD_PATTERNS) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(text)) !== null) {
      const end = m.index + m[0].length;
      if (end > bestEnd) {
        bestEnd = end;
        bestLabel = label;
      }
    }
  }
  return bestLabel;
}

/**
 * Detect active offload badge from Space title first, then newest-to-oldest across the
 * most recent 5 feed entries so current offload targets beat stale history.
 */
export function detectOffloadBadge(title: string, feed: ReadonlyArray<FeedItem>): string | null {
  const fromTitle = detectOffloadInText(title);
  if (fromTitle) return fromTitle;
  const recent = feed.slice(-5);
  for (let i = recent.length - 1; i >= 0; i--) {
    const hit = detectOffloadInText(recent[i]?.text ?? "");
    if (hit) return hit;
  }
  return null;
}
