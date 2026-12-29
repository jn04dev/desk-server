import path from "node:path";
import { normalizeAgent } from "../adapters/herdrPanes.js";
import { debugCatch } from "../privacy.js";
import type { AgentDiscovery } from "./agentDiscovery.js";
import { launchAgent, pickAgent, type LaunchTiming } from "./agentLaunch.js";
import type { SessionBackend } from "./sessionBackend.js";

export interface DirectRolloverResult {
  readonly output: string;
  readonly newPaneId?: string;
  readonly newTabId?: string;
  readonly oldTabAction?: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** "lead" is followed by "lead-2", and "lead-2" by "lead-3". */
function nextLabel(current: string): string {
  const [, stem = "", number] = /^(.*?)(?:-(\d+))?$/.exec(current.trim().toLowerCase()) ?? [];
  const clean = stem.replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+|-+$/g, "") || "lead";
  const suffix = `-${number ? Number(number) + 1 : 2}`;
  return clean.slice(0, 32 - suffix.length) + suffix;
}

/**
 * Hands a Space over to a fresh agent, for a Mac without `ff-neon-handover`. The new agent gets its own tab and is told
 * to read the handover file. The old one is closed only after that worked; on any failure it stays as it was.
 */
export async function rolloverDirectly(
  ctx: { readonly backend: SessionBackend; readonly discovery: AgentDiscovery; readonly timing?: LaunchTiming },
  input: {
    readonly workspaceId: string;
    readonly paneId: string;
    readonly statePath: string;
    readonly label: string;
    readonly dryRun: boolean;
  }
): Promise<DirectRolloverResult> {
  const { backend, discovery, timing } = ctx;
  const { workspaceId, paneId, statePath, dryRun } = input;
  const snapshot = await backend.readSnapshot();
  const oldPane = snapshot.panes.find((pane) => text(pane.pane_id) === paneId && text(pane.workspace_id) === workspaceId);
  if (!oldPane) throw new Error(`pane ${paneId} is not in workspace ${workspaceId}`);

  const installed = await discovery.list();
  const listed = snapshot.agents?.find((agent) => text(agent.pane_id) === paneId);
  const oldAgent = normalizeAgent(oldPane.agent ?? listed?.agent);
  const sameAgent = installed.find((entry) => entry.agent === oldAgent)?.agent;
  const pick = pickAgent(installed, { agent: sameAgent });
  if (!pick.ok) throw new Error(pick.error);

  const oldTabId = text(oldPane.tab_id);
  const oldTab = snapshot.tabs?.find((tab) => text(tab.tab_id) === oldTabId);
  const label = input.label || nextLabel(text(oldTab?.label));
  const cwd = [text(oldPane.foreground_cwd), text(oldPane.cwd)].find((dir) => path.isAbsolute(dir)) ?? path.dirname(statePath);
  if (dryRun) {
    return { output: `Dry run OK: ${pick.agent.label} would take over ${paneId} in a new tab "${label}" and read ${statePath}` };
  }

  const created = await backend.createTab({ workspaceId, label, cwd });
  if (!created.paneId || !created.tabId) throw new Error("could not determine the new tab");
  try {
    const state = await launchAgent(
      backend,
      { paneId: created.paneId, name: label, agent: pick.agent, model: pick.model },
      timing
    );
    if (state !== "ready") throw new Error(`the new ${pick.agent.label} waits for a sign-in or a trust question`);
    await backend.promptAgent(
      created.paneId,
      `You take over this Space from ${paneId}. Read the handover at ${statePath} and continue from there.`
    );
  } catch (err) {
    await backend.closeTab(created.tabId).catch((closeErr) => debugCatch("directRollover.closeFailedTab", closeErr));
    throw err;
  }

  // From here the new agent is at work, so a failure below is reported and does not undo the handover.
  await backend.setPaneRole(created.paneId, "coordinator").catch((err) => debugCatch("directRollover.tagNewPane", err));
  let oldTabAction = "closed";
  try {
    const { panes } = await backend.readSnapshot();
    const tabIsShared = panes.some((pane) => text(pane.tab_id) === oldTabId && text(pane.pane_id) !== paneId);
    if (tabIsShared || !oldTabId) await backend.closePane(paneId);
    else await backend.closeTab(oldTabId);
  } catch (err) {
    debugCatch("directRollover.closeOld", err);
    oldTabAction = "close-failed";
    await backend.setPaneRole(paneId, "retired").catch((tagErr) => debugCatch("directRollover.tagOldPane", tagErr));
  }
  return {
    output: `${pick.agent.label} took over ${paneId} in ${created.paneId}`,
    newPaneId: created.paneId,
    newTabId: created.tabId,
    oldTabAction,
  };
}
