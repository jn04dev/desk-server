import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUDIO_BRIDGE_TIMEOUT_ERROR,
  buildDemoFixture,
  createNativeCliController,
  createSqliteEventStore,
  defaultNativeCliConfig,
  formatStaleAgyVoiceError,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeVoiceService,
  NativeCliVoiceEngine,
  ROUTER_AGY_VOICE_ERROR,
  spaceKey,
  startNativeAudioBridge,
  validateNativeCliTarget,
  voiceRejection,
  type NativeCliExecDeps,
  type StaleAgyGuardApi,
  type VoiceConfig,
} from "@desk-v2/server";
import { VoiceSessionRejection, type DeskSnapshot, type Pane, type Space } from "@desk-v2/schema";

const NATIVE = defaultNativeCliConfig();
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-voice-copy-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const fixture = buildDemoFixture();
const athena = fixture.spaces.find((s) => s.label === "ATHENA")!;
const basePane = athena.panes[0]!;

function pane(paneId: string, agent: Pane["agent"], extra: Partial<Pane> = {}): Pane {
  return { ...basePane, paneId, workspaceId: paneId.split(":")[0]!, agent, model: null, local: false, ...extra };
}

function space(label: string, number: number, panes: ReadonlyArray<Pane>, extra: Partial<Space> = {}): Space {
  return {
    ...athena,
    spaceKey: spaceKey(label),
    workspaceId: panes[0]?.workspaceId ?? `w${number}`,
    number,
    label,
    isAthena: false,
    local: false,
    primaryPaneId: panes[0]?.paneId ?? null,
    panes: [...panes],
    ...extra,
  } as Space;
}

/** The Spaces from the reported bug plus one of every rejection shape. */
function voiceSpaces(): Space[] {
  return [
    athena,
    space("Connectors", 6, [pane("w6:p1", "claude"), pane("w6:p2", "claude")]),
    space("Codex Lab", 7, [pane("w7:p1", "codex")]),
    space("Scratch Shell", 8, [pane("w8:p1", "shell")]),
    space("Mixed Tools", 9, [pane("w9:p1", "claude"), pane("w9:p2", "codex")]),
    space("Empty Space", 10, []),
    space("Old Gemini", 11, [pane("w11:p1", "agy", { status: "stopped" })]),
    space("Core Router", 12, [pane("w12:p1", "agy", { model: "Gemini 4 Neon High (Router)" })]),
    space("PERSONAL TAX SECRET", 13, [pane("w13:p1", "agy", { local: true }), pane("w13:p2", "claude", { local: true })], {
      local: true,
    }),
    space("Retired Gemini", 14, [pane("w14:p1", "agy", { role: "retired" })]),
  ];
}

const JARGON = /\b(agy|atg|native cli|pane|f6|f7|binary|engine c|takeover: true)\b/i;

function expectFriendly(error: string): void {
  expect(error.length).toBeGreaterThan(20);
  expect(error).not.toContain("\u2014");
  expect(error).not.toMatch(JARGON);
}

function voiceConfig(enabled = true): VoiceConfig {
  return {
    enabled,
    engine: "native_cli",
    idleResetS: 360,
    sampleRateIn: 16000,
    sampleRateOut: 24000,
    gemini: {
      model: "unused",
      voiceName: "unused",
      apiKeyEnv: "UNUSED_KEY_ENV",
      apiKeyFile: null,
      keychainService: "unused",
      wsUrl: "wss://example.invalid",
    },
    lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 10 },
    nativeCli: NATIVE,
  };
}

function snapshot(spaces: ReadonlyArray<Space>): DeskSnapshot {
  return {
    schemaVersion: "desk-v2-1",
    generatedAt: Date.now(),
    port: 8765,
    herdrOnline: true,
    herdrError: null,
    spaces,
    decisions: [],
    permissions: [],
    rolloverCandidates: [],
    voice: { engine: "native_cli", label: "Engine C", ready: true, isCloud: false, audioOut: "pcm16", hint: "" },
    telemetry: {
      updatedAt: 0,
      host: { hostname: "mac", memUsedGb: 1, memTotalGb: 24, memPct: 4, load1m: 1, cpuCores: 10 },
      minis: [],
      gcpSpot: { activeCount: 0, estimatedMonthUsd: 0, capUsd: 290, vms: [] },
      quotas: [],
    },
  } as DeskSnapshot;
}

/** A Mac where the named pane shows agy's live-call status bar, so Desk sees an active Mac call there. */
function macDeps(livePaneIds: ReadonlyArray<string> = []): NativeCliExecDeps {
  return {
    platform: "darwin",
    switchDelayMs: 1,
    stickyFilePath: path.join(tmpDir(), "sticky"),
    accessExecutable: () => true,
    execFile: async (_file, args) => {
      if (args[0] === "pane" && args[1] === "read" && livePaneIds.includes(args[2]!)) {
        return { stdout: ">\n● Live 00:12 · listening · f6 mute · f7 hang up\nGemini 4 Neon\n", stderr: "" };
      }
      return { stdout: ">\nGemini 4 Neon\n", stderr: "" };
    },
  };
}

function makeHub(spaces: ReadonlyArray<Space>, opts: { deps?: NativeCliExecDeps; enabled?: boolean; stale?: boolean } = {}) {
  const store = createSqliteEventStore(":memory:");
  cleanups.push(() => store.close());
  const stateDir = tmpDir();
  const deps = opts.deps ?? macDeps();
  const staleAgyGuard = opts.stale
    ? ({ checkPaneForVoice: async () => ({ stale: true, pid: 42 }) } as unknown as StaleAgyGuardApi)
    : undefined;
  const voice = makeVoiceService({
    cfg: voiceConfig(opts.enabled ?? true),
    userName: "Alice",
    stateDir,
    getSnapshot: () => snapshot(spaces),
    herdr: makeHerdrAdapter({ deskV1StateDir: "/tmp/unused", seatsDir: "/tmp/unused", scratchDir: "/tmp", userName: "Alice", store, fixture }),
    askJake: makeAskJakeAdapter({ deskV1StateDir: "/tmp/unused", store, fixtureDecisions: [] }),
    store,
    stderrLog: () => {},
    nativeCliController: createNativeCliController({ stateDir, nativeCfg: NATIVE, deps }),
    nativeCliDeps: deps,
    ...(staleAgyGuard ? { staleAgyGuard } : {}),
  });
  return { voice, store, stateDir };
}

const decodeRejection = Schema.decodeUnknownSync(VoiceSessionRejection);

describe("Live Voice rejections read as plain English with additive errorCode metadata (JND-128)", () => {
  it("rejects a Claude pane with friendly copy, unsupported_agent, foundAgent and the Space label", () => {
    const res = validateNativeCliTarget(voiceSpaces(), null, "w6:p1", true);
    expect(res).toEqual({
      ok: false,
      error:
        "Live Voice isn't available in Claude sessions. You're in Connectors (Claude), so switch to a Gemini (Antigravity) Space to use Live Voice.",
      errorCode: "unsupported_agent",
      foundAgent: "claude",
      spaceLabel: "Connectors",
    });
  });

  it("names Codex, terminal and unknown agents in words a non-engineer knows", () => {
    const codex = validateNativeCliTarget(voiceSpaces(), null, "w7:p1", true);
    expect(codex).toMatchObject({ ok: false, errorCode: "unsupported_agent", foundAgent: "codex", spaceLabel: "Codex Lab" });
    if (!codex.ok) expect(codex.error).toMatch(/^Live Voice isn't available in Codex sessions\. You're in Codex Lab \(Codex\)/);

    const shell = validateNativeCliTarget(voiceSpaces(), null, "w8:p1", true);
    expect(shell).toMatchObject({ ok: false, errorCode: "unsupported_agent", foundAgent: "shell" });
    if (!shell.ok) expect(shell.error).toMatch(/^Live Voice isn't available in terminal sessions\./);

    const unknown = voiceRejection.unsupportedAgent("unknown", null);
    expect(unknown).toEqual({
      ok: false,
      error: "Live Voice isn't available in non-Gemini sessions. Switch to a Gemini (Antigravity) Space to use Live Voice.",
      errorCode: "unsupported_agent",
      foundAgent: "unknown",
    });
  });

  it("rejects a Claude-only Space by spaceKey, naming what it runs", () => {
    const res = validateNativeCliTarget(voiceSpaces(), spaceKey("Connectors"), null, true);
    expect(res).toEqual({
      ok: false,
      error:
        "Live Voice isn't available in Connectors because it runs Claude, not Gemini (Antigravity). Switch to a Gemini Space to start Live Voice.",
      errorCode: "unsupported_agent",
      foundAgent: "claude",
      spaceLabel: "Connectors",
    });
  });

  it("rejects mixed, empty and stopped-only Spaces as no_agy_pane without guessing an agent", () => {
    for (const label of ["Mixed Tools", "Empty Space", "Old Gemini"]) {
      const res = validateNativeCliTarget(voiceSpaces(), spaceKey(label), null, true);
      expect(res).toEqual({
        ok: false,
        error: `${label} doesn't have an active Gemini (Antigravity) session. Switch to a Gemini Space to start Live Voice.`,
        errorCode: "no_agy_pane",
        spaceLabel: label,
      });
    }
    const none = validateNativeCliTarget([voiceSpaces()[1]!], null, null, true);
    expect(none).toMatchObject({ ok: false, errorCode: "no_agy_pane" });
    if (!none.ok) expectFriendly(none.error);
  });

  it("never leaks a private Space's name in error or spaceLabel", () => {
    const spaces = voiceSpaces();
    const bySpace = validateNativeCliTarget(spaces, spaceKey("PERSONAL TAX SECRET"), null, true);
    expect(bySpace).toEqual({
      ok: false,
      error:
        "Live Voice is turned off in private local Spaces to keep sensitive files on your Mac. Switch to a regular Gemini Space to start Live Voice.",
      errorCode: "private_space",
    });
    const byAgyPane = validateNativeCliTarget(spaces, null, "w13:p1", true);
    expect(byAgyPane).toEqual(bySpace);

    // A Claude pane inside a private Space still says why, but never names the Space.
    const byClaudePane = validateNativeCliTarget(spaces, null, "w13:p2", true);
    expect(byClaudePane).toMatchObject({ ok: false, errorCode: "unsupported_agent", foundAgent: "claude" });
    expect(byClaudePane).not.toHaveProperty("spaceLabel");
    expect(JSON.stringify([bySpace, byAgyPane, byClaudePane])).not.toContain("PERSONAL TAX SECRET");
  });

  it("explains router Spaces, retired panes and missing targets without jargon", () => {
    const spaces = voiceSpaces();
    const router = validateNativeCliTarget(spaces, spaceKey("Core Router"), null, true);
    expect(router).toEqual({ ok: false, error: ROUTER_AGY_VOICE_ERROR, errorCode: "router_agy_unsupported", spaceLabel: "Core Router" });
    expect(ROUTER_AGY_VOICE_ERROR).toBe(
      "This Gemini Space uses the shared API router, which doesn't support Live Voice. Switch to a direct Gemini Space, like ATHENA or Command, to use Live Voice."
    );
    expect(validateNativeCliTarget(spaces, null, "w12:p1", true)).toMatchObject({ errorCode: "router_agy_unsupported" });
    expect(validateNativeCliTarget([spaces[7]!], null, null, true)).toMatchObject({ errorCode: "router_agy_unsupported" });

    const gone = "That session is no longer running. Switch to an active Gemini (Antigravity) Space to start Live Voice.";
    expect(validateNativeCliTarget(spaces, null, "w14:p1", true)).toEqual({ ok: false, error: gone, errorCode: "pane_stopped" });
    expect(validateNativeCliTarget(spaces, null, "w11:p1", true)).toEqual({ ok: false, error: gone, errorCode: "pane_stopped" });
    expect(validateNativeCliTarget(spaces, null, "w99:p9", true)).toEqual({ ok: false, error: gone, errorCode: "pane_not_live" });
    expect(validateNativeCliTarget(spaces, spaceKey("Nowhere"), null, true)).toEqual({ ok: false, error: gone, errorCode: "pane_not_live" });
  });

  it("rewrites stale-agy, busy, bridge-timeout and unavailable copy in plain English", () => {
    expect(formatStaleAgyVoiceError("ATHENA")).toBe(
      "ATHENA is running an older Gemini session after an update. Restart that Space (or roll it over) to use Live Voice."
    );
    expect(voiceRejection.macVoiceActive("ATHENA")).toEqual({
      ok: false,
      busy: true,
      error: "Live Voice is already running on your Mac in ATHENA. Hang up there first, or tap Take Over to move the call here.",
      errorCode: "mac_voice_active",
      spaceLabel: "ATHENA",
    });
    expect(voiceRejection.privateMacVoiceActive()).toEqual({
      ok: false,
      error: "Live Voice is already running on your Mac in a private Space. Hang up on your Mac first, then try again.",
      errorCode: "private_mac_voice_active",
    });
    expect(voiceRejection.deskSessionActive()).toEqual({
      ok: false,
      busy: true,
      error: "Live Voice is already running on another device. Hang up there first, or tap Take Over to move the call here.",
      errorCode: "desk_session_active",
    });
    // A stale private Space is never named, in the copy or the metadata.
    const stalePrivate = voiceRejection.staleAgy("PERSONAL TAX SECRET", true);
    expect(stalePrivate).toEqual({
      ok: false,
      staleAgyBinary: true,
      error: formatStaleAgyVoiceError(null),
      errorCode: "stale_agy_binary",
    });
    expect(JSON.stringify(stalePrivate)).not.toContain("PERSONAL TAX SECRET");
    expect(formatStaleAgyVoiceError(null)).toMatch(/^This Space is running an older Gemini session/);
    // Blank labels fall back to wording that names no Space, without dropping the agent.
    expect(voiceRejection.spaceRunsOtherAgent("claude", "  ")).toEqual(voiceRejection.unsupportedAgent("claude", null));
    expect(voiceRejection.macVoiceActive("another Space")).toMatchObject({ spaceLabel: "another Space" });
    expect(voiceRejection.macVoiceActive(" ")).not.toHaveProperty("spaceLabel");
    expect(AUDIO_BRIDGE_TIMEOUT_ERROR).toBe(
      "Your Mac's audio bridge took too long to connect. Please wait a second and try starting Live Voice again."
    );
    const all = [
      voiceRejection.voiceUnavailable(),
      voiceRejection.privateSpace(),
      voiceRejection.staleAgy("ATHENA", false),
      voiceRejection.noAgyPane(null),
      voiceRejection.paneStopped(),
      voiceRejection.paneNotLive(),
      voiceRejection.routerAgy(null),
      voiceRejection.privateMacVoiceActive(),
      voiceRejection.deskSessionActive(),
      voiceRejection.macVoiceActive("ATHENA"),
      ...(["claude", "codex", "shell", "unknown"] as const).map((a) => voiceRejection.unsupportedAgent(a, "Connectors")),
      ...(["claude", "codex", "shell", "unknown"] as const).map((a) => voiceRejection.spaceRunsOtherAgent(a, "Connectors")),
    ];
    for (const r of all) {
      expectFriendly(r.error);
      // Backward compatibility: every rejection still decodes as { ok: false, error: string } plus optional metadata.
      expect(decodeRejection(r)).toMatchObject({ ok: false, error: r.error, errorCode: r.errorCode });
    }
    expectFriendly(AUDIO_BRIDGE_TIMEOUT_ERROR);
    expectFriendly(formatStaleAgyVoiceError("ATHENA"));
    // Older clients only read ok + error: the schema accepts a bare legacy rejection too.
    expect(decodeRejection({ ok: false, error: "x" })).toEqual({ ok: false, error: "x" });
  });

  it("returns the friendly copy and metadata from POST /api/voice and logs errorCode as the reason", async () => {
    const { voice, store } = makeHub(voiceSpaces());
    const claude = await voice.handlePost({ action: "session", paneId: "w6:p1" }, "dev-iphone", "remote");
    expect(claude).toEqual({
      ok: false,
      error:
        "Live Voice isn't available in Claude sessions. You're in Connectors (Claude), so switch to a Gemini (Antigravity) Space to use Live Voice.",
      errorCode: "unsupported_agent",
      foundAgent: "claude",
      spaceLabel: "Connectors",
    });
    const codexSpace = await voice.handlePost({ action: "session", spaceKey: spaceKey("Codex Lab") }, "dev-iphone", "remote");
    expect(codexSpace).toMatchObject({ ok: false, errorCode: "unsupported_agent", foundAgent: "codex", spaceLabel: "Codex Lab" });

    const priv = await voice.handlePost({ action: "session", spaceKey: spaceKey("PERSONAL TAX SECRET") }, "dev-iphone", "remote");
    expect(priv).toMatchObject({ ok: false, errorCode: "private_space" });
    expect(JSON.stringify(priv)).not.toContain("PERSONAL TAX SECRET");

    const router = await voice.handlePost({ action: "session", spaceKey: spaceKey("Core Router") }, "dev-iphone", "remote");
    expect(router).toEqual({ ok: false, error: ROUTER_AGY_VOICE_ERROR, errorCode: "router_agy_unsupported", spaceLabel: "Core Router" });

    const retired = await voice.handlePost({ action: "session", paneId: "w14:p1" }, "dev-iphone", "remote");
    expect(retired).toMatchObject({ ok: false, errorCode: "pane_stopped" });

    const reasons = store
      .recentEvents(20)
      .filter((e) => e.kind === "voice_session_rejected")
      .map((e) => (JSON.parse(e.payloadJson) as { reason?: string }).reason);
    expect(reasons).toEqual(
      expect.arrayContaining(["unsupported_agent", "private_space", "router_agy_unsupported", "pane_stopped"])
    );
    expect(JSON.stringify(store.recentEvents(20))).not.toContain("PERSONAL TAX SECRET");
  });

  it("returns errorCode on stale, Mac-busy, private-Mac-busy and unavailable rejections", async () => {
    const stale = await makeHub(voiceSpaces(), { stale: true }).voice.handlePost(
      { action: "session", spaceKey: athena.spaceKey },
      "dev-iphone",
      "remote"
    );
    expect(stale).toEqual({
      ok: false,
      staleAgyBinary: true,
      error: formatStaleAgyVoiceError("ATHENA"),
      errorCode: "stale_agy_binary",
      spaceLabel: "ATHENA",
    });

    // On the local Mac port a private Space can be targeted; a stale one must still not be named.
    const stalePriv = await makeHub(voiceSpaces(), { stale: true }).voice.handlePost(
      { action: "session", spaceKey: spaceKey("PERSONAL TAX SECRET") },
      "local",
      "local"
    );
    expect(stalePriv).toMatchObject({ ok: false, errorCode: "stale_agy_binary", staleAgyBinary: true });
    expect(stalePriv).not.toHaveProperty("spaceLabel");
    expect(JSON.stringify(stalePriv)).not.toContain("PERSONAL TAX SECRET");

    const busy = await makeHub(voiceSpaces(), { deps: macDeps([basePane.paneId]) }).voice.handlePost(
      { action: "session", spaceKey: athena.spaceKey },
      "dev-iphone",
      "remote"
    );
    expect(busy).toEqual(voiceRejection.macVoiceActive("ATHENA"));

    const privSpaces = voiceSpaces();
    const privBusy = await makeHub(privSpaces, { deps: macDeps(["w13:p1"]) }).voice.handlePost(
      { action: "session", spaceKey: athena.spaceKey },
      "dev-iphone",
      "remote"
    );
    expect(privBusy).toEqual(voiceRejection.privateMacVoiceActive());
    expect(JSON.stringify(privBusy)).not.toContain("PERSONAL TAX SECRET");

    const off = await makeHub(voiceSpaces(), { enabled: false }).voice.handlePost({ action: "session" }, "dev-iphone", "remote");
    expect(off).toMatchObject({ ok: false, errorCode: "voice_unavailable" });
    if (!off.ok) expectFriendly(String(off.error));
  });

  it("throws the friendly copy when an engine opens or switches onto a Claude pane", async () => {
    const spaces = voiceSpaces();
    const stateDir = tmpDir();
    const deps = macDeps();
    const controller = createNativeCliController({ stateDir, nativeCfg: NATIVE, deps });
    const engine = new NativeCliVoiceEngine(voiceConfig(), stateDir, () => snapshot(spaces), controller, deps, "direct");
    const ctx = {
      sessionId: "s1",
      mode: "live" as const,
      targetSpaceKey: spaceKey("Connectors"),
      targetPaneId: "w6:p1",
      targetLabel: "Connectors",
      userName: "Alice",
      origin: "local",
    };
    await expect(engine.open(ctx, () => {})).rejects.toThrow(/^Live Voice isn't available in Claude sessions\./);

    await engine.open({ ...ctx, targetSpaceKey: athena.spaceKey, targetPaneId: basePane.paneId }, () => {});
    const switched = await engine.switchTarget({ spaceKey: spaceKey("Connectors"), paneId: "w6:p1", label: "Connectors" });
    expect(switched).toMatchObject({ ok: false, errorCode: "unsupported_agent", foundAgent: "claude" });
    await engine.closeAsync();
  });

  it("rejects a hung audio bridge with the plain-English timeout message", async () => {
    vi.useFakeTimers();
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      kill() {
        proc.exitCode = 0;
        queueMicrotask(() => proc.emit("close", 0, "SIGTERM"));
        return true;
      },
    });
    const started = startNativeAudioBridge({
      nativeCfg: NATIVE,
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      spawnBridge: () => proc as unknown as ChildProcess,
      isClosed: () => false,
      onSpeakingChanged: () => {},
      onAudio: () => {},
      onRuntimeError: () => {},
    });
    const assertion = expect(started).rejects.toThrow(AUDIO_BRIDGE_TIMEOUT_ERROR);
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });
});
