import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Schema } from "effect";
import {
  CALENDAR_MAX_ENTRIES,
  CalendarEntry,
  SettledSpace,
  type CalendarResponse,
  type Space,
  type SpaceInboxSummary,
  type SpaceOutcome,
} from "@desk-v2/schema";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import { createDocStore } from "../store/docStore.js";
import { SettleBaseline, settleBaseline, wakeReason, type InboxFleet } from "./wakeRules.js";

/** A Space that no read has shown for this long is closed, and its row goes. */
const FORGET_AFTER_MS = 24 * 60 * 60 * 1000;

/** What Desk remembers about one Herdr workspace. The id stays when a Space is renamed. */
const InboxRow = Schema.Struct({
  workspaceId: Schema.String,
  spaceKey: Schema.String,
  isAthena: Schema.Boolean,
  /** Null until a person pins or unpins it. */
  pinned: Schema.NullOr(Schema.Boolean),
  /** When the current stretch of work began. It becomes the start of the next calendar entry. */
  activeSince: Schema.String,
  settled: Schema.NullOr(Schema.Struct({ ...SettledSpace.fields, baseline: SettleBaseline })),
  /** The entry of the last settle, so that settling twice on one day extends it. */
  lastEntryId: Schema.NullOr(Schema.String),
  goneSince: Schema.NullOr(Schema.Number),
});
type InboxRow = typeof InboxRow.Type;

export interface SpaceInbox {
  /** Give it every good read of the fleet. Wakes settled Spaces on which something new happened. */
  readonly observe: (fleet: InboxFleet) => void;
  readonly getSummary: () => SpaceInboxSummary;
  /** Takes the Space out of the inbox and writes the calendar entry. Never touches its agent or terminal. */
  readonly settle: (
    space: Space,
    outcome: SpaceOutcome,
    fleet: InboxFleet,
    /** True for a locked remote caller. */
    locked?: boolean
  ) => { readonly entry: CalendarEntry };
  /** False when the Space was not settled. */
  readonly wake: (workspaceId: string) => boolean;
  readonly setPinned: (space: Space, pinned: boolean) => void;
  /** Entries that touch the range (in ms), oldest start first. */
  readonly listCalendar: (
    range: { readonly from: number; readonly to: number },
    maySee?: (entry: CalendarEntry) => boolean
  ) => Omit<CalendarResponse, "ok" | "error">;
  readonly getCalendarEntry: (id: string) => CalendarEntry | null;
  readonly setCalendarOutcome: (id: string, outcome: SpaceOutcome) => CalendarEntry | null;
  readonly removeCalendarEntry: (id: string) => boolean;
}

export function createSpaceInbox(opts: {
  /** The shared `desk-v2.db`, or null to keep everything in memory. */
  readonly db: DatabaseSync | null;
  readonly clock?: () => number;
  /** The open agenda objective of a Space, for the jump from the calendar. */
  readonly findAgendaItem?: (space: Space) => string | null;
  /**
   * Runs after a Space was saved as finished; a failure here does not undo the settle. `lockedFleet` is
   * given when a locked remote caller settled it, to tell what is hidden from them.
   */
  readonly onFinished?: (space: Space, lockedFleet?: InboxFleet) => void;
}): SpaceInbox {
  const clock = opts.clock ?? Date.now;
  const rows = createDocStore(opts.db, "space_inbox", InboxRow);
  const calendar = createDocStore(opts.db, "calendar_entries", CalendarEntry);
  // Starts at the clock, so it is also higher than anything an app saw before a restart.
  let calendarRevision = clock();
  const calendarChanged = () => {
    calendarRevision = Math.max(calendarRevision + 1, clock());
  };

  const save = (row: InboxRow): InboxRow => {
    rows.put(row.workspaceId, row);
    return row;
  };

  const newRow = (space: Space): InboxRow => {
    const oldest = Math.min(clock(), ...space.feed.map((f) => Date.parse(f.at)).filter(Number.isFinite));
    return {
      workspaceId: space.workspaceId,
      spaceKey: space.spaceKey,
      isAthena: space.isAthena,
      pinned: null,
      activeSince: new Date(oldest).toISOString(),
      settled: null,
      lastEntryId: null,
      goneSince: null,
    };
  };

  /** The row of a live Space, brought up to date. */
  const rowOf = (space: Space): InboxRow => {
    const row = rows.get(space.workspaceId);
    // Herdr gave the id of a closed workspace to another one.
    if (!row || (row.goneSince !== null && row.spaceKey !== space.spaceKey)) return save(newRow(space));
    if (row.goneSince === null && row.spaceKey === space.spaceKey && row.isAthena === space.isAthena) return row;
    return save({
      ...row,
      goneSince: null,
      isAthena: space.isAthena,
      spaceKey: space.spaceKey,
      settled: row.settled && { ...row.settled, spaceKey: space.spaceKey },
    });
  };

  const wakeRow = (row: InboxRow): void => {
    save({ ...row, settled: null, activeSince: new Date(clock()).toISOString() });
  };

  /** A Space that was sealed later hides its history too, also after it is closed and cannot be asked any more. */
  const sealEntries = (workspaceId: string): void => {
    const open = calendar.list().filter((entry) => entry.workspaceId === workspaceId && !entry.local);
    for (const entry of open) calendar.put(entry.id, { ...entry, local: true });
    if (open.length > 0) calendarChanged();
  };

  const sameDay = (iso: string, ms: number): boolean => new Date(iso).toDateString() === new Date(ms).toDateString();

  return {
    observe(fleet) {
      const live = new Set(fleet.spaces.map((s) => s.workspaceId));
      for (const space of fleet.spaces) {
        const row = rowOf(space);
        if (row.lastEntryId !== null && isSpacePrivateForRemote(space)) sealEntries(row.workspaceId);
        if (row.settled && wakeReason(row.settled.baseline, Date.parse(row.settled.settledAt), space, fleet)) wakeRow(row);
      }
      if (live.size === 0) return;
      const now = clock();
      for (const row of rows.list()) {
        if (live.has(row.workspaceId)) continue;
        if (row.goneSince === null) save({ ...row, goneSince: now });
        else if (now - row.goneSince > FORGET_AFTER_MS) rows.remove(row.workspaceId);
      }
    },

    getSummary() {
      const all = rows.list();
      return {
        version: 1,
        pinnedWorkspaceIds: all.filter((r) => r.pinned ?? r.isAthena).map((r) => r.workspaceId),
        settled: all.flatMap(({ settled }) => {
          if (!settled) return [];
          const { baseline: _baseline, ...shown } = settled;
          return [shown];
        }),
        calendarRevision,
      };
    },

    settle(space, outcome, fleet, locked = false) {
      const row = rowOf(space);
      const now = clock();
      const nowIso = new Date(now).toISOString();
      const last = row.lastEntryId ? calendar.get(row.lastEntryId) : undefined;
      const local = isSpacePrivateForRemote(space);
      // A sealed entry is never changed through a Space that is public now: that one gets its own.
      const sealed = !local && last?.local === true;
      const extended = last && !sealed && (row.settled !== null || sameDay(last.endAt, now)) ? last : undefined;
      const began = sealed && last.endAt > row.activeSince ? last.endAt : row.activeSince;
      const entry: CalendarEntry = {
        id: extended?.id ?? `cal-${crypto.randomBytes(6).toString("hex")}`,
        workspaceId: space.workspaceId,
        spaceKey: space.spaceKey,
        label: space.label,
        outcome,
        startAt: extended?.startAt ?? began,
        // Changing the outcome of a Space that is settled already is not more work on it.
        endAt: row.settled && extended ? extended.endAt : nowIso,
        // A finished Space has no open objective left, so settling it again keeps the link it had.
        agendaItemId: opts.findAgendaItem?.(space) ?? extended?.agendaItemId ?? null,
        local,
        updatedAt: nowIso,
      };
      calendar.put(entry.id, entry);
      try {
        save({
          ...row,
          lastEntryId: entry.id,
          settled: {
            workspaceId: space.workspaceId,
            spaceKey: space.spaceKey,
            outcome,
            settledAt: nowIso,
            entryId: entry.id,
            baseline: settleBaseline(space, fleet),
          },
        });
      } catch (err) {
        if (extended) calendar.put(extended.id, extended);
        else calendar.remove(entry.id);
        throw err;
      }
      calendarChanged();
      if (outcome === "finished") {
        try {
          opts.onFinished?.(space, locked ? fleet : undefined);
        } catch (err) {
          console.warn(`[desk-server] inbox: ${String(err)}`);
        }
      }
      return { entry };
    },

    wake(workspaceId) {
      const row = rows.get(workspaceId);
      if (!row?.settled) return false;
      wakeRow(row);
      return true;
    },

    setPinned(space, pinned) {
      save({ ...rowOf(space), pinned });
    },

    listCalendar({ from, to }, maySee = () => true) {
      const hits = calendar
        .list()
        .filter((e) => Date.parse(e.endAt) >= from && Date.parse(e.startAt) < to && maySee(e))
        .sort((a, b) => a.startAt.localeCompare(b.startAt) || a.id.localeCompare(b.id));
      // When there are too many, the newest ones are the ones a person looks for.
      const entries = hits.slice(-CALENDAR_MAX_ENTRIES);
      return { revision: calendarRevision, entries, ...(entries.length < hits.length ? { truncated: true } : {}) };
    },

    getCalendarEntry: (id) => calendar.get(id) ?? null,

    setCalendarOutcome(id, outcome) {
      const entry = calendar.get(id);
      if (!entry) return null;
      const next = { ...entry, outcome, updatedAt: new Date(clock()).toISOString() };
      calendar.put(id, next);
      const row = rows.list().find((r) => r.settled?.entryId === id);
      if (row?.settled) save({ ...row, settled: { ...row.settled, outcome } });
      calendarChanged();
      return next;
    },

    removeCalendarEntry(id) {
      if (!calendar.remove(id)) return false;
      calendarChanged();
      return true;
    },
  };
}
