import fs from "node:fs";
import type { Space } from "@desk-v2/schema";
import { afterEach, describe, expect, it } from "vitest";
import { anyone, makeQueue } from "./support/approvalsKit.js";
import { startDesk, until, type Cleanup } from "./support/deskOverHerdr.js";
import { space } from "./support/inboxKit.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const SECOND = 1000;
const elsewhere: ReadonlyArray<Space> = [space({ workspaceId: "w9Z", label: "ELSEWHERE" })];

/** A queue with one command waiting for the Space GARAGE (`w1A`). */
async function waiting() {
  const q = makeQueue(cleanup);
  const item = await q.queue("rm -rf dist");
  const status = () => q.service.get(item.id)?.status;
  /** One healthy read per step, each this much later than the one before. */
  const reads = (spaces: ReadonlyArray<Space>, ...afterSeconds: number[]) => {
    for (const seconds of afterSeconds) {
      q.tick(seconds * SECOND);
      q.service.observe(spaces);
    }
  };
  return { q, item, status, reads };
}

describe("approvals of a closed Space", () => {
  it("dismisses one after its Space stayed away, says why, saves it and tells the apps", async () => {
    const { q, item, status, reads } = await waiting();
    const changes = q.changes();
    reads(elsewhere, 0, 30, 29);
    expect(status()).toBe("pending");
    reads(elsewhere, 2);
    expect(q.service.get(item.id)).toMatchObject({ status: "dismissed", note: "Space closed", finishedAt: expect.any(Number) });
    expect(q.service.getSummary()).toMatchObject({ openCount: 0 });
    expect(q.changes()).toBeGreaterThan(changes);
    expect(q.audits.at(-1)).toBe("DA-001 dismissed: Space closed");
    expect(q.restart().service.get(item.id)).toMatchObject({ status: "dismissed", note: "Space closed" });
    expect(await q.service.approve(item.id, false, anyone)).toMatchObject({ ok: false, status: 409 });
  });

  it("needs two healthy reads, however long the gap between them", async () => {
    const { status, reads } = await waiting();
    reads(elsewhere, 600);
    expect(status()).toBe("pending");
    reads(elsewhere, 61);
    expect(status()).toBe("dismissed");
  });

  it("starts counting again when the Space shows up, or a read fails", async () => {
    const { q, status, reads } = await waiting();
    reads(elsewhere, 0, 59);
    reads(q.spaces, 2);
    reads(elsewhere, 2, 59);
    expect(status()).toBe("pending");
    q.service.interrupted();
    reads(elsewhere, 300);
    expect(status()).toBe("pending");
    reads(elsewhere, 61);
    expect(status()).toBe("dismissed");
  });

  it("does nothing on a read without any Space", async () => {
    const { status, reads } = await waiting();
    reads([], 0, 120, 120);
    expect(status()).toBe("pending");
  });

  it("goes by the workspace id, so a renamed Space keeps its approval", async () => {
    const { q, status, reads } = await waiting();
    reads(q.spaces.map((s) => ({ ...s, label: "NEW NAME", spaceKey: "new" })), 0, 90, 90);
    expect(status()).toBe("pending");
  });

  it("goes by the label when no id was stored, and never touches one that had no Space", async () => {
    const { q, reads } = await waiting();
    const unknown = await q.service.defer({ command: "rm -rf build", cwd: q.repo }, q.spaces);
    const labelled = q.store.insert({
      ...q.store.get("DA-001")!,
      command: "rm -rf out",
      spaceId: "",
      spaceLabel: "Elsewhere",
      spaceKey: "elsewhere",
    });
    reads(elsewhere, 0, 90);
    expect(q.service.get("DA-001")?.status).toBe("dismissed");
    expect(q.service.get(labelled.id)?.status).toBe("pending");
    expect(unknown.ok && q.service.get(unknown.item!.id)?.status).toBe("pending");
    reads(q.spaces, 0, 90);
    expect(q.service.get(labelled.id)?.status).toBe("dismissed");
    expect(unknown.ok && q.service.get(unknown.item!.id)?.status).toBe("pending");
  });

  it("leaves alone what is stale or already finished", async () => {
    const { q, item, reads } = await waiting();
    q.store.update(item.id, { status: "stale" });
    reads(elsewhere, 0, 90);
    expect(q.service.get(item.id)?.status).toBe("stale");
  });
});

describe("approvals over a real fleet read", () => {
  it("never prunes while Herdr cannot be read", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("rm -rf dist");
    q.store.update(item.id, { spaceId: "w7G" }); // a Space that the fleet below does not have
    const desk = await startDesk(cleanup, { approvals: q.service });
    const read = async (seconds: number) => {
      q.tick(seconds * SECOND);
      await desk.refresh();
    };
    await read(0);
    desk.setDown(true);
    await read(600);
    expect(q.service.get(item.id)?.status).toBe("pending");
    desk.setDown(false);
    await read(600);
    expect(q.service.get(item.id)?.status).toBe("pending");
    await read(61);
    expect(await until(() => q.service.get(item.id)?.status === "dismissed")).toBe(true);
    expect((await desk.shown("local")).approvals).toMatchObject({ openCount: 0 });
    expect(fs.readFileSync(q.file, "utf8")).toContain("Space closed");
  });
});
