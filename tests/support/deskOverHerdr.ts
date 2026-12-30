import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import type { DecisionCard, DeskSnapshot } from "@desk-v2/schema";
import {
  createAgendaService,
  createAgendaStore,
  createAttendance,
  createDeskServer,
  createFleetRefresh,
  createHardwareAuthController,
  createPromptQueueService,
  createReviewQueueService,
  createSecuritySettingsController,
  createSpaceGroups,
  createSpaceInbox,
  createSpaceStateTracker,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  saveRequireBiometricForRemoteShell,
  spaceKey,
  startDecisionThreads,
  type ApprovalService,
  type DeskServerHandle,
  type SessionBackend,
  type SpaceGroupsConfig,
  type VoiceConfig,
} from "@desk-v2/server";
import type { BackendControl } from "../../packages/server/src/http/backendRoutes.js";

export type Cleanup = Array<() => Promise<void> | void>;

export function listen(server: http.Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

export async function until(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
  for (let waited = 0; waited < timeoutMs; waited += 10) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return check();
}

/**
 * A stand-in `herdr` can outlive the servers and still log its call into `dir`, which fails a plain
 * removal with ENOTEMPTY. Renaming first leaves latecomers no path to write to.
 */
export async function removeStandInDir(dir: string): Promise<void> {
  if (!fs.existsSync(dir)) return;
  fs.renameSync(dir, `${dir}.gone`);
  await fs.promises.rm(`${dir}.gone`, { recursive: true, force: true, maxRetries: 3 });
}

/** Both listeners over the real Herdr adapter, wired as in index.ts, with a stand-in `herdr` that can fail. */
export async function startDesk(cleanup: Cleanup, opts: { voice?: VoiceConfig; down?: boolean; spaceGroups?: SpaceGroupsConfig; backend?: SessionBackend; backendControl?: BackendControl; approvals?: ApprovalService } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-over-herdr-"));
  cleanup.push(() => removeStandInDir(dir));
  const file = (name: string) => path.join(dir, name);
  const cwd = file("project");
  const sealed = file("health");
  fs.mkdirSync(cwd);
  fs.mkdirSync(sealed);
  fs.mkdirSync(file("feeds"));

  /** ALPHA with one agent, and beside it the idle Spaces of `others`, as `w2A`, `w3A` and so on. */
  const writeFleet = (o: { status?: string; cwd?: string; others?: ReadonlyArray<{ label: string; cwd?: string; shell?: boolean }> } = {}) => {
    const others = (o.others ?? []).map((other, i) => {
      const id = `w${i + 2}A`;
      const agent = { pane_id: `${id}:p1`, workspace_id: id, ...(other.shell ? {} : { agent: "claude", agent_status: "idle" }) };
      return {
        workspace: { workspace_id: id, number: i + 2, label: other.label, focused: false, tab_count: 1 },
        tab: { tab_id: `${id}:t1`, workspace_id: id },
        pane: { ...agent, tab_id: `${id}:t1`, title: other.label, cwd: other.cwd ?? cwd, focused: false },
        agent,
      };
    });
    const pane = { pane_id: "w1A:p1", workspace_id: "w1A", agent: "claude", agent_status: o.status ?? "working" };
    // Swapped in whole below, so that a read already running never sees half a fleet.
    fs.writeFileSync(
      file("snap.json.next"),
      JSON.stringify({
        result: {
          snapshot: {
            workspaces: [{ workspace_id: "w1A", number: 1, label: "ALPHA", focused: true, tab_count: 1 }, ...others.map((x) => x.workspace)],
            tabs: [{ tab_id: "w1A:t1", workspace_id: "w1A" }, ...others.map((x) => x.tab)],
            panes: [{ ...pane, tab_id: "w1A:t1", title: "Alpha lead", cwd: o.cwd ?? cwd, focused: true }, ...others.map((x) => x.pane)],
            agents: [pane, ...others.map((x) => x.agent).filter((agent) => agent.agent)],
          },
        },
      })
    );
    fs.renameSync(file("snap.json.next"), file("snap.json"));
  };
  const key = spaceKey("ALPHA");
  const appendFeed = (id: string, text: string) =>
    fs.appendFileSync(
      file(`feeds/${key}.jsonl`),
      `${JSON.stringify({ id, paneId: "w1A:p1", role: "assistant", text, at: new Date(1_796_500_000_000).toISOString(), local: false, _s: 1 })}\n`
    );
  writeFleet();
  appendFeed("m1", "first");
  fs.writeFileSync(file("screen.txt"), "screen one\n");
  fs.writeFileSync(file("delay"), "0");
  if (opts.down) fs.writeFileSync(file("down"), "");
  fs.writeFileSync(
    file("herdr"),
    `#!/bin/sh
echo "$*" >> "${file("calls.log")}"
case "$1 $2" in
  "api snapshot") [ -e "${file("down")}" ] && { echo "herdr is busy" >&2; exit 1; }
    seen=$(cat "${file("snap.json")}"); sleep $(cat "${file("delay")}"); echo "$seen" ;;
  "agent wait") i=0; while [ -d "${dir}" ] && [ ! -e "${file("reacted")}" ] && [ "$i" -lt 250 ]; do sleep 0.02; i=$((i + 1)); done ;;
  "pane read") cat "${file("screen.txt")}" ;;
esac
`,
    { mode: 0o755 }
  );
  const calls = () => (fs.existsSync(file("calls.log")) ? fs.readFileSync(file("calls.log"), "utf8") : "");

  const store = createSqliteEventStore(":memory:");
  const base = { deskV1StateDir: dir, stateDir: dir, seatsDir: dir, scratchDir: dir };
  const pre = http.createServer();
  const localPort = await listen(pre);
  await new Promise<void>((r) => pre.close(() => r()));
  const loaded = await Effect.runPromise(
    loadConfig({
      ...base,
      security: { localLockMode: "background" },
      tailnet: { enabled: true, host: "desk.example.ts.net", port: 0, https: true, logins: ["alice@example.com"] },
    })
  );
  const cfg = { ...loaded, port: localPort, voice: opts.voice ?? loaded.voice };
  const guard = makeSecurityGuard({ localPort, devOrigins: [], tailnet: cfg.tailnet });
  const herdr = makeHerdrAdapter({ ...base, userName: "Alice", store, backend: opts.backend, herdrBin: file("herdr"), homeDir: dir });
  const decisions: DecisionCard[] = [];
  const askJake = makeAskJakeAdapter({ deskV1StateDir: dir, store, fixtureDecisions: decisions });
  const rollover = makeRolloverAdapter({ seatsDir: dir, store, fixtureMode: true });
  const agenda = createAgendaService({ store: createAgendaStore(store.db ?? null), homeDir: dir });
  const reviewQueue = createReviewQueueService({ agenda, stateDir: dir, scratchDir: dir, weeklyReportsDir: "" });
  const fleetRefresh = createFleetRefresh();
  const spaceState = createSpaceStateTracker({ store, stateDir: dir });
  const promptQueue = createPromptQueueService({ store, herdr, onDrained: () => void local.refreshSnapshot() });
  const attendance = createAttendance({ onChanged: () => local.publishQueues() });
  const inbox = createSpaceInbox({
    db: store.db ?? null,
    findAgendaItem: ({ workspaceId }) =>
      agenda.getSummary({ spaces: [] }).items.find((i) => i.kind === "objective" && i.spaceId === workspaceId)?.id ?? null,
    onFinished: ({ workspaceId }, lockedFleet) => void agenda.completeForSpace(workspaceId, lockedFleet),
  });
  const spaceGroups = createSpaceGroups({ db: store.db ?? null, config: opts.spaceGroups ?? { autoAssign: false, categories: [] } });
  // Demo: these folders are no repositories, and no test may start `gh`.
  const decisionThreads = startDecisionThreads({ cfg, herdr, store, demo: true, onChanged: () => local.publishQueues() });
  let local!: DeskServerHandle;
  let remote!: DeskServerHandle;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    stateDir: dir,
    getSnapshot: () => local.getSnapshot(),
    herdr,
    askJake,
  });
  const hardwareAuth = createHardwareAuthController({ store });
  const securitySettings = createSecuritySettingsController({
    initialMode: cfg.security?.localLockMode,
    requireBiometricForRemoteShell: cfg.security?.requireBiometricForRemoteShell,
    save: (value) => saveRequireBiometricForRemoteShell(dir, value),
  });
  const deps = { cfg, guard, store, hardwareAuth, securitySettings, herdr, askJake, rollover, voice, agenda, reviewQueue, attendance, inbox, spaceGroups, decisionThreads, fleetRefresh, spaceState, promptQueue, backendControl: opts.backendControl, approvals: opts.approvals };
  local = createDeskServer(
    { ...deps, onSnapshot: (s) => remote.pushExternalSnapshot(s) },
    { portKind: "local", pollMs: 0, wsHeartbeatMs: 0 }
  );
  remote = createDeskServer({ ...deps, onSnapshot: (s) => local.pushExternalSnapshot(s) }, { portKind: "remote", pollMs: 0, wsHeartbeatMs: 0 });
  await local.refreshSnapshot();
  await listen(local.server, localPort);
  const remotePort = await listen(remote.server);
  const token = "test-device-token-0123456789abcdef";
  store.upsertDevice("dev-1", "Phone", token, Date.now() + 86_400_000);
  cleanup.push(async () => {
    if (fs.existsSync(dir)) fs.writeFileSync(file("reacted"), "");
    attendance.close();
    await remote.close();
    await local.close();
    await promptQueue.flushPendingDrains();
    store.close();
  });

  const baseUrl = { local: `http://127.0.0.1:${localPort}`, remote: `http://127.0.0.1:${remotePort}` };
  const remoteHeaders = {
    Host: "desk.example.ts.net",
    "Tailscale-User-Login": "alice@example.com",
    Authorization: `Bearer ${token}`,
  };
  const origins = { local: baseUrl.local, remote: "https://desk.example.ts.net" };
  const headers = (port: "local" | "remote") => ({ ...(port === "remote" ? remoteHeaders : {}), Origin: origins[port] });
  return {
    key,
    sealed,
    writeFleet,
    appendFeed,
    calls,
    /** What the ask-jake queue holds; change it in place. */
    decisions,
    reviewQueue,
    store,
    hardwareAuth,
    configFile: file("config.json"),
    herdr,
    local,
    remote,
    headers,
    wsUrl: (port: "local" | "remote", route: string) => `${baseUrl[port].replace("http", "ws")}${route}`,
    /** A refresh that is sure to start now: the first call may only join one already in flight. */
    async refresh() {
      await local.refreshSnapshot();
      return local.refreshSnapshot();
    },
    setDown: (down: boolean) => (down ? fs.writeFileSync(file("down"), "") : fs.rmSync(file("down"), { force: true })),
    /** Every Herdr read from now on answers this much later, with the fleet as it was at the start. */
    setReadDelay: (seconds: number) => fs.writeFileSync(file("delay"), String(seconds)),
    /** Lets the waits on an agent that got a prompt end. */
    agentReacts: () => fs.writeFileSync(file("reacted"), ""),
    setScreen: (text: string) => fs.writeFileSync(file("screen.txt"), text),
    request: (port: "local" | "remote", method: string, route: string, body?: object, extraHeaders: Record<string, string> = {}) =>
      fetch(`${baseUrl[port]}${route}`, {
        method,
        headers: { "Content-Type": "application/json", ...headers(port), ...extraHeaders },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    post: (port: "local" | "remote", route: string, body: object) =>
      fetch(`${baseUrl[port]}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers(port) },
        body: JSON.stringify(body),
      }),
    /** The snapshot as a locked client of that listener gets it. */
    async shown(port: "local" | "remote"): Promise<DeskSnapshot> {
      const res = await fetch(`${baseUrl[port]}/api/snapshot`, { headers: port === "remote" ? remoteHeaders : {} });
      return (await res.json()) as DeskSnapshot;
    },
  };
}
