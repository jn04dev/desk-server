import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeArchive } from "../packages/server/src/memory/archive.js";
import { DAY_MS, makeMemoryWorld, noise } from "./helpers/memoryWorld.js";

let world: ReturnType<typeof makeMemoryWorld>;
beforeEach(() => {
  world = makeMemoryWorld();
});
afterEach(async () => {
  await world.cleanup();
});

const turn = (word: string, extra = "") => [
  { user: `please build the ${word} feature`, reply: `We decided to ship ${word}.\n${extra}` },
];

describe("tiered memory: saving the archive folder again, or clearing it", () => {
  it("is no change: it works with the drive away and brings nothing trimmed back", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot, coldCapMb: 1 });
    world.claude(turn("narwhal", noise(1_200_000)), 60);
    world.claude(turn("puffin", noise(900_000)), 40);
    await service.runNow();
    expect(world.archives(world.coldRoot)).toHaveLength(1);

    expect(service.updateSettings({ coldCapMb: 1, coldRoot: world.coldRoot }).ok).toBe(true);
    expect((await service.getStats()).cold.pending).toBe(0);
    world.state.mounted = false;
    expect(service.updateSettings({ enabled: false, coldRoot: world.coldRoot }).ok).toBe(true);
  });

  it("still sets up a folder that lost its marker when it is chosen again", () => {
    const service = world.service();
    service.updateSettings({ coldRoot: world.coldRoot });
    fs.rmSync(world.coldRoot, { recursive: true });
    expect(service.updateSettings({ coldRoot: world.coldRoot }).ok).toBe(true);
    expect(fs.existsSync(world.coldRoot)).toBe(true);
  });

  it("stops reporting the old archive once the folder is cleared", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    const session = world.claude(turn("narwhal"), 40);
    await service.runNow();
    fs.rmSync(session.path);
    await service.runNow();
    expect(service.search("narwhal").hits[0]?.location).toBe("archive");

    service.updateSettings({ coldRoot: null });
    expect((await service.getStats()).cold).toMatchObject({ status: "not_configured", bytes: 0, sessions: 0 });
    expect(service.search("narwhal").hits[0]?.location).toBe("summary_only");
  });
});

describe("tiered memory: the rest of the caps", () => {
  it("does not report an archive as removed when its folder has gone", () => {
    const rel = `claude/2026-01/${"a".repeat(32)}.jsonl.zst`;
    expect(removeArchive(path.join(world.volume, "gone"), rel)).toBe(false);
  });

  it("does not archive a session while another of its files has unread bytes", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    const main = world.claude(turn("narwhal"), 40);
    const agent = path.join(path.dirname(main.path), main.sid, "subagents", "agent-1.jsonl");
    world.write(agent, '{"type":"assistant","message":{"content":"half', 0);
    await service.runNow();
    expect(world.archives(world.coldRoot)).toEqual([]);
    expect(service.search("narwhal").hits).toHaveLength(1);

    // Past the hot window, so both files are due.
    world.state.now += 40 * DAY_MS;
    await service.runNow();
    expect(world.archives(world.coldRoot)).toHaveLength(2);
  });

  it("says the hot tier is over its cap when running sessions alone exceed it", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, hotCapMb: 1 });
    world.claude(turn("walrus", noise(1_500_000)), 0);
    expect((await service.getStats()).hot.overCap).toBe(true);
  });
});
