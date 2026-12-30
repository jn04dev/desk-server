import { afterEach, describe, expect, it } from "vitest";
import type { AgendaSummary, AgendaUpsertRequest, SpaceInboxResponse } from "@desk-v2/schema";
import { createAgendaService, type AgendaCaller, type AgendaServiceApi } from "@desk-v2/server";
import { startDesk, type Cleanup } from "./support/deskOverHerdr.js";
import { space } from "./support/inboxKit.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const AGENT: AgendaCaller = { actor: "agent" };
const USER: AgendaCaller = { actor: "user" };
const ctx = { spaces: [space({ workspaceId: "w1A", label: "ALPHA" }), space({ workspaceId: "w2A", label: "BETA" })] };

function add(agenda: AgendaServiceApi, req: AgendaUpsertRequest, caller = AGENT): string {
  const res = agenda.upsert({ space: "w1A", ...req }, ctx, caller);
  if (!res.ok || !res.item) throw new Error(JSON.stringify(res));
  return res.item.id;
}
const statusOf = (agenda: AgendaServiceApi, id: string) => agenda.getItem(id, ctx)?.status;

describe("Agenda items of a finished Space", () => {
  it("marks its open agent items done, and no other", () => {
    const agenda = createAgendaService();
    const done = [
      add(agenda, { title: "open" }),
      add(agenda, { title: "working", status: "in_progress" }),
      add(agenda, { title: "waiting", status: "waiting" }),
    ];
    const sub = add(agenda, { title: "step", parent: done[0] });
    const kept = {
      snoozed: add(agenda, { title: "parked", status: "snoozed" }),
      otherSpace: add(agenda, { title: "beta", space: "w2A" }),
      noSpace: add(agenda, { title: "loose", space: null }),
      mine: add(agenda, { title: "mine" }, USER),
      edited: add(agenda, { title: "edited" }),
    };
    agenda.patch(kept.edited, { title: "edited by me" }, ctx, USER);
    const dismissed = add(agenda, { title: "gone" });
    agenda.patch(dismissed, { dismissed: true }, ctx, USER);
    const revision = agenda.revision();

    expect(agenda.completeForSpace("w1A")).toBe(4);
    for (const id of [...done, sub]) expect(statusOf(agenda, id)).toBe("done");
    for (const [name, id] of Object.entries(kept)) expect(statusOf(agenda, id), name).not.toBe("done");
    expect(agenda.getItem(dismissed, ctx)).toMatchObject({ status: "open" });
    expect(agenda.getItem(done[0]!, ctx)).toMatchObject({ userEditedAt: null, owner: "agent" });
    expect(agenda.revision()).toBeGreaterThan(revision);
    expect(agenda.completeForSpace("w1A")).toBe(0);
    expect(agenda.completeForSpace("")).toBe(0);
  });

  it("keeps an objective open while a person's sub-task under it is open", () => {
    const agenda = createAgendaService();
    const parent = add(agenda, { title: "objective" });
    const mine = add(agenda, { title: "my step", parent }, USER);
    const theirs = add(agenda, { title: "agent step", parent });
    expect(agenda.completeForSpace("w1A")).toBe(1);
    expect([statusOf(agenda, parent), statusOf(agenda, mine), statusOf(agenda, theirs)]).toEqual(["open", "open", "done"]);
    agenda.patch(mine, { status: "done" }, ctx, USER);
    expect(agenda.completeForSpace("w1A")).toBe(1);
    expect(statusOf(agenda, parent)).toBe("done");
  });
});

describe("settling a Space over HTTP", () => {
  const settle = async (desk: Awaited<ReturnType<typeof startDesk>>, outcome: string) =>
    (await (await desk.post("local", `/api/spaces/${desk.key}/settle`, { outcome })).json()) as SpaceInboxResponse;
  const post = async (desk: Awaited<ReturnType<typeof startDesk>>) => {
    const res = await desk.post("local", "/api/agenda/items", { title: "Ship it", space: "w1A", actor: "agent" });
    expect(res.status).toBeLessThan(300);
  };
  const statuses = async (desk: Awaited<ReturnType<typeof startDesk>>) =>
    ((await (await desk.request("local", "GET", "/api/agenda?includeDone=1")).json()) as AgendaSummary).items.map(
      (i) => i.status
    );

  it("completes on finished only, and the calendar keeps its link", async () => {
    const desk = await startDesk(cleanup);
    desk.writeFleet({ status: "idle" });
    await desk.refresh();
    await post(desk);

    for (const outcome of ["paused", "dropped"]) {
      await settle(desk, outcome);
      expect(await statuses(desk), outcome).toEqual(["open"]);
    }
    const first = await settle(desk, "finished");
    expect(first.entry?.agendaItemId).toMatch(/^agd-/);
    expect(await statuses(desk)).toEqual(["done"]);
    expect((await desk.shown("local")).agenda).toMatchObject({ openObjectiveCount: 0 });
    // Settling again finds no open objective; the entry keeps the one it had.
    expect((await settle(desk, "finished")).entry?.agendaItemId).toBe(first.entry?.agendaItemId);
  });

  it("leaves a hidden item alone when a locked phone settles, and completes it from the Mac", async () => {
    const desk = await startDesk(cleanup);
    desk.writeFleet({ status: "idle" });
    await desk.refresh();
    const add = async (title: string, extra: object = {}) => {
      const res = await desk.post("local", "/api/agenda/items", { title, space: "w1A", actor: "agent", ...extra });
      return ((await res.json()) as { item: { id: string } }).item.id;
    };
    const open = await add("public");
    const hidden = await add("private", { local: true });
    const secret = await add("private objective", { local: true });
    const under = await add("step under it", { parent: secret });
    const titlesDone = async () =>
      (
        (await (await desk.request("local", "GET", "/api/agenda?includeDone=1")).json()) as AgendaSummary
      ).items.filter((i) => i.status === "done").map((i) => i.id);

    await desk.post("remote", `/api/spaces/${desk.key}/settle`, { outcome: "finished" });
    expect(await titlesDone()).toEqual([open]);

    await desk.post("local", `/api/spaces/${desk.key}/settle`, { outcome: "finished" });
    expect(await titlesDone()).toEqual(expect.arrayContaining([open, hidden, secret, under]));
    expect(await titlesDone()).toHaveLength(4);
  });
});
