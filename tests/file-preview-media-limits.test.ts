import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FILE_PREVIEW_MEDIA_MAX_BYTES,
  FILE_PREVIEW_STREAM_MAX_BYTES,
  MAX_CONCURRENT_MEDIA_STREAMS,
  createFilePreviewService,
} from "@desk-v2/server";
import {
  assertMediaSecurityHeaders,
  makeSparseFileWithMarkers,
  makeTempDir,
  startTestServer,
} from "./helpers/filePreviewServer.js";

describe("Streamed media preview limits, swap defenses & revocation", () => {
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
