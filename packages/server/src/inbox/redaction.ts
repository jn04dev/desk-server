import type { CalendarEntry, SpaceInboxSummary } from "@desk-v2/schema";
import { isLocalRecord } from "../privacy.js";

/** A locked remote caller learns nothing about what a person did with a private Space. */
export function redactInboxForRemote(
  inbox: SpaceInboxSummary | null | undefined,
  publicIds: ReadonlySet<string>,
  allowLocalSpaces: boolean
): SpaceInboxSummary | null | undefined {
  if (allowLocalSpaces || !inbox) return inbox;
  return {
    version: 1,
    pinnedWorkspaceIds: inbox.pinnedWorkspaceIds.filter((id) => publicIds.has(id)),
    settled: inbox.settled.filter((s) => publicIds.has(s.workspaceId)),
    calendarRevision: inbox.calendarRevision,
  };
}

/**
 * Whether a calendar entry is hidden from a locked remote caller. The Space of an old entry is often
 * closed, so an entry carries its own flag. A Space that is sealed now hides its older entries as well.
 */
export function isCalendarEntryPrivate(entry: CalendarEntry, privateIds: ReadonlySet<string>): boolean {
  return isLocalRecord(entry) || privateIds.has(entry.workspaceId);
}
