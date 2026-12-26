import type { AgentKind, SendPromptResponse } from "@desk-v2/schema";
import type { PendingHookApprovalHint } from "../adapters/hookApprovals.js";
import type { ApprovalService } from "./approvalService.js";
import { QUEUE_FULL, type ApprovalStore } from "./approvalStore.js";
import type { PaneNotices } from "./paneNotices.js";

/**
 * Nobody answered a command prompt for the configured time: cancel it, keep the command for later and
 * tell the Space to go on with other work. The only answer this ever gives is "cancel" (Esc), and only
 * to the exact prompt it has been watching. Whenever something is unclear, the prompt stays as it is.
 */

/** A guard prompt that is on a pane's screen right now, matched to its hint by the confirm tag. */
export interface VisibleHookPrompt {
  readonly hint: PendingHookApprovalHint;
  readonly fingerprint: string;
  readonly agent: AgentKind;
  readonly spaceId: string;
  readonly spaceKey: string;
  readonly spaceLabel: string;
  readonly local: boolean;
}

export type CancelPrompt = (prompt: VisibleHookPrompt, requestId: string) => Promise<SendPromptResponse>;

const SHELL_TOOLS = new Set(["Bash", "exec_command", "shell", "shell_command", "run_command"]);
/** A prompt may be missing from a few reads (a redraw, a slow screen read) and still be the same one. */
const MISSED_READS_MS = 30_000;
const RETRY_MS = 65_000;

interface Watched {
  seenAt: number;
  notBefore: number;
  busy: boolean;
}

export interface AutoDeferral {
  readonly observe: (prompts: ReadonlyArray<VisibleHookPrompt>) => void;
  /** Resolves when no prompt is being deferred any more. */
  readonly settled: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export function createAutoDeferral(opts: {
  readonly timeoutMs: number;
  readonly approvals: Pick<ApprovalService, "prepare" | "notify" | "discard">;
  readonly store: ApprovalStore;
  readonly notices: PaneNotices;
  readonly cancelPrompt: CancelPrompt;
  readonly audit: (summary: string, prompt: VisibleHookPrompt) => void;
  readonly onChanged: () => void;
  readonly clock?: () => number;
}): AutoDeferral {
  const { store, approvals, notices } = opts;
  const clock = opts.clock ?? Date.now;
  const watched = new Map<string, Watched>();
  const active = new Set<Promise<void>>();
  let closing = false;
  let attempt = 0;

  const minutes = Math.max(1, Math.round(opts.timeoutMs / 60_000));
  const waited = `nobody answered for ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const goOn = "Do not retry it. Continue with work that does not depend on it, and say so if nothing is left.";

  const alreadyKnown = ({ id, status }: { readonly id: string; readonly status: string }): string =>
    status === "pending"
      ? `This command already waits for approval as ${id}, so the prompt was cancelled. ${goOn}`
      : `A person already decided about this command as ${id}, so the prompt was cancelled. ${goOn}`;

  const tell = (prompt: VisibleHookPrompt, text: string) =>
    notices.post({
      key: prompt.hint.confirmTag,
      paneId: prompt.hint.paneId,
      spaceId: prompt.spaceId,
      spaceKey: prompt.spaceKey,
      local: prompt.local || prompt.hint.isPrivate,
      text,
      since: clock(),
      onSettled: () => {},
    });
  const cancel = (prompt: VisibleHookPrompt) =>
    opts.cancelPrompt(prompt, `defer-${prompt.hint.confirmTag}-${clock()}-${++attempt}`);

  const deferPrompt = async (prompt: VisibleHookPrompt): Promise<void> => {
    const { hint } = prompt;
    const prepared = await approvals.prepare({
      command: hint.exactCommand ?? hint.command,
      exact: hint.exactCommand !== null,
      cwd: hint.cwd,
      reason: hint.reason,
      source: "timeout",
      confirmTag: hint.confirmTag,
      paneId: hint.paneId,
      space: { id: prompt.spaceId, key: prompt.spaceKey, label: prompt.spaceLabel },
      local: prompt.local || hint.isPrivate,
    });
    if (closing) return;
    if (prepared.kind === "denied") {
      const res = await cancel(prompt);
      opts.audit(`Forbidden command ${res.delivered ? "cancelled" : "not cancelled"} after ${waited}; not queued`, prompt);
      if (res.delivered) {
        tell(prompt, `Your command was cancelled because ${waited}. It was not queued: ${prepared.reason} ${goOn}`);
      }
      return;
    }
    if (prepared.kind !== "ready") {
      opts.audit(`Prompt left open after ${waited}: ${prepared.reason}`, prompt);
      return;
    }

    // An earlier try could not be confirmed. A person may have approved or dismissed its entry since then,
    // while the prompt stayed on screen. Then the prompt goes, and the command is not queued again.
    const earlier = () => store.list().filter((a) => !a.arming && a.confirmTag === hint.confirmTag && a.paneId === hint.paneId);
    const known =
      earlier().find((a) => a.status !== "stale" || a.queuedForRun) ??
      (hint.exactCommand === null ? undefined : store.findPending(prepared.item.command, prepared.item.cwd));
    if (known) {
      const res = await cancel(prompt);
      if (res.delivered) tell(prompt, alreadyKnown(known));
      return;
    }

    if (store.isFull()) {
      opts.audit(`Prompt left open after ${waited}: ${QUEUE_FULL}`, prompt);
      return;
    }

    // Saved before the key is sent: a prompt is never cancelled without its command being kept.
    const { id, title, gitPrint } = store.insert({ ...prepared.item, arming: true });
    let res: SendPromptResponse;
    try {
      res = await cancel(prompt);
    } catch (err) {
      res = { delivered: false, paneId: hint.paneId, uncertain: true, error: String(err) };
    }
    // This entry replaces the one of an earlier try, so one prompt never leaves two. But when a person decided
    // about the earlier one during the cancel, that decision counts and this entry goes.
    const replaces = res.delivered || res.uncertain === true;
    const decided = replaces ? earlier().find((a) => a.status !== "stale" || !approvals.discard(a.id)) : undefined;
    if (decided) {
      store.remove(id);
      opts.audit(`Prompt not queued again: it was decided as ${decided.id}`, prompt);
      if (res.delivered) tell(prompt, alreadyKnown(decided));
    } else if (res.delivered && hint.exactCommand !== null && store.findPending(prepared.item.command, prepared.item.cwd)) {
      // Another Space asked for the same command and got its entry in during the cancel. One entry is enough.
      const same = store.findPending(prepared.item.command, prepared.item.cwd)!;
      store.remove(id);
      opts.audit(`Prompt not queued again: its command already waits as ${same.id}`, prompt);
      tell(prompt, alreadyKnown(same));
    } else if (res.delivered) {
      store.update(id, { arming: false, updatedAt: clock() });
      opts.audit(`${id} deferred after ${waited}`, prompt);
      approvals.notify(id, `Your command was deferred as ${id} because ${waited}: ${title}. It did not run. ${goOn} You get a note here when it is approved or dismissed.`);
    } else if (res.uncertain) {
      store.update(id, {
        arming: false,
        status: "stale",
        bulkEligible: false,
        stalePrint: gitPrint,
        updatedAt: clock(),
        note: "Desk could not confirm that the prompt was cancelled. Check in Terminal that the command did not run already.",
      });
      opts.audit(`${id} kept for review: the cancel could not be confirmed`, prompt);
    } else {
      // Somebody answered first, or the prompt changed. Then the command is not ours to keep.
      store.remove(id);
      opts.audit(`Prompt not deferred: ${res.error ?? "it changed"}`, prompt);
    }
    opts.onChanged();
  };

  const settled = async (): Promise<void> => {
    await Promise.all([...active]);
  };

  return {
    settled,
    observe(prompts) {
      if (closing) return;
      const now = clock();
      for (const [key, w] of watched) {
        if (!w.busy && now - w.seenAt > MISSED_READS_MS) watched.delete(key);
      }
      for (const prompt of prompts) {
        const { hint } = prompt;
        if (!SHELL_TOOLS.has(hint.toolName) || !hint.command || !prompt.fingerprint) continue;
        const key = `${hint.paneId}|${hint.confirmTag}`;
        const w = watched.get(key) ?? { seenAt: now, notBefore: now + opts.timeoutMs, busy: false };
        w.seenAt = now;
        watched.set(key, w);
        if (w.busy || now < w.notBefore) continue;
        w.busy = true;
        const job = deferPrompt(prompt)
          .catch((err) => console.warn(`[desk-server] auto-deferral of a prompt in ${hint.paneId} failed: ${String(err)}`))
          .then(() => {
            w.busy = false;
            w.notBefore = clock() + RETRY_MS;
            active.delete(job);
          });
        active.add(job);
      }
    },
    async close() {
      closing = true;
      await settled();
    },
  };
}
