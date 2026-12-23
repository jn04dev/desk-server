import http from "node:http";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { VOICE_SUBPROTOCOL, type DecisionCard } from "@desk-v2/schema";
import type { VoiceConfig } from "@desk-v2/server";
import { listen, startDesk, until, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const text = (value: unknown) => JSON.stringify(value ?? null);

describe("private items while Spaces are held after a failed Herdr read", () => {
  const SECRET = "Sell the Bacalar plot?";
  const privateDecision = (spaceKey: string): DecisionCard =>
    ({
      id: "D1",
      spaceKey,
      spaceLabel: "ALPHA",
      paneId: "w1A:p1",
      question: SECRET,
      context: "",
      options: [],
      status: "open",
      createdAt: new Date().toISOString(),
      local: true,
    }) as unknown as DecisionCard;

  it.each(["is answered", "disappears"])(
    "takes a private decision off the checklist when it %s during the hold",
    async (ending) => {
      const desk = await startDesk(cleanup);
      desk.decisions.push(privateDecision(desk.key));
      await desk.refresh();
      expect(text((await desk.shown("local")).spaces[0]!.checklist)).toContain(SECRET);
      expect(text(await desk.shown("remote"))).not.toContain(SECRET);

      desk.setDown(true);
      await desk.refresh();
      expect(text((await desk.shown("local")).spaces[0]!.checklist)).toContain(SECRET);
      expect(text(await desk.shown("remote"))).not.toContain(SECRET);

      if (ending === "disappears") desk.decisions.length = 0;
      else desk.decisions[0] = { ...desk.decisions[0]!, status: "answered" };
      await desk.refresh();
      const remote = await desk.shown("remote");
      expect(remote.spaces.map((s) => s.label)).toEqual(["ALPHA"]);
      expect(text(remote)).not.toContain(SECRET);
      expect(remote.spaces[0]!.openDecisionCount).toBe(0);
      expect(remote.spaces[0]!.summary).not.toContain("waiting for review");
      expect(text((await desk.shown("local")).spaces)).not.toContain(SECRET);
    }
  );

  it("still shows a decision that is not private, but not as a review item on a locked phone", async () => {
    const desk = await startDesk(cleanup);
    desk.setDown(true);
    desk.decisions.push({ ...privateDecision(desk.key), question: "Which colour?", local: false });
    await desk.refresh();
    const remote = await desk.shown("remote");
    expect(text(remote.spaces[0]!.checklist)).toContain("Which colour?");
    expect(text(remote.reviewQueue)).not.toContain("Which colour?");
  });

  it("keeps the agenda of a held Space off a locked phone, also when an item is edited meanwhile", async () => {
    const desk = await startDesk(cleanup);
    const save = (title: string) =>
      desk.post("local", "/api/agenda/items", { sourceRef: "test:1", title, space: "w1A", horizon: "today" });
    expect((await save("Plan before")).status).toBe(201);
    expect(text((await desk.shown("remote")).agenda)).toContain("Plan before");

    desk.setDown(true);
    await desk.refresh();
    const held = await desk.shown("remote");
    expect(held.spaces).toHaveLength(1);
    expect(text([held.agenda, held.reviewQueue])).not.toContain("Plan before");

    // An edit publishes the snapshot again without a Herdr read.
    expect((await save("Plan after")).status).toBe(200);
    const edited = await desk.shown("remote");
    expect(edited.spaces).toHaveLength(1);
    expect(text(edited)).not.toMatch(/Plan (before|after)/);
    expect(text((await desk.shown("local")).agenda)).toContain("Plan after");

    desk.setDown(false);
    await desk.refresh();
    expect(text((await desk.shown("remote")).agenda)).toContain("Plan after");
  });
});

describe("writes from the Mac while Spaces are held", () => {
  it("refuses a prompt from the first failed read on, and sends again after a good one", async () => {
    const desk = await startDesk(cleanup);
    const prompt = (requestId: string) =>
      desk.post("local", "/api/prompt", { paneId: "w1A:p1", text: "hello", requestId });
    desk.setDown(true);
    await desk.refresh();
    expect((await desk.shown("local")).spaces).toHaveLength(1);
    const res = await prompt("p1");
    expect(res.ok).toBe(false);
    expect(((await res.json()) as { delivered: boolean }).delivered).toBe(false);
    expect(desk.calls()).not.toContain("agent prompt");

    desk.setDown(false);
    await desk.refresh();
    expect((await prompt("p2")).status).toBe(200);
    expect(desk.calls()).toContain("agent prompt");
  });

  it("refuses prompts, keys and approvals in the adapter too, whatever the caller checked before", async () => {
    const desk = await startDesk(cleanup);
    desk.setDown(true);
    await desk.refresh();
    const answers = await Promise.all([
      Effect.runPromise(desk.herdr.sendPrompt("w1A:p1", "hello", "s1")),
      Effect.runPromise(desk.herdr.sendTerminalInput("w1A:p1", { text: "hello" })),
      Effect.runPromise(
        desk.herdr.respondPermission("w1A:p1", {
          responseText: "1",
          requestId: "a1",
          expectedPromptFingerprint: "0123456789abcdef",
        })
      ),
    ]);
    for (const res of answers) {
      expect(res.refused).toBe(true);
      expect(res.error).toMatch(/not an active (agent )?pane in the latest snapshot/);
    }
    expect(desk.calls()).not.toMatch(/agent prompt|send-text|send-keys/);
  });

  it("refuses input on a terminal that was already open", async () => {
    const desk = await startDesk(cleanup);
    const ws = new WebSocket(desk.wsUrl("local", "/api/terminal/w1A:p1/ws?format=text"), {
      headers: desk.headers("local"),
    });
    cleanup.push(() => ws.terminate());
    const results: Array<{ ok: boolean }> = [];
    let frames = 0;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string; ok: boolean };
      if (msg.type === "input_result") results.push(msg);
      else frames++;
    });
    expect(await until(() => frames > 0)).toBe(true);
    const type = () => ws.send(JSON.stringify({ type: "input", text: "hello" }));

    desk.setDown(true);
    await desk.refresh();
    type();
    expect(await until(() => results.length === 1)).toBe(true);
    expect(results[0]!.ok).toBe(false);
    expect(desk.calls()).not.toContain("send-text");
    expect(ws.readyState).toBe(WebSocket.OPEN);

    desk.setDown(false);
    await desk.refresh();
    type();
    expect(await until(() => desk.calls().includes("send-text"))).toBe(true);
  });

  it("does not send a voice message that was staged before the hold and approved during it", async () => {
    const gemini = http.createServer();
    const wss = new WebSocketServer({ server: gemini });
    let model: WebSocket | null = null;
    wss.on("connection", (peer) => {
      model = peer;
      peer.on("message", (raw) => {
        if (raw.toString().includes('"setup"')) peer.send(JSON.stringify({ setupComplete: {} }));
      });
    });
    const gemPort = await listen(gemini);
    process.env.TEST_DESK_HOLD_KEY = "test-key";
    cleanup.push(() => {
      delete process.env.TEST_DESK_HOLD_KEY;
      wss.close();
      gemini.close();
    });
    const voice: VoiceConfig = {
      enabled: true,
      engine: "gemini_live",
      idleResetS: 360,
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      gemini: {
        model: "test-model",
        voiceName: "Aoede",
        apiKeyEnv: "TEST_DESK_HOLD_KEY",
        apiKeyFile: null,
        keychainService: "unused-test",
        wsUrl: `ws://127.0.0.1:${gemPort}/live`,
      },
      lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 10 },
    };
    const desk = await startDesk(cleanup, { voice });
    const session = (await (
      await desk.post("local", "/api/voice", { action: "session", mode: "live", spaceKey: desk.key })
    ).json()) as { ticket: string };
    const ws = new WebSocket(
      desk.wsUrl("local", "/api/voicews"),
      [VOICE_SUBPROTOCOL, `desk-ticket-${session.ticket}`],
      { headers: desk.headers("local") }
    );
    cleanup.push(() => ws.terminate());
    const events: Array<{ type: string; state?: string; confirm?: { confirmId: string } }> = [];
    ws.on("message", (raw, isBinary) => {
      if (!isBinary) events.push(JSON.parse(raw.toString()));
    });
    expect(await until(() => events.some((e) => e.type === "state" && e.state === "listening"))).toBe(true);
    const stage = async (n: number): Promise<string> => {
      const call = { id: `c${n}`, name: "send_chat", args: { text: `say ${n}` } };
      model!.send(JSON.stringify({ toolCall: { functionCalls: [call] } }));
      const staged = () => events.filter((e) => e.type === "confirm_send");
      expect(await until(() => staged().length === n)).toBe(true);
      return staged()[n - 1]!.confirm!.confirmId;
    };
    const approve = (confirmId: string) =>
      ws.send(JSON.stringify({ type: "confirm_send", confirmId, approved: true }));

    const first = await stage(1);
    desk.setDown(true);
    await desk.refresh();
    const before = events.length;
    approve(first);
    expect(await until(() => events.length > before)).toBe(true);
    expect(desk.calls()).not.toContain("agent prompt");

    desk.setDown(false);
    await desk.refresh();
    approve(await stage(2));
    expect(await until(() => desk.calls().includes("say 2"))).toBe(true);
    expect(desk.calls()).not.toContain("say 1");
  });
});
