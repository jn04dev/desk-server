import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

/** A server that is just stopping gets this long to let go, so a restart does not fail. */
const WAIT_MS = 5000;
const RETRY_MS = 200;

export interface InstanceLock {
  readonly release: () => void;
}

const isBusy = (err: unknown): boolean => /database is locked/i.test(err instanceof Error ? err.message : String(err));

/**
 * Makes sure only one Desk Server uses a state folder. The lock is an open transaction on a small SQLite file of its
 * own, so the system drops it when the process ends in any way, and no stale lock file can block the next start.
 */
export async function acquireInstanceLock(stateDir: string, waitMs = WAIT_MS): Promise<InstanceLock> {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(stateDir, "desk-server.lock");
  const deadline = Date.now() + waitMs;
  for (;;) {
    const db = new DatabaseSync(lockPath);
    try {
      db.exec("BEGIN EXCLUSIVE");
      fs.chmodSync(lockPath, 0o600);
      let held = true;
      return {
        release() {
          if (held) db.close();
          held = false;
        },
      };
    } catch (err) {
      db.close();
      if (!isBusy(err)) throw err;
      if (Date.now() >= deadline) throw new Error(`Another Desk Server is already running on ${stateDir}. Stop it first.`);
    }
    await sleep(RETRY_MS);
  }
}
