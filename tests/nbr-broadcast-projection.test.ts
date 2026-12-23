import http from "node:http";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  CAP_FEED_PATCH_TAIL_V1,
  CAP_LAZY_FEEDS_V1,
  CAP_SNAPSHOT_DELTA_V1,
  type DeskSnapshot,
  type FeedItem,
  type Space,
  type WsSnapshotDeltaMessage,
} from "@desk-v2/schema";
import {
  applySnapshotDelta,
  buildDemoFixture,
  createDeskServer,
  createSecuritySettingsController,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskServerHandle,
} from "@desk-v2/server";

const budgetPasses = vi.hoisted(() => ({ count: 0 }));

vi.mock("../packages/server/src/adapters/herdrArtifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../packages/server/src/adapters/herdrArtifacts.js")>();
  return {
    ...actual,
    enforceSnapshotByteBudget: (...args: Parameters<typeof actual.enforceSnapshotByteBudget>) => {
      budgetPasses.count += 1;
      return actual.enforceSnapshotByteBudget(...args);
    },
  };
});

const CURRENT_CAPS = [CAP_SNAPSHOT_DELTA_V1, CAP_LAZY_FEEDS_V1, CAP_FEED_PATCH_TAIL_V1].join(",");
const THROTTLE_MS = 45_000;

const cleanup: Array<() => Promise<void> | void> = [];
let nowMs = 0;

beforeEach(() => {
  nowMs = 1_000_000;
});

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

interface Client {
  readonly ws: WebSocket;
  readonly frames: Array<{ readonly type: string }>;
  /** What the app would show after applying every frame so far. */
  readonly state: () => DeskSnapshot;
}

async function startServer(portKind: "local" | "remote", initial: DeskSnapshot) {
  const fixture = buildDemoFixture();
  const store = createSqliteEventStore(":memory:");
  const cfg = await Effect.runPromise(
    loadConfig({
      port: 0,
      seatsDir: "/Users/alice/.desk-server/seats",
      tailnet: { enabled: true, host: "desk.example.ts.net", port: 0, https: true, logins: ["alice@example.com"] },
    })
  );
  const herdr = makeHerdrAdapter({
    deskV1StateDir: cfg.deskV1StateDir,
    seatsDir: cfg.seatsDir,
    scratchDir: cfg.scratchDir,
    userName: "Alice",
    store,
    fixture,
  });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: cfg.deskV1StateDir, store, fixtureDecisions: [] });
  let ref: DeskServerHandle | null = null;
  const srv = createDeskServer(
    {
      cfg,
      guard: makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet }),
      store,
      securitySettings: createSecuritySettingsController({ initialMode: "background" }),
      herdr,
      askJake,
      rollover: makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true }),
      voice: makeVoiceService({
        cfg: cfg.voice,
        userName: "Alice",
        getSnapshot: () => ref!.getSnapshot(),
        herdr,
        askJake,
      }),
    },
    { portKind, pollMs: 0, wsHeartbeatMs: 0, wsVolatileTelemetryThrottleMs: THROTTLE_MS, wsClock: () => nowMs }
  );
  ref = srv;
  const port = await new Promise<number>((resolve) => {
    (srv.server as http.Server).listen(0, "127.0.0.1", () => {
      const addr = srv.server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
  cleanup.push(async () => {
    await srv.close();
    store.close();
  });
  const token = "test-device-token-0123456789abcdef";
  store.upsertDevice("dev-1", "iPhone Test", token, Date.now() + 86_400_000);
  srv.pushExternalSnapshot(initial);

  const headers =
    portKind === "local"
      ? { Origin: `http://127.0.0.1:${port}` }
      : {
          Host: "desk.example.ts.net",
          "Tailscale-User-Login": "alice@example.com",
          Authorization: `Bearer ${token}`,
        };
  const connect = async (query: string): Promise<Client> => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws${query}`, { headers });
    cleanup.push(() => ws.terminate());
    const frames: Client["frames"] = [];
    let state: DeskSnapshot | null = null;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string; snapshot: DeskSnapshot };
      if (msg.type === "pong") return;
      state = msg.type === "snapshot" ? msg.snapshot : applySnapshotDelta(state!, msg as unknown as WsSnapshotDeltaMessage);
      frames.push(msg);
    });
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    return { ws, frames, state: () => state! };
  };
  return { srv, connect };
}

/** Round-trips a ping, so every frame the server already queued has arrived. */
async function settle(...clients: ReadonlyArray<Client>): Promise<void> {
  await Promise.all(
    clients.map(
      ({ ws }) =>
        new Promise<void>((resolve) => {
          const onMessage = (raw: WebSocket.RawData) => {
            if ((JSON.parse(raw.toString()) as { type: string }).type !== "pong") return;
            ws.off("message", onMessage);
            resolve();
          };
          ws.on("message", onMessage);
          ws.send(JSON.stringify({ type: "ping" }));
        })
    )
  );
}

function row(space: string, n: number, text = `Message ${n} in ${space}`): FeedItem {
  return {
    id: `${space}-${n}`,
    paneId: `w-${space}:p1`,
    role: n % 2 === 0 ? "assistant" : "user",
    text,
    at: new Date(Date.UTC(2026, 11, 10, 12, 0, n)).toISOString(),
    local: false,
  };
}

function makeSnapshot(rowChars = 40): DeskSnapshot {
  const demo = buildDemoFixture();
  const spaces: Space[] = ["alpha", "beta", "gamma", "vault"].map((spaceKey, i) => ({
    ...demo.spaces[0]!,
    spaceKey,
    workspaceId: `w-${spaceKey}`,
    label: spaceKey.toUpperCase(),
    number: i + 1,
    isAthena: false,
    focused: i === 0,
    local: spaceKey === "vault",
    primaryPaneId: `w-${spaceKey}:p1`,
    panes: demo.spaces[0]!.panes.slice(0, 1).map((p) => ({
      ...p,
      paneId: `w-${spaceKey}:p1`,
      workspaceId: `w-${spaceKey}`,
      local: spaceKey === "vault",
    })),
    feed: Array.from({ length: 150 }, (_, n) => row(spaceKey, n, `Message ${n} in ${spaceKey} ${"x".repeat(rowChars)}`)),
  }));
  return {
    schemaVersion: "desk-v2-1",
    generatedAt: 1_796_500_000_000,
    port: 8765,
    portKind: "local",
    herdrOnline: true,
    herdrError: null,
    spaces,
    decisions: [],
    permissions: [],
    rolloverCandidates: [],
    voice: { engine: "native_cli", label: "Voice ready", ready: true, isCloud: false, audioOut: "pcm16", hint: "Ready" },
    telemetry: demo.telemetry,
  } as DeskSnapshot;
}

/** The next poll: every wall-clock field moves on, and `edit` changes one Space's feed. */
function nextTick(
  snap: DeskSnapshot,
  edit?: { readonly space: string; readonly feed: (feed: ReadonlyArray<FeedItem>) => ReadonlyArray<FeedItem> }
): DeskSnapshot {
  const at = snap.generatedAt + 2_500;
  return {
    ...snap,
    generatedAt: at,
    telemetry: { ...snap.telemetry, updatedAt: at },
    spaces: snap.spaces.map((s) => ({
      ...s,
      updatedAt: at,
      feed: edit?.space === s.spaceKey ? edit.feed(s.feed) : s.feed,
    })),
  };
}

const feedOf = (snap: DeskSnapshot, spaceKey: string) => snap.spaces.find((s) => s.spaceKey === spaceKey)!.feed;

describe("snapshot broadcasts are decided on what each client is sent", () => {
  it("builds only the projection its clients receive", async () => {
    let snap = makeSnapshot();
    const { srv, connect } = await startServer("local", snap);
    const phone = await connect(`?caps=${CURRENT_CAPS}&activeSpace=alpha`);

    budgetPasses.count = 0;
    snap = nextTick(snap, { space: "alpha", feed: (f) => [...f, row("alpha", 150)] });
    srv.pushExternalSnapshot(snap);
    await settle(phone);
    expect(feedOf(phone.state(), "alpha").at(-1)!.id).toBe("alpha-150");
    expect(budgetPasses.count).toBe(1);

    // A client without the capabilities still gets every feed in full, beside the lazy one.
    const legacy = await connect("");
    snap = nextTick(snap, { space: "beta", feed: (f) => [...f, row("beta", 150)] });
    srv.pushExternalSnapshot(snap);
    await settle(phone, legacy);
    expect(legacy.frames.map((f) => f.type)).toEqual(["snapshot", "snapshot"]);
    expect(feedOf(legacy.state(), "beta")).toHaveLength(151);
    expect(feedOf(legacy.state(), "gamma")).toHaveLength(150);
    expect(feedOf(phone.state(), "beta").at(-1)!.id).toBe("beta-150");
    expect(feedOf(phone.state(), "beta").length).toBeLessThan(150);

    // Nothing new: neither is woken.
    snap = nextTick(snap);
    srv.pushExternalSnapshot(snap);
    await settle(phone, legacy);
    expect([phone.frames.length, legacy.frames.length]).toEqual([3, 2]);
  });

  it("does not wake a lazy client for a row it does not hold, but does for one only the full snapshot dropped", async () => {
    // Four Spaces of 150 rows at ~1 KB exceed the 380 KB budget, so the full projection sheds old rows.
    let snap = makeSnapshot(900);
    const { srv, connect } = await startServer("local", snap);
    const phone = await connect(`?caps=${CURRENT_CAPS}&activeSpace=alpha`);
    expect(feedOf(phone.state(), "alpha")).toHaveLength(150);
    const edited = (f: ReadonlyArray<FeedItem>) => f.map((it, i) => (i === 120 ? { ...it, text: "edited" } : it));

    snap = nextTick(snap, { space: "beta", feed: edited });
    srv.pushExternalSnapshot(snap);
    await settle(phone);
    expect(phone.frames).toHaveLength(1);

    const firstRow = (f: ReadonlyArray<FeedItem>) => [{ ...f[0]!, text: "corrected" }, ...f.slice(1)];
    snap = nextTick(snap, { space: "alpha", feed: firstRow });
    srv.pushExternalSnapshot(snap);
    await settle(phone);
    expect(feedOf(phone.state(), "alpha")[0]!.text).toBe("corrected");
  });

  it("keeps suppression and the telemetry throttle across a Space switch, with clients on different Spaces", async () => {
    let snap = makeSnapshot();
    const { srv, connect } = await startServer("local", snap);
    const phone = await connect(`?caps=${CURRENT_CAPS}&activeSpace=alpha`);
    const mac = await connect(`?caps=${CURRENT_CAPS}&activeSpace=gamma`);

    phone.ws.send(JSON.stringify({ type: "select_space", spaceKey: "beta" }));
    await settle(phone);
    expect(phone.frames).toHaveLength(2);
    expect(feedOf(phone.state(), "beta")).toHaveLength(150);

    nowMs += 2_500;
    snap = nextTick(snap);
    srv.pushExternalSnapshot(snap);
    await settle(phone, mac);
    expect([phone.frames.length, mac.frames.length]).toEqual([2, 1]);

    snap = nextTick(snap, { space: "beta", feed: (f) => [...f, row("beta", 150)] });
    srv.pushExternalSnapshot(snap);
    await settle(phone, mac);
    expect(feedOf(phone.state(), "beta")).toHaveLength(151);
    expect(feedOf(mac.state(), "beta").at(-1)!.id).toBe("beta-150");
    expect(feedOf(mac.state(), "gamma")).toHaveLength(150);
    expect([phone.frames.length, mac.frames.length]).toEqual([3, 2]);

    // A late joiner on an already watched Space neither misses rows nor delays the heartbeat.
    nowMs += THROTTLE_MS - 1;
    const late = await connect(`?caps=${CURRENT_CAPS}&activeSpace=beta`);
    expect(feedOf(late.state(), "beta")).toHaveLength(151);
    snap = nextTick(snap);
    srv.pushExternalSnapshot(snap);
    await settle(phone, mac, late);
    expect([phone.frames.length, mac.frames.length, late.frames.length]).toEqual([3, 2, 1]);

    nowMs += 1;
    snap = nextTick(snap);
    srv.pushExternalSnapshot(snap);
    await settle(phone, mac, late);
    expect([phone.frames.length, mac.frames.length, late.frames.length]).toEqual([4, 3, 2]);
    expect(phone.state().generatedAt).toBe(snap.generatedAt);
  });

  it("never wakes a locked remote client for private Space activity", async () => {
    let snap = makeSnapshot();
    const { srv, connect } = await startServer("remote", snap);
    const phone = await connect(`?caps=${CURRENT_CAPS}&activeSpace=vault`);
    expect(JSON.stringify(phone.state())).not.toContain("in vault");

    snap = nextTick(snap, { space: "vault", feed: (f) => f.map((it) => ({ ...it, text: `${it.text} secret` })) });
    srv.pushExternalSnapshot(snap);
    await settle(phone);
    expect(phone.frames).toHaveLength(1);

    snap = nextTick(snap, { space: "alpha", feed: (f) => [...f, row("alpha", 150)] });
    srv.pushExternalSnapshot(snap);
    await settle(phone);
    expect(feedOf(phone.state(), "alpha").at(-1)!.id).toBe("alpha-150");
    expect(JSON.stringify(phone.frames)).not.toMatch(/in vault|secret/);
  });
});
