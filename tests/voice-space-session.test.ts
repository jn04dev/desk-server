import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import type WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCompletionWatcher,
  GeminiLiveEngine,
  makeVoiceService,
  redactSnapshotForRemote,
  validateVoiceConfig,
  type VoiceServiceApi,
} from "@desk-v2/server";
import { VOICE_COMPLETIONS_CAPABILITY, type DeskSnapshot, type FeedItem, type Space } from "@desk-v2/schema";
import { FakeSocket, geminiVoiceTestConfig } from "./helpers/geminiLiveHarness.js";
import { feedItem, iso, pane, snapshot, space } from "./helpers/voiceSpaces.js";

let dir: string;
let service: VoiceServiceApi | null = null;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-voice-session-"));
  process.env.DESK_TEST_GEMINI_KEY = "test-only";
});
afterEach(async () => {
  await service?.stopAsync();
  service = null;
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

const WEB = { spaceKey: "web", label: "WEB", panes: [pane({ paneId: "w2:p1" })] };

/** One real Gemini engine in a real session, with fakes for the phone, Gemini and Herdr. */
async function call(spaces: Space[] = [space(), space(WEB)], body: Record<string, unknown> = {}, caps: string[] = []) {
  const state = { spaces };
  const upstream = new FakeSocket();
  const completions = createCompletionWatcher(() => Date.now()); // read late, so that a test can set the time
  const sendPrompt = vi.fn((paneId: string) => Effect.succeed({ delivered: true, paneId }));
  const cfg = geminiVoiceTestConfig();
  service = makeVoiceService({
    cfg,
    userName: "Alice",
    getSnapshot: () => snapshot(state.spaces),
    herdr: { sendPrompt } as never,
    askJake: {} as never,
    stderrLog: () => {},
    engineFactory: (c) => new GeminiLiveEngine(c, () => upstream as unknown as WebSocket, () => Date.now()),
    nativeCliDeps: { platform: "linux", execFile: async () => ({ stdout: "", stderr: "" }) },
    spaceDeps: { feedStateDir: dir, completions },
  });
  const issued = await service.handlePost({ action: "session", spaceKey: "core", ...body }, "phone", "remote", undefined, caps);
  expect(issued.ok).toBe(true);
  const phone = new FakeSocket();
  service.attachSession(phone as unknown as WebSocket, service.consumeTicket(String(issued.ticket), "remote", "phone")!);
  await vi.waitFor(() => expect(upstream.listenerCount("open")).toBe(1));
  upstream.emit("open");
  const say = (message: unknown) => upstream.emit("message", Buffer.from(JSON.stringify(message)));
  say({ setupComplete: {} });
  await vi.waitFor(() => expect(phone.json().some((e) => e.type === "ready")).toBe(true));
  const instruction = (upstream.json()[0] as { setup: { systemInstruction: { parts: [{ text: string }] } } }).setup
    .systemInstruction.parts[0].text;
  return { state, upstream, phone, completions, sendPrompt, say, instruction };
}

const saved = (key = "core"): FeedItem[] => {
  const file = path.join(dir, "feeds", `${key}.jsonl`);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as FeedItem) : [];
};
const heard = (text: string) => ({ serverContent: { inputTranscription: { text } } });
const spoke = (text: string) => ({ serverContent: { outputTranscription: { text } } });

describe("a Gemini Live call and its Space", () => {
  it("saves each finished turn, and a turn that is cut off", async () => {
    const c = await call();
    c.say(heard("Run the"));
    c.say(heard(" tests"));
    c.say(spoke("On it."));
    c.say({ serverContent: { generationComplete: true } });
    expect(saved()).toEqual([]);
    c.say(spoke(" Started."));
    c.say({ serverContent: { turnComplete: true } });
    expect(saved().map((r) => [r.role, r.text, r.local])).toEqual([
      ["user", "Run the tests", false],
      ["assistant", "On it. Started.", false],
    ]);
    c.say(spoke("Let me expl"));
    c.say({ serverContent: { interrupted: true } });
    expect(saved().at(-1)).toMatchObject({ role: "assistant", text: "Let me expl" });
    expect(c.phone.json().some((e) => e.type === "turn_end")).toBe(false);
  });

  it("saves what was said when the call ends, but not into a Space that turned private", async () => {
    const c = await call();
    c.say(heard("Remember the blue door"));
    c.phone.emit("close", 1000);
    expect(saved()).toMatchObject([{ role: "user", text: "Remember the blue door" }]);
    await service!.stopAsync();

    const sealed = await call([space({ spaceKey: "late", label: "LATE" })], { spaceKey: "late" });
    sealed.say(heard("This must not be kept"));
    sealed.state.spaces = [space({ spaceKey: "late", label: "LATE", local: true })];
    sealed.phone.emit("close", 1000);
    expect(saved("late")).toEqual([]);
  });

  it("starts with what was said before, without private rows", async () => {
    const feed = [
      feedItem({ id: "voice-1-a", role: "user", paneId: null, text: "Call the release Heron" }),
      feedItem({ id: "x", text: "sealed detail", local: true }),
    ];
    const c = await call([space({ feed })], { speakingRate: "Fast" });
    expect(c.instruction).toContain("Call the release Heron");
    expect(c.instruction).not.toContain("sealed detail");
    expect(c.instruction).toContain("Speak fast");
    expect(JSON.stringify(c.upstream.json()[0])).not.toContain("speakingRate");
  });

  it("reads agent replies aloud but never its own saved words", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const c = await call();
    c.state.spaces = [
      space({ feed: [feedItem({ id: "voice-9-z", paneId: null, text: "my own words" }), feedItem({ id: "a", text: "agent reply" })] }),
    ];
    await vi.advanceTimersByTimeAsync(1_600);
    const spokenTexts = c.phone.json().filter((e) => e.type === "feed_reply" || e.type === "speak_fallback");
    expect(JSON.stringify(spokenTexts)).toContain("agent reply");
    expect(JSON.stringify(spokenTexts)).not.toContain("my own words");
  });

  it("dispatches work to another Space, and says so when it is done", async () => {
    const c = await call(undefined, {}, [VOICE_COMPLETIONS_CAPABILITY]);
    c.say({ toolCall: { functionCalls: [{ id: "t1", name: "dispatch_work", args: { task: "fix it", space: "web" } }] } });
    await vi.waitFor(() => expect(c.upstream.json().some((m) => "toolResponse" in m)).toBe(true));
    expect(c.sendPrompt).not.toHaveBeenCalled();
    const card = c.phone.json().find((e) => e.type === "confirm_send")!.confirm as { confirmId: string };
    const tap = JSON.stringify({ type: "confirm_send", confirmId: card.confirmId, approved: true });
    c.phone.emit("message", Buffer.from(tap), false);
    await vi.waitFor(() => expect(c.phone.json().some((e) => e.type === "action_result")).toBe(true));
    expect(c.sendPrompt).toHaveBeenCalledWith("w2:p1", "fix it", expect.any(String), expect.anything());
    const upstreamBefore = c.upstream.sent.length;

    finishWork(c.completions, space({ ...WEB, feed: [feedItem({ paneId: "w2:p1", text: "Fixed the login bug", at: iso(1_000) })] }));
    const events = c.phone.json();
    expect(events).toContainEqual(expect.objectContaining({ type: "agent_completion", label: "WEB", snippet: "Fixed the login bug" }));
    expect(events).toContainEqual({ type: "speak_fallback", text: "WEB has finished. Fixed the login bug", source: "WEB" });
    expect(c.upstream.sent).toHaveLength(upstreamBefore); // nothing an agent wrote is put into the model's turn
  });

  it("sends no completion event to an app that did not ask for it", async () => {
    const c = await call();
    finishWork(c.completions, space(WEB));
    expect(c.phone.json().some((e) => e.type === "agent_completion" || e.type === "speak_fallback")).toBe(false);
  });
});

/** Takes the Space's lead pane from working to settled idle. */
function finishWork(watcher: ReturnType<typeof createCompletionWatcher>, done: Space) {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(iso()) });
  const busy = { ...done, panes: done.panes.map((p) => ({ ...p, status: "working" as const })) };
  watcher.observe(snapshot([busy]));
  vi.setSystemTime(Date.parse(iso(90_000)));
  watcher.observe(snapshot([done]));
  vi.setSystemTime(Date.parse(iso(93_000)));
  watcher.observe(snapshot([done]));
}

describe("speaking rate", () => {
  it.each(["warp", "", 3])("refuses the unknown rate %j before anything starts", async (speakingRate) => {
    await call();
    const res = await service!.handlePost({ action: "session", speakingRate }, "phone", "remote");
    expect(res).toMatchObject({ ok: false, errorCode: "unknown_speaking_rate" });
  });

  it("is read from config.json", () => {
    const validate = (speakingRate?: string) =>
      Effect.runSync(Effect.either(validateVoiceConfig({ voice: { engine: "gemini_live", gemini: { speakingRate } } })));
    expect(validate()).toMatchObject({ right: { gemini: { speakingRate: "normal" } } });
    expect(validate("Brisk")).toMatchObject({ right: { gemini: { speakingRate: "brisk" } } });
    expect(validate("warp")).toMatchObject({ left: { key: "voice.gemini.speakingRate" } });
  });

  it("reaches a remote phone together with the voices", async () => {
    const voice = await new GeminiLiveEngine(geminiVoiceTestConfig()).status();
    const remote = redactSnapshotForRemote({
      ...snapshot([]),
      rolloverCandidates: [],
      telemetry: {},
      voice,
    } as unknown as DeskSnapshot);
    expect(remote.voice).toEqual(voice);
    expect(remote.voice).toMatchObject({ voiceName: "Aoede", speakingRate: "normal", speakingRates: ["relaxed", "normal", "brisk", "fast"] });
  });
});

describe("old private rows in a public Space", () => {
  it("are hidden one by one and never make the Space private", () => {
    const mixed = space({ feed: [feedItem({ id: "old", text: "sealed detail", local: true }), feedItem({ id: "new", text: "public" })] });
    const remote = redactSnapshotForRemote({
      ...snapshot([mixed]),
      rolloverCandidates: [],
      telemetry: {},
      voice: {},
    } as unknown as DeskSnapshot).spaces[0]!;
    expect(remote.local).toBe(false);
    expect(remote.panes.some((p) => p.local)).toBe(false);
    expect(remote.feed.map((f) => [f.text, f.local])).toEqual([
      ["[Private local message hidden on remote view]", true],
      ["public", false],
    ]);
  });
});
