import http from "node:http";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import type { LinearIssue, LinearRoadmapSnapshot } from "@desk-v2/schema";
import {
  buildDemoFixture,
  buildDemoLinearRoadmapFixture,
  createDeskServer,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeLinearRoadmapAdapter,
  makeLinearWriteAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type LinearGraphqlFetch,
} from "@desk-v2/server";

function jsonResponse(body: unknown, status = 200) {
  const bytes = Buffer.from(JSON.stringify(body), "utf8");
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function makeIssue(overrides: Partial<LinearIssue> = {}): LinearIssue {
  return {
    id: "iss-1",
    identifier: "DESK-1",
    title: "Test issue",
    url: "https://linear.app/example/issue/DESK-1",
    teamKey: "DESK",
    stateName: "Todo",
    stateType: "unstarted",
    priority: 2,
    priorityLabel: "High",
    assigneeId: "u-alice",
    assigneeName: "Alice Dev",
    isMine: true,
    milestoneId: null,
    parentId: null,
    createdAt: "2026-12-01T10:00:00.000Z",
    startedAt: null,
    completedAt: null,
    dueDate: null,
    cycleStartsAt: null,
    cycleEndsAt: null,
    blockedByIds: [],
    ...overrides,
  };
}

async function httpJson(
  port: number,
  method: "GET" | "POST",
  reqPath: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // keep text
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("Linear Lanes personal-team-only staging guard", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it("HARD TEAM SAFETY GUARD: rejects non-personal team writes (SHARED, OPS, ENG) with HTTP 403 and zero GraphQL mutations", async () => {
    const mutationCalls: string[] = [];
    const fetcher: LinearGraphqlFetch = async (_url, init) => {
      const parsed = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> };
      if (/\bmutation\b/i.test(parsed.query)) {
        mutationCalls.push(parsed.query);
      }
      if (parsed.query.includes("DeskLinearInspectIssueForWrite")) {
        const id = String(parsed.variables.id ?? "");
        if (id === "shared-uncached") {
          return jsonResponse({
            data: {
              issue: {
                id: "shared-uncached",
                identifier: "SHARED-101",
                title: "Shared team issue",
                team: { id: "t-shared", key: "SHARED", states: { nodes: [] }, labels: { nodes: [] } },
                state: { id: "s1", name: "Todo", type: "unstarted" },
                labels: { nodes: [] },
              },
              issueLabels: { nodes: [] },
            },
          });
        }
        if (id === "iss-desk-live") {
          return jsonResponse({
            data: {
              issue: {
                id: "iss-desk-live",
                identifier: "DESK-201",
                title: "Owner private issue",
                team: {
                  id: "t-desk",
                  key: "DESK",
                  states: {
                    nodes: [
                      { id: "st-backlog", name: "Backlog", type: "backlog" },
                      { id: "st-todo", name: "Todo", type: "unstarted" },
                      { id: "st-prog", name: "In Progress", type: "started" },
                    ],
                  },
                  labels: {
                    nodes: [{ id: "lbl-overnight", name: "Overnight Goal" }],
                  },
                },
                state: { id: "st-backlog", name: "Backlog", type: "backlog" },
                labels: { nodes: [{ id: "lbl-keep", name: "Desk" }] },
              },
              issueLabels: { nodes: [] },
            },
          });
        }
        return jsonResponse({ data: { issue: null, issueLabels: { nodes: [] } } });
      }
      if (parsed.query.includes("DeskLinearUpdatePersonalIssue")) {
        return jsonResponse({
          data: {
            issueUpdate: {
              success: true,
              issue: {
                id: "iss-desk-live",
                identifier: "DESK-201",
                team: { key: "DESK" },
                state: { name: "Todo", type: "unstarted" },
                labels: { nodes: [{ name: "Desk" }, { name: "Overnight Goal" }] },
              },
            },
          },
        });
      }
      return jsonResponse({ errors: [{ message: "Unexpected query" }] }, 400);
    };

    const demoSnap: LinearRoadmapSnapshot = {
      ...buildDemoLinearRoadmapFixture(),
      projects: [
        ...buildDemoLinearRoadmapFixture().projects,
        {
          id: "proj-desk-live",
          name: "Live Personal",
          description: null,
          url: "https://linear.app/example/project/live-desk",
          state: "started",
          progress: 0.1,
          color: null,
          startDate: null,
          targetDate: null,
          teamIds: ["t-desk"],
          teamKeys: ["DESK"],
          leadId: "u-alice",
          leadName: "Alice",
          isMine: true,
          milestones: [],
          issues: [
            makeIssue({
              id: "iss-desk-live",
              identifier: "DESK-201",
              title: "Owner private issue",
              teamKey: "DESK",
              stateName: "Backlog",
              stateType: "backlog",
              labels: ["Desk"],
            }),
          ],
        },
      ],
    };

    const cfg = await Effect.runPromise(loadConfig({ port: 0 }));
    const store = createSqliteEventStore(":memory:");
    const fixture = buildDemoFixture();
    const herdr = makeHerdrAdapter({ deskV1StateDir: cfg.deskV1StateDir, seatsDir: cfg.seatsDir, scratchDir: cfg.scratchDir, userName: cfg.userName, store, fixture });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: cfg.deskV1StateDir, store, herdr, getSpaces: () => fixture.spaces, fixtureDecisions: fixture.decisions });
    const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });
    const voice = makeVoiceService({ cfg: cfg.voice, userName: cfg.userName, stateDir: cfg.stateDir, getSnapshot: () => handle.getSnapshot(), herdr, askJake, store });
    const linearRoadmap = makeLinearRoadmapAdapter({ fixture: demoSnap });
    const linearWrite = makeLinearWriteAdapter({
      readApiKey: async () => "lin_api_test_secret_1234",
      fetcher,
      patchIssue: (id, patch) => Boolean(linearRoadmap.patchIssue?.(id, patch)),
    });
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
    const handle = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice, linearRoadmap, linearWrite },
      { portKind: "local", pollMs: 0 }
    );
    await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
    const port = (handle.server.address() as { port: number }).port;
    closers.push(async () => {
      await handle.close();
      store.close();
    });

    // 1) Cached non-personal issue (OPS-42) -> 403 fast-refuse, 0 mutations
    const opsRes = await httpJson(port, "POST", "/api/linear/issues/iss-ops-1/stage", {
      action: "overnight_goal",
    });
    expect(opsRes.status).toBe(403);
    expect(JSON.stringify(opsRes.body)).toMatch(/DESK/);
    expect(mutationCalls).toHaveLength(0);

    // 2) Uncached SHARED issue -> inspected live -> 403 refuse, 0 mutations!
    const sharedRes = await httpJson(port, "POST", "/api/linear/issues/shared-uncached/stage", {
      action: "overnight_goal",
    });
    expect(sharedRes.status).toBe(403);
    expect(JSON.stringify(sharedRes.body)).toMatch(/SHARED.*read-only/i);
    expect(mutationCalls).toHaveLength(0);

    // 3) Valid personal issue -> 200 OK, executes issueUpdate mutation, preserves non-staging labels, updates cache
    const deskRes = await httpJson(port, "POST", "/api/linear/issues/iss-desk-live/stage", {
      action: "overnight_goal",
    });
    expect(deskRes.status).toBe(200);
    expect(mutationCalls).toHaveLength(1);
    const body = deskRes.body as { ok: boolean; teamKey: string; stateName: string; labels: string[] };
    expect(body.ok).toBe(true);
    expect(body.teamKey).toBe("DESK");
    expect(body.stateName).toBe("Todo");
    expect(body.labels).toContain("Desk");
    expect(body.labels).toContain("Overnight Goal");

    // Verify roadmap snapshot cache updated immediately
    const updatedSnap = linearRoadmap.getSnapshot();
    const updatedIssue = updatedSnap.projects
      .flatMap((p) => p.issues)
      .find((i) => i.id === "iss-desk-live");
    expect(updatedIssue?.stateType).toBe("unstarted");
    expect(updatedIssue?.labels).toContain("Overnight Goal");
  });
});
