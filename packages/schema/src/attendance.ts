import { Schema } from "effect";

/**
 * Attendance (JND-146): is a person at a Mac that runs Desk right now? The phone uses it to hold alerts that
 * the Mac already shows. It is only a hint. No field, an old value or no connection all mean "alert as usual".
 */
export const AttendanceSummary = Schema.Struct({
  macActive: Schema.Boolean,
});
export type AttendanceSummary = typeof AttendanceSummary.Type;

/** `POST /api/presence`, sent again and again by the Mac app while somebody uses the Mac. */
export const PresenceRequest = Schema.Struct({
  /** Made up by the app when it starts. Tells two Macs apart. */
  clientId: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(64)),
  state: Schema.Literal("active", "away"),
});
export type PresenceRequest = typeof PresenceRequest.Type;
