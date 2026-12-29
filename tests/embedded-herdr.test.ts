import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEmbeddedHerdr,
  MAX_STARTS,
  RESTART_MAX_MS,
  RESTART_MIN_MS,
  STABLE_RUN_MS,
  START_GRACE_MS,
  WAKE_RESET_GAP_MS,
  type BackendRecord,
} from "@desk-v2/server";

const SOCKET = "/tmp/desk-embedded.sock";

/** A machine with processes. A start while a Herdr is alive fails the test: that would be a second one. */
function fakeMachine() {
  const machine = {
    record: null as BackendRecord | null,
    processes: new Map<number, string>(),
    /** The pid of the Herdr that answers, or null. */
    answering: null as number | null,
    version: "0.9.1",
    bundled: "0.9.1" as string | null,
    probeFails: false,
    probes: 0,
    startTimes: [] as number[],
    startFails: false,
    /** What a new process does. */
    onStart: "answers" as "answers" | "dies" | "hangs",
    kept: [] as string[],
    nextPid: 100,
    run(pid: number, startTime = `started ${pid}`) {
      machine.processes.set(pid, startTime);
      machine.answering = pid;
    },
    die() {
      if (machine.answering !== null) machine.processes.delete(machine.answering);
      machine.answering = null;
    },
  };
  const create = () =>
    createEmbeddedHerdr({
      session: "desk-embedded",
      probe: async () => {
        machine.probes += 1;
        if (machine.probeFails) return "unknown";
        return machine.answering === null ? "down" : { socket: SOCKET, version: machine.version };
      },
      socketAnswers: async (socket) => socket === SOCKET && machine.answering !== null,
      bundledVersion: async () => machine.bundled,
      async start() {
        machine.startTimes.push(Date.now());
        if (machine.startFails) throw new Error("spawn ENOENT");
        expect(machine.answering, "a second Herdr").toBeNull();
        const pid = (machine.nextPid += 1);
        if (machine.onStart === "answers") machine.run(pid);
        if (machine.onStart === "hangs") machine.processes.set(pid, `started ${pid}`);
        machine.version = machine.bundled!;
        return pid;
      },
      startTimeOf: async (pid) => machine.processes.get(pid) ?? null,
      readRecord: () => machine.record,
      writeRecord: (record) => void (machine.record = record),
      onCurrentVersion: (version) => void machine.kept.push(version),
    });
  return { machine, create };
}

const recordOf = (pid: number, more: Partial<BackendRecord> = {}): BackendRecord => ({
  mode: "embedded",
  pid,
  startTime: `started ${pid}`,
  socket: SOCKET,
  session: "desk-embedded",
  version: "0.9.1",
  ...more,
});

describe("the embedded Herdr", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  async function started(prepare: (machine: ReturnType<typeof fakeMachine>["machine"]) => void = () => {}) {
    const { machine, create } = fakeMachine();
    prepare(machine);
    const herdr = create();
    const ready = herdr.ready();
    await pass(START_GRACE_MS + 1_000);
    await ready;
    return { machine, herdr, create };
  }

  it("is started once and written down", async () => {
    const { machine, herdr } = await started();
    expect(herdr.status()).toEqual({
      state: "running", version: "0.9.1", bundledVersion: "0.9.1", restartNeeded: false, restarts: 0, adopted: false, error: null,
    });
    expect(machine.record).toEqual(recordOf(101));
    await pass(600_000);
    expect(machine.startTimes).toHaveLength(1);
  });

  it("is found again by the next server, which starts nothing", async () => {
    const { machine, herdr, create } = await started();
    herdr.close();
    const next = create();
    await next.ready();
    expect(next.status()).toMatchObject({ state: "running", adopted: true, restarts: 0 });
    expect(machine.startTimes).toHaveLength(1);
    expect(machine.record?.pid).toBe(101);
  });

  it("is found through its socket when the record is lost, without a guess at its process", async () => {
    const { machine, herdr } = await started((m) => m.run(55));
    expect(herdr.status()).toMatchObject({ state: "running", adopted: true });
    expect(machine.record).toMatchObject({ pid: null, startTime: null, socket: SOCKET });
    expect(machine.startTimes).toHaveLength(0);
  });

  it("is not confused with another process that got its pid", async () => {
    const { machine, herdr } = await started((m) => {
      m.record = recordOf(77);
      m.processes.set(77, "started much later");
    });
    expect(machine.startTimes).toHaveLength(1);
    expect(herdr.status().state).toBe("running");
    expect(machine.processes.get(77), "the other process is left alone").toBe("started much later");
  });

  it("is never started twice or ended while it is alive but silent", async () => {
    for (const probeFails of [true, false]) {
      const { machine, herdr } = await started((m) => {
        m.record = recordOf(77);
        m.processes.set(77, "started 77");
        m.probeFails = probeFails;
      });
      await pass(600_000);
      expect(herdr.status()).toMatchObject({ state: "unresponsive" });
      expect(machine.startTimes).toHaveLength(0);
      machine.probeFails = false;
      machine.answering = 77;
      await pass(6_000);
      expect(herdr.status()).toMatchObject({ state: "running", error: null });
      herdr.close();
    }
  });

  it("is not started while its socket answers, though the command fails", async () => {
    const { machine, herdr } = await started((m) => {
      m.run(55);
      m.record = recordOf(55, { pid: null, startTime: null });
      m.probeFails = true;
    });
    expect(herdr.status().state).toBe("unresponsive");
    expect(machine.startTimes).toHaveLength(0);
  });

  it("starts again after a crash, once per crash, also when it was found running", async () => {
    const { machine, herdr } = await started((m) => {
      m.run(55);
      m.record = recordOf(55);
    });
    await pass(STABLE_RUN_MS);
    const crashedAt = Date.now();
    machine.die();
    await pass(10_000);
    expect(machine.startTimes).toHaveLength(1);
    expect(machine.startTimes[0]! - crashedAt, "never at once").toBeGreaterThanOrEqual(RESTART_MIN_MS);
    expect(herdr.status()).toMatchObject({ state: "running", restarts: 1, adopted: false });
  });

  it("waits longer after every crash, up to the limit, and then gives up", async () => {
    const { machine, herdr } = await started((m) => (m.onStart = "dies"));
    await pass(3_600_000);
    expect(machine.startTimes).toHaveLength(MAX_STARTS);
    const gaps = machine.startTimes.slice(1).map((at, i) => at - machine.startTimes[i]!);
    gaps.forEach((gap, i) => {
      const wanted = Math.min(RESTART_MIN_MS * 2 ** i, RESTART_MAX_MS);
      expect(gap).toBeGreaterThanOrEqual(wanted);
      expect(gap).toBeLessThanOrEqual(wanted + 1_000);
    });
    expect(herdr.status()).toMatchObject({ state: "failed", restarts: MAX_STARTS - 1 });
    expect(herdr.status().error).toBeTruthy();
    expect(vi.getTimerCount(), "nothing goes on in the background").toBe(0);
  });

  it("counts a run that ends soon as part of the same crash loop, and a long one as fine", async () => {
    const { machine, herdr } = await started();
    for (let i = 0; i < 20 && herdr.status().state !== "failed"; i += 1) {
      machine.die();
      await pass(40_000);
    }
    expect(herdr.status().state).toBe("failed");
    expect(machine.startTimes).toHaveLength(MAX_STARTS);

    const stable = await started();
    for (let i = 0; i < 20; i += 1) {
      await pass(STABLE_RUN_MS);
      stable.machine.die();
      await pass(10_000);
      expect(stable.herdr.status().state).toBe("running");
    }
    expect(stable.herdr.status().restarts).toBe(20);
  });

  it("gives up in the same way when the command is missing", async () => {
    const { machine, herdr } = await started((m) => (m.startFails = true));
    await pass(3_600_000);
    expect(machine.startTimes).toHaveLength(MAX_STARTS);
    expect(herdr.status()).toMatchObject({ state: "failed", error: "spawn ENOENT", adopted: false });
  });

  it("comes back at once on a wake, and wakes share one look", async () => {
    const { machine, herdr } = await started((m) => (m.onStart = "dies"));
    await pass(3_600_000);
    machine.onStart = "answers";
    const probes = machine.probes;
    await Promise.all([herdr.wake(), herdr.wake(), herdr.wake()]);
    expect(machine.probes - probes).toBe(1);
    expect(machine.startTimes).toHaveLength(MAX_STARTS + 1);
    await pass(1_000);
    expect(herdr.status().state).toBe("running");
  });

  it("is not started faster by many wakes, nor later", async () => {
    const { machine, herdr } = await started((m) => (m.onStart = "dies"));
    const before = machine.startTimes.length;
    const from = Date.now();
    for (let i = 0; i < 600; i += 1) {
      await herdr.wake();
      await pass(100);
    }
    const minutes = (Date.now() - from) / 60_000;
    const resets = Math.ceil((minutes * 60_000) / WAKE_RESET_GAP_MS) + 1;
    expect(machine.startTimes.length - before).toBeLessThanOrEqual(resets * MAX_STARTS);
    expect(machine.startTimes.length - before).toBeGreaterThan(0);
    const gaps = machine.startTimes.slice(1).map((at, i) => at - machine.startTimes[i]!);
    // Only a reset may start at once; every other start keeps its delay.
    expect(gaps.filter((gap) => gap < RESTART_MIN_MS).length).toBeLessThanOrEqual(resets);
  });

  it("does not start a second one on a wake while the first is slow", async () => {
    const { machine, herdr } = await started((m) => (m.onStart = "hangs"));
    for (let i = 0; i < 50; i += 1) {
      await herdr.wake();
      await pass(1_000);
    }
    expect(machine.startTimes).toHaveLength(1);
    expect(herdr.status().state).toBe("unresponsive");
  });

  it("says when the app brought another version, and leaves the old one running", async () => {
    const { machine, herdr } = await started((m) => {
      m.run(55);
      m.record = recordOf(55);
      m.bundled = "0.9.5";
    });
    expect(herdr.status()).toMatchObject({ state: "running", version: "0.9.1", bundledVersion: "0.9.5", restartNeeded: true });
    expect(machine.kept, "the new command is not kept as the old one").toEqual([]);
    expect(machine.processes.has(55)).toBe(true);
    machine.bundled = null;
    await herdr.wake();
    expect(herdr.status(), "one failed look at the command does not hide it").toMatchObject({ bundledVersion: "0.9.5", restartNeeded: true });
    machine.bundled = "0.9.5";
    machine.die();
    await pass(10_000);
    expect(herdr.status()).toMatchObject({ version: "0.9.5", restartNeeded: false });
    expect(machine.kept).toContain("0.9.5");
  });

  it("does nothing more after close", async () => {
    const { machine, herdr } = await started();
    herdr.close();
    machine.die();
    await pass(600_000);
    await herdr.wake();
    expect(machine.startTimes).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
