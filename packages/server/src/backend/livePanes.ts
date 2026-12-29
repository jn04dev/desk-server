import type { SessionBackend } from "./sessionBackend.js";
import { createTerminalArbiter, type ControlState, type TerminalSize, type ViewerRole } from "./terminalArbiter.js";
import type { TerminalStream } from "./terminalStream.js";

/** An observer sees this much of the terminal, whatever its real size. Beyond it the caller's slow safety read notices. */
const OBSERVE_SIZE: TerminalSize = { cols: 300, rows: 100 };
/** A window that is being dragged sends many sizes; only the last one in this time reaches the terminal. */
const RESIZE_SETTLE_MS = 50;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** A stream that lived this long was a real one, so the next failure starts the delays over. */
const STABLE_STREAM_MS = 10_000;
/** Herdr may need a moment to notice that Desk's own previous controller left. */
const OWN_RELEASE_MS = 3_000;

export type ControlLossReason = "taken_over" | "held_elsewhere";

export interface PaneViewerEvents {
  /** Look at the pane now. */
  readonly onChange: () => void;
  /** The viewer's role, or the size or the stream behind it, may have changed. */
  readonly onControl: (reason?: ControlLossReason) => void;
}

export interface PaneViewer {
  /** The socket to read the pane from while its stream is up. Null means: poll. */
  readonly liveSocket: () => string | null;
  readonly requestControl: (size: TerminalSize, takeover: boolean) => ViewerRole;
  /** False when the viewer has no say in the size. */
  readonly resize: (size: TerminalSize) => boolean;
  readonly releaseControl: () => void;
  readonly role: () => ViewerRole;
  readonly control: () => ControlState;
  readonly leave: () => void;
}

export interface LivePanes {
  readonly join: (paneId: string, events: PaneViewerEvents) => PaneViewer;
  /** Tries every stream that is down again at once, for example after the Mac woke up. */
  readonly retryNow: () => void;
  readonly openPanes: () => ReadonlyArray<string>;
}

type LivePane = ReturnType<typeof createLivePane>;

/**
 * One stream per pane, shared by all its viewers on both listeners. The stream only says that the screen changed. What
 * a viewer gets is still read as text, so credentials are removed and private Spaces stay private as with polling.
 *
 * Desk therefore has at most one controller per terminal at Herdr, and handing control from one viewer to the next is
 * only a new size on the same stream.
 */
export function createLivePanes(backend: Pick<SessionBackend, "streamSupport" | "attach">): LivePanes {
  const panes = new Map<string, LivePane>();
  let ids = 0;
  return {
    join(paneId, events) {
      let pane = panes.get(paneId);
      if (!pane) {
        const created = createLivePane(backend, paneId, () => {
          if (panes.get(paneId) === created) panes.delete(paneId);
        });
        panes.set(paneId, created);
        pane = created;
      }
      ids += 1;
      return pane.join(`viewer-${ids}`, events);
    },
    retryNow() {
      for (const pane of panes.values()) pane.retryNow();
    },
    openPanes: () => [...panes.keys()],
  };
}

function createLivePane(
  backend: Pick<SessionBackend, "streamSupport" | "attach">,
  paneId: string,
  onEmpty: () => void
) {
  const arbiter = createTerminalArbiter();
  const viewers = new Map<string, PaneViewerEvents>();
  type Role = "control" | "observe";
  interface Current {
    readonly role: Role;
    readonly stream: TerminalStream;
    readonly openedAt: number;
    /** Set by the first frame. */
    socketPath: string | null;
    size: TerminalSize;
  }
  let current: Current | null = null;
  let opening = false;
  let failures = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let resizeTimer: NodeJS.Timeout | undefined;
  /** Who would take the terminal from another program, for the control stream that is still to be opened. */
  const takeovers = new Set<string>();
  let ownControlEndedAt = -Infinity;

  const tellControl = (reason?: ControlLossReason) => {
    for (const viewer of [...viewers.values()]) viewer.onControl(reason);
  };
  const tellChange = () => {
    for (const viewer of [...viewers.values()]) viewer.onChange();
  };
  const wantedRole = (): Role | null =>
    viewers.size === 0 ? null : arbiter.state().controllerViewerId ? "control" : "observe";
  const controlSize = (): TerminalSize | null => {
    const { cols, rows } = arbiter.state();
    return cols !== null && rows !== null ? { cols, rows } : null;
  };

  const applySize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = undefined;
    const size = controlSize();
    if (current?.role !== "control" || !size) return;
    if (size.cols === current.size.cols && size.rows === current.size.rows) return;
    current.size = size;
    current.stream.resize(size);
  };

  const closeCurrent = async () => {
    const closing = current;
    current = null;
    if (!closing) return;
    await closing.stream.close();
    if (closing.role === "control") ownControlEndedAt = Date.now();
  };

  const retryLater = () => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    if (viewers.size === 0) return;
    const delayMs = Math.min(RETRY_MIN_MS * 2 ** failures, RETRY_MAX_MS);
    failures += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void settle();
    }, delayMs).unref();
  };

  const onEnd = (ended: Current, reason: string) => {
    if (current !== ended) return;
    current = null;
    const now = Date.now();
    if (now - ended.openedAt > STABLE_STREAM_MS) failures = 0;
    if (ended.role === "control") {
      const takenOver = reason.includes("taken over");
      const heldElsewhere = reason.includes("already has an attached client") && now - ownControlEndedAt > OWN_RELEASE_MS;
      if (takenOver || heldElsewhere) {
        arbiter.loseToOutside();
        tellControl(takenOver ? "taken_over" : "held_elsewhere");
        void settle();
        return;
      }
    }
    // The viewers poll until the next stream is up.
    tellControl();
    retryLater();
  };

  /** Opens, closes or swaps the stream until it fits what the viewers want. Only one runs at a time. */
  const settle = async (): Promise<void> => {
    if (opening) return;
    opening = true;
    try {
      while (current?.role !== (wantedRole() ?? undefined)) {
        if (current) {
          await closeCurrent();
          continue;
        }
        if (retryTimer) return;
        const support = await backend.streamSupport().catch(() => ({ ok: false, reason: "no status" }) as const);
        // Asking took a moment. The viewers may want something else now, or may all be gone.
        const role = wantedRole();
        if (!role) return;
        if (!support.ok) return retryLater();
        try {
          open(role, support.socketPath);
        } catch {
          // The process could not be started at all.
          return retryLater();
        }
      }
      applySize();
    } finally {
      opening = false;
      // Not before the last stream is closed: whoever opens this pane next must not meet Desk's own old controller.
      if (viewers.size === 0 && !current) onEmpty();
    }
  };

  const open = (role: Role, socketPath: string) => {
    const size = role === "control" ? controlSize() ?? OBSERVE_SIZE : OBSERVE_SIZE;
    const takeover = role === "control" && takeovers.has(arbiter.state().controllerViewerId ?? "");
    takeovers.clear();
    let opened: Current | null = null;
    let endedEarly: string | null = null;
    const stream = backend.attach(paneId, { role, ...size, takeover }, {
      onFrame: () => {
        if (!opened || current !== opened) return;
        const first = opened.socketPath === null;
        opened.socketPath = socketPath;
        if (first) tellControl();
        tellChange();
      },
      onEnd: (reason) => {
        if (opened) onEnd(opened, reason);
        else endedEarly = reason;
      },
    });
    opened = { role, stream, openedAt: Date.now(), socketPath: null, size };
    current = opened;
    if (endedEarly !== null) onEnd(opened, endedEarly);
  };

  /** After anything that may have changed who has control, or its size. */
  const controlChanged = (before: ControlState) => {
    const after = arbiter.state();
    if (after.generation !== before.generation || after.cols !== before.cols || after.rows !== before.rows) {
      tellControl();
      applySize();
    }
    void settle();
  };

  return {
    join(viewerId: string, events: PaneViewerEvents): PaneViewer {
      viewers.set(viewerId, events);
      arbiter.join(viewerId);
      void settle();
      let left = false;
      return {
        liveSocket: () => current?.socketPath ?? null,
        requestControl(size, takeover) {
          if (left) return "observer";
          const before = arbiter.state();
          // A control stream that Desk has already is simply handed on.
          if (takeover && current?.role !== "control") takeovers.add(viewerId);
          else takeovers.delete(viewerId);
          const role = arbiter.request(viewerId, size, takeover);
          controlChanged(before);
          return role;
        },
        resize(size) {
          if (left || !arbiter.resize(viewerId, size)) return false;
          if (arbiter.roleOf(viewerId) === "controller") {
            resizeTimer ??= setTimeout(() => {
              applySize();
              tellControl();
            }, RESIZE_SETTLE_MS).unref();
          }
          return true;
        },
        releaseControl() {
          const before = arbiter.state();
          takeovers.delete(viewerId);
          arbiter.release(viewerId);
          controlChanged(before);
        },
        role: () => arbiter.roleOf(viewerId),
        control: arbiter.state,
        leave() {
          if (left) return;
          left = true;
          const before = arbiter.state();
          viewers.delete(viewerId);
          takeovers.delete(viewerId);
          arbiter.leave(viewerId);
          if (viewers.size === 0) {
            clearTimeout(retryTimer);
            clearTimeout(resizeTimer);
            retryTimer = undefined;
            resizeTimer = undefined;
          }
          controlChanged(before);
        },
      };
    },
    retryNow() {
      failures = 0;
      if (!retryTimer) return;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      void settle();
    },
  };
}
