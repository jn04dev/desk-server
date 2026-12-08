import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDemoFixture,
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

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

async function listenPort(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

describe("POST /api/spaces/reorder", () => {
  it("reorders fixture Spaces cleanly, preserves omitted live Spaces, and refuses invalid/unknown/duplicate workspaceIds", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-reorder-"));
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const demo = buildDemoFixture();
    const store = createSqliteEventStore(":memory:");
    const cfg = await Effect.runPromise(loadConfig({ port: 0 }));
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      store,
      fixture: demo,
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: tmpDir, store, fixtureDecisions: [] });
    const rollover = makeRolloverAdapter({ seatsDir: tmpDir, store, fixtureMode: true });
    let srvRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
    });
    const pre = http.createServer();
    const port = await listenPort(pre);
    await new Promise<void>((r) => pre.close(() => r()));
    const guard = makeSecurityGuard({ localPort: port, devOrigins: [], tailnet: cfg.tailnet });
    const srv = createDeskServer(
      { cfg: { ...cfg, port }, guard, store, herdr, askJake, rollover, voice },
      { portKind: "local", pollMs: 0 }
    );
    srvRef = srv;
    await srv.refreshSnapshot();
    await new Promise<void>((resolve, reject) => {
      srv.server.once("error", reject);
      srv.server.listen(port, "127.0.0.1", () => resolve());
    });
    cleanupHandles.push(async () => {
      await srv.close();
      store.close();
    });

    const base = `http://127.0.0.1:${port}`;
    const initialIds = srv.getSnapshot().spaces.map((s) => s.workspaceId);
    expect(initialIds.length).toBeGreaterThanOrEqual(3);

    // Invalid empty list -> 400
    const badEmpty = await fetch(`${base}/api/spaces/reorder`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ workspaceIds: [] }),
    });
    expect(badEmpty.status).toBe(400);

    // Duplicate IDs -> 400
    const badDup = await fetch(`${base}/api/spaces/reorder`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ workspaceIds: [initialIds[0], initialIds[0]] }),
    });
    expect(badDup.status).toBe(400);

    // Unknown or DESK workspaceId -> 400
    const badUnknown = await fetch(`${base}/api/spaces/reorder`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ workspaceIds: ["w999"] }),
    });
    expect(badUnknown.status).toBe(400);

    // Valid full reorder (reversed) -> 200 and snapshot immediately reflects new order + sequential numbers
    const reversed = [...initialIds].reverse();
    const okRes = await fetch(`${base}/api/spaces/reorder`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ workspaceIds: reversed }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ ok: true, workspaceIds: reversed });

    const snapAfter = srv.getSnapshot();
    expect(snapAfter.spaces.map((s) => s.workspaceId)).toEqual(reversed);
    expect(snapAfter.spaces.map((s) => s.number)).toEqual(reversed.map((_, i) => i + 1));

    // Partial reorder preserves omitted live Spaces at the end
    const partial = [initialIds[1]!, initialIds[0]!];
    const partialRes = await fetch(`${base}/api/spaces/reorder`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ workspaceIds: partial }),
    });
    expect(partialRes.status).toBe(200);
    const partialBody = (await partialRes.json()) as { ok: boolean; workspaceIds: string[] };
    expect(partialBody.ok).toBe(true);
    expect(partialBody.workspaceIds.slice(0, 2)).toEqual(partial);
    expect(partialBody.workspaceIds.length).toBe(initialIds.length);
  });

  it("invokes ff-herdr-order workspace-order with validated workspace IDs in live mode", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-reorder-live-"));
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const callsLog = path.join(tmpDir, "order-calls.jsonl");
    const fakeOrderBin = path.join(tmpDir, "fake-order.mjs");
    fs.writeFileSync(
      fakeOrderBin,
      `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log("Ordered workspaces");
`,
      { mode: 0o700 }
    );
    fs.chmodSync(fakeOrderBin, 0o700);

    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      store,
      herdrOrderBin: fakeOrderBin,
    });

    const res = await Effect.runPromise(
      herdr.reorderSpaces(["w3A", "w2D", "w3D"], { liveWorkspaceIds: ["w2D", "w3D", "w3A"] })
    );
    expect(res.ok).toBe(true);
    expect(res.workspaceIds).toEqual(["w3A", "w2D", "w3D"]);

    const logged = fs
      .readFileSync(callsLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    expect(logged).toEqual([["workspace-order", "w3A", "w2D", "w3D"]]);
  });
});
