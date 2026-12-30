import fs from "node:fs";
import path from "node:path";
import {
  buildDemoFixture,
  createDeskServer,
  createSqliteEventStore,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskConfig,
  type DeskServerHandle,
  type MasterFileIndexApi,
} from "@desk-v2/server";
import type { Cleanup } from "./deskOverHerdr.js";

/** A synthetic registry entry. */
export const PROJECT = {
  id: "garden-shed",
  name: "Garden Shed",
  linearProject: "shed-build",
  vaultPaths: ["06 Work Projects/garden-shed", "02 MGH/03 Projects/Garden Shed"],
  scratchPatterns: ["shed-*", "garden-shed*"],
  devPatterns: ["shed-*"],
};

/** `bump` moves the file time on, for a second write inside the same clock tick. */
export function writeRegistry(file: string, content: object, bump = 0): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, ...content }));
  if (bump) {
    const at = new Date(Date.now() + bump * 1000);
    fs.utimesSync(file, at, at);
  }
}

function makeConfig(tmp: string): DeskConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    stateDir: tmp,
    deskV1StateDir: tmp,
    seatsDir: tmp,
    scratchDir: tmp,
    userName: "Alice",
    devOrigins: [],
    fixturePath: null,
    tailnet: {
      enabled: true,
      host: "desk.example.ts.net",
      port: 0,
      https: true,
      logins: ["alice@example.com"],
      deviceDays: 30,
    },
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

/** One listener over the demo fleet with the given file index. */
export async function startIndexServer(
  cleanups: Cleanup,
  tmp: string,
  portKind: "local" | "remote",
  masterFileIndex: MasterFileIndexApi
) {
  const fixture = buildDemoFixture();
  const cfg = makeConfig(tmp);
  const store = createSqliteEventStore(path.join(tmp, `desk-${portKind}.db`));
  const herdr = makeHerdrAdapter({ deskV1StateDir: tmp, seatsDir: tmp, scratchDir: tmp, userName: "Alice", store, fixture });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: tmp, store, herdr, getSpaces: () => fixture.spaces });
  let handle: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    stateDir: tmp,
    getSnapshot: () => handle!.getSnapshot(),
    herdr,
    askJake,
    store,
  });
  const srv = createDeskServer(
    {
      cfg,
      guard: makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet }),
      store,
      herdr,
      askJake,
      rollover: makeRolloverAdapter({ seatsDir: tmp, store, fixtureMode: true }),
      voice,
      masterFileIndex,
    },
    { portKind, pollMs: 0 }
  );
  handle = srv;
  const port = await new Promise<number>((resolve, reject) => {
    srv.server.once("error", reject);
    srv.server.listen(0, "127.0.0.1", () => {
      const addr = srv.server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
  cleanups.push(async () => {
    await srv.close();
    store.close();
  });
  return { store, baseUrl: `http://127.0.0.1:${port}` };
}
