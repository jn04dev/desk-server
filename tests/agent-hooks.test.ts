import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { HookPreview, SystemRefreshResponse, type BackendSettings } from "@desk-v2/schema";
import { changedLines, createAgentHooks, type EmbeddedControl } from "@desk-v2/server";
import type { BackendControl } from "../packages/server/src/http/backendRoutes.js";
import { startDesk, type Cleanup } from "./support/deskOverHerdr.js";
import { removeTempDir, waitFor } from "./support/sync.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const KEY = "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

/** A home with Claude settings, and a `herdr` that installs its hook the way the real one does. */
function world() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-hooks-test-")));
  cleanup.push(() => removeTempDir(home));
  const claude = path.join(home, ".claude");
  const settings = path.join(claude, "settings.json");
  const script = path.join(claude, "hooks", "herdr-agent-state.sh");
  fs.mkdirSync(claude);
  fs.writeFileSync(settings, `${JSON.stringify({ env: { ANTHROPIC_API_KEY: KEY }, model: "x" }, null, 2)}\n`);
  const bin = path.join(home, "herdr");
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs"), dir = process.env.CLAUDE_CONFIG_DIR;
fs.appendFileSync(${JSON.stringify(path.join(home, "runs"))}, dir + "\\n");
if (fs.existsSync(${JSON.stringify(path.join(home, "broken"))})) { console.error("cannot parse ${KEY}"); process.exit(1); }
const file = dir + "/settings.json", hook = dir + "/hooks/herdr-agent-state.sh";
const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
settings.hooks = { SessionStart: [{ command: "bash '" + hook + "' session" }] };
fs.mkdirSync(dir + "/hooks", { recursive: true });
fs.writeFileSync(hook, "#!/bin/sh\\nexit 0\\n");
fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\\n");
`,
    { mode: 0o755 }
  );
  const hooks = createAgentHooks({ herdrBin: bin, homeDir: home, env: { PATH: process.env.PATH } });
  /** Every file under the settings folder, with its text. */
  const tree = () =>
    Object.fromEntries(
      fs
        .readdirSync(claude, { recursive: true, encoding: "utf8" })
        .filter((name) => fs.statSync(path.join(claude, name)).isFile())
        .map((name) => [name, fs.readFileSync(path.join(claude, name), "utf8")])
    );
  const runs = () => (fs.existsSync(path.join(home, "runs")) ? fs.readFileSync(path.join(home, "runs"), "utf8").trim().split("\n") : []);
  return { home, claude, settings, script, hooks, tree, runs, breakInstaller: () => fs.writeFileSync(path.join(home, "broken"), "") };
}

const previewOf = async (hooks: ReturnType<typeof world>["hooks"]) => {
  const res = await hooks.preview("claude");
  if (!res.ok) throw new Error(res.error);
  return res.value;
};

describe("agent hooks", () => {
  it("shows the exact files and lines, and changes nothing", async () => {
    const { hooks, tree, settings, script, claude, runs } = world();
    const before = tree();
    const preview = await previewOf(hooks);
    expect(preview).toMatchObject({ ok: true, agent: "claude", installed: false });
    expect(preview.files.map((f) => [f.path, f.change])).toEqual([[script, "create"], [settings, "modify"]]);
    const diff = preview.files[1]!.diff.join("\n");
    expect(diff).toContain(`+         "command": "bash '${script}' session"`);
    expect(preview.files[1]!.added).toBeGreaterThan(0);
    expect(tree()).toEqual(before);
    expect(runs(), "Herdr only ran on a copy").not.toContain(claude);
    expect(runs().every((dir) => !fs.existsSync(dir)), "and the copy is gone").toBe(true);
  });

  it("does not show a key that stands on a changed line", async () => {
    const { hooks, settings } = world();
    // One line, so the installer changes the line with the key in it.
    fs.writeFileSync(settings, JSON.stringify({ env: { ANTHROPIC_API_KEY: KEY } }));
    const preview = await previewOf(hooks);
    expect(preview.files[1]!.removed).toBe(1);
    expect(JSON.stringify(preview)).not.toContain("AbCdEfGhIjKl");
  });

  it("makes exactly the change that was shown, and then has nothing left to do", async () => {
    const { hooks, tree, settings } = world();
    const preview = await previewOf(hooks);
    expect(await hooks.install("claude", preview.previewId)).toMatchObject({ ok: true });
    expect(Object.keys(tree()).sort()).toEqual(["hooks/herdr-agent-state.sh", "settings.json"]);
    expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toMatchObject({ env: { ANTHROPIC_API_KEY: KEY }, model: "x" });
    const after = await previewOf(hooks);
    expect(after.installed).toBe(true);
    expect(after.files.every((f) => f.change === "unchanged" && f.diff.length === 0)).toBe(true);
  });

  it("follows a settings folder of the user's own, however it is written", async () => {
    const { home, claude, script } = world();
    // Herdr writes the path without the slash at the end.
    fs.writeFileSync(path.join(home, "herdr"), fs.readFileSync(path.join(home, "herdr"), "utf8").replace("CLAUDE_CONFIG_DIR;", 'CLAUDE_CONFIG_DIR.replace(/\\/$/, "");'));
    const hooks = createAgentHooks({ herdrBin: path.join(home, "herdr"), homeDir: "/nonexistent", env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: `${claude}/` } });
    const preview = await previewOf(hooks);
    expect(preview.files[0]!.path).toBe(script);
    expect(await hooks.install("claude", preview.previewId)).toMatchObject({ ok: true });
  });

  it("refuses a yes to something else: another preview, a changed file, or another agent", async () => {
    const { hooks, tree, settings, home } = world();
    const preview = await previewOf(hooks);
    expect(await hooks.install("claude", "0".repeat(64))).toMatchObject({ ok: false, reason: "changed" });
    fs.writeFileSync(settings, `${JSON.stringify({ model: "changed since" })}\n`);
    const before = tree();
    expect(await hooks.install("claude", preview.previewId)).toMatchObject({ ok: false, reason: "changed" });
    expect(await hooks.install("codex", preview.previewId)).toMatchObject({ ok: false, reason: "no_agent" });
    expect(tree()).toEqual(before);
    expect(fs.existsSync(path.join(home, ".codex")), "no folder for an agent the user does not have").toBe(false);
  });

  it("installs once when two yeses arrive together", async () => {
    const { hooks, claude, runs } = world();
    const { previewId } = await previewOf(hooks);
    const both = await Promise.all([hooks.install("claude", previewId), hooks.install("claude", previewId)]);
    expect(both.filter((res) => res.ok)).toHaveLength(1);
    expect(runs().filter((dir) => dir === claude)).toHaveLength(1);
  });

  it("reports a failing installer without its secrets, and changes nothing", async () => {
    const { hooks, tree, breakInstaller } = world();
    breakInstaller();
    const before = tree();
    const res = await hooks.preview("claude");
    expect(res).toMatchObject({ ok: false, reason: "failed" });
    expect(JSON.stringify(res)).not.toContain("AbCdEfGhIjKl");
    expect(tree()).toEqual(before);
  });
});

describe("the lines that changed", () => {
  it("are found in both texts", () => {
    expect(changedLines("a\nb\nc\n", "a\nB\nc\nd\n")).toEqual({ removed: ["b"], added: ["B", "d"] });
    expect(changedLines("", "a\n")).toEqual({ removed: [], added: ["a"] });
    expect(changedLines("a\n", "a\n")).toEqual({ removed: [], added: [] });
    const long = Array.from({ length: 5_000 }, (_, i) => `line ${i}`);
    expect(changedLines(long.join("\n"), long.map((l) => `${l}!`).join("\n")).added).toHaveLength(5_000);
  });
});

describe("the backend routes", () => {
  async function start(opts: { embedded?: boolean; settingsFail?: "save" | "apply" } = {}) {
    const w = world();
    let settings: BackendSettings = { detectionRuleUpdates: true };
    const counts = { wakes: 0 };
    let holdWake: Promise<void> = Promise.resolve();
    const embedded: EmbeddedControl = {
      session: "desk-embedded",
      status: () => ({ state: "running", version: "0.9.1", bundledVersion: "0.9.5", restartNeeded: true, restarts: 0, adopted: true, error: null }),
      settings: () => settings,
      async setSettings(next) {
        if (opts.settingsFail === "save") throw new Error("the disk is full");
        settings = next;
        return { applied: opts.settingsFail !== "apply" };
      },
    };
    const backendControl: BackendControl = {
      embedded: opts.embedded === false ? null : embedded,
      hooks: w.hooks,
      async wake() {
        counts.wakes += 1;
        await holdWake;
      },
    };
    const desk = await startDesk(cleanup, { backendControl });
    const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> });
    return {
      ...w,
      desk,
      counts,
      settings: () => settings,
      holdWakes: () => {
        let go!: () => void;
        holdWake = new Promise((r) => (go = r));
        return go;
      },
      call: async (port: "local" | "remote", method: string, route: string, body?: object) => json(await desk.request(port, method, route, body)),
    };
  }
  const HOOKS = "/api/system/agent-hooks/claude";

  it("install a hook only with an explicit yes to the shown change", async () => {
    const { call, tree } = await start();
    const before = tree();
    const shown = await call("local", "GET", HOOKS);
    const { previewId } = Schema.decodeUnknownSync(HookPreview)(shown.body);
    const notAYes = [{}, { previewId }, { consent: true }, { consent: false, previewId }, { consent: "true", previewId }, { consent: 1, previewId }];
    for (const body of notAYes) {
      expect((await call("local", "POST", `${HOOKS}/install`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call("local", "POST", `${HOOKS}/install`, { consent: true, previewId: "old" })).status).toBe(409);
    expect((await call("local", "GET", "/api/system/agent-hooks/gemini")).status).toBe(404);
    expect(tree()).toEqual(before);
    expect(await call("local", "POST", `${HOOKS}/install`, { consent: true, previewId })).toMatchObject({ status: 200, body: { ok: true, installed: true } });
    expect(tree()).not.toEqual(before);
  });

  it("show and change the Mac's own files and settings only on the Mac, never for a paired phone", async () => {
    const { call, tree, settings, runs } = await start();
    const before = tree();
    const { previewId } = (await call("local", "GET", HOOKS)).body;
    const ran = runs().length;
    expect((await call("remote", "GET", HOOKS)).status).toBe(403);
    expect((await call("remote", "POST", `${HOOKS}/install`, { consent: true, previewId })).status).toBe(403);
    expect((await call("remote", "GET", "/api/settings/backend")).status).toBe(403);
    expect((await call("remote", "PATCH", "/api/settings/backend", { detectionRuleUpdates: false })).status).toBe(403);
    expect(tree()).toEqual(before);
    expect(runs()).toHaveLength(ran);
    expect(settings()).toEqual({ detectionRuleUpdates: true });
  });

  it("switch the rule updates, and say when the running Herdr did not take it", async () => {
    const { call, settings } = await start();
    for (const bad of [{}, { detectionRuleUpdates: "no" }, { detectionRuleUpdates: false, version_check: true }]) {
      expect((await call("local", "PATCH", "/api/settings/backend", bad)).status).toBe(400);
    }
    expect(settings()).toEqual({ detectionRuleUpdates: true });
    expect(await call("local", "PATCH", "/api/settings/backend", { detectionRuleUpdates: false })).toMatchObject({ status: 200 });
    expect((await call("local", "GET", "/api/settings/backend")).body).toEqual({ ok: true, settings: { detectionRuleUpdates: false } });
    const answer = async (settingsFail: "save" | "apply") =>
      (await start({ settingsFail })).call("local", "PATCH", "/api/settings/backend", { detectionRuleUpdates: false });
    expect(await answer("apply")).toMatchObject({ status: 502, body: { error: expect.stringMatching(/^Saved\./) } });
    expect(await answer("save")).toMatchObject({ status: 500, body: { error: "The setting could not be saved." } });
  });

  it("leave the user's own Herdr alone", async () => {
    const { call } = await start({ embedded: false });
    expect((await call("local", "PATCH", "/api/settings/backend", { detectionRuleUpdates: false })).status).toBe(409);
    expect((await call("local", "GET", "/api/health")).body).not.toHaveProperty("embeddedHerdr");
  });

  it("show in health that Herdr needs a restart, on the Mac only", async () => {
    const { call } = await start();
    expect((await call("local", "GET", "/api/health")).body).toMatchObject({ embeddedHerdr: { state: "running", restartNeeded: true } });
    const remote = await call("remote", "GET", "/api/health");
    expect(remote.body).toMatchObject({ ok: true, portKind: "remote" });
    expect(remote.body).not.toHaveProperty("embeddedHerdr");
  });

  it("refresh on a wake with a new read, share it between callers, and serve a paired phone too", async () => {
    const { call, counts, holdWakes, desk } = await start();
    const go = holdWakes();
    const all = Array.from({ length: 5 }, () => call("local", "POST", "/api/system/refresh"));
    await waitFor(() => counts.wakes === 1, "the first wake");
    // Long enough for the other four to arrive.
    await new Promise((r) => setTimeout(r, 300));
    desk.writeFleet({ others: [{ label: "NEW" }] });
    go();
    const answers = await Promise.all(all);
    expect(counts.wakes).toBe(1);
    expect(new Set(answers.map((a) => Schema.decodeUnknownSync(SystemRefreshResponse)(a.body).refreshedAt)).size).toBe(1);
    expect(desk.local.getSnapshot().spaces.map((s) => s.label)).toContain("NEW");
    expect(await call("remote", "POST", "/api/system/refresh")).toMatchObject({ status: 200, body: { ok: true } });
    desk.setDown(true);
    expect((await call("local", "POST", "/api/system/refresh")).body).toMatchObject({ ok: false, herdrOnline: false });
  });

  it("refuse a wake from a phone that is not paired, or from another site", async () => {
    const { desk, counts } = await start();
    const strangers = [
      await desk.request("remote", "POST", "/api/system/refresh", undefined, { Authorization: "Bearer wrong" }),
      await desk.request("local", "POST", "/api/system/refresh", undefined, { Origin: "https://evil.example" }),
      await desk.request("local", "POST", `${HOOKS}/install`, { consent: true, previewId: "x" }, { Origin: "https://evil.example" }),
    ];
    for (const res of strangers) expect([401, 403]).toContain(res.status);
    expect(counts.wakes).toBe(0);
  });
});
