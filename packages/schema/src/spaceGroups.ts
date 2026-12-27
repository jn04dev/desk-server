import { Schema } from "effect";

/**
 * Space groups (JND-182): named groups that a person makes in the left rail, and which Space is in which one.
 * Agents and Desk itself may sort Spaces too, but never against a choice that a person made.
 */

export const GROUP_NAME_MAX = 40;
export const SPACE_GROUPS_MAX = 50;

/** Who made a group, or put a Space where it is. `agent` is also Desk itself, when it sorts a new Space. */
export const GroupActor = Schema.Literal("user", "agent");
export type GroupActor = typeof GroupActor.Type;

/**
 * Who may read the name of a group while private Spaces are locked. `members`: whoever sees a public Space
 * in it. `private`: nobody, as the name was made for a private Space. `public`: everybody.
 */
export const GroupPrivacy = Schema.Literal("members", "private", "public");
export type GroupPrivacy = typeof GroupPrivacy.Type;

export const SpaceGroup = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  createdBy: GroupActor,
  privacy: GroupPrivacy,
});
export type SpaceGroup = typeof SpaceGroup.Type;

export const SpaceGroupAssignment = Schema.Struct({
  workspaceId: Schema.String,
  spaceKey: Schema.String,
  /** Null: in no group, by choice. A Space that nobody placed has no assignment at all. */
  groupId: Schema.NullOr(Schema.String),
  assignedBy: GroupActor,
});
export type SpaceGroupAssignment = typeof SpaceGroupAssignment.Type;

export const SpaceGroupsSummary = Schema.Struct({
  version: Schema.Literal(1),
  /** In the order of the rail. */
  groups: Schema.Array(SpaceGroup),
  assignments: Schema.Array(SpaceGroupAssignment),
});
export type SpaceGroupsSummary = typeof SpaceGroupsSummary.Type;

/** `POST /api/space-groups`. With a `spaceKey` that Space goes into the new group. */
export const CreateSpaceGroupRequest = Schema.Struct({
  name: Schema.String,
  spaceKey: Schema.optional(Schema.String),
});

/** `PATCH /api/space-groups/:id`. `beforeId` moves the group in front of that one, null to the end. */
export const UpdateSpaceGroupRequest = Schema.Struct({
  name: Schema.optional(Schema.String),
  beforeId: Schema.optional(Schema.NullOr(Schema.String)),
}).pipe(Schema.filter((r) => r.name !== undefined || r.beforeId !== undefined));

/**
 * `POST /api/spaces/:spaceKey/group`: a group by id (null for none), a group by name that is made when it is
 * missing (agents only), or `auto` to let Desk choose again. A body of `null` is a person who ungroups the Space.
 */
export const AssignSpaceGroupRequest = Schema.NullOr(
  Schema.Union(
    Schema.Struct({ auto: Schema.Literal(true), source: GroupActor }),
    Schema.Struct({ groupName: Schema.String, source: Schema.Literal("agent") }),
    Schema.Struct({ groupId: Schema.NullOr(Schema.String), source: GroupActor })
  )
);
export type AssignSpaceGroupRequest = typeof AssignSpaceGroupRequest.Type;

export const SpaceGroupsResponse = Schema.Struct({
  ok: Schema.Boolean,
  spaceGroups: Schema.optional(SpaceGroupsSummary),
  /** The new group, or the one that the Space is in now. */
  group: Schema.optional(SpaceGroup),
  /** An agent was refused, because a person placed this Space. */
  keptUserChoice: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
});
export type SpaceGroupsResponse = typeof SpaceGroupsResponse.Type;
