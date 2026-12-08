import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  DeskSnapshot,
  EMPTY_FLEET_TELEMETRY,
  MAX_WS_MESSAGE_BYTES,
  type FeedItem,
  type Space,
} from "@desk-v2/schema";
import {
  DEFAULT_FEED_WINDOW_ITEMS,
  orderAndCoalesceFeed,
} from "../packages/server/src/adapters/feedOrdering.js";
import {
  FIRST_READ_BYTES,
  KEEP_FEED_LINES,
  makeNativeFeedReader,
  TRIM_THRESHOLD_LINES,
} from "../packages/server/src/adapters/feedReader.js";
import {
  DEFAULT_SPACE_FEED_ITEMS,
  enforceSnapshotByteBudget,
  measureWsSnapshotBytes,
  patchSnapshotSpacesFeed,
  readSpaceFeed,
  SNAPSHOT_MAX_BYTES,
} from "../packages/server/src/adapters/herdrArtifacts.js";
import { buildDemoFixture } from "../packages/server/src/fixtures.js";
import { createSqliteEventStore } from "../packages/server/src/store/sqlite.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Lean Feed History Window & Snapshot Budget", () => {
  it("raises disk retention and cold-start read window without trimming a 600-item session", async () => {
    expect(KEEP_FEED_LINES).toBe(1200);
    expect(TRIM_THRESHOLD_LINES).toBe(1400);
    expect(FIRST_READ_BYTES).toBe(2_000_000);
    expect(DEFAULT_FEED_WINDOW_ITEMS).toBe(150);
    expect(DEFAULT_SPACE_FEED_ITEMS).toBe(150);

    const tmp = makeTempDir("desk-v2-feed-history-");
    const home = path.join(tmp, "home");
    const stateDir = path.join(tmp, "desk-v2");
    const v1Dir = path.join(tmp, "desk-v1");
    const sid = "long-day-session";
    const logsDir = path.join(home, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tp = path.join(logsDir, "transcript_full.jsonl");

    // Build a > 900 KB transcript (exceeding the old 600 KB FIRST_READ_BYTES) with 220 turns
    const filler = "x".repeat(3_600);
    const lines: string[] = [];
    const baseMs = Date.parse("2026-12-02T10:00:00.000Z");
    for (let i = 0; i < 220; i++) {
      lines.push(
        JSON.stringify({
          type: i % 2 === 0 ? "USER_INPUT" : "PLANNER_RESPONSE",
          step_index: i + 1,
          created_at: new Date(baseMs + i * 1000).toISOString(),
          content: i % 2 === 0
            ? `<USER_REQUEST>Turn ${i} prompt ${filler}</USER_REQUEST>`
            : `Turn ${i} answer ${filler}`,
        })
      );
    }
    const rawText = lines.join("\n") + "\n";
    expect(Buffer.byteLength(rawText, "utf8")).toBeGreaterThan(750_000);
    fs.writeFileSync(tp, rawText, "utf8");

    const store = createSqliteEventStore(":memory:");
    try {
      const reader = makeNativeFeedReader({ stateDir, deskV1StateDir: v1Dir, store, homeDir: home });
      const written = await reader.syncFromPanes([
        {
          spaceKey: "athena-day",
          paneId: "w2D:p9X",
          agent: "agy",
          sessionId: sid,
          cwd: "/Users/alice/Code/desk-v2",
          local: false,
        },
      ]);
      expect(written).toBe(true);

      // All 220 lines persisted without premature trim
      const feedPath = reader.getFeedPath("athena-day");
      const persistedLines = fs
        .readFileSync(feedPath, "utf8")
        .split("\n")
        .filter((l) => l.trim().length > 0);
      expect(persistedLines.length).toBe(220);

      // Cold start captured Turn 0 from before the old 600 KB cutoff
      expect(persistedLines[0]).toContain("Turn 0 prompt");

      // Default readSpaceFeed window now returns 150 items (up from 35)
      const feed = readSpaceFeed(v1Dir, stateDir, "athena-day");
      expect(feed.length).toBe(150);
      expect(feed[0]?.text).toContain("Turn 70");
      expect(feed[feed.length - 1]?.text).toContain("Turn 219");

      // Fast patch path also preserves the 150-item window instead of shrinking back to 35
      const fixture = buildDemoFixture();
      const space: Space = {
        ...fixture.spaces[0]!,
        spaceKey: "athena-day",
        feed: [],
      };
      const patched = patchSnapshotSpacesFeed([space], new Set(["athena-day"]), v1Dir, stateDir);
      expect(patched.changed).toBe(true);
      expect(patched.spaces[0]!.feed.length).toBe(150);
    } finally {
      store.close();
    }
  });

  it("prevents activity chips and turn receipts from starving conversation turns in orderAndCoalesceFeed", () => {
    const baseMs = Date.parse("2026-12-02T12:00:00.000Z");
    const items: FeedItem[] = [];
    // 60 conversation turns interleaved with 140 turn-receipt activity items (cannot be coalesced away)
    let seq = 0;
    for (let i = 0; i < 60; i++) {
      items.push({
        id: `conv-${i}`,
        paneId: "w1A:p1",
        role: i % 2 === 0 ? "user" : "assistant",
        text: `Conversation turn ${i}`,
        at: new Date(baseMs + seq++ * 1000).toISOString(),
        local: false,
      });
      for (let r = 0; r < 2; r++) {
        items.push({
          id: `rcpt-${i}-${r}`,
          paneId: "w1A:p1",
          role: "activity",
          text: `Turn complete · ${i}-${r}`,
          at: new Date(baseMs + seq++ * 1000).toISOString(),
          local: false,
          turnReceipt: {
            durationMs: 2000,
            toolCount: 2,
            filesTouched: [],
            linesAdded: null,
            linesRemoved: null,
            ctxBeforePct: 20,
            ctxAfterPct: 21,
            turnKey: `tk-${i}-${r}`,
          },
        });
      }
    }
    // Plus 20 trailing receipts after the final conversation turn
    for (let t = 0; t < 20; t++) {
      items.push({
        id: `tail-rcpt-${t}`,
        paneId: "w1A:p1",
        role: "activity",
        text: `Tail receipt ${t}`,
        at: new Date(baseMs + seq++ * 1000).toISOString(),
        local: false,
        turnReceipt: {
          durationMs: 1000,
          toolCount: 1,
          filesTouched: [],
          linesAdded: null,
          linesRemoved: null,
          ctxBeforePct: 21,
          ctxAfterPct: 22,
          turnKey: `tail-${t}`,
        },
      });
    }

    // 60 conv + 140 activity = 200 items -> slicing to 150 must keep ALL 60 conv turns + newest 90 activities
    const ordered = orderAndCoalesceFeed(items, 150);
    expect(ordered.length).toBe(150);
    const keptConv = ordered.filter((it) => it.role !== "activity");
    expect(keptConv.length).toBe(60);
    expect(keptConv[0]?.id).toBe("conv-0");
    expect(keptConv[keptConv.length - 1]?.id).toBe("conv-59");
    // Exact chronological order preserved
    for (let i = 1; i < ordered.length; i++) {
      expect(Date.parse(ordered[i]!.at)).toBeGreaterThanOrEqual(Date.parse(ordered[i - 1]!.at));
    }
  });

  it("keeps latest live activity in a 200-turn conversation without pulling ancient activity forward", () => {
    const baseMs = Date.parse("2026-12-02T13:00:00.000Z");
    const items: FeedItem[] = [
      {
        id: "ancient-act",
        paneId: "w1A:p1",
        role: "activity",
        text: "Ancient tool call",
        at: new Date(baseMs).toISOString(),
        local: false,
      },
    ];
    for (let i = 0; i < 200; i++) {
      items.push({
        id: `msg-${i}`,
        paneId: "w1A:p1",
        role: i % 2 === 0 ? "user" : "assistant",
        text: `Message ${i}`,
        at: new Date(baseMs + (i + 1) * 1000).toISOString(),
        local: false,
      });
    }
    items.push({
      id: "live-act",
      paneId: "w1A:p1",
      role: "activity",
      text: "Running tests...",
      at: new Date(baseMs + 300_000).toISOString(),
      local: false,
    });

    const ordered = orderAndCoalesceFeed(items, 150);
    expect(ordered.length).toBe(150);
    expect(ordered.some((it) => it.id === "ancient-act")).toBe(false);
    expect(ordered[ordered.length - 1]?.id).toBe("live-act");
    expect(ordered.filter((it) => it.role !== "activity").length).toBe(149);
  });

  it("sheds stale activity first under SNAPSHOT_MAX_BYTES while protecting ATHENA conversation turns", () => {
    const fixture = buildDemoFixture();
    const baseSpace = fixture.spaces[0]!;
    const makeItems = (prefix: string, convCount: number, actCount: number): FeedItem[] => {
      const out: FeedItem[] = [];
      const baseMs = Date.parse("2026-12-02T14:00:00.000Z");
      for (let i = 0; i < actCount; i++) {
        out.push({
          id: `${prefix}-act-${i}`,
          paneId: "w1A:p1",
          role: "activity",
          text: `Tool chip ${i}: ${"t".repeat(320)}`,
          at: new Date(baseMs + i * 1000).toISOString(),
          local: false,
          turnReceipt: {
            durationMs: 2500,
            toolCount: 3,
            filesTouched: ["src/a.ts", "src/b.ts"],
            linesAdded: 10,
            linesRemoved: 2,
            ctxBeforePct: 30,
            ctxAfterPct: 31,
            turnKey: `${prefix}-tk-${i}`,
          },
        });
      }
      for (let i = 0; i < convCount; i++) {
        out.push({
          id: `${prefix}-msg-${i}`,
          paneId: "w1A:p1",
          role: i % 2 === 0 ? "user" : "assistant",
          text: `Conversation ${prefix} #${i}: ${"m".repeat(520)}`,
          at: new Date(baseMs + (actCount + i) * 1000).toISOString(),
          local: false,
        });
      }
      return out;
    };

    const spaces: Space[] = [
      {
        ...baseSpace,
        spaceKey: "athena",
        workspaceId: "w1",
        label: "ATHENA",
        isAthena: true,
        feed: makeItems("athena", 110, 30),
      },
      ...Array.from({ length: 6 }, (_, idx) => ({
        ...baseSpace,
        spaceKey: `worker-${idx}`,
        workspaceId: `w${idx + 2}`,
        label: `WORKER ${idx}`,
        isAthena: false,
        feed: makeItems(`w${idx}`, 65, 85),
      })),
    ];

    const rawSnap: DeskSnapshot = {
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
    };

    expect(measureWsSnapshotBytes(rawSnap)).toBeGreaterThan(SNAPSHOT_MAX_BYTES);
    const bounded = enforceSnapshotByteBudget(rawSnap);
    const boundedBytes = measureWsSnapshotBytes(bounded);

    expect(boundedBytes).toBeLessThanOrEqual(SNAPSHOT_MAX_BYTES);
    expect(boundedBytes).toBeLessThan(MAX_WS_MESSAGE_BYTES);

    // Schema remains 100% backwards-compatible
    const decoded = Schema.decodeUnknownSync(DeskSnapshot)(bounded);
    expect(decoded.spaces.length).toBe(7);

    // ATHENA keeps substantially more conversation history than background worker Spaces
    const athenaConv = bounded.spaces[0]!.feed.filter((it) => it.role !== "activity").length;
    const worker0Conv = bounded.spaces[1]!.feed.filter((it) => it.role !== "activity").length;
    expect(athenaConv).toBeGreaterThan(worker0Conv);
    expect(athenaConv).toBeGreaterThan(80);

    // Latest 2 activity receipts per Space survive Stage 1a shedding
    for (const sp of bounded.spaces) {
      const acts = sp.feed.filter((it) => it.role === "activity");
      expect(acts.length).toBeGreaterThanOrEqual(2);
    }
  });
});
