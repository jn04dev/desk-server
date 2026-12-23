import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  createDeskServer,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskServerHandle,
} from "@desk-v2/server";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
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

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Desk with polling off and one live terminal, over a stand-in `herdr` that echoes typed text. */
async function openTerminal() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-term-refresh-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name: string) => path.join(dir, name);
  const pane = { pane_id: "w1A:p1", workspace_id: "w1A", agent: "claude", agent_status: "idle" };
  fs.writeFileSync(
    file("snap.json"),
    JSON.stringify({
      result: {
        snapshot: {
          workspaces: [{ workspace_id: "w1A", number: 1, label: "ALPHA", focused: true, tab_count: 1 }],
          tabs: [{ tab_id: "w1A:t1", workspace_id: "w1A" }],
          panes: [{ ...pane, tab_id: "w1A:t1", title: "Alpha lead", cwd: dir, focused: true }],
          agents: [pane],
        },
      },
    })
  );
  fs.writeFileSync(file("screen"), "$ ");
  fs.writeFileSync(
    file("herdr"),
    `#!/bin/sh
echo "$1 $2" >> "${file("calls.log")}"
case "$1 $2" in
  "api snapshot") cat "${file("snap.json")}" ;;
  "pane read") cat "${file("screen")}" ;;
  "pane send-text") for text; do :; done; printf '%s' "$text" >> "${file("screen")}" ;;
esac
`,
    { mode: 0o755 }
  );
  const fleetReads = () =>
    fs.readFileSync(file("calls.log"), "utf8").split("\n").filter((l) => l === "api snapshot").length;

  const store = createSqliteEventStore(":memory:");
  const base = { deskV1StateDir: dir, stateDir: dir, seatsDir: dir, scratchDir: dir };
  const pre = http.createServer();
  const port = await listen(pre);
  await new Promise<void>((r) => pre.close(() => r()));
  const cfg = { ...(await Effect.runPromise(loadConfig(base))), port };
  const herdr = makeHerdrAdapter({ ...base, userName: "Alice", store, herdrBin: file("herdr"), homeDir: dir });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: dir, store, fixtureDecisions: [] });
  let desk!: DeskServerHandle;
  const voice = makeVoiceService({ cfg: cfg.voice, userName: "Alice", getSnapshot: () => desk.getSnapshot(), herdr, askJake });
  desk = createDeskServer(
    {
      cfg,
      guard: makeSecurityGuard({ localPort: port, devOrigins: [], tailnet: cfg.tailnet }),
      store,
      herdr,
      askJake,
      rollover: makeRolloverAdapter({ seatsDir: dir, store, fixtureMode: true }),
      voice,
    },
    { portKind: "local", pollMs: 0, wsHeartbeatMs: 0 }
  );
  await desk.refreshSnapshot();
  await listen(desk.server, port);
  cleanup.push(async () => {
    await desk.close();
    store.close();
  });

  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminal/w1A:p1/ws`, {
    headers: { Origin: `http://127.0.0.1:${port}` },
  });
  const messages: Array<{ type: string; ok?: boolean; lines?: string }> = [];
  ws.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
  await until(() => messages.some((m) => m.type === "terminal"));
  const before = fleetReads();
  return {
    ws,
    accepted: () => messages.filter((m) => m.type === "input_result" && m.ok).length,
    screen: () => messages.filter((m) => m.type === "terminal").at(-1)?.lines ?? "",
    refreshes: () => fleetReads() - before,
    type: (text: string) => ws.send(JSON.stringify({ type: "input", text })),
  };
}

describe("fleet refresh while typing in a live terminal", () => {
  it("echoes every key at once but reads the fleet once, when the typing pauses", async () => {
    const t = await openTerminal();
    const word = "abcdefghijklmnop";
    for (const [i, key] of [...word].entries()) {
      t.type(key);
      expect(await until(() => t.screen().endsWith(word.slice(0, i + 1)), 1000)).toBe(true);
      await pause(40);
    }
    expect(t.accepted()).toBe(word.length);
    expect(t.refreshes()).toBe(0);
    expect(await until(() => t.refreshes() === 1, 1500)).toBe(true);
    await pause(600);
    expect(t.refreshes()).toBe(1);
  });

  it("still refreshes when the terminal closes right after the last key", async () => {
    const t = await openTerminal();
    t.type("y");
    expect(await until(() => t.accepted() === 1, 1000)).toBe(true);
    t.ws.close();
    expect(await until(() => t.refreshes() === 1, 1500)).toBe(true);
  });
});
