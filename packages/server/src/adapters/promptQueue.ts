import crypto from "node:crypto";
import { Effect } from "effect";
import type {
  Pane,
  PaneStatus,
  PromptQueueAddResponse,
  PromptQueueDeleteResponse,
  PromptQueueMode,
  PromptQueueUpdateResponse,
  QueuedPromptItem,
  Space,
} from "@desk-v2/schema";
import { refuseControlChars } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import type { EventStoreApi, QueuedPromptRecord } from "../store/sqlite.js";
import { isRetiredPane, type HerdrAdapterApi } from "./herdr.js";

const MAX_QUEUED_PROMPT_CHARS = 16_000;
const MAX_QUEUED_ITEMS_PER_SPACE = 25;
const DRAIN_RETRY_BACKOFF_MS = 15_000;

export interface PromptQueueServiceApi {
  readonly enqueueOrDeliver: (input: {
    readonly space: Space;
    readonly text: string;
    readonly paneId?: string | null;
    readonly mode?: PromptQueueMode;
    readonly requestId?: string;
    readonly dedupeScope?: string;
    readonly remotePort?: boolean;
  }) => Promise<{ readonly status: number; readonly body: PromptQueueAddResponse; readonly deliveredPaneId?: string }>;

  readonly updateItem: (
    spaceKey: string,
    itemId: string,
    text: string,
    opts?: { readonly remotePort?: boolean }
  ) => { readonly status: number; readonly body: PromptQueueUpdateResponse };

  readonly deleteItem: (
    spaceKey: string,
    itemId: string
  ) => { readonly status: number; readonly body: PromptQueueDeleteResponse };

  readonly observeAndDrain: (spaces: ReadonlyArray<Space>) => void;
  readonly flushPendingDrains: () => Promise<void>;
}

function validatePromptText(
  raw: string,
  remotePort = false
): { ok: true; text: string } | { ok: false; status: 400 | 403; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, status: 400, error: "text is required" };
  }
  if (trimmed.length > MAX_QUEUED_PROMPT_CHARS) {
    return {
      ok: false,
      status: 400,
      error: `prompt exceeds ${MAX_QUEUED_PROMPT_CHARS} character limit`,
    };
  }
  const bad = refuseControlChars(trimmed);
  if (bad) {
    return { ok: false, status: 400, error: `prompt refused: contains ${bad}` };
  }
  if (remotePort && /^\s*!/.test(trimmed)) {
    return { ok: false, status: 403, error: "Shell-escape prefix ('!') is blocked remotely." };
  }
  return { ok: true, text: trimmed };
}

function resolveTargetPane(space: Space, requestedPaneId?: string | null): {
  readonly ok: true;
  readonly pane: Pane;
} | {
  readonly ok: false;
  readonly status: number;
  readonly error: string;
} {
  let pane: Pane | undefined;
  if (typeof requestedPaneId === "string" && requestedPaneId.trim().length > 0) {
    pane = space.panes.find((p) => p.paneId === requestedPaneId.trim());
    if (!pane) {
      return { ok: false, status: 400, error: "paneId does not belong to this Space" };
    }
  } else {
    pane =
      (space.primaryPaneId ? space.panes.find((p) => p.paneId === space.primaryPaneId) : undefined) ??
      space.panes[0];
    if (!pane) {
      return { ok: false, status: 400, error: "Space has no active pane" };
    }
  }
  if (pane.agent === "shell" || pane.agent === "unknown" || isRetiredPane(pane)) {
    return { ok: false, status: 400, error: "Target pane is not an active agent pane" };
  }
  if (pane.status === "stopped") {
    return { ok: false, status: 409, error: "Target pane is stopped" };
  }
  return { ok: true, pane };
}

export function createPromptQueueService(opts: {
  readonly store: EventStoreApi;
  readonly herdr: HerdrAdapterApi;
  readonly clock?: () => number;
  readonly retryBackoffMs?: number;
  readonly onDrained?: () => void;
  readonly deskWorkspaceLabel?: string;
}): PromptQueueServiceApi {
  const protectedLabel = opts.deskWorkspaceLabel?.trim().toUpperCase() || "DESK";
  const clock = opts.clock ?? Date.now;
  const retryBackoffMs = opts.retryBackoffMs ?? DRAIN_RETRY_BACKOFF_MS;
  const inFlightSpaces = new Set<string>();
  const inFlightItemIds = new Set<string>();
  const prevPaneStatus = new Map<string, PaneStatus>();
  const awaitingWorkStart = new Set<string>();
  const pendingDrains = new Set<Promise<void>>();

  const persistQueuedItem = (
    space: Space,
    pane: Pane,
    text: string,
    mode: PromptQueueMode,
    remoteOrigin: boolean
  ): { ok: true; item: QueuedPromptItem } | { ok: false; error: string } => {
    const existing = opts.store.listQueuedPrompts(space.spaceKey);
    if (existing.length >= MAX_QUEUED_ITEMS_PER_SPACE) {
      return {
        ok: false,
        error: `Prompt queue limit reached (${MAX_QUEUED_ITEMS_PER_SPACE} items max per Space)`,
      };
    }
    const nowIso = new Date(clock()).toISOString();
    const item: QueuedPromptItem = {
      id: `q-${crypto.randomBytes(6).toString("hex")}`,
      spaceKey: space.spaceKey,
      paneId: pane.paneId,
      text,
      mode,
      createdAt: nowIso,
      updatedAt: nowIso,
      local: isSpacePrivateForRemote(space) || pane.local,
    };
    opts.store.enqueuePrompt(item, { remoteOrigin });
    prevPaneStatus.set(pane.paneId, pane.status);
    opts.store.logEvent("prompt_queue_add", space.spaceKey, `Queued ${mode} prompt for ${pane.paneId}`, {
      id: item.id,
      paneId: pane.paneId,
      mode,
      chars: text.length,
      remoteOrigin,
    });
    return { ok: true, item };
  };

  return {
    async enqueueOrDeliver(input) {
      if (input.space.label.trim().toUpperCase() === protectedLabel) {
        return {
          status: 403,
          body: {
            ok: false,
            delivered: false,
            queued: false,
            item: null,
            refused: true,
            error: `${protectedLabel} workspace cannot receive prompt queue input.`,
          },
        };
      }

      const remotePort = input.remotePort === true;
      const checkedText = validatePromptText(input.text, remotePort);
      if (!checkedText.ok) {
        return {
          status: checkedText.status,
          body: {
            ok: false,
            delivered: false,
            queued: false,
            item: null,
            refused: true,
            error: checkedText.error,
          },
        };
      }

      const mode: PromptQueueMode = input.mode === "steer" ? "steer" : "queue";
      const cleanReqId = typeof input.requestId === "string" ? input.requestId.trim() : "";
      const dedupeKey = cleanReqId
        ? `${input.dedupeScope ?? "local"}:${input.space.spaceKey}:${cleanReqId}`
        : "";
      if (dedupeKey) {
        const cached = opts.store.getDedupe<{ status: number; body: PromptQueueAddResponse }>(
          "prompt_queue",
          dedupeKey
        );
        if (cached) return cached;
      }

      const resolved = resolveTargetPane(input.space, input.paneId);
      if (!resolved.ok) {
        return {
          status: resolved.status,
          body: {
            ok: false,
            delivered: false,
            queued: false,
            item: null,
            refused: true,
            error: resolved.error,
          },
        };
      }
      const targetPane = resolved.pane;
      const sendReqId = cleanReqId ? `pq-${cleanReqId}` : `pq-${crypto.randomBytes(8).toString("hex")}`;

      const finalize = (status: number, body: PromptQueueAddResponse, cacheable: boolean) => {
        const out = { status, body };
        if (cacheable && dedupeKey) {
          opts.store.setDedupe("prompt_queue", dedupeKey, out);
        }
        return out;
      };

      const isBlockedPane = targetPane.status === "blocked" || targetPane.status === "waiting";
      const activeQueued = opts.store
        .listQueuedPromptRecords(input.space.spaceKey)
        .filter((r) => r.drainStatus !== "uncertain");
      const shouldDeliverImmediately =
        mode === "steer" ? !isBlockedPane : targetPane.status === "idle" && activeQueued.length === 0;

      if (shouldDeliverImmediately) {
        const sendRes = await Effect.runPromise(
          opts.herdr.sendPrompt(targetPane.paneId, checkedText.text, sendReqId)
        );
        if (sendRes.delivered) {
          awaitingWorkStart.add(targetPane.paneId);
          return {
            ...finalize(200, { ok: true, delivered: true, queued: false, item: null }, true),
            deliveredPaneId: targetPane.paneId,
          };
        }
        if (sendRes.blockedByPermission || sendRes.reason === "blocked_by_permission") {
          const persisted = persistQueuedItem(input.space, targetPane, checkedText.text, mode, remotePort);
          if (!persisted.ok) {
            return finalize(
              409,
              { ok: false, delivered: false, queued: false, item: null, refused: true, error: persisted.error },
              false
            );
          }
          return finalize(
            200,
            { ok: true, delivered: false, queued: true, item: persisted.item },
            true
          );
        }
        if (sendRes.uncertain || sendRes.reason === "timeout") {
          return finalize(
            504,
            {
              ok: false,
              delivered: false,
              queued: false,
              item: null,
              error: sendRes.error ?? "uncertain delivery timeout",
            },
            true
          );
        }
        return finalize(
          sendRes.refused ? 400 : 500,
          {
            ok: false,
            delivered: false,
            queued: false,
            item: null,
            refused: sendRes.refused,
            error: sendRes.error ?? "prompt delivery failed",
          },
          false
        );
      }

      const persisted = persistQueuedItem(input.space, targetPane, checkedText.text, mode, remotePort);
      if (!persisted.ok) {
        return finalize(
          409,
          { ok: false, delivered: false, queued: false, item: null, refused: true, error: persisted.error },
          false
        );
      }
      return finalize(
        200,
        { ok: true, delivered: false, queued: true, item: persisted.item },
        true
      );
    },

    updateItem(spaceKey, itemId, text, updateOpts = {}) {
      const checkedText = validatePromptText(text, updateOpts.remotePort === true);
      if (!checkedText.ok) {
        return { status: checkedText.status, body: { ok: false, item: null, error: checkedText.error } };
      }
      if (inFlightItemIds.has(itemId)) {
        return {
          status: 409,
          body: { ok: false, item: null, error: "Queued prompt is currently being delivered" },
        };
      }
      const updated = opts.store.updateQueuedPrompt(
        spaceKey,
        itemId,
        checkedText.text,
        new Date(clock()).toISOString()
      );
      if (!updated) {
        return { status: 404, body: { ok: false, item: null, error: "Queued prompt not found" } };
      }
      return { status: 200, body: { ok: true, item: updated } };
    },

    deleteItem(spaceKey, itemId) {
      if (inFlightItemIds.has(itemId)) {
        return {
          status: 409,
          body: { ok: false, deleted: false, error: "Queued prompt is currently being delivered" },
        };
      }
      const deleted = opts.store.deleteQueuedPrompt(spaceKey, itemId);
      if (!deleted) {
        return { status: 404, body: { ok: false, deleted: false, error: "Queued prompt not found" } };
      }
      return { status: 200, body: { ok: true, deleted: true } };
    },

    observeAndDrain(spaces) {
      const now = clock();
      const allRecords = opts.store.listQueuedPromptRecords();
      const recordsBySpace = new Map<string, QueuedPromptRecord[]>();
      for (const rec of allRecords) {
        const list = recordsBySpace.get(rec.item.spaceKey) ?? [];
        list.push(rec);
        recordsBySpace.set(rec.item.spaceKey, list);
      }

      const livePaneIds = new Set<string>();
      for (const space of spaces) {
        for (const p of space.panes) {
          livePaneIds.add(p.paneId);
          if (p.status === "working") {
            awaitingWorkStart.delete(p.paneId);
          }
        }
      }

      for (const space of spaces) {
        if (space.label.trim().toUpperCase() === protectedLabel) continue;
        const records = recordsBySpace.get(space.spaceKey);
        if (!records || records.length === 0) continue;
        if (inFlightSpaces.has(space.spaceKey)) continue;

        // Skip persisted 'uncertain' items so they NEVER double-send across restarts and don't deadlock newer items
        const candidate = records.find((r) => r.drainStatus !== "uncertain");
        if (!candidate) continue;
        if (candidate.retryAfter > 0 && now < candidate.retryAfter) continue;

        const oldest = candidate.item;
        // Defense-in-depth: re-verify remote '!' shell-escape refusal before draining
        if (candidate.remoteOrigin && /^\s*!/.test(oldest.text)) {
          opts.store.setQueuedPromptDrainState(space.spaceKey, oldest.id, "uncertain", 0);
          opts.store.logEvent(
            "prompt_queue_drain_refused",
            space.spaceKey,
            `Refused draining remote shell-escape prompt ${oldest.id}`,
            { id: oldest.id, paneId: oldest.paneId }
          );
          continue;
        }

        // Strictly target the item's bound paneId (never silently fire into a different pane!)
        const targetPane = oldest.paneId
          ? space.panes.find((p) => p.paneId === oldest.paneId)
          : space.primaryPaneId
          ? space.panes.find((p) => p.paneId === space.primaryPaneId)
          : undefined;

        if (
          !targetPane ||
          targetPane.agent === "shell" ||
          targetPane.agent === "unknown" ||
          isRetiredPane(targetPane) ||
          targetPane.status !== "idle"
        ) {
          continue;
        }

        const prevStatus = prevPaneStatus.get(targetPane.paneId);
        const settledFromActive =
          prevStatus === "working" || prevStatus === "blocked" || prevStatus === "waiting";
        const persistedRetryReady = candidate.drainStatus === "failed" && now >= candidate.retryAfter;
        // On startup after restart (prevStatus === undefined), drain pending items if pane is already idle
        const startupReadyOnIdle =
          prevStatus === undefined &&
          candidate.drainStatus === "pending" &&
          !awaitingWorkStart.has(targetPane.paneId);
        const canFlushSteer =
          oldest.mode === "steer" && !awaitingWorkStart.has(targetPane.paneId);

        if (!settledFromActive && !persistedRetryReady && !startupReadyOnIdle && !canFlushSteer) {
          continue;
        }

        inFlightSpaces.add(space.spaceKey);
        inFlightItemIds.add(oldest.id);
        // Write-ahead 'uncertain' marker before dispatch so a crash mid-send NEVER resends on restart
        opts.store.setQueuedPromptDrainState(space.spaceKey, oldest.id, "uncertain", 0);

        const task = Effect.runPromise(
          opts.herdr.sendPrompt(targetPane.paneId, oldest.text, `queue-drain-${oldest.id}`)
        )
          .then((res) => {
            if (res.delivered) {
              opts.store.deleteQueuedPrompt(space.spaceKey, oldest.id);
              awaitingWorkStart.add(targetPane.paneId);
              opts.store.logEvent(
                "prompt_queue_drained",
                space.spaceKey,
                `Auto-drained queued prompt ${oldest.id} to ${targetPane.paneId}`,
                { id: oldest.id, paneId: targetPane.paneId }
              );
              opts.onDrained?.();
            } else if (res.uncertain || res.reason === "timeout") {
              // Persist 'uncertain' state in SQLite so restarts NEVER resend timed-out prompts
              opts.store.setQueuedPromptDrainState(space.spaceKey, oldest.id, "uncertain", 0);
              opts.store.logEvent(
                "prompt_queue_drain_uncertain",
                space.spaceKey,
                `Auto-drain uncertain for ${oldest.id} on ${targetPane.paneId}; paused retry`,
                { id: oldest.id, paneId: targetPane.paneId, error: res.error ?? "timeout" }
              );
            } else {
              // Preserve item on definite failure with persisted backoff
              opts.store.setQueuedPromptDrainState(
                space.spaceKey,
                oldest.id,
                "failed",
                clock() + retryBackoffMs
              );
              opts.store.logEvent(
                "prompt_queue_drain_failed",
                space.spaceKey,
                `Auto-drain failed for ${oldest.id} on ${targetPane.paneId}; preserved in queue`,
                { id: oldest.id, paneId: targetPane.paneId, error: res.error ?? "delivery failed" }
              );
            }
          })
          .catch(() => {
            opts.store.setQueuedPromptDrainState(
              space.spaceKey,
              oldest.id,
              "failed",
              clock() + retryBackoffMs
            );
          })
          .finally(() => {
            inFlightSpaces.delete(space.spaceKey);
            inFlightItemIds.delete(oldest.id);
            pendingDrains.delete(task);
          });
        pendingDrains.add(task);
      }

      // Record latest observed pane statuses for transition detection on next poll
      for (const paneId of Array.from(prevPaneStatus.keys())) {
        if (!livePaneIds.has(paneId)) {
          prevPaneStatus.delete(paneId);
          awaitingWorkStart.delete(paneId);
        }
      }
      for (const space of spaces) {
        for (const p of space.panes) {
          prevPaneStatus.set(p.paneId, p.status);
        }
      }
    },

    async flushPendingDrains() {
      await Promise.allSettled(Array.from(pendingDrains));
    },
  };
}
