import type net from "node:net";
import type { AgentCli, BackendMode, PaneStatus, TerminalFormat, TerminalSource } from "@desk-v2/schema";
import type { HerdrReply } from "./herdrSocket.js";
import type { AttachHandlers, AttachOptions, TerminalStream } from "./terminalStream.js";

export interface RawSessionSnapshot {
  readonly workspaces: Array<Record<string, unknown>>;
  readonly tabs?: Array<Record<string, unknown>>;
  readonly panes: Array<Record<string, unknown>>;
  readonly agents?: Array<Record<string, unknown>>;
}

export interface AgentState {
  readonly status: PaneStatus | null;
  /** Goes up with every change of state, so two reads can tell whether anything happened between them. */
  readonly stateSeq: string | null;
}

export interface PaneReadOptions {
  readonly source: TerminalSource;
  readonly format: TerminalFormat;
  readonly lines?: number;
  readonly timeoutMs: number;
  readonly maxBuffer?: number;
}

export interface NewPane {
  readonly tabId: string | null;
  readonly paneId: string | null;
}

/** Whether terminals can be streamed. When they cannot, the reason is for the log and the caller polls instead. */
export type StreamSupport =
  | { readonly ok: true; readonly socketPath: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Everything Desk asks of the program that owns the terminals and the agents in them. The rest of the server goes
 * through this and never runs `herdr` itself, so where that program lives, and who started it, is decided in one place.
 *
 * Failures reject with the original error: callers read its `stderr`, `killed` and `code`. Which Spaces are private,
 * and what a remote caller may do, is decided above this interface.
 */
export interface SessionBackend {
  readonly mode: BackendMode;

  readonly readSnapshot: () => Promise<RawSessionSnapshot>;
  /** Path of the live socket, or "" when the backend is not running. */
  readonly findSocket: () => Promise<string>;
  readonly openRequest: (
    socketPath: string,
    method: string,
    params: unknown,
    onReply: (reply: HerdrReply) => void,
    onClose: () => void
  ) => net.Socket;

  readonly listAgents: () => Promise<ReadonlyArray<Record<string, unknown>>>;
  readonly getAgent: (paneId: string, timeoutMs?: number) => Promise<AgentState>;
  readonly waitForAgent: (
    paneId: string,
    until: ReadonlyArray<string>,
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<void>;
  /** Starts an agent in a pane that shows a bare shell. Resolves once it takes input. */
  readonly startAgent: (input: {
    readonly paneId: string;
    readonly name: string;
    readonly kind: AgentCli;
    readonly args: ReadonlyArray<string>;
    readonly timeoutMs: number;
  }) => Promise<void>;
  readonly promptAgent: (paneId: string, text: string) => Promise<void>;

  readonly readRecentOutput: (paneId: string, lines: number) => Promise<string>;
  readonly readPane: (paneId: string, opts: PaneReadOptions) => Promise<string>;
  /** Asks the live backend each time, so an older or a restarted one is noticed. */
  readonly streamSupport: () => Promise<StreamSupport>;
  /** Streams a pane. Only a viewer that `terminalArbiter` gave control may attach with the role "control". */
  readonly attach: (paneId: string, opts: AttachOptions, handlers: AttachHandlers) => TerminalStream;
  /** `readPane` over the socket that `streamSupport` named, without starting a process. */
  readonly readPaneOverSocket: (socketPath: string, paneId: string, opts: PaneReadOptions) => Promise<string>;
  readonly sendText: (paneId: string, text: string) => Promise<void>;
  readonly sendKeys: (paneId: string, keys: ReadonlyArray<string>, timeoutMs?: number) => Promise<void>;
  /** Types a command into a pane's shell and runs it. */
  readonly runInPane: (paneId: string, command: string) => Promise<void>;
  /** The processes in a pane, as JSON text. */
  readonly readProcessInfo: (paneId: string) => Promise<string>;
  readonly setPaneRole: (paneId: string, role: "coordinator" | "retired") => Promise<void>;
  readonly closePane: (paneId: string) => Promise<void>;

  readonly createSpace: (input: { readonly label: string; readonly cwd: string }) => Promise<NewPane & { readonly workspaceId: string }>;
  readonly renameSpace: (workspaceId: string, label: string) => Promise<string>;
  /** Puts these Spaces first, in this order. */
  readonly orderSpaces: (workspaceIds: ReadonlyArray<string>) => Promise<string>;
  readonly closeSpace: (workspaceId: string, timeoutMs?: number) => Promise<string>;
  readonly createTab: (input: { readonly workspaceId: string; readonly label: string; readonly cwd: string }) => Promise<NewPane>;
  readonly renameTab: (tabId: string, label: string) => Promise<void>;
  readonly closeTab: (tabId: string) => Promise<void>;

  readonly notify: (title: string, body: string) => Promise<void>;
}
