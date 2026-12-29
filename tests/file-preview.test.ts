import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  buildDemoFixture,
  createDeskServer,
  createFilePreviewService,
  createSqliteEventStore,
  extractReferencedHtmlAssets,
  isDenylistedPreviewPath,
  makeAskJakeAdapter,
  makeFleetTelemetryAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  normalizePreviewInputPath,
  type DeskConfig,
} from "@desk-v2/server";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
  filePreview: ReturnType<typeof createFilePreviewService>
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
    { portKind, pollMs: 0 }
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
  return {
    srv,
    store,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await srv.close();
      store.close();
    },
  };
}

describe("File preview adapter security & allowlist/denylist", () => {
  it("normalizes raw paths, ~/ paths, and file:// URLs with fragments/queries and rejects .. traversal", () => {
    const home = "/Users/alice";
    expect(normalizePreviewInputPath("file:///Users/alice/scratch/my%20doc.md#L10-L20", home)).toEqual({
      ok: true,
      normalizedPath: "/Users/alice/scratch/my doc.md",
    });
    expect(normalizePreviewInputPath("~/scratch/report.html?v=2#top", home)).toEqual({
      ok: true,
      normalizedPath: "/Users/alice/scratch/report.html",
    });
    expect(normalizePreviewInputPath("/Users/alice/scratch/../etc/passwd", home)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(normalizePreviewInputPath("relative/path.md", home)).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it("blocks every hard-denylisted secret, key, token, Health, Tax, and Compensation path", () => {
    const denied = [
      "/Users/alice/Code/app/.env",
      "/Users/alice/Code/app/.env.production",
      "/Users/alice/Code/app/cert.pem",
      "/Users/alice/Code/app/private.key",
      "/Users/alice/Code/app/apple.p12",
      "/Users/alice/Code/app/desk.mobileprovision",
      "/Users/alice/Code/app/id_rsa",
      "/Users/alice/Code/app/id_ed25519.pub",
      "/Users/alice/Code/.ssh/config",
      "/Users/alice/Code/.m365-tokens/mail.json",
      "/Users/alice/Code/license-router/config.json",
      "/Users/alice/Code/app/token",
      "/Users/alice/Code/app/tokens.json",
      "/Users/alice/Code/app/secrets/db.yaml",
      "/Users/alice/Code/app/credentials.json",
      "/Users/alice/Documents/Vault/Health/lab.md",
      "/Users/alice/Documents/Vault/Tax/2026.pdf",
      "/Users/alice/Documents/Vault/Compensation/plan.md",
      "/Users/alice/Documents/Vault/Personal/Health/note.md",
      "/Users/alice/Documents/Vault/Personal/Tax/return.pdf",
    ];
    for (const p of denied) {
      expect(isDenylistedPreviewPath(p), `expected denylisted: ${p}`).toBe(true);
    }

    // Legitimate non-secret files remain allowed
    expect(isDenylistedPreviewPath("/Users/alice/Code/desk-v2/packages/server/src/adapters/tokenLedger30d.ts")).toBe(false);
    expect(isDenylistedPreviewPath("/Users/alice/scratch/aurora-review/index.html")).toBe(false);
  });

  it("enforces canonical root boundary, rejects symlink escapes, supports HTML assets, TTL expiry, and LRU", () => {
    const tmp = makeTempDir("desk-v2-fp-unit-");
    try {
      const allowedRoot = path.join(tmp, "scratch");
      const prefixSibling = path.join(tmp, "scratch-evil");
      const outsideRoot = path.join(tmp, "outside");
      fs.mkdirSync(path.join(allowedRoot, "review", "assets"), { recursive: true });
      fs.mkdirSync(prefixSibling, { recursive: true });
      fs.mkdirSync(outsideRoot, { recursive: true });

      const htmlPath = path.join(allowedRoot, "review", "index.html");
      const imgPath = path.join(allowedRoot, "review", "assets", "hero.webp");
      const envInReview = path.join(allowedRoot, "review", ".env");
      const mdPath = path.join(allowedRoot, "notes.md");
      const dockerfilePath = path.join(allowedRoot, "Dockerfile");
      const siblingTrick = path.join(prefixSibling, "sneaky.md");
      const outsideFile = path.join(outsideRoot, "secret.txt");
      const escapeLink = path.join(allowedRoot, "escape.txt");
      const assetEscapeLink = path.join(allowedRoot, "review", "assets", "leak.png");

      fs.writeFileSync(htmlPath, "<!doctype html><html><body><img src='assets/hero.webp'></body></html>");
      fs.writeFileSync(imgPath, Buffer.from([0x52, 0x49, 0x46, 0x46]));
      fs.writeFileSync(envInReview, "SECRET=123");
      fs.writeFileSync(mdPath, "# Hello\nWorld");
      fs.writeFileSync(dockerfilePath, "FROM node:22");
      fs.writeFileSync(siblingTrick, "nope");
      fs.writeFileSync(outsideFile, "outside");
      fs.symlinkSync(outsideFile, escapeLink);
      fs.symlinkSync(outsideFile, assetEscapeLink);

      let now = 1_764_500_000_000;
      const svc = createFilePreviewService({
        allowedRoots: [allowedRoot],
        homeDir: tmp,
        ttlMs: 10_000,
        maxTokens: 2,
        clock: () => now,
      });
      const scope = { portKind: "local" as const, deviceId: null, unlockHash: null };

      // Prefix-sibling directory must fail 403
      expect(svc.resolveFile(siblingTrick, scope).status).toBe(403);
      // Symlink escaping allowlist must fail 403
      expect(svc.resolveFile(escapeLink, scope).status).toBe(403);
      // Denylisted .env inside allowlist must fail 403
      expect(svc.resolveFile(envInReview, scope).status).toBe(403);
      // Missing file inside allowlist returns 404
      expect(svc.resolveFile(path.join(allowedRoot, "missing.md"), scope).status).toBe(404);
      // Oversized file (> 25 MiB) returns 413
      const hugeFile = path.join(allowedRoot, "huge.txt");
      fs.writeFileSync(hugeFile, "");
      fs.truncateSync(hugeFile, 25 * 1024 * 1024 + 1);
      expect(svc.resolveFile(hugeFile, scope).status).toBe(413);

      // HTML resolves with inline content and serves sibling/child assets
      const htmlRes = svc.resolveFile(`file://${htmlPath}#section`, scope);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.body.kind).toBe("html");
      expect(htmlRes.body.content).toContain("assets/hero.webp");
      const htmlEntry = svc.lookupToken(htmlRes.body.token!)!;
      expect(htmlEntry).not.toBeNull();

      const assetOk = svc.openViewAsset(htmlEntry, "assets/hero.webp");
      expect(assetOk.ok).toBe(true);
      if (assetOk.ok) {
        expect(assetOk.mimeType).toBe("image/webp");
        expect(assetOk.sizeBytes).toBe(4);
        expect(assetOk.mode).toBe("buffered");
        if (assetOk.mode === "buffered") expect(assetOk.bytes).toEqual(fs.readFileSync(imgPath));
      }
      // HEAD requests return metadata only: no bytes, and no fd for the caller to leak
      const headOk = svc.openViewAsset(htmlEntry, "assets/hero.webp", { headOnly: true });
      expect(headOk).toMatchObject({ ok: true, mode: "head", mimeType: "image/webp", sizeBytes: 4 });
      expect(headOk).not.toHaveProperty("bytes");
      expect(headOk).not.toHaveProperty("fd");

      // HTML asset symlink escape & denylist & traversal blocked
      for (const headOnly of [false, true]) {
        for (const blocked of ["assets/leak.png", ".env", "../notes.md"]) {
          expect(svc.openViewAsset(htmlEntry, blocked, { headOnly }), `${blocked} headOnly=${headOnly}`).toMatchObject({
            ok: false,
            status: 403,
          });
        }
      }

      // Markdown resolves, and does NOT allow serving sibling files
      const mdRes = svc.resolveFile(mdPath, scope);
      expect(mdRes.status).toBe(200);
      const mdEntry = svc.lookupToken(mdRes.body.token!)!;
      for (const headOnly of [false, true]) {
        expect(svc.openViewAsset(mdEntry, "review/index.html", { headOnly })).toMatchObject({ ok: false, status: 403 });
      }

      // LRU cap (maxTokens=2): resolving Dockerfile evicts oldest (htmlEntry)
      const dockerRes = svc.resolveFile(dockerfilePath, scope);
      expect(dockerRes.status).toBe(200);
      expect(dockerRes.body.kind).toBe("text");
      expect(svc.lookupToken(htmlRes.body.token!)).toBeNull();
      expect(svc.lookupToken(dockerRes.body.token!)).not.toBeNull();

      // TTL expiry invalidates remaining tokens
      now += 10_001;
      expect(svc.lookupToken(dockerRes.body.token!)).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("File preview HTTP routes, remote unlock gating, and headers", () => {
  it("enforces local serving, SVG sandbox CSP, remote locked 403 vs unlocked 200, and immediate lock revocation", async () => {
    const tmp = makeTempDir("desk-v2-fp-http-");
    const allowedRoot = path.join(tmp, "scratch");
    fs.mkdirSync(path.join(allowedRoot, "sheet", "assets"), { recursive: true });
    const htmlPath = path.join(allowedRoot, "sheet", "index.html");
    const cssPath = path.join(allowedRoot, "sheet", "assets", "style.css");
    const svgPath = path.join(allowedRoot, "icon.svg");
    const envPath = path.join(allowedRoot, ".env");

    fs.writeFileSync(htmlPath, "<html><head><link rel='stylesheet' href='assets/style.css'></head><body>OK</body></html>");
    fs.writeFileSync(cssPath, "body { color: black; }");
    fs.writeFileSync(svgPath, "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    fs.writeFileSync(envPath, "API_KEY=secret");

    const filePreview = createFilePreviewService({ allowedRoots: [allowedRoot], homeDir: tmp });
    const localSrv = await startTestServer(tmp, "local", filePreview);
    const remoteSrv = await startTestServer(tmp, "remote", filePreview);

    try {
      // 1) Local POST /api/files/resolve + GET HTML & relative CSS + SVG sandbox CSP
      const localResolve = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
        body: JSON.stringify({ path: `file://${htmlPath}` }),
      });
      expect(localResolve.status).toBe(200);
      const localBody = (await localResolve.json()) as { ok: boolean; token: string; viewUrl: string; kind: string };
      expect(localBody.ok).toBe(true);
      expect(localBody.kind).toBe("html");

      const htmlResp = await fetch(`${localSrv.baseUrl}${localBody.viewUrl}`);
      expect(htmlResp.status).toBe(200);
      expect(htmlResp.headers.get("x-content-type-options")).toBe("nosniff");
      expect(htmlResp.headers.get("cache-control")).toBe("private, no-store");
      expect(htmlResp.headers.get("referrer-policy")).toBe("no-referrer");
      const htmlCsp = htmlResp.headers.get("content-security-policy") ?? "";
      expect(htmlCsp).toContain("sandbox allow-scripts");
      expect(htmlCsp).not.toContain("allow-same-origin");
      expect(htmlCsp).toContain("connect-src 'none'");
      expect(htmlCsp).toContain("form-action 'none'");
      expect(htmlCsp).toContain("frame-ancestors 'self'");
      expect(htmlCsp).toContain(`/api/files/view/${localBody.token}/`);
      expect(await htmlResp.text()).toContain("assets/style.css");

      // Guard must refuse dot-segment / encoded-dot traversal on keyless remote preview path
      const remoteGuard = makeSecurityGuard({
        localPort: 0,
        devOrigins: [],
        tailnet: makeTestConfig(tmp).tailnet,
      });
      const dotBypass = await Effect.runPromise(
        remoteGuard
          .checkHttp("remote", "GET", `/api/files/view/${localBody.token}/../../api/snapshot`, {
            host: "desk.example.ts.net",
            "tailscale-user-login": "alice@example.com",
          })
          .pipe(Effect.either)
      );
      expect(dotBypass._tag).toBe("Left");
      const encDotBypass = await Effect.runPromise(
        remoteGuard
          .checkHttp("remote", "GET", `/api/files/view/${localBody.token}/%2e%2e/api/snapshot`, {
            host: "desk.example.ts.net",
            "tailscale-user-login": "alice@example.com",
          })
          .pipe(Effect.either)
      );
      expect(encDotBypass._tag).toBe("Left");

      const cssResp = await fetch(`${localSrv.baseUrl}/api/files/view/${localBody.token}/assets/style.css`);
      expect(cssResp.status).toBe(200);
      expect(cssResp.headers.get("content-type")).toContain("text/css");
      expect(await cssResp.text()).toContain("color: black");

      // Encoded traversal on view route blocked with 403
      const travResp = await fetch(`${localSrv.baseUrl}/api/files/view/${localBody.token}/..%2F.env`);
      expect(travResp.status).toBe(403);

      // SVG served standalone gets restrictive sandbox CSP
      const svgResolve = await fetch(`${localSrv.baseUrl}/api/files/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
        body: JSON.stringify({ path: svgPath }),
      });
      const svgBody = (await svgResolve.json()) as { viewUrl: string };
      const svgView = await fetch(`${localSrv.baseUrl}${svgBody.viewUrl}`);
      expect(svgView.status).toBe(200);
      expect(svgView.headers.get("content-security-policy")).toContain("sandbox");

      // 2) Remote port: pair native device, verify locked 403, unlock via Face ID, verify viewUrl works without Bearer header, then lock and verify immediate 403!
      const rawDeviceKey = "native-bearer-key-1234567890abcdef";
      const rawUnlockSecret = "faceid-secret-1234567890abcdef";
      remoteSrv.store.upsertDevice(
        "dev-ios-1",
        "My iPhone",
        rawDeviceKey,
        Date.now() + 86_400_000,
        rawUnlockSecret
      );
      const tailHeaders = {
        Host: "desk.example.ts.net",
        "Tailscale-User-Login": "alice@example.com",
      };

      // Locked remote resolve -> 403 locked: true
      const lockedRes = await fetch(`${remoteSrv.baseUrl}/api/files/resolve`, {
        method: "POST",
        headers: {
          ...tailHeaders,
          Authorization: `Bearer ${rawDeviceKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: htmlPath }),
      });
      expect(lockedRes.status).toBe(403);
      const lockedJson = (await lockedRes.json()) as { ok: boolean; locked?: boolean };
      expect(lockedJson.ok).toBe(false);
      expect(lockedJson.locked).toBe(true);

      // Local token cannot be reused on remote port -> 403
      const crossPort = await fetch(`${remoteSrv.baseUrl}${localBody.viewUrl}`, {
        headers: tailHeaders,
      });
      expect(crossPort.status).toBe(403);

      // Unlock via POST /api/local-unlock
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
      const unlockJson = (await unlockRes.json()) as { localUnlockToken: string };
      expect(unlockJson.localUnlockToken).toBeTruthy();

      // Unlocked remote resolve -> 200
      const unlockedRes = await fetch(`${remoteSrv.baseUrl}/api/files/resolve`, {
        method: "POST",
        headers: {
          ...tailHeaders,
          Authorization: `Bearer ${rawDeviceKey}`,
          "X-Desk-Local-Unlock": unlockJson.localUnlockToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: htmlPath }),
      });
      expect(unlockedRes.status).toBe(200);
      const unlockedJson = (await unlockedRes.json()) as { token: string; viewUrl: string };

      // WKWebView / iframe sub-resource fetch WITHOUT Authorization or X-Desk-Local-Unlock succeeds while unlocked!
      const remoteHtml = await fetch(`${remoteSrv.baseUrl}${unlockedJson.viewUrl}`, {
        headers: tailHeaders,
      });
      expect(remoteHtml.status).toBe(200);
      const remoteCss = await fetch(
        `${remoteSrv.baseUrl}/api/files/view/${unlockedJson.token}/assets/style.css`,
        { headers: tailHeaders }
      );
      expect(remoteCss.status).toBe(200);

      // Locking via DELETE /api/local-unlock immediately revokes viewUrl!
      const lockRes = await fetch(`${remoteSrv.baseUrl}/api/local-unlock`, {
        method: "DELETE",
        headers: {
          ...tailHeaders,
          Authorization: `Bearer ${rawDeviceKey}`,
        },
      });
      expect(lockRes.status).toBe(200);

      const afterLock = await fetch(`${remoteSrv.baseUrl}${unlockedJson.viewUrl}`, {
        headers: tailHeaders,
      });
      expect(afterLock.status).toBe(403);
      const afterLockJson = (await afterLock.json()) as { ok: boolean; locked?: boolean };
      expect(afterLockJson.ok).toBe(false);
      expect(afterLockJson.locked).toBe(true);
    } finally {
      await localSrv.close();
      await remoteSrv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("HTML preview responsive & dynamic assets (JND-192)", () => {
  const scope = { portKind: "local" as const, deviceId: null, unlockHash: null };

  /** Writes `files` (paths relative to the page's folder, contents = their own path) and opens `html` as index.html. */
  function openPage(html: string, files: ReadonlyArray<string>) {
    const tmp = makeTempDir("desk-v2-fp-responsive-");
    const root = path.join(tmp, "scratch");
    const pageDir = path.join(root, "site");
    fs.mkdirSync(pageDir, { recursive: true });
    for (const rel of files) {
      fs.mkdirSync(path.dirname(path.join(pageDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(pageDir, rel), rel);
    }
    const htmlPath = path.join(pageDir, "index.html");
    fs.writeFileSync(htmlPath, html);
    const svc = createFilePreviewService({ allowedRoots: [root], homeDir: tmp });
    const token = svc.resolveFile(htmlPath, scope).body.token!;
    const status = (rel: string): number => {
      const [get, head] = [false, true].map((headOnly) => {
        const res = svc.openViewAsset(svc.lookupToken(token)!, rel, { headOnly });
        if (res.ok && res.mode === "stream") fs.closeSync(res.fd);
        return res.ok ? 200 : res.status;
      });
      expect(head, `HEAD and GET must agree for ${rel}`).toBe(get);
      return get!;
    };
    return { root, pageDir, htmlPath, svc, status, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
  }

  it("extracts every srcset, imagesrcset, data-src and data-srcset candidate, and nothing unsafe", () => {
    const refs = extractReferencedHtmlAssets(`
      <link rel="preload" as="image" imagesrcset="pre/a-800.webp 800w, pre/a-1400.webp 1400w">
      <img srcset="img/b-800.webp 800w, img/b-1400.webp 1400w,img/b-2400.webp 2400w" sizes="100vw">
      <img SRCSET='img/c.webp, img/c@2x.webp 2x'>
      <img srcset="
        img/d%20one.webp?v=3#frag 1x,
        ./img/e.webp 1.5x">
      <img srcset=img/unquoted.webp>
      <img data-src="lazy/f.webp" data-srcset="lazy/g-800.webp 800w, lazy/g-1400.webp 1400w">
      <img srcset="data:image/png;base64,iVBORw0KGgo=,AAAA 1x, img/after-data.webp 2x">
      <img srcset="img/w,h/crop,1.webp 1x, img/paren.webp 100w (a, b), img/after-paren.webp 2x">
      <img srcset="https://cdn.example/x.webp 1x, http://cdn.example/y.webp 2x, //cdn.example/z.webp 3x,
        blob:abc 4x, #frag 5x, /etc/abs.webp 6x, ../up.webp 7x, img/../../up2.webp 8x, %2e%2e/up3.webp 9x">
    `);
    expect([...refs].sort()).toEqual(
      [
        "pre/a-800.webp", "pre/a-1400.webp",
        "img/b-800.webp", "img/b-1400.webp", "img/b-2400.webp",
        "img/c.webp", "img/c@2x.webp",
        "img/d one.webp", "img/e.webp", "img/unquoted.webp",
        "lazy/f.webp", "lazy/g-800.webp", "lazy/g-1400.webp",
        "img/after-data.webp",
        "img/w,h/crop,1.webp", "img/paren.webp", "img/after-paren.webp",
      ].sort()
    );
  });

  it("keeps src/href/url() references when a page has more srcset candidates than the reference cap", () => {
    const many = Array.from({ length: 600 }, (_, i) => `many/${i}.webp ${i + 1}w`).join(", ");
    const refs = extractReferencedHtmlAssets(
      `<img srcset="${many}"><a href="docs/report.pdf">r</a><style>b{background:url(css/bg.png)}</style>`
    );
    expect(refs.size).toBe(512);
    expect(refs.has("docs/report.pdf")).toBe(true);
    expect(refs.has("css/bg.png")).toBe(true);
  });

  it("parses hostile comma and whitespace runs in linear time", () => {
    const started = performance.now();
    extractReferencedHtmlAssets(`<img srcset="x${",".repeat(500_000)}y ${" ".repeat(500_000)}(${",".repeat(500_000)}">`);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("serves safe static assets a script builds inside a referenced folder, and only there", () => {
    const allowed = ["hero-2400.webp", "icon.svg", "face.woff2", "clip.mp4", "note.mp3", "late.css", "late.js", "late.mjs"];
    const refused = [
      "data.json", "app.js.map", "notes.txt", "notes.md", "page.html", "page.htm", "report.pdf",
      ".env", ".env.png", "run.sh", "server.pem", "auth.json", "noext",
    ];
    const page = openPage(
      "<script>el.innerHTML = `<img src=\"assets/${file}-${widths[1]}.webp\">`; img.src = 'folder/' + name;</script>" +
        "<a href='docs/readme.md'>r</a><img src='deep/one/a.png'><img src='assets/named.json'><img src='gone/../kept/k.png'>",
      [
        ...[...allowed, ...refused, "named.json"].map((f) => `assets/${f}`),
        "assets/nested/x.png", "folder/made.png", "docs/readme.md", "docs/private.png",
        "deep/one/a.png", "deep/one/b.png", "deep/c.png", "deep/two/d.png", "gone/g.png", "kept/k2.png",
        "other-dir/secret.png", "other-dir/clip.mp4",
      ]
    );
    try {
      for (const f of allowed) expect(page.status(`assets/${f}`), f).toBe(200);
      for (const f of refused) expect(page.status(`assets/${f}`), f).toBe(403);
      // A refused type is still served when the page names that exact file
      expect(page.status("assets/named.json")).toBe(200);
      expect(page.status("assets/missing.webp")).toBe(404);
      // A folder named on its own ('folder/' + name) is referenced too
      expect(page.status("folder/made.png")).toBe(200);
      // Only the exact folder opens: not its parent, its siblings or its subfolders
      expect(page.status("deep/one/b.png")).toBe(200);
      expect(page.status("kept/k2.png")).toBe(200);
      for (const f of ["deep/c.png", "deep/two/d.png", "assets/nested/x.png", "gone/g.png", "other-dir/secret.png", "other-dir/clip.mp4"]) {
        expect(page.status(f), f).toBe(403);
      }
      // A link to a document serves that document but does not open its folder
      expect(page.status("docs/readme.md")).toBe(200);
      expect(page.status("docs/private.png")).toBe(403);
      for (const f of ["assets/../other-dir/secret.png", "../outside.png", "assets/./hero-2400.webp", "assets//hero-2400.webp", "assets\\hero-2400.webp"]) {
        expect(page.status(f), f).toBe(403);
      }
    } finally {
      page.cleanup();
    }
  });

  it("refuses every symlink reached through a referenced folder, and keeps the size cap", () => {
    const page = openPage("<img src='assets/a.png'><img src='linked/a.png'>", ["assets/a.png", "other-dir/secret.png", "other-dir/a.png"]);
    try {
      const outside = path.join(page.root, "outside.png");
      fs.writeFileSync(outside, "outside");
      fs.symlinkSync(outside, path.join(page.pageDir, "assets", "escape.png"));
      fs.symlinkSync(path.join(page.pageDir, "other-dir", "secret.png"), path.join(page.pageDir, "assets", "sideways.png"));
      fs.symlinkSync(path.join(page.pageDir, "assets", "a.png"), path.join(page.pageDir, "assets", "same-folder.png"));
      fs.symlinkSync(path.join(page.pageDir, "other-dir"), path.join(page.pageDir, "linked"));
      for (const f of ["assets/escape.png", "assets/sideways.png", "assets/same-folder.png", "linked/secret.png"]) {
        expect(page.status(f), f).toBe(403);
      }
      const huge = path.join(page.pageDir, "assets", "huge.png");
      fs.writeFileSync(huge, "");
      fs.truncateSync(huge, 25 * 1024 * 1024 + 1);
      expect(page.status("assets/huge.png")).toBe(413);
    } finally {
      page.cleanup();
    }
  });

  it("serves responsive candidates over HTTP under the page's own CSP, and refuses traversal", async () => {
    const files = ["assets/p-800.webp", "assets/p-1400.webp", "assets/p-2400.webp", "assets/p@2x.webp", "lazy/l.webp", "lazy/l-800.webp", "other-dir/secret.png"];
    const page = openPage(
      `<link rel="preload" as="image" imagesrcset="assets/p-800.webp 800w, assets/p-2400.webp 2400w">
       <img src="assets/p-1400.webp" srcset="assets/p-800.webp 800w, assets/p-1400.webp 1400w, assets/p-2400.webp 2400w, assets/p@2x.webp 2x, ../up.png 3x">
       <img data-src="lazy/l.webp" data-srcset="lazy/l-800.webp 800w">`,
      files
    );
    fs.writeFileSync(path.join(page.root, "up.png"), "up");
    const tmp = makeTempDir("desk-v2-fp-responsive-srv-");
    const srv = await startTestServer(tmp, "local", page.svc);
    try {
      const resolved = await fetch(`${srv.baseUrl}/api/files/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
        body: JSON.stringify({ path: page.htmlPath }),
      });
      const { token, viewUrl } = (await resolved.json()) as { token: string; viewUrl: string };
      const prefix = `${srv.baseUrl}/api/files/view/${token}/`;
      const csp = (await fetch(`${srv.baseUrl}${viewUrl}`)).headers.get("content-security-policy") ?? "";
      expect(csp).toContain(`img-src ${prefix} data: blob:`);
      for (const rel of files.slice(0, -1)) {
        const res = await fetch(prefix + rel);
        expect(res.status, rel).toBe(200);
        expect(res.headers.get("content-type")).toBe("image/webp");
        expect(await res.text()).toBe(rel);
      }
      for (const rel of ["other-dir/secret.png", "assets/..%2F..%2Fup.png", "..%2Fup.png", "assets/%2e%2e%2fother-dir%2fsecret.png"]) {
        expect((await fetch(prefix + rel)).status, rel).toBe(403);
      }
    } finally {
      await srv.close();
      page.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
