import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  CAP_LAZY_FEEDS_V1,
  CAP_SNAPSHOT_DELTA_V1,
  DESK_CAPABILITIES_HEADER,
  LAZY_BACKGROUND_FEED_TAIL,
  type DeskSnapshot,
  type FeedItem,
  type LocalLockMode,
  type Space,
  type WsSnapshotDeltaMessage,
} from "@desk-v2/schema";
import {
  applySnapshotDelta,
  buildDemoFixture,
  computeSnapshotDelta,
  createDeskServer,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  REMOTE_REDACTED_FEED_TEXT,
  type DeskServerHandle,
} from "@desk-v2/server";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

async function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function makeFeedItems(
  spaceKey: string,
  count: number,
  opts: { startIndex?: number; padBytes?: number; local?: boolean } = {}
): FeedItem[] {
  const start = opts.startIndex ?? 1;
  const pad = "x".repeat(opts.padBytes ?? 280);
  const local = opts.local ?? false;
  const items: FeedItem[] = [];
  for (let i = 0; i < count; i++) {
    const n = start + i;
    const ts = new Date(Date.UTC(2026, 11, 10, 12, 0, 0) + n * 1000).toISOString();
    items.push({
      id: `${spaceKey}-msg-${n}`,
      paneId: `w-${spaceKey}:p1`,
      role: n % 2 === 0 ? "assistant" : "user",
      text: `Message ${n} in ${spaceKey}: ${pad}`,
      at: ts,
      local,
    });
  }
  return items;
}

function makeSpace(
  spaceKey: string,
  number: number,
  feed: FeedItem[],
  opts: { isAthena?: boolean; local?: boolean; label?: string; updatedAt?: number } = {}
): Space {
  const local = opts.local ?? false;
  return {
    spaceKey,
    workspaceId: `w-${spaceKey}`,
    number,
    label: opts.label ?? spaceKey.toUpperCase(),
    isAthena: opts.isAthena ?? false,
    focused: number === 1,
    status: "waiting",
    summary: `Summary for ${spaceKey}`,
    checklist: [
      { id: `${spaceKey}-c1`, text: `Step 1 for ${spaceKey}`, status: "done", source: "live" },
    ],
    checklistSource: "live",
    ctxPct: 32,
    activeOffload: null,
    paneCount: 1,
    tabCount: 1,
    openDecisionCount: 0,
    blockedCount: 0,
    local,
    primaryPaneId: `w-${spaceKey}:p1`,
    panes: [
      {
        paneId: `w-${spaceKey}:p1`,
        workspaceId: `w-${spaceKey}`,
        tabId: `t-${spaceKey}`,
        title: `${spaceKey} lead`,
        agent: "agy",
        status: "waiting",
        role: "coordinator",
        cwd: `/Users/alice/code/${spaceKey}`,
        model: "gemini-4",
        ctxPct: 32,
        quota5h: 10,
        quotaWk: 15,
        local,
        focused: number === 1,
        updatedAt: opts.updatedAt ?? 1_796_500_000_000,
      },
    ],
    feed,
    artifacts: [],
    updatedAt: opts.updatedAt ?? 1_796_500_000_000,
    lastLine: feed.length > 0 ? feed[feed.length - 1]!.text.slice(0, 80) : null,
    gitBranch: "main",
    queuedPrompts: [],
  };
}

function makeHeavySnapshot(opts: { port?: number; portKind?: "local" | "remote"; includePrivate?: boolean } = {}): DeskSnapshot {
  const spaces: Space[] = [
    makeSpace("athena", 0, makeFeedItems("athena", 150, { padBytes: 340 }), { isAthena: true, label: "ATHENA" }),
    makeSpace("alpha", 1, makeFeedItems("alpha", 150, { padBytes: 340 }), { label: "ALPHA" }),
    makeSpace("beta", 2, makeFeedItems("beta", 150, { padBytes: 340 }), { label: "BETA" }),
    makeSpace("gamma", 3, makeFeedItems("gamma", 150, { padBytes: 340 }), { label: "GAMMA" }),
    makeSpace("delta", 4, makeFeedItems("delta", 150, { padBytes: 340 }), {
      label: opts.includePrivate ? "PRIVATE-VAULT" : "DELTA",
      local: opts.includePrivate === true,
    }),
  ];
  return {
    schemaVersion: "desk-v2-1",
    generatedAt: 1_796_500_000_000,
    port: opts.port ?? 8765,
    portKind: opts.portKind ?? "local",
    herdrOnline: true,
    herdrError: null,
    spaces,
    decisions: [],
    permissions: [],
    rolloverCandidates: [],
    voice: {
      engine: "native_cli",
      label: "Voice ready",
      ready: true,
      isCloud: false,
      audioOut: "pcm16",
      hint: "Ready",
    },
    telemetry: {
      updatedAt: 1_796_500_000_000,
      machines: [],
      gcpBurst: {
        configured: false,
        running: 0,
        stopped: 0,
        hourlyUsd: 0,
        mtdUsd: 0,
        capUsd: 0,
        error: null,
        ageS: null,
      },
      quotas: [],
      licences: [],
      tokenDays: [],
      weeklyTotalTokens: 0,
      ledgerReason: null,
    },
    reviewQueue: { openCount: 0, highPriorityCount: 0, items: [] },
    security: { localLockMode: "off", requireBiometricStepUp: false, revision: 1 },
  };
}

class WsMessageCollector {
  readonly messages: Array<{ raw: string; bytes: number; parsed: Record<string, unknown> }> = [];
  private waiters: Array<{ count: number; resolve: () => void }> = [];

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const raw = data.toString("utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      this.messages.push({ raw, bytes: Buffer.byteLength(raw, "utf8"), parsed });
      this.flush();
    });
  }

  private flush(): void {
    const remaining: typeof this.waiters = [];
    for (const w of this.waiters) {
      if (this.messages.length >= w.count) {
        w.resolve();
      } else {
        remaining.push(w);
      }
    }
    this.waiters = remaining;
  }

  waitForCount(count: number, timeoutMs = 3000): Promise<void> {
    if (this.messages.length >= count) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${count} WS messages (got ${this.messages.length})`));
      }, timeoutMs);
      this.waiters.push({
        count,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  }
}

async function openWs(url: string, headers: Record<string, string>): Promise<{ ws: WebSocket; collector: WsMessageCollector }> {
  const ws = new WebSocket(url, { headers });
  const collector = new WsMessageCollector(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  cleanupHandles.push(() => {
    try {
      ws.close();
    } catch {
      // ignore
    }
  });
  return { ws, collector };
}

/** The live server can no longer change lock mode; this drives the fail-closed handling of a lost unlock. */
function flippableSecuritySettings(initial: LocalLockMode) {
  let mode = initial;
  let revision = 1;
  return {
    getLocalLockMode: () => mode,
    getRevision: () => revision,
    flip(next: LocalLockMode, srv: DeskServerHandle) {
      mode = next;
      revision += 1;
      srv.pushExternalSnapshot(srv.getSnapshot());
    },
  };
}

async function startLocalAndRemoteServers(
  opts: {
    initialLockMode?: "off" | "background";
    wsMaxPushBufferedBytes?: number;
    wsMaxPushConsecutiveDrops?: number;
  } = {}
) {
  const fixture = buildDemoFixture();
  const store = createSqliteEventStore(":memory:");
  const cfg = await Effect.runPromise(
    loadConfig({
      port: 0,
      seatsDir: "/Users/alice/.desk-server/seats",
      tailnet: {
        enabled: true,
        host: "desk.example.ts.net",
        port: 0,
        https: true,
        logins: ["alice@example.com"],
      },
      security: {
        localLockMode: opts.initialLockMode ?? "background",
        requireHardwareKeys: false,
      },
    })
  );
  const securitySettings = flippableSecuritySettings(opts.initialLockMode ?? "background");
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

  let localRef: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    getSnapshot: () => localRef!.getSnapshot(),
    herdr,
    askJake,
  });

  const localSrv = createDeskServer(
    { cfg, guard, store, securitySettings, herdr, askJake, rollover, voice },
    {
      portKind: "local",
      pollMs: 0,
      wsHeartbeatMs: 0,
      wsMaxPushBufferedBytes: opts.wsMaxPushBufferedBytes,
      wsMaxPushConsecutiveDrops: opts.wsMaxPushConsecutiveDrops,
    }
  );
  localRef = localSrv;
  const remoteSrv = createDeskServer(
    { cfg, guard, store, securitySettings, herdr, askJake, rollover, voice },
    {
      portKind: "remote",
      pollMs: 0,
      wsHeartbeatMs: 0,
      wsMaxPushBufferedBytes: opts.wsMaxPushBufferedBytes,
      wsMaxPushConsecutiveDrops: opts.wsMaxPushConsecutiveDrops,
    }
  );

  const localPort = await listenServer(localSrv.server);
  const remotePort = await listenServer(remoteSrv.server);

  const deviceToken = "test-device-token-0123456789abcdef";
  store.upsertDevice("dev-test-1", "iPhone Test", deviceToken, Date.now() + 86_400_000);

  cleanupHandles.push(async () => {
    await remoteSrv.close();
    await localSrv.close();
    store.close();
  });

  return {
    localSrv,
    remoteSrv,
    localPort,
    remotePort,
    store,
    securitySettings,
    deviceToken,
    remoteHeaders: {
      Host: "desk.example.ts.net",
      "Tailscale-User-Login": "alice@example.com",
      Authorization: `Bearer ${deviceToken}`,
    },
  };
}

describe("NBR PR5: capability-negotiated snapshot deltas & lazy per-Space feed loading", () => {
  it("preserves legacy full snapshot JSON unchanged and shrinks single feed-append delta by >98% (<2 KB)", async () => {
    const { localSrv, localPort } = await startLocalAndRemoteServers();
    const initialSnap = makeHeavySnapshot({ port: localPort });
    localSrv.pushExternalSnapshot(initialSnap);

    // 1. Legacy client (no caps)
    const legacy = await openWs(`ws://127.0.0.1:${localPort}/api/ws`, {
      Origin: `http://127.0.0.1:${localPort}`,
    });
    await legacy.collector.waitForCount(1);

    // 2. Delta-capable client (snapshot-delta-v1)
    const deltaClient = await openWs(
      `ws://127.0.0.1:${localPort}/api/ws?caps=${CAP_SNAPSHOT_DELTA_V1}`,
      { Origin: `http://127.0.0.1:${localPort}` }
    );
    await deltaClient.collector.waitForCount(1);

    const legacyMsg1 = legacy.collector.messages[0]!;
    const deltaMsg1 = deltaClient.collector.messages[0]!;
    expect(legacyMsg1.parsed.type).toBe("snapshot");
    expect("seq" in legacyMsg1.parsed).toBe(false);
    const legacySnap1 = legacyMsg1.parsed.snapshot as DeskSnapshot;
    expect(legacySnap1.spaces).toHaveLength(5);
    expect(legacySnap1.spaces[0]!.feedTotalCount).toBeUndefined();
    expect(legacySnap1.spaces[0]!.feedTruncated).toBeUndefined();

    expect(deltaMsg1.parsed.type).toBe("snapshot");
    expect(deltaMsg1.parsed.seq).toBe(1);
    const fullBytes = legacyMsg1.bytes;
    expect(fullBytes).toBeGreaterThan(250_000);

    // Append 1 new item to alpha's 150-item feed (evicting item #1 to keep 150 cap)
    const alpha = initialSnap.spaces.find((s) => s.spaceKey === "alpha")!;
    const appendedItem: FeedItem = {
      id: "alpha-msg-151",
      paneId: "w-alpha:p1",
      role: "assistant",
      text: "Completed delta verification cleanly.",
      at: "2026-12-10T12:10:00.000Z",
      local: false,
    };
    const nextSnap: DeskSnapshot = {
      ...initialSnap,
      generatedAt: initialSnap.generatedAt + 2500,
      spaces: initialSnap.spaces.map((s) =>
        s.spaceKey === "alpha"
          ? {
              ...s,
              feed: [...alpha.feed.slice(1), appendedItem],
              lastLine: appendedItem.text,
              updatedAt: initialSnap.generatedAt + 2500,
            }
          : s
      ),
    };
    localSrv.pushExternalSnapshot(nextSnap);

    await Promise.all([legacy.collector.waitForCount(2), deltaClient.collector.waitForCount(2)]);

    const legacyMsg2 = legacy.collector.messages[1]!;
    const deltaMsg2 = deltaClient.collector.messages[1]!;

    // Legacy still gets full snapshot
    expect(legacyMsg2.parsed.type).toBe("snapshot");
    expect("seq" in legacyMsg2.parsed).toBe(false);
    expect(legacyMsg2.bytes).toBeGreaterThan(250_000);

    // Delta client gets tiny snapshot_delta with feedAppend + feedWindowCap
    expect(deltaMsg2.parsed.type).toBe("snapshot_delta");
    const deltaPayload = deltaMsg2.parsed as unknown as WsSnapshotDeltaMessage;
    expect(deltaPayload.baseSeq).toBe(1);
    expect(deltaPayload.seq).toBe(2);
    expect(deltaPayload.updatedSpaces).toHaveLength(1);
    expect(deltaPayload.updatedSpaces![0]!.spaceKey).toBe("alpha");
    expect(deltaPayload.updatedSpaces![0]!.feedAppend).toEqual([appendedItem]);
    expect(deltaPayload.updatedSpaces![0]!.feedWindowCap).toBe(150);
    expect(deltaPayload.updatedSpaces![0]!.feedReplace).toBeUndefined();

    // Wire-byte reduction > 98% and < 2 KB!
    const reductionPct = ((legacyMsg2.bytes - deltaMsg2.bytes) / legacyMsg2.bytes) * 100;
    expect(deltaMsg2.bytes).toBeLessThan(2048);
    expect(reductionPct).toBeGreaterThan(98);

    // Applying delta to initial snapshot produces the exact next full snapshot!
    const reconstructed = applySnapshotDelta(deltaMsg1.parsed.snapshot as DeskSnapshot, deltaPayload);
    const expectedNextFull = legacyMsg2.parsed.snapshot as DeskSnapshot;
    expect(reconstructed).toEqual(expectedNextFull);
  });

  it("handles feedReplace on earlier mutation/trim, space add/remove/reorder, resync, refresh, and 80% full fallback", async () => {
    const { localSrv, localPort } = await startLocalAndRemoteServers();
    const s1 = makeSpace("athena", 0, makeFeedItems("athena", 40, { padBytes: 60 }), { isAthena: true, label: "ATHENA" });
    const s2 = makeSpace("alpha", 1, makeFeedItems("alpha", 40, { padBytes: 60 }), { label: "ALPHA" });
    const s3 = makeSpace("beta", 2, makeFeedItems("beta", 40, { padBytes: 60 }), { label: "BETA" });
    const snap1: DeskSnapshot = {
      ...makeHeavySnapshot({ port: localPort }),
      spaces: [s1, s2, s3],
    };
    localSrv.pushExternalSnapshot(snap1);

    const client = await openWs(`ws://127.0.0.1:${localPort}/api/ws`, {
      Origin: `http://127.0.0.1:${localPort}`,
      [DESK_CAPABILITIES_HEADER]: CAP_SNAPSHOT_DELTA_V1,
    });
    await client.collector.waitForCount(1);
    let current = client.collector.messages[0]!.parsed.snapshot as DeskSnapshot;
    expect(client.collector.messages[0]!.parsed.seq).toBe(1);

    // 1. Mutate an earlier item in alpha's feed -> must emit feedReplace (not feedAppend)
    const mutatedAlphaFeed = s2.feed.map((it, idx) =>
      idx === 10 ? { ...it, text: "Edited earlier line in place" } : it
    );
    const snap2: DeskSnapshot = {
      ...snap1,
      generatedAt: snap1.generatedAt + 1000,
      spaces: [s1, { ...s2, feed: mutatedAlphaFeed }, s3],
    };
    localSrv.pushExternalSnapshot(snap2);
    await client.collector.waitForCount(2);
    const d2 = client.collector.messages[1]!.parsed as unknown as WsSnapshotDeltaMessage;
    expect(d2.type).toBe("snapshot_delta");
    expect(d2.baseSeq).toBe(1);
    expect(d2.seq).toBe(2);
    expect(d2.updatedSpaces?.[0]?.feedReplace).toHaveLength(40);
    expect(d2.updatedSpaces?.[0]?.feedAppend).toBeUndefined();
    current = applySnapshotDelta(current, d2);
    expect(current.spaces[1]!.feed[10]!.text).toBe("Edited earlier line in place");

    // 2. Add space "gamma", remove "beta", reorder to ["alpha", "athena", "gamma"]
    const s4 = makeSpace("gamma", 3, makeFeedItems("gamma", 5, { padBytes: 40 }), { label: "GAMMA" });
    const snap3: DeskSnapshot = {
      ...snap2,
      generatedAt: snap2.generatedAt + 1000,
      spaces: [
        { ...snap2.spaces[1]!, number: 0 },
        { ...snap2.spaces[0]!, number: 1 },
        s4,
      ],
    };
    localSrv.pushExternalSnapshot(snap3);
    await client.collector.waitForCount(3);
    const d3 = client.collector.messages[2]!.parsed as unknown as WsSnapshotDeltaMessage;
    expect(d3.type).toBe("snapshot_delta");
    expect(d3.baseSeq).toBe(2);
    expect(d3.seq).toBe(3);
    expect(d3.removedSpaceKeys).toEqual(["beta"]);
    expect(d3.spaceOrder).toEqual(["alpha", "athena", "gamma"]);
    current = applySnapshotDelta(current, d3);
    expect(current.spaces.map((s) => s.spaceKey)).toEqual(["alpha", "athena", "gamma"]);
    expect(current.spaces[2]!.feed).toHaveLength(5);

    // 3. Client sends { type: "resync" } -> immediate full snapshot with seq 4
    client.ws.send(JSON.stringify({ type: "resync" }));
    await client.collector.waitForCount(4);
    expect(client.collector.messages[3]!.parsed.type).toBe("snapshot");
    expect(client.collector.messages[3]!.parsed.seq).toBe(4);

    // 4. Replace >80% of snapshot content -> falls back cleanly to full { type: "snapshot", seq: 5 }
    const snap4: DeskSnapshot = {
      ...snap3,
      generatedAt: snap3.generatedAt + 1000,
      spaces: [
        makeSpace("alpha", 0, makeFeedItems("alpha-new", 40, { padBytes: 60 }), { label: "ALPHA" }),
        makeSpace("athena", 1, makeFeedItems("athena-new", 40, { padBytes: 60 }), { isAthena: true, label: "ATHENA" }),
        makeSpace("gamma", 2, makeFeedItems("gamma-new", 40, { padBytes: 60 }), { label: "GAMMA" }),
      ],
    };
    localSrv.pushExternalSnapshot(snap4);
    await client.collector.waitForCount(5);
    expect(client.collector.messages[4]!.parsed.type).toBe("snapshot");
    expect(client.collector.messages[4]!.parsed.seq).toBe(5);
  });

  it("enforces strict local vs remote privacy isolation and forces full redacted snapshot on lock-state flip", async () => {
    const { localSrv, remoteSrv, localPort, remotePort, securitySettings, remoteHeaders } =
      await startLocalAndRemoteServers({ initialLockMode: "background" });

    const snap1 = makeHeavySnapshot({ port: localPort, includePrivate: true });
    localSrv.pushExternalSnapshot(snap1);
    remoteSrv.pushExternalSnapshot(snap1);

    const localClient = await openWs(
      `ws://127.0.0.1:${localPort}/api/ws?caps=${CAP_SNAPSHOT_DELTA_V1}`,
      { Origin: `http://127.0.0.1:${localPort}` }
    );
    const remoteClient = await openWs(
      `ws://127.0.0.1:${remotePort}/api/ws?caps=${CAP_SNAPSHOT_DELTA_V1}`,
      remoteHeaders
    );
    await Promise.all([localClient.collector.waitForCount(1), remoteClient.collector.waitForCount(1)]);

    // Locked remote client received redacted initial snapshot
    const remoteInit = remoteClient.collector.messages[0]!.parsed.snapshot as DeskSnapshot;
    const remotePrivInit = remoteInit.spaces.find((s) => s.spaceKey === "delta")!;
    expect(remotePrivInit.local).toBe(true);
    expect(remotePrivInit.feed[0]!.text).toBe(REMOTE_REDACTED_FEED_TEXT);

    // Mutate ONLY the private `local: true` Space ("delta")
    const secretItem: FeedItem = {
      id: "delta-secret-151",
      paneId: "w-delta:p1",
      role: "assistant",
      text: "TOP SECRET TAX NUMBER 999-88-7777",
      at: "2026-12-10T12:15:00.000Z",
      local: true,
    };
    const snap2: DeskSnapshot = {
      ...snap1,
      generatedAt: snap1.generatedAt + 2000,
      spaces: snap1.spaces.map((s) =>
        s.spaceKey === "delta"
          ? {
              ...s,
              summary: "Updated private secret summary",
              feed: [...s.feed.slice(1), secretItem],
              updatedAt: snap1.generatedAt + 2000,
            }
          : s
      ),
    };
    localSrv.pushExternalSnapshot(snap2);
    remoteSrv.pushExternalSnapshot(snap2);

    // Local client receives the delta with the secret item
    await localClient.collector.waitForCount(2);
    expect(localClient.collector.messages[1]!.parsed.type).toBe("snapshot_delta");
    expect(localClient.collector.messages[1]!.raw).toContain("TOP SECRET TAX NUMBER");

    // Wait briefly and assert locked remote client received ZERO delta frames!
    await new Promise((r) => setTimeout(r, 120));
    expect(remoteClient.collector.messages).toHaveLength(1);

    // Now flip lock mode from "background" -> "off" (unlocks remote client) -> must push a fresh FULL snapshot
    securitySettings.flip("off", remoteSrv);
    await remoteClient.collector.waitForCount(2);
    const remoteUnlockedMsg = remoteClient.collector.messages[1]!;
    expect(remoteUnlockedMsg.parsed.type).toBe("snapshot");
    expect(remoteUnlockedMsg.parsed.seq).toBe(2);
    expect(remoteUnlockedMsg.raw).toContain("TOP SECRET TAX NUMBER");

    // Flip lock mode back from "off" -> "background" -> must push a fresh FULL REDACTED snapshot!
    securitySettings.flip("background", remoteSrv);
    await remoteClient.collector.waitForCount(3);
    const remoteRelockedMsg = remoteClient.collector.messages[2]!;
    expect(remoteRelockedMsg.parsed.type).toBe("snapshot");
    expect(remoteRelockedMsg.parsed.seq).toBe(3);
    expect(remoteRelockedMsg.raw).not.toContain("TOP SECRET TAX NUMBER");
    expect(remoteRelockedMsg.raw).toContain(REMOTE_REDACTED_FEED_TEXT);
  });

  it("supports lazy-feeds-v1 initial trimming (>50% reduction), WS select_space hydration, and GET /api/spaces/:spaceKey/feed with S7 + remotePrivacy", async () => {
    const { localSrv, remoteSrv, localPort, remotePort, securitySettings, remoteHeaders } =
      await startLocalAndRemoteServers({ initialLockMode: "background" });

    // Create fixture with 5 Spaces x 150 items; "delta" is local: true, "beta" has 1 historical local item
    const baseSnap = makeHeavySnapshot({ port: localPort, includePrivate: true });
    const snapWithMixedLocal: DeskSnapshot = {
      ...baseSnap,
      spaces: baseSnap.spaces.map((s) =>
        s.spaceKey === "beta"
          ? {
              ...s,
              feed: s.feed.map((it, idx) =>
                idx === s.feed.length - 1 ? { ...it, text: "Private inline note", local: true } : it
              ),
            }
          : s
      ),
    };
    localSrv.pushExternalSnapshot(snapWithMixedLocal);
    remoteSrv.pushExternalSnapshot(snapWithMixedLocal);

    // Compare legacy vs lazy-feeds-v1 initial WS connect payload
    const legacyWs = await openWs(`ws://127.0.0.1:${localPort}/api/ws`, {
      Origin: `http://127.0.0.1:${localPort}`,
    });
    const lazyWs = await openWs(
      `ws://127.0.0.1:${localPort}/api/ws?caps=${CAP_SNAPSHOT_DELTA_V1},${CAP_LAZY_FEEDS_V1}&activeSpace=alpha`,
      { Origin: `http://127.0.0.1:${localPort}` }
    );
    await Promise.all([legacyWs.collector.waitForCount(1), lazyWs.collector.waitForCount(1)]);

    const legacyBytes = legacyWs.collector.messages[0]!.bytes;
    const lazyBytes = lazyWs.collector.messages[0]!.bytes;
    const lazyReductionPct = ((legacyBytes - lazyBytes) / legacyBytes) * 100;
    expect(lazyReductionPct).toBeGreaterThan(50);

    const lazyInitSnap = lazyWs.collector.messages[0]!.parsed.snapshot as DeskSnapshot;
    const alphaInit = lazyInitSnap.spaces.find((s) => s.spaceKey === "alpha")!;
    const gammaInit = lazyInitSnap.spaces.find((s) => s.spaceKey === "gamma")!;
    expect(alphaInit.feed).toHaveLength(150);
    expect(alphaInit.feedTruncated).toBe(false);
    expect(alphaInit.feedTotalCount).toBe(150);
    expect(gammaInit.feed).toHaveLength(LAZY_BACKGROUND_FEED_TAIL);
    expect(gammaInit.feedTruncated).toBe(true);
    expect(gammaInit.feedTotalCount).toBe(150);

    // Send WS select_space for "gamma" -> hydrates gamma's full 150 items via delta!
    lazyWs.ws.send(JSON.stringify({ type: "select_space", spaceKey: "gamma" }));
    await lazyWs.collector.waitForCount(2);
    const selectMsg = lazyWs.collector.messages[1]!.parsed;
    const hydratedSnap =
      selectMsg.type === "snapshot_delta"
        ? applySnapshotDelta(lazyInitSnap, selectMsg as unknown as WsSnapshotDeltaMessage)
        : (selectMsg.snapshot as DeskSnapshot);
    const gammaHydrated = hydratedSnap.spaces.find((s) => s.spaceKey === "gamma")!;
    const alphaBackgrounded = hydratedSnap.spaces.find((s) => s.spaceKey === "alpha")!;
    expect(gammaHydrated.feed).toHaveLength(150);
    expect(gammaHydrated.feedTruncated).toBe(false);
    expect(alphaBackgrounded.feed).toHaveLength(LAZY_BACKGROUND_FEED_TAIL);
    expect(alphaBackgrounded.feedTruncated).toBe(true);

    // HTTP GET /api/snapshot with X-Desk-Capabilities: lazy-feeds-v1
    const lazyHttpRes = await fetch(
      `http://127.0.0.1:${localPort}/api/snapshot?activeSpace=gamma`,
      { headers: { [DESK_CAPABILITIES_HEADER]: CAP_LAZY_FEEDS_V1 } }
    );
    expect(lazyHttpRes.status).toBe(200);
    const lazyHttpSnap = (await lazyHttpRes.json()) as DeskSnapshot;
    expect(lazyHttpSnap.spaces.find((s) => s.spaceKey === "gamma")!.feed).toHaveLength(150);
    expect(lazyHttpSnap.spaces.find((s) => s.spaceKey === "alpha")!.feed).toHaveLength(LAZY_BACKGROUND_FEED_TAIL);

    // HTTP GET /api/spaces/:spaceKey/feed on local port with ?limit=25
    const localFeedRes = await fetch(`http://127.0.0.1:${localPort}/api/spaces/gamma/feed?limit=25`);
    expect(localFeedRes.status).toBe(200);
    const localFeedBody = (await localFeedRes.json()) as {
      ok: boolean;
      spaceKey: string;
      feed: FeedItem[];
      totalCount: number;
      hasMore: boolean;
    };
    expect(localFeedBody.ok).toBe(true);
    expect(localFeedBody.spaceKey).toBe("gamma");
    expect(localFeedBody.feed).toHaveLength(25);
    expect(localFeedBody.totalCount).toBe(150);
    expect(localFeedBody.hasMore).toBe(true);
    expect(localFeedBody.feed[24]!.id).toBe("gamma-msg-150");

    // S7: Remote GET /api/spaces/gamma/feed WITHOUT paired device credential -> 403
    const unauthRemote = await fetch(`http://127.0.0.1:${remotePort}/api/spaces/gamma/feed`, {
      headers: {
        Host: "desk.example.ts.net",
        "Tailscale-User-Login": "alice@example.com",
      },
    });
    expect(unauthRemote.status).toBe(403);

    // Remote GET /api/spaces/delta/feed (private local:true Space) while locked -> 403 locked:true, zero items!
    const lockedPrivRes = await fetch(`http://127.0.0.1:${remotePort}/api/spaces/delta/feed`, {
      headers: remoteHeaders,
    });
    expect(lockedPrivRes.status).toBe(403);
    const lockedPrivBody = (await lockedPrivRes.json()) as { ok: boolean; locked?: boolean; feed: FeedItem[] };
    expect(lockedPrivBody.ok).toBe(false);
    expect(lockedPrivBody.locked).toBe(true);
    expect(lockedPrivBody.feed).toHaveLength(0);

    // Remote GET /api/spaces/beta/feed (non-private Space with 1 historical local item) while locked -> redacts that item!
    const lockedMixedRes = await fetch(`http://127.0.0.1:${remotePort}/api/spaces/beta/feed?limit=150`, {
      headers: remoteHeaders,
    });
    expect(lockedMixedRes.status).toBe(200);
    const lockedMixedBody = (await lockedMixedRes.json()) as { ok: boolean; feed: FeedItem[] };
    expect(lockedMixedBody.ok).toBe(true);
    expect(lockedMixedBody.feed).toHaveLength(150);
    expect(lockedMixedBody.feed[0]!.text).toContain("Message 1 in beta");
    expect(lockedMixedBody.feed[149]!.text).toBe(REMOTE_REDACTED_FEED_TEXT);

    // Unlock remote (localLockMode: "off") -> private Space feed succeeds with Cache-Control: no-store
    securitySettings.flip("off", remoteSrv);
    const unlockedPrivRes = await fetch(`http://127.0.0.1:${remotePort}/api/spaces/delta/feed?limit=150`, {
      headers: remoteHeaders,
    });
    expect(unlockedPrivRes.status).toBe(200);
    expect(unlockedPrivRes.headers.get("cache-control")).toBe("no-store");
    const unlockedPrivBody = (await unlockedPrivRes.json()) as { ok: boolean; feed: FeedItem[] };
    expect(unlockedPrivBody.ok).toBe(true);
    expect(unlockedPrivBody.feed).toHaveLength(150);
    expect(unlockedPrivBody.feed[0]!.text).toContain("Message 1 in delta");
  });

  it("computeSnapshotDelta handles nullable fields transitioning to null, optional field removal fallback, and pane-level sealed suppression", () => {
    const base = makeHeavySnapshot();
    const next: DeskSnapshot = {
      ...base,
      generatedAt: base.generatedAt + 500,
      herdrError: "temporary glitch",
      reviewQueue: null,
      spaces: base.spaces.map((s, idx) =>
        idx === 0 ? { ...s, ctxPct: null, lastLine: null, gitBranch: null } : s
      ),
    };
    const d1 = computeSnapshotDelta(base, next, { baseSeq: 1, seq: 2 });
    expect(d1.hasChanges).toBe(true);
    expect(d1.delta).not.toBeNull();
    const applied1 = applySnapshotDelta(base, d1.delta!);
    expect(applied1.herdrError).toBe("temporary glitch");
    expect(applied1.reviewQueue).toBeNull();
    expect(applied1.spaces[0]!.ctxPct).toBeNull();
    expect(applied1.spaces[0]!.lastLine).toBeNull();
    expect(applied1.spaces[0]!.gitBranch).toBeNull();

    // Clearing herdrError back to null
    const next2: DeskSnapshot = { ...next, generatedAt: next.generatedAt + 500, herdrError: null };
    const d2 = computeSnapshotDelta(next, next2, { baseSeq: 2, seq: 3 });
    expect(d2.hasChanges).toBe(true);
    expect(d2.delta).not.toBeNull();
    expect(applySnapshotDelta(applied1, d2.delta!).herdrError).toBeNull();

    // Astra MEDIUM #1: removing an optional top-level field (security present -> absent) must fall back cleanly to null delta (full snapshot)
    const { security: _omittedSecurity, ...withoutSecurity } = next2;
    const nextNoSecurity: DeskSnapshot = { ...withoutSecurity, generatedAt: next2.generatedAt + 500 };
    const dSecurityRemoved = computeSnapshotDelta(next2, nextNoSecurity, { baseSeq: 3, seq: 4 });
    expect(dSecurityRemoved.hasChanges).toBe(true);
    expect(dSecurityRemoved.delta).toBeNull();
    expect(dSecurityRemoved.effectiveNext.security).toBeUndefined();

    // Astra R2 HIGH #2: optional fields transitioning null -> undefined or [] -> undefined also require full-snapshot fallback
    const { reviewQueue: _omittedRq, ...withoutReviewQueue } = next2;
    const nextNoReviewQueue: DeskSnapshot = { ...withoutReviewQueue, generatedAt: next2.generatedAt + 600 };
    const dReviewQueueRemoved = computeSnapshotDelta(next2, nextNoReviewQueue, { baseSeq: 3, seq: 4 });
    expect(dReviewQueueRemoved.hasChanges).toBe(true);
    expect(dReviewQueueRemoved.delta).toBeNull();
    expect(dReviewQueueRemoved.effectiveNext.reviewQueue).toBeUndefined();

    const nextNoQueuedPrompts: DeskSnapshot = {
      ...next2,
      generatedAt: next2.generatedAt + 700,
      spaces: next2.spaces.map((s, idx) => {
        if (idx !== 0) return s;
        const { queuedPrompts: _omittedQp, ...rest } = s;
        return rest;
      }),
    };
    const dQueuedPromptsRemoved = computeSnapshotDelta(next2, nextNoQueuedPrompts, { baseSeq: 3, seq: 4 });
    expect(dQueuedPromptsRemoved.hasChanges).toBe(true);
    expect(dQueuedPromptsRemoved.delta).toBeNull();
    expect(dQueuedPromptsRemoved.effectiveNext.spaces[0]!.queuedPrompts).toBeUndefined();

    // Opus MEDIUM #3: pane-level sealed Space (space.local=false, panes[0].local=true) is suppressed when suppressLocalSpaceUpdates=true
    const paneSealedBase: DeskSnapshot = {
      ...base,
      spaces: base.spaces.map((s, idx) =>
        idx === 4
          ? {
              ...s,
              local: false,
              panes: s.panes.map((p) => ({ ...p, local: true })),
            }
          : s
      ),
    };
    const paneSealedNext: DeskSnapshot = {
      ...paneSealedBase,
      generatedAt: paneSealedBase.generatedAt + 500,
      spaces: paneSealedBase.spaces.map((s, idx) =>
        idx === 4
          ? {
              ...s,
              summary: "Secret pane update",
              updatedAt: paneSealedBase.generatedAt + 500,
            }
          : s
      ),
    };
    const dPaneSealed = computeSnapshotDelta(paneSealedBase, paneSealedNext, {
      baseSeq: 1,
      seq: 2,
      suppressLocalSpaceUpdates: true,
    });
    expect(dPaneSealed.hasChanges).toBe(false);
    expect(dPaneSealed.delta).toBeNull();
  });

  it("Astra HIGH #1: closes/terminates a backed-up remote client immediately on relock instead of dropping the redacted snapshot", async () => {
    const maxBuf = 128 * 1024;
    const { remoteSrv, remotePort, securitySettings, remoteHeaders } = await startLocalAndRemoteServers({
      initialLockMode: "off",
      wsMaxPushBufferedBytes: maxBuf,
      wsMaxPushConsecutiveDrops: 50,
    });

    const initialSnap = makeHeavySnapshot({ port: remotePort, portKind: "remote", includePrivate: true });
    remoteSrv.pushExternalSnapshot(initialSnap);

    // Open a paused raw WS socket on the remote port so its TCP receive buffer backs up
    const pausedSock = await new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: remotePort }, () => {
        const key = crypto.randomBytes(16).toString("base64");
        sock.write(
          [
            `GET /api/ws?caps=${CAP_SNAPSHOT_DELTA_V1} HTTP/1.1`,
            `Host: ${remoteHeaders.Host}`,
            `Tailscale-User-Login: ${remoteHeaders["Tailscale-User-Login"]}`,
            `Authorization: ${remoteHeaders.Authorization}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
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
          sock.off("data", onData);
          if (!headerBuf.startsWith("HTTP/1.1 101")) {
            sock.destroy();
            reject(new Error(`WS upgrade failed: ${headerBuf.split("\r\n")[0]}`));
            return;
          }
          sock.pause();
          resolve(sock);
        }
      };
      sock.on("data", onData);
      sock.once("error", reject);
    });
    cleanupHandles.push(() => {
      try {
        pausedSock.destroy();
      } catch {
        // ignore
      }
    });

    // Wait for remote client registration
    const waitUntil = async (fn: () => boolean, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 15));
      }
      return fn();
    };
    expect(await waitUntil(() => remoteSrv.getWsClientCount() === 1)).toBe(true);

    // Fill the paused socket's kernel send buffer past maxBuf (staying below 4*maxBuf so normal backpressure only drops)
    // Use ~200 KB snapshots so each push adds ~200 KB once kernel buffer fills.
    for (let i = 0; i < 20 && remoteSrv.getMaxWsBufferedBytes() <= maxBuf; i++) {
      const stepSnap: DeskSnapshot = {
        ...initialSnap,
        generatedAt: initialSnap.generatedAt + (i + 1) * 1000,
        spaces: initialSnap.spaces.map((s) => ({
          ...s,
          feed: makeFeedItems(`${s.spaceKey}-fill-${i}`, 80, { padBytes: 250, local: s.local }),
        })),
      };
      remoteSrv.pushExternalSnapshot(stepSnap);
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(remoteSrv.getWsClientCount()).toBe(1);
    expect(remoteSrv.getMaxWsBufferedBytes()).toBeGreaterThan(maxBuf);

    let sockAbortedOrClosed = false;
    pausedSock.on("close", () => {
      sockAbortedOrClosed = true;
    });
    pausedSock.on("error", () => {
      sockAbortedOrClosed = true;
    });

    // Now relock ("off" -> "background"): must immediately terminate the backed-up remote client (never flush queued unlocked frames!)
    securitySettings.flip("background", remoteSrv);
    expect(await waitUntil(() => remoteSrv.getWsClientCount() === 0)).toBe(true);
    expect(remoteSrv.getMaxWsBufferedBytes()).toBe(0);

    // Resume client socket and confirm the underlying transport actually aborted/closed
    pausedSock.resume();
    expect(await waitUntil(() => sockAbortedOrClosed)).toBe(true);
  });

  it("Astra HIGH #2 + Opus MEDIUM #1: rapid client-triggered resync/select_space frames obey backpressure cap and terminate stalled clients", async () => {
    const { localSrv, localPort } = await startLocalAndRemoteServers({
      wsMaxPushBufferedBytes: 2048,
      wsMaxPushConsecutiveDrops: 3,
    });

    const heavySnap = makeHeavySnapshot({ port: localPort });
    localSrv.pushExternalSnapshot(heavySnap);

    const encodeMaskedClientTextFrame = (text: string): Buffer => {
      const payload = Buffer.from(text, "utf8");
      const mask = crypto.randomBytes(4);
      const len = payload.length;
      const header =
        len < 126
          ? Buffer.from([0x81, 0x80 | len])
          : Buffer.from([0x81, 0x80 | 126, (len >> 8) & 0xff, len & 0xff]);
      const masked = Buffer.alloc(len);
      for (let i = 0; i < len; i++) {
        masked[i] = payload[i]! ^ mask[i % 4]!;
      }
      return Buffer.concat([header, mask, masked]);
    };

    const pausedSock = await new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: localPort }, () => {
        const key = crypto.randomBytes(16).toString("base64");
        sock.write(
          [
            `GET /api/ws?caps=${CAP_SNAPSHOT_DELTA_V1},${CAP_LAZY_FEEDS_V1}&activeSpace=alpha HTTP/1.1`,
            `Host: 127.0.0.1:${localPort}`,
            `Origin: http://127.0.0.1:${localPort}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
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
          sock.off("data", onData);
          if (!headerBuf.startsWith("HTTP/1.1 101")) {
            sock.destroy();
            reject(new Error(`WS upgrade failed: ${headerBuf.split("\r\n")[0]}`));
            return;
          }
          sock.pause();
          resolve(sock);
        }
      };
      sock.on("data", onData);
      sock.once("error", reject);
    });
    cleanupHandles.push(() => {
      try {
        pausedSock.destroy();
      } catch {
        // ignore
      }
    });

    const waitUntil = async (fn: () => boolean, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return fn();
    };
    expect(await waitUntil(() => localSrv.getWsClientCount() === 1)).toBe(true);

    // Spam rapid resync and select_space frames without draining socket reads:
    // backpressure guard must terminate the stalled client instead of queuing unbounded frames.
    const frames = [
      encodeMaskedClientTextFrame(JSON.stringify({ type: "resync" })),
      encodeMaskedClientTextFrame(JSON.stringify({ type: "select_space", spaceKey: "beta" })),
      encodeMaskedClientTextFrame(JSON.stringify({ type: "select_space", spaceKey: "gamma" })),
    ];
    for (let i = 0; i < 40 && localSrv.getWsClientCount() > 0; i++) {
      try {
        pausedSock.write(frames[i % frames.length]!);
      } catch {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(await waitUntil(() => localSrv.getWsClientCount() === 0)).toBe(true);
    expect(localSrv.getMaxWsBufferedBytes()).toBe(0);
  });
});
