import crypto from "node:crypto";

export const BINARY_PAYLOADS_CAPABILITY = "binary-payloads-v1";

/**
 * Computes a deterministic strong entity-tag (`"<32-hex-sha256>"`) from UTF-8 text or raw bytes.
 * Weak-comparison matching in `ifNoneMatchMatches` ensures full compatibility when an upstream
 * compression middleware weakens this ETag to `W/"..."`.
 */
export function computeEntityTag(payload: string | Uint8Array): string {
  const hash = crypto.createHash("sha256");
  if (typeof payload === "string") {
    hash.update(payload, "utf8");
  } else {
    hash.update(payload);
  }
  return `"${hash.digest("hex").slice(0, 32)}"`;
}

/**
 * Extracts the quoted opaque-tag portion of a valid HTTP entity-tag (`"..."` or `W/"..."`).
 * Per RFC 9110 §8.8.3, the weak prefix `W/` is case-sensitive.
 */
function extractOpaqueTag(rawTag: string): string | null {
  let s = rawTag.trim();
  if (!s) return null;
  if (s.startsWith("W/")) {
    s = s.slice(2);
  }
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) {
    return null;
  }
  // Reject unescaped inner quotes
  for (let i = 1; i < s.length - 1; i++) {
    if (s[i] === '"') return null;
  }
  return s;
}

/**
 * Splits a comma-separated `If-None-Match` header while preserving commas inside quoted opaque-tags.
 */
function splitEntityTagList(headerValue: string): string[] {
  const out: string[] = [];
  let inQuotes = false;
  let start = 0;
  for (let i = 0; i < headerValue.length; i++) {
    const ch = headerValue[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      out.push(headerValue.slice(start, i));
      start = i + 1;
    }
  }
  out.push(headerValue.slice(start));
  return out;
}

/**
 * RFC 9110 §13.1.2 `If-None-Match` evaluation using the weak comparison function (§8.8.3.2).
 * Handles `*`, comma-separated lists, strong `"..."`, and weak `W/"..."` entity-tags.
 */
export function ifNoneMatchMatches(
  ifNoneMatchHeader: string | null | undefined,
  currentETag: string
): boolean {
  if (!ifNoneMatchHeader) return false;
  const trimmed = ifNoneMatchHeader.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;

  const targetOpaque = extractOpaqueTag(currentETag);
  if (!targetOpaque) return false;

  for (const part of splitEntityTagList(trimmed)) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === "*") return true;
    const candidateOpaque = extractOpaqueTag(candidate);
    if (candidateOpaque !== null && candidateOpaque === targetOpaque) {
      return true;
    }
  }
  return false;
}

/**
 * Parses comma-separated tokens from `X-Desk-Capabilities` (case-insensitive).
 */
export function hasCapabilityToken(
  capabilitiesHeader: string | null | undefined,
  token: string
): boolean {
  if (!capabilitiesHeader) return false;
  const want = token.trim().toLowerCase();
  if (!want) return false;
  return capabilitiesHeader
    .split(",")
    .some((part) => part.trim().toLowerCase() === want);
}

interface ParsedMediaRange {
  readonly type: string;
  readonly q: number;
}

function parseAcceptRanges(acceptHeader: string): ParsedMediaRange[] {
  const ranges: ParsedMediaRange[] = [];
  for (const rawPart of acceptHeader.split(",")) {
    const segments = rawPart
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length === 0) continue;
    const type = segments[0]!.toLowerCase();
    let q = 1.0;
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i]!;
      const eq = seg.indexOf("=");
      if (eq < 0) continue;
      const key = seg.slice(0, eq).trim().toLowerCase();
      if (key === "q") {
        const parsed = Number(seg.slice(eq + 1).trim());
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
          q = parsed;
        }
      }
    }
    ranges.push({ type, q });
  }
  return ranges;
}

/**
 * Determines whether an artifact read opted into raw/binary transfer instead of the
 * default Desk 1.4.3 JSON+base64 wrapper.
 * - Opt-in via `X-Desk-Capabilities: binary-payloads-v1`, OR
 * - Explicit `Accept` header preferring `application/octet-stream` or `text/plain`
 *   over `application/json` (default wildcard, `application/json`, or omitted Accept stays JSON).
 */
export function wantsBinaryArtifactPayload(
  acceptHeader: string | null | undefined,
  capabilitiesHeader: string | null | undefined
): boolean {
  if (hasCapabilityToken(capabilitiesHeader, BINARY_PAYLOADS_CAPABILITY)) {
    return true;
  }
  if (!acceptHeader) return false;
  const ranges = parseAcceptRanges(acceptHeader);
  if (ranges.length === 0) return false;

  let rawQ = 0;
  let jsonQ = 0;
  for (const r of ranges) {
    if (
      r.type === "application/octet-stream" ||
      r.type === "text/plain" ||
      r.type === "text/markdown"
    ) {
      if (r.q > rawQ) rawQ = r.q;
    } else if (r.type === "application/json") {
      if (r.q > jsonQ) jsonQ = r.q;
    }
  }
  return rawQ > 0 && rawQ >= jsonQ;
}

/**
 * Strips CR/LF/control characters for safe HTTP response metadata headers.
 */
export function sanitizeHeaderToken(raw: string, maxLength = 256): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, maxLength);
}
