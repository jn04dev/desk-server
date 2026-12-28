import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeskSnapshot } from "@desk-v2/schema";
import { applySnapshotDelta, computeSnapshotDelta, createAttendance, redactSnapshotForRemote } from "@desk-v2/server";
import { startDesk, type Cleanup } from "./support/deskOverHerdr.js";

describe("attendance", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const start = () => {
    const onChanged = vi.fn();
    return { onChanged, attendance: createAttendance({ ttlMs: 90_000, onChanged }) };
  };

  it("starts with nobody at the Mac, and tells the apps only when that changes", () => {
    const { attendance, onChanged } = start();
    expect(attendance.getSummary()).toEqual({ macActive: false });
    attendance.report("mac-1", "active");
    attendance.report("mac-1", "active");
    expect(attendance.getSummary()).toEqual({ macActive: true });
    expect(onChanged).toHaveBeenCalledTimes(1);
    attendance.report("mac-1", "away");
    attendance.report("mac-1", "away");
    expect(attendance.getSummary()).toEqual({ macActive: false });
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it("forgets a Mac that stops reporting", () => {
    const { attendance, onChanged } = start();
    attendance.report("mac-1", "active");
    vi.advanceTimersByTime(60_000);
    attendance.report("mac-1", "active");
    vi.advanceTimersByTime(89_000);
    expect(attendance.getSummary().macActive).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(attendance.getSummary().macActive).toBe(false);
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it("stays active while any one Mac is active", () => {
    const { attendance, onChanged } = start();
    attendance.report("mac-1", "active");
    vi.advanceTimersByTime(30_000);
    attendance.report("mac-2", "active");
    attendance.report("mac-1", "away");
    expect(attendance.getSummary().macActive).toBe(true);
    expect(onChanged).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(90_000);
    expect(attendance.getSummary().macActive).toBe(false);
  });

  it("keeps a bounded number of Macs, and drops the one that reported longest ago", () => {
    const { attendance } = start();
    for (let i = 0; i < 40; i += 1) attendance.report(`mac-${i}`, "active");
    for (let i = 24; i < 40; i += 1) attendance.report(`mac-${i}`, "away");
    expect(attendance.getSummary().macActive).toBe(false);
  });

  it("says nothing more after it is closed", () => {
    const { attendance, onChanged } = start();
    attendance.report("mac-1", "active");
    attendance.close();
    vi.advanceTimersByTime(200_000);
    attendance.report("mac-1", "active");
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("attendance on the wire", () => {
  const cleanup: Cleanup = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  it("carries a report from the Mac to a locked phone, and back again", async () => {
    const desk = await startDesk(cleanup);
    expect((await desk.shown("remote")).attendance).toEqual({ macActive: false });
    const res = await desk.post("local", "/api/presence", { clientId: "mac-1", state: "active" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect((await desk.shown("remote")).attendance).toEqual({ macActive: true });
    await desk.refresh();
    expect((await desk.shown("remote")).attendance).toEqual({ macActive: true });
    await desk.post("remote", "/api/presence", { clientId: "mac-1", state: "active" });
    await desk.post("local", "/api/presence", { clientId: "mac-1", state: "away" });
    // A second Mac over the tailnet counts on its own, even with the same client id.
    expect((await desk.shown("local")).attendance).toEqual({ macActive: true });
    await desk.post("remote", "/api/presence", { clientId: "mac-1", state: "away" });
    expect((await desk.shown("remote")).attendance).toEqual({ macActive: false });
  });

  it("refuses a body it does not know, and a caller that is not paired", async () => {
    const desk = await startDesk(cleanup);
    for (const body of [{}, { clientId: "", state: "active" }, { clientId: "m", state: "asleep" }, { clientId: "x".repeat(65), state: "active" }]) {
      expect((await desk.post("local", "/api/presence", body)).status).toBe(400);
    }
    const stranger = await desk.request("remote", "POST", "/api/presence", { clientId: "m", state: "active" }, { Authorization: "Bearer nobody" });
    expect(stranger.status).toBeGreaterThanOrEqual(401);
    expect((await desk.shown("local")).attendance).toEqual({ macActive: false });
  });

  it("goes through a delta and through the redaction for a locked phone", async () => {
    const desk = await startDesk(cleanup);
    const before = await desk.shown("local");
    const after: DeskSnapshot = { ...before, attendance: { macActive: true } };
    const { delta } = computeSnapshotDelta(before, after, { baseSeq: 1, seq: 2 });
    expect(delta).toMatchObject({ attendance: { macActive: true } });
    expect(applySnapshotDelta(before, delta!).attendance).toEqual({ macActive: true });
    expect(redactSnapshotForRemote(after).attendance).toEqual({ macActive: true });
  });
});
