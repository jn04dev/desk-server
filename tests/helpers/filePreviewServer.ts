/**
 * A real desk-server on a loopback port for the file preview tests, plus temp folders and sparse files.
 * Importing this file registers an `afterEach` that closes the servers and removes the folders.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect } from "vitest";
import {
  buildDemoFixture,
  createDeskServer,
  createFilePreviewService,
  createSqliteEventStore,
  makeAskJakeAdapter,
  makeFleetTelemetryAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskConfig,
} from "@desk-v2/server";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!;
    await fn();
  }
});

export function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupCallbacks.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function makeSparseFileWithMarkers(
  filePath: string,
  totalBytes: number,
  headMarker?: Buffer,
  tailMarker?: Buffer
): void {
  const fd = fs.openSync(filePath, "w+");
  try {
    fs.ftruncateSync(fd, totalBytes);
    if (headMarker && headMarker.length > 0 && totalBytes >= headMarker.length) {
      fs.writeSync(fd, headMarker, 0, headMarker.length, 0);
    }
    if (tailMarker && tailMarker.length > 0 && totalBytes >= tailMarker.length) {
      fs.writeSync(fd, tailMarker, 0, tailMarker.length, totalBytes - tailMarker.length);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function makeTestConfig(tmp: string): DeskConfig {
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

export async function startTestServer(
  tmp: string,
  portKind: "local" | "remote",
  filePreview: ReturnType<typeof createFilePreviewService>,
  opts: { readonly maxConcurrentMediaStreams?: number } = {}
) {
  const fixture = buildDemoFixture();
  const cfg = makeTestConfig(tmp);
  const store = createSqliteEventStore(path.join(tmp, `desk-${portKind}.db`));
  const herdr = makeHerdrAdapter({
    deskV1StateDir: tmp,
    seatsDir: tmp,
    scratchDir: tmp,
    userName: "Alice",
    store,
    fixture,
  });
  const askJake = makeAskJakeAdapter({
    deskV1StateDir: tmp,
    store,
    herdr,
    getSpaces: () => fixture.spaces,
    fixtureDecisions: fixture.decisions,
  });
  const rollover = makeRolloverAdapter({ seatsDir: tmp, store, fixtureMode: true });
  const guard = makeSecurityGuard({
    localPort: 0,
    devOrigins: [],
    tailnet: cfg.tailnet,
  });
  let handleRef: ReturnType<typeof createDeskServer> | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    stateDir: tmp,
    getSnapshot: () => handleRef!.getSnapshot(),
    herdr,
    askJake,
    store,
  });
  const telemetry = makeFleetTelemetryAdapter({ deskV1StateDir: tmp, fixture: fixture.telemetry });
  const srv = createDeskServer(
    {
      cfg,
      guard,
      store,
      herdr,
      askJake,
      rollover,
      voice,
      telemetry,
      filePreview,
    },
    { portKind, pollMs: 0, maxConcurrentMediaStreams: opts.maxConcurrentMediaStreams }
  );
  handleRef = srv;
  await srv.refreshSnapshot();
  const port = await new Promise<number>((resolve, reject) => {
    srv.server.once("error", reject);
    srv.server.listen(0, "127.0.0.1", () => {
      const addr = srv.server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
  const close = async () => {
    await srv.close();
    store.close();
  };
  cleanupCallbacks.push(close);
  return {
    srv,
    store,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
  };
}

export function assertMediaSecurityHeaders(headers: Headers, expectValidators = true): void {
  expect(headers.get("accept-ranges")).toBe("bytes");
  expect(headers.get("cache-control")).toBe("private, no-store, no-transform");
  expect(headers.get("x-content-type-options")).toBe("nosniff");
  expect(headers.get("referrer-policy")).toBe("no-referrer");
  expect(headers.get("x-frame-options")).toBe("SAMEORIGIN");
  const csp = headers.get("content-security-policy") ?? "";
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("media-src 'self'");
  expect(csp).toContain("frame-ancestors 'self'");
  if (expectValidators) {
    expect(headers.get("etag")).toMatch(/^W\/"[0-9a-f]{32}"$/);
    const lm = headers.get("last-modified");
    expect(lm).toBeTruthy();
    expect(Number.isFinite(Date.parse(lm!))).toBe(true);
  }
}
