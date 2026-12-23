import type { DeskSnapshot } from "@desk-v2/schema";

/**
 * After a failed Herdr read the last good Spaces stay on screen for a short while, frozen and marked
 * offline. They are for display only: a pane may have moved, closed or turned private since.
 */
export function holdLastGoodSpaces(
  last: DeskSnapshot,
  now: Pick<DeskSnapshot, "herdrError" | "decisions" | "voice">
): DeskSnapshot {
  const { techStats } = last.telemetry;
  return {
    ...last,
    ...now,
    generatedAt: Date.now(),
    herdrOnline: false,
    telemetry: techStats
      ? { ...last.telemetry, techStats: { ...techStats, herdrOnline: false } }
      : last.telemetry,
  };
}

/**
 * The view for anything that acts on a pane or decides who may see one: no Spaces at all until Herdr
 * has been read again, so nothing is sent, read or unsealed on stale data.
 */
export function withoutHeldSpaces(snap: DeskSnapshot): DeskSnapshot {
  if (snap.herdrOnline || snap.spaces.length === 0) return snap;
  return { ...snap, spaces: [], permissions: [], rolloverCandidates: [] };
}
