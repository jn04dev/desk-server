import { afterEach, describe, expect, it } from "vitest";
import type { DeskSnapshot, SpaceGroupsResponse } from "@desk-v2/schema";
import { spaceKey } from "@desk-v2/server";
import { runDeskGroup } from "../packages/server/src/cli/deskGroup.js";
import { startDesk, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

type Port = "local" | "remote";
type Desk = Awaited<ReturnType<typeof startDesk>>;

const BETA = spaceKey("BETA");
const placeRoute = (key: string) => `/api/spaces/${key}/group`;

/** ALPHA and BETA side by side, and shorthands for the group routes. */
async function start(opts: Parameters<typeof startDesk>[1] = {}) {
  const desk = await startDesk(cleanup, opts);
  const fleet = async (o: { alpha?: string; beta?: string } = {}) => {
    desk.writeFleet({ status: "idle", ...(o.alpha ? { cwd: o.alpha } : {}), others: [{ label: "BETA", ...(o.beta ? { cwd: o.beta } : {}) }] });
    await desk.refresh();
  };
  await fleet();
  const send = async (port: Port, method: string, route: string, body?: object | null, headers?: Record<string, string>) => {
    const res = await desk.request(port, method, route, body as object, headers);
    return { status: res.status, ...((await res.json()) as SpaceGroupsResponse) };
  };
  const create = async (port: Port, name: string, key?: string) =>
    send(port, "POST", "/api/space-groups", { name, ...(key ? { spaceKey: key } : {}) });
  const names = async (port: Port) => (await desk.shown(port)).spaceGroups?.groups.map((g) => g.name);
  return { desk, fleet, send, create, names };
}

const placeOf = (snap: DeskSnapshot, workspaceId: string) =>
  snap.spaceGroups?.assignments.find((a) => a.workspaceId === workspaceId);

describe("space group routes", () => {
  it("creates, fills, renames, moves and deletes groups on every app, and never asks Herdr to do anything", async () => {
    const { desk, send, create, names } = await start();
    const before = desk.calls();
    const work = await create("remote", "Work");
    const home = await create("local", "Home", desk.key);
    expect(work).toMatchObject({ status: 200, ok: true, group: { name: "Work", createdBy: "user" } });
    expect(placeOf(await desk.shown("remote"), "w1A")).toMatchObject({ groupId: home.group!.id, assignedBy: "user" });
    expect(await send("local", "PATCH", `/api/space-groups/${work.group!.id}`, { name: "Office" })).toMatchObject({ ok: true });
    expect(await send("local", "PATCH", `/api/space-groups/${home.group!.id}`, { beforeId: work.group!.id })).toMatchObject({ ok: true });
    expect(await names("local")).toEqual(["Home", "Office"]);
    expect(await send("local", "POST", placeRoute(BETA), { groupId: home.group!.id, source: "user" })).toMatchObject({ ok: true });
    expect(await send("local", "DELETE", `/api/space-groups/${home.group!.id}`)).toMatchObject({ ok: true });
    const shown = await desk.shown("local");
    expect(shown.spaceGroups?.groups.map((g) => g.name)).toEqual(["Office"]);
    // Empty, and renamed where private things are open: a locked phone does not learn the new name.
    expect(await names("remote")).toEqual([]);
    expect(placeOf(shown, "w1A")).toMatchObject({ groupId: null, assignedBy: "agent" });
    expect(shown.spaces.map((s) => s.label)).toEqual(["ALPHA", "BETA"]);
    expect(desk.calls()).toBe(before);
  });

  it("refuses an agent that wants to move a Space a person placed, and says so", async () => {
    const { desk, send, create } = await start();
    const mine = (await create("local", "Mine", desk.key)).group!;
    for (const body of [{ groupName: "Theirs" }, { groupId: null }, { auto: true }]) {
      const refused = await send("local", "POST", placeRoute(desk.key), { ...body, source: "agent" });
      expect(refused).toMatchObject({ status: 409, ok: false, keptUserChoice: true });
    }
    expect(placeOf(await desk.shown("local"), "w1A")).toMatchObject({ groupId: mine.id, assignedBy: "user" });
    expect(await send("local", "POST", placeRoute(desk.key), { auto: true, source: "user" })).toMatchObject({ ok: true });
    expect(await send("local", "POST", placeRoute(desk.key), { groupName: "Theirs", source: "agent" })).toMatchObject({ ok: true });
  });

  it("ungroups with an empty group or with no body at all", async () => {
    const { desk, send, create } = await start();
    const { id } = (await create("local", "Mine", desk.key)).group!;
    expect(await send("local", "POST", placeRoute(desk.key), { groupId: null, source: "user" })).toMatchObject({ ok: true });
    expect(placeOf(await desk.shown("local"), "w1A")).toMatchObject({ groupId: null, assignedBy: "user" });
    await send("local", "POST", placeRoute(desk.key), { groupId: id, source: "user" });
    const res = await fetch(new URL(placeRoute(desk.key), desk.wsUrl("local", "/").replace("ws", "http")), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...desk.headers("local") },
      body: "null",
    });
    expect(res.status).toBe(200);
    expect(placeOf(await desk.shown("local"), "w1A")).toMatchObject({ groupId: null, assignedBy: "user" });
  });

  it("sorts new Spaces by itself, and shows that with the first snapshot", async () => {
    const { desk } = await start({ spaceGroups: { autoAssign: true, categories: [{ name: "Greek", match: ["alpha"] }] } });
    const shown = await desk.shown("remote");
    expect(shown.spaceGroups?.groups).toMatchObject([{ name: "Greek", createdBy: "agent" }]);
    expect(placeOf(shown, "w1A")).toMatchObject({ assignedBy: "agent" });
    expect(placeOf(shown, "w2A")).toBeUndefined();
  });

  it.each<[string, string, string, object, number]>([
    ["a group without a name", "POST", "/api/space-groups", {}, 400],
    ["an empty name", "POST", "/api/space-groups", { name: " " }, 400],
    ["a new group for a Space that is not there", "POST", "/api/space-groups", { name: "A", spaceKey: "nope" }, 404],
    ["a change of a group that is not there", "PATCH", "/api/space-groups/nope", { name: "A" }, 404],
    ["a change that changes nothing", "PATCH", "/api/space-groups/nope", {}, 400],
    ["a group that is not there", "POST", "/api/spaces/KEY/group", { groupId: "nope", source: "user" }, 404],
    ["a choice that does not say whose it is", "POST", "/api/spaces/KEY/group", { groupId: null }, 400],
    ["a choice of nothing", "POST", "/api/spaces/KEY/group", { source: "agent" }, 400],
    ["a Space that is not there", "POST", "/api/spaces/nope/group", { groupId: null, source: "user" }, 404],
  ])("refuses %s", async (_name, method, route, body, status) => {
    const { desk, send } = await start();
    expect((await send("local", method, route.replace("KEY", desk.key), body)).status).toBe(status);
  });
});

describe("a locked phone", () => {
  it("sees no private Space, no name of a private group, and cannot tell that there is one", async () => {
    const { desk, fleet, send, create, names } = await start();
    const shared = (await create("local", "Shared", desk.key)).group!;
    await fleet({ beta: desk.sealed });
    const clinic = (await create("local", "Clinic", BETA)).group!;
    expect(await names("local")).toEqual(["Shared", "Clinic"]);

    const shown = await desk.shown("remote");
    expect(shown.spaceGroups).toMatchObject({ groups: [{ name: "Shared" }], assignments: [{ workspaceId: "w1A" }] });
    expect(JSON.stringify(shown.spaceGroups)).not.toMatch(/Clinic|w2A/);
    // Every way to ask for the hidden group answers as for one that never was.
    expect((await send("remote", "PATCH", `/api/space-groups/${clinic.id}`, { name: "X" })).status).toBe(404);
    expect((await send("remote", "PATCH", `/api/space-groups/${shared.id}`, { beforeId: clinic.id })).status).toBe(404);
    expect((await send("remote", "DELETE", `/api/space-groups/${clinic.id}`)).status).toBe(404);
    expect((await send("remote", "POST", placeRoute(desk.key), { groupId: clinic.id, source: "user" })).status).toBe(404);
    expect((await send("remote", "POST", placeRoute(desk.key), { groupName: "Clinic", source: "agent" })).status).toBe(403);
    const same = await create("remote", "Clinic");
    expect(same).toMatchObject({ status: 200, spaceGroups: { groups: [{ name: "Shared" }, { name: "Clinic" }] } });
    expect(JSON.stringify(same)).not.toMatch(/w2A/);
    expect(await names("local")).toEqual(["Shared", "Clinic", "Clinic"]);
  });

  it("changes nothing when one half of a change is refused", async () => {
    const { desk, send, create, names } = await start();
    const shared = (await create("local", "Shared", desk.key)).group!;
    const route = `/api/space-groups/${shared.id}`;
    expect((await send("remote", "PATCH", route, { name: "Other", beforeId: "nope" })).status).toBe(404);
    expect(await names("local")).toEqual(["Shared"]);
    expect(await send("remote", "PATCH", route, { name: "Other", beforeId: null })).toMatchObject({ ok: true, group: { name: "Other" } });
  });

  it("cannot move a private Space, not even out of a group it can see and deletes", async () => {
    const { desk, fleet, send, create, names } = await start();
    const shared = (await create("local", "Shared", desk.key)).group!;
    await send("local", "POST", placeRoute(BETA), { groupId: shared.id, source: "user" });
    await fleet({ beta: desk.sealed });
    for (const body of [{ groupId: null, source: "user" }, { auto: true, source: "user" }]) {
      expect((await send("remote", "POST", placeRoute(BETA), body)).status).toBe(403);
    }
    expect((await create("remote", "Mine", BETA)).status).toBe(403);
    expect(await names("local")).toEqual(["Shared"]);
    expect(await send("remote", "DELETE", `/api/space-groups/${shared.id}`)).toMatchObject({ ok: true, spaceGroups: { groups: [] } });
    expect(placeOf(await desk.shown("local"), "w2A")).toMatchObject({ groupId: shared.id, assignedBy: "user" });
    expect(placeOf(await desk.shown("local"), "w1A")).toMatchObject({ groupId: null });
  });

  it("sees everything after an unlock", async () => {
    const { desk, fleet, create } = await start();
    await fleet({ beta: desk.sealed });
    await create("local", "Clinic", BETA);
    const { localUnlockToken } = (await (await desk.post("remote", "/api/local-unlock", {})).json()) as { localUnlockToken: string };
    const res = await desk.request("remote", "GET", "/api/snapshot", undefined, { "X-Desk-Local-Unlock": localUnlockToken });
    expect(((await res.json()) as DeskSnapshot).spaceGroups?.groups.map((g) => g.name)).toEqual(["Clinic"]);
  });

  it("keeps the groups of the Spaces on screen while Herdr is away, and changes nothing then", async () => {
    const { desk, send, create, names } = await start();
    const { id } = (await create("local", "Shared", desk.key)).group!;
    desk.setDown(true);
    await desk.refresh();
    expect(await names("remote")).toEqual(["Shared"]);
    expect((await send("remote", "DELETE", `/api/space-groups/${id}`)).status).toBe(503);
    expect((await send("local", "POST", placeRoute(desk.key), { groupId: null, source: "user" })).status).toBe(503);
  });
});

describe("desk-group", () => {
  const run = async (desk: Desk, argv: string[], env: Record<string, string> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const port = new URL(desk.wsUrl("local", "/")).port;
    const code = await runDeskGroup(argv, { fetch, env: { DESK_PORT: port, ...env }, out: (l) => out.push(l), err: (l) => err.push(l) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("lets an agent sort its own Space, and lists what there is", async () => {
    const { desk } = await start();
    const own = { HERDR_WORKSPACE_ID: "w1A" };
    expect(await run(desk, ["assign", "Research"], own)).toMatchObject({ code: 0, out: "ALPHA is in Research" });
    expect(await run(desk, ["assign", "research", "--space", "beta"], own)).toMatchObject({ code: 0, out: "BETA is in Research" });
    expect((await run(desk, ["list"])).out).toBe("Research\n  ALPHA (agent)\n  BETA (agent)");
    expect(placeOf(await desk.shown("local"), "w1A")).toMatchObject({ assignedBy: "agent" });
  });

  it("leaves a person's choice alone and says so with its own exit code", async () => {
    const { desk, create } = await start();
    await create("local", "Mine", desk.key);
    const kept = await run(desk, ["assign", "Research", "--space", desk.key]);
    expect(kept.code).toBe(3);
    expect(kept.err).toMatch(/person/);
    expect((await run(desk, ["list"])).out).toBe("Mine\n  ALPHA (person)\nUngrouped\n  BETA");
  });

  it("passes on what the server says when it does not get the Spaces", async () => {
    const err: string[] = [];
    const io = { env: {}, out: () => {}, err: (line: string) => err.push(line) };
    const answer = (status: number, body: object) => async () => new Response(JSON.stringify(body), { status });
    expect(await runDeskGroup(["list"], { ...io, fetch: answer(503, { error: "Not now." }) })).toBe(1);
    expect(await runDeskGroup(["assign", "A", "--space", "x"], { ...io, fetch: answer(500, {}) })).toBe(1);
    expect(err).toEqual(["desk-group: Not now.", "desk-group: the request failed (HTTP 500)"]);
  });

  it("explains wrong use", async () => {
    const { desk } = await start();
    for (const argv of [[], ["assign"], ["assign", "A"], ["assign", "A", "--as-user"], ["drop"]]) {
      expect((await run(desk, argv)).code).toBe(2);
    }
    expect((await run(desk, ["assign", "A", "--space", "nope"])).code).toBe(1);
    expect((await run(desk, ["--help"])).out).toMatch(/^Usage: desk-group/);
  });
});
