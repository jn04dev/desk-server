import { afterEach, describe, expect, it } from "vitest";
import type { DecisionCard, DeskSnapshot, ReviewQueueItem } from "@desk-v2/schema";
import { openDecisionsForVoiceModel, REMOTE_REDACTED_DECISION_TEXT, redactSnapshotForRemote } from "@desk-v2/server";
import { decision, pane, space } from "./support/inboxKit.js";
import { startDesk, type Cleanup } from "./support/deskOverHerdr.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const SECRET = "Sell the house in May?";
const secretCard = (over: Partial<DecisionCard>) =>
  decision("J-1", { question: SECRET, text: SECRET, reason: SECRET, recommendation: SECRET, yesDefault: SECRET, ...over });

/**
 * Jake, 2026-12-27: a decision card is hidden from a locked phone when the agent that asked works in a private
 * Space, whatever Space the card names. A decision of a closed Space stays visible.
 */
describe("the card of a decision on a phone", () => {
  /** One Space, ALPHA, with the pane w1A:p1. */
  const start = async (card: Partial<DecisionCard>, fleet: { sealed: boolean }) => {
    const desk = await startDesk(cleanup);
    desk.decisions.push(secretCard(card));
    desk.writeFleet({ status: "idle", ...(fleet.sealed ? { cwd: desk.sealed } : {}) });
    await desk.refresh();
    const answer = (headers: Record<string, string> = {}) =>
      desk.request("remote", "POST", "/api/decide", { decisionId: "J-1", answer: "No", requestId: "a-1" }, headers);
    return { ...desk, answer };
  };
  const privateAgent = { space: "OTHER", spaceKey: "another-space", paneId: "w1A:p1" };

  it("is hidden while locked when its agent works in a private Space", async () => {
    const desk = await start(privateAgent, { sealed: true });
    const shown = await desk.shown("remote");
    expect(shown.decisions).toMatchObject([
      { id: "J-1", local: true, question: REMOTE_REDACTED_DECISION_TEXT, text: REMOTE_REDACTED_DECISION_TEXT, yesDefault: null },
    ]);
    expect(JSON.stringify(shown)).not.toContain(SECRET);
    const queue = await (await desk.request("remote", "GET", "/api/review-queue")).text();
    expect(queue).not.toContain(SECRET);

    expect((await desk.answer()).status).toBe(403);
    const staged = await (
      await desk.post("remote", "/api/voice", { action: "propose_decision", decisionId: "J-1", answer: "No" })
    ).text();
    expect(staged).toContain("Private local decisions");
    expect(staged).not.toContain(SECRET);
    expect((await desk.shown("local")).decisions[0]!.status).toBe("open");
  });

  it("is shown and can be answered on an unlocked phone and on the Mac", async () => {
    const desk = await start(privateAgent, { sealed: true });
    expect((await desk.shown("local")).decisions).toMatchObject([{ question: SECRET, local: false }]);

    const unlock = await desk.post("remote", "/api/local-unlock", {});
    const { localUnlockToken } = (await unlock.json()) as { localUnlockToken: string };
    const unlocked = { "X-Desk-Local-Unlock": localUnlockToken };
    const shown = (await (await desk.request("remote", "GET", "/api/snapshot", undefined, unlocked)).json()) as DeskSnapshot;
    expect(shown.decisions).toMatchObject([{ question: SECRET, local: false }]);
    expect((await desk.answer(unlocked)).status).toBe(200);
  });

  it("stays visible and can be answered on a locked phone when its Space is closed", async () => {
    const desk = await start({ space: "GONE", spaceKey: "gone", paneId: "w9:p1" }, { sealed: false });
    const shown = await desk.shown("remote");
    expect(shown.decisions).toMatchObject([{ question: SECRET, local: false }]);
    // The facts, messages and draft keep their stricter rule.
    expect(shown.decisionThreads).toEqual([]);
    expect((await desk.answer()).status).toBe(200);
  });

  it("stays visible when its Space is closed while another Space is private", async () => {
    const desk = await start({ space: "GONE", spaceKey: "gone", paneId: "w9:p1" }, { sealed: true });
    expect((await desk.shown("remote")).decisions).toMatchObject([{ question: SECRET, local: false }]);
  });
});

describe("a card that names a public Space while its agent works in a private one", () => {
  const publicSpace = space({ openDecisionCount: 1, checklist: [{ id: "c1", text: `Decision J-1: ${SECRET}`, status: "blocked", source: "live" }] });
  const privatePane = (over = {}) => space({ workspaceId: "w2", panes: [pane({ paneId: "w2:p1", workspaceId: "w2", local: true, ...over })] });
  const card = secretCard({ paneId: "w2:p1" });
  const snapshot = async (agent: ReturnType<typeof privatePane>): Promise<DeskSnapshot> => {
    const desk = await startDesk(cleanup);
    return { ...desk.local.getSnapshot(), spaces: [publicSpace, agent], decisions: [card] };
  };

  it("does not leak through the checklist of the public Space, also when the agent is retired", async () => {
    for (const agent of [privatePane(), privatePane({ role: "retired" })]) {
      const snap = await snapshot(agent);
      const locked = redactSnapshotForRemote(snap);
      expect(JSON.stringify(locked)).not.toContain(SECRET);
      expect(locked.spaces[0]).toMatchObject({ label: "SPACE w1", local: false, openDecisionCount: 1 });
      expect(redactSnapshotForRemote(snap, { allowLocalSpaces: true }).decisions).toEqual([card]);
    }
  });

  it("is not read out by the voice of a locked phone", async () => {
    const snap = await snapshot(privatePane());
    expect(JSON.stringify(openDecisionsForVoiceModel(snap, true))).not.toContain(SECRET);
    expect(JSON.stringify(openDecisionsForVoiceModel(snap, false))).toContain(SECRET);
    const closed = { ...snap, spaces: [publicSpace], decisions: [secretCard({ spaceKey: "gone", paneId: "w9:p1" })] };
    expect(JSON.stringify(openDecisionsForVoiceModel(closed, true))).toContain(SECRET);
  });

  it("is marked private in the review queue", async () => {
    const desk = await startDesk(cleanup);
    const items = (spaces: DeskSnapshot["spaces"]): ReadonlyArray<ReviewQueueItem> =>
      desk.reviewQueue
        .getQueue({ spaces, decisions: [card], permissions: [] })
        .items.filter((i) => i.source === "auto_decision");
    expect(items([publicSpace, privatePane()])).toMatchObject([{ local: true }]);
    expect(items([publicSpace, privatePane({ local: false })])).toMatchObject([{ local: false }]);
    expect(items([])).toMatchObject([{ local: false }]);
  });
});
