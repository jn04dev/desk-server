import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import {
  attachVoiceWebSocketSession,
  buildDemoFixture,
  type EngineEvent,
  type VoiceEngine,
  type VoiceEngineContext,
} from "@desk-v2/server";
import type { DeskSnapshot, FeedItem, Space } from "@desk-v2/schema";

const FEED_WINDOW = 150;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function reply(spaceKey: string, n: number): FeedItem {
  return { id: `${spaceKey}-${n}`, paneId: null, role: "assistant", text: `Reply ${n} in ${spaceKey}`, at: "", local: false };
}

class FakeSocket extends EventEmitter {
  readonly readyState = 1; // OPEN
  readonly bufferedAmount = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  send(raw: Buffer): void {
    this.sent.push(JSON.parse(raw.toString()) as Record<string, unknown>);
  }
  close(): void {}
}

/** A call with an engine that speaks replies aloud, in a Desk with several full Spaces. */
async function startCall(spaceCount: number) {
  const template = buildDemoFixture().spaces.find((s) => !s.local && !s.panes.some((p) => p.local))!;
  const spaces: Space[] = Array.from({ length: spaceCount }, (_, i) => {
    const spaceKey = `space-${i}`;
    return {
      ...template,
      spaceKey,
      label: spaceKey,
      isAthena: i === 0,
      primaryPaneId: `w${i}:p1`,
      panes: template.panes.slice(0, 1).map((p) => ({ ...p, paneId: `w${i}:p1` })),
      feed: Array.from({ length: FEED_WINDOW }, (_, n) => reply(spaceKey, n)),
    };
  });
  const spoken: string[] = [];
  const engine: VoiceEngine = {
    name: "lan_worker",
    label: "LAN",
    isCloud: false,
    audioOut: "pcm16",
    status: async () => ({ engine: "lan_worker", label: "LAN", ready: true, isCloud: false, audioOut: "pcm16", hint: "" }),
    open: async (_ctx: VoiceEngineContext, _emit: (ev: EngineEvent) => void) => {},
    updateContext: () => {},
    sendAudio: () => {},
    sendText: () => {},
    speakText: (text: string) => void spoken.push(text),
    sendToolResult: () => {},
    bargeIn: () => {},
    endTurn: () => {},
    close: () => {},
  };
  const ws = new FakeSocket();
  attachVoiceWebSocketSession({
    ws: ws as unknown as WebSocket,
    ticket: {
      portKind: "local",
      origin: "mac",
      createdAt: 0,
      mode: "live",
      targetSpaceKey: "space-0",
      targetPaneId: null,
      speakReplies: true,
      takeover: false,
      sessionId: "s-seen",
    },
    cfg: { engine: "lan_worker", idleResetS: 360, sampleRateIn: 16000 },
    userName: "Alice",
    clock: () => Date.now(),
    isStopping: () => false,
    getSnapshot: () => ({ spaces }) as unknown as DeskSnapshot,
    engineFactory: () => engine,
    logger: { log: () => {} },
    onRemoved: () => {},
  } as unknown as Parameters<typeof attachVoiceWebSocketSession>[0]);
  await vi.advanceTimersByTimeAsync(0);

  return {
    /** Replaces a Space's feed, as a new snapshot does. */
    setFeed(index: number, feed: FeedItem[]) {
      spaces[index] = { ...spaces[index]!, feed };
    },
    feed: (index: number) => [...spaces[index]!.feed],
    async switchTo(index: number) {
      ws.emit("message", Buffer.from(JSON.stringify({ type: "set_target", spaceKey: `space-${index}` })), false);
      await vi.advanceTimersByTimeAsync(0);
    },
    /** Replies announced over the next `polls` feed polls. */
    async announced(polls = 2) {
      ws.sent.length = 0;
      spoken.length = 0;
      await vi.advanceTimersByTimeAsync(polls * 1_500);
      const onScreen = ws.sent.filter((e) => e.type === "feed_reply").map((e) => e.spokenText);
      expect(spoken).toEqual(onScreen);
      return onScreen;
    },
  };
}

describe("Replies announced during a call", () => {
  it("never replays what was on screen before the call, whichever Space it is in", async () => {
    const call = await startCall(8);
    expect(await call.announced()).toEqual([]);
    await call.switchTo(3);
    expect(await call.announced()).toEqual([]);
    await call.switchTo(7);
    expect(await call.announced()).toEqual([]);
  });

  it("announces a new reply once, also in a Space the call moved to later", async () => {
    const call = await startCall(8);
    call.setFeed(0, [...call.feed(0).slice(1), reply("space-0", 150)]);
    expect(await call.announced()).toEqual(["Reply 150 in space-0"]);

    call.setFeed(5, [...call.feed(5).slice(1), reply("space-5", 150)]);
    await call.switchTo(5);
    expect(await call.announced()).toEqual(["Reply 150 in space-5"]);
    await call.switchTo(0);
    expect(await call.announced()).toEqual([]);
  });

  it("does not replay replies that leave the feed for a moment and come back", async () => {
    const call = await startCall(1);
    const full = call.feed(0);
    call.setFeed(0, full.slice(-10));
    expect(await call.announced()).toEqual([]);
    call.setFeed(0, full);
    expect(await call.announced()).toEqual([]);
  });

  it("keeps up with a long call without ever repeating a reply", async () => {
    const call = await startCall(2);
    let feed = call.feed(0);
    for (let n = 150; n < 1_000; n += 50) {
      feed = [...feed, ...Array.from({ length: 50 }, (_, i) => reply("space-0", n + i))].slice(-FEED_WINDOW);
      call.setFeed(0, feed);
      const heard = await call.announced();
      expect(heard).toHaveLength(50);
      expect(heard[0]).toBe(`Reply ${n} in space-0`);
    }
  });
});
