import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentDiscovery, resolveLauncher } from "@desk-v2/server";
import { writeCommand } from "./support/fakeBackend.js";
import { startDesk, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-agents-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("agent discovery", () => {
  it("finds agents on PATH, in the usual folders, and on the login shell's PATH", async () => {
    const dir = tempDir();
    writeCommand(path.join(dir, "path"), "codex");
    const cld = writeCommand(path.join(dir, "usual"), "cld");
    writeCommand(path.join(dir, "shell"), "agy");
    const agents = await createAgentDiscovery({
      homeDir: dir,
      pathEnv: path.join(dir, "path"),
      extraDirs: [path.join(dir, "usual")],
      loginShellPath: async () => path.join(dir, "shell"),
    }).list();
    expect(agents.map(({ agent, wrapperPath }) => [agent, wrapperPath])).toEqual([
      ["agy", null],
      ["claude", cld],
      ["codex", null],
    ]);
  });

  it("starts no login shell when everything is found, and only one otherwise", async () => {
    const dir = tempDir();
    const loginShellPath = vi.fn(async () => "");
    let now = 0;
    const discovery = createAgentDiscovery({ homeDir: dir, pathEnv: dir, extraDirs: [], loginShellPath, clock: () => now });
    expect(await discovery.list()).toEqual([]);
    writeCommand(dir, "claude");
    now += 61_000;
    expect((await discovery.list()).map((a) => a.agent)).toEqual(["claude"]);
    expect(loginShellPath).toHaveBeenCalledTimes(1);

    for (const name of ["agy", "codex"]) writeCommand(dir, name);
    const untouched = vi.fn(async () => "");
    expect(await createAgentDiscovery({ homeDir: dir, pathEnv: dir, extraDirs: [], loginShellPath: untouched }).list()).toHaveLength(3);
    expect(untouched).not.toHaveBeenCalled();
  });

  it("ignores folders, files that cannot run, and relative PATH entries", async () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, "claude"));
    fs.writeFileSync(path.join(dir, "codex"), "", { mode: 0o644 });
    writeCommand(path.join(dir, "relative"), "agy");
    const pathEnv = [dir, path.relative(process.cwd(), path.join(dir, "relative"))].join(path.delimiter);
    expect(await createAgentDiscovery({ homeDir: dir, pathEnv, extraDirs: [], loginShellPath: async () => "" }).list()).toEqual([]);
  });

  it("still answers when the login shell fails, and asks it again later", async () => {
    const dir = tempDir();
    writeCommand(dir, "claude");
    writeCommand(path.join(dir, "shell"), "codex");
    const loginShellPath = vi.fn(async () => path.join(dir, "shell"));
    loginShellPath.mockRejectedValueOnce(new Error("no shell"));
    let now = 0;
    const discovery = createAgentDiscovery({ homeDir: dir, pathEnv: dir, extraDirs: [], loginShellPath, clock: () => now });
    expect((await discovery.list()).map((a) => a.agent)).toEqual(["claude"]);
    now += 61_000;
    expect((await discovery.list()).map((a) => a.agent)).toEqual(["claude", "codex"]);
  });
});

describe("the ff-* scripts", () => {
  it("come from the configured folder first, then from PATH, and may be missing", () => {
    const dir = tempDir();
    const onPath = writeCommand(path.join(dir, "path"), "ff-herdr-order");
    const at = { ffBinDir: path.join(dir, "ff"), pathEnv: path.join(dir, "path") };
    expect(resolveLauncher("ff-herdr-order", at)).toBe(onPath);
    const configured = writeCommand(at.ffBinDir, "ff-herdr-order");
    expect(resolveLauncher("ff-herdr-order", at)).toBe(configured);
    expect(resolveLauncher("ff-neon-lead", at)).toBeNull();
  });
});

describe("GET /api/spaces/agents", () => {
  it("answers a paired phone, and nobody else over the tailnet", async () => {
    const desk = await startDesk(cleanup);
    const res = await desk.request("remote", "GET", "/api/spaces/agents");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, agents: expect.any(Array) });
    const stranger = await desk.request("remote", "GET", "/api/spaces/agents", undefined, { Authorization: "Bearer nobody" });
    expect([401, 403]).toContain(stranger.status);
  });
});
