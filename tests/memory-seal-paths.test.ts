import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeMemoryWorld } from "./helpers/memoryWorld.js";

/** Which tool paths seal a session that runs in an ordinary folder, `~/Code/app`. */

let world: ReturnType<typeof makeMemoryWorld>;
let app: string;
let health: string;
beforeEach(() => {
  world = makeMemoryWorld();
  app = path.join(world.home, "Code", "app");
  health = path.join(world.home, "05 Health");
  for (const dir of [app, path.join(health, "sub")]) fs.mkdirSync(dir, { recursive: true });
});
afterEach(async () => {
  await world.cleanup();
});

type ToolInput = Record<string, string>;
const turn = (word: string) => [{ user: `please build the ${word} feature`, reply: `We decided to ship ${word}.` }];

const inClaude = (word: string, input: ToolInput) => {
  const session = world.claude(turn(word), 40);
  const call = { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input }] } };
  world.write(session.path, `${session.body}${JSON.stringify(call)}\n`, 40);
};
/** Antigravity's transcript records no working folder. */
const inAntigravity = (word: string, args: ToolInput) => {
  const session = world.agy(turn(word), 40);
  const call = { type: "PLANNER_RESPONSE", tool_calls: [{ args }] };
  world.write(session.path, `${session.body}${JSON.stringify(call)}\n`, 40);
};

/** Runs one session per tool call and returns the calls whose session was neither indexed nor archived. */
async function sealedAmong(
  inputs: ReadonlyArray<ToolInput>,
  opts: { add?: typeof inClaude; patterns?: string[] } = {}
): Promise<ToolInput[]> {
  const service = world.service({ privacy: { privatePathPatterns: opts.patterns ?? [] } });
  service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
  inputs.forEach((input, i) => (opts.add ?? inClaude)(`narwhal${i}x`, input));
  await service.runNow();
  const sealed = inputs.filter((_, i) => service.search(`narwhal${i}x`).hits.length === 0);
  const stats = await service.getStats();
  expect(stats.lastError).toBeNull();
  expect(stats.sealedSkipped).toBe(sealed.length);
  expect(world.archives(world.coldRoot)).toHaveLength(inputs.length - sealed.length);
  return sealed;
}
const files = (...paths: string[]): ToolInput[] => paths.map((file_path) => ({ file_path }));

describe("tiered memory: a .env file in a sealed folder", () => {
  it("seals the session that read it from elsewhere, whatever the file is called", async () => {
    const names = [".env", ".env.local", ".env.production", ".env.example", ".ENV", ".envrc"];
    const inputs = [
      ...files(...names.map((name) => `${health}/${name}`)),
      ...files("~/05 Health/.env", "../../05 Health/.env", `${health}/sub/.env.local`),
      { path: `${health}/.env` },
      { notebook_path: `${health}/.env` },
    ];
    expect(await sealedAmong(inputs)).toEqual(inputs);
  });

  it("applies the owner's own patterns to it", async () => {
    const inputs = files(`${world.home}/Code/secretproject/.env`, "../secretproject/.env.local");
    expect(await sealedAmong(inputs, { patterns: ["Code/secretproject"] })).toEqual(inputs);
  });

  it("follows links to it, and seals when a link leads nowhere", async () => {
    fs.writeFileSync(path.join(health, ".env"), "");
    fs.writeFileSync(path.join(health, "settings.txt"), "");
    fs.symlinkSync(path.join(health, ".env"), path.join(app, ".env"));
    fs.symlinkSync(path.join(health, "settings.txt"), path.join(app, ".env.local"));
    fs.symlinkSync(health, path.join(app, "conf"));
    fs.symlinkSync(path.join(world.home, "gone"), path.join(app, ".env.lost"));
    const inputs = files(`${app}/.env`, ".env.local", "conf/.env", "conf/.env.missing", ".env.lost");
    expect(await sealedAmong(inputs)).toEqual(inputs);
  });

  it("applies an owner's pattern that names a .env file, in any folder", async () => {
    const inputs = files(`${app}/.env.production`, ".env.production", ".env.local");
    expect(await sealedAmong(inputs, { patterns: ["\\.env\\.production$"] })).toEqual(inputs.slice(0, 2));
  });

  it("leaves an ordinary project's .env files alone", async () => {
    fs.mkdirSync(path.join(world.home, "Code", "shared"));
    fs.writeFileSync(path.join(world.home, "Code", "shared", ".env"), "");
    fs.symlinkSync(path.join(world.home, "Code", "shared", ".env"), path.join(app, ".env.shared"));
    const inputs = files(`${app}/.env`, ".env.local", "./config/../.env.production", "~/Code/app/.env.example", ".env.shared", ".envrc");
    expect(await sealedAmong(inputs)).toEqual([]);
  });
});

describe("tiered memory: tool paths that are not in their plain form", () => {
  it("seals a path that reaches a sealed folder by way of another", async () => {
    // Built as text: path.join would remove the very segments under test.
    const outside = `${world.tmp}/elsewhere/../home`;
    const inputs = [
      ...files(`${outside}/05 Health/a.md`, `${outside}/05 Health/.env`, `${outside}/Code/../05 Health/a.md`),
      ...files("../../05 Health/a.md", "./x/../../../05 Health/./a.md", "~/Code/../05 Health/a.md", `${world.home}//05 Health//a.md`),
      { workdir: `${outside}/05 Health` },
    ];
    expect(await sealedAmong(inputs)).toEqual(inputs);
  });

  it("matches the owner's patterns against the plain form", async () => {
    const code = `${world.home}/Code`;
    const inputs = files(`${code}/app/../secretproject/a.md`, `${code}//secretproject/a.md`, `${code}/./secretproject/.env`, "../secretproject/a.md");
    expect(await sealedAmong(inputs, { patterns: ["Code/secretproject"] })).toEqual(inputs);
  });

  it("reads '..' after a link both ways: as the system does and as text", async () => {
    // To the system `deep/..` is ~/05 Health and `hop/..` is ~/a; as text they are ~/Code/app and ~.
    fs.symlinkSync(path.join(health, "sub"), path.join(app, "deep"));
    fs.mkdirSync(path.join(world.home, "a", "b"), { recursive: true });
    fs.symlinkSync(path.join(world.home, "a", "b"), path.join(world.home, "hop"));
    const inputs = files("deep/../a.md", `${app}/deep/../.env`, "~/hop/../05 Health/a.md");
    expect(await sealedAmong(inputs)).toEqual(inputs);
  });

  it("follows links in the path that is left once '..' is resolved as text", async () => {
    fs.symlinkSync(path.join(health, "sub"), path.join(app, ".env"));
    fs.mkdirSync(path.join(world.home, "a", "b"), { recursive: true });
    fs.symlinkSync(path.join(world.home, "a", "b"), path.join(app, "hop"));
    fs.symlinkSync(health, path.join(world.tmp, "alias"));
    const inputs = files("gone/../.env", "hop/../.env", `${world.tmp}/gone/../alias/a.md`);
    expect(await sealedAmong(inputs)).toEqual(inputs);
  });

  it("follows a link that starts outside the home folder", async () => {
    fs.symlinkSync(health, path.join(world.tmp, "alias"));
    const inputs = files(`${world.tmp}/alias/a.md`, `${world.tmp}/alias/.env`);
    expect(await sealedAmong(inputs)).toEqual(inputs);
  });

  it("seals a path through a folder that may not be read, but not one that no longer exists", async () => {
    const locked = path.join(world.home, "locked");
    fs.mkdirSync(path.join(locked, "in"), { recursive: true });
    fs.writeFileSync(path.join(app, "notes.txt"), "");
    fs.chmodSync(locked, 0o000);
    try {
      const inputs = files("~/locked/in/a.md", "~/locked/in/.env", "notes.txt/a.md", "gone/away/a.md", "gone/../.env");
      expect(await sealedAmong(inputs)).toEqual(inputs.slice(0, 2));
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  it("checks a relative path even when the session records no folder", async () => {
    const inputs: ToolInput[] = [
      { Path: "05 Health/a.md" },
      { AbsolutePath: "../../../../../../../../../05 Health/.env" },
      { workdir: "05 Health" },
    ];
    expect(await sealedAmong(inputs, { add: inAntigravity })).toEqual(inputs);
  });

  it("checks files outside the home folder: only an absolute 'path' may be a web route", async () => {
    const inputs = [...files("/srv/health/.env", "/srv/05 Health/a.md"), { TargetFile: "/srv/tax/a.md" }];
    expect(await sealedAmong([...inputs, { path: "/srv/health/a.md" }])).toEqual(inputs);
  });

  it("applies the owner's patterns outside the home folder, to 'path' too", async () => {
    const inputs = [{ path: "/srv/clients/a.md" }, { path: "/x/../srv/clients/.env" }, ...files("/srv/clients/a.md")];
    expect(await sealedAmong(inputs, { patterns: ["^/srv/clients/"] })).toEqual(inputs);
  });

  it("does not seal ordinary files or web routes", async () => {
    const inputs = [...files(`${app}/../other/a.ts`, "../other/./b.ts", `${app}/src//c.ts`), { path: "/api/health" }, { path: "/v1/../api/health" }];
    expect(await sealedAmong(inputs)).toEqual([]);
  });

  it("does not seal an ordinary relative path when the session records no folder", async () => {
    const inputs: ToolInput[] = [{ Path: "src/a.ts" }, { Path: ".env" }, { Path: "../lib/.env.local" }];
    expect(await sealedAmong(inputs, { add: inAntigravity })).toEqual([]);
  });
});
