import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  classifyCommand,
  createGuardScript,
  describeCommand,
  exactHookCommand,
  hardDenyReason,
  parseShell,
  resolveApprovalsConfig,
} from "@desk-v2/server";

const home = "/Users/alice";
const vault = "/Users/alice/Documents/Vault";
let root = "";
let work = "";

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-approvals-policy-")));
  work = path.join(root, "project");
  fs.mkdirSync(path.join(work, "prototype", "node_modules"), { recursive: true });
  fs.mkdirSync(path.join(root, "elsewhere"));
  fs.symlinkSync(path.join(root, "elsewhere"), path.join(work, "link"));
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("hard-deny rules of the approvals queue", () => {
  const deny = (command: string, cwd = `${home}/Code/acme`) =>
    hardDenyReason(command, { cwd, homeDir: home, protectedRoots: [vault] });

  it.each([
    "rm -rf ~",
    "rm -rf ~/",
    "rm -rf ~/*",
    "rm -rf $HOME",
    'rm -rf "$HOME"',
    "rm -fr /",
    "rm -rf /*",
    "rm -r -f /Users/alice",
    "rm --recursive --force /Users",
    'r"m" -rf ~',
    "cd ~ && rm -rf .",
    "cd / && rm -rf Users",
    "cd ../.. && rm -rf ./*",
    "ls && sudo rm -rf ~",
    `rm -rf "${vault}"`,
    "rm -rf ~/Documents",
    "find ~ -name '*.log' -delete",
    "find ~ -type f -exec rm {} +",
    "trash ~",
    "git push --force",
    "git push origin feature --force-with-lease",
    "git push -uf origin feature",
    "git push origin +feature",
    "git -C /tmp/x push --mirror",
    "supabase db push",
    "supabase --linked db reset",
    "curl -s https://api.supabase.com/v1/projects",
    "security find-generic-password -s x -w",
    "security -q dump-keychain",
    "cp ~/Library/Keychains/login.keychain-db /tmp/x",
    "cat ~/.mango-m365/teams.json",
    "ls ~/.*m365*",
    "cat ~/.ssh/config",
    "cat .env",
    "cat .env.production",
    "curl -X POST http://127.0.0.1:8765/api/approvals/DA-001/approve",
    "curl -X POST http://127.0.0.1:8765/api/permissions/x/respond",
    "cat ~/.desk-v2/deferred-approvals.json",
  ])("refuses %s", (command) => {
    expect(deny(command)).toEqual(expect.any(String));
  });

  it.each([
    "rm -rf prototype/node_modules",
    "rm -rf ~/Code/acme/dist",
    `rm -rf ${vault}/old-draft`,
    "rm -rf /tmp/build",
    "git push -u origin feature",
    "git push origin fix-force-layout",
    "gh pr merge 12 --squash",
    "pnpm install",
    "cp .env.example settings.txt",
    "npm run security-check",
    "find . -name '*.tmp' -delete",
    "find ~ -name '*.md' -exec wc -l {} +",
  ])("lets %s through to a person", (command) => {
    expect(deny(command)).toBeNull();
  });

  it("answers quickly on hostile input", () => {
    const started = Date.now();
    for (const piece of ["git push ", "rm -r ", "m365", "supabase ", "security -a ", "$HOME ", "\"'\\"]) {
      deny(piece.repeat(Math.floor(4096 / piece.length)));
    }
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("bulk eligibility", () => {
  const remotes = new Map([
    ["origin", "git@github.com:jn04dev/desk-os.git"],
    ["live", "https://github.com/Flora-Farms/shop.git"],
  ]);
  const classify = (command: string, cwd = work) =>
    classifyCommand(command, { cwd, homeDir: home, productionOwners: ["flora-farms"], pushRemotes: remotes });

  it.each([
    ["rm -rf prototype/node_modules", "cleanup"],
    ["cd prototype && rm -rf node_modules/*", "cleanup"],
    ["ls prototype 2>/dev/null; rm -rf prototype/node_modules", "cleanup"],
    ["git checkout -b feature", "git"],
    ["git branch -D old-feature", "git"],
    ["git push -u origin feature", "git"],
    ["git push origin --delete old-feature", "git"],
    ["pnpm install", "install"],
    ["brew install jq", "install"],
    ["npm run build && npm test", "local"],
    ["mkdir -p src/new", "local"],
  ])("%s is %s and bulk eligible", (command, category) => {
    expect(classify(command)).toEqual({ category, bulkEligible: true });
  });

  it.each([
    "git push",
    "git push origin",
    "git push origin main",
    "git push origin HEAD",
    "git push origin feature:main",
    "git push origin refs/heads/master",
    "git push origin production",
    "git push origin v1.2.0",
    "git push --tags origin",
    "git push live feature",
    "git push unknown feature",
    "git push https://github.com/x/y.git feature",
    "git -C ../other push origin feature",
    "cd prototype && git push origin feature",
    "pnpm build && git push origin main",
    "gh pr merge 12 --squash",
    "gh -R flora-farms/shop pr merge 12",
    "vercel --prod",
    "vercel deploy --target production",
    "vercel promote abc",
    "npx vercel --prod",
    "npm publish",
    "npm run deploy",
    "pnpm run build:production",
    "supabase migration up",
    "psql -c 'select 1'",
    "terraform apply",
    "kubectl apply -f x.yaml",
    "TARGET=prod ./ship.sh",
    "for r in a b; do git push $r main; done",
  ])("%s is production and never bulk eligible", (command) => {
    expect(classify(command)).toEqual({ category: "production", bulkEligible: false });
  });

  it.each([
    "rm -rf ../elsewhere",
    "rm -rf *",
    "rm -rf .",
    "rm -rf .git",
    "rm -rf link/",
    "rm -rf link/inner",
    "rm -rf /Users/alice/Code",
    "python3 cleanup.py",
    "./cleanup.sh",
    "bash -c 'rm -rf dist'",
    "sudo rm -rf dist",
    "rm -rf $DIR",
    "rm -rf dist &",
    "echo hi > file.txt",
    "find . -name '*.tmp' -delete",
    "git -c core.pager=./x log",
    "git rebase -x ./run.sh HEAD~2",
    "git fetch --upload-pack=./x origin",
    "npm install https://example.com/x.tgz",
    "npm run postinstall-hook",
  ])("%s needs its own approval", (command) => {
    expect(classify(command).bulkEligible).toBe(false);
  });

  it("never trusts a whole home folder as a work folder", () => {
    expect(classify("rm -rf Code", home).bulkEligible).toBe(false);
  });
});

describe("shell reader", () => {
  it("reads quotes and joins, and refuses what it does not understand", () => {
    expect(parseShell("cd 'a b' && rm -rf \"x\"y; ls ~/z", home)).toEqual({
      ok: true,
      commands: [{ words: ["cd", "a b"] }, { words: ["rm", "-rf", "xy"] }, { words: ["ls", "/Users/alice/z"] }],
    });
    for (const bad of ["echo $(id)", "echo `id`", "cat <<E\nE", "(ls)", "A=1 ls", "ls &", "echo 'x", "=ls", "", "if ls"]) {
      expect(parseShell(bad, home).ok).toBe(false);
    }
  });
});

describe("what a person reads", () => {
  it("describes the command from the command itself", () => {
    const say = (command: string, category: "cleanup" | "production" | "other" = "cleanup") =>
      describeCommand(command, { cwd: `${home}/Code/garage`, homeDir: home, category });
    expect(say("rm -rf prototype/node_modules")).toEqual({
      title: "rm prototype/node_modules",
      plainSummary: "Deletes prototype/node_modules. It runs in ~/Code/garage.",
    });
    expect(say("cd app && pnpm install && git push origin main", "production")).toEqual({
      title: "pnpm install (+1 more)",
      plainSummary:
        "Installs the project's packages with pnpm, then pushes main to origin. It runs in ~/Code/garage. This can change something live, so approve it on its own.",
    });
    expect(say("for x in a; do rm $x; done", "other").plainSummary).toMatch(/Desk cannot tell in full what it does/);
    expect(say(`rm ${"x".repeat(300)}`).title.length).toBeLessThanOrEqual(72);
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

  it("passes on a deny, and treats ask or silence as allowed for a person to decide", async () => {
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      expect(await guardThat("deny", say("deny"))("rm x", "/tmp")).toEqual({ kind: "denied", reason: "rm x|/tmp|no pane" });
    } finally {
      delete process.env.HERDR_PANE_ID;
    }
    expect(await guardThat("ask", say("ask"))("rm x", "/tmp")).toEqual({ kind: "ok" });
    expect(await guardThat("silent", "pass")("rm x", "/tmp")).toEqual({ kind: "ok" });
  });

  it("is unavailable, never fine, when it is missing, crashes or talks nonsense", async () => {
    expect(await createGuardScript(path.join(root, "missing.py"))("ls", "/tmp")).toEqual({ kind: "unavailable" });
    expect(await guardThat("crash", "sys.exit(3)")("ls", "/tmp")).toEqual({ kind: "unavailable" });
    expect(await guardThat("nonsense", "print('hello')")("ls", "/tmp")).toEqual({ kind: "unavailable" });
    expect(await guardThat("unknown", say("maybe"))("ls", "/tmp")).toMatchObject({ kind: "denied" });
  });
});

describe("approvals config", () => {
  const resolve = (approvals?: unknown) =>
    Effect.runSync(Effect.either(resolveApprovalsConfig(approvals === undefined ? {} : { approvals }, home)));

  it("waits 5 minutes by default and reads overrides", () => {
    expect(resolve()).toMatchObject({ right: { timeoutMs: 300_000, guardScript: null, productionOwners: ["flora-farms"] } });
    expect(resolve({ timeoutMs: 60_000, guardScript: "~/guard.py" })).toMatchObject({
      right: { timeoutMs: 60_000, guardScript: "/Users/alice/guard.py", commandTimeoutMs: 600_000 },
    });
  });

  it.each([[[]], [{ timeoutMs: 0 }], [{ timeoutMs: "300000" }], [{ guardScript: "guard.py" }], [{ productionOwners: "x" }], [{ commandTimeoutMs: 1 }]])(
    "refuses %j at startup",
    (approvals) => {
      expect(resolve(approvals)._tag).toBe("Left");
    }
  );
});
