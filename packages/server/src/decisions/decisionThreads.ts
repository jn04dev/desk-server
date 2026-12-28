import type { DatabaseSync } from "node:sqlite";
import { Schema } from "effect";
import {
  DecisionDraft,
  DecisionMessage,
  type DecisionCard,
  type DecisionFact,
  type DecisionThread,
  type FeedItem,
  type Pane,
  type SendPromptResponse,
  type Space,
} from "@desk-v2/schema";
import { resolveDecisionPane } from "../adapters/askJake.js";
import { isLocalRecord } from "../privacy.js";
import { isDecisionThreadPrivateForRemote, isSpacePrivateForRemote } from "../remotePrivacy.js";
import { createDocStore } from "../store/docStore.js";

const FACTS_TTL_MS = 2 * 60 * 1000;
/** A closed decision can be opened again by a restored queue file, so its thread stays for a while. */
const FORGET_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STORED_MESSAGES = 30;
/** Every snapshot carries the threads, so they show the end of a talk. The Space has all of it. */
const MAX_SHOWN_MESSAGES = 8;
const MAX_REPLY_CHARS = 1500;

const ThreadRow = Schema.Struct({
  decisionId: Schema.String,
  messages: Schema.Array(DecisionMessage),
  /** The pane that got the last message, until its answer is here. */
  awaiting: Schema.NullOr(
    Schema.Struct({
      paneId: Schema.String,
      sentAt: Schema.Number,
      /** The newest reply at that moment. Desk may move its time later, but it is not the answer. */
      lastReplyId: Schema.NullOr(Schema.String),
    })
  ),
  draft: Schema.NullOr(DecisionDraft),
  /** An app may still hold that text, so from then on only a locked device writes a public draft here. */
  hadPrivateDraft: Schema.Boolean,
  closedSince: Schema.NullOr(Schema.Number),
});
type ThreadRow = typeof ThreadRow.Type;

interface Fleet {
  readonly spaces: ReadonlyArray<Space>;
  readonly decisions: ReadonlyArray<DecisionCard>;
}

export interface SteerRequest {
  readonly decision: DecisionCard;
  readonly text: string;
  readonly requestId: string;
  readonly deviceId: string | null;
  readonly portKind: "local" | "remote";
}

export type SteerResult =
  | { readonly ok: true; readonly paneId: string | null; readonly uncertain: boolean }
  | { readonly ok: false; readonly status: 409 | 502; readonly error: string };

export interface DecisionThreads {
  /** Give it every good read of the fleet. Picks up answers and reads the facts again when they are old. */
  readonly observe: (fleet: Fleet) => void;
  /** The threads of the open decisions among these. */
  readonly getThreads: (decisions: ReadonlyArray<DecisionCard>) => ReadonlyArray<DecisionThread>;
  /** Sends a message to the agent of an open decision. The decision stays open. */
  readonly steer: (req: SteerRequest, spaces: ReadonlyArray<Space>) => Promise<SteerResult>;
  /** The last writer wins. Empty text clears the draft. */
  readonly saveDraft: (
    decisionId: string,
    text: string,
    clientId: string,
    access: {
      readonly isPrivate: boolean;
      /** The writer may see private drafts, so the new text may hold parts of an older one. */
      readonly seesPrivateDrafts: boolean;
    }
  ) => void;
  readonly close: () => Promise<void>;
}

/** What an agent wrote before it asked for a permission is not its answer yet. */
const isBusy = (pane: Pane): boolean => pane.status === "working" || pane.status === "blocked";

/** By the decision itself, or by the Space of the agent that hears about it. */
const isPrivateTalk = (decision: DecisionCard, target: Space, spaces: ReadonlyArray<Space>): boolean =>
  isSpacePrivateForRemote(target) || isDecisionThreadPrivateForRemote(decision, spaces);

function lastReply(space: Space, paneId: string): FeedItem | null {
  return space.feed.findLast((f) => f.role === "assistant" && f.paneId === paneId && f.text.trim() !== "") ?? null;
}

const clip = (text: string): string =>
  text.length <= MAX_REPLY_CHARS ? text : `${text.slice(0, MAX_REPLY_CHARS)} ... (open the Space to read all of it)`;

export function createDecisionThreads(opts: {
  /** The shared `desk-v2.db`, or null to keep everything in memory. */
  readonly db: DatabaseSync | null;
  readonly send: (
    paneId: string,
    text: string,
    req: SteerRequest,
    target: { readonly spaceKey: string; readonly isPrivate: boolean }
  ) => Promise<SendPromptResponse>;
  /** Reads git and GitHub for a folder. Absent in demo mode. */
  readonly readFacts?: (cwd: string) => Promise<ReadonlyArray<DecisionFact>>;
  readonly isPrivatePath: (cwd: string) => boolean;
  readonly onChanged: () => void;
  readonly clock?: () => number;
}): DecisionThreads {
  const clock = opts.clock ?? Date.now;
  const rows = createDocStore(opts.db, "decision_threads", ThreadRow);
  const inFlight = new Map<string, Promise<SteerResult>>();
  /** A reply seen once on a quiet pane. It counts when the next read shows the same one. */
  const candidates = new Map<string, string>();
  const folders = new Map<string, string>();
  const factsByFolder = new Map<string, { readonly facts: ReadonlyArray<DecisionFact>; readonly checkedAt: number }>();
  let factsRun: Promise<void> | null = null;
  let closed = false;

  const rowOf = (decisionId: string): ThreadRow =>
    rows.get(decisionId) ?? { decisionId, messages: [], awaiting: null, draft: null, hadPrivateDraft: false, closedSince: null };
  const save = (row: ThreadRow) => rows.put(row.decisionId, row);
  const withMessage = (row: ThreadRow, message: DecisionMessage) =>
    [...row.messages, message].slice(-MAX_STORED_MESSAGES);

  /** A cleared draft stays, with its number, so that an app can tell it from an old one. */
  const withDraft = (row: ThreadRow, text: string, clientId: string, local: boolean): ThreadRow => ({
    ...row,
    draft: { text, revision: (row.draft?.revision ?? 0) + 1, clientId, local },
  });

  const pickUpReply = (row: ThreadRow, decision: DecisionCard, spaces: ReadonlyArray<Space>): void => {
    const { awaiting } = row;
    if (!awaiting) return;
    const space = spaces.find((s) => s.panes.some((p) => p.paneId === awaiting.paneId));
    const pane = space?.panes.find((p) => p.paneId === awaiting.paneId);
    if (!space || !pane) return;
    const reply = lastReply(space, awaiting.paneId);
    const isNew = reply && reply.id !== awaiting.lastReplyId && Date.parse(reply.at) >= awaiting.sentAt;
    if (!isNew || isBusy(pane)) {
      candidates.delete(row.decisionId);
      return;
    }
    const print = `${reply.id}\n${reply.text}`;
    if (candidates.get(row.decisionId) !== print) {
      candidates.set(row.decisionId, print);
      return;
    }
    candidates.delete(row.decisionId);
    const local = isLocalRecord(reply) || isPrivateTalk(decision, space, spaces);
    const message: DecisionMessage = { id: reply.id, from: "agent", text: clip(reply.text), at: reply.at, local };
    save({ ...row, awaiting: null, messages: withMessage(row, message) });
  };

  /** The folder of a decision's agent, or null when Desk must not look there. */
  const folderOf = (decision: DecisionCard, spaces: ReadonlyArray<Space>): string | null => {
    const target = resolveDecisionPane(decision, spaces, { evenBlocked: true });
    const cwd = target?.pane.cwd;
    if (!target || !cwd || isLocalRecord(decision) || isSpacePrivateForRemote(target.space)) return null;
    return opts.isPrivatePath(cwd) ? null : cwd;
  };

  /** One folder after the other, so that many open decisions never start many commands at once. */
  const refreshFacts = (): void => {
    const { readFacts } = opts;
    if (!readFacts || factsRun || closed) return;
    const wanted = new Set(folders.values());
    for (const cwd of factsByFolder.keys()) if (!wanted.has(cwd)) factsByFolder.delete(cwd);
    const due = [...wanted].filter((cwd) => clock() - (factsByFolder.get(cwd)?.checkedAt ?? 0) >= FACTS_TTL_MS);
    if (due.length === 0) return;
    factsRun = (async () => {
      for (const cwd of due) {
        if (closed) return;
        const facts = await readFacts(cwd).catch(() => []);
        factsByFolder.set(cwd, { facts, checkedAt: clock() });
        if (!closed) opts.onChanged();
      }
    })().finally(() => {
      factsRun = null;
    });
  };

  const steer = async (req: SteerRequest, spaces: ReadonlyArray<Space>): Promise<SteerResult> => {
    const { decision, requestId } = req;
    const target = resolveDecisionPane(decision, spaces);
    if (!target) {
      return {
        ok: false,
        status: 409,
        error: "The agent of this decision cannot take a message now. It is closed, or it waits for a permission.",
      };
    }
    const { pane, space } = target;
    const words = req.text.replace(/\s*[\r\n]+\s*/g, " ").trim();
    const lastReplyId = lastReply(space, pane.paneId)?.id ?? null;
    const sentAt = clock();
    const local = isPrivateTalk(decision, space, spaces);
    const res = await opts.send(
      pane.paneId,
      `About decision ${decision.id} (it stays open, this is not the answer): ${words}`,
      req,
      { spaceKey: space.spaceKey, isPrivate: local }
    );
    if (!res.delivered && res.uncertain !== true) {
      return { ok: false, status: 502, error: res.error ?? "Desk could not deliver this message." };
    }
    // Read the row only now: the draft may have changed while the message was on its way.
    const row = rowOf(decision.id);
    const message: DecisionMessage = {
      id: requestId,
      from: "person",
      text: req.text,
      at: new Date(sentAt).toISOString(),
      local,
    };
    const sentDraft = row.draft?.text.trim() === req.text.trim();
    candidates.delete(decision.id);
    save({
      ...(sentDraft ? withDraft(row, "", "desk-server", local) : row),
      messages: withMessage(row, message),
      awaiting: { paneId: pane.paneId, sentAt, lastReplyId },
    });
    return { ok: true, paneId: pane.paneId, uncertain: !res.delivered };
  };

  return {
    observe({ spaces, decisions }) {
      const now = clock();
      const open = decisions.filter((d) => d.status === "open");
      const openIds = new Map(open.map((d) => [d.id, d]));
      for (const row of rows.list()) {
        const decision = openIds.get(row.decisionId);
        if (decision) {
          const live = row.closedSince === null ? row : { ...row, closedSince: null };
          if (live !== row) save(live);
          pickUpReply(live, decision, spaces);
        } else if (row.closedSince === null) save({ ...row, closedSince: now });
        else if (now - row.closedSince > FORGET_AFTER_MS) rows.remove(row.decisionId);
      }
      folders.clear();
      for (const decision of open) {
        const cwd = folderOf(decision, spaces);
        if (cwd) folders.set(decision.id, cwd);
      }
      refreshFacts();
    },

    getThreads(decisions) {
      return decisions.flatMap((decision) => {
        if (decision.status !== "open") return [];
        const row = rowOf(decision.id);
        const read = factsByFolder.get(folders.get(decision.id) ?? "");
        return [
          {
            decisionId: decision.id,
            facts: read?.facts ?? [],
            factsCheckedAt: read?.checkedAt ?? null,
            messages: row.messages.slice(-MAX_SHOWN_MESSAGES),
            awaitingReply: row.awaiting !== null,
            draft: row.draft,
          },
        ];
      });
    },

    steer(req, spaces) {
      const key = `${req.decision.id}\n${req.requestId}`;
      // An app that got no answer asks again with the same id.
      if (rowOf(req.decision.id).messages.some((m) => m.id === req.requestId)) {
        return Promise.resolve({ ok: true, paneId: null, uncertain: false });
      }
      const running = inFlight.get(key);
      if (running) return running;
      const run = steer(req, spaces).finally(() => inFlight.delete(key));
      inFlight.set(key, run);
      return run;
    },

    saveDraft(decisionId, text, clientId, { isPrivate, seesPrivateDrafts }) {
      const row = rowOf(decisionId);
      const local = isPrivate || (seesPrivateDrafts && row.hadPrivateDraft);
      save({ ...withDraft(row, text, clientId, local), hadPrivateDraft: row.hadPrivateDraft || local });
    },

    async close() {
      closed = true;
      await Promise.allSettled([factsRun, ...inFlight.values()]);
    },
  };
}
