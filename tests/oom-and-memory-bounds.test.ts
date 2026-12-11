import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { DeskSnapshot } from "@desk-v2/schema";
import {
  buildDemoFixture,
  clearLiveAgyTokenScanCache,
  computeTechStats,
  createDeskServer,
  createMemoryMonitor,
  createSpaceStateTracker,
  createSqliteEventStore,
  createStaleAgyGuard,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeNativeFeedReader,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  MAX_EVENT_TEXT,
  MAX_FEED_FILE_BYTES,
  MAX_QUEUE_FILE_BYTES,
  parseQueueJson,
  readProcessMemoryStats,
  redactSnapshotForRemote,
  scanLiveAgyDayTokensStreamingAsync,
  setBoundedMapEntry,
  truncateEventText,
  type DeskServerHandle,
} from "@desk-v2/server";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  clearLiveAgyTokenScanCache();
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupHandles.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  stepMs = 20
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

async function makeTestServer(
  opts: {
    wsHeartbeatMs?: number;
    wsMaxPushClients?: number;
    wsMaxPushBufferedBytes?: number;
    wsMaxPushConsecutiveDrops?: number;
  } = {}
): Promise<{ srv: DeskServerHandle; port: number; base: string }> {
  const fixture = buildDemoFixture();
  const store = createSqliteEventStore(":memory:");
  const seatsDir = makeTempDir("desk-seats-");
  const cfg = await Effect.runPromise(loadConfig({ port: 0, seatsDir }));
  const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
  const herdr = makeHerdrAdapter({
    deskV1StateDir: cfg.deskV1StateDir,
    seatsDir: cfg.seatsDir,
    scratchDir: cfg.scratchDir,
    userName: "Alice",
    store,
    fixture,
  });
  const askJake = makeAskJakeAdapter({
    deskV1StateDir: cfg.deskV1StateDir,
    store,
    fixtureDecisions: fixture.decisions,
  });
  const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });

  let srvRef: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    getSnapshot: () => srvRef!.getSnapshot(),
    herdr,
    askJake,
  });

  const srv = createDeskServer(
    { cfg, guard, store, herdr, askJake, rollover, voice },
    {
      portKind: "local",
      pollMs: 0,
      wsHeartbeatMs: opts.wsHeartbeatMs ?? 0,
      wsMaxPushClients: opts.wsMaxPushClients,
      wsMaxPushBufferedBytes: opts.wsMaxPushBufferedBytes,
      wsMaxPushConsecutiveDrops: opts.wsMaxPushConsecutiveDrops,
    }
  );
  srvRef = srv;
  await srv.refreshSnapshot();
  const port = await listenServer(srv.server);
  cleanupHandles.push(async () => {
    await srv.close();
    store.close();
  });
  return { srv, port, base: `http://127.0.0.1:${port}` };
}

function openRawSilentWsSocket(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      const key = crypto.randomBytes(16).toString("base64");
      socket.write(
        [
          "GET /api/ws HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Origin: http://127.0.0.1:${port}`,
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n")
      );
    });
    let headerBuf = "";
    const onData = (chunk: Buffer) => {
      headerBuf += chunk.toString("latin1");
      if (headerBuf.includes("\r\n\r\n")) {
        socket.off("data", onData);
        if (!headerBuf.startsWith("HTTP/1.1 101")) {
          socket.destroy();
          reject(new Error(`WS upgrade failed: ${headerBuf.split("\r\n")[0]}`));
          return;
        }
        // Pause reading so kernel TCP receive buffer fills and never replies to pings
        socket.pause();
        resolve(socket);
      }
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });
}

describe("OOM root-cause fixes & bounded memory guarantees", () => {
  it("terminates stalled /api/ws clients on backpressure while healthy clients keep receiving UTF-8 text snapshots", async () => {
    const { srv, port, base } = await makeTestServer({
      wsHeartbeatMs: 0,
      wsMaxPushBufferedBytes: 2048,
      wsMaxPushConsecutiveDrops: 3,
    });

    // Connect 1 healthy WebSocket client
    const healthyMessages: Array<{ isBinary: boolean; text: string }> = [];
    const healthyWs = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
      headers: { Origin: base },
    });
    cleanupHandles.push(() => {
      try {
        healthyWs.terminate();
      } catch {
        // ignore
      }
    });
    healthyWs.on("message", (data, isBinary) => {
      healthyMessages.push({ isBinary, text: data.toString("utf8") });
    });
    await new Promise<void>((resolve, reject) => {
      healthyWs.once("open", () => resolve());
      healthyWs.once("error", reject);
    });

    // Connect 1 stalled raw socket that pauses TCP reads so server send buffer backs up
    const stalledSock = await openRawSilentWsSocket(port);
    cleanupHandles.push(() => {
      try {
        stalledSock.destroy();
      } catch {
        // ignore
      }
    });

    expect(await waitForCondition(() => srv.getWsClientCount() === 2)).toBe(true);

    // Push large snapshots with non-ASCII glyphs (·, ✓, ●) until stalled client trips backpressure
    const baseSnap = srv.getSnapshot();
    const paddedText = "Status ✓ · ● " + "x".repeat(16_000);
    const heavySnap = {
      ...baseSnap,
      spaces: baseSnap.spaces.map((s, idx) =>
        idx === 0
          ? {
              ...s,
              feed: Array.from({ length: 12 }, (_, i) => ({
                id: `heavy-${i}`,
                paneId: s.primaryPaneId,
                role: "assistant" as const,
                text: `${paddedText} #${i}`,
                at: new Date().toISOString(),
                local: false,
              })),
            }
          : s
      ),
    };

    for (let i = 0; i < 60 && srv.getWsClientCount() > 1; i++) {
      srv.pushExternalSnapshot({
        ...heavySnap,
        generatedAt: Date.now() + i,
        spaces: heavySnap.spaces.map((s, idx) =>
          idx === 0 ? { ...s, summary: `Heavy stream tick #${i}` } : s
        ),
      });
      await new Promise((r) => setTimeout(r, 5));
    }

    // Stalled client must be evicted cleanly, leaving only the healthy client with zero backlog
    expect(await waitForCondition(() => srv.getWsClientCount() === 1, 2000)).toBe(true);
    expect(await waitForCondition(() => srv.getMaxWsBufferedBytes() <= 2048, 2000)).toBe(true);

    // Healthy client received text frames (opcode 0x1, isBinary === false) with valid UTF-8 JSON
    expect(await waitForCondition(() => healthyMessages.length >= 2, 2000)).toBe(true);
    for (const msg of healthyMessages) {
      expect(msg.isBinary).toBe(false);
      const parsed = JSON.parse(msg.text) as { type: string; snapshot: { spaces: Array<{ feed: Array<{ text: string }> }> } };
      expect(parsed.type).toBe("snapshot");
    }
    const lastParsed = JSON.parse(healthyMessages[healthyMessages.length - 1]!.text) as {
      snapshot: { spaces: Array<{ feed: Array<{ text: string }> }> };
    };
    expect(lastParsed.snapshot.spaces[0]?.feed[0]?.text).toContain("Status ✓ · ●");
  });

  it("terminates half-open /api/ws clients that ignore ping/pong heartbeats while keeping responsive clients alive", async () => {
    const { srv, port, base } = await makeTestServer({
      wsHeartbeatMs: 60,
    });

    const healthyWs = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
      headers: { Origin: base },
    });
    cleanupHandles.push(() => {
      try {
        healthyWs.terminate();
      } catch {
        // ignore
      }
    });
    await new Promise<void>((resolve, reject) => {
      healthyWs.once("open", () => resolve());
      healthyWs.once("error", reject);
    });

    const halfOpenSock = await openRawSilentWsSocket(port);
    cleanupHandles.push(() => {
      try {
        halfOpenSock.destroy();
      } catch {
        // ignore
      }
    });

    expect(await waitForCondition(() => srv.getWsClientCount() === 2)).toBe(true);
    // After ~2 heartbeat ticks (120-240ms), unresponsive socket is terminated, healthy ws remains open
    expect(await waitForCondition(() => srv.getWsClientCount() === 1, 1500)).toBe(true);
    expect(healthyWs.readyState).toBe(WebSocket.OPEN);
  });

  it("caps concurrent /api/ws push clients with HTTP 503", async () => {
    const { port, base } = await makeTestServer({
      wsMaxPushClients: 2,
    });

    const openClient = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, { headers: { Origin: base } });
        cleanupHandles.push(() => {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        });
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      });

    await openClient();
    await openClient();

    const rejectedStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, { headers: { Origin: base } });
      ws.on("error", () => {
        // Expected when aborting a rejected upgrade response
      });
      ws.once("unexpected-response", (_req, res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        res.destroy();
        resolve(status);
      });
      ws.once("open", () => {
        ws.terminate();
        reject(new Error("expected 3rd client to be rejected"));
      });
    });
    expect(rejectedStatus).toBe(503);
  });

  it("streams Antigravity transcript.jsonl line-by-line, skips >1 MB lines, handles split UTF-8, and caches unchanged files", async () => {
    const brainDir = makeTempDir("desk-live-agy-");
    const logsDir = path.join(brainDir, "conv-stream-1", ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tPath = path.join(logsDir, "transcript.jsonl");

    const dayIso = "2026-12-06";
    const ts1 = "2026-12-06T12:00:00.000Z";
    const ts2 = "2026-12-06T12:05:00.000Z";

    // Build a file that spans multiple 64 KB chunks with multi-byte UTF-8 and a 1.5 MB oversized line
    const padLine = JSON.stringify({ type: "SYSTEM_MESSAGE", content: "✓".repeat(30_000) });
    const hugeLine = JSON.stringify({ type: "TOOL_OUTPUT", blob: "A".repeat(1_500_000) });
    const turn1 = JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      created_at: ts1,
      input_tokens: 1200,
      output_tokens: 300,
    });
    const turn1Dup = JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      created_at: ts1,
      input_tokens: 9999,
      output_tokens: 9999,
    });
    const turn2 = JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 2,
      created_at: ts2,
      input_tokens: 2000,
      output_tokens: 500,
    });

    fs.writeFileSync(tPath, [padLine, turn1, turn1Dup, hugeLine, padLine, turn2].join("\n") + "\n", "utf8");
    const mtime = new Date("2026-12-06T12:10:00.000Z");
    fs.utimesSync(tPath, mtime, mtime);

    const [r1, r2] = await Promise.all([
      scanLiveAgyDayTokensStreamingAsync(brainDir, dayIso),
      scanLiveAgyDayTokensStreamingAsync(brainDir, dayIso),
    ]);
    expect(r1).toEqual({ total: 4000, turns: 2 });
    expect(r2).toEqual({ total: 4000, turns: 2 });

    // Append a 3rd turn -> cache invalidates cleanly via size/mtime change
    const turn3 = JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 3,
      created_at: "2026-12-06T12:15:00.000Z",
      input_tokens: 500,
      output_tokens: 250,
    });
    fs.appendFileSync(tPath, turn3 + "\n", "utf8");
    const r3 = await scanLiveAgyDayTokensStreamingAsync(brainDir, dayIso);
    expect(r3).toEqual({ total: 4750, turns: 3 });
  });

  it("enforces bounded tail reads and size-triggered atomic trim on oversized feed files", async () => {
    const tmp = makeTempDir("desk-feed-bounds-");
    const stateDir = path.join(tmp, "state");
    const deskV1Dir = path.join(tmp, "v1");
    const homeDir = path.join(tmp, "home");
    fs.mkdirSync(path.join(stateDir, "feeds"), { recursive: true });
    fs.mkdirSync(deskV1Dir, { recursive: true });

    const spaceKey = "space-oversized";
    const feedPath = path.join(stateDir, "feeds", `${spaceKey}.jsonl`);
    // Pre-populate > 2 MiB feed file with only 250 unique IDs (would previously bypass TRIM_THRESHOLD_LINES=1400)
    const bigPayload = "y".repeat(10_000);
    const seedLines: string[] = [];
    for (let i = 0; i < 240; i++) {
      seedLines.push(
        JSON.stringify({
          id: `agy:sess1:a-${i}`,
          paneId: "w1A:p1",
          role: "assistant",
          text: `${bigPayload}-${i}`,
          at: new Date(Date.now() - (240 - i) * 1000).toISOString(),
          local: false,
        })
      );
    }
    fs.writeFileSync(feedPath, seedLines.join("\n") + "\n", "utf8");
    expect(fs.statSync(feedPath).size).toBeGreaterThan(MAX_FEED_FILE_BYTES);

    // Create a live agy transcript with 1 new message so syncFromPanes appends & triggers size trim
    const sessionId = "sess-trim-1";
    const logsDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 999,
        created_at: new Date().toISOString(),
        content: "Final compact message triggering size trim",
      }) + "\n",
      "utf8"
    );

    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());
    const reader = makeNativeFeedReader({ stateDir, deskV1StateDir: deskV1Dir, store, homeDir });
    cleanupHandles.push(() => reader.stop?.());

    const written = await reader.syncFromPanes([
      {
        spaceKey,
        paneId: "w1A:p1",
        agent: "agy",
        sessionId,
        cwd: tmp,
        local: false,
      },
    ]);
    expect(written).toBe(true);
    const afterSize = fs.statSync(feedPath).size;
    expect(afterSize).toBeLessThan(MAX_FEED_FILE_BYTES);

    // Verify truncateEventText detaches oversized strings cleanly
    const giant = "z".repeat(MAX_EVENT_TEXT * 3);
    const truncated = truncateEventText(giant);
    expect(truncated.length).toBeLessThanOrEqual(MAX_EVENT_TEXT);
  });

  it("bounds askJake queue.json file size and caps historical closed decisions", async () => {
    const decisions: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 150; i++) {
      decisions.push({
        id: `A-${i}`,
        space: "TEST",
        status: "answered",
        question: "q".repeat(5000),
        text: "t".repeat(9000),
        answer: "a".repeat(6000),
      });
    }
    decisions.push({ id: "OPEN-1", space: "TEST", status: "open", question: "Still open?" });

    const parsed = parseQueueJson({ decisions });
    expect(parsed.some((d) => d.id === "OPEN-1")).toBe(true);
    expect(parsed.filter((d) => d.status !== "open").length).toBe(100);
    expect(parsed.find((d) => d.id === "A-149")?.question.length).toBeLessThanOrEqual(2000);
    expect(parsed.find((d) => d.id === "A-149")?.text.length).toBeLessThanOrEqual(4000);

    // Oversized queue.json (> 2 MiB) is refused safely without throwing
    const tmp = makeTempDir("desk-queue-oversized-");
    const queuePath = path.join(tmp, "queue.json");
    fs.writeFileSync(queuePath, " ".repeat(MAX_QUEUE_FILE_BYTES + 1024), "utf8");
    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());
    const askJake = makeAskJakeAdapter({ deskV1StateDir: tmp, store });
    const res = await Effect.runPromise(askJake.readDecisions());
    expect(res).toEqual([]);
  });

  it("keeps LRU maps, SpaceStateTracker, and StaleAgyGuard bounded across repeated poll cycles", () => {
    const lru = new Map<string, number>();
    for (let i = 0; i < 1000; i++) {
      setBoundedMapEntry(lru, `k-${i}`, i, 64);
    }
    expect(lru.size).toBe(64);
    expect(lru.has("k-0")).toBe(false);
    expect(lru.has("k-999")).toBe(true);

    // SpaceStateTracker prunes dead panes from toolBufferByPane across cycles
    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());
    const tracker = createSpaceStateTracker({ store });
    for (let i = 0; i < 400; i++) {
      tracker.recordToolStats(`s-${i}`, `w1:p${i}`, {
        toolCount: 1,
        toolKeys: [`k-${i}`],
        files: ["a.ts"],
        linesAdded: 1,
        linesRemoved: 0,
        hasDiffStats: true,
        hasPrivatePath: false,
        atMs: Date.now(),
      });
    }
    const fixture = buildDemoFixture();
    const applied = tracker.applyToSpaces(fixture.spaces);
    expect(applied.length).toBe(fixture.spaces.length);

    // StaleAgyGuard prunes closed panes during applyToSpaces even when needsWork is false
    const guard = createStaleAgyGuard({
      enabled: true,
      statBinary: () => ({ inode: "123", mtimeMs: 1000, realPath: "/bin/agy" }),
      isPidAlive: () => true,
      execFile: async (_file, args) => {
        if (args[0] === "pane") {
          return { stdout: JSON.stringify({ foreground_processes: [{ pid: 999, name: "agy" }] }), stderr: "" };
        }
        return { stdout: "p999\nftxt\ni123\nn/bin/agy\n", stderr: "" };
      },
    });
    const spaceWithOneAgy = {
      ...fixture.spaces[0]!,
      panes: [
        {
          ...fixture.spaces[0]!.panes[0]!,
          paneId: "w9A:p1",
          agent: "agy" as const,
          status: "idle" as const,
          model: "Gemini 4 Neon",
        },
      ],
    };
    const spaceWithDifferentPane = {
      ...fixture.spaces[0]!,
      panes: [
        {
          ...fixture.spaces[0]!.panes[0]!,
          paneId: "w9A:p2",
          agent: "claude" as const,
          status: "idle" as const,
        },
      ],
    };
    // Seed cache via scanSpaces, then verify applyToSpaces prunes w9A:p1 when only w9A:p2 is live
    return guard.scanSpaces([spaceWithOneAgy]).then(() => {
      expect(guard.getCachedResult("w9A:p1")).not.toBeNull();
      guard.applyToSpaces([spaceWithDifferentPane]);
      expect(guard.getCachedResult("w9A:p1")).toBeNull();
    });
  });

  it("exposes heap/RSS stats on /api/health and techStats and logs throttled memory warnings", async () => {
    const { srv, base } = await makeTestServer();
    const healthRes = await fetch(`${base}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      memory: {
        rssMb: number;
        heapUsedMb: number;
        heapTotalMb: number;
        heapLimitMb: number;
        heapPct: number;
        externalMb: number;
        arrayBuffersMb: number;
      };
    };
    expect(health.ok).toBe(true);
    expect(health.memory.rssMb).toBeGreaterThan(0);
    expect(health.memory.heapUsedMb).toBeGreaterThan(0);
    expect(health.memory.heapLimitMb).toBeGreaterThan(0);
    expect(health.memory.heapPct).toBeGreaterThanOrEqual(0);
    expect(health.memory.heapPct).toBeLessThanOrEqual(100);

    // Snapshot & remote-redacted snapshot carry serverHeapUsedMb / serverHeapLimitMb and pass Schema
    const snap = srv.getSnapshot();
    expect(snap.telemetry.techStats?.serverHeapUsedMb).toBeGreaterThan(0);
    expect(snap.telemetry.techStats?.serverHeapLimitMb).toBeGreaterThan(0);
    expect(Schema.decodeUnknownEither(DeskSnapshot)(snap)._tag).toBe("Right");
    const remoteSnap = redactSnapshotForRemote(snap);
    expect(remoteSnap.telemetry.techStats?.serverHeapUsedMb).toBeGreaterThan(0);
    expect(Schema.decodeUnknownEither(DeskSnapshot)(remoteSnap)._tag).toBe("Right");

    const tech = computeTechStats({
      startedAtMs: Date.now() - 10_000,
      serverGitSha: "77cf8a5",
      localWsClients: 1,
      remoteWsClients: 0,
      pairedDeviceCount: 2,
      snapshotRefreshMs: 12,
      spaces: [],
      herdrOnline: true,
      voiceEngine: "native_cli",
      activeVoiceSessions: 0,
    });
    expect(tech.serverHeapUsedMb).toBeGreaterThan(0);
    expect(tech.serverHeapLimitMb).toBeGreaterThan(0);

    // Memory monitor throttles warnings and escalates immediately on critical heap pressure
    let nowMs = 1_000_000;
    let fakeHeapPct = 55;
    const warnings: string[] = [];
    const monitor = createMemoryMonitor({
      intervalMs: 0,
      warnHeapPct: 50,
      warnHeapMb: 1024,
      criticalHeapPct: 75,
      warnCooldownMs: 300_000,
      clock: () => nowMs,
      readStats: () => ({
        ...readProcessMemoryStats(),
        heapUsedMb: fakeHeapPct * 40,
        heapLimitMb: 4096,
        heapPct: fakeHeapPct,
      }),
      getDiagnostics: () => ({ localWsClients: 1, remoteWsClients: 1, maxWsBufferedBytes: 12345 }),
      onWarn: (line) => warnings.push(line),
    });
    cleanupHandles.push(() => monitor.stop());

    monitor.checkNow();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("WARN V8 heap pressure");
    expect(warnings[0]).toContain("maxWsBufferedBytes");

    // Within cooldown -> suppressed
    nowMs += 60_000;
    monitor.checkNow();
    expect(warnings.length).toBe(1);

    // Escalation to critical -> logs immediately even within cooldown
    fakeHeapPct = 80;
    monitor.checkNow();
    expect(warnings.length).toBe(2);
    expect(warnings[1]).toContain("CRITICAL V8 heap pressure");
  });
});
