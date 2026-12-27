import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  APPROVALS_MAX_COMMAND_CHARS,
  type ApprovalsSummary,
  type DeferApprovalRequest,
  type DeferredApproval,
  type Space,
} from "@desk-v2/schema";
import { isHookHintPrivate, redactShellCommandSecrets, type PendingHookApprovalHint } from "../adapters/hookApprovals.js";
import type { PrivacyPathPolicy } from "../privacy.js";
import { isFinished, QUEUE_FULL, type ApprovalStore, type StoredApproval } from "./approvalStore.js";
import { classifyCommand, type CommandClass } from "./classifyCommand.js";
import type { CommandRunner, RunResult } from "./commandRunner.js";
import { describeCommand } from "./describeCommand.js";
import { gitPrint, readBranches, readGitState, readPushRemotes } from "./gitState.js";
import type { CommandGuard, GuardVerdict } from "./guardScript.js";
import { hardDenyReason } from "./hardDeny.js";
import type { PaneNotices } from "./paneNotices.js";

/**
 * The Deferred Approvals Queue (JND-167). A command enters after the hard-deny rules passed, runs only
 * after a person approved it, at most once, in the same folder and git state, and after the hard-deny
 * rules passed again.
 */

export type ApprovalResult =
  | {
      readonly ok: true;
      readonly status: 200 | 201 | 202;
      readonly item?: DeferredApproval;
      readonly accepted?: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404 | 409 | 500 | 503;
      readonly error: string;
      readonly reason?: string;
      readonly locked?: boolean;
      readonly rejected?: ReadonlyArray<string>;
      readonly item?: DeferredApproval;
    };
type Refusal = Extract<ApprovalResult, { ok: false }>;

export interface ApprovalActor {
  readonly portKind: "local" | "remote";
  readonly deviceId: string | null;
}

/** Who approves. Asked again right before the command starts, because access can be withdrawn meanwhile. */
export interface ApprovalCaller {
  /** Who it is, for the event log. */
  readonly actor?: ApprovalActor;
  readonly mayAct: (id: string) => boolean;
}

export interface DeferCandidate {
  readonly command: string;
  /** False when `command` is only a readable version of what was asked. */
  readonly exact: boolean;
  readonly cwd: string;
  readonly reason: string;
  readonly source: DeferredApproval["source"];
  readonly confirmTag: string | null;
  readonly paneId: string | null;
  readonly space: { readonly id: string; readonly key: string; readonly label: string };
  readonly local: boolean;
}

export type Prepared =
  | { readonly kind: "ready"; readonly item: Omit<StoredApproval, "id"> }
  | { readonly kind: "denied" | "invalid" | "unavailable"; readonly reason: string };

export interface ApprovalService {
  readonly getSummary: () => ApprovalsSummary;
  readonly get: (id: string) => DeferredApproval | null;
  /** Checks a command and fills in everything a person needs to decide. Stores nothing. */
  readonly prepare: (candidate: DeferCandidate) => Promise<Prepared>;
  readonly defer: (req: DeferApprovalRequest, spaces: ReadonlyArray<Space>) => Promise<ApprovalResult>;
  /** `reviewedAt` is the `updatedAt` of the stale item that the person looked at. */
  readonly approve: (id: string, allowStale: boolean, caller: ApprovalCaller, reviewedAt?: number) => Promise<ApprovalResult>;
  /** All or nothing: one id that is not bulk eligible, or not open, refuses the whole call. */
  readonly approveBatch: (ids: ReadonlyArray<string>, caller: ApprovalCaller) => Promise<ApprovalResult>;
  readonly dismiss: (id: string, caller?: ApprovalCaller) => ApprovalResult;
  /** Queues a message for the pane that asked, and remembers it across a restart. */
  readonly notify: (id: string, text: string) => void;
  /** Drops an entry that a newer one replaces. False, and nothing happens, when somebody has just approved it. */
  readonly discard: (id: string) => boolean;
  /** Called on every good Herdr read: sends waiting messages and refreshes the drift warnings. */
  readonly observe: (spaces: ReadonlyArray<Space>) => void;
  readonly close: () => Promise<void>;
}

const MAX_SHOWN_FINISHED = 10;
const MAX_SUMMARY_BYTES = 96 * 1024;
const DRIFT_REFRESH_MS = 60_000;
const NOT_RUNNABLE =
  "Desk kept no runnable copy: the command holds a secret, is too long, or its folder is unknown. Run it yourself, or let the Space ask again.";

function toPublic(item: StoredApproval): DeferredApproval {
  const { gitPrint: _g, stalePrint: _s, arming: _a, notice: _n, noticeSince: _t, ...rest } = item;
  return rest;
}

function realFolder(cwd: string): string | null {
  try {
    if (!path.isAbsolute(cwd)) return null;
    const real = fs.realpathSync(cwd);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** What changed in the folder, in words. Null when nothing did. */
function driftText(before: string, now: string): string | null {
  if (now === "error") return "Desk cannot read the git state of this folder.";
  if (before === now) return null;
  const [kindA, shaA, ...branchA] = before.split(":");
  const [kindB, shaB, ...branchB] = now.split(":");
  if (kindA === "none" && kindB === "none") return "Another folder took the place of this one since the command was queued.";
  if (kindA !== "repo" || kindB !== "repo") return "The git state of this folder changed since the command was queued.";
  const from = branchA.join(":");
  const to = branchB.join(":");
  if (from !== to) return `The folder is now on branch ${to}. It was on ${from} when the command was queued.`;
  return `Branch ${to} moved from ${shaA!.slice(0, 7)} to ${shaB!.slice(0, 7)} since the command was queued.`;
}

export function createApprovalService(opts: {
  readonly store: ApprovalStore;
  readonly runner: CommandRunner;
  readonly guard: CommandGuard;
  readonly notices: PaneNotices;
  readonly privacy: PrivacyPathPolicy;
  readonly productionOwners: ReadonlyArray<string>;
  readonly scratchDir?: string;
  readonly protectedRoots?: ReadonlyArray<string>;
  readonly homeDir?: string;
  readonly clock?: () => number;
  readonly onChanged: () => void;
  /** Without an actor, Desk did it by itself. */
  readonly audit: (summary: string, item: DeferredApproval, actor?: ApprovalActor) => void;
}): ApprovalService {
  const { store, runner, notices } = opts;
  const clock = opts.clock ?? Date.now;
  const homeDir = opts.homeDir ?? os.homedir();
  /** Approved items, from the tap until the command has ended. Taken without an await in between. */
  const claimed = new Set<string>();
  /** The last approved command per folder. Commands in one folder run one after the other. */
  const folderTail = new Map<string, Promise<void>>();
  let closing = false;
  let driftCheckedAt = 0;

  const save = (id: string, patch: Partial<Omit<StoredApproval, "id">>): DeferredApproval => {
    const saved = toPublic(store.update(id, { updatedAt: clock(), ...patch }));
    opts.onChanged();
    return saved;
  };

  const visible = (id: string): StoredApproval | null => {
    const item = store.get(id);
    return item && !item.arming ? item : null;
  };

  const refuse = (status: Refusal["status"], error: string, extra: Partial<Refusal> = {}): Refusal => ({
    ...extra,
    ok: false,
    status,
    error,
  });
  const notFound = () => refuse(404, "This approval is not in the queue any more.");
  const lockedOut = () => refuse(403, "Unlock private local access to act on this approval.", { locked: true });

  /** The guard script reads a whole command; a shortened one would only confuse it. */
  const checkForbidden = async (command: string, cwd: string, whole = true): Promise<GuardVerdict> => {
    const reason = hardDenyReason(command, { cwd, homeDir, protectedRoots: opts.protectedRoots });
    if (reason) return { kind: "denied", reason };
    return whole ? opts.guard(command, cwd) : { kind: "ok" };
  };

  const classify = async (command: string, cwd: string): Promise<CommandClass> =>
    classifyCommand(command, {
      cwd,
      homeDir,
      scratchDir: opts.scratchDir,
      productionOwners: opts.productionOwners,
      ...(/\bpush\b/.test(command) ? { pushRemotes: await readPushRemotes(cwd), branches: await readBranches(cwd) } : {}),
    });

  const isPrivatePath = (command: string, cwd: string): boolean =>
    isHookHintPrivate({ isPrivate: false, command, cwd } as PendingHookApprovalHint, opts.privacy, homeDir);

  const prepare = async (c: DeferCandidate): Promise<Prepared> => {
    const folder = realFolder(c.cwd);
    if (!folder && c.source === "planned") {
      return { kind: "invalid", reason: "'cwd' must be the full path of an existing folder." };
    }
    if (store.isFull()) return { kind: "unavailable", reason: QUEUE_FULL };
    const cwd = folder ?? c.cwd;
    const replayable = c.exact && folder !== null && c.command.length <= APPROVALS_MAX_COMMAND_CHARS;
    const verdict = await checkForbidden(c.command, cwd, replayable);
    if (verdict.kind === "denied") return { kind: "denied", reason: verdict.reason };
    if (verdict.kind === "unavailable") {
      return { kind: "unavailable", reason: "The safety guard did not answer, so the command was not queued." };
    }
    const cls = await classify(c.command, cwd);
    const git = folder ? await readGitState(folder) : ({ kind: "error" } as const);
    const now = clock();
    return {
      kind: "ready",
      item: {
        status: "pending",
        category: cls.category,
        bulkEligible: replayable && cls.bulkEligible && git.kind !== "error",
        source: c.source,
        ...describeCommand(c.command, { cwd, homeDir, category: cls.category }),
        reason: c.reason,
        command: c.command,
        cwd,
        gitHeadSha: git.kind === "repo" ? git.sha : null,
        gitBranch: git.kind === "repo" ? git.branch : null,
        gitPrint: gitPrint(git),
        stalePrint: null,
        driftWarning: null,
        replayable,
        queuedForRun: false,
        confirmTag: c.confirmTag,
        spaceId: c.space.id,
        spaceKey: c.space.key,
        spaceLabel: c.space.label,
        paneId: c.paneId,
        createdAt: now,
        updatedAt: now,
        finishedAt: null,
        exitCode: null,
        outputExcerpt: null,
        note: replayable ? null : NOT_RUNNABLE,
        local: c.local || isPrivatePath(c.command, cwd),
        arming: false,
        notice: null,
        noticeSince: 0,
      },
    };
  };

  const notify = (id: string, text: string): void => {
    const item = store.get(id);
    if (!item?.paneId) return;
    const since = clock();
    store.update(id, { notice: text, noticeSince: since });
    postNotice(item, item.paneId, text, since);
  };
  const postNotice = ({ id, spaceId, spaceKey, local }: StoredApproval, paneId: string, text: string, since: number): void =>
    notices.post({
      key: id,
      paneId,
      spaceId,
      spaceKey,
      local,
      text,
      since,
      onSettled: () => {
        // A newer message for the same item may be waiting by now.
        if (store.get(id)?.noticeSince !== since) return;
        try {
          store.update(id, { notice: null });
        } catch (err) {
          console.warn(`[desk-server] approvals: ${String(err)}`);
        }
      },
    });
  for (const a of store.list()) {
    if (a.notice && a.paneId) postNotice(a, a.paneId, a.notice, a.noticeSince);
  }

  const finish = (id: string, run: RunResult): void => {
    const ok = run.exitCode === 0 && run.stopped === null;
    const note =
      run.stopped === "timeout"
        ? "It ran too long and Desk stopped it. Part of it may have been done."
        : run.stopped === "server_stop"
        ? "Desk stopped while this was running. Part of it may have been done."
        : run.stopped === "spawn_error"
        ? "It could not be started."
        : null;
    const item = save(id, {
      status: ok ? "succeeded" : "failed",
      finishedAt: clock(),
      exitCode: run.exitCode,
      outputExcerpt: run.excerpt,
      note,
    });
    opts.audit(`${id} ${ok ? "succeeded" : "failed"}`, item);
    const outcome = ok
      ? "ran and succeeded"
      : `ran and failed (${note ? note.toLowerCase().replace(/\.$/, "") : `exit code ${run.exitCode ?? "unknown"}`})`;
    notify(id, `Deferred command ${id} was approved, ${outcome}: ${item.title}. Do not run it again.`);
  };

  interface Launch {
    readonly result: ApprovalResult;
    /** Settles when the command has ended, or at once when it never started. */
    readonly ended: Promise<void>;
  }

  /** Every check between a person's tap and the command. The git check is last, and nothing is awaited after it. */
  const launch = async (id: string, how: { force: boolean; bulk: boolean; caller: ApprovalCaller }): Promise<Launch> => {
    const stop = (result: Refusal, patch: Partial<Omit<StoredApproval, "id">> = {}): Launch => {
      const updatedAt = Math.max(clock(), (store.get(id)?.updatedAt ?? 0) + 1);
      const item = save(id, { queuedForRun: false, updatedAt, ...patch });
      // Access can be withdrawn while a check runs. Then the caller learns nothing about the item.
      return { result: how.caller.mayAct(id) ? { ...result, item } : lockedOut(), ended: Promise.resolve() };
    };
    /** Without the item: this caller may not see it any more. */
    const stopLockedOut = (): Launch => {
      if (store.get(id)?.queuedForRun) save(id, { queuedForRun: false });
      return { result: lockedOut(), ended: Promise.resolve() };
    };
    const item = store.get(id);
    if (!item) return { result: notFound(), ended: Promise.resolve() };
    if (!how.caller.mayAct(id)) return stopLockedOut();

    const verdict = await checkForbidden(item.command, item.cwd);
    if (verdict.kind === "denied") {
      const note = `The safety rules forbid this command: ${verdict.reason}`;
      return stop(refuse(403, note, { reason: "hard_denied" }), { status: "stale", replayable: false, bulkEligible: false, note });
    }
    if (verdict.kind === "unavailable") {
      const note = "The safety guard did not answer, so nothing was run. Try again.";
      return stop(refuse(503, note, { reason: "guard_unavailable" }), { note });
    }
    if (realFolder(item.cwd) !== item.cwd) {
      const note = "The folder is gone or was moved, so nothing was run.";
      return stop(refuse(409, note, { reason: "stale" }), { status: "stale", stalePrint: null, driftWarning: note, note });
    }
    if (how.bulk) {
      const cls = await classify(item.command, item.cwd);
      if (!cls.bulkEligible) {
        const note = "This now needs its own approval, so it was left out of the bulk approval.";
        return stop(refuse(400, note, { reason: "not_bulk_eligible" }), { ...cls, note });
      }
    }
    const print = gitPrint(await readGitState(item.cwd));
    // A state that cannot be read was not reviewed by anybody, so force does not help there.
    const asReviewed = print !== "error" && print === (how.force ? item.stalePrint : item.gitPrint);
    if (!asReviewed) {
      const drift = driftText(item.gitPrint, print) ?? "The folder changed again since you reviewed this.";
      return stop(refuse(409, `${drift} Nothing was run.`, { reason: "stale" }), {
        status: "stale",
        stalePrint: print,
        driftWarning: drift,
        note: "Nothing was run. Review it again before you approve it.",
      });
    }
    if (closing) return stop(refuse(503, "Desk is stopping. Nothing was run."));
    if (!how.caller.mayAct(id)) return stopLockedOut();
    // On disk as running before it starts. If this cannot be saved, it throws and nothing starts.
    const running = save(id, { status: "running", queuedForRun: false, note: null });
    try {
      opts.audit(`${id} approved${how.force ? " after review of a stale state" : ""}`, running, how.caller.actor);
    } catch (err) {
      console.warn(`[desk-server] approvals: ${id} was not run: ${String(err)}`);
      const note = "Desk could not record the approval, so nothing was run. Try again.";
      return stop(refuse(500, note), { status: item.status, note });
    }
    const ended = runner.run(item.command, item.cwd).then((run) => finish(id, run));
    return { result: { ok: true, status: 202, item: running }, ended };
  };

  /** Runs a claimed item now, or after the command that is already busy in its folder. */
  const enqueue = (id: string, cwd: string, how: Parameters<typeof launch>[1]): Promise<Launch> => {
    const started = (folderTail.get(cwd) ?? Promise.resolve())
      .then(() => launch(id, how))
      .catch((err): Launch => {
        console.warn(`[desk-server] approvals: ${id} was not run: ${String(err)}`);
        return {
          result: refuse(500, "Desk could not save the approval, so nothing was run."),
          ended: Promise.resolve(),
        };
      });
    const tail: Promise<void> = started
      .then((l) => l.ended)
      .catch((err) => console.warn(`[desk-server] approvals: the result of ${id} was not saved: ${String(err)}`))
      .then(() => {
        claimed.delete(id);
        if (folderTail.get(cwd) === tail) folderTail.delete(cwd);
      });
    folderTail.set(cwd, tail);
    return started.then(async (l) => {
      // Refused: the item is free again before anybody hears about it, so the next tap counts.
      if (!l.result.ok) await tail;
      return l;
    });
  };

  /** Why an item cannot be approved as it is now. Null when it can. */
  const conflict = (item: StoredApproval, allowStale: boolean, reviewedAt?: number): Refusal | null => {
    const no = (error: string, reason: string) => refuse(409, error, { reason, item: toPublic(item) });
    if (claimed.has(item.id) || item.status === "running") return no("It was already approved.", "already_running");
    if (isFinished(item)) return no("It is already done or dismissed.", "already_finished");
    if (!item.replayable) return no(item.note ?? NOT_RUNNABLE, "not_replayable");
    if (item.status === "stale" && !allowStale) {
      return no("The folder changed since this was queued. Review it, then use Force approve.", "stale");
    }
    // Every new stale state gets a later time, so this is the state that the person saw, and no other.
    if (item.status === "stale" && reviewedAt !== item.updatedAt) {
      return no("This changed after you looked at it. Look at it once more, then use Force approve.", "stale");
    }
    return null;
  };

  const refreshDrift = async (): Promise<void> => {
    const open = store.list().filter((a) => a.status === "pending" && !a.arming && a.replayable);
    for (const cwd of new Set(open.map((a) => a.cwd))) {
      const now = realFolder(cwd) === cwd ? gitPrint(await readGitState(cwd)) : null;
      for (const { id } of open.filter((a) => a.cwd === cwd)) {
        const item = store.get(id);
        if (closing || item?.status !== "pending" || claimed.has(id)) continue;
        const warning = now === null ? "The folder is gone or was moved." : driftText(item.gitPrint, now);
        if (warning !== item.driftWarning) save(id, { driftWarning: warning, updatedAt: item.updatedAt });
      }
    }
  };

  return {
    getSummary() {
      const all = store.list().filter((a) => !a.arming);
      const open = all.filter((a) => a.status === "pending" || a.status === "stale");
      const finished = all
        .filter((a) => a.status === "succeeded" || a.status === "failed")
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_SHOWN_FINISHED);
      const items: DeferredApproval[] = [];
      let bytes = 0;
      let truncated = false;
      for (const item of [...all.filter((a) => a.status === "running"), ...open, ...finished].map(toPublic)) {
        bytes += Buffer.byteLength(JSON.stringify(item));
        if (bytes > MAX_SUMMARY_BYTES) {
          truncated = true;
          break;
        }
        items.push(item);
      }
      return { version: 1, openCount: open.length, items, ...(truncated ? { truncated } : {}) };
    },

    get(id) {
      const item = visible(id);
      return item ? toPublic(item) : null;
    },

    prepare,
    notify,

    discard(id) {
      if (claimed.has(id)) return false;
      store.remove(id);
      return true;
    },

    async defer(req, spaces) {
      const command = req.command.trim();
      if (!command) return refuse(400, "'command' is required.");
      if (command.length > APPROVALS_MAX_COMMAND_CHARS) {
        return refuse(400, `The command is longer than ${APPROVALS_MAX_COMMAND_CHARS} characters. Put it in a script file.`);
      }
      if (redactShellCommandSecrets(command) !== command) {
        return refuse(400, "The command holds a secret or a control character, so it cannot be queued.");
      }
      const cwd = realFolder(req.cwd) ?? req.cwd;
      const paneId = req.paneId?.trim() || null;
      const space = paneId ? spaces.find((s) => s.panes.some((p) => p.paneId === paneId)) : undefined;
      const pane = space?.panes.find((p) => p.paneId === paneId);
      const prepared = await prepare({
        command,
        exact: true,
        cwd,
        reason: req.reason?.trim()
          ? `The Space says: ${redactShellCommandSecrets(req.reason).replace(/\s+/g, " ").trim().slice(0, 480)}`
          : "Queued ahead of time by a Space, because it needs approval.",
        source: "planned",
        confirmTag: null,
        paneId: pane ? paneId : null,
        space: { id: space?.workspaceId ?? "", key: space?.spaceKey ?? "", label: space?.label ?? "Desk" },
        // Without a known Space nobody can say it is safe to show on a locked remote device.
        local: !space || !pane || space.local || pane.local,
      });
      const same = store.findPending(command, cwd);
      if (same) return { ok: true, status: 200, item: toPublic(same) };
      if (prepared.kind === "denied") {
        return refuse(403, `This command can never be queued: ${prepared.reason}`, { reason: "hard_denied" });
      }
      if (prepared.kind !== "ready") return refuse(prepared.kind === "invalid" ? 400 : 503, prepared.reason);
      if (store.isFull()) return refuse(503, QUEUE_FULL);
      const item = toPublic(store.insert(prepared.item));
      opts.onChanged();
      opts.audit(`${item.id} queued ahead of time`, item);
      return { ok: true, status: 201, item };
    },

    async approve(id, allowStale, caller, reviewedAt) {
      const item = visible(id);
      if (!item) return notFound();
      if (!caller.mayAct(id)) return lockedOut();
      const no = conflict(item, allowStale, reviewedAt);
      if (no) return no;
      const how = { force: item.status === "stale", bulk: false, caller };
      if (!folderTail.has(item.cwd)) {
        claimed.add(id);
        return (await enqueue(id, item.cwd, how)).result;
      }
      const waiting = save(id, { queuedForRun: true });
      claimed.add(id);
      void enqueue(id, item.cwd, how);
      return { ok: true, status: 202, item: waiting };
    },

    async approveBatch(rawIds, caller) {
      const ids = [...new Set(rawIds)];
      const check = (): Refusal | null => {
        const items = ids.map(visible);
        const missing = ids.filter((_, i) => items[i] === null);
        if (missing.length > 0) return refuse(404, "Some approvals are not in the queue any more.", { rejected: missing });
        if (!ids.every((id) => caller.mayAct(id))) return lockedOut();
        const single = ids.filter((_, i) => !items[i]!.bulkEligible);
        if (single.length > 0) {
          return refuse(400, `These need their own approval: ${single.join(", ")}. Nothing was run.`, {
            reason: "not_bulk_eligible",
            rejected: single,
          });
        }
        const busy = ids.filter((_, i) => conflict(items[i]!, false) !== null);
        if (busy.length > 0) {
          return refuse(409, `These cannot be approved as they are now: ${busy.join(", ")}. Nothing was run.`, {
            reason: "not_open",
            rejected: busy,
          });
        }
        return null;
      };
      const before = check();
      if (before) return before;
      for (const id of ids) {
        const item = store.get(id);
        const cls = item ? await classify(item.command, item.cwd) : null;
        if (cls && !cls.bulkEligible && store.get(id)) save(id, { ...cls });
      }
      const after = check();
      if (after) return after;
      // No await from the last check to the last claim, so a double tap finds every item taken.
      const marked: string[] = [];
      try {
        for (const id of ids) {
          save(id, { queuedForRun: true });
          marked.push(id);
        }
      } catch (err) {
        // Not one of them starts, so none may look as if it waits for its turn.
        for (const id of marked) {
          try {
            save(id, { queuedForRun: false });
          } catch {
            // Still not possible to save. It can be approved all the same, and a restart clears the mark.
          }
        }
        throw err;
      }
      for (const id of ids) claimed.add(id);
      for (const id of ids) void enqueue(id, store.get(id)!.cwd, { force: false, bulk: true, caller });
      return { ok: true, status: 202, accepted: ids };
    },

    dismiss(id, caller) {
      const item = visible(id);
      if (!item) return notFound();
      if (caller && !caller.mayAct(id)) return lockedOut();
      if (claimed.has(id) || item.status === "running") {
        return refuse(409, "It was already approved.", { reason: "already_running", item: toPublic(item) });
      }
      if (item.status === "dismissed" || item.status === "succeeded") {
        return refuse(409, "It is already done or dismissed.", { reason: "already_finished", item: toPublic(item) });
      }
      const wasOpen = item.status !== "failed";
      const saved = save(id, { status: "dismissed", finishedAt: clock() });
      opts.audit(`${id} dismissed`, saved, caller?.actor);
      if (wasOpen) notify(id, `Deferred command ${id} was dismissed and will not run: ${item.title}. Do not retry it.`);
      return { ok: true, status: 200, item: saved };
    },

    observe(spaces) {
      notices.observe(spaces);
      if (clock() - driftCheckedAt < DRIFT_REFRESH_MS) return;
      driftCheckedAt = clock();
      void refreshDrift().catch((err) => console.warn(`[desk-server] approvals: ${String(err)}`));
    },

    async close() {
      closing = true;
      await runner.stopAll();
      await Promise.all([...folderTail.values()]);
    },
  };
}
