import { Schema } from "effect";
import type { Hono } from "hono";
import { PresenceRequest } from "@desk-v2/schema";
import type { Attendance } from "../attendance/attendance.js";
import { readJsonBounded } from "./agendaRoutes.js";
import { readCaller, type CallerContext } from "./callerAccess.js";

const MAX_BODY_BYTES = 1024;

/** `POST /api/presence` on both listeners. It says nothing about any Space, so a locked caller may send it too. */
export function registerAttendanceRoutes(app: Hono, ctx: CallerContext & { readonly attendance: Attendance }): void {
  app.post("/api/presence", async (c) => {
    const body = await readJsonBounded(c.req.raw, MAX_BODY_BYTES);
    if (!body.ok) return c.json({ ok: false, error: "A valid JSON body is required." }, body.status);
    const decoded = Schema.decodeUnknownEither(PresenceRequest)(body.value);
    if (decoded._tag === "Left") return c.json({ ok: false, error: "The body of this request is not valid." }, 400);
    const caller = readCaller(c, ctx);
    if (!caller.isPaired()) return c.json({ ok: false, error: "Device credential is no longer active." }, 403);
    const { clientId, state } = decoded.right;
    ctx.attendance.report(`${caller.deviceId ?? ctx.portKind}/${clientId}`, state);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true });
  });
}
