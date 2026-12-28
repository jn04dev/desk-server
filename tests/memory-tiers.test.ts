import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeLines, makeMemoryWorld, NOW, DAY_MS } from "./helpers/memoryWorld.js";

let world: ReturnType<typeof makeMemoryWorld>;
beforeEach(() => {
  world = makeMemoryWorld();
});
afterEach(async () => {
  await world.cleanup();
});

const turn = (word: string) => [{ user: `please build the ${word} feature`, reply: `We decided to ship ${word}.` }];
const found = (service: ReturnType<ReturnType<typeof makeMemoryWorld>["service"]>, q: string) =>
  service.search(q).hits;

describe("tiered memory: hot, warm and cold", () => {
  it("does nothing until it is turned on, and still reports what the agents hold", async () => {
    world.claude(turn("walrus"), 40);
    const service = world.service();
    await service.runNow();
    expect(found(service, "walrus")).toEqual([]);
    expect(fs.existsSync(path.join(world.stateDir, "memory"))).toBe(false);
    const stats = await service.getStats();
    expect(stats.enabled).toBe(false);
    expect(stats.cold.status).toBe("not_configured");
    expect(stats.sources.find((s) => s.provider === "claude")).toMatchObject({ sessions: 1 });
  });

  it("indexes every session, archives the old ones, and never touches the originals", async () => {
    const fresh = world.claude(turn("walrus"), 1);
    const old = world.claude(turn("narwhal"), 40);
    const cx = world.codex(turn("puffin"), 40, { zstd: true });
    const ag = world.agy(turn("osprey"), 40);
    const before = [fresh, old, cx, ag].map((s) => fs.readFileSync(s.path));
    const service = world.service();
    expect(service.updateSettings({ enabled: true, coldRoot: world.coldRoot }).ok).toBe(true);
    await service.runNow();

    for (const [word, provider] of [["walrus", "claude"], ["narwhal", "claude"], ["puffin", "codex"], ["osprey", "agy"]]) {
      const hits = found(service, word!);
      expect(hits, word).toHaveLength(1);
      expect(hits[0]).toMatchObject({ provider, location: "original" });
    }
    const archived = world.archives(world.coldRoot);
    expect(archived).toHaveLength(3);
    const texts = archived.map((rel) => world.unzip(path.join(world.coldRoot, rel))).sort();
    expect(texts).toEqual([old.body, cx.body, ag.body].sort());
    expect([fresh, old, cx, ag].map((s) => fs.readFileSync(s.path))).toEqual(before);

    const stats = await service.getStats();
    expect(stats.cold).toMatchObject({ status: "ready", sessions: 3, pending: 0, overCap: false });
    expect(stats.hot.sessions).toBe(1);
    expect(stats.warm.sessions).toBe(4);
    expect(stats.cold.bytes).toBeGreaterThan(0);
    const mode = fs.statSync(path.join(world.coldRoot, archived[0]!)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("keeps a session searchable, and says where it is, after its tool deletes the original", async () => {
    const old = world.claude(turn("narwhal"), 40);
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    await service.runNow();
    fs.rmSync(old.path);
    await service.runNow();
    expect(found(service, "narwhal")[0]).toMatchObject({ location: "archive", summary: "We decided to ship narwhal." });
    expect(world.archives(world.coldRoot)).toHaveLength(1);
  });

  it("reads only what a session added, and leaves a half-written line until it is whole", async () => {
    const live = world.claude(turn("walrus"), 0);
    const service = world.service();
    service.updateSettings({ enabled: true });
    await service.runNow();
    const more = claudeLines(path.join(world.home, "Code", "app"), turn("pelican"), NOW);
    fs.appendFileSync(live.path, more.slice(0, -20));
    await service.runNow();
    expect(found(service, "walrus")).toHaveLength(1);
    expect(found(service, "pelican")[0]?.snippet).toContain("pelican");
    expect(found(service, "shipped pelican")).toEqual([]);
    fs.appendFileSync(live.path, more.slice(-20));
    await service.runNow();
    expect(found(service, "decided ship pelican")).toHaveLength(1);
    expect((await service.getStats()).warm.sessions).toBe(1);
  });

  it("protects a session a pane is running, however old its file is", async () => {
    const running = world.claude(turn("walrus"), 40);
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    service.noteLiveSessions([running.sid, null]);
    await service.runNow();
    expect(world.archives(world.coldRoot)).toEqual([]);
    expect((await service.getStats()).hot.sessions).toBe(1);
    service.noteLiveSessions([]);
    await service.runNow();
    expect(world.archives(world.coldRoot)).toHaveLength(1);
  });

  it("archives early what does not fit under the hot cap", async () => {
    const pad = "x".repeat(700_000);
    world.claude([{ user: "newer walrus", reply: pad }], 1);
    world.claude([{ user: "older narwhal", reply: pad }], 2);
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot, hotCapMb: 1 });
    await service.runNow();
    expect(world.archives(world.coldRoot)).toHaveLength(1);
    const stats = await service.getStats();
    expect(stats.hot).toMatchObject({ sessions: 1, overCap: true });
    expect(found(service, "narwhal")).toHaveLength(1);
  });

  it("spreads a large first run over several runs", async () => {
    world.claude(turn("walrus"), 1);
    world.claude(turn("narwhal"), 2);
    const service = world.service({ byteBudget: 1 });
    service.updateSettings({ enabled: true });
    await service.runNow();
    expect((await service.getStats()).warm.sessions).toBe(1);
    await service.runNow();
    expect((await service.getStats()).warm.sessions).toBe(2);
  });

  it("indexes a subagent's session once and archives the subagent file without indexing it", async () => {
    const main = world.claude(turn("walrus"), 40);
    const sub = path.join(world.home, ".claude", "projects", "-app", main.sid, "subagents", "agent-ab12.jsonl");
    world.write(sub, claudeLines(path.join(world.home, "Code", "app"), turn("kestrel"), NOW - 40 * DAY_MS), 40);
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    await service.runNow();
    expect(found(service, "kestrel")).toEqual([]);
    expect(world.archives(world.coldRoot)).toHaveLength(2);
    expect((await service.getStats()).warm.sessions).toBe(1);
  });

  it("does not let one chatty session crowd the others out of the results", async () => {
    world.claude(Array.from({ length: 1_100 }, (_, i) => ({ user: `walrus ${i}`, reply: "walrus" })), 1);
    world.claude(turn("walrus"), 2);
    const service = world.service();
    service.updateSettings({ enabled: true });
    await service.runNow();
    expect(found(service, "walrus")).toHaveLength(2);
    expect(found(service, "walrus")[0]?.snippet).toContain("walrus");
  });

  it("never stores a credential and takes any typed query without failing", async () => {
    const key = `sk-ant-${"a1B2c3D4".repeat(5)}`;
    world.claude([{ user: `the walrus key is ${key}`, reply: "Stored in the keychain." }], 1);
    const service = world.service();
    service.updateSettings({ enabled: true });
    await service.runNow();
    expect(found(service, "walrus")[0]?.snippet).not.toContain("a1B2c3D4");
    expect(JSON.stringify(found(service, "walrus"))).not.toContain("a1B2c3D4");
    expect(found(service, key)).toEqual([]);
    for (const q of ['"walrus AND ( NEAR *', "walrus OR", "col:walrus", "-", "   ", "'; DROP TABLE docs; --"]) {
      expect(() => service.search(q), q).not.toThrow();
    }
    expect(found(service, "walr")).toHaveLength(1);
  });
});
