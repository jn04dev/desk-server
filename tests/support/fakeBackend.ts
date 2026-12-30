import fs from "node:fs";
import path from "node:path";
import { createHerdrBackend, type SessionBackend } from "@desk-v2/server";

export interface FakePane {
  readonly paneId: string;
  readonly workspaceId: string;
  readonly tabId: string;
  cwd: string;
  agent: string | null;
  /** How many times ctrl+c has to arrive before the agent exits. */
  exitsAfter: number;
  /** The text it shows. */
  screen?: string;
  role?: "coordinator" | "retired";
}

interface FakeSpace {
  readonly workspaceId: string;
  label: string;
}

/** Herdr as Desk sees it, in memory: Spaces with panes, and agents that exit on ctrl+c or do not. */
export function createFakeBackend(cwd: string) {
  const spaces: FakeSpace[] = [];
  const panes: FakePane[] = [];
  const tabLabels = new Map<string, string>();
  const calls: string[] = [];
  /** A method named here rejects with this error, whenever the arguments joined by a space match. */
  const failures: Array<{ readonly method: string; readonly args: RegExp; readonly error: Error }> = [];
  let ids = 0;
  let afterStart: (pane: FakePane) => void = () => {};

  const paneOf = (paneId: string): FakePane => {
    const pane = panes.find((p) => p.paneId === paneId);
    if (!pane) throw new Error(`no pane ${paneId}`);
    return pane;
  };
  const removePanes = (gone: (pane: FakePane) => boolean) => {
    for (const pane of panes.filter(gone)) panes.splice(panes.indexOf(pane), 1);
    // As in Herdr: a tab and a Space go with their last pane.
    for (const tabId of [...tabLabels.keys()].filter((id) => !panes.some((p) => p.tabId === id))) tabLabels.delete(tabId);
    for (const space of spaces.filter((s) => !panes.some((p) => p.workspaceId === s.workspaceId))) {
      spaces.splice(spaces.indexOf(space), 1);
    }
  };
  const addPane = (workspaceId: string, tabId: string, agent: string | null, exitsAfter = 1): FakePane => {
    ids += 1;
    const pane = { paneId: `${workspaceId}:p${ids}`, workspaceId, tabId, cwd, agent, exitsAfter };
    panes.push(pane);
    return pane;
  };
  const addTab = (workspaceId: string, label: string): string => {
    ids += 1;
    const tabId = `${workspaceId}:t${ids}`;
    tabLabels.set(tabId, label);
    return tabId;
  };
  const record = async (method: string, ...args: ReadonlyArray<unknown>): Promise<void> => {
    const joined = args.map(String).join(" ");
    calls.push(`${method} ${joined}`.trim());
    const failure = failures.find((f) => f.method === method && f.args.test(joined));
    if (failure) throw failure.error;
  };
  const agentRecord = (pane: FakePane) => ({
    pane_id: pane.paneId,
    workspace_id: pane.workspaceId,
    tab_id: pane.tabId,
    agent: pane.agent,
    agent_status: "idle",
  });
  const running = () => panes.filter((pane) => pane.agent !== null);

  const backend: SessionBackend = {
    // Whatever a test does not expect to be used ends in a command that cannot run.
    ...createHerdrBackend({ herdrBin: "/nonexistent/herdr" }),
    async readSnapshot() {
      await record("readSnapshot");
      return {
        workspaces: spaces.map((s, i) => ({ workspace_id: s.workspaceId, number: i + 1, label: s.label, focused: false })),
        tabs: [...tabLabels].map(([tabId, label]) => ({ tab_id: tabId, label, workspace_id: tabId.split(":")[0] })),
        panes: panes.map((pane) => ({
          pane_id: pane.paneId,
          workspace_id: pane.workspaceId,
          tab_id: pane.tabId,
          cwd: pane.cwd,
          ...(pane.agent ? { agent: pane.agent, agent_status: "idle" } : {}),
          ...(pane.role ? { tokens: { role: pane.role } } : {}),
        })),
        agents: running().map(agentRecord),
      };
    },
    async listAgents() {
      await record("listAgents");
      return running().map(agentRecord);
    },
    async getAgent(paneId) {
      if (!paneOf(paneId).agent) throw new Error("agent_not_found");
      return { status: "idle", stateSeq: "1" };
    },
    async startAgent({ paneId, name, kind, args }) {
      await record("startAgent", paneId, name, kind, ...args);
      const pane = paneOf(paneId);
      pane.agent = kind;
      afterStart(pane);
    },
    async readPane(paneId) {
      await record("readPane", paneId);
      return paneOf(paneId).screen ?? "";
    },
    async promptAgent(paneId, text) {
      await record("promptAgent", paneId, text);
    },
    async sendText(paneId, text) {
      await record("sendText", paneId, text);
    },
    async sendKeys(paneId, keys) {
      await record("sendKeys", paneId, ...keys);
      const pane = paneOf(paneId);
      if (!keys.includes("ctrl+c") || !pane.agent) return;
      pane.exitsAfter -= 1;
      if (pane.exitsAfter <= 0) pane.agent = null;
    },
    async runInPane(paneId, command) {
      await record("runInPane", paneId, command);
      const pane = paneOf(paneId);
      pane.agent = "claude";
      afterStart(pane);
    },
    async setPaneRole(paneId, role) {
      await record("setPaneRole", paneId, role);
    },
    async closePane(paneId) {
      await record("closePane", paneId);
      removePanes((pane) => pane.paneId === paneId);
    },
    async createSpace({ label }) {
      ids += 1;
      const workspaceId = `w${ids}A`;
      await record("createSpace", label);
      spaces.push({ workspaceId, label });
      const tabId = addTab(workspaceId, "1");
      return { workspaceId, tabId, paneId: addPane(workspaceId, tabId, null).paneId };
    },
    async renameSpace(workspaceId, label) {
      await record("renameSpace", workspaceId, label);
      spaces.find((s) => s.workspaceId === workspaceId)!.label = label;
      return "renamed";
    },
    async orderSpaces(workspaceIds) {
      await record("orderSpaces", ...workspaceIds);
      spaces.sort((a, b) => workspaceIds.indexOf(a.workspaceId) - workspaceIds.indexOf(b.workspaceId));
      return "ordered";
    },
    async closeSpace(workspaceId) {
      await record("closeSpace", workspaceId);
      removePanes((pane) => pane.workspaceId === workspaceId);
      return "closed";
    },
    async createTab({ workspaceId, label }) {
      await record("createTab", workspaceId, label);
      const tabId = addTab(workspaceId, label);
      return { tabId, paneId: addPane(workspaceId, tabId, null).paneId };
    },
    async renameTab(tabId, label) {
      await record("renameTab", tabId, label);
      tabLabels.set(tabId, label);
    },
    async closeTab(tabId) {
      await record("closeTab", tabId);
      tabLabels.delete(tabId);
      removePanes((pane) => pane.tabId === tabId);
    },
  };

  return {
    backend,
    calls,
    spaces,
    panes,
    tabLabels,
    /** A Space with one tab, and one pane per entry; null is a shell. */
    addSpace(label: string, agents: ReadonlyArray<string | null>, exitsAfter = 1): FakePane[] {
      ids += 1;
      const workspaceId = `w${ids}A`;
      spaces.push({ workspaceId, label });
      const tabId = addTab(workspaceId, "lead");
      return agents.map((agent) => addPane(workspaceId, tabId, agent, exitsAfter));
    },
    addAgent: (workspaceId: string, agent: string) => addPane(workspaceId, addTab(workspaceId, "extra"), agent),
    fail: (method: string, args: RegExp, error: Error) => void failures.push({ method, args, error }),
    /** Runs when an agent has just started, for example to let it stop at a sign-in. */
    onStart: (fn: (pane: FakePane) => void) => void (afterStart = fn),
    callsTo: (method: string) => calls.filter((call) => call.split(" ")[0] === method),
  };
}

export type FakeBackend = ReturnType<typeof createFakeBackend>;

/** An error as `execFile` gives it when Herdr refuses a command. */
export const herdrError = (code: string): Error =>
  Object.assign(new Error(`Command failed: herdr (${code})`), {
    stderr: `${JSON.stringify({ error: { code, message: `herdr says ${code}` }, id: "cli" })}\n`,
  });

/** Puts an executable that does nothing into `dir`. */
export function writeCommand(dir: string, name: string, script = "exit 0"): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
}
