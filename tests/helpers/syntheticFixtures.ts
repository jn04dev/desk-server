import type {
  ArtifactContentResponse,
  DecisionCard,
  FeedItem,
  FleetTelemetry,
  LinearIssue,
  LinearMilestone,
  LinearProject,
  LinearRoadmapSnapshot,
  PermissionPrompt,
  Space,
} from "@desk-v2/schema";
import { spaceKey, type DeskFixture } from "@desk-v2/server";

export const BENCH_BASE_TIME_MS = Date.UTC(2026, 11, 1, 12, 0, 0);
export const BENCH_ARTIFACT_ID = "art-bench-report";
export const BENCH_PRIMARY_PANE_ID = "w1A:p1";

export interface MutableBenchDeskFixture {
  readonly spaces: Space[];
  readonly decisions: DecisionCard[];
  readonly permissions: PermissionPrompt[];
  readonly terminals: Record<string, string>;
  readonly artifactContents: Record<string, ArtifactContentResponse>;
  readonly telemetry: FleetTelemetry;
}

export interface SyntheticBenchmarkBundle {
  readonly deskFixture: MutableBenchDeskFixture;
  readonly linearRoadmap: LinearRoadmapSnapshot;
  readonly primarySpaceKey: string;
  readonly primaryPaneId: string;
  readonly artifactId: string;
}

const MODULES = [
  "src/http/router.ts",
  "src/http/wsStream.ts",
  "src/store/walIndex.ts",
  "src/adapters/pollLoop.ts",
  "src/adapters/snapshotCache.ts",
  "src/workers/jobQueue.ts",
  "src/workers/batchSync.ts",
  "src/schema/envelope.ts",
];

const ACTIONS = [
  "Verified deterministic pagination cursor ordering and bounded buffer flush.",
  "Consolidated duplicate state transitions across worker heartbeats and snapshots.",
  "Completed isolated integration run with zero socket leaks and stable RSS.",
  "Rebuilt structured summary payload with explicit field budgeting and utf8 checks.",
  "Updated protocol serializer to preserve strict backward-compatible field order.",
  "Confirmed retry backoff limits and idempotent request deduplication keys.",
];

function buildRealisticFeedText(index: number, targetChars: number): string {
  const modA = MODULES[index % MODULES.length]!;
  const modB = MODULES[(index + 3) % MODULES.length]!;
  const action = ACTIONS[index % ACTIONS.length]!;
  const passed = 120 + (index % 47);
  const durationMs = 410 + ((index * 37) % 890);

  const sections: string[] = [
    `### Turn ${index + 1}: Build and verification checkpoint`,
    ``,
    `${action}`,
    ``,
    `- Touched modules: \`${modA}\`, \`${modB}\``,
    `- Suite status: **${passed}/${passed} passed** in ${durationMs}ms (branch \`feat/bench-slice-${(index % 12) + 1}\`)`,
    `- Memory snapshot: heap ${64 + (index % 28)} MB / rss ${118 + (index % 40)} MB`,
    ``,
    "```ts",
    `export function applyCheckpoint_${index}(seq: number, deltaBytes: number): { ok: boolean; seq: number } {`,
    `  const nextSeq = seq + ${(index % 5) + 1};`,
    `  if (deltaBytes < 0) return { ok: false, seq };`,
    `  return { ok: true, seq: nextSeq };`,
    "}",
    "```",
    ``,
  ];

  let body = sections.join("\n");
  let detailIdx = 0;
  while (body.length < targetChars) {
    const stepFile = MODULES[(index + detailIdx) % MODULES.length]!;
    const lineNo = 20 + ((index * 11 + detailIdx * 17) % 340);
    const bytes = 512 + ((index * 19 + detailIdx * 53) % 4096);
    body += `- [check-${index}-${detailIdx}] \`${stepFile}:${lineNo}\` serialized ${bytes} bytes cleanly with sha256 prefix \`${((index + 1) * (detailIdx + 7)).toString(16).padStart(8, "0")}\`.\n`;
    detailIdx++;
  }
  return body.slice(0, targetChars);
}

export function buildSyntheticTerminalScreen(spinnerChar: string, tickIndex: number): string {
  const lines: string[] = [
    `\x1b[1;36m=== Synthetic Runner Workspace (pane ${BENCH_PRIMARY_PANE_ID}) ===\x1b[0m`,
    `\x1b[32mPASS\x1b[0m packages/schema/tests/envelope.test.ts (18 tests, 42ms)`,
    `\x1b[32mPASS\x1b[0m packages/server/tests/snapshot.test.ts (24 tests, 118ms)`,
    `\x1b[32mPASS\x1b[0m packages/server/tests/websocket.test.ts (19 tests, 95ms)`,
  ];
  for (let i = 0; i < 74; i++) {
    const mod = MODULES[i % MODULES.length]!;
    const ms = 12 + ((i * 7) % 85);
    lines.push(
      `\x1b[90m[00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}]\x1b[0m \x1b[32m✓\x1b[0m check #${String(i + 1).padStart(2, "0")} ${mod} (${ms}ms) payload=${1024 + i * 32}B`
    );
  }
  lines.push(`\x1b[33m${spinnerChar} Running verification batch step ${tickIndex}/8 ...\x1b[0m`);
  lines.push(`Elapsed: 00:01.${String(tickIndex).padStart(2, "0")}s | Active workers: 4 | Queue: 0`);
  return lines.join("\n") + "\n";
}

function buildSyntheticArtifactMarkdown(targetBytes = 128 * 1024): string {
  const header = [
    "# Synthetic System Verification Report",
    "",
    "Generated deterministically for wire-byte and compression benchmarking.",
    "",
    "| Section | Module | Latency (ms) | Payload (B) | Status |",
    "| --- | --- | ---: | ---: | --- |",
  ].join("\n");

  const chunks: string[] = [header, ""];
  let totalLen = header.length + 1;
  let row = 0;
  while (totalLen < targetBytes) {
    const mod = MODULES[row % MODULES.length]!;
    const action = ACTIONS[row % ACTIONS.length]!;
    const block = [
      `| S-${String(row + 1).padStart(4, "0")} | \`${mod}\` | ${14 + (row % 90)} | ${2048 + (row % 32) * 128} | pass |`,
      "",
      `#### Finding ${row + 1}: ${mod}`,
      `${action} Checked frame boundary invariants at offset ${(row + 1) * 64} with revision rev-${1000 + row}.`,
      "",
    ].join("\n");
    chunks.push(block);
    totalLen += block.length + 1;
    row++;
  }
  return chunks.join("\n").slice(0, targetBytes);
}

function buildSyntheticTelemetry(): FleetTelemetry {
  const now = BENCH_BASE_TIME_MS;
  return {
    updatedAt: now,
    machines: [
      {
        label: "Controller",
        isLocal: true,
        reachable: true,
        health: "ok",
        mode: null,
        memFreeGb: 10.4,
        diskFreeGb: 240,
        floorGb: null,
        load1m: 1.4,
        cpus: 10,
        jobs: null,
        suites: null,
        containers: null,
        agents: {
          total: 5,
          working: 2,
          waiting: 1,
          blocked: 0,
          idle: 2,
          byKind: { agy: 3, claude: 1, codex: 1, other: 0 },
        },
        runningWork: ["2 working", "1 waiting"],
        error: null,
        ageS: 4,
      },
      {
        label: "Worker-1",
        isLocal: false,
        reachable: true,
        health: "busy",
        mode: "day",
        memFreeGb: 12.1,
        diskFreeGb: 180,
        floorGb: 4,
        load1m: 3.2,
        cpus: 10,
        jobs: 1,
        suites: 1,
        containers: 2,
        agents: {
          total: 2,
          working: 1,
          waiting: 0,
          blocked: 0,
          idle: 1,
          byKind: { agy: 1, claude: 1, codex: 0, other: 0 },
        },
        runningWork: ["1 suite", "2 containers"],
        error: null,
        ageS: 6,
      },
      {
        label: "Worker-2",
        isLocal: false,
        reachable: true,
        health: "ok",
        mode: "day",
        memFreeGb: 15.6,
        diskFreeGb: 210,
        floorGb: 4,
        load1m: 0.7,
        cpus: 10,
        jobs: 0,
        suites: 0,
        containers: 0,
        agents: {
          total: 0,
          working: 0,
          waiting: 0,
          blocked: 0,
          idle: 0,
          byKind: { agy: 0, claude: 0, codex: 0, other: 0 },
        },
        runningWork: [],
        error: null,
        ageS: 8,
      },
    ],
    gcpBurst: {
      configured: true,
      running: 0,
      stopped: 1,
      hourlyUsd: 0,
      mtdUsd: 8.5,
      capUsd: 200,
      error: null,
      ageS: 15,
    },
    quotas: [
      {
        account: "primary",
        label: "Model A",
        state: "ok",
        sessionPct: 48,
        sessionResetAt: null,
        weekPct: 31,
        weekResetAt: null,
        ageS: 10,
        stale: false,
        reason: null,
      },
      {
        account: "secondary",
        label: "Model B",
        state: "ok",
        sessionPct: null,
        sessionResetAt: null,
        weekPct: 24,
        weekResetAt: new Date(now + 172_800_000).toISOString(),
        ageS: 60,
        stale: false,
        reason: null,
      },
    ],
    licences: [
      {
        route: "a",
        label: "Model A",
        status: "active",
        goesTo: "primary",
        account: "bench-a",
        weekPct: 31,
        weekResetAt: null,
        ageS: 10,
      },
      {
        route: "b",
        label: "Model B",
        status: "own",
        goesTo: "secondary",
        account: "bench-b",
        weekPct: 24,
        weekResetAt: new Date(now + 172_800_000).toISOString(),
        ageS: 60,
      },
    ],
    tokenDays: Array.from({ length: 7 }, (_, i) => ({
      day: `2026-11-${String(24 + i).padStart(2, "0")}`,
      claudeTokens: 600_000 + i * 40_000,
      codexTokens: 200_000 + i * 15_000,
      agyTokens: 1_200_000 + i * 90_000,
      totalTokens: 2_000_000 + i * 145_000,
      partial: i === 6,
    })),
    weeklyTotalTokens: 17_045_000,
    ledgerReason: null,
    audioRoute: {
      input: "Synthetic Mic",
      output: "Synthetic Output",
      blackholeActive: false,
      updatedAt: now - 10_000,
    },
  };
}

function buildSyntheticLinearRoadmap(): LinearRoadmapSnapshot {
  const teams = [
    { id: "team-syn", key: "SYN", name: "Synthetic Core", isPersonal: true },
    { id: "team-plt", key: "PLT", name: "Platform Systems", isPersonal: false },
    { id: "team-ops", key: "OPS", name: "Operations", isPersonal: false },
  ];

  const states: Array<{ name: string; type: string }> = [
    { name: "Backlog", type: "backlog" },
    { name: "Todo", type: "unstarted" },
    { name: "In Progress", type: "started" },
    { name: "Done", type: "completed" },
  ];
  const priorities = [
    { num: 1, label: "Urgent" },
    { num: 2, label: "High" },
    { num: 3, label: "Medium" },
    { num: 4, label: "Low" },
  ];
  const assignees = [
    { id: "usr-1", name: "Alex Rivera" },
    { id: "usr-2", name: "Samira Patel" },
    { id: "usr-3", name: "Devon Brooks" },
    { id: "usr-4", name: "Morgan Chen" },
  ];

  const projects: LinearProject[] = [];
  let issueSeq = 1;

  // 22 projects x 50 issues = 1,100 issues (~1.04 MB JSON)
  for (let p = 0; p < 22; p++) {
    const team = teams[p % teams.length]!;
    const projId = `proj-syn-${String(p + 1).padStart(2, "0")}`;
    const milestones: LinearMilestone[] = Array.from({ length: 3 }, (_, m) => ({
      id: `${projId}-ms-${m + 1}`,
      name: `Milestone ${m + 1}: Phase ${p + 1}.${m + 1} Delivery`,
      description: `Synthetic milestone checkpoint ${m + 1} covering integration tests and rollout readiness.`,
      targetDate: `2026-12-${String(Math.min(28, 5 + m * 8 + (p % 5))).padStart(2, "0")}`,
      sortOrder: m + 1,
      status: m === 0 ? "done" : m === 1 ? "next" : "unstarted",
      progress: m === 0 ? 1 : m === 1 ? 0.5 : 0,
    }));

    const issues: LinearIssue[] = [];
    for (let k = 0; k < 50; k++) {
      const st = states[(p + k) % states.length]!;
      const prio = priorities[(p + k) % priorities.length]!;
      const assignee = assignees[(p + k) % assignees.length]!;
      const ms = milestones[k % milestones.length]!;
      const id = `iss-syn-${String(issueSeq).padStart(4, "0")}`;
      const identifier = `${team.key}-${1000 + issueSeq}`;
      const prevId = k > 0 ? `iss-syn-${String(issueSeq - 1).padStart(4, "0")}` : null;
      const mod = MODULES[(p + k) % MODULES.length]!;
      issues.push({
        id,
        identifier,
        title: `Synthetic task ${identifier}: optimize ${mod} batching and frame throughput`,
        url: `https://linear.example.test/synth/issue/${identifier}`,
        teamKey: team.key,
        stateName: st.name,
        stateType: st.type,
        priority: prio.num,
        priorityLabel: prio.label,
        assigneeId: assignee.id,
        assigneeName: assignee.name,
        isMine: team.isPersonal,
        milestoneId: ms.id,
        parentId: null,
        createdAt: new Date(BENCH_BASE_TIME_MS - (960 - issueSeq) * 3_600_000).toISOString(),
        startedAt:
          st.type === "started" || st.type === "completed"
            ? new Date(BENCH_BASE_TIME_MS - (960 - issueSeq) * 1_800_000).toISOString()
            : null,
        completedAt:
          st.type === "completed"
            ? new Date(BENCH_BASE_TIME_MS - (960 - issueSeq) * 900_000).toISOString()
            : null,
        dueDate: ms.targetDate,
        cycleStartsAt: "2026-12-01T00:00:00.000Z",
        cycleEndsAt: "2026-12-14T23:59:59.000Z",
        blockedByIds: prevId && k % 6 === 0 ? [prevId] : [],
        blocksIds: [],
        labels: k % 4 === 0 ? ["Overnight Goal", "Backend"] : k % 3 === 0 ? ["Performance"] : ["Core"],
        description: `Deterministic synthetic issue description for ${identifier} covering ${mod}. Tracks serialization overhead, socket buffering, cache invalidation, and regression verification across client transports for project ${projId}.`,
      });
      issueSeq++;
    }

    projects.push({
      id: projId,
      name: `Synthetic Initiative ${String(p + 1).padStart(2, "0")}`,
      description: `Synthetic roadmap project ${p + 1} used to benchmark /api/linear/roadmap payload wire bytes.`,
      url: `https://linear.example.test/synth/project/${projId}`,
      state: p % 4 === 3 ? "planned" : "started",
      progress: Number(((p % 10) / 10).toFixed(2)),
      color: "#2563eb",
      startDate: "2026-11-15",
      targetDate: "2027-01-31",
      health: p % 5 === 0 ? "atRisk" : "onTrack",
      teamIds: [team.id],
      teamKeys: [team.key],
      leadId: assignees[p % assignees.length]!.id,
      leadName: assignees[p % assignees.length]!.name,
      isMine: team.isPersonal,
      milestones,
      issues,
    });
  }

  return {
    version: 1,
    available: true,
    updatedAt: BENCH_BASE_TIME_MS,
    error: null,
    viewer: { id: "usr-1", name: "Alex Rivera" },
    defaultTeamKey: "SYN",
    teams,
    projects,
    projectsTruncated: false,
    totalProjectsFetched: projects.length,
    maxProjectsLimit: 400,
  };
}

export function buildSyntheticBenchmarkBundle(): SyntheticBenchmarkBundle {
  const now = BENCH_BASE_TIME_MS;

  const spaceSpecs: Array<{
    workspaceId: string;
    label: string;
    paneId: string;
    tabId: string;
    isAthena: boolean;
    agent: "agy" | "claude" | "codex";
    status: "idle" | "working" | "waiting";
    cwd: string;
    feedCount: number;
    feedChars: number;
  }> = [
    {
      workspaceId: "w1A",
      label: "CONTROL",
      paneId: BENCH_PRIMARY_PANE_ID,
      tabId: "w1A:t1",
      isAthena: true,
      agent: "agy",
      status: "idle",
      cwd: "/workspace/control",
      // 150 items x ~2100 chars each + JSON metadata => ~365 KB total DeskSnapshot JSON
      // (squarely in the 350-400 KB target and safely under SNAPSHOT_MAX_BYTES = 380 KiB)
      feedCount: 150,
      feedChars: 2080,
    },
    {
      workspaceId: "w2B",
      label: "SERVICE API",
      paneId: "w2B:p1",
      tabId: "w2B:t1",
      isAthena: false,
      agent: "agy",
      status: "working",
      cwd: "/workspace/service-api",
      feedCount: 4,
      feedChars: 340,
    },
    {
      workspaceId: "w3C",
      label: "WEB CLIENT",
      paneId: "w3C:p1",
      tabId: "w3C:t1",
      isAthena: false,
      agent: "claude",
      status: "waiting",
      cwd: "/workspace/web-client",
      feedCount: 4,
      feedChars: 340,
    },
    {
      workspaceId: "w4D",
      label: "DATA PIPELINE",
      paneId: "w4D:p1",
      tabId: "w4D:t1",
      isAthena: false,
      agent: "codex",
      status: "idle",
      cwd: "/workspace/data-pipeline",
      feedCount: 4,
      feedChars: 340,
    },
    {
      workspaceId: "w5E",
      label: "INFRA WORKER",
      paneId: "w5E:p1",
      tabId: "w5E:t1",
      isAthena: false,
      agent: "agy",
      status: "working",
      cwd: "/workspace/infra-worker",
      feedCount: 4,
      feedChars: 340,
    },
  ];

  const artifactContent = buildSyntheticArtifactMarkdown(128 * 1024);

  const spaces: Space[] = spaceSpecs.map((spec, idx) => {
    const sKey = spaceKey(spec.label);
    const feed: FeedItem[] = Array.from({ length: spec.feedCount }, (_, i) => ({
      id: `bench-${spec.workspaceId}-f-${String(i).padStart(4, "0")}`,
      paneId: spec.paneId,
      role: i % 5 === 0 ? "user" : i % 5 === 4 ? "activity" : "assistant",
      text: buildRealisticFeedText(idx * 200 + i, spec.feedChars),
      at: new Date(now - (spec.feedCount - i) * 15_000).toISOString(),
      local: false,
    }));

    return {
      spaceKey: sKey,
      workspaceId: spec.workspaceId,
      number: idx + 1,
      label: spec.label,
      isAthena: spec.isAthena,
      focused: idx === 0,
      status: spec.status,
      summary: `Synthetic summary for ${spec.label} with ${spec.feedCount} feed items.`,
      checklist: [
        { id: `chk-${spec.workspaceId}-1`, text: `Initialize ${spec.label} pipeline`, status: "done", source: "live" },
        { id: `chk-${spec.workspaceId}-2`, text: `Verify ${spec.label} transport tests`, status: "in_progress", source: "live" },
        { id: `chk-${spec.workspaceId}-3`, text: `Publish ${spec.label} benchmark metrics`, status: "pending", source: "live" },
      ],
      checklistSource: "live",
      ctxPct: 25 + idx * 9,
      activeOffload: idx % 2 === 1 ? "Worker-1" : null,
      paneCount: 1,
      tabCount: 1,
      openDecisionCount: idx === 2 ? 1 : 0,
      blockedCount: spec.status === "waiting" ? 1 : 0,
      local: false,
      primaryPaneId: spec.paneId,
      panes: [
        {
          paneId: spec.paneId,
          workspaceId: spec.workspaceId,
          tabId: spec.tabId,
          title: `${spec.label.toLowerCase()} · ${spec.status}`,
          agent: spec.agent,
          status: spec.status,
          cwd: spec.cwd,
          model: spec.agent === "agy" ? "Synth Model A" : spec.agent === "claude" ? "Synth Model B" : "Synth Model C",
          ctxPct: 25 + idx * 9,
          quota5h: 48,
          quotaWk: 31,
          local: false,
          focused: idx === 0,
          updatedAt: now - 30_000,
        },
      ],
      feed,
      artifacts:
        idx === 0
          ? [
              {
                id: BENCH_ARTIFACT_ID,
                spaceKey: sKey,
                kind: "markdown",
                title: "BENCHMARK-REPORT.md",
                relativePath: "BENCHMARK-REPORT.md",
                sizeBytes: Buffer.byteLength(artifactContent, "utf8"),
                updatedAt: now - 60_000,
                local: false,
              },
            ]
          : [],
      updatedAt: now,
    };
  });

  const webClientKey = spaces[2]!.spaceKey;
  const decisions: DecisionCard[] = [
    {
      id: "D-BENCH-001",
      space: "WEB CLIENT",
      spaceKey: webClientKey,
      boundary: "architecture",
      paneId: "w3C:p1",
      question: "Enable streaming frame delta negotiation for remote clients?",
      text: "Synthetic decision body evaluating payload reduction and backward-compatible negotiation headers.",
      ifYes: "Enable negotiated delta frames on remote connections.",
      ifNo: "Keep full snapshot frames for all connections.",
      recommendation: "Enable negotiated delta frames with full snapshot fallback.",
      reason: "Reduces idle and active wire bytes without breaking older clients.",
      yesDefault: "Yes: enable negotiated delta frames",
      group: 0,
      groupLabel: "agent waiting",
      status: "open",
      local: false,
      since: new Date(now - 120_000).toISOString(),
      answeredBy: null,
      answer: null,
      answeredAt: null,
    },
  ];

  const permissions: PermissionPrompt[] = [
    {
      id: "perm-w3C:p1",
      spaceKey: webClientKey,
      spaceLabel: "WEB CLIENT",
      paneId: "w3C:p1",
      agent: "claude",
      promptText: "Confirm running isolated synthetic integration suite on Worker-1.",
      kind: "approval",
      detectedAt: now - 90_000,
      local: false,
    },
  ];

  const terminals: Record<string, string> = {
    [BENCH_PRIMARY_PANE_ID]: buildSyntheticTerminalScreen("⠋", 0),
    "w2B:p1": "$ bench-runner --suite api\nAll 42 synthetic API tests passed.\n",
    "w3C:p1": "[waiting] Confirm isolated synthetic integration run? [y/N]\n",
    "w4D:p1": "$ bench-runner --suite pipeline\nProcessed 10,000 synthetic records.\n",
    "w5E:p1": "$ bench-runner --suite worker\nWorker pool healthy (4/4 slots).\n",
  };

  const artifactContents: Record<string, ArtifactContentResponse> = {
    [BENCH_ARTIFACT_ID]: {
      ok: true,
      id: BENCH_ARTIFACT_ID,
      kind: "markdown",
      title: "BENCHMARK-REPORT.md",
      local: false,
      content: artifactContent,
    },
  };

  const deskFixture: MutableBenchDeskFixture = {
    spaces,
    decisions,
    permissions,
    terminals,
    artifactContents,
    telemetry: buildSyntheticTelemetry(),
  };

  // Compile-time check that MutableBenchDeskFixture satisfies DeskFixture
  const _checkFixture: DeskFixture = deskFixture;
  void _checkFixture;

  return {
    deskFixture,
    linearRoadmap: buildSyntheticLinearRoadmap(),
    primarySpaceKey: spaces[0]!.spaceKey,
    primaryPaneId: BENCH_PRIMARY_PANE_ID,
    artifactId: BENCH_ARTIFACT_ID,
  };
}

export function applySyntheticSpaceMutation(
  fixture: MutableBenchDeskFixture,
  mutationIndex: number
): void {
  const spaceIdx = mutationIndex % fixture.spaces.length;
  const target = fixture.spaces[spaceIdx]!;
  const nextStatus = target.status === "working" ? "idle" : "working";
  const nextFeedItem: FeedItem = {
    id: `bench-mut-${mutationIndex}-${target.workspaceId}`,
    paneId: target.primaryPaneId,
    role: mutationIndex % 2 === 0 ? "assistant" : "user",
    text: `Mutation #${mutationIndex + 1} on ${target.label}: ${ACTIONS[mutationIndex % ACTIONS.length]!} Updated ${MODULES[mutationIndex % MODULES.length]!} (deltaSeq=${mutationIndex + 1}, status=${nextStatus}).`,
    at: new Date(BENCH_BASE_TIME_MS + (mutationIndex + 1) * 2_500).toISOString(),
    local: false,
  };

  const nextPanes = target.panes.map((p, idx) =>
    idx === 0 ? { ...p, status: nextStatus, updatedAt: BENCH_BASE_TIME_MS + (mutationIndex + 1) * 2_500 } : p
  );
  // Keep feed length constant on Space 0 so snapshot stays under SNAPSHOT_MAX_BYTES while still mutating meaningfully
  const nextFeed =
    spaceIdx === 0 && target.feed.length >= 150
      ? [...target.feed.slice(1), nextFeedItem]
      : [...target.feed, nextFeedItem];

  fixture.spaces[spaceIdx] = {
    ...target,
    status: nextStatus,
    summary: `Mutation #${mutationIndex + 1} (${nextStatus}) on ${target.label}`,
    panes: nextPanes,
    feed: nextFeed,
    updatedAt: BENCH_BASE_TIME_MS + (mutationIndex + 1) * 2_500,
  };
}

export function buildSyntheticPcm16Frame(
  sampleRate: number,
  durationMs: number,
  freqHz: number,
  frameIndex: number
): Uint8Array {
  const samples = Math.floor((sampleRate * durationMs) / 1000);
  const buf = new Uint8Array(samples * 2);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < samples; i++) {
    const t = (frameIndex * samples + i) / sampleRate;
    const sample = Math.round(Math.sin(2 * Math.PI * freqHz * t) * 12_000);
    view.setInt16(i * 2, sample, true);
  }
  return buf;
}
