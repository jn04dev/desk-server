import { Schema } from "effect";
import type { DecisionCard, FeedItem, PermissionPrompt, Space } from "@desk-v2/schema";

/** What the inbox looks at in one good read of the fleet. */
export interface InboxFleet {
  readonly spaces: ReadonlyArray<Space>;
  readonly decisions: ReadonlyArray<DecisionCard>;
  readonly permissions: ReadonlyArray<PermissionPrompt>;
}

/** The state of a Space when it was settled. It wakes when something is new compared with this. */
export const SettleBaseline = Schema.Struct({
  working: Schema.Boolean,
  blocked: Schema.Boolean,
  blockedSince: Schema.NullOr(Schema.String),
  finishedAt: Schema.NullOr(Schema.String),
  outputId: Schema.NullOr(Schema.String),
  decisionIds: Schema.Array(Schema.String),
  promptIds: Schema.Array(Schema.String),
});
export type SettleBaseline = typeof SettleBaseline.Type;

export type WakeReason = "prompt" | "decision" | "blocked" | "finished" | "working" | "output";

/** The last reply of a turn can reach the feed a little after the agent shows idle. */
const LATE_REPLY_MS = 5_000;

const isWorking = (space: Space): boolean =>
  space.status === "working" || space.panes.some((p) => p.status === "working");

const isBlocked = (space: Space): boolean =>
  space.status === "blocked" || space.status === "waiting" || space.blockedCount > 0;

function newestOutput(space: Space): FeedItem | null {
  for (let i = space.feed.length - 1; i >= 0; i--) {
    if (space.feed[i]!.role === "assistant") return space.feed[i]!;
  }
  return null;
}

const openDecisionIds = (space: Space, fleet: InboxFleet): string[] =>
  fleet.decisions.filter((d) => d.status === "open" && d.spaceKey === space.spaceKey).map((d) => d.id);

const promptIds = (space: Space, fleet: InboxFleet): string[] =>
  fleet.permissions.filter((p) => p.spaceKey === space.spaceKey).map((p) => p.id);

export function settleBaseline(space: Space, fleet: InboxFleet): SettleBaseline {
  return {
    working: isWorking(space),
    blocked: isBlocked(space),
    blockedSince: isBlocked(space) ? space.blockedSince ?? null : null,
    finishedAt: space.lastFinishedAt ?? null,
    outputId: newestOutput(space)?.id ?? null,
    decisionIds: openDecisionIds(space, fleet),
    promptIds: promptIds(space, fleet),
  };
}

/** Why a settled Space belongs in the inbox again, or null while nothing new happened. */
export function wakeReason(
  before: SettleBaseline,
  settledAtMs: number,
  space: Space,
  fleet: InboxFleet
): WakeReason | null {
  if (promptIds(space, fleet).some((id) => !before.promptIds.includes(id))) return "prompt";
  if (openDecisionIds(space, fleet).some((id) => !before.decisionIds.includes(id))) return "decision";
  // Herdr does not always say since when.
  if (isBlocked(space) && (!before.blocked || (space.blockedSince ?? null) !== before.blockedSince)) return "blocked";
  const finishedAt = space.lastFinishedAt ?? null;
  if (finishedAt !== null && finishedAt !== before.finishedAt) return "finished";
  const working = isWorking(space);
  if (working !== before.working) return working ? "working" : "finished";
  // It was settled in the middle of a turn: the lines of that turn are not news, its end is.
  if (working) return null;
  // Desk sometimes moves the time of the last row, so a row is new only when its id is new as well.
  const output = newestOutput(space);
  if (output && output.id !== before.outputId && Date.parse(output.at) > settledAtMs + LATE_REPLY_MS) return "output";
  return null;
}
