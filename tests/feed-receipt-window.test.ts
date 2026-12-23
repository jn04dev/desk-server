import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FeedItem, Space } from "@desk-v2/schema";
import {
  buildDemoFixture,
  createSpaceStateTracker,
  createSqliteEventStore,
  patchSnapshotSpacesFeed,
  readSpaceFeed,
} from "@desk-v2/server";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()?.();
});

const PANE = "w9A:p1";
const KEY = "receipt-window";
const T0 = Date.parse("2026-12-01T09:00:00.000Z");

/** Drives the real poll path (applyToSpaces) and transcript fast path (patchSnapshotSpacesFeed) over one feed file. */
function harness(opts: { readonly saveReceipts: boolean }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-receipts-"));
  cleanup.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const v1Dir = path.join(tmp, "v1");
  const stateDir = path.join(tmp, "v2");
  fs.mkdirSync(path.join(stateDir, "feeds"), { recursive: true });
  const store = createSqliteEventStore(path.join(tmp, "desk-v2.db"));
  cleanup.push(() => store.close());

  let now = T0;
  const tracker = createSpaceStateTracker({
    store,
    // Without a stateDir the tracker cannot save receipts, which is the same fallback as a failed write.
    ...(opts.saveReceipts ? { stateDir } : {}),
    clock: () => now,
    resolveGitBranch: async () => null,
  });
  const demo = buildDemoFixture().spaces[1]!;
  const feedFile = path.join(stateDir, "feeds", `${KEY}.jsonl`);
  let messages = 0;
  const say = (): void => {
    now += 1_000;
    messages += 1;
    const item: FeedItem = {
      id: `m-${messages}`,
      paneId: PANE,
      role: "assistant",
      text: `Message ${messages}`,
      at: new Date(now).toISOString(),
      local: false,
    };
    fs.appendFileSync(feedFile, `${JSON.stringify(item)}\n`);
  };
  const space = (status: "working" | "idle"): Space => ({
    ...demo,
    spaceKey: KEY,
    status,
    blockedCount: 0,
    local: false,
    primaryPaneId: PANE,
    panes: [{ ...demo.panes[0]!, paneId: PANE, status, local: false }],
    feed: readSpaceFeed(v1Dir, stateDir, KEY),
  });
  const poll = (status: "working" | "idle"): Space => {
    now += 100;
    return tracker.applyToSpaces([space(status)])[0]!;
  };
  const fast = (from: Space): Space =>
    patchSnapshotSpacesFeed([from], new Set([KEY]), v1Dir, stateDir, now).spaces[0]!;
  const turn = (length: number): Space => {
    poll("working");
    for (let i = 0; i < length; i++) say();
    return poll("idle");
  };
  return { say, poll, fast, turn };
}

const ids = (space: Space): string[] => space.feed.map((f) => f.id);
const receipts = (space: Space): string[] => space.feed.filter((f) => f.turnReceipt).map((f) => f.id);

describe("turn receipts share one feed window across the poll and the transcript fast path", () => {
  it.each([3, 8, 20])("keeps rows stable between the two paths with %i messages per turn", (turnLength) => {
    const h = harness({ saveReceipts: true });
    for (let t = 0; t < Math.ceil(200 / turnLength); t++) h.turn(turnLength);

    let prev = h.poll("working");
    expect(prev.feed).toHaveLength(150);
    for (let i = 0; i < 6; i++) {
      h.say();
      const patched = h.fast(prev);
      const polled = h.poll("working");
      // The poll after a fast update re-reads the same file, so it must not add or drop a single row.
      expect(ids(polled)).toEqual(ids(patched));
      // One new message brings in one row. Anything else is churn the client has to rebuild.
      const before = new Set(ids(prev));
      expect(ids(patched).filter((id) => !before.has(id))).toHaveLength(1);
      prev = polled;
    }
  });

  it("shows a receipt in the same poll that finishes the turn, exactly once", () => {
    const h = harness({ saveReceipts: true });
    const finished = h.turn(3);
    expect(receipts(finished)).toHaveLength(1);
    expect(receipts(h.fast(finished))).toEqual(receipts(finished));
    expect(receipts(h.poll("idle"))).toEqual(receipts(finished));
  });

  it("still surfaces receipts that could not be saved, without the two paths disagreeing", () => {
    const h = harness({ saveReceipts: false });
    const finished = h.turn(3);
    expect(receipts(finished)).toHaveLength(1);
    expect(receipts(h.poll("idle"))).toEqual(receipts(finished));

    for (let t = 0; t < 60; t++) h.turn(3);
    let prev = h.poll("working");
    expect(prev.feed).toHaveLength(150);
    expect(receipts(prev).length).toBeGreaterThan(0);
    for (let i = 0; i < 4; i++) {
      h.say();
      const patched = h.fast(prev);
      prev = h.poll("working");
      expect(ids(prev)).toEqual(ids(patched));
    }
  });
});
