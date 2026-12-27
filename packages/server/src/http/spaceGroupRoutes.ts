import type { Context, Hono } from "hono";
import {
  AssignSpaceGroupRequest,
  CreateSpaceGroupRequest,
  GROUP_NAME_MAX,
  SPACE_GROUPS_MAX,
  UpdateSpaceGroupRequest,
  type DeskSnapshot,
  type SpaceGroupsResponse,
} from "@desk-v2/schema";
import { redactSpaceGroupsForRemote } from "../groups/redaction.js";
import type { GroupRefusal, GroupResult, SpaceGroups } from "../groups/spaceGroups.js";
import { publicWorkspaceIds } from "../remotePrivacy.js";
import { readCaller, type CallerContext } from "./callerAccess.js";
import { HERDR_AWAY, UNPAIRED, findSpaceToChange, readBody, refuse, type Refusal } from "./spaceRequests.js";

const REFUSALS: Readonly<Record<GroupRefusal, Refusal>> = {
  kept: { status: 409, error: "A person chose where this Space goes. That choice stays. Do not retry." },
  deleted: { status: 409, error: "A person deleted the group with this name. Agents cannot make it again. Do not retry." },
  missing: { status: 404, error: "This group no longer exists." },
  taken: { status: 409, error: "A group with this name already exists." },
  invalid: { status: 400, error: `Use a name with 1 to ${GROUP_NAME_MAX} characters.` },
  full: { status: 409, error: `Desk keeps up to ${SPACE_GROUPS_MAX} groups. Delete one to make a new one.` },
};
const AGENT_LOCKED: Refusal = {
  status: 403,
  error: "This device is locked. Agents can sort Spaces only on the Mac itself or on an unlocked device.",
};

/**
 * Space group API on the local (8765) and remote (8766) listeners. None of these routes calls Herdr. For a
 * locked remote caller a hidden group does not exist, and nothing of a private Space changes. The caller is
 * checked after the body arrived.
 */
export function registerSpaceGroupRoutes(
  app: Hono,
  ctx: CallerContext & {
    readonly groups: SpaceGroups;
    readonly getSnapshot: () => DeskSnapshot;
    /** Sends the changed groups to every connected app. */
    readonly publish: () => void;
  }
): void {
  const { groups, getSnapshot, publish } = ctx;

  /** Reads what the caller may see now. A locked caller has to wait while nobody can tell what is private. */
  const access = (c: Context) => {
    const caller = readCaller(c, ctx);
    const snap = getSnapshot();
    const isUnlocked = caller.isUnlocked();
    const refusal = !caller.isPaired() ? UNPAIRED : !isUnlocked && !snap.herdrOnline ? HERDR_AWAY : null;
    return { caller, snap, isUnlocked, refusal, lockedTo: isUnlocked ? undefined : publicWorkspaceIds(snap) };
  };

  /** Runs one change, tells the apps, and answers with the groups as this caller may see them. */
  const change = (c: Context, run: () => GroupResult) => {
    c.header("Cache-Control", "private, no-store");
    try {
      const result = run();
      if (!result.ok) {
        const { status, error } = REFUSALS[result.reason];
        return c.json({ ok: false, error, ...(result.reason === "kept" ? { keptUserChoice: true } : {}) }, status);
      }
      publish();
      const { isUnlocked, snap } = access(c);
      const spaceGroups = redactSpaceGroupsForRemote(groups.getSummary(), publicWorkspaceIds(snap), isUnlocked);
      const group = result.group && spaceGroups?.groups.find((g) => g.id === result.group?.id);
      const res: SpaceGroupsResponse = { ok: true, ...(spaceGroups ? { spaceGroups } : {}), ...(group ? { group } : {}) };
      return c.json(res);
    } catch (err) {
      console.warn(`[desk-server] space groups: ${String(err)}`);
      return refuse(c, { status: 500, error: "Desk could not save this." });
    }
  };

  const orMissing = (done: boolean): GroupResult => (done ? { ok: true, group: null } : { ok: false, reason: "missing" });

  app.post("/api/space-groups", async (c) => {
    const body = await readBody(c, CreateSpaceGroupRequest);
    if (!body.ok) return refuse(c, body.refusal);
    const { caller, snap, lockedTo, refusal } = access(c);
    if (refusal) return refuse(c, refusal);
    if (body.value.spaceKey === undefined) return change(c, () => groups.create(body.value.name, { lockedTo }));
    const found = findSpaceToChange(body.value.spaceKey, snap, caller);
    if (!found.ok) return refuse(c, found.refusal);
    return change(c, () => groups.create(body.value.name, { space: found.space, lockedTo }));
  });

  app.patch("/api/space-groups/:id", async (c) => {
    const body = await readBody(c, UpdateSpaceGroupRequest);
    if (!body.ok) return refuse(c, body.refusal);
    const { lockedTo, refusal } = access(c);
    if (refusal) return refuse(c, refusal);
    const { name, beforeId } = body.value;
    const id = c.req.param("id");
    return change(c, () => {
      const renamed = name === undefined ? null : groups.rename(id, name, lockedTo);
      if (renamed && !renamed.ok) return renamed;
      return beforeId === undefined ? renamed! : orMissing(groups.move(id, beforeId, lockedTo));
    });
  });

  app.delete("/api/space-groups/:id", (c) => {
    const { lockedTo, refusal } = access(c);
    if (refusal) return refuse(c, refusal);
    return change(c, () => orMissing(groups.remove(c.req.param("id"), lockedTo)));
  });

  app.post("/api/spaces/:spaceKey/group", async (c) => {
    const body = await readBody(c, AssignSpaceGroupRequest);
    if (!body.ok) return refuse(c, body.refusal);
    const { caller, snap, lockedTo } = access(c);
    const found = findSpaceToChange(c.req.param("spaceKey"), snap, caller);
    if (!found.ok) return refuse(c, found.refusal);
    const { space } = found;
    const choice = body.value ?? { groupId: null, source: "user" as const };
    // The names an agent may not use would tell a locked phone which groups there are.
    if (choice.source === "agent" && lockedTo) return refuse(c, AGENT_LOCKED);
    return change(c, () => {
      if ("auto" in choice) return groups.reset(space, choice.source);
      if ("groupName" in choice) return groups.assignByName(space, choice.groupName);
      return groups.assign(space, choice.groupId, choice.source, lockedTo);
    });
  });
}
