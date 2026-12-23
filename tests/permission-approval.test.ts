import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  createDeskServer,
  createSqliteEventStore,
  extractVisiblePermissionSnippet,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  planSelectsAlwaysOption,
  REMOTE_REDACTED_PERMISSION_TEXT,
  resolveOptionSelection,
  resolvePermissionInput,
  type DeskServerHandle,
} from "@desk-v2/server";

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

async function nativePostJson(
  port: number,
  urlPath: string,
  headers: Record<string, string>,
  body: Record<string, unknown>
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
          });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

describe("Permission prompt key mapping & snippet extraction", () => {
  const agyMenu = [
    "──────────────────────────────",
    "Requesting permission for: run_command",
    "  git status -sb",
    "Do you want to proceed?",
    "❯ 1. Allow once",
    "  2. Always allow in this workspace",
    "  3. Reject",
    "Tab amend · Esc to cancel",
  ].join("\n");

  const claudeMenu = [
    "Run this command?",
    "  pnpm test",
    "❯ 1. Yes",
    "  2. Yes, and don't ask again for pnpm commands",
    "  3. No",
    "Enter to confirm · Esc to cancel",
  ].join("\n");

  const twoChoiceMenu = [
    "Do you want to proceed?",
    "❯ 1. Yes",
    "  2. No",
    "Esc to cancel",
  ].join("\n");

  const ynPrompt = "Confirm staging migration dry-run on staging-db? [y/N]";
  const ynaPrompt = "Overwrite existing migration file? [y/n/a]";

  it("maps semantic allow_once, allow_always, deny, digits, raw y/n, custom text, and explicit keys across TUI menus and [y/N] prompts", () => {
    // agy TUI menu
    expect(resolvePermissionInput({ responseText: "allow_once", visibleText: agyMenu, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["enter"],
    });
    expect(resolvePermissionInput({ responseText: "yes", visibleText: agyMenu, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["enter"],
    });
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: agyMenu, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_always",
      text: "",
      keys: ["2"],
    });
    expect(resolvePermissionInput({ responseText: "deny", visibleText: agyMenu, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_deny",
      text: "",
      keys: ["esc"],
    });

    // If cursor is currently on item 2, allow_once explicitly picks "1"
    const shiftedCursorMenu = agyMenu.replace("❯ 1. Allow once", "  1. Allow once").replace("  2. Always allow", "❯ 2. Always allow");
    expect(resolvePermissionInput({ responseText: "allow_once", visibleText: shiftedCursorMenu, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["1"],
    });

    // claude TUI menu
    expect(resolvePermissionInput({ responseText: "approve", visibleText: claudeMenu, agent: "claude" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["enter"],
    });
    expect(resolvePermissionInput({ responseText: "always", visibleText: claudeMenu, agent: "claude" })).toEqual({
      ok: true,
      mode: "tui_allow_always",
      text: "",
      keys: ["2"],
    });
    expect(resolvePermissionInput({ responseText: "reject", visibleText: claudeMenu, agent: "claude" })).toEqual({
      ok: true,
      mode: "tui_deny",
      text: "",
      keys: ["esc"],
    });

    // 2-choice Yes/No menu safety guard: allow_always refuses instead of hitting "2. No" or arbitrary "2"
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: twoChoiceMenu, agent: "codex" }).ok).toBe(false);

    // Numbered menu whose option 2 is "Don't allow" or "Edit command": allow_always MUST refuse
    const editChoiceMenu = [
      "Do you want to proceed?",
      "❯ 1. Allow once",
      "  2. Edit command",
      "  3. Reject",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: editChoiceMenu, agent: "agy" }).ok).toBe(false);

    // Unnumbered cursor menu uses arrow navigation + enter for Always
    const unnumberedMenu = [
      "Do you want to proceed?",
      "❯ Allow once",
      "  Always allow for this session",
      "  Deny",
      "Esc to cancel",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: unnumberedMenu, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_always",
      text: "",
      keys: ["down", "enter"],
    });

    // Live agy folder-trust selector dialog (`> Yes, I trust this folder` / `  No, exit` / `  ↑/↓ Navigate · enter Confirm`)
    const agyTrustDialog = [
      "Do you trust the contents of this folder?",
      "> Yes, I trust this folder",
      "  No, exit",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "allow_once", visibleText: agyTrustDialog, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["enter"],
    });
    expect(resolvePermissionInput({ responseText: "approve", visibleText: agyTrustDialog, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["enter"],
    });
    expect(resolvePermissionInput({ responseText: "yes", visibleText: agyTrustDialog, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["enter"],
    });
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: agyTrustDialog, agent: "agy" }).ok).toBe(false);
    expect(resolvePermissionInput({ responseText: "deny", visibleText: agyTrustDialog, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_deny",
      text: "",
      keys: ["down", "enter"],
    });

    // Raw "n" on TUI menus MUST route through deny (NEVER ["n", "enter"] which approves highlighted option 1!)
    expect(resolvePermissionInput({ responseText: "n", visibleText: agyMenu, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_deny",
      text: "",
      keys: ["esc"],
    });
    expect(resolvePermissionInput({ responseText: "n", visibleText: agyTrustDialog, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_deny",
      text: "",
      keys: ["down", "enter"],
    });
    expect(resolvePermissionInput({ responseText: "y", visibleText: agyMenu, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["enter"],
    });

    // Free text on TUI menus MUST be refused so "no, use --dry-run" or "run 2 tests" can never trigger option 1 or 2!
    expect(resolvePermissionInput({ responseText: "no, use --dry-run", visibleText: agyMenu, agent: "agy" }).ok).toBe(false);
    expect(resolvePermissionInput({ responseText: "run 2 tests", visibleText: claudeMenu, agent: "claude" }).ok).toBe(false);

    // [y/N] and [y/n/a] prompts
    expect(resolvePermissionInput({ responseText: "allow_once", visibleText: ynPrompt, agent: "claude" })).toEqual({
      ok: true,
      mode: "yn_approve",
      text: "",
      keys: ["y", "enter"],
    });
    expect(resolvePermissionInput({ responseText: "deny", visibleText: ynPrompt, agent: "claude" })).toEqual({
      ok: true,
      mode: "yn_deny",
      text: "",
      keys: ["n", "enter"],
    });
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: ynPrompt, agent: "claude" }).ok).toBe(false);
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: ynaPrompt, agent: "codex" })).toEqual({
      ok: true,
      mode: "yn_always",
      text: "a",
      keys: ["enter"],
    });

    // Single digit -> send-keys <digit> (no stray enter)
    expect(resolvePermissionInput({ responseText: "2", visibleText: agyMenu, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_choice",
      text: "",
      keys: ["2"],
    });

    // Raw single-character y / n on [y/N] prompt -> raw key + enter
    expect(resolvePermissionInput({ responseText: "y", visibleText: ynPrompt, agent: "agy" })).toEqual({
      ok: true,
      mode: "raw_y",
      text: "",
      keys: ["y", "enter"],
    });
    expect(resolvePermissionInput({ responseText: "n", visibleText: ynPrompt, agent: "agy" })).toEqual({
      ok: true,
      mode: "raw_n",
      text: "",
      keys: ["n", "enter"],
    });

    // Custom free-text reply on non-menu prompt -> send-text + enter
    expect(resolvePermissionInput({ responseText: "use --dry-run", visibleText: ynPrompt, agent: "claude" })).toEqual({
      ok: true,
      mode: "custom_text",
      text: "use --dry-run",
      keys: ["enter"],
    });

    // Explicit keys override
    expect(resolvePermissionInput({ keys: ["down", "enter"] })).toEqual({
      ok: true,
      mode: "explicit_keys",
      text: "",
      keys: ["down", "enter"],
    });

    // Security rejections
    expect(resolvePermissionInput({ keys: ["f6"] }).ok).toBe(false);
    expect(resolvePermissionInput({ keys: ["ctrl+z"] }).ok).toBe(false);
    expect(resolvePermissionInput({ responseText: "bad\x1b[2J" }).ok).toBe(false);
    expect(resolvePermissionInput({ responseText: "!rm -rf /", remotePort: true }).ok).toBe(false);
  });

  it("handles Antigravity CLI 4-option permission menus cleanly and prefers conversation-scoped allow over Allow globally", () => {
    const agy4Numbered = [
      "Requesting permission for: run_command",
      "  git push origin main",
      "❯ 1. Allow once",
      "  2. Allow for this conversation",
      "  3. Allow globally",
      "  4. Deny",
      "Esc to cancel",
    ].join("\n");

    expect(resolvePermissionInput({ responseText: "allow_once", visibleText: agy4Numbered, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["enter"],
    });
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: agy4Numbered, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_always",
      text: "",
      keys: ["2"],
    });
    expect(resolvePermissionInput({ responseText: "deny", visibleText: agy4Numbered, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_deny",
      text: "",
      keys: ["esc"],
    });

    // Shifted cursor on option 2 -> allow_once explicitly picks "1"
    const shifted4Numbered = agy4Numbered
      .replace("❯ 1. Allow once", "  1. Allow once")
      .replace("  2. Allow for this conversation", "❯ 2. Allow for this conversation");
    expect(resolvePermissionInput({ responseText: "allow_once", visibleText: shifted4Numbered, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["1"],
    });

    // Even if Allow globally appears BEFORE Allow for this conversation, prefer conversation-scoped ("3")
    const reversedNumbered = [
      "Requesting permission for: run_command",
      "❯ 1. Allow once",
      "  2. Allow globally",
      "  3. Allow for this conversation",
      "  4. Deny",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: reversedNumbered, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_always",
      text: "",
      keys: ["3"],
    });

    // Fall back to Allow globally only when no conversation/session/workspace option exists
    const globalOnlyNumbered = [
      "Requesting permission for: run_command",
      "❯ 1. Allow once",
      "  2. Allow globally",
      "  3. Deny",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: globalOnlyNumbered, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_always",
      text: "",
      keys: ["2"],
    });

    // Unnumbered cursor 4-option agy menu (no Esc hint -> Deny navigates directly to Deny + Enter)
    const agy4Cursor = [
      "Requesting permission for: run_command",
      "  git push origin main",
      "> Allow once",
      "  Allow for this conversation",
      "  Allow globally",
      "  Deny",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "allow_once", visibleText: agy4Cursor, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["enter"],
    });
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: agy4Cursor, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_always",
      text: "",
      keys: ["down", "enter"],
    });
    expect(resolvePermissionInput({ responseText: "deny", visibleText: agy4Cursor, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_deny",
      text: "",
      keys: ["down", "down", "down", "enter"],
    });

    // Unnumbered cursor reversed order -> skips Allow globally and picks Allow for this conversation
    const reversedCursor = [
      "Requesting permission for: run_command",
      "> Allow once",
      "  Allow globally",
      "  Allow for this conversation",
      "  Deny",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: reversedCursor, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_always",
      text: "",
      keys: ["down", "down", "enter"],
    });

    // Unnumbered cursor global-only fallback
    const globalOnlyCursor = [
      "Requesting permission for: run_command",
      "> Allow once",
      "  Allow globally",
      "  Deny",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    expect(resolvePermissionInput({ responseText: "allow_always", visibleText: globalOnlyCursor, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_allow_always",
      text: "",
      keys: ["down", "enter"],
    });
  });

  it("extracts a clean sanitized 6-line snippet from visible pane output", () => {
    const raw = [
      "\x1b[32mPrevious unrelated log line\x1b[0m",
      "──────────────────────────",
      "Requesting permission for: curl -H 'Authorization: Bearer secret-token-12345678901234567890123456'",
      "Do you want to proceed? \u202eSPOOF",
      "❯ 1. Allow once",
      "  2. Always allow",
      "  3. Reject",
      "Tab amend · Esc to cancel",
    ].join("\n");

    const snippet = extractVisiblePermissionSnippet(raw, "fallback", 6);
    expect(snippet).toContain("Requesting permission for:");
    expect(snippet).toContain("[secret hidden]");
    expect(snippet).not.toContain("secret-token-12345678901234567890123456");
    expect(snippet).not.toContain("\u202e");
    expect(snippet).not.toContain("────");
    expect(snippet.split("\n").length).toBeLessThanOrEqual(6);
  });
});

describe("End-to-end permission approval over live Herdr adapter & remote Face-ID Local Unlock", () => {
  it("routes POST /api/permissions/:id/respond to raw pane keys (NEVER agent prompt) and enforces Face-ID unlock on local Spaces", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-perm-"));
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const logPath = path.join(tmpDir, "herdr-calls.jsonl");
    const genPath = path.join(tmpDir, "prompt-gen.json");
    fs.writeFileSync(genPath, JSON.stringify({ "w3A:p1": 1, "w9T:p1": 1 }));
    const fakeHerdr = path.join(tmpDir, "fake-herdr.mjs");

    fs.writeFileSync(
      fakeHerdr,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const genPath = ${JSON.stringify(genPath)};
const readGen = () => JSON.parse(fs.readFileSync(genPath, "utf8"));
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");

if (args[0] === "api" && args[1] === "snapshot") {
  const gen = readGen();
  console.log(JSON.stringify({
    result: {
      snapshot: {
        workspaces: [
          { workspace_id: "w3A", label: "DESK V2", number: 1, focused: true, agent_status: "blocked", pane_count: 1, tab_count: 1 },
          { workspace_id: "w9T", label: "PERSONAL TAX", number: 2, focused: false, agent_status: "blocked", pane_count: 1, tab_count: 1 },
          { workspace_id: "w4D", label: "DESK", number: 3, focused: false, agent_status: "working", pane_count: 1, tab_count: 1 }
        ],
        tabs: [
          { workspace_id: "w3A", tab_id: "w3A:t1", label: "desk-v2-lead" },
          { workspace_id: "w9T", tab_id: "w9T:t1", label: "tax-lead" },
          { workspace_id: "w4D", tab_id: "w4D:t1", label: "desk-server" }
        ],
        panes: [
          { pane_id: "w3A:p1", workspace_id: "w3A", tab_id: "w3A:t1", agent: "agy", agent_status: "blocked", state_change_seq: 42 + gen["w3A:p1"], focused: true, cwd: "/Users/alice/Code/desk-v2", tokens: { role: "coordinator" }, title: "COORDINATOR · blocked" },
          { pane_id: "w9T:p1", workspace_id: "w9T", tab_id: "w9T:t1", agent: "agy", agent_status: "blocked", state_change_seq: 99 + gen["w9T:p1"], focused: false, cwd: "/Users/alice/Documents/Tax", tokens: { role: "coordinator" }, title: "TAX · blocked" },
          { pane_id: "w4D:p1", workspace_id: "w4D", tab_id: "w4D:t1", agent: "shell", agent_status: "working", state_change_seq: 1, focused: false, cwd: "/Users/alice/Code/desk-v2", title: "desk-v2" }
        ],
        agents: [
          { pane_id: "w3A:p1", agent: "agy", agent_status: "blocked", state_change_seq: 42 + gen["w3A:p1"], tokens: { role: "coordinator" }, title: "COORDINATOR · blocked" },
          { pane_id: "w9T:p1", agent: "agy", agent_status: "blocked", state_change_seq: 99 + gen["w9T:p1"], tokens: { role: "coordinator" }, title: "TAX · blocked" }
        ]
      }
    }
  }));
  process.exit(0);
}

if (args[0] === "agent" && args[1] === "list") {
  // Real Herdr rejects --json with usage error!
  if (args.includes("--json")) {
    console.error("usage: herdr agent list");
    process.exit(2);
  }
  const gen = readGen();
  console.log(JSON.stringify({
    id: "cli:agent:list",
    type: "agent_list",
    result: {
      agents: [
        { pane_id: "w3A:p1", agent: "agy", agent_status: "blocked", state_change_seq: 42 + gen["w3A:p1"], tokens: { role: "coordinator" }, title: "COORDINATOR · blocked" },
        { pane_id: "w9T:p1", agent: "agy", agent_status: "blocked", state_change_seq: 99 + gen["w9T:p1"], tokens: { role: "coordinator" }, title: "TAX · blocked" }
      ]
    }
  }));
  process.exit(0);
}

if (args[0] === "agent" && args[1] === "get") {
  const gen = readGen();
  const seq = args[2] === "w9T:p1" ? 99 + gen["w9T:p1"] : 42 + gen["w3A:p1"];
  console.log(JSON.stringify({
    id: "cli:agent:get",
    type: "agent_info",
    result: {
      agent: { pane_id: args[2], agent: "agy", agent_status: "working", state_change_seq: seq }
    }
  }));
  process.exit(0);
}

if (args[0] === "agent" && args[1] === "prompt") {
  console.error("agent_blocked: agent is blocked and requires interactive input");
  process.exit(1);
}

if (args[0] === "pane" && args[1] === "read") {
  const paneId = args[2];
  const gen = readGen();
  if (gen["cleared_" + paneId]) {
    console.log("Working...");
    process.exit(0);
  }
  if (paneId === "w3A:p1") {
    console.log([
      "Requesting permission for: run_command",
      "  pnpm --filter @desk-v2/server build --step=" + gen["w3A:p1"],
      "Do you want to proceed?",
      "❯ 1. Allow once",
      "  2. Always allow",
      "  3. Reject",
    ].join("\\n"));
    process.exit(0);
  }
  if (paneId === "w9T:p1") {
    console.log("PRIVATE TAX PROMPT #" + gen["w9T:p1"] + ": submit filing with " + ["sk", "ant", "api03", "secretsecretsecretsecret"].join("-") + "? [y/N]");
    process.exit(0);
  }
  console.log("");
  process.exit(0);
}

if (args[0] === "pane" && (args[1] === "send-keys" || args[1] === "send-text")) {
  if (args[1] === "send-keys") {
    const gen = readGen();
    gen["cleared_" + args[2]] = 1;
    fs.writeFileSync(genPath, JSON.stringify(gen));
  }
  process.exit(0);
}

console.error("unexpected herdr command: " + args.join(" "));
process.exit(1);
`,
      { mode: 0o700 }
    );
    fs.chmodSync(fakeHerdr, 0o700);
    const bumpPromptGen = async (paneId: "w3A:p1" | "w9T:p1"): Promise<string> => {
      // A refresh still running from the last answer would be joined below with data from before the bump.
      await localSrv.refreshSnapshot();
      const gen = JSON.parse(fs.readFileSync(genPath, "utf8")) as Record<string, number>;
      gen[paneId] = (gen[paneId] ?? 1) + 1;
      delete gen["cleared_" + paneId];
      fs.writeFileSync(genPath, JSON.stringify(gen));
      const snap = await localSrv.refreshSnapshot();
      return snap.permissions.find((p) => p.paneId === paneId)!.id;
    };

    const readCalls = (): string[][] =>
      fs.existsSync(logPath)
        ? fs
            .readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as string[])
        : [];

    const store = createSqliteEventStore(":memory:");
    const tailnet = {
      enabled: true,
      port: 0,
      host: "desk.example.ts.net",
      https: true,
      logins: ["owner@example.com"],
      deviceDays: 30,
    };
    const cfg = await Effect.runPromise(
      loadConfig({ port: 0, tailnet, security: { requireHardwareKeys: false, localLockMode: "background" } })
    );
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      privacy: { shareableRoots: ["/Users/alice/Code", "/Users/alice/scratch", os.homedir()], allowSyntheticPaths: true },
      store,
      herdrBin: fakeHerdr,
      permissionPostSendWaitMs: 0,
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: tmpDir,
      store,
      fixtureDecisions: [],
    });
    const rollover = makeRolloverAdapter({ seatsDir: tmpDir, store, fixtureMode: true });

    let remoteSrvRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      getSnapshot: () => remoteSrvRef!.getSnapshot(),
      herdr,
      askJake,
    });

    const preLocal = http.createServer();
    const localPort = await listenServer(preLocal);
    await new Promise<void>((r) => preLocal.close(() => r()));

    const guard = makeSecurityGuard({ localPort, devOrigins: [], tailnet });
    const localSrv = createDeskServer(
      {
        cfg: { ...cfg, port: localPort },
        guard,
        store,
        herdr,
        askJake,
        rollover,
        voice,
        onSnapshot: (s) => remoteSrvRef?.pushExternalSnapshot(s),
      },
      { portKind: "local", pollMs: 0 }
    );
    const remoteSrv = createDeskServer(
      { cfg: { ...cfg, port: localPort }, guard, store, herdr, askJake, rollover, voice },
      { portKind: "remote", pollMs: 0 }
    );
    remoteSrvRef = remoteSrv;

    await localSrv.refreshSnapshot();
    await new Promise<void>((resolve, reject) => {
      localSrv.server.once("error", reject);
      localSrv.server.listen(localPort, "127.0.0.1", () => resolve());
    });
    const remotePort = await listenServer(remoteSrv.server);
    cleanupHandles.push(async () => {
      await remoteSrv.close();
      await localSrv.close();
      store.close();
    });

    const localBase = `http://127.0.0.1:${localPort}`;
    const remoteBase = `http://127.0.0.1:${remotePort}`;
    const localPostHdrs = { "Content-Type": "application/json", Origin: localBase };

    // 1) Local snapshot surfaces real visible prompt snippets (with secrets redacted) and hashed prompt IDs
    const localSnap = (await (await fetch(`${localBase}/api/snapshot`)).json()) as {
      permissions: Array<{ id: string; paneId: string; promptText: string; local: boolean; promptFingerprint?: string }>;
    };
    const pubPerm = localSnap.permissions.find((p) => p.paneId === "w3A:p1")!;
    const privPerm = localSnap.permissions.find((p) => p.paneId === "w9T:p1")!;
    expect(pubPerm.id).toMatch(/^perm-w3A:p1-[0-9a-f]{12}$/);
    expect(pubPerm.promptFingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(privPerm.id).toMatch(/^perm-w9T:p1-[0-9a-f]{12}$/);
    expect(pubPerm.promptText).toContain("Requesting permission for: run_command");
    expect(pubPerm.promptText).toContain("1. Allow once");
    expect(pubPerm.local).toBe(false);
    expect(privPerm.promptText).toContain("PRIVATE TAX PROMPT");
    expect(privPerm.promptText).toContain("[secret hidden]");
    expect(privPerm.promptText).not.toContain("sk-ant-api03");
    expect(privPerm.local).toBe(true);

    // 2) Local permission responses send raw pane keys and NEVER call `herdr agent prompt`
    const allowOnceRes = await fetch(`${localBase}/api/permissions/${encodeURIComponent(pubPerm.id)}/respond`, {
      method: "POST",
      headers: localPostHdrs,
      body: JSON.stringify({ paneId: "w3A:p1", responseText: "allow_once", confirmed: true, requestId: "p-once-1" }),
    });
    expect(allowOnceRes.status).toBe(200);
    expect(await allowOnceRes.json()).toEqual({
      delivered: true,
      paneId: "w3A:p1",
      sentKeys: ["enter"],
      mode: "tui_allow_once",
    });

    const pubPerm2 = await bumpPromptGen("w3A:p1");
    const allowAlwaysRes = await fetch(`${localBase}/api/permissions/${encodeURIComponent(pubPerm2)}/respond`, {
      method: "POST",
      headers: localPostHdrs,
      body: JSON.stringify({ paneId: "w3A:p1", responseText: "allow_always", confirmed: true, requestId: "p-always-1" }),
    });
    expect(allowAlwaysRes.status).toBe(200);
    expect(await allowAlwaysRes.json()).toEqual({
      delivered: true,
      paneId: "w3A:p1",
      sentKeys: ["2"],
      mode: "tui_allow_always",
    });

    const pubPerm3 = await bumpPromptGen("w3A:p1");
    const denyRes = await fetch(`${localBase}/api/permissions/${encodeURIComponent(pubPerm3)}/respond`, {
      method: "POST",
      headers: localPostHdrs,
      body: JSON.stringify({ paneId: "w3A:p1", responseText: "deny", confirmed: true, requestId: "p-deny-1" }),
    });
    expect(denyRes.status).toBe(200);
    expect(await denyRes.json()).toEqual({
      delivered: true,
      paneId: "w3A:p1",
      sentKeys: ["esc"],
      mode: "tui_deny",
    });

    // Free text on a selection-menu prompt MUST be refused (400) so it never accidentally confirms option 1
    const pubPerm4 = await bumpPromptGen("w3A:p1");
    const customMenuRes = await fetch(`${localBase}/api/permissions/${encodeURIComponent(pubPerm4)}/respond`, {
      method: "POST",
      headers: localPostHdrs,
      body: JSON.stringify({ paneId: "w3A:p1", responseText: "no, use --dry-run", confirmed: true, requestId: "p-custom-menu-1" }),
    });
    expect(customMenuRes.status).toBe(400);
    const customMenuJson = (await customMenuRes.json()) as { delivered: boolean; refused?: boolean };
    expect(customMenuJson.delivered).toBe(false);
    expect(customMenuJson.refused).toBe(true);

    // Free text on a non-menu [y/N] prompt succeeds via send-text + enter
    const customYnRes = await fetch(`${localBase}/api/permissions/${encodeURIComponent(privPerm.id)}/respond`, {
      method: "POST",
      headers: localPostHdrs,
      body: JSON.stringify({ paneId: "w9T:p1", responseText: "use --dry-run", confirmed: true, requestId: "p-custom-1" }),
    });
    expect(customYnRes.status).toBe(200);
    expect(await customYnRes.json()).toEqual({
      delivered: true,
      paneId: "w9T:p1",
      sentKeys: ["enter"],
      mode: "custom_text",
    });

    const explicitKeysRes = await fetch(`${localBase}/api/permissions/${encodeURIComponent(pubPerm4)}/respond`, {
      method: "POST",
      headers: localPostHdrs,
      body: JSON.stringify({ paneId: "w3A:p1", keys: ["down", "enter"], confirmed: true, requestId: "p-keys-1" }),
    });
    expect(explicitKeysRes.status).toBe(200);
    expect(await explicitKeysRes.json()).toEqual({
      delivered: true,
      paneId: "w3A:p1",
      sentKeys: ["down", "enter"],
      mode: "explicit_keys",
    });

    const callsSoFar = readCalls();
    expect(callsSoFar.some((c) => c[0] === "agent" && c[1] === "prompt")).toBe(false);
    expect(callsSoFar.some((c) => c.join(" ") === "pane send-keys w3A:p1 enter")).toBe(true);
    expect(callsSoFar.some((c) => c.join(" ") === "pane send-keys w3A:p1 2")).toBe(true);
    expect(callsSoFar.some((c) => c.join(" ") === "pane send-keys w3A:p1 esc")).toBe(true);
    expect(callsSoFar.some((c) => c.join(" ") === "pane send-text w9T:p1 use --dry-run")).toBe(true);
    expect(callsSoFar.some((c) => c.join(" ") === "pane send-keys w3A:p1 down enter")).toBe(true);

    // 3) Pair native iOS Bearer device & test locked vs Face-ID-unlocked remote permissions
    const remotePubPermId = await bumpPromptGen("w3A:p1");
    const remotePrivPermId = await bumpPromptGen("w9T:p1");
    const pairJson = (await (
      await fetch(`${localBase}/api/devices/pair`, {
        method: "POST",
        headers: localPostHdrs,
        body: JSON.stringify({ label: "My iPhone" }),
      })
    ).json()) as { code: string };

    const claimRes = await nativePostJson(
      remotePort,
      "/api/claim",
      { Host: tailnet.host, "Tailscale-User-Login": "owner@example.com" },
      { code: pairJson.code, label: "iPhone", returnToken: true }
    );
    expect(claimRes.status).toBe(200);
    const { token, localUnlockSecret } = claimRes.json as { token: string; localUnlockSecret: string };

    const bearerHdrs = {
      Host: tailnet.host,
      "Tailscale-User-Login": "owner@example.com",
      Authorization: `Bearer ${token}`,
    };

    // Locked remote snapshot redacts private permission prompt text AND hides its content-derived ID/fingerprint
    const lockedSnap = (await (await fetch(`${remoteBase}/api/snapshot`, { headers: bearerHdrs })).json()) as {
      permissions: Array<{ id: string; paneId: string; promptText: string; local: boolean; promptFingerprint?: string }>;
    };
    const lockedPriv = lockedSnap.permissions.find((p) => p.paneId === "w9T:p1");
    expect(lockedPriv?.id).toBe("perm-private-w9T:p1");
    expect(lockedPriv?.promptFingerprint).toBeUndefined();
    expect(lockedPriv?.promptText).toBe(REMOTE_REDACTED_PERMISSION_TEXT);
    expect(lockedSnap.permissions.find((p) => p.id === remotePubPermId)?.promptText).toContain("Requesting permission for:");

    // Locked remote POST to local:true permission MUST fail closed with 403
    const lockedPrivRespond = await fetch(`${remoteBase}/api/permissions/${encodeURIComponent(remotePrivPermId)}/respond`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ paneId: "w9T:p1", responseText: "allow_once", confirmed: true, requestId: "r-lock-1" }),
    });
    expect(lockedPrivRespond.status).toBe(403);

    // Locked remote POST to non-local permission succeeds AND verifies live agent via `herdr agent list` (no --json)
    const lockedPubRespond = await fetch(`${remoteBase}/api/permissions/${encodeURIComponent(remotePubPermId)}/respond`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ paneId: "w3A:p1", responseText: "allow_once", confirmed: true, requestId: "r-pub-1" }),
    });
    expect(lockedPubRespond.status).toBe(200);

    // Live terminal input on remote port also succeeds now that `herdr agent list` is called without --json
    const liveTermInput = await fetch(`${remoteBase}/api/terminal/w3A:p1/input`, {
      method: "POST",
      headers: { ...bearerHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ keys: ["enter"], requestId: "r-term-live-1" }),
    });
    expect(liveTermInput.status).toBe(200);

    // Unlock via Face-ID localUnlockSecret
    const unlockJson = (await (
      await fetch(`${remoteBase}/api/local-unlock`, {
        method: "POST",
        headers: { ...bearerHdrs, "Content-Type": "application/json" },
        body: JSON.stringify({ localUnlockSecret }),
      })
    ).json()) as { ok: boolean; localUnlockToken: string };
    expect(unlockJson.ok).toBe(true);

    const unlockedHdrs = { ...bearerHdrs, "X-Desk-Local-Unlock": unlockJson.localUnlockToken };

    // Unlocked remote HTTP snapshot & WS /api/ws expose unredacted private permission prompt
    const unlockedSnapRes = await fetch(`${remoteBase}/api/snapshot`, { headers: unlockedHdrs });
    expect(unlockedSnapRes.status).toBe(200);
    expect(unlockedSnapRes.headers.get("cache-control")).toBe("no-store");
    const unlockedSnap = (await unlockedSnapRes.json()) as {
      permissions: Array<{ id: string; promptText: string }>;
    };
    expect(unlockedSnap.permissions.find((p) => p.id === remotePrivPermId)?.promptText).toContain("PRIVATE TAX PROMPT");

    const wsMsg = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${remotePort}/api/ws`, { headers: unlockedHdrs });
      cleanupHandles.push(() => ws.close());
      ws.once("error", reject);
      ws.once("message", (raw) => resolve(raw.toString()));
    });
    expect(wsMsg).toContain("PRIVATE TAX PROMPT");

    // Unlocked remote POST to local:true permission succeeds with 200, Cache-Control: no-store, and [y/N] -> y + enter!
    const unlockedPrivRespond = await fetch(`${remoteBase}/api/permissions/${encodeURIComponent(remotePrivPermId)}/respond`, {
      method: "POST",
      headers: { ...unlockedHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ paneId: "w9T:p1", responseText: "allow_once", confirmed: true, requestId: "r-unlock-1" }),
    });
    expect(unlockedPrivRespond.status).toBe(200);
    expect(unlockedPrivRespond.headers.get("cache-control")).toBe("no-store");
    expect(await unlockedPrivRespond.json()).toEqual({
      delivered: true,
      paneId: "w9T:p1",
      sentKeys: ["y", "enter"],
      mode: "yn_approve",
    });

    // Fail-closed even while unlocked: unknown permission ID, mismatched paneId, disallowed keys, and '!' shell escape -> 403
    const remotePrivPermId2 = await bumpPromptGen("w9T:p1");
    const unknownPerm = await fetch(`${remoteBase}/api/permissions/perm-nonexistent/respond`, {
      method: "POST",
      headers: { ...unlockedHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ paneId: "w9T:p1", responseText: "allow_once", confirmed: true, requestId: "r-unk-1" }),
    });
    expect(unknownPerm.status).toBe(403);

    const mismatchedPane = await fetch(`${remoteBase}/api/permissions/${encodeURIComponent(remotePubPermId)}/respond`, {
      method: "POST",
      headers: { ...unlockedHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ paneId: "w9T:p1", responseText: "allow_once", confirmed: true, requestId: "r-mis-1" }),
    });
    expect(mismatchedPane.status).toBe(403);

    const f6Blocked = await fetch(`${remoteBase}/api/permissions/${encodeURIComponent(remotePrivPermId2)}/respond`, {
      method: "POST",
      headers: { ...unlockedHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ paneId: "w9T:p1", keys: ["f6"], confirmed: true, requestId: "r-f6-1" }),
    });
    expect(f6Blocked.status).toBe(403);

    const bangBlocked = await fetch(`${remoteBase}/api/permissions/${encodeURIComponent(remotePrivPermId2)}/respond`, {
      method: "POST",
      headers: { ...unlockedHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ paneId: "w9T:p1", responseText: "!cat /etc/passwd", confirmed: true, requestId: "r-bang-1" }),
    });
    expect(bangBlocked.status).toBe(403);

    // Revoke unlock -> private permission immediately returns 403 again
    const lockRes = await fetch(`${remoteBase}/api/local-unlock`, { method: "DELETE", headers: bearerHdrs });
    expect(lockRes.status).toBe(200);

    const afterLockRespond = await fetch(`${remoteBase}/api/permissions/${encodeURIComponent(remotePrivPermId2)}/respond`, {
      method: "POST",
      headers: { ...unlockedHdrs, "Content-Type": "application/json" },
      body: JSON.stringify({ paneId: "w9T:p1", responseText: "allow_once", confirmed: true, requestId: "r-relock-1" }),
    });
    expect(afterLockRespond.status).toBe(403);

    // Confirm zero calls to `agent prompt` across entire run
    expect(readCalls().some((c) => c[0] === "agent" && c[1] === "prompt")).toBe(false);
  });

  it("refuses semantic permission replies when visible pane read returns empty instead of sending blind keys", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-perm-empty-"));
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const logPath = path.join(tmpDir, "herdr-empty.jsonl");
    const fakeHerdr = path.join(tmpDir, "fake-herdr-empty.mjs");
    fs.writeFileSync(
      fakeHerdr,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");

if (args[0] === "api" && args[1] === "snapshot") {
  console.log(JSON.stringify({
    result: {
      snapshot: {
        workspaces: [{ workspace_id: "w3A", label: "DESK V2", number: 1, focused: true, agent_status: "blocked", pane_count: 1, tab_count: 1 }],
        tabs: [{ workspace_id: "w3A", tab_id: "w3A:t1", label: "lead" }],
        panes: [{ pane_id: "w3A:p1", workspace_id: "w3A", tab_id: "w3A:t1", agent: "agy", agent_status: "blocked", state_change_seq: 1, focused: true, cwd: "/Users/alice/Code/desk-v2", tokens: { role: "coordinator" }, title: "blocked" }],
        agents: [{ pane_id: "w3A:p1", agent: "agy", agent_status: "blocked", state_change_seq: 1, tokens: { role: "coordinator" }, title: "blocked" }]
      }
    }
  }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "list") {
  console.log(JSON.stringify({ result: { agents: [{ pane_id: "w3A:p1", agent: "agy", agent_status: "blocked", tokens: { role: "coordinator" } }] } }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "get") {
  console.log(JSON.stringify({ result: { agent: { pane_id: args[2], agent: "agy", agent_status: "working" } } }));
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "read") {
  process.exit(1);
}
if (args[0] === "pane" && (args[1] === "send-keys" || args[1] === "send-text")) {
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o700 }
    );
    fs.chmodSync(fakeHerdr, 0o700);

    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      privacy: { shareableRoots: ["/Users/alice/Code", "/Users/alice/scratch", os.homedir()], allowSyntheticPaths: true },
      store,
      herdrBin: fakeHerdr,
      permissionPostSendWaitMs: 0,
    });
    await Effect.runPromise(herdr.readSnapshot(new Map()));

    const refusedRes = await Effect.runPromise(
      herdr.respondPermission("w3A:p1", {
        responseText: "allow_once",
        expectedPromptFingerprint: "aabbccddeeff",
        requestId: "empty-read-1",
      })
    );
    expect(refusedRes.delivered).toBe(false);
    expect(refusedRes.refused).toBe(true);

    // Explicit cancel keys (`esc`) still dispatch even if visible read fails, and fail closed
    // (`uncertain: true`) when post-send screen verification also cannot read the screen.
    const explicitRes = await Effect.runPromise(
      herdr.respondPermission("w3A:p1", { keys: ["esc"], requestId: "empty-read-2" })
    );
    expect(explicitRes.refused).toBeUndefined();
    expect(explicitRes.uncertain).toBe(true);
    expect(explicitRes.sentKeys).toEqual(["esc"]);

    const calls = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    expect(calls.filter((c) => c[0] === "pane" && c[1] === "send-keys")).toEqual([["pane", "send-keys", "w3A:p1", "esc"]]);
  });

  it("planSelectsAlwaysOption catches every standing always-allow bypass path while allowing single-use or deny replies", () => {
    const claudeMenu = [
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. Yes, and don't ask again for git commands",
      "  3. No",
      "Esc to cancel",
    ].join("\n");
    const ynaPrompt = "Proceed with command? [y/n/a]";

    // Bypass (a): digit "2" -> tui_choice
    expect(planSelectsAlwaysOption(resolvePermissionInput({ responseText: "2", visibleText: claudeMenu, agent: "claude" }), claudeMenu, "claude")).toBe(true);
    // Non-always digit "1" and "3" are allowed
    expect(planSelectsAlwaysOption(resolvePermissionInput({ responseText: "1", visibleText: claudeMenu, agent: "claude" }), claudeMenu, "claude")).toBe(false);
    expect(planSelectsAlwaysOption(resolvePermissionInput({ responseText: "3", visibleText: claudeMenu, agent: "claude" }), claudeMenu, "claude")).toBe(false);
    // Bypass (b): optionKey "2" -> tui_option
    expect(planSelectsAlwaysOption(resolveOptionSelection({ optionKey: "2", visibleText: claudeMenu, agent: "claude" }), claudeMenu, "claude")).toBe(true);
    expect(planSelectsAlwaysOption(resolveOptionSelection({ optionKey: "1", visibleText: claudeMenu, agent: "claude" }), claudeMenu, "claude")).toBe(false);
    // Bypass (c): optionKey "a" on [y/n/a] -> yn_option
    expect(planSelectsAlwaysOption(resolveOptionSelection({ optionKey: "a", visibleText: ynaPrompt, agent: "codex" }), ynaPrompt, "codex")).toBe(true);
    expect(planSelectsAlwaysOption(resolveOptionSelection({ optionKey: "y", visibleText: ynaPrompt, agent: "codex" }), ynaPrompt, "codex")).toBe(false);
    // Bypass (d): custom_text "a" on [y/n/a]
    expect(planSelectsAlwaysOption(resolvePermissionInput({ responseText: "a", visibleText: ynaPrompt, agent: "codex" }), ynaPrompt, "codex")).toBe(true);
    // Bypass (e): explicit_keys ["down", "enter"], ["2"], or boundary-overshooting ["down","down","down","up","enter"]
    expect(planSelectsAlwaysOption(resolvePermissionInput({ keys: ["down", "enter"] }), claudeMenu, "claude")).toBe(true);
    expect(planSelectsAlwaysOption(resolvePermissionInput({ keys: ["2"] }), claudeMenu, "claude")).toBe(true);
    expect(
      planSelectsAlwaysOption(
        resolvePermissionInput({ keys: ["down", "down", "down", "up", "enter"] }),
        claudeMenu,
        "claude"
      )
    ).toBe(true);
    // Pure navigation / esc / enter on option 1 stay allowed
    expect(planSelectsAlwaysOption(resolvePermissionInput({ keys: ["down"] }), claudeMenu, "claude")).toBe(false);
    expect(planSelectsAlwaysOption(resolvePermissionInput({ keys: ["esc"] }), claudeMenu, "claude")).toBe(false);
    expect(planSelectsAlwaysOption(resolvePermissionInput({ keys: ["enter"] }), claudeMenu, "claude")).toBe(false);

    // Plan-exit standing mode grants ("auto-accept edits", "bypass permissions") count as always-allow
    const planExitMenu = [
      "Would you like to proceed?",
      "❯ 1. Yes, and auto-accept edits",
      "  2. Yes, and manually approve edits",
      "  3. No, keep planning",
    ].join("\n");
    expect(planSelectsAlwaysOption(resolvePermissionInput({ responseText: "1", visibleText: planExitMenu, agent: "claude" }), planExitMenu, "claude")).toBe(true);
    expect(planSelectsAlwaysOption(resolvePermissionInput({ responseText: "2", visibleText: planExitMenu, agent: "claude" }), planExitMenu, "claude")).toBe(false);
    expect(resolvePermissionInput({ responseText: "allow_once", visibleText: planExitMenu, agent: "claude" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["2"],
    });
  });
});
