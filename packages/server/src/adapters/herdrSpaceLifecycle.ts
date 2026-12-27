import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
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
}

const MAX_REORDER_WORKSPACES = 64;

export function makeHerdrSpaceLifecycle(ctx: {
  readonly herdrBin: string;
  readonly herdrOrderBin?: string;
  readonly ffBinDir?: string;
  readonly seatsDir: string;
  readonly privacy?: PrivacyPathPolicy;
  readonly store: EventStoreApi;
  readonly isFixture: boolean;
  readonly onFixtureReorder?: (workspaceIds: ReadonlyArray<string>) => void;
}) {
  const { herdrBin, seatsDir, privacy, store, isFixture, onFixtureReorder } = ctx;
  const ffBinDir = ctx.ffBinDir ?? path.join(os.homedir(), ".local", "bin");
  const orderBin = ctx.herdrOrderBin ?? path.join(ffBinDir, "ff-herdr-order");

  return {
    createSpace(input: {
      label: string;
      cwd?: string;
      brief?: string;
      model?: string;
      remotePort?: boolean;
      deviceId?: string | null;
      portKind?: "local" | "remote";
    }): Effect.Effect<SpaceLifecycleResult> {
      return Effect.gen(function* () {
        const label = input.label.trim();
        if (!SPACE_LABEL_RE.test(label) || refuseControlChars(label)) {
          return { ok: false, refused: true, error: "invalid Space label" } satisfies SpaceLifecycleResult;
        }
        const model = input.model?.trim() || "gemini-4-neon-xhigh";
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

        const slugBase = label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 22);
        const tabLabel = `${slugBase && /^[a-z]/.test(slugBase) ? slugBase : `space-${slugBase || "new"}`}-lead`.slice(0, 32);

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
            output: `created ${fakeWs} (${label}) in fixture mode`,
          } satisfies SpaceLifecycleResult;
        }

        const ffLeadBin = path.join(ffBinDir, "ff-neon-lead");
        return yield* Effect.tryPromise({
          try: async () => {
            const { stdout: wsOut } = await execFileAsync(
              herdrBin,
              ["workspace", "create", "--label", label, "--cwd", resolvedCwd, "--no-focus"],
              { timeout: 10000 }
            );
            let workspaceId = "";
            try {
              const parsed = JSON.parse(wsOut) as {
                result?: { workspace?: { workspace_id?: string; id?: string }; workspace_id?: string; id?: string };
                workspace_id?: string;
                id?: string;
              };
              // Herdr 0.9.x nests the id under `result.workspace`; the flat shapes are older replies.
              workspaceId =
                parsed.result?.workspace?.workspace_id ??
                parsed.result?.workspace?.id ??
                parsed.result?.workspace_id ??
                parsed.result?.id ??
                parsed.workspace_id ??
                parsed.id ??
                "";
            } catch {
              const m = /\b(w[A-Za-z0-9]*\d[A-Za-z0-9]*)\b/.exec(wsOut);
              workspaceId = m ? m[1]! : "";
            }
            if (!WORKSPACE_ID_RE.test(workspaceId)) {
              throw new Error("could not determine created workspace id");
            }
            // From here the workspace exists, so any failure closes it rather than leave an empty Space.
            try {
              const leadArgs = [workspaceId, tabLabel, resolvedCwd, briefPath, model];
              const { stdout: leadOut } = await execFileAsync(ffLeadBin, leadArgs, { timeout: 120000 });
              const paneMatch = /\b(w[A-Za-z0-9]+:p[A-Za-z0-9]+)\b/.exec(leadOut);
              const paneId = paneMatch ? paneMatch[1]! : null;
              store.logEvent(
                "space_create",
                spaceKey(label),
                `Created Space ${label}`,
                {
                  workspaceId,
                  paneId,
                  label,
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
                paneId,
                output: sanitizeForDisplay(leadOut.trim()),
              } satisfies SpaceLifecycleResult;
            } catch (err) {
              await execFileAsync(herdrBin, ["workspace", "close", workspaceId], { timeout: 5000 }).catch((closeErr) =>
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
            const { stdout } = await execFileAsync(orderBin, ["workspace-rename", workspaceId, label], {
              timeout: 10000,
            });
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
              output: sanitizeForDisplay(stdout.trim()),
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
            const { stdout } = await execFileAsync(herdrBin, ["workspace", "close", workspaceId], { timeout: 10000 });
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
              output: sanitizeForDisplay(stdout.trim()),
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
            const { stdout } = await execFileAsync(orderBin, ["workspace-order", ...finalOrder], {
              timeout: 10000,
            });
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
              output: sanitizeForDisplay(stdout.trim()),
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
