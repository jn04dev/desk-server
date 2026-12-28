import type { AttendanceSummary, PresenceRequest } from "@desk-v2/schema";

/** The Mac app reports every 30 seconds, so three reports in a row may get lost. */
export const ATTENDANCE_TTL_MS = 90_000;
const MAX_CLIENTS = 16;

export interface Attendance {
  readonly report: (client: string, state: PresenceRequest["state"]) => void;
  readonly getSummary: () => AttendanceSummary;
  readonly close: () => void;
}

/**
 * Which Macs have somebody in front of them. Kept in memory only: after a restart nobody is there until a Mac
 * reports again, and a Mac that stops reporting is forgotten after `ttlMs`. So a crash, a dead network or a
 * sleeping Mac always ends with the phone alerting again.
 */
export function createAttendance(opts: { readonly ttlMs?: number; readonly onChanged: () => void }): Attendance {
  const ttlMs = opts.ttlMs ?? ATTENDANCE_TTL_MS;
  /** The timer that forgets each active Mac, the one that reported longest ago first. */
  const active = new Map<string, NodeJS.Timeout>();
  let closed = false;

  const forget = (client: string) => {
    clearTimeout(active.get(client));
    active.delete(client);
  };

  const change = (run: () => void) => {
    const before = active.size > 0;
    run();
    if (active.size > 0 !== before) opts.onChanged();
  };

  return {
    report: (client, state) => {
      if (closed) return;
      change(() => {
        forget(client);
        if (state === "away") return;
        const timer = setTimeout(() => change(() => forget(client)), ttlMs);
        timer.unref();
        active.set(client, timer);
        const [oldest] = active.keys();
        if (active.size > MAX_CLIENTS && oldest !== undefined) forget(oldest);
      });
    },
    getSummary: () => ({ macActive: active.size > 0 }),
    close: () => {
      closed = true;
      for (const client of [...active.keys()]) forget(client);
    },
  };
}
