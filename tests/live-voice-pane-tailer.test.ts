import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDemoFixture,
  createDeskServer,
  createLiveVoicePaneTailer,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeNativeFeedReader,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  orderAndCoalesceFeed,
  parseAgyLiveVoicePane,
  patchSnapshotSpacesFeed,
  readSpaceFeed,
  redactSnapshotForRemote,
  type LiveVoicePaneCandidate,
} from "@desk-v2/server";
import type { DeskSnapshot, FeedItem } from "@desk-v2/schema";

const cleanupTasks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const fn = cleanupTasks.pop();
    try {
      await fn?.();
    } catch {
      // ignore cleanup errors
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupTasks.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCandidate(overrides: Partial<LiveVoicePaneCandidate> = {}): LiveVoicePaneCandidate {
  return {
    spaceKey: "athena",
    paneId: "w1A:p1",
    agent: "agy",
    role: "coordinator",
    status: "idle",
    model: "Gemini 4 Neon (XHigh)",
    title: "ATHENA · coordinator",
    cwd: "/Users/alice",
    sessionId: "sess-athena-0001-abcd",
    local: false,
    spaceLocal: false,
    isVoiceActive: false,
    ...overrides,
  };
}

describe("Track 1: Live Voice Pane-Tailer Sync", () => {
  it("keeps strictly zero subprocesses, zero timers, and zero memory when no call is live or pane is ineligible", async () => {
    const calls: Array<{ file: string; args: ReadonlyArray<string> }> = [];
    const tailer = createLiveVoicePaneTailer({
      execFile: async (file, args) => {
        calls.push({ file, args });
        return { stdout: "", stderr: "" };
      },
      onFastFeedUpdate: () => {
        throw new Error("should not fire fast feed update when idle");
      },
    });
    cleanupTasks.push(() => tailer.stop());

    const changed = await tailer.syncPanes([
      makeCandidate({ paneId: "w1A:p1", isVoiceActive: false }),
      makeCandidate({ paneId: "w2A:p1", agent: "claude", isVoiceActive: true }),
      makeCandidate({ paneId: "w3A:p1", model: "Gemini 4 Neon XHigh (router)", isVoiceActive: true }),
      makeCandidate({ paneId: "w4A:p1", role: "retired", isVoiceActive: true }),
      makeCandidate({ paneId: "w5A:p1", status: "stopped", isVoiceActive: true }),
    ]);

    expect(changed).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(tailer.getActivePaneIds()).toEqual([]);
    expect(tailer.getItemsForSpace("athena")).toEqual([]);
  });

  it("ignores non-live agy screens and parses spoken turns cleanly while stripping chrome, spinners, borders, and partial prompts", () => {
    const noLiveFooter = [
      "> Check staging status",
      "",
      "  Staging is green.",
      "────────────────────────────────────────",
      ">",
      "────────────────────────────────────────",
      "Gemini 4 Neon (XHigh) · ctx 14%",
    ].join("\n");
    expect(parseAgyLiveVoicePane(noLiveFooter)).toEqual({
      active: false,
      muted: false,
      turns: [],
    });

    const noisyLiveScreen = [
      "(base) alice@my-mac ~ % agy",
      "      ▄▀▀▄        Antigravity CLI 1.5.26",
      "     ▀▀▀▀▀▀       Gemini API key",
      "~/Code/desk-server",
      "────────────────────────────────────────────────────────────",
      "> Hey Athena, check the status of office mini cg",
      "  and tell me if any jobs are running.",
      "",
      "○ Thought for 4.2s (Checking worker-a load and job queue",
      "  continuation of thought block that must be ignored)",
      "▸ Thought for 11s, 281 tokens",
      "● Explored 2 files (status.json, queue.json) (ctrl+o to expand)",
      "● Ran (mini-run status)",
      "○ Running (echo \"live command\") (ctrl+o to expand)",
      "… 3 more actions (2 reads, 1 command) …",
      "  ⎿  worker-a reachable, 0 jobs",
      "└ Tip: Press ctrl+r to review pending artifacts.",
      "Tip: Use /diff to view uncommitted changes in your workspace.",
      "",
      "  Office mini CG is reachable with zero jobs running right now.",
      "  Free memory is 5.4 GB.",
      "  Tip: restart the worker only if a lane stalls.",
      "",
      "You: Great, kick off the overnight build on CG.",
      "Athena: Starting the overnight build on office mini CG now. (ctrl+o to expand)",
      "┌──────────────────────────┐",
      "│ spinner widget border    │",
      "└──────────────────────────┘",
      "⣽  1/4 steps · Listening...",
      "  ⎿  ● Branch and inspect",
      "     ○ Run suite",
      "└ Tip: Press ctrl+o to expand tool details.",
      "  ● [16:05:38] ssh worker-a 'echo hi' ... running",
      "  ● Agent(self: Worker 1)  Reading file · 12s",
      "────────────────────────────────────────────────────────────",
      "> partial unsent draft that must not leak",
      "────────────────────────────────────────────────────────────",
      "  \x1b[32m● Live 03:14\x1b[0m · listening · You: partial interim caption · f6 mute · f7 hang up",
      "────────────────────────────────────────────────────────────",
      "Gemini 4 Neon (XHigh) · ctx 22%",
    ].join("\n");

    const parsed = parseAgyLiveVoicePane(noisyLiveScreen);
    expect(parsed.active).toBe(true);
    expect(parsed.muted).toBe(false);
    expect(parsed.turns).toEqual([
      {
        role: "user",
        text: "Hey Athena, check the status of office mini cg and tell me if any jobs are running.",
        hadSecret: false,
      },
      {
        role: "assistant",
        text: "Office mini CG is reachable with zero jobs running right now. Free memory is 5.4 GB. Tip: restart the worker only if a lane stalls.",
        hadSecret: false,
      },
      {
        role: "user",
        text: "Great, kick off the overnight build on CG.",
        hadSecret: false,
      },
      {
        role: "assistant",
        text: "Starting the overnight build on office mini CG now.",
        hadSecret: false,
      },
    ]);
  });

  it("tracks streaming in-place updates, preserves multi-turn order across screen scroll, and frees state after grace window on hangup", async () => {
    let nowMs = Date.parse("2026-12-08T10:15:00.000Z");
    let screen = [
      "You: How is the Project Aurora investor dossier looking?",
      "Athena: Checking the latest",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "  ● Live 00:18 · speaking · f6 mute · f7 hang up",
      "Gemini 4 Neon (XHigh) · ctx 18%",
    ].join("\n");

    const tailer = createLiveVoicePaneTailer({
      clock: () => nowMs,
      graceMs: 10_000,
      execFile: async () => ({ stdout: screen, stderr: "" }),
    });
    cleanupTasks.push(() => tailer.stop());

    const activeCand = makeCandidate({ isVoiceActive: true });

    // Tick 1: the user's turn is complete, the assistant reply is still streaming -> held back
    const changed1 = await tailer.syncPanes([activeCand]);
    expect(changed1).toEqual(["athena"]);
    expect(tailer.getActivePaneIds()).toEqual(["w1A:p1"]);
    const items1 = tailer.getItemsForSpace("athena");
    expect(items1.map((i) => i.role)).toEqual(["user"]);

    // Tick 2: assistant reply streams longer in place, then stops changing -> ONE complete bubble
    nowMs += 1_000;
    screen = [
      "You: How is the Project Aurora investor dossier looking?",
      "Athena: Checking the latest Project Aurora investor dossier now, all three checks passed.",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "  ● Live 00:19 · listening · f6 mute · f7 hang up",
      "Gemini 4 Neon (XHigh) · ctx 18%",
    ].join("\n");
    expect(await tailer.syncPanes([activeCand])).toEqual([]);
    nowMs += 2_500;
    const changed2 = await tailer.syncPanes([activeCand]);
    expect(changed2).toEqual(["athena"]);
    const items2 = tailer.getItemsForSpace("athena");
    expect(items2).toHaveLength(2);
    const firstAsstId = items2[1]!.id;
    expect(items2[1]!.text).toBe("Checking the latest Project Aurora investor dossier now, all three checks passed.");

    // Tick 3: screen scrolls so turn 1 scrolls off top and turn 3+4 appear
    nowMs += 2_000;
    screen = [
      "Athena: Checking the latest Project Aurora investor dossier now, all three checks passed.",
      "You: Send the summary to my vault pickup.",
      "Athena: Done, saved the summary to your pickup note.",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "  ● Live 00:25 · listening · f6 mute · f7 hang up",
      "Gemini 4 Neon (XHigh) · ctx 19%",
    ].join("\n");
    const changed3 = await tailer.syncPanes([activeCand]);
    expect(changed3).toEqual(["athena"]);
    nowMs += 2_500;
    await tailer.syncPanes([activeCand]);
    const items3 = tailer.getItemsForSpace("athena");
    expect(items3).toHaveLength(4);
    expect(items3.map((i) => i.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(items3[1]!.id).toBe(firstAsstId);
    expect(Date.parse(items3[2]!.at)).toBeGreaterThan(Date.parse(items3[1]!.at));
    expect(Date.parse(items3[3]!.at)).toBeGreaterThan(Date.parse(items3[2]!.at));

    // Tick 4: call hangs up (`● Live` disappears) -> active panes clears immediately, grace keeps items briefly
    nowMs += 2_000;
    screen = [
      "Athena: Done, saved the summary to your pickup note.",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "Gemini 4 Neon (XHigh) · ctx 19%",
    ].join("\n");
    await tailer.syncPanes([makeCandidate({ isVoiceActive: false })]);
    expect(tailer.getActivePaneIds()).toEqual([]);
    expect(tailer.getItemsForSpace("athena")).toHaveLength(4);

    // Tick 5: after graceMs elapses -> memory completely freed
    nowMs += 11_000;
    expect(tailer.getItemsForSpace("athena")).toEqual([]);
  });

  it("deduplicates live voice turns cleanly when transcript.jsonl flushes on hangup without duplicating repeated utterances", async () => {
    const tmp = makeTempDir("desk-v2-lv-dedupe-");
    const homeDir = path.join(tmp, "home");
    const stateDir = path.join(tmp, "desk-v2");
    const v1Dir = path.join(tmp, "desk-v1");
    const sid = "sess-voice-dedupe-0001";
    const logsDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tp = path.join(logsDir, "transcript_full.jsonl");

    // Pre-call historical turn already flushed in transcript.jsonl
    fs.writeFileSync(
      tp,
      [
        JSON.stringify({
          type: "USER_INPUT",
          step_index: 1,
          created_at: "2026-12-08T10:00:00Z",
          content: "<USER_REQUEST>Earlier text prompt before call</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 2,
          created_at: "2026-12-08T10:00:05Z",
          content: "Earlier text reply before call.",
        }),
      ].join("\n") + "\n"
    );

    const store = createSqliteEventStore(":memory:");
    cleanupTasks.push(() => store.close());
    const feedReader = makeNativeFeedReader({ stateDir, deskV1StateDir: v1Dir, store, homeDir });
    cleanupTasks.push(() => feedReader.stop?.());

    const paneRef = {
      spaceKey: "athena",
      paneId: "w1A:p1",
      agent: "agy" as const,
      sessionId: sid,
      cwd: "/Users/alice",
      local: false,
      isAthena: true,
      focused: true,
      status: "idle" as const,
      isVoiceActive: true,
    };
    await feedReader.syncFromPanes([paneRef]);

    // Live Voice call starts; screen shows pre-call turn PLUS two new spoken turns (not yet in transcript.jsonl!)
    let nowMs = Date.parse("2026-12-08T10:05:00Z");
    const liveScreen = [
      "> Earlier text prompt before call",
      "",
      "  Earlier text reply before call.",
      "",
      "You: Check Linear DESK-48 status.",
      "Athena: DESK-48 is in progress and tracks live voice sync plus index upgrades.",
      "You: Yes",
      "Athena: Confirmed, continuing now.",
      "You: Yes",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "  ● Live 01:12 · listening · f6 mute · f7 hang up",
      "Gemini 4 Neon (XHigh) · ctx 24%",
    ].join("\n");

    const tailer = createLiveVoicePaneTailer({
      clock: () => nowMs,
      execFile: async () => ({ stdout: liveScreen, stderr: "" }),
    });
    cleanupTasks.push(() => tailer.stop());

    await tailer.syncPanes([makeCandidate({ sessionId: sid, isVoiceActive: true })]);
    nowMs += 6_500;
    await tailer.syncPanes([makeCandidate({ sessionId: sid, isVoiceActive: true })]);

    // Mid-call feed: pre-call turns are NOT duplicated, and the 5 new live turns appear once settled!
    const midCallFeed = readSpaceFeed(v1Dir, stateDir, "athena", 150, tailer.getItemsForSpace("athena"));
    expect(midCallFeed.map((f) => `${f.role}:${f.text}`)).toEqual([
      "user:Earlier text prompt before call",
      "assistant:Earlier text reply before call.",
      "user:Check Linear DESK-48 status.",
      "assistant:DESK-48 is in progress and tracks live voice sync plus index upgrades.",
      "user:Yes",
      "assistant:Confirmed, continuing now.",
      "user:Yes",
    ]);

    // Call ends and transcript.jsonl flushes <talker_agent_context> with punctuation differences
    fs.appendFileSync(
      tp,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 3,
        created_at: "2026-12-08T10:06:00Z",
        content: [
          "<USER_REQUEST>",
          "<talker_agent_context>",
          '[2026-12-08T10:05:01Z] user: "Check Linear DESK-48 status"',
          '[2026-12-08T10:05:04Z] talker: "DESK-48 is in progress and tracks live voice sync plus index upgrades."',
          '[2026-12-08T10:05:08Z] user: "Yes."',
          '[2026-12-08T10:05:10Z] talker: "Confirmed, continuing now."',
          '[2026-12-08T10:05:14Z] user: "Yes."',
          "</talker_agent_context>",
          "</USER_REQUEST>",
        ].join("\n"),
      }) + "\n"
    );
    await feedReader.syncFromPanes([paneRef]);

    // Post-flush merge (even while grace overlay is STILL active): ZERO duplicate bubbles!
    const postFlushFeed = readSpaceFeed(v1Dir, stateDir, "athena", 150, tailer.getItemsForSpace("athena"));
    expect(postFlushFeed).toHaveLength(7);
    expect(postFlushFeed.some((f) => f.id.includes(":lv-"))).toBe(false);
    expect(postFlushFeed.map((f) => f.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
  });

  it("scrubs secrets via hideCredentials, preserves fail-closed local=true, and hard-blocks sealed Spaces from reading or leaking on remote 8766", async () => {
    const readCalls: string[] = [];
    const fakeApiKey = ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWxYz1234"].join("-");
    const secretScreen = [
      `You: Use ${"postgres://admin:superSecretPass@" + "db.example.com:5432/prod"} and ${fakeApiKey}`,
      "Athena: Ready, I will never echo your token.",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "  ● Live 00:45 · listening · f6 mute · f7 hang up",
      "Gemini 4 Neon (XHigh) · ctx 11%",
    ].join("\n");

    let nowMs = Date.parse("2026-12-08T10:20:00Z");
    const tailer = createLiveVoicePaneTailer({
      clock: () => nowMs,
      execFile: async (_file, args) => {
        readCalls.push(String(args[2] ?? ""));
        return { stdout: secretScreen, stderr: "" };
      },
    });
    cleanupTasks.push(() => tailer.stop());

    // 1. Sealed/private Spaces MUST NOT even spawn `herdr pane read` or cache any turns
    const sealedChanged = await tailer.syncPanes([
      makeCandidate({ spaceKey: "health-space", paneId: "w9A:p1", local: true, isVoiceActive: true }),
      makeCandidate({ spaceKey: "tax-space", paneId: "w9A:p2", spaceLocal: true, isVoiceActive: true }),
      makeCandidate({
        spaceKey: "ssh-space",
        paneId: "w9A:p3",
        cwd: path.join(os.homedir(), ".ssh"),
        isVoiceActive: true,
      }),
    ]);
    expect(sealedChanged).toEqual([]);
    expect(readCalls).toEqual([]);
    expect(tailer.getItemsForSpace("health-space")).toEqual([]);
    expect(tailer.getItemsForSpace("tax-space")).toEqual([]);
    expect(tailer.getItemsForSpace("ssh-space")).toEqual([]);

    // 2. Non-sealed Space with credential in spoken turn -> scrubbed AND marked local=true
    const changed = await tailer.syncPanes([makeCandidate({ paneId: "w1A:p1", isVoiceActive: true })]);
    expect(changed).toEqual(["athena"]);
    expect(readCalls).toEqual(["w1A:p1"]);
    nowMs += 2_500;
    await tailer.syncPanes([makeCandidate({ paneId: "w1A:p1", isVoiceActive: true })]);
    const items = tailer.getItemsForSpace("athena");
    expect(items).toHaveLength(2);
    expect(items[0]!.text).not.toContain("superSecretPass");
    expect(items[0]!.text).not.toContain(fakeApiKey);
    expect(items[0]!.text).toContain("[secret hidden]");
    expect(items[0]!.local).toBe(true);
    expect(items[1]!.local).toBe(false);

    // 3. When transcript catches up without local=true, orderAndCoalesceFeed preserves local=true fail-closed
    const flushedAuth: FeedItem = {
      id: "agy:sess-athena-0001:v-abc123",
      paneId: "w1A:p1",
      role: "user",
      text: items[0]!.text,
      at: "2026-12-08T10:20:05.000Z",
      local: false,
    };
    const merged = orderAndCoalesceFeed([items[0]!, flushedAuth]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.id).toBe(flushedAuth.id);
    expect(merged[0]!.local).toBe(true);

    // 4. Locked remote port 8766 snapshot redacts local=true live voice item while keeping non-secret reply visible
    const demo = buildDemoFixture();
    const baseSpace = { ...demo.spaces[0]!, spaceKey: "athena", local: false, panes: [{ ...demo.spaces[0]!.panes[0]!, paneId: "w1A:p1", local: false }] };
    const snap: DeskSnapshot = {
      schemaVersion: "desk-v2-1",
      generatedAt: Date.now(),
      port: 8765,
      herdrOnline: true,
      herdrError: null,
      spaces: [{ ...baseSpace, feed: items }],
      decisions: [],
      permissions: [],
      rolloverCandidates: [],
      voice: { engine: "native_cli", label: "Native CLI", ready: true, isCloud: false },
      telemetry: {
        generatedAt: Date.now(),
        spaces: 1,
        panes: 1,
        working: 0,
        blocked: 0,
        idle: 1,
      } as DeskSnapshot["telemetry"],
    };
    const remoteLocked = redactSnapshotForRemote(snap, { allowLocalSpaces: false });
    expect(remoteLocked.portKind).toBe("remote");
    expect(remoteLocked.spaces[0]!.feed[0]!.text).toBe("[Private local message hidden on remote view]");
    expect(remoteLocked.spaces[0]!.feed[1]!.text).toBe("Ready, I will never echo your token.");
  });

  it("pushes live voice pane updates through refreshFeedForSpaces to both local 8765 and remote 8766 servers", async () => {
    const tmp = makeTempDir("desk-v2-lv-server-");
    const cfg = Effect.runSync(
      loadConfig({
        stateDir: path.join(tmp, "state"),
        deskV1StateDir: path.join(tmp, "v1"),
        port: 0,
      })
    );
    const store = createSqliteEventStore(":memory:");
    cleanupTasks.push(() => store.close());

    const demo = buildDemoFixture();
    const athenaSpace = {
      ...demo.spaces[0]!,
      spaceKey: "athena",
      label: "ATHENA",
      isAthena: true,
      local: false,
      feed: [],
      panes: [
        {
          ...demo.spaces[0]!.panes[0]!,
          paneId: "w1A:p1",
          agent: "agy" as const,
          local: false,
          status: "idle" as const,
          model: "Gemini 4 Neon (XHigh)",
        },
      ],
    };

    const guard = makeSecurityGuard({
      localPort: cfg.port,
      devOrigins: cfg.devOrigins,
      tailnet: cfg.tailnet,
    });
    const herdr = makeHerdrAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      stateDir: cfg.stateDir,
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: cfg.userName,
      store,
      fixture: { spaces: [athenaSpace], permissions: [] },
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      store,
      herdr,
      getSpaces: () => [athenaSpace],
      fixtureDecisions: [],
    });
    const rollover = makeRolloverAdapter({
      seatsDir: cfg.seatsDir,
      store,
      fixtureMode: true,
    });
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: cfg.userName,
      store,
      herdr,
      getSnapshot: () => localHandle.getSnapshot(),
    });

    let remotePushed: DeskSnapshot | null = null;
    const screen = [
      "You: Give me a quick status check.",
      "Athena: All systems nominal on office mini CG.",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "  ● Live 00:30 · listening · f6 mute · f7 hang up",
      "Gemini 4 Neon (XHigh) · ctx 15%",
    ].join("\n");

    let localHandleRef: ReturnType<typeof createDeskServer> | null = null;
    const tailer = createLiveVoicePaneTailer({
      settleMs: 0,
      execFile: async () => ({ stdout: screen, stderr: "" }),
      onFastFeedUpdate: (keys) => {
        localHandleRef?.refreshFeedForSpaces?.(keys);
      },
    });
    cleanupTasks.push(() => tailer.stop());

    const localHandle = createDeskServer(
      {
        cfg,
        guard,
        store,
        herdr,
        liveVoiceTailer: tailer,
        askJake,
        rollover,
        voice,
        onSnapshot: (snap) => {
          remotePushed = snap;
        },
      },
      { portKind: "local", pollMs: 0 }
    );
    localHandleRef = localHandle;
    cleanupTasks.push(() => localHandle.close());

    await localHandle.refreshSnapshot();
    expect(localHandle.getSnapshot().spaces[0]!.feed).toHaveLength(0);

    const changed = await tailer.syncPanes([makeCandidate({ spaceKey: "athena", paneId: "w1A:p1", isVoiceActive: true })]);
    expect(changed).toEqual(["athena"]);

    const patched = localHandle.refreshFeedForSpaces!(changed);
    expect(patched).toBe(true);
    expect(localHandle.getSnapshot().spaces[0]!.feed.map((f) => f.text)).toEqual([
      "Give me a quick status check.",
      "All systems nominal on office mini CG.",
    ]);
    expect(remotePushed).not.toBeNull();
    expect(remotePushed!.spaces[0]!.feed.map((f) => f.text)).toEqual([
      "Give me a quick status check.",
      "All systems nominal on office mini CG.",
    ]);

    // Verify patchSnapshotSpacesFeed refuses live extras on sealed Spaces directly
    const sealedSpace = {
      ...localHandle.getSnapshot().spaces[0]!,
      local: true,
      feed: [],
    };
    const sealedRes = patchSnapshotSpacesFeed(
      [sealedSpace],
      new Set(["athena"]),
      cfg.deskV1StateDir,
      cfg.stateDir,
      Date.now(),
      (k) => tailer.getItemsForSpace(k)
    );
    expect(sealedRes.spaces[0]!.feed).toHaveLength(0);
    expect(sealedRes.spaces[0]!.feed.some((f) => f.id.includes(":lv-"))).toBe(false);
  });

  it("does not duplicate turns when viewport scrolls partway through an indented assistant paragraph or wrapped user prompt, and keeps indented markdown quotes as assistant text", async () => {
    let nowMs = Date.parse("2026-12-08T10:40:00.000Z");
    let screen = [
      "> Please walk me through the full Project Aurora hydrology and solar",
      "  microgrid feasibility numbers before the investor call.",
      "",
      "  First, the aquifer baseline confirms 18 liters per second sustainable draw.",
      "",
      "  > Quoted spec line: cistern covers 90 days of dry-season irrigation.",
      "",
      "  Second, the solar lithium array delivers 1.8 MWh overnight autonomy.",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "  ● Live 01:05 · listening · f6 mute · f7 hang up",
      "Gemini 4 Neon (XHigh) · ctx 20%",
    ].join("\n");

    const tailer = createLiveVoicePaneTailer({
      clock: () => nowMs,
      execFile: async () => ({ stdout: screen, stderr: "" }),
    });
    cleanupTasks.push(() => tailer.stop());

    // Initial full view: indented markdown blockquote `  > Quoted spec line` must stay part of assistant turn, NOT role=user
    const cand = makeCandidate({ sessionId: "sess:bad/chars!1234567890", isVoiceActive: true });
    await tailer.syncPanes([cand]);
    nowMs += 2_500;
    await tailer.syncPanes([cand]);
    const items1 = tailer.getItemsForSpace("athena");
    expect(items1).toHaveLength(2);
    expect(items1[0]!.role).toBe("user");
    expect(items1[1]!.role).toBe("assistant");
    expect(items1[1]!.text).toContain("> Quoted spec line: cistern covers 90 days");
    // Sanitized sessionId produces valid lv-* ID recognized by parseAgyFeedId
    expect(items1[0]!.id).toMatch(/^agy:[A-Za-z0-9._-]+:lv-/);

    // Scroll 1: top of viewport cuts partway through the wrapped user prompt (looks like an indented line!)
    nowMs += 1_000;
    screen = [
      "  microgrid feasibility numbers before the investor call.",
      "",
      "  First, the aquifer baseline confirms 18 liters per second sustainable draw.",
      "",
      "  > Quoted spec line: cistern covers 90 days of dry-season irrigation.",
      "",
      "  Second, the solar lithium array delivers 1.8 MWh overnight autonomy.",
      "",
      "You: Got it, what about the staging load profile?",
      "Athena: Staging sustains 240 requests per minute.",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "  ● Live 01:12 · listening · f6 mute · f7 hang up",
      "Gemini 4 Neon (XHigh) · ctx 21%",
    ].join("\n");
    await tailer.syncPanes([cand]);
    nowMs += 2_500;
    await tailer.syncPanes([cand]);
    const items2 = tailer.getItemsForSpace("athena");
    expect(items2).toHaveLength(4);
    expect(items2.map((i) => i.role)).toEqual(["user", "assistant", "user", "assistant"]);

    // Scroll 2: top of viewport cuts partway through the indented second paragraph of the assistant reply!
    nowMs += 1_000;
    screen = [
      "  Second, the solar lithium array delivers 1.8 MWh overnight autonomy.",
      "",
      "You: Got it, what about the staging load profile?",
      "Athena: Staging sustains 240 requests per minute.",
      "You: Perfect, wrap it up.",
      "────────────────────────────────",
      ">",
      "────────────────────────────────",
      "  ● Live 01:18 · listening · f6 mute · f7 hang up",
      "Gemini 4 Neon (XHigh) · ctx 21%",
    ].join("\n");
    await tailer.syncPanes([cand]);
    nowMs += 2_500;
    await tailer.syncPanes([cand]);
    const items3 = tailer.getItemsForSpace("athena");
    expect(items3).toHaveLength(5);
    expect(items3.map((i) => i.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(items3[4]!.text).toBe("Perfect, wrap it up.");
  });
});
