import type { Space } from "@desk-v2/schema";

/**
 * One-line messages to the pane that asked for a command: "it was deferred", "it ran". A pane is often
 * busy or shows another prompt at that moment, so a message waits and is tried again on every refresh.
 */

export interface PaneNotice {
  readonly key: string;
  readonly paneId: string;
  /** The Space the pane belonged to. These ids can be used again, so pane, id and key must all still match. */
  readonly spaceId: string;
  readonly spaceKey: string;
  /** The text is about a private Space or command, and the audit log must say so. */
  readonly local: boolean;
  readonly text: string;
  readonly since: number;
  /** Called once the message was sent, or can no longer be. */
  readonly onSettled: () => void;
}

export interface PaneNotices {
  /** Replaces an unsent message with the same key. */
  readonly post: (notice: PaneNotice) => void;
  readonly observe: (spaces: ReadonlyArray<Space>) => void;
}

const GIVE_UP_MS = 30 * 60 * 1000;
const RETRY_MS = 15_000;

export function createPaneNotices(opts: {
  /** Resolves true when the message was, or may have been, delivered. */
  readonly send: (notice: PaneNotice, requestId: string) => Promise<boolean>;
  readonly clock: () => number;
}): PaneNotices {
  const waiting = new Map<string, PaneNotice>();
  const sending = new Set<string>();
  const retryAt = new Map<string, number>();

  const settle = (notice: PaneNotice) => {
    if (waiting.get(notice.key) === notice) waiting.delete(notice.key);
    notice.onSettled();
  };

  return {
    post(notice) {
      waiting.set(notice.key, notice);
    },
    observe(spaces) {
      for (const notice of [...waiting.values()]) {
        if (sending.has(notice.paneId) || opts.clock() < (retryAt.get(notice.paneId) ?? 0)) continue;
        retryAt.delete(notice.paneId);
        if (opts.clock() - notice.since > GIVE_UP_MS) {
          settle(notice);
          continue;
        }
        const space = spaces.find((s) => s.workspaceId === notice.spaceId && s.spaceKey === notice.spaceKey);
        const pane = space?.panes.find((p) => p.paneId === notice.paneId);
        // A blocked pane would take the text as the answer to its prompt.
        if (!pane || pane.status === "blocked" || pane.status === "waiting" || pane.status === "stopped") continue;
        sending.add(notice.paneId);
        void opts
          .send(notice, `approval-${notice.key}-${notice.since}`)
          .catch(() => false)
          .then((sent) => {
            sending.delete(notice.paneId);
            if (sent) settle(notice);
            else retryAt.set(notice.paneId, opts.clock() + RETRY_MS);
          });
      }
    },
  };
}
