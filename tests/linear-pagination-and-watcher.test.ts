import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  LinearRoadmapSnapshot,
  type LinearIssue,
  type LinearProject,
  type LinearRoadmapSnapshot as LinearRoadmapSnapshotType,
} from "@desk-v2/schema";
import {
  buildDemoFixture,
  createDeskServer,
  createReviewQueueService,
  createSqliteEventStore,
  extractNamesJakeLinearItems,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeLinearRoadmapAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  parseBaselineAndSlips,
  PROJECTS_PAGE_QUERY,
  redactReviewQueueForRemote,
  sanitizeLinearRoadmapForRemote,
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

function makeRawProject(
  id: string,
  teamKey: string,
  state: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id,
    name: `Project ${id}`,
    description: null,
    url: `https://linear.app/example/project/${id}`,
    state,
    status: { type: state },
    progress: state === "completed" ? 1 : 0.4,
    health: state === "started" ? "onTrack" : null,
    healthUpdatedAt: state === "started" ? "2026-12-01T12:00:00.000Z" : null,
    color: "#1d4ed8",
    startDate: "2026-11-15",
    targetDate: "2026-12-31",
    startDateResolution: null,
    targetDateResolution: "month",
    lead: { id: "u-alice", name: "Alice Dev" },
    teams: { nodes: [{ id: `team-${teamKey.toLowerCase()}`, key: teamKey }] },
    projectMilestones: { nodes: [] },
    ...extra,
  };
}

function makeIssue(overrides: Partial<LinearIssue> = {}): LinearIssue {
  return {
    id: "iss-1",
    identifier: "DESK-1",
    title: "Sample issue",
    url: "https://linear.app/example/issue/DESK-1",
    teamKey: "DESK",
    stateName: "Todo",
    stateType: "unstarted",
    priority: 3,
    priorityLabel: "Medium",
    assigneeId: null,
    assigneeName: null,
    isMine: true,
    milestoneId: null,
    parentId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    dueDate: null,
    cycleStartsAt: null,
    cycleEndsAt: null,
    blockedByIds: [],
    ...overrides,
  };
}

function makeProject(overrides: Partial<LinearProject> = {}): LinearProject {
  return {
    id: "proj-1",
    name: "Sample project",
    description: null,
    url: "https://linear.app/example/project/sample",
    state: "started",
    progress: 0.5,
    color: "#b45309",
    startDate: "2026-12-01",
    targetDate: "2026-12-20",
    teamIds: ["team-desk"],
    teamKeys: ["DESK"],
    leadId: "u-alice",
    leadName: "Alice Dev",
    isMine: true,
    milestones: [],
    issues: [],
    ...overrides,
  };
}

async function httpGetJson(port: number, reqPath: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("Linear pagination beyond 100, honest dates, health/slips, and owner-mention watcher", () => {
  const closers: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("paginates cleanly beyond 100 projects, prioritizes personal + active projects, and flags truncation accurately", async () => {
    expect(PROJECTS_PAGE_QUERY).toMatch(/^\s*query\b/);
    expect(PROJECTS_PAGE_QUERY).not.toMatch(/\bmutation\b/i);

    const personalProjects = Array.from({ length: 6 }, (_, i) =>
      makeRawProject(`desk-${i + 1}`, "DESK", "started", {
        health: i === 0 ? "atRisk" : "onTrack",
        projectMilestones: {
          nodes: [
            {
              id: `ms-${i + 1}`,
              name: "Gate 1",
              description: "Baseline: 2026-12-05\nSlips: 1",
              targetDate: "2026-12-12",
              sortOrder: 1,
              status: i === 0 ? "overdue" : "next",
              progress: 50,
            },
          ],
        },
      })
    );
    const activeShared = Array.from({ length: 18 }, (_, i) =>
      makeRawProject(`shared-active-${i + 1}`, "SHARED", "started")
    );
    const completedShared = Array.from({ length: 110 }, (_, i) =>
      makeRawProject(`shared-done-${i + 1}`, "SHARED", "completed")
    );

    const allPhases = (filter: Record<string, unknown> | undefined) => {
      if (filter && "accessibleTeams" in filter) return personalProjects;
      const status = (filter?.status as { type?: { nin?: string[]; in?: string[] } } | undefined)?.type;
      if (status?.nin) return [...personalProjects, ...activeShared];
      if (status?.in) return completedShared;
      return [...personalProjects, ...activeShared, ...completedShared];
    };

    const fetcher: LinearGraphqlFetch = async (_url, init) => {
      const parsed = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> };
      if (parsed.query.includes("DeskLinearViewerAndTeams")) {
        return jsonResponse({
          data: {
            viewer: { id: "u-alice", name: "Alice Dev" },
            teams: {
              nodes: [
                { id: "t-desk", key: "DESK", name: "Personal" },
                { id: "t-shared", key: "SHARED", name: "Shared Build" },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        });
      }
      if (parsed.query.includes("DeskLinearProjectsPage")) {
        const list = allPhases(parsed.variables.filter as Record<string, unknown> | undefined);
        const startIdx = parsed.variables.after ? Number(parsed.variables.after) : 0;
        const slice = list.slice(startIdx, startIdx + 25);
        const nextIdx = startIdx + slice.length;
        return jsonResponse({
          data: {
            projects: {
              nodes: slice,
              pageInfo: {
                hasNextPage: nextIdx < list.length,
                endCursor: nextIdx < list.length ? String(nextIdx) : null,
              },
            },
          },
        });
      }
      if (parsed.query.includes("DeskLinearProjectIssuesPage")) {
        const pid = String(parsed.variables.projectId ?? "");
        if (pid === "shared-active-1") {
          const startIdx = parsed.variables.after ? Number(parsed.variables.after) : 0;
          const total = 6;
          const slice = Array.from({ length: Math.min(2, total - startIdx) }, (_, k) => ({
            id: `iss-trunc-${startIdx + k}`,
            identifier: `SHARED-${900 + startIdx + k}`,
            title: `Issue ${startIdx + k}`,
            url: `https://linear.app/example/issue/PAT-${9000 + startIdx + k}`,
            team: { key: "SHARED" },
            state: { name: "In Progress", type: "started" },
            priority: 2,
            priorityLabel: "High",
            createdAt: "2026-12-01T00:00:00.000Z",
          }));
          const nextIdx = startIdx + slice.length;
          return jsonResponse({
            data: {
              project: {
                issues: {
                  nodes: slice,
                  pageInfo: {
                    hasNextPage: nextIdx < total,
                    endCursor: nextIdx < total ? String(nextIdx) : null,
                  },
                },
              },
            },
          });
        }
        return jsonResponse({
          data: {
            project: {
              issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        });
      }
      return jsonResponse({ errors: [{ message: "Unexpected query" }] }, 400);
    };

    // 1) Default cap (>100): loads all 134 unique projects cleanly with projectsTruncated=false
    const fullAdapter = makeLinearRoadmapAdapter({
      readApiKey: async () => "lin_api_test_key",
      fetcher,
      maxIssuesPerProject: 4,
      minRefreshGapMs: 0,
      pollMs: 0,
    });
    const fullSnap = await fullAdapter.refreshNow();
    expect(fullSnap.available).toBe(true);
    expect(fullSnap.projects).toHaveLength(134);
    expect(fullSnap.projectsTruncated).toBe(false);
    expect(fullSnap.totalProjectsFetched).toBe(134);
    expect(fullSnap.maxProjectsLimit).toBe(400);
    expect(Schema.decodeUnknownEither(LinearRoadmapSnapshot)(fullSnap)._tag).toBe("Right");

    // Verify health, date resolution, milestone status/progress normalization (50 -> 0.5), and baseline/slips
    const desk1 = fullSnap.projects.find((p) => p.id === "desk-1")!;
    expect(desk1.health).toBe("atRisk");
    expect(desk1.targetDateResolution).toBe("month");
    expect(desk1.milestones[0]!.status).toBe("overdue");
    expect(desk1.milestones[0]!.progress).toBe(0.5);
    expect(desk1.milestones[0]!.baselineDate).toBe("2026-12-05");
    expect(desk1.milestones[0]!.slipCount).toBe(1);

    // Verify per-project issue truncation flag
    const shared1 = fullSnap.projects.find((p) => p.id === "shared-active-1")!;
    expect(shared1.issues).toHaveLength(4);
    expect(shared1.issuesTruncated).toBe(true);

    // Verify remote scrubbing preserves new metadata cleanly
    const scrubbed = sanitizeLinearRoadmapForRemote(fullSnap);
    expect(scrubbed.projectsTruncated).toBe(false);
    expect(scrubbed.projects.find((p) => p.id === "desk-1")?.health).toBe("atRisk");
    expect(scrubbed.projects.find((p) => p.id === "desk-1")?.milestones[0]?.status).toBe("overdue");
    expect(scrubbed.projects.find((p) => p.id === "shared-active-1")?.issuesTruncated).toBe(true);

    // 2) Tight cap (30): DESK (6) + active (18) ALWAYS load first; completed projects truncate with projectsTruncated=true
    const cappedAdapter = makeLinearRoadmapAdapter({
      readApiKey: async () => "lin_api_test_key",
      fetcher,
      maxProjects: 30,
      minRefreshGapMs: 0,
      pollMs: 0,
    });
    const cappedSnap = await cappedAdapter.refreshNow();
    expect(cappedSnap.projects).toHaveLength(30);
    expect(cappedSnap.projectsTruncated).toBe(true);
    expect(cappedSnap.totalProjectsFetched).toBe(30);
    expect(cappedSnap.maxProjectsLimit).toBe(30);
    const ids = new Set(cappedSnap.projects.map((p) => p.id));
    for (let i = 1; i <= 6; i++) expect(ids.has(`desk-${i}`)).toBe(true);
    for (let i = 1; i <= 18; i++) expect(ids.has(`shared-active-${i}`)).toBe(true);
  });

  it("parses baseline date and slip count from milestone descriptions", () => {
    expect(parseBaselineAndSlips("Baseline: 2026-12-05\nSlips: 2")).toEqual({
      baselineDate: "2026-12-05",
      slipCount: 2,
    });
  });

  it("watches non-personal Linear issues naming/assigned to owner with zero duplicates across repeated refreshes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-linear-watch-"));
    tempDirs.push(tmpDir);

    const linearSnap: LinearRoadmapSnapshotType = {
      version: 1,
      available: true,
      updatedAt: Date.UTC(2026, 11, 2, 16, 0, 0),
      error: null,
      viewer: { id: "u-alice", name: "Alice Dev" },
      defaultTeamKey: "DESK",
      teams: [
        { id: "t-desk", key: "DESK", name: "Personal", isPersonal: true },
        { id: "t-shared", key: "SHARED", name: "Shared Build", isPersonal: false },
      ],
      projects: [
        makeProject({
          id: "p-desk",
          name: "Personal Project",
          teamKeys: ["DESK"],
          issues: [
            makeIssue({
              id: "iss-desk-1",
              identifier: "DESK-17",
              title: "Alice personal issue should NOT trigger shared watcher",
              teamKey: "DESK",
              stateType: "started",
              assigneeId: "u-alice",
              assigneeName: "Alice Dev",
            }),
          ],
        }),
        makeProject({
          id: "p-shared",
          name: "Core API Refactor",
          teamKeys: ["SHARED"],
          issues: [
            makeIssue({
              id: "iss-shared-101",
              identifier: "SHARED-101",
              title: "Review Alice's Core API Onboarding and Staff Directory Refactor",
              url: "https://linear.app/example/issue/SHARED-101",
              teamKey: "SHARED",
              stateName: "In Progress",
              stateType: "started",
              priority: 2,
              createdAt: "2026-12-02T01:00:00.000Z",
              startedAt: "2026-12-02T01:10:00.000Z",
            }),
            makeIssue({
              id: "iss-shared-102",
              identifier: "SHARED-102",
              title: "Restore Alice Staging Access (alicedev), Post-Release Check",
              url: "https://linear.app/example/issue/SHARED-102",
              teamKey: "SHARED",
              stateName: "In Progress",
              stateType: "started",
              priority: 2,
              createdAt: "2026-11-28T10:00:00.000Z",
            }),
            // Duplicate of SHARED-101 in snapshot should be deduplicated
            makeIssue({
              id: "iss-shared-101",
              identifier: "SHARED-101",
              title: "Review Alice's Core API Onboarding and Staff Directory Refactor",
              url: "https://linear.app/example/issue/SHARED-101",
              teamKey: "SHARED",
              stateName: "In Progress",
              stateType: "started",
            }),
            // Completed shared issue mentioning Alice should be ignored
            makeIssue({
              id: "iss-shared-103",
              identifier: "SHARED-103",
              title: "Alice Handover Wave 4: Webhooks",
              teamKey: "SHARED",
              stateName: "Done",
              stateType: "completed",
            }),
            // Unrelated shared issue should be ignored
            makeIssue({
              id: "iss-shared-199",
              identifier: "SHARED-199",
              title: "Upgrade thermal receipt formatter module",
              teamKey: "SHARED",
              stateName: "In Progress",
              stateType: "started",
            }),
          ],
        }),
      ],
    };

    const extracted = extractNamesJakeLinearItems(linearSnap);
    expect(extracted.map((e) => e.item.title)).toEqual([
      "SHARED-101: Review Alice's Core API Onboarding and Staff Directory Refactor",
      "SHARED-102: Restore Alice Staging Access (alicedev), Post-Release Check",
    ]);
    expect(extracted.every((e) => e.item.source === "auto_linear")).toBe(true);
    expect(extracted.every((e) => e.item.local === false)).toBe(true);

    // ReviewQueue service deduplicates across repeated refreshes and honors dismiss/done overrides
    const rq = createReviewQueueService({ stateDir: tmpDir, scratchDir: tmpDir, weeklyReportsDir: tmpDir });
    const ctx = { spaces: [], decisions: [], permissions: [], linearSnapshot: linearSnap };
    const q1 = rq.getQueue(ctx);
    const q2 = rq.getQueue(ctx);
    expect(q1.items.filter((i) => i.source === "auto_linear")).toHaveLength(2);
    expect(q2.items.filter((i) => i.source === "auto_linear")).toHaveLength(2);
    expect(q1.items.map((i) => i.id)).toEqual(q2.items.map((i) => i.id));

    // Dismiss SHARED-102 -> stays dismissed on repeated refresh
    const shared102 = q1.items.find((i) => i.title.startsWith("SHARED-102:"))!;
    const delRes = rq.deleteItem(shared102.id, ctx);
    expect(delRes.ok).toBe(true);
    const q3 = rq.getQueue(ctx);
    expect(q3.items.filter((i) => i.source === "auto_linear")).toHaveLength(1);
    expect(q3.items[0]!.title).toContain("SHARED-101");

    // End-to-end Desk HTTP server exposes watched items on /api/review-queue and /api/snapshot
    const cfg = await Effect.runPromise(loadConfig({ port: 0, stateDir: tmpDir }));
    const store = createSqliteEventStore(":memory:");
    const fixture = buildDemoFixture();
    const herdr = makeHerdrAdapter({ deskV1StateDir: tmpDir, seatsDir: tmpDir, store, fixture });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: tmpDir,
      store,
      herdr,
      getSpaces: () => fixture.spaces,
      fixtureDecisions: [],
    });
    const rollover = makeRolloverAdapter({ seatsDir: tmpDir, store, fixtureMode: true });
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => handle.getSnapshot(),
      herdr,
      askJake,
      store,
    });
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
    const linearRoadmap = makeLinearRoadmapAdapter({ fixture: linearSnap });

    const handle = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice, reviewQueue: rq, linearRoadmap },
      { portKind: "local", pollMs: 0 }
    );
    closers.push(async () => {
      await handle.close();
      store.close();
    });
    await handle.refreshSnapshot();
    const port = await new Promise<number>((resolve) => {
      handle.server.listen(0, "127.0.0.1", () => {
        const addr = handle.server.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    const rqRes = await httpGetJson(port, "/api/review-queue");
    expect(rqRes.status).toBe(200);
    const rqBody = rqRes.body as { items: Array<{ source: string; title: string; externalUrl?: string }> };
    const watched = rqBody.items.filter((i) => i.source === "auto_linear");
    expect(watched).toHaveLength(1);
    expect(watched[0]!.title).toContain("SHARED-101");
    expect(watched[0]!.externalUrl).toBe("https://linear.app/example/issue/SHARED-101");

    // Restart / empty-snapshot boot preserves dismissed override once Linear repopulates
    const rqReloaded = createReviewQueueService({ stateDir: tmpDir, scratchDir: tmpDir, weeklyReportsDir: tmpDir });
    expect(rqReloaded.getQueue({ spaces: [], decisions: [], permissions: [], linearSnapshot: null }).items).toHaveLength(0);
    const qAfterReload = rqReloaded.getQueue(ctx);
    expect(qAfterReload.items.filter((i) => i.source === "auto_linear")).toHaveLength(1);
    expect(qAfterReload.items[0]!.title).toContain("SHARED-101");

    // Remote redaction keeps shared auto_linear items and strips unsafe externalUrl schemes
    const remoteQueue = redactReviewQueueForRemote(
      {
        ...qAfterReload,
        items: [
          ...qAfterReload.items,
          {
            ...qAfterReload.items[0]!,
            id: "auto-lin-xss",
            externalUrl: "javascript:alert(1)",
          },
        ],
      },
      new Set(),
      false
    );
    expect(remoteQueue?.items.find((i) => i.id === qAfterReload.items[0]!.id)?.externalUrl).toBe(
      "https://linear.app/example/issue/SHARED-101"
    );
    expect(remoteQueue?.items.find((i) => i.id === "auto-lin-xss")?.externalUrl).toBeNull();
  });
});
