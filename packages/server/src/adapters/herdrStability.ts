import type { ArtifactPreview, FeedItem, Pane, Space } from "@desk-v2/schema";
import { jsonValueEqual } from "../snapshotDelta.js";

export function paneSemanticFieldsEqual(a: Pane, b: Pane): boolean {
  return (
    a.paneId === b.paneId &&
    a.workspaceId === b.workspaceId &&
    a.tabId === b.tabId &&
    a.title === b.title &&
    a.agent === b.agent &&
    a.status === b.status &&
    a.role === b.role &&
    a.cwd === b.cwd &&
    a.model === b.model &&
    a.effort === b.effort &&
    a.ctxPct === b.ctxPct &&
    a.quota5h === b.quota5h &&
    a.quotaWk === b.quotaWk &&
    a.local === b.local &&
    a.focused === b.focused
  );
}

function feedListEqual(a: ReadonlyArray<FeedItem>, b: ReadonlyArray<FeedItem>): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.paneId !== y.paneId ||
      x.role !== y.role ||
      x.text !== y.text ||
      x.at !== y.at ||
      x.local !== y.local ||
      !jsonValueEqual(x.turnReceipt ?? null, y.turnReceipt ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function artifactListEqual(
  a: ReadonlyArray<ArtifactPreview>,
  b: ReadonlyArray<ArtifactPreview>
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.spaceKey !== y.spaceKey ||
      x.kind !== y.kind ||
      x.title !== y.title ||
      x.relativePath !== y.relativePath ||
      x.sizeBytes !== y.sizeBytes ||
      x.updatedAt !== y.updatedAt ||
      x.local !== y.local
    ) {
      return false;
    }
  }
  return true;
}

function paneListEqual(a: ReadonlyArray<Pane>, b: ReadonlyArray<Pane>): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.updatedAt !== y.updatedAt || !paneSemanticFieldsEqual(x, y)) return false;
  }
  return true;
}

export function spaceSemanticFieldsEqual(a: Space, b: Space): boolean {
  return (
    a.spaceKey === b.spaceKey &&
    a.workspaceId === b.workspaceId &&
    a.number === b.number &&
    a.label === b.label &&
    a.isAthena === b.isAthena &&
    a.focused === b.focused &&
    a.status === b.status &&
    a.summary === b.summary &&
    a.checklistSource === b.checklistSource &&
    a.ctxPct === b.ctxPct &&
    a.activeOffload === b.activeOffload &&
    a.paneCount === b.paneCount &&
    a.tabCount === b.tabCount &&
    a.openDecisionCount === b.openDecisionCount &&
    a.blockedCount === b.blockedCount &&
    a.local === b.local &&
    a.primaryPaneId === b.primaryPaneId &&
    paneListEqual(a.panes, b.panes) &&
    feedListEqual(a.feed, b.feed) &&
    artifactListEqual(a.artifacts, b.artifacts) &&
    jsonValueEqual(a.checklist, b.checklist)
  );
}

/**
 * Carry forward `prev.updatedAt` when all semantic pane fields are unchanged, avoiding
 * synthetic per-tick timestamp churn in snapshot deltas.
 */
export function resolveStablePaneUpdatedAt(
  prev: Pane | undefined,
  candidate: Pane,
  metaUpdatedAt: number | undefined,
  nowMs: number
): number {
  if (metaUpdatedAt !== undefined) return metaUpdatedAt;
  if (prev && paneSemanticFieldsEqual(prev, candidate)) {
    return prev.updatedAt;
  }
  return nowMs;
}

/**
 * Carry forward `prev.updatedAt` when all semantic Space fields (including panes, feed,
 * and artifacts) are unchanged.
 */
export function resolveStableSpaceUpdatedAt(
  prev: Space | undefined,
  candidate: Space,
  nowMs: number
): number {
  if (prev && spaceSemanticFieldsEqual(prev, candidate)) {
    return prev.updatedAt;
  }
  return nowMs;
}
