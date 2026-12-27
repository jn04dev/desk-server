import { Schema } from "effect";
import type { Context, Hono } from "hono";
import {
  DECISION_MAX_DRAFT_CHARS,
  DECISION_MAX_STEER_CHARS,
  DecisionDraftRequest,
  DecisionSteerRequest,
  type DecisionCard,
  type DecisionThreadResponse,
  type DeskSnapshot,
} from "@desk-v2/schema";
import type { DecisionThreads } from "../decisions/decisionThreads.js";
import { redactDecisionThreadsForRemote } from "../decisions/redaction.js";
import { refuseControlChars } from "../privacy.js";
import { isDecisionThreadPrivateForRemote } from "../remotePrivacy.js";
import { readJsonBounded } from "./agendaRoutes.js";
import { readCaller, type CallerAccess, type CallerContext } from "./callerAccess.js";

const MAX_BODY_BYTES = 64 * 1024;
const ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * Threaded decision cards on the local (8765) and remote (8766) listeners. Neither route answers a
 * decision: that stays with `POST /api/decide`. The caller is checked after the body arrived.
 */
export function registerDecisionThreadRoutes(
  app: Hono,
  ctx: CallerContext & {
    readonly threads: DecisionThreads;
    readonly getSnapshot: () => DeskSnapshot;
    readonly publish: () => void;
    readonly refreshAfterSend: (paneId: string) => void;
  }
): void {
  const { portKind, threads, getSnapshot, publish } = ctx;

  const refuse = (c: Context, status: 400 | 403 | 404 | 409 | 413 | 500 | 502, error: string) =>
    c.json({ ok: false, error } satisfies DecisionThreadResponse, status);

  const maySee = (decision: DecisionCard, caller: CallerAccess): boolean =>
    caller.isUnlocked() || !isDecisionThreadPrivateForRemote(decision, getSnapshot().spaces);

  /** The open decision, or null when there is none that this caller may see. */
  const openDecision = (id: string, caller: CallerAccess): DecisionCard | null => {
    const decision = getSnapshot().decisions.find((d) => d.id === id && d.status === "open");
    if (!decision) return null;
    return maySee(decision, caller) ? decision : null;
  };

  /** Looks at the caller again, as a message can be on its way for a while. */
  const answer = (c: Context, decision: DecisionCard, caller: CallerAccess, uncertain = false) => {
    const visible = new Set(caller.isPaired() && maySee(decision, caller) ? [decision.id] : []);
    const all = threads.getThreads([decision]).filter((t) => visible.has(t.decisionId));
    const thread = redactDecisionThreadsForRemote(all, visible, caller.isUnlocked())?.[0];
    const res: DecisionThreadResponse = { ok: true, ...(thread ? { thread } : {}), ...(uncertain ? { uncertain } : {}) };
    c.header("Cache-Control", "private, no-store");
    return c.json(res);
  };

  const route = <T, I>(
    action: string,
    schema: Schema.Schema<T, I>,
    check: (body: T) => string | null,
    run: (c: Context, body: T, decision: DecisionCard, caller: CallerAccess) => Promise<Response>
  ) =>
    app.post(`/api/decisions/:id/${action}`, async (c) => {
      const body = await readJsonBounded(c.req.raw, MAX_BODY_BYTES);
      if (!body.ok) return refuse(c, body.status, "A valid JSON body is required.");
      const decoded = Schema.decodeUnknownEither(schema)(body.value);
      if (decoded._tag === "Left") return refuse(c, 400, "The body of this request is not valid.");
      const wrong = check(decoded.right);
      if (wrong) return refuse(c, 400, wrong);
      const caller = readCaller(c, ctx);
      if (!caller.isPaired()) return refuse(c, 403, "Device credential is no longer active.");
      const decision = openDecision(c.req.param("id") ?? "", caller);
      if (!decision) return refuse(c, 404, "This decision is not open any more.");
      try {
        return await run(c, decoded.right, decision, caller);
      } catch (err) {
        console.warn(`[desk-server] decision ${action}: ${String(err)}`);
        return refuse(c, 500, "Desk could not save this.");
      }
    });

  route(
    "steer",
    DecisionSteerRequest,
    ({ text, requestId }) => {
      if (!ID_RE.test(requestId)) return "'requestId' is required.";
      if (!text.trim()) return "Write a message first.";
      if (text.length > DECISION_MAX_STEER_CHARS) return `A message holds at most ${DECISION_MAX_STEER_CHARS} characters.`;
      const bad = refuseControlChars(text);
      return bad ? `Cannot send ${bad}.` : null;
    },
    async (c, { text, requestId }, decision, caller) => {
      const req = { decision, text, requestId, portKind, deviceId: caller.deviceId };
      const res = await threads.steer(req, getSnapshot().spaces);
      if (!res.ok) return refuse(c, res.status, res.error);
      publish();
      if (res.paneId) ctx.refreshAfterSend(res.paneId);
      return answer(c, decision, caller, res.uncertain);
    }
  );

  route(
    "draft",
    DecisionDraftRequest,
    ({ text, clientId }) => {
      if (!ID_RE.test(clientId)) return "'clientId' is required.";
      return text.length > DECISION_MAX_DRAFT_CHARS ? `A draft holds at most ${DECISION_MAX_DRAFT_CHARS} characters.` : null;
    },
    async (c, { text, clientId }, decision, caller) => {
      threads.saveDraft(decision.id, text, clientId, {
        isPrivate: isDecisionThreadPrivateForRemote(decision, getSnapshot().spaces),
        seesPrivateDrafts: caller.isUnlocked(),
      });
      publish();
      return answer(c, decision, caller);
    }
  );
}
