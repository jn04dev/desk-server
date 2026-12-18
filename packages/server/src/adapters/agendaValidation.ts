import crypto from "node:crypto";
import path from "node:path";
import {
  AGENDA_MAX_CURATOR_CHARS,
  AGENDA_MAX_DETAILS_BYTES,
  AGENDA_MAX_LINK_LABEL_CHARS,
  AGENDA_MAX_LINK_TARGET_CHARS,
  AGENDA_MAX_LINKS,
  AGENDA_MAX_SOURCE_REF_CHARS,
  AGENDA_MAX_SUBTITLE_CHARS,
  AGENDA_MAX_TITLE_CHARS,
  type AgendaLink,
  type AgendaLinkInput,
  type Space,
} from "@desk-v2/schema";
import { isPrivatePath, refuseControlChars, sanitizeForDisplay } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import { isDenylistedPreviewPath, normalizePreviewInputPath } from "./filePreview.js";
import { sanitizeExternalUrl } from "./linearRoadmapParser.js";

/** Validation failure carried back to the HTTP layer as a status code + message. */
export class AgendaInputError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    message: string
  ) {
    super(message);
  }
}

export interface AgendaValidationPolicy {
  readonly homeDir: string;
  /** Extra user-configured `privacy.privatePathPatterns`: matching file links are accepted but mark the item local. */
  readonly privatePathPatterns?: ReadonlyArray<string>;
}

const LINEAR_IDENTIFIER_RE = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,7}$/;
const SPACE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,63}$/;
const LINK_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const CURATOR_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;

function collapse(text: string): string {
  return sanitizeForDisplay(text).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Single-line display text: control chars refused, credentials masked, bidi stripped, whitespace collapsed. */
export function cleanLine(field: string, raw: string, maxChars: number, required: boolean): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    if (required) throw new AgendaInputError(400, `${field} is required.`);
    return null;
  }
  const bad = refuseControlChars(trimmed);
  if (bad) throw new AgendaInputError(400, `${field} contains ${bad}.`);
  if (trimmed.length > maxChars) {
    throw new AgendaInputError(400, `${field} must be at most ${maxChars} characters.`);
  }
  const cleaned = collapse(trimmed).slice(0, maxChars);
  if (!cleaned) {
    if (required) throw new AgendaInputError(400, `${field} is required.`);
    return null;
  }
  return cleaned;
}

export function cleanTitle(raw: string): string {
  return cleanLine("Title", raw, AGENDA_MAX_TITLE_CHARS, true)!;
}

export function cleanSubtitle(raw: string | null | undefined): string | null {
  return typeof raw === "string" ? cleanLine("Subtitle", raw, AGENDA_MAX_SUBTITLE_CHARS, false) : null;
}

/** Multi-line markdown body: control chars refused, credentials masked, bidi stripped, bounded to 16 KB UTF-8. */
export function cleanDetails(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return null;
  const bad = refuseControlChars(normalized);
  if (bad) throw new AgendaInputError(400, `Details contain ${bad}.`);
  if (Buffer.byteLength(normalized, "utf8") > AGENDA_MAX_DETAILS_BYTES) {
    throw new AgendaInputError(400, `Details must be at most ${AGENDA_MAX_DETAILS_BYTES} bytes.`);
  }
  return sanitizeForDisplay(normalized);
}

export function cleanSourceRef(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bad = refuseControlChars(trimmed);
  if (bad || /[\r\n\t]/.test(trimmed)) throw new AgendaInputError(400, "sourceRef contains control characters.");
  if (trimmed.length > AGENDA_MAX_SOURCE_REF_CHARS) {
    throw new AgendaInputError(400, `sourceRef must be at most ${AGENDA_MAX_SOURCE_REF_CHARS} characters.`);
  }
  if (sanitizeForDisplay(trimmed) !== trimmed) {
    throw new AgendaInputError(400, "sourceRef contains bidi characters or credential-like text.");
  }
  return trimmed;
}

export function cleanCurator(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.length > AGENDA_MAX_CURATOR_CHARS || !CURATOR_RE.test(trimmed)) {
    throw new AgendaInputError(400, "curator must be 1-40 letters, digits, spaces, '.', '_' or '-'.");
  }
  return trimmed.toLowerCase();
}

/** Resolve a Space key, workspace id, or label against live Spaces. Unknown but well-formed refs are kept as-is. */
export function resolveSpaceRef(raw: string | null | undefined, spaces: ReadonlyArray<Space>): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ref = raw.trim();
  const lower = ref.toLowerCase();
  const hit =
    spaces.find((s) => s.workspaceId === ref) ??
    spaces.find((s) => s.spaceKey === ref) ??
    spaces.find((s) => s.label.toLowerCase() === lower);
  if (hit) return hit.workspaceId;
  if (!SPACE_REF_RE.test(ref)) throw new AgendaInputError(400, `Unknown Space '${collapse(ref).slice(0, 64)}'.`);
  return ref;
}

export interface ValidatedLinks {
  readonly links: AgendaLink[];
  /** True when a file link matched a user-configured private path pattern. */
  readonly privatePath: boolean;
}

function linkId(raw: string | undefined, kind: string, target: string, used: Set<string>): string {
  let id =
    typeof raw === "string" && LINK_ID_RE.test(raw.trim())
      ? raw.trim()
      : `lnk-${crypto.createHash("sha256").update(`${kind}:${target}`).digest("hex").slice(0, 10)}`;
  for (let n = 2; used.has(id); n++) id = `${id.replace(/-\d+$/, "")}-${n}`;
  used.add(id);
  return id;
}

/**
 * Validate links: file paths via `normalizePreviewInputPath` + `isDenylistedPreviewPath` (sealed paths: 403),
 * url/linear via `sanitizeExternalUrl` (http/https only), Linear issue identifiers, and Space refs.
 */
export function validateLinks(
  raw: ReadonlyArray<AgendaLinkInput> | undefined,
  policy: AgendaValidationPolicy,
  spaces: ReadonlyArray<Space>
): ValidatedLinks {
  if (!raw || raw.length === 0) return { links: [], privatePath: false };
  if (raw.length > AGENDA_MAX_LINKS) {
    throw new AgendaInputError(400, `At most ${AGENDA_MAX_LINKS} links per item.`);
  }
  const used = new Set<string>();
  const links: AgendaLink[] = [];
  let privatePath = false;
  for (const l of raw) {
    const rawTarget = typeof l.target === "string" ? l.target.trim() : "";
    if (!rawTarget || rawTarget.length > AGENDA_MAX_LINK_TARGET_CHARS) {
      throw new AgendaInputError(400, `Link target must be 1-${AGENDA_MAX_LINK_TARGET_CHARS} characters.`);
    }
    if (refuseControlChars(rawTarget) || /[\r\n\t]/.test(rawTarget)) {
      throw new AgendaInputError(400, "Link target contains control characters.");
    }
    let target: string;
    let fallbackLabel: string;
    if (l.kind === "file") {
      const norm = normalizePreviewInputPath(rawTarget, policy.homeDir);
      if (!norm.ok) throw new AgendaInputError(norm.status, norm.error);
      if (isDenylistedPreviewPath(norm.normalizedPath)) {
        throw new AgendaInputError(403, "Sensitive or sealed paths cannot be linked from the agenda.");
      }
      if (
        policy.privatePathPatterns &&
        policy.privatePathPatterns.length > 0 &&
        isPrivatePath(norm.normalizedPath, { privatePathPatterns: policy.privatePathPatterns })
      ) {
        privatePath = true;
      }
      target = norm.normalizedPath;
      fallbackLabel = path.basename(target) || target;
    } else if (l.kind === "url" || (l.kind === "linear" && !LINEAR_IDENTIFIER_RE.test(rawTarget))) {
      const safe = sanitizeExternalUrl(rawTarget);
      if (!safe || safe.length > AGENDA_MAX_LINK_TARGET_CHARS) {
        throw new AgendaInputError(400, "Link URLs must be http:// or https://.");
      }
      if (sanitizeForDisplay(safe) !== safe) {
        throw new AgendaInputError(400, "Link URL contains credential-like text or bidi characters.");
      }
      target = safe;
      fallbackLabel = l.kind === "linear" ? "Linear" : new URL(safe).hostname;
    } else if (l.kind === "linear") {
      target = rawTarget;
      fallbackLabel = rawTarget;
    } else {
      target = resolveSpaceRef(rawTarget, spaces)!;
      fallbackLabel = spaces.find((s) => s.workspaceId === target)?.label ?? target;
    }
    const label =
      typeof l.label === "string" && l.label.trim()
        ? cleanLine("Link label", l.label, AGENDA_MAX_LINK_LABEL_CHARS, true)!
        : collapse(fallbackLabel).slice(0, AGENDA_MAX_LINK_LABEL_CHARS) || l.kind;
    links.push({ id: linkId(l.id, l.kind, target, used), label, kind: l.kind, target });
  }
  return { links, privatePath };
}

/** True when a link points at a live Space that is private (sealed) for remote callers. */
export function linkTouchesPrivateSpace(link: AgendaLink, privateWorkspaceIds: ReadonlySet<string>): boolean {
  return link.kind === "space" && privateWorkspaceIds.has(link.target);
}

export function privateWorkspaceIdsOf(spaces: ReadonlyArray<Space>): Set<string> {
  const ids = new Set<string>();
  for (const s of spaces) if (isSpacePrivateForRemote(s)) ids.add(s.workspaceId);
  return ids;
}
