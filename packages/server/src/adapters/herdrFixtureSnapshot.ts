import type { PermissionPrompt, Space } from "@desk-v2/schema";
import { computeAggregateStatus, isRetiredPane, selectWorkspacePanes } from "./herdrPanes.js";
import type { HerdrRuntimeState } from "./herdrTerminal.js";
import {
  hashPermissionPromptFingerprint,
  normalizePermissionPromptFingerprint,
} from "./permissionKeys.js";
import { extractStructuredPromptOptions } from "./permissionOptions.js";

export function readFixtureHerdrSnapshot(args: {
  readonly fixture: {
    readonly spaces: ReadonlyArray<Space>;
    readonly permissions: ReadonlyArray<PermissionPrompt>;
    readonly terminals?: Record<string, string>;
  };
  readonly fixtureWorkspaceOrder: ReadonlyArray<string> | null;
  readonly openDecisionCounts: ReadonlyMap<string, number>;
  readonly runtimeState: HerdrRuntimeState;
}): {
  readonly online: true;
  readonly error: null;
  readonly spaces: ReadonlyArray<Space>;
  readonly permissions: ReadonlyArray<PermissionPrompt>;
} {
  const { fixture, fixtureWorkspaceOrder, openDecisionCounts, runtimeState } = args;
  const retiredPaneIds = new Set<string>();
  const orderedFixtureSpaces = fixtureWorkspaceOrder
    ? [...fixture.spaces]
        .sort((a, b) => {
          const ia = fixtureWorkspaceOrder.indexOf(a.workspaceId);
          const ib = fixtureWorkspaceOrder.indexOf(b.workspaceId);
          return (ia >= 0 ? ia : 999) - (ib >= 0 ? ib : 999);
        })
        .map((s, idx) => ({ ...s, number: idx + 1 }))
    : fixture.spaces;
  const spaces = orderedFixtureSpaces.map((s) => {
    for (const p of s.panes) {
      if (isRetiredPane(p)) retiredPaneIds.add(p.paneId);
    }
    const isSpaceLocal = s.local || s.panes.some((p) => p.local);
    const { activePanes, primaryPane, ctxPct } = selectWorkspacePanes(s.panes);
    const hasRetired = activePanes.length !== s.panes.length;
    const activeTabIds = new Set(activePanes.map((p) => p.tabId).filter(Boolean));
    const blockedCount = activePanes.filter(
      (p) => p.status === "blocked" || p.status === "waiting"
    ).length;
    const aggStatus = computeAggregateStatus(activePanes, s.panes.length, s.status);
    return {
      ...s,
      local: isSpaceLocal,
      status: s.panes.length > 0 ? aggStatus : s.status,
      panes: activePanes,
      paneCount: s.panes.length > 0 ? activePanes.length : s.paneCount,
      tabCount:
        s.panes.length > 0
          ? activePanes.length === 0
            ? 0
            : activeTabIds.size > 0
            ? activeTabIds.size
            : s.tabCount
          : s.tabCount,
      blockedCount: s.panes.length > 0 ? blockedCount : s.blockedCount,
      primaryPaneId: primaryPane?.paneId ?? null,
      ctxPct: ctxPct ?? (hasRetired ? null : s.ctxPct),
      openDecisionCount: openDecisionCounts.get(s.spaceKey) ?? s.openDecisionCount,
    };
  });
  const permissions = fixture.permissions
    .filter((perm) => !retiredPaneIds.has(perm.paneId))
    .map((perm) => {
      const termText = fixture.terminals?.[perm.paneId];
      const computedFp =
        perm.promptFingerprint ??
        (termText
          ? hashPermissionPromptFingerprint(normalizePermissionPromptFingerprint(termText)) || undefined
          : undefined);
      if (perm.options !== undefined) {
        return computedFp && !perm.promptFingerprint ? { ...perm, promptFingerprint: computedFp } : perm;
      }
      if (!termText) {
        return computedFp && !perm.promptFingerprint ? { ...perm, promptFingerprint: computedFp } : perm;
      }
      const parsed = extractStructuredPromptOptions(termText, perm.agent);
      return {
        ...perm,
        options: parsed.options,
        allowOther: perm.allowOther ?? parsed.allowOther,
        ...(computedFp ? { promptFingerprint: computedFp } : {}),
      };
    });
  const blockedIds = new Set<string>(permissions.map((perm) => perm.paneId));
  for (const sp of spaces) {
    for (const p of sp.panes) {
      if (p.status === "blocked" || p.status === "waiting") blockedIds.add(p.paneId);
    }
  }
  runtimeState.livePaneIds = new Set(spaces.flatMap((s) => s.panes.map((p) => p.paneId)));
  runtimeState.blockedPermissionPaneIds = blockedIds;
  runtimeState.lastLiveSnapshotAt = Date.now();
  runtimeState.lastDisplaySnapshotAt = runtimeState.lastLiveSnapshotAt;
  return {
    online: true,
    error: null,
    spaces,
    permissions,
  };
}
