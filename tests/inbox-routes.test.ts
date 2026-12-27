import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import type { CalendarResponse, SpaceInboxResponse } from "@desk-v2/schema";
import { isDecisionThreadPrivateForRemote } from "@desk-v2/server";
import { decision, pane, space } from "./support/inboxKit.js";
import { startDesk, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const range = "/api/calendar?from=2000-01-01T00:00:00Z&to=2100-01-01T00:00:00Z";
const json = async <T>(res: Promise<Response>) => (await (await res).json()) as T;

describe("inbox routes", () => {
  it("settles a Space on every app without asking Herdr to do anything, and wakes it on new work", async () => {
    const desk = await startDesk(cleanup);
    desk.writeFleet({ status: "idle" });
    await desk.refresh();
    const before = desk.calls();

    const res = await json<SpaceInboxResponse>(desk.post("remote", `/api/spaces/${desk.key}/settle`, { outcome: "paused" }));
    expect(res).toMatchObject({ ok: true, entry: { label: "ALPHA", outcome: "paused" } });
    expect(desk.calls()).toBe(before);
    for (const port of ["local", "remote"] as const) {
      expect((await desk.shown(port)).inbox?.settled).toMatchObject([{ workspaceId: "w1A", outcome: "paused" }]);
    }

    await desk.refresh();
    expect((await desk.shown("local")).inbox?.settled).toHaveLength(1);
    desk.writeFleet({ status: "working" });
    await desk.refresh();
    expect((await desk.shown("remote")).inbox?.settled).toEqual([]);
    // What it did stays in the calendar.
    expect((await json<CalendarResponse>(desk.request("local", "GET", range))).entries).toHaveLength(1);
  });

  it("pins, wakes by hand, and keeps a settled Space settled while Herdr is away", async () => {
    const desk = await startDesk(cleanup);
    desk.writeFleet({ status: "idle" });
    await desk.refresh();
    const space = `/api/spaces/${desk.key}`;
    expect(await json(desk.post("local", `${space}/pin`, { pinned: true }))).toMatchObject({
      inbox: { pinnedWorkspaceIds: ["w1A"] },
    });
    await desk.post("local", `${space}/settle`, { outcome: "finished" });
    desk.setDown(true);
    await desk.refresh();
    expect((await desk.shown("remote")).inbox).toMatchObject({ pinnedWorkspaceIds: ["w1A"], settled: [{ workspaceId: "w1A" }] });
    expect((await desk.post("remote", `${space}/wake`, {})).status).toBe(503);
    expect((await desk.request("remote", "GET", range)).status).toBe(503);
    desk.setDown(false);
    await desk.refresh();
    expect(await json(desk.post("remote", `${space}/wake`, {}))).toMatchObject({ ok: true, inbox: { settled: [] } });
  });

  it("changes and removes calendar entries", async () => {
    const desk = await startDesk(cleanup);
    const { entry } = await json<SpaceInboxResponse>(desk.post("local", `/api/spaces/${desk.key}/settle`, { outcome: "finished" }));
    const route = `/api/calendar/${entry!.id}`;
    expect(await json(desk.request("remote", "PATCH", route, { outcome: "dropped" }))).toMatchObject({ entry: { outcome: "dropped" } });
    expect(await json(desk.request("local", "DELETE", route))).toMatchObject({ ok: true });
    expect((await desk.request("local", "DELETE", route)).status).toBe(404);
    expect((await json<CalendarResponse>(desk.request("local", "GET", range))).entries).toEqual([]);
  });

  it("hides a private Space from a locked phone completely", async () => {
    const desk = await startDesk(cleanup);
    const space = `/api/spaces/${desk.key}`;
    await desk.post("local", `${space}/pin`, { pinned: true });
    const { entry } = await json<SpaceInboxResponse>(desk.post("local", `${space}/settle`, { outcome: "finished" }));
    desk.writeFleet({ cwd: desk.sealed });
    await desk.refresh();
    expect((await desk.shown("local")).spaces[0]!.panes[0]!.local).toBe(true);

    expect((await desk.shown("remote")).inbox).toMatchObject({ pinnedWorkspaceIds: [], settled: [] });
    expect((await json<CalendarResponse>(desk.request("remote", "GET", range))).entries).toEqual([]);
    expect((await desk.request("remote", "PATCH", `/api/calendar/${entry!.id}`, { outcome: "dropped" })).status).toBe(404);
    for (const [action, body] of [["settle", { outcome: "dropped" }], ["pin", { pinned: false }], ["wake", {}]] as const) {
      expect((await desk.post("remote", `${space}/${action}`, body)).status).toBe(403);
    }
    expect((await json<CalendarResponse>(desk.request("local", "GET", range))).entries).toMatchObject([{ outcome: "finished" }]);
  });

  it.each<[string, string, string, object?]>([
    ["an unknown outcome", "POST", "/api/spaces/KEY/settle", { outcome: "snoozed" }],
    ["no pin state", "POST", "/api/spaces/KEY/pin", {}],
    ["a range without dates", "GET", "/api/calendar?from=x&to=y"],
    ["a range that ends before it starts", "GET", "/api/calendar?from=2026-02-01&to=2026-01-01"],
  ])("refuses %s", async (_name, method, route, body) => {
    const desk = await startDesk(cleanup);
    expect((await desk.request("local", method, route.replace("KEY", desk.key), body)).status).toBe(400);
  });
});

describe("decision thread routes", () => {
  const start = async () => {
    const desk = await startDesk(cleanup);
    desk.decisions.push(decision("J-1", { space: "ALPHA", spaceKey: desk.key, paneId: "w1A:p1" }));
    desk.writeFleet({ status: "idle" });
    await desk.refresh();
    return desk;
  };

  it("sends a message to the agent once, keeps the decision open, and shows it on both apps", async () => {
    const desk = await start();
    const body = { text: "What does\nthis change?", requestId: "r-1" };
    const [first, again] = await Promise.all([
      desk.post("remote", "/api/decisions/J-1/steer", body),
      desk.post("remote", "/api/decisions/J-1/steer", body),
    ]);
    expect([first.status, again.status]).toEqual([200, 200]);
    const sent = desk.calls().split("\n").filter((l) => l.includes("About decision J-1"));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("(it stays open, this is not the answer): What does this change?");
    const shown = await desk.shown("local");
    expect(shown.decisions[0]!.status).toBe("open");
    expect(shown.decisionThreads).toMatchObject([
      { decisionId: "J-1", awaitingReply: true, messages: [{ from: "person", text: "What does\nthis change?" }] },
    ]);
  });

  it("carries a draft from one app to the other", async () => {
    const desk = await start();
    await desk.post("local", "/api/decisions/J-1/draft", { text: "Yes, but", clientId: "mac" });
    expect((await desk.shown("remote")).decisionThreads).toMatchObject([
      { draft: { text: "Yes, but", revision: 1, clientId: "mac" } },
    ]);
  });

  it("refuses a closed decision, an empty message, control characters and a pane that waits for a permission", async () => {
    const desk = await start();
    const steer = (id: string, text: string) => desk.post("local", `/api/decisions/${id}/steer`, { text, requestId: "r-2" });
    expect((await steer("J-9", "hello")).status).toBe(404);
    expect((await steer("J-1", "  ")).status).toBe(400);
    expect((await steer("J-1", "a\u001bb")).status).toBe(400);
    desk.writeFleet({ status: "blocked" });
    await desk.refresh();
    expect((await steer("J-1", "hello")).status).toBe(409);
    expect(desk.calls()).not.toContain("About decision");
  });

  it("treats a decision as private when the agent that asked works in a private Space", async () => {
    const desk = await start();
    desk.decisions[0] = decision("J-1", { space: "OTHER", spaceKey: "another-space", paneId: "w1A:p1" });
    desk.writeFleet({ cwd: desk.sealed, status: "idle" });
    await desk.refresh();
    await desk.post("local", "/api/decisions/J-1/draft", { text: "secret", clientId: "mac" });
    expect((await desk.shown("remote")).decisionThreads).toEqual([]);
    expect((await desk.post("remote", "/api/decisions/J-1/steer", { text: "x", requestId: "r-4" })).status).toBe(404);
    expect(desk.calls()).not.toContain("About decision");
  });

  it("treats a decision as private when its agent is retired in a private Space, or when no live Space has it", () => {
    const hidden = isDecisionThreadPrivateForRemote;
    const card = decision("J-1", { spaceKey: "old-name", paneId: "w1:p1" });
    const retired = (local: boolean) => space({ panes: [pane({ role: "retired", local })] });
    expect(hidden(card, [retired(true)])).toBe(true);
    expect(hidden(card, [retired(false)])).toBe(false);
    expect(hidden(card, [space({ workspaceId: "w2" })])).toBe(true);
  });

  it("keeps the thread from a locked phone when the Space turned private while its message was on the way", async () => {
    const desk = await start();
    await desk.post("local", "/api/decisions/J-1/draft", { text: "public draft", clientId: "mac" });
    const { sendPrompt } = desk.herdr;
    desk.herdr.sendPrompt = (...args) =>
      Effect.tap(sendPrompt(...args), () =>
        Effect.promise(async () => {
          desk.writeFleet({ cwd: desk.sealed, status: "idle" });
          await desk.refresh();
        })
      );
    const sending = desk.post("remote", "/api/decisions/J-1/steer", { text: "Why?", requestId: "r-5" });
    expect(await json(sending)).toEqual({ ok: true });
  });

  it("does not show a draft from the private time of a Space that is public again", async () => {
    const desk = await start();
    desk.writeFleet({ cwd: desk.sealed, status: "idle" });
    await desk.refresh();
    await desk.post("local", "/api/decisions/J-1/draft", { text: "secret", clientId: "mac" });
    desk.writeFleet({ status: "idle" });
    await desk.refresh();
    expect((await desk.shown("local")).decisionThreads).toMatchObject([{ draft: { text: "secret", local: true } }]);
    expect((await desk.shown("remote")).decisionThreads).toMatchObject([{ decisionId: "J-1", draft: null }]);
  });

  it("hides the thread of a private decision from a locked phone", async () => {
    const desk = await start();
    await desk.post("local", "/api/decisions/J-1/draft", { text: "secret", clientId: "mac" });
    desk.writeFleet({ cwd: desk.sealed, status: "idle" });
    await desk.refresh();
    expect((await desk.shown("local")).decisionThreads).toHaveLength(1);
    expect((await desk.shown("remote")).decisionThreads).toEqual([]);
    expect((await desk.post("remote", "/api/decisions/J-1/steer", { text: "x", requestId: "r-3" })).status).toBe(404);
    expect((await desk.post("remote", "/api/decisions/J-1/draft", { text: "x", clientId: "phone" })).status).toBe(404);
  });
});
