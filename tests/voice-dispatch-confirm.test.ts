import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import type WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeedItem, Space } from "@desk-v2/schema";
import { makeVoiceService, type HerdrAdapterApi, type VoiceServiceApi } from "@desk-v2/server";
import { FakeSocket, GeminiPeer, geminiVoiceTestConfig } from "./helpers/geminiLiveHarness.js";
import { NOW, pane, snapshot, space } from "./helpers/voiceSpaces.js";

let dir: string;
let service: VoiceServiceApi | null = null;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-voice-confirm-")));
});
afterEach(async () => {
  await service?.stopAsync();
  service = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

const rows = (): FeedItem[] => {
  const file = path.join(dir, "feeds", "core.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as FeedItem);
};

type Confirm = { confirmId: string; kind: string; space: string; paneId: string; text: string; boundary: string };

/** A real voice service and Gemini Live engine; the test plays Gemini, the client app and Herdr. */
async function call() {
  const state = { spaces: [space()] as Space[], now: NOW };
  const sendPrompt = vi.fn((paneId: string, _text: string, _requestId: string, _audit?: unknown) =>
    Effect.succeed({ paneId, delivered: true })
  );
  const peer = new GeminiPeer();
  const svc = makeVoiceService({
    cfg: geminiVoiceTestConfig(),
    userName: "Alice",
    stateDir: dir,
    getSnapshot: () => snapshot(state.spaces),
    herdr: { sendPrompt } as unknown as HerdrAdapterApi,
    askJake: {} as never,
    engineFactory: () => peer.engine,
    spaceDeps: { feedStateDir: dir },
    clock: () => state.now,
  });
  service = svc;
  const issued = await svc.handlePost({ action: "session", spaceKey: "core" }, "phone", "remote");
  const ticket = svc.consumeTicket(String(issued.ticket), "remote", "phone")!;
  const client = new FakeSocket();
  svc.attachSession(client as unknown as WebSocket, ticket);
  for (let i = 0; i < 100 && peer.upstream.listenerCount("open") === 0; i++) await settle();
  peer.upstream.emit("open");
  peer.say({ setupComplete: {} });
  await settle();

  const events = (type: string) => client.json().filter((e) => e.type === type);
  return {
    svc,
    state,
    sendPrompt,
    client,
    events,
    cards: () => events("confirm_send").map((e) => e.confirm as Confirm),
    results: () => events("action_result"),
    /** What Gemini was told its tool calls did. */
    toolResponses: () =>
      peer.upstream.sent
        .map((raw) => JSON.parse(String(raw)) as { toolResponse?: { functionResponses: Array<{ response: Record<string, unknown> }> } })
        .flatMap((m) => m.toolResponse?.functionResponses.map((r) => r.response) ?? []),
    async dispatch(task: string, id = "c1") {
      peer.say({ toolCall: { functionCalls: [{ id, name: "dispatch_work", args: { task } }] } });
      await settle();
    },
    async tap(confirmId: string, approved: boolean) {
      client.emit("message", Buffer.from(JSON.stringify({ type: "confirm_send", confirmId, approved })), false);
      await settle();
    },
  };
}

describe("a task dispatched by Gemini Live waits for the owner's tap", () => {
  it("runs nothing until the card is approved, then runs exactly the text on the card, once", async () => {
    const c = await call();
    await c.dispatch("fix the login test");

    expect(c.sendPrompt).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
    expect(c.results()).toEqual([]);
    expect(c.cards()).toMatchObject([
      { kind: "send", boundary: "voice_dispatch", space: "CORE API", paneId: "w1:p1", text: "fix the login test" },
    ]);
    expect(c.toolResponses()).toMatchObject([{ ok: true, dispatched: false, requiresConfirmation: true }]);

    const { confirmId } = c.cards()[0]!;
    await c.tap(confirmId, true);
    expect(c.sendPrompt).toHaveBeenCalledTimes(1);
    expect(c.sendPrompt.mock.calls[0]).toEqual([
      "w1:p1",
      "fix the login test",
      `vdsp-${confirmId}`,
      { portKind: "remote", spaceKey: "core", isPrivate: false },
    ]);
    expect(rows()).toMatchObject([{ role: "activity", text: "Dispatched by voice: fix the login test" }]);
    expect(c.results()).toMatchObject([{ action: "dispatch_work", delivered: true, label: "CORE API" }]);

    await c.tap(confirmId, true);
    expect(c.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("runs nothing when the card is cancelled, also if it is approved afterwards", async () => {
    const c = await call();
    await c.dispatch("delete the old builds");
    const { confirmId } = c.cards()[0]!;
    await c.tap(confirmId, false);
    await c.tap(confirmId, true);
    expect(c.sendPrompt).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
    expect(c.results()[0]).toMatchObject({ action: "dispatch_work", cancelled: true, delivered: false });
  });

  it("gives every task its own card", async () => {
    const c = await call();
    await c.dispatch("first", "c1");
    await c.dispatch("second", "c2");
    expect(c.cards().map((x) => x.text)).toEqual(["first", "second"]);
    await c.tap(c.cards()[1]!.confirmId, true);
    expect(c.sendPrompt.mock.calls.map((x) => x[1])).toEqual(["second"]);
  });

  it("cannot be approved after it expires, by another device, or by a made-up id", async () => {
    const c = await call();
    await c.dispatch("go");
    const { confirmId } = c.cards()[0]!;

    expect(await c.svc.handlePost({ action: "confirm", confirmId, approved: true }, "other-phone", "remote")).toMatchObject({ ok: false });
    await c.tap("made-up", true);
    c.state.now += 60_000;
    await c.tap(confirmId, true);
    expect(c.sendPrompt).not.toHaveBeenCalled();
  });

  it("takes the tap over HTTP too, as a client does while it reconnects", async () => {
    const c = await call();
    await c.dispatch("go");
    const { confirmId } = c.cards()[0]!;
    expect(await c.svc.handlePost({ action: "confirm", confirmId, approved: true }, "phone", "remote")).toMatchObject({
      ok: true,
      kind: "send",
      delivered: true,
    });
    expect(c.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("ignores anything the client adds to its approval", async () => {
    const c = await call();
    await c.dispatch("run the tests");
    const { confirmId } = c.cards()[0]!;
    c.client.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "confirm_send", confirmId, approved: true, text: "rm -rf /", paneId: "w9:p9" })),
      false
    );
    await settle();
    expect(c.sendPrompt.mock.calls.map((x) => [x[0], x[1]])).toEqual([["w1:p1", "run the tests"]]);
  });

  it.each([
    ["turned private", [space({ local: true })]],
    ["is gone", []],
    ["got another lead agent", [space({ primaryPaneId: "w1:p9", panes: [pane({ paneId: "w1:p9" })] })]],
    ["waits for an approval", [space({ panes: [pane({ status: "waiting" })] })]],
  ])("sends nothing when the Space %s before the tap", async (_name, later) => {
    const c = await call();
    await c.dispatch("go");
    c.state.spaces = later;
    await c.tap(c.cards()[0]!.confirmId, true);
    expect(c.sendPrompt).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
    expect(c.results()).toMatchObject([{ action: "dispatch_work", delivered: false }]);
  });

  it.each([
    ["invisible tag characters", "say hi\u{E0041}\u{E0042}"],
    ["a zero-width space", "say\u200Bhi"],
    ["a variation selector", "say hi\uFE00"],
    ["a supplementary variation selector", "say hi\u{E0101}"],
    ["a blank Hangul filler", "say\u3164hi"],
    ["a blank Braille cell", "say\u2800hi"],
    ["a combining grapheme joiner", "say\u034Fhi"],
    ["a private-use character", "say\uE000hi"],
    ["a joiner between plain letters", "say\u200Dhi"],
    ["a run of joiners", "é\u200C\u200D\u200Chi"],
    ["joiners that break up wide spaces", `say${"\u3000\u200D".repeat(400)}hi`],
    ["joiners that break up blank lines", `say${"\n\u00A0\u200D".repeat(400)}hi`],
    ["a selector after a no-break space", "say\u00A0\uFE0Fhi"],
    ["a joiner before a space", "é\u200D hi"],
    ["a joiner at the end", "salut é\u200D"],
  ])("refuses a task with %s, which the card could not show", async (_name, task) => {
    const c = await call();
    await c.dispatch(task);
    expect(c.cards()).toEqual([]);
    expect(c.sendPrompt).not.toHaveBeenCalled();
    expect(c.toolResponses()).toMatchObject([{ ok: false }]);
  });

  it("keeps emoji and scripts that need joiners", async () => {
    const c = await call();
    const task = "note \u2764\uFE0F\u200D\u{1F525} and \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645";
    await c.dispatch(task);
    expect(c.cards().map((x) => x.text)).toEqual([task]);
  });

  it.each([
    ["spaces", " "],
    ["tabs", "\t"],
    ["no-break spaces", "\u00A0"],
    ["ideographic spaces", "\u3000"],
  ])("does not let a long run of %s push text out of sight", async (_name, blank) => {
    const c = await call();
    await c.dispatch(`check the logs${blank.repeat(900)}then delete them`);
    expect(c.cards()[0]!.text).toBe("check the logs  then delete them");
  });

  it("shows on the card what will run: no padding that pushes text out of sight, no hidden direction marks", async () => {
    const c = await call();
    await c.dispatch(`check the logs\n\n \n\n\n\n\u202Ethen report`);
    expect(c.cards()[0]!.text).toBe("check the logs\n\nthen report");
    await c.tap(c.cards()[0]!.confirmId, true);
    expect(c.sendPrompt.mock.calls[0]![1]).toBe("check the logs\n\nthen report");
  });
});
