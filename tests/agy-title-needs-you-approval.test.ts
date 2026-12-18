import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  BLOCKED_BY_PERMISSION_ERROR,
  classifyVisibleDialog,
  createDeskServer,
  createSqliteEventStore,
  extractActiveDialogFallbackText,
  extractStructuredPromptOptions,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  redactSnapshotForRemote,
  REMOTE_REDACTED_PERMISSION_TEXT,
  resolveOptionSelection,
  resolvePermissionInput,
  titleSignalsNeedsAttention,
  type DeskServerHandle,
} from "@desk-v2/server";

// JND-122: agy 1.6.0 file-edit approvals that Herdr 0.9.5 reports as `idle`.

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

const NEEDS_YOU_TITLE = "⚑ 1 needs you · Antigravity CLI · Orient Command";
const PLAIN_TITLE = "Antigravity CLI · Orient Command";

const FILE_EDIT_DIALOG = [
  "shift+tab to auto-approve file edits",
  "Accept this file edit?",
  "> 1. Yes, accept this change",
  "  2. No, reject this change",
  "↑/↓ Navigate · f full diff · ctrl+r Review",
  "esc to cancel",
];

/** Exact bottom of the `nicki-mac` capture (2026-12-18 10:42 MST, `w2:p2`), with diff lines above. */
function fileEditScreen(diffLines: ReadonlyArray<string>, moreLines = 277): string {
  return [...diffLines, `… ${moreLines} more lines (f for full diff)`, ...FILE_EDIT_DIALOG].join("\n");
}

const PUBLIC_DIFF = [
  "● Edit packages/server/src/adapters/permissionKeys.ts",
  "  @@ -59,3 +59,4 @@",
  "  - const PROMPT_HEADER_RE =",
  "  + const PROMPT_HEADER_RE = buildHeader();",
  "  + // agy 1.6.0 approval headers",
];

const SSH_DIFF = [
  "● Edit ~/.ssh/config",
  "  @@ -1,2 +1,4 @@",
  "  + Host office-mini-cg",
  "  +   IdentityFile ~/.ssh/id_ed25519",
];

const ENV_DIFF = [
  "● Edit .env",
  "  @@ -1 +1,2 @@",
  "  + STRIPE_WEBHOOK_SECRET=whsec_live_abc123",
];

const IDLE_PROMPT_SCREEN = [
  "● Done. Updated 3 files and ran the checks.",
  "",
  "╭──────────────────────────────────────────────╮",
  "│ >                                            │",
  "╰──────────────────────────────────────────────╯",
  "  ? for shortcuts · Gemini 4 Neon XHigh",
].join("\n");

const PLACEHOLDER_PROMPT_SCREEN = [
  "● Done. Updated 3 files.",
  "> Ask anything",
  "  ? for shortcuts",
].join("\n");

const NUMBERED_PROSE_SCREEN = [
  "● Next steps:",
  "1. Run the suite on office-mini-cg",
  "2. Write the handover",
  ">",
].join("\n");

const ASK_QUESTION_SCREEN = [
  "● Which rollout should I use?",
  "> 1. Canary first",
  "  2. Full rollout",
  "  3. Other (type your answer)",
  "↑/↓ Navigate · enter to select · esc to cancel",
].join("\n");

const AFTER_EDIT_SCREEN = [
  "● Edited packages/server/src/adapters/permissionKeys.ts (+4 -1)",
  "● Running checks…",
  "╭──────────────────────────────────────────────╮",
  "│ >                                            │",
  "╰──────────────────────────────────────────────╯",
].join("\n");

describe("JND-122 unit: agy 1.6.0 title signal, dialog classification, options and key plans", () => {
  it("recognizes agy needs-you window titles (singular and plural) and ignores plain titles", () => {
    expect(titleSignalsNeedsAttention(NEEDS_YOU_TITLE)).toBe(true);
    expect(titleSignalsNeedsAttention("⚑ 3 need you · Antigravity CLI · ATHENA")).toBe(true);
    expect(titleSignalsNeedsAttention("2 needs you · Antigravity CLI")).toBe(true);
    expect(titleSignalsNeedsAttention(PLAIN_TITLE)).toBe(false);
    expect(titleSignalsNeedsAttention("COORDINATOR · idle")).toBe(false);
    expect(titleSignalsNeedsAttention("")).toBe(false);
    expect(titleSignalsNeedsAttention("⚑ 0 need you · Antigravity CLI")).toBe(false);
    expect(titleSignalsNeedsAttention("The plugin needs you to sign in")).toBe(false);
  });

  it("classifies the captured file-edit dialog as an approval and normal screens as no dialog", () => {
    expect(classifyVisibleDialog(fileEditScreen(PUBLIC_DIFF), "agy")).toBe("approval");
    expect(classifyVisibleDialog(IDLE_PROMPT_SCREEN, "agy")).toBeNull();
    expect(classifyVisibleDialog(PLACEHOLDER_PROMPT_SCREEN, "agy")).toBeNull();
    expect(classifyVisibleDialog(NUMBERED_PROSE_SCREEN, "agy")).toBeNull();
    expect(classifyVisibleDialog(AFTER_EDIT_SCREEN, "agy")).toBeNull();
    expect(classifyVisibleDialog(ASK_QUESTION_SCREEN, "agy")).toBe("input");
  });

  it.each([
    ["Allow calling this tool?", "  mcp linear.create_issue", "Yes, allow once", "No, deny permission"],
    ["Allow access to this file?", "  docs/plan.md", "Yes, allow once", "No, deny access"],
    ["Allow creation of this file?", "  docs/new.md", "Yes, allow creation", "No, deny creation"],
    ["Allow access to this URL?", "  https://example.com/a", "Yes, allow once", "No, deny access"],
    ["Run this command?", "  pnpm test", "Yes, allow once", "No, deny"],
    ["Grant requested permission?", "  camera", "Yes, allow once", "No, deny permission"],
    ["Allow sandbox bypass for command execution?", "  brew install jq", "Yes, allow once", "No, deny"],
  ])("classifies agy 1.6.0 '%s' as an approval and cuts the snippet at its header", (header, detail, yes, no) => {
    const screen = [
      "● Earlier transcript line that must not leak",
      "  some unrelated scrollback",
      header,
      detail,
      `> 1. ${yes}`,
      `  2. ${no}`,
      "↑/↓ Navigate · esc to cancel",
    ].join("\n");
    expect(classifyVisibleDialog(screen, "agy")).toBe("approval");
    const snippet = extractActiveDialogFallbackText(screen, "fallback");
    expect(snippet?.split("\n")[0]).toBe(header);
    expect(snippet).not.toContain("scrollback");
  });

  it("parses exactly two structured options from the captured screen", () => {
    expect(extractStructuredPromptOptions(fileEditScreen(PUBLIC_DIFF), "agy")).toEqual({
      options: [
        { key: "1", label: "Yes, accept this change", selected: true },
        { key: "2", label: "No, reject this change", selected: false },
      ],
      allowOther: false,
    });
  });

  it("cuts the snippet at 'Accept this file edit?' so no diff lines or sealed paths leak", () => {
    const expected = "Accept this file edit?\n> 1. Yes, accept this change\n2. No, reject this change";
    expect(extractActiveDialogFallbackText(fileEditScreen(PUBLIC_DIFF), "fallback")).toBe(expected);
    const sshSnippet = extractActiveDialogFallbackText(fileEditScreen(SSH_DIFF, 12), "fallback");
    expect(sshSnippet).toBe(expected);
    expect(sshSnippet).not.toContain(".ssh");
  });

  it("plans allow as Enter on the highlighted accept and deny as the numbered reject (Esc is disabled during agy file edits)", () => {
    const screen = fileEditScreen(PUBLIC_DIFF);
    expect(resolvePermissionInput({ responseText: "allow_once", visibleText: screen, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["enter"],
    });
    expect(resolvePermissionInput({ responseText: "deny", visibleText: screen, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_deny",
      text: "",
      keys: ["down", "enter"],
    });
    expect(resolveOptionSelection({ optionKey: "1", visibleText: screen, agent: "agy" })).toMatchObject({
      ok: true,
      keys: ["enter"],
    });
    expect(resolveOptionSelection({ optionKey: "2", visibleText: screen, agent: "agy" })).toMatchObject({
      ok: true,
      keys: ["down", "enter"],
    });
    expect(resolveOptionSelection({ optionKey: "n", visibleText: screen, agent: "agy" })).toMatchObject({
      ok: true,
      keys: ["down", "enter"],
    });
  });

  it("finds the reject option by label when accept-edits mode adds an extra choice", () => {
    const screen = [
      "Accept this file edit?",
      "> 1. Yes, accept this change",
      "  2. Yes, and allow edits outside the workspace this session",
      "  3. No, reject this change",
      "↑/↓ Navigate · f full diff · ctrl+r Review",
      "esc to cancel",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "deny", visibleText: screen, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_deny",
      text: "",
      keys: ["down", "down", "enter"],
    });
  });

  it("keeps Esc for deny on non-file-review menus (unchanged behaviour)", () => {
    const claudeMenu = [
      "Bash command",
      "  git diff --stat",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. Yes, and don't ask again for git diff commands",
      "  3. No",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "deny", visibleText: claudeMenu, agent: "claude" })).toMatchObject({
      ok: true,
      keys: ["esc"],
    });
  });
});

// ---------------------------------------------------------------------------------------------
// End-to-end through a fake `herdr` binary
// ---------------------------------------------------------------------------------------------

interface FakeState {
  status: string;
  title: string;
  screens: string[];
  readIndex: number;
  behavior?: "dismiss_on_enter" | "stay";
}

function makeFakeHerdr(dir: string, logPath: string, statePath: string): string {
  const bin = path.join(dir, "fake-herdr-agy.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");
const load = () => JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));
const save = (s) => fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(s));
const pane = (st) => ({ pane_id: "wF1:p2", workspace_id: "wF1", tab_id: "wF1:t1", agent: "agy", agent_status: st.status, state_change_seq: 7, focused: true, cwd: "/Users/alice/Code/aurora", tokens: { role: "coordinator" }, title: st.title });
if (args[0] === "api" && args[1] === "snapshot") {
  const st = load();
  console.log(JSON.stringify({ result: { snapshot: {
    workspaces: [{ workspace_id: "wF1", label: "AURORA RESEARCH", number: 1, focused: true, agent_status: st.status, pane_count: 1, tab_count: 1 }],
    tabs: [{ workspace_id: "wF1", tab_id: "wF1:t1", label: "command" }],
    panes: [pane(st)],
    agents: [pane(st)],
  } } }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "list") {
  console.log(JSON.stringify({ result: { agents: [pane(load())] } }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "get") {
  const st = load();
  console.log(JSON.stringify({ result: { agent: { pane_id: args[2], agent: "agy", agent_status: st.status, state_change_seq: 7 } } }));
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "read") {
  const st = load();
  console.log(st.screens[Math.min(st.readIndex, st.screens.length - 1)] || "");
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "send-keys") {
  const st = load();
  if (st.behavior === "dismiss_on_enter" && args.slice(3).includes("enter")) {
    st.readIndex = st.screens.length - 1;
  }
  save(st);
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "prompt") process.exit(0);
process.exit(1);
`,
    { mode: 0o700 }
  );
  fs.chmodSync(bin, 0o700);
  return bin;
}

async function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

async function startScenario(initial: FakeState) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-jnd122-"));
  cleanupHandles.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logPath = path.join(dir, "calls.jsonl");
  const statePath = path.join(dir, "state.json");
  fs.writeFileSync(statePath, JSON.stringify(initial));
  const fakeHerdr = makeFakeHerdr(dir, logPath, statePath);

  const store = createSqliteEventStore(":memory:");
  const cfg = await Effect.runPromise(
    loadConfig({ port: 0, stateDir: dir, deskV1StateDir: dir, seatsDir: dir, scratchDir: dir })
  );
  const herdr = makeHerdrAdapter({
    deskV1StateDir: dir,
    seatsDir: dir,
    scratchDir: dir,
    userName: "Alice",
    store,
    herdrBin: fakeHerdr,
    permissionPostSendWaitMs: 0,
  });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: dir, store, fixtureDecisions: [] });
  const rollover = makeRolloverAdapter({ seatsDir: dir, store, fixtureMode: true });
  let srvRef: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    getSnapshot: () => srvRef!.getSnapshot(),
    herdr,
    askJake,
  });
  const pre = http.createServer();
  const port = await listenServer(pre);
  await new Promise<void>((r) => pre.close(() => r()));
  const guard = makeSecurityGuard({ localPort: port, devOrigins: [], tailnet: cfg.tailnet });
  const srv = createDeskServer(
    { cfg: { ...cfg, port }, guard, store, herdr, askJake, rollover, voice },
    { portKind: "local", pollMs: 0 }
  );
  srvRef = srv;
  await srv.refreshSnapshot();
  await new Promise<void>((resolve, reject) => {
    srv.server.once("error", reject);
    srv.server.listen(port, "127.0.0.1", () => resolve());
  });
  cleanupHandles.push(async () => {
    await srv.close();
    store.close();
  });

  const calls = (): string[][] =>
    fs.existsSync(logPath)
      ? fs
          .readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as string[])
      : [];
  const base = `http://127.0.0.1:${port}`;
  const post = (url: string, body: unknown) =>
    fetch(`${base}${url}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify(body),
    });
  return { srv, calls, post };
}

describe("JND-122 e2e: Herdr reports idle while agy shows 'Accept this file edit?'", () => {
  it.each(["idle", "working"])(
    "promotes the pane to blocked, emits one structured approval card, and blocks sendPrompt (Herdr status %s)",
    async (herdrStatus) => {
      const { srv, calls, post } = await startScenario({
        status: herdrStatus,
        title: NEEDS_YOU_TITLE,
        screens: [fileEditScreen(PUBLIC_DIFF)],
        readIndex: 0,
      });
      const snap = srv.getSnapshot();
      expect(snap.permissions).toHaveLength(1);
      const perm = snap.permissions[0]!;
      expect(perm.paneId).toBe("wF1:p2");
      expect(perm.agent).toBe("agy");
      expect(perm.kind).toBe("approval");
      expect(perm.local).toBe(false);
      expect(perm.options).toEqual([
        { key: "1", label: "Yes, accept this change", selected: true },
        { key: "2", label: "No, reject this change", selected: false },
      ]);
      expect(perm.allowOther).toBe(false);
      expect(perm.promptText).toBe(
        "Accept this file edit?\n> 1. Yes, accept this change\n2. No, reject this change"
      );
      expect(perm.id).toMatch(/^perm-wF1:p2-[0-9a-f]{12}$/);

      const space = snap.spaces.find((s) => s.workspaceId === "wF1")!;
      expect(space.status).toBe("blocked");
      expect(space.blockedCount).toBe(1);
      expect(space.panes.find((p) => p.paneId === "wF1:p2")?.status).toBe("blocked");

      const res = await post("/api/send", { paneId: "wF1:p2", text: "keep going", requestId: "jnd122-send-1" });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        delivered: false,
        blockedByPermission: true,
        reason: "blocked_by_permission",
        error: BLOCKED_BY_PERMISSION_ERROR,
      });
      expect(calls().some((c) => c[0] === "agent" && c[1] === "prompt")).toBe(false);
    }
  );

  it.each([
    ["normal agy prompt box", IDLE_PROMPT_SCREEN],
    ["placeholder prompt line", PLACEHOLDER_PROMPT_SCREEN],
    ["numbered prose list", NUMBERED_PROSE_SCREEN],
  ])("leaves a stale needs-you title idle with no card when the screen shows a %s", async (_label, screen) => {
    const { srv, calls, post } = await startScenario({
      status: "idle",
      title: NEEDS_YOU_TITLE,
      screens: [screen],
      readIndex: 0,
    });
    const snap = srv.getSnapshot();
    expect(snap.permissions).toEqual([]);
    const space = snap.spaces.find((s) => s.workspaceId === "wF1")!;
    expect(space.status).toBe("idle");
    expect(space.blockedCount).toBe(0);
    expect(space.panes[0]?.status).toBe("idle");

    const res = await post("/api/send", { paneId: "wF1:p2", text: "next task", requestId: "jnd122-send-2" });
    expect(res.status).toBe(200);
    expect(calls().some((c) => c[0] === "agent" && c[1] === "prompt")).toBe(true);
  });

  it("does not probe idle panes whose title carries no needs-you signal", async () => {
    const { srv, calls } = await startScenario({
      status: "idle",
      title: PLAIN_TITLE,
      screens: [fileEditScreen(PUBLIC_DIFF)],
      readIndex: 0,
    });
    expect(srv.getSnapshot().permissions).toEqual([]);
    expect(calls().some((c) => c[0] === "pane" && c[1] === "read")).toBe(false);
  });

  it("re-reads a stale-title pane at most once per cache window across back-to-back snapshots", async () => {
    const { srv, calls } = await startScenario({
      status: "idle",
      title: NEEDS_YOU_TITLE,
      screens: [IDLE_PROMPT_SCREEN],
      readIndex: 0,
    });
    const reads = () => calls().filter((c) => c[0] === "pane" && c[1] === "read").length;
    const before = reads();
    expect(before).toBeGreaterThanOrEqual(1);
    await srv.refreshSnapshot();
    await srv.refreshSnapshot();
    expect(reads()).toBe(before);
  });

  it("promotes an agy ask_question menu behind a needs-you title as a waiting input card", async () => {
    const { srv, post } = await startScenario({
      status: "idle",
      title: "⚑ 1 needs you · Antigravity CLI · ATHENA",
      screens: [ASK_QUESTION_SCREEN],
      readIndex: 0,
    });
    const snap = srv.getSnapshot();
    expect(snap.permissions).toHaveLength(1);
    expect(snap.permissions[0]!.kind).toBe("input");
    const space = snap.spaces.find((s) => s.workspaceId === "wF1")!;
    expect(space.status).toBe("waiting");
    expect(space.blockedCount).toBe(1);
    const res = await post("/api/send", { paneId: "wF1:p2", text: "canary", requestId: "jnd122-send-3" });
    expect(res.status).toBe(409);
  });

  it.each([
    ["allow (semantic)", { action: "allow" }, ["enter"]],
    ["option 1 (accept)", { action: "option", optionKey: "1" }, ["enter"]],
    ["deny (semantic)", { action: "deny" }, ["down", "enter"]],
    ["option 2 (reject)", { action: "option", optionKey: "2" }, ["down", "enter"]],
  ])(
    "responds with %s while Herdr reports idle before and after, and verifies dismissal from the screen",
    async (_label, body, expectedKeys) => {
      const { srv, calls, post } = await startScenario({
        status: "idle",
        title: NEEDS_YOU_TITLE,
        screens: [fileEditScreen(PUBLIC_DIFF), AFTER_EDIT_SCREEN],
        readIndex: 0,
        behavior: "dismiss_on_enter",
      });
      const permId = srv.getSnapshot().permissions[0]!.id;
      const res = await post(`/api/permissions/${encodeURIComponent(permId)}/respond`, {
        ...body,
        requestId: `jnd122-respond-${expectedKeys.join("-")}-${body.action}`,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ delivered: true, paneId: "wF1:p2", sentKeys: expectedKeys });
      const sent = calls().filter((c) => c[0] === "pane" && c[1] === "send-keys");
      expect(sent).toEqual([["pane", "send-keys", "wF1:p2", ...expectedKeys]]);
      expect(sent.flat()).not.toContain("esc");

      // Dismissal verified -> chat send is no longer blocked
      const sendRes = await post("/api/send", { paneId: "wF1:p2", text: "thanks", requestId: `jnd122-after-${body.action}-${expectedKeys.length}` });
      expect(sendRes.status).toBe(200);

      // Next snapshot: stale title remains but the screen is clear -> no card, idle
      await srv.refreshSnapshot();
      const snap = srv.getSnapshot();
      expect(snap.permissions).toEqual([]);
      expect(snap.spaces.find((s) => s.workspaceId === "wF1")!.status).toBe("idle");
    }
  );

  it("reports still-blocked (not delivered) when the edit dialog does not dismiss", async () => {
    const { srv, post } = await startScenario({
      status: "idle",
      title: NEEDS_YOU_TITLE,
      screens: [fileEditScreen(PUBLIC_DIFF)],
      readIndex: 0,
      behavior: "stay",
    });
    const permId = srv.getSnapshot().permissions[0]!.id;
    const res = await post(`/api/permissions/${encodeURIComponent(permId)}/respond`, {
      action: "deny",
      requestId: "jnd122-stay",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ delivered: false, stillBlocked: true });
    const sendRes = await post("/api/send", { paneId: "wF1:p2", text: "hello", requestId: "jnd122-stay-send" });
    expect(sendRes.status).toBe(409);
  });

  it.each([
    ["~/.ssh path", SSH_DIFF],
    [".env path", ENV_DIFF],
  ])("marks the card local and redacts it remotely when the diff above names a sealed %s", async (_label, diff) => {
    const { srv } = await startScenario({
      status: "idle",
      title: NEEDS_YOU_TITLE,
      screens: [fileEditScreen(diff, 9)],
      readIndex: 0,
    });
    const snap = srv.getSnapshot();
    expect(snap.permissions).toHaveLength(1);
    const perm = snap.permissions[0]!;
    expect(perm.local).toBe(true);
    expect(perm.promptText).not.toMatch(/\.ssh|\.env|whsec_|IdentityFile/);

    const remote = redactSnapshotForRemote(snap);
    const remotePerm = remote.permissions[0]!;
    expect(remotePerm.promptText).toBe(REMOTE_REDACTED_PERMISSION_TEXT);
    expect(remotePerm.options).toEqual([]);
    expect(remotePerm.id).toBe("perm-private-wF1:p2");
    expect(JSON.stringify(remote.permissions)).not.toMatch(/\.ssh|\.env|whsec_/);
  });
});

describe("JND-122 review round 1 hardening", () => {
  it("keeps the card local when a sealed path sits at the top of a long diff with trailing blank rows", async () => {
    const longDiff = ["● Edit ~/.ssh/config", ...Array.from({ length: 60 }, (_, i) => `  + line ${i} of the new config`)];
    const screen = `${fileEditScreen(longDiff, 3)}\n\n\n\n\n`;
    const { srv } = await startScenario({ status: "idle", title: NEEDS_YOU_TITLE, screens: [screen], readIndex: 0 });
    const perm = srv.getSnapshot().permissions[0]!;
    expect(perm.local).toBe(true);
    expect(perm.promptText).not.toContain(".ssh");
  });

  it.each([
    [
      "approval phrase in prose above a numbered list",
      ["● Do you want to proceed with these two fixes?", "1. Tighten the parser", "2. Add the test", ">"],
    ],
    ["[y/N] in earlier command output", ["● Ran installer: Continue? [y/N] y", "● Installed 3 packages.", ">"]],
  ])("does not classify %s as a dialog", (_label, lines) => {
    expect(classifyVisibleDialog(lines.join("\n"), "agy")).toBeNull();
  });

  it("still classifies a bare [y/N] prompt on the last line as an approval", () => {
    expect(classifyVisibleDialog("● Overwrite generated file?\nProceed? [y/N]", "agy")).toBe("approval");
  });

  it("scopes the Esc-disabled reject plan to the active dialog, not older scrollback", () => {
    const screen = [
      "● Earlier: Accept this file edit? (answered)",
      ...ASK_QUESTION_SCREEN.split("\n"),
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "deny", visibleText: screen, agent: "agy" })).toMatchObject({
      ok: true,
      keys: ["esc"],
    });
  });

  it("never lets an agy question inside an indented command hide the real command context", () => {
    const screen = [
      "Bash command",
      "  curl -X DELETE https://api.example.com/prod",
      "  Allow access to this URL?",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    const snippet = extractActiveDialogFallbackText(screen, "fallback") ?? "";
    expect(snippet.split("\n")[0]).toBe("Bash command");
    expect(snippet).toContain("curl -X DELETE");
  });

  it("cuts at an agy question rendered with indentation directly above its options", () => {
    const screen = [
      "  + secret diff line",
      "  Accept this file edit?",
      "  > 1. Yes, accept this change",
      "    2. No, reject this change",
      "  ↑/↓ Navigate · f full diff · ctrl+r Review",
    ].join("\n");
    const snippet = extractActiveDialogFallbackText(screen, "fallback") ?? "";
    expect(snippet.split("\n")[0]).toBe("Accept this file edit?");
    expect(snippet).not.toContain("secret diff line");
  });
});

describe("JND-122 review round 2 hardening", () => {
  it("selects the reject option on a file-creation review when the cursor sits on option 2", () => {
    const screen = [
      "Allow creation of this file?",
      "  docs/new.md",
      "  1. Yes, allow creation",
      "> 2. No, deny creation",
      "↑/↓ Navigate · f full diff",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "deny", visibleText: screen, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_deny",
      text: "",
      keys: ["enter"],
    });
  });
});
