import crypto from "node:crypto";
import {
  DEFAULT_LINEAR_TEAM_KEY,
  type LinearIssue,
  type LinearRoadmapSnapshot,
  type ReviewQueueItem,
} from "@desk-v2/schema";
import { sanitizeForDisplay } from "../privacy.js";
import { sanitizeExternalUrl } from "./linearRoadmapParser.js";

const MAX_WATCHED_LINEAR_ITEMS = 20;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildOwnerWatchRegex(
  viewerName?: string | null,
  explicitTerms?: ReadonlyArray<string>
): RegExp | null {
  const terms = new Set<string>();
  const envRaw = process.env.DESK_LINEAR_WATCH_NAMES ?? "";
  for (const raw of [...(explicitTerms ?? []), ...envRaw.split(",")]) {
    const clean = raw.trim();
    if (clean.length >= 2) terms.add(clean);
  }
  if (viewerName) {
    const firstToken = viewerName.trim().split(/\s+/)[0] ?? "";
    if (firstToken.length >= 2) terms.add(firstToken);
  }
  if (terms.size === 0) return null;
  const alts = [...terms].map((t) => `${escapeRegex(t)}(?:'s|s)?`);
  return new RegExp(`\\b(?:${alts.join("|")})\\b`, "i");
}

export interface WatchedLinearQueueEntry {
  readonly item: ReviewQueueItem;
  readonly fingerprint: string;
}

function sha12(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex").slice(0, 12);
}

function cleanDisplayText(raw: string, maxLen: number): string {
  return sanitizeForDisplay(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\u2014/g, " - ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function isClosedLinearIssue(issue: LinearIssue): boolean {
  const st = issue.stateType.trim().toLowerCase();
  return st === "completed" || st === "canceled" || st === "cancelled";
}

export function matchesNamesJakeLinearIssue(
  issue: LinearIssue,
  viewerId: string | null,
  defaultTeamKey = DEFAULT_LINEAR_TEAM_KEY,
  watchRegex?: RegExp | null
): boolean {
  if (issue.teamKey.trim().toUpperCase() === defaultTeamKey.trim().toUpperCase()) {
    return false;
  }
  if (isClosedLinearIssue(issue)) {
    return false;
  }
  const rx = watchRegex === undefined ? buildOwnerWatchRegex(null) : watchRegex;
  if (viewerId) {
    if (issue.assigneeId === viewerId) return true;
  } else if (rx && issue.assigneeName && rx.test(issue.assigneeName)) {
    return true;
  }
  return Boolean(rx && rx.test(issue.title));
}

/**
 * Strictly read-only watcher over Desk's cached Linear roadmap snapshot.
 * Surfaces non-personal shared team issues that name the workspace owner or are
 * assigned to the viewer as deduplicated Review Queue items.
 */
export function extractNamesJakeLinearItems(
  snapshot: LinearRoadmapSnapshot | null | undefined,
  opts: {
    readonly defaultTeamKey?: string;
    readonly watchNames?: ReadonlyArray<string>;
    readonly nowMs?: number;
    readonly maxItems?: number;
  } = {}
): ReadonlyArray<WatchedLinearQueueEntry> {
  if (!snapshot || !Array.isArray(snapshot.projects) || snapshot.projects.length === 0) {
    return [];
  }
  const defaultTeamKey = opts.defaultTeamKey ?? snapshot.defaultTeamKey ?? DEFAULT_LINEAR_TEAM_KEY;
  const viewerId = snapshot.viewer?.id ?? null;
  const watchRegex = buildOwnerWatchRegex(snapshot.viewer?.name ?? null, opts.watchNames);
  const nowMs = opts.nowMs ?? Date.now();
  const maxItems = opts.maxItems ?? MAX_WATCHED_LINEAR_ITEMS;

  const seenIds = new Set<string>();
  const seenIdentifiers = new Set<string>();
  const matched: Array<{
    readonly entry: WatchedLinearQueueEntry;
    readonly sortTs: number;
    readonly identifier: string;
  }> = [];

  for (const project of snapshot.projects) {
    for (const issue of project.issues) {
      if (!matchesNamesJakeLinearIssue(issue, viewerId, defaultTeamKey, watchRegex)) continue;
      const normId = issue.id.trim();
      const normIdent = issue.identifier.trim().toUpperCase();
      if (!normId || seenIds.has(normId) || (normIdent && seenIdentifiers.has(normIdent))) {
        continue;
      }
      seenIds.add(normId);
      if (normIdent) seenIdentifiers.add(normIdent);

      const isAssignedToViewer = viewerId
        ? issue.assigneeId === viewerId
        : Boolean(watchRegex && issue.assigneeName && watchRegex.test(issue.assigneeName));
      const st = issue.stateType.trim().toLowerCase();
      const isUrgentOrHigh = issue.priority === 1 || issue.priority === 2;
      const priority = st === "started" || isAssignedToViewer || isUrgentOrHigh ? "high" : "normal";

      const rawTs = issue.startedAt ?? issue.createdAt;
      const parsedTs = rawTs ? Date.parse(rawTs) : NaN;
      const sortTs = Number.isFinite(parsedTs) ? parsedTs : nowMs;
      const updatedAt = new Date(sortTs).toISOString();

      const externalUrl = sanitizeExternalUrl(issue.url) || null;
      const projectSnippet = cleanDisplayText(project.name, 48);
      const subtitleParts = [
        "Linear",
        issue.teamKey.trim().toUpperCase(),
        cleanDisplayText(issue.stateName, 32),
        projectSnippet,
      ].filter(Boolean);

      const id = `auto-lin-${sha12(normId)}`;
      const fingerprint = sha12(
        `${issue.stateType}:${issue.stateName}:${issue.title}:${issue.assigneeId ?? ""}`
      );

      matched.push({
        sortTs,
        identifier: normIdent,
        entry: {
          fingerprint,
          item: {
            id,
            title: cleanDisplayText(`${issue.identifier}: ${issue.title}`, 160),
            subtitle: cleanDisplayText(subtitleParts.join(" · "), 160),
            kind: "review",
            source: "auto_linear",
            status: "open",
            priority,
            spaceId: null,
            spaceLabel: null,
            linkPath: null,
            externalUrl,
            updatedAt,
            local: false,
          },
        },
      });
    }
  }

  matched.sort((a, b) => {
    if (b.sortTs !== a.sortTs) return b.sortTs - a.sortTs;
    return a.identifier.localeCompare(b.identifier);
  });

  return matched.slice(0, maxItems).map((m) => m.entry);
}
