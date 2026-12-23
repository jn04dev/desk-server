import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { Space } from "@desk-v2/schema";
import { startDesk, until, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
  vi.useRealTimers();
});

const texts = (space: Space | undefined) => (space?.feed ?? []).map((i) => i.text);

describe("a failed Herdr read", () => {
  it("keeps the last good Spaces on screen, marked offline, on both listeners, and recovers", async () => {
    const desk = await startDesk(cleanup);
    desk.appendFeed("m2", "arrived between two reads");
    expect(desk.local.refreshFeedForSpaces!([desk.key])).toBe(true);

    desk.setDown(true);
    await desk.refresh();
    for (const port of ["local", "remote"] as const) {
      const snap = await desk.shown(port);
      expect(snap.herdrOnline).toBe(false);
      expect(snap.herdrError).toBeTruthy();
      expect(snap.telemetry.techStats?.herdrOnline).toBe(false);
      expect(snap.spaces.map((s) => s.label)).toEqual(["ALPHA"]);
      expect(texts(snap.spaces[0])).toEqual(["first", "arrived between two reads"]);
    }

    desk.setDown(false);
    await desk.refresh();
    const back = await desk.shown("local");
    expect(back.herdrOnline).toBe(true);
    expect(back.herdrError).toBeNull();
    expect(back.spaces).toHaveLength(1);
  });

  it("clears the Spaces once the last good read is more than 20 s old", async () => {
    const desk = await startDesk(cleanup);
    desk.setDown(true);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start + 19_000 });
    expect((await desk.refresh()).spaces).toHaveLength(1);
    vi.setSystemTime(start + 21_000);
    expect((await desk.refresh()).spaces).toHaveLength(0);
    expect((await desk.shown("remote")).spaces).toHaveLength(0);
  });

  it("acts on nothing while the Spaces on screen are stale: no queue drain, no remote send, no new feed text", async () => {
    const desk = await startDesk(cleanup);
    const queued = await desk.post("local", `/api/spaces/${desk.key}/queue`, { text: "next task", requestId: "q1" });
    expect(((await queued.json()) as { queued: boolean }).queued).toBe(true);

    desk.setDown(true);
    await desk.refresh();
    expect(desk.local.getSnapshot().spaces).toEqual([]);
    const send = { paneId: "w1A:p1", text: "hello", requestId: "r1" };
    const remoteSend = await desk.post("remote", "/api/prompt", send);
    expect(remoteSend.status).toBe(403);
    // Whether this pane is still public is unknown, so text written meanwhile waits for a good read.
    desk.appendFeed("m2", "written while offline");
    expect(desk.local.refreshFeedForSpaces!([desk.key])).toBe(false);
    expect(texts((await desk.shown("remote")).spaces[0])).toEqual(["first"]);
    expect(desk.calls()).not.toContain("agent prompt");

    // The pane finished during the outage: the queue still sees working -> idle and sends once.
    desk.writeFleet({ status: "idle" });
    desk.setDown(false);
    await desk.refresh();
    expect(await until(() => desk.calls().includes("agent prompt"))).toBe(true);
    expect(desk.calls().match(/agent prompt/g)).toHaveLength(1);
  });

  it("pauses a remote terminal instead of closing it, and seals it if the pane turned private meanwhile", async () => {
    const desk = await startDesk(cleanup);
    const ws = new WebSocket(desk.wsUrl("remote", "/api/terminal/w1A:p1/ws?format=text"), {
      headers: desk.headers("remote"),
    });
    const got: Array<Record<string, unknown>> = [];
    let closeCode: number | null = null;
    ws.on("message", (raw) => got.push(JSON.parse(raw.toString()) as Record<string, unknown>));
    ws.on("close", (code) => (closeCode = code));
    cleanup.push(() => ws.terminate());
    const sees = (text: string) => got.some((m) => String(m.lines ?? "").includes(text));
    expect(await until(() => sees("screen one"))).toBe(true);

    desk.setDown(true);
    await desk.refresh();
    desk.setScreen("screen two\n");
    ws.send(JSON.stringify({ type: "input", text: "x" }));
    expect(await until(() => got.some((m) => m.type === "input_result"))).toBe(true);
    expect(got.find((m) => m.type === "input_result")?.ok).toBe(false);
    await new Promise((r) => setTimeout(r, 700));
    expect(sees("screen two")).toBe(false);
    expect(desk.calls()).not.toContain("send-text");
    expect(closeCode).toBeNull();

    desk.setDown(false);
    await desk.refresh();
    expect(await until(() => sees("screen two"))).toBe(true);

    desk.setDown(true);
    await desk.refresh();
    desk.setScreen("sealed screen\n");
    desk.writeFleet({ cwd: desk.sealed });
    desk.setDown(false);
    await desk.refresh();
    expect(await until(() => closeCode !== null)).toBe(true);
    expect(closeCode).toBe(4403);
    expect(sees("sealed screen")).toBe(false);
  });
});
