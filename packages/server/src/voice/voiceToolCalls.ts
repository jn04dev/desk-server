import crypto from "node:crypto";
import { Effect } from "effect";
import type { DeskSnapshot, VoiceServerEvent } from "@desk-v2/schema";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import type { PortKind } from "../security/guard.js";
import type { EngineEvent } from "./engines.js";
import { openDecisionsForVoiceModel, resolveSpaceTarget, type VoiceConfirmationBook } from "./voiceDiagnostics.js";
import type { VoiceWorkTools } from "./voiceWorkTools.js";

export interface VoiceToolCallContext {
  readonly ticket: { readonly portKind: PortKind; readonly origin: string; readonly sessionId: string };
  /** The calling engine sends what it is told to a cloud model. */
  readonly isCloud: boolean;
  readonly targetSpaceKey: string | null;
  readonly targetPaneId: string | null;
  readonly getSnapshot: () => DeskSnapshot;
  readonly herdr: HerdrAdapterApi;
  readonly confirmBook: VoiceConfirmationBook;
  readonly listTargets: (excludeLocal?: boolean) => ReadonlyArray<{ spaceKey: string; label: string; paneId: string; isAthena: boolean }>;
  readonly emit: (ev: VoiceServerEvent) => void;
  readonly work: VoiceWorkTools;
}

/** Runs a tool the voice model asked for and returns the result to hand back to it. */
export async function runVoiceToolCall(
  ev: Extract<EngineEvent, { type: "tool_call" }>,
  ctx: VoiceToolCallContext
): Promise<Record<string, unknown>> {
  const { ticket, isCloud, targetSpaceKey, targetPaneId, emit } = ctx;
  const excludeLocal = ticket.portKind === "remote" || isCloud;
  if (ev.name === "send_chat") {
    const text = typeof ev.args.text === "string" ? ev.args.text : "";
    if (isCloud) {
      const staged = ctx.confirmBook.proposeSend(
        text,
        targetSpaceKey,
        targetPaneId,
        ticket.origin,
        ticket.sessionId,
        true
      );
      if (!staged.ok) {
        emit({ type: "action_result", action: "send_chat", delivered: false, error: staged.error });
        return staged;
      }
      emit({ type: "confirm_send", confirm: staged.confirm });
      return {
        ok: true,
        requiresConfirmation: true,
        confirmId: staged.confirm.confirmId,
        space: staged.confirm.space,
      };
    }
    const target = resolveSpaceTarget(ctx.getSnapshot().spaces, targetSpaceKey, targetPaneId);
    if (!target) return { delivered: false, error: "no live Space target" };
    const reqId = `vstt-${crypto.randomBytes(6).toString("hex")}`;
    const sent = await Effect.runPromise(ctx.herdr.sendPrompt(target.paneId, text, reqId));
    emit({
      type: "action_result",
      action: "send_chat",
      delivered: sent.delivered,
      label: target.label,
      error: sent.error,
    });
    return { ...sent, label: target.label };
  }
  if (ev.name === "propose_decision") {
    const staged = ctx.confirmBook.proposeDecision(
      String(ev.args.decision_id ?? ev.args.decisionId ?? ""),
      typeof ev.args.answer === "string" ? ev.args.answer : undefined,
      ev.args.yes === true,
      ticket.origin,
      ticket.sessionId,
      excludeLocal
    );
    if (!staged.ok) {
      emit({ type: "action_result", action: "propose_decision", error: staged.error });
      return staged;
    }
    emit({ type: "confirm_decision", confirm: staged.confirm });
    return { ok: true, requiresConfirmation: true, confirmId: staged.confirm.confirmId };
  }
  if (ev.name === "dispatch_work") return ctx.work.dispatchWork(ev.args, ev.callId, targetSpaceKey);
  if (ev.name === "check_space_status") return ctx.work.checkSpaceStatus(ev.args, targetSpaceKey);
  if (ev.name === "list_spaces") return { ok: true, spaces: ctx.listTargets(excludeLocal) };
  if (ev.name === "read_queue") {
    return { ok: true, decisions: openDecisionsForVoiceModel(ctx.getSnapshot(), excludeLocal) };
  }
  return { ok: false, error: "unknown tool" };
}
