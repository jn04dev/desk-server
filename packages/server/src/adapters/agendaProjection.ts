import type {
  AgendaItem,
  AgendaItemStatus,
  AgendaSummary,
  ReviewQueueItem,
  Space,
} from "@desk-v2/schema";
import type { AgendaRow } from "./agendaStore.js";

/** Snapshot budget for `DeskSnapshot.agenda` (the whole WS snapshot is capped at ~380 KB). */
export const AGENDA_SNAPSHOT_MAX_BYTES = 96 * 1024;
/** Done objectives stay visible in the 1.5.x Today's Agenda bridge for this long. */
export const AGENDA_BRIDGE_DONE_WINDOW_MS = 24 * 60 * 60 * 1000;

const ACTIVE: ReadonlySet<AgendaItemStatus> = new Set(["open", "in_progress", "waiting"]);

export function isActiveStatus(status: AgendaItemStatus): boolean {
  return ACTIVE.has(status);
}

export interface AgendaPrivacyView {
  /** Labels of the live Spaces, by workspace id. */
  readonly labels: ReadonlyMap<string, string>;
  /** Live Spaces that are sealed (`isSpacePrivateForRemote`). */
  readonly privateIds: ReadonlySet<string>;
  /** True when a file link target matches the user's `privacy.privatePathPatterns`. */
  readonly filePrivate?: (target: string) => boolean;
}

export function buildAgendaPrivacyView(
  spaces: ReadonlyArray<Space>,
  privateLive: ReadonlySet<string>,
  filePrivate?: (target: string) => boolean
): AgendaPrivacyView {
  return { labels: new Map(spaces.map((s) => [s.workspaceId, s.label])), privateIds: privateLive, filePrivate };
}

/**
 * Fail closed like `isSpacePrivateForRemote(undefined)`: a workspace that is sealed, or not live right now
 * (closed, Herdr offline, or just after a restart), counts as private, so its items never reach a locked
 * remote caller until the Space is seen live and unsealed.
 */
export function isWorkspacePrivate(view: AgendaPrivacyView, workspaceId: string): boolean {
  return view.privateIds.has(workspaceId) || !view.labels.has(workspaceId);
}

/** Live privacy of a stored row: explicit flag, private/absent Space, private/absent Space link, private file path. */
export function isRowLocal(row: Pick<AgendaRow, "localFlag" | "spaceId" | "links">, view: AgendaPrivacyView): boolean {
  if (row.localFlag) return true;
  if (row.spaceId !== null && isWorkspacePrivate(view, row.spaceId)) return true;
  return row.links.some(
    (l) =>
      (l.kind === "space" && isWorkspacePrivate(view, l.target)) ||
      (l.kind === "file" && view.filePrivate?.(l.target) === true)
  );
}

export function toAgendaItem(row: AgendaRow, view: AgendaPrivacyView, compact: boolean): AgendaItem {
  return {
    id: row.id,
    parentId: row.parentId,
    kind: row.kind,
    title: row.title,
    subtitle: row.subtitle,
    detailsMarkdown: compact ? null : row.detailsMarkdown,
    hasDetails: Boolean(row.detailsMarkdown),
    status: row.status,
    horizon: row.horizon,
    priority: row.priority,
    rank: row.rank,
    owner: row.owner,
    curator: row.curator,
    spaceId: row.spaceId,
    spaceLabel: row.spaceId ? view.labels.get(row.spaceId) ?? null : null,
    links: row.links.map((l) =>
      l.kind === "space" && view.labels.has(l.target) ? { ...l, label: view.labels.get(l.target)! } : l
    ),
    sourceRef: row.sourceRef,
    userEditedAt: row.userEditedAt,
    dismissedAt: row.dismissedAt,
    local: isRowLocal(row, view),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const STATUS_ORDER: Record<AgendaItemStatus, number> = {
  in_progress: 0,
  open: 1,
  waiting: 2,
  snoozed: 3,
  done: 4,
};
const HORIZON_ORDER = { today: 0, this_week: 1, later: 2 } as const;

function compareSiblings(a: AgendaRow, b: AgendaRow, byHorizon: boolean): number {
  const done = Number(a.status === "done") - Number(b.status === "done");
  if (done !== 0) return done;
  if (byHorizon) {
    const h = HORIZON_ORDER[a.horizon] - HORIZON_ORDER[b.horizon];
    if (h !== 0) return h;
  }
  if (a.rank !== b.rank) return a.rank - b.rank;
  const p = Number(a.priority !== "high") - Number(b.priority !== "high");
  if (p !== 0) return p;
  const s = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
  if (s !== 0) return s;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : 1;
}

export interface AgendaViewOptions {
  /** Include done objectives (and their sub-tasks). Done sub-tasks of a live objective are always included. */
  readonly includeDone?: boolean;
  /** Include dismissed (tombstoned) items. */
  readonly includeDismissed?: boolean;
  /** Snapshot projection: details bodies omitted (`hasDetails` kept) and a byte budget applied. */
  readonly compact?: boolean;
}

/** Ordered tree flattened as objective, its sub-tasks, next objective, ... */
export function orderedRows(rows: ReadonlyArray<AgendaRow>, opts: AgendaViewOptions): AgendaRow[][] {
  const visible = (r: AgendaRow) => opts.includeDismissed === true || r.dismissedAt === null;
  const children = new Map<string, AgendaRow[]>();
  const objectives: AgendaRow[] = [];
  for (const r of rows) {
    if (!visible(r)) continue;
    if (r.parentId === null) {
      if (r.status === "done" && opts.includeDone !== true) continue;
      objectives.push(r);
    } else {
      const list = children.get(r.parentId);
      if (list) list.push(r);
      else children.set(r.parentId, [r]);
    }
  }
  objectives.sort((a, b) => compareSiblings(a, b, true));
  return objectives.map((o) => [o, ...(children.get(o.id) ?? []).sort((a, b) => compareSiblings(a, b, false))]);
}

export function summarizeAgendaItems(items: ReadonlyArray<AgendaItem>, truncated = false): AgendaSummary {
  let openObjectiveCount = 0;
  let openSubtaskCount = 0;
  for (const it of items) {
    if (it.dismissedAt !== null || !isActiveStatus(it.status)) continue;
    if (it.kind === "objective") openObjectiveCount++;
    else openSubtaskCount++;
  }
  return {
    version: 2,
    openObjectiveCount,
    openSubtaskCount,
    items,
    ...(truncated ? { truncated: true } : {}),
  };
}

export function buildAgendaSummary(
  rows: ReadonlyArray<AgendaRow>,
  view: AgendaPrivacyView,
  opts: AgendaViewOptions
): AgendaSummary {
  const groups = orderedRows(rows, opts);
  const compact = opts.compact === true;
  const items: AgendaItem[] = [];
  let bytes = 0;
  let truncated = false;
  for (const group of groups) {
    const mapped = group.map((r) => toAgendaItem(r, view, compact));
    if (compact) {
      const groupBytes = Buffer.byteLength(JSON.stringify(mapped), "utf8");
      if (bytes + groupBytes > AGENDA_SNAPSHOT_MAX_BYTES) {
        truncated = true;
        break;
      }
      bytes += groupBytes;
    }
    items.push(...mapped);
  }
  return summarizeAgendaItems(items, truncated);
}

function bridgeStatus(row: AgendaRow): ReviewQueueItem["status"] {
  if (row.dismissedAt !== null) return "dismissed";
  return row.status === "done" ? "done" : "open";
}

/**
 * Desk 1.5.0/1.5.1 bridge: today's Agenda v2 objectives as legacy `ReviewQueueItem`s (source `manual`, kind `task`),
 * so existing clients show Chief-of-Staff objectives in Today's Agenda before nested sub-task UI ships.
 * Snoozed objectives are hidden; done objectives stay visible for 24 hours.
 */
export function projectAgendaToReviewQueue(
  rows: ReadonlyArray<AgendaRow>,
  view: AgendaPrivacyView,
  nowMs: number,
  includeDismissed: boolean
): ReviewQueueItem[] {
  // A 1.5.x dismiss/delete cascades to sub-tasks, so an objective with any private sub-task is itself treated
  // as local there: locked remote callers then neither see it nor (via the review-queue routes) cascade into it.
  const privateChildParents = new Set<string>();
  for (const row of rows) {
    if (row.parentId !== null && toAgendaItem(row, view, true).local) privateChildParents.add(row.parentId);
  }
  const out: ReviewQueueItem[] = [];
  for (const row of rows) {
    if (row.parentId !== null || row.horizon !== "today" || row.status === "snoozed") continue;
    if (row.dismissedAt !== null && !includeDismissed) continue;
    if (row.status === "done" && row.dismissedAt === null) {
      const doneAt = Date.parse(row.updatedAt);
      if (!Number.isFinite(doneAt) || nowMs - doneAt > AGENDA_BRIDGE_DONE_WINDOW_MS) continue;
    }
    const item = toAgendaItem(row, view, true);
    const file = row.links.find((l) => l.kind === "file");
    const url = row.links.find((l) => l.kind === "url" || (l.kind === "linear" && /^https?:\/\//i.test(l.target)));
    out.push({
      id: row.id,
      title: row.title,
      subtitle: row.subtitle,
      kind: "task",
      source: "manual",
      status: bridgeStatus(row),
      priority: row.priority,
      spaceId: row.spaceId,
      spaceLabel: item.spaceLabel,
      linkPath: file?.target ?? null,
      externalUrl: url?.target ?? null,
      updatedAt: row.updatedAt,
      local: item.local || privateChildParents.has(row.id),
    });
  }
  return out;
}
