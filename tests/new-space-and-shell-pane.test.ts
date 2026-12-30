import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteEventStore, makeHerdrAdapter } from "@desk-v2/server";

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanup.length > 0) cleanup.pop()!();
});

/** The real Herdr adapter over a stand-in `herdr` and `ff-neon-lead` that record how they were called. */
function startAdapter() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-new-space-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name: string) => path.join(dir, name);
  const read = (name: string) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8") : "");
  fs.writeFileSync(
    file("herdr"),
    `#!/bin/sh
echo "$*" >> "${file("herdr.log")}"
case "$1 $2" in
  "api snapshot") [ -e "${file("down")}" ] && { echo "herdr is busy" >&2; exit 1; }
    cat "${file("snap.json")}" ;;
  "workspace create") cat "${file("create.json")}" ;;
esac
`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    file("ff-neon-lead"),
    `#!/bin/sh
echo "$*" >> "${file("lead.log")}"
[ -e "${file("lead-fails")}" ] && { echo "router unavailable" >&2; exit 1; }
echo "launched w7A:p2"
`,
    { mode: 0o755 }
  );
  const store = createSqliteEventStore(":memory:");
  cleanup.push(() => store.close());
  const herdr = makeHerdrAdapter({
    deskV1StateDir: dir,
    stateDir: dir,
    seatsDir: dir,
    scratchDir: dir,
    userName: "Alice",
    store,
    herdrBin: file("herdr"),
    ffBinDir: dir,
    homeDir: dir,
  });
  return { herdr, store, file, read };
}

describe("createSpace", () => {
  const create = (desk: ReturnType<typeof startAdapter>, reply: unknown) => {
    fs.writeFileSync(desk.file("create.json"), JSON.stringify(reply));
    return Effect.runPromise(desk.herdr.createSpace({ label: "Test run" }));
  };
  const nested = {
    id: "cli:workspace:create",
    result: {
      type: "workspace_created",
      workspace: { workspace_id: "w7A", label: "Test run" },
      tab: { tab_id: "w7A:t1", workspace_id: "w7A" },
      root_pane: { pane_id: "w7A:p1", workspace_id: "w7A" },
    },
  };

  it.each([
    ["nested result.workspace.workspace_id (Herdr 0.9.x)", nested],
    ["nested result.workspace.id", { id: "cli:workspace:create", result: { workspace: { id: "w7A" } } }],
    ["flat result.workspace_id", { id: "cli:workspace:create", result: { workspace_id: "w7A" } }],
  ])("starts the agent in the new workspace from a %s reply", async (_shape, reply) => {
    const desk = startAdapter();
    const res = await create(desk, reply);
    expect(res).toMatchObject({ ok: true, workspaceId: "w7A", paneId: "w7A:p2" });
    expect(desk.read("lead.log").split(" ").slice(0, 2)).toEqual(["w7A", "test-run-lead"]);
    expect(desk.read("herdr.log")).not.toContain("workspace close");
  });

  it("closes the new workspace when ff-neon-lead fails", async () => {
    const desk = startAdapter();
    fs.writeFileSync(desk.file("lead-fails"), "");
    const res = await create(desk, nested);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/space create failed/);
    expect(desk.read("herdr.log")).toMatch(/^workspace close w7A$/m);
  });

  it("closes the new workspace when a step after ff-neon-lead fails", async () => {
    const desk = startAdapter();
    vi.spyOn(desk.store, "logEvent").mockImplementation(() => {
      throw new Error("disk is full");
    });
    const res = await create(desk, nested);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("disk is full");
    expect(desk.read("herdr.log")).toMatch(/^workspace close w7A$/m);
  });
});

describe("input to a pane with no agent", () => {
  async function startFleet() {
    const desk = startAdapter();
    const pane = (paneId: string, extra: object = {}) => ({
      pane_id: paneId,
      workspace_id: "w1",
      tab_id: "w1:t1",
      agent_status: "unknown",
      ...extra,
    });
    fs.writeFileSync(
      desk.file("snap.json"),
      JSON.stringify({
        result: {
          snapshot: {
            workspaces: [{ workspace_id: "w1", number: 1, label: "BARE" }],
            tabs: [{ tab_id: "w1:t1", workspace_id: "w1" }],
            panes: [
              // Herdr 0.9.x sends no `agent` key at all for a pane that only holds a shell.
              pane("w1:p1"),
              pane("w1:p2", { agent: "zsh" }),
              pane("w1:p3", { tokens: { role: "retired" } }),
              pane("w1:p4", { agent: "some-other-agent" }),
              pane("w1:p5", { agent: "claude", agent_status: "idle" }),
            ],
            agents: [],
          },
        },
      })
    );
    await Effect.runPromise(desk.herdr.readSnapshot(new Map()));
    const type = (paneId: string) => Effect.runPromise(desk.herdr.sendTerminalInput(paneId, { text: "ls" }));
    return { ...desk, type };
  }
  const noAgent = (paneId: string) => `No agent is running in pane ${paneId}. Start one in Herdr first.`;
  const notActive = (paneId: string) => `pane ${paneId} is not an active pane in the latest snapshot`;

  it.each(["w1:p1", "w1:p2"])("types text and keys into shell pane %s", async (paneId) => {
    const desk = await startFleet();
    expect(await desk.type(paneId)).toMatchObject({ ok: true });
    expect(await Effect.runPromise(desk.herdr.sendTerminalInput(paneId, { keys: ["ctrl+c"] }))).toMatchObject({ ok: true });
    expect(desk.read("herdr.log")).toContain(`pane send-text ${paneId} ls\npane send-keys ${paneId} ctrl+c`);
  });

  it.each(["w1:p1", "w1:p2"])("refuses what is meant for an agent in shell pane %s and says why", async (paneId) => {
    const desk = await startFleet();
    const answers = [
      await Effect.runPromise(desk.herdr.sendTerminalInput(paneId, { keys: ["enter"], verifyLiveAgent: true })),
      await Effect.runPromise(desk.herdr.sendPrompt(paneId, "hello", `r-${paneId}`)),
    ];
    for (const res of answers) {
      expect(res).toMatchObject({ refused: true, error: noAgent(paneId) });
    }
    expect(desk.read("herdr.log")).not.toMatch(/send-text|send-keys|agent prompt/);
  });

  it.each([
    ["absent", "w1:p9"],
    ["retired", "w1:p3"],
    ["running an unrecognised agent", "w1:p4"],
  ])("keeps the snapshot error for a pane that is %s", async (_what, paneId) => {
    const desk = await startFleet();
    expect(await desk.type(paneId)).toMatchObject({ refused: true, error: notActive(paneId) });
  });

  it("keeps the snapshot error when the snapshot is stale", async () => {
    const desk = await startFleet();
    const later = Date.now() + 21_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await desk.type("w1:p1")).toMatchObject({ refused: true, error: notActive("w1:p1") });
    const prompt = await Effect.runPromise(desk.herdr.sendPrompt("w1:p1", "hello", "r1"));
    expect(prompt.error).toBe("pane w1:p1 is not an active agent pane in the latest snapshot");
  });

  it("keeps the snapshot error after a failed Herdr read", async () => {
    const desk = await startFleet();
    fs.writeFileSync(desk.file("down"), "");
    await Effect.runPromise(desk.herdr.readSnapshot(new Map()));
    expect(await desk.type("w1:p1")).toMatchObject({ refused: true, error: notActive("w1:p1") });
  });

  it("still types into a pane with a live agent", async () => {
    const desk = await startFleet();
    expect(await desk.type("w1:p5")).toMatchObject({ ok: true });
    expect(desk.read("herdr.log")).toContain("pane send-text w1:p5 ls");
  });
});
