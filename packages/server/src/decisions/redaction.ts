import type { DecisionThread } from "@desk-v2/schema";
import { isLocalRecord } from "../privacy.js";

/**
 * A locked remote caller gets no thread at all for a private decision, not even that there is a draft.
 * What was written while a decision was private stays hidden when the decision is public later.
 */
export function redactDecisionThreadsForRemote(
  threads: ReadonlyArray<DecisionThread> | null | undefined,
  publicDecisionIds: ReadonlySet<string>,
  allowLocalSpaces: boolean
): ReadonlyArray<DecisionThread> | null | undefined {
  if (allowLocalSpaces || !threads) return threads;
  return threads
    .filter((t) => publicDecisionIds.has(t.decisionId))
    .map((t) => ({
      ...t,
      messages: t.messages.filter((m) => !isLocalRecord(m)),
      draft: t.draft && !isLocalRecord(t.draft) ? t.draft : null,
    }));
}
