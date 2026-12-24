import crypto from "node:crypto";
import net from "node:net";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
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

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length > 0) await cleanup.pop()!();
});

const TOKEN = "test-device-token-0123456789abcdef";
const TAILNET = {
  enabled: true,
  port: 0,
  host: "desk.example.ts.net",
  https: true,
  logins: ["alice@example.com"],
  deviceDays: 30,
};
const HEADERS = {
  Host: TAILNET.host,
  Origin: `https://${TAILNET.host}`,
  "Tailscale-User-Login": "alice@example.com",
  Authorization: `Bearer ${TOKEN}`,
};
const OPEN_LABEL = "AURORA BOOKING";

/** The remote listener over the demo fleet, with one paired phone. */
async function startRemote(opts: { deskWorkspaceLabel?: string; wsCloseGraceMs?: number } = {}) {
  const store = createSqliteEventStore(":memory:");
  const cfg = await Effect.runPromise(
    loadConfig({
      port: 0,
      tailnet: TAILNET,
      deskWorkspaceLabel: opts.deskWorkspaceLabel ?? "DESK",
      security: { requireHardwareKeys: false, localLockMode: "background" },
    })
  );
  const dirs = { deskV1StateDir: "/tmp/desk-v2-unused", seatsDir: "/tmp/desk-v2-unused", scratchDir: "/tmp" };
  const herdr = makeHerdrAdapter({ ...dirs, userName: "Alice", store, fixture: buildDemoFixture() });
  const askJake = makeAskJakeAdapter({ ...dirs, store, fixtureDecisions: [] });
  let server!: DeskServerHandle;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    getSnapshot: () => server.getSnapshot(),
    herdr,
    askJake,
  });
  server = createDeskServer(
    {
      cfg,
      guard: makeSecurityGuard({ localPort: 8775, devOrigins: [], tailnet: TAILNET }),
      store,
      herdr,
      askJake,
      rollover: makeRolloverAdapter({ ...dirs, store, fixtureMode: true }),
      voice,
    },
    { portKind: "remote", pollMs: 0, wsHeartbeatMs: 0, wsCloseGraceMs: opts.wsCloseGraceMs }
  );
  await server.refreshSnapshot();
  store.upsertDevice("dev-1", "Phone", TOKEN, Date.now() + 86_400_000);
  const port = await new Promise<number>((resolve) => {
    server.server.listen(0, "127.0.0.1", () => resolve((server.server.address() as net.AddressInfo).port));
  });
  let closing: Promise<void> | null = null;
  const close = () => (closing ??= server.close());
  cleanup.push(async () => {
    await close();
    store.close();
  });
  const paneId = server.getSnapshot().spaces.find((s) => s.label === OPEN_LABEL)!.primaryPaneId!;
  return { herdr, port, close, terminalPath: `/api/terminal/${encodeURIComponent(paneId)}` };
}

/** Completes the handshake by hand, then never answers anything: not a ping, not a close frame. */
async function connectWedged(port: number, route: string): Promise<{ gone: Promise<void> }> {
  const socket = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  cleanup.push(() => void socket.destroy());
  const gone = new Promise<void>((resolve) => {
    socket.once("end", resolve);
    socket.once("close", () => resolve());
  });
  socket.on("error", () => {});
  const lines = Object.entries({
    ...HEADERS,
    Connection: "Upgrade",
    Upgrade: "websocket",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
  }).map(([k, v]) => `${k}: ${v}`);
  const answered = new Promise<string>((resolve) => socket.once("data", (d) => resolve(d.toString("latin1"))));
  socket.on("data", () => {});
  socket.write(`GET ${route} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
  expect(await answered).toMatch(/^HTTP\/1\.1 101 /);
  return { gone };
}

async function connect(port: number, route: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`, { headers: HEADERS });
  cleanup.push(() => ws.terminate());
  await new Promise((resolve, reject) => {
    ws.once("message", resolve);
    ws.once("error", reject);
  });
  return ws;
}

describe("shutdown with open WebSocket clients", () => {
  it.each(["snapshot", "terminal"])("cuts off a wedged %s client after the grace window", async (kind) => {
    const desk = await startRemote({ wsCloseGraceMs: 50 });
    const client = await connectWedged(desk.port, kind === "snapshot" ? "/api/ws" : `${desk.terminalPath}/ws`);
    const closed = desk.close().then(() => "closed");
    const tooSlow = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 3_000));
    expect(await Promise.race([closed, tooSlow])).toBe("closed");
    await client.gone;
  }, 8_000);

  it("lets clients that answer close cleanly and drops the timer at once", async () => {
    const graceMs = 54_321;
    const desk = await startRemote({ wsCloseGraceMs: graceMs });
    const clients = [await connect(desk.port, "/api/ws"), await connect(desk.port, `${desk.terminalPath}/ws`)];
    const codes = clients.map((ws) => new Promise<number>((resolve) => ws.once("close", resolve)));
    const setSpy = vi.spyOn(globalThis, "setTimeout");
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    await desk.close();
    expect(await Promise.all(codes)).toEqual([1001, 1001]);
    const at = setSpy.mock.calls.findIndex(([, ms]) => ms === graceMs);
    expect(at).toBeGreaterThanOrEqual(0);
    const timer = setSpy.mock.results[at]!.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    // The server-side `close` event can land just after the TCP socket ends.
    await vi.waitFor(() => expect(clearSpy.mock.calls.some(([cleared]) => cleared === timer)).toBe(true));
  }, 8_000);
});

describe("the protected workspace label on remote terminal input", () => {
  const typeBothWays = async (deskWorkspaceLabel?: string) => {
    const desk = await startRemote({ deskWorkspaceLabel });
    const typed = vi.spyOn(desk.herdr, "sendTerminalInput");
    const res = await fetch(`http://127.0.0.1:${desk.port}${desk.terminalPath}/input`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    const http = (await res.json()) as { ok: boolean; error?: string };
    const ws = await connect(desk.port, `${desk.terminalPath}/ws`);
    const answer = new Promise<{ ok: boolean; error?: string }>((resolve) =>
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "input_result") resolve(msg);
      })
    );
    ws.send(JSON.stringify({ type: "input", text: "hello" }));
    return { http, ws: await answer, typed };
  };

  it("refuses a custom label over the WebSocket just as over HTTP", async () => {
    const got = await typeBothWays(OPEN_LABEL.toLowerCase());
    expect(got.http).toMatchObject({ ok: false, error: `${OPEN_LABEL} workspace terminal cannot receive remote input.` });
    expect(got.ws).toMatchObject({ ok: false, error: got.http.error });
    expect(got.typed).not.toHaveBeenCalled();
  });

  it("still lets both routes type into a workspace that is not the protected one", async () => {
    const got = await typeBothWays();
    expect(got.http.ok).toBe(true);
    expect(got.ws.ok).toBe(true);
  });
});
