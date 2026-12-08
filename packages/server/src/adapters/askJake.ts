import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { Context, Effect, Layer } from "effect";
import type { DecideResponse, DecisionCard, Space } from "@desk-v2/schema";
import { isLocalRecord, refuseControlChars, sanitizeForDisplay, spaceKey } from "../privacy.js";
import type { EventStoreApi } from "../store/sqlite.js";
import type { HerdrAdapterApi } from "./herdr.js";

const execFileAsync = promisify(execFile);
const DECISION_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const MAX_QUEUE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_OPEN_DECISIONS = 200;
const MAX_CLOSED_DECISIONS = 100;
const MAX_DECISION_FIELD_CHARS = 4_000;
const GROUPS: Record<number, string> = {
  0: "agent waiting",
  1: "soon",
  2: "later",
};

let lastOversizedQueueWarnAt = 0;

function readBoundedQueueJson(queuePath: string): unknown | null {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(queuePath, flags);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0) {
      return null;
    }
    if (st.size > MAX_QUEUE_FILE_BYTES) {
      const now = Date.now();
      if (now - lastOversizedQueueWarnAt >= 60_000) {
        lastOversizedQueueWarnAt = now;
        console.warn(
          `[desk-server ask-jake] refusing oversized queue.json (${st.size} bytes > ${MAX_QUEUE_FILE_BYTES} byte limit): ${queuePath}`
        );
      }
      return null;
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return JSON.parse(buf.subarray(0, offset).toString("utf8")) as unknown;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function cleanBoundedField(raw: string, maxChars = MAX_DECISION_FIELD_CHARS): string {
  const clean = sanitizeForDisplay(raw);
  return clean.length <= maxChars ? clean : clean.slice(0, maxChars);
}

export interface AskJakeAdapterApi {
  readonly readDecisions: () => Effect.Effect<ReadonlyArray<DecisionCard>>;
  readonly answerDecision: (
    decisionId: string,
    answer: string | undefined,
    yes: boolean,
    requestId: string
  ) => Effect.Effect<DecideResponse>;
}

export class AskJakeAdapter extends Context.Tag("@desk-v2/AskJakeAdapter")<
  AskJakeAdapter,
  AskJakeAdapterApi
>() {}

export function parseQueueJson(raw: unknown): ReadonlyArray<DecisionCard> {
  if (!raw || typeof raw !== "object") return [];
  const decisions = (raw as { decisions?: unknown }).decisions;
  if (!Array.isArray(decisions)) return [];
  const out: DecisionCard[] = [];
  for (const item of decisions) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : "";
    if (!id) continue;
    const statusRaw = rec.status;
    const status: DecisionCard["status"] =
      statusRaw === "answered" || statusRaw === "withdrawn" ? statusRaw : "open";
    const space = typeof rec.space === "string" && rec.space.trim() ? rec.space.trim() : "GENERAL";
    const group = typeof rec.group === "number" && Number.isInteger(rec.group) ? rec.group : 0;
    const questionRaw =
      typeof rec.question === "string" && rec.question.trim()
        ? rec.question
        : typeof rec.text === "string"
        ? rec.text.split("\n")[0] ?? ""
        : "";
    const textRaw = typeof rec.text === "string" && rec.text.trim() ? rec.text : questionRaw;
    out.push({
      id,
      space: sanitizeForDisplay(space),
      spaceKey: spaceKey(space),
      boundary: typeof rec.boundary === "string" && rec.boundary.trim() ? sanitizeForDisplay(rec.boundary.trim()) : null,
      paneId: typeof rec.pane_id === "string" && rec.pane_id.trim() ? rec.pane_id.trim() : null,
      question: cleanBoundedField(questionRaw, 2_000),
      text: cleanBoundedField(textRaw, MAX_DECISION_FIELD_CHARS),
      ifYes: typeof rec.if_yes === "string" && rec.if_yes.trim() ? cleanBoundedField(rec.if_yes, 1_000) : null,
      ifNo: typeof rec.if_no === "string" && rec.if_no.trim() ? cleanBoundedField(rec.if_no, 1_000) : null,
      recommendation:
        typeof rec.recommendation === "string" && rec.recommendation.trim()
          ? cleanBoundedField(rec.recommendation, 1_000)
          : null,
      reason: typeof rec.reason === "string" && rec.reason.trim() ? cleanBoundedField(rec.reason, 2_000) : null,
      yesDefault:
        typeof rec.yes_default === "string" && rec.yes_default.trim()
          ? cleanBoundedField(rec.yes_default, 1_000)
          : null,
      group,
      groupLabel: GROUPS[group] ?? "agent waiting",
      status,
      local: isLocalRecord(rec),
      since: typeof rec.since === "string" ? rec.since : typeof rec.first_seen === "string" ? rec.first_seen : null,
      answeredBy: status === "answered" && typeof rec.answered_by === "string" ? rec.answered_by : null,
      answer: status === "answered" && typeof rec.answer === "string" ? cleanBoundedField(rec.answer, MAX_DECISION_FIELD_CHARS) : null,
      answeredAt: status === "answered" && typeof rec.answered_at === "string" ? rec.answered_at : null,
    });
  }
  // Keep up to MAX_OPEN_DECISIONS oldest open items and MAX_CLOSED_DECISIONS newest closed items,
  // preserving original relative order from queue.json.
  const keepIndices = new Set<number>();
  let openCount = 0;
  for (let i = 0; i < out.length; i++) {
    if (out[i]!.status === "open") {
      if (openCount < MAX_OPEN_DECISIONS) {
        keepIndices.add(i);
        openCount += 1;
      }
    }
  }
  let closedCount = 0;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i]!.status !== "open") {
      if (closedCount < MAX_CLOSED_DECISIONS) {
        keepIndices.add(i);
        closedCount += 1;
      }
    }
  }
  return out.filter((_item, idx) => keepIndices.has(idx));
}

export function makeAskJakeAdapter(opts: {
  deskV1StateDir: string;
  store: EventStoreApi;
  askJakeBin?: string;
  herdr?: Pick<HerdrAdapterApi, "sendPrompt">;
  getSpaces?: () => ReadonlyArray<Space>;
  fixtureDecisions?: ReadonlyArray<DecisionCard>;
}): AskJakeAdapterApi {
  const queuePath = path.join(opts.deskV1StateDir, "queue.json");
  const bin = opts.askJakeBin ?? "ask-jake";
  const mockAnswers = new Map<string, { answer: string; answeredAt: string }>();

  const resolveRelayPaneId = (decision: DecisionCard): string | null => {
    const spaces = opts.getSpaces?.() ?? [];
    if (decision.paneId) {
      if (spaces.length === 0) return null;
      for (const s of spaces) {
        const match = s.panes.find((p) => p.paneId === decision.paneId);
        if (match) {
          if (match.role === "retired") break; // Fall through to owning Space's replacement lead pane
          if (match.status === "blocked") return null; // Never auto-type into a permission-blocked pane
          return match.paneId;
        }
      }
    }
    const ownerSpace = spaces.find((s) => s.spaceKey === decision.spaceKey);
    if (!ownerSpace?.primaryPaneId) return null;
    const primary = ownerSpace.panes.find((p) => p.paneId === ownerSpace.primaryPaneId);
    if (!primary || primary.role === "retired" || primary.status === "blocked") return null;
    return primary.paneId;
  };

  return {
    readDecisions() {
      return Effect.sync(() => {
        if (opts.fixtureDecisions) {
          return opts.fixtureDecisions.map((d) => {
            const ans = mockAnswers.get(d.id);
            if (!ans) return d;
            return {
              ...d,
              status: "answered" as const,
              answer: ans.answer,
              answeredBy: "jake",
              answeredAt: ans.answeredAt,
            };
          });
        }
        const parsed = readBoundedQueueJson(queuePath);
        return parsed ? parseQueueJson(parsed) : [];
      });
    },

    answerDecision(decisionId, answer, yes, requestId) {
      return Effect.gen(function* () {
        if (!DECISION_ID_RE.test(decisionId) || decisionId.startsWith("-")) {
          return { recorded: false, decisionId, refused: true, error: "invalid decision id" };
        }
        if (!requestId || !requestId.trim()) {
          return { recorded: false, decisionId, refused: true, error: "requestId is required" };
        }
        const cached = opts.store.getDedupe<DecideResponse>("decide", requestId);
        if (cached) return cached;

        const current = yield* Effect.sync(() => {
          if (opts.fixtureDecisions) {
            return opts.fixtureDecisions.find((d) => d.id === decisionId) ?? null;
          }
          const parsed = readBoundedQueueJson(queuePath);
          return parsed ? parseQueueJson(parsed).find((d) => d.id === decisionId) ?? null : null;
        });

        if (!current || current.status !== "open" || mockAnswers.has(decisionId)) {
          return {
            recorded: false,
            decisionId,
            refused: true,
            error: `decision ${decisionId} is not open`,
          };
        }
        if (yes && !current.yesDefault) {
          return {
            recorded: false,
            decisionId,
            refused: true,
            error: "Yes requires yesDefault on this decision card",
          };
        }
        const words = yes ? current.yesDefault! : (answer ?? "").trim();
        if (!words) {
          return { recorded: false, decisionId, refused: true, error: "answer text is required" };
        }
        const bad = refuseControlChars(decisionId, words);
        if (bad) {
          return { recorded: false, decisionId, refused: true, error: `cannot record ${bad}` };
        }

        if (opts.fixtureDecisions) {
          mockAnswers.set(decisionId, { answer: words, answeredAt: new Date().toISOString() });
          const res: DecideResponse = { recorded: true, decisionId, output: "recorded in fixture mode" };
          opts.store.setDedupe("decide", requestId, res);
          opts.store.logEvent("decide", current.spaceKey, `Recorded answer on ${decisionId}`, { decisionId });
          return res;
        }

        const out = yield* Effect.tryPromise({
          try: async () => {
            const { stdout } = await execFileAsync(bin, ["answer", `--answer=${words}`, "--", decisionId], {
              timeout: 10000,
            });
            return { recorded: true, decisionId, output: sanitizeForDisplay(stdout.trim()) } satisfies DecideResponse;
          },
          catch: (err) => ({
            recorded: false,
            decisionId,
            error: `ask-jake answer failed: ${err instanceof Error ? err.message : String(err)}`,
          }),
        }).pipe(Effect.merge);

        if (out.recorded) {
          let finalOut: DecideResponse = out;
          if (opts.herdr) {
            const targetPaneId = resolveRelayPaneId(current);
            if (targetPaneId) {
              const flatWords = sanitizeForDisplay(words).replace(/[\r\n]+/g, " ").trim();
              const relayText = `Decision ${decisionId} answered: ${flatWords}`;
              const relayRes = yield* opts.herdr.sendPrompt(
                targetPaneId,
                relayText,
                `relay-decide-${decisionId}-${requestId}`
              );
              finalOut = {
                ...out,
                output: relayRes.delivered
                  ? `Recorded ${decisionId} and delivered to ${targetPaneId}`
                  : `Recorded ${decisionId} (pane ${targetPaneId} not delivered: ${relayRes.error ?? "not live"}; agent can read via ask-jake status)`,
              };
            } else {
              finalOut = {
                ...out,
                output: `Recorded ${decisionId} (no live pane; agent can read via ask-jake status)`,
              };
            }
          }
          opts.store.setDedupe("decide", requestId, finalOut);
          opts.store.logEvent("decide", current.spaceKey, `Recorded answer on ${decisionId}`, {
            decisionId,
            output: finalOut.output,
          });
          return finalOut;
        }
        return out;
      });
    },
  };
}

export const AskJakeAdapterLive = (opts: {
  deskV1StateDir: string;
  store: EventStoreApi;
  askJakeBin?: string;
  herdr?: Pick<HerdrAdapterApi, "sendPrompt">;
  getSpaces?: () => ReadonlyArray<Space>;
  fixtureDecisions?: ReadonlyArray<DecisionCard>;
}) => Layer.succeed(AskJakeAdapter, makeAskJakeAdapter(opts));
