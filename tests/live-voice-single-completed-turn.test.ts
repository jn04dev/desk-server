import { afterEach, describe, expect, it } from "vitest";
import {
  createLiveVoicePaneTailer,
  orderAndCoalesceFeed,
  parseAgyLiveVoicePane,
  parseTranscriptLine,
  type LiveVoicePaneCandidate,
  type LiveVoicePaneTailerApi,
} from "@desk-v2/server";
import type { FeedItem } from "@desk-v2/schema";

const RULE = "────────────────────────────────────────";
const FOOTER = [RULE, ">", RULE, "  ● Live 01:12 · listening · f6 mute · f7 hang up", RULE, "Gemini Neon (XHigh) · ctx 24%"];
const SID = "9990f3c9-d4a8-427e-9f51-207bb220dd06";
const SID16 = SID.slice(0, 16);
const PANE = "w2D:pBP";

const screenOf = (...body: string[]) => [...body, ...FOOTER].join("\n");
const turnsOf = (...body: string[]) => parseAgyLiveVoicePane(screenOf(...body)).turns.map((t) => `${t.role}:${t.text}`);

const cand: LiveVoicePaneCandidate = {
  spaceKey: "athena",
  paneId: PANE,
  agent: "agy",
  role: "coordinator",
  status: "working",
  model: "Gemini 4 Neon (XHigh)",
  title: "ATHENA",
  cwd: "/Users/alice",
  sessionId: SID,
  local: false,
  spaceLocal: false,
  isVoiceActive: true,
};

const tailers: LiveVoicePaneTailerApi[] = [];
afterEach(() => {
  for (const t of tailers.splice(0)) t.stop();
});

/** A call whose screen and clock the test moves by hand. */
function startCall() {
  let nowMs = Date.parse("2026-12-26T07:22:00.000Z");
  let screen = "";
  const tailer = createLiveVoicePaneTailer({ clock: () => nowMs, execFile: async () => ({ stdout: screen, stderr: "" }) });
  tailers.push(tailer);
  return {
    async show(advanceMs: number, ...body: string[]) {
      nowMs += advanceMs;
      screen = screenOf(...body);
      return tailer.syncPanes([cand]);
    },
    async hangUp(advanceMs: number) {
      nowMs += advanceMs;
      screen = "> idle\n";
      return tailer.syncPanes([{ ...cand, isVoiceActive: false }]);
    },
    items: () => tailer.getItemsForSpace("athena"),
    texts: () => tailer.getItemsForSpace("athena").map((i) => i.text),
  };
}

function talkerStep(step: number, createdAt: string, lines: string[]): FeedItem[] {
  const content = ["<USER_REQUEST>", "<talker_agent_context>", ...lines, "</talker_agent_context>", "</USER_REQUEST>"].join("\n");
  const line = JSON.stringify({ type: "USER_INPUT", step_index: step, created_at: createdAt, content });
  return parseTranscriptLine(line, "agy", false, createdAt, SID).map((ev) => ({ ...ev, paneId: PANE }));
}

const act = (step: number, at: string): FeedItem => ({
  id: `agy:${SID16}:act-${step}`,
  paneId: PANE,
  role: "activity",
  text: `run_command(step ${step})`,
  at,
  local: false,
});

const lv = (slot: number, role: "user" | "assistant", text: string, at: string): FeedItem => ({
  id: `agy:${SID16}:lv-call0001-${slot}`,
  paneId: PANE,
  role,
  text,
  at,
  local: false,
});

const conversation = (feed: ReadonlyArray<FeedItem>) =>
  feed.filter((f) => f.role !== "activity").map((f) => `${f.role}:${f.text}`);

describe("live pane chrome never becomes a spoken turn", () => {
  const question = ["> What have we got on the schedule?", ""];
  const spoken = "user:What have we got on the schedule?";

  it.each([..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷"])("strips a wrapped %s thought or status line, whatever the frame", (frame) => {
    for (const seconds of ["6s", "10s", "14s"]) {
      expect(
        turnsOf(
          ...question,
          `${frame} Thought for ${seconds} (Endpoints running on local ports yield conflicting`,
          "authorization states. Verifying both local ports will en...)"
        )
      ).toEqual([spoken]);
    }
    expect(turnsOf(...question, `${frame} Running command...`, "└ Tip: Use /feedback to share your experience.")).toEqual([spoken]);
  });

  it("strips every status block with its wrapped lines, including verbs not seen before", () => {
    expect(
      turnsOf(
        ...question,
        "○ Thought for 7.4s (Endpoints running on local ports yield conflicting authorization states: direct calls",
        "succeed. Verifying both local ports will en...)",
        "● Checked 1 task (task-131)",
        "○ Scheduling 1 cron (*/10 * * * *: Check ATHENA active fleet watch: run ff-cos-brief",
        "> /tmp/out.txt and compare",
        "You: is a word that can start a wrapped command line --al...) (ctrl+o to expand)",
        "… 46 more actions (35 reads, 11 commands: 2 failed) …",
        "",
        "  Both calendars are clear today.",
        "",
        "▸ Thought for 14s, 1.9k tokens",
        "● Orchestrated 2 lanes (a new verb with a long tail that",
        "wraps onto the next line...)"
      )
    ).toEqual([spoken, "assistant:Both calendars are clear today."]);
  });

  it("does not take loose text after a /voice command for a reply", () => {
    expect(turnsOf("> /voice", "", "Voice chat is starting", "", RULE, ...question)).toEqual([spoken]);
  });

  it("does not show the /voice command or its hint text as conversation", () => {
    expect(
      turnsOf(
        "> /voice",
        "  ⎿  🎤 Started voice chat · 7:22AM",
        "     Talk to the agent; typed prompts still work. f6 mutes the microphone.",
        "",
        RULE,
        ...question,
        "  Both calendars are clear today."
      )
    ).toEqual([spoken, "assistant:Both calendars are clear today."]);
  });
});

describe("a live turn reaches the feed once, when it is complete", () => {
  const ask = ["> What have we got on the schedule?", ""];

  it("holds a growing reply back, then delivers it in one row", async () => {
    const call = startCall();
    await call.show(0, ...ask, "  I'll check your...");
    expect(call.texts()).toEqual(["What have we got on the schedule?"]);
    await call.show(1000, ...ask, "  I'll check your calendar for the...");
    await call.show(1000, ...ask, "  I'll check your calendar for the day's lineup and pull");
    await call.show(1000, ...ask, "  I'll check your calendar for the day's lineup and pull together everything.");
    expect(call.items()).toHaveLength(1);

    expect(await call.show(1000, ...ask, "  I'll check your calendar for the day's lineup and pull together everything.")).toEqual([]);
    expect(await call.show(1500, ...ask, "  I'll check your calendar for the day's lineup and pull together everything.")).toEqual(["athena"]);
    expect(call.texts()).toEqual([
      "What have we got on the schedule?",
      "I'll check your calendar for the day's lineup and pull together everything.",
    ]);
    // Nothing changed, so nothing is sent again
    expect(await call.show(5000, ...ask, "  I'll check your calendar for the day's lineup and pull together everything.")).toEqual([]);
  });

  it("waits longer for a reply that stopped mid-sentence, and keeps the shown text steady while it grows again", async () => {
    const call = startCall();
    const half = "  To keep you focused and stop the frequent interruptions,";
    const full = "  To keep you focused and stop the frequent interruptions, I'll silence the live updates.";
    await call.show(0, ...ask, half);
    await call.show(3000, ...ask, half);
    expect(call.items()).toHaveLength(1);
    await call.show(4000, ...ask, half);
    expect(call.items()).toHaveLength(2);
    const { id } = call.items()[1]!;

    expect(await call.show(1000, ...ask, full.slice(0, -12))).toEqual([]);
    expect(call.texts()[1]).toBe(half.trim());
    await call.show(1000, ...ask, full);
    await call.show(2500, ...ask, full);
    expect(call.items()).toHaveLength(2);
    expect(call.items()[1]).toMatchObject({ id, text: full.trim() });
  });

  it("keeps one row while a long reply scrolls and grows at the same time", async () => {
    const call = startCall();
    const lines = Array.from({ length: 9 }, (_, i) => `  Item ${i + 1} covers the ${["north", "south", "east", "west", "upper", "lower", "inner", "outer", "final"][i]} lane and its open review links.`);
    await call.show(0, ...ask, ...lines.slice(0, 3));
    await call.show(1000, ...lines.slice(1, 5));
    await call.show(1000, ...lines.slice(3, 7));
    await call.show(1000, ...lines.slice(5, 9));
    expect(call.items()).toHaveLength(1);
    await call.show(2500, ...lines.slice(5, 9));
    expect(call.texts()).toEqual(["What have we got on the schedule?", lines.map((l) => l.trim()).join(" ")]);
  });

  it("keeps one row when the tail is rewritten in place, as agy does with a half-printed link", async () => {
    const call = startCall();
    const lead = "  Review the draft note to Patrick before it goes out:";
    await call.show(0, ...ask, `${lead} [DRAFT.md](file:///Users/alice/BuildRuns/sea`);
    await call.show(1000, ...ask, `${lead} BuildRuns/seats/DRAFT.md and confirm it.`);
    await call.show(2500, ...ask, `${lead} BuildRuns/seats/DRAFT.md and confirm it.`);
    expect(call.texts()).toEqual([
      "What have we got on the schedule?",
      "Review the draft note to Patrick before it goes out: BuildRuns/seats/DRAFT.md and confirm it.",
    ]);
  });

  it("keeps one row when speech recognition rewrites what the user said", async () => {
    const call = startCall();
    const before = ["  Both calendars are clear today.", "", RULE];
    await call.show(0, ...ask, ...before, "> write now lets deal");
    await call.show(1000, ...ask, ...before, "> Right, now let's deal with the prompts.");
    await call.show(2500, ...ask, ...before, "> Right, now let's deal with the prompts.");
    expect(call.texts()).toEqual([
      "What have we got on the schedule?",
      "Both calendars are clear today.",
      "Right, now let's deal with the prompts.",
    ]);
  });

  it("keeps two replies that open with the same words as two rows", async () => {
    const call = startCall();
    const first = "  I'll check the review links and calendar for today.";
    const second = "  I'll check the review links and calendar for tomorrow.";
    await call.show(0, ...ask, first);
    await call.show(3000, ...ask, first, "", RULE, "> And tomorrow?", "", second);
    await call.show(3000, ...ask, first, "", RULE, "> And tomorrow?", "", second);
    expect(call.items()).toHaveLength(4);
  });

  it("keeps both exchanges when the user gives the same short answer twice", async () => {
    const call = startCall();
    const first = ["> Yes.", "", "  Starting the overnight build on the office mini."];
    const second = ["> Yes.", "", "  Sending the calendar summary to your notes."];
    await call.show(0, ...first);
    await call.show(2500, ...first);
    await call.show(1000, "● Ran (mini-run status)", "", RULE, ...second);
    await call.show(2500, "● Ran (mini-run status)", "", RULE, ...second);
    expect(call.texts()).toEqual([
      "Yes.",
      "Starting the overnight build on the office mini.",
      "Yes.",
      "Sending the calendar summary to your notes.",
    ]);
    expect(new Set(call.items().map((i) => i.id)).size).toBe(4);
  });

  it.each(["Both calendars are clear today", "Done"])("replaces a printing ellipsis with the final full stop: %s", async (text) => {
    const call = startCall();
    await call.show(0, ...ask, `  ${text}...`);
    await call.show(1000, ...ask, `  ${text}.`);
    expect(await call.show(2500, ...ask, `  ${text}.`)).toEqual(["athena"]);
    expect(call.texts()[1]).toBe(`${text}.`);
  });

  it("delivers what is held as soon as the call ends", async () => {
    const call = startCall();
    await call.show(0, ...ask, "  I'll analyze the policy");
    expect(call.items()).toHaveLength(1);
    expect(await call.hangUp(500)).toEqual(["athena"]);
    expect(call.texts()).toEqual(["What have we got on the schedule?", "I'll analyze the policy"]);
  });

  it("hides a shown row at once when a secret appears in it, without waiting for it to settle", async () => {
    const call = startCall();
    const key = ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWxYz1234"].join("-");
    await call.show(0, ...ask, "  The staging key is ready.");
    await call.show(2500, ...ask, "  The staging key is ready.");
    expect(call.items()[1]!.local).toBe(false);
    expect(await call.show(1000, ...ask, `  The staging key is ready. ${key}`)).toEqual(["athena"]);
    expect(call.items()[1]!.local).toBe(true);
    await call.show(9000, ...ask, `  The staging key is ready. ${key}`);
    expect(JSON.stringify(call.items())).not.toContain(key);
  });
});

describe("talker transcript lines read as whole turns", () => {
  const T = (s: string) => `[2026-12-25T23:${s}-08:00]`;
  const step117 = talkerStep(117, "2026-12-26T07:22:28Z", [
    `${T("22:09")} user: "I'm back at my desk. What have we got on the schedule?"`,
    `${T("22:27")} talker: "I'll check your calendar for the day's lineup and pull"`,
  ]);
  const step132 = talkerStep(132, "2026-12-26T07:23:39Z", [
    'user: "Retrieve links and details for J-031 and J-033 for review."',
    `${T("22:28")} talker: "together everything that wrapped up overnight. To catch you up on overnight progress, ATHENA takeover is complete."`,
  ]);
  const step146 = talkerStep(146, "2026-12-26T07:26:59Z", [
    `${T("24:39")} user: "I think it might take more than that."`,
    `${T("25:10")} talker: "To keep you focused and stop the frequent interruptions,"`,
    `${T("25:11")} talker: "I'll silence the live updates so you only hear about completed work."`,
    `${T("26:42")} user: "Right, now let's deal with all these authorization things."`,
    'user: "Analyze and fix the rm command authorization prompts blocking the package workflow."',
    `${T("26:58")} talker: "To prevent these destructive prompts from blocking your workflow,"`,
  ]);
  const step164 = talkerStep(164, "2026-12-26T07:28:19Z", [
    `${T("26:59")} talker: "I'll review the permission prompts and adjust the packaging script."`,
    `${T("28:06")} user: "I don't see anything on screen saying Allow."`,
  ]);

  it("drops the talker's own instructions to the planner and joins each split reply", () => {
    const feed = orderAndCoalesceFeed([
      ...step117,
      act(118, "2026-12-26T07:22:33Z"),
      ...step132,
      ...step146,
      act(147, "2026-12-26T07:26:59Z"),
      act(149, "2026-12-26T07:27:22Z"),
      ...step164,
    ]);
    expect(conversation(feed)).toEqual([
      "user:I'm back at my desk. What have we got on the schedule?",
      "assistant:I'll check your calendar for the day's lineup and pull together everything that wrapped up overnight. To catch you up on overnight progress, ATHENA takeover is complete.",
      "user:I think it might take more than that.",
      "assistant:To keep you focused and stop the frequent interruptions, I'll silence the live updates so you only hear about completed work.",
      "user:Right, now let's deal with all these authorization things.",
      "assistant:To prevent these destructive prompts from blocking your workflow, I'll review the permission prompts and adjust the packaging script.",
      "user:I don't see anything on screen saying Allow.",
    ]);
    // The second half no longer lands between two tool rows and splits them
    expect(feed.filter((f) => f.role === "activity").map((f) => f.id)).toEqual([act(118, "").id, act(149, "").id]);
  });

  it("gives the joined row the first fragment's id, keeps it private if any part is, and is stable on a second pass", () => {
    const parts = [step117[1]!, { ...step132[0]!, local: true }];
    const once = orderAndCoalesceFeed(parts);
    expect(once).toHaveLength(1);
    expect(once[0]).toMatchObject({ id: step117[1]!.id, at: step117[1]!.at, local: true });
    expect(orderAndCoalesceFeed(once)).toEqual(once);
  });

  it("joins a reply the user talked over, because its second half starts mid-sentence", () => {
    const rows = talkerStep(9, "2026-12-26T07:40:00Z", [
      `${T("30:01")} talker: "I'll check your notes on Desk, Odoo 20,"`,
      `${T("30:02")} user: "Yeah."`,
      `${T("30:03")} talker: "and the vault."`,
    ]);
    expect(conversation(orderAndCoalesceFeed(rows))).toEqual(["assistant:I'll check your notes on Desk, Odoo 20, and the vault.", "user:Yeah."]);
  });

  it("keeps replies apart when a sentence ended, a real user line sits between, or the gap is long", () => {
    const joined = (...lines: string[]) => conversation(orderAndCoalesceFeed(talkerStep(9, "2026-12-26T07:40:00Z", lines))).length;
    expect(joined(`${T("30:01")} talker: "Both calendars are clear."`, `${T("30:02")} talker: "The build is green."`)).toBe(2);
    expect(joined(`${T("30:01")} talker: "I'll check the calendar and"`, `${T("30:02")} user: "Stop there."`, `${T("30:03")} talker: "Stopping now."`)).toBe(3);
    expect(joined(`${T("30:01")} talker: "I'll check the calendar and"`, `${T("30:09")} talker: "The build is green."`)).toBe(2);
  });
});

describe("a live row gives way to the transcript exactly once", () => {
  const at = "2026-12-26T07:22:28.500Z";
  const talker = (text: string, time = "22:28") => talkerStep(132, "2026-12-26T07:23:39Z", [`[2026-12-25T23:${time}-08:00] talker: "${text}"`]);

  it("drops every on-screen part of one spoken line", () => {
    const feed = orderAndCoalesceFeed([
      ...talker("I'll check your calendar for today. To catch you up, the takeover is complete. I'll gather the review links now."),
      lv(0, "assistant", "I'll check your calendar for today.", at),
      lv(1, "assistant", "To catch you up, the takeover is complete.", at),
      lv(2, "assistant", "I'll gather the review links now.", at),
    ]);
    expect(feed.map((f) => f.id)).toEqual([talker("I'll check your calendar for today. To catch you up, the takeover is complete. I'll gather the review links now.")[0]!.id]);
  });

  it("shows what the user said once when agy prints it again in full", () => {
    const start = "Give me all my links so I can review and approve.";
    const full = `${start} Also, I like that my feed is rolling with the live voice.`;
    const rows = [
      { ...lv(0, "user", start, "2026-12-26T07:23:33.000Z"), local: true },
      lv(1, "assistant", "Both calendars are clear today.", "2026-12-26T07:23:36.000Z"),
      lv(2, "user", full, "2026-12-26T07:23:50.000Z"),
    ];
    const live = orderAndCoalesceFeed(rows);
    expect(conversation(live)).toEqual(["assistant:Both calendars are clear today.", `user:${full}`]);
    expect(live[1]!.local).toBe(true);
    const stored = talkerStep(146, "2026-12-26T07:26:59Z", [`[2026-12-25T23:23:33-08:00] user: "${full}"`]);
    const flushed = orderAndCoalesceFeed([...stored, ...rows]);
    expect(conversation(flushed)).toEqual([`user:${full}`, "assistant:Both calendars are clear today."]);
    expect(flushed[0]!.local).toBe(true);
  });

  it("keeps a secret hidden through every reprint and every stored line that holds the same words", () => {
    const one = "Use the staging key I gave you this morning";
    const two = `${one} for the deploy`;
    const three = `${two} and then check the calendar.`;
    const rows = [
      { ...lv(0, "user", one, "2026-12-26T07:23:33.000Z"), local: true },
      lv(1, "user", two, "2026-12-26T07:23:36.000Z"),
      lv(2, "user", three, "2026-12-26T07:23:40.000Z"),
    ];
    expect(orderAndCoalesceFeed(rows)).toEqual([{ ...rows[2], local: true }]);

    const said = (step: number, time: string, text: string) =>
      talkerStep(step, "2026-12-26T07:26:59Z", [`[2026-12-25T23:${time}-08:00] user: "${text}"`]);
    const flushed = orderAndCoalesceFeed([...said(146, "23:33", one), ...said(147, "23:40", three), ...rows]);
    expect(flushed.map((f) => [f.text, f.local])).toEqual([[one, true], [three, true]]);
  });

  it("still shows a sentence said a second time that the transcript does not have yet", () => {
    const text = "Both calendars are clear today.";
    const feed = orderAndCoalesceFeed([...talker(text), lv(0, "assistant", text, at), lv(1, "assistant", text, "2026-12-26T07:24:00.000Z")]);
    expect(feed.map((f) => f.text)).toEqual([text, text]);
  });

  it("completes a transcript line that was cut mid-sentence with the text from the screen", () => {
    const cut = talker("I'll check your calendar for the day's lineup and pull");
    const whole = "I'll check your calendar for the day's lineup and pull together everything that wrapped up overnight.";
    const feed = orderAndCoalesceFeed([...cut, lv(0, "assistant", whole, at)]);
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ id: cut[0]!.id, text: whole });
  });

  it("does not repeat words when a cut line says the same opening twice", () => {
    const cut = talker("I'll check the build and I'll check the");
    const whole = "I'll check the build and I'll check the calendar for today.";
    expect(conversation(orderAndCoalesceFeed([...cut, lv(0, "assistant", whole, at)]))).toEqual([`assistant:${whole}`]);
  });

  it("matches a written reply to its on-screen rendering, where links look different", () => {
    const reply: FeedItem = {
      id: `agy:${SID16}:a-140`,
      paneId: PANE,
      role: "assistant",
      text: "Both calendars are clear today and nothing is blocked.\n\n- **Draft note to review:** [DRAFT.md](file:///Users/alice/BuildRuns/seats/lab20/DRAFT.md)\n- **Wave 2 handover:** [HANDOVER.md](file:///Users/alice/BuildRuns/seats/lab20/HANDOVER.md) is staged for your approval.",
      at: "2026-12-26T07:24:09Z",
      local: false,
    };
    const rendered =
      "Both calendars are clear today and nothing is blocked.\n• Draft note to review: BuildRuns/seats/lab20/DRAFT.md • Wave 2 handover: BuildRuns/seats/lab20/HANDOVER.md is staged for your approval.";
    expect(orderAndCoalesceFeed([reply, lv(0, "assistant", rendered, at)]).map((f) => f.id)).toEqual([reply.id]);
    const other = "The build finished on the office mini and every review link is ready for you to open whenever you like.";
    expect(orderAndCoalesceFeed([reply, lv(0, "assistant", other, at)])).toHaveLength(2);
  });
});
