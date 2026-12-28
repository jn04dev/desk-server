import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeLines, makeMemoryWorld, noise, DAY_MS, NOW } from "./helpers/memoryWorld.js";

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
const listing = (dir: string) => (fs.readdirSync(dir, { recursive: true }) as string[]).sort();

describe("tiered memory: an archive drive that comes and goes", () => {
  it("waits while the drive is unmounted, writing nothing to the folder left behind", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    world.claude(turn("narwhal"), 40);
    world.state.mounted = false;
    const left = listing(world.volume);
    await service.runNow();
    expect(listing(world.volume)).toEqual(left);
    expect(service.search("narwhal").hits).toHaveLength(1);
    let stats = await service.getStats();
    expect(stats.cold).toMatchObject({ status: "unmounted", sessions: 0, pending: 1 });
    expect(stats.lastError).toBeNull();

    world.state.mounted = true;
    await service.runNow();
    stats = await service.getStats();
    expect(stats.cold).toMatchObject({ status: "ready", sessions: 1, pending: 0 });
    expect(world.archives(world.coldRoot)).toHaveLength(1);
  });

  it("does not rebuild a folder that lost its marker", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    world.claude(turn("narwhal"), 40);
    fs.rmSync(world.coldRoot, { recursive: true });
    await service.runNow();
    expect(fs.existsSync(world.coldRoot)).toBe(false);
    fs.mkdirSync(world.coldRoot);
    await service.runNow();
    expect(fs.readdirSync(world.coldRoot)).toEqual([]);
    expect((await service.getStats()).cold.status).toBe("unavailable");
  });

  it("accepts only a new, empty or Desk-marked folder in a safe place", () => {
    const service = world.service();
    const full = path.join(world.volume, "photos");
    world.write(path.join(full, "a.jpg"), "x", 1);
    fs.mkdirSync(path.join(world.home, ".claude"), { recursive: true });
    fs.symlinkSync(path.join(world.home, ".claude"), path.join(world.home, "alias"));
    const refused = [
      "relative/archive",
      `${world.coldRoot}/../x`,
      "/",
      "/etc/desk-archive",
      world.home,
      world.volume,
      full,
      path.join(full, "a.jpg"),
      path.join(world.home, ".claude", "archive"),
      path.join(world.home, "alias", "archive"),
      path.join(world.home, ".codex"),
      path.join(world.home, ".ssh", "archive"),
      path.join(world.home, "05 Health", "archive"),
      path.join(world.home, "Library", "CloudStorage", "OneDrive-Example", "archive"),
      path.join(world.stateDir, "archive"),
      `${world.coldRoot}\u0000`,
    ];
    for (const coldRoot of refused) {
      expect(service.updateSettings({ coldRoot }), coldRoot).toMatchObject({ ok: false, status: 400 });
    }
    expect(service.getSettings().coldRoot).toBeNull();
    world.state.mounted = false;
    expect(service.updateSettings({ coldRoot: world.coldRoot })).toMatchObject({ ok: false, status: 409 });
    world.state.mounted = true;
    expect(service.updateSettings({ coldRoot: world.coldRoot }).ok).toBe(true);
    expect(service.updateSettings({ coldRoot: world.coldRoot }).ok).toBe(true);
    expect(world.service().getSettings().coldRoot).toBe(world.coldRoot);
  });
});

describe("tiered memory: storage caps", () => {
  it("removes only its own oldest archives for the cold cap, and keeps their summaries", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot, coldCapMb: 100 });
    // Base64 noise compresses to about three quarters: roughly 450 KB, 230 KB and 680 KB archived.
    const old = world.claude(turn("narwhal", noise(600_000)), 60);
    const newer = world.claude(turn("puffin", noise(300_000)), 40);
    const running = world.claude(turn("walrus", noise(900_000)), 90);
    await service.runNow();
    expect(world.archives(world.coldRoot)).toHaveLength(3);
    const stranger = world.write(path.join(world.coldRoot, "claude", "2026-01", "notes.txt"), "mine", 400);

    // The oldest of all is running again: it keeps its archive, and the next oldest goes.
    service.noteLiveSessions([running.sid]);
    service.updateSettings({ coldCapMb: 1 });
    await service.runNow();
    let stats = await service.getStats();
    expect(stats.cold.bytes).toBeLessThanOrEqual(stats.cold.capBytes);
    expect(stats.cold.sessions).toBe(2);
    const kept = world.archives(world.coldRoot).map((rel) => world.unzip(path.join(world.coldRoot, rel)));
    expect(kept.sort()).toEqual([newer.body, running.body].sort());
    expect(fs.readFileSync(stranger, "utf8")).toBe("mine");
    expect(fs.existsSync(old.path)).toBe(true);
    expect(service.search("narwhal").hits).toHaveLength(1);

    // What was removed stays removed until the cap is raised.
    await service.runNow();
    expect(world.archives(world.coldRoot)).toHaveLength(2);
    service.updateSettings({ coldCapMb: 100 });
    await service.runNow();
    stats = await service.getStats();
    expect(stats.cold.sessions).toBe(3);
  });

  it("holds the warm index under its cap by dropping the oldest full text, never the summary", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, warmCapMb: 1 });
    const words = ["narwhal", "puffin", "osprey", "walrus"];
    words.forEach((word, i) => {
      const filler = Array.from({ length: 40 }, (_, n) => ({
        user: `filler ${word} ${n}`,
        reply: `${noise(7_000)} deep${word}`,
      }));
      world.claude([...turn(word), ...filler, { user: "bye", reply: "Done." }], 40 - i * 5);
    });
    await service.runNow();
    const stats = await service.getStats();
    expect(stats.warm.bytes).toBeLessThanOrEqual(stats.warm.capBytes);
    expect(service.search("deepnarwhal").hits).toEqual([]);
    expect(service.search("narwhal").hits).toHaveLength(1);
    expect(service.search("deepwalrus").hits).toHaveLength(1);
    // Dropped text is not read straight back in.
    await service.runNow();
    expect(service.search("deepnarwhal").hits).toEqual([]);
    service.updateSettings({ warmCapMb: 100 });
    await service.runNow();
    expect(service.search("deepnarwhal").hits).toHaveLength(1);
  });

  it("never drops the only copy of a session's text, even over the warm cap", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true });
    const filler = Array.from({ length: 200 }, (_, n) => ({ user: `filler ${n}`, reply: `${noise(7_000)} deepnarwhal` }));
    const gone = world.claude(filler, 40);
    await service.runNow();
    fs.rmSync(gone.path);
    service.updateSettings({ warmCapMb: 1 });
    await service.runNow();
    expect(service.search("deepnarwhal").hits).toHaveLength(1);
    expect((await service.getStats()).warm.overCap).toBe(true);
  });

  it("keeps the fuller copy when a tool shortens a transcript", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    const session = world.claude([...turn("narwhal"), ...turn("puffin")], 40);
    await service.runNow();
    world.write(session.path, claudeLines(path.join(world.home, "Code", "app"), turn("narwhal"), NOW - 30 * DAY_MS), 30);
    await service.runNow();
    const [rel] = world.archives(world.coldRoot);
    expect(world.unzip(path.join(world.coldRoot, rel!))).toBe(session.body);
  });
});

describe("tiered memory: sealed folders", () => {
  it("leaves out a session that ran in a sealed folder", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    world.claude(turn("narwhal"), 40, { cwd: path.join(world.home, "05 Health", "notes") });
    await service.runNow();
    expect(service.search("narwhal").hits).toEqual([]);
    expect(world.archives(world.coldRoot)).toEqual([]);
    expect((await service.getStats()).sealedSkipped).toBe(1);
  });

  it("purges its text and archive when a session later moves into a sealed folder", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    const session = world.claude(turn("narwhal"), 40);
    await service.runNow();
    expect(world.archives(world.coldRoot)).toHaveLength(1);
    const moved = claudeLines(path.join(world.home, "Tax", "2026"), turn("puffin"), NOW - 35 * DAY_MS);
    world.write(session.path, session.body + moved, 35);
    await service.runNow();
    expect(service.search("narwhal").hits).toEqual([]);
    expect(service.search("puffin").hits).toEqual([]);
    expect(world.archives(world.coldRoot)).toEqual([]);
  });

  it("seals a session whose tool opened a sealed file, but not one that only named such a web route", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true });
    const app = path.join(world.home, "Code", "app");
    const toolUse = (input: Record<string, string>) =>
      `${JSON.stringify({ type: "assistant", uuid: "t1", cwd: app, message: { role: "assistant", content: [{ type: "tool_use", name: "Read", input }] } })}\n`;
    const route = world.claude(turn("puffin"), 1);
    world.write(route.path, route.body + toolUse({ path: "/api/health" }) + toolUse({ file_path: path.join(app, ".env.example") }), 1);
    const opened = world.claude(turn("narwhal"), 1);
    world.write(opened.path, opened.body + toolUse({ file_path: path.join(world.home, "05 Health", "results.md") }), 1);
    await service.runNow();
    expect(service.search("puffin").hits).toHaveLength(1);
    expect(service.search("narwhal").hits).toEqual([]);
  });

  it("checks nested, relative and differently named tool paths", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true });
    const sealedDir = path.join(world.home, "05 Health");
    const line = (value: unknown) => `${JSON.stringify(value)}\n`;
    const nested = world.codex(turn("narwhal"), 1);
    world.write(nested.path, nested.body + line({ type: "response_item", payload: { type: "function_call", arguments: JSON.stringify({ command: ["ls"], workdir: sealedDir }) } }), 1);
    const relative = world.claude(turn("puffin"), 1, { cwd: world.home });
    world.write(relative.path, relative.body + line({ type: "assistant", message: { content: [{ type: "tool_use", input: { file_path: "05 Health/results.md" } }] } }), 1);
    const cased = world.agy(turn("osprey"), 1);
    world.write(cased.path, cased.body + line({ type: "PLANNER_RESPONSE", tool_calls: [{ args: { Path: `"${sealedDir}/a.md"` } }] }), 1);
    await service.runNow();
    for (const word of ["narwhal", "puffin", "osprey"]) expect(service.search(word).hits, word).toEqual([]);
    expect((await service.getStats()).sealedSkipped).toBe(3);
  });

  it("checks a line too long to index", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true });
    const session = world.claude(turn("narwhal"), 1);
    const huge = JSON.stringify({
      type: "user",
      message: { role: "user", content: "x".repeat(5 * 1024 * 1024) },
      cwd: path.join(world.home, "Tax", "2026"),
    });
    world.write(session.path, `${session.body}${huge}\n`, 1);
    await service.runNow();
    expect(service.search("narwhal").hits).toEqual([]);
    expect((await service.getStats()).sealedSkipped).toBe(1);
  });

  it("never records a half-written last line as read", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    const session = world.claude(turn("narwhal"), 0);
    const last = claudeLines(path.join(world.home, "Code", "app"), turn("puffin"), NOW).trimEnd();
    world.write(session.path, session.body + last, 0);
    await service.runNow();
    expect(service.search("decided ship puffin").hits).toEqual([]);
    // Nothing more is written; the session goes quiet and the last line counts as complete.
    world.state.now += 40 * DAY_MS;
    await service.runNow();
    expect(service.search("decided ship puffin").hits).toHaveLength(1);
    expect(world.archives(world.coldRoot)).toHaveLength(1);
  });

  it("re-checks stored sessions when the privacy rules change, hiding them until it has", async () => {
    const session = world.claude(turn("narwhal"), 40);
    const toolUse = { type: "assistant", message: { content: [{ type: "tool_use", input: { file_path: path.join(world.home, "Code", "secretproject", "a.md") } }] } };
    world.write(session.path, `${session.body}${JSON.stringify(toolUse)}\n`, 40);
    const open = world.service();
    open.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    await open.runNow();
    expect(open.search("narwhal").hits).toHaveLength(1);
    await open.stop();
    const sealed = world.service({ privacy: { privatePathPatterns: ["secretproject"] } });
    expect(sealed.search("narwhal").hits).toEqual([]);
    await sealed.runNow();
    expect(sealed.search("narwhal").hits).toEqual([]);
    expect(world.archives(world.coldRoot)).toEqual([]);
  });

  it("applies a sealed pattern added after a session was indexed", async () => {
    world.claude(turn("narwhal"), 1, { cwd: path.join(world.home, "Code", "secretproject") });
    const open = world.service();
    open.updateSettings({ enabled: true });
    await open.runNow();
    await open.stop();
    const sealed = world.service({ privacy: { privatePathPatterns: ["secretproject"] } });
    expect(sealed.search("narwhal").hits).toEqual([]);
  });
});
