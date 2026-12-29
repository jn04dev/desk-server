import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { HookAgent, HookFileChange, HookPreview } from "@desk-v2/schema";
import { hideCredentials } from "../privacy.js";
import { changedLines } from "./changedLines.js";

const execFileAsync = promisify(execFile);
const MAX_DIFF_LINES = 200;
const INSTALL_TIMEOUT_MS = 15_000;

/** The files `herdr integration install` may write, relative to the agent's settings folder. */
const TARGETS: Record<HookAgent, { readonly env: string; readonly folder: string; readonly files: ReadonlyArray<string> }> = {
  claude: { env: "CLAUDE_CONFIG_DIR", folder: ".claude", files: ["hooks/herdr-agent-state.sh", "settings.json"] },
  codex: { env: "CODEX_HOME", folder: ".codex", files: ["herdr-agent-state.sh", "hooks.json", "config.toml"] },
};

export type HookFailure = "no_agent" | "changed" | "failed";
export type HookResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: HookFailure; readonly error: string };

export interface AgentHooks {
  /** What an install would change, found out on a private copy. The user's files are only read. */
  readonly preview: (agent: HookAgent) => Promise<HookResult<HookPreview>>;
  /** Makes exactly the change that `previewId` names, and refuses when the files are no longer the same. */
  readonly install: (agent: HookAgent, previewId: string) => Promise<HookResult<HookPreview>>;
}

interface FilePlan {
  readonly file: string;
  readonly before: string | null;
  readonly after: string | null;
}

const failure = (reason: HookFailure, error: string) => ({ ok: false, reason, error }) as const;

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Where a write to this path ends up, so the user sees the file that really changes. */
function realPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

function describe({ file, before, after }: FilePlan): HookFileChange {
  const base = { path: realPath(file) };
  if (before === after || after === null) return { ...base, change: "unchanged", added: 0, removed: 0, diff: [], truncated: false };
  const { added, removed } = changedLines(before ?? "", after);
  // Redacted as one text: a private key spans several lines.
  const show = (sign: string, lines: ReadonlyArray<string>) =>
    lines.length === 0 ? [] : hideCredentials(lines.join("\n")).split("\n").map((line) => `${sign} ${line}`);
  const diff = [...show("-", removed), ...show("+", added)];
  return {
    ...base,
    change: before === null ? "create" : "modify",
    added: added.length,
    removed: removed.length,
    diff: diff.slice(0, MAX_DIFF_LINES),
    truncated: diff.length > MAX_DIFF_LINES,
  };
}

function describePlan(agent: HookAgent, plan: ReadonlyArray<FilePlan>): HookPreview {
  const files = plan.map(describe);
  return {
    ok: true,
    agent,
    installed: files.every((f) => f.change === "unchanged"),
    files,
    previewId: crypto.createHash("sha256").update(JSON.stringify([agent, plan])).digest("hex"),
  };
}

/**
 * Herdr's hooks tell it which conversation an agent is in, so it can resume it. Installing them edits the user's own
 * Claude or Codex settings, so Desk shows the change first and makes it only on an explicit yes to that change.
 */
export function createAgentHooks(opts: {
  readonly herdrBin: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): AgentHooks {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  let queue: Promise<unknown> = Promise.resolve();

  /** One after the other, so nothing is installed between a check and the write it allows. */
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  };
  const folderOf = (agent: HookAgent): string => {
    const { env: name, folder } = TARGETS[agent];
    const set = env[name];
    if (!set) return path.join(homeDir, folder);
    // Without a slash at the end, as Herdr writes it.
    return path.resolve(set === "~" || set.startsWith("~/") ? path.join(homeDir, set.slice(1)) : set);
  };
  const runInstaller = (agent: HookAgent, folder: string) =>
    execFileAsync(opts.herdrBin, ["integration", "install", agent], {
      timeout: INSTALL_TIMEOUT_MS,
      env: { ...env, [TARGETS[agent].env]: folder },
    });

  /** Runs Herdr's real installer on a copy, with the paths in it changed to the copy and back. */
  const makePlan = async (agent: HookAgent, folder: string): Promise<FilePlan[]> => {
    const copy = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-hooks-")));
    try {
      const before = new Map<string, string | null>();
      for (const name of TARGETS[agent].files) {
        const text = readText(path.join(folder, name));
        before.set(name, text);
        if (text === null) continue;
        const target = path.join(copy, name);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.writeFileSync(target, text.replaceAll(folder, copy), { mode: 0o600 });
      }
      await runInstaller(agent, copy);
      return TARGETS[agent].files.map((name) => ({
        file: path.join(folder, name),
        before: before.get(name) ?? null,
        after: readText(path.join(copy, name))?.replaceAll(copy, folder) ?? null,
      }));
    } finally {
      fs.rmSync(copy, { recursive: true, force: true });
    }
  };

  const plan = async (agent: HookAgent): Promise<HookResult<FilePlan[]>> => {
    const folder = folderOf(agent);
    if (!fs.existsSync(folder)) return failure("no_agent", `${folder} does not exist. Start ${agent} once first.`);
    try {
      return { ok: true, value: await makePlan(agent, folder) };
    } catch (err) {
      return failure("failed", hideCredentials(String((err as { stderr?: string }).stderr || (err as Error).message).trim()).slice(0, 500));
    }
  };

  return {
    preview: (agent) =>
      inTurn(async () => {
        const planned = await plan(agent);
        return planned.ok ? { ok: true, value: describePlan(agent, planned.value) } : planned;
      }),
    install: (agent, previewId) =>
      inTurn(async () => {
        const planned = await plan(agent);
        if (!planned.ok) return planned;
        const preview = describePlan(agent, planned.value);
        if (preview.previewId !== previewId) {
          return failure("changed", "The files or Herdr changed since the preview. Look at the new preview first.");
        }
        if (preview.installed) return { ok: true, value: preview };
        try {
          await runInstaller(agent, folderOf(agent));
        } catch (err) {
          return failure("failed", hideCredentials(String((err as { stderr?: string }).stderr || (err as Error).message).trim()).slice(0, 500));
        }
        const different = planned.value.filter(({ file, after }) => readText(file) !== after).map(({ file }) => file);
        if (different.length > 0) {
          return failure("failed", `Installed, but the result differs from the preview in ${different.join(", ")}. Please check it.`);
        }
        return { ok: true, value: preview };
      }),
  };
}
