import type { HerdrAdapterApi } from "../adapters/herdr.js";

/**
 * Refreshes once an agent reacts to a delivered prompt. A refresh straight after the send reads the
 * pane before that, shows nothing new, and leaves "working" to the next poll.
 */
export function makeSendRefresh(
  herdr: Pick<HerdrAdapterApi, "awaitAgentReaction">,
  /** Shared by both listeners, so that one pane is waited for once. */
  waitingPanes: Set<string>,
  refreshFromNow: () => void
): (paneId: string) => void {
  return (paneId) => {
    // Another prompt to the same pane is covered by the reaction already being waited for.
    if (waitingPanes.has(paneId)) return;
    waitingPanes.add(paneId);
    void herdr
      .awaitAgentReaction(paneId)
      .catch(() => {})
      .then(() => {
        waitingPanes.delete(paneId);
        refreshFromNow();
      });
  };
}
