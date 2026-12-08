import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  buildDemoFixture,
  createSqliteEventStore,
  enforceSnapshotByteBudget,
  FEED_TRUNCATION_SUFFIX,
  makeNativeFeedReader,
  MAX_EVENT_TEXT,
  measureWsSnapshotBytes,
  parseTranscriptLine,
  readSpaceFeed,
  redactSecrets,
  SNAPSHOT_MAX_BYTES,
  truncateEventText,
} from "@desk-v2/server";
import { DeskSnapshot, EMPTY_FLEET_TELEMETRY, MAX_WS_MESSAGE_BYTES, type Space } from "@desk-v2/schema";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Native Transcript Feed Reader (standalone Desk v2 ingestion)", () => {
  it("parses Antigravity, Claude, and Codex records cleanly and redacts secrets", () => {
    const fallback = "2026-11-26T22:00:00.000Z";

    const agyUser = parseTranscriptLine(
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 1,
        created_at: fallback,
        content: "<USER_REQUEST>Ship Desk v2 live on 8765</USER_REQUEST>",
      }),
      "agy",
      false,
      fallback
    );
    expect(agyUser.length).toBe(1);
    expect(agyUser[0]?.role).toBe("user");
    expect(agyUser[0]?.text).toBe("Ship Desk v2 live on 8765");
    expect(agyUser[0]?.local).toBe(false);

    const agyActivity = parseTranscriptLine(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: fallback,
        content: "",
        tool_calls: [{ name: "run_command", args: { toolSummary: "Build on Worker A" } }],
      }),
      "agy",
      false,
      fallback
    );
    expect(agyActivity[0]?.role).toBe("activity");
    expect(agyActivity[0]?.text).toBe("run_command(Build on Worker A)");

    const claudeAssistant = parseTranscriptLine(
      JSON.stringify({
        type: "assistant",
        uuid: "u-cl-1",
        timestamp: fallback,
        cwd: "/Users/alice/Code/desk-v2",
        message: { content: [{ type: "text", text: `Key is ${"AIza" + "SyD1234567890abcdefghijklmnopqrstuv"}` }] },
      }),
      "claude",
      false,
      fallback
    );
    expect(claudeAssistant.length).toBe(1);
    expect(claudeAssistant[0]?.text).toContain("(key hidden)");
    expect(claudeAssistant[0]?.text).not.toContain("AIzaSy");
    expect(claudeAssistant[0]?.local).toBe(true); // secret redaction forces local=true!

    const codexReply = parseTranscriptLine(
      JSON.stringify({
        type: "response_item",
        timestamp: fallback,
        payload: { type: "message", role: "assistant", content: [{ text: "Tests passed." }] },
      }),
      "codex",
      false,
      fallback
    );
    expect(codexReply[0]?.role).toBe("assistant");
    expect(codexReply[0]?.text).toBe("Tests passed.");

    expect(redactSecrets(`token ${["sk", "ant", "abcdefghijklmnopqrstuvwxyz1234"].join("-")}`)).toBe("token (key hidden)");
  });

  it("tails incremental Antigravity transcript lines into ~/.desk-v2/feeds with SQLite offsets and zero duplicates", async () => {
    const tmp = makeTempDir("desk-v2-feed-");
    try {
      const home = path.join(tmp, "home");
      const stateDir = path.join(tmp, "desk-v2");
      const v1Dir = path.join(tmp, "desk-v1");
      const sid = "conv-test-1234";
      const logsDir = path.join(home, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      fs.mkdirSync(path.join(v1Dir, "agy-sessions"), { recursive: true });

      const tp = path.join(logsDir, "transcript.jsonl");
      fs.writeFileSync(
        tp,
        JSON.stringify({ type: "USER_INPUT", step_index: 1, created_at: "2026-11-26T22:01:00Z", content: "<USER_REQUEST>First message</USER_REQUEST>" }) + "\n"
      );
      fs.writeFileSync(
        path.join(v1Dir, "agy-sessions", "w3A_p1.json"),
        JSON.stringify({ pane_id: "w3A:p1", session_id: sid, transcript_path: tp, cwd: "/Users/alice/Code/desk-v2" })
      );

      const store = createSqliteEventStore(":memory:");
      const reader = makeNativeFeedReader({ stateDir, deskV1StateDir: v1Dir, store, homeDir: home });
      const paneRef = {
        spaceKey: "desk-v2-key",
        paneId: "w3A:p1",
        agent: "agy" as const,
        sessionId: null,
        cwd: "/Users/alice/Code/desk-v2",
        local: false,
      };

      const wrote1 = await reader.syncFromPanes([paneRef]);
      expect(wrote1).toBe(true);
      const wroteDup = await reader.syncFromPanes([paneRef]);
      expect(wroteDup).toBe(false);

      // Append a new reply and sync again -> only the new line is appended
      fs.appendFileSync(
        tp,
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, created_at: "2026-11-26T22:02:00Z", content: "Second reply ready." }) + "\n"
      );
      const wrote2 = await reader.syncFromPanes([paneRef]);
      expect(wrote2).toBe(true);

      // Start a second Antigravity session in the SAME Space with step_index=1 -> must NOT collide or be dropped!
      const sid2 = "conv-test-5678";
      const logsDir2 = path.join(home, ".gemini", "antigravity-cli", "brain", sid2, ".system_generated", "logs");
      fs.mkdirSync(logsDir2, { recursive: true });
      const tp2 = path.join(logsDir2, "transcript.jsonl");
      fs.writeFileSync(
        tp2,
        JSON.stringify({ type: "USER_INPUT", step_index: 1, created_at: "2026-11-26T22:03:00Z", content: "<USER_REQUEST>Fresh session step 1</USER_REQUEST>" }) + "\n"
      );
      fs.writeFileSync(
        path.join(v1Dir, "agy-sessions", "w3A_p1.json"),
        JSON.stringify({ pane_id: "w3A:p1", session_id: sid2, transcript_path: tp2, cwd: "/Users/alice/Code/desk-v2" })
      );
      const wrote3 = await reader.syncFromPanes([paneRef]);
      expect(wrote3).toBe(true);

      const lines = fs
        .readFileSync(reader.getFeedPath("desk-v2-key"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { id: string; text: string; role: string });
      expect(lines.length).toBe(3);
      expect(lines[0]?.text).toBe("First message");
      expect(lines[1]?.text).toBe("Second reply ready.");
      expect(lines[2]?.text).toBe("Fresh session step 1");
      expect(lines[0]?.id).not.toBe(lines[2]?.id);
      store.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("splits multi-turn <talker_agent_context> into individual clean user and assistant events with per-turn timestamps", () => {
    const fallback = "2026-11-29T00:35:08Z";
    const sid = "athena-voice-session-1";
    const voiceStep = JSON.stringify({
      type: "USER_INPUT",
      step_index: 357,
      created_at: fallback,
      content: [
        "<USER_REQUEST>",
        "<voice_instructions>",
        "With <talker_agent_context>, a live voice handles casual chat and speaks your reply.",
        "</voice_instructions>",
        "<talker_agent_context>",
        '[2026-11-28T16:18:01-08:00] user: "Just notify me when they\'re done."',
        '[2026-11-28T16:18:27-08:00] talker: "I\'ll alert you the instant the permission updates finish pushing."',
        '[2026-11-28T16:29:06-08:00] user: "How we doing? I\'m checking in."',
        '[2026-11-28T16:29:08-08:00] talker: "All updates are deployed: Desk 1.0.2 is live in AltStore."',
        '[2026-11-28T16:29:22-08:00] user: "Have we got any other active work right now?"',
        '[2026-11-28T16:29:27-08:00] talker: "All active tasks are complete and all Desk spaces are aligned."',
        '[2026-11-28T16:31:20-08:00] user: "Where am I installing the Mac application from?"',
        '[2026-11-28T16:31:25-08:00] talker: "You can install the Universal macOS app directly from your Downloads folder."',
        "</talker_agent_context>",
        "</USER_REQUEST>",
        "<ADDITIONAL_METADATA>",
        "The user has uploaded 4 audio file(s).",
        "</ADDITIONAL_METADATA>",
      ].join("\n"),
    });

    const events = parseTranscriptLine(voiceStep, "agy", false, fallback, sid);
    expect(events.length).toBe(8);
    expect(events.map((e) => e.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(events[0]?.text).toBe("Just notify me when they're done.");
    expect(events[0]?.at).toBe("2026-11-29T00:18:01Z");
    expect(events[1]?.text).toBe("I'll alert you the instant the permission updates finish pushing.");
    expect(events[1]?.at).toBe("2026-11-29T00:18:27Z");
    expect(events[6]?.text).toBe("Where am I installing the Mac application from?");
    expect(events[7]?.text).toBe("You can install the Universal macOS app directly from your Downloads folder.");
    for (const ev of events) {
      expect(ev.text).not.toMatch(/^\[2026-/);
      expect(ev.text).not.toMatch(/^(?:user|talker):/i);
      expect(ev.text.startsWith('"')).toBe(false);
      expect(ev.text.endsWith('"')).toBe(false);
    }
  });

  it("handles cutoff talker fragments, untimestamped synthetic user lines, and non-voice prompts cleanly", () => {
    const fallback = "2026-11-29T00:36:09Z";
    const sid = "athena-voice-session-2";
    const mixedVoice = JSON.stringify({
      type: "USER_INPUT",
      step_index: 365,
      created_at: fallback,
      content: [
        "<USER_REQUEST>",
        "<talker_agent_context>",
        '[2026-11-28T16:35:08-08:00] talker: "I\'ll investigate the view state management.-"',
        '[2026-11-28T16:35:11-08:00] user: "Okay, great."',
        'user: "Investigate bidirectional approval sync between Desk and Antigravity."',
        '[2026-11-28T16:36:02-08:00] talker: "To fix the Feed view message-"',
        '[2026-11-28T16:36:03-08:00] user: "Can you see what is coming through on the feed?"',
        '[2026-11-28T16:36:08-08:00] talker: "I will inspect the active Feed state and message logs"',
        "</talker_agent_context>",
        "</USER_REQUEST>",
      ].join("\n"),
    });

    const events = parseTranscriptLine(mixedVoice, "agy", false, fallback, sid);
    expect(events.map((e) => ({ role: e.role, text: e.text, at: e.at }))).toEqual([
      {
        role: "assistant",
        text: "I'll investigate the view state management.",
        at: "2026-11-29T00:35:08Z",
      },
      {
        role: "user",
        text: "Okay, great.",
        at: "2026-11-29T00:35:11Z",
      },
      {
        role: "user",
        text: "Investigate bidirectional approval sync between Desk and Antigravity.",
        at: "2026-11-29T00:35:11Z",
      },
      {
        role: "user",
        text: "Can you see what is coming through on the feed?",
        at: "2026-11-29T00:36:03Z",
      },
      {
        role: "assistant",
        text: "I will inspect the active Feed state and message logs",
        at: "2026-11-29T00:36:08Z",
      },
    ]);

    // Same phrase at a later timestamp produces a distinct ID so real repeated utterances are kept
    const repeatedLater = parseTranscriptLine(
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 390,
        created_at: "2026-11-29T01:00:00Z",
        content: '<USER_REQUEST>\n<talker_agent_context>\n[2026-11-28T17:00:00-08:00] user: "Okay, great."\n</talker_agent_context>\n</USER_REQUEST>',
      }),
      "agy",
      false,
      "2026-11-29T01:00:00Z",
      sid
    );
    expect(repeatedLater.length).toBe(1);
    expect(repeatedLater[0]?.id).not.toBe(events[1]?.id);

    // Non-voice typed prompt with <voice_instructions> stripped cleanly
    const typedWithVoiceInstr = parseTranscriptLine(
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 10,
        created_at: fallback,
        content:
          "<USER_REQUEST>\n<voice_instructions>With <talker_agent_context>, reply cleanly.</voice_instructions>\nCheck deployment status now.\n</USER_REQUEST>",
      }),
      "agy",
      false,
      fallback,
      sid
    );
    expect(typedWithVoiceInstr.length).toBe(1);
    expect(typedWithVoiceInstr[0]?.role).toBe("user");
    expect(typedWithVoiceInstr[0]?.text).toBe("Check deployment status now.");

    // <CONTEXT_SUMMARY> compaction prompt is excluded completely
    const contextSummaryOnly = parseTranscriptLine(
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 11,
        created_at: fallback,
        content: "<CONTEXT_SUMMARY>\nPrevious conversation summary here.\n</CONTEXT_SUMMARY>",
      }),
      "agy",
      false,
      fallback,
      sid
    );
    expect(contextSummaryOnly).toEqual([]);
  });

  it("deduplicates overlapping <talker_agent_context> lines across consecutive USER_INPUT steps", async () => {
    const tmp = makeTempDir("desk-v2-voice-dedupe-");
    try {
      const home = path.join(tmp, "home");
      const stateDir = path.join(tmp, "desk-v2");
      const v1Dir = path.join(tmp, "desk-v1");
      const sid = "conv-voice-overlap";
      const logsDir = path.join(home, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      fs.mkdirSync(path.join(v1Dir, "agy-sessions"), { recursive: true });

      const tp = path.join(logsDir, "transcript_full.jsonl");
      const step1 = JSON.stringify({
        type: "USER_INPUT",
        step_index: 20,
        created_at: "2026-11-29T00:12:00Z",
        content: [
          "<USER_REQUEST>",
          "<talker_agent_context>",
          '[2026-11-28T16:10:15-08:00] user: "Okay, great."',
          'user: "Check permission menu matching."',
          '[2026-11-28T16:11:50-08:00] talker: "I will check permissionKeys now."',
          "</talker_agent_context>",
          "</USER_REQUEST>",
        ].join("\n"),
      });
      const step2 = JSON.stringify({
        type: "USER_INPUT",
        step_index: 24,
        created_at: "2026-11-29T00:15:00Z",
        content: [
          "<USER_REQUEST>",
          "<talker_agent_context>",
          '[2026-11-28T16:10:15-08:00] user: "Okay, great."',
          'user: "Check permission menu matching."',
          '[2026-11-28T16:11:50-08:00] talker: "I will check permissionKeys now."',
          '[2026-11-28T16:14:51-08:00] user: "Sounds good, ship it."',
          '[2026-11-28T16:14:58-08:00] talker: "Shipping the permission fix now."',
          "</talker_agent_context>",
          "</USER_REQUEST>",
        ].join("\n"),
      });
      fs.writeFileSync(tp, `${step1}\n${step2}\n`);
      fs.writeFileSync(
        path.join(v1Dir, "agy-sessions", "w2D_p9B.json"),
        JSON.stringify({ pane_id: "w2D:p9B", session_id: sid, transcript_path: tp, cwd: "/Users/alice/Code/desk-v2" })
      );

      const store = createSqliteEventStore(":memory:");
      const reader = makeNativeFeedReader({ stateDir, deskV1StateDir: v1Dir, store, homeDir: home });
      const wrote = await reader.syncFromPanes([
        {
          spaceKey: "athena-key",
          paneId: "w2D:p9B",
          agent: "agy",
          sessionId: null,
          cwd: "/Users/alice/Code/desk-v2",
          local: false,
        },
      ]);
      expect(wrote).toBe(true);

      const items = fs
        .readFileSync(reader.getFeedPath("athena-key"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { id: string; role: string; text: string; at: string });

      expect(items.length).toBe(5);
      expect(items.map((i) => `${i.role}:${i.text}`)).toEqual([
        "user:Okay, great.",
        "user:Check permission menu matching.",
        "assistant:I will check permissionKeys now.",
        "user:Sounds good, ship it.",
        "assistant:Shipping the permission fix now.",
      ]);
      store.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves 12,000-char assistant messages in full, cleanly truncates >24,000-char messages, and heals v1 4k cached entries on restart", async () => {
    expect(MAX_EVENT_TEXT).toBe(24_000);
    expect(FEED_TRUNCATION_SUFFIX).not.toContain("—");

    const fallback = "2026-11-29T12:30:00Z";
    const sid = "athena-long-brief";
    const twelveK = `Briefing start. ${"Section detail with recommendations. ".repeat(330)}Final conclusion.`;
    expect(twelveK.length).toBeGreaterThan(12_000);
    expect(twelveK.length).toBeLessThan(24_000);

    const parsed12k = parseTranscriptLine(
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 249, created_at: fallback, content: twelveK }),
      "agy",
      false,
      fallback,
      sid
    );
    expect(parsed12k.length).toBe(1);
    expect(parsed12k[0]?.text).toBe(twelveK);
    expect(parsed12k[0]?.text.endsWith("Final conclusion.")).toBe(true);

    const twentyEightK = "Long output line. ".repeat(1600);
    expect(twentyEightK.length).toBeGreaterThan(24_000);
    const parsed28k = parseTranscriptLine(
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 250, created_at: fallback, content: twentyEightK }),
      "agy",
      false,
      fallback,
      sid
    );
    expect(parsed28k.length).toBe(1);
    expect(parsed28k[0]!.text.length).toBeLessThanOrEqual(MAX_EVENT_TEXT);
    expect(parsed28k[0]!.text.endsWith(FEED_TRUNCATION_SUFFIX)).toBe(true);
    // Re-running truncateEventText (as readSpaceFeed does) is idempotent and keeps the notice intact
    expect(truncateEventText(parsed28k[0]!.text, MAX_EVENT_TEXT)).toBe(parsed28k[0]!.text);

    // End-to-end cache healing: pre-existing v1 4,000-char cached line + SQLite offset at EOF
    const tmp = makeTempDir("desk-v2-feed-heal-");
    try {
      const home = path.join(tmp, "home");
      const stateDir = path.join(tmp, "desk-v2");
      const v1Dir = path.join(tmp, "desk-v1");
      const logsDir = path.join(home, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      fs.mkdirSync(path.join(v1Dir, "agy-sessions"), { recursive: true });
      fs.mkdirSync(path.join(stateDir, "feeds"), { recursive: true });

      const tp = path.join(logsDir, "transcript_full.jsonl");
      const transcriptContent =
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 249, created_at: fallback, content: twelveK }) +
        "\n" +
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 250, created_at: "2026-11-29T12:31:00Z", content: twentyEightK }) +
        "\n";
      fs.writeFileSync(tp, transcriptContent);
      const st = fs.statSync(tp);
      fs.writeFileSync(
        path.join(v1Dir, "agy-sessions", "w2D_p9E.json"),
        JSON.stringify({ pane_id: "w2D:p9E", session_id: sid, transcript_path: tp, cwd: "/Users/alice" })
      );

      // Simulate v1 cache: truncated 4,000-char entry already written to feeds/athena-key.jsonl AND offset at EOF
      const oldTruncatedId = parsed12k[0]!.id;
      fs.writeFileSync(
        path.join(stateDir, "feeds", "athena-key.jsonl"),
        JSON.stringify({
          id: oldTruncatedId,
          paneId: "w2D:p9E",
          role: "assistant",
          text: twelveK.slice(0, 4000),
          at: fallback,
          local: false,
        }) + "\n"
      );

      const store = createSqliteEventStore(":memory:");
      store.setTranscriptOffset(`agy:${sid}`, `${st.dev}:${st.ino}`, st.size);

      const reader = makeNativeFeedReader({ stateDir, deskV1StateDir: v1Dir, store, homeDir: home });
      const paneRef = {
        spaceKey: "athena-key",
        paneId: "w2D:p9E",
        agent: "agy" as const,
        sessionId: null,
        cwd: "/Users/alice",
        local: false,
      };

      const healed = await reader.syncFromPanes([paneRef]);
      expect(healed).toBe(true);

      // Second sync must be a no-op (format version already upgraded to v2)
      const secondSync = await reader.syncFromPanes([paneRef]);
      expect(secondSync).toBe(false);

      // readSpaceFeed returns 2 deduped items: full 12k text (superseding old 4k line) and cleanly truncated 28k text
      const feed = readSpaceFeed(v1Dir, stateDir, "athena-key", 35);
      expect(feed.length).toBe(2);
      expect(feed[0]?.id).toBe(oldTruncatedId);
      expect(feed[0]?.text).toBe(twelveK);
      expect(feed[0]?.text.length).toBeGreaterThan(12_000);
      expect(feed[1]?.text.length).toBeLessThanOrEqual(MAX_EVENT_TEXT);
      expect(feed[1]?.text.endsWith(FEED_TRUNCATION_SUFFIX)).toBe(true);
      store.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps large multi-Space snapshots safely under 400 KB while preserving the newest replies intact", () => {
    expect(SNAPSHOT_MAX_BYTES).toBeLessThan(400 * 1024);
    expect(SNAPSHOT_MAX_BYTES).toBeLessThan(MAX_WS_MESSAGE_BYTES);

    const fixture = buildDemoFixture();
    const baseSpace = fixture.spaces[0]!;
    const makeSnapshot = (spaces: Space[]): DeskSnapshot => ({
      schemaVersion: "desk-v2-1",
      generatedAt: Date.now(),
      port: 8765,
      herdrOnline: true,
      herdrError: null,
      spaces,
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
      telemetry: EMPTY_FLEET_TELEMETRY,
    });

    // Case A: 12 Spaces x 10 messages of 12,000 chars (~1.44 MB raw) -> Stage 1 drops oldest, keeps newest 12k intact
    const big12k = "M".repeat(12_000);
    const heavySpaces: Space[] = Array.from({ length: 12 }, (_, si) => ({
      ...baseSpace,
      spaceKey: `space-${si}`,
      workspaceId: `w${si + 1}`,
      label: si === 0 ? "ATHENA" : `SPACE ${si}`,
      isAthena: si === 0,
      feed: Array.from({ length: 10 }, (_, fi) => ({
        id: `s${si}-f${fi}`,
        paneId: `w${si + 1}:p1`,
        role: "assistant" as const,
        text: `Reply ${si}-${fi}: ${big12k}`,
        at: `2026-11-29T12:0${fi}:00Z`,
        local: false,
      })),
    }));
    const rawHeavy = makeSnapshot(heavySpaces);
    expect(measureWsSnapshotBytes(rawHeavy)).toBeGreaterThan(1_000_000);

    const boundedHeavy = enforceSnapshotByteBudget(rawHeavy);
    const boundedHeavyBytes = measureWsSnapshotBytes(boundedHeavy);
    expect(boundedHeavyBytes).toBeLessThanOrEqual(SNAPSHOT_MAX_BYTES);
    expect(boundedHeavyBytes).toBeLessThan(400 * 1024);
    for (let si = 0; si < boundedHeavy.spaces.length; si++) {
      const feed = boundedHeavy.spaces[si]!.feed;
      expect(feed.length).toBeGreaterThanOrEqual(1);
      // Newest 12,000-char reply in every Space stays completely intact
      const newest = feed[feed.length - 1]!;
      expect(newest.id).toBe(`s${si}-f9`);
      expect(newest.text.length).toBeGreaterThan(12_000);
    }

    // Case B: 25 Spaces each with a single 24,000-char reply (~600 KB) -> Stage 2 trims cleanly under 400 KB
    const big24k = "B".repeat(23_900);
    const singleHugeSpaces: Space[] = Array.from({ length: 25 }, (_, si) => ({
      ...baseSpace,
      spaceKey: `huge-${si}`,
      workspaceId: `w${si + 20}`,
      label: si === 0 ? "ATHENA" : `HUGE ${si}`,
      isAthena: si === 0,
      feed: [
        {
          id: `h${si}-0`,
          paneId: `w${si + 20}:p1`,
          role: "assistant" as const,
          text: `Single ${si}: ${big24k}`,
          at: "2026-11-29T12:30:00Z",
          local: si === 1,
        },
      ],
    }));
    const rawSingleHuge = makeSnapshot(singleHugeSpaces);
    expect(measureWsSnapshotBytes(rawSingleHuge)).toBeGreaterThan(550_000);

    const boundedSingleHuge = enforceSnapshotByteBudget(rawSingleHuge);
    const boundedSingleBytes = measureWsSnapshotBytes(boundedSingleHuge);
    expect(boundedSingleBytes).toBeLessThanOrEqual(SNAPSHOT_MAX_BYTES);
    expect(boundedSingleBytes).toBeLessThan(400 * 1024);
    // Privacy flag on Space 1's trimmed feed item is strictly preserved and snapshot decodes through Effect Schema
    expect(boundedSingleHuge.spaces[1]!.feed[0]?.local).toBe(true);
    expect(boundedSingleHuge.spaces.some((s) => s.feed[0]?.text.includes("Truncated to fit snapshot budget"))).toBe(true);
    const decoded = Schema.decodeUnknownSync(DeskSnapshot)(boundedSingleHuge);
    expect(decoded.spaces.length).toBe(25);
  });
});
