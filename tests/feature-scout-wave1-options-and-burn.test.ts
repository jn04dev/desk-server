import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { DeskSnapshot, type QuotaAccountTelemetry, type Space } from "@desk-v2/schema";
import {
  buildDemoFixture,
  createDeskServer,
  createQuotaBurnService,
  createSqliteEventStore,
  extractStructuredPromptOptions,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  projectQuotaBurnWindow,
  redactSnapshotForRemote,
  REMOTE_REDACTED_PRIVATE_SPACE_LABEL,
  resolveOptionSelection,
  scanTranscriptBurnAsync,
  spaceKey,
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

describe("Wave 1 Feature #5: Structured PermissionPrompt options + action: option", () => {
  it("parses numbered, cursor, bulleted, and [y/N] menus across agy, claude, codex and falls back safely on non-menus", () => {
    const agyMenu = [
      "Requesting permission for: run_command",
      "  git push origin main",
      "❯ 1. Allow once",
      "     Run this command one time only",
      "  2. Allow for this conversation",
      "     Auto-approve matching commands in this chat",
      "  3. Allow globally",
      "  4. Deny",
      "Tab amend · Esc to cancel",
    ].join("\n");
    const parsedAgy = extractStructuredPromptOptions(agyMenu, "agy");
    expect(parsedAgy.options).toEqual([
      { key: "1", label: "Allow once", description: "Run this command one time only", selected: true },
      {
        key: "2",
        label: "Allow for this conversation",
        description: "Auto-approve matching commands in this chat",
        selected: false,
      },
      { key: "3", label: "Allow globally", selected: false },
      { key: "4", label: "Deny", selected: false },
    ]);
    expect(parsedAgy.allowOther).toBe(true);

    const agyCursor = [
      "Do you trust the contents of this folder?",
      "> Yes, I trust this folder",
      "  No, exit",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    const parsedCursor = extractStructuredPromptOptions(agyCursor, "agy");
    expect(parsedCursor.options).toEqual([
      { key: "1", label: "Yes, I trust this folder", selected: true },
      { key: "2", label: "No, exit", selected: false },
    ]);
    expect(parsedCursor.allowOther).toBe(false);

    const claudeMenu = [
      "Run this command?",
      "  pnpm test",
      "❯ 1. Yes",
      "  2. Yes, and don't ask again for pnpm commands",
      "  3. No, and tell Claude what to do differently (esc)",
    ].join("\n");
    const parsedClaude = extractStructuredPromptOptions(claudeMenu, "claude");
    expect(parsedClaude.options.length).toBe(3);
    expect(parsedClaude.options[0]).toEqual({ key: "1", label: "Yes", selected: true });
    expect(parsedClaude.allowOther).toBe(true);

    const codexMenu = [
      "Would you like to run the following command?",
      "1) Yes, proceed (y)",
      "2) Yes, and don't ask again for commands that start with git (p)",
      "3) No, and tell Codex what to do differently (esc)",
    ].join("\n");
    const parsedCodex = extractStructuredPromptOptions(codexMenu, "codex");
    expect(parsedCodex.options.map((o) => o.key)).toEqual(["1", "2", "3"]);
    expect(parsedCodex.allowOther).toBe(true);

    const ynPrompt = "Confirm staging migration dry-run on staging-db? [y/N]";
    const parsedYn = extractStructuredPromptOptions(ynPrompt, "claude");
    expect(parsedYn.options).toEqual([
      { key: "y", label: "Yes", selected: false },
      { key: "n", label: "No", selected: true },
    ]);
    expect(parsedYn.allowOther).toBe(true);

    // Non-menu free-form screen falls back cleanly to empty options
    const plainText = "Waiting for your feedback on the architecture proposal.\nType your reply below:";
    const parsedPlain = extractStructuredPromptOptions(plainText, "agy");
    expect(parsedPlain.options).toEqual([]);
    expect(parsedPlain.allowOther).toBe(true);

    // Resolve option selection keys cleanly across menu types
    expect(resolveOptionSelection({ optionKey: "2", visibleText: agyMenu, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_option",
      text: "",
      keys: ["down", "enter"],
    });
    expect(resolveOptionSelection({ optionKey: "2", visibleText: agyCursor, agent: "agy" })).toEqual({
      ok: true,
      mode: "tui_option",
      text: "",
      keys: ["down", "enter"],
    });
    expect(resolveOptionSelection({ optionKey: "p", visibleText: codexMenu, agent: "codex" })).toEqual({
      ok: true,
      mode: "tui_option",
      text: "",
      keys: ["2"],
    });
    expect(resolveOptionSelection({ optionKey: "n", visibleText: ynPrompt, agent: "claude" })).toEqual({
      ok: true,
      mode: "yn_option",
      text: "",
      keys: ["n", "enter"],
    });

    // Security / out-of-range refusals & fail-closed when live screen no longer has a menu
    expect(resolveOptionSelection({ optionKey: "9", visibleText: agyMenu, agent: "agy" }).ok).toBe(false);
    expect(resolveOptionSelection({ optionKey: "f6", visibleText: agyMenu, agent: "agy" }).ok).toBe(false);
    expect(resolveOptionSelection({ optionKey: "1;ls", visibleText: agyMenu, agent: "agy" }).ok).toBe(false);
    expect(
      resolveOptionSelection({
        optionKey: "1",
        visibleText: "Prompt already answered. Ready for next command.",
        agent: "agy",
        parsedOptions: [{ key: "1", label: "Stale option" }],
      }).ok
    ).toBe(false);
  });

  it("exposes parsed options on PermissionPrompt, dispatches action: option via HTTP, and redacts options on locked remote", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-opts-"));
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const logPath = path.join(tmpDir, "herdr-calls.jsonl");
    const fakeHerdr = path.join(tmpDir, "fake-herdr.mjs");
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
        workspaces: [
          { workspace_id: "w3A", label: "DESK V2", number: 1, focused: true, agent_status: "blocked", pane_count: 1, tab_count: 1 },
          { workspace_id: "w9T", label: "PERSONAL TAX", number: 2, focused: false, agent_status: "blocked", pane_count: 1, tab_count: 1 }
        ],
        tabs: [
          { workspace_id: "w3A", tab_id: "w3A:t1", label: "lead" },
          { workspace_id: "w9T", tab_id: "w9T:t1", label: "tax" }
        ],
        panes: [
          { pane_id: "w3A:p1", workspace_id: "w3A", tab_id: "w3A:t1", agent: "agy", agent_status: "blocked", state_change_seq: 10, focused: true, cwd: "/Users/alice/Code/desk-v2", tokens: { role: "coordinator" }, title: "blocked" },
          { pane_id: "w9T:p1", workspace_id: "w9T", tab_id: "w9T:t1", agent: "claude", agent_status: "blocked", state_change_seq: 11, focused: false, cwd: "/Users/alice/Documents/Tax", tokens: { role: "coordinator" }, title: "tax blocked" }
        ],
        agents: [
          { pane_id: "w3A:p1", agent: "agy", agent_status: "blocked", state_change_seq: 10, tokens: { role: "coordinator" } },
          { pane_id: "w9T:p1", agent: "claude", agent_status: "blocked", state_change_seq: 11, tokens: { role: "coordinator" } }
        ]
      }
    }
  }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "list") {
  console.log(JSON.stringify({
    result: {
      agents: [
        { pane_id: "w3A:p1", agent: "agy", agent_status: "blocked", state_change_seq: 10, tokens: { role: "coordinator" } },
        { pane_id: "w9T:p1", agent: "claude", agent_status: "blocked", state_change_seq: 11, tokens: { role: "coordinator" } }
      ]
    }
  }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "get") {
  const seq = args[2] === "w9T:p1" ? 11 : 10;
  console.log(JSON.stringify({
    result: {
      agent: { pane_id: args[2], agent: "agy", agent_status: "working", state_change_seq: seq }
    }
  }));
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "send-keys") {
  fs.writeFileSync(${JSON.stringify(path.join(tmpDir, "cleared.flag"))}, args[2] || "1");
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "read") {
  const clearedFile = ${JSON.stringify(path.join(tmpDir, "cleared.flag"))};
  if (fs.existsSync(clearedFile) && fs.readFileSync(clearedFile, "utf8") === args[2]) {
    console.log("Working...");
    process.exit(0);
  }
  if (args[2] === "w3A:p1") {
    console.log([
      "Requesting permission for: run_command",
      "❯ 1. Allow once",
      "  2. Allow for this conversation",
      "  3. Allow globally",
      "  4. Deny",
    ].join("\\n"));
  } else {
    console.log([
      "Do you want to submit private tax filing?",
      "❯ 1. Yes, submit secret tax form",
      "  2. No, cancel",
    ].join("\\n"));
  }
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o700 }
    );
    fs.chmodSync(fakeHerdr, 0o700);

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

    const preLocal = http.createServer();
    const localPort = await listenServer(preLocal);
    await new Promise<void>((r) => preLocal.close(() => r()));
    const guard = makeSecurityGuard({ localPort, devOrigins: [], tailnet: cfg.tailnet });
    const srv = createDeskServer(
      { cfg: { ...cfg, port: localPort }, guard, store, herdr, askJake, rollover, voice },
      { portKind: "local", pollMs: 0 }
    );
    srvRef = srv;
    await srv.refreshSnapshot();
    await new Promise<void>((resolve, reject) => {
      srv.server.once("error", reject);
      srv.server.listen(localPort, "127.0.0.1", () => resolve());
    });
    cleanupHandles.push(async () => {
      await srv.close();
      store.close();
    });

    const base = `http://127.0.0.1:${localPort}`;
    const snap = (await (await fetch(`${base}/api/snapshot`)).json()) as DeskSnapshot;
    const pubPerm = snap.permissions.find((p) => p.paneId === "w3A:p1")!;
    expect(pubPerm.id).toMatch(/^perm-w3A:p1-[0-9a-f]{12}$/);
    expect(pubPerm.options?.length).toBe(4);
    expect(pubPerm.options?.[1]?.label).toBe("Allow for this conversation");

    // Redacted remote snapshot MUST strip options, promptFingerprint, and content-derived ID from private permission
    const redacted = redactSnapshotForRemote(snap, { allowLocalSpaces: false });
    const privPermRedacted = redacted.permissions.find((p) => p.paneId === "w9T:p1");
    expect(privPermRedacted?.id).toBe("perm-private-w9T:p1");
    expect(privPermRedacted?.promptFingerprint).toBeUndefined();
    expect(privPermRedacted?.options).toEqual([]);
    expect(privPermRedacted?.allowOther).toBe(false);

    // Invalid optionKey rejected with 400 (before consuming the prompt)
    const badOptRes = await fetch(`${base}/api/permissions/${encodeURIComponent(pubPerm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ action: "option", optionKey: "9", requestId: "opt-9" }),
    });
    expect(badOptRes.status).toBe(400);

    // Structured action: "option" works cleanly even without legacy paneId/confirmed boilerplate
    const optRes = await fetch(`${base}/api/permissions/${encodeURIComponent(pubPerm.id)}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ action: "option", optionKey: "3", requestId: "opt-3" }),
    });
    expect(optRes.status).toBe(200);
    expect(await optRes.json()).toEqual({
      delivered: true,
      paneId: "w3A:p1",
      sentKeys: ["down", "down", "enter"],
      mode: "tui_option",
    });

    const calls = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    expect(calls.some((c) => c.join(" ") === "pane send-keys w3A:p1 down down enter")).toBe(true);
  });
});

describe("Wave 1 Feature #6: Rolling 5h Quota Burn Telemetry & Run-Out Projection", () => {
  it("sums rolling 5h & 30m tokens across agy, claude, codex, projects run-out accurately, and redacts private Space labels remotely", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-burn-"));
    cleanupHandles.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const home = path.join(tmp, "home");
    const v1Dir = path.join(tmp, "desk-v1");
    const nowMs = Date.parse("2026-11-29T19:00:00.000Z");
    const isoAgo = (mins: number) => new Date(nowMs - mins * 60_000).toISOString();

    // 1) Agy transcript: 1 old (>5h ignored), 1 within 5h (4h ago), 1 within 30m (10m ago) + dup step_index
    const agySid = "agy-sess-1";
    const agyDir = path.join(home, ".gemini", "antigravity-cli", "brain", agySid, ".system_generated", "logs");
    fs.mkdirSync(agyDir, { recursive: true });
    fs.mkdirSync(path.join(v1Dir, "agy-sessions"), { recursive: true });
    const agyPath = path.join(agyDir, "transcript.jsonl");
    fs.writeFileSync(
      agyPath,
      [
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: isoAgo(360), input_tokens: 99_999, output_tokens: 1 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, created_at: isoAgo(120), input_tokens: 80_000, output_tokens: 20_000 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, created_at: isoAgo(10), input_tokens: 45_000, output_tokens: 5_000 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, created_at: isoAgo(10), input_tokens: 45_000, output_tokens: 5_000 }),
      ].join("\n") + "\n"
    );
    fs.writeFileSync(
      path.join(v1Dir, "agy-sessions", "w3A_p1.json"),
      JSON.stringify({ pane_id: "w3A:p1", session_id: agySid, transcript_path: agyPath })
    );

    // 2) Claude transcript: duplicate streaming records for same message.id must NOT double-count
    const clSid = "claude-sess-1";
    const clDir = path.join(home, ".claude", "projects", "demo");
    fs.mkdirSync(clDir, { recursive: true });
    const clPath = path.join(clDir, `${clSid}.jsonl`);
    fs.writeFileSync(
      clPath,
      [
        JSON.stringify({
          type: "assistant",
          timestamp: isoAgo(20),
          message: { id: "msg_1", usage: { input_tokens: 1000, cache_creation_input_tokens: 19000, output_tokens: 500 } },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: isoAgo(19),
          message: { id: "msg_1", usage: { input_tokens: 1000, cache_creation_input_tokens: 19000, output_tokens: 1000 } },
        }),
      ].join("\n") + "\n"
    );

    // 3) Codex transcript: subtracts cached_input_tokens and dedupes consecutive total_token_usage
    const cxSid = "codex-sess-1";
    const cxDir = path.join(home, ".codex", "sessions", "2026", "11", "29");
    fs.mkdirSync(cxDir, { recursive: true });
    const cxPath = path.join(cxDir, `rollout-2026-11-29-${cxSid}.jsonl`);
    fs.writeFileSync(
      cxPath,
      [
        JSON.stringify({
          type: "event_msg",
          timestamp: isoAgo(15),
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 55_000, cached_input_tokens: 50_000, output_tokens: 500 },
              total_token_usage: { total_tokens: 55_500 },
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: isoAgo(15),
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 55_000, cached_input_tokens: 50_000, output_tokens: 500 },
              total_token_usage: { total_tokens: 55_500 },
            },
          },
        }),
      ].join("\n") + "\n"
    );

    const agyScan = await scanTranscriptBurnAsync(agyPath, "agy", nowMs);
    expect(agyScan).toEqual({ tokens5h: 150_000, tokens30m: 50_000, sawTokenFields: true, partial: false });
    const clScan = await scanTranscriptBurnAsync(clPath, "claude", nowMs);
    expect(clScan).toEqual({ tokens5h: 21_000, tokens30m: 21_000, sawTokenFields: true, partial: false });
    const cxScan = await scanTranscriptBurnAsync(cxPath, "codex", nowMs);
    expect(cxScan).toEqual({ tokens5h: 5_500, tokens30m: 5_500, sawTokenFields: true, partial: false });

    // Run-out projection unit checks
    const fastBurn = projectQuotaBurnWindow({
      account: "g",
      label: "Neon",
      quota: {
        account: "g",
        label: "Neon",
        state: "ok",
        sessionPct: 70,
        sessionResetAt: new Date(nowMs + 180 * 60_000).toISOString(),
        weekPct: 40,
        weekResetAt: null,
        ageS: 10,
        stale: false,
        reason: null,
      },
      history: [
        { atMs: nowMs - 30 * 60_000, pct: 55 },
        { atMs: nowMs, pct: 70 },
      ],
      engineTokens5h: 150_000,
      engineTokens30m: 50_000,
      nowMs,
    });
    // 15% in 30m = 30%/hr -> remaining 30% hits 100% in 60 min (before 180m reset!)
    expect(fastBurn.burnPctPerHour).toBe(30);
    expect(fastBurn.minutesToRunOut).toBe(60);
    expect(fastBurn.projectedRunOutAt).toBe(new Date(nowMs + 60 * 60_000).toISOString());

    const safeBurn = projectQuotaBurnWindow({
      account: "c",
      label: "Claude (c)",
      quota: {
        account: "c",
        label: "Claude (c)",
        state: "ok",
        sessionPct: 20,
        sessionResetAt: new Date(nowMs + 60 * 60_000).toISOString(),
        weekPct: 10,
        weekResetAt: null,
        ageS: 10,
        stale: false,
        reason: null,
      },
      history: [
        { atMs: nowMs - 30 * 60_000, pct: 15 },
        { atMs: nowMs, pct: 20 },
      ],
      engineTokens5h: 21_000,
      engineTokens30m: 21_000,
      nowMs,
    });
    // 10%/hr with 80% remaining = 480m > 60m until reset -> pace is SAFE -> null run-out!
    expect(safeBurn.burnPctPerHour).toBe(10);
    expect(safeBurn.minutesToRunOut).toBeNull();
    expect(safeBurn.projectedRunOutAt).toBeNull();

    // End-to-end QuotaBurnService + remote redaction of private Space label
    const demo = buildDemoFixture();
    const pubAgySpace: Space = { ...demo.spaces[1]!, label: "DESK V2", local: false };
    const privClaudeSpace: Space = {
      ...demo.spaces[2]!,
      spaceKey: spaceKey("PERSONAL HEALTH"),
      label: "PERSONAL HEALTH",
      local: true,
      panes: [{ ...demo.spaces[2]!.panes[0]!, paneId: "w2T:p17C", agent: "claude", local: true }],
    };
    const codexSpace: Space = { ...demo.spaces[3]!, label: "AURORA BOOKING", local: false };

    const quotas: QuotaAccountTelemetry[] = [
      {
        account: "g",
        label: "Neon",
        state: "ok",
        sessionPct: 60,
        sessionResetAt: new Date(nowMs + 180 * 60_000).toISOString(),
        weekPct: 45,
        weekResetAt: null,
        ageS: 5,
        stale: false,
        reason: null,
      },
      {
        account: "c",
        label: "Claude (c)",
        state: "ok",
        sessionPct: 15,
        sessionResetAt: new Date(nowMs + 120 * 60_000).toISOString(),
        weekPct: 10,
        weekResetAt: null,
        ageS: 5,
        stale: false,
        reason: null,
      },
      {
        account: "cx",
        label: "Codex (cx)",
        state: "ok",
        sessionPct: null,
        sessionResetAt: null,
        weekPct: 8,
        weekResetAt: null,
        ageS: 5,
        stale: false,
        reason: null,
      },
    ];

    const burnSvc = createQuotaBurnService({
      deskV1StateDir: v1Dir,
      homeDir: home,
      clock: () => nowMs,
    });
    const sessionIds = new Map<string, string | null>([
      ["w2T:p17C", clSid],
      ["w2B:p4A", cxSid],
    ]);

    const burn = await burnSvc.refreshNow([pubAgySpace, privClaudeSpace, codexSpace], quotas, sessionIds);
    expect(burn.windowHours).toBe(5);
    expect(burn.paceMinutes).toBe(30);
    expect(burn.totalTokens5h).toBe(176_500);
    expect(burn.partial).toBe(false);
    expect(burn.spaces.map((s) => s.label)).toEqual(["DESK V2", "PERSONAL HEALTH", "AURORA BOOKING"]);
    expect(burn.spaces[0]?.tokens5h).toBe(150_000);
    expect(burn.spaces[1]?.local).toBe(true);
    expect(burn.windows.length).toBe(3);

    // Remote locked snapshot MUST replace private Space label with "Private Space" while preserving exact burn math
    const snap: DeskSnapshot = {
      schemaVersion: "desk-v2-1",
      generatedAt: nowMs,
      port: 8765,
      herdrOnline: true,
      herdrError: null,
      spaces: [pubAgySpace, privClaudeSpace, codexSpace],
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
      telemetry: { ...demo.telemetry, quotas, quotaBurn: burn },
    };

    const lockedRemote = redactSnapshotForRemote(snap, { allowLocalSpaces: false });
    const remoteBurn = lockedRemote.telemetry.quotaBurn!;
    expect(remoteBurn.totalTokens5h).toBe(176_500);
    expect(remoteBurn.spaces[0]?.label).toBe("DESK V2");
    expect(remoteBurn.spaces[1]?.label).toBe(REMOTE_REDACTED_PRIVATE_SPACE_LABEL);
    expect(remoteBurn.spaces[1]?.tokens5h).toBe(21_000);
    expect(remoteBurn.spaces[1]?.sharePct).toBe(burn.spaces[1]?.sharePct);
    expect(JSON.stringify(remoteBurn)).not.toContain("PERSONAL HEALTH");

    // Unlocked remote snapshot restores the real label
    const unlockedRemote = redactSnapshotForRemote(snap, { allowLocalSpaces: true });
    expect(unlockedRemote.telemetry.quotaBurn?.spaces[1]?.label).toBe("PERSONAL HEALTH");

    // Effect Schema decodes the full Wave 1 DeskSnapshot cleanly
    const decoded = Schema.decodeUnknownSync(DeskSnapshot)(lockedRemote);
    expect(decoded.telemetry.quotaBurn?.totalTokens5h).toBe(176_500);
  });
});
