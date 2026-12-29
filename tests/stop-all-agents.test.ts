import os from "node:os";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { StopAllAgentsResponse } from "@desk-v2/schema";
import { createSqliteEventStore, makeStopAllAgents, type StopAllAgentsInput } from "@desk-v2/server";
import { createFakeBackend, type FakeBackend } from "./support/fakeBackend.js";
import { startDesk, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

let requests = 0;
function start(fake: FakeBackend, opts: { protectedWorkspaceId?: string; wait?: () => Promise<void> } = {}) {
  const store = createSqliteEventStore(":memory:");
  cleanup.push(() => store.close());
  const stopAll = makeStopAllAgents({
    backend: fake.backend,
    store,
    deskWorkspaceLabel: "Desk HQ",
    isFixture: false,
    wait: async () => {},
    ...opts,
  });
  const stop = (input: Partial<StopAllAgentsInput> = {}) => {
    requests += 1;
    return stopAll({
      requestId: `r${requests}`,
      deviceId: null,
      portKind: "local",
      unlocked: true,
      isRefusedWorkspace: () => false,
      ...input,
    });
  };
  return { store, stop };
}

const running = (fake: FakeBackend) => fake.panes.filter((pane) => pane.agent).map((pane) => pane.paneId);
const NEVER = Number.POSITIVE_INFINITY;

describe("stopping all agents", () => {
  it("lets every agent exit by itself, and leaves Spaces, panes and shells", async () => {
    const fake = createFakeBackend(os.tmpdir());
    fake.addSpace("ALPHA", ["claude", null], 3);
    fake.addSpace("ATHENA", ["agy"], 4);
    const { stop, store } = start(fake);
    expect(await stop()).toEqual({ ok: true, stopped: 2, forced: 0, protected: 0, skipped: 1, errors: [] });
    expect(running(fake)).toEqual([]);
    expect(fake.panes).toHaveLength(3);
    expect(fake.callsTo("closePane")).toEqual([]);
    expect(store.recentEvents(1)[0]).toMatchObject({ kind: "stop_all_agents", summary: "Stopped 2 agents" });
  });

  it("closes the pane of an agent that does not exit, and keeps its Space with a shell", async () => {
    const fake = createFakeBackend(os.tmpdir());
    const [stuck] = fake.addSpace("ALPHA", ["claude"], NEVER);
    const [second, shell] = fake.addSpace("BETA", ["codex", null], NEVER);
    expect(await start(fake).stop()).toMatchObject({ ok: true, stopped: 2, forced: 2, errors: [] });
    expect(fake.spaces.map((s) => s.label)).toEqual(["ALPHA", "BETA"]);
    expect(fake.panes.map((p) => p.paneId)).not.toContain(stuck!.paneId);
    expect(fake.panes.map((p) => p.paneId)).not.toContain(second!.paneId);
    expect(fake.panes.map((p) => p.paneId)).toContain(shell!.paneId);
    // Only the Space that would have been empty got a new shell.
    expect(fake.callsTo("createTab")).toEqual([`createTab ${stuck!.workspaceId} shell`]);
  });

  it.each([
    ["the Space it runs in", "OTHER NAME", true],
    ["a Space named DESK", "desk", false],
    ["the Space with the configured label", "Desk HQ", false],
  ])("never touches %s", async (_what, label, byId) => {
    const fake = createFakeBackend(os.tmpdir());
    const [server] = fake.addSpace(label, ["claude", null], 1);
    const [worker] = fake.addSpace("ALPHA", ["claude"], 1);
    const { stop } = start(fake, byId ? { protectedWorkspaceId: server!.workspaceId } : {});
    expect(await stop()).toMatchObject({ ok: true, stopped: 1, protected: 1, skipped: 1 });
    expect(running(fake)).toEqual([server!.paneId]);
    expect(fake.calls.filter((call) => call.includes(server!.workspaceId))).toEqual([]);
    expect(fake.callsTo("sendKeys")).toEqual([`sendKeys ${worker!.paneId} ctrl+c`]);
  });

  it("leaves a Space the caller may not touch alone, and out of the counts", async () => {
    const fake = createFakeBackend(os.tmpdir());
    const [secret] = fake.addSpace("HEALTH", ["claude", null], 1);
    fake.addSpace("ALPHA", ["claude"], 1);
    const res = await start(fake).stop({ portKind: "remote", isRefusedWorkspace: (id) => id === secret!.workspaceId });
    expect(res).toEqual({ ok: true, stopped: 1, forced: 0, protected: 0, skipped: 0, errors: [] });
    expect(running(fake)).toEqual([secret!.paneId]);
  });

  it("also stops an agent that starts in the meantime", async () => {
    const fake = createFakeBackend(os.tmpdir());
    const [lead] = fake.addSpace("ALPHA", ["claude"], 2);
    let rounds = 0;
    const { stop } = start(fake, {
      wait: async () => {
        rounds += 1;
        if (rounds === 1) fake.addAgent(lead!.workspaceId, "codex");
      },
    });
    expect(await stop()).toMatchObject({ ok: true, stopped: 2 });
    expect(running(fake)).toEqual([]);
  });

  it("names an agent it could not stop", async () => {
    const fake = createFakeBackend(os.tmpdir());
    const [stuck] = fake.addSpace("ALPHA", ["claude", null], NEVER);
    fake.addSpace("BETA", ["claude"], 1);
    fake.fail("closePane", /./, new Error("herdr is busy"));
    expect(await start(fake).stop()).toEqual({
      ok: false,
      stopped: 1,
      forced: 0,
      protected: 0,
      skipped: 1,
      errors: [{ paneId: stuck!.paneId, error: "herdr is busy" }],
      error: "1 of 2 agents could not be stopped.",
    });
  });

  it("does not delete a Space when it cannot get a shell", async () => {
    const fake = createFakeBackend(os.tmpdir());
    fake.addSpace("ALPHA", ["claude"], NEVER);
    fake.fail("createTab", /./, new Error("no tab"));
    expect(await start(fake).stop()).toMatchObject({ ok: false, stopped: 0, errors: [{ error: "no tab" }] });
    expect(fake.spaces).toHaveLength(1);
  });

  it("stops nothing when Herdr does not answer", async () => {
    const fake = createFakeBackend(os.tmpdir());
    fake.addSpace("ALPHA", ["claude"], 1);
    fake.fail("readSnapshot", /^$/, new Error("not running"));
    expect(await start(fake).stop()).toMatchObject({ ok: false, notTried: "offline", stopped: 0 });
    expect(running(fake)).toHaveLength(1);
  });

  it("runs once per request, and one at a time", async () => {
    const fake = createFakeBackend(os.tmpdir());
    fake.addSpace("ALPHA", ["claude"], 1);
    const { stop } = start(fake);
    const [first, second] = await Promise.all([stop({ requestId: "same" }), stop({ requestId: "other" })]);
    expect(first).toMatchObject({ ok: true, stopped: 1 });
    expect(second).toMatchObject({ ok: false, notTried: "busy" });
    fake.addSpace("BETA", ["claude"], 1);
    expect(await stop({ requestId: "same" })).toEqual(first);
    expect(running(fake)).toHaveLength(1);
  });
});

describe("who learns what about a stop", () => {
  const locked = { portKind: "remote", deviceId: "dev-1", unlocked: false } as const;

  it("answers a repeated request only for the same caller with the same access", async () => {
    const fake = createFakeBackend(os.tmpdir());
    const [secret] = fake.addSpace("HEALTH", ["claude"], 1);
    fake.addSpace("ALPHA", ["claude"], 1);
    const { stop } = start(fake);
    const isRefusedWorkspace = (id: string) => id === secret!.workspaceId;
    expect(await stop({ ...locked, requestId: "same", isRefusedWorkspace })).toMatchObject({ stopped: 1 });
    // The Mac asks with the same id, and still gets its private Space stopped.
    expect(await stop({ requestId: "same" })).toMatchObject({ ok: true, stopped: 1 });
    expect(running(fake)).toEqual([]);
    expect(await stop({ ...locked, deviceId: "dev-2", requestId: "same", isRefusedWorkspace })).toMatchObject({ stopped: 0 });
  });

  it("keeps a stop that could count private Spaces out of what a locked phone may read", async () => {
    const fake = createFakeBackend(os.tmpdir());
    const { stop, store } = start(fake);
    await stop();
    expect(store.recentEvents(1)[0]).toMatchObject({ kind: "stop_all_agents", isPrivate: true });
    await stop(locked);
    expect(store.recentEvents(1)[0]).toMatchObject({ kind: "stop_all_agents", isPrivate: false });
  });

  it("fails, and names no pane, when the caller loses its access on the way", async () => {
    const fake = createFakeBackend(os.tmpdir());
    fake.addSpace("ALPHA", ["claude"], 1);
    fake.addSpace("BETA", ["claude"], NEVER);
    let access = true;
    const { stop } = start(fake, { wait: async () => void (access = false) });
    const res = await stop({ requestId: "lost", isRefusedWorkspace: () => !access });
    expect(res).toMatchObject({ ok: false, stopped: 1, errors: [], error: "Access ended before every agent was stopped." });
    expect(fake.callsTo("sendKeys")).toHaveLength(2);
    expect(fake.callsTo("closePane")).toEqual([]);
    access = true;
    expect(await stop({ requestId: "lost", isRefusedWorkspace: () => false })).toMatchObject({ ok: true, stopped: 1 });
  });
});

describe("access that ends while panes are being closed", () => {
  it("closes no further pane", async () => {
    const fake = createFakeBackend(os.tmpdir());
    fake.addSpace("ALPHA", ["claude", "codex", null], NEVER);
    fake.addSpace("BETA", ["claude", null], NEVER);
    const { stop } = start(fake);
    const res = await stop({ isRefusedWorkspace: () => fake.callsTo("closePane").length > 0 });
    expect(res).toMatchObject({ ok: false, stopped: 1, forced: 1, errors: [], error: "Access ended before every agent was stopped." });
    expect(fake.callsTo("closePane")).toHaveLength(1);
  });
});

describe("POST /api/system/stop-all-agents", () => {
  const route = "/api/system/stop-all-agents";
  const body = { confirmed: true, requestId: "quit-1" };

  async function startWithFleet() {
    const fake = createFakeBackend(os.tmpdir());
    const [open] = fake.addSpace("ALPHA", ["claude"], 1);
    const [sealed] = fake.addSpace("HEALTH", ["claude"], 1);
    const [server] = fake.addSpace("DESK", ["claude"], 1);
    // A folder with this name is private whatever the settings say.
    Object.assign(sealed!, { cwd: `${os.homedir()}/health` });
    const desk = await startDesk(cleanup, { backend: fake.backend });
    return { fake, desk, open: open!.paneId, sealed: sealed!.paneId, server: server!.paneId };
  }

  it("stops every agent but Desk's own for the Mac itself", async () => {
    const { fake, desk, server } = await startWithFleet();
    const res = await desk.post("local", route, body);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(Schema.decodeUnknownSync(StopAllAgentsResponse)(json)).toMatchObject({ ok: true, stopped: 2, protected: 1 });
    expect(json).not.toHaveProperty("notTried");
    expect(running(fake)).toEqual([server]);
  });

  it("does not let a locked phone reach a private Space, or learn of it", async () => {
    const { fake, desk, open, sealed, server } = await startWithFleet();
    const res = await desk.post("remote", route, body);
    expect(await res.json()).toMatchObject({ ok: true, stopped: 1 });
    expect(running(fake)).toEqual([sealed, server]);
    expect(fake.callsTo("sendKeys")).toEqual([`sendKeys ${open} ctrl+c`]);
  });

  it("refuses callers without a device key, web pages of other origins, and unconfirmed requests", async () => {
    const { fake, desk } = await startWithFleet();
    const all = running(fake);
    const refused = await Promise.all([
      desk.request("remote", "POST", route, body, { Authorization: "" }),
      desk.request("remote", "POST", route, body, { Authorization: "Bearer nobody" }),
      desk.request("local", "POST", route, body, { Origin: "https://evil.example" }),
    ]);
    for (const res of refused) expect([401, 403]).toContain(res.status);
    for (const bad of [{}, { requestId: "r" }, { confirmed: false, requestId: "r" }, { confirmed: true }, { confirmed: true, requestId: "" }]) {
      expect((await desk.post("local", route, bad)).status).toBe(400);
    }
    expect((await desk.request("local", "GET", route)).status).toBe(404);
    expect(running(fake)).toEqual(all);
  });

  it("answers 503 when Herdr is away", async () => {
    const { fake, desk } = await startWithFleet();
    fake.fail("listAgents", /^$/, new Error("not running"));
    expect((await desk.post("local", route, body)).status).toBe(503);
  });
});
