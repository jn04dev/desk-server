import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import type { DeskSnapshot } from "@desk-v2/schema";
import {
  createSqliteEventStore,
  hashPermissionPromptFingerprint,
  makeHerdrAdapter,
  normalizePermissionPromptFingerprint,
} from "@desk-v2/server";
import { registerPermissionRoutes } from "../packages/server/src/http/permissionRoutes.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

const DIALOG = [
  "Bash command",
  "  git diff --stat",
  "Do you want to proceed?",
  "❯ 1. Yes",
  "  2. Yes, and don't ask again for git diff commands",
  "  3. No",
  "Enter to confirm · Esc to cancel",
].join("\n");
const NEXT_DIALOG = DIALOG.replace("git diff --stat", "git push origin main");
/** No highlighted row: Desk sends the bare digit, and Enter only if that just moved the highlight there. */
const DIGIT_DIALOG = [
  "Would you like to run the following command?",
  "  pnpm test",
  "1) Yes, proceed (y)",
  "2) Yes, and don't ask again for commands that start with pnpm (p)",
  "3) No, and tell Codex what to do differently (esc)",
].join("\n");
const DIGIT_HIGHLIGHTED = DIGIT_DIALOG.replace("1) Yes", "❯ 1) Yes");
const WORKING = "Running git diff --stat\n (12s, esc to interrupt)\n";

interface Step {
  readonly afterMs: number;
  readonly status?: string;
  readonly seq?: number | null;
  readonly screen?: string;
}

/** One blocked pane behind a stand-in `herdr`; `reaction` plays out in the background after each key press. */
async function blockedPane(opts: {
  screen: string;
  agent?: string;
  seq?: number | null;
  waitMs: number;
  reaction: ReadonlyArray<Step>;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-approval-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name: string) => path.join(dir, name);
  const seq = opts.seq === undefined ? 7 : opts.seq;
  const agentJson = (status: string, s: number | null) =>
    JSON.stringify({
      pane_id: "w1A:p1",
      workspace_id: "w1A",
      tab_id: "w1A:t1",
      agent: opts.agent ?? "claude",
      agent_status: status,
      ...(s === null ? {} : { state_change_seq: s }),
    });
  fs.writeFileSync(file("agent"), agentJson("blocked", seq));
  fs.writeFileSync(file("screen"), opts.screen);
  const steps = opts.reaction.map((step, i) => {
    const lines = [`sleep ${step.afterMs / 1000}`];
    if (step.status) {
      fs.writeFileSync(file(`agent.${i}`), agentJson(step.status, step.seq === undefined ? 8 : step.seq));
      lines.push(`cp "${file(`agent.${i}`)}" "${file(`agent.${i}.tmp`)}"`, `mv "${file(`agent.${i}.tmp`)}" "${file("agent")}"`);
    }
    if (step.screen) {
      fs.writeFileSync(file(`screen.${i}`), step.screen);
      lines.push(`cp "${file(`screen.${i}`)}" "${file(`screen.${i}.tmp`)}"`, `mv "${file(`screen.${i}.tmp`)}" "${file("screen")}"`);
    }
    return lines.join("; ");
  });
  fs.writeFileSync(
    file("herdr"),
    `#!/bin/sh
echo "$*" >> "${file("log")}"
case "$1 $2" in
  "api snapshot") a=$(cat "${file("agent")}"); echo '{"result":{"snapshot":{"workspaces":[{"workspace_id":"w1A","label":"ALPHA","number":1}],"tabs":[],"panes":['"$a"'],"agents":['"$a"']}}}' ;;
  "agent list") echo '{"result":{"agents":['"$(cat "${file("agent")}")"']}}' ;;
  "agent get") echo '{"result":{"agent":'"$(cat "${file("agent")}")"'}}' ;;
  "pane read") cat "${file("screen")}" ;;
  "pane send-keys") ( ${steps.length > 0 ? steps.join("; ") : ":"} ) >/dev/null 2>&1 & ;;
esac
`,
    { mode: 0o755 }
  );
  const store = createSqliteEventStore(":memory:");
  cleanup.push(() => store.close());
  const herdr = makeHerdrAdapter({
    deskV1StateDir: dir,
    seatsDir: dir,
    scratchDir: dir,
    userName: "Alice",
    store,
    herdrBin: file("herdr"),
    homeDir: dir,
    permissionPostSendWaitMs: opts.waitMs,
  });
  await Effect.runPromise(herdr.readSnapshot(new Map()));
  return {
    herdr,
    keysSent: () =>
      fs
        .readFileSync(file("log"), "utf8")
        .split("\n")
        .filter((l) => l.startsWith("pane send-keys"))
        .map((l) => l.split(" ").slice(3).join(" ")),
    async answer(optionKey: string) {
      const start = performance.now();
      const res = await Effect.runPromise(
        herdr.respondPermission("w1A:p1", {
          optionKey,
          expectedPromptFingerprint: hashPermissionPromptFingerprint(
            normalizePermissionPromptFingerprint(opts.screen),
            seq === null ? "" : String(seq)
          )!,
          requestId: `answer-${optionKey}`,
        })
      );
      return { res, ms: performance.now() - start };
    },
    /** Sends are refused while Desk believes the pane still waits on a dialog. */
    async acceptsPrompts() {
      return (await Effect.runPromise(herdr.sendPrompt("w1A:p1", "hello", "after"))).delivered;
    },
  };
}

describe("confirming an answered approval", () => {
  it("returns as soon as the agent moved on, not after the full wait", async () => {
    const pane = await blockedPane({
      screen: DIALOG,
      waitMs: 3000,
      reaction: [{ afterMs: 60, status: "working", screen: WORKING }],
    });
    const { res, ms } = await pane.answer("1");
    expect(res.delivered).toBe(true);
    expect(ms).toBeLessThan(2000);
    expect(pane.keysSent()).toEqual(["enter"]);
    expect(await pane.acceptsPrompts()).toBe(true);
  });

  it("does not take a new state for an answer while the old dialog is still on screen", async () => {
    const pane = await blockedPane({
      screen: DIALOG,
      waitMs: 3000,
      reaction: [{ afterMs: 10, status: "working" }, { afterMs: 500, screen: WORKING }],
    });
    const { res, ms } = await pane.answer("1");
    expect(res.delivered).toBe(true);
    expect(ms).toBeGreaterThan(500);
    expect(await pane.acceptsPrompts()).toBe(true);
  });

  it("waits the full time before calling a prompt still blocked, and presses the fallback Enter only once", async () => {
    const pane = await blockedPane({
      screen: DIGIT_DIALOG,
      agent: "codex",
      waitMs: 400,
      reaction: [{ afterMs: 30, screen: DIGIT_HIGHLIGHTED }],
    });
    const { res, ms } = await pane.answer("1");
    expect(res.delivered).toBe(false);
    expect(res.stillBlocked).toBe(true);
    // One full wait before Enter is considered, one more before the verdict.
    expect(ms).toBeGreaterThan(800);
    expect(pane.keysSent()).toEqual(["1", "enter"]);
    expect(await pane.acceptsPrompts()).toBe(false);
  });

  it("never sends the fallback Enter once the digit alone was accepted late in the wait", async () => {
    const pane = await blockedPane({
      screen: DIGIT_DIALOG,
      agent: "codex",
      waitMs: 900,
      reaction: [{ afterMs: 30, screen: DIGIT_HIGHLIGHTED }, { afterMs: 400, status: "working", screen: WORKING }],
    });
    expect((await pane.answer("1")).res.delivered).toBe(true);
    expect(pane.keysSent()).toEqual(["1"]);
  });

  it("keeps the pane blocked when the next dialog follows the answered one", async () => {
    const pane = await blockedPane({
      screen: DIALOG,
      waitMs: 400,
      reaction: [{ afterMs: 30, status: "blocked", screen: NEXT_DIALOG }],
    });
    const { res, ms } = await pane.answer("1");
    expect(res.delivered).toBe(true);
    expect(ms).toBeGreaterThan(400);
    expect(pane.keysSent()).toEqual(["enter"]);
    expect(await pane.acceptsPrompts()).toBe(false);
  });

  it("waits the full time when Herdr reports no sequence number to compare", async () => {
    const pane = await blockedPane({
      screen: DIALOG,
      seq: null,
      waitMs: 400,
      reaction: [{ afterMs: 30, status: "working", seq: null, screen: WORKING }],
    });
    const { res, ms } = await pane.answer("1");
    expect(res.delivered).toBe(true);
    expect(ms).toBeGreaterThan(400);
  });

  it("looks again shortly after an answer, so a next dialog drawn late is not left to the poll", async () => {
    let handler!: (c: unknown) => Promise<number>;
    let refreshes = 0;
    registerPermissionRoutes({ post: (_path: string, h: typeof handler) => (handler = h) } as never, {
      portKind: "local",
      herdr: {
        respondPermission: () => Effect.succeed({ delivered: true, paneId: "w1A:p1" }),
        permissionPostSendWaitMs: 100,
      } as never,
      getSnapshot: () => ({ spaces: [], permissions: [] }) as unknown as DeskSnapshot,
      findPaneOwner: () => undefined,
      localUnlock: {} as never,
      triggerRefresh: () => void refreshes++,
    });
    const status = await handler({
      req: {
        param: () => "perm-w1A:p1-0123456789abcdef",
        header: () => undefined,
        json: async () => ({ paneId: "w1A:p1", responseText: "1", confirmed: true, requestId: "r1" }),
        raw: { headers: new Headers() },
      },
      get: () => undefined,
      header: () => undefined,
      json: (_body: unknown, code = 200) => code,
    });
    expect(status).toBe(200);
    expect(refreshes).toBe(1);
    await new Promise((r) => setTimeout(r, 300));
    expect(refreshes).toBe(2);
  });
});
