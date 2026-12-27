import { describe, expect, it } from "vitest";
import { DeskSnapshot, type Space } from "@desk-v2/schema";
import { Schema } from "effect";
import { applySnapshotDelta, buildDemoFixture, computeSnapshotDelta } from "@desk-v2/server";
import { DAY, HOUR, T0, decision, fleet, makeInbox, pane, permission, row, space } from "./support/inboxKit.js";

const iso = (ms: number) => new Date(ms).toISOString();
const everything = { from: 0, to: T0 + 400 * DAY };

describe("pins", () => {
  it("pins ATHENA until a person says otherwise, and keeps every choice over a restart", () => {
    const k = makeInbox();
    const athena = space({ workspaceId: "w0", isAthena: true });
    const other = space();
    k.inbox.observe(fleet([athena, other]));
    expect(k.inbox.getSummary().pinnedWorkspaceIds).toEqual(["w0"]);
    k.inbox.setPinned(other, true);
    k.inbox.setPinned(athena, false);
    expect(k.restart().getSummary().pinnedWorkspaceIds).toEqual(["w1"]);
  });
});

describe("settle and wake", () => {
  const settled = (before: Space, over: Parameters<typeof fleet>[1] = {}) => {
    const k = makeInbox();
    k.inbox.observe(fleet([before], over));
    k.inbox.settle(before, "finished", fleet([before], over));
    k.tick(10_000);
    const wakes = (after: Space, next: Parameters<typeof fleet>[1] = over) => {
      k.inbox.observe(fleet([after], next));
      return k.inbox.getSummary().settled.length === 0;
    };
    return { k, wakes };
  };

  it("keeps a quiet Space settled, also after a restart", () => {
    const idle = space({ feed: [row("a", T0 - 1000)], lastFinishedAt: iso(T0 - 1000) });
    const { k, wakes } = settled(idle);
    expect(wakes(idle)).toBe(false);
    const again = k.restart();
    again.observe(fleet([idle]));
    expect(again.getSummary().settled).toMatchObject([{ workspaceId: "w1", outcome: "finished", settledAt: iso(T0) }]);
  });

  it.each<[string, Partial<Space>, Parameters<typeof fleet>[1]?]>([
    ["the agent starts to work", { status: "working", panes: [pane({ status: "working" })] }],
    ["another pane starts to work", { panes: [pane(), pane({ paneId: "w1:p2", status: "working" })] }],
    ["new output arrives", { feed: [row("a", T0 - 1000), row("b", T0 + 9000)] }],
    ["a turn finished between two reads", { lastFinishedAt: iso(T0 + 9000) }],
    ["the Space is blocked", { status: "blocked", blockedCount: 1, blockedSince: iso(T0 + 9000) }],
    ["a decision opens", {}, { decisions: [decision("J-2")] }],
    ["a permission prompt opens", {}, { permissions: [permission("p-2")] }],
  ])("wakes when %s", (_name, over, next) => {
    const { wakes } = settled(space({ feed: [row("a", T0 - 1000)] }));
    expect(wakes(space({ feed: [row("a", T0 - 1000)], ...over }), next)).toBe(true);
  });

  it("does not wake for what was already there when it was settled", () => {
    const blocked = space({ status: "blocked", blockedCount: 1, blockedSince: iso(T0 - 5000) });
    const open = { decisions: [decision("J-1")], permissions: [permission("p-1")] };
    expect(settled(blocked, open).wakes(blocked)).toBe(false);
    // An answered decision is no news either.
    expect(settled(blocked, open).wakes(blocked, { ...open, decisions: [decision("J-1", { status: "answered" })] })).toBe(false);
  });

  it("wakes when it starts to wait and nobody knows since when", () => {
    const waiting = space({ status: "waiting", blockedCount: 1, blockedSince: null });
    expect(settled(space()).wakes(waiting)).toBe(true);
    expect(settled(waiting).wakes(waiting)).toBe(false);
  });

  it("does not take a moved time stamp or a late reply for new output", () => {
    const { wakes } = settled(space({ feed: [row("a", T0 - 1000)] }));
    expect(wakes(space({ feed: [row("a", T0 + 9000)] }))).toBe(false);
    expect(wakes(space({ feed: [row("a", T0 - 1000), row("late", T0 - 500)] }))).toBe(false);
  });

  it("ignores another Space's decision", () => {
    const { wakes } = settled(space());
    expect(wakes(space(), { decisions: [decision("J-9", { spaceKey: "key-w2" })] })).toBe(false);
  });

  it("lets a running turn stream without waking, and wakes when that turn ends", () => {
    const busy = space({ status: "working", panes: [pane({ status: "working" })] });
    const { wakes } = settled(busy);
    expect(wakes({ ...busy, feed: [row("b", T0 + 9000)] })).toBe(false);
    expect(wakes(space({ lastFinishedAt: iso(T0 + 9500) }))).toBe(true);
  });

  it("comes back by hand, and a second settle only changes the outcome", () => {
    const k = makeInbox();
    k.inbox.settle(space(), "finished", fleet([space()]));
    k.inbox.settle(space(), "dropped", fleet([space()]));
    expect(k.inbox.getSummary().settled).toMatchObject([{ outcome: "dropped" }]);
    expect(k.inbox.listCalendar(everything).entries).toHaveLength(1);
    expect(k.inbox.wake("w1")).toBe(true);
    expect(k.inbox.wake("w1")).toBe(false);
    expect(k.inbox.getSummary().settled).toEqual([]);
  });

  it("does not hide a new Space that got the id of a closed one", () => {
    const k = makeInbox();
    const [old, other] = [space(), space({ workspaceId: "w2" })];
    k.inbox.settle(old, "finished", fleet([old, other]));
    k.inbox.observe(fleet([other]));
    k.inbox.observe(fleet([other, space({ spaceKey: "new-key", label: "NEW" })]));
    expect(k.inbox.getSummary().settled).toEqual([]);
  });

  it("stays settled when one read misses the Space, and follows a rename", () => {
    const k = makeInbox();
    const [mine, other] = [space(), space({ workspaceId: "w2" })];
    k.inbox.settle(mine, "paused", fleet([mine, other]));
    k.inbox.observe(fleet([other]));
    k.inbox.observe(fleet([mine, other]));
    k.inbox.observe(fleet([{ ...mine, spaceKey: "renamed", label: "RENAMED" }, other]));
    expect(k.inbox.getSummary().settled).toMatchObject([{ workspaceId: "w1", spaceKey: "renamed" }]);
  });
});

describe("the calendar", () => {
  it("writes one range per stretch of work, from when it became active to the settle", () => {
    const k = makeInbox({ agendaItemId: "agd-1" });
    const first = space({ feed: [row("a", T0 - 3 * DAY)] });
    k.inbox.observe(fleet([first]));
    k.tick(HOUR);
    const { entry } = k.inbox.settle(first, "finished", fleet([first]));
    expect(entry).toMatchObject({
      label: "SPACE w1",
      outcome: "finished",
      startAt: iso(T0 - 3 * DAY),
      endAt: iso(T0 + HOUR),
      agendaItemId: "agd-1",
      local: false,
    });

    k.tick(2 * DAY);
    k.inbox.wake("w1");
    const woke = k.now();
    k.tick(DAY);
    k.inbox.settle(first, "dropped", fleet([first]));
    const { entries } = k.inbox.listCalendar(everything);
    expect(entries.map((e) => [e.outcome, e.startAt, e.endAt])).toEqual([
      ["finished", iso(T0 - 3 * DAY), iso(T0 + HOUR)],
      ["dropped", iso(woke), iso(woke + DAY)],
    ]);
  });

  it("extends the same entry when a Space is settled twice on one day", () => {
    const k = makeInbox();
    k.inbox.settle(space(), "paused", fleet([space()]));
    k.tick(HOUR);
    k.inbox.wake("w1");
    k.tick(HOUR);
    k.inbox.settle(space(), "finished", fleet([space()]));
    expect(k.inbox.listCalendar(everything).entries).toMatchObject([{ outcome: "finished", endAt: iso(T0 + 2 * HOUR) }]);
  });

  it("returns what touches the range, and counts every change", () => {
    const k = makeInbox();
    k.inbox.settle(space(), "finished", fleet([space()]));
    const { revision, entries } = k.inbox.listCalendar({ from: T0 - DAY, to: T0 + DAY });
    expect(entries).toHaveLength(1);
    expect(k.inbox.listCalendar({ from: T0 + DAY, to: T0 + 2 * DAY }).entries).toEqual([]);

    const id = entries[0]!.id;
    expect(k.inbox.setCalendarOutcome(id, "paused")).toMatchObject({ outcome: "paused" });
    expect(k.inbox.getSummary().settled).toMatchObject([{ outcome: "paused" }]);
    expect(k.inbox.getSummary().calendarRevision).toBeGreaterThan(revision);
    expect(k.restart().listCalendar(everything).entries).toMatchObject([{ id, outcome: "paused" }]);
    expect(k.inbox.removeCalendarEntry(id)).toBe(true);
    expect(k.inbox.removeCalendarEntry(id)).toBe(false);
    expect(k.inbox.setCalendarOutcome(id, "finished")).toBeNull();
    expect(k.inbox.listCalendar(everything).entries).toEqual([]);
    // The Space itself stays settled: removing history does not bring it back.
    expect(k.inbox.getSummary().settled).toHaveLength(1);
  });

  it("marks the entry of a private Space as local", () => {
    const k = makeInbox();
    const sealed = space({ panes: [pane({ local: true })] });
    expect(k.inbox.settle(sealed, "finished", fleet([sealed])).entry.local).toBe(true);
  });

  it("seals the older entries of a Space that turns private later", () => {
    const k = makeInbox();
    const { entry } = k.inbox.settle(space(), "finished", fleet([space()]));
    const { calendarRevision } = k.inbox.getSummary();
    const sealed = fleet([space({ panes: [pane({ local: true })] })]);
    k.inbox.observe(sealed);
    expect(k.restart().getCalendarEntry(entry.id)?.local).toBe(true);
    // An open calendar loads again, once.
    const after = k.inbox.getSummary().calendarRevision;
    expect(after).toBeGreaterThan(calendarRevision);
    k.inbox.observe(sealed);
    expect(k.inbox.getSummary().calendarRevision).toBe(after);
  });

  it("leaves a sealed entry alone when the Space is public again, and starts a new one", () => {
    const k = makeInbox();
    k.inbox.observe(fleet([space({ local: true })]));
    k.tick(HOUR);
    k.inbox.settle(space({ local: true }), "paused", fleet([space({ local: true })]));
    k.tick(HOUR);
    const { entry } = k.inbox.settle(space(), "finished", fleet([space()]));
    expect(k.inbox.listCalendar(everything).entries).toMatchObject([{ outcome: "paused", local: true }, { id: entry.id, local: false }]);
    // The new one does not tell when the private work began.
    expect(entry.startAt).toBe(iso(T0 + HOUR));
    expect(k.inbox.settle(space(), "dropped", fleet([space()])).entry).toMatchObject({ id: entry.id, outcome: "dropped" });
  });

  it("changes nothing when the entry cannot be saved", () => {
    const k = makeInbox();
    k.inbox.observe(fleet([space()]));
    k.db.exec("DROP TABLE calendar_entries");
    expect(() => k.inbox.settle(space(), "finished", fleet([space()]))).toThrow();
    expect(k.inbox.getSummary().settled).toEqual([]);
    expect(k.inbox.listCalendar(everything).entries).toEqual([]);
  });
});

describe("in the snapshot", () => {
  it("travels with the inbox and the decision threads through a delta, and out again", () => {
    const k = makeInbox();
    k.inbox.settle(space(), "finished", fleet([space()]));
    const before = buildDemoFixture();
    const thread = { decisionId: "J-1", facts: [], factsCheckedAt: null, messages: [], awaitingReply: false, draft: null };
    const after = { ...before, inbox: k.inbox.getSummary(), decisionThreads: [thread] };
    const { delta } = computeSnapshotDelta(before, after, { baseSeq: 1, seq: 2 });
    const applied = applySnapshotDelta(before, delta!);
    expect(applied).toMatchObject({ inbox: after.inbox, decisionThreads: [thread] });
    const wire = Schema.decodeUnknownSync(DeskSnapshot.pick("inbox", "decisionThreads"))(JSON.parse(JSON.stringify(applied)));
    expect(wire).toEqual({ inbox: after.inbox, decisionThreads: [thread] });
    const same = computeSnapshotDelta(after, { ...after, generatedAt: 1 }, { baseSeq: 2, seq: 3 }).delta;
    expect(same ?? {}).not.toHaveProperty("inbox");
    const cleared = { ...before, inbox: null, decisionThreads: null };
    const out = applySnapshotDelta(after, computeSnapshotDelta(after, cleared, { baseSeq: 2, seq: 3 }).delta!);
    expect(out).toMatchObject({ inbox: null, decisionThreads: null });
  });
});
