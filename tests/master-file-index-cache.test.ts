import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDeskServer, type MasterFileEntry } from "@desk-v2/server";
import {
  createMasterFilePolicy,
  scanMasterFiles,
  type MasterFileScan,
} from "../packages/server/src/adapters/masterFileScan.js";
import { writeCommand } from "./support/fakeBackend.js";
import { makeMasterFileWorld, NOW } from "./support/masterFileWorld.js";

const MINUTE_MS = 60_000;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const makeWorld = () => makeMasterFileWorld(cleanups);
const names = (items: ReadonlyArray<{ readonly name: string }>) => items.map((item) => item.name).sort();

/** The real disk walk, which the test can count, hold, fail or cut short. */
function controlledScan() {
  let held: Promise<void> = Promise.resolve();
  let open = () => {};
  const control = {
    calls: 0,
    failure: null as Error | null,
    /** When set, the next scans give every root this long. */
    budgetMs: null as number | null,
    hold: () => {
      held = new Promise<void>((resolve) => (open = resolve));
    },
    release: () => open(),
    scan: (async (roots, limits, policy, nowMs, previous) => {
      control.calls++;
      await held;
      if (control.failure) throw control.failure;
      const rootBudgetMs = control.budgetMs ?? limits.rootBudgetMs;
      return scanMasterFiles(roots, { ...limits, rootBudgetMs }, policy, nowMs, previous);
    }) as typeof scanMasterFiles,
  };
  return control;
}

/** Makes listing `dir` never finish, or fail, while every other folder behaves. */
function breakListing(dir: string, mode: "hang" | "fail") {
  const real = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
  let letGo = () => {};
  const hung = new Promise<unknown>((resolve) => (letGo = () => resolve([])));
  const spy = vi.spyOn(fs.promises, "readdir").mockImplementation(((target: unknown, options: unknown) => {
    if (target !== dir) return real(target, options);
    return mode === "hang" ? hung : Promise.reject(Object.assign(new Error(`EPERM ${dir}`), { code: "EPERM" }));
  }) as never);
  cleanups.push(() => letGo());
  return spy;
}

describe("Master File Index stale-while-revalidate", () => {
  it("answers from an expired scan at once and starts one background refresh", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "a.md"));
    const scans = controlledScan();
    const service = w.service({ scan: scans.scan });
    await service.query();
    w.write(path.join(w.scratch, "b.md"));
    w.advance(5 * MINUTE_MS);
    scans.hold();

    // The refresh cannot finish, so these answers prove that no caller waits for it.
    const stale = await Promise.all(Array.from({ length: 5 }, () => service.query()));
    expect(stale.map((res) => [res.totalCount, res.generatedAt])).toEqual(Array(5).fill([1, NOW]));
    expect(scans.calls).toBe(2);

    scans.release();
    await vi.waitFor(async () => expect((await service.query()).totalCount).toBe(2));
    expect(scans.calls).toBe(2);
  });

  it("keeps a scan for five minutes by default, or for the configured time", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "a.md"));
    for (const [cacheTtlMs, ttlMs] of [
      [undefined, 5 * MINUTE_MS],
      [1000, 1000],
    ] as const) {
      const scans = controlledScan();
      const service = w.service({ scan: scans.scan, cacheTtlMs });
      await service.query();
      w.advance(ttlMs - 1);
      await service.query();
      expect(scans.calls).toBe(1);
      w.advance(1);
      await service.query();
      expect(scans.calls).toBe(2);
      await service.query({ refresh: true }); // lets the background scan end
    }
  });

  it("makes every refresh request join the scan already running", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "a.md"));
    const scans = controlledScan();
    const service = w.service({ scan: scans.scan });
    await service.query();
    w.write(path.join(w.scratch, "b.md"));
    w.advance(5 * MINUTE_MS);
    scans.hold();
    await service.query(); // starts the background refresh
    const refreshes = [1, 2, 3].map(() => service.query({ refresh: true }));
    scans.release();
    expect((await Promise.all(refreshes)).map((res) => res.totalCount)).toEqual([2, 2, 2]);
    expect(scans.calls).toBe(2);
  });

  it("keeps serving the last good scan when a refresh fails, and recovers", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "a.md"));
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const scans = controlledScan();
    const service = w.service({ scan: scans.scan });
    await service.query();
    w.write(path.join(w.scratch, "b.md"));
    w.advance(5 * MINUTE_MS);
    scans.failure = Object.assign(new Error(`EIO ${w.scratch}`), { code: "EIO" });

    expect((await service.query()).totalCount).toBe(1);
    await vi.waitFor(() => expect(warned).toHaveBeenCalledTimes(1));
    expect(warned.mock.calls[0]).toEqual(["[desk-server] File index scan failed (EIO)."]); // no path
    expect((await service.query({ refresh: true })).totalCount).toBe(1);

    scans.failure = null;
    expect((await service.query({ refresh: true })).totalCount).toBe(2);
  });

  it("fails a first query whose scan fails, and scans again for the next one", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "a.md"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const scans = controlledScan();
    const service = w.service({ scan: scans.scan });
    scans.failure = new Error("disk gone");
    await expect(service.warm()).resolves.toBeUndefined();
    await expect(service.query()).rejects.toThrow("disk gone");
    scans.failure = null;
    expect((await service.query()).totalCount).toBe(1);
  });
});

describe("Master File Index warmup", () => {
  it("returns without waiting, and the first query shares its scan", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "a.md"));
    const scans = controlledScan();
    const service = w.service({ scan: scans.scan });
    scans.hold();
    const warmed = service.warm();
    const first = service.query();
    scans.release();
    await warmed;
    expect((await first).totalCount).toBe(1);
    expect((await service.query()).totalCount).toBe(1);
    expect(scans.calls).toBe(1);
  });

  it("starts with the server, unasked, and does not delay listening", async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-warm-")));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const scratch = path.join(home, "scratch");
    fs.mkdirSync(scratch);
    vi.stubEnv("HOME", home);
    vi.stubEnv("DESK_V2_DISABLE_LINEAR", "1");
    vi.stubEnv("DESK_V2_STATE_DIR", path.join(home, "state"));
    vi.stubEnv("DESK_V1_STATE_DIR", path.join(home, "v1"));
    vi.stubEnv("DESK_HERDR_BIN", writeCommand(home, "herdr", "exit 1"));
    const listed = breakListing(scratch, "hang");

    const startedAt = Date.now();
    const running = await startDeskServer({ port: 0, pollMs: 0, scratchDir: scratch });
    cleanups.push(() => running.close());
    expect(Date.now() - startedAt).toBeLessThan(8000); // a blocking warmup would take the 10 s root budget
    await vi.waitFor(() => expect(listed.mock.calls.map(([dir]) => dir)).toContain(scratch));
    expect((await fetch(`http://127.0.0.1:${running.port}/api/health`)).status).toBe(200);
  });
});

describe("Master File Index partial scans", () => {
  it("keeps what it knew about a root that times out or cannot be listed", async () => {
    for (const mode of ["hang", "fail"] as const) {
      const w = makeWorld();
      w.write(path.join(w.scratch, "a.md"));
      w.write(path.join(w.work, "p", "b.md"));
      const scans = controlledScan();
      const service = w.service({ scan: scans.scan });
      await service.query();

      const spy = breakListing(w.scratch, mode);
      w.write(path.join(w.work, "p", "c.md"));
      scans.budgetMs = mode === "hang" ? 500 : null;
      const partial = await service.query({ refresh: true });
      expect([mode, partial.partialRoots, names(partial.items)]).toEqual([mode, [w.scratch], ["a.md", "b.md", "c.md"]]);

      // A partial scan is replaced after one minute, not five.
      spy.mockRestore();
      scans.budgetMs = null;
      w.advance(MINUTE_MS);
      await service.query();
      expect(scans.calls).toBe(3);
      expect((await service.query({ refresh: true })).partialRoots).toBeUndefined();
    }
  });

  it("drops the files of a root that is gone", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "a.md"));
    w.write(path.join(w.work, "p", "b.md"));
    const service = w.service();
    await service.query();
    fs.rmSync(w.scratch, { recursive: true });
    const res = await service.query({ refresh: true });
    expect([names(res.items), res.rootsScanned]).toEqual([["b.md"], [w.work, w.mgh]]);
  });
});

describe("Master File Index privacy with cached scans", () => {
  it("never carries a sealed, outside or expired entry over from an earlier scan", async () => {
    const w = makeWorld();
    const entry = (file: string, mtimeMs = NOW) => ({
      path: file,
      relPath: path.basename(file),
      name: path.basename(file),
      project: "p",
      kind: "markdown" as const,
      sizeBytes: 1,
      mtimeMs,
      sourceRoot: "scratch" as const,
      cloudOnly: false,
    });
    const previous: MasterFileScan = {
      generatedAt: NOW,
      roots: [],
      omittedCount: 0,
      partialRoots: [],
      files: [
        entry(path.join(w.scratch, "p", "ok.md")),
        entry(path.join(w.scratch, "Health", "lab.md")),
        entry(path.join(w.scratch, "p", ".env.md")),
        entry(path.join(w.scratch, "client-x", "brief.md")),
        entry(path.join(w.tmp, "outside", "secret.md")),
        entry(path.join(w.scratch, "p", "old.md"), 0),
      ],
    };
    breakListing(w.scratch, "fail");
    const policy = createMasterFilePolicy(["(^|/)client-x(/|$)"]);
    const limits = { lookbackDays: 180, maxDepth: 5, maxEntries: 100, rootBudgetMs: 10_000 };
    const scan = await scanMasterFiles(w.roots, limits, policy, NOW, previous);
    expect(names(scan.files)).toEqual(["ok.md"]);
  });

  it("starts empty when rebuilt with new privacy patterns, and keeps sealing through refreshes", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "client-x", "brief.md"));
    w.write(path.join(w.scratch, "p", "ok.md"));
    expect(names((await w.service().query()).items)).toEqual(["brief.md", "ok.md"]);

    const service = w.service({ privatePathPatterns: ["(^|/)client-x(/|$)"] });
    expect(names((await service.query()).items)).toEqual(["ok.md"]);
    w.write(path.join(w.scratch, "Health", "lab.md"));
    w.advance(5 * MINUTE_MS);
    expect(names((await service.query()).items)).toEqual(["ok.md"]);
    expect(names((await service.query({ refresh: true })).items)).toEqual(["ok.md"]);
  });
});

describe("Master File Index walk", () => {
  it("visits every folder below a chain of single folders", async () => {
    const w = makeWorld();
    for (const leaf of ["one", "two", "three", "four", "five"]) {
      w.write(path.join(w.scratch, "only", leaf, "deeper", `${leaf}.md`));
    }
    expect((await w.service().query()).totalCount).toBe(5);
  });

  it("leaves out tool logs but keeps the deliverables beside them", async () => {
    const w = makeWorld();
    w.write(path.join(w.work, "p", "checkpoint-history", "note.md"));
    w.write(path.join(w.work, "p", "checkpoint-history", "day", "nested.md"));
    w.write(path.join(w.work, "p", "checkpoint-history", "day", "report.html"));
    w.write(path.join(w.scratch, "run", "ctx", "context.md"));
    w.write(path.join(w.scratch, "run", "ctx", "chart.png"));
    w.write(path.join(w.dev, "archive", "claude-transcripts-2026-11-11", "t", "transcript.md"));
    w.write(path.join(w.dev, "parked", "agent-history-phase1", "history.pdf"));
    w.write(path.join(w.dev, "archive", "verify-evidence-2026-11-19", "evidence.md"));
    // Only the Dev drive's shelves hold those archives: the same name elsewhere is ordinary work.
    w.write(path.join(w.scratch, "archive", "agent-history", "design.md"));
    w.write(path.join(w.dev, "agent-history", "plan.md"));
    w.write(path.join(w.dev, "archive", "closings-2026-11-02", "summary.md"));

    const res = await w.service().query();
    expect(names(res.items as ReadonlyArray<MasterFileEntry>)).toEqual([
      "chart.png",
      "design.md",
      "plan.md",
      "report.html",
      "summary.md",
    ]);
  });

  it("keeps at most two file calls of one root in flight", async () => {
    const w = makeWorld();
    for (let dir = 0; dir < 8; dir++) {
      for (let file = 0; file < 8; file++) w.write(path.join(w.scratch, `p${dir}`, `${file}.md`));
    }
    let inFlight = 0;
    let most = 0;
    for (const call of ["readdir", "lstat"] as const) {
      const real = fs.promises[call].bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fs.promises, call).mockImplementation((async (...args: unknown[]) => {
        most = Math.max(most, ++inFlight);
        try {
          return await real(...args);
        } finally {
          inFlight--;
        }
      }) as never);
    }
    const scratchOnly = w.roots.filter((root) => root.path === w.scratch);
    expect((await w.service({ roots: scratchOnly }).query()).totalCount).toBe(64);
    expect(most).toBe(2);
  });
});
