import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { DeskSnapshot } from "@desk-v2/schema";
import {
  buildDemoFixture,
  buildDemoLinearRoadmapFixture,
  buildQrSvgModel,
  createDeskServer,
  createSqliteEventStore,
  getPairingQrPayload,
  loadConfig,
  makeAskJakeAdapter,
  makeFleetTelemetryAdapter,
  makeHerdrAdapter,
  makeLicensePoolAdapter,
  makeLinearRoadmapAdapter,
  makeLinearWriteAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeTokenLedger30dAdapter,
  makeVoiceService,
  type DeskServerHandle,
} from "@desk-v2/server";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function rawHttpRequest(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: unknown
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          ...headers,
          ...(payload
            ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON body
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("Lean Backend-Only Daemon (Admin Page, Pairing, Zero Whiteboard, Fleet Summary)", () => {
  it("encodes pairing payloads into pure SVG QR path models with fallback to raw code", () => {
    expect(getPairingQrPayload({ pairUrl: "https://desk.example.ts.net/#pair=abc123", code: "abc123" })).toBe(
      "https://desk.example.ts.net/#pair=abc123"
    );
    expect(getPairingQrPayload({ pairUrl: null, code: "  raw-code-123  " })).toBe("raw-code-123");

    const qr = buildQrSvgModel("https://desk.example.ts.net/#pair=abc123");
    expect(qr).not.toBeNull();
    expect(qr!.size).toBeGreaterThan(20);
    expect(qr!.version).toBeGreaterThanOrEqual(1);
    expect(qr!.pathData).toMatch(/^M\d+ \d+h1v1h-1z/);
    expect(buildQrSvgModel("   ")).toBeNull();
  });

  it("serves local admin/pairing page with strict rotating nonce CSP and isolates remote status page", async () => {
    const dir = makeTempDir("desk-server-jnd37-");
    const store = createSqliteEventStore(path.join(dir, "desk-v2.db"));
    cleanups.push(() => store.close());

    const cfg = await Effect.runPromise(
      loadConfig({
        stateDir: dir,
        deskV1StateDir: dir,
        seatsDir: dir,
        scratchDir: dir,
        port: 0,
        tailnet: {
          enabled: true,
          port: 0,
          host: "desk.example.ts.net",
          https: true,
          logins: ["alice@example.com"],
          deviceDays: 30,
        },
      })
    );

    const fixture = buildDemoFixture();
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
    const herdr = makeHerdrAdapter({
      deskV1StateDir: dir,
      stateDir: dir,
      seatsDir: dir,
      scratchDir: dir,
      userName: "Alice",
      store,
      fixture,
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: dir,
      store,
      herdr,
      getSpaces: () => localSrv.getSnapshot().spaces,
      fixtureDecisions: fixture.decisions,
    });
    const rollover = makeRolloverAdapter({ store, seatsDir: dir, fixtureMode: true });
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      stateDir: dir,
      store,
      herdr,
      askJake,
      getSnapshot: () => localSrv.getSnapshot(),
    });
    const telemetry = makeFleetTelemetryAdapter({ deskV1StateDir: dir, fixture: fixture.telemetry });
    const licensePool = makeLicensePoolAdapter({ fixture: fixture.telemetry.licensePool! });
    const tokenLedger30d = makeTokenLedger30dAdapter({ fixture: fixture.telemetry.tokenSummary30d! });
    const linearRoadmap = makeLinearRoadmapAdapter({ fixture: buildDemoLinearRoadmapFixture() });
    const linearWrite = makeLinearWriteAdapter({
      fixtureMode: true,
      getSnapshot: () => linearRoadmap.getSnapshot(),
      patchIssue: (id, patch) => Boolean(linearRoadmap.patchIssue?.(id, patch)),
    });

    const sharedDeps = {
      cfg,
      guard,
      store,
      herdr,
      askJake,
      rollover,
      voice,
      telemetry,
      licensePool,
      tokenLedger30d,
      linearRoadmap,
      linearWrite,
      serverGitSha: "d36ea53",
    };

    const localSrv: DeskServerHandle = createDeskServer(sharedDeps, { portKind: "local", pollMs: 0 });
    const remoteSrv: DeskServerHandle = createDeskServer(sharedDeps, { portKind: "remote", pollMs: 0 });
    cleanups.push(() => localSrv.close());
    cleanups.push(() => remoteSrv.close());

    const snap = await localSrv.refreshSnapshot();
    remoteSrv.pushExternalSnapshot(snap);

    const localPort = await listenServer(localSrv.server);
    const remotePort = await listenServer(remoteSrv.server);
    const localHdrs = { Host: `127.0.0.1:${localPort}`, Origin: `http://127.0.0.1:${localPort}` };
    const remoteBase = { Host: "desk.example.ts.net", "Tailscale-User-Login": "alice@example.com" };

    // 1. Local GET / returns self-contained admin/pairing HTML with strict rotating nonce CSP
    const root1 = await rawHttpRequest(localPort, "GET", "/", { Host: `127.0.0.1:${localPort}` });
    const root2 = await rawHttpRequest(localPort, "GET", "/", { Host: `127.0.0.1:${localPort}` });
    expect(root1.status).toBe(200);
    expect(root1.headers["content-type"]).toContain("text/html");
    expect(root1.headers["cache-control"]).toBe("no-store");
    expect(root1.headers["x-content-type-options"]).toBe("nosniff");
    expect(root1.headers["referrer-policy"]).toBe("no-referrer");
    expect(root1.headers["x-frame-options"]).toBe("DENY");

    const csp1 = String(root1.headers["content-security-policy"] ?? "");
    const csp2 = String(root2.headers["content-security-policy"] ?? "");
    expect(csp1).toContain("default-src 'none'");
    expect(csp1).toContain("connect-src 'self'");
    expect(csp1).toContain("frame-ancestors 'none'");
    expect(csp1).not.toContain("unsafe-inline");
    expect(csp1).not.toContain("https://");

    const nonceMatch1 = /script-src 'nonce-([^']+)'/.exec(csp1);
    const nonceMatch2 = /script-src 'nonce-([^']+)'/.exec(csp2);
    expect(nonceMatch1?.[1]).toBeTruthy();
    expect(nonceMatch2?.[1]).toBeTruthy();
    expect(nonceMatch1![1]).not.toBe(nonceMatch2![1]);
    expect(root1.text).toContain(`<style nonce="${nonceMatch1![1]}">`);
    expect(root1.text).toContain(`<script nonce="${nonceMatch1![1]}">`);
    expect(root1.text).toContain("Generate Pairing QR");
    expect(root1.text).toContain("Copy Pairing Link");
    expect(root1.text).toContain("Copy Code");
    expect(root1.text).toContain("Recent Audit Log");

    // DNS rebinding Host on local GET / is refused
    const rebind = await rawHttpRequest(localPort, "GET", "/", { Host: "evil.example:8765" });
    expect(rebind.status).toBe(403);

    // Unknown local non-API route returns 404
    const local404 = await rawHttpRequest(localPort, "GET", "/does-not-exist", {
      Host: `127.0.0.1:${localPort}`,
    });
    expect(local404.status).toBe(404);

    // 2. Remote GET / enforces Tailscale auth/Funnel and serves minimal zero-script status page
    const remoteNoLogin = await rawHttpRequest(remotePort, "GET", "/", { Host: "desk.example.ts.net" });
    expect(remoteNoLogin.status).toBe(403);

    const remoteFunnel = await rawHttpRequest(remotePort, "GET", "/", {
      ...remoteBase,
      "Tailscale-Funnel-Request": "?1",
    });
    expect(remoteFunnel.status).toBe(403);

    const remoteRoot = await rawHttpRequest(remotePort, "GET", "/", remoteBase);
    expect(remoteRoot.status).toBe(200);
    expect(remoteRoot.headers["content-type"]).toContain("text/html");
    expect(remoteRoot.headers["x-frame-options"]).toBe("DENY");
    expect(remoteRoot.headers["cache-control"]).toBe("no-store");
    const remoteCsp = String(remoteRoot.headers["content-security-policy"] ?? "");
    expect(remoteCsp).toContain("script-src 'none'");
    expect(remoteCsp).toContain("connect-src 'none'");
    expect(remoteCsp).toContain("frame-ancestors 'none'");
    expect(remoteRoot.text).toContain("Desk OS native app");
    expect(remoteRoot.text).not.toContain("<script");
    expect(remoteRoot.text).not.toContain("/api/devices");
    expect(remoteRoot.text).not.toContain("Generate Pairing QR");

    // Remote /assets/* is no longer keyless-allowed
    const remoteAssets = await rawHttpRequest(remotePort, "GET", "/assets/app.js", remoteBase);
    expect(remoteAssets.status).toBe(403);

    // 3. Pairing flow (local pair w/ QR -> remote claim -> local list -> /api/audit alias -> local forget)
    const pairRes = await rawHttpRequest(localPort, "POST", "/api/devices/pair", localHdrs, {
      label: "My MacBook",
    });
    expect(pairRes.status).toBe(200);
    const pairBody = pairRes.json as {
      ok: boolean;
      code: string;
      label: string;
      expiresAt: number;
      pairUrl: string;
      qr: { size: number; pathData: string; value: string; version: number };
    };
    expect(pairBody.ok).toBe(true);
    expect(pairBody.pairUrl).toBe(`https://desk.example.ts.net/#pair=${pairBody.code}`);
    expect(pairBody.qr.value).toBe(pairBody.pairUrl);
    expect(pairBody.qr.size).toBeGreaterThan(20);
    expect(pairBody.qr.pathData).toMatch(/^M\d+ \d+h1v1h-1z/);

    // Remote cannot create pairing codes
    const remotePair = await rawHttpRequest(remotePort, "POST", "/api/devices/pair", remoteBase, {
      label: "Blocked",
    });
    expect(remotePair.status).toBe(403);

    // Claim on remote port
    const claimRes = await rawHttpRequest(remotePort, "POST", "/api/claim", remoteBase, {
      code: pairBody.code,
      returnToken: true,
    });
    expect(claimRes.status).toBe(200);
    const claimBody = claimRes.json as { ok: boolean; token: string; device: { id: string; label: string } };
    expect(claimBody.ok).toBe(true);
    const remoteAuthed = { ...remoteBase, Authorization: `Bearer ${claimBody.token}` };

    // Local GET /api/devices lists the paired device
    const listRes = await rawHttpRequest(localPort, "GET", "/api/devices", { Host: `127.0.0.1:${localPort}` });
    expect(listRes.status).toBe(200);
    const listBody = listRes.json as {
      ok: boolean;
      tailnet: { remoteUrl: string };
      devices: Array<{ id: string; label: string }>;
    };
    expect(listBody.tailnet.remoteUrl).toBe("https://desk.example.ts.net/");
    expect(listBody.devices.some((d) => d.id === claimBody.device.id && d.label === "My MacBook")).toBe(true);

    // Both /api/audit and /api/audit-log return matching events
    const auditAlias = await rawHttpRequest(localPort, "GET", "/api/audit?limit=20", {
      Host: `127.0.0.1:${localPort}`,
    });
    const auditCanon = await rawHttpRequest(localPort, "GET", "/api/audit-log?limit=20", {
      Host: `127.0.0.1:${localPort}`,
    });
    expect(auditAlias.status).toBe(200);
    expect(auditCanon.status).toBe(200);
    expect(auditAlias.json).toEqual(auditCanon.json);
    expect((auditAlias.json as { events: Array<{ kind: string }> }).events.some((e) => e.kind === "device_paired")).toBe(
      true
    );

    // 4. Zero Whiteboard routes remain (404 on local and authenticated remote) + zero whiteboard WS push
    for (const [method, wbPath] of [
      ["GET", "/api/whiteboard"],
      ["POST", "/api/whiteboard"],
      ["PATCH", "/api/whiteboard/wb-1"],
      ["DELETE", "/api/whiteboard/wb-1"],
      ["POST", "/api/whiteboard/clear-done"],
      ["POST", "/api/whiteboard/wb-1/promote"],
    ] as const) {
      const localWb = await rawHttpRequest(localPort, method, wbPath, localHdrs, method === "GET" ? undefined : {});
      expect(localWb.status, `local ${method} ${wbPath}`).toBe(404);
      const remoteWb = await rawHttpRequest(
        remotePort,
        method,
        wbPath,
        remoteAuthed,
        method === "GET" ? undefined : {}
      );
      expect(remoteWb.status, `remote ${method} ${wbPath}`).toBe(404);
    }

    // Push WS sends snapshot and zero whiteboard frames
    const ws = new WebSocket(`ws://127.0.0.1:${localPort}/api/ws`, { headers: localHdrs });
    cleanups.push(() => ws.close());
    const wsTypes: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => resolve(), 250);
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string };
        if (msg.type) wsTypes.push(msg.type);
      });
    });
    expect(wsTypes).toContain("snapshot");
    expect(wsTypes).not.toContain("whiteboard");

    // 5. Fleet Summary 3-section consolidated review payload + Linear Lanes endpoints remain intact
    const snapRes = await rawHttpRequest(remotePort, "GET", "/api/snapshot", remoteAuthed);
    expect(snapRes.status).toBe(200);
    const decodedSnap = Schema.decodeUnknownSync(DeskSnapshot)(snapRes.json);
    // Section 1: Health strip
    expect(decodedSnap.telemetry.machines.length).toBeGreaterThanOrEqual(3);
    expect(decodedSnap.telemetry.audioRoute).toBeDefined();
    expect(decodedSnap.telemetry.techStats).toBeDefined();
    expect(decodedSnap.telemetry.gcpBurst).toBeDefined();
    // Section 2: Fleet & Session review
    expect(Array.isArray(decodedSnap.spaces)).toBe(true);
    expect(Array.isArray(decodedSnap.rolloverCandidates)).toBe(true);
    // Section 3: Quotas & Burn
    expect(decodedSnap.telemetry.licensePool?.providers.length).toBe(3);
    expect(decodedSnap.telemetry.licences.length).toBeGreaterThan(0);
    expect(decodedSnap.telemetry.quotas.length).toBeGreaterThan(0);
    expect(decodedSnap.telemetry.tokenSummary30d?.windowDays).toBe(30);
    expect(decodedSnap.telemetry.tokenDays.length).toBeGreaterThan(0);

    // Linear Roadmap & Lanes remain intact
    const linearRes = await rawHttpRequest(remotePort, "GET", "/api/linear/roadmap", remoteAuthed);
    expect(linearRes.status).toBe(200);
    expect((linearRes.json as { available: boolean }).available).toBe(true);

    // Local forget revokes the paired device
    const forgetRes = await rawHttpRequest(
      localPort,
      "POST",
      `/api/devices/${encodeURIComponent(claimBody.device.id)}/forget`,
      localHdrs
    );
    expect(forgetRes.status).toBe(200);
    expect((forgetRes.json as { ok: boolean; removed: boolean }).removed).toBe(true);

    const afterForget = await rawHttpRequest(remotePort, "GET", "/api/snapshot", remoteAuthed);
    expect(afterForget.status).toBe(403);
  });

  it("provides bash-3.2-safe bin/desk-server entrypoint and working bin/desk-v2 wrapper", () => {
    const repoRoot = path.resolve(__dirname, "..");
    const serverBin = path.join(repoRoot, "bin", "desk-server");
    const v2Bin = path.join(repoRoot, "bin", "desk-v2");
    expect(fs.existsSync(serverBin)).toBe(true);
    expect(fs.existsSync(v2Bin)).toBe(true);
    expect((fs.statSync(serverBin).mode & 0o111) !== 0).toBe(true);
    expect((fs.statSync(v2Bin).mode & 0o111) !== 0).toBe(true);

    for (const bin of [serverBin, v2Bin]) {
      let stderr = "";
      try {
        execFileSync("/bin/bash", [bin, "--help"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        const e = err as { status?: number; stderr?: string };
        expect(e.status).toBe(2);
        stderr = String(e.stderr ?? "");
      }
      expect(stderr).toContain("Usage: desk-server");
    }

    // Verify full exec path under macOS /bin/bash (3.2) with and without --demo using a self-contained temp tree
    const fakeRoot = fs.realpathSync(makeTempDir("desk-bin-root-"));
    const fakeBinDir = path.join(fakeRoot, "bin");
    const fakeDistDir = path.join(fakeRoot, "packages", "server", "dist");
    const stubDir = makeTempDir("desk-bin-stub-");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(fakeDistDir, { recursive: true });
    fs.copyFileSync(serverBin, path.join(fakeBinDir, "desk-server"));
    fs.copyFileSync(v2Bin, path.join(fakeBinDir, "desk-v2"));
    fs.chmodSync(path.join(fakeBinDir, "desk-server"), 0o755);
    fs.chmodSync(path.join(fakeBinDir, "desk-v2"), 0o755);
    const expectedEntry = path.join(fakeDistDir, "index.js");
    fs.writeFileSync(expectedEntry, "// stub\n");

    const stubNode = path.join(stubDir, "node");
    fs.writeFileSync(stubNode, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    const stubEnv = { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ""}` };

    const defaultArgv = execFileSync("/bin/bash", [path.join(fakeBinDir, "desk-server"), "--port", "8765"], {
      encoding: "utf8",
      env: stubEnv,
    })
      .trim()
      .split("\n");
    expect(defaultArgv).toEqual([expectedEntry, "--port", "8765"]);

    const demoArgv = execFileSync("/bin/bash", [path.join(fakeBinDir, "desk-v2"), "--port", "8799", "--demo"], {
      encoding: "utf8",
      env: stubEnv,
    })
      .trim()
      .split("\n");
    expect(demoArgv).toEqual([expectedEntry, "--port", "8799", "--demo"]);
  });
});
