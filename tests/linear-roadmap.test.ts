import http from "node:http";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  LinearRoadmapSnapshot,
  type LinearRoadmapSnapshot as LinearRoadmapSnapshotType,
} from "@desk-v2/schema";
import {
  buildDemoFixture,
  buildDemoLinearRoadmapFixture,
  createDeskServer,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeLinearRoadmapAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  PROJECTS_PAGE_QUERY,
  PROJECT_ISSUES_PAGE_QUERY,
  sanitizeLinearRoadmapForRemote,
  scrubLinearError,
  VIEWER_AND_TEAMS_QUERY,
  type LinearGraphqlFetch,
} from "@desk-v2/server";

function jsonResponse(body: unknown, status = 200) {
  const bytes = Buffer.from(JSON.stringify(body), "utf8");
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function makeGraphqlRouter(handlers: {
  viewerPages?: Array<Record<string, unknown>>;
  projectPages?: Array<Record<string, unknown>>;
  issuesByProject?: Record<string, Array<Record<string, unknown>>>;
  onCall?: (query: string, variables: Record<string, unknown>, authHeader: string) => void;
}): LinearGraphqlFetch {
  let viewerIdx = 0;
  let projIdx = 0;
  const issueIdx = new Map<string, number>();

  return async (_url, init) => {
    const parsed = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> };
    handlers.onCall?.(parsed.query, parsed.variables ?? {}, init.headers.Authorization ?? "");

    if (parsed.query.includes("DeskLinearViewerAndTeams")) {
      const page = handlers.viewerPages?.[viewerIdx++] ?? {
        viewer: { id: "u-alice", name: "Alice Dev", email: "alice@example.com" },
        teams: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      };
      return jsonResponse({ data: page });
    }
    if (parsed.query.includes("DeskLinearProjectsPage")) {
      const page = handlers.projectPages?.[projIdx++] ?? {
        projects: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      };
      return jsonResponse({ data: page });
    }
    if (parsed.query.includes("DeskLinearProjectIssuesPage")) {
      const pid = String(parsed.variables?.projectId ?? "");
      const idx = issueIdx.get(pid) ?? 0;
      issueIdx.set(pid, idx + 1);
      const page = handlers.issuesByProject?.[pid]?.[idx] ?? {
        project: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
      };
      return jsonResponse({ data: page });
    }
    return jsonResponse({ errors: [{ message: "Unexpected query" }] }, 400);
  };
}

async function httpRequest(
  port: number,
  method: "GET" | "POST",
  reqPath: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            // keep text
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

describe("Linear Roadmap adapter, parser, scrubbing, and HTTP routes", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it("uses strictly read-only GraphQL queries with zero mutations", () => {
    for (const q of [VIEWER_AND_TEAMS_QUERY, PROJECTS_PAGE_QUERY, PROJECT_ISSUES_PAGE_QUERY]) {
      expect(q.trim()).toMatch(/^query\b/);
      expect(q).not.toMatch(/\bmutation\b/i);
    }
  });

  it("parses paginated Linear GraphQL responses, classifies isMine, sorts milestones, and extracts blockedByIds", async () => {
    const seenAuthHeaders: string[] = [];
    const fetcher = makeGraphqlRouter({
      onCall: (_q, _v, auth) => seenAuthHeaders.push(auth),
      viewerPages: [
        {
          viewer: { id: "u-alice", name: "Alice Dev", email: "alice@example.com" },
          teams: {
            nodes: [
              { id: "t-eng", key: "ENG", name: "Engineering" },
              { id: "t-desk", key: "DESK", name: "Personal" },
            ],
            pageInfo: { hasNextPage: true, endCursor: "team-p2" },
          },
        },
        {
          viewer: { id: "u-alice", name: "Alice Dev" },
          teams: {
            nodes: [{ id: "t-ops", key: "OPS", name: "Operations" }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      ],
      projectPages: [
        {
          projects: {
            nodes: [
              {
                id: "p-desk",
                name: "Personal Cockpit",
                description: "Desk v2 work",
                url: "https://linear.app/example/project/personal-cockpit",
                state: "started",
                progress: 0.5,
                color: "#b45309",
                startDate: "2026-11-20",
                targetDate: "2026-12-20",
                lead: { id: "u-other", name: "Carol" },
                teams: { nodes: [{ id: "t-desk", key: "DESK" }] },
                projectMilestones: {
                  nodes: [
                    { id: "m-2", name: "Phase 2", description: null, targetDate: "2026-12-20", sortOrder: 2 },
                    { id: "m-1", name: "Phase 1", description: "API", targetDate: "2026-12-05", sortOrder: 1 },
                  ],
                },
              },
            ],
            pageInfo: { hasNextPage: true, endCursor: "proj-p2" },
          },
        },
        {
          projects: {
            nodes: [
              {
                id: "p-ops-assigned",
                name: "Ops Assigned Only",
                description: null,
                url: "https://linear.app/example/project/ops-assigned",
                state: "planned",
                progress: 0.1,
                color: null,
                startDate: null,
                targetDate: null,
                lead: { id: "u-bob", name: "Bob" },
                teams: { nodes: [{ id: "t-ops", key: "OPS" }] },
                projectMilestones: { nodes: [] },
              },
              {
                id: "p-eng-other",
                name: "Eng Unrelated",
                description: null,
                url: "https://linear.app/example/project/eng-other",
                state: "started",
                progress: 0.3,
                color: "#15803d",
                startDate: "2026-11-01",
                targetDate: "2026-12-30",
                lead: { id: "u-carol", name: "Carol" },
                teams: { nodes: [{ id: "t-eng", key: "ENG" }] },
                projectMilestones: { nodes: [] },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      ],
      issuesByProject: {
        "p-desk": [
          {
            project: {
              issues: {
                nodes: [
                  {
                    id: "i-1",
                    identifier: "DESK-1",
                    title: "Ship API",
                    url: "https://linear.app/example/issue/DESK-1",
                    team: { key: "DESK" },
                    state: { name: "Done", type: "completed" },
                    priority: 2,
                    priorityLabel: "High",
                    assignee: { id: "u-other", name: "Carol" },
                    projectMilestone: { id: "m-1" },
                    parent: null,
                    createdAt: "2026-11-20T00:00:00.000Z",
                    startedAt: "2026-11-21T00:00:00.000Z",
                    completedAt: "2026-11-28T00:00:00.000Z",
                    dueDate: "2026-12-05",
                    cycle: null,
                    inverseRelations: { nodes: [] },
                  },
                ],
                pageInfo: { hasNextPage: true, endCursor: "iss-p2" },
              },
            },
          },
          {
            project: {
              issues: {
                nodes: [
                  {
                    id: "i-2",
                    identifier: "DESK-2",
                    title: "Ship Web Gantt",
                    url: "https://linear.app/example/issue/DESK-2",
                    team: { key: "DESK" },
                    state: { name: "In Progress", type: "started" },
                    priority: 1,
                    priorityLabel: "Urgent",
                    assignee: { id: "u-alice", name: "Alice Dev" },
                    projectMilestone: { id: "m-2" },
                    parent: { id: "i-1" },
                    createdAt: "2026-11-25T00:00:00.000Z",
                    startedAt: "2026-11-29T00:00:00.000Z",
                    completedAt: null,
                    dueDate: "2026-12-18",
                    cycle: { startsAt: "2026-11-25T00:00:00.000Z", endsAt: "2026-12-19T00:00:00.000Z" },
                    inverseRelations: {
                      nodes: [
                        { type: "blocks", issue: { id: "i-1" } },
                        { type: "related", issue: { id: "i-99" } },
                      ],
                    },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        ],
        "p-ops-assigned": [
          {
            project: {
              issues: {
                nodes: [
                  {
                    id: "i-ops-1",
                    identifier: "OPS-1",
                    title: "Alice approves budget",
                    url: "https://linear.app/example/issue/OPS-1",
                    team: { key: "OPS" },
                    state: { name: "Todo", type: "unstarted" },
                    priority: 2,
                    priorityLabel: "High",
                    assignee: { id: "u-alice", name: "Alice Dev" },
                    projectMilestone: null,
                    parent: null,
                    createdAt: "2026-11-26T00:00:00.000Z",
                    startedAt: null,
                    completedAt: null,
                    dueDate: "2026-12-10",
                    cycle: null,
                    inverseRelations: { nodes: [] },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        ],
        "p-eng-other": [
          {
            project: {
              issues: {
                nodes: [
                  {
                    id: "i-eng-1",
                    identifier: "ENG-1",
                    title: "Refactor worker",
                    url: "https://linear.app/example/issue/ENG-1",
                    team: { key: "ENG" },
                    state: { name: "In Progress", type: "started" },
                    priority: 3,
                    priorityLabel: "Medium",
                    assignee: { id: "u-carol", name: "Carol" },
                    projectMilestone: null,
                    parent: null,
                    createdAt: "2026-11-10T00:00:00.000Z",
                    startedAt: "2026-11-12T00:00:00.000Z",
                    completedAt: null,
                    dueDate: "2026-12-15",
                    cycle: null,
                    inverseRelations: { nodes: [] },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        ],
      },
    });

    const adapter = makeLinearRoadmapAdapter({
      readApiKey: async () => "lin_api_test_key_never_leaked",
      fetcher,
      now: () => 1_796_000_000_000,
    });

    const snap = await adapter.refreshNow();

    // Must validate against frozen @desk-v2/schema contract
    const decoded = Schema.decodeUnknownSync(LinearRoadmapSnapshot)(snap);
    expect(decoded.version).toBe(1);
    expect(decoded.available).toBe(true);
    expect(decoded.updatedAt).toBe(1_796_000_000_000);
    expect(decoded.error).toBeNull();
    expect(decoded.viewer).toEqual({ id: "u-alice", name: "Alice Dev" });
    expect((decoded.viewer as Record<string, unknown>).email).toBeUndefined();
    expect(decoded.defaultTeamKey).toBe("DESK");

    // Personal team sorted first
    expect(decoded.teams.map((t) => `${t.key}:${t.isPersonal}`)).toEqual([
      "DESK:true",
      "ENG:false",
      "OPS:false",
    ]);

    const pDesk = decoded.projects.find((p) => p.id === "p-desk")!;
    const pOps = decoded.projects.find((p) => p.id === "p-ops-assigned")!;
    const pEng = decoded.projects.find((p) => p.id === "p-eng-other")!;

    expect(pDesk.isMine).toBe(true);
    expect(pDesk.milestones.map((m) => m.id)).toEqual(["m-1", "m-2"]);
    expect(pDesk.issues.map((i) => i.identifier)).toEqual(["DESK-1", "DESK-2"]);
    expect(pDesk.issues[0]!.isMine).toBe(true); // Personal team
    expect(pDesk.issues[1]!.blockedByIds).toEqual(["i-1"]);

    expect(pOps.isMine).toBe(true); // assigned child issue
    expect(pOps.issues[0]!.isMine).toBe(true);

    expect(pEng.isMine).toBe(false);
    expect(pEng.issues[0]!.isMine).toBe(false);

    // Key was passed directly in Authorization header and never leaked into snapshot
    expect(seenAuthHeaders.every((h) => h === "lin_api_test_key_never_leaked")).toBe(true);
    expect(JSON.stringify(decoded)).not.toContain("lin_api_");
    expect(JSON.stringify(decoded)).not.toContain("alice@example.com");
  });

  it("scrubs secrets and emails from error strings and retains last good cached data on failure", async () => {
    expect(
      scrubLinearError(
        "Failed with lin_api_SuperSecret999999 and Bearer tok_abcd123456 for alice@example.com"
      )
    ).toBe("Failed with [redacted] and Bearer [redacted] for [redacted-email]");

    let shouldFail = false;
    const okFetcher = makeGraphqlRouter({
      viewerPages: [
        {
          viewer: { id: "u-alice", name: "Alice" },
          teams: {
            nodes: [{ id: "t-desk", key: "DESK", name: "Alice" }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      ],
      projectPages: [
        {
          projects: {
            nodes: [
              {
                id: "p-1",
                name: "Cached Project",
                description: null,
                url: "https://linear.app/example/project/cached",
                state: "started",
                progress: 0.4,
                color: null,
                startDate: "2026-12-01",
                targetDate: "2026-12-15",
                lead: { id: "u-alice", name: "Alice" },
                teams: { nodes: [{ id: "t-desk", key: "DESK" }] },
                projectMilestones: { nodes: [] },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      ],
    });

    const adapter = makeLinearRoadmapAdapter({
      minRefreshGapMs: 0,
      readApiKey: async () => {
        if (shouldFail) {
          throw new Error("Keychain locked while reading lin_api_LEAKED_TOKEN_9999");
        }
        return "lin_api_valid_key_123456";
      },
      fetcher: async (url, init) => {
        if (shouldFail) {
          throw new Error("Network failure with Bearer super_secret_bearer_token");
        }
        return okFetcher(url, init);
      },
      now: () => 1_796_000_000_123,
    });

    const first = await adapter.refreshNow();
    expect(first.available).toBe(true);
    expect(first.projects).toHaveLength(1);

    // Subsequent failure degrades gracefully while keeping cached projects
    shouldFail = true;
    const second = await adapter.refreshNow();
    expect(second.available).toBe(false);
    expect(second.updatedAt).toBe(1_796_000_000_123);
    expect(second.projects).toHaveLength(1);
    expect(second.projects[0]!.name).toBe("Cached Project");
    expect(second.error).toContain("Bearer [redacted]");
    expect(second.error).not.toContain("super_secret_bearer_token");
  });

  it("reloads Keychain key once and retries on HTTP 401", async () => {
    let keyReads = 0;
    const adapter = makeLinearRoadmapAdapter({
      minRefreshGapMs: 0,
      readApiKey: async () => {
        keyReads++;
        return keyReads === 1 ? "lin_api_stale_key_111111" : "lin_api_fresh_key_222222";
      },
      fetcher: async (_url, init) => {
        if (init.headers.Authorization === "lin_api_stale_key_111111") {
          return jsonResponse({ errors: [{ message: "Authentication required" }] }, 401);
        }
        const body = JSON.parse(init.body) as { query: string };
        if (body.query.includes("DeskLinearViewerAndTeams")) {
          return jsonResponse({
            data: {
              viewer: { id: "u-alice", name: "Alice" },
              teams: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          });
        }
        return jsonResponse({
          data: { projects: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
        });
      },
    });

    const snap = await adapter.refreshNow();
    expect(keyReads).toBe(2);
    expect(snap.available).toBe(true);
    expect(snap.error).toBeNull();
  });

  it("enforces remote Tailscale auth, Cache-Control: no-store, remote scrubbing, single-flight refresh, and zero /api/snapshot bloat", async () => {
    let upstreamRefreshCount = 0;
    const slowLinearAdapter = makeLinearRoadmapAdapter({
      readApiKey: async () => "lin_api_singleflight_key_123456",
      fetcher: async (_url, init) => {
        const body = JSON.parse(init.body) as { query: string };
        if (body.query.includes("DeskLinearViewerAndTeams")) {
          upstreamRefreshCount++;
          await new Promise((r) => setTimeout(r, 40));
          return jsonResponse({
            data: {
              viewer: { id: "u-alice", name: "Alice Dev" },
              teams: {
                nodes: [{ id: "t-desk", key: "DESK", name: "Personal" }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          });
        }
        return jsonResponse({
          data: { projects: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
        });
      },
    });

    const store = createSqliteEventStore(":memory:");
    const deviceKey = "desk_test_remote_device_key_0123456789abcdef";
    store.upsertDevice("dev-iphone-1", "iPhone", deviceKey, Date.now() + 3_600_000);

    const cfg = await Effect.runPromise(
      loadConfig({
        host: "127.0.0.1",
        port: 0,
        devOrigins: [],
        stateDir: "/tmp/desk-v2-linear-test",
        deskV1StateDir: "/tmp/desk-v1-linear-test",
        seatsDir: "/tmp/desk-seats-linear-test",
        scratchDir: "/tmp/desk-scratch-linear-test",
        userName: "Alice",
        tailnet: {
          enabled: true,
          host: "desk.example.ts.net",
          port: 0,
          https: true,
          logins: ["alice@example.com"],
        },
      })
    );
    const guard = makeSecurityGuard({
      localPort: 0,
      devOrigins: [],
      tailnet: cfg.tailnet,
    });
    const herdr = makeHerdrAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: "Alice",
      store,
      fixture: buildDemoFixture(),
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      store,
      herdr,
      getSpaces: () => [],
      fixtureDecisions: [],
    });
    const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      stateDir: cfg.stateDir,
      getSnapshot: () => remoteServer.getSnapshot(),
      herdr,
      askJake,
      store,
    });

    const remoteServer = createDeskServer(
      {
        cfg,
        guard,
        store,
        herdr,
        askJake,
        rollover,
        voice,
        linearRoadmap: slowLinearAdapter,
      },
      { portKind: "remote", pollMs: 0 }
    );
    await new Promise<void>((resolve) => remoteServer.server.listen(0, "127.0.0.1", resolve));
    const port = (remoteServer.server.address() as { port: number }).port;
    closers.push(async () => {
      await remoteServer.close();
      store.close();
    });

    const baseRemoteHeaders = {
      Host: "desk.example.ts.net",
      "Tailscale-User-Login": "alice@example.com",
    };

    // Unpaired remote requests MUST be refused (403)
    const unpairedGet = await httpRequest(port, "GET", "/api/linear/roadmap", baseRemoteHeaders);
    expect(unpairedGet.status).toBe(403);
    const unpairedPost = await httpRequest(port, "POST", "/api/linear/refresh", {
      ...baseRemoteHeaders,
      Origin: "https://desk.example.ts.net",
    });
    expect(unpairedPost.status).toBe(403);

    // Paired Bearer remote concurrent POST /api/linear/refresh MUST single-flight into 1 upstream fetch
    const authHeaders = {
      ...baseRemoteHeaders,
      Authorization: `Bearer ${deviceKey}`,
    };
    const [r1, r2, r3, r4] = await Promise.all([
      httpRequest(port, "POST", "/api/linear/refresh", authHeaders),
      httpRequest(port, "POST", "/api/linear/refresh", authHeaders),
      httpRequest(port, "POST", "/api/linear/refresh", authHeaders),
      httpRequest(port, "POST", "/api/linear/refresh", authHeaders),
    ]);
    expect([r1.status, r2.status, r3.status, r4.status]).toEqual([200, 200, 200, 200]);
    expect(upstreamRefreshCount).toBe(1);
    expect(r1.headers["cache-control"]).toBe("no-store");

    // Paired cookie GET /api/linear/roadmap succeeds with Cache-Control: private, no-cache and ETag
    const pairedGet = await httpRequest(port, "GET", "/api/linear/roadmap", {
      ...baseRemoteHeaders,
      Cookie: `desk_v2=${deviceKey}`,
    });
    expect(pairedGet.status).toBe(200);
    expect(pairedGet.headers["cache-control"]).toBe("private, no-cache");
    expect(pairedGet.headers["etag"]).toMatch(/^"[0-9a-f]{32}"$/);
    const roadmap = Schema.decodeUnknownSync(LinearRoadmapSnapshot)(pairedGet.body);
    expect(roadmap.available).toBe(true);

    // Verify /api/snapshot does NOT bloat with Linear roadmap data
    const snapRes = await httpRequest(port, "GET", "/api/snapshot", authHeaders);
    expect(snapRes.status).toBe(200);
    expect(JSON.stringify(snapRes.body)).not.toContain("defaultTeamKey");
    expect((snapRes.body as Record<string, unknown>).linearRoadmap).toBeUndefined();
  });

  it("sanitizes LinearRoadmapSnapshot on remote by stripping raw email, secrets, and unsafe URLs", () => {
    const dirty = {
      ...buildDemoLinearRoadmapFixture(1_796_000_000_000),
      available: false,
      error: "Failed lin_api_secret999999 for alice@example.com",
      viewer: {
        id: "u-alice",
        name: "alice@example.com",
        email: "alice@example.com",
      } as unknown as LinearRoadmapSnapshotType["viewer"],
      projects: [
        {
          ...buildDemoLinearRoadmapFixture(1_796_000_000_000).projects[0]!,
          url: "javascript:alert(1)",
        },
      ],
    };

    const safe = sanitizeLinearRoadmapForRemote(dirty);
    expect((safe.viewer as Record<string, unknown>).email).toBeUndefined();
    expect(safe.viewer?.name).not.toContain("@");
    expect(safe.error).not.toContain("lin_api_");
    expect(safe.error).not.toContain("alice@example.com");
    expect(safe.projects[0]!.url).toBe("");
  });
});
