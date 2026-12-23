import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import type { DeskSnapshot } from "@desk-v2/schema";

const execFileAsync = promisify(execFile);

/** Lets the events of one action (a new Space brings a tab and a pane) end up in one refresh. */
const COALESCE_MS = 100;
/** At most one event-driven refresh per this time, however busy Herdr is. */
const MIN_REFRESH_GAP_MS = 1_000;
const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;
/** A stream that lived this long was a real connection, so the next failure starts the backoff over. */
const STABLE_STREAM_MS = 10_000;
/** Bounds the waits on an agent that flips between states, and on one that cannot be waited for. */
const WAIT_MIN_GAP_MS = 500;
const WAIT_RETRY_MS = 30_000;
const MAX_AGENT_WAITS = 32;
const MAX_LINE_CHARS = 1_000_000;

const LIFECYCLE_EVENTS = [
  "workspace.created",
  "workspace.closed",
  "workspace.renamed",
  "workspace.moved",
  "workspace.focused",
  "tab.created",
  "tab.closed",
  "pane.created",
  "pane.closed",
  "pane.exited",
  "pane.focused",
  "pane.agent_detected",
];
const AGENT_STATUSES = ["idle", "working", "blocked", "done", "unknown"];

interface HerdrReply {
  readonly result?: { readonly type?: string; readonly agent?: { readonly agent_status?: string } };
  readonly error?: { readonly code?: string };
}

/** One request on its own connection: Herdr answers a single request per connection. */
function request(
  socketPath: string,
  method: string,
  params: unknown,
  onReply: (reply: HerdrReply) => void,
  onClose: () => void
): net.Socket {
  const socket = net.connect(socketPath);
  let pending = "";
  socket.setEncoding("utf8");
  socket.unref();
  socket.on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    if (pending.length > MAX_LINE_CHARS) socket.destroy();
    for (const line of lines) {
      if (socket.destroyed) return;
      try {
        onReply(JSON.parse(line) as HerdrReply);
      } catch {
        socket.destroy();
      }
    }
  });
  socket.on("error", () => {});
  socket.on("close", onClose);
  socket.write(`${JSON.stringify({ id: `desk:${method}`, method, params })}\n`);
  return socket;
}

export interface HerdrEventsApi {
  /** Tells the watcher which agents exist, from each new snapshot. */
  readonly onSnapshot: (snap: DeskSnapshot) => void;
  readonly stop: () => void;
}

/**
 * Refreshes Desk when Herdr reports a change on its local socket, so that a change does not wait for the
 * next poll. Events only say "look now"; what Desk shows still comes from the snapshot. Without a socket,
 * with an older Herdr or after an error nothing happens here and the poll carries on alone.
 *
 * Herdr's shared event stream leaves out agent status. Its per-pane status subscription reads every pane
 * ten times a second on Herdr's main loop, so each agent gets one `agent.wait` instead, which sleeps
 * until that agent has an event.
 */
export function createHerdrEvents(opts: {
  readonly herdrBin: string;
  readonly refresh: () => Promise<DeskSnapshot>;
}): HerdrEventsApi {
  let stopped = false;
  let socketPath = "";
  let stream: net.Socket | null = null;
  let streamReady = false;
  let failures = 0;
  let reconnectTimer: NodeJS.Timeout | undefined;

  let refreshTimer: NodeJS.Timeout | null = null;
  let refreshing = false;
  let lastChangeMs = 0;
  let nextRefreshMs = 0;

  const later = (ms: number, run: () => void) => setTimeout(run, Math.max(0, ms)).unref();

  const scheduleRefresh = () => {
    if (stopped || refreshTimer || refreshing) return;
    refreshTimer = later(Math.max(COALESCE_MS, nextRefreshMs - Date.now()), () => {
      refreshTimer = null;
      void runRefresh(true);
    });
  };

  const runRefresh = async (mayRepeat: boolean): Promise<void> => {
    if (stopped) return;
    refreshing = true;
    const startedMs = Date.now();
    nextRefreshMs = startedMs + MIN_REFRESH_GAP_MS;
    const snap = await opts.refresh().catch(() => null);
    refreshing = false;
    if (lastChangeMs > startedMs) return scheduleRefresh();
    // `refresh` joins a refresh that is already running, and that one may have read Herdr before the change.
    const readMs = snap ? snap.generatedAt - (snap.telemetry.techStats?.snapshotRefreshMs ?? 0) : startedMs;
    if (mayRepeat && readMs < lastChangeMs) await runRefresh(false);
  };

  const changed = () => {
    lastChangeMs = Date.now();
    scheduleRefresh();
  };

  interface AgentWait {
    socket: net.Socket | null;
    timer?: NodeJS.Timeout;
    status: string | null;
  }
  const waits = new Map<string, AgentWait>();
  let waitsSupported = true;

  const endWait = (paneId: string) => {
    const wait = waits.get(paneId);
    waits.delete(paneId);
    clearTimeout(wait?.timer);
    wait?.socket?.destroy();
  };

  const waitForStatusChange = (paneId: string, wait: AgentWait) => {
    const startedMs = Date.now();
    let retryMs = WAIT_RETRY_MS;
    wait.socket = request(
      socketPath,
      "agent.wait",
      // Without a known status any one matches, so the first reply just reports the current one.
      { target: paneId, until: AGENT_STATUSES.filter((s) => s !== wait.status) },
      (reply) => {
        const status = reply.result?.agent?.agent_status;
        // The current status was excluded, so getting it back means this Herdr ignored the filter.
        if (status && status !== wait.status) {
          if (wait.status !== null) changed();
          wait.status = status;
          retryMs = startedMs + WAIT_MIN_GAP_MS - Date.now();
        } else if (reply.error?.code === "invalid_request") {
          waitsSupported = false;
        }
        wait.socket?.destroy();
      },
      () => {
        if (waits.get(paneId) !== wait) return;
        if (!waitsSupported) return endWait(paneId);
        wait.timer = later(retryMs, () => waitForStatusChange(paneId, wait));
      }
    );
  };

  const connect = async () => {
    socketPath = await execFileAsync(opts.herdrBin, ["status", "server", "--json"], { timeout: 3000 })
      .then((r) => {
        const status = JSON.parse(r.stdout) as { running?: boolean; socket?: string };
        return status.running && status.socket ? status.socket : "";
      })
      .catch(() => "");
    if (stopped) return;
    if (!socketPath) return reconnect();
    const startedMs = Date.now();
    stream = request(
      socketPath,
      "events.subscribe",
      { subscriptions: LIFECYCLE_EVENTS.map((type) => ({ type })) },
      (reply) => {
        // Also sent when Desk fell too far behind the events: start over, with a fresh look at the fleet.
        if (reply.error) return stream?.destroy();
        if (reply.result) {
          streamReady = true;
          waitsSupported = true;
        }
        changed();
      },
      () => {
        stream = null;
        streamReady = false;
        for (const paneId of [...waits.keys()]) endWait(paneId);
        if (Date.now() - startedMs > STABLE_STREAM_MS) failures = 0;
        reconnect();
      }
    );
  };

  const reconnect = () => {
    if (stopped) return;
    reconnectTimer = later(Math.min(RECONNECT_MIN_MS * 2 ** failures, RECONNECT_MAX_MS), () => void connect());
    failures += 1;
  };

  void connect();

  return {
    onSnapshot(snap) {
      if (!streamReady || !waitsSupported || !snap.herdrOnline) return;
      const agents = snap.spaces
        .flatMap((s) => s.panes)
        .filter((p) => p.agent !== "shell" && p.agent !== "unknown" && p.role !== "retired")
        .slice(0, MAX_AGENT_WAITS);
      const live = new Set(agents.map((p) => p.paneId));
      for (const paneId of [...waits.keys()]) if (!live.has(paneId)) endWait(paneId);
      for (const paneId of live) {
        if (waits.has(paneId)) continue;
        const wait: AgentWait = { socket: null, status: null };
        waits.set(paneId, wait);
        waitForStatusChange(paneId, wait);
      }
    },
    stop() {
      stopped = true;
      clearTimeout(reconnectTimer);
      if (refreshTimer) clearTimeout(refreshTimer);
      for (const paneId of [...waits.keys()]) endWait(paneId);
      stream?.destroy();
    },
  };
}
