import { Schema } from "effect";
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
import { readJsonBounded } from "./agendaRoutes.js";
import { readCaller, type CallerAccess, type CallerContext } from "./callerAccess.js";

const MAX_BODY_BYTES = 4 * 1024;

type Refusal = { readonly status: 400 | 403 | 404 | 413 | 500 | 503; readonly error: string };
const UNPAIRED: Refusal = { status: 403, error: "Device credential is no longer active." };
const NO_ENTRY: Refusal = { status: 404, error: "This calendar entry does not exist any more." };
const HERDR_AWAY: Refusal = {
  status: 503,
  error: "Desk cannot read Herdr right now, so it cannot tell which Spaces are private. Try again in a moment.",
};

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

  const refuse = (c: Context, { status, error }: Refusal) => c.json({ ok: false, error }, status);

  const readBody = async <T, I>(c: Context, schema: Schema.Schema<T, I>): Promise<T | Refusal> => {
    const body = await readJsonBounded(c.req.raw, MAX_BODY_BYTES);
    if (!body.ok) return { status: body.status, error: "A valid JSON body is required." };
    const decoded = Schema.decodeUnknownEither(schema)(body.value);
    return decoded._tag === "Right" ? decoded.right : { status: 400, error: "The body of this request is not valid." };
  };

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

  const changeSpace = (c: Context, run: (space: Space, snap: DeskSnapshot) => CalendarEntry | void) => {
    const caller = readCaller(c, ctx);
    if (!caller.isPaired()) return refuse(c, UNPAIRED);
    const snap = getSnapshot();
    if (!snap.herdrOnline) return refuse(c, HERDR_AWAY);
    const space = snap.spaces.find((s) => s.spaceKey === c.req.param("spaceKey"));
    if (!space) return refuse(c, { status: 404, error: "Space not found" });
    if (isSpacePrivateForRemote(space) && !caller.isUnlocked()) {
      return refuse(c, { status: 403, error: "Private local Spaces require local access or unlock." });
    }
    return change(c, caller, () => run(space, snap));
  };

  app.post("/api/spaces/:spaceKey/settle", async (c) => {
    const body = await readBody(c, SettleSpaceRequest);
    if ("status" in body) return refuse(c, body);
    return changeSpace(c, (space, snap) => inbox.settle(space, body.outcome, snap).entry);
  });

  app.post("/api/spaces/:spaceKey/wake", (c) =>
    changeSpace(c, (space) => {
      inbox.wake(space.workspaceId);
    })
  );

  app.post("/api/spaces/:spaceKey/pin", async (c) => {
    const body = await readBody(c, PinSpaceRequest);
    if ("status" in body) return refuse(c, body);
    return changeSpace(c, (space) => inbox.setPinned(space, body.pinned));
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
    if ("status" in body) return refuse(c, body);
    return changeEntry(c, (id) => inbox.setCalendarOutcome(id, body.outcome) ?? undefined);
  });

  app.delete("/api/calendar/:id", (c) =>
    changeEntry(c, (id) => {
      inbox.removeCalendarEntry(id);
    })
  );
}
