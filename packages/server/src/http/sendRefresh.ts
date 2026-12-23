import type { HerdrAdapterApi } from "../adapters/herdr.js";

/**
 * Refreshes once an agent reacts to a delivered prompt. A refresh straight after the send reads the
 * pane before that, shows nothing new, and leaves "working" to the next poll.
 */
export function makeSendRefresh(
  herdr: Pick<HerdrAdapterApi, "awaitAgentReaction">,
  refreshInFlight: () => Promise<unknown> | null,
  triggerRefresh: () => void
): (paneId: string) => void {
  const waitingPanes = new Set<string>();
  return (paneId) => {
    // Another prompt to the same pane is covered by the reaction already being waited for.
    if (waitingPanes.has(paneId)) return;
    waitingPanes.add(paneId);
    void herdr
      .awaitAgentReaction(paneId)
      .finally(() => waitingPanes.delete(paneId))
      // A refresh already running may have read Herdr before the reaction: let it finish, then read again.
      .then(refreshInFlight)
      .catch(() => {})
      .then(triggerRefresh);
  };
}
