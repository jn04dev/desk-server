import type { DecisionCard, DecisionThread } from "@desk-v2/schema";
import { isLocalRecord } from "../privacy.js";

/**
 * A locked remote caller gets no thread at all for a private decision, not even that there is a draft.
 * `decisions` are the ones it may see, already redacted: those of a private Space are marked local there.
 */
export function redactDecisionThreadsForRemote(
  threads: ReadonlyArray<DecisionThread> | null | undefined,
  decisions: ReadonlyArray<DecisionCard>,
  allowLocalSpaces: boolean
): ReadonlyArray<DecisionThread> | null | undefined {
  if (allowLocalSpaces || !threads) return threads;
  const publicIds = new Set(decisions.filter((d) => !isLocalRecord(d)).map((d) => d.id));
  return threads
    .filter((t) => publicIds.has(t.decisionId))
    .map((t) => ({ ...t, messages: t.messages.filter((m) => !isLocalRecord(m)) }));
}
