import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentDiscovery, createSqliteEventStore, makeRolloverAdapter } from "@desk-v2/server";
import { createFakeBackend, herdrError, writeCommand } from "./support/fakeBackend.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

/** A Space with a Claude lead, on a Mac without `ff-neon-handover`. */
function start() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-rollover-")));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  for (const name of ["agy", "claude"]) writeCommand(bin, name);
  const statePath = path.join(dir, "seats", "alpha-lead", "HANDOVER.md");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, "# Where things stand\n");
  const fake = createFakeBackend(dir);
  const [old] = fake.addSpace("ALPHA", ["claude"]);
  const store = createSqliteEventStore(":memory:");
  cleanup.push(() => store.close());
  const scripts = path.join(dir, "scripts");
  const rollover = makeRolloverAdapter({
    seatsDir: path.join(dir, "seats"),
    store,
    ffBinDir: scripts,
    launcherPathEnv: "",
    backend: fake.backend,
    agentDiscovery: createAgentDiscovery({ homeDir: dir, pathEnv: bin, extraDirs: [], loginShellPath: async () => "" }),
    launchTiming: { pollMs: 1, shellStartMs: 1 },
  });
  const run = (extra: { dryRun?: boolean; label?: string } = {}) =>
    Effect.runPromise(
      rollover.triggerHandover({
        workspaceId: old!.workspaceId,
        paneId: old!.paneId,
        statePath,
        confirmed: true,
        requestId: `r-${Math.random()}`,
        ...extra,
      })
    );
  return { fake, old: old!, scripts, statePath, run };
}

describe("a rollover without ff-neon-handover", () => {
  it("starts the same agent in a new tab, has it read the handover, and then closes the old tab", async () => {
    const { fake, old, statePath, run } = start();
    const res = await run();
    const [pane] = fake.panes;
    expect(res).toMatchObject({ ok: true, newPaneId: pane!.paneId, newTabId: pane!.tabId, oldTabAction: "closed" });
    expect(fake.panes).toHaveLength(1);
    expect(pane!.agent).toBe("claude");
    expect(fake.tabLabels.get(pane!.tabId)).toBe("lead-2");
    expect(fake.callsTo("promptAgent")[0]).toContain(`Read the handover at ${statePath}`);
    const order = fake.calls.map((call) => call.split(" ")[0]).filter((name) => !name!.startsWith("read"));
    expect(order).toEqual(["createTab", "startAgent", "promptAgent", "setPaneRole", "closeTab"]);
    expect(fake.panes.map((p) => p.paneId)).not.toContain(old.paneId);
  });

  it("closes only the old pane when its tab holds others", async () => {
    const { fake, old, run } = start();
    const shell = { ...old, paneId: `${old.workspaceId}:p99`, agent: null };
    fake.panes.push(shell);
    expect(await run()).toMatchObject({ ok: true, oldTabAction: "closed" });
    expect(fake.callsTo("closeTab")).toEqual([]);
    expect(fake.callsTo("closePane")).toEqual([`closePane ${old.paneId}`]);
    expect(fake.panes).toContain(shell);
  });

  it.each([
    ["does not start", "startAgent", herdrError("timeout")],
    ["waits for a sign-in", "startAgent", herdrError("agent_not_ready")],
    ["does not take the prompt", "promptAgent", new Error("no")],
  ])("leaves the old agent as it was when the new one %s", async (_what, method, error) => {
    const { fake, old, run } = start();
    fake.fail(method, /./, error);
    expect(await run()).toMatchObject({ ok: false });
    expect(fake.panes).toEqual([old]);
    expect(fake.callsTo("setPaneRole")).toEqual([]);
  });

  it("changes nothing in a dry run", async () => {
    const { fake, old, run } = start();
    const res = await run({ dryRun: true, label: "fresh" });
    expect(res).toMatchObject({ ok: true, dryRun: true, output: expect.stringContaining('new tab "fresh"') });
    expect(fake.panes).toEqual([old]);
    expect(fake.calls).toEqual(["readSnapshot"]);
  });

  it("uses ff-neon-handover once it is installed", async () => {
    const { fake, scripts, run } = start();
    writeCommand(scripts, "ff-neon-handover", `echo '{"ok":true,"new_pane":"w9A:p9"}'`);
    expect(await run()).toMatchObject({ ok: true, newPaneId: "w9A:p9" });
    expect(fake.calls).toEqual([]);
  });
});
