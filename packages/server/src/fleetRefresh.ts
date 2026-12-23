import type { DeskSnapshot } from "@desk-v2/schema";
import type { FleetRead } from "./snapshotBuilder.js";

export interface RefreshJob {
  readonly read: () => Promise<FleetRead>;
  /** Makes a read take effect and shows it. Must not wait for anything. */
  readonly publish: (read: FleetRead) => DeskSnapshot;
}

export interface FleetRefresh {
  /** Refreshes, or joins the refresh that is already running for either listener. */
  readonly refresh: (job: RefreshJob) => Promise<DeskSnapshot>;
  /** Refreshes from a read that starts now. A read already under way is dropped without any effect. */
  readonly refreshFromNow: (job: RefreshJob) => Promise<DeskSnapshot>;
  readonly isRunning: () => boolean;
  /** Runs `next` once, right after the refresh that is running now. */
  readonly afterCurrent: (next: () => void) => void;
  /** Panes whose agent is being waited for after a prompt. */
  readonly waitingPanes: Set<string>;
}

/**
 * The one place fleet reads run, shared by the local and the remote listener: they also share the state
 * tracker and the prompt queue. With two reads at the same time, the one that started first could finish
 * last, take a working agent back to idle and make the queue send its next prompt into a running turn.
 */
export function createFleetRefresh(): FleetRefresh {
  let running: Promise<DeskSnapshot> | null = null;
  let job!: RefreshJob;
  let reading = false;
  let superseded = false;
  let followUps: Array<() => void> = [];
  const waitingPanes = new Set<string>();

  const run = async (): Promise<DeskSnapshot> => {
    for (;;) {
      superseded = false;
      reading = true;
      try {
        const read = await job.read();
        if (superseded) continue;
        reading = false;
        return job.publish(read);
      } catch (err) {
        if (!superseded) throw err;
      } finally {
        reading = false;
      }
    }
  };

  const refresh = (next: RefreshJob): Promise<DeskSnapshot> => {
    if (running) return running;
    job = next;
    running = run().finally(() => {
      running = null;
      const due = followUps;
      followUps = [];
      for (const followUp of due) followUp();
    });
    return running;
  };

  const refreshFromNow = (next: RefreshJob): Promise<DeskSnapshot> => {
    if (!running) return refresh(next);
    if (reading) {
      job = next;
      superseded = true;
      return running;
    }
    // Its read has already been published.
    const again = () => refreshFromNow(next);
    return running.then(again, again);
  };

  return {
    refresh,
    refreshFromNow,
    isRunning: () => running !== null,
    afterCurrent: (next) => followUps.push(next),
    waitingPanes,
  };
}
