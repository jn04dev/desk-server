import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  buildDemoFixture,
  buildSpaceSummary,
  createDeskServer,
  createSqliteEventStore,
  createSpaceStateTracker,
  createTranscriptWatcher,
  extractLastLine,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeNativeFeedReader,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  orderAndCoalesceFeed,
  readSpaceFeed,
  type FeedReaderApi,
  type LivePaneSessionRef,
  type WatchedTranscriptTarget,
} from "@desk-v2/server";
import type { DeskSnapshot, FeedItem, Space } from "@desk-v2/schema";

const cleanupTasks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const fn = cleanupTasks.pop();
    try {
      await fn?.();
    } catch {
      // ignore test cleanup errors
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupTasks.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAgyTranscript(homeDir: string, sid: string, fileName = "transcript_full.jsonl"): string {
  const logsDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  return path.join(logsDir, fileName);
}

function registerSubagentFile(homeDir: string, parentSid: string, childSid: string): void {
  const subDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", parentSid, ".system_generated", "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, `${childSid}.json`), JSON.stringify({ conversationId: childSid }));
}

function writeAgySessionReg(v1Dir: string, paneId: string, sid: string, transcriptPath: string, cwd = "/Users/alice/Code/desk-v2"): void {
  const regDir = path.join(v1Dir, "agy-sessions");
  fs.mkdirSync(regDir, { recursive: true });
  const safe = paneId.replace(/[^A-Za-z0-9._-]/g, "_");
  fs.writeFileSync(
    path.join(regDir, `${safe}.json`),
    JSON.stringify({ pane_id: paneId, session_id: sid, transcript_path: transcriptPath, cwd })
  );
}

describe("Live Voice Feed Sync: Subagent Non-Hijack, fs.watch Fast-Path & Ordering", () => {
  it("keeps tailing the root session when agy-sessions is hijacked by a 1-hop, 2-hop, or SYSTEM_MESSAGE subagent", async () => {
    const tmp = makeTempDir("desk-v2-subagent-guard-");
    const home = path.join(tmp, "home");
    const stateDir = path.join(tmp, "desk-v2");
    const v1Dir = path.join(tmp, "desk-v1");

    const rootSid = "cda8ecb9-root-session";
    const sub1Sid = "f71d03c3-subagent-1";
    const sub2Sid = "a92b11c4-grandchild-2";
    const subSysSid = "b44d99e1-sysmsg-subagent";
    const newRootSid = "e88f00a2-fresh-root";

    const rootTp = makeAgyTranscript(home, rootSid);
    const sub1Tp = makeAgyTranscript(home, sub1Sid);
    const sub2Tp = makeAgyTranscript(home, sub2Sid);
    const subSysTp = makeAgyTranscript(home, subSysSid);
    const newRootTp = makeAgyTranscript(home, newRootSid);

    registerSubagentFile(home, rootSid, sub1Sid);
    registerSubagentFile(home, sub1Sid, sub2Sid);

    fs.writeFileSync(
      rootTp,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 1,
        created_at: "2026-12-02T17:15:00Z",
        content: "<USER_REQUEST>Build Morning Master Index</USER_REQUEST>",
      }) + "\n"
    );
    fs.writeFileSync(
      sub1Tp,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-12-02T17:16:00Z",
        content: "Subagent 1 internal noise that must never appear in ATHENA feed",
      }) + "\n"
    );
    fs.writeFileSync(
      sub2Tp,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-12-02T17:16:30Z",
        content: "Grandchild subagent noise that must never appear",
      }) + "\n"
    );
    fs.writeFileSync(
      subSysTp,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        step_index: 0,
        created_at: "2026-12-02T17:16:40Z",
        content: `[Message] timestamp=2026-12-02T17:16:40Z sender=${rootSid} priority=MESSAGE_PRIORITY_HIGH content=Do background work`,
      }) +
        "\n" +
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-02T17:16:45Z",
          content: "SYSTEM_MESSAGE subagent noise that must never appear",
        }) +
        "\n"
    );
    fs.writeFileSync(
      newRootTp,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 1,
        created_at: "2026-12-02T17:30:00Z",
        content: "<USER_REQUEST>Legitimate new root conversation</USER_REQUEST>",
      }) + "\n"
    );

    const store = createSqliteEventStore(":memory:");
    cleanupTasks.push(() => store.close());
    const reader = makeNativeFeedReader({ stateDir, deskV1StateDir: v1Dir, store, homeDir: home });
    const paneRef: LivePaneSessionRef = {
      spaceKey: "athena-key",
      paneId: "w2D:p9X",
      agent: "agy",
      sessionId: null,
      cwd: "/Users/alice/Code/desk-v2",
      local: false,
      isAthena: true,
    };

    // 1. Register root session and sync
    writeAgySessionReg(v1Dir, "w2D:p9X", rootSid, rootTp);
    expect(await reader.syncFromPanes([paneRef])).toBe(true);

    // 2. Hijack registry with 1-hop subagent while root writes its reply -> Desk MUST still tail root!
    writeAgySessionReg(v1Dir, "w2D:p9X", sub1Sid, sub1Tp);
    fs.appendFileSync(
      rootTp,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: "2026-12-02T17:17:20Z",
        content: "Root Morning Master Index link ready.",
      }) + "\n"
    );
    expect(await reader.syncFromPanes([paneRef])).toBe(true);

    // 3. Hijack registry with 2-hop grandchild subagent -> still ignored, root still tailed
    writeAgySessionReg(v1Dir, "w2D:p9X", sub2Sid, sub2Tp);
    fs.appendFileSync(
      rootTp,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 3,
        created_at: "2026-12-02T17:18:00Z",
        content: "Root follow-up during grandchild hijack.",
      }) + "\n"
    );
    expect(await reader.syncFromPanes([paneRef])).toBe(true);

    // 4. Hijack registry with SYSTEM_MESSAGE subagent (not listed in subagents/ dir) -> still ignored
    writeAgySessionReg(v1Dir, "w2D:p9X", subSysSid, subSysTp);
    expect(await reader.syncFromPanes([paneRef])).toBe(false);

    // 5. Switch to a legitimate brand-new root conversation -> allowed and tailed
    writeAgySessionReg(v1Dir, "w2D:p9X", newRootSid, newRootTp);
    expect(await reader.syncFromPanes([paneRef])).toBe(true);

    const feed = readSpaceFeed(v1Dir, stateDir, "athena-key", 35);
    const texts = feed.map((i) => i.text);
    expect(texts).toContain("Build Morning Master Index");
    expect(texts).toContain("Root Morning Master Index link ready.");
    expect(texts).toContain("Root follow-up during grandchild hijack.");
    expect(texts).toContain("Legitimate new root conversation");
    expect(texts.some((t) => t.includes("noise"))).toBe(false);
  });

  it("recovers parent root session on cold start if agy-sessions already points to a subagent, and skips orphan subagents", async () => {
    const tmp = makeTempDir("desk-v2-subagent-coldstart-");
    const home = path.join(tmp, "home");
    const stateDir = path.join(tmp, "desk-v2");
    const v1Dir = path.join(tmp, "desk-v1");

    const rootSid = "root-cold-1111";
    const subSid = "sub-cold-2222";
    const orphanSubSid = "sub-orphan-3333";

    const rootTp = makeAgyTranscript(home, rootSid);
    const subTp = makeAgyTranscript(home, subSid);
    const orphanTp = makeAgyTranscript(home, orphanSubSid);
    registerSubagentFile(home, rootSid, subSid);

    fs.writeFileSync(
      rootTp,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 5,
        created_at: "2026-12-02T17:17:20Z",
        content: "Recovered root response on cold start.",
      }) + "\n"
    );
    fs.writeFileSync(
      subTp,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        step_index: 0,
        created_at: "2026-12-02T17:17:25Z",
        content: `[Message] timestamp=2026-12-02T17:17:25Z sender=${rootSid} priority=HIGH`,
      }) +
        "\n" +
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-02T17:17:26Z",
          content: "Subagent cold-start chatter",
        }) +
        "\n"
    );
    fs.writeFileSync(
      orphanTp,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        step_index: 0,
        created_at: "2026-12-02T17:17:25Z",
        content: "[Message] timestamp=2026-12-02T17:17:25Z sender=nonexistent-parent priority=HIGH",
      }) +
        "\n" +
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-02T17:17:26Z",
          content: "Orphan subagent chatter",
        }) +
        "\n"
    );

    writeAgySessionReg(v1Dir, "w2D:p9X", subSid, subTp);
    writeAgySessionReg(v1Dir, "w9A:p1", orphanSubSid, orphanTp);

    const store = createSqliteEventStore(":memory:");
    cleanupTasks.push(() => store.close());
    const reader = makeNativeFeedReader({ stateDir, deskV1StateDir: v1Dir, store, homeDir: home });

    const wrote = await reader.syncFromPanes([
      { spaceKey: "athena-key", paneId: "w2D:p9X", agent: "agy", sessionId: null, cwd: "/Users/alice", local: false },
      { spaceKey: "other-key", paneId: "w9A:p1", agent: "agy", sessionId: null, cwd: "/Users/alice", local: false },
    ]);
    expect(wrote).toBe(true);

    const athenaFeed = readSpaceFeed(v1Dir, stateDir, "athena-key", 35);
    expect(athenaFeed.map((i) => i.text)).toEqual(["Recovered root response on cold start."]);

    const otherFeed = readSpaceFeed(v1Dir, stateDir, "other-key", 35);
    expect(otherFeed).toEqual([]);
  });

  it("does not let an empty-transcript subagent displace a verified root session before its first line is written", async () => {
    const tmp = makeTempDir("desk-v2-subagent-empty-race-");
    const home = path.join(tmp, "home");
    const stateDir = path.join(tmp, "desk-v2");
    const v1Dir = path.join(tmp, "desk-v1");

    const rootSid = "verified-root-1000";
    const racingSubSid = "racing-subagent-2000";
    const rootTp = makeAgyTranscript(home, rootSid);
    const subTp = makeAgyTranscript(home, racingSubSid);

    fs.writeFileSync(
      rootTp,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 1,
        created_at: "2026-12-02T17:15:00Z",
        content: "<USER_REQUEST>Verified root message</USER_REQUEST>",
      }) + "\n"
    );
    // Racing subagent creates an empty transcript first (not yet listed in subagents/)
    fs.writeFileSync(subTp, "");

    const store = createSqliteEventStore(":memory:");
    cleanupTasks.push(() => store.close());
    const reader = makeNativeFeedReader({ stateDir, deskV1StateDir: v1Dir, store, homeDir: home });
    const paneRef: LivePaneSessionRef = {
      spaceKey: "athena-race",
      paneId: "w2D:p9X",
      agent: "agy",
      sessionId: null,
      cwd: "/Users/alice/Code/desk-v2",
      local: false,
    };

    writeAgySessionReg(v1Dir, "w2D:p9X", rootSid, rootTp);
    expect(await reader.syncFromPanes([paneRef])).toBe(true);

    // Subagent hijacks agy-sessions BEFORE writing its SYSTEM_MESSAGE line
    writeAgySessionReg(v1Dir, "w2D:p9X", racingSubSid, subTp);
    expect(await reader.syncFromPanes([paneRef])).toBe(false);

    // Subagent now writes its SYSTEM_MESSAGE dispatch + noise; root writes real reply
    fs.writeFileSync(
      subTp,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        step_index: 0,
        created_at: "2026-12-02T17:16:00Z",
        content: `[Message] timestamp=2026-12-02T17:16:00Z sender=${rootSid} priority=HIGH`,
      }) +
        "\n" +
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-02T17:16:05Z",
          content: "Racing subagent noise must stay blocked",
        }) +
        "\n"
    );
    fs.appendFileSync(
      rootTp,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: "2026-12-02T17:16:10Z",
        content: "Root reply kept intact despite empty-file race.",
      }) + "\n"
    );

    expect(await reader.syncFromPanes([paneRef])).toBe(true);
    const feed = readSpaceFeed(v1Dir, stateDir, "athena-race", 35);
    expect(feed.map((i) => i.text)).toEqual([
      "Verified root message",
      "Root reply kept intact despite empty-file race.",
    ]);
  });

  it("bounds fs.watch handles by priority, debounces bursts deterministically, and cleans up on switch/error/rename/stop", async () => {
    const tmp = makeTempDir("desk-v2-watcher-unit-");
    const files = [0, 1, 2, 3].map((i) => {
      const p = path.join(tmp, `t-${i}.jsonl`);
      fs.writeFileSync(p, "");
      return p;
    });

    interface FakeHandle {
      readonly emitter: EventEmitter;
      readonly listener: (eventType: string, filename: string | null) => void;
      closed: boolean;
    }
    const handles = new Map<string, FakeHandle>();
    const fakeWatch = ((
      targetPath: fs.PathLike,
      _options: unknown,
      listener?: (eventType: string, filename: string | null) => void
    ) => {
      const p = String(targetPath);
      const emitter = new EventEmitter();
      const rec: FakeHandle = {
        emitter,
        listener: listener ?? (() => {}),
        closed: false,
      };
      handles.set(p, rec);
      return Object.assign(emitter, {
        close() {
          rec.closed = true;
        },
        ref() {
          return this;
        },
        unref() {
          return this;
        },
      }) as unknown as fs.FSWatcher;
    }) as unknown as typeof fs.watch;

    const changedBatches: string[][] = [];
    const watcher = createTranscriptWatcher({
      maxWatchers: 2,
      debounceMs: 40,
      watchFn: fakeWatch,
      onPathsChanged: (targets) => {
        changedBatches.push(targets.map((t) => t.transcriptPath));
      },
    });
    cleanupTasks.push(() => watcher.stop());

    const makeTarget = (idx: number, priority: number): WatchedTranscriptTarget => ({
      pane: {
        spaceKey: `s-${idx}`,
        paneId: `w${idx}:p1`,
        agent: "agy",
        sessionId: `sid-${idx}`,
        cwd: "/Users/alice/Code/desk-v2",
        local: false,
      },
      transcriptPath: files[idx]!,
      priority,
    });

    // Reconcile 4 targets with maxWatchers=2 -> only highest 2 priorities are watched
    watcher.reconcile([
      makeTarget(0, 40),
      makeTarget(1, 100),
      makeTarget(2, 60),
      makeTarget(3, 80),
    ]);
    expect(watcher.getWatchedPaths().sort()).toEqual([files[1]!, files[3]!].sort());

    // Rapid burst of 3 change events on file 1 -> debounced into a single callback
    const h1 = handles.get(files[1]!)!;
    h1.listener("change", "t-1.jsonl");
    h1.listener("change", "t-1.jsonl");
    h1.listener("change", "t-1.jsonl");
    await new Promise((r) => setTimeout(r, 90));
    expect(changedBatches).toEqual([[files[1]!]]);

    // Error event on file 3 detaches cleanly without throwing
    const h3 = handles.get(files[3]!)!;
    h3.emitter.emit("error", new Error("ENOENT"));
    expect(h3.closed).toBe(true);
    expect(watcher.getWatchedPaths()).toEqual([files[1]!]);

    // Rename event schedules flush and detaches stale watcher
    h1.listener("rename", "t-1.jsonl");
    expect(h1.closed).toBe(true);
    expect(watcher.getWatchedPaths()).toEqual([]);
    await new Promise((r) => setTimeout(r, 90));
    expect(changedBatches.length).toBe(2);

    // Pane switch: watch file 2, then stop() -> zero handles remain and no late callbacks fire
    watcher.reconcile([makeTarget(2, 100)]);
    expect(watcher.getWatchedPaths()).toEqual([files[2]!]);
    const h2 = handles.get(files[2]!)!;
    h2.listener("change", "t-2.jsonl");
    watcher.stop();
    expect(h2.closed).toBe(true);
    expect(watcher.getWatchedPaths()).toEqual([]);
    await new Promise((r) => setTimeout(r, 90));
    expect(changedBatches.length).toBe(2);
  });

  it("pushes a new Live Voice PLANNER_RESPONSE over WebSocket via fs.watch with pollMs=0 and redacts local items on remote port", async () => {
    const tmp = makeTempDir("desk-v2-fast-ws-");
    const home = path.join(tmp, "home");
    const stateDir = path.join(tmp, "desk-v2");
    const v1Dir = path.join(tmp, "desk-v1");
    const sid = "athena-fast-ws-sid";
    const tp = makeAgyTranscript(home, sid);
    fs.writeFileSync(
      tp,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 1,
        created_at: "2026-12-02T17:17:00Z",
        content: "<USER_REQUEST>Send Morning Master Index</USER_REQUEST>",
      }) + "\n"
    );
    writeAgySessionReg(v1Dir, "w2D:p9X", sid, tp);

    const store = createSqliteEventStore(":memory:");
    cleanupTasks.push(() => store.close());

    const fixture = buildDemoFixture();
    const athenaBase: Space = {
      ...fixture.spaces[0]!,
      spaceKey: "athena-fast-key",
      label: "ATHENA",
      isAthena: true,
      local: false,
      feed: [],
      panes: [
        {
          ...fixture.spaces[0]!.panes[0]!,
          paneId: "w2D:p9X",
          agent: "agy",
          status: "working",
          local: false,
        },
      ],
      primaryPaneId: "w2D:p9X",
    };

    let serverHandle: ReturnType<typeof createDeskServer> | null = null;
    const feedReader: FeedReaderApi = makeNativeFeedReader({
      stateDir,
      deskV1StateDir: v1Dir,
      store,
      homeDir: home,
      watchDebounceMs: 60,
      onFastFeedUpdate: (spaceKeys) => {
        serverHandle?.refreshFeedForSpaces?.(spaceKeys);
      },
    });
    cleanupTasks.push(() => feedReader.stop?.());

    const cfg = await Effect.runPromise(
      loadConfig({
        port: 0,
        stateDir,
        deskV1StateDir: v1Dir,
        seatsDir: path.join(tmp, "seats"),
        scratchDir: path.join(tmp, "scratch"),
        security: { requireHardwareKeys: false, localLockMode: "background" },
      })
    );
    const herdr = makeHerdrAdapter({
      deskV1StateDir: v1Dir,
      stateDir,
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: cfg.userName,
      store,
      feedReader,
      fixture: { spaces: [athenaBase], permissions: [] },
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: v1Dir,
      store,
      herdr,
      getSpaces: () => serverHandle?.getSnapshot().spaces ?? [],
      fixtureDecisions: [],
    });
    const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: cfg.userName,
      stateDir,
      getSnapshot: () => serverHandle!.getSnapshot(),
      herdr,
      askJake,
      store,
    });
    const guard = makeSecurityGuard({
      localPort: 0,
      devOrigins: [],
      tailnet: { enabled: true, port: 0, host: "desk.example.ts.net", https: true, logins: ["alice@example.com"], deviceDays: 30 },
    });

    const remoteHandle = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice },
      { portKind: "remote", pollMs: 0 }
    );
    cleanupTasks.push(() => remoteHandle.close());

    serverHandle = createDeskServer(
      {
        cfg,
        guard,
        store,
        herdr,
        askJake,
        rollover,
        voice,
        feedReader,
        onSnapshot: (snap) => remoteHandle.pushExternalSnapshot(snap),
      },
      { portKind: "local", pollMs: 0 }
    );
    cleanupTasks.push(() => serverHandle!.close());

    // Initial sync attaches fs.watch to ATHENA's transcript_full.jsonl
    await feedReader.syncFromPanes([
      {
        spaceKey: athenaBase.spaceKey,
        paneId: "w2D:p9X",
        agent: "agy",
        sessionId: null,
        cwd: "/Users/alice/Code/desk-v2",
        local: false,
        isAthena: true,
        status: "working",
      },
    ]);
    await serverHandle.refreshSnapshot();
    expect(feedReader.getWatchedPaths?.()).toEqual([tp]);

    const port = await new Promise<number>((resolve, reject) => {
      serverHandle!.server.once("error", reject);
      serverHandle!.server.listen(0, "127.0.0.1", () => {
        const addr = serverHandle!.server.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    cleanupTasks.push(() => {
      ws.close();
    });

    // Wait for initial snapshot on connect
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for initial WS snapshot")), 2000);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string };
        if (msg.type === "snapshot") {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.on("error", reject);
    });

    // Give macOS FSEvents stream a brief startup tick, then append a new Live Voice PLANNER_RESPONSE
    await new Promise((r) => setTimeout(r, 120));
    const t0 = Date.now();
    const fastSnapPromise = new Promise<{ elapsedMs: number; snap: DeskSnapshot }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for fast-path WS snapshot")), 1500);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string; snapshot?: DeskSnapshot };
        if (msg.type === "snapshot" && msg.snapshot) {
          const athena = msg.snapshot.spaces.find((s) => s.spaceKey === athenaBase.spaceKey);
          if (athena?.feed.some((f) => f.text.includes("Morning Master Index"))) {
            clearTimeout(timer);
            resolve({ elapsedMs: Date.now() - t0, snap: msg.snapshot });
          }
        }
      });
    });

    fs.appendFileSync(
      tp,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: "2026-12-02T17:17:20Z",
        content: "Here is your [Morning Master Index](file:///Users/alice/scratch/morning-index.md).",
      }) + "\n"
    );

    const { elapsedMs, snap } = await fastSnapPromise;
    expect(elapsedMs).toBeLessThan(1000);
    const athenaSpace = snap.spaces.find((s) => s.spaceKey === athenaBase.spaceKey);
    const lastItem = athenaSpace?.feed[athenaSpace.feed.length - 1];
    expect(lastItem?.role).toBe("assistant");
    expect(lastItem?.text).toContain("Morning Master Index");

    // Repeating refreshFeedForSpaces with no new disk changes is a clean no-op
    expect(serverHandle.refreshFeedForSpaces?.([athenaBase.spaceKey])).toBe(false);

    // Local-only feed entry pushed via fast-path MUST remain redacted on the remote handle!
    fs.appendFileSync(
      path.join(stateDir, "feeds", `${athenaBase.spaceKey}.jsonl`),
      JSON.stringify({
        id: `agy:${sid}:a-999`,
        paneId: "w2D:p9X",
        role: "assistant",
        text: "Private local tax note that must stay redacted on remote port",
        at: "2026-12-02T17:19:00Z",
        local: true,
      }) + "\n"
    );
    expect(serverHandle.refreshFeedForSpaces?.([athenaBase.spaceKey])).toBe(true);
    const pairedToken = "tok-remote-fast-path-check";
    store.upsertDevice("dev-remote-1", "iPhone", pairedToken, Date.now() + 60_000);
    const remoteRes = await remoteHandle.app.request("/api/snapshot", {
      headers: {
        Host: "desk.example.ts.net",
        "Tailscale-User-Login": "alice@example.com",
        Authorization: `Bearer ${pairedToken}`,
      },
    });
    expect(remoteRes.status).toBe(200);
    const remoteBody = (await remoteRes.json()) as DeskSnapshot;
    const remoteAthena = remoteBody.spaces.find((s) => s.spaceKey === athenaBase.spaceKey);
    expect(JSON.stringify(remoteAthena)).not.toContain("Private local tax note");

    // Closing the server must cleanly close all transcript watchers
    await serverHandle.close();
    expect(feedReader.getWatchedPaths?.()).toEqual([]);
  });

  it("orders finalized Live Voice PLANNER_RESPONSE (a-<idx>) at the bottom after act-*, Turn complete, and same-turn talker lines", () => {
    const sid = "cda8ecb9-cbb0-44";
    const items: FeedItem[] = [
      {
        id: `agy:${sid}:v-user1`,
        paneId: "w2D:p9X",
        role: "user",
        text: "Show me the Morning Master Index link.",
        at: "2026-12-02T17:17:00Z",
        local: false,
      },
      {
        id: `agy:${sid}:act-286`,
        paneId: "w2D:p9X",
        role: "activity",
        text: "run_command(Check Morning Master Index)",
        at: "2026-12-02T17:17:08Z",
        local: false,
      },
      // Intermediate tool activity with timestamp later than a-288's turn-start created_at
      {
        id: `agy:${sid}:act-287`,
        paneId: "w2D:p9X",
        role: "activity",
        text: "read_file(morning-index.md)",
        at: "2026-12-02T17:17:29Z",
        local: false,
      },
      // Finalized PLANNER_RESPONSE written at 17:17:34Z but stamped with turn-start created_at 17:17:20Z
      {
        id: `agy:${sid}:a-288`,
        paneId: "w2D:p9X",
        role: "assistant",
        text: "Your [Morning Master Index](file:///Users/alice/scratch/index.md) is ready with all 6 priorities.",
        at: "2026-12-02T17:17:20Z",
        local: false,
      },
      // Turn complete receipt emitted by spaceStateTracker when pane transitioned to idle at 17:17:34.409Z
      {
        id: "turn-w2D:p9X-adf9136ae6",
        paneId: "w2D:p9X",
        role: "activity",
        text: "Turn complete · 34s · 2 tools",
        at: "2026-12-02T17:17:34.409Z",
        local: false,
        turnReceipt: {
          durationMs: 34_000,
          toolCount: 2,
          filesTouched: ["morning-index.md"],
          linesAdded: null,
          linesRemoved: null,
          ctxBeforePct: 30,
          ctxAfterPct: 32,
          turnKey: "adf9136ae6",
        },
      },
      // Talker spoken summary fragment timestamped 1s after completion (same turn, before next user turn)
      {
        id: `agy:${sid}:v-deadbeef12345678`,
        paneId: "w2D:p9X",
        role: "assistant",
        text: "Your master index is ready at index dot md.",
        at: "2026-12-02T17:17:35Z",
        local: false,
      },
    ];

    const ordered = orderAndCoalesceFeed(items, 35);
    // Finalized a-288 MUST be the very last item at the bottom of the feed
    expect(ordered[ordered.length - 1]?.id).toBe(`agy:${sid}:a-288`);
    const ids = ordered.map((i) => i.id);
    expect(ids.indexOf(`agy:${sid}:act-287`)).toBeLessThan(ids.indexOf(`agy:${sid}:a-288`));
    expect(ids.indexOf("turn-w2D:p9X-adf9136ae6")).toBeLessThan(ids.indexOf(`agy:${sid}:a-288`));
    expect(ids.indexOf(`agy:${sid}:v-deadbeef12345678`)).toBeLessThan(ids.indexOf(`agy:${sid}:a-288`));
    // Both summary and lastLine pick the finalized assistant reply, not the talker fragment
    expect(extractLastLine(ordered)).toContain("Morning Master Index");
    expect(buildSpaceSummary("idle", [], ordered, 0)).toContain("Morning Master Index");
  });

  it("keeps multi-turn boundaries and later autonomous steps intact when ordering a-<idx>", () => {
    const sid = "cda8ecb9-cbb0-44";
    const items: FeedItem[] = [
      {
        id: `agy:${sid}:v-u1`,
        paneId: "w2D:p9X",
        role: "user",
        text: "First question",
        at: "2026-12-02T17:17:00Z",
        local: false,
      },
      {
        id: `agy:${sid}:a-288`,
        paneId: "w2D:p9X",
        role: "assistant",
        text: "First finalized answer",
        at: "2026-12-02T17:17:20Z",
        local: false,
      },
      {
        id: "turn-w2D:p9X-turn1",
        paneId: "w2D:p9X",
        role: "activity",
        text: "Turn complete · 20s",
        at: "2026-12-02T17:17:34Z",
        local: false,
        turnReceipt: {
          durationMs: 20_000,
          toolCount: 1,
          filesTouched: [],
          linesAdded: null,
          linesRemoved: null,
          ctxBeforePct: 30,
          ctxAfterPct: 31,
          turnKey: "turn1",
        },
      },
      // Autonomous wakeup step 290 (> 288) with no USER_INPUT between -> MUST stay AFTER a-288!
      {
        id: `agy:${sid}:act-290`,
        paneId: "w2D:p9X",
        role: "activity",
        text: "run_command(Follow-up autonomous check)",
        at: "2026-12-02T17:17:50Z",
        local: false,
      },
      // Next user voice turn starts a brand new turn segment
      {
        id: `agy:${sid}:v-u2`,
        paneId: "w2D:p9X",
        role: "user",
        text: "Perfect, make it happen.",
        at: "2026-12-02T17:18:08Z",
        local: false,
      },
      {
        id: `agy:${sid}:v-a2`,
        paneId: "w2D:p9X",
        role: "assistant",
        text: "I will patch the session script now.",
        at: "2026-12-02T17:18:10Z",
        local: false,
      },
      {
        id: `agy:${sid}:act-296`,
        paneId: "w2D:p9X",
        role: "activity",
        text: "edit_file(agy-desk-register.py)",
        at: "2026-12-02T17:18:15Z",
        local: false,
      },
    ];

    const ordered = orderAndCoalesceFeed(items, 35);
    expect(ordered.map((i) => i.id)).toEqual([
      `agy:${sid}:v-u1`,
      "turn-w2D:p9X-turn1",
      `agy:${sid}:a-288`,
      `agy:${sid}:act-290`,
      `agy:${sid}:v-u2`,
      `agy:${sid}:v-a2`,
      `agy:${sid}:act-296`,
    ]);
  });

  it("advances live-tailed PLANNER_RESPONSE timestamp to completion mtime and keeps a-<idx> at bottom on Turn complete transition", async () => {
    const tmp = makeTempDir("desk-v2-live-mtime-");
    const home = path.join(tmp, "home");
    const stateDir = path.join(tmp, "desk-v2");
    const v1Dir = path.join(tmp, "desk-v1");
    const sid = "live-mtime-sid";
    const tp = makeAgyTranscript(home, sid);

    fs.writeFileSync(
      tp,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 1,
        created_at: "2026-12-02T17:17:00.000Z",
        content: "<USER_REQUEST>Prepare morning brief</USER_REQUEST>",
      }) + "\n"
    );
    writeAgySessionReg(v1Dir, "w2D:p9X", sid, tp);

    const store = createSqliteEventStore(":memory:");
    cleanupTasks.push(() => store.close());
    const reader = makeNativeFeedReader({ stateDir, deskV1StateDir: v1Dir, store, homeDir: home });
    const paneRef: LivePaneSessionRef = {
      spaceKey: "athena-mtime",
      paneId: "w2D:p9X",
      agent: "agy",
      sessionId: null,
      cwd: "/Users/alice/Code/desk-v2",
      local: false,
    };

    // Initial sync records offset at end of line 1
    expect(await reader.syncFromPanes([paneRef])).toBe(true);

    // Live-append PLANNER_RESPONSE whose created_at is turn start (17:17:20Z) while file mtime is completion (17:17:34Z)
    fs.appendFileSync(
      tp,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: "2026-12-02T17:17:20.000Z",
        content: "Final morning brief ready with links.",
      }) + "\n"
    );
    const completionDate = new Date("2026-12-02T17:17:34.000Z");
    fs.utimesSync(tp, completionDate, completionDate);

    expect(await reader.syncFromPanes([paneRef])).toBe(true);
    const feed = readSpaceFeed(v1Dir, stateDir, "athena-mtime", 35);
    const reply = feed.find((f) => f.id.endsWith(":a-2"));
    expect(reply?.at).toBe("2026-12-02T17:17:34.000Z");

    // Verify spaceStateTracker working -> idle transition keeps a-2 at the VERY BOTTOM immediately!
    let now = Date.parse("2026-12-02T17:17:05.000Z");
    const tracker = createSpaceStateTracker({ store, stateDir, clock: () => now });
    const demo = buildDemoFixture();
    const workingSpace: Space = {
      ...demo.spaces[0]!,
      spaceKey: "athena-mtime",
      status: "working",
      primaryPaneId: "w2D:p9X",
      panes: [{ ...demo.spaces[0]!.panes[0]!, paneId: "w2D:p9X", status: "working" }],
      feed: feed.slice(0, 1),
    };
    tracker.applyToSpaces([workingSpace]);

    now = Date.parse("2026-12-02T17:17:34.409Z");
    const idleSpace: Space = {
      ...workingSpace,
      status: "idle",
      panes: [{ ...workingSpace.panes[0]!, status: "idle" }],
      feed,
    };
    const [afterIdle] = tracker.applyToSpaces([idleSpace]);
    expect(afterIdle?.feed.some((f) => Boolean(f.turnReceipt))).toBe(true);
    expect(afterIdle?.feed[afterIdle.feed.length - 1]?.id).toBe(reply?.id);

    // Trailing non-feed GENERIC line after a-<idx> must NOT advance a-<idx> to later st.mtimeMs
    fs.appendFileSync(
      tp,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 3,
        created_at: "2026-12-02T17:18:00.000Z",
        content: "Reply followed by generic line.",
      }) +
        "\n" +
        JSON.stringify({
          type: "GENERIC",
          step_index: 4,
          created_at: "2026-12-02T17:20:00.000Z",
          content: "unrelated trailing generic output",
        }) +
        "\n"
    );
    const laterDate = new Date("2026-12-02T17:20:00.000Z");
    fs.utimesSync(tp, laterDate, laterDate);
    expect(await reader.syncFromPanes([paneRef])).toBe(true);
    const feedAfterGeneric = readSpaceFeed(v1Dir, stateDir, "athena-mtime", 35);
    expect(feedAfterGeneric.find((f) => f.id.endsWith(":a-3"))?.at).toBe("2026-12-02T17:18:00.000Z");
  });

  it("does not interleave legacy session-less agy IDs across separate conversations", () => {
    const legacyItems: FeedItem[] = [
      {
        id: "agy:a-300",
        paneId: "w2D:p9X",
        role: "assistant",
        text: "Older conversation step 300",
        at: "2026-12-01T10:00:00Z",
        local: false,
      },
      {
        id: "agy:a-5",
        paneId: "w2D:p9X",
        role: "assistant",
        text: "Newer conversation step 5",
        at: "2026-12-02T10:00:00Z",
        local: false,
      },
    ];
    const ordered = orderAndCoalesceFeed(legacyItems, 35);
    expect(ordered.map((i) => i.id)).toEqual(["agy:a-300", "agy:a-5"]);
  });
});
