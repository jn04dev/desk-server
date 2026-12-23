import type { DecisionCard, DeskSnapshot, Space } from "@desk-v2/schema";
import { extractDeterministicChecklist } from "./adapters/checklist.js";
import { buildSpaceSummary } from "./adapters/herdrPanes.js";

/**
 * After a failed Herdr read the last good Spaces stay on screen for a short while, frozen and marked
 * offline. They are for display only: a pane may have moved, closed or turned private since.
 */
export function holdLastGoodSpaces(
  last: DeskSnapshot,
  now: Pick<DeskSnapshot, "herdrError" | "decisions" | "voice" | "security">
): DeskSnapshot {
  const { techStats } = last.telemetry;
  const sealedDecisions = now.decisions.map((d) => ({ ...d, local: true }));
  return {
    ...last,
    ...now,
    decisions: sealedDecisions,
    spaces: last.spaces.map((s) => withCurrentDecisions(s, sealedDecisions)),
    generatedAt: Date.now(),
    herdrOnline: false,
    telemetry: techStats
      ? { ...last.telemetry, techStats: { ...techStats, herdrOnline: false } }
      : last.telemetry,
  };
}

/**
 * Decisions are still read during a hold, and the remote view knows which checklist lines are private
 * only from the decisions that are open now. So the lines a Space derives from decisions follow them:
 * the question of a private decision must not outlive the decision.
 */
function withCurrentDecisions(space: Space, decisions: ReadonlyArray<DecisionCard>): Space {
  const open = decisions.filter((d) => d.spaceKey === space.spaceKey && d.status === "open");
  const current: Space = {
    ...space,
    openDecisionCount: open.length,
    summary: buildSpaceSummary(space.status, space.panes, space.feed, open.length),
  };
  return { ...current, checklist: extractDeterministicChecklist(current, open), checklistSource: "live" };
}

/**
 * The view for anything that acts on a pane or decides who may see one: no Spaces at all until Herdr
 * has been read again, so nothing is sent, read or unsealed on stale data. Whether a decision belongs
 * to a private Space is unknown without the Spaces, so every decision counts as private. That holds for
 * every offline snapshot, also once the held Spaces are gone or when Herdr has never answered.
 */
export function withoutHeldSpaces(snap: DeskSnapshot): DeskSnapshot {
  if (snap.herdrOnline) return snap;
  return {
    ...snap,
    spaces: [],
    permissions: [],
    rolloverCandidates: [],
    decisions: snap.decisions.map((d) => ({ ...d, local: true })),
  };
}
