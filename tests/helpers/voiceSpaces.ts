import type { DeskSnapshot, FeedItem, Pane, Space } from "@desk-v2/schema";

export const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);
export const iso = (offsetMs = 0) => new Date(NOW + offsetMs).toISOString();

export function pane(over: Partial<Pane> = {}): Pane {
  return {
    paneId: "w1:p1",
    workspaceId: "w1",
    tabId: "w1:t1",
    title: "lead",
    agent: "claude",
    status: "idle",
    role: null,
    cwd: null,
    model: null,
    ctxPct: null,
    quota5h: null,
    quotaWk: null,
    local: false,
    focused: false,
    updatedAt: NOW,
    ...over,
  };
}

export function feedItem(over: Partial<FeedItem> = {}): FeedItem {
  return { id: `f-${over.text ?? "x"}`, paneId: "w1:p1", role: "assistant", text: "hello", at: iso(), local: false, ...over };
}

/** A public Space with one Claude pane. */
export function space(over: Partial<Space> = {}): Space {
  const panes = over.panes ?? [pane()];
  return {
    spaceKey: "core",
    workspaceId: "w1",
    number: 1,
    label: "CORE API",
    isAthena: false,
    focused: false,
    status: panes[0]?.status ?? "idle",
    summary: "",
    checklist: [],
    checklistSource: "live",
    ctxPct: null,
    activeOffload: null,
    paneCount: panes.length,
    tabCount: 1,
    openDecisionCount: 0,
    blockedCount: 0,
    local: false,
    primaryPaneId: panes[0]?.paneId ?? null,
    feed: [],
    artifacts: [],
    updatedAt: NOW,
    lastFinishedAt: null,
    ...over,
    panes,
  };
}

export function snapshot(spaces: Space[], herdrOnline = true): DeskSnapshot {
  return { herdrOnline, spaces, decisions: [], permissions: [] } as unknown as DeskSnapshot;
}
