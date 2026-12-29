import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import type { DeskSnapshot } from "@desk-v2/schema";
import {
  createDeskServer,
  createHerdrEvents,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskServerHandle,
  type HerdrEventsApi,
} from "@desk-v2/server";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
  for (let waited = 0; waited < timeoutMs; waited += 10) {
    if (check()) return true;
    await pause(10);
  }
  return check();
}

interface HerdrRequest {
  readonly id: string;
  readonly method: string;
  readonly params: { readonly target?: string; readonly until?: string[]; readonly subscriptions?: Array<{ type: string }> };
}

/** A stand-in for Herdr's API socket plus the `herdr` command that tells where it is. */
class FakeHerdr {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-events-"));
  readonly bin = path.join(this.dir, "herdr");
  readonly requests: HerdrRequest[] = [];
  readonly status = new Map<string, string>();
  /** How to answer a request; `null` keeps the normal behaviour. */
  override: ((req: HerdrRequest) => string | null) | null = null;
  private readonly socketPath = path.join(this.dir, "herdr.sock");
  private streams: net.Socket[] = [];
  private waits: Array<{ socket: net.Socket; req: HerdrRequest }> = [];
  private server: net.Server | null = null;

  constructor(statusReply?: string) {
    cleanup.push(async () => {
      await this.close();
      fs.rmSync(this.dir, { recursive: true, force: true });
    });
    this.writeFleet();
    const reply = statusReply ?? JSON.stringify({ status: "running", running: true, socket: this.socketPath });
    fs.writeFileSync(
      this.bin,
      `#!/bin/sh
echo "$1 $2" >> "${this.dir}/calls.log"
case "$1 $2" in
  "status server") echo '${reply}' ;;
  "api snapshot") cat "${this.dir}/snap.json" ;;
esac
`,
      { mode: 0o755 }
    );
  }

  writeFleet(agents: Record<string, string> = { "w1A:p1": "idle" }) {
    const panes = Object.entries(agents).map(([pane_id, agent_status], i) => ({
      pane_id,
      workspace_id: pane_id.split(":")[0],
      tab_id: `${pane_id.split(":")[0]}:t1`,
      agent: "claude",
      agent_status,
      title: `lead ${i}`,
      cwd: this.dir,
    }));
    for (const [pane, status] of Object.entries(agents)) this.status.set(pane, status);
    const workspaces = panes.map((p, i) => ({ workspace_id: p.workspace_id, number: i + 1, label: `SPACE ${i + 1}`, tab_count: 1 }));
    const tabs = panes.map((p) => ({ tab_id: p.tab_id, workspace_id: p.workspace_id }));
    fs.writeFileSync(path.join(this.dir, "snap.json"), JSON.stringify({ result: { snapshot: { workspaces, tabs, panes, agents: panes } } }));
  }

  async listen() {
    this.server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("error", () => {});
      let text = "";
      socket.on("data", (chunk: string) => {
        text += chunk;
        if (!text.endsWith("\n")) return;
        const req = JSON.parse(text) as HerdrRequest;
        text = "";
        this.requests.push(req);
        const other = this.override?.(req);
        if (typeof other === "string") return void socket.end(other);
        if (req.method === "events.subscribe") {
          this.streams.push(socket);
          socket.write(`${JSON.stringify({ id: req.id, result: { type: "subscription_started" } })}\n`);
        } else {
          this.waits.push({ socket, req });
          this.answerWaits();
        }
      });
    });
    await new Promise<void>((r) => this.server!.listen(this.socketPath, r));
  }

  emit(event: string) {
    for (const s of this.streams) s.write(`${JSON.stringify({ event, data: { type: event } })}\n`);
  }

  setStatus(paneId: string, status: string) {
    this.status.set(paneId, status);
    this.answerWaits();
  }

  private answerWaits() {
    this.waits = this.waits.filter(({ socket, req }) => {
      const agent_status = this.status.get(req.params.target!)!;
      if (!req.params.until!.includes(agent_status)) return true;
      socket.end(`${JSON.stringify({ id: req.id, result: { type: "agent_info", agent: { agent_status } } })}\n`);
      return false;
    });
  }

  count(method: string) {
    return this.requests.filter((r) => r.method === method).length;
  }

  fleetReads() {
    return fs.readFileSync(path.join(this.dir, "calls.log"), "utf8").split("\n").filter((l) => l === "api snapshot").length;
  }

  openConnections() {
    return [...this.streams, ...this.waits.map((w) => w.socket)].filter((s) => !s.destroyed).length;
  }

  async close() {
    for (const s of this.streams) s.destroy();
    for (const w of this.waits) w.socket.destroy();
    this.streams = [];
    this.waits = [];
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((r) => server.close(() => r()));
  }
}

/** The watcher alone, counting the refreshes it asks for. */
function watch(herdr: FakeHerdr, panes: string[], refreshMs = 0) {
  let refreshes = 0;
  let inFlight: Promise<DeskSnapshot> | null = null;
  const snapshot = (startedMs: number): DeskSnapshot =>
    ({
      generatedAt: Date.now(),
      herdrOnline: true,
      telemetry: { techStats: { snapshotRefreshMs: Date.now() - startedMs } },
      spaces: [{ panes: panes.map((paneId) => ({ paneId, agent: "claude", role: "coordinator" })) }],
    }) as unknown as DeskSnapshot;
  // Joins a refresh that is already running, as Desk's own refreshSnapshot does.
  const refresh = () =>
    (inFlight ??= (async () => {
      const startedMs = Date.now();
      refreshes += 1;
      await pause(refreshMs);
      const snap = snapshot(startedMs);
      inFlight = null;
      events.onSnapshot(snap);
      return snap;
    })());
  const events = createHerdrEvents({ herdrBin: herdr.bin, refresh });
  cleanup.push(() => events.stop());
  return { events, refresh, refreshes: () => refreshes };
}

describe("refreshing on Herdr's events", () => {
  it("shows a status change and a new Space without the poll", async () => {
    const herdr = new FakeHerdr();
    await herdr.listen();
    const store = createSqliteEventStore(":memory:");
    const base = { deskV1StateDir: herdr.dir, stateDir: herdr.dir, seatsDir: herdr.dir, scratchDir: herdr.dir };
    const cfg = await Effect.runPromise(loadConfig(base));
    const adapter = makeHerdrAdapter({ ...base, userName: "Alice", store, herdrBin: herdr.bin, homeDir: herdr.dir });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: herdr.dir, store, fixtureDecisions: [] });
    let events: HerdrEventsApi | null = null;
    let desk!: DeskServerHandle;
    const voice = makeVoiceService({ cfg: cfg.voice, userName: "Alice", getSnapshot: () => desk.getSnapshot(), herdr: adapter, askJake });
    desk = createDeskServer(
      {
        cfg,
        guard: makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet }),
        store,
        herdr: adapter,
        askJake,
        rollover: makeRolloverAdapter({ seatsDir: herdr.dir, store, fixtureMode: true }),
        voice,
        onSnapshot: (snap) => events?.onSnapshot(snap),
      },
      { portKind: "local", pollMs: 0, wsHeartbeatMs: 0 }
    );
    cleanup.push(async () => {
      events?.stop();
      await desk.close();
      store.close();
    });
    await desk.refreshSnapshot();
    events = createHerdrEvents({ herdrBin: herdr.bin, refresh: desk.refreshSnapshot });
    expect(await until(() => herdr.requests.some((r) => r.params.until?.length === 4))).toBe(true);
    await pause(1100);

    herdr.writeFleet({ "w1A:p1": "working" });
    herdr.setStatus("w1A:p1", "working");
    expect(await until(() => desk.getSnapshot().spaces[0]?.panes[0]?.status === "working", 1500)).toBe(true);

    herdr.writeFleet({ "w1A:p1": "working", "w2B:p1": "idle" });
    herdr.emit("workspace_created");
    expect(await until(() => desk.getSnapshot().spaces.length === 2, 2000)).toBe(true);
    // The new agent is watched as well.
    expect(await until(() => herdr.requests.some((r) => r.params.target === "w2B:p1"))).toBe(true);
  }, 15_000);

  it("turns a burst of events into few refreshes", async () => {
    const herdr = new FakeHerdr();
    await herdr.listen();
    const t = watch(herdr, []);
    expect(await until(() => t.refreshes() === 1)).toBe(true);
    const start = Date.now();
    while (Date.now() - start < 1500) {
      for (let i = 0; i < 20; i++) herdr.emit("pane_focused");
      await pause(10);
    }
    await pause(1200);
    expect(t.refreshes()).toBeGreaterThan(1);
    expect(t.refreshes()).toBeLessThanOrEqual(5);
  });

  it("leaves a stream that is up alone on a wake", async () => {
    const herdr = new FakeHerdr();
    await herdr.listen();
    const t = watch(herdr, []);
    expect(await until(() => t.refreshes() === 1)).toBe(true);
    t.events.wake();
    await pause(300);
    expect(herdr.count("events.subscribe")).toBe(1);
    expect(herdr.openConnections()).toBe(1);
    herdr.emit("workspace_created");
    expect(await until(() => t.refreshes() === 2)).toBe(true);
  });

  it("refreshes again when the event arrived during a refresh that had already read Herdr", async () => {
    const herdr = new FakeHerdr();
    await herdr.listen();
    const t = watch(herdr, [], 300);
    expect(await until(() => t.refreshes() === 1)).toBe(true);
    await pause(1500);
    const before = t.refreshes();
    void t.refresh();
    await pause(50);
    herdr.emit("workspace_renamed");
    await pause(1000);
    expect(t.refreshes()).toBe(before + 2);
  });

  it("does not spin on an agent it cannot wait for, nor on one that keeps changing", async () => {
    const herdr = new FakeHerdr();
    await herdr.listen();
    herdr.override = (req) => {
      if (req.method !== "agent.wait") return null;
      const gone = { id: req.id, error: { code: "agent_not_running", message: "" } };
      const matched = { id: req.id, result: { type: "agent_info", agent: { agent_status: req.params.until![0] } } };
      return `${JSON.stringify(req.params.target === "w1A:p1" ? gone : matched)}\n`;
    };
    const t = watch(herdr, ["w1A:p1", "w2B:p1"]);
    expect(await until(() => herdr.count("agent.wait") >= 2)).toBe(true);
    await pause(1600);
    expect(herdr.requests.filter((r) => r.params.target === "w1A:p1")).toHaveLength(1);
    expect(herdr.requests.filter((r) => r.params.target === "w2B:p1").length).toBeLessThanOrEqual(5);
    expect(t.refreshes()).toBeLessThanOrEqual(3);
  });

  it.each([
    ["no `status server` command", "", null],
    ["a Herdr that is not running", JSON.stringify({ running: false, socket: "/nowhere" }), null],
    ["a socket nobody listens on", undefined, null],
    ["a Herdr that rejects the request", undefined, `${JSON.stringify({ id: "x", error: { code: "invalid_request" } })}\n`],
    ["a server that speaks something else", undefined, "HTTP/1.1 400 Bad Request\n"],
  ] as const)("leaves everything to the poll with %s", async (_name, statusReply, answer) => {
    const herdr = new FakeHerdr(statusReply);
    if (answer) {
      herdr.override = () => answer;
      await herdr.listen();
    }
    const t = watch(herdr, ["w1A:p1"]);
    await pause(600);
    expect(t.refreshes()).toBe(0);
    expect(herdr.requests.length).toBeLessThanOrEqual(1);
  });

  it("reconnects after Herdr restarts and looks at the fleet again", async () => {
    const herdr = new FakeHerdr();
    await herdr.listen();
    const t = watch(herdr, ["w1A:p1"]);
    expect(await until(() => herdr.count("agent.wait") >= 2)).toBe(true);
    const before = t.refreshes();
    await herdr.close();
    herdr.requests.length = 0;
    await herdr.listen();
    expect(await until(() => herdr.count("events.subscribe") === 1 && t.refreshes() > before, 5000)).toBe(true);
    expect(await until(() => herdr.count("agent.wait") >= 1)).toBe(true);
  }, 15_000);

  it("closes its connections when Desk stops", async () => {
    const herdr = new FakeHerdr();
    await herdr.listen();
    const t = watch(herdr, ["w1A:p1"]);
    expect(await until(() => herdr.count("agent.wait") >= 2)).toBe(true);
    t.events.stop();
    const before = t.refreshes();
    herdr.emit("pane_closed");
    await pause(400);
    expect(t.refreshes()).toBe(before);
    expect(await until(() => herdr.openConnections() === 0)).toBe(true);
  });
});
