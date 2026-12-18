import type { AgendaPatchRequest, ReviewQueueItem, ReviewQueueItemStatus, ReviewQueuePriority } from "@desk-v2/schema";
import type { AgendaLiveContext, AgendaServiceApi } from "./agendaService.js";

/**
 * Desk 1.5.0/1.5.1 compatibility: `/api/review-queue` manual tasks are Agenda v2 objectives under the hood
 * (`owner: "user"`, `horizon: "today"`, human edits stamped as `userEditedAt`).
 */

const USER = { actor: "user" as const };

export type BridgeResult =
  | { readonly ok: true; readonly item: ReviewQueueItem | null }
  | { readonly ok: false; readonly status: 400 | 403 | 404 | 409; readonly error: string };

function projected(agenda: AgendaServiceApi, id: string, ctx: AgendaLiveContext): ReviewQueueItem | null {
  return agenda.reviewQueueItems(ctx, { includeDismissed: true }).find((i) => i.id === id) ?? null;
}

export function createReviewQueueTaskInAgenda(
  agenda: AgendaServiceApi,
  input: {
    readonly title: string;
    readonly subtitle?: string | null;
    readonly priority?: ReviewQueuePriority;
    readonly linkPath?: string | null;
    readonly spaceId?: string | null;
  },
  ctx: AgendaLiveContext
): BridgeResult {
  const linkPath = typeof input.linkPath === "string" && input.linkPath.trim() ? input.linkPath : null;
  const res = agenda.upsert(
    {
      title: typeof input.title === "string" ? input.title : "",
      subtitle: input.subtitle ?? null,
      priority: input.priority === "high" ? "high" : "normal",
      horizon: "today",
      curator: "user",
      ...(linkPath ? { links: [{ kind: "file" as const, target: linkPath }] } : {}),
      ...(typeof input.spaceId === "string" && input.spaceId.trim() ? { space: input.spaceId.trim() } : {}),
    },
    ctx,
    USER
  );
  if (!res.ok) return { ok: false, status: res.status, error: res.error };
  return { ok: true, item: res.item ? projected(agenda, res.item.id, ctx) : null };
}

export function patchReviewQueueTaskInAgenda(
  agenda: AgendaServiceApi,
  id: string,
  patch: { readonly status?: ReviewQueueItemStatus; readonly title?: string; readonly priority?: ReviewQueuePriority },
  ctx: AgendaLiveContext
): BridgeResult {
  const current = agenda.getItem(id, ctx);
  if (!current) return { ok: false, status: 404, error: "Review queue item not found." };
  const req: { -readonly [K in keyof AgendaPatchRequest]: AgendaPatchRequest[K] } = {};
  if (patch.title !== undefined) req.title = patch.title;
  if (patch.priority !== undefined) req.priority = patch.priority;
  if (patch.status === "dismissed") {
    req.dismissed = true;
  } else if (patch.status === "done") {
    req.status = "done";
    req.dismissed = false;
  } else if (patch.status === "open") {
    // Re-opening keeps a richer active status (in_progress / waiting) instead of flattening it.
    if (current.status === "done" || current.status === "snoozed") req.status = "open";
    req.dismissed = false;
  }
  const res = agenda.patch(id, req, ctx, USER);
  if (!res.ok) return { ok: false, status: res.status, error: res.error };
  return { ok: true, item: projected(agenda, id, ctx) };
}

export function dismissReviewQueueTaskInAgenda(
  agenda: AgendaServiceApi,
  id: string,
  ctx: AgendaLiveContext
): BridgeResult {
  const res = agenda.remove(id, {}, ctx, USER);
  if (!res.ok) return { ok: false, status: res.status, error: res.error };
  return { ok: true, item: null };
}

/** Move legacy `review-queue.json` manual items into Agenda v2 (idempotent; ids are preserved). */
export function migrateLegacyManualItems(
  agenda: AgendaServiceApi,
  items: ReadonlyArray<ReviewQueueItem>
): number {
  let moved = 0;
  for (const item of items) {
    if (agenda.importLegacyManualItem(item)) moved++;
  }
  return moved;
}
