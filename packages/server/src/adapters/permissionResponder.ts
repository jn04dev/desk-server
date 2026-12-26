import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect } from "effect";
import type {
  AgentKind,
  Pane,
  PaneStatus,
  PermissionPrompt,
  PromptOption,
  SendPromptResponse,
  Space,
  TerminalAllowedKey,
} from "@desk-v2/schema";
import { sanitizeForDisplay } from "../privacy.js";
import type { EventStoreApi } from "../store/sqlite.js";
import { clearPendingHookHint, extractVisibleConfirmTag, isActiveHookDialogVisible } from "./hookApprovals.js";
import {
  detectPermissionPromptStyle,
  extractExecErrorDetail,
  hashPermissionPromptFingerprint,
  isDigitFallbackEnterSafe,
  normalizePermissionPromptFingerprint,
  readVisiblePaneScreen,
  resolvePermissionInput,
} from "./permissionKeys.js";
import { parseAgentGetInfo } from "./herdrAgentInfo.js";
import { planSelectsAlwaysOption, resolveOptionSelection } from "./permissionOptions.js";
import {
  awaitPostSendPaneState,
  createConsumedPromptLedger,
  createPaneMutex,
  isPostSendStateUnreadable,
  isSamePromptInstanceUnverifiable,
  isStillSameBlockedPrompt,
  postHasVisiblePrompt,
  type PostSendPaneState,
} from "./permissionVerify.js";
import { MAX_SNAPSHOT_AGE_MS, type HerdrRuntimeState } from "./herdrTerminal.js";

const execFileAsync = promisify(execFile);

const PANE_ID_RE = /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/;

export const STILL_BLOCKED_PERMISSION_ERROR =
  "Keystroke sent, but the prompt is still waiting in Terminal. Open Terminal to confirm.";

export const UNCERTAIN_PERMISSION_VERIFY_ERROR =
  "Keystroke sent, but post-send verification could not read pane state. Inspect Terminal before retrying.";

export const PROMPT_CHANGED_ERROR =
  "Permission prompt changed or is no longer visible. Refresh and review the latest prompt.";

export const PROMPT_IDENTITY_REQUIRED_ERROR =
  "Prompt identity is required to answer a permission prompt. Refresh and try again.";

export const PROMPT_ALREADY_ANSWERED_ERROR =
  "This permission prompt was already answered.";

const NAVIGATION_ONLY_KEYS = new Set<TerminalAllowedKey>([
  "up",
  "down",
  "left",
  "right",
]);

const APPROVING_EXPLICIT_KEYS = new Set<TerminalAllowedKey>([
  "enter",
  "y",
  "n",
  "space",
  "tab",
  "shift+tab",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
]);

export type PermissionAuthCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status?: number; readonly error: string };

export interface RespondPermissionInput {
  readonly responseText?: string;
  readonly optionKey?: string;
  readonly parsedOptions?: ReadonlyArray<PromptOption>;
  readonly keys?: ReadonlyArray<TerminalAllowedKey>;
  readonly expectedPromptFingerprint?: string;
  readonly assertAuthorized?: () => PermissionAuthCheckResult;
  readonly requestId: string;
  readonly dedupeScope?: string;
  readonly agent?: AgentKind;
  readonly remotePort?: boolean;
  readonly deviceId?: string | null;
  readonly portKind?: "local" | "remote";
  readonly spaceKey?: string | null;
  readonly isPrivate?: boolean;
  readonly requireBiometricForAlways?: boolean;
  readonly biometricVerified?: boolean;
  /** Refuse unless this exact guard prompt is on screen and the answer is nothing but one Esc. */
  readonly cancelOnlyConfirmTag?: string;
}

export function makePermissionResponder(ctx: {
  readonly herdrBin: string;
  readonly store: EventStoreApi;
  readonly stateDir?: string;
  readonly permissionPostSendWaitMs: number;
  readonly state: HerdrRuntimeState;
  readonly isRetiredPane: (pane: Pick<Pane, "role" | "title">) => boolean;
  readonly verifyLiveAgentPane: (
    paneId: string
  ) => Promise<{ ok: boolean; agent: AgentKind; status: PaneStatus; stateSeq: string | null }>;
  readonly fixture?: {
    spaces: ReadonlyArray<Space>;
    permissions: ReadonlyArray<PermissionPrompt>;
    terminals?: Record<string, string>;
  };
}) {
  const {
    herdrBin,
    store,
    stateDir,
    permissionPostSendWaitMs,
    state,
    isRetiredPane,
    verifyLiveAgentPane,
    fixture,
  } = ctx;

  const withPaneLock = createPaneMutex();
  const consumedLedger = createConsumedPromptLedger();
  const isPromptConsumed = consumedLedger.isConsumed;
  const markPromptConsumed = consumedLedger.markConsumed;

  return {
    respondPermission(paneId: string, input: RespondPermissionInput): Effect.Effect<SendPromptResponse> {
      return Effect.promise(async (): Promise<SendPromptResponse> => {
        if (!PANE_ID_RE.test(paneId)) {
          return { delivered: false, paneId, refused: true, error: "invalid pane id" };
        }
        const cleanReqId = typeof input.requestId === "string" ? input.requestId.trim() : "";
        if (!cleanReqId) {
          return { delivered: false, paneId, refused: true, error: "requestId is required" };
        }

        // Astra HIGH #3: Refuse mixed input modes (explicit keys combined with optionKey/responseText)
        const hasExplicitKeys = Array.isArray(input.keys) && input.keys.length > 0;
        const hasOptionKey = input.optionKey !== undefined && String(input.optionKey).trim().length > 0;
        const hasResponseText = typeof input.responseText === "string" && input.responseText.trim().length > 0;
        if (hasExplicitKeys && (hasOptionKey || hasResponseText)) {
          return {
            delivered: false,
            paneId,
            refused: true,
            error: "Mixed permission input modes (keys combined with optionKey or responseText) are not allowed.",
          };
        }

        const isPureNavigationOnly =
          hasExplicitKeys &&
          !hasOptionKey &&
          !hasResponseText &&
          input.keys!.every((k) => NAVIGATION_ONLY_KEYS.has(k));

        const expectedHash =
          typeof input.expectedPromptFingerprint === "string"
            ? input.expectedPromptFingerprint.trim().toLowerCase()
            : "";
        const requiresPromptIdentity =
          !hasExplicitKeys || input.keys!.some((k) => APPROVING_EXPLICIT_KEYS.has(k));
        const shouldVerifyClearedPre = !isPureNavigationOnly;

        const dedupeKey = `${input.dedupeScope ?? paneId}:${paneId}:${cleanReqId}`;

        const checkAuth = (): SendPromptResponse | null => {
          if (!input.assertAuthorized) return null;
          const res = input.assertAuthorized();
          if (res.ok) return null;
          return {
            delivered: false,
            paneId,
            refused: true,
            reason: "unauthorized",
            error: res.error,
          };
        };

        return withPaneLock(paneId, async (): Promise<SendPromptResponse> => {
          // Astra HIGH #5: Re-verify authorization immediately on entering mutex
          const entryAuthErr = checkAuth();
          if (entryAuthErr) return entryAuthErr;

          const cached = store.getDedupe<SendPromptResponse>("perm_respond", dedupeKey);
          if (cached) return cached;

          // F-B1: Never approve/choose/reply without a prompt identity hash
          if (requiresPromptIdentity && !expectedHash) {
            return {
              delivered: false,
              paneId,
              refused: true,
              reason: "prompt_changed",
              error: PROMPT_IDENTITY_REQUIRED_ERROR,
            };
          }

          // F-B2: Consume-once guard across devices and rapid double-taps (skip for pure navigation keys)
          if (shouldVerifyClearedPre && expectedHash && isPromptConsumed(paneId, expectedHash)) {
            return {
              delivered: false,
              paneId,
              refused: true,
              reason: "prompt_already_answered",
              error: PROMPT_ALREADY_ANSWERED_ERROR,
            };
          }

          const resolvePlan = (visibleText: string, resolvedAgent?: AgentKind) =>
            hasOptionKey
              ? resolveOptionSelection({
                  optionKey: input.optionKey!,
                  visibleText,
                  agent: resolvedAgent,
                  parsedOptions: input.parsedOptions,
                })
              : resolvePermissionInput({
                  responseText: input.responseText,
                  keys: input.keys,
                  visibleText,
                  agent: resolvedAgent,
                  remotePort: input.remotePort,
                });

          if (fixture) {
            const matchedPane = fixture.spaces
              .flatMap((s) => s.panes)
              .find((p) => p.paneId === paneId && !isRetiredPane(p));
            if (!matchedPane) {
              return { delivered: false, paneId, refused: true, error: `pane ${paneId} is not live` };
            }
            if (
              matchedPane.agent === "shell" ||
              matchedPane.agent === "unknown" ||
              matchedPane.status === "stopped"
            ) {
              return {
                delivered: false,
                paneId,
                refused: true,
                error: `pane ${paneId} is not a live agent process`,
              };
            }
            const visibleText = fixture.terminals?.[paneId] ?? "";
            const resolvedAgent = input.agent ?? matchedPane.agent;
            const beforeFingerprint = normalizePermissionPromptFingerprint(visibleText);
            const beforeHash = hashPermissionPromptFingerprint(beforeFingerprint);
            if (requiresPromptIdentity || expectedHash) {
              const detected = detectPermissionPromptStyle(visibleText, resolvedAgent);
              if (!detected.hasVisiblePrompt || !beforeHash || beforeHash !== expectedHash) {
                return {
                  delivered: false,
                  paneId,
                  refused: true,
                  reason: "prompt_changed",
                  error: PROMPT_CHANGED_ERROR,
                };
              }
            }
            const plan = resolvePlan(visibleText, resolvedAgent);
            if (!plan.ok) {
              return {
                delivered: false,
                paneId,
                refused: true,
                ...("reason" in plan && plan.reason ? { reason: plan.reason } : {}),
                error: plan.error,
              };
            }
            if (
              input.requireBiometricForAlways &&
              !input.biometricVerified &&
              planSelectsAlwaysOption(plan, visibleText, resolvedAgent)
            ) {
              return {
                delivered: false,
                paneId,
                refused: true,
                reason: "biometric_required",
                error: "Fresh biometric step-up signature is required for standing Always Allow approvals.",
              };
            }
            const preSendAuthErr = checkAuth();
            if (preSendAuthErr) return preSendAuthErr;
            const shouldVerifyCleared = plan.mode !== "explicit_keys" || !isPureNavigationOnly;
            if (shouldVerifyCleared) {
              state.blockedPermissionPaneIds.delete(paneId);
              state.visiblePromptCache.delete(paneId);
              if (beforeHash) markPromptConsumed(paneId, beforeHash);
            }
            const res: SendPromptResponse = {
              delivered: true,
              paneId,
              sentKeys: [...plan.keys],
              mode: plan.mode,
            };
            store.setDedupe("perm_respond", dedupeKey, res);
            store.logEvent(
              "perm_respond",
              input.spaceKey ?? null,
              `Permission reply to ${paneId} (${plan.mode})`,
              {
                paneId,
                mode: plan.mode,
                sentKeys: plan.keys,
              },
              {
                deviceId: input.deviceId ?? null,
                portKind: input.portKind ?? (input.remotePort ? "remote" : "local"),
                isPrivate: input.isPrivate ?? true,
              }
            );
            return res;
          }

          if (Date.now() - state.lastLiveSnapshotAt > MAX_SNAPSHOT_AGE_MS || !state.livePaneIds.has(paneId)) {
            return {
              delivered: false,
              paneId,
              refused: true,
              error: `pane ${paneId} is not an active agent pane in the latest snapshot`,
            };
          }

          const liveCheck = await verifyLiveAgentPane(paneId);
          if (!liveCheck.ok) {
            return {
              delivered: false,
              paneId,
              refused: true,
              error: `pane ${paneId} is no longer running a live agent process`,
            };
          }

          const readVisibleScreen = () => readVisiblePaneScreen(herdrBin, paneId, 3000);

          let visibleText = "";
          const readRes = await readVisibleScreen();
          if (!hasExplicitKeys || expectedHash) {
            if (!readRes.ok || !readRes.text.trim()) {
              return {
                delivered: false,
                paneId,
                refused: true,
                error: "Could not read the live permission prompt screen. Open Terminal or retry.",
              };
            }
            visibleText = readRes.text;
          } else if (readRes.ok && readRes.text.trim()) {
            visibleText = readRes.text;
          }

          const resolvedAgent = liveCheck.agent !== "unknown" ? liveCheck.agent : input.agent;
          // Astra R2 HIGH #2 + R4 HIGH #1: Obtain live state_change_seq strictly from live Herdr
          // AND re-verify live state_change_seq AFTER readVisibleScreen completes so a prompt bump
          // during screen read is caught fail-closed with 409 and zero keys sent.
          let liveStateSeq = liveCheck.stateSeq;
          if (requiresPromptIdentity || expectedHash) {
            const postReadCheck = await verifyLiveAgentPane(paneId);
            if (!postReadCheck.ok) {
              state.visiblePromptCache.delete(paneId);
              return {
                delivered: false,
                paneId,
                refused: true,
                error: `pane ${paneId} is no longer running a live agent process`,
              };
            }
            let postReadSeq = postReadCheck.stateSeq;
            if (postReadSeq === null) {
              postReadSeq = await execFileAsync(herdrBin, ["agent", "get", paneId], { timeout: 3000 })
                .then((r) => parseAgentGetInfo(r.stdout).stateSeq)
                .catch(() => null);
            }
            if (liveStateSeq !== null && postReadSeq !== liveStateSeq) {
              state.visiblePromptCache.delete(paneId);
              return {
                delivered: false,
                paneId,
                refused: true,
                reason: "prompt_changed",
                error: PROMPT_CHANGED_ERROR,
              };
            }
            liveStateSeq = postReadSeq;
          } else if (liveStateSeq === null) {
            liveStateSeq = await execFileAsync(herdrBin, ["agent", "get", paneId], { timeout: 3000 })
              .then((r) => parseAgentGetInfo(r.stdout).stateSeq)
              .catch(() => null);
          }
          const snapshotHadStateSeq = Boolean((state.paneStateSeqs.get(paneId) ?? "").trim());
          if ((requiresPromptIdentity || expectedHash) && liveStateSeq === null && snapshotHadStateSeq) {
            state.visiblePromptCache.delete(paneId);
            return {
              delivered: false,
              paneId,
              refused: true,
              reason: "prompt_changed",
              error: PROMPT_CHANGED_ERROR,
            };
          }
          const effectiveStateSeq = liveStateSeq ?? "";
          const beforeFingerprint = normalizePermissionPromptFingerprint(visibleText);
          const beforeHash = hashPermissionPromptFingerprint(beforeFingerprint, effectiveStateSeq);

          // F-B1: Fail closed with 409 if no prompt is visible or the screen/seq changed since view
          if (requiresPromptIdentity || expectedHash) {
            const detected = detectPermissionPromptStyle(visibleText, resolvedAgent);
            if (!detected.hasVisiblePrompt || !beforeHash || beforeHash !== expectedHash) {
              state.visiblePromptCache.delete(paneId);
              return {
                delivered: false,
                paneId,
                refused: true,
                reason: "prompt_changed",
                error: PROMPT_CHANGED_ERROR,
              };
            }
          }

          if (shouldVerifyClearedPre && beforeHash && isPromptConsumed(paneId, beforeHash)) {
            return {
              delivered: false,
              paneId,
              refused: true,
              reason: "prompt_already_answered",
              error: PROMPT_ALREADY_ANSWERED_ERROR,
            };
          }

          const plan = resolvePlan(visibleText, resolvedAgent);
          if (!plan.ok) {
            return {
              delivered: false,
              paneId,
              refused: true,
              ...("reason" in plan && plan.reason ? { reason: plan.reason } : {}),
              error: plan.error,
            };
          }
          if (
            input.cancelOnlyConfirmTag !== undefined &&
            (extractVisibleConfirmTag(visibleText) !== input.cancelOnlyConfirmTag ||
              Boolean(plan.text) ||
              plan.keys.length !== 1 ||
              plan.keys[0] !== "esc")
          ) {
            return { delivered: false, paneId, refused: true, reason: "prompt_changed", error: PROMPT_CHANGED_ERROR };
          }
          if (
            input.requireBiometricForAlways &&
            !input.biometricVerified &&
            planSelectsAlwaysOption(plan, visibleText, resolvedAgent)
          ) {
            return {
              delivered: false,
              paneId,
              refused: true,
              reason: "biometric_required",
              error: "Fresh biometric step-up signature is required for standing Always Allow approvals.",
            };
          }

          // Astra HIGH #5: Re-verify remote unlock / device active right before sending keystrokes
          const preSendAuthErr = checkAuth();
          if (preSendAuthErr) return preSendAuthErr;

          const readPostSendState = () =>
            awaitPostSendPaneState(herdrBin, paneId, effectiveStateSeq, permissionPostSendWaitMs, resolvedAgent);
          const checkSamePromptUnverifiable = (post: PostSendPaneState) =>
            isSamePromptInstanceUnverifiable(post, beforeFingerprint, effectiveStateSeq, resolvedAgent);
          const checkStillSameBlocked = (post: PostSendPaneState) =>
            isStillSameBlockedPrompt(post, beforeFingerprint, effectiveStateSeq, resolvedAgent);

          // Astra R2 HIGH #1: Keep paneId blocked if post-send status is blocked/waiting OR ANY visible
          // permission prompt is detected on screen (even if post.status lags as "working").
          const answeredConfirmTag = extractVisibleConfirmTag(visibleText);
          const answeredIsHookDialog = isActiveHookDialogVisible(visibleText);
          const updateBlockedFlagFromPost = (post: PostSendPaneState): void => {
            const postHasPrompt = postHasVisiblePrompt(post, resolvedAgent);
            if (post.status === "blocked" || post.status === "waiting" || postHasPrompt) {
              state.blockedPermissionPaneIds.add(paneId);
              if (answeredConfirmTag && extractVisibleConfirmTag(post.visibleText) !== answeredConfirmTag) {
                clearPendingHookHint(stateDir, paneId, answeredConfirmTag);
              }
            } else {
              state.blockedPermissionPaneIds.delete(paneId);
              if (answeredConfirmTag) {
                clearPendingHookHint(stateDir, paneId, answeredConfirmTag);
              }
            }
            state.visiblePromptCache.delete(paneId);
          };

          const shouldVerifyCleared = plan.mode !== "explicit_keys" || !isPureNavigationOnly;

          let confirmingSendAttempted = false;
          let textDelivered = false;
          let keysDelivered = false;
          let res: SendPromptResponse;
          try {
            // Note (F-B3 residual): A millisecond window remains between `readVisibleScreen` above
            // and `herdr pane send-keys` below if the user answers directly in the Mac terminal during
            // that gap. Closing this residual completely requires an atomic compare-and-send primitive
            // in Herdr (out of scope for this PR).
            if (plan.text) {
              if (shouldVerifyCleared) confirmingSendAttempted = true;
              await execFileAsync(herdrBin, ["pane", "send-text", paneId, plan.text], { timeout: 6000 });
              textDelivered = true;
            }
            const sentKeys: TerminalAllowedKey[] = [...plan.keys];
            // Astra R2 HIGH #4: Re-verify authorization immediately before `send-keys` (especially
            // after `await send-text`) so revoking remote unlock mid-reply never submits Enter.
            const preKeysAuthErr = plan.keys.length > 0 ? checkAuth() : null;
            if (preKeysAuthErr) {
              state.blockedPermissionPaneIds.add(paneId);
              state.visiblePromptCache.delete(paneId);
              res = {
                ...preKeysAuthErr,
                error: textDelivered
                  ? `${preKeysAuthErr.error} (Text was entered before revocation; submit key was not sent.)`
                  : preKeysAuthErr.error,
              };
            } else {
              if (plan.keys.length > 0) {
                if (shouldVerifyCleared) confirmingSendAttempted = true;
                await execFileAsync(herdrBin, ["pane", "send-keys", paneId, ...plan.keys], { timeout: 6000 });
                keysDelivered = true;
              }
              if (!shouldVerifyCleared) {
                // Navigation-only explicit_keys (e.g. ["down"]) move focus without dismissing the prompt;
                // leave blockedPermissionPaneIds and prompt consumption intact.
                res = {
                  delivered: true,
                  paneId,
                  sentKeys,
                  mode: plan.mode,
                };
              } else {
                let post = await readPostSendState();
                if (isPostSendStateUnreadable(post) || checkSamePromptUnverifiable(post)) {
                  state.blockedPermissionPaneIds.add(paneId);
                  state.visiblePromptCache.delete(paneId);
                  res = {
                    delivered: false,
                    paneId,
                    uncertain: true,
                    sentKeys,
                    mode: plan.mode,
                    error: UNCERTAIN_PERMISSION_VERIFY_ERROR,
                  };
                } else if (checkStillSameBlocked(post)) {
                  const canFallbackEnter =
                    !plan.keys.includes("enter") &&
                    plan.mode !== "explicit_keys" &&
                    plan.keys.length === 1 &&
                    (post.status === "blocked" || post.status === "waiting") &&
                    !answeredConfirmTag &&
                    !answeredIsHookDialog &&
                    isDigitFallbackEnterSafe(plan.keys[0]!, post.visibleText, resolvedAgent);
                  let fallbackAuthErr: SendPromptResponse | null = null;
                  let fallbackSeqUncertain = false;
                  if (canFallbackEnter) {
                    // Astra R5 HIGH #1: Re-verify live state_change_seq AFTER readPostSendState's screen
                    // read right before firing fallback Enter so a seq bump during the screen read cannot
                    // approve a newly arrived identical prompt.
                    const postVerifySeq = await execFileAsync(herdrBin, ["agent", "get", paneId], { timeout: 3000 })
                      .then((r) => parseAgentGetInfo(r.stdout).stateSeq)
                      .catch(() => null);
                    if (postVerifySeq === null || postVerifySeq !== effectiveStateSeq) {
                      fallbackSeqUncertain = true;
                    } else {
                      // Astra HIGH #5: Re-verify authorization again right before sending fallback enter
                      fallbackAuthErr = checkAuth();
                      if (!fallbackAuthErr) {
                        await execFileAsync(herdrBin, ["pane", "send-keys", paneId, "enter"], { timeout: 6000 });
                        sentKeys.push("enter");
                        post = await readPostSendState();
                      }
                    }
                  }
                  if (fallbackAuthErr) {
                    state.blockedPermissionPaneIds.add(paneId);
                    state.visiblePromptCache.delete(paneId);
                    res = fallbackAuthErr;
                  } else if (fallbackSeqUncertain || isPostSendStateUnreadable(post) || checkSamePromptUnverifiable(post)) {
                    state.blockedPermissionPaneIds.add(paneId);
                    state.visiblePromptCache.delete(paneId);
                    res = {
                      delivered: false,
                      paneId,
                      uncertain: true,
                      sentKeys,
                      mode: plan.mode,
                      error: UNCERTAIN_PERMISSION_VERIFY_ERROR,
                    };
                  } else if (checkStillSameBlocked(post)) {
                    state.blockedPermissionPaneIds.add(paneId);
                    state.visiblePromptCache.delete(paneId);
                    res = {
                      delivered: false,
                      paneId,
                      stillBlocked: true,
                      sentKeys,
                      mode: plan.mode,
                      error: STILL_BLOCKED_PERMISSION_ERROR,
                    };
                  } else {
                    updateBlockedFlagFromPost(post);
                    res = {
                      delivered: true,
                      paneId,
                      sentKeys,
                      mode: plan.mode,
                    };
                  }
                } else {
                  updateBlockedFlagFromPost(post);
                  res = {
                    delivered: true,
                    paneId,
                    sentKeys,
                    mode: plan.mode,
                  };
                }
              }
            }
          } catch (err) {
            const { detail, timedOut } = extractExecErrorDetail(err);
            if (shouldVerifyCleared) {
              state.blockedPermissionPaneIds.add(paneId);
            }
            state.visiblePromptCache.delete(paneId);
            res = {
              delivered: false,
              paneId,
              uncertain: timedOut || confirmingSendAttempted || textDelivered || keysDelivered,
              error: sanitizeForDisplay(
                textDelivered
                  ? `permission text delivered but key send failed: ${detail}`
                  : `herdr pane permission input failed: ${detail}`
              ),
            };
          }

          // Astra HIGH #2 + R2 HIGH #5: Once a confirming send has been attempted (including on timeout,
          // error, stillBlocked, uncertain, or delivered), mark this prompt instance consumed BEFORE
          // releasing the mutex so queued double-taps cannot fire confirming keys a second time.
          if (shouldVerifyCleared && beforeHash && (confirmingSendAttempted || textDelivered || keysDelivered)) {
            markPromptConsumed(paneId, beforeHash);
          }
          if (res.delivered || res.uncertain || res.stillBlocked) {
            store.setDedupe("perm_respond", dedupeKey, res);
          }
          store.logEvent(
            "perm_respond",
            input.spaceKey ?? null,
            `Permission reply to ${paneId} (${plan.mode}): ${
              res.delivered ? "delivered" : res.stillBlocked ? "still_blocked" : "failed"
            }`,
            {
              paneId,
              mode: plan.mode,
              sentKeys: res.sentKeys ?? plan.keys,
              delivered: res.delivered,
              ...(res.stillBlocked ? { stillBlocked: true } : {}),
              ...(res.error ? { error: res.error } : {}),
            },
            {
              deviceId: input.deviceId ?? null,
              portKind: input.portKind ?? (input.remotePort ? "remote" : "local"),
              isPrivate: input.isPrivate ?? true,
            }
          );
          return res;
        });
      });
    },
  };
}
