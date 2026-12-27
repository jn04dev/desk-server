import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DAY_MS, makeMemoryWorld } from "./helpers/memoryWorld.js";

let world: ReturnType<typeof makeMemoryWorld>;
beforeEach(() => {
  world = makeMemoryWorld();
});
afterEach(async () => {
  await world.cleanup();
});

const turn = (word: string) => [{ user: `please build the ${word} feature`, reply: `We decided to ship ${word}.` }];
const NEW_RULES = { privacy: { privatePathPatterns: ["secretproject"] } };

/** A session in an ordinary folder whose tool opened a file that only the new rules seal. */
function openedSecretFile(word: string, ageDays: number) {
  const session = world.claude(turn(word), ageDays);
  const file = path.join(world.home, "Code", "secretproject", "a.md");
  const toolUse = { type: "assistant", message: { content: [{ type: "tool_use", input: { file_path: file } }] } };
  world.write(session.path, `${session.body}${JSON.stringify(toolUse)}\n`, ageDays);
  return session;
}

describe("tiered memory: new privacy rules and sessions whose original is gone", () => {
  it("hides them until their archived copy has been checked, and for good without one", async () => {
    const open = world.service();
    open.updateSettings({ enabled: true });
    const unarchived = world.claude(turn("osprey"), 40);
    await open.runNow();
    fs.rmSync(unarchived.path);
    open.updateSettings({ coldRoot: world.coldRoot });
    const secret = openedSecretFile("narwhal", 40);
    const plain = world.claude(turn("puffin"), 40);
    await open.runNow();
    fs.rmSync(secret.path);
    fs.rmSync(plain.path);
    await open.runNow();
    expect(world.archives(world.coldRoot)).toHaveLength(2);
    for (const word of ["narwhal", "puffin", "osprey"]) expect(open.search(word).hits, word).toHaveLength(1);
    await open.stop();

    const sealed = world.service(NEW_RULES);
    for (const word of ["narwhal", "puffin", "osprey"]) expect(sealed.search(word).hits, word).toEqual([]);

    // With the drive away nothing can be checked, so nothing comes back.
    world.state.mounted = false;
    await sealed.runNow();
    expect(sealed.search("puffin").hits).toEqual([]);

    world.state.mounted = true;
    await sealed.runNow();
    expect(sealed.search("puffin").hits).toHaveLength(1);
    expect(sealed.search("narwhal").hits).toEqual([]);
    expect(sealed.search("osprey").hits).toEqual([]);
    expect(world.archives(world.coldRoot)).toHaveLength(1);
  });

  it("does not clear a session from an archived copy older than its index", async () => {
    const open = world.service();
    open.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    const session = world.claude(turn("narwhal"), 40);
    await open.runNow();
    expect(world.archives(world.coldRoot)).toHaveLength(1);
    // It grows while the drive is away, so only the index sees the new part.
    world.state.mounted = false;
    const file = path.join(world.home, "Code", "secretproject", "a.md");
    const later = [
      { type: "user", uuid: "later", message: { role: "user", content: "now the puffin part" } },
      { type: "assistant", message: { content: [{ type: "tool_use", input: { file_path: file } }] } },
    ];
    world.write(session.path, session.body + later.map((line) => `${JSON.stringify(line)}\n`).join(""), 30);
    await open.runNow();
    expect(open.search("puffin").hits).toHaveLength(1);
    fs.rmSync(session.path);
    await open.runNow();
    await open.stop();

    world.state.mounted = true;
    const sealed = world.service(NEW_RULES);
    await sealed.runNow();
    await sealed.runNow();
    for (const word of ["narwhal", "puffin"]) expect(sealed.search(word).hits, word).toEqual([]);
  });

  it("keeps a session hidden while any one of its files cannot be checked", async () => {
    const open = world.service();
    open.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    const main = world.claude(turn("narwhal"), 40);
    await open.runNow();
    // The subagent's file appears while the drive is away, so Desk has no copy of it.
    world.state.mounted = false;
    const agent = path.join(path.dirname(main.path), main.sid, "subagents", "agent-1.jsonl");
    const file = path.join(world.home, "Code", "secretproject", "a.md");
    const toolUse = { type: "assistant", message: { content: [{ type: "tool_use", input: { file_path: file } }] } };
    world.write(agent, `${JSON.stringify(toolUse)}\n`, 40);
    await open.runNow();
    fs.rmSync(main.path);
    fs.rmSync(agent);
    await open.runNow();
    expect(open.search("narwhal").hits).toHaveLength(1);
    await open.stop();

    world.state.mounted = true;
    const sealed = world.service(NEW_RULES);
    await sealed.runNow();
    expect(sealed.search("narwhal").hits).toEqual([]);
  });

  it("holds a session back while one of its files has not been read", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    const main = world.claude(turn("narwhal"), 40);
    const agent = path.join(path.dirname(main.path), main.sid, "subagents", "agent-1.jsonl");
    world.write(agent, "{}\n", 40);
    fs.chmodSync(agent, 0o000);
    await service.runNow();
    expect(service.search("narwhal").hits).toEqual([]);
    expect(world.archives(world.coldRoot)).toEqual([]);

    fs.chmodSync(agent, 0o600);
    await service.runNow();
    expect(service.search("narwhal").hits).toHaveLength(1);
    expect(world.archives(world.coldRoot)).toHaveLength(2);
  });

  it("holds a session back while another of its files ends in a half-written line", async () => {
    const service = world.service();
    service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
    const main = world.claude(turn("narwhal"), 40);
    const agent = path.join(path.dirname(main.path), main.sid, "subagents", "agent-1.jsonl");
    const file = path.join(world.home, "05 Health", "a.md");
    const toolUse = { type: "assistant", message: { content: [{ type: "tool_use", input: { file_path: file } }] } };
    // Still being written: the line has no newline yet.
    world.write(agent, JSON.stringify(toolUse), 0);
    await service.runNow();
    expect(service.search("narwhal").hits).toEqual([]);
    expect(world.archives(world.coldRoot)).toEqual([]);

    world.state.now += DAY_MS;
    await service.runNow();
    expect(service.search("narwhal").hits).toEqual([]);
    expect((await service.getStats()).sealedSkipped).toBe(2);
  });

  it("still checks after the first attempt to adopt the new rules failed", async () => {
    openedSecretFile("narwhal", 1);
    const open = world.service();
    open.updateSettings({ enabled: true });
    await open.runNow();
    expect(open.search("narwhal").hits).toHaveLength(1);
    await open.stop();

    const sealed = world.service(NEW_RULES);
    const other = new DatabaseSync(path.join(world.stateDir, "memory", "memory.db"));
    other.exec("CREATE TRIGGER refuse BEFORE UPDATE ON docs BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
    expect(() => sealed.search("narwhal")).toThrow();
    other.exec("DROP TRIGGER refuse");
    other.close();
    expect(sealed.search("narwhal").hits).toEqual([]);
  });
});

describe("tiered memory: text the seal check cannot parse", () => {
  const sealedDir = () => path.join(world.home, "05 Health");
  /** The value with its closing bracket lost, so it no longer parses. */
  const cut = (value: unknown) => JSON.stringify(value).slice(0, -1);

  async function expectSealed(word: string) {
    const service = world.service();
    service.updateSettings({ enabled: true });
    await service.runNow();
    expect(service.search(word).hits).toEqual([]);
    expect((await service.getStats()).sealedSkipped).toBe(1);
  }

  it("scans a damaged line for sealed paths", async () => {
    const session = world.claude(turn("narwhal"), 1);
    const damaged = cut({ type: "assistant", message: { content: [{ input: { file_path: `${sealedDir()}/a.md` } }] } });
    world.write(session.path, `${session.body}${damaged}\n`, 1);
    await expectSealed("narwhal");
  });

  it("scans tool arguments that are not valid JSON", async () => {
    const session = world.codex(turn("puffin"), 1);
    const call = { type: "function_call", arguments: cut({ command: ["ls"], workdir: sealedDir() }) };
    world.write(session.path, `${session.body}${JSON.stringify({ type: "response_item", payload: call })}\n`, 1);
    await expectSealed("puffin");
  });

  it("scans paths nested deeper than it walks", async () => {
    const session = world.claude(turn("osprey"), 1);
    let node: unknown = { file_path: `${sealedDir()}/a.md` };
    for (let i = 0; i < 30; i++) node = { inner: node };
    world.write(session.path, `${session.body}${JSON.stringify(node)}\n`, 1);
    await expectSealed("osprey");
  });
});
