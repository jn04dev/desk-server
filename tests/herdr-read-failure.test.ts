import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { DeskSnapshot, Space } from "@desk-v2/schema";
import {
  createDeskServer,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  spaceKey,
  type DeskServerHandle,
} from "@desk-v2/server";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
  vi.useRealTimers();
});

function listen(server: http.Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

async function until(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
  for (let waited = 0; waited < timeoutMs; waited += 10) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return check();
}

/** Both listeners over the real Herdr adapter, wired as in index.ts, with a stand-in `herdr` that can fail. */
async function startDesk() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-herdr-fail-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name: string) => path.join(dir, name);
  const cwd = file("project");
  const sealed = file("health");
  fs.mkdirSync(cwd);
  fs.mkdirSync(sealed);
  fs.mkdirSync(file("feeds"));

  const writeFleet = (o: { status?: string; cwd?: string } = {}) => {
    const pane = { pane_id: "w1A:p1", workspace_id: "w1A", agent: "claude", agent_status: o.status ?? "working" };
    fs.writeFileSync(
      file("snap.json"),
      JSON.stringify({
        result: {
          snapshot: {
            workspaces: [{ workspace_id: "w1A", number: 1, label: "ALPHA", focused: true, tab_count: 1 }],
            tabs: [{ tab_id: "w1A:t1", workspace_id: "w1A" }],
            panes: [{ ...pane, tab_id: "w1A:t1", title: "Alpha lead", cwd: o.cwd ?? cwd, focused: true }],
            agents: [pane],
          },
        },
      })
    );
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
  fs.writeFileSync(
    file("herdr"),
    `#!/bin/sh
echo "$*" >> "${file("calls.log")}"
case "$1 $2" in
  "api snapshot") [ -e "${file("down")}" ] && { echo "herdr is busy" >&2; exit 1; }; cat "${file("snap.json")}" ;;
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
  const cfg = {
    ...(await Effect.runPromise(
      loadConfig({
        ...base,
        security: { localLockMode: "background" },
        tailnet: { enabled: true, host: "desk.example.ts.net", port: 0, https: true, logins: ["alice@example.com"] },
      })
    )),
    port: localPort,
  };
  const guard = makeSecurityGuard({ localPort, devOrigins: [], tailnet: cfg.tailnet });
  const herdr = makeHerdrAdapter({ ...base, userName: "Alice", store, herdrBin: file("herdr"), homeDir: dir });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: dir, store, fixtureDecisions: [] });
  const rollover = makeRolloverAdapter({ seatsDir: dir, store, fixtureMode: true });
  let local!: DeskServerHandle;
  let remote!: DeskServerHandle;
  const voice = makeVoiceService({ cfg: cfg.voice, userName: "Alice", getSnapshot: () => local.getSnapshot(), herdr, askJake });
  const deps = { cfg, guard, store, herdr, askJake, rollover, voice };
  local = createDeskServer(
    { ...deps, onSnapshot: (s) => remote.pushExternalSnapshot(s) },
    { portKind: "local", pollMs: 0, wsHeartbeatMs: 0 }
  );
  remote = createDeskServer(deps, { portKind: "remote", pollMs: 0, wsHeartbeatMs: 0 });
  await local.refreshSnapshot();
  await listen(local.server, localPort);
  const remotePort = await listen(remote.server);
  const token = "test-device-token-0123456789abcdef";
  store.upsertDevice("dev-1", "Phone", token, Date.now() + 86_400_000);
  cleanup.push(async () => {
    await remote.close();
    await local.close();
    store.close();
  });

  const localBase = `http://127.0.0.1:${localPort}`;
  const remoteHeaders = {
    Host: "desk.example.ts.net",
    "Tailscale-User-Login": "alice@example.com",
    Authorization: `Bearer ${token}`,
  };
  return {
    key,
    sealed,
    writeFleet,
    appendFeed,
    calls,
    local,
    /** A refresh that is sure to start now: the first call may only join one already in flight. */
    async refresh() {
      await local.refreshSnapshot();
      return local.refreshSnapshot();
    },
    localBase,
    remoteBase: `http://127.0.0.1:${remotePort}`,
    remoteWs: `ws://127.0.0.1:${remotePort}`,
    remoteHeaders,
    setDown: (down: boolean) => (down ? fs.writeFileSync(file("down"), "") : fs.rmSync(file("down"), { force: true })),
    setScreen: (text: string) => fs.writeFileSync(file("screen.txt"), text),
    async shown(port: "local" | "remote"): Promise<DeskSnapshot> {
      const res = await fetch(`${port === "local" ? localBase : `http://127.0.0.1:${remotePort}`}/api/snapshot`, {
        headers: port === "local" ? {} : remoteHeaders,
      });
      return (await res.json()) as DeskSnapshot;
    },
  };
}

const texts = (space: Space | undefined) => (space?.feed ?? []).map((i) => i.text);

describe("a failed Herdr read", () => {
  it("keeps the last good Spaces on screen, marked offline, on both listeners, and recovers", async () => {
    const desk = await startDesk();
    desk.appendFeed("m2", "arrived between two reads");
    expect(desk.local.refreshFeedForSpaces!([desk.key])).toBe(true);

    desk.setDown(true);
    await desk.refresh();
    for (const port of ["local", "remote"] as const) {
      const snap = await desk.shown(port);
      expect(snap.herdrOnline).toBe(false);
      expect(snap.herdrError).toBeTruthy();
      expect(snap.telemetry.techStats?.herdrOnline).toBe(false);
      expect(snap.spaces.map((s) => s.label)).toEqual(["ALPHA"]);
      expect(texts(snap.spaces[0])).toEqual(["first", "arrived between two reads"]);
    }

    desk.setDown(false);
    await desk.refresh();
    const back = await desk.shown("local");
    expect(back.herdrOnline).toBe(true);
    expect(back.herdrError).toBeNull();
    expect(back.spaces).toHaveLength(1);
  });

  it("clears the Spaces once the last good read is more than 20 s old", async () => {
    const desk = await startDesk();
    desk.setDown(true);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start + 19_000 });
    expect((await desk.refresh()).spaces).toHaveLength(1);
    vi.setSystemTime(start + 21_000);
    expect((await desk.refresh()).spaces).toHaveLength(0);
    expect((await desk.shown("remote")).spaces).toHaveLength(0);
  });

  it("acts on nothing while the Spaces on screen are stale: no queue drain, no remote send, no new feed text", async () => {
    const desk = await startDesk();
    const queue = (text: string) =>
      fetch(`${desk.localBase}/api/spaces/${desk.key}/queue`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: desk.localBase },
        body: JSON.stringify({ text, requestId: `q-${text}` }),
      });
    expect(((await (await queue("next task")).json()) as { queued: boolean }).queued).toBe(true);

    desk.setDown(true);
    await desk.refresh();
    expect(desk.local.getSnapshot().spaces).toEqual([]);
    const remoteSend = await fetch(`${desk.remoteBase}/api/prompt`, {
      method: "POST",
      headers: { ...desk.remoteHeaders, Origin: "https://desk.example.ts.net", "Content-Type": "application/json" },
      body: JSON.stringify({ paneId: "w1A:p1", text: "hello", requestId: "r1" }),
    });
    expect(remoteSend.status).toBe(403);
    // Whether this pane is still public is unknown, so text written meanwhile waits for a good read.
    desk.appendFeed("m2", "written while offline");
    expect(desk.local.refreshFeedForSpaces!([desk.key])).toBe(false);
    expect(texts((await desk.shown("remote")).spaces[0])).toEqual(["first"]);
    expect(desk.calls()).not.toContain("agent prompt");

    // The pane finished during the outage: the queue still sees working -> idle and sends once.
    desk.writeFleet({ status: "idle" });
    desk.setDown(false);
    await desk.refresh();
    expect(await until(() => desk.calls().includes("agent prompt"))).toBe(true);
    expect(desk.calls().match(/agent prompt/g)).toHaveLength(1);
  });

  it("pauses a remote terminal instead of closing it, and seals it if the pane turned private meanwhile", async () => {
    const desk = await startDesk();
    const ws = new WebSocket(`${desk.remoteWs}/api/terminal/w1A:p1/ws?format=text`, { headers: desk.remoteHeaders });
    const got: Array<Record<string, unknown>> = [];
    let closeCode: number | null = null;
    ws.on("message", (raw) => got.push(JSON.parse(raw.toString()) as Record<string, unknown>));
    ws.on("close", (code) => (closeCode = code));
    cleanup.push(() => ws.terminate());
    const sees = (text: string) => got.some((m) => String(m.lines ?? "").includes(text));
    expect(await until(() => sees("screen one"))).toBe(true);

    desk.setDown(true);
    await desk.refresh();
    desk.setScreen("screen two\n");
    ws.send(JSON.stringify({ type: "input", text: "x" }));
    expect(await until(() => got.some((m) => m.type === "input_result"))).toBe(true);
    expect(got.find((m) => m.type === "input_result")?.ok).toBe(false);
    await new Promise((r) => setTimeout(r, 700));
    expect(sees("screen two")).toBe(false);
    expect(desk.calls()).not.toContain("send-text");
    expect(closeCode).toBeNull();

    desk.setDown(false);
    await desk.refresh();
    expect(await until(() => sees("screen two"))).toBe(true);

    desk.setDown(true);
    await desk.refresh();
    desk.setScreen("sealed screen\n");
    desk.writeFleet({ cwd: desk.sealed });
    desk.setDown(false);
    await desk.refresh();
    expect(await until(() => closeCode !== null)).toBe(true);
    expect(closeCode).toBe(4403);
    expect(sees("sealed screen")).toBe(false);
  });
});
