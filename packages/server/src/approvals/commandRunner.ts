import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { redactShellCommandSecrets } from "../adapters/hookApprovals.js";

export interface RunResult {
  readonly exitCode: number | null;
  /** Set when the command did not end by itself. */
  readonly stopped: "timeout" | "server_stop" | "spawn_error" | null;
  /** Credential-free tail of stdout and stderr. */
  readonly excerpt: string | null;
}

export interface CommandRunner {
  readonly run: (command: string, cwd: string) => Promise<RunResult>;
  /** Ends every running command and waits until they are gone. */
  readonly stopAll: () => Promise<void>;
}

const TAIL_CHARS = 16 * 1024;
const EXCERPT_CHARS = 2000;
const KILL_GRACE_MS = 3000;
/** How long output may still arrive after the command itself has ended. */
const DRAIN_MS = 500;
/** Nothing else of the server's environment reaches a command: no Herdr pane, no Desk settings, no keys. */
const PASSED_ENV = ["HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "TMPDIR", "SSH_AUTH_SOCK"];

function excerptOf(tail: string, truncated: boolean): string | null {
  // The first line may start in the middle of a secret, where no pattern would recognise it.
  const firstBreak = tail.indexOf("\n");
  if (truncated && firstBreak < 0) return "[one long line of output, not kept]";
  const whole = truncated ? tail.slice(firstBreak + 1) : tail;
  const clean = redactShellCommandSecrets(whole).trim();
  if (!clean) return null;
  return clean.length <= EXCERPT_CHARS ? clean : `...${clean.slice(clean.length - EXCERPT_CHARS + 3)}`;
}

export function createCommandRunner(opts: { readonly timeoutMs: number }): CommandRunner {
  const shell = ["/bin/zsh", "/bin/bash"].find((p) => fs.existsSync(p)) ?? "/bin/sh";
  // No startup files: they could run something, or change a folder or a setting, that nobody approved.
  // `-u`: a variable that only the Space had is an error here. Left empty, `rm -rf $DIR/*` would mean `rm -rf /*`.
  const plain = { "/bin/zsh": ["-f", "-u", "+o", "aliases"], "/bin/bash": ["--noprofile", "--norc", "-u"] }[shell] ?? ["-u"];
  const running = new Map<ChildProcess, { stop: (why: "timeout" | "server_stop") => void; done: Promise<unknown> }>();

  const run = (command: string, cwd: string): Promise<RunResult> => {
    let tail = "";
    let truncated = false;
    let stopped: RunResult["stopped"] = null;
    const env: Record<string, string> = { TERM: "dumb", NO_COLOR: "1", GIT_TERMINAL_PROMPT: "0", SHELL: shell };
    for (const key of PASSED_ENV) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    // Its own process group, so a stop also reaches whatever the command started.
    const child = spawn(shell, [...plain, "-c", command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const signal = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        // already gone
      }
    };
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const stop = (why: "timeout" | "server_stop") => {
      if (stopped) return;
      stopped = why;
      signal("SIGTERM");
      killTimer = setTimeout(() => signal("SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => stop("timeout"), opts.timeoutMs);

    const done = new Promise<RunResult>((resolve) => {
      let settled = false;
      const settle = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        // What it left in the background ends here too. Otherwise it would go on while the next command runs in
        // the same folder, with no time limit and nobody watching.
        signal("SIGKILL");
        running.delete(child);
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ exitCode, stopped, excerpt: excerptOf(tail, truncated) });
      };
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          tail += chunk;
          if (tail.length > TAIL_CHARS) {
            tail = tail.slice(tail.length - TAIL_CHARS);
            truncated = true;
          }
        });
      }
      child.once("error", (err) => {
        stopped = "spawn_error";
        tail += err.message;
        settle(null);
      });
      child.once("close", (code) => settle(code));
      // A background process can hold the output open long after the command itself has ended.
      child.once("exit", (code) => setTimeout(() => settle(code), DRAIN_MS));
    });
    running.set(child, { stop, done });
    return done;
  };

  return {
    run,
    async stopAll() {
      const all = [...running.values()];
      for (const r of all) r.stop("server_stop");
      await Promise.all(all.map((r) => r.done));
    },
  };
}
