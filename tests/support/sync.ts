import fs from "node:fs";
import type { DeskServerHandle, FleetRefresh } from "@desk-v2/server";

/** Waits until `check` holds. Throws with `what` when it never does, so a hang names what was missing. */
export async function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * Refreshes from a read that is sure to start after this call. One call may only join a refresh already in
 * flight, whose read can predate what the test has just written; the second cannot.
 */
export async function refreshFromNow(srv: Pick<DeskServerHandle, "refreshSnapshot">): Promise<void> {
  await srv.refreshSnapshot();
  await srv.refreshSnapshot();
}

/**
 * Waits for background refreshes, and for the agent reactions that start more of them. Closing a server does
 * not wait for these, and their stand-in `herdr` processes write into the test's temp folder. Call it before
 * closing: closing aborts a reaction wait without waiting for its process to exit.
 */
export async function settleFleet(...fleets: ReadonlyArray<FleetRefresh>): Promise<void> {
  await waitFor(
    () => fleets.every((f) => !f.isRunning() && f.waitingPanes.size === 0),
    "background fleet refreshes to finish"
  );
}

/** Removes a temp folder. The retries cover a process that was killed and is still exiting. */
export function removeTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
