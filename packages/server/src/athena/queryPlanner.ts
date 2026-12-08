/**
 * Pure query planner, identifier/money/area normalizer, EN/ES stop-word stripper,
 * handle parser, and fail-closed privacy path check for ATHENA Fast Index v1.
 */

const ISO_DATE_RE = /\b((?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\b/g;
const CODE_ID_RE = /\b([A-Za-z]{1,6}-\d{1,6})\b/g;
const PR_ID_RE = /\bPR\s*#\s*(\d{1,6})\b/gi;
const MONEY_RE =
  /(?:(?:\$|USD\s*|MXN\s*|GBP\s*|EUR\s*|£|€)\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s*([KkMmBb])\b)?)(?![0-9,])(?!\.[0-9])/g;
const AREA_RE = /(?<![0-9.])(\d+(?:\.\d+)?)\s*(?:ha|hectares?|hectáreas?)\b/gi;

const DENIED_SEGMENTS = new Set([
  "health",
  "tax",
  "taxes",
  "payroll",
  "personal-finance",
  "credentials",
  "tokens",
  ".ssh",
  ".aws",
  ".git",
  ".obsidian",
  ".smart-env",
  ".m365-tokens",
  "node_modules",
]);

const DENIED_SUBSTRINGS = ["commissions", "compensation"] as const;
const DENIED_SUFFIXES = [".key", ".pem", ".p12", ".pfx", ".keychain"] as const;

// Bilingual English + Spanish stop-words stripped before FTS5 search
const EN_ES_STOP_WORDS = new Set([
  // English
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "but", "by",
  "can", "could", "did", "do", "does", "doing", "done", "for", "from", "get",
  "got", "had", "has", "have", "he", "her", "here", "hers", "him", "his", "how",
  "i", "if", "in", "into", "is", "it", "its", "just", "me", "more", "most",
  "my", "no", "nor", "not", "now", "of", "off", "on", "once", "only", "or",
  "our", "out", "over", "own", "please", "said", "say", "she", "should", "so",
  "some", "tell", "than", "that", "the", "their", "them", "then", "there",
  "these", "they", "this", "those", "through", "to", "too", "under", "up",
  "us", "very", "was", "we", "were", "what", "when", "where", "which", "who",
  "why", "will", "with", "would", "you", "your", "about", "any", "all",
  // Spanish
  "al", "algo", "algunas", "algunos", "ante", "antes", "asi", "aun", "bajo",
  "como", "con", "contra", "cual", "cuales", "cuando", "de", "del", "desde",
  "donde", "el", "ella", "ellas", "ellos", "en", "entre", "era", "eran", "eres",
  "es", "esa", "esas", "ese", "eso", "esos", "esta", "estaba", "estado", "estan",
  "estar", "estas", "este", "esto", "estos", "fue", "fueron", "ha", "habia",
  "han", "has", "hasta", "hay", "la", "las", "le", "les", "lo", "los", "mas",
  "me", "mi", "mis", "mucho", "muy", "ni", "nos", "nosotros", "o", "otra",
  "otras", "otro", "otros", "para", "pero", "por", "porque", "que", "quien",
  "quienes", "se", "sea", "ser", "si", "sin", "sobre", "somos", "son", "soy",
  "su", "sus", "tambien", "te", "tenemos", "tener", "tengo", "ti", "tiene",
  "tienen", "todo", "todos", "tu", "tus", "un", "una", "unas", "uno", "unos",
  "usted", "ustedes", "va", "vamos", "van", "y", "ya", "yo",
]);

export function foldAccents(raw: string): string {
  return raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export function normalizeMoneyQuery(numStr: string, suffix?: string): string | null {
  const clean = numStr.replace(/,/g, "");
  let val = Number(clean);
  if (!Number.isFinite(val)) return null;
  if (suffix) {
    const s = suffix.toLowerCase();
    if (s === "k") val *= 1_000;
    else if (s === "m") val *= 1_000_000;
    else if (s === "b") val *= 1_000_000_000;
  }
  if (Math.abs(val - Math.round(val)) < 1e-6) {
    return `MONEY:${Math.round(val)}`;
  }
  const formatted = val.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return `MONEY:${formatted}`;
}

export function normalizeAreaQuery(numStr: string): string | null {
  const val = Number(numStr);
  if (!Number.isFinite(val)) return null;
  if (Math.abs(val - Math.round(val)) < 1e-6) {
    return `AREA:${Math.round(val)}HA`;
  }
  const formatted = val.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
  return `AREA:${formatted}HA`;
}

export function extractQueryIdentifiers(query: string): ReadonlyArray<string> {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (key: string | null) => {
    if (!key || seen.has(key)) return;
    seen.add(key);
    found.push(key);
  };

  const dateSpans: Array<[number, number]> = [];
  for (const m of query.matchAll(ISO_DATE_RE)) {
    const idx = m.index ?? 0;
    dateSpans.push([idx, idx + m[0].length]);
    add(m[1] ?? null);
  }

  for (const m of query.matchAll(CODE_ID_RE)) {
    const idx = m.index ?? 0;
    const end = idx + m[0].length;
    if (dateSpans.some(([ds, de]) => ds <= idx && end <= de)) continue;
    add((m[1] ?? "").toUpperCase());
  }

  for (const m of query.matchAll(PR_ID_RE)) {
    if (m[1]) add(`PR#${m[1]}`);
  }

  for (const m of query.matchAll(MONEY_RE)) {
    if (m[1]) add(normalizeMoneyQuery(m[1], m[2]));
  }

  for (const m of query.matchAll(AREA_RE)) {
    if (m[1]) add(normalizeAreaQuery(m[1]));
  }

  return found;
}

export function stripQueryIdentifiers(query: string): string {
  return query
    .replace(ISO_DATE_RE, " ")
    .replace(PR_ID_RE, " ")
    .replace(MONEY_RE, " ")
    .replace(AREA_RE, " ")
    .replace(CODE_ID_RE, " ");
}

export function extractQueryKeywords(query: string): ReadonlyArray<string> {
  const folded = foldAccents(query).toLowerCase();
  const rawTokens = folded.match(/[a-z0-9]+(?:[-_][a-z0-9]+)*/g) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of rawTokens) {
    if (tok.length < 2) continue;
    if (EN_ES_STOP_WORDS.has(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

function escapeFtsPhrase(tok: string): string {
  return `"${tok.replace(/"/g, '""')}"`;
}

export function buildFtsAndQuery(keywords: ReadonlyArray<string>): string | null {
  if (keywords.length === 0) return null;
  return keywords.slice(0, 8).map(escapeFtsPhrase).join(" AND ");
}

/**
 * Rarest 3 to 4 keywords OR fallback: prefers hyphenated/specific/longer terms
 * so spoken filler never hits FTS5 OR.
 */
export function buildFtsOrFallbackQuery(
  keywords: ReadonlyArray<string>,
  maxTerms = 4
): string | null {
  if (keywords.length < 2) return null;
  const scored = keywords.map((kw, idx) => ({
    kw,
    idx,
    score: (kw.includes("-") || kw.includes("_") ? 20 : 0) + kw.length,
  }));
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const picked = scored.slice(0, Math.max(2, Math.min(4, maxTerms))).map((x) => x.kw);
  return picked.map(escapeFtsPhrase).join(" OR ");
}

export function isAthenaPathDenied(rawPath: string): boolean {
  if (!rawPath || rawPath.includes("\0")) return true;
  const norm = rawPath.replace(/\\/g, "/");
  const segs = norm.split("/").filter(Boolean).map((s) => s.toLowerCase());
  if (segs.length === 0) return true;
  if (segs.some((s) => s === "..")) return true;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    if (DENIED_SEGMENTS.has(seg)) return true;
    for (const sub of DENIED_SUBSTRINGS) {
      if (seg.includes(sub)) return true;
    }
    if (seg === "08 personal" && i + 1 < segs.length && (segs[i + 1] === "health" || segs[i + 1] === "tax")) {
      return true;
    }
  }
  const base = segs[segs.length - 1]!;
  if (
    base === ".env" ||
    base.startsWith(".env.") ||
    base.startsWith("id_rsa") ||
    base.startsWith("id_ed25519")
  ) {
    return true;
  }
  for (const suf of DENIED_SUFFIXES) {
    if (base.endsWith(suf)) return true;
  }
  if (containsLikelySecret(rawPath)) return true;
  return false;
}

export interface ParsedHandle {
  readonly relPath: string;
  readonly startLine: number;
  readonly endLine: number | null;
}

export function parseAthenaHandle(rawHandle: string): ParsedHandle | null {
  const trimmed = rawHandle.trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes("\0")) return null;

  let relPath = trimmed;
  let startLine = 1;
  let endLine: number | null = null;

  const rangeMatch = /^(.*?):L(\d+)(?:-L?(\d+))?$/i.exec(trimmed);
  if (rangeMatch) {
    relPath = (rangeMatch[1] ?? "").trim();
    const s = Number(rangeMatch[2]);
    const e = rangeMatch[3] ? Number(rangeMatch[3]) : null;
    if (!Number.isInteger(s) || s < 1) return null;
    startLine = s;
    if (e !== null) {
      if (!Number.isInteger(e) || e < s) return null;
      endLine = e;
    }
  }

  if (!relPath || relPath.startsWith("/") || relPath.startsWith("\\")) return null;
  if (isAthenaPathDenied(relPath)) return null;

  return { relPath, startLine, endLine };
}

export const ATHENA_PRIVACY_VERSION = "athena-privacy-v1.7";

const SECRET_TOKEN_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_(?:live|test)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|lpt_[A-Za-z0-9._~+/-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b|\bBearer\s+[A-Za-z0-9._~+/=-]{24,}\b/i;

const CARD_CANDIDATE_RE =
  /(?<![0-9$])(?<![0-9][.-])(?:(?:\d{4}[ -]){3}\d{4,7}|\d{4}[ -]\d{6}[ -]\d{5}|[23456]\d{12,18})(?![0-9])(?![.-][0-9])/g;

function luhnValid(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits)) return false;
  let total = 0;
  const rev = digits.split("").reverse();
  for (let i = 0; i < rev.length; i++) {
    let n = Number(rev[i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    total += n;
  }
  return total % 10 === 0;
}

export function containsLikelySecret(raw: string): boolean {
  if (!raw) return false;
  if (SECRET_TOKEN_RE.test(raw)) return true;
  CARD_CANDIDATE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CARD_CANDIDATE_RE.exec(raw)) !== null) {
    const digits = m[0].replace(/\D/g, "");
    if (luhnValid(digits)) return true;
  }
  return false;
}

export function formatSnippet(raw: string, maxChars = 160): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars - 3).trimEnd()}...`;
}
