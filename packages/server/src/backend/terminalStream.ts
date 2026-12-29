import { spawn } from "node:child_process";
import type { TerminalSize } from "./terminalArbiter.js";

/** A full frame of the largest terminal is far below this. */
const MAX_FRAME_LINE_CHARS = 8 * 1024 * 1024;
/** Herdr leaves by itself after a release. This is for one that does not. */
const EXIT_GRACE_MS = 2_000;

export interface AttachOptions extends TerminalSize {
  /** One controller owns the size; any number may observe. */
  readonly role: "control" | "observe";
  /** Takes control from a program outside Desk. */
  readonly takeover?: boolean;
}

export interface AttachHandlers {
  /** The screen changed, or it is the first look at it. */
  readonly onFrame: () => void;
  /** Called once, also when the stream never came up. Not called after `close`. */
  readonly onEnd: (reason: string) => void;
}

export interface TerminalStream {
  readonly resize: (size: TerminalSize) => void;
  /** Resolves when the process is gone, so Herdr has let go of the terminal. */
  readonly close: () => Promise<void>;
}

/**
 * Herdr's own bridge to its terminal stream: `herdr terminal session control|observe` prints one JSON record per frame
 * and, for the controller, reads commands on stdin. The socket behind it speaks a private binary format.
 */
export function openTerminalStream(
  herdrBin: string,
  baseArgs: ReadonlyArray<string>,
  paneId: string,
  opts: AttachOptions,
  handlers: AttachHandlers
): TerminalStream {
  const args = [...baseArgs, "terminal", "session", opts.role, paneId, "--cols", String(opts.cols), "--rows", String(opts.rows)];
  if (opts.role === "control" && opts.takeover) args.push("--takeover");
  const child = spawn(herdrBin, args, { stdio: ["pipe", "pipe", "pipe"] });
  let ended = false;
  let pending = "";
  let stderr = "";
  let closedReason = "";
  let exitTimer: NodeJS.Timeout | undefined;
  let processGone!: () => void;
  const gone = new Promise<void>((resolve) => (processGone = resolve));

  const end = (reason: string) => {
    if (ended) return;
    ended = true;
    handlers.onEnd(reason);
  };
  const onLine = (line: string) => {
    let record: { type?: string; reason?: unknown };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      return;
    }
    if (record.type === "terminal.frame") handlers.onFrame();
    else if (record.type === "terminal.closed") closedReason = String(record.reason ?? "closed");
  };

  // First of all: when the system has no file handles left there are no pipes, and the next lines throw.
  child.on("error", (err) => {
    end(err.message);
    processGone();
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (ended) return;
      onLine(line);
    }
    if (pending.length > MAX_FRAME_LINE_CHARS) {
      pending = "";
      child.kill();
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-500);
  });
  // A write to a process that has just ended.
  child.stdin.on("error", () => {});
  child.on("close", () => {
    clearTimeout(exitTimer);
    processGone();
    end(closedReason || stderr.trim() || "stream ended");
  });

  const send = (command: object) => {
    if (!ended && child.stdin.writable) child.stdin.write(`${JSON.stringify(command)}\n`);
  };

  return {
    resize: (size) => {
      if (opts.role === "control") send({ type: "terminal.resize", cols: size.cols, rows: size.rows });
    },
    close() {
      if (ended) return gone;
      if (opts.role === "control") send({ type: "terminal.release" });
      ended = true;
      child.stdin.end();
      if (opts.role === "observe") child.kill();
      else exitTimer = setTimeout(() => child.kill(), EXIT_GRACE_MS).unref();
      return gone;
    },
  };
}
