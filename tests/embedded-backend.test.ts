import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmbeddedFiles,
  createHerdrEvents,
  embeddedHerdrEnv,
  embeddedSessionName,
  loadConfig,
  rememberedBackendMode,
  startBackend,
  type StartedBackend,
} from "@desk-v2/server";
import { resolveLauncher } from "../packages/server/src/backend/launchers.js";
import { voiceBackend } from "../packages/server/src/voice/nativeCliAudio.js";
import { writeCommand } from "./support/fakeBackend.js";
import { removeTempDir, waitFor } from "./support/sync.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanup.length > 0) await cleanup.pop()!();
});
const tempDir = () => {
  // Short: a socket path may only have about a hundred characters.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-eb-")));
  cleanup.push(() => removeTempDir(dir));
  return dir;
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("what Desk keeps about its own Herdr", () => {
  it("never uses the default session, and one session per state folder", () => {
    const home = "/Users/alice";
    expect(embeddedSessionName("/Users/alice/.desk-v2", home)).toBe("desk-embedded");
    const others = ["/tmp/a", "/tmp/b", "/Users/alice/.desk-v2-test"].map((dir) => embeddedSessionName(dir, home));
    expect(new Set(others).size).toBe(3);
    for (const name of others) expect(name).toMatch(/^desk-embedded-[0-9a-f]{8}$/);
  });

  it("tells Herdr not to look for new versions, and to look for rules only when that is on", () => {
    const dir = tempDir();
    const files = createEmbeddedFiles(dir);
    const config = () => fs.readFileSync(files.configPath, "utf8");
    expect(config()).toMatch(/\[update\]\nversion_check = false\nmanifest_check = true\n/);
    files.writeSettings({ detectionRuleUpdates: false });
    expect(config()).toMatch(/version_check = false\nmanifest_check = false\n/);
    expect(createEmbeddedFiles(dir).readSettings()).toEqual({ detectionRuleUpdates: false });
    expect(config(), "a restart keeps the choice").toContain("manifest_check = false");
    expect(fs.statSync(path.dirname(files.configPath)).mode & 0o077, "only the user can read it").toBe(0);
  });

  it("removes everything from the environment that points at another Herdr", () => {
    const env = embeddedHerdrEnv(
      { PATH: "/bin", HERDR_ENV: "1", HERDR_SESSION: "default", HERDR_SOCKET_PATH: "/tmp/x", HERDR_PANE_ID: "w1:p1" },
      "/state/config.toml"
    );
    expect(env).toEqual({ PATH: "/bin", HERDR_CONFIG_PATH: "/state/config.toml" });
  });

  it("gives the agents none of Desk Server's own settings or keys", () => {
    const own = { HOME: "/Users/alice", SHELL: "/bin/zsh", LC_CTYPE: "UTF-8", CODEX_HOME: "/Users/alice/codex" };
    const env = embeddedHerdrEnv({ ...own, GEMINI_API_KEY: "k", MY_VOICE_KEY: "k", DESK_V2_PORT: "1", NODE_OPTIONS: "--inspect" }, "/c");
    expect(env).toEqual({ ...own, HERDR_CONFIG_PATH: "/c" });
  });

  it("reads a damaged record as none", () => {
    const dir = tempDir();
    const files = createEmbeddedFiles(dir);
    for (const text of ["", "{", "[]", JSON.stringify({ mode: "embedded", pid: "12" })]) {
      fs.writeFileSync(path.join(dir, "embedded-herdr", "backend.json"), text);
      expect(files.readRecord()).toBeNull();
      expect(rememberedBackendMode(dir)).toBeNull();
    }
  });

  it("keeps the command of the running version only", () => {
    const dir = tempDir();
    const files = createEmbeddedFiles(dir);
    const bin = writeCommand(dir, "herdr", "echo old");
    files.keepCommand(bin, "0.9.1");
    writeCommand(dir, "herdr", "echo new");
    expect(execFileSync(files.commandOf("0.9.1")!, { encoding: "utf8" })).toBe("old\n");
    files.keepCommand(bin, "0.9.5");
    expect(files.commandOf("0.9.1")).toBeNull();
    expect(files.commandOf("0.9.5")).not.toBeNull();
    expect(files.commandOf("../../evil")).toBeNull();
  });
});

describe("the backend mode", () => {
  const load = async (dir: string) => (await Effect.runPromise(loadConfig({ stateDir: dir }))).backendMode;

  it("stays embedded when the config loses the key, until the config says external", async () => {
    const dir = tempDir();
    vi.stubEnv("DESK_V2_STATE_DIR", dir);
    expect(await load(dir)).toBe("external");
    createEmbeddedFiles(dir).writeRecord({ mode: "embedded", pid: null, startTime: null, socket: "/s", session: "x", version: null });
    expect(await load(dir)).toBe("embedded");
    (await startBackend({ mode: "external", herdrBin: "/nonexistent/herdr", stateDir: dir })).close();
    expect(await load(dir)).toBe("external");
  });

  it("does not run the setup's own scripts in embedded mode, wherever they are", () => {
    const dir = tempDir();
    const script = writeCommand(dir, "ff-neon-lead");
    expect(resolveLauncher("ff-neon-lead", { mode: "external", ffBinDir: dir })).toBe(script);
    expect(resolveLauncher("ff-neon-lead", { mode: "external", ffBinDir: "/nonexistent", pathEnv: "" })).toBeNull();
    expect(resolveLauncher("ff-neon-lead", { mode: "embedded", ffBinDir: dir, pathEnv: dir })).toBeNull();
  });

  it("makes a voice call type into the same session", async () => {
    const calls: string[] = [];
    const exec = async (file: string, args: ReadonlyArray<string>) => {
      calls.push([file, ...args].join(" "));
      return { stdout: "", stderr: "" };
    };
    await voiceBackend({ herdrBin: "herdr", herdrSession: "desk-embedded" }, exec as never).sendText("w1:p1", "hi");
    await voiceBackend({ herdrBin: "herdr" }, exec as never).sendText("w1:p1", "hi");
    expect(calls).toEqual(["herdr --session desk-embedded pane send-text w1:p1 hi", "herdr pane send-text w1:p1 hi"]);
  });
});

/** A `herdr` that can be a server: a real process with a real socket, for what only real processes show. */
function standInHerdr(dir: string) {
  const bin = path.join(dir, "herdr");
  const source = `#!${process.execPath}
const fs = require("node:fs"), net = require("node:net");
const dir = ${JSON.stringify(dir)}, args = process.argv.slice(2), text = args.join(" ");
const file = (n) => dir + "/" + n, version = fs.readFileSync(file("version"), "utf8");
fs.appendFileSync(file("calls"), text + "\\n");
if (args.at(-1) === "--version") console.log("herdr " + version);
else if (text.endsWith(" server")) {
  fs.appendFileSync(file("servers"), process.pid + "\\n");
  fs.writeFileSync(file("env.json"), JSON.stringify(process.env));
  // As Herdr does: a killed server leaves its socket file behind.
  fs.rmSync(file("h.sock"), { force: true });
  net.createServer((s) => s.on("error", () => {})).listen(file("h.sock"), () => {
    fs.writeFileSync(file("running"), JSON.stringify({ running: true, socket: file("h.sock"), session: args[1], version, compatible: true, pid: process.pid }));
  });
} else if (text.endsWith("status server --json")) {
  let status = { running: false };
  try { status = JSON.parse(fs.readFileSync(file("running"), "utf8")); process.kill(status.pid, 0); } catch { status = { running: false }; }
  console.log(JSON.stringify(status));
}
`;
  fs.writeFileSync(bin, source, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "version"), "0.9.1");
  const lines = (name: string) => {
    try {
      return fs.readFileSync(path.join(dir, name), "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  // Never 0: that would mean the test's own process group.
  const pids = () => lines("servers").map(Number).filter((pid) => pid > 0);
  cleanup.push(async () => {
    // Exactly the processes this stand-in wrote down itself.
    for (const pid of pids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It has already ended.
      }
    }
    await waitFor(() => !pids().some(alive), "the stand-in servers to end");
  });
  return {
    bin,
    pids,
    calls: () => lines("calls"),
    env: () => JSON.parse(fs.readFileSync(path.join(dir, "env.json"), "utf8")) as Record<string, string>,
    setVersion: (version: string) => fs.writeFileSync(path.join(dir, "version"), version),
  };
}

describe("embedded mode with real processes", () => {
  it("starts Herdr in its own session, finds it again after a server restart, and restarts it after a crash", async () => {
    const dir = tempDir();
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir);
    vi.stubEnv("HERDR_SESSION", "default");
    vi.stubEnv("HERDR_SOCKET_PATH", "/tmp/someone-elses.sock");
    const herdr = standInHerdr(dir);
    const start = async (): Promise<StartedBackend> => {
      const started = await startBackend({ mode: "embedded", herdrBin: herdr.bin, stateDir });
      cleanup.push(started.close);
      return started;
    };

    const first = await start();
    const session = first.embedded!.session;
    expect(first.embedded!.status()).toMatchObject({ state: "running", adopted: false, version: "0.9.1" });
    expect(herdr.env()).toMatchObject({ HERDR_CONFIG_PATH: path.join(stateDir, "embedded-herdr", "config.toml") });
    expect(Object.keys(herdr.env()).filter((name) => name.startsWith("HERDR_"))).toEqual(["HERDR_CONFIG_PATH"]);
    const [pid] = herdr.pids();
    first.close();
    expect(alive(pid!), "the agents keep running").toBe(true);

    herdr.setVersion("0.9.5");
    const second = await start();
    expect(second.embedded!.status()).toMatchObject({ state: "running", adopted: true, version: "0.9.1", bundledVersion: "0.9.5", restartNeeded: true });
    expect(herdr.pids()).toEqual([pid]);
    await second.embedded!.setSettings({ detectionRuleUpdates: false });
    expect(herdr.calls()).toContain(`--session ${session} server reload-config`);

    process.kill(pid!, "SIGKILL");
    await waitFor(() => !alive(pid!), "the crash");
    await waitFor(() => herdr.pids().length === 2 && second.embedded!.status().state === "running", "the restart", 12_000);
    expect(second.embedded!.status()).toMatchObject({ restarts: 1, version: "0.9.5", restartNeeded: false });
    expect(herdr.calls().every((call) => call.startsWith(`--session ${session} `))).toBe(true);
  });

  it("starts the server without a Herdr that works, and says so", async () => {
    const dir = tempDir();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const started = await startBackend({ mode: "embedded", herdrBin: path.join(dir, "missing"), stateDir: dir });
    cleanup.push(started.close);
    expect(started.embedded!.status().state).not.toBe("running");
    expect(started.embedded!.status().error).toBeTruthy();
  });
});

describe("waking Herdr's event stream", () => {
  it("connects at once, and only once, when it waits for its next try", async () => {
    const dir = tempDir();
    const bin = writeCommand(dir, "herdr", `echo x >> "${dir}/asked"; echo '{"running":false}'`);
    const asked = () => (fs.existsSync(path.join(dir, "asked")) ? fs.readFileSync(path.join(dir, "asked"), "utf8").length / 2 : 0);
    const events = createHerdrEvents({ herdrBin: bin, refresh: async () => ({}) as never });
    cleanup.push(events.stop);
    await waitFor(() => asked() === 1, "the first try");
    await new Promise((r) => setTimeout(r, 200));
    const before = asked();
    events.wake();
    events.wake();
    await waitFor(() => asked() > before, "the try after a wake", 700);
    // Time for a second one to show, and less than the wait for the next try.
    await new Promise((r) => setTimeout(r, 150));
    expect(asked() - before).toBe(1);
  });
});
