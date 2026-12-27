/**
 * Two-way Agenda sync over each host's own `/api/agenda`, matched by `sourceRef`.
 * Items the server marks private, dismissed items and items without a `sourceRef` never sync.
 * Nothing is ever deleted, and the server's own protection of human edits still applies.
 */
import crypto from "node:crypto";
import type { AgendaItem, AgendaLink, Space } from "@desk-v2/schema";
import { spaceKey } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import { loopbackJson } from "./localDesk.js";

export interface SharedAgendaItem {
  readonly sourceRef: string;
  readonly parentRef: string | null;
  readonly title: string;
  readonly subtitle: string | null;
  readonly detailsMarkdown: string | null;
  readonly status: AgendaItem["status"];
  readonly horizon: AgendaItem["horizon"];
  readonly priority: AgendaItem["priority"];
  readonly rank: number;
  readonly curator: string | null;
  /** Web and Linear links only: file paths and Space ids mean nothing on another host. */
  readonly links: ReadonlyArray<Pick<AgendaLink, "kind" | "label" | "target">>;
  readonly spaceLabel: string | null;
  /** Labels of the Spaces the item links to. Space ids differ per host, so links are rebuilt by label. */
  readonly linkedSpaceLabels: ReadonlyArray<string>;
  /** The latest change was a person's. A later agent edit, forced or not, does not count as one. */
  readonly byPerson: boolean;
  readonly updatedAt: string;
}

export type AgendaHashes = Readonly<Record<string, string>>;

const portableLinks = (links: ReadonlyArray<AgendaLink>) =>
  links.filter((l) => l.kind === "url" || l.kind === "linear").map(({ kind, label, target }) => ({ kind, label, target }));

/**
 * True for an item assigned or linked to a Space whose key is withheld (private or excluded on either
 * host). The server fills in a live Space's label on both, and marks an item local when its Space is gone.
 */
function tiedTo(withheld: ReadonlySet<string>): (i: AgendaItem) => boolean {
  return (i) =>
    (i.spaceLabel !== null && withheld.has(spaceKey(i.spaceLabel))) ||
    i.links.some((l) => l.kind === "space" && withheld.has(spaceKey(l.label)));
}

export function shareableAgendaItems(
  items: ReadonlyArray<AgendaItem>,
  withheld: ReadonlySet<string>
): SharedAgendaItem[] {
  const tied = tiedTo(withheld);
  const shareable = (i: AgendaItem) =>
    i.local === false && i.dismissedAt === null && Boolean(i.sourceRef) && !tied(i);
  const byId = new Map(items.map((i) => [i.id, i]));
  const out: SharedAgendaItem[] = [];
  for (const item of items) {
    if (!shareable(item)) continue;
    const parent = item.parentId ? byId.get(item.parentId) : null;
    if (item.parentId && !(parent && shareable(parent))) continue;
    out.push({
      sourceRef: item.sourceRef!,
      parentRef: parent?.sourceRef ?? null,
      title: item.title,
      subtitle: item.subtitle,
      detailsMarkdown: item.detailsMarkdown,
      status: item.status,
      horizon: item.horizon,
      priority: item.priority,
      rank: item.rank,
      curator: item.curator,
      links: portableLinks(item.links),
      spaceLabel: item.spaceLabel,
      linkedSpaceLabels: item.links.filter((l) => l.kind === "space").map((l) => l.label),
      byPerson: item.userEditedAt !== null && item.userEditedAt === item.updatedAt,
      updatedAt: item.updatedAt,
    });
  }
  // Objectives first, so a sub-task's parent exists by the time it is written.
  return out.sort((a, b) => Number(a.parentRef !== null) - Number(b.parentRef !== null));
}

/**
 * Space ties are part of the content: a new one must reach the other host, or its copy would miss the
 * Space's privacy. Ties are only ever added or moved there, so a removed one comes back on the next run.
 */
export function contentHash(i: SharedAgendaItem): string {
  const fields = [
    i.title, i.subtitle, i.detailsMarkdown, i.status, i.horizon, i.priority, i.rank, i.parentRef, i.curator,
    i.links.map((l) => [l.kind, l.label, l.target]),
    i.spaceLabel === null ? null : spaceKey(i.spaceLabel),
    [...new Set(i.linkedSpaceLabels.map(spaceKey))].sort(),
  ];
  return crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

/**
 * Three-way merge against the hashes of the last sync: the side that changed wins, and only when both
 * changed does the newer `updatedAt` decide. An item that was synced before and is now missing on one
 * side (deleted, dismissed or made private there) is left alone, so it is never brought back.
 */
export function planAgendaSync(
  mine: ReadonlyArray<SharedAgendaItem>,
  theirs: ReadonlyArray<SharedAgendaItem>,
  last: AgendaHashes
): { toMine: SharedAgendaItem[]; toTheirs: SharedAgendaItem[]; same: Record<string, string> } {
  const other = new Map(theirs.map((i) => [i.sourceRef, i]));
  const toMine: SharedAgendaItem[] = [];
  const toTheirs: SharedAgendaItem[] = [];
  const same: Record<string, string> = {};
  for (const a of mine) {
    const b = other.get(a.sourceRef);
    other.delete(a.sourceRef);
    if (!b) {
      if (!(a.sourceRef in last)) toTheirs.push(a);
      continue;
    }
    const ha = contentHash(a);
    const hb = contentHash(b);
    if (ha === hb) same[a.sourceRef] = ha;
    else if (last[a.sourceRef] === ha) toMine.push(b);
    else if (last[a.sourceRef] === hb) toTheirs.push(a);
    else if (Date.parse(b.updatedAt) > Date.parse(a.updatedAt)) toMine.push(b);
    else toTheirs.push(a);
  }
  for (const b of other.values()) if (!(b.sourceRef in last)) toMine.push(b);
  toMine.sort((a, b) => Number(a.parentRef !== null) - Number(b.parentRef !== null));
  return { toMine, toTheirs, same };
}

export async function readAgenda(port: number): Promise<AgendaItem[]> {
  const res = await loopbackJson(port, "GET", "/api/agenda?includeDone=1&includeDismissed=1");
  if (res.status !== 200 || !Array.isArray(res.json?.items)) {
    throw new Error(`could not read the Agenda (HTTP ${res.status})`);
  }
  return res.json.items as AgendaItem[];
}

/**
 * Writes incoming items to this host. Returns the hashes of those written in full. An item tied to Spaces,
 * by assignment or by link, is written only if each of them is open and public here, and it keeps those
 * ties: without them it would lose the Space's privacy on this host.
 */
export async function applyAgenda(
  port: number,
  incoming: ReadonlyArray<SharedAgendaItem>,
  spaces: ReadonlyArray<Space>,
  withheld: ReadonlySet<string>
): Promise<{ written: Record<string, string>; skipped: number }> {
  const written: Record<string, string> = {};
  let skipped = 0;
  if (incoming.length === 0) return { written, skipped };
  const current = new Map<string, AgendaItem>();
  for (const item of await readAgenda(port)) if (item.sourceRef) current.set(item.sourceRef, item);
  const openKeys = new Set(spaces.filter((s) => !isSpacePrivateForRemote(s)).map((s) => spaceKey(s.label)));
  const tied = tiedTo(withheld);
  const untouchable = (i: AgendaItem) => i.local !== false || i.dismissedAt !== null || tied(i);
  const refusedSpace = (label: string | null) =>
    label !== null && (withheld.has(spaceKey(label)) || !openKeys.has(spaceKey(label)));

  for (const item of incoming) {
    const existing = current.get(item.sourceRef);
    const parent = item.parentRef ? current.get(item.parentRef) : undefined;
    if (
      !Array.isArray(item.linkedSpaceLabels) ||
      [item.spaceLabel, ...item.linkedSpaceLabels].some(refusedSpace) ||
      (existing && untouchable(existing)) ||
      (item.parentRef && !(parent && !untouchable(parent)))
    ) {
      skipped++;
      continue;
    }
    const have = existing?.links ?? [];
    const linked = new Set(have.filter((l) => l.kind === "space").map((l) => spaceKey(l.label)));
    const spaceLinks = item.linkedSpaceLabels
      .filter((label) => !linked.has(spaceKey(label)))
      .map((label) => ({ kind: "space" as const, label, target: label }));
    const linksChanged = spaceLinks.length > 0 || JSON.stringify(portableLinks(have)) !== JSON.stringify(item.links);
    const keptLinks = have.filter((l) => l.kind === "file" || l.kind === "space");
    const retie =
      item.spaceLabel !== null &&
      (!existing?.spaceLabel || spaceKey(existing.spaceLabel) !== spaceKey(item.spaceLabel));
    const res = await loopbackJson(port, "POST", "/api/agenda/items", {
      sourceRef: item.sourceRef,
      parent: item.parentRef,
      title: item.title,
      subtitle: item.subtitle,
      detailsMarkdown: item.detailsMarkdown,
      status: item.status,
      horizon: item.horizon,
      priority: item.priority,
      rank: item.rank,
      curator: item.curator,
      ...(linksChanged ? { links: [...keptLinks, ...spaceLinks, ...item.links] } : {}),
      ...(retie ? { space: item.spaceLabel } : {}),
      actor: item.byPerson ? "user" : "agent",
    });
    const j = res.json;
    if (res.status >= 400 || !j?.ok || j.skippedByUserOverride || j.skippedTombstoned) {
      skipped++;
      continue;
    }
    written[item.sourceRef] = contentHash(item);
    if (j.item) current.set(item.sourceRef, j.item as AgendaItem);
  }
  return { written, skipped };
}
