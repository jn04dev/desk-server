import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCommandRunner, type CommandRunner } from "@desk-v2/server";
import { anyone, git, makeQueue } from "./support/approvalsKit.js";
import { until, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

describe("queueing a command ahead of time", () => {
  it("stores everything a person needs, in an owner-only file, and runs nothing", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("rm -rf prototype/node_modules");
    expect(item).toMatchObject({
      id: "DA-001",
      status: "pending",
      category: "cleanup",
      bulkEligible: true,
      source: "planned",
      title: "rm prototype/node_modules",
      command: "rm -rf prototype/node_modules",
      cwd: q.repo,
      gitHeadSha: git(q.repo, "rev-parse", "HEAD"),
      gitBranch: "feature",
      spaceId: "w1A",
      spaceLabel: "GARAGE",
      paneId: "w1A:p1",
      local: false,
      replayable: true,
    });
    expect(fs.statSync(q.file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(q.stateDir).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(q.stateDir)).toEqual(["deferred-approvals.json"]);
    expect(q.service.getSummary()).toMatchObject({ openCount: 1, items: [{ id: "DA-001" }] });
    expect(q.service.getSummary().items[0]).not.toHaveProperty("gitPrint");
  });

  it("refuses hard-denied commands before anything is stored", async () => {
    const q = makeQueue(cleanup);
    const defer = (command: string) => q.service.defer({ command, cwd: q.repo }, q.spaces);
    for (const command of ["rm -rf ~", "git push --force", "curl https://api.supabase.com/v1"]) {
      expect(await defer(command)).toMatchObject({ ok: false, status: 403, reason: "hard_denied" });
    }
    q.setGuard(async () => ({ kind: "denied", reason: "not here" }));
    expect(await defer("rm -rf dist")).toMatchObject({ ok: false, status: 403, reason: "hard_denied" });
    q.setGuard(async () => ({ kind: "unavailable" }));
    expect(await defer("rm -rf dist")).toMatchObject({ ok: false, status: 503 });
    expect(fs.existsSync(q.file)).toBe(false);
  });

  it("refuses a command with a secret, a missing folder and an overlong command", async () => {
    const q = makeQueue(cleanup);
    const defer = (command: string, cwd = q.repo) => q.service.defer({ command, cwd }, q.spaces);
    expect(await defer("API_TOKEN=abcdef123456 ./run.sh")).toMatchObject({ ok: false, status: 400 });
    expect(await defer("ls", path.join(q.dir, "nope"))).toMatchObject({ ok: false, status: 400 });
    expect(await defer("ls", "garage")).toMatchObject({ ok: false, status: 400 });
    expect(await defer("x".repeat(5000))).toMatchObject({ ok: false, status: 400 });
    expect(q.store.list()).toHaveLength(0);
  });

  it("returns the waiting item when the same command is queued twice", async () => {
    const q = makeQueue(cleanup);
    const again = await Promise.all([1, 2, 3].map(() => q.service.defer({ command: "rm -rf dist", cwd: q.repo }, q.spaces)));
    expect(new Set(again.map((r) => (r.ok ? r.item?.id : "refused")))).toEqual(new Set(["DA-001"]));
    expect(q.store.list()).toHaveLength(1);
  });

  it("marks a command as private when its Space is unknown or sealed, or when it names a sealed path", async () => {
    const q = makeQueue(cleanup);
    const local = async (command: string, paneId: string | null, spaces = q.spaces) => {
      const res = await q.service.defer({ command, cwd: q.repo, paneId }, spaces);
      return res.ok && res.item?.local;
    };
    expect(await local("rm -rf a", "w1A:p1")).toBe(false);
    expect(await local("rm -rf b", null)).toBe(true);
    expect(await local("rm -rf c", "w9Z:p9")).toBe(true);
    expect(await local("rm -rf d", "w1A:p1", q.spaces.map((s) => ({ ...s, local: true })))).toBe(true);
    expect(await local("rm -rf Health/e", "w1A:p1")).toBe(true);
  });
});

describe("approving one command", () => {
  it("runs the exact command in its folder, keeps the outcome and tells the pane", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("pwd > where.txt; echo done");
    expect(item.bulkEligible).toBe(false);
    const res = await q.service.approve(item.id, false, anyone);
    expect(res).toMatchObject({ ok: true, status: 202, item: { status: "running" } });
    expect(await until(() => q.service.get(item.id)?.status === "succeeded")).toBe(true);
    expect(read(path.join(q.repo, "where.txt")).trim()).toBe(q.repo);
    expect(q.service.get(item.id)).toMatchObject({ exitCode: 0, outputExcerpt: "done", note: null });
    q.service.observe(q.spaces);
    expect(await until(() => q.sent.length === 1)).toBe(true);
    expect(q.sent[0]).toMatchObject({ paneId: "w1A:p1", text: expect.stringMatching(/^Deferred command DA-001 was approved, ran and succeeded: /) });
    expect(q.sent[0]!.text).not.toContain("\n");
  });

  it("reports a failure with its exit code and hides secrets in the output", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("printf 'API_%s=%s%s\\n' TOKEN hunter2 xyz99; exit 7");
    await q.service.approve(item.id, false, anyone);
    expect(await until(() => q.service.get(item.id)?.status === "failed")).toBe(true);
    expect(q.service.get(item.id)).toMatchObject({ exitCode: 7, outputExcerpt: "API_TOKEN=[secret hidden]" });
    expect(read(q.file)).not.toContain("hunter2xyz99");
  });

  it("keeps nothing of one very long line, where a cut secret would not be recognised", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("head -c 40000 /dev/zero | tr '\\0' 'k'");
    await q.service.approve(item.id, false, anyone);
    expect(await until(() => q.service.get(item.id)?.status === "succeeded")).toBe(true);
    expect(q.service.get(item.id)?.outputExcerpt).toBe("[one long line of output, not kept]");
  });

  it("runs once, however many taps arrive at the same time", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("echo x >> count.txt; sleep 0.2");
    const results = await Promise.all(Array.from({ length: 8 }, () => q.service.approve(item.id, false, anyone)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.status === 409)).toHaveLength(7);
    expect(await until(() => q.service.get(item.id)?.status === "succeeded")).toBe(true);
    expect(await q.service.approve(item.id, false, anyone)).toMatchObject({ ok: false, status: 409, reason: "already_finished" });
    expect(await q.service.approve(item.id, true, anyone)).toMatchObject({ ok: false, status: 409 });
    expect(read(path.join(q.repo, "count.txt"))).toBe("x\n");
  });

  it("checks the hard-deny rules and the guard again right before it runs", async () => {
    const q = makeQueue(cleanup);
    const a = await q.queue("touch a.txt; true $USER");
    const b = await q.queue("touch b.txt; true $USER");
    q.setGuard(async () => ({ kind: "unavailable" }));
    expect(await q.service.approve(a.id, false, anyone)).toMatchObject({ ok: false, status: 503, item: { status: "pending" } });
    q.setGuard(async () => ({ kind: "denied", reason: "new rule" }));
    expect(await q.service.approve(a.id, false, anyone)).toMatchObject({ ok: false, status: 403, reason: "hard_denied" });
    expect(await q.service.approve(a.id, true, anyone)).toMatchObject({ ok: false, status: 409, reason: "not_replayable" });
    q.setGuard(async () => ({ kind: "ok" }));
    // Somebody edited the queue file by hand.
    q.store.update(b.id, { command: "rm -rf ~" });
    expect(await q.service.approve(b.id, false, anyone)).toMatchObject({ ok: false, status: 403 });
    expect(fs.readdirSync(q.repo)).toEqual([".git"]);
  });

  it("asks the caller's permission again after the checks", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("touch a.txt");
    let asked = 0;
    const revoked = { mayAct: () => ++asked < 3 };
    const refused = await q.service.approve(item.id, false, revoked);
    expect(refused).toMatchObject({ ok: false, status: 403, locked: true });
    expect(refused).not.toHaveProperty("item");
    expect(q.service.get(item.id)?.status).toBe("pending");
    expect(fs.existsSync(path.join(q.repo, "a.txt"))).toBe(false);
    expect(await q.service.approve(item.id, false, anyone)).toMatchObject({ ok: true });
  });

  it("tells a caller nothing about an item when access was withdrawn during a check", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("touch a.txt");
    let access = true;
    q.setGuard(async () => {
      access = false;
      return { kind: "unavailable" };
    });
    const refused = await q.service.approve(item.id, false, { mayAct: () => access });
    expect(refused).toMatchObject({ ok: false, status: 403, locked: true });
    expect(refused).not.toHaveProperty("item");
  });

  it("stops a command that runs too long, and everything it started", async () => {
    const q = makeQueue(cleanup, { timeoutMs: 300 });
    const item = await q.queue("(sleep 1.5; touch late.txt) & sleep 30");
    await q.service.approve(item.id, false, anyone);
    expect(await until(() => q.service.get(item.id)?.status === "failed", 5000)).toBe(true);
    expect(q.service.get(item.id)?.note).toMatch(/ran too long/);
    await new Promise((r) => setTimeout(r, 1700));
    expect(fs.existsSync(path.join(q.repo, "late.txt"))).toBe(false);
  });

  it("ends what a command left in the background, before the next one starts in that folder", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("(sleep 1.5; touch late.txt) & echo done");
    await q.service.approve(item.id, false, anyone);
    expect(await until(() => q.service.get(item.id)?.status === "succeeded")).toBe(true);
    await new Promise((r) => setTimeout(r, 1700));
    expect(fs.existsSync(path.join(q.repo, "late.txt"))).toBe(false);
  });

  it("does not give a command the server's own environment", async () => {
    const paneBefore = process.env.HERDR_PANE_ID;
    process.env.DESK_TEST_KEY_X = "leak";
    process.env.HERDR_PANE_ID = "w1:p1";
    try {
      const q = makeQueue(cleanup);
      const item = await q.queue('env | grep -E "DESK_TEST_KEY_X|HERDR_PANE_ID" || echo none');
      await q.service.approve(item.id, false, anyone);
      expect(await until(() => q.service.get(item.id)?.status === "succeeded")).toBe(true);
      expect(q.service.get(item.id)?.outputExcerpt).toBe("none");
    } finally {
      delete process.env.DESK_TEST_KEY_X;
      if (paneBefore === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = paneBefore;
    }
  });
});

describe("what git settings and names can hide", () => {
  it("approves no push in bulk when a setting can send the branch somewhere else", async () => {
    for (const setting of [["remote.origin.push", "refs/heads/topic:refs/heads/main"], ["push.default", "upstream"], ["push.followTags", "true"], ["submodule.recurse", "true"], ["remote.origin.mirror", "true"]]) {
      const q = makeQueue(cleanup);
      for (const name of ["topic", "other"]) git(q.repo, "branch", name);
      expect((await q.queue("git push origin topic")).bulkEligible).toBe(true);
      git(q.repo, "config", setting[0]!, setting[1]!);
      expect((await q.queue("git push origin other")).bulkEligible).toBe(false);
    }
  });

  it("approves no push of a tag in bulk", async () => {
    const q = makeQueue(cleanup);
    for (const name of ["topic", "both"]) git(q.repo, "branch", name);
    for (const name of ["beta", "both"]) git(q.repo, "tag", name);
    for (const ref of ["beta", "both", "topic:beta", "gone", "refs/tags/beta", "tags/beta", "topic:refs/tags/beta", "tag beta"]) {
      expect((await q.queue(`git push origin ${ref}`)).bulkEligible).toBe(false);
    }
    expect((await q.queue("git push origin refs/heads/topic")).bulkEligible).toBe(true);
  });

  it("tells a branch named detached from no branch at all", async () => {
    const q = makeQueue(cleanup);
    git(q.repo, "checkout", "-q", "-b", "detached");
    const item = await q.queue("touch ran.txt");
    git(q.repo, "checkout", "-q", "--detach");
    expect(await q.service.approve(item.id, false, anyone)).toMatchObject({ ok: false, status: 409, item: { status: "stale" } });
  });

  it("holds its limit when many requests arrive at once", async () => {
    const q = makeQueue(cleanup);
    const all = await Promise.all(
      Array.from({ length: 104 }, (_, i) => q.service.defer({ command: `touch f${i}`, cwd: q.repo }, q.spaces))
    );
    expect(all.filter((r) => r.ok)).toHaveLength(100);
    expect(all.find((r) => !r.ok)).toMatchObject({ status: 503 });
  }, 30_000);
});

describe("a folder that moved on", () => {
  it("goes stale after a new commit, and runs only after a review of exactly that state", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("touch ran.txt");
    git(q.repo, "commit", "-q", "--allow-empty", "-m", "second");
    // Asking to force an item nobody has seen as stale does not skip the review.
    expect(await q.service.approve(item.id, true, anyone)).toMatchObject({
      ok: false,
      status: 409,
      reason: "stale",
      item: { status: "stale", driftWarning: expect.stringMatching(/^Branch feature moved from /) },
    });
    expect(await q.service.approve(item.id, false, anyone)).toMatchObject({ ok: false, status: 409, reason: "stale" });
    git(q.repo, "commit", "-q", "--allow-empty", "-m", "third");
    const seen = q.service.get(item.id)!.updatedAt;
    expect(await q.service.approve(item.id, true, anyone, seen)).toMatchObject({ ok: false, status: 409, reason: "stale" });
    // Another device that still shows the state before this one, and a caller that names none.
    q.tick(60_000);
    for (const old of [seen, undefined]) {
      expect(await q.service.approve(item.id, true, anyone, old)).toMatchObject({ ok: false, status: 409, reason: "stale" });
    }
    expect(fs.existsSync(path.join(q.repo, "ran.txt"))).toBe(false);
    expect(await q.service.approve(item.id, true, anyone, q.service.get(item.id)!.updatedAt)).toMatchObject({ ok: true, status: 202 });
    expect(await until(() => q.service.get(item.id)?.status === "succeeded")).toBe(true);
  });

  it("goes stale on another branch at the same commit", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("touch ran.txt");
    git(q.repo, "checkout", "-q", "-b", "other");
    expect(await q.service.approve(item.id, false, anyone)).toMatchObject({
      ok: false,
      status: 409,
      item: { status: "stale", driftWarning: "The folder is now on branch other. It was on feature when the command was queued." },
    });
  });

  it("goes stale when the folder is gone or its git state cannot be read", async () => {
    const q = makeQueue(cleanup);
    const gone = path.join(q.dir, "gone");
    fs.mkdirSync(gone);
    const a = await q.queue("ls", gone);
    expect(a).toMatchObject({ gitHeadSha: null, gitBranch: null });
    fs.rmdirSync(gone);
    expect(await q.service.approve(a.id, false, anyone)).toMatchObject({ ok: false, status: 409, item: { status: "stale" } });
    expect(await q.service.approve(a.id, true, anyone)).toMatchObject({ ok: false, status: 409 });

    const b = await q.queue("touch ran.txt");
    fs.writeFileSync(path.join(q.repo, ".git", "HEAD"), "ref: refs/heads/../../broken\n");
    expect(await q.service.approve(b.id, false, anyone)).toMatchObject({ ok: false, status: 409, item: { status: "stale" } });
    // Nobody can have reviewed a state that Desk cannot read, so force does not help.
    expect(await q.service.approve(b.id, true, anyone, q.service.get(b.id)!.updatedAt)).toMatchObject({ ok: false, status: 409, reason: "stale" });
    expect(fs.existsSync(path.join(q.repo, "ran.txt"))).toBe(false);
  });

  it("goes stale when another folder without git took the place of the first", async () => {
    const q = makeQueue(cleanup);
    const plain = path.join(q.dir, "plain");
    fs.mkdirSync(plain);
    const item = await q.queue("touch ran.txt", plain);
    fs.writeFileSync(path.join(plain, "new.txt"), "");
    fs.renameSync(plain, path.join(q.dir, "old"));
    fs.mkdirSync(plain);
    expect(await q.service.approve(item.id, false, anyone)).toMatchObject({ ok: false, status: 409, reason: "stale", error: expect.stringMatching(/^Another folder/) });
    expect(fs.readdirSync(plain)).toEqual([]);
    const reviewed = q.service.get(item.id)!.updatedAt;
    expect(await q.service.approve(item.id, true, anyone, reviewed)).toMatchObject({ ok: true });
    expect(await until(() => q.service.get(item.id)?.status === "succeeded")).toBe(true);
  });

  it("runs nothing when the approval cannot be recorded, and lets a person try again", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("touch ran.txt");
    q.setAudit(() => {
      throw new Error("the disk is full");
    });
    expect(await q.service.approve(item.id, false, anyone)).toMatchObject({ ok: false, status: 500, item: { status: "pending" } });
    expect(fs.existsSync(path.join(q.repo, "ran.txt"))).toBe(false);
    q.setAudit(() => {});
    expect(await q.service.approve(item.id, false, anyone)).toMatchObject({ ok: true });
    expect(await until(() => q.service.get(item.id)?.status === "succeeded")).toBe(true);
  });

  it("warns on the waiting item before anybody taps, without making it stale", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("touch ran.txt");
    git(q.repo, "commit", "-q", "--allow-empty", "-m", "second");
    q.tick(61_000);
    q.service.observe(q.spaces);
    expect(await until(() => q.service.get(item.id)?.driftWarning !== null)).toBe(true);
    expect(q.service.get(item.id)?.status).toBe("pending");
  });
});

describe("bulk approve", () => {
  it("refuses the whole call when one item is production work, and runs nothing", async () => {
    const q = makeQueue(cleanup);
    const safe = await q.queue("touch safe.txt");
    const live = await q.queue("git push origin main");
    expect(live).toMatchObject({ category: "production", bulkEligible: false });
    expect(await q.service.approveBatch([safe.id, live.id], anyone)).toMatchObject({
      ok: false,
      status: 400,
      reason: "not_bulk_eligible",
      rejected: [live.id],
    });
    expect(q.service.get(safe.id)).toMatchObject({ status: "pending", queuedForRun: false });
    expect(fs.existsSync(path.join(q.repo, "safe.txt"))).toBe(false);
  });

  it("does not trust a stored flag: it reads the command again", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("git push origin feature");
    expect(item.bulkEligible).toBe(true);
    git(q.repo, "remote", "set-url", "origin", "git@github.com:flora-farms/shop.git");
    expect(await q.service.approveBatch([item.id], anyone)).toMatchObject({ ok: false, status: 400, rejected: [item.id] });
    expect(q.service.get(item.id)).toMatchObject({ bulkEligible: false, category: "production", status: "pending" });
  });

  it("runs safe items one after the other in one folder, each once", async () => {
    const real = createCommandRunner({ timeoutMs: 10_000 });
    const ran: string[] = [];
    let now = 0;
    let most = 0;
    const run: CommandRunner["run"] = async (command, cwd) => {
      ran.push(command);
      most = Math.max(most, ++now);
      const result = await real.run(command, cwd);
      // Time for another one to start, if nothing held it back.
      await new Promise((r) => setTimeout(r, 50));
      now--;
      return result;
    };
    const q = makeQueue(cleanup, { runner: { run, stopAll: real.stopAll } });
    const ids: string[] = [];
    for (const name of ["a", "b", "c"]) ids.push((await q.queue(`mkdir ${name}`)).id);
    const [first, second] = await Promise.all([
      q.service.approveBatch([...ids, ids[0]!], anyone),
      q.service.approveBatch(ids, anyone),
    ]);
    expect([first.ok, second.ok].sort()).toEqual([false, true]);
    expect(await until(() => ids.every((id) => q.service.get(id)?.status === "succeeded"))).toBe(true);
    expect(fs.readdirSync(q.repo).sort()).toEqual([".git", "a", "b", "c"]);
    expect([ran, most]).toEqual([["mkdir a", "mkdir b", "mkdir c"], 1]);
  });

  it("refuses stale, unknown and running items, and leaves out one that drifts on the way", async () => {
    const q = makeQueue(cleanup);
    const a = await q.queue("mkdir a");
    expect(await q.service.approveBatch([a.id, "DA-999"], anyone)).toMatchObject({ ok: false, status: 404, rejected: ["DA-999"] });
    git(q.repo, "commit", "-q", "--allow-empty", "-m", "second");
    expect(await q.service.approveBatch([a.id], anyone)).toMatchObject({ ok: true, accepted: [a.id] });
    expect(await until(() => q.service.get(a.id)?.status === "stale")).toBe(true);
    expect(await q.service.approveBatch([a.id], anyone)).toMatchObject({ ok: false, status: 409, rejected: [a.id] });
    expect(fs.existsSync(path.join(q.repo, "a"))).toBe(false);
  });
});

describe("dismissing", () => {
  it("closes an item for good and tells the pane that nothing ran", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("touch a.txt");
    expect(q.service.dismiss(item.id)).toMatchObject({ ok: true, item: { status: "dismissed" } });
    expect(q.service.dismiss(item.id)).toMatchObject({ ok: false, status: 409 });
    expect(await q.service.approve(item.id, false, anyone)).toMatchObject({ ok: false, status: 409 });
    expect(q.service.getSummary()).toEqual({ version: 1, openCount: 0, items: [] });
    q.service.observe(q.spaces);
    expect(await until(() => q.sent.length === 1)).toBe(true);
    expect(q.sent[0]!.text).toMatch(/dismissed and will not run/);
  });

  it("refuses a caller who may not see the item, and tells them nothing about it", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("touch a.txt");
    const refused = q.service.dismiss(item.id, { mayAct: () => false });
    expect(refused).toMatchObject({ ok: false, status: 403, locked: true });
    expect(refused).not.toHaveProperty("item");
    expect(q.service.get(item.id)?.status).toBe("pending");
  });

  it("never sends a message to a pane that now belongs to another Space", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("touch a.txt");
    q.service.dismiss(item.id);
    q.service.observe(q.spaces.map((s) => ({ ...s, spaceKey: "other" })));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(q.sent).toEqual([]);
    q.service.observe(q.spaces);
    expect(await until(() => q.sent.length === 1)).toBe(true);
  });

  it("cannot dismiss what is running", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("sleep 0.3");
    await q.service.approve(item.id, false, anyone);
    expect(q.service.dismiss(item.id)).toMatchObject({ ok: false, status: 409, reason: "already_running" });
    expect(await until(() => q.service.get(item.id)?.status === "succeeded")).toBe(true);
  });
});

describe("the queue file", () => {
  it("survives a restart, runs nothing again, and never reuses an id", async () => {
    const q = makeQueue(cleanup);
    const a = await q.queue("touch a.txt");
    const b = await q.queue("touch b.txt");
    const c = await q.queue("touch c.txt");
    q.store.update(a.id, { status: "running" });
    q.store.update(b.id, { queuedForRun: true });
    q.store.update(c.id, { arming: true });
    expect(q.service.getSummary().items.map((i) => i.id)).toEqual([a.id, b.id]);
    const after = q.restart();
    expect(after.service.get(a.id)).toMatchObject({ status: "failed", note: expect.stringMatching(/result is unknown/) });
    expect(after.service.get(b.id)).toMatchObject({ status: "pending", queuedForRun: false });
    expect(after.service.get(c.id)).toMatchObject({ status: "stale", bulkEligible: false });
    expect(fs.readdirSync(q.repo)).toEqual([".git"]);
    after.store.remove(c.id);
    const next = await q.restart().service.defer({ command: "ls", cwd: q.repo }, q.spaces);
    expect(next).toMatchObject({ item: { id: "DA-004" } });
  });

  it("moves an unreadable file aside and continues above its ids", async () => {
    const q = makeQueue(cleanup);
    const queueAfterRestart = () => q.restart().service.defer({ command: "ls", cwd: q.repo }, q.spaces);
    fs.mkdirSync(q.stateDir, { recursive: true });
    fs.writeFileSync(q.file, '{"version":1,"nextNumber":3,"items":[{"id":"DA-041", broken');
    expect(await queueAfterRestart()).toMatchObject({ status: 201, item: { id: "DA-042" } });
    expect(q.restart().store.list()).toHaveLength(1);
    expect(fs.readdirSync(q.stateDir).filter((f) => f.startsWith("deferred-approvals.json.unreadable-"))).toHaveLength(1);
    fs.writeFileSync(q.file, JSON.stringify({ version: 1, nextNumber: 77, items: [] }));
    expect(await queueAfterRestart()).toMatchObject({ status: 201, item: { id: "DA-077" } });
  });

  it("uses no id twice when a damaged file does not say which was the last", async () => {
    const q = makeQueue(cleanup);
    const queueAfterRestart = async () => {
      const { item } = await q.restart().service.defer({ command: "ls", cwd: q.repo }, q.spaces);
      return Number(item!.id.slice(3));
    };
    fs.mkdirSync(q.stateDir, { recursive: true });
    const ids: number[] = [];
    for (const damaged of ["", "{", '{"version":1,"nextNumber":12', '{"version":1,"items":[]}']) {
      fs.writeFileSync(q.file, damaged);
      ids.push(await queueAfterRestart(), await queueAfterRestart());
      q.tick(1000);
    }
    q.tick(60_000);
    fs.rmSync(q.file);
    ids.push(await queueAfterRestart());
    expect(Math.min(...ids)).toBeGreaterThan(1_000_000);
    // The second request of each pair finds the first one waiting.
    expect(new Set(ids).size).toBe(5);
  });

  it("keeps a good queue when it cannot be saved at startup", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("touch a.txt");
    fs.chmodSync(q.stateDir, 0o500);
    try {
      expect(q.restart().store.get(item.id)).toMatchObject({ status: "pending" });
    } finally {
      fs.chmodSync(q.stateDir, 0o700);
    }
    expect(fs.readdirSync(q.stateDir)).toEqual(["deferred-approvals.json"]);
  });

  it("starts nothing when it cannot save that the command is running", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("touch a.txt");
    fs.chmodSync(q.stateDir, 0o500);
    try {
      expect(await q.service.approve(item.id, false, anyone)).toMatchObject({ ok: false, status: 500 });
      expect(fs.existsSync(path.join(q.repo, "a.txt"))).toBe(false);
    } finally {
      fs.chmodSync(q.stateDir, 0o700);
    }
    expect(q.service.get(item.id)?.status).toBe("pending");
    expect(await q.service.approve(item.id, false, anyone)).toMatchObject({ ok: true });
  });

  it("marks a running command as failed when Desk stops", async () => {
    const q = makeQueue(cleanup);
    const item = await q.queue("sleep 30");
    await q.service.approve(item.id, false, anyone);
    await q.service.close();
    expect(q.service.get(item.id)).toMatchObject({ status: "failed", note: expect.stringMatching(/Desk stopped/) });
  });

  it("keeps the snapshot small", async () => {
    const q = makeQueue(cleanup);
    for (let i = 0; i < 40; i++) await q.queue(`echo ${i} ${"y".repeat(3900)}`);
    const summary = q.service.getSummary();
    expect(summary).toMatchObject({ openCount: 40, truncated: true });
    expect(JSON.stringify(summary).length).toBeLessThan(100 * 1024);
  });
});
