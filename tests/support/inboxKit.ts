import { DatabaseSync } from "node:sqlite";
import type { DecisionCard, FeedItem, Pane, PermissionPrompt, Space } from "@desk-v2/schema";
import { createSpaceInbox, type InboxFleet } from "@desk-v2/server";

export const T0 = Date.parse("2026-12-24T15:00:00.000Z");
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export function pane(over: Partial<Pane> = {}): Pane {
  return {
    paneId: "w1:p1",
    workspaceId: "w1",
    tabId: "w1:t1",
    title: "lead",
    agent: "claude",
    status: "idle",
    cwd: null,
    model: null,
    ctxPct: null,
    quota5h: null,
    quotaWk: null,
    local: false,
    focused: false,
    updatedAt: T0,
    ...over,
  };
}

export function row(id: string, atMs: number, over: Partial<FeedItem> = {}): FeedItem {
  return { id, paneId: "w1:p1", role: "assistant", text: `text of ${id}`, at: new Date(atMs).toISOString(), local: false, ...over };
}

/** An idle Space with one agent pane, `w1` unless told otherwise. */
export function space(over: Partial<Space> = {}): Space {
  const workspaceId = over.workspaceId ?? "w1";
  const status = over.status ?? "idle";
  return {
    spaceKey: `key-${workspaceId}`,
    workspaceId,
    number: 1,
    label: `SPACE ${workspaceId}`,
    isAthena: false,
    focused: false,
    status,
    summary: "",
    checklist: [],
    checklistSource: "live",
    ctxPct: null,
    activeOffload: null,
    paneCount: 1,
    tabCount: 1,
    openDecisionCount: 0,
    blockedCount: 0,
    local: false,
    primaryPaneId: `${workspaceId}:p1`,
    panes: [pane({ paneId: `${workspaceId}:p1`, workspaceId, status })],
    feed: [],
    artifacts: [],
    updatedAt: T0,
    lastFinishedAt: null,
    blockedSince: null,
    ...over,
  };
}

export function decision(id: string, over: Partial<DecisionCard> = {}): DecisionCard {
  return {
    id,
    space: "SPACE w1",
    spaceKey: "key-w1",
    boundary: null,
    paneId: "w1:p1",
    question: "Merge it?",
    text: "Merge it?",
    ifYes: null,
    ifNo: null,
    recommendation: null,
    reason: null,
    yesDefault: "Yes",
    group: 0,
    groupLabel: "agent waiting",
    status: "open",
    local: false,
    since: null,
    answeredBy: null,
    answer: null,
    answeredAt: null,
    ...over,
  };
}

export function permission(id: string, over: Partial<PermissionPrompt> = {}): PermissionPrompt {
  return {
    id,
    spaceKey: "key-w1",
    spaceLabel: "SPACE w1",
    paneId: "w1:p1",
    agent: "claude",
    promptText: "Allow?",
    kind: "approval",
    detectedAt: T0,
    local: false,
    ...over,
  };
}

export function fleet(spaces: ReadonlyArray<Space>, over: Partial<InboxFleet> = {}): InboxFleet {
  return { spaces, decisions: [], permissions: [], ...over };
}

/** The inbox over a real database, with a clock that the test moves. */
export function makeInbox(opts: { agendaItemId?: string } = {}) {
  const db = new DatabaseSync(":memory:");
  let now = T0;
  const start = () =>
    createSpaceInbox({ db, clock: () => now, findAgendaItem: () => opts.agendaItemId ?? null });
  return { db, inbox: start(), restart: start, tick: (ms: number) => (now += ms), now: () => now };
}
