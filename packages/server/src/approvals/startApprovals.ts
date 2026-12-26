import { Effect } from "effect";
import type { DeferredApproval } from "@desk-v2/schema";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import type { DeskConfig } from "../config.js";
import type { EventStoreApi } from "../store/sqlite.js";
import { createApprovalService, type ApprovalActor, type ApprovalService } from "./approvalService.js";
import { DEFAULT_APPROVALS_CONFIG } from "./approvalsConfig.js";
import { createApprovalStore } from "./approvalStore.js";
import { createAutoDeferral, type AutoDeferral, type CancelPrompt } from "./autoDeferral.js";
import { createCommandRunner } from "./commandRunner.js";
import { createGuardScript } from "./guardScript.js";
import { createPaneNotices } from "./paneNotices.js";

/** Builds the approvals queue from the server's config. Both listeners share the one it returns. */
export function startApprovals(opts: {
  readonly cfg: DeskConfig;
  readonly herdr: HerdrAdapterApi;
  readonly events: EventStoreApi;
  /** Demo mode: keep everything in memory and never cancel a prompt. */
  readonly demo: boolean;
  readonly onChanged: () => void;
}): { readonly approvals: ApprovalService; readonly autoDeferral: AutoDeferral | undefined; readonly close: () => Promise<void> } {
  const { cfg, herdr, events, demo, onChanged } = opts;
  const settings = cfg.approvals ?? DEFAULT_APPROVALS_CONFIG;
  if (!demo && !settings.guardScript) {
    console.warn(
      "[desk-server] approvals.guardScript is not set in config.json; queued commands are checked with the built-in hard-deny rules only."
    );
  }
  const clock = Date.now;
  const store = createApprovalStore({ stateDir: demo ? undefined : cfg.stateDir, clock });
  const notices = createPaneNotices({
    clock,
    send: async ({ paneId, text, spaceKey, local }, requestId) => {
      const res = await Effect.runPromise(
        herdr.sendPrompt(paneId, text, requestId, { portKind: "local", automatic: true, spaceKey, isPrivate: local })
      );
      // After an unclear send, saying it twice is worse than maybe not at all.
      return res.delivered || res.uncertain === true;
    },
  });
  const audit = (
    summary: string,
    item: Pick<DeferredApproval, "id" | "spaceKey" | "title" | "local">,
    actor: ApprovalActor = { portKind: "local", deviceId: null }
  ) =>
    events.logEvent(
      "deferred_approval",
      item.spaceKey || null,
      `Approvals: ${summary}`,
      { id: item.id, title: item.title },
      { ...actor, isPrivate: item.local }
    );
  const approvals = createApprovalService({
    store,
    notices,
    runner: createCommandRunner({ timeoutMs: settings.commandTimeoutMs }),
    guard: createGuardScript(demo ? null : settings.guardScript),
    privacy: cfg.privacy ?? { shareableRoots: [], privatePathPatterns: [] },
    productionOwners: settings.productionOwners,
    scratchDir: cfg.scratchDir,
    protectedRoots: cfg.paths?.vaultDir ? [cfg.paths.vaultDir] : [],
    clock,
    onChanged,
    audit,
  });
  const cancelPrompt: CancelPrompt = ({ hint, fingerprint, agent, spaceKey, local }, requestId) =>
    Effect.runPromise(
      herdr.respondPermission(hint.paneId, {
        responseText: "deny",
        cancelOnlyConfirmTag: hint.confirmTag,
        expectedPromptFingerprint: fingerprint,
        requestId,
        agent,
        portKind: "local",
        spaceKey,
        isPrivate: local || hint.isPrivate,
      })
    );
  const autoDeferral = demo
    ? undefined
    : createAutoDeferral({
        timeoutMs: settings.timeoutMs,
        approvals,
        store,
        notices,
        cancelPrompt,
        clock,
        onChanged,
        audit: (summary, prompt) =>
          audit(summary, { id: "", title: "", spaceKey: prompt.spaceKey, local: prompt.local || prompt.hint.isPrivate }),
      });
  return {
    approvals,
    autoDeferral,
    async close() {
      await autoDeferral?.close();
      await approvals.close();
    },
  };
}
