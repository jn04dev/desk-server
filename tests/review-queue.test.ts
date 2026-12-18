import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { DeskSnapshot, type ReviewQueueSummary } from "@desk-v2/schema";
import {
  buildDemoFixture,
  createDeskServer,
  createReviewQueueService,
  createSqliteEventStore,
  extractHtmlTitleSafe,
  makeAskJakeAdapter,
  makeFleetTelemetryAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  prettifyFolderName,
  redactSnapshotForRemote,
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
    scratchDir: path.join(tmp, "scratch"),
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
  reviewQueue: ReturnType<typeof createReviewQueueService>
) {
  const fixture = buildDemoFixture();
  const cfg = makeTestConfig(tmp);
  const store = createSqliteEventStore(path.join(tmp, `desk-rq-${portKind}.db`));
  const herdr = makeHerdrAdapter({
    deskV1StateDir: tmp,
    seatsDir: tmp,
    scratchDir: cfg.scratchDir,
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
      reviewQueue,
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

describe("ReviewQueue adapter: auto-discovery, persistence, overrides, and mtime reopen", () => {
  it("extracts HTML titles cleanly and prettifies fallback folder names", () => {
    expect(extractHtmlTitleSafe("<html><head><title>AEO &amp; TLA &mdash; Review</title></head>", "aeo-tla-lab")).toBe(
      "AEO & TLA - Review"
    );
    expect(extractHtmlTitleSafe("<html><body>no title</body></html>", "aurora-review-287")).toBe(
      "Aurora Review 287"
    );
    expect(prettifyFolderName("system-code-mode-2026-11-30")).toBe("System Code Mode 2026 11 30");
  });

  it("discovers blockers, decisions, scratch dashboards (excluding desk-* and >7d), weekly report, persists 0600, and auto-reopens on >60s mtime bump", () => {
    const tmp = makeTempDir("desk-v2-rq-unit-");
    try {
      const stateDir = path.join(tmp, "state");
      const scratchDir = path.join(tmp, "scratch");
      const weeklyDir = path.join(tmp, "weekly-setup");
      fs.mkdirSync(path.join(scratchDir, "aeo-tla-lab"), { recursive: true });
      fs.mkdirSync(path.join(scratchDir, "desk-build-temp"), { recursive: true });
      fs.mkdirSync(path.join(scratchDir, "old-review"), { recursive: true });
      fs.mkdirSync(weeklyDir, { recursive: true });

      let nowMs = 1_764_550_000_000;
      const aeoIndex = path.join(scratchDir, "aeo-tla-lab", "index.html");
      fs.writeFileSync(aeoIndex, "<html><head><title>AEO TLA Lab Dashboard</title></head><body>ok</body></html>");
      fs.utimesSync(aeoIndex, new Date(nowMs - 10_000), new Date(nowMs - 10_000));

      // desk-* directory must be excluded
      const deskIndex = path.join(scratchDir, "desk-build-temp", "index.html");
      fs.writeFileSync(deskIndex, "<html><head><title>Excluded Desk Build</title></head></html>");
      fs.utimesSync(deskIndex, new Date(nowMs - 5_000), new Date(nowMs - 5_000));

      // > 7 days old must be excluded
      const oldIndex = path.join(scratchDir, "old-review", "index.html");
      fs.writeFileSync(oldIndex, "<html><head><title>Old Review</title></head></html>");
      const tenDaysAgo = new Date(nowMs - 10 * 86_400_000);
      fs.utimesSync(oldIndex, tenDaysAgo, tenDaysAgo);

      // Two weekly reports -> only newest 1 included
      const oldRep = path.join(weeklyDir, "2026-11-26.md");
      const newRep = path.join(weeklyDir, "2026-11-30.md");
      fs.writeFileSync(oldRep, "# Older Weekly Report\nBody");
      fs.writeFileSync(newRep, "# Weekly Setup Review Nov 30\nBody");
      fs.utimesSync(oldRep, new Date(nowMs - 2 * 86_400_000), new Date(nowMs - 2 * 86_400_000));
      fs.utimesSync(newRep, new Date(nowMs - 20_000), new Date(nowMs - 20_000));

      const fixture = buildDemoFixture();
      const liveCtx = {
        spaces: fixture.spaces,
        decisions: fixture.decisions,
        permissions: fixture.permissions,
      };

      const svc = createReviewQueueService({
        stateDir,
        scratchDir,
        autoScanScratchArtifacts: true,
        weeklyReportsDir: weeklyDir,
        homeDir: tmp,
        artifactScanCacheMs: 0,
        clock: () => nowMs,
      });

      const q1 = svc.getQueue(liveCtx);
      const titles = q1.items.map((i) => i.title);
      expect(titles).toContain("AEO TLA Lab Dashboard");
      expect(titles).toContain("Weekly Setup Review Nov 30");
      expect(titles).not.toContain("Excluded Desk Build");
      expect(titles).not.toContain("Old Review");
      expect(titles).not.toContain("Older Weekly Report");
      expect(q1.highPriorityCount).toBeGreaterThanOrEqual(1);
      // High-priority items sort before normal items
      const firstNormalIdx = q1.items.findIndex((i) => i.priority === "normal");
      const lastHighIdx = q1.items.map((i) => i.priority).lastIndexOf("high");
      if (firstNormalIdx >= 0 && lastHighIdx >= 0) {
        expect(lastHighIdx).toBeLessThan(firstNormalIdx);
      }

      // Manual CRUD + denylist rejection + 0600 file permissions
      expect(svc.createManualItem({ title: "   " }, liveCtx)).toMatchObject({ ok: false, status: 400 });
      expect(
        svc.createManualItem({ title: "Bad secret", linkPath: path.join(scratchDir, ".env") }, liveCtx)
      ).toMatchObject({ ok: false, status: 403 });

      const created = svc.createManualItem(
        { title: "Review garden room renders", priority: "high", kind: "task" },
        liveCtx
      );
      expect(created.ok).toBe(true);
      const persistFile = path.join(stateDir, "review-queue.json");
      expect(fs.statSync(persistFile).mode & 0o777).toBe(0o600);

      // Mark AEO artifact done -> persists across service restart
      const aeoItem = q1.items.find((i) => i.title === "AEO TLA Lab Dashboard")!;
      const doneRes = svc.patchItem(aeoItem.id, { status: "done" }, liveCtx);
      expect(doneRes.ok).toBe(true);

      const svcReloaded = createReviewQueueService({
        stateDir,
        scratchDir,
        autoScanScratchArtifacts: true,
        weeklyReportsDir: weeklyDir,
        homeDir: tmp,
        artifactScanCacheMs: 0,
        clock: () => nowMs,
      });
      const q2 = svcReloaded.getQueue(liveCtx);
      expect(q2.items.find((i) => i.id === aeoItem.id)?.status).toBe("done");
      if (created.ok) {
        expect(q2.items.some((i) => i.id === created.item.id)).toBe(true);
      }

      // Bump AEO index.html mtime by +120s (> 60s threshold) -> auto-reopens to open!
      nowMs += 120_000;
      fs.utimesSync(aeoIndex, new Date(nowMs), new Date(nowMs));
      const q3 = svcReloaded.getQueue(liveCtx);
      expect(q3.items.find((i) => i.id === aeoItem.id)?.status).toBe("open");

      // Dismiss auto item -> omitted by default, present with includeDismissed
      const delAuto = svcReloaded.deleteItem(aeoItem.id, liveCtx);
      expect(delAuto.ok).toBe(true);
      expect(svcReloaded.getQueue(liveCtx).items.some((i) => i.id === aeoItem.id)).toBe(false);
      expect(
        svcReloaded.getQueue(liveCtx, { includeDismissed: true }).items.find((i) => i.id === aeoItem.id)?.status
      ).toBe("dismissed");

      // Corrupt review-queue.json never crashes service creation and still discovers artifacts
      fs.writeFileSync(persistFile, "{not valid json", { mode: 0o600 });
      const svcCorrupt = createReviewQueueService({
        stateDir,
        scratchDir,
        autoScanScratchArtifacts: true,
        weeklyReportsDir: weeklyDir,
        homeDir: tmp,
        artifactScanCacheMs: 0,
        clock: () => nowMs,
      });
      const corruptQ = svcCorrupt.getQueue(liveCtx);
      expect(corruptQ.items.some((i) => i.title === "AEO TLA Lab Dashboard")).toBe(true);
      expect(corruptQ.items.some((i) => i.source === "manual")).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("ReviewQueue HTTP routes and remotePrivacy redaction", () => {
  it("supports local CRUD, validates snapshot schema, redacts local items when remote is locked (403 on mutations), and allows full access when unlocked", async () => {
    const tmp = makeTempDir("desk-v2-rq-http-");
    const stateDir = path.join(tmp, "state");
    const scratchDir = path.join(tmp, "scratch");
    fs.mkdirSync(path.join(scratchDir, "system-code-mode-2026-11-30"), { recursive: true });
    const dashPath = path.join(scratchDir, "system-code-mode-2026-11-30", "index.html");
    fs.writeFileSync(dashPath, "<html><head><title>System Code Mode Review</title></head></html>");

    const rq = createReviewQueueService({
      stateDir,
      scratchDir,
      autoScanScratchArtifacts: true,
      weeklyReportsDir: path.join(tmp, "none"),
      homeDir: tmp,
      artifactScanCacheMs: 0,
    });
    const localSrv = await startTestServer(tmp, "local", rq);
    const remoteSrv = await startTestServer(tmp, "remote", rq);

    try {
      // 1) Local GET /api/snapshot contains valid reviewQueue and matches DeskSnapshot schema
      const snapRes = await fetch(`${localSrv.baseUrl}/api/snapshot`);
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as DeskSnapshot;
      expect(Schema.decodeUnknownEither(DeskSnapshot)(snap)._tag).toBe("Right");
      const dashItem = snap.reviewQueue?.items.find((i) => i.title === "System Code Mode Review");
      expect(dashItem).toBeDefined();
      expect(dashItem?.local).toBe(true);

      // 2) Local POST -> PATCH -> DELETE lifecycle
      const postRes = await fetch(`${localSrv.baseUrl}/api/review-queue`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
        body: JSON.stringify({ title: "Check Stripe webhook", priority: "high", kind: "task" }),
      });
      expect(postRes.status).toBe(201);
      const postJson = (await postRes.json()) as { ok: boolean; item: { id: string; local: boolean } };
      expect(postJson.ok).toBe(true);
      expect(postJson.item.local).toBe(false);

      const patchRes = await fetch(`${localSrv.baseUrl}/api/review-queue/${postJson.item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Origin: localSrv.baseUrl },
        body: JSON.stringify({ status: "done" }),
      });
      expect(patchRes.status).toBe(200);

      // 3) Remote locked vs unlocked enforcement
      const rawDeviceKey = "rq-native-bearer-key-1234567890abcdef";
      const rawUnlockSecret = "rq-faceid-secret-1234567890abcdef";
      remoteSrv.store.upsertDevice(
        "dev-rq-1",
        "My iPhone",
        rawDeviceKey,
        Date.now() + 86_400_000,
        rawUnlockSecret
      );
      const tailHeaders = {
        Host: "desk.example.ts.net",
        "Tailscale-User-Login": "alice@example.com",
        Authorization: `Bearer ${rawDeviceKey}`,
      };

      // Locked GET /api/review-queue hides local:true scratch dashboard but shows non-local manual task
      const lockedGet = await fetch(`${remoteSrv.baseUrl}/api/review-queue`, { headers: tailHeaders });
      expect(lockedGet.status).toBe(200);
      const lockedQueue = (await lockedGet.json()) as ReviewQueueSummary;
      expect(lockedQueue.items.some((i) => i.id === dashItem!.id)).toBe(false);
      expect(lockedQueue.items.some((i) => i.id === postJson.item.id)).toBe(true);

      // redactSnapshotForRemote also strips local:true items when locked
      const redactedSnap = redactSnapshotForRemote(snap, { allowLocalSpaces: false });
      expect(redactedSnap.reviewQueue?.items.some((i) => i.id === dashItem!.id)).toBe(false);

      // Locked POST with linkPath -> 403 locked: true
      const lockedPostLocal = await fetch(`${remoteSrv.baseUrl}/api/review-queue`, {
        method: "POST",
        headers: { ...tailHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Open local dash", linkPath: dashPath }),
      });
      expect(lockedPostLocal.status).toBe(403);
      expect(((await lockedPostLocal.json()) as { locked?: boolean }).locked).toBe(true);

      // Locked PATCH / DELETE on local:true item -> 403 locked: true
      const lockedPatchLocal = await fetch(`${remoteSrv.baseUrl}/api/review-queue/${dashItem!.id}`, {
        method: "PATCH",
        headers: { ...tailHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ status: "done" }),
      });
      expect(lockedPatchLocal.status).toBe(403);

      const lockedDelLocal = await fetch(`${remoteSrv.baseUrl}/api/review-queue/${dashItem!.id}`, {
        method: "DELETE",
        headers: tailHeaders,
      });
      expect(lockedDelLocal.status).toBe(403);

      // Unlock via Face ID secret -> full access works!
      const unlockRes = await fetch(`${remoteSrv.baseUrl}/api/local-unlock`, {
        method: "POST",
        headers: { ...tailHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ localUnlockSecret: rawUnlockSecret }),
      });
      expect(unlockRes.status).toBe(200);
      const { localUnlockToken } = (await unlockRes.json()) as { localUnlockToken: string };
      const unlockedHeaders = { ...tailHeaders, "X-Desk-Local-Unlock": localUnlockToken };

      const unlockedGet = await fetch(`${remoteSrv.baseUrl}/api/review-queue`, { headers: unlockedHeaders });
      expect(unlockedGet.status).toBe(200);
      expect(unlockedGet.headers.get("cache-control")).toBe("private, no-store");
      const unlockedQueue = (await unlockedGet.json()) as ReviewQueueSummary;
      expect(unlockedQueue.items.some((i) => i.id === dashItem!.id)).toBe(true);

      const unlockedPatch = await fetch(`${remoteSrv.baseUrl}/api/review-queue/${dashItem!.id}`, {
        method: "PATCH",
        headers: { ...unlockedHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ status: "done" }),
      });
      expect(unlockedPatch.status).toBe(200);

      // Delete manual task cleans it up
      const delManual = await fetch(`${localSrv.baseUrl}/api/review-queue/${postJson.item.id}`, {
        method: "DELETE",
        headers: { Origin: localSrv.baseUrl },
      });
      expect(delManual.status).toBe(200);
    } finally {
      await localSrv.close();
      await remoteSrv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
