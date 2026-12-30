import type { Space } from "@desk-v2/schema";
import type { StoredApproval } from "./approvalStore.js";

/**
 * Says which waiting approvals belong to a Space that is gone. It is told about good Herdr reads only, and
 * a Space has to stay away for a while, so that one short or half-restored read dismisses nothing.
 */

const GONE_AFTER_MS = 60_000;
const GONE_AFTER_READS = 2;

export interface ClosedSpaceWatch {
  /** The ids of the items whose Space has now been away long enough. */
  readonly gone: (items: ReadonlyArray<StoredApproval>, spaces: ReadonlyArray<Space>) => ReadonlyArray<string>;
  /** A read failed, so the count of every Space starts again. */
  readonly reset: () => void;
}

const fold = (label: string): string => label.trim().toLowerCase();

export function createClosedSpaceWatch(clock: () => number): ClosedSpaceWatch {
  const away = new Map<string, { since: number; reads: number }>();

  return {
    gone(items, spaces) {
      // An empty fleet is what a Herdr that is starting up answers, so it says nothing about any Space.
      if (spaces.length === 0) {
        away.clear();
        return [];
      }
      const ids = new Set(spaces.map((s) => s.workspaceId));
      const labels = new Set(spaces.map((s) => fold(s.label)));
      const now = clock();
      const stillAway = new Set<string>();
      const gone: string[] = [];
      for (const item of items) {
        // Desk could not tell which Space asked: it can never be seen to close.
        if (!item.spaceId && !item.spaceKey) continue;
        if (item.spaceId ? ids.has(item.spaceId) : labels.has(fold(item.spaceLabel))) continue;
        const seen = away.get(item.id) ?? { since: now, reads: 0 };
        seen.reads++;
        away.set(item.id, seen);
        stillAway.add(item.id);
        if (seen.reads >= GONE_AFTER_READS && now - seen.since > GONE_AFTER_MS) gone.push(item.id);
      }
      for (const id of away.keys()) if (!stillAway.has(id)) away.delete(id);
      return gone;
    },
    reset: () => away.clear(),
  };
}
