import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { promisify } from "node:util";
import type { BackendMode, BackendSettings, EmbeddedHerdrStatus } from "@desk-v2/schema";
import { createEmbeddedFiles, rememberExternalMode, type EmbeddedFiles } from "./embeddedFiles.js";
import { createEmbeddedHerdr, type EmbeddedHerdr } from "./embeddedHerdr.js";
import { createHerdrBackend, parseServerStatus } from "./herdrBackend.js";
import { socketAnswers } from "./herdrSocket.js";
import type { SessionBackend } from "./sessionBackend.js";

const execFileAsync = promisify(execFile);

export interface EmbeddedControl {
  readonly session: string;
  readonly status: () => EmbeddedHerdrStatus;
  readonly settings: () => BackendSettings;
  /** Rejects when it could not save. Otherwise says whether a running Herdr took it too; if not, its next start does. */
  readonly setSettings: (settings: BackendSettings) => Promise<{ readonly applied: boolean }>;
}

export interface StartedBackend {
  readonly backend: SessionBackend;
  /** Null in external mode: that Herdr is the user's. */
  readonly embedded: EmbeddedControl | null;
  /** Looks at Herdr now, without waiting for a delay. */
  readonly wake: () => Promise<void>;
  /** Leaves Herdr and the agents running. */
  readonly close: () => void;
}

/** What Herdr itself needs, and where the agents keep their settings. */
const PASSED_ENV = new Set([
  "HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "TZ", "TMPDIR", "SSH_AUTH_SOCK",
  "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  "CLAUDE_CONFIG_DIR", "CODEX_HOME",
]);

/**
 * The environment for an embedded Herdr. Every agent in it inherits this, so Desk's own settings and keys stay out,
 * and so does everything that points at another Herdr. The login shell in a pane adds the rest.
 */
export function embeddedHerdrEnv(env: NodeJS.ProcessEnv, configPath: string): NodeJS.ProcessEnv {
  const passed = Object.entries(env).filter(([name]) => PASSED_ENV.has(name) || name.startsWith("LC_"));
  return { ...Object.fromEntries(passed), HERDR_CONFIG_PATH: configPath };
}

/** `lstart` in a fixed zone and language, so it stays the same text while the process lives. */
async function startTimeOf(pid: number): Promise<string | null> {
  try {
    const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
    const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 3000, env });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function startServer(bin: string, files: EmbeddedFiles): Promise<number> {
  const log = fs.openSync(files.logPath, "a", 0o600);
  try {
    const child = spawn(bin, ["--session", files.session, "server"], {
      detached: true,
      cwd: os.homedir(),
      env: embeddedHerdrEnv(process.env, files.configPath),
      stdio: ["ignore", log, log],
    });
    child.unref();
    return new Promise((resolve, reject) => {
      child.once("spawn", () => resolve(child.pid!));
      child.once("error", reject);
    });
  } finally {
    fs.closeSync(log);
  }
}

/** The backend for this server. In embedded mode it is ready, or known to have failed, when this resolves. */
export async function startBackend(opts: {
  readonly mode: BackendMode;
  readonly herdrBin: string;
  readonly stateDir: string;
}): Promise<StartedBackend> {
  const { mode, herdrBin, stateDir } = opts;
  if (mode === "external") {
    rememberExternalMode(stateDir);
    return { backend: createHerdrBackend({ herdrBin, mode }), embedded: null, wake: async () => {}, close: () => {} };
  }

  const files = createEmbeddedFiles(stateDir);
  let herdr: EmbeddedHerdr | null = null;
  /** The bundled command, or the kept one while an older Herdr runs. */
  const command = () => {
    const status = herdr?.status();
    return (status?.restartNeeded && status.version ? files.commandOf(status.version) : null) ?? herdrBin;
  };
  const run = (bin: string, args: ReadonlyArray<string>) =>
    execFileAsync(bin, ["--session", files.session, ...args], {
      timeout: 3000,
      env: embeddedHerdrEnv(process.env, files.configPath),
    }).then(({ stdout }) => stdout);

  herdr = createEmbeddedHerdr({
    session: files.session,
    probe: async () => {
      const { socket, version } = parseServerStatus(await run(herdrBin, ["status", "server", "--json"]), files.session);
      return socket ? { socket, version } : "down";
    },
    socketAnswers,
    bundledVersion: async () => /\d+\.\d+\.\d+\S*/.exec(await run(herdrBin, ["--version"]))?.[0] ?? null,
    start: () => startServer(herdrBin, files),
    startTimeOf,
    readRecord: files.readRecord,
    writeRecord: files.writeRecord,
    onCurrentVersion: (version) => {
      if (herdrBin.includes("/")) files.keepCommand(herdrBin, version);
    },
  });
  await herdr.ready();
  const { state, error } = herdr.status();
  if (state !== "running") console.warn(`[desk-server] embedded Herdr is ${state}${error ? `: ${error}` : ""}`);

  return {
    backend: createHerdrBackend({ herdrBin: command, mode, session: files.session }),
    embedded: {
      session: files.session,
      status: herdr.status,
      settings: files.readSettings,
      async setSettings(settings) {
        files.writeSettings(settings);
        if (herdr.status().state !== "running") return { applied: true };
        return run(command(), ["server", "reload-config"]).then(() => ({ applied: true }), () => ({ applied: false }));
      },
    },
    wake: herdr.wake,
    close: herdr.close,
  };
}
