import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import type { AgentChoicesResponse, AgentCli, SpaceMode } from "@desk-v2/schema";
import {
  createAgentDiscovery,
  DEFAULT_AGY_MODEL,
  DEMO_AGENTS,
  toAgentChoices,
  type AgentDiscovery,
} from "../backend/agentDiscovery.js";
import { deliverBrief, launchAgent, pickAgent, type AgentPick, type LaunchTiming } from "../backend/agentLaunch.js";
import { resolveLauncher } from "../backend/launchers.js";
import type { SessionBackend } from "../backend/sessionBackend.js";
import {
  debugCatch,
  isPrivatePath,
  refuseControlChars,
  sanitizeForDisplay,
  spaceKey,
  type PrivacyPathPolicy,
} from "../privacy.js";
import type { EventStoreApi } from "../store/sqlite.js";

const execFileAsync = promisify(execFile);

const WORKSPACE_ID_RE = /^w(?=.*\d)[A-Za-z0-9]{1,20}$/;
const SPACE_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._&/-]{0,47}$/;
const MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;

export interface SpaceLifecycleResult {
  readonly ok: boolean;
  readonly workspaceId?: string;
  readonly workspaceIds?: ReadonlyArray<string>;
  readonly label?: string;
  readonly spaceKey?: string;
  readonly paneId?: string | null;
  readonly closed?: boolean;
  readonly output?: string;
  readonly refused?: boolean;
  readonly error?: string;
  /** The agent Desk started in a new Space. */
  readonly agent?: AgentCli;
  /** Set for a new Space that is a plain terminal. */
  readonly mode?: "shell";
  /** The new Space is there, but the user has to do something in it first. `output` says what. */
  readonly needsAttention?: boolean;
}

export interface CreateSpaceInput {
  readonly label: string;
  readonly cwd?: string;
  readonly brief?: string;
  readonly model?: string;
  /** Without one, the model decides, and otherwise what is installed. */
  readonly agent?: AgentCli;
  /** "shell" starts no agent: `model` and `agent` do not count then, and there is nobody to read a `brief`. */
  readonly mode?: SpaceMode;
  readonly remotePort?: boolean;
  readonly deviceId?: string | null;
  readonly portKind?: "local" | "remote";
}

const MAX_REORDER_WORKSPACES = 64;

export function makeHerdrSpaceLifecycle(ctx: {
  readonly backend: SessionBackend;
  readonly herdrOrderBin?: string;
  readonly ffBinDir?: string;
  readonly launcherPathEnv?: string;
  readonly agentDiscovery?: AgentDiscovery;
  readonly launchTiming?: LaunchTiming;
  readonly seatsDir: string;
  readonly privacy?: PrivacyPathPolicy;
  readonly store: EventStoreApi;
  readonly isFixture: boolean;
  readonly onFixtureReorder?: (workspaceIds: ReadonlyArray<string>) => void;
}) {
  const { backend, seatsDir, privacy, store, isFixture, onFixtureReorder } = ctx;
  const discovery = ctx.agentDiscovery ?? createAgentDiscovery();
  const launcher = { mode: backend.mode, ffBinDir: ctx.ffBinDir, pathEnv: ctx.launcherPathEnv };
  const findOrderBin = () => ctx.herdrOrderBin ?? resolveLauncher("ff-herdr-order", launcher);

  /** Puts an agent in the new Space, with `ff-neon-lead` when that is chosen and otherwise through the backend. */
  async function startLead(
    space: { readonly workspaceId: string; readonly tabId: string | null; readonly paneId: string | null },
    lead: {
      readonly bin: string | null;
      readonly pick: AgentPick | null;
      readonly tabLabel: string;
      readonly cwd: string;
      readonly briefPath: string;
      readonly model: string;
    }
  ): Promise<Pick<SpaceLifecycleResult, "output" | "agent" | "needsAttention"> & { readonly paneId: string | null }> {
    const { bin, pick, tabLabel, briefPath } = lead;
    if (bin) {
      const leadArgs = [space.workspaceId, tabLabel, lead.cwd, briefPath, lead.model];
      const { stdout } = await execFileAsync(bin, leadArgs, { timeout: 120000 });
      const paneMatch = /\b(w[A-Za-z0-9]+:p[A-Za-z0-9]+)\b/.exec(stdout);
      return { paneId: paneMatch ? paneMatch[1]! : null, output: sanitizeForDisplay(stdout.trim()) };
    }
    if (!pick?.ok) throw new Error("no agent to start");
    if (!space.paneId) throw new Error("could not determine the pane of the new workspace");
    const { agent, label } = pick.agent;
    if (space.tabId) {
      await backend.renameTab(space.tabId, tabLabel).catch((err) => debugCatch("herdrSpaceLifecycle.renameTab", err));
    }
    const state = await launchAgent(
      backend,
      { paneId: space.paneId, name: tabLabel, agent: pick.agent, model: pick.model },
      ctx.launchTiming
    );
    const notice = await deliverBrief(backend, { paneId: space.paneId, state, label, briefPath });
    return {
      paneId: space.paneId,
      agent,
      output: sanitizeForDisplay(notice ?? `${label} started in ${space.paneId}`),
      ...(notice ? { needsAttention: true } : {}),
    };
  }

  /** Leaves the new Space as Herdr made it, a login shell in its folder, and only names the tab. */
  async function keepShell(
    space: { readonly workspaceId: string; readonly tabId: string | null; readonly paneId: string | null },
    tabLabel: string
  ): Promise<Pick<SpaceLifecycleResult, "output" | "mode"> & { readonly paneId: string | null }> {
    if (space.tabId) {
      await backend.renameTab(space.tabId, tabLabel).catch((err) => debugCatch("herdrSpaceLifecycle.renameTab", err));
    }
    return { paneId: space.paneId, mode: "shell", output: `shell ready in ${space.paneId ?? space.workspaceId}` };
  }

  return {
    listAgentChoices: async (): Promise<AgentChoicesResponse> =>
      toAgentChoices(isFixture ? DEMO_AGENTS : await discovery.list()),

    createSpace(input: CreateSpaceInput): Effect.Effect<SpaceLifecycleResult> {
      return Effect.gen(function* () {
        const label = input.label.trim();
        if (!SPACE_LABEL_RE.test(label) || refuseControlChars(label)) {
          return { ok: false, refused: true, error: "invalid Space label" } satisfies SpaceLifecycleResult;
        }
        const model = input.model?.trim() || DEFAULT_AGY_MODEL;
        if (!MODEL_SLUG_RE.test(model)) {
          return { ok: false, refused: true, error: "invalid model identifier" } satisfies SpaceLifecycleResult;
        }
        const home = os.homedir();
        const rawCwd = input.cwd?.trim() || home;
        if (refuseControlChars(rawCwd) || rawCwd.startsWith("-") || !path.isAbsolute(rawCwd)) {
          return { ok: false, refused: true, error: "cwd must be an absolute path" } satisfies SpaceLifecycleResult;
        }
        let resolvedCwd = path.resolve(rawCwd);
        if (!isFixture) {
          try {
            resolvedCwd = fs.realpathSync(resolvedCwd);
            if (!fs.statSync(resolvedCwd).isDirectory()) {
              return { ok: false, refused: true, error: "cwd is not a directory" } satisfies SpaceLifecycleResult;
            }
          } catch (err) {
            debugCatch("herdrSpaceLifecycle.resolveCwd", err);
            return { ok: false, refused: true, error: "cwd directory does not exist" } satisfies SpaceLifecycleResult;
          }
        }
        const allowedRoots = [path.resolve(home), "/Volumes/Dev"];
        const insideAllowed = allowedRoots.some((r) => resolvedCwd === r || resolvedCwd.startsWith(r + path.sep));
        if (!insideAllowed) {
          return { ok: false, refused: true, error: "cwd must be inside home or /Volumes/Dev" } satisfies SpaceLifecycleResult;
        }
        const isCreatedPrivate = isPrivatePath(resolvedCwd, privacy);
        if (input.remotePort && isCreatedPrivate) {
          return { ok: false, refused: true, error: "private path cannot be launched remotely" } satisfies SpaceLifecycleResult;
        }

        const isShell = input.mode === "shell";
        if (isShell && input.brief?.trim()) {
          return { ok: false, refused: true, error: "a plain shell Space has no agent to give a brief to" } satisfies SpaceLifecycleResult;
        }

        // `ff-neon-lead` only starts Antigravity, so another agent goes the direct way even where it is installed.
        const leadBin =
          isShell || (input.agent && input.agent !== "agy") ? null : resolveLauncher("ff-neon-lead", launcher);
        let pick: AgentPick | null = null;
        if (!leadBin && !isFixture && !isShell) {
          pick = pickAgent(yield* Effect.promise(() => discovery.list()), { agent: input.agent, model });
          if (!pick.ok) return { ok: false, refused: true, error: pick.error } satisfies SpaceLifecycleResult;
        }

        const slugBase = label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 22);
        const tabBase = slugBase && /^[a-z]/.test(slugBase) ? slugBase : `space-${slugBase || "new"}`;
        const tabLabel = (isShell ? tabBase : `${tabBase}-lead`).slice(0, 32);
        const shellMark = isShell ? ({ mode: "shell" } as const) : {};

        let briefPath = "";
        const rawBrief = input.brief?.trim() ?? "";
        if (rawBrief) {
          if (refuseControlChars(rawBrief)) {
            return { ok: false, refused: true, error: "brief contains unsafe control characters" } satisfies SpaceLifecycleResult;
          }
          if (rawBrief.startsWith("/") && !rawBrief.includes("\n") && !rawBrief.startsWith("-")) {
            if (input.remotePort) {
              return {
                ok: false,
                refused: true,
                error: "remote Space creation accepts inline brief text only (local file paths are refused)",
              } satisfies SpaceLifecycleResult;
            }
            let resolvedBrief = path.resolve(rawBrief);
            if (!isFixture) {
              try {
                resolvedBrief = fs.realpathSync(resolvedBrief);
                if (!fs.statSync(resolvedBrief).isFile()) {
                  return { ok: false, refused: true, error: "brief path is not a regular file" } satisfies SpaceLifecycleResult;
                }
              } catch {
                return { ok: false, refused: true, error: "brief file does not exist" } satisfies SpaceLifecycleResult;
              }
            }
            const briefInAllowed = allowedRoots.some(
              (r) => resolvedBrief === r || resolvedBrief.startsWith(r + path.sep)
            );
            const hasDotDir = /(?:^|[\\/])\.[^\\/]+(?:[\\/]|$)/.test(resolvedBrief);
            // Opus R2 MEDIUM #1: On local port, keep sealed-pattern check only so local Vault briefs work.
            const briefIsPrivate = input.remotePort
              ? isPrivatePath(resolvedBrief, privacy)
              : isPrivatePath(resolvedBrief);
            if (!briefInAllowed || hasDotDir || briefIsPrivate) {
              return { ok: false, refused: true, error: "brief path outside allowed non-hidden root" } satisfies SpaceLifecycleResult;
            }
            briefPath = resolvedBrief;
          } else if (!isFixture) {
            try {
              const seatDir = path.join(seatsDir, tabLabel);
              fs.mkdirSync(seatDir, { recursive: true, mode: 0o700 });
              briefPath = path.join(seatDir, `KICKOFF-${Date.now()}.md`);
              fs.writeFileSync(briefPath, `# ${label} Kickoff Brief\n\n${rawBrief}\n`, { mode: 0o600 });
            } catch (err) {
              return {
                ok: false,
                error: sanitizeForDisplay(`could not write brief: ${err instanceof Error ? err.message : String(err)}`),
              } satisfies SpaceLifecycleResult;
            }
          }
        }

        if (isFixture) {
          const fakeWs = `w9${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
          const fakePane = `${fakeWs}:p1`;
          store.logEvent(
            "space_create",
            spaceKey(label),
            `Created Space ${label} (fixture)`,
            {
              workspaceId: fakeWs,
              label,
              cwd: resolvedCwd,
              ...shellMark,
            },
            {
              deviceId: input.deviceId ?? null,
              portKind: input.portKind ?? (input.remotePort ? "remote" : "local"),
              isPrivate: isCreatedPrivate,
            }
          );
          return {
            ok: true,
            workspaceId: fakeWs,
            label,
            spaceKey: spaceKey(label),
            paneId: fakePane,
            ...shellMark,
            output: `created ${fakeWs} (${label}) in fixture mode`,
          } satisfies SpaceLifecycleResult;
        }

        return yield* Effect.tryPromise({
          try: async () => {
            const space = await backend.createSpace({ label, cwd: resolvedCwd });
            const { workspaceId } = space;
            // From here the workspace exists, so any failure closes it rather than leave an empty Space.
            try {
              const started = isShell
                ? await keepShell(space, tabLabel)
                : await startLead(space, {
                    bin: leadBin,
                    pick,
                    tabLabel,
                    cwd: resolvedCwd,
                    briefPath,
                    model,
                  });
              const { paneId } = started;
              store.logEvent(
                "space_create",
                spaceKey(label),
                `Created Space ${label}`,
                {
                  workspaceId,
                  paneId,
                  label,
                  ...shellMark,
                },
                {
                  deviceId: input.deviceId ?? null,
                  portKind: input.portKind ?? (input.remotePort ? "remote" : "local"),
                  isPrivate: isCreatedPrivate,
                }
              );
              return {
                ok: true,
                workspaceId,
                label,
                spaceKey: spaceKey(label),
                ...started,
              } satisfies SpaceLifecycleResult;
            } catch (err) {
              await backend.closeSpace(workspaceId, 5000).catch((closeErr) =>
                debugCatch("herdrSpaceLifecycle.closeAfterFailedCreate", closeErr)
              );
              throw err;
            }
          },
          catch: (err) => ({
            ok: false,
            error: sanitizeForDisplay(
              `space create failed: ${err instanceof Error ? err.message : String(err)}`
            ),
          }),
        }).pipe(Effect.merge);
      });
    },

    renameSpace(
      workspaceId: string,
      rawLabel: string,
      audit?: { readonly deviceId?: string | null; readonly portKind?: "local" | "remote"; readonly isPrivate?: boolean }
    ): Effect.Effect<SpaceLifecycleResult> {
      return Effect.gen(function* () {
        if (!WORKSPACE_ID_RE.test(workspaceId)) {
          return { ok: false, refused: true, error: "invalid workspace id" } satisfies SpaceLifecycleResult;
        }
        const label = rawLabel.trim();
        if (!SPACE_LABEL_RE.test(label) || refuseControlChars(label)) {
          return { ok: false, refused: true, error: "invalid Space label" } satisfies SpaceLifecycleResult;
        }
        const actor = {
          deviceId: audit?.deviceId ?? null,
          portKind: audit?.portKind ?? "local",
          isPrivate: audit?.isPrivate ?? true,
        } as const;
        if (isFixture) {
          store.logEvent(
            "space_rename",
            spaceKey(label),
            `Renamed ${workspaceId} to ${label} (fixture)`,
            {
              workspaceId,
              label,
            },
            actor
          );
          return {
            ok: true,
            workspaceId,
            label,
            spaceKey: spaceKey(label),
            output: `renamed ${workspaceId} to ${label} in fixture mode`,
          } satisfies SpaceLifecycleResult;
        }
        return yield* Effect.tryPromise({
          try: async () => {
            const orderBin = findOrderBin();
            const output = orderBin
              ? (await execFileAsync(orderBin, ["workspace-rename", workspaceId, label], { timeout: 10000 })).stdout
              : await backend.renameSpace(workspaceId, label);
            store.logEvent(
              "space_rename",
              spaceKey(label),
              `Renamed ${workspaceId} to ${label}`,
              {
                workspaceId,
                label,
              },
              actor
            );
            return {
              ok: true,
              workspaceId,
              label,
              spaceKey: spaceKey(label),
              output: sanitizeForDisplay(output.trim()),
            } satisfies SpaceLifecycleResult;
          },
          catch: (err) => ({
            ok: false,
            error: sanitizeForDisplay(
              `space rename failed: ${err instanceof Error ? err.message : String(err)}`
            ),
          }),
        }).pipe(Effect.merge);
      });
    },

    closeSpace(
      workspaceId: string,
      audit?: {
        readonly deviceId?: string | null;
        readonly portKind?: "local" | "remote";
        readonly spaceKey?: string | null;
        readonly isPrivate?: boolean;
      }
    ): Effect.Effect<SpaceLifecycleResult> {
      return Effect.gen(function* () {
        if (!WORKSPACE_ID_RE.test(workspaceId)) {
          return { ok: false, refused: true, error: "invalid workspace id" } satisfies SpaceLifecycleResult;
        }
        const actor = {
          deviceId: audit?.deviceId ?? null,
          portKind: audit?.portKind ?? "local",
          isPrivate: audit?.isPrivate ?? true,
        } as const;
        if (isFixture) {
          store.logEvent(
            "space_close",
            audit?.spaceKey ?? null,
            `Closed workspace ${workspaceId} (fixture)`,
            { workspaceId },
            actor
          );
          return {
            ok: true,
            workspaceId,
            closed: true,
            output: `closed ${workspaceId} in fixture mode`,
          } satisfies SpaceLifecycleResult;
        }
        return yield* Effect.tryPromise({
          try: async () => {
            const output = await backend.closeSpace(workspaceId);
            store.logEvent(
              "space_close",
              audit?.spaceKey ?? null,
              `Closed workspace ${workspaceId}`,
              { workspaceId },
              actor
            );
            return {
              ok: true,
              workspaceId,
              closed: true,
              output: sanitizeForDisplay(output.trim()),
            } satisfies SpaceLifecycleResult;
          },
          catch: (err) => ({
            ok: false,
            error: sanitizeForDisplay(
              `space close failed: ${err instanceof Error ? err.message : String(err)}`
            ),
          }),
        }).pipe(Effect.merge);
      });
    },

    reorderSpaces(
      rawWorkspaceIds: ReadonlyArray<string>,
      opts?: {
        readonly liveWorkspaceIds?: ReadonlyArray<string>;
        readonly deviceId?: string | null;
        readonly portKind?: "local" | "remote";
      }
    ): Effect.Effect<SpaceLifecycleResult> {
      return Effect.gen(function* () {
        if (!Array.isArray(rawWorkspaceIds) || rawWorkspaceIds.length === 0) {
          return {
            ok: false,
            refused: true,
            error: "workspaceIds must be a non-empty array",
          } satisfies SpaceLifecycleResult;
        }
        if (rawWorkspaceIds.length > MAX_REORDER_WORKSPACES) {
          return {
            ok: false,
            refused: true,
            error: `workspaceIds exceeds maximum of ${MAX_REORDER_WORKSPACES} items`,
          } satisfies SpaceLifecycleResult;
        }
        const cleaned: string[] = [];
        const seen = new Set<string>();
        for (const raw of rawWorkspaceIds) {
          const id = typeof raw === "string" ? raw.trim() : "";
          if (!WORKSPACE_ID_RE.test(id)) {
            return { ok: false, refused: true, error: "invalid workspace id in reorder list" } satisfies SpaceLifecycleResult;
          }
          if (seen.has(id)) {
            return { ok: false, refused: true, error: "duplicate workspace id in reorder list" } satisfies SpaceLifecycleResult;
          }
          seen.add(id);
          cleaned.push(id);
        }

        let finalOrder = cleaned;
        if (opts?.liveWorkspaceIds && opts.liveWorkspaceIds.length > 0) {
          const liveSet = new Set(opts.liveWorkspaceIds);
          for (const id of cleaned) {
            if (!liveSet.has(id)) {
              return {
                ok: false,
                refused: true,
                error: `workspace ${id} is not a live reorderable Space`,
              } satisfies SpaceLifecycleResult;
            }
          }
          // Preserve any newly-opened live Space not yet present in the caller's snapshot at the end
          const missing = opts.liveWorkspaceIds.filter((id) => !seen.has(id));
          finalOrder = [...cleaned, ...missing];
        }

        const actor = { deviceId: opts?.deviceId ?? null, portKind: opts?.portKind ?? "local", isPrivate: false } as const;
        if (isFixture) {
          onFixtureReorder?.(finalOrder);
          store.logEvent(
            "space_reorder",
            null,
            `Reordered ${finalOrder.length} Spaces (fixture)`,
            {
              workspaceIds: finalOrder,
            },
            actor
          );
          return {
            ok: true,
            workspaceIds: finalOrder,
            output: `reordered ${finalOrder.length} workspaces in fixture mode`,
          } satisfies SpaceLifecycleResult;
        }

        return yield* Effect.tryPromise({
          try: async () => {
            const orderBin = findOrderBin();
            const output = orderBin
              ? (await execFileAsync(orderBin, ["workspace-order", ...finalOrder], { timeout: 10000 })).stdout
              : await backend.orderSpaces(finalOrder);
            store.logEvent(
              "space_reorder",
              null,
              `Reordered ${finalOrder.length} Spaces`,
              {
                workspaceIds: finalOrder,
              },
              actor
            );
            return {
              ok: true,
              workspaceIds: finalOrder,
              output: sanitizeForDisplay(output.trim()),
            } satisfies SpaceLifecycleResult;
          },
          catch: (err) => ({
            ok: false,
            error: sanitizeForDisplay(
              `space reorder failed: ${err instanceof Error ? err.message : String(err)}`
            ),
          }),
        }).pipe(Effect.merge);
      });
    },
  };
}
