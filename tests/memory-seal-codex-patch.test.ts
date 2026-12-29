import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeMemoryWorld } from "./helpers/memoryWorld.js";

/** Which Codex patches seal a session that runs in an ordinary folder, `~/Code/cx`. */

let world: ReturnType<typeof makeMemoryWorld>;
let health: string;
beforeEach(() => {
  world = makeMemoryWorld();
  health = path.join(world.home, "05 Health");
  for (const dir of [path.join(world.home, "Code", "cx"), health]) fs.mkdirSync(dir, { recursive: true });
});
afterEach(async () => {
  await world.cleanup();
});

type Payload = Record<string, unknown>;
const lines = (...rows: string[]) => rows.join("\n");
const patch = (...rows: string[]) => lines("*** Begin Patch", ...rows, "*** End Patch");
const update = (file: string, ...rows: string[]) => patch(`*** Update File: ${file}`, "@@", "-old", "+new", ...rows);

/** The ways Codex records a tool call that carries a patch. */
const direct = (input: string): Payload => ({ type: "custom_tool_call", name: "apply_patch", input });
const script = (input: string): Payload => ({ type: "custom_tool_call", name: "exec", input });
const shell = (cmd: string, more: Payload = {}): Payload => ({
  type: "function_call",
  name: "exec_command",
  arguments: JSON.stringify({ cmd, ...more }),
});
const heredoc = (body: string) => `apply_patch <<'PATCH'\n${body}\nPATCH`;

/** Runs one session per line and returns the positions of those neither indexed nor archived. */
async function sealedLines(rows: ReadonlyArray<string>, patterns: string[] = []): Promise<number[]> {
  const service = world.service({ privacy: { privatePathPatterns: patterns } });
  service.updateSettings({ enabled: true, coldRoot: world.coldRoot });
  rows.forEach((row, i) => {
    const session = world.codex([{ user: `please build narwhal${i}x`, reply: `We shipped narwhal${i}x.` }], 40);
    world.write(session.path, `${session.body}${row}\n`, 40);
  });
  await service.runNow();
  const sealed = rows.map((_, i) => i).filter((i) => service.search(`narwhal${i}x`).hits.length === 0);
  const stats = await service.getStats();
  expect(stats.lastError).toBeNull();
  expect(stats.sealedSkipped).toBe(sealed.length);
  expect(world.archives(world.coldRoot)).toHaveLength(rows.length - sealed.length);
  return sealed;
}
const record = (payload: Payload) => JSON.stringify({ type: "response_item", payload });
const sealedAmong = (payloads: ReadonlyArray<Payload>, patterns?: string[]) => sealedLines(payloads.map(record), patterns);
const all = (rows: ReadonlyArray<unknown>) => rows.map((_, i) => i);

describe("tiered memory: a Codex patch that touches a sealed folder", () => {
  it("seals on each kind of header", async () => {
    const calls = [
      direct(update(`${health}/a.md`)),
      direct(patch("*** Add File: ~/05 Health/new.md", "+text")),
      direct(patch("*** Delete File: ../../05 Health/old.md")),
      direct(patch("*** Update File: src/a.ts", "*** Move to: ../../05 Health/a.ts", "@@", "-old", "+new")),
      direct(patch(`*** Update File: ${health}/a.md`, "*** Move to: src/a.md", "@@", "-old", "+new")),
    ];
    expect(await sealedAmong(calls)).toEqual(all(calls));
  });

  it("checks every file of a patch, not only the first", async () => {
    const calls = [
      direct(update("src/a.ts", " kept", `*** Update File: ${health}/a.md`, "@@", "-x", "+y")),
      direct(patch("*** Add File: src/a.ts", "+text", `*** Delete File: ${health}/a.md`)),
      direct(patch("*** Delete File: src/a.ts", "*** Add File: ~/05 Health/b.md", "+text")),
    ];
    expect(await sealedAmong(calls)).toEqual(all(calls));
  });

  it("reads headers with spaces, quotes or Windows line ends around them", async () => {
    const calls = [
      direct(patch(`  *** Update File:   ${health}/a.md  `, "@@", "-old", "+new")),
      direct(patch("*** Add File: src/a.ts", "+text", `\t*** Delete File: ${health}/a.md`)),
      direct(patch(`*** Update File: "${health}/a.md"`, "@@", "-old", "+new")),
      direct(patch("*** Delete File: '~/05 Health/a.md'")),
      direct(update("~/05 Health").replaceAll("\n", "\r\n")),
    ];
    expect(await sealedAmong(calls)).toEqual(all(calls));
  });

  it("reads a patch wherever Codex puts it", async () => {
    const body = update("~/05 Health/a.md");
    const calls: Payload[] = [
      shell(heredoc(body)),
      shell(`cd src && ${heredoc(body)}`),
      { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["apply_patch", body] }) },
      { type: "function_call", name: "apply_patch", arguments: JSON.stringify({ input: body }) },
      { type: "function_call", name: "apply_patch", arguments: body },
      shell("printf '%s\\n' '*** Begin Patch' '*** Delete File: ../../05 Health/a.md' '*** End Patch' | apply_patch"),
    ];
    expect(await sealedAmong(calls)).toEqual(all(calls));
  });

  it("reads a patch written inside a script", async () => {
    const body = update("~/05 Health/a.md");
    const second = update("src/a.ts", "*** Delete File: ~/05 Health/a.md");
    const calls = [
      script(`const patch = ${JSON.stringify(body)};\ntext(await tools.apply_patch(patch));`),
      script(`const patch = ${JSON.stringify(second)};\ntext(await tools.apply_patch(patch));`),
      script(`const patch = \`${second}\`;\ntext(await tools.apply_patch(patch));`),
      script("await applyPatch(`*** Delete File: ~/05 Health/a.md`)"),
      script('const p = "*** Begin Patch\\n" +\n  "*** Update File: src/a.ts\\n@@\\n-a\\n+b\\n" +\n  "*** Delete File: ~/05 Health/a.md\\n*** End Patch";'),
      script('const p = ["*** Begin Patch",\n  "*** Update File: src/a.ts",\n  "@@",\n  "-a",\n  "*** Delete File: ~/05 Health/a.md",\n  "*** End Patch"].join("\\n");'),
      // The first string ends with no end marker, on a line of its file's text.
      script(`await applyPatch(\`*** Update File: src/a.ts\n@@\n-a\n+b\`);\n  await applyPatch(${JSON.stringify(body)});`),
      script("await applyPatch(`*** Update File: src/a.ts\n@@\n-a\n+b`); await applyPatch(`*** Delete File: ~/05 Health/a.md`);"),
      script(`await applyPatch(\`\n*** Update File: src/a.ts\n@@\n-a\n+b\`);\n  await applyPatch(${JSON.stringify(body)});`),
      script(`await applyPatch(\`\n*** Update File: src/a.ts\n@@\n-a\n+b\n\`);\n  await applyPatch(${JSON.stringify(body)});`),
      script('const p = "*** Delete File: \\"~/05 Health/a.md\\"";'),
      // Two on one line, the first ending on a line of its file's text.
      script(`await applyPatch(${JSON.stringify("*** Update File: src/a.ts\n@@\n-a\n+b")}); await applyPatch(${JSON.stringify("*** Delete File: ~/05 Health/a.md")});`),
      script(`await sh({ cmd: ${JSON.stringify(heredoc(second).replace(/^/gm, "\t").replaceAll("<<", "<<-"))} });`),
      script(`p = """${second}"""\napply(p)`),
      script(`const p = "Now:\\n*** Delete File: ~/05 Health/a.md";`),
      // A string inside another, and an apostrophe that opens nothing.
      script(`await sh({ cmd: ${JSON.stringify(`node -e ${JSON.stringify(`apply(${JSON.stringify(body)})`)}`)} });`),
      script(`await sh({ cmd: ${JSON.stringify('patch_file "*** Delete File: ~/05 Health/a.md"')} });`),
      shell('node -e "\nconst p = \\"*** Delete File: ~/05 Health/a.md\\";\napply(p);\n"'),
      script(`await sh({ cmd: ${JSON.stringify(`node -e ${JSON.stringify(`\n  apply(${JSON.stringify(body)});\n`)}`)} });`),
      script(`/* don't */ apply("Now:\\n*** Delete File: ~/05 Health/a.md");\nrun();`),
      // The line before the header ends in a backslash of its own.
      script(`const patch = ${JSON.stringify(patch("*** Update File: a.sh", "@@", "+run \\", "*** Delete File: ~/05 Health/a.md"))};`),
      script('const p = "  *** Delete File: ~/05 Health/a.md";'),
      script('const p = "*** Delete File: " + "~/05 Health/a.md";'),
      script('const p = "*** Delete File: " +\n  "~/05 Health/a.md";'),
      script('p = "*** Delete File: " \\\n  "~/05 Health/a.md"'),
      script('p = "*** Begin Patch\\n*** Delete File: " "~/05 Health/a.md"'),
      script("const p = '*** Delete File: ~/O\\'Brien/05 Health/a.md';"),
      script(`const p = \`${"${intro}"}*** Delete File: ~/05 Health/a.md\`;`),
      script('const p = "*** Delete File: ~/05\\u0020Health/a.md";'),
      // A block, so the input starts like JSON but is not.
      script(`{ const patch = ${JSON.stringify(body)}; await tools.apply_patch(patch); }`),
    ];
    expect(await sealedAmong(calls)).toEqual(all(calls));
  });

  it("reads a heredoc indented with tabs", async () => {
    const body = update("src/a.ts", " kept", "*** Delete File: ~/05 Health/a.md");
    const calls = [shell(`apply_patch <<-'PATCH'\n${body.replace(/^/gm, "\t")}\n\tPATCH`)];
    expect(await sealedAmong(calls)).toEqual(all(calls));
  });

  it("finds a file by its exact name when code follows the header's string", async () => {
    fs.symlinkSync(health, path.join(world.home, "Code", "cx", "notes"));
    const calls = [
      script("const p = '*** Begin Patch\\n*** Delete File: notes'; run();"),
      script('const a = "\\"*** Begin Patch\\""; const b = "x\\n*** Delete File: notes"; run();'),
      script('/* don\'t */ apply("Now:\\n*** Delete File: notes");\nrun();'),
      script('const p = "  *** Delete File: notes";'),
      shell("patch_file '*** Delete File: notes'; ls"),
    ];
    expect(await sealedAmong(calls)).toEqual(all(calls));
  });

  it("starts from the folder a command moved to before the patch", async () => {
    const body = heredoc(update("a.md"));
    const calls = [
      shell(`cd ~/'05 Health' && ${body}`),
      shell(`cd ~ && cd 05\\ Health; ${body}`),
      shell(`cd "../../05 Health"\n${body}`),
      shell(`cd ~/'05 Health' || exit 1; ${body}`),
      shell(`(cd -- ~/'05 Health' 2>/dev/null; ${body}\n)`),
      shell(`if true; then cd ~/'05 Health'; fi\n${body}`),
      shell(`cd ~/'05 Health'; (cd /tmp && ls); ${body}`),
      shell(`${body}\ncd ~/'05 Health' && ${body}`),
      shell(`${"cd src; ".repeat(3)}cd a; cd b; cd c; cd d; cd e; cd ~/'05 Health'; ${body}`),
    ];
    expect(await sealedAmong(calls)).toEqual(all(calls));
  });

  it("follows a move between two patches that are only headers", async () => {
    const applied = (file: string) => `patch_file '*** Delete File: ${file}'`;
    const calls = [
      shell(`${applied("src/a.ts")}; cd ~/'05 Health' && ${applied("a.md")}`),
      shell(`${heredoc(update("src/a.ts"))}\ncd ~/'05 Health' && ${applied("a.md")}`),
    ];
    expect(await sealedAmong(calls)).toEqual(all(calls));
  });

  it("seals when it is unclear which folder a relative path starts from", async () => {
    const body = update("a.md");
    const calls = [
      script(`await sh({ cmd: ${JSON.stringify(`cd "../../05 Health" && ${heredoc(body)}`)} });`),
      script(`await sh({ cmd: ${JSON.stringify(`cd ~/05\\ Health && ${heredoc(body)}`)} });`),
      script(`await sh({ cmd: ${JSON.stringify(heredoc(body))}, workdir: "/somewhere" });`),
      shell(`cd "$DIR" && ${heredoc(body)}`),
      shell(`cd -P /somewhere && ${heredoc(body)}`),
      shell(`python3 -c 'import os; os.chdir("/somewhere")'; ${heredoc(body)}`),
      shell(`cd\n${heredoc(body)}`),
      shell(`cd Code '05 Health'\n${heredoc(body)}`),
      shell(`cd ~/'05 Health'; ${heredoc(update("$id.md"))}`),
      // The folder, or another patch, comes after the patch.
      script(`const cmd = \`apply_patch <<'PATCH'\n${body}\`; await sh({ cmd, workdir: "/somewhere" });`),
      script(`const cmd = \`apply_patch <<'PATCH'\n${body}\`; await applyPatch("*** Delete File: ~/05 Health/a.md");`),
      script(`await sh({ cmd: \`${heredoc(body)}\`, workdir: "/somewhere" });`),
      script(`subprocess.run("""${heredoc(body)}""", shell=True, cwd="/somewhere")`),
      shell(`for i in 1 2; do ${heredoc(body)}\ncd ~/'05 Health'; done`),
      // The first patch has no end marker of its own.
      shell(`${heredoc("*** Begin Patch\n*** Delete File: src/a.ts")}\ncd ~/'05 Health' && ${heredoc(body)}`),
    ];
    expect(await sealedAmong(calls)).toEqual(all(calls));
  });

  it("does not need the folder for a path that is not relative", async () => {
    const body = heredoc(update("~/Code/cx/a.md"));
    const calls = [shell(`cd "$DIR" && ${body}`), shell(`${heredoc(update("a.md"))}\ncd src && ls`), script(`await sh({ cmd: ${JSON.stringify(`cd "$DIR" && ${body}`)} });`)];
    expect(await sealedAmong(calls)).toEqual([]);
  });

  it("seals on a script's text that may be a header, even in a line of a patched file", async () => {
    const bodies = [
      update("docs/a.md", " *** Update File: ~/05 Health/a.md"),
      update("a.test.ts", `+const header = '*** Update File: ~/05 Health/a.md';`),
      update("a.test.ts", ' const text = "x\\n*** Update File: ~/05 Health/a.md\\n";'),
    ];
    const calls = bodies.flatMap((body) => [
      script(`const patch = ${JSON.stringify(body)};`),
      script(`const patch = [${body.split("\n").map((row) => JSON.stringify(row)).join(",\n  ")}].join("\\n");`),
      script(`const patch = \`\n${body.replace(/[\\`$]/g, "\\$&")}\`;`),
    ]);
    expect(await sealedAmong(calls)).toEqual(all(calls));
  });

  it("reads very long lines without a long wait", async () => {
    const mention = "see *** Update File: a ";
    const calls = [
      script(mention.repeat(100_000)),
      script("*** Begin Patch\n".repeat(100_000) + mention),
      script('\\"*** Update File: a '.repeat(100_000)),
      script(`${"\n".repeat(1_000_000)}*** Update File: a`),
    ];
    const from = performance.now();
    expect(await sealedAmong(calls)).toEqual([]);
    expect(performance.now() - from).toBeLessThan(5_000);
  });

  it("does not seal on a command's other folders", async () => {
    const calls = [
      shell(`(cd src && ls); ${heredoc(update("a.md"))}`, { workdir: path.join(world.home, "Code") }),
      // The `cd` is a line of the file that is patched.
      shell(`${heredoc(update("run.sh", " *** End Patch", " cd ~/'05 Health' && ls"))}\n${heredoc(update("a.md"))}`),
      shell(`${"cd src; ".repeat(100)}echo the header is *** Update File: a.md`),
    ];
    expect(await sealedAmong(calls)).toEqual([]);
  });

  it("resolves a relative path against the folder the call ran in", async () => {
    const body = heredoc(update("../vip/a.md"));
    const calls = [
      shell(body, { workdir: path.join(world.home, "Code", "clients", "src") }),
      shell(body, { workdir: "../clients/src" }),
      shell(body, { workdir: path.join(world.home, "Code", "plain", "src") }),
      shell(body),
      direct(update("../clients/vip/a.md")),
    ];
    // Anchored, so that only the resolved path can match, and no `workdir` does by itself.
    expect(await sealedAmong(calls, [`^${world.home}/Code/clients/vip/`])).toEqual([0, 1, 4]);
  });

  it("follows links, and applies the .env rule as for any other file", async () => {
    fs.symlinkSync(health, path.join(world.home, "Code", "cx", "notes"));
    const calls = [direct(update("notes/a.md")), direct(update("~/05 Health/.env")), direct(update(".env.local"))];
    expect(await sealedAmong(calls)).toEqual([0, 1]);
  });

  it("reads the files Codex says it changed, for a header whose path was computed", async () => {
    const changed = (changes: Payload) =>
      JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "FileChange", changes } } });
    const edit = (move_path: string | null) => ({ type: "update", unified_diff: "", move_path });
    const rows = [
      record(script("await tools.apply_patch('*** Begin Patch\\n*** Add File: '+dest+'\\n+x\\n*** End Patch')")),
      changed({ [`${world.home}/Code/cx/a.ts`]: edit(null), [`${health}/a.md`]: { type: "add", content: "x" } }),
      changed({ [`${world.home}/Code/cx/a.ts`]: edit(`${health}/a.ts`) }),
      changed({ [`${world.home}/Code/cx/a.ts`]: edit(null) }),
      // Some other tool's field of that name: its keys are not paths.
      record({ type: "function_call", name: "update", arguments: JSON.stringify({ changes: { health: "good" } }) }),
    ];
    expect(await sealedLines(rows)).toEqual([1, 2]);
  });

  it("scans a patch in a line that is damaged, nested too deep or too long to parse", async () => {
    const call = record(direct(update("~/05 Health/a.md")));
    const inScript = record(script(`const patch = ${JSON.stringify(update("~/05 Health/a.md"))};`));
    let deep: unknown = { input: update("~/05 Health/a.md") };
    for (let i = 0; i < 30; i++) deep = { inner: deep };
    const long = patch("*** Add File: src/a.txt", `+${"x".repeat(5 * 1024 * 1024)}`, "*** Delete File: ~/05 Health/a.md");
    const rows = [call.slice(0, -1), inScript.slice(0, -1), JSON.stringify(deep), record(direct(long))];
    const changes = (content: string) => ({ payload: { item: { changes: { [`${health}/a.md`]: { type: "add", content } } } } });
    let deepChanges: unknown = changes("x");
    for (let i = 0; i < 30; i++) deepChanges = { inner: deepChanges };
    rows.push(JSON.stringify(changes("x")).slice(0, -1), JSON.stringify(deepChanges), JSON.stringify(changes("x".repeat(5 * 1024 * 1024))));
    fs.symlinkSync(health, path.join(world.home, "Code", "cx", "notes"));
    rows.push(record(shell(heredoc("\t*** Delete File: ~/05 Health/a.md"))).slice(0, -1));
    rows.push(record(direct("*** Delete File: 'notes'")).slice(0, -1));
    rows.push(record(script("const p = '*** Delete File: notes'; run();")).slice(0, -1));
    expect(await sealedLines(rows)).toEqual(all(rows));
  });
});

describe("tiered memory: Codex text that is not a sealed patch", () => {
  const header = "*** Update File: ~/05 Health/a.md";

  it("leaves patches to ordinary files alone", async () => {
    const calls = [
      direct(update("src/a.ts")),
      direct(patch("*** Update File: src/health.ts", "*** Move to: ../other/taxes.ts", "@@", "-a", "+b")),
      shell(heredoc(update(`${world.home}/Code/cx/a.ts`))),
      script(`const patch = ${JSON.stringify(update("~/Code/cx/a.ts"))};\nawait tools.apply_patch(patch);`),
    ];
    expect(await sealedAmong(calls)).toEqual([]);
  });

  it("does not take a line of a patched file for a header", async () => {
    const quoted = `const text = "x\\n${header}\\n";`;
    const bodies = [
      patch("*** Update File: docs/a.md", "@@", ` ${header}`, `-${header}`, `+${header}`),
      patch("*** Update File: docs/a.md", " first", ` ${header}`, "+new"),
      patch("*** Add File: docs/a.md", `+${header}`, `+  ${header}`, `+"${header}"`),
      patch("*** Update File: a.test.ts", `@@ ${quoted}`, ` ${quoted}`, `-${quoted}`, `+${quoted}`, ` ${header}`),
    ];
    const calls = bodies.flatMap((body) => [
      direct(body),
      direct(body.replaceAll("\n", "\r\n")),
      shell(heredoc(body)),
      shell(`apply_patch <<'PATCH' && echo "ok"\n${body}\nPATCH`),
      shell(heredoc(body).replaceAll("\n", "\r\n")),
    ]);
    // In a script, only a line that is plainly added or removed is known to be the file's own.
    const plain = update("docs/a.md", `-${header}`, `+${header}`, `+  ${header}`);
    calls.push(
      script(`const patch = ${JSON.stringify(plain)};\nawait tools.apply_patch(patch);`),
      script(`const patch = \`${plain}\`;\nawait tools.apply_patch(patch);`),
      script(`const patch = [${plain.split("\n").map((row) => JSON.stringify(row)).join(",\n  ")}].join("\\n");`)
    );
    expect(await sealedAmong(calls)).toEqual([]);
  });

  it("does not take a mention in a message, a tool's output or the middle of a line for a header", async () => {
    const calls: Payload[] = [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: `I would write:\n${header}` }] },
      { type: "custom_tool_call_output", output: [{ type: "input_text", text: `\n${header}` }] },
      // Text for some other tool to write, in arguments that are JSON.
      { type: "function_call", name: "write", arguments: JSON.stringify({ content: update("~/05 Health/a.md") }) },
      { type: "function_call_output", output: update("~/05 Health/a.md") },
      shell(`echo the header is ${header}`),
      direct(update("src/a.ts", ` see ${header}`)),
    ];
    expect(await sealedAmong(calls)).toEqual([]);
  });

  it("survives headers with no usable path", async () => {
    const calls = [
      direct(patch("*** Update File:", "*** Add File:   ", '*** Delete File: ""', "*** Move to: '")),
      direct("*** Update File"),
      direct(update(`src/${"long/".repeat(2_000)}a.ts`)),
      script('const prefix = "*** Update File: "; // ~/05 Health'),
      script('patch.push(`*** Update File: ${file}`, "@@"); print("*** Add File:", file)'),
    ];
    expect(await sealedAmong(calls)).toEqual([]);
  });

  it("seals on a path that no system call accepts, as for any other path that cannot be followed", async () => {
    expect(await sealedAmong([direct(update("src/\0a.ts"))])).toEqual([0]);
  });
});
