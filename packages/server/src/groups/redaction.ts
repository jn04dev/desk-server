import type { SpaceGroupsSummary } from "@desk-v2/schema";

/**
 * A locked remote caller sees the public Spaces and the groups they stand in. Any other group is left out as if
 * it did not exist, also where one of its public Spaces stands in it, so nobody can tell that there is one.
 */
export function redactSpaceGroupsForRemote(
  summary: SpaceGroupsSummary | null | undefined,
  publicIds: ReadonlySet<string>,
  allowLocalSpaces: boolean
): SpaceGroupsSummary | null | undefined {
  if (allowLocalSpaces || !summary) return summary;
  const open = summary.assignments.filter((a) => publicIds.has(a.workspaceId));
  const withPublicSpace = new Set(open.map((a) => a.groupId));
  const groups = summary.groups.filter(
    (g) => g.privacy === "public" || (g.privacy === "members" && withPublicSpace.has(g.id))
  );
  const shown = new Set<string | null>([null, ...groups.map((g) => g.id)]);
  return { version: 1, groups, assignments: open.filter((a) => shown.has(a.groupId)) };
}
