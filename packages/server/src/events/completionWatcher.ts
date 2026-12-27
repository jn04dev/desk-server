import crypto from "node:crypto";
import type { AgentCompletionEvent, DeskSnapshot, Pane, Space } from "@desk-v2/schema";
import { isRetiredPane } from "../adapters/herdrPanes.js";
import { isLocalRecord } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import { sharableText } from "../voice/voiceContext.js";
import { isVoiceFeedId } from "../voice/voiceFeedLog.js";

/** Agents show idle for a moment between steps, and their last reply reaches the feed a little later. */
const SETTLE_MS = 2_000;
const MAX_SNIPPET_BYTES = 280;
/** Transcript times and the time Desk first sees `working` differ a little. */
const REPLY_SLACK_MS = 5_000;

interface WorkingPane {
  readonly since: number;
  idleSince: number | null;
}

export interface CompletionWatcherApi {
  /** Give it every published snapshot, unredacted, from either listener. */
  readonly observe: (snap: DeskSnapshot) => void;
  /** Calls `listener` for each completion from now on. Returns the function that stops it. */
  readonly subscribe: (listener: (ev: AgentCompletionEvent) => void) => () => void;
}

function replySnippet(space: Space, pane: Pane, since: number): string | null {
  for (let i = space.feed.length - 1; i >= 0; i--) {
    const item = space.feed[i]!;
    if (item.role !== "assistant" || isLocalRecord(item) || isVoiceFeedId(item.id)) continue;
    if (item.paneId === null ? pane.paneId !== space.primaryPaneId : item.paneId !== pane.paneId) continue;
    if (Date.parse(item.at) < since - REPLY_SLACK_MS) return null;
    return sharableText(item.text, MAX_SNIPPET_BYTES) || null;
  }
  return null;
}

/**
 * Tells its listeners when an agent stops working, however long that took. Private Spaces and panes are left
 * out here, before anything is emitted, so no listener has to filter them: a pane that was private at any
 * moment of its turn is not reported.
 */
export function createCompletionWatcher(clock: () => number = Date.now): CompletionWatcherApi {
  const working = new Map<string, WorkingPane>();
  const listeners = new Set<(ev: AgentCompletionEvent) => void>();

  const finish = (space: Space, pane: Pane, turn: WorkingPane) => {
    const finishedMs = turn.idleSince ?? clock();
    const ev: AgentCompletionEvent = {
      type: "agent_completion",
      id: `done-${finishedMs}-${crypto.randomBytes(4).toString("hex")}`,
      spaceKey: space.spaceKey,
      label: space.label,
      paneId: pane.paneId,
      agent: pane.agent,
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: Math.max(0, finishedMs - turn.since),
      snippet: replySnippet(space, pane, turn.since),
    };
    for (const listener of [...listeners]) {
      try {
        listener(ev);
      } catch {
        // one broken listener must not keep the event from the others
      }
    }
  };

  return {
    observe(snap) {
      if (!snap.herdrOnline) return; // the Spaces are held from an older read, or missing
      const now = clock();
      const live = new Set<string>();
      for (const space of snap.spaces) {
        if (isSpacePrivateForRemote(space)) continue;
        for (const pane of space.panes) {
          if (pane.agent === "shell" || pane.agent === "unknown" || isRetiredPane(pane) || pane.status === "stopped") continue;
          live.add(pane.paneId);
          const turn = working.get(pane.paneId);
          if (pane.status === "working") {
            if (turn) turn.idleSince = null;
            else working.set(pane.paneId, { since: now, idleSince: null });
          } else if (pane.status !== "idle") {
            if (turn) turn.idleSince = null; // waiting for the owner: the turn is not over
          } else if (turn) {
            turn.idleSince ??= now;
            if (now - turn.idleSince < SETTLE_MS) continue;
            working.delete(pane.paneId);
            finish(space, pane, turn);
          }
        }
      }
      for (const paneId of working.keys()) {
        if (!live.has(paneId)) working.delete(paneId);
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
