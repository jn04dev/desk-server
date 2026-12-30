import type { Context, Hono } from "hono";
import {
  CalendarPatchRequest,
  PinSpaceRequest,
  SettleSpaceRequest,
  type CalendarEntry,
  type CalendarResponse,
  type DeskSnapshot,
  type Space,
  type SpaceInboxResponse,
} from "@desk-v2/schema";
import { isCalendarEntryPrivate, redactInboxForRemote } from "../inbox/redaction.js";
import type { SpaceInbox } from "../inbox/spaceInbox.js";
import { isSpacePrivateForRemote, publicWorkspaceIds } from "../remotePrivacy.js";
import { readCaller, type CallerAccess, type CallerContext } from "./callerAccess.js";
import { HERDR_AWAY, UNPAIRED, findSpaceToChange, readBody, refuse, type Refusal } from "./spaceRequests.js";

const NO_ENTRY: Refusal = { status: 404, error: "This calendar entry does not exist any more." };

/**
 * Space inbox API on the local (8765) and remote (8766) listeners: pin, settle and wake a Space, and the
 * calendar that settling writes. None of these routes calls Herdr. A locked remote caller can neither see
 * nor change anything of a private Space. The caller is checked after the body arrived.
 */
export function registerInboxRoutes(
  app: Hono,
  ctx: CallerContext & {
    readonly inbox: SpaceInbox;
    readonly getSnapshot: () => DeskSnapshot;
    /** Sends the changed inbox to every connected app. */
    readonly publish: () => void;
  }
): void {
  const { inbox, getSnapshot, publish } = ctx;

  /** Runs one change, tells the apps, and answers with the inbox as this caller may see it. */
  const change = (c: Context, caller: CallerAccess, run: () => CalendarEntry | void) => {
    c.header("Cache-Control", "private, no-store");
    try {
      const entry = run();
      publish();
      const visible = redactInboxForRemote(inbox.getSummary(), publicWorkspaceIds(getSnapshot()), caller.isUnlocked());
      const res: SpaceInboxResponse = { ok: true, ...(visible ? { inbox: visible } : {}), ...(entry ? { entry } : {}) };
      return c.json(res);
    } catch (err) {
      console.warn(`[desk-server] inbox: ${String(err)}`);
      return refuse(c, { status: 500, error: "Desk could not save this. Nothing was changed." });
    }
  };

  const changeSpace = (
    c: Context,
    run: (space: Space, snap: DeskSnapshot, locked: boolean) => CalendarEntry | void
  ) => {
    const caller = readCaller(c, ctx);
    const snap = getSnapshot();
    const found = findSpaceToChange(c.req.param("spaceKey"), snap, caller);
    if (!found.ok) return refuse(c, found.refusal);
    return change(c, caller, () => run(found.space, snap, !caller.isUnlocked()));
  };

  app.post("/api/spaces/:spaceKey/settle", async (c) => {
    const body = await readBody(c, SettleSpaceRequest);
    if (!body.ok) return refuse(c, body.refusal);
    return changeSpace(c, (space, snap, locked) => inbox.settle(space, body.value.outcome, snap, locked).entry);
  });

  app.post("/api/spaces/:spaceKey/wake", (c) =>
    changeSpace(c, (space) => {
      inbox.wake(space.workspaceId);
    })
  );

  app.post("/api/spaces/:spaceKey/pin", async (c) => {
    const body = await readBody(c, PinSpaceRequest);
    if (!body.ok) return refuse(c, body.refusal);
    return changeSpace(c, (space) => inbox.setPinned(space, body.value.pinned));
  });

  /** Which entries this caller may see, or why it may see none. */
  const calendarAccess = (caller: CallerAccess): ((entry: CalendarEntry) => boolean) | Refusal => {
    if (!caller.isPaired()) return UNPAIRED;
    if (caller.isUnlocked()) return () => true;
    const snap = getSnapshot();
    if (!snap.herdrOnline) return HERDR_AWAY;
    const privateIds = new Set(snap.spaces.filter(isSpacePrivateForRemote).map((s) => s.workspaceId));
    return (entry) => !isCalendarEntryPrivate(entry, privateIds);
  };

  app.get("/api/calendar", (c) => {
    const maySee = calendarAccess(readCaller(c, ctx));
    if (typeof maySee !== "function") return refuse(c, maySee);
    const from = Date.parse(c.req.query("from") ?? "");
    const to = Date.parse(c.req.query("to") ?? "");
    if (!(from < to)) return refuse(c, { status: 400, error: "'from' and 'to' must be dates, in that order." });
    c.header("Cache-Control", "private, no-store");
    const res: CalendarResponse = { ok: true, ...inbox.listCalendar({ from, to }, maySee) };
    return c.json(res);
  });

  const changeEntry = (c: Context, run: (id: string) => CalendarEntry | void) => {
    const caller = readCaller(c, ctx);
    const maySee = calendarAccess(caller);
    if (typeof maySee !== "function") return refuse(c, maySee);
    const entry = inbox.getCalendarEntry(c.req.param("id") ?? "");
    if (!entry || !maySee(entry)) return refuse(c, NO_ENTRY);
    return change(c, caller, () => run(entry.id));
  };

  app.patch("/api/calendar/:id", async (c) => {
    const body = await readBody(c, CalendarPatchRequest);
    if (!body.ok) return refuse(c, body.refusal);
    return changeEntry(c, (id) => inbox.setCalendarOutcome(id, body.value.outcome) ?? undefined);
  });

  app.delete("/api/calendar/:id", (c) =>
    changeEntry(c, (id) => {
      inbox.removeCalendarEntry(id);
    })
  );
}
