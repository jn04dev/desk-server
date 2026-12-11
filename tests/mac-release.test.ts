import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { MacReleaseManifest, MacReleaseResponse } from "@desk-v2/schema";
import {
  buildDemoFixture,
  createDeskServer,
  createMacReleaseService,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskServerHandle,
} from "@desk-v2/server";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupCallbacks.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") resolve(addr.port);
      else reject(new Error("failed to bind ephemeral port"));
    });
  });
}

function nativeHttpPostJson(
  port: number,
  reqPath: string,
  headers: Record<string, string>,
  bodyObj: Record<string, unknown>
): Promise<{ status: number; json: unknown }> {
  const payload = JSON.stringify(bodyObj);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: reqPath,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: text });
          }
        });
      }
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function makeValidManifest(zipBytes: Buffer, overrides: Record<string, unknown> = {}) {
  return {
    version: "1.0.2",
    build: 5,
    bundleId: "dev.jn04.desk.mac",
    minOsVersion: "15.0",
    arch: ["arm64", "x86_64"],
    filename: "Desk-macOS-universal.zip",
    sha256: sha256Hex(zipBytes),
    sizeBytes: zipBytes.length,
    publishedAt: "2026-11-28T18:10:00Z",
    notes: "Feed scroll fix, compact activity rows, and native in-app Mac updater.",
    ...overrides,
  };
}

function stageRelease(
  releaseDir: string,
  zipBytes: Buffer,
  manifestOverrides: Record<string, unknown> = {},
  diskFilename = "Desk-macOS-universal.zip"
) {
  fs.mkdirSync(releaseDir, { recursive: true });
  fs.writeFileSync(path.join(releaseDir, diskFilename), zipBytes);
  const manifest = makeValidManifest(zipBytes, manifestOverrides);
  fs.writeFileSync(path.join(releaseDir, "latest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

async function startLocalAndRemoteServers(macReleaseDir: string) {
  const store = createSqliteEventStore(":memory:");
  const fixture = buildDemoFixture();
  const tailnet = {
    enabled: true,
    port: 0,
    host: "desk.example.ts.net",
    https: true,
    logins: ["owner@example.com"],
    deviceDays: 30,
  };
  const cfg = await Effect.runPromise(
    loadConfig({
      port: 0,
      tailnet,
      releases: { macDir: macReleaseDir },
    })
  );
  const herdr = makeHerdrAdapter({
    deskV1StateDir: "/tmp/desk-v2-unused",
    seatsDir: cfg.seatsDir,
    scratchDir: cfg.scratchDir,
    userName: "Alice",
    store,
    fixture,
  });
  const askJake = makeAskJakeAdapter({
    deskV1StateDir: "/tmp/desk-v2-unused",
    store,
    fixtureDecisions: fixture.decisions,
  });
  const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });

  let remoteSrvRef: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    getSnapshot: () => remoteSrvRef!.getSnapshot(),
    herdr,
    askJake,
  });

  const preLocal = http.createServer();
  const localPort = await listenServer(preLocal);
  await new Promise<void>((r) => preLocal.close(() => r()));

  const guard = makeSecurityGuard({ localPort, devOrigins: [], tailnet });

  const localSrv = createDeskServer(
    {
      cfg: { ...cfg, port: localPort },
      guard,
      store,
      herdr,
      askJake,
      rollover,
      voice,
      onDeviceRevoked: (id) => remoteSrvRef?.sweepRevokedSessions(id),
    },
    { portKind: "local", pollMs: 0 }
  );
  const remoteSrv = createDeskServer(
    { cfg: { ...cfg, port: localPort }, guard, store, herdr, askJake, rollover, voice },
    { portKind: "remote", pollMs: 0 }
  );
  remoteSrvRef = remoteSrv;

  await localSrv.refreshSnapshot();
  await remoteSrv.refreshSnapshot();

  await new Promise<void>((resolve, reject) => {
    localSrv.server.once("error", reject);
    localSrv.server.listen(localPort, "127.0.0.1", () => resolve());
  });
  const remotePort = await listenServer(remoteSrv.server);

  cleanupCallbacks.push(async () => {
    await remoteSrv.close();
    await localSrv.close();
    store.close();
  });

  return {
    tailnet,
    remotePort,
    localBase: `http://127.0.0.1:${localPort}`,
    remoteBase: `http://127.0.0.1:${remotePort}`,
  };
}

describe("Private Mac In-App Release API", () => {
  it("resolves releases.macDir across default, config.json, DESK_MAC_RELEASE_DIR env, and override", async () => {
    const tmp = makeTempDir("desk-v2-release-cfg-");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const prevEnv = process.env.DESK_MAC_RELEASE_DIR;
    try {
      delete process.env.DESK_MAC_RELEASE_DIR;
      const defCfg = await Effect.runPromise(loadConfig({ stateDir, deskV1StateDir: path.join(tmp, "v1") }));
      expect(defCfg.releases?.macDir).toBe(path.resolve(stateDir, "releases", "mac"));

      const fromJsonDir = path.join(tmp, "from-json");
      fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ releases: { macDir: fromJsonDir } }));
      const jsonCfg = await Effect.runPromise(loadConfig({ stateDir, deskV1StateDir: path.join(tmp, "v1") }));
      expect(jsonCfg.releases?.macDir).toBe(path.resolve(fromJsonDir));

      const fromEnvDir = path.join(tmp, "from-env");
      process.env.DESK_MAC_RELEASE_DIR = fromEnvDir;
      const envCfg = await Effect.runPromise(loadConfig({ stateDir, deskV1StateDir: path.join(tmp, "v1") }));
      expect(envCfg.releases?.macDir).toBe(path.resolve(fromEnvDir));

      const explicitDir = path.join(tmp, "explicit");
      const overrideCfg = await Effect.runPromise(
        loadConfig({ stateDir, deskV1StateDir: path.join(tmp, "v1"), releases: { macDir: explicitDir } })
      );
      expect(overrideCfg.releases?.macDir).toBe(path.resolve(explicitDir));
    } finally {
      if (prevEnv === undefined) delete process.env.DESK_MAC_RELEASE_DIR;
      else process.env.DESK_MAC_RELEASE_DIR = prevEnv;
    }
  });

  it("enforces strict MacReleaseManifest schema constraints and defaults notes to empty string", () => {
    const zip = Buffer.from("PK\x03\x04valid-mac-archive-payload");
    const base = makeValidManifest(zip);
    const { notes: _omit, ...withoutNotes } = base;
    const decoded = Schema.decodeUnknownSync(MacReleaseManifest)(withoutNotes);
    expect(decoded.notes).toBe("");
    expect(decoded.bundleId).toBe("dev.jn04.desk.mac");

    const invalidCases: Array<Record<string, unknown>> = [
      { bundleId: "com.evil.desk.mac" },
      { version: "1.0" },
      { build: 0 },
      { build: 1.5 },
      { minOsVersion: "macOS 15" },
      { arch: [] },
      { arch: ["arm64", "arm64"] },
      { filename: "../Desk-macOS-universal.zip" },
      { filename: "/tmp/Desk-macOS-universal.zip" },
      { filename: "..zip" },
      { filename: ".hidden.zip" },
      { filename: "Desk-macOS-universal.dmg" },
      { sha256: base.sha256.toUpperCase() },
      { sha256: "deadbeef" },
      { sizeBytes: 0 },
      { sizeBytes: 250_000_001 },
      { publishedAt: "not-a-timestamp" },
      { notes: "x".repeat(2001) },
    ];
    for (const bad of invalidCases) {
      const res = Schema.decodeUnknownEither(MacReleaseManifest)({ ...base, ...bad });
      expect(res._tag).toBe("Left");
    }
  });

  it("returns available:false and download 404 when the release directory is missing", async () => {
    const tmp = makeTempDir("desk-v2-release-missing-");
    const missingDir = path.join(tmp, "does-not-exist");
    const { localBase } = await startLocalAndRemoteServers(missingDir);

    const latestRes = await fetch(`${localBase}/api/releases/mac/latest`);
    expect(latestRes.status).toBe(200);
    expect(latestRes.headers.get("cache-control")).toBe("no-store");
    const latestJson = await latestRes.json();
    expect(latestJson).toEqual({ available: false, release: null });
    expect(Schema.decodeUnknownEither(MacReleaseResponse)(latestJson)._tag).toBe("Right");

    const dlRes = await fetch(`${localBase}/api/releases/mac/download`);
    expect(dlRes.status).toBe(404);
    expect(await dlRes.json()).toEqual({ error: "No valid macOS release available" });
  });

  it("serves valid staged manifest + zip with exact headers, exact bytes, and refreshes when re-staged", async () => {
    const tmp = makeTempDir("desk-v2-release-valid-");
    const releaseDir = path.join(tmp, "mac");
    // > 64 KiB payload to exercise multi-chunk Web stream reading
    const zipV1 = crypto.randomBytes(150_000);
    const manifestV1 = stageRelease(releaseDir, zipV1, {
      version: "1.0.2",
      build: 5,
      extraUnexpectedField: "should-be-stripped",
    });

    const { localBase } = await startLocalAndRemoteServers(releaseDir);

    const latestRes = await fetch(`${localBase}/api/releases/mac/latest`);
    expect(latestRes.status).toBe(200);
    expect(latestRes.headers.get("cache-control")).toBe("no-store");
    const latestJson = (await latestRes.json()) as { available: boolean; release: Record<string, unknown> };
    expect(latestJson.available).toBe(true);
    expect(latestJson.release).toEqual({
      version: "1.0.2",
      build: 5,
      bundleId: "dev.jn04.desk.mac",
      minOsVersion: "15.0",
      arch: ["arm64", "x86_64"],
      filename: "Desk-macOS-universal.zip",
      sha256: manifestV1.sha256,
      sizeBytes: zipV1.length,
      publishedAt: "2026-11-28T18:10:00Z",
      notes: "Feed scroll fix, compact activity rows, and native in-app Mac updater.",
      downloadPath: "/api/releases/mac/download",
    });
    expect("extraUnexpectedField" in latestJson.release).toBe(false);

    const dlRes = await fetch(`${localBase}/api/releases/mac/download`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-type")).toBe("application/zip");
    expect(dlRes.headers.get("content-disposition")).toBe('attachment; filename="Desk-macOS-universal.zip"');
    expect(dlRes.headers.get("content-length")).toBe(String(zipV1.length));
    expect(dlRes.headers.get("x-desk-version")).toBe("1.0.2");
    expect(dlRes.headers.get("x-desk-build")).toBe("5");
    expect(dlRes.headers.get("x-desk-sha256")).toBe(manifestV1.sha256);
    expect(dlRes.headers.get("cache-control")).toBe("no-store");
    expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");

    const downloaded = Buffer.from(await dlRes.arrayBuffer());
    expect(downloaded.equals(zipV1)).toBe(true);
    expect(sha256Hex(downloaded)).toBe(manifestV1.sha256);

    // HEAD closes the file handle immediately without streaming body
    const headRes = await fetch(`${localBase}/api/releases/mac/download`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(String(zipV1.length));
    expect(headRes.headers.get("x-desk-sha256")).toBe(manifestV1.sha256);
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    // Stage build 6 with new bytes -> cache invalidates automatically on next poll
    const zipV2 = crypto.randomBytes(160_000);
    const manifestV2 = stageRelease(releaseDir, zipV2, { version: "1.0.3", build: 6 });
    const latestV2 = (await (await fetch(`${localBase}/api/releases/mac/latest`)).json()) as {
      available: boolean;
      release: { version: string; build: number; sha256: string };
    };
    expect(latestV2.available).toBe(true);
    expect(latestV2.release.version).toBe("1.0.3");
    expect(latestV2.release.build).toBe(6);
    expect(latestV2.release.sha256).toBe(manifestV2.sha256);
  });

  it("fails closed on SHA-256 mismatch, size mismatch, path traversal, symlink escape, and bad bundleId", async () => {
    const warnings: string[] = [];
    const tmp = makeTempDir("desk-v2-release-failclosed-");
    const outsideDir = path.join(tmp, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });

    const assertFailClosed = async (releaseDir: string) => {
      const svc = createMacReleaseService(releaseDir, { onWarn: (m) => warnings.push(m) });
      expect(await svc.getLatestResponse()).toEqual({ available: false, release: null });
      expect(await svc.openVerifiedArchive()).toBeNull();
    };

    // 1) SHA-256 mismatch (same size, tampered payload)
    const shaDir = path.join(tmp, "sha-mismatch");
    const orig = Buffer.from("PK\x03\x04original-payload-bytes");
    stageRelease(shaDir, orig);
    fs.writeFileSync(path.join(shaDir, "Desk-macOS-universal.zip"), Buffer.from("PK\x03\x04tampered-payload-bytes"));
    await assertFailClosed(shaDir);

    // 2) Size mismatch
    const sizeDir = path.join(tmp, "size-mismatch");
    stageRelease(sizeDir, orig, { sizeBytes: orig.length + 10 });
    await assertFailClosed(sizeDir);

    // 3) Path traversal filename
    const travDir = path.join(tmp, "traversal");
    const secretZip = Buffer.from("PK\x03\x04outside-secret-zip");
    fs.writeFileSync(path.join(outsideDir, "secret.zip"), secretZip);
    fs.mkdirSync(travDir, { recursive: true });
    fs.writeFileSync(
      path.join(travDir, "latest.json"),
      JSON.stringify(makeValidManifest(secretZip, { filename: "../outside/secret.zip" }))
    );
    await assertFailClosed(travDir);

    // 4) Symlink archive escaping release dir
    const symEscapeDir = path.join(tmp, "symlink-escape");
    fs.mkdirSync(symEscapeDir, { recursive: true });
    fs.symlinkSync(path.join(outsideDir, "secret.zip"), path.join(symEscapeDir, "Desk-macOS-universal.zip"));
    fs.writeFileSync(path.join(symEscapeDir, "latest.json"), JSON.stringify(makeValidManifest(secretZip)));
    await assertFailClosed(symEscapeDir);

    // 5) Symlink latest.json escaping release dir (O_NOFOLLOW)
    const symManifestDir = path.join(tmp, "symlink-manifest");
    fs.mkdirSync(symManifestDir, { recursive: true });
    fs.writeFileSync(path.join(symManifestDir, "Desk-macOS-universal.zip"), orig);
    fs.writeFileSync(path.join(outsideDir, "latest.json"), JSON.stringify(makeValidManifest(orig)));
    fs.symlinkSync(path.join(outsideDir, "latest.json"), path.join(symManifestDir, "latest.json"));
    await assertFailClosed(symManifestDir);

    // 6) Bad bundleId
    const badBundleDir = path.join(tmp, "bad-bundle");
    stageRelease(badBundleDir, orig, { bundleId: "com.attacker.mac" });
    await assertFailClosed(badBundleDir);

    // 7) Legitimate in-directory symlink stays inside releaseDir and succeeds
    const symInsideDir = path.join(tmp, "symlink-inside");
    fs.mkdirSync(symInsideDir, { recursive: true });
    fs.writeFileSync(path.join(symInsideDir, "Desk-1.0.2-b5.zip"), orig);
    fs.symlinkSync(path.join(symInsideDir, "Desk-1.0.2-b5.zip"), path.join(symInsideDir, "Desk-macOS-universal.zip"));
    fs.writeFileSync(path.join(symInsideDir, "latest.json"), JSON.stringify(makeValidManifest(orig)));
    const insideSvc = createMacReleaseService(symInsideDir, { onWarn: (m) => warnings.push(m) });
    const insideResp = await insideSvc.getLatestResponse();
    expect(insideResp.available).toBe(true);

    expect(warnings.length).toBeGreaterThanOrEqual(6);
  });

  it("enforces remote Tailscale authentication boundary: rejects unauthenticated, allows paired Bearer, revokes on forget", async () => {
    const tmp = makeTempDir("desk-v2-release-auth-");
    const releaseDir = path.join(tmp, "mac");
    const zipBytes = Buffer.from("PK\x03\x04authenticated-tailscale-mac-zip-payload");
    const manifest = stageRelease(releaseDir, zipBytes);

    const { tailnet, remotePort, localBase, remoteBase } = await startLocalAndRemoteServers(releaseDir);

    // 1) Unauthenticated remote requests (even with valid Tailscale-User-Login) are rejected
    const unauthLatest = await fetch(`${remoteBase}/api/releases/mac/latest`, {
      headers: {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
      },
    });
    expect(unauthLatest.status).toBe(403);

    const unauthDownload = await fetch(`${remoteBase}/api/releases/mac/download`, {
      headers: {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
      },
    });
    expect(unauthDownload.status).toBe(403);

    // 2) Wrong Bearer token is rejected
    const badBearer = await fetch(`${remoteBase}/api/releases/mac/latest`, {
      headers: {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
        Authorization: "Bearer definitely-not-a-valid-paired-token-value",
      },
    });
    expect(badBearer.status).toBe(403);

    // 3) Pair a native Mac client to receive a real Bearer token
    const pairRes = await fetch(`${localBase}/api/devices/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localBase },
      body: JSON.stringify({ label: "My MacBook Pro" }),
    });
    expect(pairRes.status).toBe(200);
    const pairJson = (await pairRes.json()) as { code: string };

    const claimRes = await nativeHttpPostJson(
      remotePort,
      "/api/claim",
      {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
      },
      { code: pairJson.code, label: "My MacBook Pro", returnToken: true }
    );
    expect(claimRes.status).toBe(200);
    const claimJson = claimRes.json as { token: string; device: { id: string } };
    expect(claimJson.token).toBeTruthy();

    // 4) Tailscale Funnel request is refused even with a valid Bearer token
    const funnelRes = await fetch(`${remoteBase}/api/releases/mac/latest`, {
      headers: {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
        "Tailscale-Funnel-Request": "?1",
        Authorization: `Bearer ${claimJson.token}`,
      },
    });
    expect(funnelRes.status).toBe(403);

    // 5) Authenticated remote Bearer request succeeds for both /latest and /download
    const authLatest = await fetch(`${remoteBase}/api/releases/mac/latest`, {
      headers: {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
        Authorization: `Bearer ${claimJson.token}`,
      },
    });
    expect(authLatest.status).toBe(200);
    const authLatestJson = (await authLatest.json()) as { available: boolean; release: { sha256: string; downloadPath: string } };
    expect(authLatestJson.available).toBe(true);
    expect(authLatestJson.release.sha256).toBe(manifest.sha256);
    expect(authLatestJson.release.downloadPath).toBe("/api/releases/mac/download");

    const authDownload = await fetch(`${remoteBase}/api/releases/mac/download`, {
      headers: {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
        Authorization: `Bearer ${claimJson.token}`,
      },
    });
    expect(authDownload.status).toBe(200);
    expect(authDownload.headers.get("x-desk-sha256")).toBe(manifest.sha256);
    expect(Buffer.from(await authDownload.arrayBuffer()).equals(zipBytes)).toBe(true);

    // 6) Forgetting the device immediately revokes release API access
    const forgetRes = await fetch(`${localBase}/api/devices/${claimJson.device.id}/forget`, {
      method: "POST",
      headers: { Origin: localBase },
    });
    expect(forgetRes.status).toBe(200);

    const revokedDownload = await fetch(`${remoteBase}/api/releases/mac/download`, {
      headers: {
        Host: tailnet.host,
        "Tailscale-User-Login": "owner@example.com",
        Authorization: `Bearer ${claimJson.token}`,
      },
    });
    expect(revokedDownload.status).toBe(403);
  });

  it("supports custom releases.macBundleId while failing closed on mismatched bundle IDs", async () => {
    const tmp = makeTempDir("desk-mac-rel-custom-bundle-");
    const zipBytes = Buffer.from("PK\x03\x04custom-bundle-release");
    const customDir = path.join(tmp, "custom");
    stageRelease(customDir, zipBytes, { bundleId: "com.example.desk.mac" });

    // Default service rejects non-default bundleId
    const defaultSvc = createMacReleaseService(customDir, { onWarn: () => {} });
    expect((await defaultSvc.getLatestResponse()).available).toBe(false);

    // Configured custom bundleId accepts matching manifest and still rejects mismatched ones
    const customSvc = createMacReleaseService(customDir, {
      expectedBundleId: "com.example.desk.mac",
      onWarn: () => {},
    });
    const latest = await customSvc.getLatestResponse();
    expect(latest.available).toBe(true);
    if (latest.available) {
      expect(latest.release.bundleId).toBe("com.example.desk.mac");
    }

    const wrongDir = path.join(tmp, "wrong");
    stageRelease(wrongDir, zipBytes, { bundleId: "dev.jn04.desk.mac" });
    const wrongSvc = createMacReleaseService(wrongDir, {
      expectedBundleId: "com.example.desk.mac",
      onWarn: () => {},
    });
    expect((await wrongSvc.getLatestResponse()).available).toBe(false);

    // Config loader accepts valid custom macBundleId and rejects invalid strings
    const validCfg = await Effect.runPromise(
      loadConfig({
        stateDir: path.join(tmp, "state"),
        deskV1StateDir: path.join(tmp, "v1"),
        releases: { macDir: customDir, macBundleId: "com.example.desk.mac" },
      })
    );
    expect(validCfg.releases?.macBundleId).toBe("com.example.desk.mac");

    const invalidCfg = await Effect.runPromise(
      loadConfig({
        stateDir: path.join(tmp, "state"),
        deskV1StateDir: path.join(tmp, "v1"),
        releases: { macDir: customDir, macBundleId: "invalid" },
      }).pipe(Effect.either)
    );
    expect(invalidCfg._tag).toBe("Left");
  });
});
