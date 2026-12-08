import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { DeskSnapshot, EMPTY_FLEET_TELEMETRY, type FeedItem } from "@desk-v2/schema";
import {
  computeCodexContextPct,
  computeContextPct,
  contextWindowForModel,
  createPaneMetadataResolver,
  createSqliteEventStore,
  detectOffloadBadge,
  encodeClaudeProjectDirName,
  formatModelWithEffort,
  makeHerdrAdapter,
  mergeSessionMetadata,
  parseClaudeTranscriptMetadata,
  parseCodexTranscriptMetadata,
  parseTerminalFooterMetadata,
  readAgyStatusMap,
  readPaneStatusMap,
  redactSnapshotForRemote,
} from "@desk-v2/server";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

describe("Session metadata: status files, terminal footers, transcripts, and offload badges", () => {
  it("reads agy-status and optional claude/codex/pane status files without idle expiry while rejecting malformed values", () => {
    const tmp = makeTempDir("desk-v2-meta-status-");
    const agyDir = path.join(tmp, "agy-status");
    const claudeDir = path.join(tmp, "claude-status");
    const codexDir = path.join(tmp, "codex-status");
    fs.mkdirSync(agyDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const sixHoursAgo = Math.floor(Date.now() / 1000) - 6 * 3600;
    fs.writeFileSync(
      path.join(agyDir, "w3A_p8.json"),
      JSON.stringify({
        pane_id: "w3A:p8",
        model: "Gemini 4 Neon (XHigh)",
        effort: null,
        ctx_pct: 31,
        quota_5h: 3,
        quota_wk: 93,
        updated_at: sixHoursAgo,
      })
    );
    fs.writeFileSync(
      path.join(agyDir, ".w3A_p8.tmp.json"),
      JSON.stringify({ pane_id: "w3A:p8", model: "Ignored Hidden", ctx_pct: 99 })
    );
    fs.writeFileSync(
      path.join(claudeDir, "w3J_p1.json"),
      JSON.stringify({
        pane_id: "w3J:p1",
        model: "claude-opus-5-5",
        effort: "high",
        ctx_tokens: 270_000,
        quota_wk: 1,
        updated_at: sixHoursAgo,
      })
    );
    fs.writeFileSync(
      path.join(codexDir, "w3K_p1.json"),
      JSON.stringify({
        pane_id: "w3K:p1",
        model: "gpt-6.2-astra",
        effort: "xhigh",
        ctx_pct: 150, // malformed > 100 -> must become null
        quota_5h: -5, // malformed < 0 -> must become null
        quota_wk: 20,
      })
    );
    fs.writeFileSync(path.join(codexDir, "broken.json"), "{not-valid-json");

    // Symlink must be skipped safely via O_NOFOLLOW
    const targetFile = path.join(tmp, "outside.json");
    fs.writeFileSync(targetFile, JSON.stringify({ pane_id: "w9Z:p9", model: "Spoof", ctx_pct: 50 }));
    fs.symlinkSync(targetFile, path.join(claudeDir, "symlink.json"));

    const agyOnly = readAgyStatusMap(tmp);
    expect(agyOnly.get("w3A:p8")).toMatchObject({
      model: "Gemini 4 Neon (XHigh)",
      effort: "xhigh",
      ctxPct: 31,
      quota5h: 3,
      quotaWk: 93,
    });
    expect(agyOnly.has("w3J:p1")).toBe(false);

    const allStatus = readPaneStatusMap(tmp);
    expect(allStatus.get("w3J:p1")).toMatchObject({
      model: "Opus 5.5 (High)",
      effort: "high",
      ctxPct: 27,
      quotaWk: 1,
    });
    expect(allStatus.get("w3K:p1")).toMatchObject({
      model: "GPT-6.2 Astra (XHigh)",
      effort: "xhigh",
      ctxPct: null,
      quota5h: null,
      quotaWk: 20,
    });
    expect(allStatus.has("w9Z:p9")).toBe(false);
  });

  it("parses Claude Code terminal footers across custom statusline, standard formats, ANSI escapes, and prose isolation", () => {
    // 1. Live statusline format with chat prose above the divider quoting another model/ctx
    const liveClaude = [
      "⏺ Let's compare Sonnet 4.5 · low · ctx 99% against Opus.",
      "※ recap: Finished research and summary.",
      "                                              new task? /clear to save 273.1k tokens",
      "────────────────────────────────────────── READ USERS JAKE SCRATCH ─",
      "❯",
      "────────────────────────────────────────────────────────────────────",
      "  \x1b[1mOpus 5.5\x1b[0m · \x1b[36mhigh\x1b[0m · ctx 27% · c wk 1% | cx wk 15%",
      "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents",
    ].join("\n");

    expect(parseTerminalFooterMetadata(liveClaude, "claude")).toEqual({
      model: "Opus 5.5 (High)",
      effort: "high",
      ctxPct: 27,
      quota5h: null,
      quotaWk: 1,
    });

    // 2. Sonnet with (1M context) and "XX% context left"
    const sonnetLeft = [
      "────────────────────────────────────────────────────────────────────",
      "  Sonnet 4.5 (1M context) · 62% context left",
    ].join("\n");
    expect(parseTerminalFooterMetadata(sonnetLeft, "claude")).toEqual({
      model: "Sonnet 4.5",
      effort: null,
      ctxPct: 38,
      quota5h: null,
      quotaWk: null,
    });

    // 3. Claude 3.7 Sonnet + auto-compact remaining
    const claudeAutoCompact = [
      "Claude 3.7 Sonnet · medium",
      "Context left until auto-compact: 18%",
    ].join("\n");
    expect(parseTerminalFooterMetadata(claudeAutoCompact, "claude")).toEqual({
      model: "Sonnet 3.7 (Medium)",
      effort: "medium",
      ctxPct: 82,
      quota5h: null,
      quotaWk: null,
    });

    // 4. Haiku with colon syntax + 5h/wk quotas + bidi control chars stripped
    const haikuQuotas = "  Haiku 4.5\u202E | ctx: 12% | c 5h 18% | c wk 40%\n";
    expect(parseTerminalFooterMetadata(haikuQuotas, "claude")).toEqual({
      model: "Haiku 4.5",
      effort: null,
      ctxPct: 12,
      quota5h: 18,
      quotaWk: 40,
    });

    // 5. Raw API model ID in footer
    const apiIdFooter = "  claude-opus-4-6 · xhigh · Context 44% used\n";
    expect(parseTerminalFooterMetadata(apiIdFooter, "claude")).toEqual({
      model: "Opus 4.6 (XHigh)",
      effort: "xhigh",
      ctxPct: 44,
      quota5h: null,
      quotaWk: null,
    });
  });

  it("parses Codex terminal footers across live Context-used format and model/effort/context-left variants", () => {
    // 1. Live Codex footer (no model shown on screen, only Context % used + session UUID)
    const liveCodex = [
      "› Ask Codex to do anything",
      "",
      "  \x1b[2mContext 14% used · 01a229eb-ff4b-7421-ad90-a601badde89d\x1b[0m",
      "  ← for agents · ? for shortcuts       ⚠ 2 warnings · f2 to view",
    ].join("\n");
    expect(parseTerminalFooterMetadata(liveCodex, "codex")).toEqual({
      model: null,
      effort: null,
      ctxPct: 14,
      quota5h: null,
      quotaWk: null,
    });

    // 2. Standard Codex CLI footer: gpt-5.4 high · 72% left · ~/Code/repo
    expect(parseTerminalFooterMetadata("  gpt-5.4 high · 72% left · ~/Code/desk-v2\n", "codex")).toEqual({
      model: "GPT-5.4 (High)",
      effort: "high",
      ctxPct: 28,
      quota5h: null,
      quotaWk: null,
    });

    // 3. gpt-5.3-codex xhigh · 85% context left
    expect(parseTerminalFooterMetadata("  gpt-5.3-codex xhigh · 85% context left\n", "codex")).toEqual({
      model: "GPT-5.3 Codex (XHigh)",
      effort: "xhigh",
      ctxPct: 15,
      quota5h: null,
      quotaWk: null,
    });

    // 4. gpt-6.2-astra with cx quotas (and ignores c wk)
    const astraFooter = "  gpt-6.2-astra · xhigh · 14% context used · c wk 1% | cx 5h 9% | cx wk 20%\n";
    expect(parseTerminalFooterMetadata(astraFooter, "codex")).toEqual({
      model: "GPT-6.2 Astra (XHigh)",
      effort: "xhigh",
      ctxPct: 14,
      quota5h: 9,
      quotaWk: 20,
    });

    // 5. o3 / o4-mini / codex-mini
    expect(parseTerminalFooterMetadata("  o3 · medium · 40% context left\n", "codex")).toEqual({
      model: "o3 (Medium)",
      effort: "medium",
      ctxPct: 60,
      quota5h: null,
      quotaWk: null,
    });
    expect(parseTerminalFooterMetadata("  codex-mini-latest · 100% left\n", "codex")).toEqual({
      model: "Codex Mini",
      effort: null,
      ctxPct: 0,
      quota5h: null,
      quotaWk: null,
    });
  });

  it("handles missing footers, malformed numbers, quota-left disambiguation, and model switches cleanly", () => {
    expect(parseTerminalFooterMetadata("", "claude")).toEqual({
      model: null,
      effort: null,
      ctxPct: null,
      quota5h: null,
      quotaWk: null,
    });
    expect(parseTerminalFooterMetadata("Just normal terminal output\nno status line here\n", "codex")).toEqual({
      model: null,
      effort: null,
      ctxPct: null,
      quota5h: null,
      quotaWk: null,
    });

    // Out-of-range and negative percentages must yield null
    expect(parseTerminalFooterMetadata("  Opus 5.5 · ctx 999% · c wk 150%\n", "claude")).toEqual({
      model: "Opus 5.5",
      effort: null,
      ctxPct: null,
      quota5h: null,
      quotaWk: null,
    });
    expect(parseTerminalFooterMetadata("  Opus 5.5 · ctx -5%\n", "claude").ctxPct).toBeNull();
    expect(parseTerminalFooterMetadata("  gpt-6.2 · 140% context left\n", "codex").ctxPct).toBeNull();
    expect(parseTerminalFooterMetadata("  gpt-6.2 · -10% context used\n", "codex").ctxPct).toBeNull();
    expect(parseTerminalFooterMetadata("  Opus 5.5 · ctx NaN%\n", "claude").ctxPct).toBeNull();

    // "5h 72% left" is a quota window, NOT context window
    expect(parseTerminalFooterMetadata("  gpt-6.2 · 5h 72% left\n", "codex").ctxPct).toBeNull();

    // Switching from Opus 5.5 (High) to Haiku 4.5 (no effort) must NOT retain stale "(High)"
    const switched = mergeSessionMetadata(
      { model: "Haiku 4.5", effort: null, ctxPct: 12, quota5h: null, quotaWk: null },
      null,
      { model: "Opus 5.5 (High)", effort: "high", ctxPct: 45, quota5h: null, quotaWk: 1 }
    );
    expect(switched).toEqual({
      model: "Haiku 4.5",
      effort: null,
      ctxPct: 12,
      quota5h: null,
      quotaWk: 1,
    });

    // Preserving effort on same model when footer only returns base model
    expect(formatModelWithEffort("Gemini 4 Neon (XHigh)", null)).toEqual({
      model: "Gemini 4 Neon (XHigh)",
      effort: "xhigh",
    });
  });

  it("extracts Claude and Codex model, effort, and baseline-adjusted context % from JSONL transcripts", () => {
    const claudeJsonl = [
      JSON.stringify({ type: "assistant", message: { model: "<synthetic>", usage: { input_tokens: 999999 } } }),
      JSON.stringify({
        type: "assistant",
        message: {
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 4,
            cache_creation_input_tokens: 5983,
            cache_read_input_tokens: 266834,
            output_tokens: 179,
          },
        },
      }),
    ].join("\n");
    expect(parseClaudeTranscriptMetadata(claudeJsonl)).toEqual({
      model: "Opus 5.5",
      effort: null,
      ctxPct: 27,
      quota5h: null,
      quotaWk: null,
    });

    // Exact match to live Codex w3K:p1: (47568 - 12000) / (258400 - 12000) = 14.43% -> 14%
    expect(computeCodexContextPct(47568, 258400)).toBe(14);
    const codexJsonl = [
      JSON.stringify({ type: "session_meta", payload: { cli_version: "0.172.0" } }),
      JSON.stringify({
        type: "turn_context",
        payload: {
          model: "gpt-6.2-astra",
          effort: "xhigh",
        },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            model_context_window: 258400,
            last_token_usage: { input_tokens: 46756, output_tokens: 812, total_tokens: 47568 },
          },
          rate_limits: {
            primary: { used_percent: 12 },
            secondary: { used_percent: 24 },
          },
        },
      }),
    ].join("\n");
    expect(parseCodexTranscriptMetadata(codexJsonl)).toEqual({
      model: "GPT-6.2 Astra (XHigh)",
      effort: "xhigh",
      ctxPct: 14,
      quota5h: 12,
      quotaWk: 24,
    });
  });

  it("detects accurate offload badges (Worker A, Worker B, GCP Spot, Opus review, Astra review) with recency priority", () => {
    const mkFeed = (texts: string[]): FeedItem[] =>
      texts.map((text, i) => ({
        id: `f-${i}`,
        paneId: "w3A:p1",
        role: "assistant",
        text,
        at: "2026-11-29T22:00:00Z",
        local: false,
      }));

    expect(detectOffloadBadge("", mkFeed(["Running remote-suite worker-a desk-v2 test 'pnpm test'"]))).toBe("Worker A");
    expect(detectOffloadBadge("", mkFeed(["Running remote-suite worker-b desk-v2 test 'pnpm test'"]))).toBe("Worker B");
    expect(detectOffloadBadge("", mkFeed(["Switched to worker-b for suite"]))).toBe("Worker B");
    expect(detectOffloadBadge("", mkFeed(["Spinning up c2d-standard-8 via ff-gcp-burst"]))).toBe("GCP Spot");
    expect(detectOffloadBadge("", mkFeed(["Running blind review via ff-opus-review"]))).toBe("Opus review");
    expect(detectOffloadBadge("", mkFeed(["Running adversarial review via ff-astra-review"]))).toBe("Astra review");

    // Newest feed item wins over older feed item
    expect(
      detectOffloadBadge("", mkFeed(["Earlier test on worker-a", "Now running ff-astra-review"]))
    ).toBe("Astra review");
    expect(
      detectOffloadBadge("", mkFeed(["Earlier test on worker-a", "Now running on worker-b"]))
    ).toBe("Worker B");

    // Title takes precedence over older feed items
    expect(detectOffloadBadge("COORDINATOR · ff-opus-review", mkFeed(["worker-a"]))).toBe("Opus review");

    // Normal Claude prose mentioning "Opus 5.5" without review must NOT trigger "Opus review"
    expect(detectOffloadBadge("COORDINATOR · idle", mkFeed(["Using Opus 5.5 for research synthesis."]))).toBeNull();
  });

  it("populates live agy, claude, and codex panes via Herdr adapter with caching, idle retention, session reset, and privacy redaction", async () => {
    const tmp = makeTempDir("desk-v2-meta-live-");
    const homeDir = path.join(tmp, "home");
    const deskV1Dir = path.join(tmp, "desk-v1");
    const agyStatusDir = path.join(deskV1Dir, "agy-status");
    const codexSessionDir = path.join(homeDir, ".codex", "sessions", "2026", "11", "29");
    fs.mkdirSync(agyStatusDir, { recursive: true });
    fs.mkdirSync(codexSessionDir, { recursive: true });

    const agyUpdatedSec = Math.floor(Date.now() / 1000) - 3600;
    fs.writeFileSync(
      path.join(agyStatusDir, "w3A_p8.json"),
      JSON.stringify({
        pane_id: "w3A:p8",
        model: "Gemini 4 Neon (XHigh)",
        effort: null,
        ctx_pct: 31,
        quota_5h: 3,
        quota_wk: 93,
        updated_at: agyUpdatedSec,
      })
    );

    // Create a Codex transcript > 256 KB with turn_context in head and token_count in tail
    const codexSid = "01a229eb-ff4b-7421-ad90-a601badde89d";
    const paddingLine = JSON.stringify({ type: "response_item", payload: { type: "pad", text: "x".repeat(4000) } });
    const codexLines = [
      JSON.stringify({ type: "session_meta", payload: { cli_version: "0.172.0" } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-astra", effort: "xhigh" } }),
      ...Array.from({ length: 75 }, () => paddingLine),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            model_context_window: 258400,
            last_token_usage: { input_tokens: 46756, output_tokens: 812, total_tokens: 47568 },
          },
        },
      }),
    ];
    fs.writeFileSync(
      path.join(codexSessionDir, `rollout-2026-11-29T17-47-41-${codexSid}.jsonl`),
      codexLines.join("\n") + "\n"
    );

    const stateFile = path.join(tmp, "herdr-state.json");
    const readsFile = path.join(tmp, "pane-reads.log");
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        claudeSeq: 100,
        claudeSid: "eefbec7e-3c30-4a89-8a1d-c61afe567e1d",
        claudeFooter: "──────────────────────────────────\n  Opus 5.5 · high · ctx 27% · c wk 1% | cx wk 15%\n",
        codexFooter: "› Ask Codex to do anything\n\n  Context 14% used · 01a229eb-ff4b-7421-ad90-a601badde89d\n",
        privClaudeFooter: "──────────────────────────────────\n  Sonnet 4.6 · medium · ctx 35% · c wk 4%\n",
      })
    );

    const fakeHerdr = path.join(tmp, "fake-herdr.mjs");
    fs.writeFileSync(
      fakeHerdr,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
if (args[0] === "api" && args[1] === "snapshot") {
  console.log(JSON.stringify({
    result: {
      snapshot: {
        workspaces: [
          { workspace_id: "w3A", label: "DESK V2", number: 1, focused: true, agent_status: "working", pane_count: 1, tab_count: 1 },
          { workspace_id: "w3J", label: "TUI SCOUT", number: 2, focused: false, agent_status: "idle", pane_count: 1, tab_count: 1 },
          { workspace_id: "w3K", label: "VG CREATIVE", number: 3, focused: false, agent_status: "idle", pane_count: 1, tab_count: 1 },
          { workspace_id: "w3T", label: "TAX VAULT", number: 4, focused: false, agent_status: "idle", pane_count: 1, tab_count: 1 }
        ],
        tabs: [
          { workspace_id: "w3A", tab_id: "w3A:t8" },
          { workspace_id: "w3J", tab_id: "w3J:t1" },
          { workspace_id: "w3K", tab_id: "w3K:t1" },
          { workspace_id: "w3T", tab_id: "w3T:t1" }
        ],
        panes: [
          { pane_id: "w3A:p8", workspace_id: "w3A", tab_id: "w3A:t8", agent: "agy", agent_status: "working", focused: true, cwd: "/Users/alice/Code/desk-v2", tokens: { role: "coordinator" }, title: "COORDINATOR · working" },
          { pane_id: "w3J:p1", workspace_id: "w3J", tab_id: "w3J:t1", agent: "claude", agent_status: "idle", focused: false, cwd: "/Users/alice/scratch/tui", state_change_seq: state.claudeSeq, agent_session: { value: state.claudeSid }, tokens: { role: "coordinator" }, title: "COORDINATOR · idle" },
          { pane_id: "w3K:p1", workspace_id: "w3K", tab_id: "w3K:t1", agent: "codex", agent_status: "idle", focused: false, cwd: "/Users/alice/Code/vg", state_change_seq: 200, agent_session: { value: ${JSON.stringify(codexSid)} }, tokens: { role: "coordinator" }, title: "COORDINATOR · idle" },
          { pane_id: "w3T:p1", workspace_id: "w3T", tab_id: "w3T:t1", agent: "claude", agent_status: "idle", focused: false, cwd: "/Users/alice/Documents/Tax/2026", state_change_seq: 300, tokens: { role: "coordinator" }, title: "COORDINATOR · idle" }
        ],
        agents: []
      }
    }
  }));
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "read") {
  const paneId = args[2];
  fs.appendFileSync(${JSON.stringify(readsFile)}, paneId + "\\n");
  if (paneId === "w3J:p1") process.stdout.write(state.claudeFooter);
  else if (paneId === "w3K:p1") process.stdout.write(state.codexFooter);
  else if (paneId === "w3T:p1") process.stdout.write(state.privClaudeFooter);
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o700 }
    );
    fs.chmodSync(fakeHerdr, 0o700);

    let nowMs = Date.parse("2026-11-29T22:15:00.000Z");
    const store = createSqliteEventStore(":memory:");
    try {
      const herdr = makeHerdrAdapter({
        deskV1StateDir: deskV1Dir,
        seatsDir: tmp,
        scratchDir: tmp,
        userName: "Alice",
        privacy: { shareableRoots: ["/Users/alice/Code", "/Users/alice/scratch"], allowSyntheticPaths: true },
        store,
        herdrBin: fakeHerdr,
        homeDir,
        clock: () => nowMs,
      });

      // Poll 1: populates agy, claude, codex, and private claude cleanly
      const snap1 = await Effect.runPromise(herdr.readSnapshot(new Map()));
      expect(snap1.online).toBe(true);
      const byLabel = new Map(snap1.spaces.map((s) => [s.label, s]));

      const agySpace = byLabel.get("DESK V2")!;
      expect(agySpace.ctxPct).toBe(31);
      expect(agySpace.panes[0]).toMatchObject({
        agent: "agy",
        model: "Gemini 4 Neon (XHigh)",
        effort: "xhigh",
        ctxPct: 31,
        quota5h: 3,
        quotaWk: 93,
      });

      const claudeSpace = byLabel.get("TUI SCOUT")!;
      expect(claudeSpace.ctxPct).toBe(27);
      expect(claudeSpace.panes[0]).toMatchObject({
        agent: "claude",
        model: "Opus 5.5 (High)",
        effort: "high",
        ctxPct: 27,
        quotaWk: 1,
      });

      const codexSpace = byLabel.get("VG CREATIVE")!;
      expect(codexSpace.ctxPct).toBe(14);
      expect(codexSpace.panes[0]).toMatchObject({
        agent: "codex",
        model: "GPT-6.2 Astra (XHigh)",
        effort: "xhigh",
        ctxPct: 14,
      });

      const privSpace = byLabel.get("TAX VAULT")!;
      expect(privSpace.local).toBe(true);
      expect(privSpace.panes[0]).toMatchObject({
        model: "Sonnet 4.6 (Medium)",
        effort: "medium",
        ctxPct: 35,
      });

      const readCountAfterPoll1 = fs.readFileSync(readsFile, "utf8").trim().split("\n").length;
      expect(readCountAfterPoll1).toBe(3);

      // Schema decode + remote privacy redaction verification
      const fullSnap = Schema.decodeUnknownSync(DeskSnapshot)({
        schemaVersion: "desk-v2-1",
        generatedAt: nowMs,
        port: 8765,
        herdrOnline: true,
        herdrError: null,
        spaces: snap1.spaces,
        decisions: [],
        permissions: snap1.permissions,
        rolloverCandidates: [],
        voice: {
          engine: "unconfigured",
          label: "Voice standby",
          ready: false,
          isCloud: false,
          audioOut: "browser_tts",
          hint: "standby",
        },
        telemetry: EMPTY_FLEET_TELEMETRY,
      });
      const remoteRedacted = redactSnapshotForRemote(fullSnap);
      const remoteByLabel = new Map(remoteRedacted.spaces.map((s) => [s.label, s]));
      // Non-private claude & codex keep their model/effort/ctxPct on remote
      expect(remoteByLabel.get("TUI SCOUT")?.panes[0]?.model).toBe("Opus 5.5 (High)");
      expect(remoteByLabel.get("VG CREATIVE")?.panes[0]?.model).toBe("GPT-6.2 Astra (XHigh)");
      // Private local Space strictly strips model & effort on remote
      expect(remoteByLabel.get("TAX VAULT")?.panes[0]?.model).toBeNull();
      expect(remoteByLabel.get("TAX VAULT")?.panes[0]?.effort).toBeNull();
      expect(remoteByLabel.get("TAX VAULT")?.panes[0]?.cwd).toBeNull();

      // Poll 2 (2.5s later while idle): ZERO extra herdr pane reads!
      nowMs += 2500;
      const snap2 = await Effect.runPromise(herdr.readSnapshot(new Map()));
      const readCountAfterPoll2 = fs.readFileSync(readsFile, "utf8").trim().split("\n").length;
      expect(readCountAfterPoll2).toBe(3);
      expect(snap2.spaces.find((s) => s.label === "TUI SCOUT")?.panes[0]?.ctxPct).toBe(27);

      // Poll 3: state_change_seq advances and footer temporarily disappears (overlay screen) -> idle retention preserves values!
      nowMs += 5000;
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          claudeSeq: 101,
          claudeSid: "eefbec7e-3c30-4a89-8a1d-c61afe567e1d",
          claudeFooter: "Allow bash tool? [1] Yes [2] No\n",
          codexFooter: "› Ask Codex to do anything\n\n  Context 14% used · 01a229eb-ff4b-7421-ad90-a601badde89d\n",
          privClaudeFooter: "──────────────────────────────────\n  Sonnet 4.6 · medium · ctx 35% · c wk 4%\n",
        })
      );
      const snap3 = await Effect.runPromise(herdr.readSnapshot(new Map()));
      const claudeRetained = snap3.spaces.find((s) => s.label === "TUI SCOUT")!.panes[0]!;
      expect(claudeRetained.model).toBe("Opus 5.5 (High)");
      expect(claudeRetained.ctxPct).toBe(27);

      // Poll 4: sessionId switches (/clear / new session) -> stale metadata resets cleanly
      nowMs += 5000;
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          claudeSeq: 102,
          claudeSid: "11111111-2222-3333-4444-555555555555",
          claudeFooter: "──────────────────────────────────\n  Haiku 4.5 · ctx 2%\n",
          codexFooter: "› Ask Codex to do anything\n\n  Context 14% used · 01a229eb-ff4b-7421-ad90-a601badde89d\n",
          privClaudeFooter: "──────────────────────────────────\n  Sonnet 4.6 · medium · ctx 35% · c wk 4%\n",
        })
      );
      const snap4 = await Effect.runPromise(herdr.readSnapshot(new Map()));
      const claudeSwitched = snap4.spaces.find((s) => s.label === "TUI SCOUT")!.panes[0]!;
      expect(claudeSwitched.model).toBe("Haiku 4.5");
      expect(claudeSwitched.effort).toBeNull();
      expect(claudeSwitched.ctxPct).toBe(2);
      expect(claudeSwitched.quotaWk).toBeNull();
    } finally {
      store.close();
    }
  });

  it("respects resolver eviction for closed panes without expiring live idle panes", async () => {
    let nowMs = 1_000_000;
    let probeCalls = 0;
    const resolver = createPaneMetadataResolver({
      herdrBin: "unused",
      clock: () => nowMs,
      readVisibleTerminal: async () => {
        probeCalls++;
        return "────────────────────────\n  Opus 5.5 · high · ctx 19%\n";
      },
    });

    const target = {
      paneId: "w9A:p1",
      agent: "claude" as const,
      status: "idle" as const,
      sessionId: "sess-a",
      stateSeq: "1",
      statusFile: undefined,
    };

    const r1 = await resolver.resolveForPanes([target], new Set(["w9A:p1"]));
    expect(r1.get("w9A:p1")?.ctxPct).toBe(19);
    expect(probeCalls).toBe(1);

    // 30s later (under 60s idle TTL): no re-probe
    nowMs += 30_000;
    await resolver.resolveForPanes([target], new Set(["w9A:p1"]));
    expect(probeCalls).toBe(1);

    // Pane disappears -> evicted from cache; reappearing pane probes fresh
    nowMs += 5_000;
    await resolver.resolveForPanes([], new Set());
    await resolver.resolveForPanes([target], new Set(["w9A:p1"]));
    expect(probeCalls).toBe(2);
  });

  it("finds active Claude and Codex transcripts cleanly even with >600 older decoy files", async () => {
    const tmp = makeTempDir("desk-v2-meta-many-files-");
    const homeDir = path.join(tmp, "home");

    // 1. Claude: 650 decoy jsonl files across two project folders, plus target session in encoded cwd folder
    const targetCwd = "/Users/alice/scratch/active-scout";
    const encodedTarget = encodeClaudeProjectDirName(targetCwd)!;
    expect(encodedTarget).toBe("-Users-alice-scratch-active-scout");

    const oldProjectDir = path.join(homeDir, ".claude", "projects", "-Users-alice-Code-old-repo");
    const activeProjectDir = path.join(homeDir, ".claude", "projects", encodedTarget);
    fs.mkdirSync(oldProjectDir, { recursive: true });
    fs.mkdirSync(activeProjectDir, { recursive: true });
    for (let i = 0; i < 650; i++) {
      fs.writeFileSync(path.join(oldProjectDir, `decoy-${String(i).padStart(4, "0")}.jsonl`), "{}\n");
    }
    const claudeSid = "99999999-aaaa-4bbb-8ccc-1234567890ab";
    fs.writeFileSync(
      path.join(activeProjectDir, `${claudeSid}.jsonl`),
      JSON.stringify({
        type: "assistant",
        message: {
          model: "claude-haiku-4-5-20251001",
          usage: { input_tokens: 40_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      }) + "\n"
    );

    // 2. Codex: 700 decoy rollout files in 2025/01/01, plus active rollout in 2026/11/29
    const oldCodexDir = path.join(homeDir, ".codex", "sessions", "2025", "01", "01");
    const newCodexDir = path.join(homeDir, ".codex", "sessions", "2026", "11", "29");
    fs.mkdirSync(oldCodexDir, { recursive: true });
    fs.mkdirSync(newCodexDir, { recursive: true });
    for (let i = 0; i < 700; i++) {
      fs.writeFileSync(
        path.join(oldCodexDir, `rollout-2025-01-01T00-00-00-decoy-${String(i).padStart(4, "0")}.jsonl`),
        "{}\n"
      );
    }
    const codexSid = "01a229eb-ff4b-7421-ad90-a601badde89d";
    fs.writeFileSync(
      path.join(newCodexDir, `rollout-2026-11-29T22-00-00-${codexSid}.jsonl`),
      [
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-astra", effort: "xhigh" } }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { model_context_window: 258400, last_token_usage: { total_tokens: 47568 } },
          },
        }),
      ].join("\n") + "\n"
    );

    const resolver = createPaneMetadataResolver({
      herdrBin: "unused",
      homeDir,
      readVisibleTerminal: async () => "",
    });

    const res = await resolver.resolveForPanes(
      [
        {
          paneId: "w1A:p1",
          agent: "claude",
          status: "idle",
          sessionId: claudeSid,
          stateSeq: "1",
          cwd: targetCwd,
          statusFile: undefined,
        },
        {
          paneId: "w2A:p1",
          agent: "codex",
          status: "idle",
          sessionId: codexSid,
          stateSeq: "1",
          cwd: "/Users/alice/Code/vg",
          statusFile: undefined,
        },
      ],
      new Set(["w1A:p1", "w2A:p1"])
    );

    // Haiku uses 200k window: 40,000 / 200,000 = 20% (NOT 4% from a 1M window!)
    expect(contextWindowForModel("claude-haiku-4-5-20251001", "claude")).toBe(200_000);
    expect(computeContextPct({ ctx_pct: 101 }, "agy")).toBe(100);
    expect(computeContextPct({ ctx_pct: 150 }, "agy")).toBeNull();
    expect(res.get("w1A:p1")).toMatchObject({ model: "Haiku 4.5", ctxPct: 20 });
    expect(res.get("w2A:p1")).toMatchObject({ model: "GPT-6.2 Astra (XHigh)", effort: "xhigh", ctxPct: 14 });
  });

  it("deduplicates overlapping probes and bounds snapshot wait with probeBudgetMs", async () => {
    let probeCalls = 0;
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });

    const resolver = createPaneMetadataResolver({
      herdrBin: "unused",
      probeBudgetMs: 40,
      readVisibleTerminal: async () => {
        probeCalls++;
        await gate;
        return "────────────────────────\n  Opus 5.5 · high · ctx 33%\n";
      },
    });

    const target = {
      paneId: "w8A:p1",
      agent: "claude" as const,
      status: "working" as const,
      sessionId: "sess-overlap",
      stateSeq: "1",
      statusFile: undefined,
    };

    // Two overlapping calls hit the 40ms budget cleanly without stalling and share ONE single probe
    const [r1, r2] = await Promise.all([
      resolver.resolveForPanes([target], new Set(["w8A:p1"])),
      resolver.resolveForPanes([target], new Set(["w8A:p1"])),
    ]);
    expect(probeCalls).toBe(1);
    expect(r1.get("w8A:p1")).toBeUndefined();
    expect(r2.get("w8A:p1")).toBeUndefined();

    // Once the background probe finishes, the next snapshot immediately reads the cached result with zero extra probes
    releaseRead();
    await new Promise((r) => setTimeout(r, 20));
    const r3 = await resolver.resolveForPanes([target], new Set(["w8A:p1"]));
    expect(probeCalls).toBe(1);
    expect(r3.get("w8A:p1")).toMatchObject({ model: "Opus 5.5 (High)", effort: "high", ctxPct: 33 });
  });
});
