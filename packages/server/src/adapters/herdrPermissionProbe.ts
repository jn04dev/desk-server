import type { Pane, PermissionPrompt, PromptOption } from "@desk-v2/schema";
import type { VisibleHookPrompt } from "../approvals/autoDeferral.js";
import type { SessionBackend } from "../backend/sessionBackend.js";
import { sanitizeForDisplay, stripAnsi, type PrivacyPathPolicy } from "../privacy.js";
import { AGY_APPROVAL_QUESTION_LINE_RE, titleSignalsNeedsAttention } from "./agyApprovalDialogs.js";
import type { HerdrRuntimeState } from "./herdrTerminal.js";
import {
  clearPendingHookHintFile,
  containsSealedPathText,
  extractActiveDialogFallbackText,
  extractVisibleConfirmTag,
  formatBashApprovalPromptText,
  HOOK_HINT_ACTIVE_PROTECT_MS,
  HOOK_HINT_STALE_CLEAR_GRACE_MS,
  isActiveHookDialogVisible,
  isHookHintPrivate,
  matchHookHintToVisibleScreen,
  readPendingHookHints,
  redactShellCommandSecrets,
  type PendingHookApprovalHint,
} from "./hookApprovals.js";
import {
  classifyVisibleDialog,
  detectPermissionPromptStyle,
  extractVisiblePermissionSnippet,
  hashPermissionPromptFingerprint,
  makePermissionPromptId,
  normalizePermissionPromptFingerprint,
  readVisiblePaneScreen,
  stripBoxBorder,
} from "./permissionKeys.js";
import { extractStructuredPromptOptions } from "./permissionOptions.js";

type DialogKind = "approval" | "input" | null;

/**
 * Fail-closed privacy for agy approval dialogs (JND-122): the diff or tool context above an
 * agy approval question (for example a file edit of `~/.ssh/config`) never reaches the snippet,
 * but if anything on the visible screen names a sealed path the card stays local so remote
 * views redact it. The whole screen is scanned: a long diff can push its file header far up.
 */
function agyDialogContextHasSealedPath(visibleText: string): boolean {
  const lines = stripAnsi(visibleText).split(/\r?\n/);
  const hasAgyQuestion = lines.some((l) => AGY_APPROVAL_QUESTION_LINE_RE.test(stripBoxBorder(l).trim()));
  return hasAgyQuestion && containsSealedPathText(lines.join("\n"));
}

export interface HerdrPermissionProberApi {
  readonly readPendingHints: (
    nowMs: number
  ) => Map<string, ReadonlyArray<PendingHookApprovalHint>>;
  readonly inspectWorkspacePanes: (input: {
    readonly activePanes: ReadonlyArray<Pane>;
    readonly spaceKey: string;
    readonly spaceLabel: string;
    readonly isSpaceLocal: boolean;
    readonly paneStateSeqs: ReadonlyMap<string, string>;
    readonly pendingHookHints: ReadonlyMap<string, ReadonlyArray<PendingHookApprovalHint>>;
    readonly nowMs: number;
  }) => Promise<{
    readonly effectiveActivePanes: ReadonlyArray<Pane>;
    readonly permissions: ReadonlyArray<PermissionPrompt>;
    /** Guard prompts on screen that carry a confirm tag Desk could match. */
    readonly hookPrompts: ReadonlyArray<VisibleHookPrompt>;
    readonly blockedCount: number;
    readonly activePermissionPaneIds: ReadonlyArray<string>;
    /** Panes whose visible screen was probed this pass (their prompt cache is kept). */
    readonly probedPaneIds: ReadonlyArray<string>;
    readonly seenHookHintPaneIds: ReadonlyArray<string>;
    readonly needsQuickHookRetry: boolean;
  }>;
  readonly reconcileMissingPaneHints: (input: {
    readonly pendingHookHints: ReadonlyMap<string, ReadonlyArray<PendingHookApprovalHint>>;
    readonly seenHookHintPaneIds: ReadonlySet<string>;
    readonly nowMs: number;
  }) => boolean;
}

/**
 * Owns live visible permission probing, prompt caching, strict hook-hint binding,
 * fail-closed privacy preservation, and continuous-unseen / missing-pane hint eviction.
 */
export function createHerdrPermissionProber(opts: {
  readonly backend: SessionBackend;
  readonly stateDir?: string;
  readonly homeDir?: string;
  readonly privacyPolicy: PrivacyPathPolicy;
  readonly runtimeState: HerdrRuntimeState;
  readonly clock?: () => number;
}): HerdrPermissionProberApi {
  const { backend, stateDir, homeDir, privacyPolicy, runtimeState, clock } = opts;
  const unseenHintSince = new Map<string, number>();
  const missingPaneHintSince = new Map<string, number>();
  const lastMatchedAt = new Map<string, number>();

  const recordBoundedTimestamp = (map: Map<string, number>, key: string, nowMs: number): void => {
    map.delete(key);
    if (map.size >= 128) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, nowMs);
  };

  const trackBoundedStart = (map: Map<string, number>, key: string, nowMs: number): number => {
    const existing = map.get(key);
    if (existing !== undefined) return existing;
    if (map.size >= 128) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, nowMs);
    return nowMs;
  };

  const readVisiblePromptForPermission = async (
    pane: Pane,
    stateSeq: string,
    fallback: string,
    paneHookHints: ReadonlyArray<PendingHookApprovalHint> = []
  ): Promise<{
    readonly snippet: string;
    readonly promptFingerprint: string;
    readonly options: ReadonlyArray<PromptOption>;
    readonly allowOther: boolean;
    readonly hasVisiblePrompt: boolean;
    readonly dialogKind: DialogKind;
    readonly screenOk: boolean;
    readonly matchedHint: PendingHookApprovalHint | null;
    readonly hintIsPrivate: boolean;
  }> => {
    const hasHints = paneHookHints.length > 0;
    const anyHintPrivate =
      hasHints && paneHookHints.some((h) => isHookHintPrivate(h, privacyPolicy, homeDir));
    const cacheKey = `${pane.status}:${stateSeq}:${pane.updatedAt}`;
    const cached = runtimeState.visiblePromptCache.get(pane.paneId);
    const now = clock ? clock() : Date.now();
    if (!hasHints && cached && cached.cacheKey === cacheKey && now - cached.fetchedAt < 4000) {
      return {
        snippet: cached.snippet,
        promptFingerprint: cached.promptFingerprint,
        options: cached.options,
        allowOther: cached.allowOther,
        hasVisiblePrompt: cached.hasVisiblePrompt,
        dialogKind: cached.dialogKind,
        screenOk: true,
        matchedHint: null,
        hintIsPrivate: cached.hintIsPrivate,
      };
    }

    const screenRes = await readVisiblePaneScreen(backend, pane.paneId, 2500);
    if (!screenRes.ok) {
      return !hasHints && cached && cached.cacheKey === cacheKey
        ? {
            snippet: cached.snippet,
            promptFingerprint: cached.promptFingerprint,
            options: cached.options,
            allowOther: cached.allowOther,
            hasVisiblePrompt: cached.hasVisiblePrompt,
            dialogKind: cached.dialogKind,
            screenOk: false,
            matchedHint: null,
            hintIsPrivate: cached.hintIsPrivate,
          }
        : {
            snippet: fallback,
            promptFingerprint: "",
            options: [],
            allowOther: true,
            hasVisiblePrompt: false,
            dialogKind: null,
            screenOk: false,
            matchedHint: null,
            hintIsPrivate: anyHintPrivate,
          };
    }

    const stdout = screenRes.text;
    const detected = detectPermissionPromptStyle(stdout, pane.agent);
    const dialogKind = classifyVisibleDialog(stdout, pane.agent);
    const parsed = extractStructuredPromptOptions(stdout, pane.agent);
    const isHookDialog = detected.hasVisiblePrompt && isActiveHookDialogVisible(stdout);
    const visibleTag = isHookDialog ? extractVisibleConfirmTag(stdout) : null;
    const matchedHint =
      hasHints && isHookDialog ? matchHookHintToVisibleScreen(paneHookHints, stdout) : null;
    const activeYnFallback = !matchedHint
      ? extractActiveDialogFallbackText(stdout, fallback, 12, 900)
      : null;
    const snippet = matchedHint
      ? formatBashApprovalPromptText(matchedHint, parsed.options)
      : activeYnFallback ??
        redactShellCommandSecrets(extractVisiblePermissionSnippet(stdout, fallback, 12, 900));
    const hintIsPrivate = Boolean(
      (matchedHint && isHookHintPrivate(matchedHint, privacyPolicy, homeDir)) ||
        ((isHookDialog || visibleTag) && !matchedHint) ||
        containsSealedPathText(snippet) ||
        agyDialogContextHasSealedPath(stdout)
    );
    const promptFingerprint = hashPermissionPromptFingerprint(
      normalizePermissionPromptFingerprint(stdout),
      stateSeq
    );

    if (hasHints || matchedHint) {
      runtimeState.visiblePromptCache.delete(pane.paneId);
    } else {
      runtimeState.visiblePromptCache.set(pane.paneId, {
        status: pane.status,
        cacheKey,
        fetchedAt: now,
        snippet,
        promptFingerprint,
        options: parsed.options,
        allowOther: parsed.allowOther,
        hasVisiblePrompt: detected.hasVisiblePrompt,
        dialogKind,
        hintIsPrivate,
      });
    }
    return {
      snippet,
      promptFingerprint,
      options: parsed.options,
      allowOther: parsed.allowOther,
      hasVisiblePrompt: detected.hasVisiblePrompt,
      dialogKind,
      screenOk: true,
      matchedHint,
      hintIsPrivate,
    };
  };

  return {
    readPendingHints(nowMs) {
      const protectedPaths = new Set<string>();
      for (const [filePath, seenAt] of Array.from(lastMatchedAt.entries())) {
        if (nowMs - seenAt <= HOOK_HINT_ACTIVE_PROTECT_MS) {
          protectedPaths.add(filePath);
        } else {
          lastMatchedAt.delete(filePath);
        }
      }
      return readPendingHookHints(stateDir, nowMs, protectedPaths);
    },

    async inspectWorkspacePanes(input) {
      const {
        activePanes,
        spaceKey,
        spaceLabel,
        isSpaceLocal,
        paneStateSeqs,
        pendingHookHints,
        nowMs,
      } = input;

      const effectiveActivePanes: Pane[] = [];
      const permissions: PermissionPrompt[] = [];
      const hookPrompts: VisibleHookPrompt[] = [];
      const activePermissionPaneIds: string[] = [];
      const probedPaneIds: string[] = [];
      const seenHookHintPaneIds: string[] = [];
      let blockedCount = 0;
      let needsQuickHookRetry = false;

      for (const p of activePanes) {
        seenHookHintPaneIds.push(p.paneId);
        const allPaneHints = pendingHookHints.get(p.paneId) ?? [];
        for (const hint of allPaneHints) {
          missingPaneHintSince.delete(hint.filePath);
        }
        const isAgentPane = p.agent === "claude" || p.agent === "agy" || p.agent === "codex";
        const paneHookHints = isAgentPane ? allPaneHints : [];
        const isHerdrBlocked = p.status === "blocked" || p.status === "waiting";
        // JND-122: Herdr 0.9.5 reports agy 1.6.0 approval dialogs as `idle` while agy's title
        // says `⚑ N needs you`; probe those panes too, but promote only on a real visible dialog.
        const titleNeedsYou =
          isAgentPane && !isHerdrBlocked && p.status !== "stopped" && titleSignalsNeedsAttention(p.title);
        if (!isHerdrBlocked && paneHookHints.length === 0 && !titleNeedsYou) {
          effectiveActivePanes.push(p);
          continue;
        }
        probedPaneIds.push(p.paneId);

        const fallbackText =
          p.title || `${p.agent.toUpperCase()} pane ${p.paneId} is ${p.status} for review`;
        let promptInfo;
        try {
          promptInfo = await readVisiblePromptForPermission(
            p,
            paneStateSeqs.get(p.paneId) ?? "",
            fallbackText,
            paneHookHints
          );
        } catch {
          promptInfo = {
            snippet: fallbackText,
            promptFingerprint: "",
            options: [] as ReadonlyArray<PromptOption>,
            allowOther: true,
            hasVisiblePrompt: false,
            dialogKind: null as DialogKind,
            screenOk: false,
            matchedHint: null as PendingHookApprovalHint | null,
            hintIsPrivate: paneHookHints.some((h) =>
              isHookHintPrivate(h, privacyPolicy, homeDir)
            ),
          };
        }

        if (paneHookHints.length > 0 && promptInfo.screenOk) {
          if (promptInfo.hasVisiblePrompt) {
            for (const hint of paneHookHints) {
              unseenHintSince.delete(hint.filePath);
            }
          } else {
            for (const hint of paneHookHints) {
              const firstUnseen = trackBoundedStart(unseenHintSince, hint.filePath, nowMs);
              if (nowMs - firstUnseen >= HOOK_HINT_STALE_CLEAR_GRACE_MS) {
                clearPendingHookHintFile(hint.filePath);
                unseenHintSince.delete(hint.filePath);
              } else {
                needsQuickHookRetry = true;
              }
            }
          }
        }

        const matchedHint = promptInfo.matchedHint;
        if (matchedHint) {
          recordBoundedTimestamp(lastMatchedAt, matchedHint.filePath, nowMs);
        }
        // Fail closed on stale titles: only a visible approval/input dialog promotes the pane
        // (a same-key cached verdict stands in for one failed read so sendPrompt stays refused).
        const titleDialog = titleNeedsYou ? promptInfo.dialogKind : null;
        const shouldSurface = isHerdrBlocked || Boolean(matchedHint) || titleDialog !== null;
        if (!shouldSurface) {
          effectiveActivePanes.push(p);
          continue;
        }

        const effectiveStatus: Pane["status"] = isHerdrBlocked
          ? p.status
          : matchedHint || titleDialog === "approval"
          ? "blocked"
          : "waiting";
        blockedCount++;
        activePermissionPaneIds.push(p.paneId);
        effectiveActivePanes.push(effectiveStatus === p.status ? p : { ...p, status: effectiveStatus });
        const promptFingerprint = promptInfo.promptFingerprint || undefined;
        const isPromptLocal = isSpaceLocal || p.local || promptInfo.hintIsPrivate;
        if (matchedHint && promptFingerprint) {
          hookPrompts.push({
            hint: matchedHint,
            fingerprint: promptFingerprint,
            agent: p.agent,
            spaceId: p.workspaceId,
            spaceKey,
            spaceLabel: sanitizeForDisplay(spaceLabel),
            local: isPromptLocal,
          });
        }
        permissions.push({
          id: makePermissionPromptId(p.paneId, promptFingerprint),
          spaceKey,
          spaceLabel: sanitizeForDisplay(spaceLabel),
          paneId: p.paneId,
          agent: p.agent,
          promptText: promptInfo.snippet,
          kind: effectiveStatus === "blocked" || Boolean(matchedHint) ? "approval" : "input",
          detectedAt: matchedHint ? matchedHint.createdAt : p.updatedAt,
          local: isPromptLocal,
          options: promptInfo.options,
          allowOther: promptInfo.allowOther,
          ...(promptFingerprint ? { promptFingerprint } : {}),
        });
      }

      return {
        effectiveActivePanes,
        permissions,
        hookPrompts,
        blockedCount,
        activePermissionPaneIds,
        probedPaneIds,
        seenHookHintPaneIds,
        needsQuickHookRetry,
      };
    },

    reconcileMissingPaneHints({ pendingHookHints, seenHookHintPaneIds, nowMs }) {
      const activeHintFilePaths = new Set<string>();
      let needsQuickHookRetry = false;
      for (const [hintPaneId, hints] of pendingHookHints) {
        for (const hint of hints) {
          activeHintFilePaths.add(hint.filePath);
          if (seenHookHintPaneIds.has(hintPaneId)) continue;
          const firstMissing = trackBoundedStart(missingPaneHintSince, hint.filePath, nowMs);
          if (nowMs - firstMissing >= HOOK_HINT_STALE_CLEAR_GRACE_MS) {
            clearPendingHookHintFile(hint.filePath);
            missingPaneHintSince.delete(hint.filePath);
            unseenHintSince.delete(hint.filePath);
          } else {
            needsQuickHookRetry = true;
          }
        }
      }
      for (const trackedPath of Array.from(unseenHintSince.keys())) {
        if (!activeHintFilePaths.has(trackedPath)) {
          unseenHintSince.delete(trackedPath);
        }
      }
      for (const trackedPath of Array.from(missingPaneHintSince.keys())) {
        if (!activeHintFilePaths.has(trackedPath)) {
          missingPaneHintSince.delete(trackedPath);
        }
      }
      return needsQuickHookRetry;
    },
  };
}
