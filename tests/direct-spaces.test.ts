import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAgentDiscovery,
  createSqliteEventStore,
  makeHerdrAdapter,
  type CreateSpaceInput,
} from "@desk-v2/server";
import { createFakeBackend, herdrError, writeCommand } from "./support/fakeBackend.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

/** The Space tests need a folder inside the home folder, which is where Desk lets a Space start. */
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-direct-")));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The Herdr adapter on a Mac without any `ff-*` script, with these agent commands installed. */
function start(commands: ReadonlyArray<string>) {
  const dir = tempDir();
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  for (const name of commands) writeCommand(bin, name);
  const fake = createFakeBackend(dir);
  const store = createSqliteEventStore(":memory:");
  cleanup.push(() => store.close());
  const herdr = makeHerdrAdapter({
    deskV1StateDir: dir,
    stateDir: dir,
    seatsDir: path.join(dir, "seats"),
    scratchDir: dir,
    userName: "Alice",
    store,
    backend: fake.backend,
    ffBinDir: path.join(dir, "no-scripts"),
    launcherPathEnv: "",
    agentDiscovery: createAgentDiscovery({ homeDir: dir, pathEnv: bin, extraDirs: [], loginShellPath: async () => "" }),
    launchTiming: { pollMs: 1, shellStartMs: 1 },
    homeDir: dir,
  });
  const create = (input: Partial<CreateSpaceInput> = {}) =>
    Effect.runPromise(herdr.createSpace({ label: "Test run", ...input }));
  return { dir, bin, fake, store, herdr, create };
}

describe("a new Space without ff-neon-lead", () => {
  it("starts the installed agent in the Space's first pane", async () => {
    const { fake, create } = start(["claude"]);
    const res = await create();
    const [space] = fake.spaces;
    const [pane] = fake.panes;
    expect(res).toMatchObject({ ok: true, workspaceId: space!.workspaceId, paneId: pane!.paneId, agent: "claude" });
    expect(res.needsAttention).toBeUndefined();
    expect(fake.panes).toHaveLength(1);
    expect(fake.tabLabels.get(pane!.tabId)).toBe("test-run-lead");
    expect(fake.callsTo("startAgent")).toEqual([`startAgent ${pane!.paneId} test-run-lead claude`]);
  });

  it.each([
    ["the default the apps always send", ["claude", "codex"], { model: "gemini-4-neon-xhigh" }, "claude"],
    ["Antigravity first, with its model", ["agy", "claude"], {}, "agy --model gemini-4-neon-xhigh"],
    ["the agent that was asked for", ["agy", "claude", "codex"], { agent: "codex", model: "gemini-4-neon-xhigh" }, "codex"],
    ["the agent the model belongs to", ["agy", "claude"], { model: "claude-opus-5-5" }, "claude --model claude-opus-5-5"],
    ["another maker's model in Antigravity", ["agy"], { agent: "agy", model: "claude-opus-5-5" }, "agy --model claude-opus-5-5"],
  ] as const)("picks %s", async (_what, commands, input, expected) => {
    const { fake, create } = start(commands);
    expect(await create(input)).toMatchObject({ ok: true });
    expect(fake.callsTo("startAgent")[0]).toMatch(new RegExp(`test-run-lead ${expected}$`));
  });

  it.each([
    ["nothing is installed", [], {}, /No agent is installed on this Mac/],
    ["the agent is missing", ["claude"], { agent: "codex" }, /Codex is not installed on this Mac. Installed: Claude Code/],
    ["the model needs a missing agent", ["claude"], { model: "gemini-4-neon-high" }, /Antigravity is not installed/],
    ["the agent cannot run the model", ["claude", "codex"], { agent: "codex", model: "claude-opus-5-5" }, /Codex cannot run the model/],
  ] as const)("refuses before it creates anything when %s", async (_what, commands, input, error) => {
    const { dir, fake, create } = start(commands);
    const res = await create({ ...input, brief: "Do the thing." });
    expect(res).toMatchObject({ ok: false, refused: true, error: expect.stringMatching(error) });
    expect(fake.calls).toEqual([]);
    expect(fs.existsSync(path.join(dir, "seats"))).toBe(false);
  });

  it("gives the agent its brief", async () => {
    const { fake, create } = start(["claude"]);
    expect(await create({ brief: "Fix the login page." })).toMatchObject({ ok: true });
    const [prompt] = fake.callsTo("promptAgent");
    const briefPath = /at (\S+) and start/.exec(prompt!)![1]!;
    expect(fs.readFileSync(briefPath, "utf8")).toContain("Fix the login page.");
  });

  it("keeps the Space when the agent waits for a sign-in, and says what to do", async () => {
    const { fake, create } = start(["claude"]);
    fake.fail("startAgent", /./, herdrError("agent_not_ready"));
    const res = await create({ brief: "Fix the login page." });
    expect(res).toMatchObject({ ok: true, needsAttention: true });
    expect(res.output).toMatch(/Claude Code is waiting for you in the new Space.*KICKOFF-\d+\.md/);
    expect(fake.spaces).toHaveLength(1);
    expect(fake.callsTo("promptAgent")).toEqual([]);
  });

  it.each([
    "Welcome to the Antigravity CLI. You are currently not signed in.\n Select login method:\n > 1. Continue with Google",
    "Choose how you want to use Codex.\n> 1. Sign in with ChatGPT",
    "Do you trust the files in this folder?",
  ])("does not type the brief into a first-run menu that Herdr calls idle: %s", async (screen) => {
    const { fake, create } = start(["claude"]);
    fake.onStart((pane) => void (pane.screen = screen));
    expect(await create({ brief: "Fix the login page." })).toMatchObject({ ok: true, needsAttention: true });
    expect(fake.callsTo("promptAgent")).toEqual([]);
  });

  it("does not type the brief into a screen it could not read", async () => {
    const { fake, create } = start(["claude"]);
    fake.fail("readPane", /./, new Error("no answer"));
    expect(await create({ brief: "Fix the login page." })).toMatchObject({ ok: true, needsAttention: true });
    expect(fake.callsTo("promptAgent")).toEqual([]);
  });

  it("keeps the Space when the brief cannot be delivered, and says so", async () => {
    const { fake, create } = start(["claude"]);
    fake.fail("promptAgent", /./, new Error("no"));
    const res = await create({ brief: "Fix the login page." });
    expect(res).toMatchObject({ ok: true, needsAttention: true, output: expect.stringContaining("did not get its brief") });
  });

  it("closes the Space again when the agent does not start", async () => {
    const { fake, create } = start(["claude"]);
    fake.fail("startAgent", /./, herdrError("timeout"));
    expect(await create()).toMatchObject({ ok: false, error: "space create failed: herdr says timeout" });
    expect(fake.spaces).toEqual([]);
  });

  it("takes the next name when another agent has this one", async () => {
    const { fake, create } = start(["claude"]);
    fake.fail("startAgent", / test-run-lead claude/, herdrError("agent_name_taken"));
    expect(await create()).toMatchObject({ ok: true });
    expect(fake.callsTo("startAgent").at(-1)).toMatch(/test-run-lead-2 claude$/);
  });

  it("starts through the wrapper command where one is installed", async () => {
    const { bin, fake, create } = start(["claude", "cld"]);
    expect(await create({ model: "claude-opus-5-5" })).toMatchObject({ ok: true, agent: "claude" });
    expect(fake.callsTo("startAgent")).toEqual([]);
    expect(fake.callsTo("runInPane")[0]).toMatch(new RegExp(`'${bin}/cld' '--model' 'claude-opus-5-5'$`));
  });
});

describe("Spaces without ff-herdr-order", () => {
  it("renames, orders and closes them through the backend", async () => {
    const { fake, herdr } = start(["claude"]);
    const [a, b] = [fake.addSpace("ONE", ["claude"]), fake.addSpace("TWO", ["claude"])].map((panes) => panes[0]!.workspaceId);
    expect(await Effect.runPromise(herdr.renameSpace(a!, "First"))).toMatchObject({ ok: true, label: "First" });
    expect(await Effect.runPromise(herdr.reorderSpaces([b!, a!]))).toMatchObject({ ok: true, workspaceIds: [b, a] });
    expect(fake.spaces.map((s) => s.label)).toEqual(["TWO", "First"]);
    expect(await Effect.runPromise(herdr.closeSpace(b!))).toMatchObject({ ok: true, closed: true });
    expect(fake.spaces.map((s) => s.label)).toEqual(["First"]);
  });

  it("does not try the direct way after a script that failed", async () => {
    const { dir, fake, herdr } = start(["claude"]);
    const [pane] = fake.addSpace("ONE", ["claude"]);
    writeCommand(path.join(dir, "no-scripts"), "ff-herdr-order", 'echo "order is locked" >&2; exit 1');
    expect((await Effect.runPromise(herdr.renameSpace(pane!.workspaceId, "First"))).error).toContain("order is locked");
    expect(fake.callsTo("renameSpace")).toEqual([]);
  });

  it("lists what a new Space can run, without saying where it is installed", async () => {
    const { dir, herdr } = start(["codex", "cld"]);
    const choices = await herdr.listAgentChoices();
    expect(choices).toEqual({
      ok: true,
      agents: [
        { agent: "claude", label: "Claude Code", defaultModel: null },
        { agent: "codex", label: "Codex", defaultModel: null },
      ],
      defaultAgent: "claude",
    });
    expect(JSON.stringify(choices)).not.toContain(dir);
  });
});

describe("the herdr command and socket", () => {
  /** A stand-in `herdr` that logs its arguments, with a socket that logs what it is asked. */
  async function startHerdr(answer: (method: string) => object = () => ({ result: { type: "ok" } })) {
    const dir = tempDir();
    const log = path.join(dir, "herdr.log");
    const socketPath = path.join(dir, "h.sock");
    const requests: Array<{ method: string; params: unknown }> = [];
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", (data) => {
        const { method, params } = JSON.parse(String(data)) as { method: string; params: unknown };
        requests.push({ method, params });
        socket.end(`${JSON.stringify(answer(method))}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const herdrBin = writeCommand(
      dir,
      "herdr",
      `echo "$*" >> "${log}"\ncase "$1 $2" in "status server") echo '{"running":true,"socket":"${socketPath}"}' ;; esac`
    );
    const store = createSqliteEventStore(":memory:");
    cleanup.push(() => store.close());
    const herdr = makeHerdrAdapter({
      deskV1StateDir: dir,
      seatsDir: dir,
      scratchDir: dir,
      userName: "Alice",
      store,
      herdrBin,
      ffBinDir: path.join(dir, "no-scripts"),
      launcherPathEnv: "",
      homeDir: dir,
    });
    return { herdr, requests, log: () => fs.readFileSync(log, "utf8").trim().split("\n") };
  }

  it("renames with the command, and orders with one move per Space", async () => {
    const { herdr, requests, log } = await startHerdr();
    expect(await Effect.runPromise(herdr.renameSpace("w1A", "First"))).toMatchObject({ ok: true });
    expect(log()).toEqual(["workspace rename w1A First"]);
    expect(await Effect.runPromise(herdr.reorderSpaces(["w2A", "w1A"]))).toMatchObject({ ok: true });
    expect(requests).toEqual([
      { method: "workspace.move", params: { workspace_id: "w2A", insert_index: 0 } },
      { method: "workspace.move", params: { workspace_id: "w1A", insert_index: 1 } },
    ]);
  });

  it("reports a move that Herdr refuses", async () => {
    const { herdr } = await startHerdr(() => ({ error: { code: "not_found", message: "no such workspace" } }));
    const res = await Effect.runPromise(herdr.reorderSpaces(["w2A"]));
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("no such workspace") });
  });
});

describe("the backend is the only way to Herdr", () => {
  it("leaves no herdr command outside packages/server/src/backend", () => {
    const src = path.resolve(import.meta.dirname, "../packages/server/src");
    const command = /\[\s*"(?:agent|pane|workspace|tab|api|notification)",\s*"[a-z-]+"/;
    const outside = fs
      .readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.startsWith(`backend${path.sep}`))
      .filter((file) => command.test(fs.readFileSync(path.join(src, file), "utf8")));
    expect(outside).toEqual([]);
  });
});
