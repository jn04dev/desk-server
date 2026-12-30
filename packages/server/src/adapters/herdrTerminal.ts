import { Effect } from "effect";
import {
  TERMINAL_ALLOWED_KEYS,
  type AgentKind,
  type Pane,
  type PaneStatus,
  type PermissionPrompt,
  type PromptOption,
  type SendPromptResponse,
  type Space,
  type TerminalAllowedKey,
  type TerminalFormat,
  type TerminalInputResponse,
  type TerminalReadResponse,
  type TerminalSource,
} from "@desk-v2/schema";
import {
  refuseControlChars,
  sanitizeAnsiForDisplay,
  sanitizeForDisplay,
  stripAnsi,
} from "../privacy.js";
import { markTerminalCredentialsScrubbed } from "../remotePrivacy.js";
import type { SessionBackend } from "../backend/sessionBackend.js";
import type { EventStoreApi } from "../store/sqlite.js";
import { isPlainShellPane, isStillPlainShell } from "./herdrPanes.js";
import { extractExecErrorDetail } from "./permissionKeys.js";
import {
  makePermissionResponder,
  PROMPT_ALREADY_ANSWERED_ERROR,
  PROMPT_CHANGED_ERROR,
  PROMPT_IDENTITY_REQUIRED_ERROR,
  STILL_BLOCKED_PERMISSION_ERROR,
  UNCERTAIN_PERMISSION_VERIFY_ERROR,
  type RespondPermissionInput,
} from "./permissionResponder.js";

export {
  extractExecErrorDetail,
  PROMPT_ALREADY_ANSWERED_ERROR,
  PROMPT_CHANGED_ERROR,
  PROMPT_IDENTITY_REQUIRED_ERROR,
  STILL_BLOCKED_PERMISSION_ERROR,
  UNCERTAIN_PERMISSION_VERIFY_ERROR,
  type RespondPermissionInput,
};

const PANE_ID_RE = /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/;
const TERMINAL_ALLOWED_KEYS_SET = new Set<string>(TERMINAL_ALLOWED_KEYS);
const MAX_TERMINAL_INPUT_CHARS = 4000;
const MAX_TERMINAL_INPUT_KEYS = 32;
/** Past this age a Herdr read no longer counts, neither for sends nor to keep on screen. */
export const MAX_SNAPSHOT_AGE_MS = 20_000;

export const BLOCKED_BY_PERMISSION_ERROR =
  "This Space is waiting on a permission approval. Approve or deny the prompt above first.";

const BLOCKED_ERROR_RE =
  /\bagent_blocked\b|waiting for (?:input|approval|permission)|permission approval|approval prompt|pane is (?:currently )?blocked|already blocked|not ready/i;

const notAShellError = (paneId: string): string =>
  `pane ${paneId} could not be confirmed as a plain shell. An agent may have started in it. Try again in a moment.`;

export function isBlockedByPermissionError(detail: string): boolean {
  return BLOCKED_ERROR_RE.test(detail);
}

/** Says who writes: an agent must never take a message Desk sends by itself for the user's own words. */
function formatSentWrapper(userName: string, text: string, automatic = false): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return automatic
    ? `Desk v2 (automatic message, ${hh}:${mm}): "${text}"`
    : `${userName} (via Desk v2, ${hh}:${mm}): "${text}"`;
}

export interface HerdrRuntimeState {
  livePaneIds: Set<string>;
  /** Live panes with a plain shell, without those of Desk's own Space. They take keys, but never a prompt. */
  shellPaneIds: Set<string>;
  blockedPermissionPaneIds: Set<string>;
  paneStateSeqs: Map<string, string>;
  /** When Herdr last confirmed `livePaneIds`; 0 after a failed read. Writes depend on this one. */
  lastLiveSnapshotAt: number;
  /** The last good read, however many have failed since. Only decides how long it stays on screen. */
  lastDisplaySnapshotAt: number;
  readonly visiblePromptCache: Map<
    string,
    {
      status: PaneStatus;
      cacheKey: string;
      fetchedAt: number;
      snippet: string;
      promptFingerprint: string;
      options: ReadonlyArray<PromptOption>;
      allowOther: boolean;
      hasVisiblePrompt: boolean;
      /** `classifyVisibleDialog` verdict, used to promote panes Herdr reports idle (JND-122). */
      dialogKind: "approval" | "input" | null;
      hintIsPrivate: boolean;
    }
  >;
}

export function makeHerdrTerminalActions(ctx: {
  readonly backend: SessionBackend;
  readonly userName: string;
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
    backend,
    userName,
    store,
    stateDir,
    permissionPostSendWaitMs,
    state,
    isRetiredPane,
    verifyLiveAgentPane,
    fixture,
  } = ctx;
  /** Why a pane that may not be written to was refused; only a fresh snapshot can say it has no agent. */
  const refusedPaneError = (paneId: string, expected: "pane" | "agent pane") =>
    Date.now() - state.lastLiveSnapshotAt <= MAX_SNAPSHOT_AGE_MS && state.shellPaneIds.has(paneId)
      ? `No agent is running in pane ${paneId}. Start one in Herdr first.`
      : `pane ${paneId} is not an active ${expected} in the latest snapshot`;
  const permissionResponder = makePermissionResponder({
    backend,
    store,
    stateDir,
    permissionPostSendWaitMs,
    state,
    isRetiredPane,
    verifyLiveAgentPane,
    fixture,
  });

  return {
    sendPrompt(
      paneId: string,
      text: string,
      requestId: string,
      audit?: {
        readonly deviceId?: string | null;
        readonly portKind?: "local" | "remote";
        readonly spaceKey?: string | null;
        readonly isPrivate?: boolean;
        readonly automatic?: boolean;
      }
    ): Effect.Effect<SendPromptResponse> {
      const auditActor = {
        deviceId: audit?.deviceId ?? null,
        portKind: audit?.portKind ?? "local",
        isPrivate: audit?.isPrivate ?? true,
      } as const;
      const auditSpaceKey = audit?.spaceKey ?? null;
      return Effect.gen(function* () {
        if (!PANE_ID_RE.test(paneId)) {
          return { delivered: false, paneId, refused: true, error: "invalid pane id" };
        }
        const trimmed = text.trim();
        if (!trimmed) {
          return { delivered: false, paneId, refused: true, error: "nothing to send" };
        }
        if (!requestId || !requestId.trim()) {
          return { delivered: false, paneId, refused: true, error: "requestId is required" };
        }
        const cached = store.getDedupe<SendPromptResponse>("send", requestId);
        if (cached) return cached;

        const wrapped = formatSentWrapper(userName, trimmed, audit?.automatic);
        const bad = refuseControlChars(trimmed, wrapped);
        if (bad) {
          return { delivered: false, paneId, refused: true, error: `prompt refused: contains ${bad}` };
        }
        if (wrapped.startsWith("-")) {
          return { delivered: false, paneId, refused: true, error: "prompt refused: leading dash" };
        }

        if (fixture) {
          const matchedPane = fixture.spaces
            .flatMap((s) => s.panes)
            .find((p) => p.paneId === paneId && !isRetiredPane(p));
          if (!matchedPane) {
            return { delivered: false, paneId, refused: true, error: `pane ${paneId} is not live` };
          }
          const isBlocked =
            state.lastLiveSnapshotAt > 0
              ? state.blockedPermissionPaneIds.has(paneId)
              : fixture.permissions.some((perm) => perm.paneId === paneId) ||
                matchedPane.status === "blocked" ||
                matchedPane.status === "waiting";
          if (isBlocked) {
            const blockedRes: SendPromptResponse = {
              delivered: false,
              paneId,
              refused: true,
              blockedByPermission: true,
              reason: "blocked_by_permission",
              uncertain: false,
              error: BLOCKED_BY_PERMISSION_ERROR,
            };
            store.logEvent(
              "send",
              auditSpaceKey,
              `Prompt to ${paneId}: blocked by permission`,
              {
                paneId,
                delivered: false,
                reason: blockedRes.reason,
                error: blockedRes.error,
              },
              auditActor
            );
            return blockedRes;
          }
          const res: SendPromptResponse = { delivered: true, paneId };
          store.setDedupe("send", requestId, res);
          store.logEvent("send", auditSpaceKey, `Sent prompt to ${paneId}`, { paneId, chars: trimmed.length }, auditActor);
          return res;
        }

        if (Date.now() - state.lastLiveSnapshotAt > MAX_SNAPSHOT_AGE_MS || !state.livePaneIds.has(paneId)) {
          return {
            delivered: false,
            paneId,
            refused: true,
            error: refusedPaneError(paneId, "agent pane"),
          };
        }

        if (state.blockedPermissionPaneIds.has(paneId)) {
          const blockedRes: SendPromptResponse = {
            delivered: false,
            paneId,
            refused: true,
            blockedByPermission: true,
            reason: "blocked_by_permission",
            uncertain: false,
            error: BLOCKED_BY_PERMISSION_ERROR,
          };
          store.logEvent(
            "send",
            auditSpaceKey,
            `Prompt to ${paneId}: blocked by permission`,
            {
              paneId,
              delivered: false,
              reason: blockedRes.reason,
              error: blockedRes.error,
            },
            auditActor
          );
          return blockedRes;
        }

        let rawDetail = "";
        const res: SendPromptResponse = yield* Effect.tryPromise({
          try: async () => {
            await backend.promptAgent(paneId, wrapped);
            return { delivered: true, paneId } satisfies SendPromptResponse;
          },
          catch: (err) => {
            const { detail, timedOut } = extractExecErrorDetail(err);
            rawDetail = detail;
            if (isBlockedByPermissionError(detail)) {
              state.blockedPermissionPaneIds.add(paneId);
              return {
                delivered: false,
                paneId,
                refused: true,
                blockedByPermission: true,
                reason: "blocked_by_permission",
                uncertain: false,
                error: BLOCKED_BY_PERMISSION_ERROR,
              } satisfies SendPromptResponse;
            }
            if (timedOut) {
              return {
                delivered: false,
                paneId,
                uncertain: true,
                reason: "timeout",
                error: "uncertain: prompt timed out; inspect the pane before retrying",
              } satisfies SendPromptResponse;
            }
            return {
              delivered: false,
              paneId,
              uncertain: false,
              reason: "herdr_error",
              error: detail ? `herdr agent prompt failed: ${detail}` : "herdr agent prompt failed",
            } satisfies SendPromptResponse;
          },
        }).pipe(Effect.merge);

        // Cache only delivered or uncertain outcomes so definite failures can be retried cleanly
        if (res.delivered || res.uncertain) {
          store.setDedupe("send", requestId, res);
        }
        store.logEvent(
          "send",
          auditSpaceKey,
          `Prompt to ${paneId}: ${res.delivered ? "delivered" : res.reason ?? "failed"}`,
          {
            paneId,
            delivered: res.delivered,
            ...(res.reason ? { reason: res.reason } : {}),
            ...(res.error ? { error: res.error } : {}),
            ...(rawDetail && rawDetail !== res.error ? { stderr: rawDetail } : {}),
          },
          auditActor
        );
        return res;
      });
    },

    async awaitAgentReaction(paneId: string, signal?: AbortSignal): Promise<void> {
      if (fixture || !PANE_ID_RE.test(paneId) || signal?.aborted) return;
      // Any failure means "do not wait": an older Herdr without this command exits with a usage error.
      await backend.waitForAgent(paneId, ["working", "blocked"], 5000, signal).catch(() => {});
    },

    respondPermission: permissionResponder.respondPermission,

    readTerminal(paneId: string, lines = 80): Effect.Effect<TerminalReadResponse> {
      return Effect.gen(function* () {
        if (!PANE_ID_RE.test(paneId)) {
          return { ok: false, paneId, lines: "", local: true, error: "invalid pane id" };
        }
        const safeLines = Math.max(10, Math.min(200, Math.floor(Number.isFinite(lines) ? lines : 80)));
        if (fixture) {
          const text = fixture.terminals?.[paneId] ?? `[fixture terminal output for ${paneId}]`;
          return markTerminalCredentialsScrubbed({
            ok: true,
            paneId,
            lines: sanitizeForDisplay(stripAnsi(text)),
            local: true,
            format: "text" as const,
            source: "recent" as const,
          } satisfies TerminalReadResponse);
        }
        return yield* Effect.tryPromise({
          try: async () => {
            let finalOut = await backend.readRecentOutput(paneId, safeLines);
            let usedSource: TerminalSource = "recent";
            // Alternate-screen TUI dialogs (e.g. agy permission/trust prompts) return empty on --source recent.
            if (!finalOut.trim()) {
              const vis = await backend
                .readPane(paneId, { source: "visible", format: "text", timeoutMs: 6000, maxBuffer: 1024 * 1024 })
                .catch(() => "");
              if (vis.trim()) {
                finalOut = vis;
                usedSource = "visible";
              }
            }
            return markTerminalCredentialsScrubbed({
              ok: true,
              paneId,
              lines: sanitizeForDisplay(stripAnsi(finalOut)),
              local: true,
              format: "text" as const,
              source: usedSource,
            } satisfies TerminalReadResponse);
          },
          catch: (err) => ({
            ok: false,
            paneId,
            lines: "",
            local: true,
            format: "text" as const,
            source: "recent" as const,
            error: extractExecErrorDetail(err).detail,
          } satisfies TerminalReadResponse),
        }).pipe(Effect.merge);
      });
    },

    readPaneTerminal(
      paneId: string,
      readOpts: { format?: TerminalFormat; source?: TerminalSource; lines?: number; liveSocket?: string | null } = {}
    ): Effect.Effect<TerminalReadResponse> {
      return Effect.gen(function* () {
        if (!PANE_ID_RE.test(paneId)) {
          return { ok: false, paneId, lines: "", local: true, error: "invalid pane id" };
        }
        const format: TerminalFormat = readOpts.format === "ansi" ? "ansi" : "text";
        const source: TerminalSource = readOpts.source === "visible" ? "visible" : "recent";
        const rawLines = readOpts.lines ?? 80;
        const safeLines = Math.max(10, Math.min(200, Math.floor(Number.isFinite(rawLines) ? rawLines : 80)));
        const cleanOutput = (raw: string) =>
          format === "ansi" ? sanitizeAnsiForDisplay(raw) : sanitizeForDisplay(stripAnsi(raw));

        if (fixture) {
          const text = fixture.terminals?.[paneId] ?? `[fixture terminal output for ${paneId}]`;
          return markTerminalCredentialsScrubbed({
            ok: true,
            paneId,
            lines: cleanOutput(text),
            local: true,
            format,
            source,
          } satisfies TerminalReadResponse);
        }
        return yield* Effect.tryPromise({
          try: async () => {
            const read = {
              source,
              format,
              lines: source === "recent" ? safeLines : undefined,
              timeoutMs: 6000,
              maxBuffer: 1024 * 1024,
            };
            const stdout = readOpts.liveSocket
              ? await backend
                  .readPaneOverSocket(readOpts.liveSocket, paneId, read)
                  .catch(() => backend.readPane(paneId, read))
              : await backend.readPane(paneId, read);
            return markTerminalCredentialsScrubbed({
              ok: true,
              paneId,
              lines: cleanOutput(stdout),
              local: true,
              format,
              source,
            } satisfies TerminalReadResponse);
          },
          catch: (err) => ({
            ok: false,
            paneId,
            lines: "",
            local: true,
            format,
            source,
            error: extractExecErrorDetail(err).detail,
          }),
        }).pipe(Effect.merge);
      });
    },

    sendTerminalInput(
      paneId: string,
      input: {
        text?: string;
        keys?: ReadonlyArray<TerminalAllowedKey>;
        requestId?: string;
        dedupeScope?: string;
        verifyLiveAgent?: boolean;
        verifyPlainShell?: boolean;
        deviceId?: string | null;
        portKind?: "local" | "remote";
        spaceKey?: string | null;
        isPrivate?: boolean;
      }
    ): Effect.Effect<TerminalInputResponse> {
      const auditActor = {
        deviceId: input.deviceId ?? null,
        portKind: input.portKind ?? (input.verifyLiveAgent || input.verifyPlainShell ? "remote" : "local"),
        isPrivate: input.isPrivate ?? true,
      } as const;
      const auditSpaceKey = input.spaceKey ?? null;
      return Effect.gen(function* () {
        if (!PANE_ID_RE.test(paneId)) {
          return { ok: false, paneId, refused: true, error: "invalid pane id" };
        }
        const text = typeof input.text === "string" ? input.text : "";
        const keys = Array.isArray(input.keys) ? input.keys : [];
        const cleanReqId = typeof input.requestId === "string" ? input.requestId.trim() : "";
        const dedupeKey = cleanReqId ? `${input.dedupeScope ?? paneId}:${paneId}:${cleanReqId}` : "";
        if (dedupeKey) {
          const cached = store.getDedupe<TerminalInputResponse>("terminal_input", dedupeKey);
          if (cached) return cached;
        }
        if (!text && keys.length === 0) {
          return { ok: false, paneId, refused: true, error: "text or keys is required" };
        }
        if (text.length > MAX_TERMINAL_INPUT_CHARS) {
          return { ok: false, paneId, refused: true, error: `text exceeds ${MAX_TERMINAL_INPUT_CHARS} character limit` };
        }
        if (text) {
          const bad = refuseControlChars(text);
          if (bad) {
            return { ok: false, paneId, refused: true, error: `terminal input refused: contains ${bad}` };
          }
        }
        if (keys.length > MAX_TERMINAL_INPUT_KEYS) {
          return { ok: false, paneId, refused: true, error: `at most ${MAX_TERMINAL_INPUT_KEYS} keys allowed per request` };
        }
        for (const k of keys) {
          if (!TERMINAL_ALLOWED_KEYS_SET.has(k)) {
            return { ok: false, paneId, refused: true, error: `disallowed key: ${sanitizeForDisplay(String(k))}` };
          }
        }

        if (fixture) {
          const matchedPane = fixture.spaces
            .flatMap((s) => s.panes)
            .find((p) => p.paneId === paneId && !isRetiredPane(p));
          if (!matchedPane) {
            return { ok: false, paneId, refused: true, error: `pane ${paneId} is not live` };
          }
          if (input.verifyLiveAgent && (isPlainShellPane(matchedPane) || matchedPane.status === "stopped")) {
            return { ok: false, paneId, refused: true, error: `pane ${paneId} is not a live agent process` };
          }
          if (input.verifyPlainShell && !isPlainShellPane(matchedPane)) {
            return { ok: false, paneId, refused: true, error: notAShellError(paneId) };
          }
          const res: TerminalInputResponse = { ok: true, paneId };
          if (dedupeKey) store.setDedupe("terminal_input", dedupeKey, res);
          store.logEvent(
            "terminal_input",
            auditSpaceKey,
            `Terminal input to ${paneId}`,
            {
              paneId,
              textChars: text.length,
              keyCount: keys.length,
            },
            auditActor
          );
          return res;
        }

        const isKnown =
          (!input.verifyPlainShell && state.livePaneIds.has(paneId)) ||
          (!input.verifyLiveAgent && state.shellPaneIds.has(paneId));
        if (Date.now() - state.lastLiveSnapshotAt > MAX_SNAPSHOT_AGE_MS || !isKnown) {
          return {
            ok: false,
            paneId,
            refused: true,
            error: refusedPaneError(paneId, "pane"),
          };
        }

        if (input.verifyPlainShell) {
          const isShell = yield* Effect.promise(() =>
            backend.listAgents().then(
              (agents) => isStillPlainShell(agents, paneId),
              () => false
            )
          );
          if (!isShell) return { ok: false, paneId, refused: true, error: notAShellError(paneId) };
        }

        if (input.verifyLiveAgent) {
          const liveCheck = yield* Effect.promise(() => verifyLiveAgentPane(paneId));
          if (!liveCheck.ok) {
            return {
              ok: false,
              paneId,
              refused: true,
              error: `pane ${paneId} is no longer running a live agent process`,
            };
          }
        }

        let textDelivered = false;
        const res: TerminalInputResponse = yield* Effect.tryPromise({
          try: async () => {
            if (text) {
              await backend.sendText(paneId, text);
              textDelivered = true;
            }
            if (keys.length > 0) {
              await backend.sendKeys(paneId, keys);
            }
            return { ok: true, paneId } satisfies TerminalInputResponse;
          },
          catch: (err) => {
            const { detail } = extractExecErrorDetail(err);
            return {
              ok: false,
              paneId,
              error: sanitizeForDisplay(
                textDelivered
                  ? `text delivered but key send failed: ${detail}`
                  : `herdr pane input failed: ${detail}`
              ),
            };
          },
        }).pipe(Effect.merge);

        if ((res.ok || textDelivered) && dedupeKey) {
          store.setDedupe("terminal_input", dedupeKey, res);
        }
        store.logEvent(
          "terminal_input",
          auditSpaceKey,
          `Terminal input to ${paneId}: ${res.ok ? "ok" : "failed"}`,
          {
            paneId,
            textChars: text.length,
            keyCount: keys.length,
            ok: res.ok,
            ...(res.error ? { error: res.error } : {}),
          },
          auditActor
        );
        return res;
      });
    },
  };
}
