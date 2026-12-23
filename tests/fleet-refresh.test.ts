import { afterEach, describe, expect, it } from "vitest";
import type { DeskSnapshot } from "@desk-v2/schema";
import { createFleetRefresh, type RefreshJob } from "@desk-v2/server";
import { startDesk, until, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("two listeners over one fleet", () => {
  const count = (calls: string, prefix: string) => calls.split("\n").filter((l) => l.startsWith(prefix)).length;
  const prompt = (requestId: string) => ({ paneId: "w1A:p1", text: "hello", requestId });

  it("never lets an older idle read undo a newer working one, nor start the prompt queue early", async () => {
    const desk = await startDesk(cleanup);
    desk.writeFleet({ status: "idle" });
    await desk.refresh();
    const status = () => desk.local.getSnapshot().spaces[0]?.panes[0]?.status;
    expect(status()).toBe("idle");

    desk.setReadDelay(0.8);
    const olderPoll = desk.local.refreshSnapshot(); // has read "idle", answers 0.8 s later
    await pause(150);
    desk.setReadDelay(0);
    expect((await desk.post("remote", "/api/prompt", prompt("r1"))).status).toBe(200);
    desk.writeFleet({ status: "working" });
    desk.agentReacts();
    expect(await until(() => status() === "working")).toBe(true);
    const queued = await desk.post("remote", `/api/spaces/${desk.key}/queue`, { text: "next task", requestId: "q1" });
    expect(((await queued.json()) as { queued: boolean }).queued).toBe(true);

    await olderPoll;
    await pause(300);
    expect(status()).toBe("working");
    expect(desk.remote.getSnapshot().spaces[0]?.panes[0]?.status).toBe("working");
    expect(desk.calls()).not.toContain("next task");

    desk.writeFleet({ status: "idle" });
    await desk.refresh();
    expect(await until(() => desk.calls().includes("next task"))).toBe(true);
  });

  it("moves the shared prompt queue on when only the remote listener refreshes", async () => {
    const desk = await startDesk(cleanup);
    const queued = await desk.post("remote", `/api/spaces/${desk.key}/queue`, { text: "after this turn", requestId: "q1" });
    expect(((await queued.json()) as { queued: boolean }).queued).toBe(true);
    await desk.remote.refreshSnapshot();
    await pause(100);
    expect(desk.calls()).not.toContain("after this turn");

    desk.writeFleet({ status: "idle" });
    await desk.remote.refreshSnapshot();
    expect(await until(() => desk.calls().includes("after this turn"))).toBe(true);
    expect(count(desk.calls(), "agent prompt")).toBe(1);
    expect(desk.local.getSnapshot().spaces[0]?.panes[0]?.status).toBe("idle");
  });

  it("waits once for a pane that got prompts through both listeners", async () => {
    const desk = await startDesk(cleanup);
    desk.writeFleet({ status: "idle" });
    await desk.refresh();
    await Promise.all([
      desk.post("local", "/api/prompt", prompt("a")),
      desk.post("remote", "/api/prompt", prompt("b")),
    ]);
    await pause(100);
    expect(count(desk.calls(), "agent prompt")).toBe(2);
    expect(count(desk.calls(), "agent wait")).toBe(1);
  });

  it("shares one Herdr read between both listeners, and new feed text waits for it", async () => {
    const desk = await startDesk(cleanup);
    const before = count(desk.calls(), "api snapshot");
    desk.setReadDelay(0.3);
    const reads = [desk.remote.refreshSnapshot(), desk.local.refreshSnapshot()];
    await pause(100);
    desk.appendFeed("m2", "written during the read");
    expect(desk.local.refreshFeedForSpaces!([desk.key])).toBe(false);
    await Promise.all(reads);
    expect(count(desk.calls(), "api snapshot")).toBe(before + 1);
    expect(JSON.stringify(desk.local.getSnapshot().spaces[0]!.feed)).toContain("written during the read");
  });

  it("starts no refresh once it is stopping, and drops the one that was running", async () => {
    const desk = await startDesk(cleanup);
    desk.writeFleet({ status: "idle" });
    await desk.refresh();
    expect((await desk.post("local", "/api/prompt", prompt("s1"))).status).toBe(200);
    desk.setReadDelay(0.3);
    desk.writeFleet({ status: "working" });
    const running = desk.local.refreshSnapshot();
    await pause(100);
    const reads = count(desk.calls(), "api snapshot");
    await Promise.all([desk.remote.close(), desk.local.close()]);
    desk.agentReacts();
    await running;
    await pause(150);
    expect(count(desk.calls(), "api snapshot")).toBe(reads);
    expect(desk.local.getSnapshot().spaces[0]?.panes[0]?.status).toBe("idle");
  });
});

describe("createFleetRefresh", () => {
  /** A job whose reads end by hand, in the order they started. */
  const handJob = () => {
    const reads: Array<{ end: (value: string) => void; fail: () => void }> = [];
    const published: string[] = [];
    const job = {
      read: () =>
        new Promise((end, fail) => reads.push({ end: end as (v: string) => void, fail: () => fail(new Error("read")) })),
      publish: (read: unknown) => {
        published.push(read as string);
        return read as DeskSnapshot;
      },
    } as unknown as RefreshJob;
    return { job, reads, published };
  };

  it("drops a superseded read, also one that fails, and answers everyone with the newer one", async () => {
    const fleet = createFleetRefresh();
    const { job, reads, published } = handJob();
    const all = [fleet.refresh(job), fleet.refresh(job), fleet.refreshFromNow(job)];
    reads[0]!.fail();
    await pause(0);
    void fleet.refreshFromNow(job);
    reads[1]!.end("older");
    await pause(0);
    reads[2]!.end("newer");
    expect(await Promise.all(all)).toEqual(["newer", "newer", "newer"]);
    expect(published).toEqual(["newer"]);
    expect(fleet.isRunning()).toBe(false);
  });

  it("reads again when asked right after a read was published", async () => {
    const fleet = createFleetRefresh();
    const { job, reads } = handJob();
    let second: Promise<DeskSnapshot> | null = null;
    const first = fleet.refresh({
      ...job,
      publish: (read) => {
        second = fleet.refreshFromNow(job);
        return job.publish(read);
      },
    });
    reads[0]!.end("one");
    expect(await first).toBe("one");
    await pause(0);
    reads[1]!.end("two");
    expect(await second).toBe("two");
  });

  it("reports a failed read, runs what waited for it, and works again after it", async () => {
    const fleet = createFleetRefresh();
    const { job, reads } = handJob();
    const failing = fleet.refresh(job);
    let ran = 0;
    fleet.afterCurrent(() => ran++);
    reads[0]!.fail();
    await expect(failing).rejects.toThrow("read");
    expect(ran).toBe(1);
    const next = fleet.refresh(job);
    reads[1]!.end("ok");
    expect(await next).toBe("ok");
    expect(ran).toBe(1);
  });
});
