import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FILE_PREVIEW_MEDIA_MAX_BYTES,
  FILE_PREVIEW_STREAM_MAX_BYTES,
  MAX_CONCURRENT_MEDIA_STREAMS,
  buildDemoFixture,
  buildWeakMediaEtag,
  createDeskServer,
  createFilePreviewService,
  createSafeRangeWebStream,
  createSqliteEventStore,
  makeAskJakeAdapter,
  makeFleetTelemetryAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  matchesIfRange,
  parseByteRangeHeader,
  type DeskConfig,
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

function makeSparseFileWithMarkers(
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

async function startTestServer(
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

function assertMediaSecurityHeaders(headers: Headers, expectValidators = true): void {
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

describe("parseByteRangeHeader (RFC 9110 §14)", () => {
  it("parses valid single byte ranges, open-ended ranges, suffix ranges, and clamps end past EOF", () => {
    expect(parseByteRangeHeader(undefined, 1000)).toEqual({ kind: "none" });
    expect(parseByteRangeHeader("   ", 1000)).toEqual({ kind: "none" });
    expect(parseByteRangeHeader("bytes=0-1", 1000)).toEqual({ kind: "range", start: 0, end: 1 });
    expect(parseByteRangeHeader("BYTES=0-1", 1000)).toEqual({ kind: "range", start: 0, end: 1 });
    expect(parseByteRangeHeader("bytes=100-199", 1000)).toEqual({ kind: "range", start: 100, end: 199 });
    expect(parseByteRangeHeader("bytes=100-", 1000)).toEqual({ kind: "range", start: 100, end: 999 });
    expect(parseByteRangeHeader("bytes=900-5000", 1000)).toEqual({ kind: "range", start: 900, end: 999 });
    expect(parseByteRangeHeader("bytes=-64", 1000)).toEqual({ kind: "range", start: 936, end: 999 });
    expect(parseByteRangeHeader("bytes=-5000", 1000)).toEqual({ kind: "range", start: 0, end: 999 });
    expect(parseByteRangeHeader("bytes=0-0", 1)).toEqual({ kind: "range", start: 0, end: 0 });
    // BigInt clamping for 64-bit / beyond-MAX_SAFE_INTEGER endpoints (RFC 9110 §14.1.2)
    expect(parseByteRangeHeader("bytes=0-9223372036854775807", 1024)).toEqual({
      kind: "range",
      start: 0,
      end: 1023,
    });
    expect(parseByteRangeHeader("bytes=-9223372036854775807", 1024)).toEqual({
      kind: "range",
      start: 0,
      end: 1023,
    });
  });

  it("ignores non-bytes units and multi-range headers per RFC 9110 §14.2", () => {
    expect(parseByteRangeHeader("items=0-10", 1000)).toEqual({ kind: "ignore" });
    expect(parseByteRangeHeader("invalid-unit", 1000)).toEqual({ kind: "ignore" });
    expect(parseByteRangeHeader("bytes=0-10, 20-30", 1000)).toEqual({ kind: "ignore" });
    expect(parseByteRangeHeader("bytes=0-1, 4-5, 8-9", 1000)).toEqual({ kind: "ignore" });
  });

  it("returns unsatisfiable for out-of-bounds, inverted, zero-suffix, malformed bytes syntax, or 0-byte files", () => {
    expect(parseByteRangeHeader("bytes=1000-", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRangeHeader("bytes=999999-", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRangeHeader("bytes=500-100", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRangeHeader("bytes=-0", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRangeHeader("bytes=abc-def", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRangeHeader("bytes=", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRangeHeader("bytes=-", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRangeHeader("bytes=0-0", 0)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRangeHeader("bytes=-1", 0)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRangeHeader("bytes=9223372036854775807-", 1024)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRangeHeader("bytes=999999999999999999999-", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRangeHeader(`bytes=0-${"9".repeat(31)}`, 1000)).toEqual({ kind: "unsatisfiable" });
  });
});

describe("createSafeRangeWebStream FD lifecycle safety (JND-41)", () => {
  it("keeps fd & slot held while stalled, and closes fd + fires onClosed once on cancel, abort, or pre-abort", async () => {
    const tmp = makeTempDir("desk-v2-fd-life-");
    const clipPath = path.join(tmp, "sample-clip.mp4");
    makeSparseFileWithMarkers(clipPath, 4 * 1024 * 1024, Buffer.from("START"), Buffer.from("END"));

    // 1) Stalled reader keeps fd open & onClosed uncalled until cancel()
    const fd1 = fs.openSync(clipPath, fs.constants.O_RDONLY);
    let closed1 = 0;
    const stream1 = createSafeRangeWebStream(fd1, 0, 4 * 1024 * 1024 - 1, undefined, () => {
      closed1 += 1;
    });
    const reader1 = stream1.getReader();
    const first = await reader1.read();
    expect(first.done).toBe(false);
    expect(first.value?.byteLength).toBeGreaterThan(0);
    expect(first.value?.byteLength).toBeLessThanOrEqual(64 * 1024);
    await new Promise((r) => setTimeout(r, 40));
    // Still stalled: fd must remain open and slot must remain held!
    expect(fs.fstatSync(fd1).isFile()).toBe(true);
    expect(closed1).toBe(0);
    await reader1.cancel();
    expect(closed1).toBe(1);
    expect(() => fs.fstatSync(fd1)).toThrow(/EBADF/);

    // 2) AbortSignal mid-stream closes fd immediately & fires onClosed once
    const fd2 = fs.openSync(clipPath, fs.constants.O_RDONLY);
    let closed2 = 0;
    const ac2 = new AbortController();
    const stream2 = createSafeRangeWebStream(fd2, 0, 4 * 1024 * 1024 - 1, ac2.signal, () => {
      closed2 += 1;
    });
    const reader2 = stream2.getReader();
    const first2 = await reader2.read();
    expect(first2.done).toBe(false);
    ac2.abort();
    await new Promise((r) => setTimeout(r, 25));
    expect(closed2).toBe(1);
    expect(() => fs.fstatSync(fd2)).toThrow(/EBADF/);
    await reader2.cancel().catch(() => {});
    expect(closed2).toBe(1);

    // 3) Pre-aborted signal closes fd synchronously & fires onClosed once
    const fd3 = fs.openSync(clipPath, fs.constants.O_RDONLY);
    let closed3 = 0;
    const ac3 = new AbortController();
    ac3.abort();
    const stream3 = createSafeRangeWebStream(fd3, 0, 1024, ac3.signal, () => {
      closed3 += 1;
    });
    expect(closed3).toBe(1);
    expect(() => fs.fstatSync(fd3)).toThrow(/EBADF/);
    const reader3 = stream3.getReader();
    expect((await reader3.read()).done).toBe(true);
    expect(closed3).toBe(1);
  });
});

describe("Streamed HTTP Range 206 media previews & 100 MiB cap", () => {
  it("streams direct video/mp4 and audio/* previews with 200, HEAD, 206 Range variants, 416, and HTML companion media", async () => {
    const tmp = makeTempDir("desk-v2-media-http-");
    const allowedRoot = path.join(tmp, "media");
    fs.mkdirSync(path.join(allowedRoot, "gallery", "assets"), { recursive: true });

    // Create deterministic 1024-byte media payloads (byte i = i % 251)
    const videoBytes = Buffer.alloc(1024);
    for (let i = 0; i < videoBytes.length; i++) videoBytes[i] = i % 251;
    const mp3Bytes = Buffer.alloc(512);
    for (let i = 0; i < mp3Bytes.length; i++) mp3Bytes[i] = (i * 7 + 13) % 256;
    const wavBytes = Buffer.alloc(256);
    for (let i = 0; i < wavBytes.length; i++) wavBytes[i] = (i * 3 + 5) % 256;

    const clipPath = path.join(allowedRoot, "sample-clip.mp4");
    const mp3Path = path.join(allowedRoot, "sample-audio.mp3");
    const wavPath = path.join(allowedRoot, "sample-audio.wav");
    const emptyMp4Path = path.join(allowedRoot, "empty-clip.mp4");
    const htmlPath = path.join(allowedRoot, "gallery", "index.html");
    const embeddedMp4Path = path.join(allowedRoot, "gallery", "assets", "sample-clip.mp4");
    const embeddedM4aPath = path.join(allowedRoot, "gallery", "assets", "sample-audio.m4a");
    const unreferencedMp4Path = path.join(allowedRoot, "gallery", "assets", "unreferenced.mp4");

    fs.writeFileSync(clipPath, videoBytes);
    fs.writeFileSync(mp3Path, mp3Bytes);
    fs.writeFileSync(wavPath, wavBytes);
    fs.writeFileSync(emptyMp4Path, Buffer.alloc(0));
    fs.writeFileSync(embeddedMp4Path, videoBytes);
    fs.writeFileSync(embeddedM4aPath, mp3Bytes);
    fs.writeFileSync(unreferencedMp4Path, videoBytes);
    fs.writeFileSync(
      htmlPath,
      [
        "<!doctype html><html><body>",
        "<video src='assets/sample-clip.mp4'></video>",
        "<audio src='assets/sample-audio.m4a'></audio>",
        "</body></html>",
      ].join("")
    );

    const filePreview = createFilePreviewService({ allowedRoots: [allowedRoot], homeDir: tmp });
    const localSrv = await startTestServer(tmp, "local", filePreview);

    // 1) Resolve direct video/mp4
    const resolveVideo = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
      body: JSON.stringify({ path: clipPath }),
    });
    expect(resolveVideo.status).toBe(200);
    const videoMeta = (await resolveVideo.json()) as {
      ok: boolean;
      token: string;
      kind: string;
      mimeType: string;
      sizeBytes: number;
      viewUrl: string;
      content?: string;
    };
    expect(videoMeta.ok).toBe(true);
    expect(videoMeta.kind).toBe("video");
    expect(videoMeta.mimeType).toBe("video/mp4");
    expect(videoMeta.sizeBytes).toBe(1024);
    expect(videoMeta.content).toBeUndefined();

    // Full 200 OK stream on both /api/files/view/:token and /api/files/view/:token/<fileName>
    for (const url of [
      `${localSrv.baseUrl}/api/files/view/${videoMeta.token}`,
      `${localSrv.baseUrl}${videoMeta.viewUrl}`,
    ]) {
      const fullRes = await fetch(url);
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get("content-type")).toBe("video/mp4");
      expect(fullRes.headers.get("content-length")).toBe("1024");
      assertMediaSecurityHeaders(fullRes.headers);
      const body = Buffer.from(await fullRes.arrayBuffer());
      expect(body.equals(videoBytes)).toBe(true);
    }

    // HEAD returns exact headers and empty body on both routes
    for (const url of [
      `${localSrv.baseUrl}/api/files/view/${videoMeta.token}`,
      `${localSrv.baseUrl}${videoMeta.viewUrl}`,
    ]) {
      const headRes = await fetch(url, { method: "HEAD" });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("content-type")).toBe("video/mp4");
      expect(headRes.headers.get("content-length")).toBe("1024");
      assertMediaSecurityHeaders(headRes.headers);
      expect((await headRes.arrayBuffer()).byteLength).toBe(0);
    }

    // RFC 9110 §14.2: HEAD ignores Range (valid or unsatisfiable) and always returns full 200 metadata with empty body
    for (const headRange of ["bytes=0-1", "bytes=999999-"]) {
      const headRangeRes = await fetch(`${localSrv.baseUrl}${videoMeta.viewUrl}`, {
        method: "HEAD",
        headers: { Range: headRange },
      });
      expect(headRangeRes.status).toBe(200);
      expect(headRangeRes.headers.get("content-range")).toBeNull();
      expect(headRangeRes.headers.get("content-length")).toBe("1024");
      assertMediaSecurityHeaders(headRangeRes.headers);
      expect((await headRangeRes.arrayBuffer()).byteLength).toBe(0);
    }

    // Safari/AVPlayer probe: Range: bytes=0-1
    const probeRes = await fetch(`${localSrv.baseUrl}${videoMeta.viewUrl}`, {
      headers: { Range: "bytes=0-1" },
    });
    expect(probeRes.status).toBe(206);
    expect(probeRes.headers.get("content-type")).toBe("video/mp4");
    expect(probeRes.headers.get("content-range")).toBe("bytes 0-1/1024");
    expect(probeRes.headers.get("content-length")).toBe("2");
    assertMediaSecurityHeaders(probeRes.headers);
    expect(Buffer.from(await probeRes.arrayBuffer()).equals(videoBytes.subarray(0, 2))).toBe(true);

    // Middle slice: Range: bytes=100-199
    const midRes = await fetch(`${localSrv.baseUrl}${videoMeta.viewUrl}`, {
      headers: { Range: "bytes=100-199" },
    });
    expect(midRes.status).toBe(206);
    expect(midRes.headers.get("content-range")).toBe("bytes 100-199/1024");
    expect(midRes.headers.get("content-length")).toBe("100");
    assertMediaSecurityHeaders(midRes.headers);
    expect(Buffer.from(await midRes.arrayBuffer()).equals(videoBytes.subarray(100, 200))).toBe(true);

    // Open-ended: Range: bytes=100-
    const openRes = await fetch(`${localSrv.baseUrl}${videoMeta.viewUrl}`, {
      headers: { Range: "bytes=100-" },
    });
    expect(openRes.status).toBe(206);
    expect(openRes.headers.get("content-range")).toBe("bytes 100-1023/1024");
    expect(openRes.headers.get("content-length")).toBe("924");
    assertMediaSecurityHeaders(openRes.headers);
    expect(Buffer.from(await openRes.arrayBuffer()).equals(videoBytes.subarray(100))).toBe(true);

    // Suffix range: Range: bytes=-64
    const suffixRes = await fetch(`${localSrv.baseUrl}${videoMeta.viewUrl}`, {
      headers: { Range: "bytes=-64" },
    });
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers.get("content-range")).toBe("bytes 960-1023/1024");
    expect(suffixRes.headers.get("content-length")).toBe("64");
    assertMediaSecurityHeaders(suffixRes.headers);
    expect(Buffer.from(await suffixRes.arrayBuffer()).equals(videoBytes.subarray(960))).toBe(true);

    // Clamped end past EOF: Range: bytes=900-99999
    const clampedRes = await fetch(`${localSrv.baseUrl}${videoMeta.viewUrl}`, {
      headers: { Range: "bytes=900-99999" },
    });
    expect(clampedRes.status).toBe(206);
    expect(clampedRes.headers.get("content-range")).toBe("bytes 900-1023/1024");
    expect(clampedRes.headers.get("content-length")).toBe("124");
    expect(Buffer.from(await clampedRes.arrayBuffer()).equals(videoBytes.subarray(900))).toBe(true);

    // 64-bit BigInt clamped endpoints: bytes=0-9223372036854775807 and bytes=-9223372036854775807 -> 206 bytes 0-1023/1024
    for (const hugeRange of ["bytes=0-9223372036854775807", "bytes=-9223372036854775807"]) {
      const hugeRes = await fetch(`${localSrv.baseUrl}${videoMeta.viewUrl}`, {
        headers: { Range: hugeRange },
      });
      expect(hugeRes.status, `expected 206 for ${hugeRange}`).toBe(206);
      expect(hugeRes.headers.get("content-range")).toBe("bytes 0-1023/1024");
      expect(hugeRes.headers.get("content-length")).toBe("1024");
      assertMediaSecurityHeaders(hugeRes.headers);
      expect(Buffer.from(await hugeRes.arrayBuffer()).equals(videoBytes)).toBe(true);
    }

    // Unsatisfiable ranges -> 416 with Content-Range: bytes */1024 & empty body & security headers
    for (const badRange of ["bytes=999999-", "bytes=500-100", "bytes=-0", "bytes=bad-range"]) {
      const badRes = await fetch(`${localSrv.baseUrl}${videoMeta.viewUrl}`, {
        headers: { Range: badRange },
      });
      expect(badRes.status, `expected 416 for ${badRange}`).toBe(416);
      expect(badRes.headers.get("content-range")).toBe("bytes */1024");
      assertMediaSecurityHeaders(badRes.headers);
      expect((await badRes.arrayBuffer()).byteLength).toBe(0);
    }

    // Multi-range and non-bytes unit -> ignored per RFC 9110 §14.2, returns full 200 OK stream
    for (const ignoredRange of ["bytes=0-10, 20-30", "items=0-10"]) {
      const fullRes = await fetch(`${localSrv.baseUrl}${videoMeta.viewUrl}`, {
        headers: { Range: ignoredRange },
      });
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get("content-length")).toBe("1024");
      assertMediaSecurityHeaders(fullRes.headers);
      expect(Buffer.from(await fullRes.arrayBuffer()).equals(videoBytes)).toBe(true);
    }

    // Direct video token blocks sibling subpath serving
    const siblingOnVideo = await fetch(`${localSrv.baseUrl}/api/files/view/${videoMeta.token}/sample-audio.mp3`);
    expect(siblingOnVideo.status).toBe(403);

    // 2) Direct audio/mpeg and audio/wav
    for (const [filePath, expectedMime, expectedBytes] of [
      [mp3Path, "audio/mpeg", mp3Bytes],
      [wavPath, "audio/wav", wavBytes],
    ] as const) {
      const audioResolve = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
        body: JSON.stringify({ path: filePath }),
      });
      expect(audioResolve.status).toBe(200);
      const audioMeta = (await audioResolve.json()) as { kind: string; mimeType: string; viewUrl: string };
      expect(audioMeta.kind).toBe("audio");
      expect(audioMeta.mimeType).toBe(expectedMime);

      const audioRange = await fetch(`${localSrv.baseUrl}${audioMeta.viewUrl}`, {
        headers: { Range: "bytes=16-47" },
      });
      expect(audioRange.status).toBe(206);
      expect(audioRange.headers.get("content-type")).toBe(expectedMime);
      expect(audioRange.headers.get("content-range")).toBe(`bytes 16-47/${expectedBytes.length}`);
      assertMediaSecurityHeaders(audioRange.headers);
      expect(Buffer.from(await audioRange.arrayBuffer()).equals(expectedBytes.subarray(16, 48))).toBe(true);
    }

    // 3) Empty 0-byte media file: 200 without Range, 416 with Range
    const emptyResolve = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
      body: JSON.stringify({ path: emptyMp4Path }),
    });
    expect(emptyResolve.status).toBe(200);
    const emptyMeta = (await emptyResolve.json()) as { viewUrl: string };
    const empty200 = await fetch(`${localSrv.baseUrl}${emptyMeta.viewUrl}`);
    expect(empty200.status).toBe(200);
    expect(empty200.headers.get("content-length")).toBe("0");
    assertMediaSecurityHeaders(empty200.headers);
    expect((await empty200.arrayBuffer()).byteLength).toBe(0);

    const empty416 = await fetch(`${localSrv.baseUrl}${emptyMeta.viewUrl}`, {
      headers: { Range: "bytes=0-0" },
    });
    expect(empty416.status).toBe(416);
    expect(empty416.headers.get("content-range")).toBe("bytes */0");
    assertMediaSecurityHeaders(empty416.headers);

    // 4) HTML-embedded <video> and <audio> companion assets via allowedAssetRelPaths
    const htmlResolve = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
      body: JSON.stringify({ path: htmlPath }),
    });
    expect(htmlResolve.status).toBe(200);
    const htmlMeta = (await htmlResolve.json()) as { token: string };

    const embeddedVideoRange = await fetch(
      `${localSrv.baseUrl}/api/files/view/${htmlMeta.token}/assets/sample-clip.mp4`,
      { headers: { Range: "bytes=200-263" } }
    );
    expect(embeddedVideoRange.status).toBe(206);
    expect(embeddedVideoRange.headers.get("content-type")).toBe("video/mp4");
    expect(embeddedVideoRange.headers.get("content-range")).toBe("bytes 200-263/1024");
    assertMediaSecurityHeaders(embeddedVideoRange.headers);
    expect(Buffer.from(await embeddedVideoRange.arrayBuffer()).equals(videoBytes.subarray(200, 264))).toBe(true);

    const embeddedAudioHead = await fetch(
      `${localSrv.baseUrl}/api/files/view/${htmlMeta.token}/assets/sample-audio.m4a`,
      { method: "HEAD" }
    );
    expect(embeddedAudioHead.status).toBe(200);
    expect(embeddedAudioHead.headers.get("content-type")).toBe("audio/mp4");
    expect(embeddedAudioHead.headers.get("content-length")).toBe("512");
    assertMediaSecurityHeaders(embeddedAudioHead.headers);

    // Non-media HTML preview response keeps original framing headers (no X-Frame-Options override)
    const htmlViewRes = await fetch(`${localSrv.baseUrl}/api/files/view/${htmlMeta.token}`);
    expect(htmlViewRes.status).toBe(200);
    expect(htmlViewRes.headers.get("x-frame-options")).toBeNull();

    // Unreferenced sibling .mp4 in HTML subdirectory MUST be blocked with 403 (S9 allowedAssetRelPaths)
    const unrefRes = await fetch(
      `${localSrv.baseUrl}/api/files/view/${htmlMeta.token}/assets/unreferenced.mp4`,
      { headers: { Range: "bytes=0-1" } }
    );
    expect(unrefRes.status).toBe(403);
    expect(unrefRes.headers.get("x-frame-options")).toBeNull();
  });

  it("emits opaque weak ETag (W/\"...\") without leaking dev/ino and fails safe to 200 OK on any If-Range", async () => {
    const sampleStat = { dev: 0xdeadbeef, ino: 0xcafebabe, sizeBytes: 1024, mtimeMs: 1_764_500_000_500 };
    const sampleEtag = buildWeakMediaEtag(sampleStat);
    expect(sampleEtag).toMatch(/^W\/"[0-9a-f]{32}"$/);
    expect(sampleEtag.toLowerCase()).not.toContain("deadbeef");
    expect(sampleEtag.toLowerCase()).not.toContain("cafebabe");

    expect(matchesIfRange(undefined)).toBe(true);
    expect(matchesIfRange("   ")).toBe(true);
    expect(matchesIfRange(sampleEtag)).toBe(false);
    expect(matchesIfRange(`"strong-etag"`)).toBe(false);
    expect(matchesIfRange(new Date(sampleStat.mtimeMs).toUTCString())).toBe(false);

    const tmp = makeTempDir("desk-v2-if-range-");
    const allowedRoot = path.join(tmp, "media");
    fs.mkdirSync(allowedRoot, { recursive: true });

    const clipPath = path.join(allowedRoot, "versioned-clip.mp4");
    const v1Payload = Buffer.from("VERSION-ONE-PAYLOAD-0123456789ABCDEF");
    fs.writeFileSync(clipPath, v1Payload);

    const filePreview = createFilePreviewService({ allowedRoots: [allowedRoot], homeDir: tmp });
    const localSrv = await startTestServer(tmp, "local", filePreview);

    const resolveRes = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
      body: JSON.stringify({ path: clipPath }),
    });
    expect(resolveRes.status).toBe(200);
    const { viewUrl } = (await resolveRes.json()) as { viewUrl: string };

    // Capture current opaque weak ETag & Last-Modified via HEAD
    const headRes = await fetch(`${localSrv.baseUrl}${viewUrl}`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    const v1Etag = headRes.headers.get("etag")!;
    const v1LastModified = headRes.headers.get("last-modified")!;
    expect(v1Etag).toMatch(/^W\/"[0-9a-f]{32}"$/);
    expect(v1LastModified).toBeTruthy();

    // Standard Range request without If-Range returns 206 Partial Content cleanly
    const standardRangeRes = await fetch(`${localSrv.baseUrl}${viewUrl}`, {
      headers: { Range: "bytes=0-10" },
    });
    expect(standardRangeRes.status).toBe(206);
    expect(standardRangeRes.headers.get("content-range")).toBe(`bytes 0-10/${v1Payload.length}`);
    expect(Buffer.from(await standardRangeRes.arrayBuffer()).toString("utf8")).toBe("VERSION-ONE");

    // Any If-Range (weak ETag, strong ETag, or Last-Modified HTTP-date) fails safe to full 200 OK per RFC 9110 §13.1.5
    for (const ifRangeVal of [v1Etag, `"arbitrary-strong-etag"`, v1LastModified]) {
      const res = await fetch(`${localSrv.baseUrl}${viewUrl}`, {
        headers: { Range: "bytes=0-10", "If-Range": ifRangeVal },
      });
      expect(res.status, `expected 200 for If-Range: ${ifRangeVal}`).toBe(200);
      expect(res.headers.get("content-range")).toBeNull();
      expect(res.headers.get("content-length")).toBe(String(v1Payload.length));
      expect(Buffer.from(await res.arrayBuffer()).equals(v1Payload)).toBe(true);
    }

    // Modify file in-place with shorter content & bumped mtime -> If-Range returns full 200 OK with updated bytes (never 206/416)
    const v2Payload = Buffer.from("V2-SHORT");
    fs.writeFileSync(clipPath, v2Payload);
    const futureTime = new Date(Date.now() + 10_000);
    fs.utimesSync(clipPath, futureTime, futureTime);

    for (const ifRangeVal of [v1Etag, v1LastModified]) {
      const staleRes = await fetch(`${localSrv.baseUrl}${viewUrl}`, {
        headers: { Range: "bytes=20-30", "If-Range": ifRangeVal },
      });
      expect(staleRes.status).toBe(200);
      expect(staleRes.headers.get("content-length")).toBe(String(v2Payload.length));
      expect(staleRes.headers.get("etag")).not.toBe(v1Etag);
      expect(Buffer.from(await staleRes.arrayBuffer()).equals(v2Payload)).toBe(true);
    }
  });

  it("defeats ancestor-directory symlink swap TOCTOU between validation and openSync", async () => {
    const tmp = makeTempDir("desk-v2-ancestor-toctou-");
    const allowedRoot = path.join(tmp, "allowed");
    const outsideRoot = path.join(tmp, "outside");
    const realSubDir = path.join(allowedRoot, "clips");
    const backupSubDir = path.join(tmp, "clips-backup");
    const outsideSubDir = path.join(outsideRoot, "clips");
    fs.mkdirSync(realSubDir, { recursive: true });
    fs.mkdirSync(outsideSubDir, { recursive: true });

    const inRootClip = path.join(realSubDir, "sample-clip.mp4");
    const secretOutsideClip = path.join(outsideSubDir, "sample-clip.mp4");
    fs.writeFileSync(inRootClip, Buffer.from("LEGIT-IN-ROOT-MEDIA-DATA"));
    fs.writeFileSync(secretOutsideClip, Buffer.from("OUTSIDE-SECRET-PAYLOAD!!"));

    let armedSwap = false;
    const filePreview = createFilePreviewService({
      allowedRoots: [allowedRoot],
      homeDir: tmp,
      _beforeOpenForTest: () => {
        if (!armedSwap) return;
        armedSwap = false;
        // Simulate attacker swapping ancestor directory `allowed/clips` to a symlink pointing outside root
        // right between pre-open path verification and fs.openSync(targetReal, O_NOFOLLOW).
        fs.renameSync(realSubDir, backupSubDir);
        fs.symlinkSync(outsideSubDir, realSubDir);
      },
    });
    const localSrv = await startTestServer(tmp, "local", filePreview);

    const resolveRes = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
      body: JSON.stringify({ path: inRootClip }),
    });
    expect(resolveRes.status).toBe(200);
    const { token, viewUrl } = (await resolveRes.json()) as { token: string; viewUrl: string };

    // 1) Armed ancestor symlink swap during HTTP Range request -> 403, zero secret bytes leaked
    armedSwap = true;
    const attackedRes = await fetch(`${localSrv.baseUrl}${viewUrl}`, {
      headers: { Range: "bytes=0-15" },
    });
    expect(attackedRes.status).toBe(403);
    const attackedText = await attackedRes.text();
    expect(attackedText).not.toContain("OUTSIDE-SECRET-PAYLOAD");

    // Restore directory and verify openViewAsset also rejects a direct swap cleanly with no leaked fd
    fs.unlinkSync(realSubDir);
    fs.renameSync(backupSubDir, realSubDir);
    const entry = filePreview.lookupToken(token)!;
    expect(entry).not.toBeNull();
    const directAttack = filePreview.openViewAsset(entry, null, {
      _beforeOpenForTest: () => {
        fs.renameSync(realSubDir, backupSubDir);
        fs.symlinkSync(outsideSubDir, realSubDir);
      },
    });
    expect(directAttack).toMatchObject({ ok: false, status: 403 });
  });

  it("holds concurrency slot for stalled pull-based readers until drain/abort and returns 503 past cap", async () => {
    expect(MAX_CONCURRENT_MEDIA_STREAMS).toBe(32);
    const tmp = makeTempDir("desk-v2-media-cap-streams-");
    const allowedRoot = path.join(tmp, "streams");
    fs.mkdirSync(allowedRoot, { recursive: true });

    const clipPath = path.join(allowedRoot, "big-clip.mp4");
    makeSparseFileWithMarkers(clipPath, 45 * 1024 * 1024, Buffer.from("CONC-HEAD-MARKER"), Buffer.from("CONC-TAIL-MARKER"));

    const filePreview = createFilePreviewService({ allowedRoots: [allowedRoot], homeDir: tmp });
    const localSrv = await startTestServer(tmp, "local", filePreview, {
      maxConcurrentMediaStreams: 2,
    });

    const resolveRes = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
      body: JSON.stringify({ path: clipPath }),
    });
    expect(resolveRes.status).toBe(200);
    const { viewUrl } = (await resolveRes.json()) as { viewUrl: string };

    // Hold 2 stalled pull-based 206 streams open (read 1 chunk each, do not drain)
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const s1 = await fetch(`${localSrv.baseUrl}${viewUrl}`, {
      headers: { Range: "bytes=0-20971519" },
      signal: ac1.signal,
    });
    const s2 = await fetch(`${localSrv.baseUrl}${viewUrl}`, {
      headers: { Range: "bytes=0-20971519" },
      signal: ac2.signal,
    });
    expect(s1.status).toBe(206);
    expect(s2.status).toBe(206);
    const r1 = s1.body!.getReader();
    const r2 = s2.body!.getReader();
    expect((await r1.read()).done).toBe(false);
    expect((await r2.read()).done).toBe(false);

    // Wait 100ms while both readers remain stalled: slots MUST stay held (pull-based stream never releases early)
    await new Promise((r) => setTimeout(r, 100));

    // 3rd concurrent stream is rejected with 503 Retry-After: 1
    const s3 = await fetch(`${localSrv.baseUrl}${viewUrl}`, {
      headers: { Range: "bytes=0-15" },
    });
    expect(s3.status).toBe(503);
    expect(s3.headers.get("retry-after")).toBe("1");

    // HEAD does not consume a stream slot and still succeeds
    const headWhileBusy = await fetch(`${localSrv.baseUrl}${viewUrl}`, { method: "HEAD" });
    expect(headWhileBusy.status).toBe(200);

    // Abort one stalled stream -> slot frees immediately -> new Range request succeeds
    ac1.abort();
    await r1.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 30));

    const s4 = await fetch(`${localSrv.baseUrl}${viewUrl}`, {
      headers: { Range: "bytes=0-15" },
    });
    expect(s4.status).toBe(206);
    expect(Buffer.from(await s4.arrayBuffer()).toString("utf8")).toBe("CONC-HEAD-MARKER");

    ac2.abort();
    await r2.cancel().catch(() => {});
  });

  it("enforces sparse-file 100 MiB media cap vs strict 25 MiB non-media cap without RAM buffering", async () => {
    const tmp = makeTempDir("desk-v2-media-caps-");
    const allowedRoot = path.join(tmp, "caps");
    fs.mkdirSync(path.join(allowedRoot, "page", "assets"), { recursive: true });

    const size45MiB = 45 * 1024 * 1024; // 47_185_920
    const size100MiB = FILE_PREVIEW_MEDIA_MAX_BYTES; // 100 MiB exact
    const sizeOver100MiB = FILE_PREVIEW_MEDIA_MAX_BYTES + 1;
    const size101MiB = 101 * 1024 * 1024;
    const size26MiB = FILE_PREVIEW_STREAM_MAX_BYTES + 1024 * 1024; // 26 MiB

    const headMarker = Buffer.from("HEAD-MARKER-0000");
    const tailMarker = Buffer.from("TAIL-MARKER-9999");

    const mp445 = path.join(allowedRoot, "sample-45m.mp4");
    const mp4100 = path.join(allowedRoot, "sample-100m.mp4");
    const mp4Over100 = path.join(allowedRoot, "sample-over100m.mp4");
    const mp4101 = path.join(allowedRoot, "sample-101m.mp4");
    const htmlPage = path.join(allowedRoot, "page", "index.html");
    const htmlOversizedMp4 = path.join(allowedRoot, "page", "assets", "too-big.mp4");

    makeSparseFileWithMarkers(mp445, size45MiB, headMarker, tailMarker);
    makeSparseFileWithMarkers(mp4100, size100MiB, headMarker, tailMarker);
    makeSparseFileWithMarkers(mp4Over100, sizeOver100MiB, headMarker, tailMarker);
    makeSparseFileWithMarkers(mp4101, size101MiB, headMarker, tailMarker);
    makeSparseFileWithMarkers(htmlOversizedMp4, sizeOver100MiB, headMarker, tailMarker);
    fs.writeFileSync(htmlPage, "<video src='assets/too-big.mp4'></video>");

    const nonMediaPaths = [
      path.join(allowedRoot, "big.txt"),
      path.join(allowedRoot, "big.html"),
      path.join(allowedRoot, "big.pdf"),
      path.join(allowedRoot, "big.png"),
    ];
    for (const p of nonMediaPaths) {
      makeSparseFileWithMarkers(p, size26MiB);
    }

    const filePreview = createFilePreviewService({ allowedRoots: [allowedRoot], homeDir: tmp });
    const localSrv = await startTestServer(tmp, "local", filePreview);

    // 45 MiB sparse MP4 resolves and serves head & tail ranges cleanly
    const res45 = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
      body: JSON.stringify({ path: mp445 }),
    });
    expect(res45.status).toBe(200);
    const meta45 = (await res45.json()) as { viewUrl: string; sizeBytes: number; content?: string };
    expect(meta45.sizeBytes).toBe(size45MiB);
    expect(meta45.content).toBeUndefined();

    const headSlice = await fetch(`${localSrv.baseUrl}${meta45.viewUrl}`, {
      headers: { Range: "bytes=0-15" },
    });
    expect(headSlice.status).toBe(206);
    expect(headSlice.headers.get("content-range")).toBe(`bytes 0-15/${size45MiB}`);
    expect(Buffer.from(await headSlice.arrayBuffer()).toString("utf8")).toBe("HEAD-MARKER-0000");

    const tailStart = size45MiB - 16; // 47185904
    const tailEnd = size45MiB - 1; // 47185919
    const tailSlice = await fetch(`${localSrv.baseUrl}${meta45.viewUrl}`, {
      headers: { Range: `bytes=${tailStart}-${tailEnd}` },
    });
    expect(tailSlice.status).toBe(206);
    expect(tailSlice.headers.get("content-range")).toBe(`bytes ${tailStart}-${tailEnd}/${size45MiB}`);
    expect(Buffer.from(await tailSlice.arrayBuffer()).toString("utf8")).toBe("TAIL-MARKER-9999");

    const suffixTail = await fetch(`${localSrv.baseUrl}${meta45.viewUrl}`, {
      headers: { Range: "bytes=-16" },
    });
    expect(suffixTail.status).toBe(206);
    expect(Buffer.from(await suffixTail.arrayBuffer()).toString("utf8")).toBe("TAIL-MARKER-9999");

    // Exact 100 MiB sparse MP4 resolves and streams tail Range cleanly
    const res100 = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
      body: JSON.stringify({ path: mp4100 }),
    });
    expect(res100.status).toBe(200);
    const meta100 = (await res100.json()) as { viewUrl: string; sizeBytes: number };
    expect(meta100.sizeBytes).toBe(size100MiB);

    const tail100 = await fetch(`${localSrv.baseUrl}${meta100.viewUrl}`, {
      headers: { Range: "bytes=-16" },
    });
    expect(tail100.status).toBe(206);
    expect(Buffer.from(await tail100.arrayBuffer()).toString("utf8")).toBe("TAIL-MARKER-9999");

    // >100 MiB sparse MP4 (100 MiB + 1 byte, and 101 MiB) rejected with 413
    for (const overPath of [mp4Over100, mp4101]) {
      const overRes = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
        body: JSON.stringify({ path: overPath }),
      });
      expect(overRes.status).toBe(413);
      const body = (await overRes.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("100 MiB");
    }

    // HTML companion MP4 > 100 MiB also rejected with 413 on view
    const htmlRes = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
      body: JSON.stringify({ path: htmlPage }),
    });
    expect(htmlRes.status).toBe(200);
    const htmlMeta = (await htmlRes.json()) as { token: string };
    const htmlOverView = await fetch(`${localSrv.baseUrl}/api/files/view/${htmlMeta.token}/assets/too-big.mp4`, {
      headers: { Range: "bytes=0-15" },
    });
    expect(htmlOverView.status).toBe(413);

    // Non-media 26 MiB sparse files (.txt, .html, .pdf, .png) are STILL rejected at 25 MiB cap
    for (const p of nonMediaPaths) {
      const nmRes = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
        body: JSON.stringify({ path: p }),
      });
      expect(nmRes.status, `expected 413 for ${path.basename(p)}`).toBe(413);
      const body = (await nmRes.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("25 MiB");
    }

    // Post-resolve growth past 100 MiB is caught on view request
    fs.truncateSync(mp445, sizeOver100MiB);
    const grownView = await fetch(`${localSrv.baseUrl}${meta45.viewUrl}`, {
      headers: { Range: "bytes=0-15" },
    });
    expect(grownView.status).toBe(413);
  });

  it("handles mid-transfer client abort / seek cancellation cleanly without crashing or leaking fds", async () => {
    const tmp = makeTempDir("desk-v2-media-abort-");
    const allowedRoot = path.join(tmp, "abort");
    fs.mkdirSync(allowedRoot, { recursive: true });

    const size45MiB = 45 * 1024 * 1024;
    const clipPath = path.join(allowedRoot, "seek-clip.mp4");
    makeSparseFileWithMarkers(clipPath, size45MiB, Buffer.from("SEEK-HEAD-MARKER"), Buffer.from("SEEK-TAIL-MARKER"));

    const filePreview = createFilePreviewService({ allowedRoots: [allowedRoot], homeDir: tmp });
    const localSrv = await startTestServer(tmp, "local", filePreview);

    const resolveRes = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
      body: JSON.stringify({ path: clipPath }),
    });
    expect(resolveRes.status).toBe(200);
    const meta = (await resolveRes.json()) as { viewUrl: string };

    // 1) Abort fetch mid-transfer after reading first chunk
    const ac = new AbortController();
    const res = await fetch(`${localSrv.baseUrl}${meta.viewUrl}`, {
      headers: { Range: "bytes=0-" },
      signal: ac.signal,
    });
    expect(res.status).toBe(206);
    const reader = res.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    expect(firstChunk.value?.byteLength).toBeGreaterThan(0);
    ac.abort();
    await reader.cancel().catch(() => {});

    // 2) Destroy raw Node HTTP socket mid-transfer (simulates abrupt AVPlayer seek teardown)
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: localSrv.port,
          method: "GET",
          path: meta.viewUrl,
          headers: { Range: "bytes=0-" },
        },
        (httpRes) => {
          expect(httpRes.statusCode).toBe(206);
          httpRes.once("data", () => {
            req.destroy();
            resolve();
          });
        }
      );
      req.on("error", (err) => {
        // ECONNRESET / socket hang up is expected after req.destroy()
        if ((err as NodeJS.ErrnoException).code === "ECONNRESET") resolve();
        else reject(err);
      });
      req.end();
    });

    await new Promise((r) => setTimeout(r, 30));

    // Server remains completely healthy and serves subsequent Range requests cleanly
    const afterAbort = await fetch(`${localSrv.baseUrl}${meta.viewUrl}`, {
      headers: { Range: "bytes=-16" },
    });
    expect(afterAbort.status).toBe(206);
    expect(Buffer.from(await afterAbort.arrayBuffer()).toString("utf8")).toBe("SEEK-TAIL-MARKER");
  });

  it("enforces remote credential & lock revocation on Range/HEAD and blocks symlink escapes & TOCTOU swaps", async () => {
    const tmp = makeTempDir("desk-v2-media-sec-");
    const allowedRoot = path.join(tmp, "allowed");
    const outsideRoot = path.join(tmp, "outside");
    fs.mkdirSync(allowedRoot, { recursive: true });
    fs.mkdirSync(outsideRoot, { recursive: true });

    const clipPath = path.join(allowedRoot, "sample-clip.mp4");
    const outsideFile = path.join(outsideRoot, "secret.mp4");
    const escapeSymlink = path.join(allowedRoot, "escape-link.mp4");
    const clipPayload = Buffer.from("0123456789ABCDEF0123456789ABCDEF");
    fs.writeFileSync(clipPath, clipPayload);
    fs.writeFileSync(outsideFile, Buffer.from("SECRET-OUTSIDE-CONTENT"));
    fs.symlinkSync(outsideFile, escapeSymlink);

    const filePreview = createFilePreviewService({ allowedRoots: [allowedRoot], homeDir: tmp });
    const remoteSrv = await startTestServer(tmp, "remote", filePreview);

    const rawDeviceKey = "native-bearer-media-key-1234567890";
    const rawUnlockSecret = "unlock-secret-media-1234567890abcd";
    remoteSrv.store.upsertDevice(
      "dev-media-1",
      "Test Phone",
      rawDeviceKey,
      Date.now() + 86_400_000,
      rawUnlockSecret
    );
    const tailHeaders = {
      Host: "desk.example.ts.net",
      "Tailscale-User-Login": "alice@example.com",
    };

    // Unlock remote session
    const unlockRes = await fetch(`${remoteSrv.baseUrl}/api/local-unlock`, {
      method: "POST",
      headers: {
        ...tailHeaders,
        Authorization: `Bearer ${rawDeviceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ localUnlockSecret: rawUnlockSecret }),
    });
    expect(unlockRes.status).toBe(200);
    const { localUnlockToken } = (await unlockRes.json()) as { localUnlockToken: string };

    // Symlink escape is refused at resolve time
    const escResolve = await fetch(`${remoteSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: {
        ...tailHeaders,
        Authorization: `Bearer ${rawDeviceKey}`,
        "X-Desk-Local-Unlock": localUnlockToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ path: escapeSymlink }),
    });
    expect(escResolve.status).toBe(403);

    // Valid remote video resolve
    const okResolve = await fetch(`${remoteSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: {
        ...tailHeaders,
        Authorization: `Bearer ${rawDeviceKey}`,
        "X-Desk-Local-Unlock": localUnlockToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ path: clipPath }),
    });
    expect(okResolve.status).toBe(200);
    const { viewUrl } = (await okResolve.json()) as { viewUrl: string };

    // Remote Range 206 & HEAD succeed while unlocked
    const remoteRangeOk = await fetch(`${remoteSrv.baseUrl}${viewUrl}`, {
      headers: { ...tailHeaders, Range: "bytes=0-7" },
    });
    expect(remoteRangeOk.status).toBe(206);
    expect(Buffer.from(await remoteRangeOk.arrayBuffer()).toString("utf8")).toBe("01234567");
    assertMediaSecurityHeaders(remoteRangeOk.headers);

    const remoteHeadOk = await fetch(`${remoteSrv.baseUrl}${viewUrl}`, {
      method: "HEAD",
      headers: tailHeaders,
    });
    expect(remoteHeadOk.status).toBe(200);
    expect(remoteHeadOk.headers.get("content-length")).toBe(String(clipPayload.length));
    assertMediaSecurityHeaders(remoteHeadOk.headers);

    // Locking immediately revokes BOTH Range and HEAD
    const lockRes = await fetch(`${remoteSrv.baseUrl}/api/local-unlock`, {
      method: "DELETE",
      headers: { ...tailHeaders, Authorization: `Bearer ${rawDeviceKey}` },
    });
    expect(lockRes.status).toBe(200);

    const lockedRange = await fetch(`${remoteSrv.baseUrl}${viewUrl}`, {
      headers: { ...tailHeaders, Range: "bytes=0-1" },
    });
    expect(lockedRange.status).toBe(403);

    const lockedHead = await fetch(`${remoteSrv.baseUrl}${viewUrl}`, {
      method: "HEAD",
      headers: tailHeaders,
    });
    expect(lockedHead.status).toBe(403);
    expect((await lockedHead.arrayBuffer()).byteLength).toBe(0);

    // Re-unlock, mint new token, then revoke device in store -> Range & HEAD immediately rejected!
    const unlock2 = await fetch(`${remoteSrv.baseUrl}/api/local-unlock`, {
      method: "POST",
      headers: {
        ...tailHeaders,
        Authorization: `Bearer ${rawDeviceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ localUnlockSecret: rawUnlockSecret }),
    });
    expect(unlock2.status).toBe(200);
    const { localUnlockToken: token2 } = (await unlock2.json()) as { localUnlockToken: string };

    const resolve2 = await fetch(`${remoteSrv.baseUrl}/api/files/resolve`, {
      method: "POST",
      headers: {
        ...tailHeaders,
        Authorization: `Bearer ${rawDeviceKey}`,
        "X-Desk-Local-Unlock": token2,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ path: clipPath }),
    });
    expect(resolve2.status).toBe(200);
    const { viewUrl: viewUrl2 } = (await resolve2.json()) as { viewUrl: string };

    // Post-resolve TOCTOU symlink swap: replace clipPath with symlink to outsideFile -> blocked 403!
    fs.unlinkSync(clipPath);
    fs.symlinkSync(outsideFile, clipPath);
    const toctouRange = await fetch(`${remoteSrv.baseUrl}${viewUrl2}`, {
      headers: { ...tailHeaders, Range: "bytes=0-7" },
    });
    expect(toctouRange.status).toBe(403);

    // Intra-directory post-resolve symlink swap to a sibling file -> also blocked 403!
    const siblingNotes = path.join(allowedRoot, "sibling-notes.txt");
    fs.writeFileSync(siblingNotes, "SIBLING-NOTES");
    fs.unlinkSync(clipPath);
    fs.symlinkSync(siblingNotes, clipPath);
    const intraSwapRange = await fetch(`${remoteSrv.baseUrl}${viewUrl2}`, {
      headers: { ...tailHeaders, Range: "bytes=0-7" },
    });
    expect(intraSwapRange.status).toBe(403);

    // Restore regular file, verify works, then revoke device credential -> rejected 403 on Range & HEAD
    fs.unlinkSync(clipPath);
    fs.writeFileSync(clipPath, clipPayload);
    const restoredRange = await fetch(`${remoteSrv.baseUrl}${viewUrl2}`, {
      headers: { ...tailHeaders, Range: "bytes=0-7" },
    });
    expect(restoredRange.status).toBe(206);

    remoteSrv.store.forgetDevice("dev-media-1");
    const revokedRange = await fetch(`${remoteSrv.baseUrl}${viewUrl2}`, {
      headers: { ...tailHeaders, Range: "bytes=0-1" },
    });
    expect(revokedRange.status).toBe(403);

    const revokedHead = await fetch(`${remoteSrv.baseUrl}${viewUrl2}`, {
      method: "HEAD",
      headers: tailHeaders,
    });
    expect(revokedHead.status).toBe(403);
    expect((await revokedHead.arrayBuffer()).byteLength).toBe(0);
  });
});
