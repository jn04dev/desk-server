import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { SendPromptResponse, type Space } from "@desk-v2/schema";
import {
  buildDemoFixture,
  createDeskServer,
  createNativeCliController,
  createSqliteEventStore,
  defaultNativeCliConfig,
  isDigitFallbackEnterSafe,
  isRouterAgyPane,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  normalizePermissionPromptFingerprint,
  parseAgentGetInfo,
  resolveOptionSelection,
  resolvePermissionInput,
  ROUTER_AGY_VOICE_ERROR,
  spaceKey,
  STILL_BLOCKED_PERMISSION_ERROR,
  validateNativeCliTarget,
  type DeskServerHandle,
  type NativeCliExecDeps,
  type VoiceConfig,
} from "@desk-v2/server";
import { removeStandInDir } from "./support/deskOverHerdr.js";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

async function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function makeStatefulFakeHerdr(opts: {
  readonly dir: string;
  readonly logPath: string;
  readonly statePath: string;
}): string {
  const fakeHerdr = path.join(opts.dir, "fake-herdr-stateful.mjs");
  fs.writeFileSync(
    fakeHerdr,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const logPath = ${JSON.stringify(opts.logPath)};
const statePath = ${JSON.stringify(opts.statePath)};
fs.appendFileSync(logPath, JSON.stringify(args) + "\\n");

const loadState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const saveState = (s) => {
  fs.writeFileSync(statePath + ".stub", JSON.stringify(s));
  fs.renameSync(statePath + ".stub", statePath);
};

if (args[0] === "api" && args[1] === "snapshot") {
  const st = loadState();
  console.log(JSON.stringify({
    result: {
      snapshot: {
        workspaces: [
          { workspace_id: "wF1", label: "AURORA RESEARCH", number: 1, focused: true, agent_status: st.status, pane_count: 1, tab_count: 1 }
        ],
        tabs: [
          { workspace_id: "wF1", tab_id: "wF1:t1", label: "aurora-lead" }
        ],
        panes: [
          { pane_id: "wF1:p1", workspace_id: "wF1", tab_id: "wF1:t1", agent: st.agent || "claude", agent_status: st.status, state_change_seq: 7, focused: true, cwd: "/Users/alice/Code/aurora", tokens: { role: "coordinator" }, title: "AURORA" }
        ],
        agents: [
          { pane_id: "wF1:p1", agent: st.agent || "claude", agent_status: st.status, state_change_seq: 7, tokens: { role: "coordinator" }, title: "AURORA" }
        ]
      }
    }
  }));
  process.exit(0);
}

if (args[0] === "agent" && args[1] === "list") {
  const st = loadState();
  console.log(JSON.stringify({
    result: {
      agents: [
        { pane_id: "wF1:p1", agent: st.agent || "claude", agent_status: st.status, state_change_seq: 7, tokens: { role: "coordinator" } }
      ]
    }
  }));
  process.exit(0);
}

if (args[0] === "agent" && args[1] === "get") {
  const st = loadState();
  if (st.failAgentGet) {
    process.exit(1);
  }
  console.log(JSON.stringify({
    id: "cli:agent:get",
    type: "agent_info",
    result: {
      agent: { pane_id: args[2], agent: st.agent || "claude", agent_status: st.status, state_change_seq: 7 }
    }
  }));
  process.exit(0);
}

if (args[0] === "pane" && args[1] === "read") {
  const st = loadState();
  const idx = Math.min(st.readIndex || 0, st.screens.length - 1);
  console.log(st.screens[idx] || "");
  if (st.advanceScreenOnRead && st.readIndex + 1 < st.screens.length) {
    st.readIndex += 1;
    saveState(st);
  }
  process.exit(0);
}

if (args[0] === "pane" && args[1] === "send-keys") {
  const st = loadState();
  const sent = args.slice(3);
  st.sendCount = (st.sendCount || 0) + 1;
  if (st.behavior === "clear_on_enter" && sent.includes("enter")) {
    st.status = "working";
    st.readIndex = st.screens.length - 1;
  } else if (st.behavior === "highlight_then_clear_on_enter") {
    if (sent.includes("enter")) {
      st.status = "working";
      st.readIndex = st.screens.length - 1;
    } else {
      st.status = "blocked";
      st.readIndex = Math.min(1, st.screens.length - 1);
    }
  } else if (st.behavior === "clear_on_second_send" && st.sendCount >= 2 && sent.includes("enter")) {
    st.status = "working";
    st.readIndex = st.screens.length - 1;
  } else if (st.behavior === "switch_to_followup") {
    st.status = "blocked";
    st.readIndex = Math.min(1, st.screens.length - 1);
  } else if (st.behavior === "stay_blocked") {
    st.status = "blocked";
  }
  saveState(st);
  process.exit(0);
}

if (args[0] === "agent" && args[1] === "prompt") {
  process.exit(0);
}

process.exit(1);
`,
    { mode: 0o700 }
  );
  fs.chmodSync(fakeHerdr, 0o700);
  return fakeHerdr;
}

describe("Fix 1: Reliable Permission Confirmation (resolveOptionSelection + post-send verification)", () => {
  const claudePromptMenu = [
    "Bash command",
    "  git diff --stat",
    "Do you want to proceed?",
    "❯ 1. Yes",
    "  2. Yes, and don't ask again for git diff commands",
    "  3. No",
    "Enter to confirm · Esc to cancel",
  ].join("\n");

  const unhighlightedCodexMenu = [
    "Would you like to run the following command?",
    "  pnpm test",
    "1) Yes, proceed (y)",
    "2) Yes, and don't ask again for commands that start with pnpm (p)",
    "3) No, and tell Codex what to do differently (esc)",
  ].join("\n");

  it("maps highlighted option 1 to enter, non-highlighted options with cursor to up/down + enter, and unhighlighted options to bare digit", () => {
    // Highlighted option 1 -> ["enter"] directly (never bare ["1"])
    expect(
      resolveOptionSelection({ optionKey: "1", visibleText: claudePromptMenu, agent: "claude" })
    ).toEqual({
      ok: true,
      mode: "tui_option",
      text: "",
      keys: ["enter"],
    });

    // Non-highlighted option 2 with cursor on 1 -> ["down", "enter"]
    expect(
      resolveOptionSelection({ optionKey: "2", visibleText: claudePromptMenu, agent: "claude" })
    ).toEqual({
      ok: true,
      mode: "tui_option",
      text: "",
      keys: ["down", "enter"],
    });

    // Non-highlighted option 3 with cursor on 1 -> ["down", "down", "enter"]
    expect(
      resolveOptionSelection({ optionKey: "3", visibleText: claudePromptMenu, agent: "claude" })
    ).toEqual({
      ok: true,
      mode: "tui_option",
      text: "",
      keys: ["down", "down", "enter"],
    });

    // Shifted cursor on option 3 selecting option 1 -> ["up", "up", "enter"]
    const cursorOn3 = claudePromptMenu
      .replace("❯ 1. Yes", "  1. Yes")
      .replace("  3. No", "❯ 3. No");
    expect(resolveOptionSelection({ optionKey: "1", visibleText: cursorOn3, agent: "claude" })).toEqual({
      ok: true,
      mode: "tui_option",
      text: "",
      keys: ["up", "up", "enter"],
    });

    // Unhighlighted numbered menu -> sends bare digit [key]
    expect(
      resolveOptionSelection({ optionKey: "1", visibleText: unhighlightedCodexMenu, agent: "codex" })
    ).toEqual({
      ok: true,
      mode: "tui_option",
      text: "",
      keys: ["1"],
    });
    expect(
      resolveOptionSelection({ optionKey: "2", visibleText: unhighlightedCodexMenu, agent: "codex" })
    ).toEqual({
      ok: true,
      mode: "tui_option",
      text: "",
      keys: ["2"],
    });

    // Unnumbered cursor menu via resolvePermissionInput numeric digit navigates safely (never bare digit)
    const trustMenu = [
      "Do you trust the contents of this folder?",
      "> Yes, I trust this folder",
      "  No, exit",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "2", visibleText: trustMenu, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_choice",
      text: "",
      keys: ["down", "enter"],
    });
  });

  it("normalizes prompt fingerprints accurately, parses herdr agent get, and guards fallback enter against wrong-option confirmation", () => {
    const screenWithClock1 = `${claudePromptMenu}\nClaude Opus 4.6 · 18% ctx · 0:04`;
    const screenWithClock2 = `${claudePromptMenu}\nClaude Opus 4.6 · 18% ctx · 0:05`;
    expect(normalizePermissionPromptFingerprint(screenWithClock1)).toBe(
      normalizePermissionPromptFingerprint(screenWithClock2)
    );

    // Different command above identical "Do you want to proceed?" MUST produce a different fingerprint,
    // even when a multi-line wrapped command spans >15 lines
    const followupPrompt = claudePromptMenu.replace("git diff --stat", "rm -rf /tmp/staging");
    expect(normalizePermissionPromptFingerprint(followupPrompt)).not.toBe(
      normalizePermissionPromptFingerprint(claudePromptMenu)
    );
    const wrappedTail = Array.from({ length: 16 }, (_, idx) => `  --arg-${idx}=shared-value`).join("\n");
    const longPromptA = `Bash command\n  deploy-staging --target=alpha\n${wrappedTail}\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEnter to confirm`;
    const longPromptB = `Bash command\n  deploy-staging --target=prod\n${wrappedTail}\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEnter to confirm`;
    expect(normalizePermissionPromptFingerprint(longPromptA)).not.toBe(
      normalizePermissionPromptFingerprint(longPromptB)
    );

    // Parses real Herdr `agent get` shape
    expect(
      parseAgentGetInfo(
        JSON.stringify({
          id: "cli:agent:get",
          result: { agent: { pane_id: "wF1:p1", agent: "claude", agent_status: "blocked" } },
          type: "agent_info",
        })
      ).status
    ).toBe("blocked");
    expect(
      parseAgentGetInfo(JSON.stringify({ result: { agent: { agent_status: "done" } } })).status
    ).toBe("idle");
    expect(parseAgentGetInfo("not-json").status).toBeNull();

    // Fallback enter safety: strictly fail-closed unless post-send screen explicitly highlights the exact chosen non-deny digit
    expect(isDigitFallbackEnterSafe("1", unhighlightedCodexMenu, "codex")).toBe(false);
    expect(isDigitFallbackEnterSafe("2", unhighlightedCodexMenu, "codex")).toBe(false);
    expect(isDigitFallbackEnterSafe("3", unhighlightedCodexMenu, "codex")).toBe(false);
    expect(isDigitFallbackEnterSafe("1", claudePromptMenu, "claude")).toBe(true);
    expect(isDigitFallbackEnterSafe("3", claudePromptMenu, "claude")).toBe(false);
    expect(
      isDigitFallbackEnterSafe(
        "3",
        claudePromptMenu.replace("❯ 1. Yes", "  1. Yes").replace("  3. No", "❯ 3. No"),
        "claude"
      )
    ).toBe(false);
    expect(isDigitFallbackEnterSafe("9", unhighlightedCodexMenu, "codex")).toBe(false);
    expect(
      isDigitFallbackEnterSafe("3", "Custom dialog\n◆ Yes, approve\n  No, reject\nEnter to confirm", "claude")
    ).toBe(false);
    expect(isDigitFallbackEnterSafe("1", "Waiting for confirmation...", "agy")).toBe(false);

    // Non-contiguous numbered options (e.g. missing option 2) MUST NOT miscount arrow delta
    const gappedMenu = [
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  3. No",
      "Enter to confirm",
    ].join("\n");
    expect(resolveOptionSelection({ optionKey: "3", visibleText: gappedMenu, agent: "claude" })).toEqual({
      ok: true,
      mode: "tui_option",
      text: "",
      keys: ["3"],
    });

    // SendPromptResponse schema accepts both legacy responses and stillBlocked: true
    expect(
      Schema.decodeUnknownSync(SendPromptResponse)({ delivered: true, paneId: "wF1:p1" })
    ).toEqual({ delivered: true, paneId: "wF1:p1" });
    expect(
      Schema.decodeUnknownSync(SendPromptResponse)({
        delivered: false,
        paneId: "wF1:p1",
        stillBlocked: true,
        sentKeys: ["enter"],
        mode: "tui_option",
        error: STILL_BLOCKED_PERMISSION_ERROR,
      }).stillBlocked
    ).toBe(true);
  });

  it("verifies post-send state: unhighlighted digit + identical fingerprint sends ONE fallback enter, changed fingerprint skips fallback, and still-blocked keeps blockedPermissionPaneIds and returns 409", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-perm-verify-"));
    cleanupHandles.push(() => removeStandInDir(tmpDir));

    const logPath = path.join(tmpDir, "calls.jsonl");
    const statePath = path.join(tmpDir, "state.json");
    const fakeHerdr = makeStatefulFakeHerdr({ dir: tmpDir, logPath, statePath });

    const readSendKeysCalls = (): string[][] =>
      fs.existsSync(logPath)
        ? fs
            .readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as string[])
            .filter((c) => c[0] === "pane" && c[1] === "send-keys")
        : [];

    const runScenario = async (initialState: Record<string, unknown>) => {
      if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
      // Swapped in whole: an earlier server's background refresh may still be reading. Half a file
      // fails that read, and its server then refuses the pane (400) until another read succeeds.
      fs.writeFileSync(`${statePath}.test`, JSON.stringify(initialState));
      fs.renameSync(`${statePath}.test`, statePath);
      const store = createSqliteEventStore(":memory:");
      const cfg = await Effect.runPromise(loadConfig({ port: 0 }));
      const herdr = makeHerdrAdapter({
        deskV1StateDir: tmpDir,
        seatsDir: tmpDir,
        scratchDir: tmpDir,
        userName: "Alice",
        store,
        herdrBin: fakeHerdr,
        permissionPostSendWaitMs: 0,
      });
      const askJake = makeAskJakeAdapter({ deskV1StateDir: tmpDir, store, fixtureDecisions: [] });
      const rollover = makeRolloverAdapter({ seatsDir: tmpDir, store, fixtureMode: true });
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
      const snap = srv.getSnapshot();
      const permId = snap.permissions[0]?.id ?? "perm-wF1:p1";
      return { base: `http://127.0.0.1:${port}`, herdr, permId };
    };

    // 1) Digit moves highlight visibly onto option 1 (same prompt fingerprint) -> sends ONE "enter" fallback and succeeds
    const highlightedCodex1 = unhighlightedCodexMenu.replace("1) Yes, proceed (y)", "❯ 1) Yes, proceed (y)");
    const s1 = await runScenario({
      agent: "codex",
      status: "blocked",
      behavior: "highlight_then_clear_on_enter",
      readIndex: 0,
      screens: [`${unhighlightedCodexMenu}\nCodex · 0:04`, `${highlightedCodex1}\nCodex · 0:05`, "Running pnpm test..."],
    });
    const r1 = await fetch(`${s1.base}/api/permissions/${encodeURIComponent(s1.permId)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s1.base },
      body: JSON.stringify({ action: "option", optionKey: "1", requestId: "fb-enter-1" }),
    });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({
      delivered: true,
      paneId: "wF1:p1",
      sentKeys: ["1", "enter"],
      mode: "tui_option",
    });
    expect(readSendKeysCalls()).toEqual([
      ["pane", "send-keys", "wF1:p1", "1"],
      ["pane", "send-keys", "wF1:p1", "enter"],
    ]);

    // 1b) Unhighlighted menu where digit "1" produces NO visible highlight -> fail-closed 409, NO blind fallback "enter"
    const s1b = await runScenario({
      agent: "codex",
      status: "blocked",
      behavior: "stay_blocked",
      readIndex: 0,
      screens: [unhighlightedCodexMenu],
    });
    const r1b = await fetch(`${s1b.base}/api/permissions/${encodeURIComponent(s1b.permId)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s1b.base },
      body: JSON.stringify({ action: "option", optionKey: "1", requestId: "unhighlighted-opt-1-ignored" }),
    });
    expect(r1b.status).toBe(409);
    expect(await r1b.json()).toMatchObject({
      delivered: false,
      stillBlocked: true,
      sentKeys: ["1"],
    });
    expect(readSendKeysCalls()).toEqual([["pane", "send-keys", "wF1:p1", "1"]]);

    // 2) Unhighlighted digit + CHANGED fingerprint (immediate follow-up prompt) -> NO fallback "enter"!
    const followupCodex = unhighlightedCodexMenu.replace("pnpm test", "git push --force");
    const s2 = await runScenario({
      agent: "codex",
      status: "blocked",
      behavior: "switch_to_followup",
      readIndex: 0,
      screens: [unhighlightedCodexMenu, followupCodex],
    });
    const r2 = await fetch(`${s2.base}/api/permissions/${encodeURIComponent(s2.permId)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s2.base },
      body: JSON.stringify({ action: "option", optionKey: "1", requestId: "changed-fp-1" }),
    });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({
      delivered: true,
      paneId: "wF1:p1",
      sentKeys: ["1"],
      mode: "tui_option",
    });
    expect(readSendKeysCalls()).toEqual([["pane", "send-keys", "wF1:p1", "1"]]);

    // 3) Still blocked on exact same prompt after verification -> delivered: false, stillBlocked: true (HTTP 409)
    //    AND blockedPermissionPaneIds stays intact so subsequent /api/send is still blocked (HTTP 409)
    const s3 = await runScenario({
      agent: "claude",
      status: "blocked",
      behavior: "stay_blocked",
      readIndex: 0,
      screens: [claudePromptMenu],
    });
    const r3 = await fetch(`${s3.base}/api/permissions/${encodeURIComponent(s3.permId)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s3.base },
      body: JSON.stringify({ action: "option", optionKey: "1", requestId: "still-blocked-1" }),
    });
    expect(r3.status).toBe(409);
    expect(await r3.json()).toEqual({
      delivered: false,
      paneId: "wF1:p1",
      stillBlocked: true,
      sentKeys: ["enter"],
      mode: "tui_option",
      error: STILL_BLOCKED_PERMISSION_ERROR,
    });
    // Only sent ["enter"] once (no double enter!)
    expect(readSendKeysCalls()).toEqual([["pane", "send-keys", "wF1:p1", "enter"]]);

    // Verify blockedPermissionPaneIds was NOT cleared
    const sendWhileStillBlocked = await fetch(`${s3.base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s3.base },
      body: JSON.stringify({ paneId: "wF1:p1", text: "Ping", requestId: "send-after-still-blocked" }),
    });
    expect(sendWhileStillBlocked.status).toBe(409);

    // 4) Deny ("esc") still blocked on exact same prompt -> NEVER sends fallback "enter"
    const s3Deny = await runScenario({
      agent: "claude",
      status: "blocked",
      behavior: "stay_blocked",
      readIndex: 0,
      screens: [claudePromptMenu],
    });
    const r4 = await fetch(`${s3Deny.base}/api/permissions/${encodeURIComponent(s3Deny.permId)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s3Deny.base },
      body: JSON.stringify({ paneId: "wF1:p1", responseText: "deny", confirmed: true, requestId: "deny-still-blocked" }),
    });
    expect(r4.status).toBe(409);
    expect(await r4.json()).toMatchObject({
      delivered: false,
      stillBlocked: true,
      sentKeys: ["esc"],
    });
    expect(readSendKeysCalls()).toEqual([["pane", "send-keys", "wF1:p1", "esc"]]);

    // 5) Raw digit "3" on highlighted option 1 when ignored by TUI -> NEVER sends fallback "enter" (would approve option 1!)
    const s3Digit = await runScenario({
      agent: "claude",
      status: "blocked",
      behavior: "stay_blocked",
      readIndex: 0,
      screens: [claudePromptMenu],
    });
    const r5 = await fetch(`${s3Digit.base}/api/permissions/${encodeURIComponent(s3Digit.permId)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s3Digit.base },
      body: JSON.stringify({ paneId: "wF1:p1", responseText: "3", confirmed: true, requestId: "digit3-ignored" }),
    });
    expect(r5.status).toBe(409);
    expect(await r5.json()).toMatchObject({
      delivered: false,
      stillBlocked: true,
      sentKeys: ["3"],
    });
    expect(readSendKeysCalls()).toEqual([["pane", "send-keys", "wF1:p1", "3"]]);

    // 6) Explicit navigation-only keys (e.g. ["down"]) return 200 delivered:true and keep blockedPermissionPaneIds intact
    //    even after a prior confirming reply on s3 returned stillBlocked
    if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
    const r8 = await fetch(`${s3.base}/api/permissions/${encodeURIComponent(s3.permId)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s3.base },
      body: JSON.stringify({ paneId: "wF1:p1", keys: ["down"], confirmed: true, requestId: "nav-down-1" }),
    });
    expect(r8.status).toBe(200);
    expect(await r8.json()).toEqual({
      delivered: true,
      paneId: "wF1:p1",
      sentKeys: ["down"],
      mode: "explicit_keys",
    });
    const sendAfterNav = await fetch(`${s3.base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s3.base },
      body: JSON.stringify({ paneId: "wF1:p1", text: "Ping", requestId: "send-after-nav" }),
    });
    expect(sendAfterNav.status).toBe(409);

    // 7) Unparsed highlighted menu with unknown cursor glyph where digit "3" is ignored -> fail-closed: NO fallback "enter"
    const s4 = await runScenario({
      agent: "claude",
      status: "blocked",
      behavior: "stay_blocked",
      readIndex: 0,
      screens: ["Custom confirmation dialog\n◆ Yes, approve\n  No, cancel\nEnter to confirm"],
    });
    const r6 = await fetch(`${s4.base}/api/permissions/${encodeURIComponent(s4.permId)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s4.base },
      body: JSON.stringify({ paneId: "wF1:p1", responseText: "3", confirmed: true, requestId: "unparsed-digit-3" }),
    });
    expect(r6.status).toBe(409);
    expect(await r6.json()).toMatchObject({
      delivered: false,
      stillBlocked: true,
      sentKeys: ["3"],
    });
    expect(readSendKeysCalls()).toEqual([["pane", "send-keys", "wF1:p1", "3"]]);

    // 8) Unhighlighted Codex menu where option "3" (No) is ignored -> fail-closed: NEVER sends fallback "enter" (would approve option 1!)
    const s5 = await runScenario({
      agent: "codex",
      status: "blocked",
      behavior: "stay_blocked",
      readIndex: 0,
      screens: [unhighlightedCodexMenu],
    });
    const r7 = await fetch(`${s5.base}/api/permissions/${encodeURIComponent(s5.permId)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s5.base },
      body: JSON.stringify({ action: "option", optionKey: "3", requestId: "unhighlighted-opt-3-ignored" }),
    });
    expect(r7.status).toBe(409);
    expect(await r7.json()).toMatchObject({
      delivered: false,
      stillBlocked: true,
      sentKeys: ["3"],
    });
    expect(readSendKeysCalls()).toEqual([["pane", "send-keys", "wF1:p1", "3"]]);

    // 9) Post-send agent get failure returns 504 uncertain:true and keeps blockedPermissionPaneIds intact
    const s6 = await runScenario({
      agent: "claude",
      status: "blocked",
      behavior: "stay_blocked",
      failAgentGet: true,
      readIndex: 0,
      screens: [claudePromptMenu],
    });
    const r9 = await fetch(`${s6.base}/api/permissions/${encodeURIComponent(s6.permId)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s6.base },
      body: JSON.stringify({ action: "option", optionKey: "1", requestId: "verify-fail-1" }),
    });
    expect(r9.status).toBe(504);
    expect(await r9.json()).toMatchObject({
      delivered: false,
      uncertain: true,
      sentKeys: ["enter"],
    });
    const sendAfterUncertain = await fetch(`${s6.base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: s6.base },
      body: JSON.stringify({ paneId: "wF1:p1", text: "Ping", requestId: "send-after-uncertain" }),
    });
    expect(sendAfterUncertain.status).toBe(409);
  });
});

describe("Fix 2: Engine C atg-pane (router) guard", () => {
  function buildAtgTestSpaces(): Space[] {
    const demo = buildDemoFixture();
    const now = Date.now();
    const athena: Space = {
      ...demo.spaces[0]!,
      panes: [{ ...demo.spaces[0]!.panes[0]!, model: "Gemini 4 Neon (XHigh)" }],
    };
    const routerOnlySpace: Space = {
      ...demo.spaces[1]!,
      spaceKey: spaceKey("CORE ROUTER"),
      workspaceId: "wR1",
      number: 2,
      label: "CORE ROUTER",
      isAthena: false,
      local: false,
      primaryPaneId: "wR1:p1",
      panes: [
        {
          ...demo.spaces[1]!.panes[0]!,
          paneId: "wR1:p1",
          workspaceId: "wR1",
          agent: "agy",
          model: "Gemini 4 Neon XHigh (router)",
          local: false,
          status: "idle",
          updatedAt: now,
        },
      ],
    };
    const mixedSpace: Space = {
      ...demo.spaces[1]!,
      spaceKey: spaceKey("MIXED SPACE"),
      workspaceId: "wM1",
      number: 3,
      label: "MIXED SPACE",
      isAthena: false,
      local: false,
      primaryPaneId: "wM1:p1",
      panes: [
        {
          ...demo.spaces[1]!.panes[0]!,
          paneId: "wM1:p1",
          workspaceId: "wM1",
          agent: "agy",
          model: "Gemini 4 Neon High (Router)",
          local: false,
          status: "idle",
          updatedAt: now,
        },
        {
          ...demo.spaces[1]!.panes[0]!,
          paneId: "wM1:p2",
          workspaceId: "wM1",
          agent: "agy",
          model: "Gemini 4 Neon (XHigh)",
          local: false,
          status: "idle",
          updatedAt: now,
        },
      ],
    };
    const privateRouterSpace: Space = {
      ...routerOnlySpace,
      spaceKey: spaceKey("PERSONAL ROUTER"),
      workspaceId: "wPR",
      number: 4,
      label: "PERSONAL ROUTER",
      local: true,
      primaryPaneId: "wPR:p1",
      panes: [{ ...routerOnlySpace.panes[0]!, paneId: "wPR:p1", workspaceId: "wPR", local: true }],
    };
    return [athena, routerOnlySpace, mixedSpace, privateRouterSpace];
  }

  it("identifies router agy panes accurately and guards validateNativeCliTarget across spaceKey, paneId, mixed, and default targets", () => {
    expect(isRouterAgyPane({ agent: "agy", model: "Gemini 4 Neon XHigh (router)" })).toBe(true);
    expect(isRouterAgyPane({ agent: "agy", model: "Gemini 4 Neon High (Router)" })).toBe(true);
    expect(isRouterAgyPane({ agent: "agy", model: "Gemini 4 Neon (XHigh)" })).toBe(false);
    expect(isRouterAgyPane({ agent: "agy", model: null })).toBe(false);
    expect(isRouterAgyPane({ agent: "claude", model: "Claude Opus (router)" })).toBe(false);

    const spaces = buildAtgTestSpaces();
    const athenaKey = spaceKey("ATHENA");
    const routerKey = spaceKey("CORE ROUTER");
    const mixedKey = spaceKey("MIXED SPACE");
    const privRouterKey = spaceKey("PERSONAL ROUTER");

    // Direct ATHENA works seamlessly
    const okAthena = validateNativeCliTarget(spaces, athenaKey, null, true);
    expect(okAthena.ok).toBe(true);
    if (okAthena.ok) expect(okAthena.target.paneId).toBe("w2D:p8S");

    // Router-only Space rejected by spaceKey with clear plain-English error
    const badRouterSpace = validateNativeCliTarget(spaces, routerKey, null, true);
    expect(badRouterSpace).toEqual({
      ok: false,
      error: ROUTER_AGY_VOICE_ERROR,
      errorCode: "router_agy_unsupported",
      spaceLabel: "CORE ROUTER",
    });

    // Explicit router paneId rejected with the exact same error
    const badRouterPane = validateNativeCliTarget(spaces, null, "wR1:p1", true);
    expect(badRouterPane).toEqual(badRouterSpace);

    // Mixed Space prefers the non-router direct agy pane over the router primary pane
    const okMixed = validateNativeCliTarget(spaces, mixedKey, null, true);
    expect(okMixed.ok).toBe(true);
    if (okMixed.ok) expect(okMixed.target.paneId).toBe("wM1:p2");

    // Default target skips router-only Spaces and picks ATHENA
    const okDefault = validateNativeCliTarget([spaces[1]!, spaces[0]!], null, null, true);
    expect(okDefault.ok).toBe(true);
    if (okDefault.ok) expect(okDefault.target.label).toBe("ATHENA");

    // When ONLY router agy Spaces exist, default target surfaces the clear atg error
    const onlyRouterDefault = validateNativeCliTarget([spaces[1]!], null, null, true);
    expect(onlyRouterDefault).toEqual({ ok: false, error: ROUTER_AGY_VOICE_ERROR, errorCode: "router_agy_unsupported" });

    // Private router Space still fails closed with privacy error (never leaks atg status)
    const privRes = validateNativeCliTarget(spaces, privRouterKey, null, true);
    expect(privRes.ok).toBe(false);
    if (!privRes.ok) expect(privRes.error).toMatch(/private local/i);
    expect(privRes).toMatchObject({ errorCode: "private_space" });
    expect(JSON.stringify(privRes)).not.toContain("PERSONAL ROUTER");
  });

  it("excludes router-only atg Spaces from VoiceService Engine C targets and rejects session starts against them while keeping ATHENA working", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-atg-voice-"));
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const spaces = buildAtgTestSpaces();
    const demo = buildDemoFixture();
    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());

    const voiceCfg: VoiceConfig = {
      enabled: true,
      engine: "native_cli",
      idleResetS: 360,
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      gemini: {
        model: "gemini-2.5-flash-native-audio-preview",
        voiceName: "Aoede",
        apiKeyEnv: "GEMINI_API_KEY",
        apiKeyFile: null,
        keychainService: "unused",
        wsUrl: "wss://example.invalid",
      },
      lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 10 },
      nativeCli: defaultNativeCliConfig(),
    };
    const mockDeps: NativeCliExecDeps = {
      platform: "darwin",
      accessExecutable: () => true,
      execFile: async (_file, args) => {
        if (args[0] === "list") {
          return {
            stdout: JSON.stringify([
              { id: 1, name: "BlackHole 2ch", inputChannels: 2, outputChannels: 2 },
              { id: 2, name: "BlackHole 16ch", inputChannels: 16, outputChannels: 16 },
            ]),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    };
    const controller = createNativeCliController({
      stateDir: tmpDir,
      nativeCfg: voiceCfg.nativeCli!,
      deps: mockDeps,
    });
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      store,
      fixture: { ...demo, spaces },
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: tmpDir, store, fixtureDecisions: [] });

    const voice = makeVoiceService({
      cfg: voiceCfg,
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => ({
        schemaVersion: "desk-v2-1",
        generatedAt: Date.now(),
        port: 8765,
        herdrOnline: true,
        herdrError: null,
        spaces,
        decisions: [],
        permissions: [],
        rolloverCandidates: [],
        voice: {
          engine: "native_cli",
          label: "Engine C",
          ready: true,
          isCloud: true,
          audioOut: "pcm16",
          hint: "Ready",
        },
        telemetry: demo.telemetry,
      }),
      herdr,
      askJake,
      store,
      nativeCliController: controller,
      nativeCliDeps: mockDeps,
    });

    const statusPayload = await voice.getStatusPayload("http://127.0.0.1:8765", "local");
    const targets = statusPayload.targets as Array<{ spaceKey: string; label: string; paneId: string }>;
    expect(targets.map((t) => `${t.label}:${t.paneId}`)).toEqual([
      "ATHENA:w2D:p8S",
      "MIXED SPACE:wM1:p2",
    ]);
    expect((statusPayload.defaultTarget as { label: string } | null)?.label).toBe("ATHENA");

    // Session start against router-only Space fails with clear plain-English error
    const rejected = await voice.handlePost(
      { action: "session", spaceKey: spaceKey("CORE ROUTER") },
      "http://127.0.0.1:8765",
      "local"
    );
    expect(rejected).toEqual({
      ok: false,
      error: ROUTER_AGY_VOICE_ERROR,
      errorCode: "router_agy_unsupported",
      spaceLabel: "CORE ROUTER",
    });

    // Session start against ATHENA succeeds cleanly
    const accepted = await voice.handlePost(
      { action: "session", spaceKey: spaceKey("ATHENA") },
      "http://127.0.0.1:8765",
      "local"
    );
    expect(accepted.ok).toBe(true);
    expect((accepted.target as { label: string; paneId: string }).paneId).toBe("w2D:p8S");
  });
});
