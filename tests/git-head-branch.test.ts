import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createGitBranchCache } from "../packages/server/src/adapters/spaceStateTracker.js";

const realPath = process.env.PATH;
let root = "";
let emptyBin = "";

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=x", "-c", "user.email=x@example.test", "-c", "protocol.file.allow=always", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
  ).trim();
}

function makeRepo(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "first");
  return dir;
}

async function lookup(cwd: string, opts: { readonly gitInstalled: boolean }): Promise<string | null> {
  process.env.PATH = opts.gitInstalled ? realPath : emptyBin;
  const cache = createGitBranchCache();
  expect(cache.get(cwd)).toBeNull(); // never blocks the caller on a cold miss
  await cache.flushPending();
  process.env.PATH = realPath;
  return cache.get(cwd);
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-git-head-")));
  emptyBin = path.join(root, "empty-bin");
  fs.mkdirSync(emptyBin);
});

afterEach(() => {
  process.env.PATH = realPath;
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("git branch lookup without spawning git", () => {
  it("answers ordinary layouts from HEAD alone, with the value git prints", async () => {
    const plain = makeRepo("plain");
    const nested = path.join(plain, "packages", "app");
    fs.mkdirSync(nested, { recursive: true });

    const slashed = makeRepo("slashed");
    git(slashed, "checkout", "-q", "-b", "feat/wave-1/fix_2.0");

    const detached = makeRepo("detached");
    git(detached, "checkout", "-q", "--detach");

    const worktree = path.join(root, "linked-worktree");
    git(plain, "worktree", "add", "-q", "-b", "side/branch", worktree);

    const outer = makeRepo("outer");
    git(outer, "submodule", "add", "-q", plain, "vendor/dep");
    const submodule = path.join(outer, "vendor", "dep");
    git(submodule, "checkout", "-q", "-b", "sub/topic");

    // Lexically inside `slashed`, physically inside `plain`: git follows the physical path.
    const symlinked = path.join(slashed, "shortcut");
    fs.symlinkSync(nested, symlinked);

    const expected: Array<[string, string]> = [
      [plain, "main"],
      [nested, "main"],
      [slashed, "feat/wave-1/fix_2.0"],
      [detached, "HEAD"],
      [worktree, "side/branch"],
      [submodule, "sub/topic"],
      [outer, "main"],
      [symlinked, "main"],
    ];
    for (const [cwd, branch] of expected) {
      expect(git(cwd, "rev-parse", "--abbrev-ref", "HEAD"), cwd).toBe(branch);
      expect(await lookup(cwd, { gitInstalled: false }), cwd).toBe(branch);
    }
  });

  it("asks git when the layout is not one it recognises", async () => {
    const bare = path.join(makeRepo("bare-host"), "store.git");
    git(root, "clone", "-q", "--bare", path.join(root, "bare-host"), bare);
    git(bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
    git(bare, "update-ref", "refs/heads/trunk", "refs/heads/main");

    const symlinkHead = makeRepo("symlink-head");
    fs.rmSync(path.join(symlinkHead, ".git", "HEAD"));
    fs.symlinkSync("refs/heads/main", path.join(symlinkHead, ".git", "HEAD"));

    const emptyDotGit = path.join(makeRepo("empty-dot-git"), "child");
    fs.mkdirSync(path.join(emptyDotGit, ".git"), { recursive: true });

    const insideGitDir = path.join(makeRepo("inside"), ".git", "refs");

    for (const [cwd, branch] of [
      [bare, "trunk"],
      [symlinkHead, "main"],
      [emptyDotGit, "main"],
      [insideGitDir, "main"],
    ] as const) {
      expect(await lookup(cwd, { gitInstalled: true }), cwd).toBe(branch);
      // Without git there is no guess: a wrong branch would be worse than none.
      expect(await lookup(cwd, { gitInstalled: false }), cwd).toBeNull();
    }
  });

  it("does not trust a placeholder, oversized or non-regular HEAD", async () => {
    const reftable = makeRepo("reftable");
    fs.writeFileSync(path.join(reftable, ".git", "HEAD"), "ref: refs/heads/.invalid\n");
    const oversized = makeRepo("oversized");
    fs.writeFileSync(path.join(oversized, ".git", "HEAD"), `ref: refs/heads/${"a".repeat(8_192)}\n`);
    const fifo = makeRepo("fifo");
    fs.rmSync(path.join(fifo, ".git", "HEAD"));
    execFileSync("mkfifo", [path.join(fifo, ".git", "HEAD")]);

    for (const cwd of [reftable, oversized, fifo]) {
      expect(await lookup(cwd, { gitInstalled: false }), cwd).toBeNull();
    }
  });

  it("returns nothing outside a repository, for a missing directory and for a sealed path", async () => {
    const outside = path.join(root, "not-a-repo");
    fs.mkdirSync(outside);
    expect(await lookup(outside, { gitInstalled: true })).toBeNull();
    expect(await lookup(path.join(root, "gone"), { gitInstalled: true })).toBeNull();

    const sealed = makeRepo(path.join("Health", "notes"));
    expect(await lookup(sealed, { gitInstalled: true })).toBeNull();
  });
});
