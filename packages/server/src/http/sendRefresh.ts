import type { HerdrAdapterApi } from "../adapters/herdr.js";

/**
 * Refreshes once an agent reacts to a delivered prompt. A refresh straight after the send reads the
 * pane before that, shows nothing new, and leaves "working" to the next poll.
 */
export function makeSendRefresh(
  herdr: Pick<HerdrAdapterApi, "awaitAgentReaction">,
  /** Shared by both listeners, so that one pane is waited for once. */
  waitingPanes: Set<string>,
  refreshFromNow: () => void,
  signal?: AbortSignal
): (paneId: string) => void {
  return (paneId) => {
    if (signal?.aborted) return;
    // Another prompt to the same pane is covered by the reaction already being waited for.
    if (waitingPanes.has(paneId)) return;
    waitingPanes.add(paneId);
    void herdr
      .awaitAgentReaction(paneId, signal)
      .catch(() => {})
      .then(() => {
        waitingPanes.delete(paneId);
        if (!signal?.aborted) refreshFromNow();
      });
  };
}
