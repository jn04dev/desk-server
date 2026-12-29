import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerIdentity } from "@desk-v2/schema";
import {
  acquireInstanceLock,
  loadConfig,
  reservePort,
  SERVER_VERSION,
  startDeskServer,
  validateVoiceConfig,
} from "@desk-v2/server";
import { writeCommand } from "./support/fakeBackend.js";
import { listen, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
let home = "";
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-start-")));
  cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
  // Nothing here may read the settings, logs or agents of the user who runs the tests.
  vi.stubEnv("HOME", home);
  vi.stubEnv("DESK_V2_DISABLE_LINEAR", "1");
  vi.stubEnv("DESK_V2_STATE_DIR", path.join(home, "state"));
  vi.stubEnv("DESK_V1_STATE_DIR", path.join(home, "v1"));
  vi.stubEnv("DESK_HERDR_BIN", writeCommand(home, "herdr", "exit 1"));
});
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.unstubAllEnvs();
});

const stateDir = () => path.join(home, "state");
const database = () => path.join(stateDir(), "desk-v2.db");
const start = async (port = 0) => {
  const running = await startDeskServer({ port, pollMs: 0 });
  let open = true;
  const close = async () => {
    if (open) await running.close();
    open = false;
  };
  cleanup.push(close);
  return { ...running, close };
};
const writeConfig = (config: object) => {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(path.join(stateDir(), "config.json"), JSON.stringify(config));
};

describe("one Desk Server per state folder", () => {
  it("refuses a second one before it opens the database, and lets the next one in after a stop", async () => {
    const lock = await acquireInstanceLock(stateDir());
    cleanup.push(lock.release);
    await expect(startDeskServer({ port: 0, pollMs: 0 })).rejects.toThrow(/Another Desk Server is already running/);
    expect(fs.readdirSync(stateDir()).filter((name) => name.startsWith("desk-v2.db"))).toEqual([]);
    const waiting = start();
    lock.release();
    await waiting;
    expect(fs.existsSync(database())).toBe(true);
  });

  it("does not open the database when its port is taken, and frees the lock", async () => {
    const other = http.createServer();
    const port = await listen(other);
    cleanup.push(() => new Promise<void>((resolve) => other.close(() => resolve())));
    await expect(startDeskServer({ port, pollMs: 0 })).rejects.toThrow(/EADDRINUSE/);
    expect(fs.existsSync(database())).toBe(false);
    (await acquireInstanceLock(stateDir(), 0)).release();
  });

  it("holds the lock while it runs, and frees lock and port when it stops", async () => {
    const running = await start();
    expect(fs.existsSync(database())).toBe(true);
    await expect(acquireInstanceLock(stateDir(), 0)).rejects.toThrow(/already running/);
    await running.close();
    (await acquireInstanceLock(stateDir(), 0)).release();
    const next = await start(running.port);
    expect(next.port).toBe(running.port);
  });
});

describe("a reserved port", () => {
  const reserve = async (port = 0) => {
    const reserved = await reservePort(port, "127.0.0.1");
    cleanup.push(reserved.release);
    return reserved;
  };

  it("answers 503 until the server takes it over, and then belongs to that server", async () => {
    const reserved = await reserve();
    const url = `http://127.0.0.1:${reserved.port}/`;
    const early = await fetch(url);
    expect(early.status).toBe(503);
    expect(early.headers.get("connection")).toBe("close");
    const server = http.createServer((_req, res) => res.end("ready"));
    const stop = () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    cleanup.push(stop);
    await reserved.handTo(server);
    expect(await (await fetch(url)).text()).toBe("ready");
    await reserved.release();
    expect(await (await fetch(url)).text()).toBe("ready");
    await stop();
    await expect(fetch(url)).rejects.toThrow();
  });

  it("is free again after a release, also when a server could not take it over", async () => {
    const reserved = await reserve();
    const busy = http.createServer();
    await listen(busy);
    cleanup.push(() => new Promise<void>((resolve) => busy.close(() => resolve())));
    await expect(reserved.handTo(busy)).rejects.toThrow();
    await reserved.release();
    await reserve(reserved.port);
  });
});

describe("who answers on /api/health", () => {
  const health = async (port: number) => (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as object;

  it("names the instance, the version and the backend mode", async () => {
    const first = await start();
    const before = await health(first.port);
    expect(before).toMatchObject({ ok: true, service: "desk-v2", portKind: "local", version: SERVER_VERSION, backendMode: "external" });
    const { instanceId } = Schema.decodeUnknownSync(ServerIdentity)(before);
    expect(await health(first.port)).toMatchObject({ instanceId });
    await first.close();
    writeConfig({ backendMode: "embedded" });
    const second = await health((await start()).port);
    expect(second).toMatchObject({ backendMode: "embedded" });
    expect(second).not.toMatchObject({ instanceId });
  });

  it("reports the version of the package", () => {
    const pkg = path.resolve(import.meta.dirname, "../packages/server/package.json");
    expect(SERVER_VERSION).toBe((JSON.parse(fs.readFileSync(pkg, "utf8")) as { version: string }).version);
  });
});

describe("backend settings", () => {
  const load = () => Effect.runPromise(Effect.either(loadConfig()));

  it("use the user's own Herdr unless config.json says otherwise, and refuse an unknown mode", async () => {
    expect(await load()).toMatchObject({ right: { backendMode: "external" } });
    writeConfig({ backendMode: "embedded" });
    expect(await load()).toMatchObject({ right: { backendMode: "embedded" } });
    for (const backendMode of ["Embedded", "", null]) {
      writeConfig({ backendMode });
      expect(await load()).toMatchObject({ left: { key: "backendMode" } });
    }
  });

  it("give voice the same Herdr as everything else, unless voice names its own", async () => {
    vi.stubEnv("DESK_HERDR_BIN", "");
    writeConfig({ paths: { herdrBin: "~/tools/herdr" } });
    const herdrBin = path.join(home, "tools", "herdr");
    expect(await load()).toMatchObject({ right: { paths: { herdrBin }, voice: { nativeCli: { herdrBin } } } });
    writeConfig({ paths: { herdrBin }, voice: { nativeCli: { herdrBin: "/opt/voice/herdr" } } });
    expect(await load()).toMatchObject({ right: { paths: { herdrBin }, voice: { nativeCli: { herdrBin: "/opt/voice/herdr" } } } });
    expect(Effect.runSync(validateVoiceConfig({})).nativeCli?.herdrBin).toBe("herdr");
  });
});
