import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDemoFixture,
  createAgentDiscovery,
  createSqliteEventStore,
  makeHerdrAdapter,
  type CreateSpaceInput,
} from "@desk-v2/server";
import { createFakeBackend, writeCommand } from "./support/fakeBackend.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanup.length > 0) cleanup.pop()!();
});

type AdapterOptions = Partial<Parameters<typeof makeHerdrAdapter>[0]>;

/** The Herdr adapter on a Mac that has `ff-neon-lead` and Claude, so a shell Space has something to leave alone. */
function start(opts: AdapterOptions = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-shell-")));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  const leadLog = path.join(dir, "lead.log");
  writeCommand(bin, "claude");
  writeCommand(bin, "ff-neon-lead", `echo "$*" >> "${leadLog}"\necho "launched w1A:p9"`);
  const fake = createFakeBackend(dir);
  const store = createSqliteEventStore(":memory:");
  cleanup.push(() => store.close());
  const discover = vi.fn(createAgentDiscovery({ homeDir: dir, pathEnv: bin, extraDirs: [], loginShellPath: async () => "" }).list);
  const herdr = makeHerdrAdapter({
    deskV1StateDir: dir,
    stateDir: dir,
    seatsDir: path.join(dir, "seats"),
    scratchDir: dir,
    userName: "Alice",
    store,
    backend: fake.backend,
    ffBinDir: bin,
    launcherPathEnv: "",
    agentDiscovery: { list: discover },
    launchTiming: { pollMs: 1, shellStartMs: 1 },
    homeDir: dir,
    ...opts,
  });
  return {
    dir,
    fake,
    store,
    herdr,
    discover,
    leadRan: () => fs.existsSync(leadLog),
    create: (input: Partial<CreateSpaceInput> = {}) =>
      Effect.runPromise(herdr.createSpace({ label: "Test run", mode: "shell", ...input })),
    type: (paneId: string, input: Parameters<typeof herdr.sendTerminalInput>[1]) =>
      Effect.runPromise(herdr.sendTerminalInput(paneId, input)),
    look: () => Effect.runPromise(herdr.readSnapshot(new Map())),
  };
}

const startEmbedded = () => {
  const desk = createFakeBackend("/");
  return { ...start({ backend: { ...desk.backend, mode: "embedded" } }), fake: desk };
};

describe("a plain shell Space", () => {
  it.each([
    ["external", start],
    ["embedded", startEmbedded],
  ] as const)("opens in %s mode without any agent", async (_mode, startDesk) => {
    const desk = startDesk();
    const res = await desk.create();
    const [space] = desk.fake.spaces;
    const [pane] = desk.fake.panes;
    expect(res).toEqual({
      ok: true,
      workspaceId: space!.workspaceId,
      label: "Test run",
      spaceKey: expect.any(String),
      paneId: pane!.paneId,
      mode: "shell",
      output: `shell ready in ${pane!.paneId}`,
    });
    expect(desk.fake.tabLabels.get(pane!.tabId)).toBe("test-run");
    expect(desk.fake.calls.map((call) => call.split(" ")[0])).toEqual(["createSpace", "renameTab"]);
    expect(pane!.agent).toBeNull();
    expect(desk.leadRan()).toBe(false);
    expect(desk.discover).not.toHaveBeenCalled();
    const [event] = desk.store.recentEvents(1);
    expect(event).toMatchObject({ kind: "space_create" });
    expect(JSON.parse(event!.payloadJson)).toMatchObject({ mode: "shell", workspaceId: space!.workspaceId });
  });

  it("starts in the home folder, or in the folder that was asked for", async () => {
    const desk = start();
    const createSpace = vi.spyOn(desk.fake.backend, "createSpace");
    await desk.create();
    expect(createSpace).toHaveBeenLastCalledWith({ label: "Test run", cwd: fs.realpathSync(os.homedir()) });
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), "desk-shell-cwd-")));
    cleanup.push(() => fs.rmSync(cwd, { recursive: true, force: true }));
    await desk.create({ cwd });
    expect(createSpace).toHaveBeenLastCalledWith({ label: "Test run", cwd });
  });

  it("does not need an installed agent, and ignores a model and an agent", async () => {
    const desk = start({ agentDiscovery: { list: async () => [] }, ffBinDir: "/nonexistent" });
    expect(await desk.create({ model: "claude-opus-5-5", agent: "codex" })).toMatchObject({ ok: true, mode: "shell" });
    expect(await desk.create({ mode: "agent" })).toMatchObject({ ok: false, refused: true });
  });

  it("stays open when its tab cannot be named", async () => {
    const desk = start();
    desk.fake.fail("renameTab", /./, new Error("no"));
    expect(await desk.create()).toMatchObject({ ok: true, mode: "shell" });
    expect(desk.fake.spaces).toHaveLength(1);
  });

  it("can be typed into as soon as it is seen", async () => {
    const desk = start();
    const { paneId } = await desk.create();
    await desk.look();
    expect(await desk.type(paneId!, { text: "ls", keys: ["enter"], verifyPlainShell: true })).toMatchObject({ ok: true });
    expect(desk.fake.callsTo("sendText")).toEqual([`sendText ${paneId} ls`]);
    expect(desk.fake.callsTo("sendKeys")).toEqual([`sendKeys ${paneId} enter`]);
  });

  it.each([
    ["a bad label", { label: "$(id)" }, /invalid Space label/],
    ["a relative folder", { cwd: "tmp" }, /absolute path/],
    ["a folder outside the allowed roots", { cwd: "/usr" }, /inside home/],
    ["a missing folder", { cwd: "/nonexistent-desk-folder" }, /does not exist/],
    ["a brief", { brief: "Fix the login page." }, /no agent to give a brief to/],
  ])("is refused with %s", async (_what, input, error) => {
    const desk = start();
    expect(await desk.create(input)).toMatchObject({ ok: false, refused: true, error: expect.stringMatching(error) });
    expect(desk.fake.calls).toEqual([]);
  });

  it("is refused in a private folder for a remote caller only", async () => {
    const desk = start({ fixture: buildDemoFixture() });
    const cwd = path.join(os.homedir(), ".ssh");
    expect(await desk.create({ cwd, remotePort: true })).toMatchObject({ refused: true, error: expect.stringMatching(/private path/) });
    expect(await desk.create({ cwd })).toMatchObject({ ok: true });
  });

  it("works in fixture mode", async () => {
    const desk = start({ fixture: buildDemoFixture() });
    expect(await desk.create()).toMatchObject({ ok: true, mode: "shell", paneId: expect.stringMatching(/^w9.*:p1$/) });
    expect(JSON.parse(desk.store.recentEvents(1)[0]!.payloadJson)).toMatchObject({ mode: "shell" });
    expect(await desk.create({ mode: undefined })).not.toHaveProperty("mode");
    expect(JSON.parse(desk.store.recentEvents(1)[0]!.payloadJson)).not.toHaveProperty("mode");
  });

  it.each([undefined, "agent"] as const)("is not what mode %s gives", async (mode) => {
    const desk = start();
    const res = await desk.create({ mode });
    expect(res).toMatchObject({ ok: true, paneId: "w1A:p9" });
    expect(res).not.toHaveProperty("mode");
    expect(desk.leadRan()).toBe(true);
  });
});

describe("typing into a pane that was a plain shell a moment ago", () => {
  it("is refused once an agent has started there", async () => {
    const desk = start();
    const [pane] = desk.fake.addSpace("~", [null]);
    await desk.look();
    pane!.agent = "claude";
    const res = await desk.type(pane!.paneId, { text: "!id", verifyPlainShell: true });
    expect(res).toMatchObject({ refused: true, error: expect.stringContaining("could not be confirmed as a plain shell") });
    expect(desk.fake.callsTo("sendText")).toEqual([]);
  });

  it("is refused when Herdr cannot say what runs there", async () => {
    const desk = start();
    const [pane] = desk.fake.addSpace("~", [null]);
    await desk.look();
    desk.fake.fail("listAgents", /^$/, new Error("busy"));
    expect(await desk.type(pane!.paneId, { text: "ls", verifyPlainShell: true })).toMatchObject({ refused: true });
    expect(desk.fake.callsTo("sendText")).toEqual([]);
  });

  it("does not let a shell pass for an agent, or an agent for a shell", async () => {
    const desk = start();
    const [shell, agent] = desk.fake.addSpace("BOTH", [null, "claude"]);
    await desk.look();
    expect(await desk.type(shell!.paneId, { text: "ls", verifyLiveAgent: true })).toMatchObject({ refused: true });
    expect(await desk.type(agent!.paneId, { text: "ls", verifyPlainShell: true })).toMatchObject({ refused: true });
    expect(desk.fake.callsTo("sendText")).toEqual([]);
  });
});

describe("the shell that runs Desk Server", () => {
  it.each([
    ["by its label", "DESK", false],
    ["by its id, whatever its label", "SERVER", true],
  ])("takes no keys, known %s", async (_how, label, byId) => {
    // The id a fake Space gets first.
    const desk = start(byId ? { protectedWorkspaceId: "w1A" } : {});
    const [pane] = desk.fake.addSpace(label, [null]);
    expect(pane!.workspaceId).toBe("w1A");
    await desk.look();
    for (const input of [{ keys: ["ctrl+c"] as const }, { keys: ["ctrl+c"] as const, verifyPlainShell: true }]) {
      expect(await desk.type(pane!.paneId, input)).toMatchObject({ refused: true });
    }
    expect(desk.fake.callsTo("sendKeys")).toEqual([]);
  });
});
