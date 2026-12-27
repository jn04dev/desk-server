import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentCompletionEvent, Space } from "@desk-v2/schema";
import { createCompletionWatcher, registerCompletionRoutes, type DeviceLookup, type PairedDevice } from "@desk-v2/server";
import { feedItem, iso, NOW, pane, snapshot, space } from "./helpers/voiceSpaces.js";

/** Hono belongs to the server package, so it does not resolve from `tests/`. */
const { Hono } = createRequire(new URL("../packages/server/package.json", import.meta.url))("hono");

function watch() {
  const clock = { now: NOW };
  const watcher = createCompletionWatcher(() => clock.now);
  const events: AgentCompletionEvent[] = [];
  watcher.subscribe((ev) => events.push(ev));
  const see = (atMs: number, ...spaces: Space[]) => {
    clock.now = NOW + atMs;
    watcher.observe(snapshot(spaces));
  };
  return { clock, watcher, events, see };
}
const working = (over: Partial<Space> = {}) => space({ panes: [pane({ status: "working" })], ...over });

describe("completion watcher", () => {
  it("reports a long turn once, with the reply it ended on", () => {
    const { events, see } = watch();
    see(0, working());
    see(75_000, working());
    const feed = [
      feedItem({ id: "old", text: "from an earlier turn", at: iso(-60_000) }),
      feedItem({ id: "a", text: "All **12** tests pass", at: iso(79_000) }),
      feedItem({ id: "voice-1-a", paneId: null, text: "said by voice", at: iso(79_500) }),
      feedItem({ id: "p", text: "sealed", at: iso(79_800), local: true }),
    ];
    see(80_000, space());
    expect(events).toEqual([]);
    see(82_500, space({ feed }));
    see(85_000, space({ feed }));
    expect(events).toEqual([
      {
        type: "agent_completion",
        id: expect.stringMatching(/^done-/),
        spaceKey: "core",
        label: "CORE API",
        paneId: "w1:p1",
        agent: "claude",
        finishedAt: iso(80_000),
        durationMs: 80_000,
        snippet: "All **12** tests pass",
      },
    ]);
  });

  it("does not take a pause between two steps, or an approval, for the end", () => {
    const { events, see } = watch();
    see(0, working());
    see(1_000, space());
    see(2_000, working());
    see(3_000, space({ panes: [pane({ status: "waiting" })] }));
    see(60_000, space({ panes: [pane({ status: "waiting" })] }));
    see(61_000, space());
    see(64_000, space());
    expect(events).toHaveLength(1);
    expect(events[0]!.durationMs).toBe(61_000);
  });

  it("has no reply to show when the turn left none", () => {
    const { events, see } = watch();
    const feed = [feedItem({ text: "from an earlier turn", at: iso(-60_000) })];
    see(0, working({ feed }));
    see(1_000, space({ feed }));
    see(4_000, space({ feed }));
    expect(events[0]!.snippet).toBeNull();
  });

  it("never reports a private Space or pane, also not one that was private for a moment", () => {
    const { events, see } = watch();
    const sealed = (status: "working" | "idle") => [
      space({ local: true, panes: [pane({ status })] }),
      space({ spaceKey: "m", panes: [pane({ paneId: "w3:p1", status }), pane({ paneId: "w3:p2", local: true, status })] }),
    ];
    see(0, ...sealed("working"));
    see(1_000, ...sealed("idle"));
    see(4_000, ...sealed("idle"));
    see(10_000, working());
    see(11_000, working({ local: true }));
    see(12_000, space());
    see(15_000, space());
    expect(events).toEqual([]);
  });

  it("ignores shells and panes that close, and keeps a turn through a Herdr outage", () => {
    const { events, see, watcher, clock } = watch();
    see(0, working(), space({ spaceKey: "sh", panes: [pane({ paneId: "w4:p1", agent: "shell", status: "working" })] }));
    clock.now = NOW + 1_000;
    watcher.observe(snapshot([], false));
    see(2_000, space(), space({ spaceKey: "sh", panes: [pane({ paneId: "w4:p1", agent: "shell" })] }));
    see(5_000, space());
    expect(events.map((e) => e.paneId)).toEqual(["w1:p1"]);
    see(6_000, working());
    see(7_000);
    see(8_000, space());
    see(11_000, space());
    expect(events).toHaveLength(1);
  });

  it("keeps telling the others when one listener fails, and stops when asked", () => {
    const { events, see, watcher } = watch();
    watcher.subscribe(() => {
      throw new Error("broken");
    });
    const late = vi.fn();
    const stop = watcher.subscribe(late);
    stop();
    see(0, working());
    see(1_000, space());
    see(4_000, space());
    expect(events).toHaveLength(1);
    expect(late).not.toHaveBeenCalled();
  });
});

describe("GET /api/events/completions", () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW }));
  afterEach(() => void vi.useRealTimers());

  const KEY = "pairing-key-1234567890abcdef";
  function serve(portKind: "local" | "remote", authDeviceId: string | null = "phone") {
    const w = watch();
    const state: { device: PairedDevice | null } = {
      device: { id: "phone", expiresAt: NOW + 3_600_000 } as PairedDevice,
    };
    const shutdown = new AbortController();
    const app = new Hono();
    app.use("/api/*", async (c, next) => {
      c.set("authDeviceId" as never, authDeviceId as never);
      await next();
    });
    registerCompletionRoutes(app, {
      portKind,
      completions: w.watcher,
      deviceLookup: { lookupByRawKey: (k: string) => (k === KEY ? state.device : null) } as DeviceLookup,
      shutdown: shutdown.signal,
    });
    const open = async (headers: Record<string, string> = { authorization: `Bearer ${KEY}` }) => {
      const res = await app.request("/api/events/completions", { headers });
      const reader = res.body!.getReader();
      const read = async () => {
        const { value, done } = await reader.read();
        return done ? null : new TextDecoder().decode(value);
      };
      return { res, reader, read };
    };
    const finish = () => {
      w.see(0, working());
      w.see(1_000, space());
      w.see(4_000, space());
    };
    return { state, shutdown, open, finish };
  }

  it("streams each completion as a server-sent event, with heartbeats", async () => {
    const s = serve("remote");
    const { res, read } = await s.open();
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await read()).toBe("retry: 5000\n\n");
    s.finish();
    const frame = (await read())!;
    expect(frame).toMatch(/^id: done-\S+\nevent: completion\ndata: \{.*\}\n\n$/);
    expect(JSON.parse(frame.split("data: ")[1]!)).toMatchObject({ type: "agent_completion", label: "CORE API" });
    vi.advanceTimersByTime(15_000);
    expect(await read()).toBe(": keep-alive\n\n");
  });

  it("ends before the next event once the device is no longer paired", async () => {
    const s = serve("remote");
    const { read } = await s.open();
    await read();
    s.state.device = null;
    s.finish();
    expect(await read()).toBeNull();
  });

  it("refuses a remote caller without a device or credential", async () => {
    expect((await serve("remote", null).open()).res.status).toBe(401);
    expect((await serve("remote").open({})).res.status).toBe(401);
  });

  it("needs no device on the local port, and ends when the server stops", async () => {
    const s = serve("local", null);
    const { res, read } = await s.open({});
    expect(res.status).toBe(200);
    await read();
    s.shutdown.abort();
    expect(await read()).toBeNull();
  });

  it("allows eight streams, and frees the place of one that leaves", async () => {
    const s = serve("local", null);
    const streams = [];
    for (let i = 0; i < 8; i++) streams.push(await s.open({}));
    expect((await s.open({})).res.status).toBe(503);
    await streams[0]!.reader.cancel();
    expect((await s.open({})).res.status).toBe(200);
  });

  it("drops a client that stopped reading", async () => {
    const s = serve("local", null);
    const { read } = await s.open({});
    for (let i = 0; i < 100; i++) vi.advanceTimersByTime(15_000);
    let chunks = 0;
    while ((await read()) !== null) chunks++;
    expect(chunks).toBeLessThan(70);
  });
});
