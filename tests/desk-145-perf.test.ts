import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  CAP_FEED_PATCH_TAIL_V1,
  CAP_LAZY_FEEDS_V1,
  CAP_SNAPSHOT_DELTA_V1,
  DESK_CAPABILITIES_HEADER,
  FeedPatchTail,
  TERMINAL_DIFF_CAPABILITY,
  WsSnapshotDeltaMessage,
  type DeskSnapshot,
  type FeedItem,
  type Pane,
  type Space,
  type TerminalReadResponse,
} from "@desk-v2/schema";
import {
  applySnapshotDelta,
  buildDemoFixture,
  buildTerminalWsPayload,
  clearFeedFileCache,
  clearPaneStatusCache,
  computeNextTerminalPollDelayMs,
  computeSnapshotDelta,
  createDeskServer,
  createQuotaBurnService,
  createSqliteEventStore,
  DEFAULT_FEED_READ_MAX_LINES,
  DEFAULT_TRANSCRIPT_WATCH_DEBOUNCE_MS,
  encodeClaudeProjectDirName,
  isTerminalCredentialsScrubbed,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeNativeFeedReader,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  parseDeskCapabilities,
  readFeedFileItems,
  readPaneStatusMap,
  redactTerminalForRemote,
  resolveStablePaneUpdatedAt,
  resolveStableSpaceUpdatedAt,
  TERMINAL_DIFF_MAX_CHANGED_LINE_RATIO,
  TERMINAL_WS_ACTIVE_POLL_MS,
  TERMINAL_WS_ACTIVE_WINDOW_MS,
  TERMINAL_WS_IDLE_POLL_MS,
  TERMINAL_WS_POST_INPUT_ECHO_MS,
  TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS,
  type DeskServerHandle,
  type HerdrAdapterApi,
} from "@desk-v2/server";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  clearFeedFileCache();
  clearPaneStatusCache();
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function makeFeed(spaceKey: string, count: number, padBytes = 1200, start = 1): FeedItem[] {
  const pad = "a".repeat(padBytes);
  return Array.from({ length: count }, (_, idx) => {
    const n = start + idx;
    return {
      id: `${spaceKey}-msg-${n}`,
      paneId: `w-${spaceKey}:p1`,
      role: n % 2 === 0 ? "assistant" : "user",
      text: `Turn ${n} in ${spaceKey}: ${pad}`,
      at: new Date(Date.UTC(2026, 11, 13, 12, 0, 0) + n * 1000).toISOString(),
      local: false,
    };
  });
}

function makeSpace(spaceKey: string, feed: FeedItem[], updatedAt = 1_797_000_000_000): Space {
  return {
    spaceKey,
    workspaceId: `w-${spaceKey}`,
    number: 1,
    label: spaceKey.toUpperCase(),
    isAthena: spaceKey === "athena",
    focused: true,
    status: "working",
    summary: "Working",
    checklist: [],
    checklistSource: "live",
    ctxPct: 40,
    activeOffload: null,
    paneCount: 1,
    tabCount: 1,
    openDecisionCount: 0,
    blockedCount: 0,
    local: false,
    primaryPaneId: `w-${spaceKey}:p1`,
    panes: [
      {
        paneId: `w-${spaceKey}:p1`,
        workspaceId: `w-${spaceKey}`,
        tabId: `t-${spaceKey}`,
        title: `${spaceKey} lead`,
        agent: "agy",
        status: "working",
        role: "coordinator",
        cwd: `/Users/alice/code/${spaceKey}`,
        model: "gemini-4-neon",
        effort: "xhigh",
        ctxPct: 40,
        quota5h: 12,
        quotaWk: 18,
        local: false,
        focused: true,
        updatedAt,
      },
    ],
    feed,
    artifacts: [],
    updatedAt,
    lastLine: feed[feed.length - 1]?.text.slice(0, 80) ?? null,
    gitBranch: "main",
    queuedPrompts: [],
  };
}

function makeSnapshot(spaces: Space[], generatedAt = 1_797_000_000_000): DeskSnapshot {
  return {
    schemaVersion: "desk-v2-1",
    generatedAt,
    port: 8765,
    portKind: "local",
    herdrOnline: true,
    herdrError: null,
    spaces,
    decisions: [],
    permissions: [],
    rolloverCandidates: [],
    voice: {
      engine: "native_cli",
      label: "Voice ready",
      ready: true,
      isCloud: false,
      audioOut: "pcm16",
      hint: "Ready",
    },
    telemetry: {
      updatedAt: generatedAt,
      machines: [],
      gcpBurst: {
        configured: false,
        running: 0,
        stopped: 0,
        hourlyUsd: 0,
        mtdUsd: 0,
        capUsd: 0,
        error: null,
        ageS: null,
      },
      quotas: [],
      licences: [],
      tokenDays: [],
      weeklyTotalTokens: 0,
      ledgerReason: null,
    },
    reviewQueue: { openCount: 0, highPriorityCount: 0, items: [] },
    security: { localLockMode: "off", requireBiometricStepUp: false, revision: 1 },
  };
}

describe("Desk v1.4.5 Perf (Track 2 — desk-server)", () => {
  describe("1. feed-patch-tail-v1 wire contract & streaming delta reduction", () => {
    it("parses feed-patch-tail-v1 capability from header and query params and defaults to false", () => {
      expect(parseDeskCapabilities().feedPatchTail).toBe(false);
      expect(
        parseDeskCapabilities({ [DESK_CAPABILITIES_HEADER]: CAP_SNAPSHOT_DELTA_V1 }).feedPatchTail
      ).toBe(false);
      expect(
        parseDeskCapabilities({
          [DESK_CAPABILITIES_HEADER]: `${CAP_SNAPSHOT_DELTA_V1}, ${CAP_FEED_PATCH_TAIL_V1}`,
        })
      ).toEqual({ snapshotDelta: true, lazyFeeds: false, feedPatchTail: true });
      expect(
        parseDeskCapabilities(
          undefined,
          new URLSearchParams(`caps=${CAP_SNAPSHOT_DELTA_V1},${CAP_LAZY_FEEDS_V1},${CAP_FEED_PATCH_TAIL_V1}`)
        )
      ).toEqual({ snapshotDelta: true, lazyFeeds: true, feedPatchTail: true });
    });

    it("emits tiny feedPatchTail deltas for in-place streaming edit, tool-call replacement, sliding window + tail edit, and tail deletion — while v1.4.4 clients fall back to feedReplace", () => {
      const baseFeed = makeFeed("athena", 150, 1250, 1);
      const prev = makeSnapshot([makeSpace("athena", baseFeed)]);

      // Case A: In-place streaming edit on last item (~202 KB feed -> < 2 KB delta!)
      const editedFeed = [
        ...baseFeed.slice(0, 149),
        { ...baseFeed[149]!, text: "Streaming update token #42 completed cleanly." },
      ];
      const nextEdited = makeSnapshot([makeSpace("athena", editedFeed, 1_797_000_001_000)], 1_797_000_001_000);

      const legacyDiff = computeSnapshotDelta(prev, nextEdited, { baseSeq: 1, seq: 2 });
      expect(legacyDiff.hasChanges).toBe(true);
      expect(legacyDiff.delta?.updatedSpaces?.[0]?.feedPatchTail).toBeUndefined();
      expect(legacyDiff.delta?.updatedSpaces?.[0]?.feedReplace).toHaveLength(150);
      const legacyDeltaBytes = Buffer.byteLength(JSON.stringify(legacyDiff.delta), "utf8");

      const patchDiff = computeSnapshotDelta(prev, nextEdited, {
        baseSeq: 1,
        seq: 2,
        feedPatchTail: true,
      });
      expect(patchDiff.hasChanges).toBe(true);
      expect(patchDiff.delta).not.toBeNull();
      expect(Schema.decodeUnknownEither(WsSnapshotDeltaMessage)(patchDiff.delta!)._tag).toBe("Right");
      const sdA = patchDiff.delta!.updatedSpaces![0]!;
      expect(sdA.feedReplace).toBeUndefined();
      expect(sdA.feedAppend).toBeUndefined();
      expect(sdA.feedPatchTail).toEqual({
        dropCount: 1,
        items: [editedFeed[149]!],
      });
      expect(Schema.decodeUnknownEither(FeedPatchTail)(sdA.feedPatchTail!)._tag).toBe("Right");
      expect(applySnapshotDelta(prev, patchDiff.delta!)).toEqual(nextEdited);

      const patchDeltaBytes = Buffer.byteLength(JSON.stringify(patchDiff.delta), "utf8");
      console.log(
        `[desk-145-perf streaming delta benchmark] v1.4.4 feedReplace=${legacyDeltaBytes}B (~${(
          legacyDeltaBytes / 1024
        ).toFixed(1)} KB) -> v1.4.5 feedPatchTail=${patchDeltaBytes}B (${(
          (1 - patchDeltaBytes / legacyDeltaBytes) *
          100
        ).toFixed(2)}% reduction)`
      );
      expect(legacyDeltaBytes).toBeGreaterThan(190_000);
      expect(patchDeltaBytes).toBeLessThan(2_000);

      // Case B: Activity chip replaced by assistant reply + new activity chip
      const withActPrev = makeSnapshot([
        makeSpace("athena", [
          ...baseFeed.slice(0, 149),
          {
            id: "act-150",
            paneId: "w-athena:p1",
            role: "activity",
            text: "read_file(wsUpgrade.ts)",
            at: "2026-12-13T12:05:00.000Z",
            local: false,
          },
        ]),
      ]);
      const withActNext = makeSnapshot([
        makeSpace("athena", [
          ...baseFeed.slice(0, 149),
          {
            id: "asst-150",
            paneId: "w-athena:p1",
            role: "assistant",
            text: "Checked wsUpgrade.ts and found the delta flood.",
            at: "2026-12-13T12:05:01.000Z",
            local: false,
          },
          {
            id: "act-151",
            paneId: "w-athena:p1",
            role: "activity",
            text: "edit_file(snapshotDelta.ts)",
            at: "2026-12-13T12:05:02.000Z",
            local: false,
          },
        ]),
      ]);
      const actDiff = computeSnapshotDelta(withActPrev, withActNext, {
        baseSeq: 2,
        seq: 3,
        feedPatchTail: true,
      });
      expect(actDiff.delta?.updatedSpaces?.[0]?.feedPatchTail?.dropCount).toBe(1);
      expect(actDiff.delta?.updatedSpaces?.[0]?.feedPatchTail?.items).toHaveLength(2);
      expect(applySnapshotDelta(withActPrev, actDiff.delta!)).toEqual(withActNext);

      // Case C: Sliding window (oldest item evicted) + tail edit at the same time
      const slidFeed = [
        ...baseFeed.slice(1, 149),
        { ...baseFeed[149]!, text: "Edited penultimate item during slide" },
        {
          id: "athena-msg-151",
          paneId: "w-athena:p1",
          role: "assistant" as const,
          text: "Brand new message 151",
          at: "2026-12-13T12:06:00.000Z",
          local: false,
        },
      ];
      const nextSlid = makeSnapshot([makeSpace("athena", slidFeed)]);
      const slidDiff = computeSnapshotDelta(prev, nextSlid, {
        baseSeq: 3,
        seq: 4,
        feedPatchTail: true,
      });
      expect(slidDiff.delta?.updatedSpaces?.[0]?.feedPatchTail).toEqual({
        dropCount: 1,
        items: slidFeed.slice(-2),
        windowCap: 150,
      });
      expect(applySnapshotDelta(prev, slidDiff.delta!)).toEqual(nextSlid);

      // Case D: Tail deletion (coalesced/removed trailing item)
      const shrunkFeed = baseFeed.slice(0, 148);
      const nextShrunk = makeSnapshot([makeSpace("athena", shrunkFeed)]);
      const shrunkDiff = computeSnapshotDelta(prev, nextShrunk, {
        baseSeq: 4,
        seq: 5,
        feedPatchTail: true,
      });
      expect(shrunkDiff.delta?.updatedSpaces?.[0]?.feedPatchTail).toEqual({
        dropCount: 2,
        items: [],
      });
      expect(applySnapshotDelta(prev, shrunkDiff.delta!)).toEqual(nextShrunk);
    });

    it("delivers <2 KB feedPatchTail frames over live /api/ws for capable clients and feedReplace for v1.4.4 clients", async () => {
      const tmp = makeTempDir("desk-145-ws-patch-");
      const store = createSqliteEventStore(":memory:");
      const cfg = await Effect.runPromise(
        loadConfig({
          port: 0,
          stateDir: tmp,
          deskV1StateDir: tmp,
          seatsDir: tmp,
          scratchDir: tmp,
        })
      );
      const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
      const baseFixture = buildDemoFixture();
      const heavyFeed = makeFeed("athena", 150, 1250, 1);
      const fixture = {
        ...baseFixture,
        spaces: [makeSpace("athena", heavyFeed)],
        permissions: [],
        decisions: [],
      };
      const herdr = makeHerdrAdapter({
        deskV1StateDir: tmp,
        seatsDir: tmp,
        scratchDir: tmp,
        userName: "Tester",
        store,
        fixture,
      });
      const askJake = makeAskJakeAdapter({ deskV1StateDir: tmp, store, fixtureDecisions: [] });
      const rollover = makeRolloverAdapter({ seatsDir: tmp, store, fixtureMode: true });
      let srvRef: DeskServerHandle | null = null;
      const voice = makeVoiceService({
        cfg: cfg.voice,
        userName: "Tester",
        stateDir: tmp,
        getSnapshot: () => srvRef!.getSnapshot(),
        herdr,
        askJake,
      });
      const srv = createDeskServer(
        { cfg, guard, store, herdr, askJake, rollover, voice },
        { portKind: "local", pollMs: 0, wsHeartbeatMs: 0 }
      );
      srvRef = srv;
      cleanups.push(async () => {
        await srv.close();
        store.close();
      });
      await srv.refreshSnapshot();
      const port = await listenServer(srv.server);
      const origin = `http://127.0.0.1:${port}`;

      const collect = (ws: WebSocket) => {
        const msgs: Array<{ bytes: number; parsed: Record<string, unknown> }> = [];
        ws.on("message", (raw) => {
          const text = raw.toString("utf8");
          msgs.push({ bytes: Buffer.byteLength(text, "utf8"), parsed: JSON.parse(text) });
        });
        return {
          msgs,
          waitForCount: (n: number) =>
            new Promise<void>((resolve, reject) => {
              const t = setTimeout(() => reject(new Error(`Timeout waiting for ${n} msgs`)), 3000);
              const check = () => {
                if (msgs.length >= n) {
                  clearTimeout(t);
                  resolve();
                } else {
                  setTimeout(check, 10);
                }
              };
              check();
            }),
        };
      };

      const v144Ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?caps=${CAP_SNAPSHOT_DELTA_V1}`, {
        headers: { Origin: origin },
      });
      const v145Ws = new WebSocket(
        `ws://127.0.0.1:${port}/api/ws?caps=${CAP_SNAPSHOT_DELTA_V1},${CAP_FEED_PATCH_TAIL_V1}`,
        { headers: { Origin: origin } }
      );
      cleanups.push(() => v144Ws.terminate(), () => v145Ws.terminate());
      const c144 = collect(v144Ws);
      const c145 = collect(v145Ws);
      await Promise.all([c144.waitForCount(1), c145.waitForCount(1)]);

      // Simulate in-place streaming edit on the tail feed item
      const initSnap = srv.getSnapshot();
      const updatedFeed = [
        ...initSnap.spaces[0]!.feed.slice(0, 149),
        { ...initSnap.spaces[0]!.feed[149]!, text: "Live streamed delta edit #1" },
      ];
      srv.pushExternalSnapshot({
        ...initSnap,
        generatedAt: Date.now() + 1000,
        spaces: [{ ...initSnap.spaces[0]!, feed: updatedFeed }],
      });
      await Promise.all([c144.waitForCount(2), c145.waitForCount(2)]);

      const msg144 = c144.msgs[1]!;
      const msg145 = c145.msgs[1]!;
      expect(msg144.bytes).toBeGreaterThan(190_000);
      expect(msg145.parsed.type).toBe("snapshot_delta");
      expect(msg145.bytes).toBeLessThan(2_000);
      const applied = applySnapshotDelta(
        c145.msgs[0]!.parsed.snapshot as DeskSnapshot,
        msg145.parsed as unknown as WsSnapshotDeltaMessage
      );
      expect(applied.spaces[0]!.feed[149]!.text).toBe("Live streamed delta edit #1");
    });
  });

  describe("2. Incremental readFeedFileItems, O(1) Claude lookup, status cache & debounce", () => {
    it("reads newly appended byte slices incrementally, handles partial lines safely, resets on truncation/inode change, and bounds tail window", () => {
      expect(DEFAULT_FEED_READ_MAX_LINES).toBe(300);
      expect(DEFAULT_TRANSCRIPT_WATCH_DEBOUNCE_MS).toBeGreaterThanOrEqual(150);
      expect(DEFAULT_TRANSCRIPT_WATCH_DEBOUNCE_MS).toBeLessThanOrEqual(200);

      const tmp = makeTempDir("desk-145-inc-feed-");
      const feedPath = path.join(tmp, "athena.jsonl");

      // Write 2 initial lines
      fs.writeFileSync(
        feedPath,
        JSON.stringify({ id: "m1", role: "user", text: "Hello", at: "2026-12-13T10:00:00Z", local: false, _s: 1 }) +
          "\n" +
          JSON.stringify({ id: "m2", role: "assistant", text: "World", at: "2026-12-13T10:00:01Z", local: false, _s: 1 }) +
          "\n"
      );
      const first = readFeedFileItems(feedPath, 5, { trustedNative: true });
      expect(first.map((i) => i.id)).toEqual(["m1", "m2"]);

      // Unchanged file returns exact same cached array reference
      const second = readFeedFileItems(feedPath, 5, { trustedNative: true });
      expect(second).toBe(first);

      // Append a half-written partial JSONL line (no trailing newline yet) -> never corrupts or drops prior items
      fs.appendFileSync(feedPath, '{"id":"m3","role":"assistant","text":"Par');
      const partial = readFeedFileItems(feedPath, 5, { trustedNative: true });
      expect(partial.map((i) => i.id)).toEqual(["m1", "m2"]);

      // Complete the partial line + add m4
      fs.appendFileSync(
        feedPath,
        'tial complete","at":"2026-12-13T10:00:02Z","local":false,"_s":1}\n' +
          JSON.stringify({ id: "m4", role: "assistant", text: "Fourth", at: "2026-12-13T10:00:03Z", local: false, _s: 1 }) +
          "\n"
      );
      const completed = readFeedFileItems(feedPath, 5, { trustedNative: true });
      expect(completed.map((i) => i.id)).toEqual(["m1", "m2", "m3", "m4"]);
      expect(completed[2]!.text).toBe("Partial complete");

      // Appending beyond maxLines=5 trims cleanly to last 5
      fs.appendFileSync(
        feedPath,
        JSON.stringify({ id: "m5", role: "user", text: "Five", at: "2026-12-13T10:00:04Z", local: false, _s: 1 }) +
          "\n" +
          JSON.stringify({ id: "m6", role: "assistant", text: "Six", at: "2026-12-13T10:00:05Z", local: false, _s: 1 }) +
          "\n"
      );
      const bounded = readFeedFileItems(feedPath, 5, { trustedNative: true });
      expect(bounded.map((i) => i.id)).toEqual(["m2", "m3", "m4", "m5", "m6"]);

      // Truncation (smaller file, same inode) re-reads cleanly
      fs.writeFileSync(
        feedPath,
        JSON.stringify({ id: "trunc-1", role: "assistant", text: "Truncated", at: "2026-12-13T10:01:00Z", local: false, _s: 1 }) +
          "\n"
      );
      const afterTrunc = readFeedFileItems(feedPath, 5, { trustedNative: true });
      expect(afterTrunc.map((i) => i.id)).toEqual(["trunc-1"]);

      // Inode rotation (atomic rename) re-reads cleanly even if new file is larger
      const rotatedTmp = `${feedPath}.rot`;
      fs.writeFileSync(
        rotatedTmp,
        JSON.stringify({ id: "rot-1", role: "assistant", text: "Rotated line 1", at: "2026-12-13T10:02:00Z", local: false, _s: 1 }) +
          "\n" +
          JSON.stringify({ id: "rot-2", role: "assistant", text: "Rotated line 2", at: "2026-12-13T10:02:01Z", local: false, _s: 1 }) +
          "\n"
      );
      fs.renameSync(rotatedTmp, feedPath);
      const afterRotate = readFeedFileItems(feedPath, 5, { trustedNative: true });
      expect(afterRotate.map((i) => i.id)).toEqual(["rot-1", "rot-2"]);

      // External/untrusted feed ALWAYS redacts credentials even if `_s: 1` is forged
      const extPath = path.join(tmp, "legacy.jsonl");
      const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
      fs.writeFileSync(
        extPath,
        JSON.stringify({ id: "ext-1", role: "assistant", text: `TOKEN=${secret}`, at: "2026-12-13T10:03:00Z", local: false, _s: 1 }) +
          "\n"
      );
      const extItems = readFeedFileItems(extPath, 5, { trustedNative: false });
      expect(extItems[0]!.text).not.toContain(secret);
      expect(extItems[0]!.text).toContain("[secret hidden]");
    });

    it("uses O(1) encodeClaudeProjectDirName lookup in both feedReader and quotaBurn even with hundreds of sibling project dirs", async () => {
      const tmp = makeTempDir("desk-145-claude-o1-");
      const home = path.join(tmp, "home");
      const stateDir = path.join(tmp, "state");
      const v1Dir = path.join(tmp, "v1");
      const projectsDir = path.join(home, ".claude", "projects");
      fs.mkdirSync(projectsDir, { recursive: true });

      // Create 700 decoy project dirs (exceeds old quotaBurn 600-entry walk limit!)
      for (let i = 0; i < 700; i++) {
        fs.mkdirSync(path.join(projectsDir, `-Users-alice-decoy-${String(i).padStart(4, "0")}`));
      }

      const targetCwd = "/Users/alice/Code/sample-project";
      const encoded = encodeClaudeProjectDirName(targetCwd)!;
      const targetDir = path.join(projectsDir, encoded);
      fs.mkdirSync(targetDir, { recursive: true });

      const sid = "claude-o1-session-42";
      const nowIso = new Date().toISOString();
      const transcriptPath = path.join(targetDir, `${sid}.jsonl`);
      fs.writeFileSync(
        transcriptPath,
        JSON.stringify({
          type: "user",
          uuid: "u-1",
          timestamp: nowIso,
          cwd: targetCwd,
          message: { role: "user", content: "Check O(1) lookup" },
        }) +
          "\n" +
          JSON.stringify({
            type: "assistant",
            uuid: "a-1",
            timestamp: nowIso,
            cwd: targetCwd,
            message: {
              id: "msg-1",
              role: "assistant",
              content: [{ type: "text", text: "Found via encoded project dir!" }],
              usage: { input_tokens: 1500, output_tokens: 500, cache_creation_input_tokens: 0 },
            },
          }) +
          "\n"
      );

      const store = createSqliteEventStore(":memory:");
      cleanups.push(() => store.close());

      const reader = makeNativeFeedReader({ stateDir, deskV1StateDir: v1Dir, store, homeDir: home });
      const wrote = await reader.syncFromPanes([
        {
          spaceKey: "vg",
          paneId: "w1:p1",
          agent: "claude",
          sessionId: sid,
          cwd: targetCwd,
          local: false,
        },
      ]);
      expect(wrote).toBe(true);
      const writtenFeed = readFeedFileItems(reader.getFeedPath("vg"), 20, { trustedNative: true });
      expect(writtenFeed.some((i) => i.text.includes("Found via encoded project dir!"))).toBe(true);

      const burnSvc = createQuotaBurnService({ deskV1StateDir: v1Dir, homeDir: home });
      const claudeSpace: Space = {
        ...makeSpace("vg", []),
        panes: [
          {
            ...makeSpace("vg", []).panes[0]!,
            paneId: "w1:p1",
            agent: "claude",
            cwd: targetCwd,
          },
        ],
      };
      const burn = await burnSvc.refreshNow([claudeSpace], [], new Map([["w1:p1", sid]]));
      expect(burn.totalTokens5h).toBe(2000);
      expect(burn.spaces[0]!.tokens5h).toBe(2000);
    });

    it("filters and caches pane status files by activePaneIds in readPaneStatusMap", () => {
      const tmp = makeTempDir("desk-145-status-cache-");
      const agyDir = path.join(tmp, "agy-status");
      fs.mkdirSync(agyDir, { recursive: true });
      fs.writeFileSync(
        path.join(agyDir, "w1_p1.json"),
        JSON.stringify({ pane_id: "w1:p1", model: "gemini-4-neon", ctx_pct: 25, updated_at: 1_797_000_000 })
      );
      fs.writeFileSync(
        path.join(agyDir, "w99_p9.json"),
        JSON.stringify({ pane_id: "w99:p9", model: "gemini-4-neon", ctx_pct: 90, updated_at: 1_797_000_000 })
      );

      const activeOnly = readPaneStatusMap(tmp, new Set(["w1:p1"]));
      expect(activeOnly.has("w1:p1")).toBe(true);
      expect(activeOnly.has("w99:p9")).toBe(false);
      expect(activeOnly.get("w1:p1")?.ctxPct).toBe(25);

      const cachedHit = readPaneStatusMap(tmp, new Set(["w1:p1"]));
      expect(cachedHit.get("w1:p1")).toBe(activeOnly.get("w1:p1"));
    });
  });

  describe("3. Adaptive terminal polling, idle short-circuit, >65% line-diff short-circuit, and redaction parity", () => {
    it("computes adaptive 80ms active / 300ms idle polling cadence and backs off under backpressure", () => {
      expect(TERMINAL_WS_ACTIVE_POLL_MS).toBe(80);
      expect(TERMINAL_WS_IDLE_POLL_MS).toBeGreaterThanOrEqual(250);
      expect(TERMINAL_WS_IDLE_POLL_MS).toBeLessThanOrEqual(350);
      expect(TERMINAL_WS_POST_INPUT_ECHO_MS).toBe(40);

      expect(
        computeNextTerminalPollDelayMs({
          nowMs: 10_000,
          lastActivityAtMs: 0,
          outputChanged: false,
          backpressured: false,
        })
      ).toBe(TERMINAL_WS_IDLE_POLL_MS);

      expect(
        computeNextTerminalPollDelayMs({
          nowMs: 10_000,
          lastActivityAtMs: 9_200,
          outputChanged: false,
          backpressured: false,
        })
      ).toBe(TERMINAL_WS_ACTIVE_POLL_MS);

      expect(
        computeNextTerminalPollDelayMs({
          nowMs: 10_000 + TERMINAL_WS_ACTIVE_WINDOW_MS + 1,
          lastActivityAtMs: 10_000,
          outputChanged: false,
          backpressured: false,
        })
      ).toBe(TERMINAL_WS_IDLE_POLL_MS);

      expect(
        computeNextTerminalPollDelayMs({
          nowMs: 10_000,
          lastActivityAtMs: 9_900,
          outputChanged: true,
          backpressured: true,
        })
      ).toBe(TERMINAL_WS_IDLE_POLL_MS);
    });

    it("short-circuits terminalLineDiff to a full frame when >65% of lines changed", () => {
      expect(TERMINAL_DIFF_MAX_CHANGED_LINE_RATIO).toBe(0.65);
      const prevLines = Array.from({ length: 100 }, (_, i) => `line-${i}: stable content`);
      // 66 lines changed (> 65%), even with tiny line text so diffBytes would otherwise be < 70%
      const nextLines = prevLines.map((line, i) => (i < 66 ? `x${i}` : line));
      const payload = buildTerminalWsPayload({
        paneId: "w1:p1",
        format: "text",
        source: "visible",
        capturedAt: 1000,
        prevLines,
        nextLines,
        nextText: nextLines.join("\n"),
        baseSeq: 1,
        seq: 2,
      });
      expect(payload.kind).toBe("full");
    });

    it("echoes terminal input rapidly via 40ms post-input follow-up and short-circuits identical idle reads", async () => {
      const tmp = makeTempDir("desk-145-term-echo-");
      const store = createSqliteEventStore(":memory:");
      const cfg = await Effect.runPromise(
        loadConfig({ port: 0, stateDir: tmp, deskV1StateDir: tmp, seatsDir: tmp, scratchDir: tmp })
      );
      const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
      const fixture = buildDemoFixture();
      const paneId = fixture.spaces[0]!.primaryPaneId!;
      const screenPrefix = Array.from({ length: 19 }, (_, i) => `log line ${i}: steady output`).join("\n");
      let screen = `${screenPrefix}\nprompt> `;
      const baseHerdr = makeHerdrAdapter({
        deskV1StateDir: tmp,
        seatsDir: tmp,
        scratchDir: tmp,
        userName: "Tester",
        store,
        fixture,
      });
      const herdr: HerdrAdapterApi = {
        ...baseHerdr,
        readPaneTerminal(pid, opts) {
          if (pid === paneId) {
            return Effect.succeed({
              ok: true,
              paneId: pid,
              lines: screen,
              local: false,
              format: opts?.format ?? "ansi",
              source: opts?.source ?? "visible",
            } satisfies TerminalReadResponse);
          }
          return baseHerdr.readPaneTerminal(pid, opts);
        },
        sendTerminalInput(pid, input) {
          // Simulate PTY echoing keystrokes 15ms after input arrives (so immediate read misses it, 40ms echo catches it!)
          setTimeout(() => {
            screen = `${screenPrefix}\nprompt> ${input.text ?? ""}`;
          }, 15);
          return Effect.succeed({ ok: true, paneId: pid });
        },
      };
      const askJake = makeAskJakeAdapter({ deskV1StateDir: tmp, store, fixtureDecisions: [] });
      const rollover = makeRolloverAdapter({ seatsDir: tmp, store, fixtureMode: true });
      let srvRef: DeskServerHandle | null = null;
      const voice = makeVoiceService({
        cfg: cfg.voice,
        userName: "Tester",
        stateDir: tmp,
        getSnapshot: () => srvRef!.getSnapshot(),
        herdr,
        askJake,
      });
      const srv = createDeskServer(
        { cfg, guard, store, herdr, askJake, rollover, voice },
        { portKind: "local", pollMs: 0, wsHeartbeatMs: 0 }
      );
      srvRef = srv;
      cleanups.push(async () => {
        await srv.close();
        store.close();
      });
      await srv.refreshSnapshot();
      const port = await listenServer(srv.server);
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/api/terminal/${encodeURIComponent(paneId)}/ws?caps=${TERMINAL_DIFF_CAPABILITY}`,
        { headers: { Origin: `http://127.0.0.1:${port}` } }
      );
      cleanups.push(() => ws.terminate());

      const waitMsg = (pred: (m: Record<string, unknown>) => boolean, timeoutMs = 2000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const t = setTimeout(() => {
            ws.off("message", onMsg);
            reject(new Error("timeout waiting for terminal ws message"));
          }, timeoutMs);
          const onMsg = (raw: WebSocket.RawData) => {
            const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
            if (pred(parsed)) {
              clearTimeout(t);
              ws.off("message", onMsg);
              resolve(parsed);
            }
          };
          ws.on("message", onMsg);
        });

      await waitMsg((m) => m.type === "terminal" && m.seq === 1);

      const started = Date.now();
      const echoPromise = waitMsg(
        (m) =>
          (m.type === "frame_diff" || m.type === "terminal") &&
          JSON.stringify(m).includes("hello-echo"),
        500
      );
      ws.send(JSON.stringify({ type: "input", text: "hello-echo" }));
      const echoMsg = await echoPromise;
      const elapsedMs = Date.now() - started;
      expect(echoMsg.type).toBe("frame_diff");
      // Must arrive well before the old flat 250ms poll cadence!
      expect(elapsedMs).toBeLessThan(200);
    });

    it("preserves credential redaction on both local and remote terminal reads while skipping duplicate hideCredentials on scrubbed responses", async () => {
      const tmp = makeTempDir("desk-145-cred-parity-");
      const store = createSqliteEventStore(":memory:");
      cleanups.push(() => store.close());
      const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
      const baseFixture = buildDemoFixture();
      const paneId = baseFixture.spaces[0]!.primaryPaneId!;
      const herdr = makeHerdrAdapter({
        deskV1StateDir: tmp,
        seatsDir: tmp,
        scratchDir: tmp,
        userName: "Tester",
        store,
        fixture: {
          ...baseFixture,
          terminals: { [paneId]: `\x1b[33mAPI_KEY=${secret}\x1b[0m` },
        },
      });

      const localRead = await Effect.runPromise(herdr.readPaneTerminal(paneId, { format: "ansi" }));
      expect(localRead.ok).toBe(true);
      expect(localRead.lines).not.toContain(secret);
      expect(localRead.lines).toContain("[secret hidden]");
      expect(isTerminalCredentialsScrubbed(localRead)).toBe(true);

      // Already-scrubbed response passes through redactTerminalForRemote by reference (no duplicate regex scan)
      const remoteSameRef = redactTerminalForRemote(localRead, false);
      expect(remoteSameRef).toBe(localRead);

      // Unscrubbed external/mock response is still redacted defensively
      const unscrubbed: TerminalReadResponse = {
        ok: true,
        paneId,
        lines: `KEY=${secret}`,
        local: false,
      };
      const scrubbedRemote = redactTerminalForRemote(unscrubbed, false);
      expect(scrubbedRemote.lines).not.toContain(secret);
      expect(scrubbedRemote.lines).toContain("[secret hidden]");
    });
  });

  describe("4. Stable updatedAt in herdr & deflate level 1", () => {
    it("carries forward pane.updatedAt and space.updatedAt when semantic fields are unchanged and updates them on change", () => {
      const baseSpace = makeSpace("athena", makeFeed("athena", 2, 40), 1_797_000_000_000);
      const basePane: Pane = baseSpace.panes[0]!;

      const samePane: Pane = { ...basePane, updatedAt: 1_797_000_050_000 };
      expect(resolveStablePaneUpdatedAt(basePane, samePane, undefined, 1_797_000_050_000)).toBe(
        1_797_000_000_000
      );

      const changedPane: Pane = { ...basePane, status: "idle", updatedAt: 1_797_000_050_000 };
      expect(resolveStablePaneUpdatedAt(basePane, changedPane, undefined, 1_797_000_050_000)).toBe(
        1_797_000_050_000
      );

      const sameSpace: Space = { ...baseSpace, updatedAt: 1_797_000_050_000 };
      expect(resolveStableSpaceUpdatedAt(baseSpace, sameSpace, 1_797_000_050_000)).toBe(
        1_797_000_000_000
      );

      const changedSpace: Space = { ...baseSpace, status: "idle", updatedAt: 1_797_000_050_000 };
      expect(resolveStableSpaceUpdatedAt(baseSpace, changedSpace, 1_797_000_050_000)).toBe(
        1_797_000_050_000
      );
    });

    it("configures TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS at zlib level 1", () => {
      expect(TEXT_WS_PER_MESSAGE_DEFLATE_OPTIONS.zlibDeflateOptions?.level).toBe(1);
    });
  });
});
