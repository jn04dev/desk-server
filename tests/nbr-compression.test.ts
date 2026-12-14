import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { MAC_RELEASE_BUNDLE_ID, VOICE_SUBPROTOCOL } from "@desk-v2/schema";
import {
  buildDemoFixture,
  buildDemoLinearRoadmapFixture,
  createDeskServer,
  createFilePreviewService,
  createMacReleaseService,
  createSqliteEventStore,
  hasNoTransformDirective,
  isCompressibleContentType,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeLinearRoadmapAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  mergeVaryAcceptEncoding,
  negotiateContentEncoding,
  TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS,
  weakenStrongEtag,
  type DeskServerHandle,
} from "@desk-v2/server";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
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

function rawHttpGet(
  port: number,
  reqPath: string,
  headers: Record<string, string> = {},
  method: "GET" | "HEAD" | "POST" = "GET",
  body?: string
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  rawHeaders: string[];
  rawBody: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          ...headers,
          ...(body !== undefined
            ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            rawBody: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * Loopback TCP byte-counting proxy so WebSocket tests measure actual wire bytes
 * transferred between server and client (including framing + permessage-deflate).
 */
async function startByteCountingProxy(targetPort: number): Promise<{
  port: number;
  getServerToClientBytes: () => number;
  resetCounts: () => void;
  close: () => Promise<void>;
}> {
  let serverToClientBytes = 0;
  const openSockets = new Set<net.Socket>();
  const proxy = net.createServer((clientSock) => {
    openSockets.add(clientSock);
    const upstream = net.createConnection({ host: "127.0.0.1", port: targetPort });
    openSockets.add(upstream);

    clientSock.on("data", (chunk) => {
      if (!upstream.destroyed) upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      serverToClientBytes += chunk.byteLength;
      if (!clientSock.destroyed) clientSock.write(chunk);
    });

    const tearDown = () => {
      openSockets.delete(clientSock);
      openSockets.delete(upstream);
      if (!clientSock.destroyed) clientSock.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    clientSock.on("close", tearDown);
    clientSock.on("error", tearDown);
    upstream.on("close", tearDown);
    upstream.on("error", tearDown);
  });

  const port = await new Promise<number>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => {
      const addr = proxy.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });

  const close = async () => {
    for (const sock of Array.from(openSockets)) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  };
  cleanups.push(close);

  return {
    port,
    getServerToClientBytes: () => serverToClientBytes,
    resetCounts: () => {
      serverToClientBytes = 0;
    },
    close,
  };
}

async function makeCompressionTestServer(portKind: "local" | "remote" = "local"): Promise<{
  srv: DeskServerHandle;
  port: number;
  base: string;
  remoteHeaders: Record<string, string>;
  previewDir: string;
  releaseDir: string;
  paneId: string;
  artifactId: string;
}> {
  const rootDir = makeTempDir("desk-nbr-compression-");
  const seatsDir = path.join(rootDir, "seats");
  const previewDir = path.join(rootDir, "preview");
  const releaseDir = path.join(rootDir, "releases");
  fs.mkdirSync(seatsDir, { recursive: true });
  fs.mkdirSync(previewDir, { recursive: true });
  fs.mkdirSync(releaseDir, { recursive: true });

  const fixture = buildDemoFixture();
  // Enrich demo fixture with realistic multi-entry feed items so snapshot JSON mirrors live load (~20-40 KB)
  const firstSpace = fixture.spaces[0]!;
  const firstArtifactId = firstSpace.artifacts[0]!.id;
  const enrichedTerminalLines = Array.from(
    { length: 80 },
    (_, i) => `[2026-12-10 10:${String(i % 60).padStart(2, "0")}:00] build-runner: step ${i} completed cleanly (tests=142 passed, heap=98MB)`
  ).join("\n");
  const enrichedArtifactBody = [
    "# Morning Pulse Report",
    ...Array.from(
      { length: 40 },
      (_, i) => `- Workspace item ${i}: verified build pipeline, schema contracts, and latency targets.`
    ),
  ].join("\n");
  const enrichedFixture = {
    ...fixture,
    spaces: fixture.spaces.map((space, sIdx) => ({
      ...space,
      feed: [
        ...space.feed,
        ...Array.from({ length: 14 }, (_, i) => ({
          id: `demo-feed-${sIdx}-${i}`,
          paneId: space.primaryPaneId,
          role: (i % 2 === 0 ? "assistant" : "user") as "assistant" | "user",
          text: `Milestone update ${i} for workspace ${space.label}: verified schema decode, checked test suite on build runner, confirmed clean diff and bounded memory limits.`,
          at: new Date(1_760_000_000_000 + (sIdx * 100 + i) * 1000).toISOString(),
          local: false,
        })),
      ],
    })),
    terminals: {
      ...fixture.terminals,
      [firstSpace.primaryPaneId]: enrichedTerminalLines,
    },
    artifactContents: {
      ...fixture.artifactContents,
      [firstArtifactId]: {
        ...(fixture.artifactContents[firstArtifactId] ?? {
          ok: true,
          id: firstArtifactId,
          kind: "markdown" as const,
          title: "MORNING-PULSE.md",
          local: false,
        }),
        content: enrichedArtifactBody,
      },
    },
  };

  const store = createSqliteEventStore(":memory:");
  const cfg = await Effect.runPromise(
    loadConfig({
      port: 0,
      stateDir: rootDir,
      deskV1StateDir: rootDir,
      seatsDir,
      scratchDir: rootDir,
      privacy: { previewRoots: [previewDir] },
      tailnet: {
        enabled: true,
        port: 8766,
        host: "desk.example.ts.net",
        https: true,
        logins: ["owner@example.com"],
        deviceDays: 30,
      },
      security: { localLockMode: "off", requireHardwareKeys: false },
    })
  );
  const guard = makeSecurityGuard({
    localPort: 0,
    devOrigins: [],
    tailnet: cfg.tailnet,
    requireHardwareKeys: false,
  });
  const herdr = makeHerdrAdapter({
    deskV1StateDir: cfg.deskV1StateDir,
    stateDir: cfg.stateDir,
    seatsDir: cfg.seatsDir,
    scratchDir: cfg.scratchDir,
    userName: "TestUser",
    store,
    fixture: enrichedFixture,
  });
  const askJake = makeAskJakeAdapter({
    deskV1StateDir: cfg.deskV1StateDir,
    store,
    fixtureDecisions: enrichedFixture.decisions,
  });
  const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });
  const linearRoadmap = makeLinearRoadmapAdapter({ fixture: buildDemoLinearRoadmapFixture() });
  const filePreview = createFilePreviewService({ allowedRoots: [previewDir] });
  const macReleases = createMacReleaseService(releaseDir);

  let srvRef: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "TestUser",
    stateDir: rootDir,
    getSnapshot: () => srvRef!.getSnapshot(),
    herdr,
    askJake,
  });

  const srv = createDeskServer(
    {
      cfg,
      guard,
      store,
      herdr,
      askJake,
      rollover,
      voice,
      linearRoadmap,
      filePreview,
      macReleases,
    },
    { portKind, pollMs: 0, wsHeartbeatMs: 0 }
  );
  srvRef = srv;
  await srv.refreshSnapshot();

  const rawDeviceKey = "nbr-comp-device-key-0123456789abcdef0123456789abcdef";
  store.upsertDevice("dev-nbr-comp", "Compression Test", rawDeviceKey, Date.now() + 86_400_000);
  const remoteHeaders: Record<string, string> = {
    Host: "desk.example.ts.net",
    "Tailscale-User-Login": "owner@example.com",
    Authorization: `Bearer ${rawDeviceKey}`,
    "X-Forwarded-Proto": "https",
  };

  const port = await listenServer(srv.server);
  cleanups.push(async () => {
    await srv.close();
    store.close();
  });

  const firstPaneId = srv.getSnapshot().spaces[0]!.primaryPaneId;
  const firstArtId = srv.getSnapshot().spaces[0]!.artifacts[0]!.id;
  return {
    srv,
    port,
    base: `http://127.0.0.1:${port}`,
    remoteHeaders,
    previewDir,
    releaseDir,
    paneId: firstPaneId,
    artifactId: firstArtId,
  };
}

describe("NBR PR 3: HTTP gzip/deflate and WebSocket permessage-deflate compression", () => {
  it("unit-tests Accept-Encoding negotiation, MIME allow/deny rules, Vary merging, and ETag weakening", () => {
    expect(negotiateContentEncoding(undefined)).toBeNull();
    expect(negotiateContentEncoding("")).toBeNull();
    expect(negotiateContentEncoding("identity")).toBeNull();
    expect(negotiateContentEncoding("br, zstd")).toBeNull();
    expect(negotiateContentEncoding("gzip;q=0")).toBeNull();
    expect(negotiateContentEncoding("gzip;q=0.000, deflate;q=0")).toBeNull();
    expect(negotiateContentEncoding("*;q=0")).toBeNull();

    // Prefer gzip over deflate when both are accepted at equal q-values
    expect(negotiateContentEncoding("gzip, deflate")).toBe("gzip");
    expect(negotiateContentEncoding("deflate, gzip")).toBe("gzip");
    expect(negotiateContentEncoding("x-gzip")).toBe("gzip");
    expect(negotiateContentEncoding("*")).toBe("gzip");

    // Respect explicit q-weights and q=0 exclusions
    expect(negotiateContentEncoding("deflate")).toBe("deflate");
    expect(negotiateContentEncoding("gzip;q=0, deflate")).toBe("deflate");
    expect(negotiateContentEncoding("gzip;q=0, *")).toBe("deflate");
    expect(negotiateContentEncoding("gzip;q=0.4, deflate;q=0.9")).toBe("deflate");
    expect(negotiateContentEncoding("GZIP; Q=0.8, Deflate; Q=0.3")).toBe("gzip");

    // Compressible MIME types
    expect(isCompressibleContentType("application/json; charset=UTF-8")).toBe(true);
    expect(isCompressibleContentType("application/problem+json")).toBe(true);
    expect(isCompressibleContentType("text/html; charset=utf-8")).toBe(true);
    expect(isCompressibleContentType("text/plain")).toBe(true);
    expect(isCompressibleContentType("image/svg+xml")).toBe(true);
    expect(isCompressibleContentType("application/javascript")).toBe(true);

    // Non-compressible / binary / streaming MIME types
    expect(isCompressibleContentType("text/event-stream")).toBe(false);
    expect(isCompressibleContentType("image/png")).toBe(false);
    expect(isCompressibleContentType("image/jpeg")).toBe(false);
    expect(isCompressibleContentType("audio/wav")).toBe(false);
    expect(isCompressibleContentType("video/mp4")).toBe(false);
    expect(isCompressibleContentType("font/woff2")).toBe(false);
    expect(isCompressibleContentType("application/zip")).toBe(false);
    expect(isCompressibleContentType("application/gzip")).toBe(false);
    expect(isCompressibleContentType("application/x-gzip")).toBe(false);
    expect(isCompressibleContentType("application/zstd")).toBe(false);
    expect(isCompressibleContentType("application/br")).toBe(false);
    expect(isCompressibleContentType("application/octet-stream")).toBe(false);
    expect(isCompressibleContentType(null)).toBe(false);

    // Cache-Control: no-transform detection
    expect(hasNoTransformDirective("no-store, no-transform")).toBe(true);
    expect(hasNoTransformDirective("private, NO-TRANSFORM")).toBe(true);
    expect(hasNoTransformDirective("no-store, max-age=0")).toBe(false);

    // Vary merging
    const h1 = new Headers();
    mergeVaryAcceptEncoding(h1);
    expect(h1.get("vary")).toBe("Accept-Encoding");
    mergeVaryAcceptEncoding(h1);
    expect(h1.get("vary")).toBe("Accept-Encoding");

    const h2 = new Headers({ Vary: "Origin" });
    mergeVaryAcceptEncoding(h2);
    expect(h2.get("vary")).toBe("Origin, Accept-Encoding");

    const h3 = new Headers({ Vary: "*" });
    mergeVaryAcceptEncoding(h3);
    expect(h3.get("vary")).toBe("*");

    // Strong ETag weakening per RFC 9110
    const h4 = new Headers({ ETag: '"snap-v1"' });
    weakenStrongEtag(h4);
    expect(h4.get("etag")).toBe('W/"snap-v1"');
    weakenStrongEtag(h4);
    expect(h4.get("etag")).toBe('W/"snap-v1"');

    // Confirm Apple Network.framework compatibility and low-CPU level=1 on WS deflate config
    expect(TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS.zlibDeflateOptions?.level).toBe(1);
    expect(TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS.clientNoContextTakeover).toBe(true);
    expect(TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS.serverNoContextTakeover).toBe(true);
    expect(TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS.serverMaxWindowBits).toBeUndefined();
    expect(TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS.threshold).toBe(1024);
  });

  it("compresses /api/snapshot, /api/linear/roadmap, /api/terminal/*, /api/artifacts/*, and GET / with gzip/deflate (>=55% reduction) and falls back cleanly", async () => {
    const { port, paneId, artifactId } = await makeCompressionTestServer();

    // 1. Identity baseline (no Accept-Encoding header)
    const identityRes = await rawHttpGet(port, "/api/snapshot");
    expect(identityRes.status).toBe(200);
    expect(identityRes.headers["content-encoding"]).toBeUndefined();
    expect(identityRes.headers.vary).toContain("Accept-Encoding");
    const rawSnapBytes = identityRes.rawBody.byteLength;
    expect(rawSnapBytes).toBeGreaterThan(4096);

    // 2. Explicit identity & gzip;q=0 exclusion -> uncompressed + Vary preserved
    const explicitIdentity = await rawHttpGet(port, "/api/snapshot", { "Accept-Encoding": "identity" });
    expect(explicitIdentity.status).toBe(200);
    expect(explicitIdentity.headers["content-encoding"]).toBeUndefined();
    expect(explicitIdentity.headers.vary).toContain("Accept-Encoding");
    expect(explicitIdentity.rawBody.equals(identityRes.rawBody)).toBe(true);

    const excludedGzip = await rawHttpGet(port, "/api/snapshot", { "Accept-Encoding": "gzip;q=0" });
    expect(excludedGzip.status).toBe(200);
    expect(excludedGzip.headers["content-encoding"]).toBeUndefined();
    expect(excludedGzip.headers.vary).toContain("Accept-Encoding");
    expect(excludedGzip.rawBody.equals(identityRes.rawBody)).toBe(true);

    // 3. gzip preferred over deflate -> >= 55% wire reduction, chunked streaming, and exact round-trip JSON
    const gzipRes = await rawHttpGet(port, "/api/snapshot", { "Accept-Encoding": "deflate, gzip" });
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers["content-encoding"]).toBe("gzip");
    expect(gzipRes.headers.vary).toContain("Accept-Encoding");
    expect(gzipRes.headers["content-length"]).toBeUndefined();
    expect(gzipRes.headers["transfer-encoding"]).toBe("chunked");
    const gunzipped = zlib.gunzipSync(gzipRes.rawBody);
    expect(gunzipped.equals(identityRes.rawBody)).toBe(true);

    const gzipReduction = 1 - gzipRes.rawBody.byteLength / rawSnapBytes;
    expect(gzipReduction).toBeGreaterThanOrEqual(0.55);

    // 4. deflate negotiation (including gzip;q=0, deflate)
    const deflateRes = await rawHttpGet(port, "/api/snapshot", { "Accept-Encoding": "gzip;q=0, deflate" });
    expect(deflateRes.status).toBe(200);
    expect(deflateRes.headers["content-encoding"]).toBe("deflate");
    expect(deflateRes.headers.vary).toContain("Accept-Encoding");
    expect(deflateRes.headers["content-length"]).toBeUndefined();
    expect(deflateRes.headers["transfer-encoding"]).toBe("chunked");
    const inflated = zlib.inflateSync(deflateRes.rawBody);
    expect(inflated.equals(identityRes.rawBody)).toBe(true);

    const deflateReduction = 1 - deflateRes.rawBody.byteLength / rawSnapBytes;
    expect(deflateReduction).toBeGreaterThanOrEqual(0.55);

    // 5. /api/linear/roadmap JSON route compresses cleanly and keeps Cache-Control: no-store
    const roadmapIdentity = await rawHttpGet(port, "/api/linear/roadmap");
    const roadmapGzip = await rawHttpGet(port, "/api/linear/roadmap", { "Accept-Encoding": "gzip, deflate" });
    expect(roadmapGzip.status).toBe(200);
    expect(roadmapGzip.headers["content-encoding"]).toBe("gzip");
    expect(roadmapGzip.headers["cache-control"]).toBe("no-store");
    expect(roadmapGzip.headers.vary).toContain("Accept-Encoding");
    expect(zlib.gunzipSync(roadmapGzip.rawBody).equals(roadmapIdentity.rawBody)).toBe(true);
    const roadmapReduction = 1 - roadmapGzip.rawBody.byteLength / roadmapIdentity.rawBody.byteLength;
    expect(roadmapReduction).toBeGreaterThanOrEqual(0.55);

    // 6. GET / admin HTML compresses cleanly while preserving strict nonce CSP and security headers
    const adminRes = await rawHttpGet(port, "/", { "Accept-Encoding": "gzip" });
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers["content-encoding"]).toBe("gzip");
    expect(adminRes.headers.vary).toContain("Accept-Encoding");
    expect(adminRes.headers["x-frame-options"]).toBe("DENY");
    expect(adminRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(adminRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(adminRes.headers["cache-control"]).toBe("no-store");
    expect(adminRes.headers["content-security-policy"]).toContain("script-src 'nonce-");
    const adminHtml = zlib.gunzipSync(adminRes.rawBody).toString("utf8");
    expect(adminHtml).toContain("<title>Desk Server Admin</title>");

    // 7. /api/terminal/:paneId and /api/artifacts/:id compress cleanly
    const termIdentity = await rawHttpGet(port, `/api/terminal/${encodeURIComponent(paneId)}`);
    const termGzip = await rawHttpGet(port, `/api/terminal/${encodeURIComponent(paneId)}`, {
      "Accept-Encoding": "gzip, deflate",
    });
    expect(termGzip.status).toBe(200);
    expect(termGzip.headers["content-encoding"]).toBe("gzip");
    expect(termGzip.headers.vary).toContain("Accept-Encoding");
    expect(zlib.gunzipSync(termGzip.rawBody).equals(termIdentity.rawBody)).toBe(true);
    expect(termGzip.rawBody.byteLength).toBeLessThan(termIdentity.rawBody.byteLength * 0.45);

    const artIdentity = await rawHttpGet(port, `/api/artifacts/${encodeURIComponent(artifactId)}`);
    const artGzip = await rawHttpGet(port, `/api/artifacts/${encodeURIComponent(artifactId)}`, {
      "Accept-Encoding": "gzip, deflate",
    });
    expect(artGzip.status).toBe(200);
    expect(artGzip.headers["content-encoding"]).toBe("gzip");
    expect(artGzip.headers.vary).toContain("Accept-Encoding");
    expect(zlib.gunzipSync(artGzip.rawBody).equals(artIdentity.rawBody)).toBe(true);
    expect(artGzip.rawBody.byteLength).toBeLessThan(artIdentity.rawBody.byteLength * 0.45);

    // Report exact measured HTTP ratios in test stdout for verification
    console.log(
      `[nbr-compression HTTP] snapshot raw=${rawSnapBytes}B gzip=${gzipRes.rawBody.byteLength}B (-${(
        gzipReduction * 100
      ).toFixed(1)}%) deflate=${deflateRes.rawBody.byteLength}B (-${(deflateReduction * 100).toFixed(
        1
      )}%) | roadmap raw=${roadmapIdentity.rawBody.byteLength}B gzip=${roadmapGzip.rawBody.byteLength}B (-${(
        roadmapReduction * 100
      ).toFixed(1)}%)`
    );
  });

  it("skips HTTP compression on small (<1KB) payloads, binary/zip/png/audio/SSE/no-transform, and preserves headers/cookies/ETag", async () => {
    const { srv, port, base, previewDir, releaseDir } = await makeCompressionTestServer();

    // Register edge-case test routes before the first request compiles Hono's router
    srv.app.get("/_test/audio", (c) => {
      c.header("Content-Type", "audio/wav");
      return c.body(new Uint8Array(Buffer.alloc(4096, 0x11)));
    });
    srv.app.get("/_test/sse", (c) => {
      c.header("Content-Type", "text/event-stream");
      return c.body("data: " + "hello ".repeat(400) + "\n\n");
    });
    srv.app.get("/_test/no-transform", (c) => {
      c.header("Cache-Control", "no-store, no-transform");
      return c.text("compressible ".repeat(300));
    });
    srv.app.get("/_test/already-encoded", (c) => {
      c.header("Content-Type", "application/json");
      c.header("Content-Encoding", "gzip");
      const gz = zlib.gzipSync(Buffer.from("already-gz ".repeat(300)));
      return c.body(new Uint8Array(gz));
    });
    srv.app.get("/_test/svg-etag-cookies", (c) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg">${"<rect width='10' height='10'/>".repeat(120)}</svg>`;
      c.header("Content-Type", "image/svg+xml");
      c.header("Content-Length", String(Buffer.byteLength(svg)));
      c.header("Accept-Ranges", "bytes");
      c.header("Vary", "Origin");
      c.header("ETag", '"svg-strong-1"');
      c.header("Set-Cookie", "desk_a=1; Path=/; HttpOnly", { append: true });
      c.header("Set-Cookie", "desk_b=2; Path=/; HttpOnly", { append: true });
      return c.body(svg);
    });
    srv.app.get("/_test/empty-204", (c) => c.body(null, 204));
    srv.app.get("/_test/not-modified-304", (c) => c.body(null, 304));

    // 1. Small JSON response (<1KB): /api/health stays uncompressed with Vary: Accept-Encoding
    const healthRes = await rawHttpGet(port, "/api/health", { "Accept-Encoding": "gzip, deflate" });
    expect(healthRes.status).toBe(200);
    expect(healthRes.rawBody.byteLength).toBeLessThan(1024);
    expect(healthRes.headers["content-encoding"]).toBeUndefined();
    expect(healthRes.headers.vary).toContain("Accept-Encoding");
    expect((JSON.parse(healthRes.rawBody.toString("utf8")) as { ok: boolean }).ok).toBe(true);

    // 2. Binary PNG via /api/files/view/:token (>2KB) is NOT compressed
    const pngPath = path.join(previewDir, "sample.png");
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngBytes = Buffer.concat([pngHeader, Buffer.alloc(3000, 0x42)]);
    fs.writeFileSync(pngPath, pngBytes);

    const resolveRes = await rawHttpGet(
      port,
      "/api/files/resolve",
      { Origin: base, "Accept-Encoding": "gzip" },
      "POST",
      JSON.stringify({ path: pngPath })
    );
    expect(resolveRes.status).toBe(200);
    const resolvedBody = JSON.parse(
      (resolveRes.headers["content-encoding"] === "gzip"
        ? zlib.gunzipSync(resolveRes.rawBody)
        : resolveRes.rawBody
      ).toString("utf8")
    ) as { ok: boolean; viewUrl: string };
    expect(resolvedBody.ok).toBe(true);

    const pngRes = await rawHttpGet(port, resolvedBody.viewUrl, { "Accept-Encoding": "gzip, deflate" });
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers["content-type"]).toContain("image/png");
    expect(pngRes.headers["content-encoding"]).toBeUndefined();
    expect(pngRes.rawBody.equals(pngBytes)).toBe(true);

    // 3. Binary ZIP via /api/releases/mac/download (>2KB) is NOT compressed & keeps exact Content-Length
    const zipBytes = Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(4096, 0x41)]);
    const zipSha = crypto.createHash("sha256").update(zipBytes).digest("hex");
    fs.writeFileSync(path.join(releaseDir, "Desk-1.0.0.zip"), zipBytes);
    fs.writeFileSync(
      path.join(releaseDir, "latest.json"),
      JSON.stringify({
        version: "1.0.0",
        build: 100,
        bundleId: MAC_RELEASE_BUNDLE_ID,
        minOsVersion: "15.0",
        arch: ["arm64"],
        filename: "Desk-1.0.0.zip",
        sizeBytes: zipBytes.byteLength,
        sha256: zipSha,
        publishedAt: new Date().toISOString(),
      })
    );

    const zipRes = await rawHttpGet(port, "/api/releases/mac/download", { "Accept-Encoding": "gzip, deflate" });
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers["content-type"]).toBe("application/zip");
    expect(zipRes.headers["content-encoding"]).toBeUndefined();
    expect(Number(zipRes.headers["content-length"])).toBe(zipBytes.byteLength);
    expect(zipRes.rawBody.equals(zipBytes)).toBe(true);

    // 4. Middleware edge-case matrix on the real server Hono stack (audio, SSE, no-transform, pre-encoded, SVG, ETag, Set-Cookie, HEAD, 204, 304)
    const audioRes = await rawHttpGet(port, "/_test/audio", { "Accept-Encoding": "gzip" });
    expect(audioRes.headers["content-encoding"]).toBeUndefined();
    expect(audioRes.rawBody.byteLength).toBe(4096);

    const sseRes = await rawHttpGet(port, "/_test/sse", { "Accept-Encoding": "gzip" });
    expect(sseRes.headers["content-encoding"]).toBeUndefined();

    const noTxRes = await rawHttpGet(port, "/_test/no-transform", { "Accept-Encoding": "gzip" });
    expect(noTxRes.headers["content-encoding"]).toBeUndefined();

    const alreadyRes = await rawHttpGet(port, "/_test/already-encoded", { "Accept-Encoding": "gzip" });
    expect(alreadyRes.headers["content-encoding"]).toBe("gzip");
    expect(zlib.gunzipSync(alreadyRes.rawBody).toString("utf8")).toContain("already-gz");

    const svgRes = await rawHttpGet(port, "/_test/svg-etag-cookies", { "Accept-Encoding": "gzip" });
    expect(svgRes.headers["content-encoding"]).toBe("gzip");
    expect(svgRes.headers.vary).toBe("Origin, Accept-Encoding");
    expect(svgRes.headers["content-length"]).toBeUndefined();
    expect(svgRes.headers["accept-ranges"]).toBeUndefined();
    expect(svgRes.headers["transfer-encoding"]).toBe("chunked");
    expect(svgRes.headers.etag).toBe('W/"svg-strong-1"');
    const cookies = svgRes.headers["set-cookie"] ?? [];
    expect(cookies.some((v) => v.startsWith("desk_a=1"))).toBe(true);
    expect(cookies.some((v) => v.startsWith("desk_b=2"))).toBe(true);
    expect(zlib.gunzipSync(svgRes.rawBody).toString("utf8")).toContain("<svg");

    const headSvg = await rawHttpGet(port, "/_test/svg-etag-cookies", { "Accept-Encoding": "gzip" }, "HEAD");
    expect(headSvg.headers["content-encoding"]).toBeUndefined();
    expect(headSvg.headers.vary).toContain("Accept-Encoding");
    expect(headSvg.rawBody.byteLength).toBe(0);

    const res204 = await rawHttpGet(port, "/_test/empty-204", { "Accept-Encoding": "gzip" });
    expect(res204.status).toBe(204);
    expect(res204.headers["content-encoding"]).toBeUndefined();

    const res304 = await rawHttpGet(port, "/_test/not-modified-304", { "Accept-Encoding": "gzip" });
    expect(res304.status).toBe(304);
    expect(res304.headers["content-encoding"]).toBeUndefined();
  });

  it("streams multi-chunk ReadableStream responses incrementally with O(1) memory (delivers chunk 1 before chunk 2 is produced)", async () => {
    const { srv, port } = await makeCompressionTestServer();

    const chunk1Text = "CHUNK-ONE-SENTINEL:" + "alpha-beta-gamma-".repeat(250) + "\n"; // ~4.3 KiB
    const tailChunkCount = 40;
    const tailChunkSize = 64 * 1024; // 40 * 64 KiB = 2.5 MiB total streamed body
    const tailChunkLine = "streaming-payload-line-0123456789abcdef\n".repeat(1638) + "end\n";
    const tailChunkBytes = Buffer.from(tailChunkLine.slice(0, tailChunkSize), "utf8");

    let releaseRemainingChunks!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRemainingChunks = resolve;
    });
    let producedTailChunks = 0;

    srv.app.get("/_test/incremental-stream", () => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode(chunk1Text));
          await gate;
          for (let i = 0; i < tailChunkCount; i++) {
            producedTailChunks += 1;
            controller.enqueue(new Uint8Array(tailChunkBytes));
          }
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    });

    const result = await new Promise<{
      status: number;
      contentEncoding: string | undefined;
      contentLength: string | undefined;
      vary: string | undefined;
      sawChunk1BeforeGate: boolean;
      wireBytes: number;
      decodedBytes: number;
    }>((resolve, reject) => {
      let wireBytes = 0;
      let decodedBytes = 0;
      let decodedHead = "";
      let gateReleased = false;
      let sawChunk1BeforeGate = false;

      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/_test/incremental-stream",
          method: "GET",
          headers: { "Accept-Encoding": "gzip" },
        },
        (res) => {
          const gunzip = zlib.createGunzip();
          res.on("data", (chunk: Buffer) => {
            wireBytes += chunk.byteLength;
          });
          gunzip.on("data", (plain: Buffer) => {
            decodedBytes += plain.byteLength;
            if (decodedHead.length < chunk1Text.length + 64) {
              decodedHead += plain.toString("utf8");
            }
            if (!gateReleased && decodedHead.includes("CHUNK-ONE-SENTINEL:")) {
              sawChunk1BeforeGate = producedTailChunks === 0;
              gateReleased = true;
              releaseRemainingChunks();
            }
          });
          gunzip.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              contentEncoding: res.headers["content-encoding"],
              contentLength: res.headers["content-length"],
              vary: res.headers.vary,
              sawChunk1BeforeGate,
              wireBytes,
              decodedBytes,
            });
          });
          gunzip.on("error", reject);
          res.pipe(gunzip);
        }
      );
      req.on("error", reject);
      req.end();
    });

    const expectedTotalBytes = Buffer.byteLength(chunk1Text, "utf8") + tailChunkCount * tailChunkBytes.byteLength;
    expect(result.status).toBe(200);
    expect(result.contentEncoding).toBe("gzip");
    expect(result.contentLength).toBeUndefined();
    expect(result.vary).toContain("Accept-Encoding");
    expect(result.sawChunk1BeforeGate).toBe(true);
    expect(producedTailChunks).toBe(tailChunkCount);
    expect(result.decodedBytes).toBe(expectedTotalBytes);
    expect(result.wireBytes).toBeLessThan(expectedTotalBytes * 0.1);
  });

  it("handles slow-client backpressure on >=1.2 MiB incompressible text/plain stream with zero deadlock", async () => {
    const { srv, port } = await makeCompressionTestServer();

    // 1.2 MiB incompressible hex payload streamed in 32 KiB chunks with no Content-Length
    const payloadStr = crypto.randomBytes(600_000).toString("hex");
    const expectedBuf = Buffer.from(payloadStr, "utf8");
    expect(expectedBuf.byteLength).toBe(1_200_000);

    const chunkSize = 32 * 1024;
    srv.app.get("/_test/incompressible-stream", () => {
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= expectedBuf.byteLength) {
            controller.close();
            return;
          }
          const end = Math.min(offset + chunkSize, expectedBuf.byteLength);
          controller.enqueue(new Uint8Array(expectedBuf.subarray(offset, end)));
          offset = end;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Accept-Ranges": "bytes",
        },
      });
    });

    const result = await new Promise<{
      status: number;
      contentEncoding: string | undefined;
      contentLength: string | undefined;
      acceptRanges: string | undefined;
      decodedBuf: Buffer;
      pauseCount: number;
    }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/_test/incompressible-stream",
          method: "GET",
          headers: { "Accept-Encoding": "gzip" },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let chunkIdx = 0;
          let pauseCount = 0;
          const timers: Array<ReturnType<typeof setTimeout>> = [];

          res.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
            chunkIdx += 1;
            // Pause 150ms right after chunk 1 to force server-side zlib/stream HWM backpressure,
            // then pause briefly every 8 chunks to exercise repeated pause/resume cycles.
            if (chunkIdx === 1) {
              pauseCount += 1;
              res.pause();
              timers.push(setTimeout(() => res.resume(), 150));
            } else if (chunkIdx % 8 === 0 && pauseCount < 6) {
              pauseCount += 1;
              res.pause();
              timers.push(setTimeout(() => res.resume(), 15));
            }
          });
          res.on("end", () => {
            for (const t of timers) clearTimeout(t);
            try {
              const decodedBuf = zlib.gunzipSync(Buffer.concat(chunks));
              resolve({
                status: res.statusCode ?? 0,
                contentEncoding: res.headers["content-encoding"],
                contentLength: res.headers["content-length"],
                acceptRanges: res.headers["accept-ranges"],
                decodedBuf,
                pauseCount,
              });
            } catch (err) {
              reject(err);
            }
          });
          res.on("error", (err) => {
            for (const t of timers) clearTimeout(t);
            reject(err);
          });
        }
      );
      req.on("error", reject);
      req.end();
    });

    expect(result.status).toBe(200);
    expect(result.contentEncoding).toBe("gzip");
    expect(result.contentLength).toBeUndefined();
    expect(result.acceptRanges).toBeUndefined();
    expect(result.pauseCount).toBeGreaterThanOrEqual(2);
    expect(result.decodedBuf.equals(expectedBuf)).toBe(true);
  });

  it("enables permessage-deflate (level 1) on remote /api/ws with >=55% reduction, disables it on local loopback, and supports uncompressed clients", async () => {
    // 0. Local loopback (portKind === "local") disables permessage-deflate even when client advertises it
    const localSrv = await makeCompressionTestServer("local");
    let localExtHeader: string | undefined;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${localSrv.port}/api/ws`, {
        perMessageDeflate: true,
        headers: { Origin: localSrv.base },
      });
      cleanups.push(() => ws.terminate());
      ws.once("upgrade", (res) => {
        localExtHeader = res.headers["sec-websocket-extensions"];
      });
      ws.once("message", () => {
        ws.close();
        resolve();
      });
      ws.once("error", reject);
    });
    expect(localExtHeader).toBeUndefined();

    const { port, remoteHeaders } = await makeCompressionTestServer("remote");
    const proxy = await startByteCountingProxy(port);

    // 1. Uncompressed remote WS client (perMessageDeflate: false) -> connects cleanly & gives baseline wire bytes
    proxy.resetCounts();
    let plainExtHeader: string | undefined;
    let plainWireBytes = 0;
    const plainMsg = await new Promise<{ text: string; isBinary: boolean }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/api/ws`, {
        perMessageDeflate: false,
        headers: remoteHeaders,
      });
      cleanups.push(() => ws.terminate());
      ws.once("upgrade", (res) => {
        plainExtHeader = res.headers["sec-websocket-extensions"];
      });
      ws.once("message", (data, isBinary) => {
        plainWireBytes = proxy.getServerToClientBytes();
        resolve({ text: data.toString("utf8"), isBinary });
        ws.close();
      });
      ws.once("error", reject);
    });
    expect(plainExtHeader).toBeUndefined();
    expect(plainMsg.isBinary).toBe(false);
    expect((JSON.parse(plainMsg.text) as { type: string }).type).toBe("snapshot");

    // 2. Compressed remote WS client (perMessageDeflate: true) -> negotiates RFC 7692 & drops wire bytes >= 55%
    proxy.resetCounts();
    let deflatedExtHeader: string | undefined;
    let deflatedWireBytes = 0;
    const deflatedMsg = await new Promise<{ text: string; isBinary: boolean }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/api/ws`, {
        perMessageDeflate: true,
        headers: remoteHeaders,
      });
      cleanups.push(() => ws.terminate());
      ws.once("upgrade", (res) => {
        deflatedExtHeader = res.headers["sec-websocket-extensions"];
      });
      ws.once("message", (data, isBinary) => {
        deflatedWireBytes = proxy.getServerToClientBytes();
        resolve({ text: data.toString("utf8"), isBinary });
        ws.close();
      });
      ws.once("error", reject);
    });

    expect(deflatedExtHeader).toBeDefined();
    expect(deflatedExtHeader).toContain("permessage-deflate");
    expect(deflatedExtHeader).toContain("server_no_context_takeover");
    expect(deflatedExtHeader).toContain("client_no_context_takeover");
    expect(deflatedExtHeader).not.toContain("server_max_window_bits");
    expect(deflatedMsg.isBinary).toBe(false);
    expect(deflatedMsg.text).toBe(plainMsg.text);

    const wsReduction = 1 - deflatedWireBytes / plainWireBytes;
    expect(wsReduction).toBeGreaterThanOrEqual(0.55);

    console.log(
      `[nbr-compression WS remote /api/ws] plainWire=${plainWireBytes}B deflatedWire=${deflatedWireBytes}B (-${(
        wsReduction * 100
      ).toFixed(1)}%) ext="${deflatedExtHeader}"`
    );
  });

  it("enables permessage-deflate on remote /api/terminal/:paneId/ws, disables it on local loopback, and keeps /api/voicews strictly uncompressed", async () => {
    const localSrv = await makeCompressionTestServer("local");
    let localTermExt: string | undefined;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${localSrv.port}/api/terminal/${encodeURIComponent(localSrv.paneId)}/ws`,
        {
          perMessageDeflate: true,
          headers: { Origin: localSrv.base },
        }
      );
      cleanups.push(() => ws.terminate());
      ws.once("upgrade", (res) => {
        localTermExt = res.headers["sec-websocket-extensions"];
      });
      ws.once("message", () => {
        ws.close();
        resolve();
      });
      ws.once("error", reject);
    });
    expect(localTermExt).toBeUndefined();

    const { port, remoteHeaders, paneId } = await makeCompressionTestServer("remote");
    const proxy = await startByteCountingProxy(port);

    // 1. Remote /api/terminal/:paneId/ws negotiates permessage-deflate cleanly and cuts wire bytes >= 55%
    proxy.resetCounts();
    let termPlainExt: string | undefined;
    let termPlainWireBytes = 0;
    const termPlainFrame = await new Promise<{ type: string; lines: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/api/terminal/${encodeURIComponent(paneId)}/ws`, {
        perMessageDeflate: false,
        headers: remoteHeaders,
      });
      cleanups.push(() => ws.terminate());
      ws.once("upgrade", (res) => {
        termPlainExt = res.headers["sec-websocket-extensions"];
      });
      ws.once("message", (data) => {
        termPlainWireBytes = proxy.getServerToClientBytes();
        resolve(JSON.parse(data.toString("utf8")) as { type: string; lines: string });
        ws.close();
      });
      ws.once("error", reject);
    });
    expect(termPlainFrame.type).toBe("terminal");
    expect(termPlainExt).toBeUndefined();

    proxy.resetCounts();
    let termExtHeader: string | undefined;
    let termDeflatedWireBytes = 0;
    const termFrame = await new Promise<{ type: string; paneId: string; lines: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/api/terminal/${encodeURIComponent(paneId)}/ws`, {
        perMessageDeflate: true,
        headers: remoteHeaders,
      });
      cleanups.push(() => ws.terminate());
      ws.once("upgrade", (res) => {
        termExtHeader = res.headers["sec-websocket-extensions"];
      });
      ws.once("message", (data) => {
        termDeflatedWireBytes = proxy.getServerToClientBytes();
        resolve(JSON.parse(data.toString("utf8")) as { type: string; paneId: string; lines: string });
        ws.close();
      });
      ws.once("error", reject);
    });
    expect(termFrame.type).toBe("terminal");
    expect(termFrame.paneId).toBe(paneId);
    expect(termFrame.lines).toBe(termPlainFrame.lines);
    expect(termExtHeader).toContain("permessage-deflate");
    expect(termExtHeader).toContain("server_no_context_takeover");
    expect(termExtHeader).toContain("client_no_context_takeover");
    expect(termExtHeader).not.toContain("server_max_window_bits");
    const termWsReduction = 1 - termDeflatedWireBytes / termPlainWireBytes;
    expect(termWsReduction).toBeGreaterThanOrEqual(0.55);
    console.log(
      `[nbr-compression WS remote /api/terminal/:paneId/ws] plainWire=${termPlainWireBytes}B deflatedWire=${termDeflatedWireBytes}B (-${(
        termWsReduction * 100
      ).toFixed(1)}%)`
    );

    // 2. /api/voicews MUST NOT negotiate permessage-deflate even when client advertises it
    const rootDir = makeTempDir("desk-voicews-nodeflate-");
    const store = createSqliteEventStore(":memory:");
    const cfg = await Effect.runPromise(
      loadConfig({
        port: 0,
        stateDir: rootDir,
        deskV1StateDir: rootDir,
        seatsDir: rootDir,
        scratchDir: rootDir,
      })
    );
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
    const fixture = buildDemoFixture();
    const herdr = makeHerdrAdapter({
      deskV1StateDir: rootDir,
      seatsDir: rootDir,
      scratchDir: rootDir,
      userName: "TestUser",
      store,
      fixture,
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: rootDir,
      store,
      fixtureDecisions: fixture.decisions,
    });
    const rollover = makeRolloverAdapter({ seatsDir: rootDir, store, fixtureMode: true });
    const validTicket = "a".repeat(64);
    const stubVoice: Parameters<typeof createDeskServer>[0]["voice"] = {
      engineStatus: async () => ({
        engine: "unconfigured",
        label: "Test voice",
        ready: true,
        isCloud: false,
        audioOut: "pcm16",
        hint: "test",
      }),
      getStatusPayload: async () => ({ ok: true }),
      handlePost: async () => ({ ok: true }),
      consumeTicket: (ticket, portKind, origin) =>
        ticket === validTicket
          ? {
              ticket,
              portKind,
              origin,
              mode: "live",
              spaceKey: null,
              createdAt: Date.now(),
              expiresAt: Date.now() + 30_000,
            }
          : null,
      attachSession: (ws) => {
        ws.send(JSON.stringify({ type: "ready" }));
      },
      revokeOrigin: () => {},
      stop: () => {},
      stopAsync: async () => {},
    };
    const voiceSrv = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice: stubVoice },
      { portKind: "local", pollMs: 0, wsHeartbeatMs: 0 }
    );
    const voicePort = await listenServer(voiceSrv.server);
    cleanups.push(async () => {
      await voiceSrv.close();
      store.close();
    });

    let voiceExtHeader: string | undefined;
    let voiceClientExtensions = "";
    const voiceReady = await new Promise<{ type: string }>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${voicePort}/api/voicews`,
        [VOICE_SUBPROTOCOL, `desk-ticket-${validTicket}`],
        {
          perMessageDeflate: true,
          headers: { Origin: `http://127.0.0.1:${voicePort}` },
        }
      );
      cleanups.push(() => ws.terminate());
      ws.once("upgrade", (res) => {
        voiceExtHeader = res.headers["sec-websocket-extensions"];
      });
      ws.once("open", () => {
        voiceClientExtensions = ws.extensions;
      });
      ws.once("message", (data) => {
        resolve(JSON.parse(data.toString("utf8")) as { type: string });
        ws.close();
      });
      ws.once("error", reject);
    });

    expect(voiceReady.type).toBe("ready");
    expect(voiceExtHeader).toBeUndefined();
    expect(voiceClientExtensions).toBe("");
  });
});
