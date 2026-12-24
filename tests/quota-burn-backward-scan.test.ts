import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentKind, Space } from "@desk-v2/schema";
import { createQuotaBurnService, scanTranscriptBurnAsync } from "@desk-v2/server";

const MB = 1024 * 1024;
const nowMs = Date.parse("2026-12-24T19:00:00.000Z");
const isoAgo = (mins: number): string => new Date(nowMs - mins * 60_000).toISOString();

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeTranscript(lines: ReadonlyArray<string>, file?: string): string {
  let target = file;
  if (!target) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-burn-scan-"));
    tmpDirs.push(dir);
    target = path.join(dir, "transcript.jsonl");
  }
  fs.writeFileSync(target, lines.join("\n") + "\n");
  fs.utimesSync(target, nowMs / 1000, nowMs / 1000);
  return target;
}

function claudeLine(id: string, minsAgo: number, tokens: number, pad = ""): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: isoAgo(minsAgo),
    message: { id, content: pad, usage: { input_tokens: tokens, output_tokens: 0 } },
  });
}

function codexLine(minsAgo: number, tokens: number, runningTotal: number): string {
  return JSON.stringify({
    type: "event_msg",
    timestamp: isoAgo(minsAgo),
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 0 },
        total_token_usage: { total_tokens: runningTotal },
      },
    },
  });
}

function agyLine(step: number, minsAgo: number, tokens: number): string {
  return JSON.stringify({
    type: "PLANNER_RESPONSE",
    step_index: step,
    created_at: isoAgo(minsAgo),
    input_tokens: tokens,
    output_tokens: 0,
  });
}

describe("quota burn backward transcript scan", () => {
  it("counts every token of a transcript over 2 MB that lies fully inside the window", async () => {
    const pad = "x".repeat(10_000);
    // 700 lines of about 10 KB, from 280 minutes ago to now: 7 MB, 4 chunks
    const lines = Array.from({ length: 700 }, (_, i) => claudeLine(`m${i}`, 280 - i * 0.4, 100 + i, pad));
    const file = writeTranscript(lines);
    expect(fs.statSync(file).size).toBeGreaterThan(6 * MB);

    const expected5h = lines.reduce((sum, _, i) => sum + 100 + i, 0);
    const expected30m = lines.reduce((sum, _, i) => (280 - i * 0.4 <= 30 ? sum + 100 + i : sum), 0);
    expect(await scanTranscriptBurnAsync(file, "claude", nowMs)).toEqual({
      tokens5h: expected5h,
      tokens30m: expected30m,
      sawTokenFields: true,
      partial: false,
    });
  });

  it("stops after the first chunk that is wholly older than the window", async () => {
    const pad = "x".repeat(10_000);
    const inWindow = Array.from({ length: 300 }, (_, i) => claudeLine(`new${i}`, 299 - i * 0.9, 10, pad));
    const old = Array.from({ length: 900 }, (_, i) => claudeLine(`old${i}`, 1300 - i, 7, pad));
    // An in-window line at the very start of the file is counted only if the scan reads that far
    const sentinel = claudeLine("sentinel", 1, 1_000_000);
    const file = writeTranscript([sentinel, ...old, ...inWindow]);
    expect(fs.statSync(file).size).toBeGreaterThan(11 * MB);

    expect(await scanTranscriptBurnAsync(file, "claude", nowMs)).toMatchObject({ tokens5h: 3000, partial: false });
  });

  it("keeps an entry exactly on the 5-hour cutoff and drops the one just before it", async () => {
    const file = writeTranscript([
      claudeLine("before", 300 + 1 / 60_000, 1),
      claudeLine("on", 300, 10),
      claudeLine("after", 299, 100),
    ]);
    for (const chunkBytes of [64, 150, 2 * MB]) {
      const scan = await scanTranscriptBurnAsync(file, "claude", nowMs, { chunkBytes, maxBytes: 64 * MB });
      expect(scan).toMatchObject({ tokens5h: 110, partial: false });
    }
  });

  it("reads past an old line replayed after newer ones", async () => {
    const recent = Array.from({ length: 40 }, (_, i) => claudeLine(`m${i}`, 60 - i, 5));
    const lines = [...recent.slice(0, 20), claudeLine("replayed", 900, 9999), ...recent.slice(20)];
    const file = writeTranscript(lines);
    const scan = await scanTranscriptBurnAsync(file, "claude", nowMs, { chunkBytes: 1000, maxBytes: 64 * MB });
    expect(scan).toMatchObject({ tokens5h: 200, partial: false });
  });

  // Sizes below one line, at one line and across several lines put a seam at every byte offset,
  // inside multi-byte characters and on newlines included
  const seamCases: ReadonlyArray<{ agent: AgentKind; lines: string[]; tokens5h: number; tokens30m: number }> = [
    {
      agent: "claude",
      lines: [
        claudeLine("a", 40, 1, "\u00e9\u4e2d\u{1f642}"),
        claudeLine("dup", 35, 10, "\u{1f642}\u{1f642}"),
        claudeLine("dup", 20, 100, "\u4e2d\u00e9"),
        claudeLine("dup", 19, 100),
        claudeLine("b\u{1f642}", 5, 1000),
      ],
      tokens5h: 1101,
      tokens30m: 1100,
    },
    {
      agent: "codex",
      lines: [codexLine(40, 1, 1), codexLine(20, 10, 11), codexLine(19, 10, 11), codexLine(5, 100, 111)],
      tokens5h: 111,
      tokens30m: 110,
    },
    {
      agent: "agy",
      lines: [agyLine(1, 40, 1), agyLine(2, 20, 10), agyLine(2, 19, 99), agyLine(3, 5, 100)],
      tokens5h: 111,
      tokens30m: 110,
    },
  ];
  it.each(seamCases)("counts each $agent line exactly once wherever the seam falls", async (c) => {
    const file = writeTranscript(c.lines);
    const size = fs.statSync(file).size;
    for (let chunkBytes = 1; chunkBytes <= size + 1; chunkBytes++) {
      const scan = await scanTranscriptBurnAsync(file, c.agent, nowMs, { chunkBytes, maxBytes: 64 * MB });
      expect(scan, `chunkBytes ${chunkBytes}`).toEqual({
        tokens5h: c.tokens5h,
        tokens30m: c.tokens30m,
        sawTokenFields: true,
        partial: false,
      });
    }
  });

  it("sets partial only when the ceiling cuts the file inside the window", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => claudeLine(`m${i}`, 100 - i, 1));
    const file = writeTranscript(lines);
    const size = fs.statSync(file).size;
    const atSize = await scanTranscriptBurnAsync(file, "claude", nowMs, { chunkBytes: 100, maxBytes: size });
    expect(atSize).toMatchObject({ tokens5h: 10, partial: false });
    const below = await scanTranscriptBurnAsync(file, "claude", nowMs, { chunkBytes: 100, maxBytes: size - 1 });
    expect(below).toMatchObject({ tokens5h: 9, partial: true });
  });

  it("reports partial burn telemetry when a session exceeds the default 64 MB ceiling", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "desk-burn-cap-"));
    tmpDirs.push(root);
    const projectDir = path.join(root, "home", ".claude", "projects", "demo");
    fs.mkdirSync(projectDir, { recursive: true });
    const pad = "x".repeat(MB);
    const file = path.join(projectDir, "big-session.jsonl");
    const lineCount = 70;
    writeTranscript(Array.from({ length: lineCount }, (_, i) => claudeLine(`m${i}`, 100 - i, 1, pad)), file);

    const service = createQuotaBurnService({
      deskV1StateDir: path.join(root, "v1"),
      homeDir: path.join(root, "home"),
      clock: () => nowMs,
    });
    const space = {
      spaceKey: "demo",
      label: "demo",
      primaryPaneId: "w1:p1",
      panes: [{ paneId: "w1:p1", agent: "claude", status: "working", cwd: null }],
      feed: [],
    } as unknown as Space;
    const sessions = new Map([["w1:p1", "big-session"]]);

    const capped = await service.refreshNow([space], [], sessions);
    expect(capped.partial).toBe(true);
    // 64 MB holds 63 whole lines of just over 1 MB
    expect(capped.totalTokens5h).toBe(63);

    writeTranscript([claudeLine("only", 10, 5)], file);
    const complete = await service.refreshNow([space], [], sessions);
    expect(complete).toMatchObject({ partial: false, totalTokens5h: 5 });
  });
});
