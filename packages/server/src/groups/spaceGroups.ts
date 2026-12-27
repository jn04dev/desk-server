import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Schema } from "effect";
import {
  SPACE_GROUPS_MAX,
  SpaceGroup,
  SpaceGroupAssignment,
  type GroupActor,
  type Space,
  type SpaceGroupsSummary,
} from "@desk-v2/schema";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import { createDocStore } from "../store/docStore.js";
import { redactSpaceGroupsForRemote } from "./redaction.js";
import type { SpaceGroupsConfig } from "./spaceGroupsConfig.js";
import { cleanGroupName, groupSlug, suggestGroup } from "./suggestGroup.js";

/** The place of a closed Space is kept this long, for when it is opened again under its name. */
const FORGET_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

const GroupRow = Schema.Struct({
  ...SpaceGroup.fields,
  sortOrder: Schema.Number,
  category: Schema.NullOr(Schema.String),
  /** The key of the Space that the name was made for. When that one turns private, so does the name. */
  namedFor: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
type GroupRow = typeof GroupRow.Type;

/** One row for each Space key. */
const PlaceRow = Schema.Struct({
  ...SpaceGroupAssignment.fields,
  updatedAt: Schema.String,
  goneSince: Schema.NullOr(Schema.Number),
});
type PlaceRow = typeof PlaceRow.Type;

/** A name that a person deleted. Neither Desk nor an agent makes that group again. */
const DeletedName = Schema.Struct({ slug: Schema.String, at: Schema.String });

/**
 * `kept`: a person placed this Space. `deleted`: a person deleted the group with this name. `missing`: there is
 * no such group, as far as the caller may know.
 */
export type GroupRefusal = "kept" | "deleted" | "missing" | "taken" | "invalid" | "full";
export type GroupResult =
  | { readonly ok: true; readonly group: SpaceGroup | null }
  | { readonly ok: false; readonly reason: GroupRefusal };

/** The public workspaces, when the caller is a locked remote device. Undefined: the caller may see everything. */
type LockedTo = ReadonlySet<string> | undefined;

export interface SpaceGroups {
  /** Give it every good read of the fleet. Follows renamed and closed Spaces and sorts the ones nobody placed. */
  readonly observe: (spaces: ReadonlyArray<Space>) => void;
  readonly getSummary: () => SpaceGroupsSummary;
  /** Makes a group for a person and, with `space`, puts that Space into it. */
  readonly create: (name: string, opts?: { readonly space?: Space; readonly lockedTo?: LockedTo }) => GroupResult;
  /** Renames the group, puts it in front of `beforeId` (null: at the end), or both. When refused, nothing changes. */
  readonly update: (
    id: string,
    change: { readonly name?: string; readonly beforeId?: string | null },
    lockedTo?: LockedTo
  ) => GroupResult;
  /** Ungroups the Spaces of the group and removes it. A locked caller leaves its private Spaces where they are. */
  readonly remove: (id: string, lockedTo?: LockedTo) => boolean;
  readonly assign: (space: Space, groupId: string | null, by: GroupActor, lockedTo?: LockedTo) => GroupResult;
  /** For an agent: the group with this name, which is made when it is missing. */
  readonly assignByName: (space: Space, name: string) => GroupResult;
  /** Forgets where the Space was put, and lets Desk choose at once. */
  readonly reset: (space: Space, by: GroupActor) => GroupResult;
}

export function createSpaceGroups(opts: {
  /** The shared `desk-v2.db`, or null to keep everything in memory. */
  readonly db: DatabaseSync | null;
  readonly config: SpaceGroupsConfig;
  readonly clock?: () => number;
}): SpaceGroups {
  const { autoAssign, categories } = opts.config;
  const clock = opts.clock ?? Date.now;
  const groups = createDocStore(opts.db, "space_groups", GroupRow);
  const places = createDocStore(opts.db, "space_group_assignments", PlaceRow);
  const deletedNames = createDocStore(opts.db, "space_group_deleted_names", DeletedName);

  /** The public workspaces of the last read. */
  let publicIds: ReadonlySet<string> = new Set();

  const nowIso = () => new Date(clock()).toISOString();
  const refuse = (reason: GroupRefusal): GroupResult => ({ ok: false, reason });
  const inOrder = (): GroupRow[] =>
    [...groups.list()].sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const shown = ({ id, name, createdBy, privacy }: GroupRow): SpaceGroup => ({ id, name, createdBy, privacy });

  const getSummary = (): SpaceGroupsSummary => ({
    version: 1,
    groups: inOrder().map(shown),
    assignments: places
      .list()
      .filter((p) => p.goneSince === null)
      .map(({ workspaceId, spaceKey, groupId, assignedBy }) => ({ workspaceId, spaceKey, groupId, assignedBy })),
  });

  /** The groups that the caller may know of. */
  const visibleTo = (lockedTo: LockedTo): GroupRow[] => {
    if (!lockedTo) return inOrder();
    const ids = new Set(redactSpaceGroupsForRemote(getSummary(), lockedTo, false)!.groups.map((g) => g.id));
    return inOrder().filter((g) => ids.has(g.id));
  };

  const addGroup = (row: Pick<GroupRow, "name" | "createdBy" | "privacy" | "category" | "namedFor">): GroupRow => {
    const at = nowIso();
    const last = inOrder().at(-1)?.sortOrder ?? -1;
    const group: GroupRow = { ...row, id: `grp-${crypto.randomBytes(6).toString("hex")}`, sortOrder: last + 1, createdAt: at, updatedAt: at };
    groups.put(group.id, group);
    return group;
  };

  const place = (space: Pick<Space, "workspaceId" | "spaceKey">, groupId: string | null, assignedBy: GroupActor): void =>
    places.put(space.spaceKey, {
      workspaceId: space.workspaceId,
      spaceKey: space.spaceKey,
      groupId,
      assignedBy,
      updatedAt: nowIso(),
      goneSince: null,
    });

  /** The one rule that nothing may break: only a person changes what a person chose. */
  const isKept = (space: Space, by: GroupActor): boolean =>
    by === "agent" && places.get(space.spaceKey)?.assignedBy === "user";

  /** Sorts a Space that nobody placed. */
  const sortSpace = (space: Space): GroupRow | null => {
    if (!autoAssign || space.isAthena) return null;
    const isPrivate = isSpacePrivateForRemote(space);
    // A public Space never leads into a group that is hidden from a locked phone.
    // It may still make a group visible that holds none so far, and with it a name that a person typed over the
    // name of the category. So such a group is found by its own name only.
    const visible = new Set(visibleTo(publicIds).map((g) => g.id));
    const open = inOrder()
      .filter((g) => isPrivate || g.privacy !== "private")
      .map((g) => (isPrivate || visible.has(g.id) ? g : { ...g, category: null }));
    const pane = space.panes.find((p) => p.paneId === space.primaryPaneId) ?? space.panes[0];
    const hit = suggestGroup({ label: space.label, folder: pane?.cwd ?? null }, open, categories);
    if (!hit) return null;
    let group: GroupRow | undefined;
    if ("groupId" in hit) {
      group = groups.get(hit.groupId);
    } else {
      const slug = groupSlug(hit.category);
      const isTaken = groups.list().some((g) => g.category === slug || groupSlug(g.name) === slug);
      // A new group would tell that this private Space is there.
      if (isPrivate || isTaken || deletedNames.get(slug) || groups.list().length >= SPACE_GROUPS_MAX) return null;
      group = addGroup({ name: hit.category, createdBy: "agent", privacy: "members", category: slug, namedFor: null });
    }
    if (!group) return null;
    place(space, group.id, "agent");
    return group;
  };

  /** Finds the row of a live Space again after a rename, a restart of Herdr, or when it was closed for a while. */
  const followSpace = (space: Space, liveKeys: ReadonlySet<string>): void => {
    const renamed = places
      .list()
      .find((p) => p.workspaceId === space.workspaceId && p.goneSince === null && !liveKeys.has(p.spaceKey));
    if (renamed) {
      places.put(space.spaceKey, { ...renamed, spaceKey: space.spaceKey });
      places.remove(renamed.spaceKey);
      for (const g of groups.list()) {
        if (g.namedFor === renamed.spaceKey) groups.put(g.id, { ...g, namedFor: space.spaceKey });
      }
      return;
    }
    const row = places.get(space.spaceKey);
    if (row && (row.workspaceId !== space.workspaceId || row.goneSince !== null)) {
      places.put(row.spaceKey, { ...row, workspaceId: space.workspaceId, goneSince: null });
    }
  };

  /** A name made for a Space that is private now is hidden from here on, whatever else stands in the group. */
  const sealNames = (spaces: ReadonlyArray<Space>): void => {
    const privateKeys = new Set(spaces.filter(isSpacePrivateForRemote).map((s) => s.spaceKey));
    for (const g of groups.list()) {
      if (g.namedFor !== null && privateKeys.has(g.namedFor)) groups.put(g.id, { ...g, privacy: "private", namedFor: null });
    }
  };

  return {
    observe(spaces) {
      if (spaces.length === 0) return;
      publicIds = new Set(spaces.filter((s) => !isSpacePrivateForRemote(s)).map((s) => s.workspaceId));
      const liveKeys = new Set(spaces.map((s) => s.spaceKey));
      const seen = new Set<string>();
      for (const space of spaces) {
        // Two Spaces with one name have one key: the first one counts.
        if (seen.has(space.spaceKey)) continue;
        seen.add(space.spaceKey);
        followSpace(space, liveKeys);
      }
      const now = clock();
      for (const row of places.list()) {
        if (liveKeys.has(row.spaceKey)) continue;
        if (row.goneSince === null) places.put(row.spaceKey, { ...row, goneSince: now });
        else if (now - row.goneSince > FORGET_AFTER_MS) places.remove(row.spaceKey);
      }
      sealNames(spaces);
      // In a fixed order, so that new groups get the same places whatever the order of the read.
      const unplaced = spaces.filter((s) => !places.get(s.spaceKey));
      for (const space of unplaced.sort((a, b) => a.number - b.number || a.label.localeCompare(b.label))) {
        if (!places.get(space.spaceKey)) sortSpace(space);
      }
    },

    getSummary,

    create(rawName, { space, lockedTo } = {}) {
      const name = cleanGroupName(rawName);
      if (!name) return refuse("invalid");
      const slug = groupSlug(name);
      if (visibleTo(lockedTo).some((g) => groupSlug(g.name) === slug)) return refuse("taken");
      if (groups.list().length >= SPACE_GROUPS_MAX) return refuse("full");
      const isPrivate = space !== undefined && isSpacePrivateForRemote(space);
      const group = addGroup({
        name,
        createdBy: "user",
        privacy: isPrivate ? "private" : lockedTo ? "public" : "members",
        category: null,
        namedFor: space?.spaceKey ?? null,
      });
      deletedNames.remove(slug);
      if (space) place(space, group.id, "user");
      return { ok: true, group: shown(group) };
    },

    update(id, { name: rawName, beforeId }, lockedTo) {
      const visible = visibleTo(lockedTo);
      const group = visible.find((g) => g.id === id);
      // Everything is checked before anything is written.
      if (!group || (typeof beforeId === "string" && !visible.some((g) => g.id === beforeId))) return refuse("missing");
      let next = group;
      if (rawName !== undefined) {
        const name = cleanGroupName(rawName);
        if (!name) return refuse("invalid");
        const slug = groupSlug(name);
        if (visible.some((g) => g.id !== id && groupSlug(g.name) === slug)) return refuse("taken");
        // A name typed where private things are open is no longer the one that the locked phone typed.
        const privacy = group.privacy === "public" && !lockedTo ? "members" : group.privacy;
        next = { ...group, name, privacy, updatedAt: nowIso() };
        groups.put(id, next);
        deletedNames.remove(slug);
      }
      if (beforeId !== undefined && beforeId !== id) {
        const rest = inOrder().filter((g) => g.id !== id);
        const at = beforeId === null ? rest.length : rest.findIndex((g) => g.id === beforeId);
        [...rest.slice(0, at), next, ...rest.slice(at)].forEach((g, sortOrder) => {
          if (g.sortOrder !== sortOrder) groups.put(g.id, { ...g, sortOrder, updatedAt: nowIso() });
        });
      }
      return { ok: true, group: shown(next) };
    },

    remove(id, lockedTo) {
      const group = visibleTo(lockedTo).find((g) => g.id === id);
      if (!group) return false;
      for (const slug of new Set([groupSlug(group.name), group.category])) {
        if (slug !== null) deletedNames.put(slug, { slug, at: nowIso() });
      }
      let holdsPrivate = false;
      for (const row of places.list().filter((p) => p.groupId === id)) {
        if (row.goneSince !== null) places.remove(row.spaceKey);
        else if (lockedTo && !lockedTo.has(row.workspaceId)) holdsPrivate = true;
        else place(row, null, "agent");
      }
      // For the phone the group is gone. The private Spaces it could not see keep theirs.
      if (holdsPrivate) groups.put(id, { ...group, privacy: "private", updatedAt: nowIso() });
      else groups.remove(id);
      return true;
    },

    assign(space, groupId, by, lockedTo) {
      if (isKept(space, by)) return refuse("kept");
      const group = groupId === null ? null : visibleTo(lockedTo).find((g) => g.id === groupId);
      if (group === undefined) return refuse("missing");
      place(space, groupId, by);
      return { ok: true, group: group && shown(group) };
    },

    assignByName(space, rawName) {
      if (isKept(space, "agent")) return refuse("kept");
      const name = cleanGroupName(rawName);
      if (!name) return refuse("invalid");
      const slug = groupSlug(name);
      const isPrivate = isSpacePrivateForRemote(space);
      const sameName = inOrder().filter((g) => groupSlug(g.name) === slug);
      // A public Space goes to the group a locked phone can see. A second one next to a hidden group would tell its name.
      let group = isPrivate ? sameName[0] : (sameName.find((g) => g.privacy !== "private") ?? sameName[0]);
      // Deleted on a locked phone: what is left of that group is only for the private Spaces in it.
      if (deletedNames.get(slug) && (!group || (!isPrivate && group.privacy === "private"))) return refuse("deleted");
      if (!group) {
        if (groups.list().length >= SPACE_GROUPS_MAX) return refuse("full");
        const privacy = isPrivate ? "private" : "members";
        group = addGroup({ name, createdBy: "agent", privacy, category: null, namedFor: space.spaceKey });
      }
      place(space, group.id, "agent");
      return { ok: true, group: shown(group) };
    },

    reset(space, by) {
      if (isKept(space, by)) return refuse("kept");
      places.remove(space.spaceKey);
      const group = sortSpace(space);
      return { ok: true, group: group && shown(group) };
    },
  };
}
