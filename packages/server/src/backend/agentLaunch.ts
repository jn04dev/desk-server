import { setTimeout as sleep } from "node:timers/promises";
import type { AgentCli } from "@desk-v2/schema";
import { debugCatch } from "../privacy.js";
import { agentForModel, agentLabel, DEFAULT_AGY_MODEL, type InstalledAgent } from "./agentDiscovery.js";
import type { SessionBackend } from "./sessionBackend.js";

const START_TIMEOUT_MS = 60_000;
/** How long a new shell may take to get ready for its first command. */
const SHELL_READY_MS = 10_000;
const MAX_NAME_TRIES = 20;

/** Waits between tries. Tests shorten them. */
export interface LaunchTiming {
  readonly pollMs: number;
  /** A wrapper command is typed into the shell, which drops what arrives before its prompt. */
  readonly shellStartMs: number;
}
const DEFAULT_TIMING: LaunchTiming = { pollMs: 500, shellStartMs: 1000 };

/** Herdr explains a failure as JSON on stderr. */
function readBackendError(err: unknown): { readonly code: string; readonly message: string } {
  const fallback = err instanceof Error ? err.message : String(err);
  const stderr = err && typeof err === "object" && "stderr" in err ? String((err as { stderr: unknown }).stderr) : "";
  for (const line of stderr.split("\n")) {
    try {
      const { error } = JSON.parse(line) as { error?: { code?: unknown; message?: unknown } };
      if (error?.code) return { code: String(error.code), message: String(error.message ?? error.code) };
    } catch {
      // not the JSON line
    }
  }
  return { code: "", message: stderr.trim() || fallback };
}

export type AgentPick =
  | { readonly ok: true; readonly agent: InstalledAgent; readonly model: string | null }
  | { readonly ok: false; readonly error: string };

/** Which installed agent a new Space gets, from what the caller asked for. */
export function pickAgent(
  installed: ReadonlyArray<InstalledAgent>,
  wanted: { readonly agent?: AgentCli; readonly model?: string }
): AgentPick {
  const [first] = installed;
  if (!first) {
    return { ok: false, error: "No agent is installed on this Mac. Install Claude Code, Codex or Antigravity, then try again." };
  }
  // The Desk apps always name a model. Their default says nothing about which agent the user wants.
  const model = wanted.model && wanted.model !== DEFAULT_AGY_MODEL ? wanted.model : null;
  const modelAgent = model ? agentForModel(model) : null;
  const kind = wanted.agent ?? modelAgent ?? first.agent;
  const agent = installed.find((entry) => entry.agent === kind);
  if (!agent) {
    const names = installed.map((entry) => entry.label).join(", ");
    return { ok: false, error: `${agentLabel(kind)} is not installed on this Mac. Installed: ${names}.` };
  }
  // Antigravity also runs models of other makers.
  if (kind !== "agy" && modelAgent && modelAgent !== kind) {
    return { ok: false, error: `${agent.label} cannot run the model ${model}.` };
  }
  return { ok: true, agent, model: model ?? agent.defaultModel };
}

/** "needs_attention": the agent runs, but waits at a sign-in or trust question that only the user can answer. */
export type LaunchState = "ready" | "needs_attention";

async function currentState(backend: SessionBackend, paneId: string): Promise<LaunchState | "starting" | "absent"> {
  try {
    const { status } = await backend.getAgent(paneId);
    if (status === "idle") return "ready";
    return status === "blocked" || status === "waiting" ? "needs_attention" : "starting";
  } catch {
    return "absent";
  }
}

async function launchByWrapper(
  backend: SessionBackend,
  paneId: string,
  command: string,
  timing: LaunchTiming
): Promise<LaunchState> {
  await sleep(timing.shellStartMs);
  await backend.runInPane(paneId, command);
  const deadline = Date.now() + START_TIMEOUT_MS;
  let state = await currentState(backend, paneId);
  while (state !== "ready" && state !== "needs_attention" && Date.now() < deadline) {
    await sleep(timing.pollMs);
    state = await currentState(backend, paneId);
  }
  if (state === "absent") throw new Error("the agent did not start");
  return state === "ready" ? "ready" : "needs_attention";
}

async function launchByBackend(
  backend: SessionBackend,
  input: { readonly paneId: string; readonly name: string; readonly kind: AgentCli; readonly args: ReadonlyArray<string> },
  timing: LaunchTiming
): Promise<LaunchState> {
  const shellDeadline = Date.now() + SHELL_READY_MS;
  let nameTry = 1;
  for (;;) {
    const suffix = nameTry === 1 ? "" : `-${nameTry}`;
    try {
      await backend.startAgent({ ...input, name: input.name.slice(0, 32 - suffix.length) + suffix, timeoutMs: START_TIMEOUT_MS });
      return "ready";
    } catch (err) {
      const { code, message } = readBackendError(err);
      if (code === "agent_name_taken" && nameTry < MAX_NAME_TRIES) {
        nameTry += 1;
        continue;
      }
      if (code === "agent_pane_busy" && Date.now() < shellDeadline) {
        await sleep(timing.pollMs);
        continue;
      }
      if (code === "agent_not_ready") return "needs_attention";
      if ((await currentState(backend, input.paneId)) !== "absent") return "needs_attention";
      throw new Error(message);
    }
  }
}

/** What Antigravity, Codex and Claude Code show at their first start, before they take a task. */
const FIRST_RUN_SCREEN =
  /not signed in|select login method|sign in with|choose the text style|do you trust|trust the files|trust this (?:folder|directory)/i;

/**
 * Herdr calls an agent idle at its sign-in menu too, where a typed brief would pick a menu entry. A screen that cannot
 * be read may be such a menu.
 */
async function asksUserFirst(backend: SessionBackend, paneId: string): Promise<boolean> {
  try {
    return FIRST_RUN_SCREEN.test(await backend.readPane(paneId, { source: "visible", format: "text", timeoutMs: 3000 }));
  } catch (err) {
    debugCatch("agentLaunch.asksUserFirst", err);
    return true;
  }
}

const quoted = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** Starts the agent in a pane that shows a new shell. Rejects when no agent runs there afterwards. */
export async function launchAgent(
  backend: SessionBackend,
  input: { readonly paneId: string; readonly name: string; readonly agent: InstalledAgent; readonly model: string | null },
  timing: LaunchTiming = DEFAULT_TIMING
): Promise<LaunchState> {
  const { paneId, name, agent, model } = input;
  const args = model ? ["--model", model] : [];
  // The `atg` wrapper runs its default model by itself and does not know it by this name.
  const wrapperArgs = model === DEFAULT_AGY_MODEL ? [] : args;
  const state = agent.wrapperPath
    ? await launchByWrapper(backend, paneId, [agent.wrapperPath, ...wrapperArgs].map(quoted).join(" "), timing)
    : await launchByBackend(backend, { paneId, name, kind: agent.agent, args }, timing);
  return state === "ready" && (await asksUserFirst(backend, paneId)) ? "needs_attention" : state;
}

/** What the user reads when the agent in a new Space is not simply at work. Null when all is well. */
export async function deliverBrief(
  backend: SessionBackend,
  input: { readonly paneId: string; readonly state: LaunchState; readonly label: string; readonly briefPath: string }
): Promise<string | null> {
  const { paneId, state, label, briefPath } = input;
  const askToRead = briefPath ? ` Then ask it to read ${briefPath}.` : "";
  if (state === "needs_attention") {
    return `${label} is waiting for you in the new Space, for example to sign in or to trust the folder.${askToRead}`;
  }
  if (!briefPath) return null;
  try {
    await backend.promptAgent(paneId, `Read your brief at ${briefPath} and start.`);
    return null;
  } catch (err) {
    debugCatch("agentLaunch.deliverBrief", err);
    return `${label} started but did not get its brief. Ask it to read ${briefPath}.`;
  }
}
