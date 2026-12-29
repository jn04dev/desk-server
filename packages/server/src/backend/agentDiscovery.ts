import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentChoicesResponse, AgentCli } from "@desk-v2/schema";
import { debugCatch } from "../privacy.js";
import { findExecutable, splitPath } from "./launchers.js";

const execFileAsync = promisify(execFile);
const CACHE_MS = 60_000;
const PATH_MARK = "__DESK_PATH__";

/** What a new Space gets when nothing else is said, and what the Desk apps send in that case. */
export const DEFAULT_AGY_MODEL = "gemini-4-neon-xhigh";

interface CatalogEntry {
  readonly agent: AgentCli;
  readonly label: string;
  /** The agent's own command. */
  readonly binary: string;
  /** A command some setups put in front of it, for example to pick a licence. Desk uses it when it is there. */
  readonly wrapper: string;
  readonly defaultModel: string | null;
  /** Model names that belong to this agent. */
  readonly models: RegExp;
}

/** The order is the order of preference for the default agent. */
const CATALOG: ReadonlyArray<CatalogEntry> = [
  { agent: "agy", label: "Antigravity", binary: "agy", wrapper: "atg", defaultModel: DEFAULT_AGY_MODEL, models: /^gemini/i },
  { agent: "claude", label: "Claude Code", binary: "claude", wrapper: "cld", defaultModel: null, models: /^(claude|opus|sonnet|haiku)/i },
  { agent: "codex", label: "Codex", binary: "codex", wrapper: "cdx", defaultModel: null, models: /^(gpt|codex|o\d)/i },
];

export interface InstalledAgent {
  readonly agent: AgentCli;
  readonly label: string;
  readonly defaultModel: string | null;
  /** Full path of the wrapper command, or null to let Herdr start the agent. */
  readonly wrapperPath: string | null;
}

export interface AgentDiscovery {
  /** The agents installed on this Mac, the default first. */
  readonly list: () => Promise<ReadonlyArray<InstalledAgent>>;
}

/** What the demo shows, whatever is installed. */
export const DEMO_AGENTS: ReadonlyArray<InstalledAgent> = CATALOG.map(({ agent, label, defaultModel }) => ({
  agent,
  label,
  defaultModel,
  wrapperPath: null,
}));

/** The agent a model name belongs to, or null when the name does not say. */
export const agentForModel = (model: string): AgentCli | null =>
  CATALOG.find((entry) => entry.models.test(model))?.agent ?? null;

export const agentLabel = (agent: AgentCli): string => CATALOG.find((entry) => entry.agent === agent)!.label;

/** An app opened from Finder gets a bare PATH, so the user's own comes from their login shell. */
async function readLoginShellPath(): Promise<string> {
  const shell = process.env.SHELL;
  if (!shell || !path.isAbsolute(shell)) return "";
  const { stdout } = await execFileAsync(shell, ["-lic", `printf '%s%s%s' ${PATH_MARK} "$PATH" ${PATH_MARK}`], {
    timeout: 5000,
  });
  return stdout.split(PATH_MARK)[1] ?? "";
}

export function createAgentDiscovery(
  opts: {
    readonly homeDir?: string;
    readonly pathEnv?: string;
    /** Folders to look in after PATH. */
    readonly extraDirs?: ReadonlyArray<string>;
    readonly loginShellPath?: () => Promise<string>;
    readonly clock?: () => number;
  } = {}
): AgentDiscovery {
  const home = opts.homeDir ?? os.homedir();
  const clock = opts.clock ?? Date.now;
  const loginShellPath = opts.loginShellPath ?? readLoginShellPath;
  const knownDirs = [
    ...splitPath(opts.pathEnv ?? process.env.PATH),
    ...(opts.extraDirs ?? [
      path.join(home, ".local", "bin"),
      path.join(home, ".claude", "local"),
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".bun", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ]),
  ];

  const findIn = (dirs: ReadonlyArray<string>): InstalledAgent[] =>
    CATALOG.flatMap(({ agent, label, binary, wrapper, defaultModel }) => {
      const wrapperPath = findExecutable(wrapper, dirs);
      return wrapperPath || findExecutable(binary, dirs) ? [{ agent, label, defaultModel, wrapperPath }] : [];
    });

  let shellDirs: Promise<string[]> | null = null;
  const search = async (): Promise<ReadonlyArray<InstalledAgent>> => {
    const found = findIn(knownDirs);
    if (found.length === CATALOG.length) return found;
    // Starting a login shell takes up to a second, so one answer is enough, and only when something is missing.
    shellDirs ??= loginShellPath().then(splitPath, (err: unknown) => {
      debugCatch("agentDiscovery.loginShellPath", err);
      shellDirs = null;
      return [];
    });
    return findIn([...knownDirs, ...(await shellDirs)]);
  };

  let cached: { readonly at: number; readonly agents: Promise<ReadonlyArray<InstalledAgent>> } | null = null;
  return {
    list() {
      if (!cached || clock() - cached.at > CACHE_MS) cached = { at: clock(), agents: search() };
      return cached.agents;
    },
  };
}

/** What a client may see: names only, never where a command is installed. */
export const toAgentChoices = (agents: ReadonlyArray<InstalledAgent>): AgentChoicesResponse => ({
  ok: true,
  agents: agents.map(({ agent, label, defaultModel }) => ({ agent, label, defaultModel })),
  defaultAgent: agents[0]?.agent ?? null,
});
