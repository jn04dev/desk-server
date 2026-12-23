import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { VOICE_SUBPROTOCOL } from "@desk-v2/schema";
import {
  buildDemoFixture,
  createDeskServer,
  createSqliteEventStore,
  hashDeviceKey,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskServerHandle,
  type PairedDevice,
} from "@desk-v2/server";
import { createWsLiveCheck, WS_SESSION_EXPIRED } from "../packages/server/src/security/wsLiveCheck.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const DEVICE = "dev-hw";
const PAIRING_KEY = "static-pairing-key-1-1234567890abcdef";

/** The remote listener with one paired phone that signs in with hardware session tokens. */
async function startRemote() {
  const store = createSqliteEventStore(":memory:");
  const tailnet = {
    enabled: true,
    port: 0,
    host: "desk.example.ts.net",
    https: true,
    logins: ["owner@example.com"],
    deviceDays: 30,
  };
  const cfg = await Effect.runPromise(
    loadConfig({ port: 0, tailnet, security: { requireHardwareKeys: false, localLockMode: "background" } })
  );
  const dirs = { deskV1StateDir: "/tmp/desk-v2-unused", seatsDir: "/tmp/desk-v2-unused", scratchDir: "/tmp" };
  const herdr = makeHerdrAdapter({ ...dirs, userName: "Alice", store, fixture: buildDemoFixture() });
  const askJake = makeAskJakeAdapter({ ...dirs, store, fixtureDecisions: [] });
  let server!: DeskServerHandle;
  const voice = makeVoiceService({ cfg: cfg.voice, userName: "Alice", getSnapshot: () => server.getSnapshot(), herdr, askJake });
  server = createDeskServer(
    {
      cfg,
      guard: makeSecurityGuard({ localPort: 8775, devOrigins: [], tailnet }),
      store,
      herdr,
      askJake,
      rollover: makeRolloverAdapter({ ...dirs, store, fixtureMode: true }),
      voice,
    },
    { portKind: "remote", pollMs: 0, wsHeartbeatMs: 0 }
  );
  await server.refreshSnapshot();
  const port = await new Promise<number>((resolve) => {
    server.server.listen(0, "127.0.0.1", () => resolve((server.server.address() as { port: number }).port));
  });
  cleanup.push(async () => {
    await server.close();
    store.close();
  });

  const pair = (rawKey: string, ttlMs = 86_400_000) =>
    store.upsertDevice(DEVICE, "iPhone", rawKey, Date.now() + ttlMs, null, {
      devicePublicKey: "device-key",
      biometricPublicKey: "face-id-key",
    });
  const headers = (token: string) => ({
    Host: tailnet.host,
    "Tailscale-User-Login": "owner@example.com",
    Authorization: `Bearer ${token}`,
  });
  let tokens = 0;
  const signIn = (ttlMs: number, rawKey = PAIRING_KEY): string => {
    const token = `session-token-${++tokens}-1234567890abcdef`;
    store.upsertDeviceSession(hashDeviceKey(token), DEVICE, hashDeviceKey(rawKey), Date.now() + ttlMs, 8);
    return token;
  };
  const openSpace = server.getSnapshot().spaces.find((s) => !s.local && !s.panes.some((p) => p.local) && s.primaryPaneId)!;

  /** Resolves once the server has sent something, so the connection is really serving. */
  const connect = async (kind: (typeof STREAMS)[number], token: string) => {
    let path = "/api/ws";
    let protocols: string[] = [];
    if (kind === "terminal") path = `/api/terminal/${encodeURIComponent(openSpace.primaryPaneId!)}/ws?format=text`;
    if (kind === "voice") {
      path = "/api/voicews";
      const res = await fetch(`http://127.0.0.1:${port}/api/voice`, {
        method: "POST",
        headers: { ...headers(token), "Content-Type": "application/json" },
        body: JSON.stringify({ action: "session", mode: "live", spaceKey: openSpace.spaceKey }),
      });
      protocols = [VOICE_SUBPROTOCOL, `desk-ticket-${((await res.json()) as { ticket: string }).ticket}`];
    }
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols, { headers: headers(token) });
    cleanup.push(() => ws.terminate());
    const got: string[] = [];
    ws.on("message", (raw) => got.push(raw.toString()));
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }))
    );
    await new Promise((resolve, reject) => {
      ws.once("message", resolve);
      ws.once("error", reject);
    });
    const ping = () => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
    };
    const pong = async () => {
      ping();
      for (let i = 0; i < 100; i++) {
        if (got.some((m) => m.includes('"pong"'))) return true;
        await new Promise((r) => setTimeout(r, 10));
      }
      return false;
    };
    return { ws, closed, ping, pong };
  };
  return { store, server, port, pair, signIn, headers, connect };
}

const STREAMS = ["snapshot", "voice", "terminal"] as const;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.each(STREAMS)("an open %s connection opened with a session token", (kind) => {
  it("stays while the token and the pairing are valid", async () => {
    const t = await startRemote();
    t.pair(PAIRING_KEY);
    const c = await t.connect(kind, t.signIn(60_000));
    t.server.sweepRevokedSessions();
    expect(await c.pong()).toBe(true);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closes with 4408, not 4401, when the token expires, and a new token connects again", async () => {
    const t = await startRemote();
    t.pair(PAIRING_KEY);
    const c = await t.connect(kind, t.signIn(500));
    expect(await c.pong()).toBe(true);
    await pause(550);
    c.ping();
    expect(await c.closed).toEqual({ code: 4408, reason: "session expired, re-authenticate" });

    expect(t.store.getDeviceById(DEVICE)).not.toBeNull();
    const again = await t.connect(kind, t.signIn(60_000));
    expect(await again.pong()).toBe(true);
  });

  it("closes with 4408 when the record of the expired token is already gone", async () => {
    const t = await startRemote();
    t.pair(PAIRING_KEY);
    const c = await t.connect(kind, t.signIn(300));
    await pause(350);
    t.store.pruneDeviceSessions(Date.now(), 0);
    c.ping();
    expect((await c.closed).code).toBe(4408);
  });

  it("closes with 4401 when the device is forgotten, paired again or past its pairing date", async () => {
    const endings: Array<(t: Awaited<ReturnType<typeof startRemote>>) => void> = [
      (t) => t.store.forgetDevice(DEVICE),
      (t) => t.pair("static-pairing-key-2-1234567890abcdef"),
      (t) => t.pair(PAIRING_KEY, -1),
    ];
    for (const end of endings) {
      const t = await startRemote();
      t.pair(PAIRING_KEY);
      const c = await t.connect(kind, t.signIn(60_000));
      end(t);
      c.ping();
      expect((await c.closed).code).toBe(4401);
    }
  });

  it("closes with 4401 when the device is revoked from the Mac", async () => {
    const t = await startRemote();
    t.pair(PAIRING_KEY);
    const c = await t.connect(kind, t.signIn(60_000));
    t.store.forgetDevice(DEVICE);
    t.server.sweepRevokedSessions(DEVICE);
    expect((await c.closed).code).toBe(4401);
  });
});

describe("a snapshot stream nobody types into", () => {
  it("gets no further snapshot after its token expires, and the sweep ends it", async () => {
    const t = await startRemote();
    t.pair(PAIRING_KEY);
    const token = t.signIn(300);
    const broadcast = await t.connect("snapshot", token);
    const swept = await t.connect("snapshot", token);
    await pause(350);
    let frames = 0;
    broadcast.ws.on("message", () => frames++);
    t.server.pushExternalSnapshot({ ...t.server.getSnapshot(), generatedAt: Date.now(), spaces: [] });
    expect((await broadcast.closed).code).toBe(4408);
    expect(frames).toBe(0);
    t.server.sweepRevokedSessions();
    expect((await swept.closed).code).toBe(4408);
  });

  it("cannot be opened with an expired token", async () => {
    const t = await startRemote();
    t.pair(PAIRING_KEY);
    await expect(t.connect("snapshot", t.signIn(-1))).rejects.toThrow("401");
  });
});

it("keeps a connection of a device without hardware keys, which has no session token to expire", async () => {
  const t = await startRemote();
  t.store.upsertDevice(DEVICE, "iPhone", PAIRING_KEY, Date.now() + 86_400_000);
  const c = await t.connect("snapshot", PAIRING_KEY);
  t.server.sweepRevokedSessions();
  expect(await c.pong()).toBe(true);
  t.store.forgetDevice(DEVICE);
  c.ping();
  expect((await c.closed).code).toBe(4401);
});

it.each([
  ["finds nothing", { lookupSessionToken: () => undefined as never }],
  ["is not there", {}],
])("ends a session connection with 4408 when the token lookup %s", (_case, lookup) => {
  const device = {
    id: DEVICE,
    label: "iPhone",
    keyHash: "hash",
    expiresAt: Date.now() + 60_000,
    devicePublicKey: "device-key",
  } as unknown as PairedDevice;
  const check = createWsLiveCheck({
    deviceLookup: { lookupByRawKey: () => null, getDeviceById: () => device, ...lookup },
    rawKey: "session-token",
    deviceId: DEVICE,
    isStopping: () => false,
  });
  expect(check()).toBe(WS_SESSION_EXPIRED);
  expect(WS_SESSION_EXPIRED.code).toBe(4408);
});
