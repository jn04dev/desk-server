import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import type { SendPromptResponse } from "@desk-v2/schema";
import {
  computeHookHintDigest,
  createAutoDeferral,
  createSqliteEventStore,
  DEFAULT_APPROVALS_CONFIG,
  getPendingHookApprovalsDir,
  loadConfig,
  makeHerdrAdapter,
  startApprovals,
  type VisibleHookPrompt,
} from "@desk-v2/server";
import { git, makeQueue } from "./support/approvalsKit.js";
import { until, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const MINUTE = 60_000;

function promptFor(cwd: string, command: string, over: Partial<VisibleHookPrompt["hint"]> = {}): VisibleHookPrompt {
  return {
    hint: {
      paneId: "w1A:p1",
      workspaceId: "w1A",
      confirmTag: "a1b2c3-00000001",
      toolName: "Bash",
      command,
      exactCommand: command,
      reason: "Confirmation required: rm",
      cwd,
      isPrivate: false,
      app: "claude",
      createdAt: 0,
      filePath: "",
      ...over,
    },
    fingerprint: "f1",
    agent: "claude",
    spaceId: "w1A",
    spaceKey: "garage",
    spaceLabel: "GARAGE",
    local: false,
  };
}

function setup(answer: () => Partial<SendPromptResponse> | Promise<Partial<SendPromptResponse>>) {
  const q = makeQueue(cleanup);
  const cancelled: VisibleHookPrompt[] = [];
  const seenWhileCancelling: Array<{ stored: number; shown: number }> = [];
  const auto = createAutoDeferral({
    timeoutMs: 5 * MINUTE,
    approvals: q.service,
    store: q.store,
    notices: q.notices,
    clock: () => q.tick(0),
    onChanged: () => {},
    audit: (summary) => q.audits.push(summary),
    cancelPrompt: async (prompt) => {
      cancelled.push(prompt);
      seenWhileCancelling.push({ stored: q.store.list().length, shown: q.service.getSummary().items.length });
      return { delivered: false, paneId: prompt.hint.paneId, ...(await answer()) };
    },
  });
  /** Polls like the server does, every 10 s, with the prompt on screen. */
  const show = async (prompt: VisibleHookPrompt, ms: number) => {
    for (let t = 0; t < ms; t += 10_000) {
      auto.observe([prompt]);
      await auto.settled();
      q.tick(10_000);
    }
    auto.observe([prompt]);
    await auto.settled();
  };
  return { ...q, auto, cancelled, seenWhileCancelling, show };
}

describe("deferring a prompt nobody answers", () => {
  it("does nothing before 5 minutes, then keeps the command, cancels once and tells the Space", async () => {
    const s = setup(() => ({ delivered: true }));
    const prompt = promptFor(s.repo, "rm -rf dist");
    await s.show(prompt, 5 * MINUTE - 10_000);
    expect(s.cancelled).toHaveLength(0);
    s.tick(10_000);
    await s.show(prompt, 0);
    expect(s.cancelled).toHaveLength(1);
    // Kept on disk before the key was sent, and shown to nobody until the cancel was certain.
    expect(s.seenWhileCancelling).toEqual([{ stored: 1, shown: 0 }]);
    expect(s.service.getSummary()).toMatchObject({
      openCount: 1,
      items: [
        {
          id: "DA-001",
          status: "pending",
          source: "timeout",
          command: "rm -rf dist",
          cwd: s.repo,
          confirmTag: "a1b2c3-00000001",
          reason: "Confirmation required: rm",
          gitHeadSha: git(s.repo, "rev-parse", "HEAD"),
          bulkEligible: true,
        },
      ],
    });
    s.service.observe(s.spaces);
    expect(await until(() => s.sent.length === 1)).toBe(true);
    expect(s.sent[0]!.text).toMatch(/^Your command was deferred as DA-001 because nobody answered for 5 minutes: rm dist\. It did not run\. Do not retry it\. Continue with work/);
  });

  it("keeps one entry when two Spaces wait for the same command at the same time", async () => {
    // Neither cancel ends before the other one has begun.
    let begun = 0;
    const s = setup(async () => {
      begun++;
      await until(() => begun === 2);
      return { delivered: true };
    });
    const prompts = [
      promptFor(s.repo, "rm -rf dist"),
      {
        ...promptFor(s.repo, "rm -rf dist", { paneId: "w1B:p1", workspaceId: "w1B", confirmTag: "a1b2c3-00000002" }),
        spaceId: "w1B",
        spaceKey: "yard",
        spaceLabel: "YARD",
      },
    ];
    for (let t = 0; t < 5 * MINUTE; t += 10_000) {
      s.auto.observe(prompts);
      s.tick(10_000);
    }
    s.auto.observe(prompts);
    await s.auto.settled();
    expect(s.cancelled).toHaveLength(2);
    expect(s.service.getSummary().items).toHaveLength(1);
    expect(s.audits.join("\n")).toMatch(/already waits as DA-00/);
  });

  it("starts the clock again when the prompt was gone for a while, but not after one missed read", async () => {
    const s = setup(() => ({ delivered: true }));
    const prompt = promptFor(s.repo, "rm -rf dist");
    await s.show(prompt, 4 * MINUTE);
    s.auto.observe([]);
    s.tick(31_000);
    s.auto.observe([]);
    await s.show(prompt, 4 * MINUTE);
    expect(s.cancelled).toHaveLength(0);
    await s.show(prompt, MINUTE);
    expect(s.cancelled).toHaveLength(1);

    const t = setup(() => ({ delivered: true }));
    const other = promptFor(t.repo, "rm -rf dist");
    await t.show(other, 4 * MINUTE);
    t.auto.observe([]);
    t.tick(20_000);
    await t.show(other, 30_000);
    expect(t.cancelled).toHaveLength(0);
    await t.show(other, 10_000);
    expect(t.cancelled).toHaveLength(1);
  });

  it("keeps a private prompt private", async () => {
    for (const [over, local] of [
      [{}, false],
      [{ isPrivate: true }, true],
      [{ command: "ls Health/x", exactCommand: "ls Health/x" }, true],
    ] as const) {
      const s = setup(() => ({ delivered: true }));
      await s.show(promptFor(s.repo, "rm -rf dist", over), 5 * MINUTE);
      expect(s.service.getSummary().items).toMatchObject([{ local }]);
      s.service.observe(s.spaces);
      expect(await until(() => s.sent.length === 1)).toBe(true);
      expect(s.sent[0]).toMatchObject({ spaceKey: "garage", local });
    }
  });

  it("keeps nothing when somebody answered first", async () => {
    const s = setup(() => ({ refused: true, reason: "prompt_already_answered", error: "already answered" }));
    await s.show(promptFor(s.repo, "rm -rf dist"), 5 * MINUTE);
    expect(s.cancelled).toHaveLength(1);
    expect(s.store.list()).toEqual([]);
    s.service.observe(s.spaces);
    expect(s.sent).toEqual([]);
  });

  it("asks for a review when the cancel could not be confirmed, and leaves one entry after a second try", async () => {
    let outcome: Partial<SendPromptResponse> = { uncertain: true };
    const s = setup(() => outcome);
    const prompt = promptFor(s.repo, "rm -rf dist");
    await s.show(prompt, 5 * MINUTE);
    expect(s.service.getSummary().items).toMatchObject([
      { status: "stale", bulkEligible: false, note: expect.stringMatching(/could not confirm/) },
    ]);
    outcome = { delivered: true };
    await s.show(prompt, 70_000);
    expect(s.service.getSummary().items).toMatchObject([{ id: "DA-002", status: "pending", driftWarning: null }]);
  });

  it("keeps the entry to review when a second try finds the prompt already answered", async () => {
    let outcome: Partial<SendPromptResponse> = { uncertain: true };
    const s = setup(() => outcome);
    const prompt = promptFor(s.repo, "rm -rf dist");
    await s.show(prompt, 5 * MINUTE);
    outcome = { refused: true, error: "already answered" };
    await s.show(prompt, 70_000);
    expect(s.cancelled).toHaveLength(2);
    expect(s.service.getSummary().items).toMatchObject([{ id: "DA-001", status: "stale" }]);
  });

  it.each(["approved", "dismissed"] as const)("never queues a prompt again that was %s before the second try", async (decision) => {
    let outcome: Partial<SendPromptResponse> = { uncertain: true };
    const s = setup(() => outcome);
    const prompt = promptFor(s.repo, "touch once.txt");
    await s.show(prompt, 5 * MINUTE);
    const caller = { actor: { portKind: "local", deviceId: null }, mayAct: () => true } as const;
    if (decision === "approved") {
      expect(await s.service.approve("DA-001", true, caller, s.service.get("DA-001")!.updatedAt)).toMatchObject({ ok: true });
      expect(await until(() => s.service.get("DA-001")?.status === "succeeded")).toBe(true);
    } else {
      expect(s.service.dismiss("DA-001", caller)).toMatchObject({ ok: true });
    }
    outcome = { delivered: true };
    await s.show(prompt, 70_000);
    // The prompt is closed, and the decision stands.
    expect(s.cancelled).toHaveLength(2);
    expect(s.store.list()).toMatchObject([{ id: "DA-001", status: decision === "approved" ? "succeeded" : "dismissed" }]);
  });

  it.each(["approved", "dismissed"] as const)("never queues a prompt again that is %s during the second try", async (decision) => {
    const caller = { actor: { portKind: "local", deviceId: null }, mayAct: () => true } as const;
    let first = true;
    let deciding: unknown = null;
    const s = setup(() => {
      if (first) {
        first = false;
        return { uncertain: true };
      }
      // Not awaited: the approval is still being checked when the cancel comes back.
      deciding = decision === "approved" ? s.service.approve("DA-001", true, caller, s.service.get("DA-001")!.updatedAt) : s.service.dismiss("DA-001", caller);
      return { delivered: true };
    });
    await s.show(promptFor(s.repo, "touch once.txt"), 5 * MINUTE + 70_000);
    expect(await deciding).toMatchObject({ ok: true });
    expect(await until(() => ["succeeded", "dismissed"].includes(s.service.get("DA-001")!.status))).toBe(true);
    expect(s.store.list().map((a) => a.id)).toEqual(["DA-001"]);
  });

  it("treats a crash while cancelling as unconfirmed", async () => {
    const s = setup(() => Promise.reject(new Error("boom")));
    await s.show(promptFor(s.repo, "rm -rf dist"), 5 * MINUTE);
    expect(s.service.getSummary().items).toMatchObject([{ status: "stale" }]);
  });

  it("cancels a hard-denied command but never queues it", async () => {
    const s = setup(() => ({ delivered: true }));
    await s.show(promptFor(s.repo, "git push --force origin feature"), 5 * MINUTE);
    expect(s.cancelled).toHaveLength(1);
    expect(s.store.list()).toEqual([]);
    expect(fs.existsSync(s.file)).toBe(false);
    s.service.observe(s.spaces);
    expect(await until(() => s.sent.length === 1)).toBe(true);
    expect(s.sent[0]!.text).toMatch(/was not queued: It force-pushes/);
  });

  it("leaves the prompt alone when the guard does not answer or the queue cannot be saved", async () => {
    const s = setup(() => ({ delivered: true }));
    s.setGuard(async () => ({ kind: "unavailable" }));
    await s.show(promptFor(s.repo, "rm -rf dist"), 5 * MINUTE);
    s.setGuard(async () => ({ kind: "ok" }));
    fs.mkdirSync(s.stateDir, { recursive: true });
    fs.chmodSync(s.stateDir, 0o500);
    try {
      await s.show(promptFor(s.repo, "rm -rf dist"), 70_000);
    } finally {
      fs.chmodSync(s.stateDir, 0o700);
    }
    expect(s.cancelled).toHaveLength(0);
    await s.show(promptFor(s.repo, "rm -rf dist"), 70_000);
    expect(s.cancelled).toHaveLength(1);
  });

  it("keeps a command it only knows in part as not runnable", async () => {
    const s = setup(() => ({ delivered: true }));
    await s.show(promptFor(s.repo, "TOKEN=[secret hidden] ./run.sh", { exactCommand: null }), 5 * MINUTE);
    const [item] = s.service.getSummary().items;
    expect(item).toMatchObject({ replayable: false, bulkEligible: false, status: "pending" });
    expect(await s.service.approve(item!.id, true, { mayAct: () => true })).toMatchObject({ ok: false, reason: "not_replayable" });
  });

  it("keeps a command that is too long to store as not runnable, and out of Bulk Approve", async () => {
    const s = setup(() => ({ delivered: true }));
    await s.show(promptFor(s.repo, `rm ${"dist/file.txt ".repeat(400)}`), 5 * MINUTE);
    expect(s.service.getSummary().items).toMatchObject([
      { replayable: false, bulkEligible: false, note: expect.stringMatching(/no runnable copy/) },
    ]);
  });

  it("does not list a retried command twice", async () => {
    const s = setup(() => ({ delivered: true }));
    await s.show(promptFor(s.repo, "rm -rf dist"), 5 * MINUTE);
    await s.show(promptFor(s.repo, "rm -rf dist", { confirmTag: "a1b2c3-00000002" }), 5 * MINUTE);
    expect(s.cancelled).toHaveLength(2);
    expect(s.store.list()).toHaveLength(1);
  });

  it("ignores prompts of other tools", async () => {
    const s = setup(() => ({ delivered: true }));
    await s.show(promptFor(s.repo, "x", { toolName: "Write" }), 6 * MINUTE);
    expect(s.cancelled).toHaveLength(0);
  });
});

/** The whole path: hint file, screen, Herdr adapter, the one key that is sent, the message afterwards. */
async function overHerdr() {
  const q = makeQueue(cleanup);
  const file = (name: string) => path.join(q.dir, name);
  const command = "rm -rf dist";
  const reason = "Confirmation required: rm.";
  const tag = `a1b2c3-${computeHookHintDigest("a1b2c3", command, reason, q.repo, false)}`;
  const screen = (shownTag: string) =>
    [
      " Bash command",
      `   ${command}`,
      "",
      " Hook PreToolUse:Bash requires confirmation for this command:",
      ` ${reason} [#${shownTag}]`,
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
    ].join("\n");
  fs.writeFileSync(file("herdr.json"), JSON.stringify({ status: "blocked", seq: 5, screen: screen(tag) }));
  fs.writeFileSync(
    file("herdr"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const stateFile = ${JSON.stringify(file("herdr.json"))};
fs.appendFileSync(${JSON.stringify(file("calls.log"))}, JSON.stringify(args) + "\\n");
const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const pane = { pane_id: "w1A:p1", workspace_id: "w1A", tab_id: "w1A:t1", agent: "claude", agent_status: st.status, state_change_seq: st.seq, title: "Lead", cwd: ${JSON.stringify(q.repo)} };
const cmd = args.slice(0, 2).join(" ");
if (cmd === "api snapshot") console.log(JSON.stringify({ result: { snapshot: { workspaces: [{ workspace_id: "w1A", number: 1, label: "GARAGE", tab_count: 1 }], tabs: [{ tab_id: "w1A:t1", workspace_id: "w1A" }], panes: [pane], agents: [pane] } } }));
else if (cmd === "agent list") console.log(JSON.stringify({ result: { agents: [pane] } }));
else if (cmd === "agent get") console.log(JSON.stringify({ result: { agent: pane } }));
else if (cmd === "pane read") console.log(st.screen);
else if (cmd === "pane send-keys") fs.writeFileSync(stateFile, JSON.stringify({ status: "idle", seq: st.seq + 1, screen: "ready" }));
else if (cmd !== "agent prompt") process.exit(1);
`,
    { mode: 0o755 }
  );
  // The guard runs after the look at the screen and before the key, so a change made here is a real race.
  fs.writeFileSync(
    file("guard.py"),
    `import os\nif os.path.exists(${JSON.stringify(file("next.json"))}):\n    os.replace(${JSON.stringify(file("next.json"))}, ${JSON.stringify(file("herdr.json"))})\n`
  );
  const changeBeforeKey = (state: object) => fs.writeFileSync(file("next.json"), JSON.stringify(state));
  const stateDir = file("desk");
  const hints = getPendingHookApprovalsDir(stateDir);
  fs.mkdirSync(hints, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(hints, `w1A_p1__${tag}.json`),
    JSON.stringify({
      version: 5,
      paneId: "w1A:p1",
      workspaceId: "w1A",
      confirmTag: tag,
      toolName: "Bash",
      command,
      commandHash: crypto.createHash("sha256").update(command).digest("hex").slice(0, 16),
      reason,
      cwd: q.repo,
      private: false,
      app: "claude",
      createdAt: Date.now(),
    })
  );
  const events = createSqliteEventStore(":memory:");
  const cfg = await Effect.runPromise(
    loadConfig({
      stateDir,
      deskV1StateDir: q.dir,
      seatsDir: file("seats"),
      scratchDir: file("scratch"),
      userName: "Alice",
      paths: { herdrBin: file("herdr"), vaultDir: null, ffBinDir: q.dir },
      approvals: { ...DEFAULT_APPROVALS_CONFIG, timeoutMs: 0, guardScript: file("guard.py") },
    })
  );
  const herdr = makeHerdrAdapter({ ...cfg, herdrBin: file("herdr"), store: events, privacy: cfg.privacy, permissionPostSendWaitMs: 0 });
  const queue = startApprovals({ cfg, herdr, events, demo: false, onChanged: () => {} });
  cleanup.push(async () => {
    await queue.close();
    events.close();
  });
  const poll = async () => {
    const snap = await Effect.runPromise(herdr.readSnapshot(new Map()));
    queue.approvals.observe(snap.spaces);
    queue.autoDeferral!.observe(snap.hookPrompts ?? []);
    return snap;
  };
  const calls = (name: string): string[][] =>
    fs.readFileSync(file("calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]).filter((a) => a.slice(0, 2).join(" ") === name);
  const audits = () => events.recentEvents().map((e) => e.summary);
  return { queue, poll, calls, changeBeforeKey, screen, tag, command, audits };
}

describe("deferring over the real Herdr adapter", () => {
  it("sends one Esc to the matching prompt, keeps the exact command and posts the note as Desk", async () => {
    const h = await overHerdr();
    expect((await h.poll()).hookPrompts).toHaveLength(1);
    expect(await until(() => h.queue.approvals.getSummary().openCount === 1)).toBe(true);
    expect(h.calls("pane send-keys")).toEqual([["pane", "send-keys", "w1A:p1", "esc"]]);
    expect(h.queue.approvals.getSummary().items[0]).toMatchObject({ command: h.command, status: "pending", spaceLabel: "GARAGE" });
    await h.poll();
    expect(await until(() => h.calls("agent prompt").length === 1)).toBe(true);
    const text = h.calls("agent prompt")[0]![3]!;
    expect(text).toMatch(/^Desk v2 \(automatic message, \d\d:\d\d\): "Your command was deferred as DA-001/);
    expect(text).not.toContain("Alice");
  });

  it("sends no key when the prompt was answered or replaced between the look and the answer", async () => {
    for (const next of [
      { status: "working", seq: 6, screen: "Running..." },
      { status: "blocked", seq: 6, screen: "same" },
      { status: "blocked", seq: 5, screen: "other" },
    ]) {
      const h = await overHerdr();
      h.changeBeforeKey({
        ...next,
        screen: next.screen === "same" ? h.screen(h.tag) : next.screen === "other" ? h.screen("a1b2c3-ffffffff") : next.screen,
      });
      expect((await h.poll()).hookPrompts).toHaveLength(1);
      const looks = h.calls("agent list").length + h.calls("api snapshot").length + h.calls("pane read").length;
      expect(await until(() => h.audits().some((a) => a.includes("Prompt not deferred")))).toBe(true);
      expect(h.calls("agent list").length + h.calls("api snapshot").length + h.calls("pane read").length).toBeGreaterThan(looks);
      expect(h.calls("pane send-keys")).toEqual([]);
      expect(h.queue.approvals.getSummary().items).toEqual([]);
    }
  });
});
