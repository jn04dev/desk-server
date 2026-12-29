import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildWeakMediaEtag,
  createFilePreviewService,
  createSafeRangeWebStream,
  matchesIfRange,
  parseByteRangeHeader,
} from "@desk-v2/server";
import {
  assertMediaSecurityHeaders,
  makeSparseFileWithMarkers,
  makeTempDir,
  startTestServer,
} from "./helpers/filePreviewServer.js";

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
    const unlistedMp4Path = path.join(allowedRoot, "gallery", "assets", "unlisted.mp4");
    const unreferencedMp4Path = path.join(allowedRoot, "gallery", "other", "unreferenced.mp4");

    fs.writeFileSync(clipPath, videoBytes);
    fs.writeFileSync(mp3Path, mp3Bytes);
    fs.writeFileSync(wavPath, wavBytes);
    fs.writeFileSync(emptyMp4Path, Buffer.alloc(0));
    fs.writeFileSync(embeddedMp4Path, videoBytes);
    fs.writeFileSync(embeddedM4aPath, mp3Bytes);
    fs.writeFileSync(unlistedMp4Path, videoBytes);
    fs.mkdirSync(path.dirname(unreferencedMp4Path));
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

    // JND-192: media a script may load from a folder the page references streams like any other media
    const unlistedRes = await fetch(
      `${localSrv.baseUrl}/api/files/view/${htmlMeta.token}/assets/unlisted.mp4`,
      { headers: { Range: "bytes=0-1" } }
    );
    expect(unlistedRes.status).toBe(206);
    assertMediaSecurityHeaders(unlistedRes.headers);
    expect(Buffer.from(await unlistedRes.arrayBuffer()).equals(videoBytes.subarray(0, 2))).toBe(true);

    // An .mp4 in a folder the page never references MUST be blocked with 403 (S9)
    const unrefRes = await fetch(
      `${localSrv.baseUrl}/api/files/view/${htmlMeta.token}/other/unreferenced.mp4`,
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
});
