export interface TerminalSize {
  readonly cols: number;
  readonly rows: number;
}

export interface ControlState {
  readonly controllerViewerId: string | null;
  /** Everybody else who watches, waiting viewers included. */
  readonly observers: ReadonlyArray<string>;
  /** The controller's size; null when nobody has control. */
  readonly cols: number | null;
  readonly rows: number | null;
  /** Goes up by one at every change of controller, also when nobody follows. */
  readonly generation: number;
}

export type ViewerRole = "controller" | "waiting" | "observer";

export interface TerminalArbiter {
  readonly join: (viewerId: string) => void;
  readonly leave: (viewerId: string) => void;
  /** Gives control at once when it is free or taken over; otherwise the viewer waits for its turn. */
  readonly request: (viewerId: string, size: TerminalSize, takeover: boolean) => ViewerRole;
  /** Gives up control, or the place in the queue. */
  readonly release: (viewerId: string) => void;
  /** A waiting viewer only changes the size it will bring. Returns false for a plain observer. */
  readonly resize: (viewerId: string, size: TerminalSize) => boolean;
  /** A program outside Desk has the terminal. Nobody is promoted, so Desk does not fight over it. */
  readonly loseToOutside: () => void;
  readonly roleOf: (viewerId: string) => ViewerRole;
  readonly state: () => ControlState;
}

interface Claim {
  readonly viewerId: string;
  readonly size: TerminalSize;
}

/**
 * Decides which one of the viewers of a terminal sets its size. Pure state: no timers, no Herdr. Only a viewer that
 * asked for control can ever get it, so a phone that just looks never resizes the terminal of the Mac.
 */
export function createTerminalArbiter(): TerminalArbiter {
  const viewers = new Set<string>();
  let controller: Claim | null = null;
  let waiting: Claim[] = [];
  let generation = 0;

  const setController = (next: Claim | null) => {
    if (next?.viewerId !== controller?.viewerId) generation += 1;
    controller = next;
  };
  const drop = (viewerId: string) => {
    waiting = waiting.filter((claim) => claim.viewerId !== viewerId);
    if (controller?.viewerId === viewerId) setController(waiting.shift() ?? null);
  };
  const roleOf = (viewerId: string): ViewerRole =>
    controller?.viewerId === viewerId
      ? "controller"
      : waiting.some((claim) => claim.viewerId === viewerId)
        ? "waiting"
        : "observer";

  return {
    join: (viewerId) => void viewers.add(viewerId),
    leave(viewerId) {
      viewers.delete(viewerId);
      drop(viewerId);
    },
    request(viewerId, size, takeover) {
      if (!viewers.has(viewerId)) return "observer";
      const claim = { viewerId, size };
      if (!controller || controller.viewerId === viewerId) {
        setController(claim);
      } else if (takeover) {
        // Who loses control this way is the first to get it back.
        waiting = [controller, ...waiting.filter((w) => w.viewerId !== viewerId)];
        setController(claim);
      } else if (roleOf(viewerId) === "waiting") {
        waiting = waiting.map((w) => (w.viewerId === viewerId ? claim : w));
      } else {
        waiting.push(claim);
      }
      return roleOf(viewerId);
    },
    release: drop,
    resize(viewerId, size) {
      if (controller?.viewerId === viewerId) controller = { viewerId, size };
      else if (roleOf(viewerId) === "waiting") waiting = waiting.map((w) => (w.viewerId === viewerId ? { viewerId, size } : w));
      else return false;
      return true;
    },
    loseToOutside() {
      waiting = [];
      setController(null);
    },
    roleOf,
    state: () => ({
      controllerViewerId: controller?.viewerId ?? null,
      observers: [...viewers].filter((viewerId) => viewerId !== controller?.viewerId),
      cols: controller?.size.cols ?? null,
      rows: controller?.size.rows ?? null,
      generation,
    }),
  };
}
