import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FeedItem } from "@desk-v2/schema";
import { readFeedFileItems, readSpaceFeed } from "@desk-v2/server";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const SPACE = "space-1";
const at = (n: number) => new Date(Date.UTC(2026, 11, 2, 17, 0, n)).toISOString();

function storedLine(n: number, text: string, role = n % 2 === 0 ? "user" : "assistant"): string {
  return `${JSON.stringify({ id: `agy:sid:${role === "user" ? "u" : "a"}-${n}`, paneId: "w1:p1", role, text, at: at(n), local: false, _s: 1 })}\n`;
}

/** What the pane tailer passes in: a new object on every rebuild. */
function liveTurn(text: string): FeedItem {
  return { id: "agy:sid:lv-1", paneId: "w1:p1", role: "user", text, at: at(50), local: false };
}

describe("live voice feed rebuilds", () => {
  it("normalises a stored message once, not on every rebuild, and still matches new and rewritten rows", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-voice-memo-"));
    dirs.push(stateDir);
    fs.mkdirSync(path.join(stateDir, "feeds"));
    const feedPath = path.join(stateDir, "feeds", `${SPACE}.jsonl`);
    fs.writeFileSync(feedPath, Array.from({ length: 20 }, (_, n) => storedLine(n, `Stored message ${n}`)).join(""));

    const rebuild = (live: string) => readSpaceFeed(stateDir, stateDir, SPACE, 150, [liveTurn(live)]).map((it) => it.id);
    // 300 lines and trusted rows: the arguments readSpaceFeed uses, so these are the cached rows.
    const rows = readFeedFileItems(feedPath, 300, { trustedNative: true });
    let textReads = 0;
    for (const item of rows) {
      const { text } = item;
      Object.defineProperty(item, "text", { get: () => (textReads++, text) });
    }

    expect(rebuild("What is the build status")).toContain("agy:sid:lv-1");
    expect(textReads).toBe(20);
    expect(rebuild("What is the build status now")).toContain("agy:sid:lv-1");
    expect(textReads).toBe(20);

    // The transcript catches up: the provisional turn gives way to the stored one.
    fs.appendFileSync(feedPath, storedLine(60, "“What is the build status now?”"));
    const caughtUp = rebuild("What is the build status now");
    expect(caughtUp).toContain("agy:sid:u-60");
    expect(caughtUp).not.toContain("agy:sid:lv-1");
    expect(textReads).toBe(20);

    // The same id rewritten with other text is a new row, not the remembered one.
    fs.writeFileSync(feedPath, storedLine(60, "Something else entirely"));
    expect(rebuild("What is the build status now")).toContain("agy:sid:lv-1");
  });
});
