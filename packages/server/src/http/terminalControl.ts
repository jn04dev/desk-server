import { Schema } from "effect";
import { TerminalControlMessage, type TerminalControlStateMessage } from "@desk-v2/schema";
import type { PaneViewer } from "../backend/livePanes.js";

const CONTROL_TYPES: ReadonlySet<unknown> = new Set(["control", "resize", "release_control"]);

export const isTerminalControlType = (type: unknown): boolean => CONTROL_TYPES.has(type);

export interface TerminalControl {
  /** Handles one message about the size. `refusal` is why this client may not set it now, or null. */
  readonly handle: (msg: unknown, refusal: string | null) => void;
  /** Tells the client where it stands, if it ever asked for control. */
  readonly tell: (reason?: TerminalControlStateMessage["reason"]) => void;
}

/** The size messages of one terminal client. Apps from before these messages exist never get one. */
export function createTerminalControl(opts: {
  readonly paneId: string;
  readonly viewer: PaneViewer;
  readonly send: (message: TerminalControlStateMessage) => void;
}): TerminalControl {
  const { paneId, viewer, send } = opts;
  let asked = false;

  const tell: TerminalControl["tell"] = (reason) => {
    if (!asked) return;
    const { generation, cols, rows } = viewer.control();
    send({
      type: "control_state",
      paneId,
      role: viewer.role(),
      generation,
      cols,
      rows,
      streaming: viewer.liveSocket() !== null,
      ...(reason ? { reason } : {}),
    });
  };

  return {
    tell,
    handle(raw, refusal) {
      asked = true;
      const decoded = Schema.decodeUnknownEither(TerminalControlMessage)(raw);
      if (decoded._tag === "Left") return tell("invalid");
      const msg = decoded.right;
      if (msg.type === "release_control") {
        viewer.releaseControl();
        return tell();
      }
      if (refusal !== null) {
        viewer.releaseControl();
        return tell("not_allowed");
      }
      const size = { cols: msg.cols, rows: msg.rows };
      if (msg.type === "control") {
        viewer.requestControl(size, msg.takeover === true);
        return tell();
      }
      tell(viewer.resize(size) ? undefined : "not_controller");
    },
  };
}
