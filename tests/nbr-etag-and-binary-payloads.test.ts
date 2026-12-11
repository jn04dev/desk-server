import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import type { LinearIssue, LinearProject, LinearRoadmapSnapshot } from "@desk-v2/schema";
import {
  BINARY_PAYLOADS_CAPABILITY,
  buildDemoFixture,
  buildDemoLinearRoadmapFixture,
  computeEntityTag,
  createDeskServer,
  createSpeakerGateController,
  createSqliteEventStore,
  ifNoneMatchMatches,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeLinearRoadmapAdapter,
  makeLinearWriteAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  wantsBinaryArtifactPayload,
  type DeskServerHandle,
  type SpeakerEmbeddingProvider,
} from "@desk-v2/server";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

async function listenPort0(): Promise<number> {
  const pre = http.createServer();
  const port = await new Promise<number>((resolve, reject) => {
    pre.once("error", reject);
    pre.listen(0, "127.0.0.1", () => {
      const addr = pre.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
  await new Promise<void>((r) => pre.close(() => r()));
  return port;
}

function makeVoicedPcm16(durationSec: number, freqHz = 220, amplitude = 5000, rate = 16000): Uint8Array {
  const samples = Math.round(durationSec * rate);
  const buf = new Uint8Array(samples * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < samples; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * freqHz * i) / rate) * amplitude);
    view.setInt16(i * 2, s, true);
  }
  return buf;
}

function makeFakeSpeakerProvider(onCompute?: () => void): SpeakerEmbeddingProvider {
  return {
    isReady: () => true,
    getDiagnostic: () => null,
    ensureReady: async () => true,
    computeEmbedding: async () => {
      onCompute?.();
      return new Float32Array([0.6, 0.8, 0, 0]);
    },
    close: async () => {},
  };
}

function makeLargeRoadmapFixture(projectCount = 20, issuesPerProject = 40): LinearRoadmapSnapshot {
  const base = buildDemoLinearRoadmapFixture(1_796_000_000_000);
  const projects: LinearProject[] = [...base.projects];
  for (let p = 0; p < projectCount; p++) {
    const issues: LinearIssue[] = [];
    for (let i = 0; i < issuesPerProject; i++) {
      const idx = p * issuesPerProject + i + 100;
      issues.push({
        id: `iss-bulk-${idx}`,
        identifier: `DESK-${idx}`,
        title: `Roadmap item ${idx}: optimize cache validation and streaming transport`,
        url: `https://linear.app/example/issue/DESK-${idx}`,
        teamKey: "DESK",
        stateName: i % 3 === 0 ? "In Progress" : "Todo",
        stateType: i % 3 === 0 ? "started" : "unstarted",
        priority: (i % 4) + 1,
        priorityLabel: "High",
        assigneeId: "u-alice",
        assigneeName: "Alice Dev",
        isMine: true,
        milestoneId: null,
        parentId: null,
        createdAt: "2026-12-01T10:00:00.000Z",
        startedAt: null,
        completedAt: null,
        dueDate: "2026-12-20",
        cycleStartsAt: "2026-12-01",
        cycleEndsAt: "2026-12-14",
        blockedByIds: [],
        labels: ["Roadmap", "Performance"],
        description: `Detailed roadmap specification for task ${idx}. `.repeat(10),
      });
    }
    projects.push({
      id: `proj-bulk-${p}`,
      name: `Platform Stream ${p}`,
      description: `Bulk roadmap project ${p} for ETag/304 transfer verification.`,
      url: `https://linear.app/example/project/bulk-${p}`,
      state: "started",
      progress: 0.45,
      color: "#2563eb",
      startDate: "2026-11-01",
      targetDate: "2026-12-31",
      teamIds: ["t-desk"],
      teamKeys: ["DESK"],
      leadId: "u-alice",
      leadName: "Alice Dev",
      isMine: true,
      milestones: [],
      issues,
    });
  }
  return {
    ...base,
    totalProjectsFetched: projects.length,
    projects,
  };
}

interface RawHttpResult {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
  readonly wireHeaderEstimateBytes: number;
}

async function rawHttpRequest(
  port: number,
  method: "GET" | "POST",
  reqPath: string,
  headers: Record<string, string> = {},
  body?: Buffer | Uint8Array | string
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const payload =
      body === undefined
        ? undefined
        : typeof body === "string"
        ? Buffer.from(body, "utf8")
        : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(payload !== undefined ? { "Content-Length": String(payload.byteLength) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const rawHeaderBytes = res.rawHeaders.reduce((sum, h) => sum + Buffer.byteLength(h, "utf8") + 2, 32);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            wireHeaderEstimateBytes: rawHeaderBytes,
          });
        });
      }
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function bootFullTestServer(opts: {
  portKind: "local" | "remote";
  roadmapFixture?: LinearRoadmapSnapshot;
  onSpeakerCompute?: () => void;
  localLockMode?: "off" | "timeout_15m" | "background";
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `desk-nbr-pr7-${opts.portKind}-`));
  cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const baseFixture = buildDemoFixture();
  const samplePngBytes = Buffer.alloc(48 * 1024);
  samplePngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let i = 8; i < samplePngBytes.length; i++) {
    samplePngBytes[i] = (i * 31 + 17) & 0xff;
  }
  const sampleHtml = [
    "<!doctype html>",
    "<html><body>",
    '<h1>Quarterly Report "2026"</h1>',
    '<script>console.log("must never execute unsandboxed")</script>',
    `<p>${"Line with \"quotes\" and \\backslashes\\\n".repeat(40)}</p>`,
    "</body></html>",
  ].join("\n");
  const sampleMarkdown = `# Release Summary\n\n${'- Item "quoted" with `code` and \\path\\to\\file\n'.repeat(60)}`;

  const publicSpace = baseFixture.spaces.find((s) => !s.local && !s.panes.some((p) => p.local))!;

  const privateSpace = {
    ...publicSpace,
    spaceKey: "priv-tax",
    workspaceId: "w9P",
    number: 99,
    label: "PRIVATE TAX",
    isAthena: false,
    focused: false,
    local: true,
    primaryPaneId: "w9P:p1",
    panes: publicSpace.panes.map((p) => ({
      ...p,
      paneId: "w9P:p1",
      workspaceId: "w9P",
      local: true,
    })),
    artifacts: [
      {
        id: "art-nbr-priv",
        spaceKey: "priv-tax",
        kind: "markdown" as const,
        title: "Private Tax Notes.md",
        relativePath: "tax.md",
        sizeBytes: 64,
        updatedAt: 1_796_000_000_000,
        local: true,
      },
    ],
  };

  const enrichedSpaces = [
    ...baseFixture.spaces.map((s) => {
      if (s.spaceKey === publicSpace.spaceKey) {
        return {
          ...s,
          artifacts: [
            ...s.artifacts,
            {
              id: "art-nbr-img",
              spaceKey: s.spaceKey,
              kind: "image" as const,
              title: "Chart Preview (2026).png",
              relativePath: "chart.png",
              sizeBytes: samplePngBytes.byteLength,
              updatedAt: 1_796_000_000_000,
              local: false,
            },
            {
              id: "art-nbr-html",
              spaceKey: s.spaceKey,
              kind: "html" as const,
              title: "Audit Report.html",
              relativePath: "audit.html",
              sizeBytes: Buffer.byteLength(sampleHtml, "utf8"),
              updatedAt: 1_796_000_000_000,
              local: false,
            },
            {
              id: "art-nbr-md",
              spaceKey: s.spaceKey,
              kind: "markdown" as const,
              title: "Release Notes.md",
              relativePath: "notes.md",
              sizeBytes: Buffer.byteLength(sampleMarkdown, "utf8"),
              updatedAt: 1_796_000_000_000,
              local: false,
            },
          ],
        };
      }
      return s;
    }),
    privateSpace,
  ];

  const fixture = {
    ...baseFixture,
    spaces: enrichedSpaces,
    artifactContents: {
      ...baseFixture.artifactContents,
      "art-nbr-img": {
        ok: true,
        id: "art-nbr-img",
        kind: "image" as const,
        title: "Chart Preview (2026).png",
        local: false,
        dataUrl: `data:image/png;base64,${samplePngBytes.toString("base64")}`,
      },
      "art-nbr-html": {
        ok: true,
        id: "art-nbr-html",
        kind: "html" as const,
        title: "Audit Report.html",
        local: false,
        content: sampleHtml,
      },
      "art-nbr-md": {
        ok: true,
        id: "art-nbr-md",
        kind: "markdown" as const,
        title: "Release Notes.md",
        local: false,
        content: sampleMarkdown,
      },
      "art-nbr-priv": {
        ok: true,
        id: "art-nbr-priv",
        kind: "markdown" as const,
        title: "Private Tax Notes.md",
        local: true,
        content: "SECRET-TAX-FILING-DATA",
      },
    },
  };

  const store = createSqliteEventStore(":memory:");
  const chosenPort = await listenPort0();
  const cfg = await Effect.runPromise(
    loadConfig({
      port: chosenPort,
      stateDir: tmpDir,
      tailnet: {
        enabled: true,
        port: chosenPort,
        host: "desk.example.ts.net",
        https: true,
        logins: ["alice@example.com"],
        deviceDays: 30,
      },
      ...(opts.localLockMode ? { security: { localLockMode: opts.localLockMode } } : {}),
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
    fixtureDecisions: [],
  });
  const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });
  const speakerGate = createSpeakerGateController({
    stateDir: tmpDir,
    embeddingProvider: makeFakeSpeakerProvider(opts.onSpeakerCompute),
  });

  let roadmapNow = 1_796_000_000_000;
  const linearRoadmap = makeLinearRoadmapAdapter({
    fixture: opts.roadmapFixture ?? makeLargeRoadmapFixture(),
    now: () => {
      roadmapNow += 1000;
      return roadmapNow;
    },
  });
  const linearWrite = makeLinearWriteAdapter({
    fixtureMode: true,
    getSnapshot: () => linearRoadmap.getSnapshot(),
    patchIssue: (issueId, patch) => Boolean(linearRoadmap.patchIssue?.(issueId, patch)),
  });

  let srvRef: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    stateDir: tmpDir,
    getSnapshot: () => srvRef!.getSnapshot(),
    herdr,
    askJake,
    store,
    stderrLog: () => {},
    speakerGate,
  });
  const guard = makeSecurityGuard({ localPort: chosenPort, devOrigins: [], tailnet: cfg.tailnet });
  const srv = createDeskServer(
    { cfg, guard, store, herdr, askJake, rollover, voice, speakerGate, linearRoadmap, linearWrite },
    { portKind: opts.portKind, pollMs: 0 }
  );
  srvRef = srv;
  await srv.refreshSnapshot();
  await new Promise<void>((resolve, reject) => {
    srv.server.once("error", reject);
    srv.server.listen(chosenPort, "127.0.0.1", () => resolve());
  });
  cleanupHandles.push(async () => {
    await srv.close();
    await speakerGate.close();
    store.close();
  });

  return {
    port: chosenPort,
    base: `http://127.0.0.1:${chosenPort}`,
    store,
    samplePngBytes,
    sampleHtml,
    sampleMarkdown,
  };
}

describe("HTTP ETag weak matching and binary capability helpers", () => {
  it("implements RFC 9110 weak If-None-Match comparison cleanly", () => {
    const etag = computeEntityTag('{"hello":"world"}');
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);

    expect(ifNoneMatchMatches(etag, etag)).toBe(true);
    expect(ifNoneMatchMatches(`W/${etag}`, etag)).toBe(true);
    expect(ifNoneMatchMatches(etag, `W/${etag}`)).toBe(true);
    expect(ifNoneMatchMatches(`"other", W/${etag}, "third"`, etag)).toBe(true);
    expect(ifNoneMatchMatches("*", etag)).toBe(true);

    expect(ifNoneMatchMatches("", etag)).toBe(false);
    expect(ifNoneMatchMatches(undefined, etag)).toBe(false);
    expect(ifNoneMatchMatches('"00000000000000000000000000000000"', etag)).toBe(false);
    // RFC 9110 §8.8.3: weak prefix is case-sensitive W/, and tags must be quoted
    expect(ifNoneMatchMatches(`w/${etag}`, etag)).toBe(false);
    expect(ifNoneMatchMatches(etag.slice(1, -1), etag)).toBe(false);
  });

  it("negotiates binary artifact payloads strictly via opt-in capability or explicit Accept", () => {
    expect(wantsBinaryArtifactPayload(undefined, undefined)).toBe(false);
    expect(wantsBinaryArtifactPayload("*/*", undefined)).toBe(false);
    expect(wantsBinaryArtifactPayload("application/json", undefined)).toBe(false);
    expect(wantsBinaryArtifactPayload("application/json, text/plain;q=0.5", undefined)).toBe(false);

    expect(wantsBinaryArtifactPayload("text/plain, application/octet-stream", undefined)).toBe(true);
    expect(wantsBinaryArtifactPayload("application/octet-stream", undefined)).toBe(true);
    expect(wantsBinaryArtifactPayload("text/plain", undefined)).toBe(true);
    expect(
      wantsBinaryArtifactPayload("application/octet-stream, text/plain, application/json;q=0.5", undefined)
    ).toBe(true);
    expect(wantsBinaryArtifactPayload("*/*", BINARY_PAYLOADS_CAPABILITY)).toBe(true);
    expect(wantsBinaryArtifactPayload("application/json", `other-v1, ${BINARY_PAYLOADS_CAPABILITY}`)).toBe(
      true
    );
  });
});

describe("PR 7A: Linear Roadmap ETag / 304 Not Modified", () => {
  it("returns ETag, serves 304 on strong & weak If-None-Match (>99% reduction), and invalidates on stage/refresh", async () => {
    const { port, base } = await bootFullTestServer({ portKind: "local" });

    // 1. Initial GET returns 200 OK with ETag and Cache-Control: no-store
    const first = await rawHttpRequest(port, "GET", "/api/linear/roadmap");
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    const etag1 = String(first.headers["etag"] ?? "");
    expect(etag1).toMatch(/^"[0-9a-f]{32}"$/);
    const fullBodyBytes = first.body.byteLength;
    expect(fullBodyBytes).toBeGreaterThan(200_000);

    // 2. Repeat GET with matching strong ETag -> 304 Not Modified with 0-byte body (>99% reduction)
    const hitStrong = await rawHttpRequest(port, "GET", "/api/linear/roadmap", {
      "If-None-Match": etag1,
    });
    expect(hitStrong.status).toBe(304);
    expect(hitStrong.headers["etag"]).toBe(etag1);
    expect(hitStrong.headers["cache-control"]).toBe("no-store");
    expect(hitStrong.body.byteLength).toBe(0);
    const savedFraction = 1 - hitStrong.wireHeaderEstimateBytes / (fullBodyBytes + first.wireHeaderEstimateBytes);
    expect(savedFraction).toBeGreaterThan(0.99);

    // 3. Repeat GET with weak ETag W/"..." (as emitted after HTTP gzip middleware) -> 304 Not Modified
    const hitWeak = await rawHttpRequest(port, "GET", "/api/linear/roadmap", {
      "If-None-Match": `W/${etag1}`,
    });
    expect(hitWeak.status).toBe(304);
    expect(hitWeak.body.byteLength).toBe(0);

    // 4. Comma-separated If-None-Match list -> 304 Not Modified
    const hitList = await rawHttpRequest(port, "GET", "/api/linear/roadmap", {
      "If-None-Match": `"00000000000000000000000000000000", W/${etag1}`,
    });
    expect(hitList.status).toBe(304);

    // 5. Mismatched ETag -> 200 OK with full payload
    const miss = await rawHttpRequest(port, "GET", "/api/linear/roadmap", {
      "If-None-Match": '"ffffffffffffffffffffffffffffffff"',
    });
    expect(miss.status).toBe(200);
    expect(miss.body.byteLength).toBe(fullBodyBytes);

    // 6. Stage mutation invalidates ETag so old If-None-Match returns 200 + new ETag (never stale 304!)
    const stageRes = await rawHttpRequest(
      port,
      "POST",
      "/api/linear/issues/iss-bulk-100/stage",
      {
        Origin: base,
        "Content-Type": "application/json",
      },
      JSON.stringify({ action: "overnight_goal" })
    );
    expect(stageRes.status).toBe(200);

    const afterStage = await rawHttpRequest(port, "GET", "/api/linear/roadmap", {
      "If-None-Match": etag1,
    });
    expect(afterStage.status).toBe(200);
    const etag2 = String(afterStage.headers["etag"] ?? "");
    expect(etag2).toMatch(/^"[0-9a-f]{32}"$/);
    expect(etag2).not.toBe(etag1);
    const parsedAfterStage = JSON.parse(afterStage.body.toString("utf8")) as LinearRoadmapSnapshot;
    const mutatedIssue = parsedAfterStage.projects
      .flatMap((p) => p.issues)
      .find((i) => i.id === "iss-bulk-100");
    expect(mutatedIssue?.labels).toContain("Overnight Goal");

    // 7. POST /api/linear/refresh returns fresh ETag and keeps Cache-Control: no-store
    const refreshRes = await rawHttpRequest(port, "POST", "/api/linear/refresh", {
      Origin: base,
    });
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.headers["cache-control"]).toBe("no-store");
    expect(refreshRes.headers["etag"]).toBe(etag2);
  });

  it("enforces remote Tailscale auth before evaluating If-None-Match", async () => {
    const { port, store } = await bootFullTestServer({ portKind: "remote" });

    // Unauthenticated wildcard If-None-Match MUST still return 403, never 304
    const unauth = await rawHttpRequest(port, "GET", "/api/linear/roadmap", {
      "Tailscale-User-Login": "alice@example.com",
      "If-None-Match": "*",
    });
    expect(unauth.status).toBe(403);

    const rawKey = "desk_nbr_roadmap_remote_token_1234567890";
    store.upsertDevice("dev-roadmap-1", "iPhone", rawKey, Date.now() + 86_400_000);
    const authHeaders = {
      "Tailscale-User-Login": "alice@example.com",
      Authorization: `Bearer ${rawKey}`,
    };

    const r1 = await rawHttpRequest(port, "GET", "/api/linear/roadmap", authHeaders);
    expect(r1.status).toBe(200);
    const etag = String(r1.headers["etag"] ?? "");
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);

    const r2 = await rawHttpRequest(port, "GET", "/api/linear/roadmap", {
      ...authHeaders,
      "If-None-Match": `W/${etag}`,
    });
    expect(r2.status).toBe(304);
    expect(r2.body.byteLength).toBe(0);
  });

  it("never serves stale 304 across local (8765) and remote (8766) listeners sharing one Linear adapter", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-nbr-pr7-dual-"));
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const fixture = buildDemoFixture();
    const store = createSqliteEventStore(":memory:");
    const localPort = await listenPort0();
    const remotePort = await listenPort0();
    const cfg = await Effect.runPromise(
      loadConfig({
        port: localPort,
        stateDir: tmpDir,
        tailnet: {
          enabled: true,
          port: remotePort,
          host: "desk.example.ts.net",
          https: true,
          logins: ["alice@example.com"],
          deviceDays: 30,
        },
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
      fixtureDecisions: [],
    });
    const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });
    const speakerGate = createSpeakerGateController({
      stateDir: tmpDir,
      embeddingProvider: makeFakeSpeakerProvider(),
    });
    let roadmapNow = 1_796_000_000_000;
    const sharedRoadmap = makeLinearRoadmapAdapter({
      fixture: makeLargeRoadmapFixture(2, 5),
      now: () => {
        roadmapNow += 1000;
        return roadmapNow;
      },
    });
    const sharedWrite = makeLinearWriteAdapter({
      fixtureMode: true,
      getSnapshot: () => sharedRoadmap.getSnapshot(),
      patchIssue: (issueId, patch) => Boolean(sharedRoadmap.patchIssue?.(issueId, patch)),
    });

    let localRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => localRef!.getSnapshot(),
      herdr,
      askJake,
      store,
      stderrLog: () => {},
      speakerGate,
    });
    const guard = makeSecurityGuard({ localPort, devOrigins: [], tailnet: cfg.tailnet });
    const sharedDeps = {
      cfg,
      guard,
      store,
      herdr,
      askJake,
      rollover,
      voice,
      speakerGate,
      linearRoadmap: sharedRoadmap,
      linearWrite: sharedWrite,
    };

    const localSrv = createDeskServer(sharedDeps, { portKind: "local", pollMs: 0 });
    localRef = localSrv;
    const remoteSrv = createDeskServer(sharedDeps, { portKind: "remote", pollMs: 0 });
    await localSrv.refreshSnapshot();
    remoteSrv.pushExternalSnapshot(localSrv.getSnapshot());

    await new Promise<void>((resolve, reject) => {
      localSrv.server.once("error", reject);
      localSrv.server.listen(localPort, "127.0.0.1", () => resolve());
    });
    await new Promise<void>((resolve, reject) => {
      remoteSrv.server.once("error", reject);
      remoteSrv.server.listen(remotePort, "127.0.0.1", () => resolve());
    });
    cleanupHandles.push(async () => {
      await remoteSrv.close();
      await localSrv.close();
      await speakerGate.close();
      store.close();
    });

    const rawKey = "desk_nbr_dual_listener_token_1234567890";
    store.upsertDevice("dev-dual-1", "iPhone", rawKey, Date.now() + 86_400_000);
    const remoteAuth = {
      "Tailscale-User-Login": "alice@example.com",
      Authorization: `Bearer ${rawKey}`,
    };

    // 1. Fetch initial ETag on local listener (A)
    const localGet1 = await rawHttpRequest(localPort, "GET", "/api/linear/roadmap");
    expect(localGet1.status).toBe(200);
    const localETag1 = String(localGet1.headers["etag"] ?? "");
    expect(localETag1).toMatch(/^"[0-9a-f]{32}"$/);

    const localHit304 = await rawHttpRequest(localPort, "GET", "/api/linear/roadmap", {
      "If-None-Match": localETag1,
    });
    expect(localHit304.status).toBe(304);

    // 2. Stage issue via remote listener (B) — simulates iPhone staging while Mac holds localETag1
    const remoteStage = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/linear/issues/iss-bulk-100/stage",
      {
        ...remoteAuth,
        "Content-Type": "application/json",
      },
      JSON.stringify({ action: "overnight_goal" })
    );
    expect(remoteStage.status).toBe(200);

    // 3. Local listener (A) with old ETag MUST return 200 OK + fresh ETag + updated stage (never stale 304!)
    const localGet2 = await rawHttpRequest(localPort, "GET", "/api/linear/roadmap", {
      "If-None-Match": localETag1,
    });
    expect(localGet2.status).toBe(200);
    const localETag2 = String(localGet2.headers["etag"] ?? "");
    expect(localETag2).toMatch(/^"[0-9a-f]{32}"$/);
    expect(localETag2).not.toBe(localETag1);
    const localSnap2 = JSON.parse(localGet2.body.toString("utf8")) as LinearRoadmapSnapshot;
    const stagedIssue = localSnap2.projects.flatMap((p) => p.issues).find((i) => i.id === "iss-bulk-100");
    expect(stagedIssue?.labels).toContain("Overnight Goal");

    // 4. Reverse direction: fetch ETag on remote listener (B), stage on local listener (A), verify B returns 200 + new ETag
    const remoteGet1 = await rawHttpRequest(remotePort, "GET", "/api/linear/roadmap", remoteAuth);
    expect(remoteGet1.status).toBe(200);
    const remoteETag1 = String(remoteGet1.headers["etag"] ?? "");

    const localStage = await rawHttpRequest(
      localPort,
      "POST",
      "/api/linear/issues/iss-bulk-100/stage",
      {
        Origin: `http://127.0.0.1:${localPort}`,
        "Content-Type": "application/json",
      },
      JSON.stringify({ action: "stretch_goal" })
    );
    expect(localStage.status).toBe(200);

    const remoteGet2 = await rawHttpRequest(remotePort, "GET", "/api/linear/roadmap", {
      ...remoteAuth,
      "If-None-Match": remoteETag1,
    });
    expect(remoteGet2.status).toBe(200);
    const remoteETag2 = String(remoteGet2.headers["etag"] ?? "");
    expect(remoteETag2).not.toBe(remoteETag1);
    const remoteSnap2 = JSON.parse(remoteGet2.body.toString("utf8")) as LinearRoadmapSnapshot;
    const reStaged = remoteSnap2.projects.flatMap((p) => p.issues).find((i) => i.id === "iss-bulk-100");
    expect(reStaged?.labels).toContain("Stretch Goal");
  });
});

describe("PR 7B: Binary Voice Enrollment PCM16 Upload", () => {
  it("accepts raw application/octet-stream PCM16 (~25% smaller uplink) while preserving legacy JSON and strict validation", async () => {
    const { port, base } = await bootFullTestServer({ portKind: "local" });
    const pcm16 = makeVoicedPcm16(3.0); // 96,000 raw bytes
    const legacyJsonPayload = JSON.stringify({
      condition: "iphone",
      sampleRate: 16000,
      pcm16Base64: Buffer.from(pcm16).toString("base64"),
    });
    const legacyBytes = Buffer.byteLength(legacyJsonPayload, "utf8");
    const binaryBytes = pcm16.byteLength;
    const uplinkReduction = 1 - binaryBytes / legacyBytes;
    // Raw PCM16 saves ~25.0% vs base64 JSON
    expect(uplinkReduction).toBeGreaterThan(0.245);

    // 1. Binary application/octet-stream enrollment succeeds
    const binRes = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        Origin: base,
        "Content-Type": "application/octet-stream",
        "X-Desk-Condition": "iphone",
        "X-Desk-Sample-Rate": "16000",
        "X-Desk-Capabilities": BINARY_PAYLOADS_CAPABILITY,
      },
      pcm16
    );
    expect(binRes.status).toBe(200);
    expect(binRes.headers["cache-control"]).toBe("no-store");
    const binJson = JSON.parse(binRes.body.toString("utf8")) as {
      ok: boolean;
      condition: string;
      clipCount: number;
      voicedSeconds: number;
    };
    expect(binJson.ok).toBe(true);
    expect(binJson.condition).toBe("iphone");
    expect(binJson.clipCount).toBe(1);
    expect(binJson.voicedSeconds).toBeGreaterThanOrEqual(2.5);

    // 2. application/octet-stream with default sampleRate (omitted header) and query ?condition=airpods succeeds
    const defaultRateRes = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll?condition=airpods",
      {
        Origin: base,
        "Content-Type": "application/octet-stream",
      },
      pcm16
    );
    expect(defaultRateRes.status).toBe(200);
    const defaultRateJson = JSON.parse(defaultRateRes.body.toString("utf8")) as { ok: boolean; condition: string };
    expect(defaultRateJson.ok).toBe(true);
    expect(defaultRateJson.condition).toBe("airpods");

    // 3. Legacy JSON pcm16Base64 (including older clients omitting Content-Type) remains 100% compatible
    const jsonRes = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        Origin: base,
        "Content-Type": "application/json",
      },
      legacyJsonPayload
    );
    expect(jsonRes.status).toBe(200);
    const jsonParsed = JSON.parse(jsonRes.body.toString("utf8")) as { ok: boolean; clipCount: number };
    expect(jsonParsed.ok).toBe(true);
    expect(jsonParsed.clipCount).toBe(2);

    const omittedCtJsonRes = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        Origin: base,
      },
      legacyJsonPayload
    );
    expect(omittedCtJsonRes.status).toBe(200);

    // 4. Validation parity on binary path: oversized (413), wrong rate (400), non-numeric rate (400),
    // missing condition (400), silence (400), odd byte length (400), non-JSON fallback body (400)
    const tooBig = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        Origin: base,
        "Content-Type": "application/octet-stream",
        "X-Desk-Condition": "iphone",
        "X-Desk-Sample-Rate": "16000",
      },
      Buffer.alloc(960_002)
    );
    expect(tooBig.status).toBe(413);

    const badRate = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        Origin: base,
        "Content-Type": "application/octet-stream",
        "X-Desk-Condition": "iphone",
        "X-Desk-Sample-Rate": "48000",
      },
      pcm16
    );
    expect(badRate.status).toBe(400);

    const nanRate = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        Origin: base,
        "Content-Type": "application/octet-stream",
        "X-Desk-Condition": "iphone",
        "X-Desk-Sample-Rate": "not-a-rate",
      },
      pcm16
    );
    expect(nanRate.status).toBe(400);

    const noCondition = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        Origin: base,
        "Content-Type": "application/octet-stream",
        "X-Desk-Sample-Rate": "16000",
      },
      pcm16
    );
    expect(noCondition.status).toBe(400);

    const silentBin = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        Origin: base,
        "Content-Type": "application/octet-stream",
        "X-Desk-Condition": "iphone",
        "X-Desk-Sample-Rate": "16000",
      },
      Buffer.alloc(16000 * 2 * 3)
    );
    expect(silentBin.status).toBe(400);

    const oddBytes = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        Origin: base,
        "Content-Type": "application/octet-stream",
        "X-Desk-Condition": "iphone",
        "X-Desk-Sample-Rate": "16000",
      },
      Buffer.from([1, 2, 3])
    );
    expect(oddBytes.status).toBe(400);

    // Non-octet-stream Content-Type (including audio/L16) falls through to legacy JSON path (400 on non-JSON)
    const nonBinaryInvalidJson = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        Origin: base,
        "Content-Type": "text/plain",
      },
      "hello"
    );
    expect(nonBinaryInvalidJson.status).toBe(400);
  });

  it("enforces remote Tailscale auth and mid-extraction device revocation on binary enrollment", async () => {
    let revokeFn: (() => void) | null = null;
    const { port, store } = await bootFullTestServer({
      portKind: "remote",
      onSpeakerCompute: () => {
        revokeFn?.();
      },
    });
    const pcm16 = makeVoicedPcm16(2.5);

    // Unauthenticated binary POST -> 403
    const unauth = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        "Tailscale-User-Login": "alice@example.com",
        "Content-Type": "application/octet-stream",
        "X-Desk-Condition": "iphone",
        "X-Desk-Sample-Rate": "16000",
      },
      pcm16
    );
    expect(unauth.status).toBe(403);

    // Authenticated device revoked mid-extraction -> 403 (never commits voiceprint)
    const rawKey = "desk_nbr_bin_revoke_token_1234567890";
    store.upsertDevice("dev-bin-revoke", "iPhone", rawKey, Date.now() + 86_400_000);
    revokeFn = () => store.forgetDevice("dev-bin-revoke");

    const revoked = await rawHttpRequest(
      port,
      "POST",
      "/api/voice/enroll",
      {
        "Tailscale-User-Login": "alice@example.com",
        Authorization: `Bearer ${rawKey}`,
        "Content-Type": "application/octet-stream",
        "X-Desk-Condition": "iphone",
        "X-Desk-Sample-Rate": "16000",
      },
      pcm16
    );
    expect(revoked.status).toBe(403);
  });
});

describe("PR 7C: Artifact Content Negotiation, ETag/304 & Privacy Redaction", () => {
  it("negotiates raw binary image (~25% smaller) and raw text/plain markdown/html with distinct ETags and 304", async () => {
    const { port, samplePngBytes, sampleHtml, sampleMarkdown } = await bootFullTestServer({
      portKind: "local",
    });

    // 1. Legacy JSON image response (default Desk 1.4.3)
    const imgJsonRes = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-img/content", {
      Accept: "application/json",
    });
    expect(imgJsonRes.status).toBe(200);
    expect(imgJsonRes.headers["content-type"]).toContain("application/json");
    expect(imgJsonRes.headers["cache-control"]).toBe("private, no-cache");
    const imgJsonETag = String(imgJsonRes.headers["etag"] ?? "");
    expect(imgJsonETag).toMatch(/^"[0-9a-f]{32}"$/);
    const parsedImg = JSON.parse(imgJsonRes.body.toString("utf8")) as { ok: boolean; dataUrl: string };
    expect(parsedImg.ok).toBe(true);
    expect(parsedImg.dataUrl.startsWith("data:image/png;base64,")).toBe(true);

    // 2. Binary negotiated image via X-Desk-Capabilities: binary-payloads-v1 (~25% smaller than base64 JSON!)
    const imgBinRes = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-img/content", {
      Accept: "application/octet-stream, text/plain, image/*, application/json;q=0.5",
      "X-Desk-Capabilities": BINARY_PAYLOADS_CAPABILITY,
    });
    expect(imgBinRes.status).toBe(200);
    expect(imgBinRes.headers["content-type"]).toBe("image/png");
    expect(imgBinRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(imgBinRes.headers["x-desk-payload-format"]).toBe("binary");
    expect(imgBinRes.headers["x-desk-artifact-id"]).toBe("art-nbr-img");
    expect(imgBinRes.headers["x-desk-artifact-kind"]).toBe("image");
    expect(decodeURIComponent(String(imgBinRes.headers["x-desk-artifact-title"] ?? ""))).toBe(
      "Chart Preview (2026).png"
    );
    expect(imgBinRes.headers["x-desk-artifact-local"]).toBe("false");
    expect(imgBinRes.body.equals(samplePngBytes)).toBe(true);
    const imgReduction = 1 - imgBinRes.body.byteLength / imgJsonRes.body.byteLength;
    expect(imgReduction).toBeGreaterThan(0.245);

    const imgBinETag = String(imgBinRes.headers["etag"] ?? "");
    expect(imgBinETag).toMatch(/^"[0-9a-f]{32}"$/);
    // Distinct representations MUST have distinct ETags (RFC 9110 §8.8.3.3)
    expect(imgBinETag).not.toBe(imgJsonETag);

    // Sending JSON ETag on binary request must NOT falsely return 304
    const crossRep = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-img/content", {
      "X-Desk-Capabilities": BINARY_PAYLOADS_CAPABILITY,
      "If-None-Match": imgJsonETag,
    });
    expect(crossRep.status).toBe(200);

    // Sending matching weak ETag on binary request returns 304 Not Modified
    const imgBin304 = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-img/content", {
      "X-Desk-Capabilities": BINARY_PAYLOADS_CAPABILITY,
      "If-None-Match": `W/${imgBinETag}`,
    });
    expect(imgBin304.status).toBe(304);
    expect(imgBin304.body.byteLength).toBe(0);

    // 3. Raw HTML artifact via Accept: text/plain, application/octet-stream MUST serve text/plain + nosniff (never unsandboxed text/html)
    const htmlJsonRes = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-html");
    expect(htmlJsonRes.status).toBe(200);
    expect(htmlJsonRes.headers["content-type"]).toContain("application/json");

    const htmlRawRes = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-html", {
      Accept: "text/plain, application/octet-stream",
    });
    expect(htmlRawRes.status).toBe(200);
    expect(htmlRawRes.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(htmlRawRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(htmlRawRes.headers["x-desk-artifact-kind"]).toBe("html");
    expect(htmlRawRes.headers["x-desk-payload-format"]).toBe("raw");
    expect(htmlRawRes.body.toString("utf8")).toBe(sampleHtml);
    expect(htmlRawRes.body.byteLength).toBeLessThan(htmlJsonRes.body.byteLength);

    // 4. Raw Markdown artifact & 304
    const mdRawRes = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-md/content", {
      "X-Desk-Capabilities": BINARY_PAYLOADS_CAPABILITY,
    });
    expect(mdRawRes.status).toBe(200);
    expect(mdRawRes.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(mdRawRes.body.toString("utf8")).toBe(sampleMarkdown);
    const mdETag = String(mdRawRes.headers["etag"] ?? "");

    const md304 = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-md/content", {
      "X-Desk-Capabilities": BINARY_PAYLOADS_CAPABILITY,
      "If-None-Match": mdETag,
    });
    expect(md304.status).toBe(304);
    expect(md304.body.byteLength).toBe(0);
  });

  it("preserves remote local:true privacy redaction (403, zero ETag oracle) and no-store when unlocked", async () => {
    const { port, store } = await bootFullTestServer({
      portKind: "remote",
      localLockMode: "background",
    });

    const rawKey = "desk_nbr_art_remote_token_1234567890";
    const unlockSecret = "desk_nbr_unlock_secret_1234567890";
    store.upsertDevice("dev-art-1", "iPhone", rawKey, Date.now() + 86_400_000, unlockSecret);
    const authHeaders = {
      "Tailscale-User-Login": "alice@example.com",
      Authorization: `Bearer ${rawKey}`,
    };

    // 1. Locked private local artifact MUST return 403 JSON even with binary-payloads-v1 + If-None-Match: *
    const lockedPriv = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-priv/content", {
      ...authHeaders,
      Accept: "text/plain, application/octet-stream",
      "X-Desk-Capabilities": BINARY_PAYLOADS_CAPABILITY,
      "If-None-Match": "*",
    });
    expect(lockedPriv.status).toBe(403);
    expect(lockedPriv.headers["cache-control"]).toBe("no-store");
    expect(lockedPriv.headers["etag"]).toBeUndefined();
    expect(lockedPriv.body.toString("utf8")).not.toContain("SECRET-TAX-FILING-DATA");

    // 2. Public artifact on remote supports binary + ETag + 304 cleanly
    const pubBin = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-img/content", {
      ...authHeaders,
      "X-Desk-Capabilities": BINARY_PAYLOADS_CAPABILITY,
    });
    expect(pubBin.status).toBe(200);
    expect(pubBin.headers["content-type"]).toBe("image/png");
    const pubETag = String(pubBin.headers["etag"] ?? "");
    expect(pubETag).toMatch(/^"[0-9a-f]{32}"$/);

    const pub304 = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-img/content", {
      ...authHeaders,
      "X-Desk-Capabilities": BINARY_PAYLOADS_CAPABILITY,
      "If-None-Match": `W/${pubETag}`,
    });
    expect(pub304.status).toBe(304);

    // 3. Unlocked private local artifact returns 200 with Cache-Control: no-store and NO ETag (never cached)
    const unlockRes = await rawHttpRequest(
      port,
      "POST",
      "/api/local-unlock",
      {
        ...authHeaders,
        "Content-Type": "application/json",
      },
      JSON.stringify({ localUnlockSecret: unlockSecret })
    );
    expect(unlockRes.status).toBe(200);
    const unlockToken = (JSON.parse(unlockRes.body.toString("utf8")) as { localUnlockToken: string }).localUnlockToken;
    expect(typeof unlockToken).toBe("string");

    const unlockedPriv = await rawHttpRequest(port, "GET", "/api/artifacts/art-nbr-priv/content", {
      ...authHeaders,
      "X-Desk-Local-Unlock": unlockToken,
      "X-Desk-Capabilities": BINARY_PAYLOADS_CAPABILITY,
      "If-None-Match": "*",
    });
    expect(unlockedPriv.status).toBe(200);
    expect(unlockedPriv.headers["cache-control"]).toBe("no-store");
    expect(unlockedPriv.headers["etag"]).toBeUndefined();
    expect(unlockedPriv.body.toString("utf8")).toBe("SECRET-TAX-FILING-DATA");

    // 4. Unlocked unknown/missing artifact (fail-closed artIsLocal=true) returns 404 with Cache-Control: no-store
    const missingPriv = await rawHttpRequest(port, "GET", "/api/artifacts/art-does-not-exist/content", {
      ...authHeaders,
      "X-Desk-Local-Unlock": unlockToken,
    });
    expect(missingPriv.status).toBe(404);
    expect(missingPriv.headers["cache-control"]).toBe("no-store");
  });
});
