import path from "node:path";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemorySearchResponse, MemorySettingsResponse, MemoryStats } from "@desk-v2/schema";
import {
  createDeskServer,
  createSqliteEventStore,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  buildDemoFixture,
  type DeskConfig,
  type DeskServerHandle,
  type MemoryServiceApi,
} from "@desk-v2/server";
import { makeMemoryWorld, DAY_MS } from "./helpers/memoryWorld.js";

let world: ReturnType<typeof makeMemoryWorld>;
let cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
  world = makeMemoryWorld();
});
afterEach(async () => {
  for (const done of cleanups.reverse()) await done();
  cleanups = [];
  await world.cleanup();
});

function makeConfig(tmp: string): DeskConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    stateDir: tmp,
    deskV1StateDir: tmp,
    seatsDir: tmp,
    scratchDir: path.join(tmp, "scratch"),
    userName: "Alice",
    devOrigins: [],
    fixturePath: null,
    tailnet: { enabled: true, host: "mini.example.ts.net", port: 0, https: true, logins: ["alice@example.com"], deviceDays: 30 },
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

async function startServer(portKind: "local" | "remote", memory: MemoryServiceApi) {
  const tmp = world.stateDir;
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
      memory,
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

const decode = <A, I>(schema: Schema.Schema<A, I>, value: unknown) =>
  Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(value);

describe("tiered memory HTTP routes", () => {
  it("serves stats, search and settings on the local port in the shared shapes", async () => {
    world.claude([{ user: "build the walrus feature", reply: "We decided to ship walrus." }], 40);
    const memory = world.service();
    const { baseUrl } = await startServer("local", memory);
    const origin = { Origin: baseUrl, "Content-Type": "application/json" };
    const patch = (body: unknown, headers: Record<string, string> = origin) =>
      fetch(`${baseUrl}/api/memory/settings`, { method: "PATCH", headers, body: JSON.stringify(body) });

    expect((await patch({ enabled: true }, { "Content-Type": "application/json" })).status).toBe(403);
    for (const bad of [{ hotDays: 0 }, { warmCapMb: 1.5 }, { coldCap: 5 }, { enabled: "yes" }, [], null]) {
      expect((await patch(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await patch({ coldRoot: "x".repeat(10_000) })).status).toBe(413);
    expect((await patch({ coldRoot: "relative" })).status).toBe(400);
    for (let i = 0; i < 2; i++) {
      const saved = await patch({ enabled: true, hotDays: 7, coldRoot: world.coldRoot });
      expect(saved.status).toBe(200);
      expect(decode(MemorySettingsResponse, await saved.json()).settings).toMatchObject({
        enabled: true,
        hotDays: 7,
        coldRoot: world.coldRoot,
      });
    }
    await memory.runNow();

    const stats = await fetch(`${baseUrl}/api/memory/stats`);
    expect(stats.headers.get("cache-control")).toBe("private, no-store");
    expect(decode(MemoryStats, await stats.json()).cold).toMatchObject({ status: "ready", sessions: 1 });
    const search = await fetch(`${baseUrl}/api/memory/search?q=walrus&provider=claude&limit=5`);
    expect(decode(MemorySearchResponse, await search.json()).hits).toHaveLength(1);
    const none = await fetch(`${baseUrl}/api/memory/search?q=walrus&provider=codex`);
    expect(decode(MemorySearchResponse, await none.json()).hits).toEqual([]);
    for (const bad of ["provider=other", "limit=0", "limit=x", `q=${"a".repeat(201)}`]) {
      expect((await fetch(`${baseUrl}/api/memory/search?${bad}`)).status, bad).toBe(400);
    }
  });

  it("needs a paired, unlocked device remotely, and never lets it choose the archive folder", async () => {
    world.claude([{ user: "build the walrus feature", reply: "Done." }], 1);
    const memory = world.service();
    memory.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    await memory.runNow();
    const { baseUrl, store } = await startServer("remote", memory);
    const key = "native-bearer-key-1234567890abcdef";
    const secret = "faceid-secret-1234567890abcdef";
    store.upsertDevice("dev-1", "Phone", key, Date.now() + DAY_MS, secret);
    const tail = { "Tailscale-User-Login": "alice@example.com", "Content-Type": "application/json" };
    const paired = { ...tail, Authorization: `Bearer ${key}` };
    const patch = (headers: Record<string, string>, body: unknown) =>
      fetch(`${baseUrl}/api/memory/settings`, { method: "PATCH", headers, body: JSON.stringify(body) });
    const requests = async (headers: Record<string, string>) => [
      await fetch(`${baseUrl}/api/memory/stats`, { headers }),
      await fetch(`${baseUrl}/api/memory/search?q=walrus`, { headers }),
      await fetch(`${baseUrl}/api/memory/settings`, { headers }),
      await patch(headers, { hotDays: 3 }),
    ];

    for (const res of await requests(tail)) expect(res.status).toBe(403);
    for (const res of await requests(paired)) {
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain("walrus feature");
    }
    expect(memory.getSettings().hotDays).toBe(14);

    const unlock = await fetch(`${baseUrl}/api/local-unlock`, {
      method: "POST",
      headers: paired,
      body: JSON.stringify({ localUnlockSecret: secret }),
    });
    const { localUnlockToken } = (await unlock.json()) as { localUnlockToken: string };
    const unlocked = { ...paired, "X-Desk-Local-Unlock": localUnlockToken };
    expect((await requests(unlocked)).map((res) => res.status)).toEqual([200, 200, 200, 200]);
    expect(memory.getSettings().hotDays).toBe(3);

    const other = path.join(world.volume, "elsewhere");
    expect((await patch(unlocked, { coldRoot: other })).status).toBe(403);
    expect((await patch(unlocked, { coldRoot: null })).status).toBe(403);
    expect((await patch(unlocked, { coldRoot: world.coldRoot, hotDays: 5 })).status).toBe(200);
    expect(memory.getSettings()).toMatchObject({ coldRoot: world.coldRoot, hotDays: 5 });
  });
});
