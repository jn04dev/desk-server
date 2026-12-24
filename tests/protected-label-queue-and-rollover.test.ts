import http from "node:http";
import net from "node:net";
import { Effect } from "effect";
import type { Space } from "@desk-v2/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDemoFixture,
  createDeskServer,
  createPromptQueueService,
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
const DIRS = { deskV1StateDir: "/tmp/desk-v2-unused", seatsDir: "/tmp/desk-v2-unused", scratchDir: "/tmp" };
const PROTECTED_LABEL = "Cockpit";

function makeFleet() {
  const store = createSqliteEventStore(":memory:");
  cleanup.push(() => store.close());
  const herdr = makeHerdrAdapter({ ...DIRS, userName: "Alice", store, fixture: buildDemoFixture() });
  const sendPrompt = vi
    .spyOn(herdr, "sendPrompt")
    .mockReturnValue(Effect.succeed({ delivered: true }) as ReturnType<typeof herdr.sendPrompt>);
  return { store, herdr, sendPrompt };
}

/** The idle, non-private demo Space, under the given label. */
function idleSpace(spaces: ReadonlyArray<Space>, label: string): Space {
  return { ...spaces.find((s) => s.workspaceId === "w2D")!, label };
}

describe("prompt queue service", () => {
  const demoSpaces = buildDemoFixture().spaces;

  it.each([
    { configured: PROTECTED_LABEL, label: " cockpit ", refused: true },
    { configured: PROTECTED_LABEL, label: "DESK", refused: false },
    { configured: undefined, label: "desk", refused: true },
    { configured: "  ", label: "DESK", refused: true },
    { configured: undefined, label: "COCKPIT", refused: false },
  ])("label $configured, Space '$label': refused $refused", async ({ configured, label, refused }) => {
    const { store, herdr, sendPrompt } = makeFleet();
    const queue = createPromptQueueService({ store, herdr, deskWorkspaceLabel: configured });
    const res = await queue.enqueueOrDeliver({ space: idleSpace(demoSpaces, label), text: "hello" });
    expect(res.status).toBe(refused ? 403 : 200);
    if (refused) {
      expect(res.body.error).toBe(
        `${configured?.trim().toUpperCase() || "DESK"} workspace cannot receive prompt queue input.`
      );
    }
    expect(sendPrompt).toHaveBeenCalledTimes(refused ? 0 : 1);
  });

  it("never drains a queued prompt into the protected workspace", async () => {
    const { store, herdr, sendPrompt } = makeFleet();
    const queue = createPromptQueueService({ store, herdr, deskWorkspaceLabel: PROTECTED_LABEL });
    const space = idleSpace(demoSpaces, "COCKPIT");
    const at = new Date(0).toISOString();
    store.enqueuePrompt({
      id: "q-0123456789ab",
      spaceKey: space.spaceKey,
      paneId: space.primaryPaneId,
      text: "queued earlier",
      mode: "queue",
      createdAt: at,
      updatedAt: at,
      local: false,
    });
    queue.observeAndDrain([space]);
    await queue.flushPendingDrains();
    expect(sendPrompt).not.toHaveBeenCalled();

    // Control: the same item drains once the Space is no longer the protected one.
    const open = createPromptQueueService({ store, herdr });
    open.observeAndDrain([space]);
    await open.flushPendingDrains();
    expect(sendPrompt).toHaveBeenCalledTimes(1);
  });
});

describe("queue and rollover routes", () => {
  /** The remote listener over the demo fleet, wired by createDeskServer, with one paired phone. */
  async function startRemote(deskWorkspaceLabel: string) {
    const { store, herdr } = makeFleet();
    const cfg = await Effect.runPromise(
      loadConfig({
        port: 0,
        tailnet: TAILNET,
        deskWorkspaceLabel,
        security: { requireHardwareKeys: false, localLockMode: "background" },
      })
    );
    const askJake = makeAskJakeAdapter({ ...DIRS, store, fixtureDecisions: [] });
    // Not given the label, so a refusal can only come from the route.
    const rollover = makeRolloverAdapter({ ...DIRS, store, fixtureMode: true });
    let server!: DeskServerHandle;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      getSnapshot: () => server.getSnapshot(),
      herdr,
      askJake,
    });
    const guard = makeSecurityGuard({ localPort: 8775, devOrigins: [], tailnet: TAILNET });
    server = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice },
      { portKind: "remote", pollMs: 0, wsHeartbeatMs: 0 }
    );
    cleanup.push(() => server.close());
    await server.refreshSnapshot();
    store.upsertDevice("dev-1", "Phone", TOKEN, Date.now() + 86_400_000);
    const port = await new Promise<number>((resolve) => {
      server.server.listen(0, "127.0.0.1", () => resolve((server.server.address() as net.AddressInfo).port));
    });
    const space = server.getSnapshot().spaces.find((s) => s.workspaceId === "w2D")!;

    const send = (method: string, route: string, body: unknown) =>
      new Promise<{ status: number; error?: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            path: route,
            method,
            headers: {
              Host: TAILNET.host,
              Origin: `https://${TAILNET.host}`,
              "Tailscale-User-Login": "alice@example.com",
              Authorization: `Bearer ${TOKEN}`,
              "Content-Type": "application/json",
            },
          },
          (res) => {
            let raw = "";
            res.on("data", (d) => (raw += String(d)));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, error: JSON.parse(raw).error }));
          }
        );
        req.on("error", reject);
        req.end(JSON.stringify(body));
      });
    return {
      queueAdd: () => send("POST", `/api/spaces/${space.spaceKey}/queue`, { text: "hello" }),
      queueEdit: () => send("PATCH", `/api/spaces/${space.spaceKey}/queue/q-0123456789ab`, { text: "hello" }),
      rollover: () =>
        send("POST", "/api/rollover", {
          workspaceId: space.workspaceId,
          paneId: space.primaryPaneId,
          confirmed: true,
          dryRun: true,
          requestId: "rollover-1",
        }),
    };
  }

  // The demo Space w2D is labelled ATHENA, so naming it here makes it the protected workspace.
  it("refuses the workspace named by a custom deskWorkspaceLabel", async () => {
    const remote = await startRemote("Athena");
    const queueError = "ATHENA workspace cannot receive prompt queue input.";
    expect(await remote.queueAdd()).toEqual({ status: 403, error: queueError });
    expect(await remote.queueEdit()).toEqual({ status: 403, error: queueError });
    expect(await remote.rollover()).toEqual({
      status: 403,
      error: "ATHENA workspace is protected and cannot be rolled over.",
    });
  });

  it("serves the same workspace when the label names another one", async () => {
    const remote = await startRemote("DESK");
    expect((await remote.queueAdd()).status).toBe(200);
    expect((await remote.queueEdit()).status).toBe(404);
    expect((await remote.rollover()).status).toBe(200);
  });
});
