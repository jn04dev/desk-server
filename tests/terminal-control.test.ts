import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLivePanes,
  createTerminalArbiter,
  type AttachHandlers,
  type AttachOptions,
  type PaneViewer,
  type TerminalSize,
} from "@desk-v2/server";

const size = (cols: number, rows = 24): TerminalSize => ({ cols, rows });

/** The same numbers at every run, so a failure can be run again. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed + 1;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

describe("who sets the size of a terminal", () => {
  it("is nobody until a viewer asks, and then the first one that does", () => {
    const arbiter = createTerminalArbiter();
    arbiter.join("a");
    arbiter.join("b");
    expect(arbiter.state()).toEqual({ controllerViewerId: null, observers: ["a", "b"], cols: null, rows: null, generation: 0 });
    expect(arbiter.request("b", size(90), false)).toBe("controller");
    expect(arbiter.request("a", size(50), false)).toBe("waiting");
    expect(arbiter.state()).toEqual({ controllerViewerId: "b", observers: ["a"], cols: 90, rows: 24, generation: 1 });
  });

  it("goes to the next in line with its own size when the controller leaves, and never to one that only watches", () => {
    const arbiter = createTerminalArbiter();
    for (const id of ["a", "watcher", "b", "c"]) arbiter.join(id);
    arbiter.request("a", size(90), false);
    arbiter.request("b", size(60), false);
    arbiter.request("c", size(70), false);
    arbiter.resize("b", size(61));
    arbiter.leave("a");
    expect(arbiter.state()).toMatchObject({ controllerViewerId: "b", cols: 61, generation: 2 });
    arbiter.leave("b");
    arbiter.release("c");
    expect(arbiter.state()).toEqual({ controllerViewerId: null, observers: ["watcher", "c"], cols: null, rows: null, generation: 4 });
    expect(arbiter.resize("watcher", size(40))).toBe(false);
  });

  it("goes back to who lost it when a takeover ends", () => {
    const arbiter = createTerminalArbiter();
    for (const id of ["mac", "phone", "third"]) arbiter.join(id);
    arbiter.request("mac", size(200), false);
    arbiter.request("third", size(100), false);
    expect(arbiter.request("phone", size(45), true)).toBe("controller");
    expect(arbiter.roleOf("mac")).toBe("waiting");
    arbiter.leave("phone");
    expect(arbiter.state()).toMatchObject({ controllerViewerId: "mac", cols: 200 });
  });

  it("goes to nobody when a program outside Desk takes the terminal", () => {
    const arbiter = createTerminalArbiter();
    arbiter.join("a");
    arbiter.join("b");
    arbiter.request("a", size(90), false);
    arbiter.request("b", size(80), false);
    arbiter.loseToOutside();
    expect(arbiter.state()).toMatchObject({ controllerViewerId: null, generation: 2 });
    expect(arbiter.roleOf("b")).toBe("observer");
  });

  it("keeps its rules in any order of events", () => {
    const ids = ["a", "b", "c", "d"];
    for (let seed = 0; seed < 300; seed += 1) {
      const random = randomFrom(seed);
      const arbiter = createTerminalArbiter();
      const here = new Set<string>();
      /** Who asked, and did not give it up or lose it since. */
      const claims = new Set<string>();
      for (let step = 0; step < 60; step += 1) {
        const before = arbiter.state();
        const id = ids[random(ids.length)]!;
        const action = random(12);
        if (action < 3) {
          arbiter.join(id);
          here.add(id);
        } else if (action < 5) {
          arbiter.leave(id);
          here.delete(id);
          claims.delete(id);
        } else if (action < 9) {
          arbiter.request(id, size(20 + random(100)), action === 8);
          if (here.has(id)) claims.add(id);
        } else if (action === 9) {
          arbiter.release(id);
          claims.delete(id);
        } else if (action === 10) {
          arbiter.resize(id, size(20 + random(100)));
        } else {
          arbiter.loseToOutside();
          claims.clear();
        }
        const after = arbiter.state();
        const where = `seed ${seed} step ${step}`;
        const controller = after.controllerViewerId;
        expect([...after.observers, ...(controller ? [controller] : [])].sort(), where).toEqual([...here].sort());
        // Exactly one has control as soon as anybody wants it.
        expect(controller !== null, where).toBe(claims.size > 0);
        if (controller) expect(claims.has(controller), where).toBe(true);
        for (const viewer of here) expect(arbiter.roleOf(viewer) === "observer", where).toBe(!claims.has(viewer));
        expect(after.cols === null, where).toBe(controller === null);
        expect(after.generation - before.generation, where).toBe(controller === before.controllerViewerId ? 0 : 1);
      }
    }
  });
});

/** Herdr's side of the streams. It fails the test at a second stream on a terminal that still has one. */
function fakeStreams(opts: { closeMs?: number } = {}) {
  interface FakeStream extends AttachOptions {
    readonly handlers: AttachHandlers;
    sizes: TerminalSize[];
    open: boolean;
  }
  const streams: FakeStream[] = [];
  const world = {
    streams,
    support: { ok: true, socketPath: "/tmp/herdr.sock" } as { ok: true; socketPath: string } | { ok: false; reason: string },
    asked: 0,
    attachThrows: false,
    open: () => streams.filter((s) => s.open),
    last: () => streams.at(-1)!,
    frame: () => world.open()[0]?.handlers.onFrame(),
    end(reason: string) {
      const stream = world.open()[0];
      if (!stream) return;
      stream.open = false;
      stream.handlers.onEnd(reason);
    },
  };
  const panes = createLivePanes({
    async streamSupport() {
      world.asked += 1;
      return world.support;
    },
    attach(_paneId, options, handlers) {
      if (world.attachThrows) throw new Error("spawn EMFILE");
      expect(world.open(), "a stream is still open").toHaveLength(0);
      const stream: FakeStream = { ...options, handlers, sizes: [{ cols: options.cols, rows: options.rows }], open: true };
      streams.push(stream);
      return {
        resize: (next) => void stream.sizes.push(next),
        close: () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              stream.open = false;
              resolve();
            }, opts.closeMs ?? 20);
          }),
      };
    },
  });
  const join = (events: Partial<Parameters<typeof panes.join>[1]> = {}) =>
    panes.join("w1:p1", { onChange: () => {}, onControl: () => {}, ...events });
  return { world, panes, join };
}

describe("one stream for all viewers of a terminal", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const settle = (ms = 100) => vi.advanceTimersByTimeAsync(ms);

  it("only observes while nobody asks for control, and tells every viewer of a change", async () => {
    const { world, join } = fakeStreams();
    const changes = [0, 0];
    const a = join({ onChange: () => (changes[0]! += 1) });
    const b = join({ onChange: () => (changes[1]! += 1) });
    await settle();
    expect(world.streams).toMatchObject([{ role: "observe" }]);
    expect(a.liveSocket(), "poll until the first frame").toBeNull();
    world.frame();
    expect([a.liveSocket(), b.liveSocket()]).toEqual(["/tmp/herdr.sock", "/tmp/herdr.sock"]);
    expect(changes).toEqual([1, 1]);
  });

  it("hands control on without a new stream, so the terminal is never without its size", async () => {
    const { world, join } = fakeStreams();
    const a = join();
    const b = join();
    a.requestControl(size(90), false);
    await settle();
    expect(world.last()).toMatchObject({ role: "control", cols: 90, takeover: false });
    expect(b.requestControl(size(60), true)).toBe("controller");
    b.leave();
    await settle();
    expect(a.role()).toBe("controller");
    expect(world.open()).toHaveLength(1);
    expect(world.last().sizes.map((s) => s.cols)).toEqual([90, 60, 90]);
  });

  it("sends only the last size of a window that is being dragged", async () => {
    const { world, join } = fakeStreams();
    const told: Array<number | null> = [];
    const a = join();
    const b: PaneViewer = join({ onControl: () => told.push(b.control().cols) });
    a.requestControl(size(90), false);
    await settle();
    for (let cols = 91; cols <= 400; cols += 1) a.resize(size(cols));
    expect(world.last().sizes).toHaveLength(1);
    await settle();
    expect(world.last().sizes.map((s) => s.cols)).toEqual([90, 400]);
    expect(told.at(-1), "the others hear the new size").toBe(400);
    a.requestControl(size(120), false);
    expect(told.at(-1), "also when it comes with a new request").toBe(120);
  });

  it("lets go of the terminal when the controller releases it, and keeps observing", async () => {
    const { world, join } = fakeStreams();
    const a = join();
    a.requestControl(size(90), false);
    await settle();
    a.releaseControl();
    await settle();
    expect(world.streams.map((s) => s.role)).toEqual(["control", "observe"]);
    expect(world.open()).toHaveLength(1);
  });

  it("leaves nothing open after a fast run of viewers that come and go", async () => {
    const { world, panes, join } = fakeStreams({ closeMs: 70 });
    for (let i = 0; i < 100; i += 1) {
      const viewer = join();
      if (i % 2 === 0) viewer.requestControl(size(80), false);
      await settle(i % 7);
      viewer.leave();
      viewer.leave();
    }
    await settle(500);
    expect(world.open()).toHaveLength(0);
    expect(panes.openPanes()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not fight a program outside Desk that took the terminal", async () => {
    const { world, join } = fakeStreams();
    const reasons: unknown[] = [];
    const a = join({ onControl: (reason) => reason && reasons.push(reason) });
    const b = join();
    a.requestControl(size(90), false);
    b.requestControl(size(80), false);
    await settle();
    world.end("terminal attach taken over");
    await settle(60_000);
    expect(reasons).toEqual(["taken_over"]);
    expect([a.role(), b.role()]).toEqual(["observer", "observer"]);
    expect(world.streams.map((s) => s.role)).toEqual(["control", "observe"]);
  });

  it("says that the terminal is held elsewhere, and takes it only when the viewer asks for that", async () => {
    const { world, join } = fakeStreams();
    const reasons: unknown[] = [];
    const a = join({ onControl: (reason) => reason && reasons.push(reason) });
    a.requestControl(size(90), false);
    await settle();
    world.end("terminal already has an attached client; retry with --takeover");
    await settle();
    expect(reasons).toEqual(["held_elsewhere"]);
    expect(world.streams.map((s) => [s.role, s.takeover])).toEqual([["control", false], ["observe", false]]);
    a.requestControl(size(90), true);
    await settle();
    expect(world.last()).toMatchObject({ role: "control", takeover: true });
    // The next one that asks without it does not inherit the takeover.
    a.releaseControl();
    await settle();
    a.requestControl(size(90), false);
    await settle();
    expect(world.last()).toMatchObject({ role: "control", takeover: false });
  });

  it("takes the terminal from another program when two viewers want that before the stream is up", async () => {
    const { world, join } = fakeStreams();
    const a = join();
    const b = join();
    a.requestControl(size(90), true);
    b.requestControl(size(60), true);
    await settle();
    expect(world.last()).toMatchObject({ role: "control", cols: 60, takeover: true });

    const next = fakeStreams();
    const c = next.join();
    const d = next.join();
    c.requestControl(size(90), true);
    d.requestControl(size(60), true);
    d.leave();
    await settle();
    expect(next.world.last(), "the first one asked for it too").toMatchObject({ role: "control", cols: 90, takeover: true });
  });

  it("does not mistake its own old controller for another program", async () => {
    const { world, join } = fakeStreams();
    const reasons: unknown[] = [];
    const a = join({ onControl: (reason) => reason && reasons.push(reason) });
    a.requestControl(size(90), false);
    await settle();
    a.releaseControl();
    a.requestControl(size(90), false);
    a.releaseControl();
    await settle();
    a.requestControl(size(90), false);
    await settle();
    world.end("terminal already has an attached client; retry with --takeover");
    await settle(1_100);
    expect(reasons).toEqual([]);
    expect(a.role()).toBe("controller");
    expect(world.last()).toMatchObject({ role: "control", open: true });
  });

  it("polls with a Herdr that speaks another protocol, asks again ever more rarely, and streams once it fits", async () => {
    const { world, panes, join } = fakeStreams();
    world.support = { ok: false, reason: "other protocol" };
    const a = join();
    expect(a.requestControl(size(90), false)).toBe("controller");
    await settle(0);
    expect(world.asked).toBe(1);
    await settle(1_000 + 2_000 + 4_000 + 8_000 + 16_000 + 30_000 + 30_000);
    expect(world.asked).toBe(8);
    expect(a.liveSocket()).toBeNull();
    expect(world.streams).toHaveLength(0);
    world.support = { ok: true, socketPath: "/tmp/herdr.sock" };
    panes.retryNow();
    await settle();
    world.frame();
    expect(world.last()).toMatchObject({ role: "control", cols: 90 });
    expect(a.liveSocket()).toBe("/tmp/herdr.sock");
  });

  it("polls while a lost stream is down, and opens the next one with the size of now", async () => {
    const { world, join } = fakeStreams();
    const a = join();
    a.requestControl(size(90), false);
    await settle();
    world.frame();
    world.end("connection reset");
    expect(a.liveSocket()).toBeNull();
    expect(a.role(), "it still has control").toBe("controller");
    a.resize(size(70));
    await settle(1_000);
    expect(world.last()).toMatchObject({ role: "control", cols: 70, open: true });
  });

  it("survives a process that cannot be started", async () => {
    const { world, join } = fakeStreams();
    world.attachThrows = true;
    const a = join();
    await settle(5_000);
    expect(a.liveSocket()).toBeNull();
    world.attachThrows = false;
    await settle(30_000);
    expect(world.open()).toHaveLength(1);
  });

  it("ends in the right state after any order of events, with never two streams", async () => {
    const endings = ["terminal attach taken over", "terminal already has an attached client; retry with --takeover", "connection reset"];
    for (let seed = 0; seed < 150; seed += 1) {
      const random = randomFrom(seed);
      const { world, panes, join } = fakeStreams({ closeMs: random(80) });
      const viewers: PaneViewer[] = [];
      for (let step = 0; step < 50; step += 1) {
        const viewer = viewers[random(Math.max(1, viewers.length))];
        const action = random(12);
        if (action < 3 && viewers.length < 5) viewers.push(join());
        else if (action === 3 && viewer) viewers.splice(viewers.indexOf(viewer), 1)[0]!.leave();
        else if (action < 7) viewer?.requestControl(size(20 + random(200)), action === 6);
        else if (action === 7) viewer?.releaseControl();
        else if (action === 8) viewer?.resize(size(20 + random(200)));
        else if (action === 9) world.frame();
        else if (action === 10) world.end(endings[random(endings.length)]!);
        else world.support = random(3) === 0 ? { ok: false, reason: "no" } : { ok: true, socketPath: "/tmp/herdr.sock" };
        if (random(2) === 0) await settle(random(120));
        expect(viewers.filter((v) => v.role() === "controller").length, `seed ${seed} step ${step}`).toBeLessThanOrEqual(1);
      }
      world.support = { ok: true, socketPath: "/tmp/herdr.sock" };
      panes.retryNow();
      await settle(31_000);
      const where = `seed ${seed}`;
      expect(world.open().length, where).toBe(viewers.length > 0 ? 1 : 0);
      const control = viewers[0]?.control();
      if (control) {
        expect(world.last().role, where).toBe(control.controllerViewerId ? "control" : "observe");
        if (control.controllerViewerId) expect(world.last().sizes.at(-1), where).toEqual({ cols: control.cols, rows: control.rows });
      }
      for (const viewer of viewers) viewer.leave();
      await settle(200);
      expect(world.open(), where).toHaveLength(0);
      expect(panes.openPanes(), where).toEqual([]);
      expect(vi.getTimerCount(), where).toBe(0);
    }
  });
});
