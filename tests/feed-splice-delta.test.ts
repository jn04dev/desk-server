import { Schema } from "effect";
import type WebSocket from "ws";
import { describe, expect, it } from "vitest";
import {
  CAP_FEED_PATCH_TAIL_V1,
  CAP_FEED_SPLICE_V1,
  CAP_LAZY_FEEDS_V1,
  CAP_SNAPSHOT_DELTA_V1,
  WsSnapshotDeltaMessage,
  type DeskSnapshot,
  type FeedItem,
  type SpaceFeedDelta,
} from "@desk-v2/schema";
import {
  applySnapshotDelta,
  buildDemoFixture,
  computeSnapshotDelta,
  orderAndCoalesceFeed,
  parseDeskCapabilities,
} from "@desk-v2/server";
import { sendUpdateToCapablePushClient, type PushClientMeta } from "../packages/server/src/http/wsPushDelivery.js";

const demo = buildDemoFixture();

function item(n: number, role: FeedItem["role"] = "assistant", text = `Row ${n}`): FeedItem {
  return { id: `row-${n}`, paneId: "w1:p1", role, text, at: new Date(1_796_500_000_000 + n * 1_000).toISOString(), local: false };
}

function snapshotWith(feed: ReadonlyArray<FeedItem>): DeskSnapshot {
  return {
    schemaVersion: "desk-v2-1",
    generatedAt: 1_796_500_000_000,
    port: 8765,
    portKind: "local",
    herdrOnline: true,
    herdrError: null,
    spaces: [{ ...demo.spaces[0]!, spaceKey: "alpha", feed }],
    decisions: [],
    permissions: [],
    rolloverCandidates: [],
    voice: { engine: "native_cli", label: "Voice ready", ready: true, isCloud: false, audioOut: "pcm16", hint: "Ready" },
    telemetry: demo.telemetry,
  } as DeskSnapshot;
}

function feedDelta(prev: ReadonlyArray<FeedItem>, next: ReadonlyArray<FeedItem>, feedSplice: boolean | undefined) {
  const base = snapshotWith(prev);
  const { delta } = computeSnapshotDelta(base, snapshotWith(next), { baseSeq: 1, seq: 2, feedPatchTail: true, feedSplice });
  const wire = JSON.parse(JSON.stringify(delta)) as WsSnapshotDeltaMessage;
  expect(Schema.decodeUnknownEither(WsSnapshotDeltaMessage)(wire)._tag).toBe("Right");
  expect(applySnapshotDelta(base, wire).spaces[0]!.feed).toEqual(next);
  return wire.updatedSpaces![0]!;
}

const carriedRows = (sd: SpaceFeedDelta): number =>
  (sd.feedSplices?.flatMap((s) => s.items) ?? sd.feedAppend ?? sd.feedPatchTail?.items ?? sd.feedReplace ?? []).length;

describe("feed-splice-v1", () => {
  it("sends one row when the full window sheds an old tool row from mid-feed", () => {
    // 150 rows on screen, the oldest tool row at 40; one new reply pushes that tool row out.
    const lines = Array.from({ length: 150 }, (_, n) => item(n, n === 40 || n > 142 ? "activity" : "assistant")).map((it) =>
      it.role === "activity" ? { ...it, turnReceipt: demoReceipt(it.id) } : it
    );
    const prev = orderAndCoalesceFeed(lines);
    const next = orderAndCoalesceFeed([...lines, item(150)]);
    expect(prev).toHaveLength(150);
    expect(next.map((it) => it.id)).toEqual([...prev.map((it) => it.id).filter((id) => id !== "row-40"), "row-150"]);

    const sd = feedDelta(prev, next, true);
    expect(sd.feedSplices).toEqual([
      { index: 40, deleteCount: 1, items: [] },
      { index: 150, deleteCount: 0, items: [item(150)] },
    ]);
    expect(sd.feedPatchTail ?? sd.feedReplace ?? sd.feedAppend).toBeUndefined();

    // An app that did not announce the capability keeps getting today's message.
    const legacy = feedDelta(prev, next, undefined);
    expect(legacy.feedSplices).toBeUndefined();
    expect(legacy.feedPatchTail).toEqual({ dropCount: 110, items: next.slice(40) });
  });

  it("leaves plain appends and small tail edits in their existing form", () => {
    const prev = Array.from({ length: 150 }, (_, n) => item(n));
    const slid = feedDelta(prev, [...prev.slice(1), item(150)], true);
    expect(slid.feedAppend).toEqual([item(150)]);
    expect(slid.feedSplices).toBeUndefined();
    const streamed = feedDelta(prev, [...prev.slice(0, -1), item(149, "assistant", "Row 149 and more")], true);
    expect(streamed.feedPatchTail?.items).toHaveLength(1);
    expect(streamed.feedSplices).toBeUndefined();
  });

  it("always rebuilds the exact next feed, never carrying more rows than before", () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0) % n;
    let feed: FeedItem[] = Array.from({ length: 30 }, (_, n) => item(n));
    let nextId = 30;
    for (let round = 0; round < 500; round++) {
      const next = [...feed];
      for (let edits = 1 + rnd(4); edits > 0; edits--) {
        const at = rnd(next.length + 1);
        const kind = rnd(4);
        if (kind === 0) next.splice(at, 0, item(nextId++));
        else if (kind === 1) next.splice(at, 1 + rnd(3));
        else if (kind === 2 && next[at]) next[at] = { ...next[at], text: `${next[at].text}.` };
        else if (next[at]) next.splice(rnd(next.length), 0, ...next.splice(at, 1));
      }
      if (JSON.stringify(next) === JSON.stringify(feed)) continue;
      expect(carriedRows(feedDelta(feed, next, true))).toBeLessThanOrEqual(carriedRows(feedDelta(feed, next, false)));
      feed = next.length > 5 ? next : Array.from({ length: 30 }, () => item(nextId++));
    }
  });

  it("is used only for a client that announces it", () => {
    const prev = snapshotWith(Array.from({ length: 150 }, (_, n) => item(n)));
    const next = snapshotWith([...prev.spaces[0]!.feed.filter((_, i) => i !== 40), item(150)]);
    const deliver = (caps: string) => {
      const frames: SpaceFeedDelta[] = [];
      const meta = {
        caps: parseDeskCapabilities({ "x-desk-capabilities": caps }),
        activeSpaceKey: "alpha",
        seq: 1,
        lastSentSnapshot: prev,
        lastSentFullBytes: 100_000,
        lastUnlocked: true,
        forceFullNext: false,
      } as unknown as PushClientMeta;
      const ws = {
        send: (buf: Buffer) => frames.push(...(JSON.parse(buf.toString()) as WsSnapshotDeltaMessage).updatedSpaces!),
      } as unknown as WebSocket;
      sendUpdateToCapablePushClient({ ws, meta, rawSnap: next, unlocked: true, portKind: "local", clientSnapshot: (s) => s });
      return frames[0]!;
    };
    const today = [CAP_SNAPSHOT_DELTA_V1, CAP_LAZY_FEEDS_V1, CAP_FEED_PATCH_TAIL_V1].join(",");
    expect(deliver(today).feedPatchTail?.items).toHaveLength(110);
    expect(deliver(today).feedSplices).toBeUndefined();
    expect(deliver(`${today},${CAP_FEED_SPLICE_V1}`).feedSplices).toHaveLength(2);
  });
});

function demoReceipt(turnKey: string): NonNullable<FeedItem["turnReceipt"]> {
  return {
    durationMs: 1_000,
    toolCount: 1,
    filesTouched: [],
    linesAdded: null,
    linesRemoved: null,
    ctxBeforePct: null,
    ctxAfterPct: null,
    turnKey,
  };
}
