import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { StopAllAgentsResponse } from "@desk-v2/schema";
import { sanitizeForDisplay } from "../privacy.js";
import type { EventStoreApi } from "../store/sqlite.js";
import type { RawSessionSnapshot, SessionBackend } from "./sessionBackend.js";

/** Claude Code exits after 3 presses of ctrl+c, Codex after 2 and Antigravity after 4. */
const EXIT_ROUNDS = 6;
const ROUND_MS = 500;
/** Time for the last agents to save and leave before Desk closes their pane. */
const GRACE_MS = 1500;

export interface StopAllAgentsInput {
  readonly requestId: string;
  readonly deviceId: string | null;
  readonly portKind: "local" | "remote";
  /** May reach private Spaces, so the outcome may tell about them. */
  readonly unlocked: boolean;
  /** True for a Space this caller may not touch. Asked again for every agent in every round. */
  readonly isRefusedWorkspace: (workspaceId: string) => boolean;
}

export type StopAllAgentsOutcome = StopAllAgentsResponse & {
  /** Why nothing was tried. */
  readonly notTried?: "busy" | "offline";
};

interface RunningAgent {
  readonly paneId: string;
  readonly workspaceId: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const message = (err: unknown): string => sanitizeForDisplay(err instanceof Error ? err.message : String(err));

const nothingDone = (notTried: "busy" | "offline", error: string): StopAllAgentsOutcome => ({
  ok: false,
  stopped: 0,
  forced: 0,
  protected: 0,
  skipped: 0,
  errors: [],
  error,
  notTried,
});

/**
 * Ends every agent that Herdr lists, except in protected Spaces. An agent is first asked to exit, as a user would, and
 * its pane is closed only when it does not. Spaces and shells stay. No process is ever signalled directly, so nothing
 * outside Herdr can be hit.
 */
export function makeStopAllAgents(ctx: {
  readonly backend: SessionBackend;
  readonly store: Pick<EventStoreApi, "getDedupe" | "setDedupe" | "logEvent">;
  readonly protectedWorkspaceId?: string;
  readonly deskWorkspaceLabel?: string;
  readonly isFixture: boolean;
  readonly wait?: (ms: number) => Promise<unknown>;
}): (input: StopAllAgentsInput) => Promise<StopAllAgentsOutcome> {
  const { backend, store } = ctx;
  const wait = ctx.wait ?? sleep;
  const ownWorkspaceId = ctx.protectedWorkspaceId?.trim() ?? "";
  const protectedLabels = new Set(["DESK", (ctx.deskWorkspaceLabel ?? "").trim().toUpperCase()]);
  protectedLabels.delete("");
  let running = false;

  const listRunning = async (): Promise<RunningAgent[]> =>
    (await backend.listAgents())
      .map((rec) => ({ paneId: text(rec.pane_id), workspaceId: text(rec.workspace_id) }))
      .filter((agent) => agent.paneId !== "");

  /** Closing the last pane of a Space deletes the Space, so it gets a shell first. */
  async function closePanes(
    left: ReadonlyArray<RunningAgent>,
    mayStop: (agent: RunningAgent) => boolean,
    errors: Map<string, string>
  ): Promise<Set<string>> {
    const closed = new Set<string>();
    if (left.length === 0) return closed;
    const { panes } = await backend.readSnapshot();
    const leftIds = new Set(left.map((agent) => agent.paneId));
    for (const workspaceId of new Set(left.map((agent) => agent.workspaceId))) {
      const own = panes.filter((pane) => text(pane.workspace_id) === workspaceId);
      // Asked again here and per pane: each close takes time, and access can end in between.
      const mine = left.filter((agent) => agent.workspaceId === workspaceId && mayStop(agent));
      if (mine.length === 0) continue;
      try {
        if (own.every((pane) => leftIds.has(text(pane.pane_id)))) {
          const cwd = own.map((pane) => text(pane.cwd)).find(Boolean) ?? os.homedir();
          await backend.createTab({ workspaceId, label: "shell", cwd });
        }
      } catch (err) {
        for (const { paneId } of mine) errors.set(paneId, message(err));
        continue;
      }
      for (const agent of mine) {
        if (!mayStop(agent)) continue;
        const { paneId } = agent;
        try {
          await backend.closePane(paneId);
          closed.add(paneId);
        } catch (err) {
          errors.set(paneId, message(err));
        }
      }
    }
    return closed;
  }

  async function stopAll(input: StopAllAgentsInput): Promise<StopAllAgentsOutcome> {
    let snapshot: RawSessionSnapshot;
    let current: RunningAgent[];
    try {
      snapshot = await backend.readSnapshot();
      current = await listRunning();
    } catch (err) {
      return nothingDone("offline", `Herdr did not answer, so no agent was stopped: ${message(err)}`);
    }
    const deskWorkspaces = new Set(
      snapshot.workspaces
        .filter((ws) => protectedLabels.has(text(ws.label).trim().toUpperCase()))
        .map((ws) => text(ws.workspace_id))
    );
    if (ownWorkspaceId) deskWorkspaces.add(ownWorkspaceId);
    const mayStop = ({ workspaceId }: RunningAgent): boolean =>
      workspaceId !== "" && !deskWorkspaces.has(workspaceId) && !input.isRefusedWorkspace(workspaceId);

    const agentPanes = new Set(current.map((agent) => agent.paneId));
    // A caller never learns what is in a Space it may not touch, so the counts leave those out.
    const skipped = snapshot.panes.filter(
      (pane) => !agentPanes.has(text(pane.pane_id)) && !input.isRefusedWorkspace(text(pane.workspace_id))
    ).length;
    const targets = new Set<string>();
    const errors = new Map<string, string>();
    let closed = new Set<string>();

    try {
      // Read again in every round: an agent may have gone, and a lead may just have started another one.
      for (let round = 0; round < EXIT_ROUNDS; round += 1) {
        const left = current.filter(mayStop);
        if (left.length === 0) break;
        for (const { paneId } of left) targets.add(paneId);
        // A pane that takes no keys is closed below.
        await Promise.allSettled(left.map(({ paneId }) => backend.sendKeys(paneId, ["ctrl+c"], 3000)));
        await wait(ROUND_MS);
        current = await listRunning();
      }
      if (current.some(mayStop)) {
        await wait(GRACE_MS);
        const left = (await listRunning()).filter(mayStop);
        for (const { paneId } of left) targets.add(paneId);
        closed = await closePanes(left, mayStop, errors);
        await wait(ROUND_MS);
        current = await listRunning();
      }
    } catch (err) {
      for (const { paneId } of current.filter(mayStop)) errors.set(paneId, message(err));
    }

    const alive = new Set(current.map((agent) => agent.paneId));
    for (const { paneId } of current.filter(mayStop)) {
      targets.add(paneId);
      if (!errors.has(paneId)) errors.set(paneId, "the agent is still running");
    }
    const gone = [...targets].filter((paneId) => !alive.has(paneId));
    for (const paneId of gone) errors.delete(paneId);
    // The device was unpaired or its unlock ended on the way: nothing more is stopped, and it is told no pane.
    if (current.some((agent) => targets.has(agent.paneId) && input.isRefusedWorkspace(agent.workspaceId))) {
      return {
        ok: false,
        stopped: gone.length,
        forced: gone.filter((paneId) => closed.has(paneId)).length,
        protected: 0,
        skipped: 0,
        errors: [],
        error: "Access ended before every agent was stopped.",
      };
    }
    return {
      ok: errors.size === 0,
      stopped: gone.length,
      forced: gone.filter((paneId) => closed.has(paneId)).length,
      protected: current.filter((agent) => !mayStop(agent) && !input.isRefusedWorkspace(agent.workspaceId)).length,
      skipped,
      errors: [...errors].map(([paneId, error]) => ({ paneId, error })),
      ...(errors.size > 0 ? { error: `${errors.size} of ${targets.size} agents could not be stopped.` } : {}),
    };
  }

  return async (input) => {
    // An outcome only answers the caller that asked, with the access it had: it counts what that caller could reach.
    const dedupeKey = [input.portKind, input.deviceId ?? "", input.unlocked ? "unlocked" : "locked", input.requestId].join(":");
    const cached = store.getDedupe<StopAllAgentsOutcome>("stop_all_agents", dedupeKey);
    if (cached) return cached;
    if (running) return nothingDone("busy", "Desk is already stopping all agents.");
    running = true;
    try {
      const res: StopAllAgentsOutcome = ctx.isFixture
        ? { ok: true, stopped: 0, forced: 0, protected: 0, skipped: 0, errors: [] }
        : await stopAll(input);
      if (res.ok) store.setDedupe("stop_all_agents", dedupeKey, res);
      if (!res.notTried) {
        const { stopped, forced, skipped } = res;
        store.logEvent(
          "stop_all_agents",
          null,
          `Stopped ${stopped} agents${res.errors.length > 0 ? `, ${res.errors.length} still running` : ""}`,
          { stopped, forced, protected: res.protected, skipped, errors: res.errors.length },
          { deviceId: input.deviceId, portKind: input.portKind, isPrivate: input.unlocked }
        );
      }
      return res;
    } finally {
      running = false;
    }
  };
}
