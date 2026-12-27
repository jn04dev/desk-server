import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { DecisionFact, SendPromptResponse } from "@desk-v2/schema";
import { createDecisionThreads, readDecisionFacts, runFactCommand, type FactRunner } from "@desk-v2/server";
import { T0, decision, fleet, pane, row, space } from "./support/inboxKit.js";

const settleAll = () => new Promise((r) => setTimeout(r, 5));

function makeThreads(opts: { reply?: Partial<SendPromptResponse>; facts?: (cwd: string) => Promise<DecisionFact[]> } = {}) {
  const db = new DatabaseSync(":memory:");
  let now = T0;
  let changes = 0;
  const sent: string[] = [];
  const start = () =>
    createDecisionThreads({
      db,
      clock: () => now,
      send: async (paneId, text) => {
        sent.push(`${paneId} ${text}`);
        return { delivered: true, paneId, ...opts.reply };
      },
      readFacts: opts.facts,
      isPrivatePath: (cwd) => cwd.includes("health"),
      onChanged: () => (changes += 1),
    });
  const card = decision("J-1");
  const threads = start();
  return {
    threads,
    restart: start,
    sent,
    tick: (ms: number) => (now += ms),
    changes: () => changes,
    show: (from = threads) => from.getThreads([card])[0]!,
    steer: (text: string, requestId = "r-1", spaces = [space()]) =>
      threads.steer({ decision: card, text, requestId, deviceId: null, portKind: "local" }, spaces),
  };
}

const open = { decisions: [decision("J-1")] };

describe("the thread of a decision", () => {
  it("shows the agent's answer once it is complete, also after a restart", async () => {
    const k = makeThreads();
    const old = row("a", T0 - 1000);
    await k.steer("Why?", "r-1", [space({ feed: [old] })]);
    const busy = { panes: [pane({ status: "working" })] };
    k.threads.observe(fleet([space({ ...busy, feed: [old, row("b", T0 + 2000)] })], open));
    k.threads.observe(fleet([space({ ...busy, feed: [old, row("b", T0 + 2000)] })], open));
    expect(k.show()).toMatchObject({ awaitingReply: true, messages: [{ from: "person" }] });

    const done = fleet([space({ feed: [old, row("b", T0 + 2000), row("c", T0 + 3000)] })], open);
    k.threads.observe(done);
    expect(k.show().awaitingReply).toBe(true);
    k.threads.observe(done);
    expect(k.show(k.restart())).toMatchObject({
      awaitingReply: false,
      messages: [{ from: "person", text: "Why?" }, { from: "agent", text: "text of c" }],
    });
  });

  it("does not take an older reply with a moved time, another pane or a permission screen for the answer", async () => {
    const k = makeThreads();
    await k.steer("Why?", "r-1", [space({ feed: [row("a", T0 - 1000)] })]);
    for (const over of [
      { feed: [row("a", T0 + 5000)] },
      { feed: [row("x", T0 + 5000, { paneId: "w1:p2" })] },
      { feed: [row("b", T0 + 5000)], panes: [pane({ status: "blocked" as const })] },
    ]) {
      k.threads.observe(fleet([space(over)], open));
      k.threads.observe(fleet([space(over)], open));
      expect(k.show()).toMatchObject({ awaitingReply: true, messages: [{ from: "person" }] });
    }
  });

  it("keeps nothing of a message that did not arrive, and says when that is unclear", async () => {
    const failed = makeThreads({ reply: { delivered: false, error: "no such pane" } });
    expect(await failed.steer("Why?")).toMatchObject({ ok: false, status: 502, error: "no such pane" });
    expect(failed.show().messages).toEqual([]);
    const unclear = makeThreads({ reply: { delivered: false, uncertain: true } });
    expect(await unclear.steer("Why?")).toMatchObject({ ok: true, uncertain: true });
    expect(unclear.show().messages).toHaveLength(1);
  });

  it("shares one draft, clears it when it is sent, and leaves a newer one alone", async () => {
    const k = makeThreads();
    const open = { isPrivate: false, seesPrivateDrafts: true };
    k.threads.saveDraft("J-1", "Why?", "mac", open);
    k.threads.saveDraft("J-1", "Why not?", "phone", open);
    expect(k.show(k.restart()).draft).toEqual({ text: "Why not?", revision: 2, clientId: "phone", local: false });
    await k.steer("Why?", "r-1");
    expect(k.show().draft?.text).toBe("Why not?");
    await k.steer("Why not?", "r-2");
    expect(k.show().draft).toMatchObject({ text: "", revision: 3 });
  });

  it("keeps a private draft private while someone who saw it edits it", () => {
    const k = makeThreads();
    const saved = (text: string, isPrivate: boolean, seesPrivateDrafts: boolean) => {
      k.threads.saveDraft("J-1", text, "mac", { isPrivate, seesPrivateDrafts });
      return k.show().draft?.local;
    };
    expect(saved("secret", true, true)).toBe(true);
    expect(saved("secret plan", false, true)).toBe(true);
    // Another app may still hold the private text after a clear, or after a locked device wrote.
    expect(saved("", false, true)).toBe(true);
    expect(saved("secret plan", false, true)).toBe(true);
    expect(saved("something else", false, false)).toBe(false);
    expect(saved("secret plan", false, true)).toBe(true);
  });

  it("marks what is said about a private decision, also when its agent works in a public Space", async () => {
    const k = makeThreads();
    const old = row("a", T0 - 1000);
    const named = space({ workspaceId: "w2", spaceKey: "key-w1", local: true });
    const asked = (feed = [old]) => space({ spaceKey: "key-other", feed });
    await k.steer("Why?", "r-1", [asked(), named]);
    const done = fleet([asked([old, row("b", T0 + 2000)]), named], open);
    k.threads.observe(done);
    k.threads.observe(done);
    expect(k.show().messages.map((m) => [m.from, m.local])).toEqual([["person", true], ["agent", true]]);
  });

  it("goes to the lead pane when the pane that asked is retired, and nowhere when that one is blocked", async () => {
    const k = makeThreads();
    const lead = pane({ paneId: "w1:p2" });
    const moved = space({ primaryPaneId: "w1:p2", panes: [pane({ role: "retired" }), lead] });
    await k.steer("Why?", "r-1", [moved]);
    expect(k.sent[0]).toMatch(/^w1:p2 About decision J-1/);
    const blocked = space({ panes: [pane({ status: "blocked" })] });
    expect(await k.steer("Why?", "r-2", [blocked])).toMatchObject({ ok: false, status: 409 });
    expect(k.sent).toHaveLength(1);
  });

  it("shows only open decisions and forgets a closed one after a week", async () => {
    const k = makeThreads();
    await k.steer("Why?");
    expect(k.threads.getThreads([decision("J-1", { status: "answered" })])).toEqual([]);
    k.threads.observe(fleet([space()]));
    k.tick(6 * 86_400_000);
    k.threads.observe(fleet([space()]));
    expect(k.show().messages).toHaveLength(1);
    k.tick(2 * 86_400_000);
    k.threads.observe(fleet([space()]));
    expect(k.show().messages).toEqual([]);
  });
});

describe("facts", () => {
  const branch: DecisionFact = { key: "branch", label: "Branch", value: "main at 1234567", tone: "neutral" };

  it("reads each folder once, again after two minutes, and never a private one", async () => {
    const read: string[] = [];
    const k = makeThreads({ facts: async (cwd) => (read.push(cwd), [branch]) });
    const at = (cwd: string, over = {}) => space({ panes: [pane({ cwd, ...over })] });
    const two = { decisions: [decision("J-1"), decision("J-2")] };
    k.threads.observe(fleet([at("/work")], two));
    await settleAll();
    k.threads.observe(fleet([at("/work")], two));
    await settleAll();
    expect(read).toEqual(["/work"]);
    expect(k.changes()).toBe(1);
    expect(k.show()).toMatchObject({ facts: [branch], factsCheckedAt: T0 });

    k.tick(120_000);
    k.threads.observe(fleet([at("/work")], two));
    await settleAll();
    expect(read).toHaveLength(2);

    k.threads.observe(fleet([at("/work", { local: true })], open));
    expect(k.show().facts).toEqual([]);
    k.tick(120_000);
    k.threads.observe(fleet([at("/health")], open));
    k.threads.observe(fleet([at("/work")], { decisions: [decision("J-1", { local: true })] }));
    await settleAll();
    expect(read).toHaveLength(2);
  });

  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

  /** A clone with one pushed and one unpushed commit and one untracked file. */
  function clone() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-facts-"));
    dirs.push(dir);
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=A", "-c", "user.email=a@example.com", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
    const [origin, work] = [path.join(dir, "origin"), path.join(dir, "work")];
    git(dir, "init", "-q", "-b", "main", origin);
    fs.writeFileSync(path.join(origin, "a.txt"), "one\n");
    git(origin, "add", ".");
    git(origin, "commit", "-qm", "one");
    git(dir, "clone", "-q", origin, work);
    git(work, "checkout", "-qb", "feat/x");
    fs.writeFileSync(path.join(work, "a.txt"), "two\nthree\n");
    git(work, "commit", "-qam", "two");
    fs.writeFileSync(path.join(work, "new.txt"), "");
    return { dir, work, head: git(work, "rev-parse", "HEAD") };
  }
  const withGh = (answer: () => string): FactRunner => async (bin, args, cwd) =>
    bin === "gh" ? answer() : runFactCommand(bin, args, cwd);
  const values = (facts: DecisionFact[]) => Object.fromEntries(facts.map((f) => [f.key, `${f.tone}: ${f.value}`]));
  const pr = (head: string, checks: object[], over = {}) =>
    JSON.stringify({ number: 7, isDraft: true, state: "OPEN", headRefOid: head, statusCheckRollup: checks, ...over });

  it("tells what git says about a real clone, and what GitHub says about its checks", async () => {
    const { work, head } = clone();
    const old = { name: "tests", conclusion: "FAILURE", startedAt: "2026-01-01" };
    const green = [old, { name: "tests", conclusion: "SUCCESS", startedAt: "2026-01-02" }, { context: "lint", state: "SUCCESS" }];
    expect(values(await readDecisionFacts(work, withGh(() => pr(head, green))))).toEqual({
      branch: `neutral: feat/x at ${head.slice(0, 7)}`,
      worktree: "warn: 1 uncommitted file",
      diff: "neutral: 1 file, +2 -1 against main",
      push: "warn: 1 commit not pushed",
      pr: "neutral: #7, draft",
      ci: "good: 2 checks passed",
    });
    const ci = async (answer: string) => values(await readDecisionFacts(work, withGh(() => answer))).ci;
    expect(await ci(pr(head, [...green, { name: "build", status: "IN_PROGRESS", conclusion: "" }]))).toBe("warn: 1 of 3 checks still running");
    expect(await ci(pr(head, [old]))).toBe("bad: 1 of 1 check failed");
    expect(await ci(pr("other", green))).toBe("warn: 2 checks passed, for another commit than the local one");
    expect(await ci(pr(head, []))).toBeUndefined();
  });

  it("never starts a program that the repository names", async () => {
    const { work } = clone();
    const mark = path.join(work, "started");
    const set = (key: string) => execFileSync("git", ["config", key, `touch '${mark}'; cat`], { cwd: work });
    fs.writeFileSync(path.join(work, ".gitattributes"), "* filter=evil\n");
    set("filter.evil.clean");
    set("core.fsmonitor");
    const read = async () => values(await readDecisionFacts(work, withGh(() => "{}")));
    expect(await read()).toHaveProperty("branch");
    expect(await read()).not.toHaveProperty("worktree");
    expect(fs.existsSync(mark)).toBe(false);
    // Git LFS from the person's own settings would start an extension that the repository names.
    execFileSync("git", ["config", "--unset", "filter.evil.clean"], { cwd: work });
    expect(await read()).toHaveProperty("worktree");
    set("lfs.extension.evil.clean");
    expect(await read()).not.toHaveProperty("worktree");
  });

  it("never takes a branch name of the repository for an option of git", async () => {
    const { work } = clone();
    const before = fs.readdirSync(work);
    fs.writeFileSync(path.join(work, ".git/refs/remotes/origin/HEAD"), "ref: refs/heads/--output=written\n");
    const facts = values(await readDecisionFacts(work, withGh(() => "{}")));
    expect(facts).toHaveProperty("branch");
    expect(facts).not.toHaveProperty("diff");
    expect(fs.readdirSync(work)).toEqual(before);
  });

  it("leaves out what it cannot read", async () => {
    const { dir, work } = clone();
    const failing = (stderr: string) =>
      withGh(() => {
        throw Object.assign(new Error("gh"), { stderr });
      });
    expect(values(await readDecisionFacts(work, failing("not logged in")))).not.toHaveProperty("pr");
    expect(values(await readDecisionFacts(work, failing("no pull requests found for branch")))).toMatchObject({
      pr: "neutral: None for this branch",
    });
    expect(values(await readDecisionFacts(work, withGh(() => "not json")))).not.toHaveProperty("pr");
    expect(await readDecisionFacts(dir, withGh(() => "{}"))).toEqual([]);
  });
});
