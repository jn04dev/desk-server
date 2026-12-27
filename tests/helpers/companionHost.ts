/** A real local-port Desk Server on its own temp state dir, standing in for one of the two hosts. */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  buildDemoFixture,
  createAgendaService,
  createAgendaStore,
  createDeskServer,
  createReviewQueueService,
  createSqliteEventStore,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskConfig,
  type DeskServerHandle,
} from "@desk-v2/server";

function makeConfig(tmp: string, port: number): DeskConfig {
  return {
    host: "127.0.0.1",
    port,
    stateDir: tmp,
    deskV1StateDir: tmp,
    seatsDir: tmp,
    scratchDir: path.join(tmp, "scratch"),
    userName: "Alice",
    devOrigins: [],
    fixturePath: null,
    tailnet: { enabled: true, host: "pi.example.ts.net", port: 0, https: true, logins: ["alice@example.com"], deviceDays: 30 },
    voice: {
      enabled: false,
      engine: "unconfigured",
      idleResetS: 120,
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      gemini: {
        model: "gemini-live-2.5-flash",
        voiceName: "Aoede",
        apiKeyEnv: "GEMINI_API_KEY",
        apiKeyFile: null,
        keychainService: "desk-v2-test-none",
        wsUrl: "wss://example.invalid/ws",
      },
      lanWorker: { url: "", ttsVoice: "", timeoutS: 15 },
    },
    security: { requireHardwareKeys: false, localLockMode: "background" },
  };
}

/** A port that was free a moment ago, so the guard can be built for the exact port it will serve. */
async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

export interface CompanionHost {
  readonly stateDir: string;
  readonly port: number;
  readonly server: DeskServerHandle;
  readonly store: ReturnType<typeof createSqliteEventStore>;
  /** Seal the live Space with this label, as a private working folder would. */
  readonly seal: (label: string) => void;
  readonly setHerdrOnline: (online: boolean) => void;
  readonly close: () => Promise<void>;
}

export async function startCompanionHost(): Promise<CompanionHost> {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-companion-"));
  const port = await freePort();
  const fixture = buildDemoFixture();
  const cfg = makeConfig(stateDir, port);
  const store = createSqliteEventStore(path.join(stateDir, "desk-v2.db"));
  const agenda = createAgendaService({ store: createAgendaStore(store.db ?? null), homeDir: stateDir });
  const reviewQueue = createReviewQueueService({ agenda, weeklyReportsDir: "", homeDir: stateDir });
  const herdr = makeHerdrAdapter({
    deskV1StateDir: stateDir,
    seatsDir: stateDir,
    scratchDir: cfg.scratchDir,
    userName: "Alice",
    store,
    fixture,
  });
  const askJake = makeAskJakeAdapter({
    deskV1StateDir: stateDir,
    store,
    herdr,
    getSpaces: () => fixture.spaces,
    fixtureDecisions: [],
  });
  const rollover = makeRolloverAdapter({ seatsDir: stateDir, store, fixtureMode: true });
  const guard = makeSecurityGuard({ localPort: port, devOrigins: [], tailnet: cfg.tailnet });
  let ref: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    stateDir,
    getSnapshot: () => ref!.getSnapshot(),
    herdr,
    askJake,
    store,
  });
  const server = createDeskServer(
    { cfg, guard, store, herdr, askJake, rollover, voice, reviewQueue, agenda },
    { portKind: "local", pollMs: 0, wsHeartbeatMs: 0 }
  );
  ref = server;
  await server.refreshSnapshot();
  await new Promise<void>((resolve, reject) => {
    server.server.once("error", reject);
    server.server.listen(port, "127.0.0.1", () => resolve());
  });
  return {
    stateDir,
    port,
    server,
    store,
    seal: (label) => {
      const snap = server.getSnapshot();
      server.pushExternalSnapshot({
        ...snap,
        spaces: snap.spaces.map((s) => (s.label === label ? { ...s, local: true } : s)),
      });
    },
    setHerdrOnline: (online) => server.pushExternalSnapshot({ ...server.getSnapshot(), herdrOnline: online }),
    close: async () => {
      await server.close();
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    },
  };
}
