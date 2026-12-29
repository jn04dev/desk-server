import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BackendMode } from "@desk-v2/schema";
import { parseAgentGetInfo, parseAgentListEntries } from "../adapters/herdrAgentInfo.js";
import { herdrCall, herdrRequest } from "./herdrSocket.js";
import type { NewPane, RawSessionSnapshot, SessionBackend } from "./sessionBackend.js";
import { openTerminalStream } from "./terminalStream.js";

const execFileAsync = promisify(execFile);

const WORKSPACE_ID_RE = /^w(?=.*\d)[A-Za-z0-9]{1,20}$/;
/** Marks what Desk itself wrote about a pane, beside what other tools wrote. */
const METADATA_SOURCE = "desk-server";

export type BackendExec = (
  file: string,
  args: ReadonlyArray<string>,
  options: { timeout?: number; maxBuffer?: number; signal?: AbortSignal }
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

const defaultExec: BackendExec = (file, args, options) => execFileAsync(file, [...args], options);

type Ids = { workspace_id?: string; tab_id?: string; pane_id?: string; id?: string };
type CreateReply = Ids & { result?: Ids & { workspace?: Ids; tab?: Ids; root_pane?: Ids } };

function parseReply(stdout: string): CreateReply | null {
  try {
    return JSON.parse(stdout) as CreateReply;
  } catch {
    return null;
  }
}

const newPaneOf = (reply: CreateReply | null): NewPane => ({
  tabId: reply?.result?.tab?.tab_id ?? null,
  paneId: reply?.result?.root_pane?.pane_id ?? null,
});

/** Herdr 0.9.x nests the id under `result.workspace`; the flat shapes are older replies. */
function workspaceIdOf(reply: CreateReply | null, stdout: string): string {
  if (!reply) return /\b(w[A-Za-z0-9]*\d[A-Za-z0-9]*)\b/.exec(stdout)?.[1] ?? "";
  const { result } = reply;
  return (
    result?.workspace?.workspace_id ??
    result?.workspace?.id ??
    result?.workspace_id ??
    result?.id ??
    reply.workspace_id ??
    reply.id ??
    ""
  );
}

export interface HerdrServerStatus {
  /** "" when Herdr is not running, or when another session than the wanted one answered. */
  readonly socket: string;
  readonly version: string | null;
  /** The command and the server speak the same private protocol, which the terminal stream needs. */
  readonly compatible: boolean;
}

/** Throws when the text is not a status. */
export function parseServerStatus(stdout: string, session?: string): HerdrServerStatus {
  const raw = JSON.parse(stdout) as Partial<Record<"running" | "socket" | "session" | "version" | "compatible", unknown>>;
  const wanted = session === undefined || raw.session === session;
  return {
    socket: raw.running === true && typeof raw.socket === "string" && wanted ? raw.socket : "",
    version: typeof raw.version === "string" ? raw.version : null,
    compatible: raw.compatible === true,
  };
}

/** `SessionBackend` over the `herdr` command, and over its socket for what the command cannot do. */
export function createHerdrBackend(
  opts: {
    /** A function is asked before each command: an embedded Herdr may need an older command than the bundled one. */
    readonly herdrBin?: string | (() => string);
    readonly mode?: BackendMode;
    /** Only this named session is used. Herdr ranks the option above every inherited variable. */
    readonly session?: string;
    readonly exec?: BackendExec;
  } = {}
): SessionBackend {
  const { herdrBin = "herdr", session } = opts;
  const bin = () => (typeof herdrBin === "function" ? herdrBin() : herdrBin);
  const sessionArgs = session ? ["--session", session] : [];
  const exec = opts.exec ?? defaultExec;
  const run = async (args: ReadonlyArray<string>, options: Parameters<BackendExec>[2]): Promise<string> =>
    (await exec(bin(), [...sessionArgs, ...args], options)).stdout;

  const readStatus = async (): Promise<HerdrServerStatus> =>
    parseServerStatus(await run(["status", "server", "--json"], { timeout: 3000 }), session);
  const findSocket = () => readStatus().then((status) => status.socket, () => "");

  return {
    mode: opts.mode ?? "external",

    async readSnapshot() {
      const stdout = await run(["api", "snapshot"], { timeout: 8000, maxBuffer: 4 * 1024 * 1024 });
      const snap = (JSON.parse(stdout) as { result?: { snapshot?: Partial<RawSessionSnapshot> } })?.result?.snapshot;
      if (!snap || !Array.isArray(snap.workspaces) || !Array.isArray(snap.panes)) {
        throw new Error("herdr api snapshot returned unexpected shape");
      }
      return snap as RawSessionSnapshot;
    },
    findSocket,
    openRequest: herdrRequest,

    listAgents: async () => parseAgentListEntries(await run(["agent", "list"], { timeout: 3000 })),
    getAgent: async (paneId, timeoutMs = 3000) =>
      parseAgentGetInfo(await run(["agent", "get", paneId], { timeout: timeoutMs })),
    async waitForAgent(paneId, until, timeoutMs, signal) {
      const states = until.flatMap((state) => ["--until", state]);
      await run(["agent", "wait", paneId, ...states, "--timeout", String(timeoutMs)], { timeout: timeoutMs + 3000, signal });
    },
    async startAgent({ paneId, name, kind, args, timeoutMs }) {
      const start = ["agent", "start", name, "--kind", kind, "--pane", paneId, "--timeout", String(timeoutMs)];
      await run(args.length > 0 ? [...start, "--", ...args] : start, { timeout: timeoutMs + 5000 });
    },
    async promptAgent(paneId, text) {
      await run(["agent", "prompt", paneId, text], { timeout: 10000 });
    },

    readRecentOutput: (paneId, lines) =>
      run(["agent", "read", paneId, "--source", "recent", "--lines", String(lines), "--format", "text"], {
        timeout: 6000,
        maxBuffer: 1024 * 1024,
      }),
    readPane(paneId, { source, format, lines, timeoutMs, maxBuffer }) {
      const args = ["pane", "read", paneId, "--source", source, "--format", format];
      if (lines !== undefined) args.push("--lines", String(lines));
      return run(args, { timeout: timeoutMs, ...(maxBuffer !== undefined ? { maxBuffer } : {}) });
    },
    streamSupport: () =>
      readStatus().then(
        ({ socket, compatible }) =>
          !socket
            ? { ok: false, reason: "Herdr is not running" }
            : compatible
              ? { ok: true, socketPath: socket }
              : { ok: false, reason: "this Herdr speaks another stream protocol" },
        () => ({ ok: false, reason: "Herdr gave no status" })
      ),
    attach: (paneId, options, handlers) => openTerminalStream(bin(), sessionArgs, paneId, options, handlers),
    async readPaneOverSocket(socketPath, paneId, { source, format, lines, timeoutMs }) {
      const params = { pane_id: paneId, source, format, ...(lines !== undefined ? { lines } : {}) };
      const text = (await herdrCall(socketPath, "pane.read", params, timeoutMs)).result?.read?.text;
      if (typeof text !== "string") throw new Error("herdr pane.read returned unexpected shape");
      return text;
    },
    async sendText(paneId, text) {
      await run(["pane", "send-text", paneId, text], { timeout: 6000 });
    },
    async sendKeys(paneId, keys, timeoutMs = 6000) {
      await run(["pane", "send-keys", paneId, ...keys], { timeout: timeoutMs });
    },
    async runInPane(paneId, command) {
      await run(["pane", "run", paneId, command], { timeout: 6000 });
    },
    readProcessInfo: (paneId) => run(["pane", "process-info", "--pane", paneId], { timeout: 2000 }),
    async setPaneRole(paneId, role) {
      await run(["pane", "report-metadata", paneId, "--source", METADATA_SOURCE, "--token", `role=${role}`], { timeout: 5000 });
    },
    async closePane(paneId) {
      await run(["pane", "close", paneId], { timeout: 10000 });
    },

    async createSpace({ label, cwd }) {
      const stdout = await run(["workspace", "create", "--label", label, "--cwd", cwd, "--no-focus"], { timeout: 10000 });
      const reply = parseReply(stdout);
      const workspaceId = workspaceIdOf(reply, stdout);
      if (!WORKSPACE_ID_RE.test(workspaceId)) throw new Error("could not determine created workspace id");
      return { workspaceId, ...newPaneOf(reply) };
    },
    async renameSpace(workspaceId, label) {
      await run(["workspace", "rename", workspaceId, label], { timeout: 10000 });
      return `Renamed ${workspaceId} to ${label}`;
    },
    async orderSpaces(workspaceIds) {
      const socketPath = await findSocket();
      if (!socketPath) throw new Error("Herdr is not running");
      for (const [index, workspaceId] of workspaceIds.entries()) {
        await herdrCall(socketPath, "workspace.move", { workspace_id: workspaceId, insert_index: index });
      }
      return `Ordered ${workspaceIds.length} workspaces`;
    },
    closeSpace: (workspaceId, timeoutMs = 10000) => run(["workspace", "close", workspaceId], { timeout: timeoutMs }),
    createTab: async ({ workspaceId, label, cwd }) =>
      newPaneOf(
        parseReply(
          await run(["tab", "create", "--no-focus", "--workspace", workspaceId, "--label", label, "--cwd", cwd], {
            timeout: 10000,
          })
        )
      ),
    async renameTab(tabId, label) {
      await run(["tab", "rename", tabId, label], { timeout: 5000 });
    },
    async closeTab(tabId) {
      await run(["tab", "close", tabId], { timeout: 10000 });
    },

    async notify(title, body) {
      await run(["notification", "show", title, "--body", body, "--sound", "none"], { timeout: 2500 });
    },
  };
}
