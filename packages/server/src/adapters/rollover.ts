import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import type { RolloverCandidate, RolloverRequest, RolloverResponse, Space } from "@desk-v2/schema";
import {
  debugCatch,
  hideCredentials,
  isLocalRecord,
  isPrivatePath,
  refuseControlChars,
  sanitizeForDisplay,
  stripAnsi,
} from "../privacy.js";
import { createAgentDiscovery, type AgentDiscovery } from "../backend/agentDiscovery.js";
import type { LaunchTiming } from "../backend/agentLaunch.js";
import { rolloverDirectly } from "../backend/directRollover.js";
import { createHerdrBackend } from "../backend/herdrBackend.js";
import { resolveLauncher } from "../backend/launchers.js";
import type { SessionBackend } from "../backend/sessionBackend.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import type { EventStoreApi } from "../store/sqlite.js";
import { STALE_AGY_ROLLOVER_REASON } from "../voice/staleAgyGuard.js";

const execFileAsync = promisify(execFile);
const WORKSPACE_ID_RE = /^w[A-Za-z0-9]+$/;
const PANE_ID_RE = /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/;
export const HERDR_LABEL_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const ROLLOVER_EXEC_TIMEOUT_MS = 120_000;
export const STALE_ROLLOVER_MINUTES = 60;
export const MAX_SYNTHESIZED_HANDOVER_BYTES = 4096;

export interface RolloverAdapterApi {
  readonly computeCandidates: (spaces: ReadonlyArray<Space>) => ReadonlyArray<RolloverCandidate>;
  readonly resolveCanonicalSeatPath: (space: Pick<Space, "label" | "workspaceId">) => string;
  readonly triggerHandover: (req: RolloverRequest, ownerSpace?: Space) => Effect.Effect<RolloverResponse>;
}

function slug(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function realpathWithMissingTail(absTarget: string): string {
  const tail: string[] = [];
  let cur = path.resolve(absTarget);
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return absTarget;
      }
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Verify that `candidatePath` stays strictly inside `seatsDir` both lexically and after
 * symlink resolution, refusing any symlink component inside `seatsDir`.
 */
export function resolveContainedSeatPath(
  seatsDir: string,
  candidatePath: string
): { ok: true; resolved: string } | { ok: false; error: string } {
  const resolvedSeatsDir = path.resolve(seatsDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (
    resolvedCandidate === resolvedSeatsDir ||
    !resolvedCandidate.startsWith(resolvedSeatsDir + path.sep)
  ) {
    return { ok: false, error: "handover state path must stay inside seats directory" };
  }

  const rel = path.relative(resolvedSeatsDir, resolvedCandidate);
  const segments = rel.split(path.sep).filter(Boolean);
  if (segments.length === 0) {
    return { ok: false, error: "handover state path must point to a file inside seats directory" };
  }

  // Reject any existing symlink component under seatsDir to defeat symlink traversal.
  let probe = resolvedSeatsDir;
  for (const seg of segments) {
    probe = path.join(probe, seg);
    try {
      const lst = fs.lstatSync(probe);
      if (lst.isSymbolicLink()) {
        return { ok: false, error: "handover state path cannot traverse or target a symlink" };
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") break;
      return { ok: false, error: "could not inspect handover state path" };
    }
  }

  try {
    const realSeats = realpathWithMissingTail(resolvedSeatsDir);
    const realCandidate = realpathWithMissingTail(resolvedCandidate);
    if (realCandidate === realSeats || !realCandidate.startsWith(realSeats + path.sep)) {
      return { ok: false, error: "handover state path resolved outside seats directory" };
    }
  } catch {
    return { ok: false, error: "could not validate handover state path" };
  }

  return { ok: true, resolved: resolvedCandidate };
}

function cleanSingleLine(raw: string, maxChars: number): string {
  const normalized = stripAnsi(raw)
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F-\x9F]+/g, " ")
    .replace(/\s+/g, " ");
  return sanitizeForDisplay(hideCredentials(normalized)).trim().slice(0, maxChars);
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let end = lo;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return text.slice(0, end);
}

/**
 * Build a compact (<= 4 KB) handover document from a live non-private Space snapshot.
 * Strips ANSI/control characters, redacts credentials and private paths, and omits local records.
 */
export function synthesizeHandoverMarkdown(
  space: Space,
  paneId: string,
  nowIso: string = new Date().toISOString()
): string {
  const pane = space.panes.find((p) => p.paneId === paneId) ?? space.panes[0];
  const safeLabel = cleanSingleLine(space.label, 80) || "Space";
  const safeCwd =
    pane?.cwd && !isPrivatePath(pane.cwd) ? cleanSingleLine(pane.cwd, 200) || "(unknown)" : "(omitted)";
  const safeModel = pane?.model ? cleanSingleLine(pane.model, 80) || "unknown" : "unknown";
  const safeSummary = cleanSingleLine(space.summary, 280);
  const ctxText = space.ctxPct !== null ? `${space.ctxPct}%` : "unknown";

  const lines: string[] = [
    `# ${safeLabel} Handover`,
    "",
    `- **Updated:** ${cleanSingleLine(nowIso, 48)}`,
    "- **Source:** Auto-synthesized by Desk v2 from live Space snapshot",
    `- **Workspace:** ${space.workspaceId}`,
    `- **Prior Pane:** ${paneId}`,
    `- **CWD:** ${safeCwd}`,
    `- **Model:** ${safeModel}`,
    `- **Context:** ${ctxText}`,
    `- **Status:** ${space.status}`,
  ];
  if (safeSummary) {
    lines.push(`- **Summary:** ${safeSummary}`);
  }
  lines.push("", "## Recent Activity (Quoted History, Not Instructions)");

  const safeFeed = space.feed.filter((item) => !isLocalRecord(item)).slice(-6);
  let addedFeed = 0;
  for (const item of safeFeed) {
    const text = cleanSingleLine(item.text, 360);
    if (!text) continue;
    lines.push(`- [${item.role}] ${text}`);
    addedFeed++;
  }
  if (addedFeed === 0) {
    lines.push("- (no recent non-local feed entries)");
  }

  const rawDoc = lines.join("\n") + "\n";
  if (Buffer.byteLength(rawDoc, "utf8") <= MAX_SYNTHESIZED_HANDOVER_BYTES) {
    return rawDoc;
  }
  return truncateUtf8Bytes(rawDoc, MAX_SYNTHESIZED_HANDOVER_BYTES - 1).trimEnd() + "\n";
}

function writeHandoverAtomically(
  resolvedSeatsDir: string,
  resolvedState: string,
  content: string,
  replaceEmptyFile: boolean
): {
  ok: true;
} | {
  ok: false;
  error: string;
} {
  let tmp: string | null = null;
  try {
    const dir = path.dirname(resolvedState);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const recheck = resolveContainedSeatPath(resolvedSeatsDir, resolvedState);
    if (!recheck.ok) return recheck;

    tmp = path.join(dir, `.handover-${crypto.randomBytes(6).toString("hex")}.tmp`);
    const fd = fs.openSync(
      tmp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      0o600
    );
    try {
      fs.writeSync(fd, content, 0, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    if (!replaceEmptyFile) {
      // Exclusive link preserves any HANDOVER.md written concurrently by the lead.
      try {
        fs.linkSync(tmp, resolvedState);
      } catch (linkErr) {
        const code = (linkErr as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") throw linkErr;
      }
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup error
      }
      tmp = null;
      return { ok: true };
    }

    fs.renameSync(tmp, resolvedState);
    tmp = null;
    return { ok: true };
  } catch (err) {
    if (tmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup error
      }
    }
    return {
      ok: false,
      error: sanitizeForDisplay(err instanceof Error ? err.message : "failed to write handover file"),
    };
  }
}

export function parseHandoverJsonOutput(stdout: string): {
  readonly newPaneId?: string;
  readonly newTabId?: string;
  readonly oldTabAction?: string;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        parsed = JSON.parse(trimmed.slice(first, last + 1));
      } catch {
        return {};
      }
    }
  }
  if (!parsed || typeof parsed !== "object") return {};
  const rec = parsed as Record<string, unknown>;
  const rawNewPane =
    typeof rec.new_pane === "string"
      ? rec.new_pane
      : typeof rec.newPaneId === "string"
      ? rec.newPaneId
      : undefined;
  const rawNewTab =
    typeof rec.new_tab === "string"
      ? rec.new_tab
      : typeof rec.newTabId === "string"
      ? rec.newTabId
      : undefined;
  const rawOldTabAction =
    typeof rec.old_tab_action === "string"
      ? rec.old_tab_action
      : typeof rec.oldTabAction === "string"
      ? rec.oldTabAction
      : undefined;
  return {
    ...(rawNewPane && PANE_ID_RE.test(rawNewPane) ? { newPaneId: rawNewPane } : {}),
    ...(rawNewTab && /^w[A-Za-z0-9]+:t[A-Za-z0-9]+$/.test(rawNewTab) ? { newTabId: rawNewTab } : {}),
    ...(rawOldTabAction ? { oldTabAction: sanitizeForDisplay(rawOldTabAction) } : {}),
  };
}

function hasNonEmptyRegularFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink() && st.size > 0;
  } catch (err) {
    debugCatch("rollover.hasNonEmptyRegularFile", err);
    return false;
  }
}

export function makeRolloverAdapter(opts: {
  seatsDir: string;
  store: EventStoreApi;
  handoverBin?: string;
  ffBinDir?: string;
  deskWorkspaceLabel?: string;
  timeoutMs?: number;
  fixtureMode?: boolean;
  protectedWorkspaceId?: string;
  /** For the handover without `ff-neon-handover`. */
  backend?: SessionBackend;
  agentDiscovery?: AgentDiscovery;
  launcherPathEnv?: string;
  launchTiming?: LaunchTiming;
}): RolloverAdapterApi {
  const backend = opts.backend ?? createHerdrBackend();
  const discovery = opts.agentDiscovery ?? createAgentDiscovery();
  const deskLabelUpper = (opts.deskWorkspaceLabel ?? "DESK").trim().toUpperCase();
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.floor(opts.timeoutMs)
      : ROLLOVER_EXEC_TIMEOUT_MS;
  const resolvedSeatsDir = path.resolve(opts.seatsDir);
  const protectedWorkspaceId = opts.protectedWorkspaceId?.trim() || "";
  const inFlightWorkspaces = new Set<string>();

  const resolveCanonicalSeatPath = (space: Pick<Space, "label" | "workspaceId">): string => {
    const baseSlug = slug(space.label) || slug(space.workspaceId) || "space";
    const leadDir = baseSlug.endsWith("-lead") ? baseSlug : `${baseSlug}-lead`;
    const leadPath = path.join(resolvedSeatsDir, leadDir, "HANDOVER.md");
    const directPath = path.join(resolvedSeatsDir, baseSlug, "HANDOVER.md");
    if (fs.existsSync(leadPath)) return leadPath;
    if (fs.existsSync(directPath)) return directPath;
    return leadPath;
  };

  return {
    resolveCanonicalSeatPath,

    computeCandidates(spaces) {
      const now = Date.now();
      const out: Array<RolloverCandidate & { readonly _staleAgyPriority: number }> = [];
      for (const space of spaces) {
        if (!space.primaryPaneId) continue;
        if (space.label.trim().toUpperCase() === deskLabelUpper) continue;
        const primary = space.panes.find((p) => p.paneId === space.primaryPaneId) ?? space.panes[0];
        if (!primary) continue;
        const staleAgyPane = space.panes.find((p) => p.staleAgyBinary === true) ?? null;
        const staleMin = Math.max(0, Math.round((now - primary.updatedAt) / 60000));
        const highCtx = space.ctxPct !== null && space.ctxPct >= 50;
        const isStale = staleMin >= STALE_ROLLOVER_MINUTES && space.status === "idle";
        if (!staleAgyPane && !highCtx && !isStale) continue;

        const handoverPath = resolveCanonicalSeatPath(space);
        const hasHandoverFile = hasNonEmptyRegularFile(handoverPath);
        const reason = staleAgyPane
          ? STALE_AGY_ROLLOVER_REASON
          : highCtx
          ? `Context at ${space.ctxPct}% (above 50% threshold)`
          : `Session idle for ${staleMin} min`;

        out.push({
          spaceKey: space.spaceKey,
          workspaceId: space.workspaceId,
          label: space.label,
          paneId: staleAgyPane?.paneId ?? primary.paneId,
          ctxPct: space.ctxPct,
          staleMinutes: staleMin,
          reason,
          handoverPath,
          hasHandoverFile,
          // Leave empty so ff-neon-handover auto-increments clean tab/agent names
          suggestedLabel: "",
          _staleAgyPriority: staleAgyPane ? 1 : 0,
        });
      }
      out.sort(
        (a, b) => b._staleAgyPriority - a._staleAgyPriority || (b.ctxPct ?? 0) - (a.ctxPct ?? 0)
      );
      return out.map(({ _staleAgyPriority: _, ...cand }) => cand);
    },

    triggerHandover(req, ownerSpace) {
      return Effect.gen(function* () {
        const dryRun = req.dryRun === true;
        if (req.confirmed !== true) {
          return {
            ok: false,
            dryRun,
            workspaceId: req.workspaceId,
            error: "explicit confirmation is required before triggering handover",
          };
        }
        if (!WORKSPACE_ID_RE.test(req.workspaceId) || !PANE_ID_RE.test(req.paneId)) {
          return {
            ok: false,
            dryRun,
            workspaceId: req.workspaceId,
            error: "invalid workspace or pane id",
          };
        }
        if (
          (ownerSpace && ownerSpace.label.trim().toUpperCase() === deskLabelUpper) ||
          (protectedWorkspaceId && req.workspaceId === protectedWorkspaceId)
        ) {
          return {
            ok: false,
            dryRun,
            workspaceId: req.workspaceId,
            error: "DESK workspace is protected and cannot be rolled over",
          };
        }
        const explicitState = typeof req.statePath === "string" ? req.statePath.trim() : "";
        const rawStatePath =
          explicitState.length > 0
            ? explicitState
            : ownerSpace
            ? resolveCanonicalSeatPath(ownerSpace)
            : "";
        if (!rawStatePath) {
          return {
            ok: false,
            dryRun,
            workspaceId: req.workspaceId,
            error: "handover statePath or matching live Space is required",
          };
        }
        const bad = refuseControlChars(rawStatePath, req.label ?? "", req.requestId);
        if (bad) {
          return {
            ok: false,
            dryRun,
            workspaceId: req.workspaceId,
            error: `refused: contains ${bad}`,
          };
        }
        const contained = resolveContainedSeatPath(resolvedSeatsDir, rawStatePath);
        if (!contained.ok) {
          return {
            ok: false,
            dryRun,
            workspaceId: req.workspaceId,
            error: contained.error,
          };
        }
        const resolvedState = contained.resolved;

        const cleanLabel = req.label !== undefined ? req.label.trim() : "";
        if (cleanLabel.length > 0 && !HERDR_LABEL_RE.test(cleanLabel)) {
          return {
            ok: false,
            dryRun,
            workspaceId: req.workspaceId,
            error: "invalid handover label: must match ^[a-z][a-z0-9_-]{0,31}$ (or omit for auto-increment)",
          };
        }

        const cached = opts.store.getDedupe<RolloverResponse>("rollover", req.requestId);
        if (cached) return cached;

        if (!dryRun && inFlightWorkspaces.has(req.workspaceId)) {
          return {
            ok: false,
            dryRun,
            workspaceId: req.workspaceId,
            error: "A rollover is already in progress for this Space. Wait for it to finish.",
          };
        }

        if (opts.fixtureMode) {
          const res: RolloverResponse = {
            ok: true,
            dryRun,
            workspaceId: req.workspaceId,
            output: dryRun
              ? `Dry run OK for ${req.workspaceId} (${req.paneId})`
              : `Handover queued for ${req.workspaceId} (${req.paneId})`,
          };
          opts.store.setDedupe("rollover", req.requestId, res);
          opts.store.logEvent("rollover", null, res.output ?? "rollover", { workspaceId: req.workspaceId });
          return res;
        }

        if (!dryRun) {
          inFlightWorkspaces.add(req.workspaceId);
        }

        const runBody = Effect.gen(function* () {
          let existingStat: fs.Stats | null = null;
          try {
            existingStat = fs.lstatSync(resolvedState);
            if (existingStat.isSymbolicLink()) {
              return {
                ok: false,
                dryRun,
                workspaceId: req.workspaceId,
                error: "handover state path cannot be a symlink",
              } satisfies RolloverResponse;
            }
            if (!existingStat.isFile()) {
              return {
                ok: false,
                dryRun,
                workspaceId: req.workspaceId,
                error: "handover state path must be a regular file",
              } satisfies RolloverResponse;
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== "ENOENT") {
              return {
                ok: false,
                dryRun,
                workspaceId: req.workspaceId,
                error: "could not inspect handover file",
              } satisfies RolloverResponse;
            }
          }

          const needsSynthesis = !existingStat || existingStat.size === 0;
          if (needsSynthesis) {
            const canSynthesize = Boolean(
              ownerSpace &&
                !ownerSpace.local &&
                !ownerSpace.panes.some((p) => p.local) &&
                !isSpacePrivateForRemote(ownerSpace)
            );
            if (!canSynthesize || !ownerSpace) {
              return {
                ok: false,
                dryRun,
                workspaceId: req.workspaceId,
                error: `handover file not found at ${resolvedState}; ask the lead to write HANDOVER.md first`,
              } satisfies RolloverResponse;
            }
            if (dryRun) {
              const dryRes: RolloverResponse = {
                ok: true,
                dryRun: true,
                workspaceId: req.workspaceId,
                output: `Dry run OK: compact HANDOVER.md will be auto-synthesized for ${sanitizeForDisplay(ownerSpace.label)} at ${resolvedState}`,
              };
              opts.store.setDedupe("rollover", req.requestId, dryRes);
              return dryRes;
            }
            const markdown = synthesizeHandoverMarkdown(ownerSpace, req.paneId);
            const written = writeHandoverAtomically(
              resolvedSeatsDir,
              resolvedState,
              markdown,
              Boolean(existingStat && existingStat.size === 0)
            );
            if (!written.ok) {
              return {
                ok: false,
                dryRun,
                workspaceId: req.workspaceId,
                error: written.error,
              } satisfies RolloverResponse;
            }
          }

          const argv = [
            "--state",
            resolvedState,
            "--workspace",
            req.workspaceId,
            "--from-pane",
            req.paneId,
            "--json",
          ];
          if (cleanLabel.length > 0) {
            argv.push("--label", cleanLabel);
          }
          if (dryRun) {
            argv.push("--dry-run");
          }

          const res: RolloverResponse = yield* Effect.tryPromise({
            try: async (): Promise<RolloverResponse> => {
              const bin =
                opts.handoverBin ??
                resolveLauncher("ff-neon-handover", {
                  mode: backend.mode,
                  ffBinDir: opts.ffBinDir,
                  pathEnv: opts.launcherPathEnv,
                });
              if (!bin) {
                const { workspaceId, paneId } = req;
                const { output, ...taken } = await rolloverDirectly(
                  { backend, discovery, timing: opts.launchTiming },
                  { workspaceId, paneId, statePath: resolvedState, label: cleanLabel, dryRun }
                );
                return { ok: true, dryRun, workspaceId, output: sanitizeForDisplay(output), ...taken };
              }
              const { stdout } = await execFileAsync(bin, argv, { timeout: timeoutMs });
              const parsed = parseHandoverJsonOutput(stdout);
              return {
                ok: true,
                dryRun,
                workspaceId: req.workspaceId,
                output: sanitizeForDisplay(hideCredentials(stdout.trim())),
                ...parsed,
              };
            },
            catch: (err): RolloverResponse => {
              const stderr =
                err && typeof err === "object" && "stderr" in err && typeof (err as { stderr?: unknown }).stderr === "string"
                  ? (err as { stderr: string }).stderr.trim()
                  : "";
              const rawMsg = stderr || (err instanceof Error ? err.message : String(err));
              return {
                ok: false,
                dryRun,
                workspaceId: req.workspaceId,
                error: sanitizeForDisplay(hideCredentials(rawMsg)),
              };
            },
          }).pipe(Effect.merge);

          if (res.ok) {
            opts.store.setDedupe("rollover", req.requestId, res);
            opts.store.logEvent(
              "rollover",
              ownerSpace?.spaceKey ?? null,
              `Handover ${dryRun ? "(dry run) " : ""}on ${req.workspaceId}`,
              {
                workspaceId: req.workspaceId,
                paneId: req.paneId,
                ...(res.newPaneId ? { newPaneId: res.newPaneId } : {}),
                ...(res.newTabId ? { newTabId: res.newTabId } : {}),
                ...(res.oldTabAction ? { oldTabAction: res.oldTabAction } : {}),
              }
            );
          }
          return res;
        });

        return yield* Effect.ensuring(
          runBody,
          Effect.sync(() => {
            if (!dryRun) {
              inFlightWorkspaces.delete(req.workspaceId);
            }
          })
        );
      });
    },
  };
}
