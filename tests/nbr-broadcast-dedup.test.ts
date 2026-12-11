import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  DeskSnapshot,
  EMPTY_FLEET_TELEMETRY,
  type DecisionCard,
  type DeskSnapshot as DeskSnapshotType,
  type FleetTelemetry,
  type PermissionPrompt,
  type Space,
  type VoiceEngineStatus,
} from "@desk-v2/schema";
import {
  buildDemoFixture,
  computeSnapshotSemanticHash,
  createDeskServer,
  createLiveVoicePaneTailer,
  createSecuritySettingsController,
  createSnapshotBroadcastTracker,
  createSqliteEventStore,
  DEFAULT_VOLATILE_TELEMETRY_THROTTLE_MS,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  redactSnapshotForRemote,
  REMOTE_REDACTED_FEED_TEXT,
  type DeskServerHandle,
  type HerdrAdapterApi,
  type TailnetConfig,
} from "@desk-v2/server";

const cleanupTasks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const fn = cleanupTasks.pop();
    if (fn) await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupTasks.push(() => {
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
  timeoutMs = 2500,
  stepMs = 15
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

interface RecordedWsFrame {
  readonly bytes: number;
  readonly snapshot: DeskSnapshotType;
  readonly receivedAt: number;
}

async function connectSnapshotWs(
  url: string,
  headers: Record<string, string>,
  opts: { perMessageDeflate?: boolean } = {}
): Promise<{
  readonly ws: WebSocket;
  readonly frames: RecordedWsFrame[];
  readonly totalBytes: () => number;
  readonly waitForCount: (minCount: number, timeoutMs?: number) => Promise<boolean>;
}> {
  const frames: RecordedWsFrame[] = [];
  const ws = new WebSocket(url, { headers, perMessageDeflate: opts.perMessageDeflate ?? true });
  cleanupTasks.push(() => {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  });
  ws.on("message", (raw) => {
    const text = raw.toString("utf8");
    const parsed = JSON.parse(text) as { type?: string; snapshot?: DeskSnapshotType };
    if (parsed.type === "snapshot" && parsed.snapshot) {
      frames.push({
        bytes: Buffer.byteLength(text, "utf8"),
        snapshot: parsed.snapshot,
        receivedAt: Date.now(),
      });
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const gotInitial = await waitForCondition(() => frames.length >= 1, 2000);
  expect(gotInitial).toBe(true);
  return {
    ws,
    frames,
    totalBytes: () => frames.reduce((sum, f) => sum + f.bytes, 0),
    waitForCount: (minCount, timeoutMs = 2000) => waitForCondition(() => frames.length >= minCount, timeoutMs),
  };
}

function makeRichTelemetry(tick: number): FleetTelemetry {
  return {
    ...EMPTY_FLEET_TELEMETRY,
    updatedAt: 1_700_000_000_000 + tick * 2500,
    machines: [
      {
        label: "Mac",
        isLocal: true,
        reachable: true,
        health: "ok",
        mode: null,
        memFreeGb: 12.4,
        diskFreeGb: 200,
        floorGb: null,
        load1m: 1.1 + (tick % 7) * 0.08,
        cpus: 10,
        jobs: null,
        suites: null,
        containers: null,
        agents: {
          total: 2,
          working: 0,
          waiting: 0,
          blocked: 0,
          idle: 2,
          byKind: { agy: 1, claude: 1, codex: 0, other: 0 },
        },
        runningWork: [],
        error: null,
        ageS: tick * 3,
      },
      {
        label: "MiniA",
        isLocal: false,
        reachable: true,
        health: "ok",
        mode: "day",
        memFreeGb: 16.0,
        diskFreeGb: 400,
        floorGb: 4,
        load1m: 0.4 + (tick % 5) * 0.05,
        cpus: 8,
        jobs: 0,
        suites: 0,
        containers: 1,
        agents: {
          total: 0,
          working: 0,
          waiting: 0,
          blocked: 0,
          idle: 0,
          byKind: { agy: 0, claude: 0, codex: 0, other: 0 },
        },
        runningWork: ["1 container"],
        error: null,
        ageS: 10 + tick * 3,
      },
    ],
    gcpBurst: {
      configured: true,
      running: 0,
      stopped: 1,
      hourlyUsd: 0,
      mtdUsd: 12.5,
      capUsd: 200,
      error: null,
      ageS: 20 + tick * 3,
    },
    quotas: [
      {
        account: "g",
        label: "Neon",
        state: "ok",
        sessionPct: 18,
        sessionResetAt: "2026-12-11T05:00:00.000Z",
        weekPct: 42,
        weekResetAt: "2026-12-14T00:00:00.000Z",
        ageS: 5 + tick * 3,
        stale: false,
        reason: null,
      },
    ],
    licences: [
      {
        route: "g",
        label: "Neon",
        status: "active",
        goesTo: "primary",
        account: "own login",
        weekPct: 42,
        weekResetAt: "2026-12-14T00:00:00.000Z",
        ageS: 5 + tick * 3,
      },
    ],
    audioRoute: {
      input: "Built-in Mic",
      output: "Built-in Speakers",
      blackholeActive: false,
      updatedAt: 1_700_000_000_000 + tick * 2500,
    },
    techStats: {
      serverUptimeS: 100 + tick * 3,
      serverGitSha: "2a80f7e",
      nodeVersion: "v22.0.0",
      serverRssMb: 120.5 + (tick % 9) * 1.3,
      serverHeapUsedMb: 48.2 + (tick % 6) * 0.9,
      serverHeapLimitMb: 4096,
      localWsClients: tick % 3,
      remoteWsClients: tick % 2,
      pairedDeviceCount: 2,
      snapshotRefreshMs: 8 + (tick % 11),
      spacesTotal: 2,
      panesByAgent: { agy: 1, claude: 1, codex: 0, shell: 0, unknown: 0 },
      panesByStatus: { working: 0, blocked: 0, waiting: 0, idle: 2, stopped: 0, unknown: 0 },
      herdrOnline: true,
      voiceEngine: "native_cli",
      activeVoiceSessions: 0,
    },
  };
}

function makeBaseSnapshot(demo: ReturnType<typeof buildDemoFixture>, tick = 0): DeskSnapshotType {
  return {
    schemaVersion: "desk-v2-1",
    generatedAt: 1_700_000_000_000 + tick * 2500,
    port: 8765,
    portKind: "local",
    herdrOnline: true,
    herdrError: null,
    spaces: demo.spaces.map((s) => ({
      ...s,
      updatedAt: 1_700_000_000_000 + tick * 2500,
      panes: s.panes.map((p) => ({
        ...p,
        updatedAt: 1_700_000_000_000 + tick * 2500,
      })),
    })),
    decisions: demo.decisions,
    permissions: demo.permissions.map((perm) => ({
      ...perm,
      detectedAt: 1_700_000_000_000 + tick * 2500,
    })),
    rolloverCandidates: [],
    voice: {
      engine: "native_cli",
      label: "Voice ready",
      ready: true,
      isCloud: false,
      audioOut: "pcm16",
      hint: "Press F6 to talk",
    },
    telemetry: makeRichTelemetry(tick),
    reviewQueue: {
      openCount: 1,
      highPriorityCount: 1,
      items: [
        {
          id: "auto-blk-1",
          title: "Alpha: approval needed",
          subtitle: "claude · w1:p1",
          kind: "blocker",
          source: "auto_blocker",
          status: "open",
          priority: "high",
          spaceId: "w1",
          spaceLabel: "Alpha",
          linkPath: null,
          updatedAt: new Date(1_700_000_000_000 + tick * 2500).toISOString(),
          local: false,
        },
      ],
    },
    security: {
      localLockMode: "off",
      requireBiometricStepUp: false,
      revision: 1,
    },
  };
}

describe("NBR PR2: snapshot semantic hash & broadcast deduplication", () => {
  it("produces identical semantic hashes across volatile-only field mutations and distinct hashes on every semantic mutation", () => {
    const demo = buildDemoFixture();
    const snap0 = makeBaseSnapshot(demo, 0);
    const snap1 = makeBaseSnapshot(demo, 1);
    const snap24 = makeBaseSnapshot(demo, 24);

    // Volatile-only fields changed across ticks 0 -> 1 -> 24
    expect(snap0.generatedAt).not.toBe(snap24.generatedAt);
    expect(snap0.telemetry.techStats?.serverUptimeS).not.toBe(snap24.telemetry.techStats?.serverUptimeS);
    expect(snap0.telemetry.techStats?.serverRssMb).not.toBe(snap24.telemetry.techStats?.serverRssMb);
    expect(snap0.telemetry.techStats?.snapshotRefreshMs).not.toBe(snap24.telemetry.techStats?.snapshotRefreshMs);

    const h0 = computeSnapshotSemanticHash(snap0);
    expect(computeSnapshotSemanticHash(snap1)).toBe(h0);
    expect(computeSnapshotSemanticHash(snap24)).toBe(h0);

    // Meaningful semantic changes MUST change the hash immediately:
    // 1. New feed item
    const withNewFeed: DeskSnapshotType = {
      ...snap0,
      spaces: snap0.spaces.map((s, i) =>
        i === 0
          ? {
              ...s,
              feed: [
                ...s.feed,
                {
                  id: "new-msg-1",
                  paneId: s.primaryPaneId,
                  role: "assistant",
                  text: "Build passed on MiniA",
                  at: "2026-12-10T12:00:00.000Z",
                  local: false,
                },
              ],
            }
          : s
      ),
    };
    expect(computeSnapshotSemanticHash(withNewFeed)).not.toBe(h0);

    // 2. Edited feed item
    const withEditedFeed: DeskSnapshotType = {
      ...snap0,
      spaces: snap0.spaces.map((s, i) =>
        i === 0 && s.feed.length > 0
          ? {
              ...s,
              feed: s.feed.map((f, j) => (j === 0 ? { ...f, text: `${f.text} (edited)` } : f)),
            }
          : s
      ),
    };
    expect(computeSnapshotSemanticHash(withEditedFeed)).not.toBe(h0);

    // 3. Space status change
    const withStatusChange: DeskSnapshotType = {
      ...snap0,
      spaces: snap0.spaces.map((s, i) => (i === 0 ? { ...s, status: "blocked" } : s)),
    };
    expect(computeSnapshotSemanticHash(withStatusChange)).not.toBe(h0);

    // 4. Pane change
    const withPaneChange: DeskSnapshotType = {
      ...snap0,
      spaces: snap0.spaces.map((s, i) =>
        i === 0
          ? {
              ...s,
              panes: s.panes.map((p, j) => (j === 0 ? { ...p, ctxPct: (p.ctxPct ?? 0) + 12 } : p)),
            }
          : s
      ),
    };
    expect(computeSnapshotSemanticHash(withPaneChange)).not.toBe(h0);

    // 5. Telemetry alert / mini status change (health, error, jobs)
    const withMiniWarn: DeskSnapshotType = {
      ...snap0,
      telemetry: {
        ...snap0.telemetry,
        machines: snap0.telemetry.machines.map((m, i) =>
          i === 1 ? { ...m, health: "warn", error: "disk low" } : m
        ),
      },
    };
    expect(computeSnapshotSemanticHash(withMiniWarn)).not.toBe(h0);

    // 6. Voice state change
    const withVoiceChange: DeskSnapshotType = {
      ...snap0,
      voice: { ...snap0.voice, ready: false, label: "Voice error" },
    };
    expect(computeSnapshotSemanticHash(withVoiceChange)).not.toBe(h0);

    // 7. Security setting change
    const withSecurityChange: DeskSnapshotType = {
      ...snap0,
      security: { localLockMode: "background", requireBiometricStepUp: false, revision: 2 },
    };
    expect(computeSnapshotSemanticHash(withSecurityChange)).not.toBe(h0);

    // 8. Meaningful techStats change (pairedDeviceCount, activeVoiceSessions)
    const withDeviceCountChange: DeskSnapshotType = {
      ...snap0,
      telemetry: {
        ...snap0.telemetry,
        techStats: { ...snap0.telemetry.techStats!, pairedDeviceCount: 3 },
      },
    };
    expect(computeSnapshotSemanticHash(withDeviceCountChange)).not.toBe(h0);
  });

  it("tracks per-scope throttle windows independently without postponing existing clients when a new client connects", () => {
    let nowMs = 10_000;
    const tracker = createSnapshotBroadcastTracker({
      volatileTelemetryThrottleMs: DEFAULT_VOLATILE_TELEMETRY_THROTTLE_MS,
      clock: () => nowMs,
    });

    const demo = buildDemoFixture();
    const snap0 = makeBaseSnapshot(demo, 0);
    // First client joins "local:unlocked"
    tracker.observeInitialClientSend("local:unlocked", snap0, nowMs);

    // Second client joins 30s later -> must NOT reset the 45s heartbeat timer for client 1
    nowMs += 30_000;
    tracker.observeInitialClientSend("local:unlocked", makeBaseSnapshot(demo, 12), nowMs);

    // At +40s total, still suppressed
    nowMs += 10_000;
    expect(tracker.evaluateBroadcast("local:unlocked", makeBaseSnapshot(demo, 16), nowMs)).toMatchObject({
      shouldBroadcast: false,
      reason: "suppressed",
    });

    // At +45s total (since client 1's initial send), telemetry throttle elapses!
    nowMs += 5_000;
    expect(tracker.evaluateBroadcast("local:unlocked", makeBaseSnapshot(demo, 18), nowMs)).toMatchObject({
      shouldBroadcast: true,
      reason: "telemetry_throttle_elapsed",
    });

    // Immediately suppressed again after heartbeat
    nowMs += 2_500;
    expect(tracker.evaluateBroadcast("local:unlocked", makeBaseSnapshot(demo, 19), nowMs)).toMatchObject({
      shouldBroadcast: false,
      reason: "suppressed",
    });

    // Semantic change broadcasts immediately even inside throttle window and resets timer
    const mutated: DeskSnapshotType = {
      ...makeBaseSnapshot(demo, 20),
      herdrOnline: false,
    };
    expect(tracker.evaluateBroadcast("local:unlocked", mutated, nowMs)).toMatchObject({
      shouldBroadcast: true,
      reason: "semantic_change",
    });

    // Independent remote scope still emits initial broadcast
    const remoteSnap = redactSnapshotForRemote(mutated, { allowLocalSpaces: false });
    expect(tracker.evaluateBroadcast("remote:locked", remoteSnap, nowMs)).toMatchObject({
      shouldBroadcast: true,
      reason: "initial",
    });
  });

  it("suppresses 24 consecutive idle poll ticks (>=90% wire-byte reduction), keeps GET /api/snapshot fresh, and emits volatile telemetry after throttle interval", async () => {
    const tmp = makeTempDir("desk-nbr-idle-");
    const stateDir = path.join(tmp, "state");
    const seatsDir = path.join(tmp, "seats");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(seatsDir, { recursive: true });

    const store = createSqliteEventStore(":memory:");
    cleanupTasks.push(() => store.close());

    const cfg = await Effect.runPromise(loadConfig({ port: 0, stateDir, seatsDir }));
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });

    const demo = buildDemoFixture();
    // Pad feed content to simulate realistic multi-space payload size (~120 KB)
    const paddedSpaces: Space[] = demo.spaces.map((s, idx) => ({
      ...s,
      feed: Array.from({ length: 10 }, (_, j) => ({
        id: `pad-${idx}-${j}`,
        paneId: s.primaryPaneId,
        role: j % 2 === 0 ? ("user" as const) : ("assistant" as const),
        text: `Steady workspace history block ${idx}-${j}: ${"a".repeat(3000)}`,
        at: `2026-12-10T10:${String(j).padStart(2, "0")}:00.000Z`,
        local: false,
      })),
    }));

    let pollTick = 0;
    const baseHerdr = makeHerdrAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: "Owner",
      store,
      fixture: { ...demo, spaces: paddedSpaces },
    });
    const herdr: HerdrAdapterApi = {
      ...baseHerdr,
      readSnapshot(openDecisionCounts) {
        pollTick += 1;
        const tickNow = Date.now() + pollTick * 2500;
        return baseHerdr.readSnapshot(openDecisionCounts).pipe(
          Effect.map((res) => ({
            ...res,
            spaces: res.spaces.map((s) => ({
              ...s,
              updatedAt: tickNow,
              panes: s.panes.map((p) => ({ ...p, updatedAt: tickNow })),
            })),
          }))
        );
      },
    };
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      store,
      fixtureDecisions: demo.decisions,
    });
    const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });
    let srvRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Owner",
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
    });

    const srv = createDeskServer(
      {
        cfg,
        guard,
        store,
        herdr,
        askJake,
        rollover,
        voice,
        telemetry: {
          start() {},
          stop() {},
          getTelemetry: () => makeRichTelemetry(pollTick),
        },
        serverStartedAtMs: Date.now() - 60_000,
      },
      {
        portKind: "local",
        pollMs: 0,
        wsHeartbeatMs: 0,
        wsVolatileTelemetryThrottleMs: 60_000,
      }
    );
    srvRef = srv;
    cleanupTasks.push(() => srv.close());

    await srv.refreshSnapshot();
    const port = await listenServer(srv.server);
    const base = `http://127.0.0.1:${port}`;

    // 1. Newly connected WS client ALWAYS gets immediate initial snapshot
    const client = await connectSnapshotWs(`ws://127.0.0.1:${port}/api/ws`, { Origin: base });
    expect(client.frames.length).toBe(1);
    const initialBytes = client.frames[0]!.bytes;
    expect(initialBytes).toBeGreaterThan(20_000);
    expect(Schema.decodeUnknownEither(DeskSnapshot)(client.frames[0]!.snapshot)._tag).toBe("Right");
    const initialGenAt = client.frames[0]!.snapshot.generatedAt;

    // 2. Run 24 consecutive idle poll ticks (simulating 60s at 2.5s poll cadence)
    for (let i = 0; i < 24; i++) {
      await srv.refreshSnapshot();
    }
    await new Promise((r) => setTimeout(r, 80));

    // ZERO redundant broadcasts within the throttle window!
    expect(client.frames.length).toBe(1);

    // Wire-byte reduction vs sending on initial + 24 ticks (>= 90% savings!)
    const baselineBytes = initialBytes * 25;
    const actualBytes = client.totalBytes();
    const reductionRatio = 1 - actualBytes / baselineBytes;
    expect(reductionRatio).toBeGreaterThanOrEqual(0.9);

    // 3. GET /api/snapshot ALWAYS returns fresh latest snapshot on demand
    const httpRes = await fetch(`${base}/api/snapshot`, { headers: { Origin: base } });
    expect(httpRes.status).toBe(200);
    const httpSnap = (await httpRes.json()) as DeskSnapshotType;
    expect(Schema.decodeUnknownEither(DeskSnapshot)(httpSnap)._tag).toBe("Right");
    expect(httpSnap.generatedAt).toBeGreaterThanOrEqual(initialGenAt);
    expect(httpSnap.telemetry.techStats?.serverUptimeS).toBeGreaterThanOrEqual(60);

    // 4. Verify volatile telemetry heartbeat DOES emit once throttle interval elapses (deterministic clock)
    let shortClockMs = 1_000_000;
    const shortSrv = createDeskServer(
      {
        cfg,
        guard,
        store,
        herdr,
        askJake,
        rollover,
        voice,
        telemetry: {
          start() {},
          stop() {},
          getTelemetry: () => makeRichTelemetry(pollTick),
        },
        serverStartedAtMs: Date.now() - 10_000,
      },
      {
        portKind: "local",
        pollMs: 0,
        wsHeartbeatMs: 0,
        wsVolatileTelemetryThrottleMs: 200,
        wsClock: () => shortClockMs,
      }
    );
    cleanupTasks.push(() => shortSrv.close());
    await shortSrv.refreshSnapshot();
    const shortPort = await listenServer(shortSrv.server);
    const shortBase = `http://127.0.0.1:${shortPort}`;

    const shortClient = await connectSnapshotWs(`ws://127.0.0.1:${shortPort}/api/ws`, { Origin: shortBase });
    expect(shortClient.frames.length).toBe(1);

    // Idle tick inside 200ms window (+150ms) -> suppressed
    shortClockMs += 150;
    await shortSrv.refreshSnapshot();
    await new Promise((r) => setTimeout(r, 40));
    expect(shortClient.frames.length).toBe(1);

    // Once >= 200ms elapses (+250ms total) -> volatile telemetry heartbeat emits!
    shortClockMs += 100;
    await new Promise((r) => setTimeout(r, 5));
    await shortSrv.refreshSnapshot();
    expect(await shortClient.waitForCount(2, 1000)).toBe(true);
    expect(shortClient.frames.length).toBe(2);
    expect(shortClient.frames[1]!.snapshot.generatedAt).toBeGreaterThan(
      shortClient.frames[0]!.snapshot.generatedAt
    );

    // Next idle tick (+50ms after heartbeat) is suppressed again
    shortClockMs += 50;
    await shortSrv.refreshSnapshot();
    await new Promise((r) => setTimeout(r, 40));
    expect(shortClient.frames.length).toBe(2);
  });

  it("broadcasts IMMEDIATELY on every real semantic mutation even inside a long throttle window, while ignoring no-op fast-feed ticks", async () => {
    const tmp = makeTempDir("desk-nbr-semantic-");
    const stateDir = path.join(tmp, "state");
    const seatsDir = path.join(tmp, "seats");
    fs.mkdirSync(path.join(stateDir, "feeds"), { recursive: true });
    fs.mkdirSync(seatsDir, { recursive: true });

    const store = createSqliteEventStore(":memory:");
    cleanupTasks.push(() => store.close());
    const cfg = await Effect.runPromise(loadConfig({ port: 0, stateDir, seatsDir }));
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
    const securitySettings = createSecuritySettingsController({ initialMode: "off" });

    const demo = buildDemoFixture();
    let mutableSpaces: Space[] = demo.spaces.map((s) => ({ ...s, local: false, panes: s.panes.map((p) => ({ ...p, local: false })) }));
    let mutableDecisions: DecisionCard[] = [...demo.decisions];
    let mutableVoiceStatus: VoiceEngineStatus = {
      engine: "native_cli",
      label: "Voice ready",
      ready: true,
      isCloud: false,
      audioOut: "pcm16",
      hint: "Ready",
    };

    const herdr = makeHerdrAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: "Owner",
      store,
      fixture: {
        get spaces() {
          return mutableSpaces;
        },
        permissions: [],
      },
    });
    const askJake = {
      ...makeAskJakeAdapter({ deskV1StateDir: cfg.deskV1StateDir, store }),
      readDecisions: () => Effect.succeed(mutableDecisions),
    };
    const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });
    let srvRef: DeskServerHandle | null = null;
    const baseVoice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Owner",
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
    });
    const voice = {
      ...baseVoice,
      engineStatus: async () => mutableVoiceStatus,
    };

    // Live voice tailer that returns identical screen on repeated ticks (no-op ticks)
    const liveVoiceScreen = [
      "You: Check status.",
      "Assistant: Everything is green.",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "  ● Live 00:10 · listening · f6 mute · f7 hang up",
      "Gemini 4 Neon · ctx 12%",
    ].join("\n");
    const liveVoiceTailer = createLiveVoicePaneTailer({
      execFile: async () => ({ stdout: liveVoiceScreen, stderr: "" }),
      onFastFeedUpdate: (keys) => {
        srvRef?.refreshFeedForSpaces?.(keys);
      },
    });
    cleanupTasks.push(() => liveVoiceTailer.stop());

    const srv = createDeskServer(
      {
        cfg,
        guard,
        store,
        securitySettings,
        herdr,
        askJake,
        rollover,
        voice,
        liveVoiceTailer,
      },
      {
        portKind: "local",
        pollMs: 0,
        wsHeartbeatMs: 0,
        wsVolatileTelemetryThrottleMs: 60_000,
      }
    );
    srvRef = srv;
    cleanupTasks.push(() => srv.close());

    await srv.refreshSnapshot();
    const port = await listenServer(srv.server);
    const base = `http://127.0.0.1:${port}`;
    const client = await connectSnapshotWs(`ws://127.0.0.1:${port}/api/ws`, { Origin: base });
    let expectedCount = 1;
    expect(client.frames.length).toBe(expectedCount);

    // 1. New feed item -> immediate broadcast
    mutableSpaces = mutableSpaces.map((s, i) =>
      i === 0
        ? {
            ...s,
            feed: [
              ...s.feed,
              {
                id: "sem-feed-1",
                paneId: s.primaryPaneId,
                role: "assistant",
                text: "First semantic reply",
                at: "2026-12-10T12:01:00.000Z",
                local: false,
              },
            ],
          }
        : s
    );
    await srv.refreshSnapshot();
    expectedCount += 1;
    expect(await client.waitForCount(expectedCount)).toBe(true);
    expect(client.frames[client.frames.length - 1]!.snapshot.spaces[0]!.feed.at(-1)?.text).toBe(
      "First semantic reply"
    );

    // 2. Edited feed item -> immediate broadcast
    mutableSpaces = mutableSpaces.map((s, i) =>
      i === 0
        ? {
            ...s,
            feed: s.feed.map((f) =>
              f.id === "sem-feed-1" ? { ...f, text: "First semantic reply (edited)" } : f
            ),
          }
        : s
    );
    await srv.refreshSnapshot();
    expectedCount += 1;
    expect(await client.waitForCount(expectedCount)).toBe(true);
    expect(client.frames[client.frames.length - 1]!.snapshot.spaces[0]!.feed.at(-1)?.text).toBe(
      "First semantic reply (edited)"
    );

    // 3. Space state change -> immediate broadcast
    mutableSpaces = mutableSpaces.map((s, i) =>
      i === 0 ? { ...s, panes: s.panes.map((p) => ({ ...p, status: "working" })) } : s
    );
    await srv.refreshSnapshot();
    expectedCount += 1;
    expect(await client.waitForCount(expectedCount)).toBe(true);
    expect(client.frames[client.frames.length - 1]!.snapshot.spaces[0]!.status).toBe("working");

    // 4. New decision -> immediate broadcast
    mutableDecisions = [
      ...mutableDecisions,
      {
        id: "DEC-NBR-1",
        space: mutableSpaces[0]!.label,
        spaceKey: mutableSpaces[0]!.spaceKey,
        boundary: "product",
        paneId: mutableSpaces[0]!.primaryPaneId,
        question: "Ship PR 2 now?",
        text: "Confirm rollout of broadcast dedup.",
        ifYes: "Merge branch",
        ifNo: "Hold",
        recommendation: "Yes",
        reason: "Saves >90% idle WS traffic",
        yesDefault: "Yes",
        group: 1,
        groupLabel: "Engineering",
        status: "open",
        local: false,
        since: "2026-12-10T12:02:00.000Z",
        answeredBy: null,
        answer: null,
        answeredAt: null,
      },
    ];
    await srv.refreshSnapshot();
    expectedCount += 1;
    expect(await client.waitForCount(expectedCount)).toBe(true);
    expect(
      client.frames[client.frames.length - 1]!.snapshot.decisions.some((d) => d.id === "DEC-NBR-1")
    ).toBe(true);

    // 5. Prompt queue change -> immediate broadcast
    mutableSpaces = mutableSpaces.map((s, i) =>
      i === 0
        ? {
            ...s,
            queuedPrompts: [
              {
                id: "q-nbr-1",
                spaceKey: s.spaceKey,
                paneId: s.primaryPaneId,
                text: "Run full remote suite",
                mode: "queue",
                createdAt: "2026-12-10T12:03:00.000Z",
                updatedAt: "2026-12-10T12:03:00.000Z",
                local: false,
              },
            ],
          }
        : s
    );
    await srv.refreshSnapshot();
    expectedCount += 1;
    expect(await client.waitForCount(expectedCount)).toBe(true);
    expect(client.frames[client.frames.length - 1]!.snapshot.spaces[0]!.queuedPrompts?.length).toBe(1);

    // 6. Voice state change -> immediate broadcast
    mutableVoiceStatus = {
      ...mutableVoiceStatus,
      ready: false,
      label: "Voice paused",
    };
    await srv.refreshSnapshot();
    expectedCount += 1;
    expect(await client.waitForCount(expectedCount)).toBe(true);
    expect(client.frames[client.frames.length - 1]!.snapshot.voice.label).toBe("Voice paused");

    // 7. Pane change (model/title) -> immediate broadcast
    mutableSpaces = mutableSpaces.map((s, i) =>
      i === 0
        ? {
            ...s,
            panes: s.panes.map((p, j) => (j === 0 ? { ...p, title: "Updated Agent Title" } : p)),
          }
        : s
    );
    await srv.refreshSnapshot();
    expectedCount += 1;
    expect(await client.waitForCount(expectedCount)).toBe(true);
    expect(client.frames[client.frames.length - 1]!.snapshot.spaces[0]!.panes[0]!.title).toBe(
      "Updated Agent Title"
    );

    // 8. Security toggle -> immediate broadcast
    const secRes = await fetch(`${base}/api/settings/security`, {
      method: "PATCH",
      headers: { Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ localLockMode: "background" }),
    });
    expect(secRes.status).toBe(200);
    expectedCount += 1;
    expect(await client.waitForCount(expectedCount)).toBe(true);
    expect(client.frames[client.frames.length - 1]!.snapshot.security?.localLockMode).toBe(
      "background"
    );

    // 9. No-op fast-feed ticks & live voice tailer repeated identical screen -> ZERO redundant broadcasts
    const targetSpaceKey = mutableSpaces[0]!.spaceKey;
    const targetPaneId = mutableSpaces[0]!.primaryPaneId!;
    // First sync ingests live voice turns; repeated syncs with identical screen are no-ops
    const firstChanged = await liveVoiceTailer.syncPanes([
      {
        spaceKey: targetSpaceKey,
        paneId: targetPaneId,
        agent: "agy",
        status: "working",
        local: false,
        spaceLocal: false,
        isVoiceActive: true,
      },
    ]);
    expect(firstChanged).toEqual([targetSpaceKey]);
    const noopTail1 = await liveVoiceTailer.syncPanes([
      {
        spaceKey: targetSpaceKey,
        paneId: targetPaneId,
        agent: "agy",
        status: "working",
        local: false,
        spaceLocal: false,
        isVoiceActive: true,
      },
    ]);
    expect(noopTail1).toEqual([]);

    // Patch fast feed once to sync disk/live items, then confirm repeated refreshFeedForSpaces is a clean no-op
    srv.refreshFeedForSpaces?.([targetSpaceKey]);
    await new Promise((r) => setTimeout(r, 40));
    const countAfterFirstPatch = client.frames.length;
    expect(srv.refreshFeedForSpaces?.([targetSpaceKey])).toBe(false);
    expect(srv.refreshFeedForSpaces?.([targetSpaceKey])).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(client.frames.length).toBe(countAfterFirstPatch);
  });

  it("preserves strict local vs remote privacy isolation so private local Space changes never leak to or poison locked remote WS clients", async () => {
    const tmp = makeTempDir("desk-nbr-privacy-");
    const stateDir = path.join(tmp, "state");
    const seatsDir = path.join(tmp, "seats");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(seatsDir, { recursive: true });

    const tailnet: TailnetConfig = {
      enabled: true,
      host: "desk.example.ts.net",
      port: 0,
      https: true,
      logins: ["owner@example.com"],
    };

    const store = createSqliteEventStore(":memory:");
    cleanupTasks.push(() => store.close());
    const cfg = await Effect.runPromise(loadConfig({ port: 0, stateDir, seatsDir, tailnet }));
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet });
    const securitySettings = createSecuritySettingsController({ initialMode: "background" });

    const publicSpace: Space = {
      spaceKey: "space-public",
      workspaceId: "w10",
      number: 1,
      label: "PUBLIC-WORK",
      isAthena: false,
      focused: true,
      status: "idle",
      summary: "Public initial summary",
      checklist: [],
      checklistSource: "live",
      ctxPct: 14,
      activeOffload: null,
      paneCount: 1,
      tabCount: 1,
      openDecisionCount: 0,
      blockedCount: 0,
      local: false,
      primaryPaneId: "w10:p1",
      panes: [
        {
          paneId: "w10:p1",
          workspaceId: "w10",
          tabId: "t1",
          title: "Public Worker",
          agent: "claude",
          status: "idle",
          cwd: "/tmp/public-repo",
          model: "Claude",
          ctxPct: 14,
          quota5h: null,
          quotaWk: null,
          local: false,
          focused: true,
          updatedAt: Date.now(),
        },
      ],
      feed: [
        {
          id: "pub-1",
          paneId: "w10:p1",
          role: "assistant",
          text: "Public initial message",
          at: "2026-12-10T11:00:00.000Z",
          local: false,
        },
      ],
      artifacts: [],
      updatedAt: Date.now(),
    };

    const privateSpace: Space = {
      spaceKey: "space-private",
      workspaceId: "w11",
      number: 2,
      label: "PRIVATE-TAX",
      isAthena: false,
      focused: false,
      status: "idle",
      summary: "CONFIDENTIAL-TAX-SUMMARY-V1",
      checklist: [],
      checklistSource: "live",
      ctxPct: 10,
      activeOffload: null,
      paneCount: 1,
      tabCount: 1,
      openDecisionCount: 0,
      blockedCount: 0,
      local: true,
      primaryPaneId: "w11:p1",
      panes: [
        {
          paneId: "w11:p1",
          workspaceId: "w11",
          tabId: "t2",
          title: "CONFIDENTIAL-PANE-V1",
          agent: "claude",
          status: "idle",
          cwd: "/tmp/Taxes",
          model: "Claude",
          ctxPct: 10,
          quota5h: null,
          quotaWk: null,
          local: true,
          focused: false,
          updatedAt: Date.now(),
        },
      ],
      feed: [
        {
          id: "priv-1",
          paneId: "w11:p1",
          role: "assistant",
          text: "CONFIDENTIAL-TAX-MESSAGE-V1",
          at: "2026-12-10T11:05:00.000Z",
          local: true,
        },
      ],
      artifacts: [],
      updatedAt: Date.now(),
    };

    let currentSpaces: Space[] = [publicSpace, privateSpace];
    const herdr = makeHerdrAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: "Owner",
      store,
      fixture: {
        get spaces() {
          return currentSpaces;
        },
        permissions: [],
      },
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: cfg.deskV1StateDir, store, fixtureDecisions: [] });
    const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });
    let localSrvRef: DeskServerHandle | null = null;
    let remoteSrvRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Owner",
      getSnapshot: () => localSrvRef!.getSnapshot(),
      herdr,
      askJake,
    });

    const remoteSrv = createDeskServer(
      {
        cfg,
        guard,
        store,
        securitySettings,
        herdr,
        askJake,
        rollover,
        voice,
      },
      {
        portKind: "remote",
        pollMs: 0,
        wsHeartbeatMs: 0,
        wsVolatileTelemetryThrottleMs: 60_000,
      }
    );
    remoteSrvRef = remoteSrv;
    cleanupTasks.push(() => remoteSrv.close());

    const localSrv = createDeskServer(
      {
        cfg,
        guard,
        store,
        securitySettings,
        herdr,
        askJake,
        rollover,
        voice,
        onSnapshot: (snap) => remoteSrvRef?.pushExternalSnapshot(snap),
      },
      {
        portKind: "local",
        pollMs: 0,
        wsHeartbeatMs: 0,
        wsVolatileTelemetryThrottleMs: 60_000,
      }
    );
    localSrvRef = localSrv;
    cleanupTasks.push(() => localSrv.close());

    const pairedToken = "nbr-pr2-remote-device-token-123456";
    store.upsertDevice("dev-nbr-1", "Phone", pairedToken, Date.now() + 60_000);
    await localSrv.refreshSnapshot();
    const localPort = await listenServer(localSrv.server);
    const remotePort = await listenServer(remoteSrv.server);
    const remoteHdrs = {
      Host: tailnet.host,
      "Tailscale-User-Login": "owner@example.com",
      Authorization: `Bearer ${pairedToken}`,
    };

    const localWs = await connectSnapshotWs(`ws://127.0.0.1:${localPort}/api/ws`, {
      Origin: `http://127.0.0.1:${localPort}`,
    });
    const remoteLockedWs = await connectSnapshotWs(`ws://127.0.0.1:${remotePort}/api/ws`, remoteHdrs);

    // Initial snapshots: local sees private content, remote locked sees redacted content
    expect(
      localWs.frames[0]!.snapshot.spaces.find((s) => s.spaceKey === "space-private")?.feed[0]?.text
    ).toBe("CONFIDENTIAL-TAX-MESSAGE-V1");
    expect(
      remoteLockedWs.frames[0]!.snapshot.spaces.find((s) => s.spaceKey === "space-private")?.feed[0]?.text
    ).toBe(REMOTE_REDACTED_FEED_TEXT);
    expect(JSON.stringify(remoteLockedWs.frames[0]!.snapshot)).not.toContain("CONFIDENTIAL-TAX");

    // Mutate ONLY private content inside the `local: true` Space
    currentSpaces = [
      publicSpace,
      {
        ...privateSpace,
        summary: "CONFIDENTIAL-TAX-SUMMARY-V2",
        panes: privateSpace.panes.map((p) => ({ ...p, title: "CONFIDENTIAL-PANE-V2" })),
        feed: privateSpace.feed.map((f) => ({ ...f, text: "CONFIDENTIAL-TAX-MESSAGE-V2" })),
      },
    ];
    await localSrv.refreshSnapshot();

    // Local WS client receives private update immediately
    expect(await localWs.waitForCount(2)).toBe(true);
    expect(
      localWs.frames[1]!.snapshot.spaces.find((s) => s.spaceKey === "space-private")?.feed[0]?.text
    ).toBe("CONFIDENTIAL-TAX-MESSAGE-V2");

    // Locked remote WS client receives ZERO broadcasts (private diff must NOT leak or wake locked remote scope!)
    await new Promise((r) => setTimeout(r, 80));
    expect(remoteLockedWs.frames.length).toBe(1);

    // Now mutate the public Space -> BOTH local and locked remote receive it immediately,
    // and locked remote STILL has zero private content!
    currentSpaces = [
      {
        ...publicSpace,
        feed: [
          ...publicSpace.feed,
          {
            id: "pub-2",
            paneId: "w10:p1",
            role: "assistant",
            text: "Public milestone shipped",
            at: "2026-12-10T11:10:00.000Z",
            local: false,
          },
        ],
      },
      currentSpaces[1]!,
    ];
    await localSrv.refreshSnapshot();

    expect(await localWs.waitForCount(3)).toBe(true);
    expect(await remoteLockedWs.waitForCount(2)).toBe(true);
    const remoteLatest = remoteLockedWs.frames[1]!.snapshot;
    expect(
      remoteLatest.spaces.find((s) => s.spaceKey === "space-public")?.feed.at(-1)?.text
    ).toBe("Public milestone shipped");
    expect(
      remoteLatest.spaces.find((s) => s.spaceKey === "space-private")?.feed[0]?.text
    ).toBe(REMOTE_REDACTED_FEED_TEXT);
    expect(JSON.stringify(remoteLatest)).not.toContain("CONFIDENTIAL-TAX");
    expect(JSON.stringify(remoteLatest)).not.toContain("CONFIDENTIAL-PANE");
  });

  it("retries missed semantic changes on the very next idle tick after transient backpressure and continues evicting permanently wedged clients", async () => {
    const tmp = makeTempDir("desk-nbr-backpressure-retry-");
    const stateDir = path.join(tmp, "state");
    const seatsDir = path.join(tmp, "seats");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(seatsDir, { recursive: true });

    const store = createSqliteEventStore(":memory:");
    cleanupTasks.push(() => store.close());
    const cfg = await Effect.runPromise(loadConfig({ port: 0, stateDir, seatsDir }));
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });

    const demo = buildDemoFixture();
    const paddedBlock = "Z".repeat(16_000);
    let mutableSpaces: Space[] = demo.spaces.map((s, idx) =>
      idx === 0
        ? {
            ...s,
            local: false,
            panes: s.panes.map((p) => ({ ...p, local: false })),
            feed: Array.from({ length: 12 }, (_, j) => ({
              id: `bp-${j}`,
              paneId: s.primaryPaneId,
              role: "assistant" as const,
              text: `${paddedBlock} #${j}`,
              at: `2026-12-10T12:00:${String(j).padStart(2, "0")}.000Z`,
              local: false,
            })),
          }
        : { ...s, local: false, panes: s.panes.map((p) => ({ ...p, local: false })) }
    );
    let mutablePermissions: PermissionPrompt[] = [];

    const herdr = makeHerdrAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: "Owner",
      store,
      fixture: {
        get spaces() {
          return mutableSpaces;
        },
        get permissions() {
          return mutablePermissions;
        },
      },
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: cfg.deskV1StateDir, store, fixtureDecisions: [] });
    const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });
    let srvRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Owner",
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
    });

    let wsNowMs = 5_000_000;
    const softThresholdBytes = 256 * 1024;
    const srv = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice },
      {
        portKind: "local",
        pollMs: 0,
        wsHeartbeatMs: 0,
        wsMaxPushBufferedBytes: softThresholdBytes,
        wsMaxPushConsecutiveDrops: 4,
        wsVolatileTelemetryThrottleMs: 60_000,
        wsClock: () => wsNowMs,
      }
    );
    srvRef = srv;
    cleanupTasks.push(() => srv.close());

    await srv.refreshSnapshot();
    const port = await listenServer(srv.server);
    const base = `http://127.0.0.1:${port}`;

    const healthyClient = await connectSnapshotWs(`ws://127.0.0.1:${port}/api/ws`, { Origin: base });
    const slowClient = await connectSnapshotWs(
      `ws://127.0.0.1:${port}/api/ws`,
      { Origin: base },
      { perMessageDeflate: false }
    );
    expect(srv.getWsClientCount()).toBe(2);

    const slowSocket = (slowClient.ws as unknown as { _socket?: net.Socket })._socket;
    expect(slowSocket).toBeDefined();

    // Pause slowClient reads and push heavy semantic snapshots until server buffer crosses soft threshold
    // (staying well under the 4x severe-termination limit so it exercises soft backpressure drops).
    slowSocket!.pause();
    for (let i = 0; i < 40 && srv.getMaxWsBufferedBytes() <= softThresholdBytes; i++) {
      mutableSpaces = mutableSpaces.map((s, idx) =>
        idx === 0 ? { ...s, summary: `Backpressure fill #${i}` } : s
      );
      await srv.refreshSnapshot();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(srv.getMaxWsBufferedBytes()).toBeGreaterThan(softThresholdBytes);
    expect(srv.getMaxWsBufferedBytes()).toBeLessThanOrEqual(softThresholdBytes * 4);
    expect(srv.getWsClientCount()).toBe(2);

    // Emit a critical semantic mutation (new permission prompt) while slowClient is backpressured!
    const criticalPerm: PermissionPrompt = {
      id: "perm-critical-retry",
      spaceKey: mutableSpaces[0]!.spaceKey,
      spaceLabel: mutableSpaces[0]!.label,
      paneId: mutableSpaces[0]!.primaryPaneId!,
      agent: "claude",
      promptText: "Approve critical deployment?",
      kind: "approval",
      detectedAt: Date.now(),
      local: false,
    };
    mutablePermissions = [criticalPerm];
    await srv.refreshSnapshot();

    // Healthy client receives the permission prompt immediately; slow client dropped it
    expect(
      await waitForCondition(
        () =>
          healthyClient.frames.some((f) =>
            f.snapshot.permissions.some((p) => p.id === "perm-critical-retry")
          ),
        2000
      )
    ).toBe(true);
    const healthyCountAfterPerm = healthyClient.frames.length;

    // Resume slowClient TCP socket so its queued pre-prompt frames drain cleanly
    slowSocket!.resume();
    expect(await waitForCondition(() => srv.getMaxWsBufferedBytes() === 0, 2000)).toBe(true);
    await new Promise((r) => setTimeout(r, 40));

    // Confirm slowClient is still connected and did NOT receive the dropped permission prompt yet
    expect(srv.getWsClientCount()).toBe(2);
    expect(
      slowClient.frames.some((f) =>
        f.snapshot.permissions.some((p) => p.id === "perm-critical-retry")
      )
    ).toBe(false);

    // Trigger ONE completely idle tick (still inside the 60s throttle window, ZERO new semantic changes!)
    wsNowMs += 2_500;
    await srv.refreshSnapshot();

    // slowClient MUST receive the missed permission prompt immediately on this very next idle tick!
    expect(
      await waitForCondition(
        () =>
          slowClient.frames.some((f) =>
            f.snapshot.permissions.some((p) => p.id === "perm-critical-retry")
          ),
        2000
      )
    ).toBe(true);

    // Healthy client (which already had this hash) MUST receive ZERO redundant frames!
    await new Promise((r) => setTimeout(r, 50));
    expect(healthyClient.frames.length).toBe(healthyCountAfterPerm);

    // Part 2: A client that STAYS wedged behind on lastSentHash keeps incrementing backpressureDrops
    // across subsequent idle ticks and gets evicted cleanly after wsMaxPushConsecutiveDrops (4).
    slowSocket!.pause();
    for (let i = 0; i < 40 && srv.getMaxWsBufferedBytes() <= softThresholdBytes; i++) {
      mutableSpaces = mutableSpaces.map((s, idx) =>
        idx === 0 ? { ...s, summary: `Wedged fill #${i}` } : s
      );
      await srv.refreshSnapshot();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(srv.getMaxWsBufferedBytes()).toBeGreaterThan(softThresholdBytes);

    // Push ONE semantic mutation while wedged, then ONLY idle ticks -> must evict wedged slowClient
    mutablePermissions = [];
    await srv.refreshSnapshot();
    for (let i = 0; i < 6 && srv.getWsClientCount() > 1; i++) {
      wsNowMs += 2_500;
      await srv.refreshSnapshot();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await waitForCondition(() => srv.getWsClientCount() === 1, 2000)).toBe(true);
  });
});
