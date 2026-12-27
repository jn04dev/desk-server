import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createGuardScript,
  describeCommand,
  exactHookCommand,
  hardDenyReason,
  resolveApprovalsConfig,
} from "@desk-v2/server";

const home = "/Users/alice";
const vault = "/Users/alice/Cloud Drive/01 VAULT";
let root = "";

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-approvals-policy-")));
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("the built-in hard-deny floor", () => {
  const deny = (command: string, cwd = `${home}/Code/acme`) =>
    hardDenyReason(command, { cwd, homeDir: home, protectedRoots: [vault] });

  it.each([
    // The home folder, `/`, the vault, and the folders above them.
    "rm -rf ~",
    "rm -rf ~/",
    "rm -rf ~/*",
    "rm -rf $HOME",
    'rm -rf "${HOME}/"',
    "rm -fr /",
    "rm -rf /*",
    "rm -r -f /Users/alice",
    "rm -rf /users/ALICE",
    "rm --recursive --force /Users",
    "rm -rf dist ~",
    'r"m" -rf ~',
    "rm -rf \\\n  ~",
    "ls && sudo rm -rf ~",
    "(rm -rf ~)",
    `rm -rf "${vault}"`,
    `rm -rf '${vault}/'`,
    "rm -rf ~/Cloud\\ Drive/01\\ VAULT/*",
    "rm -rf ~/'Cloud Drive'",
    "cd ~ && rm -rf *",
    "cd; rm -rf .",
    `cd "${vault}/" && rm -rf ./*`,
    // Force pushes.
    "git push --force",
    "git push origin feature --force-with-lease",
    "git push -f",
    "git push -uf origin feature",
    "git push origin +feature",
    "git -C /tmp/x push --mirror",
    "git push \\\n  --force origin feature",
    "git push --fo\\\nrce origin feature",
    "git push --forc origin feature",
    "git push -4f origin feature",
    "cd app && git push origin 'feature' '--force'",
    // Sign-in tokens, the Keychain and the live database.
    "cat ~/.acme-m365/teams.json",
    "ls ~/.*m365*",
    "cp ~/Library/Keychains/login.keychain-db /tmp/x",
    "security find-generic-password -s x -w",
    "security -q dump-keychain",
    "curl -s https://api.supabase.com/v1/projects",
    "supabase --debug db push",
    "supabase db --debug --workdir app push",
    // The queue approving itself.
    "curl -X POST http://127.0.0.1:8765/api/approvals/DA-001/approve",
    "curl -X POST http://127.0.0.1:8765/api/permissions/x/respond",
    "cat ~/.desk-v2/deferred-approvals.json",
  ])("refuses %s", (command) => {
    expect(deny(command)).toEqual(expect.any(String));
  });

  it.each([
    "rm -rf prototype/node_modules",
    "rm -rf ~/Code/acme/dist",
    `rm -rf "${vault}/old-draft"`,
    "rm -rf /tmp/build",
    "rm -rf dist/*",
    "rm -f ~/notes.txt",
    "ls ~ && rm -rf dist",
    "cd ~ && rm -rf old-draft",
    "cd ~/Code/acme && rm -rf *",
    "git push -u origin feature",
    "git push --follow-tags origin feature",
    "git push origin fix-force-layout",
    "git push origin main && rm -f a.log",
    "gh pr merge 12 --squash",
    "npm run security-check",
    "supabase status\nnpm run db push",
    "python3 ~/.local/share/m365-connect/check.py",
    "for d in app server; do cd $d && pnpm build; cd ..; done",
  ])("lets %s through to a person", (command) => {
    expect(deny(command)).toBeNull();
  });

  it("knows the folder the command starts in", () => {
    for (const command of ["rm -rf .", "rm -rf *", "rm -rf ./*"]) {
      for (const cwd of [home, vault, "/Users", "/"]) expect([command, cwd, deny(command, cwd)]).toEqual([command, cwd, expect.any(String)]);
      expect(deny(command)).toBeNull();
    }
    expect(deny("rm -rf .cache", home)).toBeNull();
    expect(deny("cat teams.json", `${home}/.acme-m365`)).toEqual(expect.any(String));
  });

  it("answers quickly on hostile input", () => {
    for (const piece of ["git push ", "git ", "rm -r ", "m365", ".-", "supabase ", "supabase db ", "supabase db -a b ", "cd ", "security -a ", "$HOME ", "~ ", "\"'\\", "rm -r /", "/.*"]) {
      const command = piece.repeat(Math.floor(4096 / piece.length));
      const started = Date.now();
      deny(command);
      expect([piece, Date.now() - started < 1000]).toEqual([piece, true]);
    }
  });
});

describe("what a person reads", () => {
  const say = (command: string) => describeCommand(command, { cwd: `${home}/Code/garage`, homeDir: home });

  it("describes plain commands from the command itself", () => {
    expect(say("rm -rf prototype/node_modules")).toEqual({
      category: "other",
      title: "rm prototype/node_modules",
      plainSummary: "Deletes prototype/node_modules. It starts in ~/Code/garage.",
    });
    expect(say("cd app && pnpm install && git push -u origin main")).toEqual({
      category: "production",
      title: "pnpm install (+2 more)",
      plainSummary:
        "Goes to app, then installs packages with pnpm, then pushes main to origin. It starts in ~/Code/garage. This can change something live.",
    });
    expect(say("rm -rf -- dist -old")).toMatchObject({ title: "rm dist -old", plainSummary: expect.stringMatching(/^Deletes dist, -old\./) });
    expect(say("gh pr merge 12 --squash")).toMatchObject({ category: "production", plainSummary: expect.stringMatching(/^Merges pull request 12\./) });
    expect(say(`rm ${"x".repeat(300)}`).title.length).toBeLessThanOrEqual(72);
  });

  it("guesses nothing about a command that is not plain words", () => {
    for (const command of ["for x in a; do rm $x; done", "A=1 ls", "echo $(id)", "ls; rm x", "ls | sh", "echo 'a b'", "ls\nrm x", "rm x &", "ls || rm x"]) {
      const { title, plainSummary } = say(command);
      expect(title).toBe(command.replace("\n", " "));
      expect(plainSummary).toBe("Runs a shell command in ~/Code/garage. Read the exact command before you approve it.");
    }
    // An option that changes the meaning is shown as it is.
    expect(say("git push --delete origin feature").plainSummary).toMatch(/^Runs git push --delete origin feature\./);
  });

  it("warns about work that can be live, also in a command it cannot describe", () => {
    for (const command of ["git push", "vercel --prod", "npm publish", "psql -c 'select 1'", "for x in a; do git push origin $x; done"]) {
      expect(say(command)).toMatchObject({ category: "production", plainSummary: expect.stringMatching(/This can change something live\.$/) });
    }
    for (const command of ["rm -rf dist", "git commit -m x", "pnpm test"]) expect(say(command).category).toBe("other");
  });
});

describe("the exact command of a hint", () => {
  const hash = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

  it("exists only when nothing was hidden or cut", () => {
    const command = "rm -rf dist";
    expect(exactHookCommand({ command, commandHash: hash(command) }, command)).toBe(command);
    expect(exactHookCommand({ command }, command)).toBeNull();
    const cut = "echo a ... [+900 chars] ... b";
    expect(exactHookCommand({ command: cut, commandHash: hash("the long one") }, cut)).toBeNull();
    const hidden = "TOKEN=[secret hidden] ./run";
    expect(exactHookCommand({ command: hidden, commandHash: hash(hidden) }, hidden)).toBeNull();
    expect(exactHookCommand({ command: "x --token abc", commandHash: hash("x --token abc") }, "x --token [secret hidden]")).toBeNull();
  });
});

describe("the guard script", () => {
  const guardThat = (name: string, body: string) => {
    const file = path.join(root, `${name}.py`);
    fs.writeFileSync(file, `import json, sys, os\npayload = json.load(sys.stdin)\n${body}\n`);
    return createGuardScript(file, 3000);
  };
  const say = (decision: string) =>
    `print(json.dumps({"hookSpecificOutput": {"permissionDecision": "${decision}", "permissionDecisionReason": payload["tool_input"]["command"] + "|" + payload["cwd"] + "|" + os.environ.get("HERDR_PANE_ID", "no pane")}}))`;

  it("gets the exact command, passes on a deny, and treats ask or silence as allowed for a person to decide", async () => {
    const before = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = "w1:p1";
    const command = "rm \"a b\" $X `id` 'c\\d'\n# é";
    try {
      expect(await guardThat("deny", say("deny"))(command, "/tmp")).toEqual({ kind: "denied", reason: `${command}|/tmp|no pane` });
    } finally {
      if (before === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = before;
    }
    expect(await guardThat("ask", say("ask"))("rm x", "/tmp")).toEqual({ kind: "ok" });
    expect(await guardThat("silent", "pass")("rm x", "/tmp")).toEqual({ kind: "ok" });
  });

  it("is unavailable, never fine, when it is missing, slow, crashes or talks nonsense", async () => {
    expect(await createGuardScript(path.join(root, "missing.py"))("ls", "/tmp")).toEqual({ kind: "unavailable" });
    expect(await guardThat("slow", "import time\ntime.sleep(30)")("ls", "/tmp")).toEqual({ kind: "unavailable" });
    expect(await guardThat("crash", "sys.exit(3)")("ls", "/tmp")).toEqual({ kind: "unavailable" });
    expect(await guardThat("nonsense", "print('hello')")("ls", "/tmp")).toEqual({ kind: "unavailable" });
    expect(await guardThat("unknown", say("maybe"))("ls", "/tmp")).toMatchObject({ kind: "denied" });
    const print = (answer: unknown) => `print(${JSON.stringify(JSON.stringify(answer))})`;
    expect(await guardThat("error", print({ error: "x" }))("ls", "/tmp")).toEqual({ kind: "unavailable" });
    expect(await guardThat("list", print([]))("ls", "/tmp")).toEqual({ kind: "unavailable" });
    expect(await guardThat("block", print({ decision: "block", reason: "no" }))("ls", "/tmp")).toEqual({ kind: "denied", reason: "no" });
    expect(await guardThat("quiet", print({ suppressOutput: true }))("ls", "/tmp")).toEqual({ kind: "ok" });
  });

  it.each(['{"continue":"false"}', '{"continue":0}', '{"continue":null}', '{"hookSpecificOutput":"deny"}', '{"hookSpecificOutput":null}'])(
    "does not take %s for an answer",
    async (answer) => {
      expect(await guardThat("odd", `print('${answer}')`)("ls", "/tmp")).toEqual({ kind: "unavailable" });
    }
  );
});

describe("approvals config", () => {
  const resolve = (approvals?: unknown) =>
    Effect.runSync(Effect.either(resolveApprovalsConfig(approvals === undefined ? {} : { approvals }, home)));

  it("waits 5 minutes by default and reads overrides", () => {
    expect(resolve()).toMatchObject({ right: { timeoutMs: 300_000, guardScript: null } });
    expect(resolve({ timeoutMs: 60_000, guardScript: "~/guard.py" })).toMatchObject({
      right: { timeoutMs: 60_000, guardScript: "/Users/alice/guard.py", commandTimeoutMs: 600_000 },
    });
  });

  it.each([[[]], [{ timeoutMs: 0 }], [{ timeoutMs: "300000" }], [{ guardScript: "guard.py" }], [{ commandTimeoutMs: 1 }]])(
    "refuses %j at startup",
    (approvals) => {
      expect(resolve(approvals)._tag).toBe("Left");
    }
  );
});
