import type { DeskSnapshot } from "@desk-v2/schema";
import { enforceSnapshotByteBudget } from "./adapters/herdrArtifacts.js";
import { redactSnapshotForRemote } from "./remotePrivacy.js";
import type { PortKind } from "./security/guard.js";
import { projectSnapshotForLazyFeeds, resolveLazyActiveSpaceKey } from "./snapshotDelta.js";

export type ClientSnapshotView = (
  snap: DeskSnapshot,
  localUnlocked?: boolean,
  clientOpts?: { readonly lazyFeeds?: boolean; readonly activeSpaceKey?: string | null }
) => DeskSnapshot;

const canonicalBudgetedSnapshotCache = new WeakMap<DeskSnapshot, DeskSnapshot>();

function getCanonicalBudgetedSnapshot(snap: DeskSnapshot): DeskSnapshot {
  const cached = canonicalBudgetedSnapshotCache.get(snap);
  if (cached) return cached;
  const budgeted = enforceSnapshotByteBudget(snap);
  canonicalBudgetedSnapshotCache.set(snap, budgeted);
  return budgeted;
}

/** What one listener's clients may see of a snapshot, computed once per snapshot and kind of client. */
export function createClientSnapshotView(portKind: PortKind): ClientSnapshotView {
  const cache = new WeakMap<DeskSnapshot, Map<string, DeskSnapshot>>();

  return (snap, localUnlocked = false, clientOpts) => {
    const lazyFeeds = clientOpts?.lazyFeeds === true;
    const activeKey = lazyFeeds ? resolveLazyActiveSpaceKey(snap.spaces, clientOpts?.activeSpaceKey) : null;
    const cacheKey = lazyFeeds
      ? `${localUnlocked ? 1 : 0}:1:${activeKey ?? ""}`
      : `${localUnlocked ? 1 : 0}:0`;

    let perSnap = cache.get(snap);
    const cached = perSnap?.get(cacheKey);
    if (cached) return cached;

    let result: DeskSnapshot;
    if (lazyFeeds) {
      const base =
        portKind === "remote"
          ? redactSnapshotForRemote(snap, { allowLocalSpaces: localUnlocked })
          : { ...snap, portKind: "local" as const };
      result = enforceSnapshotByteBudget(projectSnapshotForLazyFeeds(base, activeKey));
    } else if (portKind === "remote") {
      result = enforceSnapshotByteBudget(redactSnapshotForRemote(snap, { allowLocalSpaces: localUnlocked }));
    } else {
      result = { ...getCanonicalBudgetedSnapshot(snap), portKind: "local" as const };
    }

    if (!perSnap) {
      perSnap = new Map<string, DeskSnapshot>();
      cache.set(snap, perSnap);
    }
    perSnap.set(cacheKey, result);
    return result;
  };
}
