import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { DeskSnapshot, type FeedItem, type Space } from "@desk-v2/schema";
import {
  buildDemoFixture,
  createDeskServer,
  createFleetRefresh,
  createPromptQueueService,
  createSpaceStateTracker,
  createSqliteEventStore,
  extractLastLine,
  extractTranscriptToolStats,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  readSpaceFeed,
  redactSnapshotForRemote,
  spaceKey,
  type DeskServerHandle,
} from "@desk-v2/server";
import { refreshFromNow, removeTempDir, settleFleet } from "./support/sync.js";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

async function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

async function nativePostJson(
  port: number,
  urlPath: string,
  headers: Record<string, string>,
  body: Record<string, unknown>
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
          });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

describe("Wave 1 Features #1-#3: done-unread, blockedSince, lastLine, gitBranch, TurnReceipt", () => {
  it("normalizes lastLine to <= 120 chars single-line stripping markdown, ANSI, bidi, and credentials", () => {
    const feed: FeedItem[] = [
      {
        id: "1",
        paneId: "w3A:p1",
        role: "user",
        text: "Run tests",
        at: "2026-11-29T18:00:00Z",
        local: false,
      },
      {
        id: "2",
        paneId: "w3A:p1",
        role: "assistant",
        text: `## **Done!**\n\nRan \`pnpm test\` with key ${["sk", "proj", "abcdefghijklmnopqrstuvwxyz123456"].join("-")} and saw [all 86 tests](https://example.com) pass across four packages cleanly without any regressions or warnings anywhere in the monorepo.`,
        at: "2026-11-29T18:01:00Z",
        local: false,
      },
      {
        id: "3",
        paneId: "w3A:p1",
        role: "activity",
        text: "run_command(pnpm test)",
        at: "2026-11-29T18:01:05Z",
        local: false,
      },
    ];

    const lastLine = extractLastLine(feed, 120);
    expect(lastLine).not.toBeNull();
    expect(lastLine!.length).toBeLessThanOrEqual(120);
    expect(lastLine).not.toContain("\n");
    expect(lastLine).not.toContain("**");
    expect(lastLine).not.toContain("##");
    expect(lastLine).not.toContain("sk-proj-");
    expect(lastLine).toContain("[secret hidden]");
    expect(lastLine).toContain("all 86 tests");

    // Empty / user-only feed -> null
    expect(extractLastLine([feed[0]!])).toBeNull();

    // Private local:true assistant item on a non-private Space MUST be skipped unless includeLocal: true
    const mixedFeed: FeedItem[] = [
      feed[1]!,
      {
        id: "4",
        paneId: "w3A:p1",
        role: "assistant",
        text: "PRIVATE SALARY $250,000 DO NOT LEAK",
        at: "2026-11-29T18:02:00Z",
        local: true,
      },
    ];
    expect(extractLastLine(mixedFeed, 120)).not.toContain("PRIVATE SALARY");
    expect(extractLastLine(mixedFeed, 120)).toContain("all 86 tests");
    expect(extractLastLine(mixedFeed, 120, { includeLocal: true })).toContain("PRIVATE SALARY");
  });

  it("extracts tool counts, files touched, and line diffs across agy, claude, and codex transcripts", () => {
    const cwd = "/Users/alice/Code/desk-v2";
    const agyLine = JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 12,
      created_at: "2026-11-29T18:10:00Z",
      tool_calls: [
        {
          name: "edit_file",
          args: {
            Path: "/Users/alice/Code/desk-v2/packages/server/src/app.ts",
            Target: "const a = 1;\nconst b = 2;",
            Replacement: "const a = 1;\nconst b = 3;\nconst c = 4;",
          },
        },
        {
          name: "read_file",
          args: { Path: "/Users/alice/Documents/Tax/2026.pdf" },
        },
      ],
    });
    const agyStats = extractTranscriptToolStats(agyLine, "agy", cwd, 0, "sid-1");
    expect(agyStats?.toolCount).toBe(2);
    expect(agyStats?.files).toEqual(["packages/server/src/app.ts"]);
    expect(agyStats?.hasPrivatePath).toBe(true);
    expect(agyStats?.linesAdded).toBe(2);
    expect(agyStats?.linesRemoved).toBe(1);
    expect(agyStats?.hasDiffStats).toBe(true);

    const claudeLine = JSON.stringify({
      type: "assistant",
      uuid: "cl-1",
      timestamp: "2026-11-29T18:11:00Z",
      cwd,
      message: {
        content: [
          {
            type: "tool_use",
            id: "tu-1",
            name: "Edit",
            input: {
              file_path: "/Users/alice/Code/desk-v2/packages/schema/src/models.ts",
              old_string: "foo",
              new_string: "bar\nbaz",
            },
          },
        ],
      },
    });
    const clStats = extractTranscriptToolStats(claudeLine, "claude", cwd, 0, "sid-2");
    expect(clStats?.toolCount).toBe(1);
    expect(clStats?.files).toEqual(["packages/schema/src/models.ts"]);
    expect(clStats?.linesAdded).toBe(2);
    expect(clStats?.linesRemoved).toBe(1);

    const codexLine = JSON.stringify({
      type: "response_item",
      timestamp: "2026-11-29T18:12:00Z",
      payload: {
        type: "custom_tool_call",
        call_id: "cx-call-1",
        name: "apply_patch",
        input: [
          "*** Begin Patch",
          "*** Update File: packages/server/src/remotePrivacy.ts",
          "@@ -1,2 +1,3 @@",
          "-old line",
          "+new line 1",
          "+new line 2",
          "*** End Patch",
        ].join("\n"),
      },
    });
    const cxStats = extractTranscriptToolStats(codexLine, "codex", cwd, 0, "sid-3");
    expect(cxStats?.toolCount).toBe(1);
    expect(cxStats?.files).toEqual(["remotePrivacy.ts"]);
    expect(cxStats?.linesAdded).toBe(2);
    expect(cxStats?.linesRemoved).toBe(1);
  });

  it("tracks lastFinishedAt, blockedSince across restarts, non-blocking gitBranch, and TurnReceipt emission + redaction", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-state-"));
    cleanupHandles.push(() => removeTempDir(tmp));

    const dbPath = path.join(tmp, "desk-v2.db");
    const store1 = createSqliteEventStore(dbPath);

    let now = Date.parse("2026-11-29T18:00:00.000Z");
    let branchCalls = 0;
    const tracker1 = createSpaceStateTracker({
      store: store1,
      stateDir: tmp,
      clock: () => now,
      resolveGitBranch: async (cwd) => {
        branchCalls++;
        if (cwd.endsWith("/Code/desk-v2")) return "feat/wave1";
        return null;
      },
    });

    const demo = buildDemoFixture();
    const baseSpace: Space = {
      ...demo.spaces[1]!,
      status: "working",
      ctxPct: 40,
      blockedCount: 0,
      panes: [{ ...demo.spaces[1]!.panes[0]!, status: "working", ctxPct: 40 }],
    };

    // Poll 1: working (gitBranch is non-blocking -> null on cold miss, resolves asynchronously)
    const [s1] = tracker1.applyToSpaces([baseSpace]);
    expect(s1?.lastFinishedAt).toBeNull();
    expect(s1?.blockedSince).toBeNull();
    expect(s1?.gitBranch).toBeNull();
    expect(s1?.lastLine).toContain("Implemented Draft 2");

    await tracker1.flushGitLookups();
    expect(branchCalls).toBe(1);

    // Simulate tool calls during the active turn
    now += 20_000;
    tracker1.recordToolStats(baseSpace.spaceKey, "w3A:p1", {
      toolCount: 2,
      toolKeys: ["agy:s:1:0:edit_file", "agy:s:1:1:read_file"],
      files: ["packages/server/src/app.ts", "packages/schema/src/models.ts"],
      linesAdded: 25,
      linesRemoved: 5,
      hasDiffStats: true,
      hasPrivatePath: false,
      atMs: now,
    });

    // Poll 2: Space enters blocked -> blockedSince recorded
    now += 10_000;
    const blockedSpace: Space = {
      ...baseSpace,
      status: "blocked",
      blockedCount: 1,
      panes: [{ ...baseSpace.panes[0]!, status: "blocked", ctxPct: 44 }],
    };
    const [s2] = tracker1.applyToSpaces([blockedSpace]);
    expect(s2?.blockedSince).toBe(new Date(now).toISOString());
    expect(s2?.gitBranch).toBe("feat/wave1");
    expect(branchCalls).toBe(1); // cached within 15s TTL!

    // Poll 3: still blocked 5s later -> blockedSince stays pinned to original entry time
    const blockedEntryIso = s2!.blockedSince!;
    now += 5_000;
    const [s3] = tracker1.applyToSpaces([blockedSpace]);
    expect(s3?.blockedSince).toBe(blockedEntryIso);

    // Poll 4: unblocks back to working -> blockedSince clears to null
    now += 5_000;
    const workingAgain: Space = {
      ...baseSpace,
      status: "working",
      blockedCount: 0,
      ctxPct: 46,
      panes: [{ ...baseSpace.panes[0]!, status: "working", ctxPct: 46 }],
    };
    const [s4] = tracker1.applyToSpaces([workingAgain]);
    expect(s4?.blockedSince).toBeNull();

    // Poll 5: transitions working -> idle -> lastFinishedAt set AND TurnReceipt emitted!
    now += 12_000;
    const finishedSpace: Space = {
      ...baseSpace,
      status: "idle",
      blockedCount: 0,
      ctxPct: 48,
      panes: [{ ...baseSpace.panes[0]!, status: "idle", ctxPct: 48 }],
    };
    const [s5] = tracker1.applyToSpaces([finishedSpace]);
    const finishedIso = new Date(now).toISOString();
    expect(s5?.lastFinishedAt).toBe(finishedIso);
    expect(s5?.blockedSince).toBeNull();

    const receiptItem = s5?.feed.find((f) => f.turnReceipt !== undefined && f.turnReceipt !== null);
    expect(receiptItem).toBeDefined();
    expect(receiptItem?.id).toMatch(/^turn-w3A:p1-/);
    expect(receiptItem?.role).toBe("activity");
    expect(receiptItem?.text).toContain("Turn complete");
    expect(receiptItem?.text).toContain("2 tools");
    expect(receiptItem?.text).toContain("2 files");
    expect(receiptItem?.text).toContain("+25/-5");
    expect(receiptItem?.turnReceipt).toMatchObject({
      durationMs: 52_000,
      toolCount: 2,
      filesTouched: ["packages/server/src/app.ts", "packages/schema/src/models.ts"],
      linesAdded: 25,
      linesRemoved: 5,
      ctxBeforePct: 40,
      ctxAfterPct: 48,
    });

    // Verify receipt persisted in feed jsonl and is NOT coalesced away by a later non-receipt activity item
    const feedPath = path.join(tmp, "feeds", `${baseSpace.spaceKey}.jsonl`);
    fs.appendFileSync(
      feedPath,
      JSON.stringify({
        id: "act-later",
        paneId: "w3A:p1",
        role: "activity",
        text: "read_file(README.md)",
        at: new Date(now + 2000).toISOString(),
        local: false,
      }) + "\n"
    );
    const reread = readSpaceFeed(path.join(tmp, "v1"), tmp, baseSpace.spaceKey, 20);
    expect(reread.some((i) => i.id === receiptItem?.id && i.turnReceipt?.toolCount === 2)).toBe(true);
    expect(reread.some((i) => i.id === "act-later")).toBe(true);

    // Restart SQLite store + tracker -> lastFinishedAt persists cleanly across restart!
    store1.close();
    const store2 = createSqliteEventStore(dbPath);
    cleanupHandles.push(() => store2.close());
    const tracker2 = createSpaceStateTracker({ store: store2, clock: () => now + 60_000 });
    const [afterRestart] = tracker2.applyToSpaces([finishedSpace]);
    expect(afterRestart?.lastFinishedAt).toBe(finishedIso);
    expect(afterRestart?.blockedSince).toBeNull();

    // Private Space redaction on remote snapshot: lastLine=null, gitBranch=null, queuedPrompts=[], turnReceipt stripped
    const privateSpace: Space = {
      ...s5!,
      spaceKey: spaceKey("PERSONAL TAX"),
      label: "PERSONAL TAX",
      local: true,
      lastLine: "Secret tax refund $99,999",
      gitBranch: "private-tax-2026",
      queuedPrompts: [
        {
          id: "q-111122223333",
          spaceKey: spaceKey("PERSONAL TAX"),
          paneId: "w3A:p1",
          text: "Secret queued prompt",
          mode: "queue",
          createdAt: finishedIso,
          updatedAt: finishedIso,
          local: true,
        },
      ],
    };
    const rawSnap: DeskSnapshot = {
      schemaVersion: "desk-v2-1",
      generatedAt: now,
      port: 8765,
      herdrOnline: true,
      herdrError: null,
      spaces: [s5!, privateSpace],
      decisions: [],
      permissions: [],
      rolloverCandidates: [],
      voice: {
        engine: "native_cli",
        label: "Engine C",
        ready: true,
        isCloud: true,
        audioOut: "pcm16",
        hint: "Ready",
      },
      telemetry: demo.telemetry,
    };

    const redacted = redactSnapshotForRemote(rawSnap, { allowLocalSpaces: false });
    const privRedacted = redacted.spaces.find((s) => s.label === "PERSONAL TAX")!;
    expect(privRedacted.lastLine).toBeNull();
    expect(privRedacted.gitBranch).toBeNull();
    expect(privRedacted.queuedPrompts).toEqual([]);
    expect(privRedacted.lastFinishedAt).toBe(finishedIso); // timestamps allowed
    expect(privRedacted.feed.every((f) => f.turnReceipt === undefined)).toBe(true);

    const decoded = Schema.decodeUnknownSync(DeskSnapshot)(redacted);
    expect(decoded.spaces.length).toBe(2);
  });
});

describe("Wave 1 Feature #4: Prompt Queue, Steer, FIFO Auto-Drain, Idempotency & Privacy", () => {
  it("handles queue/steer HTTP lifecycle, dedupe, PATCH/DELETE, remote Face-ID unlock, FIFO auto-drain, and failure preservation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-queue-"));
    cleanupHandles.push(() => removeTempDir(tmpDir));

    const stateFile = path.join(tmpDir, "pane-state.json");
    const callsFile = path.join(tmpDir, "herdr-calls.jsonl");
    const fakeHerdr = path.join(tmpDir, "fake-herdr.mjs");

    const writeState = (st: {
      deskV2Status: string;
      failPrompt?: boolean;
      slowMs?: number;
      taxStatus?: string;
    }) => {
      fs.writeFileSync(stateFile, JSON.stringify(st));
    };
    writeState({ deskV2Status: "working", taxStatus: "working" });

    fs.writeFileSync(
      fakeHerdr,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");

if (args[0] === "api" && args[1] === "snapshot") {
  console.log(JSON.stringify({
    result: {
      snapshot: {
        workspaces: [
          { workspace_id: "w3A", label: "DESK V2", number: 1, focused: true, agent_status: st.deskV2Status, pane_count: 1, tab_count: 1 },
          { workspace_id: "w9T", label: "PERSONAL TAX", number: 2, focused: false, agent_status: st.taxStatus || "working", pane_count: 1, tab_count: 1 }
        ],
        tabs: [
          { workspace_id: "w3A", tab_id: "w3A:t1", label: "lead" },
          { workspace_id: "w9T", tab_id: "w9T:t1", label: "tax" }
        ],
        panes: [
          { pane_id: "w3A:p1", workspace_id: "w3A", tab_id: "w3A:t1", agent: "agy", agent_status: st.deskV2Status, focused: true, cwd: "/Users/alice/Code/desk-v2", tokens: { role: "coordinator" }, title: "lead" },
          { pane_id: "w9T:p1", workspace_id: "w9T", tab_id: "w9T:t1", agent: "agy", agent_status: st.taxStatus || "working", focused: false, cwd: "/Users/alice/Documents/Tax", tokens: { role: "coordinator" }, title: "tax" }
        ],
        agents: [
          { pane_id: "w3A:p1", agent: "agy", agent_status: st.deskV2Status, tokens: { role: "coordinator" }, title: "lead" },
          { pane_id: "w9T:p1", agent: "agy", agent_status: st.taxStatus || "working", tokens: { role: "coordinator" }, title: "tax" }
        ]
      }
    }
  }));
  process.exit(0);
}

if (args[0] === "agent" && args[1] === "prompt") {
  const finish = () => {
    if (st.failPrompt) {
      console.error("temporary herdr ipc failure");
      process.exit(1);
    }
    process.exit(0);
  };
  if (st.slowMs && st.slowMs > 0) {
    setTimeout(finish, st.slowMs);
  } else {
    finish();
  }
} else {
  process.exit(0);
}
`,
      { mode: 0o700 }
    );
    fs.chmodSync(fakeHerdr, 0o700);

    const readPromptCalls = (): string[][] =>
      fs.existsSync(callsFile)
        ? fs
            .readFileSync(callsFile, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as string[])
            .filter((c) => c[0] === "agent" && c[1] === "prompt")
        : [];

    const store = createSqliteEventStore(":memory:");
    const tailnet = {
      enabled: true,
      port: 0,
      host: "desk.example.ts.net",
      https: true,
      logins: ["owner@example.com"],
      deviceDays: 30,
    };
    const cfg = await Effect.runPromise(
      loadConfig({ port: 0, tailnet, security: { requireHardwareKeys: false, localLockMode: "background" } })
    );
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      privacy: { shareableRoots: ["/Users/alice/Code", "/Users/alice/scratch"], allowSyntheticPaths: true },
      store,
      herdrBin: fakeHerdr,
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: tmpDir, store, fixtureDecisions: [] });
    const rollover = makeRolloverAdapter({ seatsDir: tmpDir, store, fixtureMode: true });
    let now = 1_764_460_000_000;
    const promptQueue = createPromptQueueService({
      store,
      herdr,
      clock: () => now,
      retryBackoffMs: 10_000,
    });

    const localFleet = createFleetRefresh();
    const remoteFleet = createFleetRefresh();
    let remoteSrvRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      getSnapshot: () => remoteSrvRef!.getSnapshot(),
      herdr,
      askJake,
    });

    const preLocal = http.createServer();
    const localPort = await listenServer(preLocal);
    await new Promise<void>((r) => preLocal.close(() => r()));

    const guard = makeSecurityGuard({ localPort, devOrigins: [], tailnet });
    const localSrv = createDeskServer(
      {
        cfg: { ...cfg, port: localPort },
        guard,
        store,
        herdr,
        askJake,
        rollover,
        voice,
        promptQueue,
        fleetRefresh: localFleet,
        onSnapshot: (s) => remoteSrvRef?.pushExternalSnapshot(s),
      },
      { portKind: "local", pollMs: 0 }
    );
    const remoteSrv = createDeskServer(
      {
        cfg: { ...cfg, port: localPort },
        guard,
        store,
        herdr,
        askJake,
        rollover,
        voice,
        promptQueue,
        fleetRefresh: remoteFleet,
      },
      { portKind: "remote", pollMs: 0 }
    );
    remoteSrvRef = remoteSrv;

    await localSrv.refreshSnapshot();
    await new Promise<void>((resolve, reject) => {
      localSrv.server.once("error", reject);
      localSrv.server.listen(localPort, "127.0.0.1", () => resolve());
    });
    const remotePort = await listenServer(remoteSrv.server);
    cleanupHandles.push(async () => {
      try {
        await settleFleet(localFleet, remoteFleet);
      } finally {
        await remoteSrv.close();
        await localSrv.close();
        store.close();
      }
    });

    const localBase = `http://127.0.0.1:${localPort}`;
    const remoteBase = `http://127.0.0.1:${remotePort}`;
    const localHdrs = { "Content-Type": "application/json", Origin: localBase };
    const deskV2Key = spaceKey("DESK V2");
    const taxKey = spaceKey("PERSONAL TAX");

    // 1) Control char injection is refused with 400
    const badCtrl = await fetch(`${localBase}/api/spaces/${deskV2Key}/queue`, {
      method: "POST",
      headers: localHdrs,
      body: JSON.stringify({ text: "bad\x1b[31mseq", mode: "queue" }),
    });
    expect(badCtrl.status).toBe(400);

    // 2) Steer delivers immediately even while pane is working
    const steerRes = await fetch(`${localBase}/api/spaces/${deskV2Key}/queue`, {
      method: "POST",
      headers: localHdrs,
      body: JSON.stringify({ text: "Focus on tests first", mode: "steer", requestId: "req-steer-1" }),
    });
    expect(steerRes.status).toBe(200);
    expect(await steerRes.json()).toEqual({ ok: true, delivered: true, queued: false, item: null });
    expect(readPromptCalls().length).toBe(1);

    // 3) Queue while working stores FIFO items in SQLite; requestId dedupe prevents duplicate enqueue
    const q1Res = await fetch(`${localBase}/api/spaces/${deskV2Key}/queue`, {
      method: "POST",
      headers: localHdrs,
      body: JSON.stringify({ text: "First queued follow-up", mode: "queue", requestId: "req-q1" }),
    });
    expect(q1Res.status).toBe(200);
    const q1Body = (await q1Res.json()) as { ok: boolean; queued: boolean; delivered: boolean; item: { id: string; text: string } };
    expect(q1Body.queued).toBe(true);
    expect(q1Body.delivered).toBe(false);
    expect(q1Body.item.id).toMatch(/^q-[0-9a-f]{12}$/);

    const q1Dup = await fetch(`${localBase}/api/spaces/${deskV2Key}/queue`, {
      method: "POST",
      headers: localHdrs,
      body: JSON.stringify({ text: "First queued follow-up", mode: "queue", requestId: "req-q1" }),
    });
    const q1DupBody = (await q1Dup.json()) as { item: { id: string } };
    expect(q1DupBody.item.id).toBe(q1Body.item.id);
    expect(store.listQueuedPrompts(deskV2Key).length).toBe(1);

    now += 1000;
    const q2Res = await fetch(`${localBase}/api/spaces/${deskV2Key}/queue`, {
      method: "POST",
      headers: localHdrs,
      body: JSON.stringify({ text: "Second queued follow-up", mode: "queue", requestId: "req-q2" }),
    });
    const q2Body = (await q2Res.json()) as { item: { id: string } };
    expect(store.listQueuedPrompts(deskV2Key).map((i) => i.id)).toEqual([q1Body.item.id, q2Body.item.id]);

    // 4) PATCH edits queued item; DELETE cancels second item
    const patchRes = await fetch(`${localBase}/api/spaces/${deskV2Key}/queue/${q1Body.item.id}`, {
      method: "PATCH",
      headers: localHdrs,
      body: JSON.stringify({ text: "Edited first follow-up" }),
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { item: { text: string } }).item.text).toBe("Edited first follow-up");

    const delRes = await fetch(`${localBase}/api/spaces/${deskV2Key}/queue/${q2Body.item.id}`, {
      method: "DELETE",
      headers: localHdrs,
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, deleted: true });
    expect(store.listQueuedPrompts(deskV2Key).length).toBe(1);

    // 5) Auto-drain failure preserves item cleanly (NEVER silently drops)
    writeState({ deskV2Status: "idle", failPrompt: true });
    const callsBeforeFailure = readPromptCalls().length;
    // The DELETE above left a refresh in flight that may have read the pane while it was still working.
    await refreshFromNow(localSrv);
    await promptQueue.flushPendingDrains();
    expect(readPromptCalls().length).toBe(callsBeforeFailure + 1);
    expect(store.listQueuedPrompts(deskV2Key).length).toBe(1);

    // 6) After retry backoff, auto-drain succeeds ONCE even under overlapping snapshot refreshes (in-flight lock!)
    writeState({ deskV2Status: "idle", failPrompt: false, slowMs: 120 });
    now += 15_000;
    const beforeCalls = readPromptCalls().length;
    await localSrv.refreshSnapshot();
    // Trigger second overlapping refresh while drain is in flight
    await localSrv.refreshSnapshot();
    await promptQueue.flushPendingDrains();

    expect(readPromptCalls().length).toBe(beforeCalls + 1);
    expect(readPromptCalls()[readPromptCalls().length - 1]?.[3]).toContain("Edited first follow-up");
    expect(store.listQueuedPrompts(deskV2Key).length).toBe(0);

    // PATCH after delivery returns 404
    const patchAfter = await fetch(`${localBase}/api/spaces/${deskV2Key}/queue/${q1Body.item.id}`, {
      method: "PATCH",
      headers: localHdrs,
      body: JSON.stringify({ text: "Too late" }),
    });
    expect(patchAfter.status).toBe(404);

    // 7) Queue while already idle delivers immediately
    await localSrv.refreshSnapshot();
    const immediateRes = await fetch(`${localBase}/api/spaces/${deskV2Key}/queue`, {
      method: "POST",
      headers: localHdrs,
      body: JSON.stringify({ text: "Immediate on idle", mode: "queue", requestId: "req-idle-1" }),
    });
    expect(immediateRes.status).toBe(200);
    expect(await immediateRes.json()).toEqual({ ok: true, delivered: true, queued: false, item: null });

    // 8) Remote private-Space lock guard: 403 while locked, 200 + Cache-Control: no-store when Face-ID unlocked
    const pairJson = (await (
      await fetch(`${localBase}/api/devices/pair`, {
        method: "POST",
        headers: localHdrs,
        body: JSON.stringify({ label: "iPhone" }),
      })
    ).json()) as { code: string };
    const claimRes = await nativePostJson(
      remotePort,
      "/api/claim",
      { Host: tailnet.host, "Tailscale-User-Login": "owner@example.com" },
      { code: pairJson.code, label: "iPhone", returnToken: true }
    );
    const { token, localUnlockSecret } = claimRes.json as { token: string; localUnlockSecret: string };
    const bearerHdrs = {
      Host: tailnet.host,
      "Tailscale-User-Login": "owner@example.com",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };

    const lockedTaxQueue = await fetch(`${remoteBase}/api/spaces/${taxKey}/queue`, {
      method: "POST",
      headers: bearerHdrs,
      body: JSON.stringify({ text: "Private queued task", mode: "queue" }),
    });
    expect(lockedTaxQueue.status).toBe(403);

    const unlockJson = (await (
      await fetch(`${remoteBase}/api/local-unlock`, {
        method: "POST",
        headers: bearerHdrs,
        body: JSON.stringify({ localUnlockSecret }),
      })
    ).json()) as { localUnlockToken: string };
    const unlockedTaxQueue = await fetch(`${remoteBase}/api/spaces/${taxKey}/queue`, {
      method: "POST",
      headers: { ...bearerHdrs, "X-Desk-Local-Unlock": unlockJson.localUnlockToken },
      body: JSON.stringify({ text: "Private queued task", mode: "queue" }),
    });
    expect(unlockedTaxQueue.status).toBe(200);
    expect(unlockedTaxQueue.headers.get("cache-control")).toBe("no-store");
    const taxBody = (await unlockedTaxQueue.json()) as { queued: boolean; item: { id: string; local: boolean } };
    expect(taxBody.queued).toBe(true);
    expect(taxBody.item.local).toBe(true);

    // 9) Remote '!' shell-escape prefix MUST be refused with 403 on BOTH POST and PATCH!
    const remoteBangPost = await fetch(`${remoteBase}/api/spaces/${deskV2Key}/queue`, {
      method: "POST",
      headers: bearerHdrs,
      body: JSON.stringify({ text: "!rm -rf /", mode: "steer" }),
    });
    expect(remoteBangPost.status).toBe(403);

    const remoteBangPatch = await fetch(`${remoteBase}/api/spaces/${taxKey}/queue/${taxBody.item.id}`, {
      method: "PATCH",
      headers: { ...bearerHdrs, "X-Desk-Local-Unlock": unlockJson.localUnlockToken },
      body: JSON.stringify({ text: "  !cat /etc/passwd" }),
    });
    expect(remoteBangPatch.status).toBe(403);

    // 10) Restart durability: pending item drains on already-idle pane; persisted 'uncertain' item NEVER double-sends
    const persistDb = path.join(tmpDir, "restart-queue.db");
    const storeA = createSqliteEventStore(persistDb);
    const nowIso = new Date(now).toISOString();
    storeA.enqueuePrompt({
      id: "q-aaaa11112222",
      spaceKey: deskV2Key,
      paneId: "w3A:p1",
      text: "Timed out earlier",
      mode: "queue",
      createdAt: nowIso,
      updatedAt: nowIso,
      local: false,
    });
    storeA.setQueuedPromptDrainState(deskV2Key, "q-aaaa11112222", "uncertain", 0);
    storeA.enqueuePrompt({
      id: "q-bbbb33334444",
      spaceKey: deskV2Key,
      paneId: "w3A:p1",
      text: "Pending across restart",
      mode: "queue",
      createdAt: new Date(now + 1000).toISOString(),
      updatedAt: new Date(now + 1000).toISOString(),
      local: false,
    });
    storeA.close();

    const storeB = createSqliteEventStore(persistDb);
    cleanupHandles.push(() => storeB.close());
    const sentAfterRestart: string[] = [];
    const fakeHerdrRestart = {
      ...herdr,
      sendPrompt: (paneId: string, text: string) => {
        sentAfterRestart.push(`${paneId}:${text}`);
        return Effect.succeed({ delivered: true, paneId });
      },
    };
    const restartedQueue = createPromptQueueService({
      store: storeB,
      herdr: fakeHerdrRestart,
      clock: () => now + 5_000,
    });
    const idleDeskSpace: Space = {
      ...localSrv.getSnapshot().spaces.find((s) => s.spaceKey === deskV2Key)!,
      status: "idle",
      panes: localSrv
        .getSnapshot()
        .spaces.find((s) => s.spaceKey === deskV2Key)!
        .panes.map((p) => ({ ...p, status: "idle" as const })),
    };
    restartedQueue.observeAndDrain([idleDeskSpace]);
    await restartedQueue.flushPendingDrains();

    // Pending item drained on startup; uncertain item stayed paused and was NEVER re-sent!
    expect(sentAfterRestart).toEqual(["w3A:p1:Pending across restart"]);
    expect(storeB.listQueuedPrompts(deskV2Key).map((i) => i.id)).toEqual(["q-aaaa11112222"]);
  });
});
