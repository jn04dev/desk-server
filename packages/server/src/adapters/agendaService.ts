import crypto from "node:crypto";
import os from "node:os";
import type {
  AgendaActor,
  AgendaItem,
  AgendaLink,
  AgendaPatchRequest,
  AgendaReconcileRequest,
  AgendaReconcileResponse,
  AgendaSummary,
  AgendaUpsertRequest,
  ReviewQueueItem,
  Space,
} from "@desk-v2/schema";
import { isPrivatePath } from "../privacy.js";
import {
  buildAgendaSummary,
  buildAgendaPrivacyView,
  isRowLocal,
  isWorkspacePrivate,
  projectAgendaToReviewQueue,
  toAgendaItem,
  type AgendaPrivacyView,
  type AgendaViewOptions,
} from "./agendaProjection.js";
import { reconcileAgenda } from "./agendaReconcile.js";
import { completeSpaceItems } from "./agendaSettle.js";
import { createAgendaStore, type AgendaRow, type AgendaStoreApi } from "./agendaStore.js";
import {
  AgendaInputError,
  cleanCurator,
  cleanDetails,
  cleanLine,
  cleanSourceRef,
  cleanSubtitle,
  cleanTitle,
  privateWorkspaceIdsOf,
  resolveSpaceRef,
  validateLinks,
  type AgendaValidationPolicy,
} from "./agendaValidation.js";

export const AGENDA_MAX_ROWS = 1000;
export const AGENDA_MAX_CHILDREN = 50;
const STALE_PRUNE_MS = 90 * 24 * 60 * 60 * 1000;

export interface AgendaLiveContext {
  readonly spaces: ReadonlyArray<Space>;
}

export interface AgendaCaller {
  readonly actor: AgendaActor;
  readonly force?: boolean;
}

export type AgendaMutationResult =
  | {
      readonly ok: true;
      readonly item: AgendaItem | null;
      readonly created: boolean;
      readonly changed: boolean;
      readonly skippedByUserOverride?: boolean;
      readonly skippedTombstoned?: boolean;
      readonly protectedFields?: ReadonlyArray<string>;
      readonly removedIds?: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404 | 409;
      readonly error: string;
      readonly skippedByUserOverride?: boolean;
      readonly skippedTombstoned?: boolean;
    };

export type AgendaReconcileResult =
  | ({ readonly ok: true } & Omit<AgendaReconcileResponse, "ok" | "agenda" | "error">)
  | { readonly ok: false; readonly status: 400 | 403 | 404 | 409; readonly error: string };

/** A validated, normalized field change set (undefined = field not provided). */
export interface AgendaChanges {
  title?: string;
  subtitle?: string | null;
  detailsMarkdown?: string | null;
  status?: AgendaRow["status"];
  horizon?: AgendaRow["horizon"];
  priority?: AgendaRow["priority"];
  rank?: number;
  parentId?: string | null;
  spaceId?: string | null;
  curator?: string | null;
  links?: ReadonlyArray<AgendaLink>;
  localFlag?: boolean;
}

/** Fields an agent may not overwrite on a user-edited item unless it passes `force: true`. */
export const AGENDA_PROTECTED_FIELDS: ReadonlySet<keyof AgendaChanges> = new Set([
  "title",
  "status",
  "priority",
  "rank",
  "horizon",
  "parentId",
]);

export interface AgendaServiceApi {
  readonly revision: () => number;
  readonly getSummary: (ctx: AgendaLiveContext, opts?: AgendaViewOptions) => AgendaSummary;
  readonly getItem: (ref: string, ctx: AgendaLiveContext) => AgendaItem | null;
  /** Resolve the existing item an upsert would modify (same precedence and errors as `upsert`). */
  readonly findUpsertTarget: (
    req: Pick<AgendaUpsertRequest, "id" | "sourceRef">,
    ctx: AgendaLiveContext
  ) =>
    | { readonly ok: true; readonly item: AgendaItem | null }
    | { readonly ok: false; readonly status: 400 | 403 | 404 | 409; readonly error: string };
  /** Live sealed workspace ids. */
  readonly privateWorkspaceIds: (ctx: AgendaLiveContext) => ReadonlySet<string>;
  /** Fail closed: sealed, or not a live Space right now. */
  readonly isWorkspacePrivate: (workspaceId: string, ctx: AgendaLiveContext) => boolean;
  /** The item plus its sub-tasks (what a dismiss or delete cascades to). */
  readonly getFamily: (ref: string, ctx: AgendaLiveContext) => AgendaItem[];
  readonly upsert: (req: AgendaUpsertRequest, ctx: AgendaLiveContext, caller: AgendaCaller) => AgendaMutationResult;
  readonly patch: (
    ref: string,
    req: AgendaPatchRequest,
    ctx: AgendaLiveContext,
    caller: AgendaCaller
  ) => AgendaMutationResult;
  readonly remove: (
    ref: string,
    opts: { readonly hard?: boolean },
    ctx: AgendaLiveContext,
    caller: AgendaCaller
  ) => AgendaMutationResult;
  readonly reconcile: (req: AgendaReconcileRequest, ctx: AgendaLiveContext) => AgendaReconcileResult;
  /**
   * A Space was settled as finished: its untouched agent items are done. Returns how many changed.
   * `lockedCtx` is given for a locked remote caller, and then no item hidden from them changes.
   */
  readonly completeForSpace: (workspaceId: string, lockedCtx?: AgendaLiveContext) => number;
  /** Desk 1.5.x bridge: today's objectives as legacy review-queue items. */
  readonly reviewQueueItems: (
    ctx: AgendaLiveContext,
    opts?: { readonly includeDismissed?: boolean }
  ) => ReviewQueueItem[];
  /** True only for items the 1.5.x review-queue bridge projects (today's non-snoozed objectives). */
  readonly isBridgedItem: (id: string, ctx: AgendaLiveContext) => boolean;
  /** One-time migration of a legacy `review-queue.json` manual item (keeps its id). */
  readonly importLegacyManualItem: (item: ReviewQueueItem) => boolean;
}

/** Internal engine shared with `agendaReconcile.ts`. */
export interface AgendaEngine {
  readonly store: AgendaStoreApi;
  readonly now: () => string;
  readonly validateChanges: (
    req: Omit<AgendaPatchRequest, "parent" | "dismissed" | "actor" | "force">,
    ctx: AgendaLiveContext
  ) => AgendaChanges;
  readonly applyUpsert: (
    existing: AgendaRow | null,
    changes: AgendaChanges,
    caller: AgendaCaller,
    meta: { readonly sourceRef: string | null },
    ctx: AgendaLiveContext
  ) => { row: AgendaRow; created: boolean; changed: boolean; protectedFields: string[] };
}

/** Report protected fields by their API names. */
const PUBLIC_FIELD_NAMES: Partial<Record<keyof AgendaChanges, string>> = {
  localFlag: "local",
  parentId: "parent",
  spaceId: "space",
};

function legacySubtitle(raw: string | null | undefined): string | null {
  try {
    return raw ? cleanLine("Subtitle", raw, 300, false) : null;
  } catch {
    return null;
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

export function createAgendaService(opts: {
  readonly store?: AgendaStoreApi;
  readonly homeDir?: string;
  readonly privatePathPatterns?: ReadonlyArray<string>;
  readonly clock?: () => number;
} = {}): AgendaServiceApi {
  const store = opts.store ?? createAgendaStore(null);
  const clock = opts.clock ?? Date.now;
  const policy: AgendaValidationPolicy = { homeDir: opts.homeDir ?? os.homedir() };
  // File links matching the user's privacy.privatePathPatterns make an item local, evaluated live on every
  // projection (so `local: false` can never un-hide one). Classification (which may resolve symlinks) is
  // cached per path for the process lifetime; patterns only change with a restart.
  const patterns = opts.privatePathPatterns ?? [];
  const filePrivateCache = new Map<string, boolean>();
  const filePrivate = (target: string): boolean => {
    const hit = filePrivateCache.get(target);
    if (hit !== undefined) return hit;
    const result = isPrivatePath(target, { privatePathPatterns: patterns });
    if (filePrivateCache.size >= 20_000) filePrivateCache.clear();
    filePrivateCache.set(target, result);
    return result;
  };
  const filePrivateOrNone = patterns.length > 0 ? filePrivate : undefined;
  const now = () => new Date(clock()).toISOString();
  const viewOf = (ctx: AgendaLiveContext): AgendaPrivacyView =>
    buildAgendaPrivacyView(ctx.spaces, privateWorkspaceIdsOf(ctx.spaces), filePrivateOrNone);

  const resolveRow = (ref: string): AgendaRow | null => {
    const key = ref.trim();
    if (!key) return null;
    return store.get(key) ?? store.getBySourceRef(key);
  };

  const validateChanges: AgendaEngine["validateChanges"] = (req, ctx) => {
    const ch: AgendaChanges = {};
    if (req.title !== undefined) ch.title = cleanTitle(req.title);
    if (req.subtitle !== undefined) ch.subtitle = cleanSubtitle(req.subtitle);
    if (req.detailsMarkdown !== undefined) ch.detailsMarkdown = cleanDetails(req.detailsMarkdown);
    if (req.status !== undefined) ch.status = req.status;
    if (req.horizon !== undefined) ch.horizon = req.horizon;
    if (req.priority !== undefined) ch.priority = req.priority;
    if (req.rank !== undefined) ch.rank = req.rank;
    if (req.space !== undefined) ch.spaceId = resolveSpaceRef(req.space, ctx.spaces);
    if (req.curator !== undefined) ch.curator = cleanCurator(req.curator);
    if (req.links !== undefined) ch.links = validateLinks(req.links, policy, ctx.spaces);
    if (req.local !== undefined) ch.localFlag = req.local;
    return ch;
  };

  const resolveParentRef = (ref: string | null | undefined): string | null | undefined => {
    if (ref === undefined) return undefined;
    if (ref === null || !ref.trim()) return null;
    const parent = resolveRow(ref);
    if (!parent) throw new AgendaInputError(404, "Parent objective not found.");
    return parent.id;
  };

  const assertHierarchy = (itemId: string | null, parentId: string | null) => {
    if (parentId === null) return;
    const parent = store.get(parentId);
    if (!parent) throw new AgendaInputError(404, "Parent objective not found.");
    if (parent.id === itemId) throw new AgendaInputError(409, "An item cannot be its own parent.");
    if (parent.parentId !== null) {
      throw new AgendaInputError(409, "Sub-tasks cannot have sub-tasks (maximum depth is 1).");
    }
    if (parent.dismissedAt !== null) {
      throw new AgendaInputError(409, "Parent objective was dismissed; restore it before adding sub-tasks.");
    }
    if (itemId !== null && store.childrenOf(itemId).length > 0) {
      throw new AgendaInputError(409, "An objective with sub-tasks cannot become a sub-task (maximum depth is 1).");
    }
    const siblings = store.childrenOf(parentId).filter((c) => c.id !== itemId).length;
    if (siblings >= AGENDA_MAX_CHILDREN) {
      throw new AgendaInputError(409, `An objective can hold at most ${AGENDA_MAX_CHILDREN} sub-tasks.`);
    }
  };

  const nextRank = (parentId: string | null): number => {
    let max: number | null = null;
    for (const r of store.list()) {
      if (r.parentId === parentId && r.dismissedAt === null && (max === null || r.rank > max)) max = r.rank;
    }
    return max === null ? 0 : Math.min(max + 1, 1_000_000);
  };

  const ensureCapacity = (keepId: string | null) => {
    const rows = store.list();
    if (rows.length < AGENDA_MAX_ROWS) return;
    const nowMs = clock();
    const finished = (r: AgendaRow) => r.dismissedAt !== null || r.status === "done";
    // Never evict a recent tombstone or done sourceRef (agents could then resurrect it), on the row or a child.
    const evictable = (r: AgendaRow) =>
      finished(r) && (r.sourceRef === null || nowMs - (Date.parse(r.updatedAt) || 0) > STALE_PRUNE_MS);
    const candidates = rows
      .filter((r) => r.parentId === null && r.id !== keepId && evictable(r) && store.childrenOf(r.id).every(evictable))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1));
    const victim = candidates[0];
    if (!victim) {
      throw new AgendaInputError(409, `Agenda is full (${AGENDA_MAX_ROWS} items); remove old items first.`);
    }
    store.remove([victim.id, ...store.childrenOf(victim.id).map((c) => c.id)]);
  };

  const applyUpsert: AgendaEngine["applyUpsert"] = (existing, changes, caller, meta, ctx) => {
    const ts = now();
    if (!existing) {
      if (changes.title === undefined) throw new AgendaInputError(400, "Title is required to create an item.");
      const parentId = changes.parentId ?? null;
      assertHierarchy(null, parentId);
      ensureCapacity(parentId);
      const parent = parentId ? store.get(parentId) : null;
      const row: AgendaRow = {
        id: `agd-${crypto.randomBytes(6).toString("hex")}`,
        parentId,
        kind: parentId ? "subtask" : "objective",
        title: changes.title,
        subtitle: changes.subtitle ?? null,
        detailsMarkdown: changes.detailsMarkdown ?? null,
        status: changes.status ?? "open",
        horizon: changes.horizon ?? parent?.horizon ?? "today",
        priority: changes.priority ?? "normal",
        rank: changes.rank ?? nextRank(parentId),
        owner: caller.actor,
        curator: changes.curator ?? (caller.actor === "user" ? "user" : null),
        spaceId: changes.spaceId ?? null,
        links: changes.links ?? [],
        sourceRef: meta.sourceRef,
        userEditedAt: caller.actor === "user" ? ts : null,
        dismissedAt: null,
        localFlag: changes.localFlag ?? false,
        createdAt: ts,
        updatedAt: ts,
      };
      store.put(row);
      return { row, created: true, changed: true, protectedFields: [] };
    }

    const blocked = caller.actor === "agent" && existing.userEditedAt !== null && caller.force !== true;
    const next: Record<string, unknown> = { ...existing };
    const protectedFields: string[] = [];
    let changed = false;
    for (const [key, value] of Object.entries(changes) as Array<[keyof AgendaChanges, unknown]>) {
      if (value === undefined || sameValue(existing[key as keyof AgendaRow], value)) continue;
      const lowersLocal = key === "localFlag" && value === false;
      if (blocked && (AGENDA_PROTECTED_FIELDS.has(key) || lowersLocal)) {
        protectedFields.push(PUBLIC_FIELD_NAMES[key] ?? key);
        continue;
      }
      next[key] = value;
      changed = true;
    }
    if (meta.sourceRef !== null && meta.sourceRef !== existing.sourceRef) {
      if (existing.sourceRef !== null) throw new AgendaInputError(409, "An item's sourceRef cannot be changed.");
      const owner = store.getBySourceRef(meta.sourceRef);
      if (owner && owner.id !== existing.id) throw new AgendaInputError(409, "sourceRef already belongs to another item.");
      next.sourceRef = meta.sourceRef;
      changed = true;
    }
    // An agent may refresh space/links on a user-edited item, but never in a way that un-hides it.
    if (blocked && changed) {
      const view = viewOf(ctx);
      if (isRowLocal(existing, view) && !isRowLocal(next as unknown as AgendaRow, view)) {
        for (const key of ["spaceId", "links"] as const) {
          if (!sameValue(next[key], existing[key])) {
            next[key] = existing[key];
            protectedFields.push(PUBLIC_FIELD_NAMES[key] ?? key);
          }
        }
        changed = Object.keys(next).some(
          (k) => k !== "updatedAt" && !sameValue(next[k], existing[k as keyof AgendaRow])
        );
      }
    }
    if (!changed) return { row: existing, created: false, changed: false, protectedFields };
    const parentId = (next.parentId as string | null) ?? null;
    if (parentId !== existing.parentId) assertHierarchy(existing.id, parentId);
    const row: AgendaRow = {
      ...(next as unknown as AgendaRow),
      kind: parentId ? "subtask" : "objective",
      updatedAt: ts,
      userEditedAt: caller.actor === "user" ? ts : existing.userEditedAt,
    };
    store.put(row);
    return { row, created: false, changed: true, protectedFields };
  };

  const engine: AgendaEngine = { store, now, validateChanges, applyUpsert };

  const fail = (err: unknown): AgendaMutationResult => {
    if (err instanceof AgendaInputError) return { ok: false, status: err.status, error: err.message };
    throw err;
  };

  const ok = (
    row: AgendaRow | null,
    ctx: AgendaLiveContext,
    extra: Partial<Extract<AgendaMutationResult, { ok: true }>> = {}
  ): AgendaMutationResult => ({
    ok: true,
    item: row ? toAgendaItem(row, viewOf(ctx), false) : null,
    created: false,
    changed: false,
    ...extra,
  });

  const familyOf = (row: AgendaRow): AgendaRow[] => [row, ...store.childrenOf(row.id)];

  const setDismissed = (row: AgendaRow, dismissed: boolean, ctx: AgendaLiveContext): AgendaMutationResult => {
    const ts = now();
    if (dismissed) {
      if (row.dismissedAt !== null) return ok(row, ctx);
      store.transaction(() => {
        for (const r of familyOf(row)) {
          if (r.dismissedAt === null) store.put({ ...r, dismissedAt: ts, userEditedAt: ts, updatedAt: ts });
        }
      });
    } else {
      if (row.dismissedAt === null) return ok(row, ctx);
      const parent = row.parentId ? store.get(row.parentId) : null;
      if (parent && parent.dismissedAt !== null) {
        throw new AgendaInputError(409, "Restore the parent objective first.");
      }
      store.transaction(() => {
        for (const r of familyOf(row)) {
          if (r.id === row.id || r.dismissedAt === row.dismissedAt) {
            store.put({ ...r, dismissedAt: null, userEditedAt: ts, updatedAt: ts });
          }
        }
      });
    }
    return ok(store.get(row.id), ctx, { changed: true });
  };

  /** The row an upsert targets: `id` (must exist) wins over `sourceRef`. Shared with the HTTP privacy gate. */
  const findUpsertRow = (req: Pick<AgendaUpsertRequest, "id" | "sourceRef">): AgendaRow | null => {
    if (req.id !== undefined) {
      const id = req.id.trim();
      if (!id) throw new AgendaInputError(400, "id must not be blank.");
      const row = store.get(id);
      if (!row) throw new AgendaInputError(404, "Agenda item not found.");
      return row;
    }
    const sourceRef = cleanSourceRef(req.sourceRef);
    return sourceRef ? store.getBySourceRef(sourceRef) : null;
  };

  const upsert: AgendaServiceApi["upsert"] = (req, ctx, caller) => {
    try {
      const sourceRef = cleanSourceRef(req.sourceRef);
      const existing = findUpsertRow(req);
      if (existing && existing.dismissedAt !== null && caller.actor === "agent") {
        return ok(existing, ctx, { skippedTombstoned: true });
      }
      const changes = validateChanges(req, ctx);
      const parentId = resolveParentRef(req.parent);
      if (parentId !== undefined) changes.parentId = parentId;
      if (!existing && parentId) {
        const parent = store.get(parentId);
        if (parent?.dismissedAt && caller.actor === "agent") {
          return { ok: false, status: 409, error: "Parent objective was dismissed.", skippedTombstoned: true };
        }
      }
      const res = store.transaction(() => {
        if (existing && existing.dismissedAt !== null) setDismissed(existing, false, ctx);
        return applyUpsert(existing ? store.get(existing.id) : null, changes, caller, { sourceRef }, ctx);
      });
      return ok(res.row, ctx, {
        created: res.created,
        changed: res.changed || Boolean(existing?.dismissedAt),
        ...(res.protectedFields.length > 0
          ? { skippedByUserOverride: true, protectedFields: res.protectedFields }
          : {}),
      });
    } catch (err) {
      return fail(err);
    }
  };

  const patch: AgendaServiceApi["patch"] = (ref, req, ctx, caller) => {
    try {
      const row = resolveRow(ref);
      if (!row) return { ok: false, status: 404, error: "Agenda item not found." };
      if (req.dismissed !== undefined && caller.actor !== "user") {
        return { ok: false, status: 403, error: "Only human callers can dismiss or restore agenda items." };
      }
      if (row.dismissedAt !== null && caller.actor === "agent") return ok(row, ctx, { skippedTombstoned: true });
      const changes = validateChanges(req, ctx);
      const parentId = resolveParentRef(req.parent);
      if (parentId !== undefined) changes.parentId = parentId;
      return store.transaction(() => {
        let restored = false;
        if (req.dismissed === false && row.dismissedAt !== null) {
          setDismissed(row, false, ctx);
          restored = true;
        }
        const res = applyUpsert(store.get(row.id), changes, caller, { sourceRef: null }, ctx);
        const dismissing = req.dismissed === true && store.get(row.id)!.dismissedAt === null;
        if (dismissing) setDismissed(store.get(row.id)!, true, ctx);
        return ok(store.get(row.id), ctx, {
          changed: res.changed || restored || dismissing,
          ...(res.protectedFields.length > 0
            ? { skippedByUserOverride: true, protectedFields: res.protectedFields }
            : {}),
        });
      });
    } catch (err) {
      return fail(err);
    }
  };

  const remove: AgendaServiceApi["remove"] = (ref, removeOpts, ctx, caller) => {
    try {
      const row = resolveRow(ref);
      if (!row) return { ok: false, status: 404, error: "Agenda item not found." };
      const family = familyOf(row);
      if (caller.actor === "user") {
        if (removeOpts.hard !== true) return setDismissed(row, true, ctx);
        const ids = family.map((r) => r.id);
        store.transaction(() => store.remove(ids));
        return ok(null, ctx, { changed: true, removedIds: ids });
      }
      if (family.some((r) => r.dismissedAt !== null)) {
        return {
          ok: false,
          status: 409,
          error: "A dismissed item is a tombstone; only a human can delete it.",
          skippedTombstoned: true,
        };
      }
      if (family.some((r) => r.userEditedAt !== null) && caller.force !== true) {
        return {
          ok: false,
          status: 409,
          error: "The user edited this item (or a sub-task); pass force to remove it.",
          skippedByUserOverride: true,
        };
      }
      const ids = family.map((r) => r.id);
      store.transaction(() => store.remove(ids));
      return ok(null, ctx, { changed: true, removedIds: ids });
    } catch (err) {
      return fail(err);
    }
  };

  let memo: { key: string; summary: AgendaSummary } | null = null;
  const getSummary: AgendaServiceApi["getSummary"] = (ctx, viewOpts = {}) => {
    const view = viewOf(ctx);
    const key = [
      store.revision(),
      viewOpts.compact ? 1 : 0,
      viewOpts.includeDone ? 1 : 0,
      viewOpts.includeDismissed ? 1 : 0,
      [...view.labels].map(([id, label]) => `${id}=${label}`).join("\u0001"),
      [...view.privateIds].sort().join(","),
    ].join("\u0002");
    if (memo && memo.key === key) return memo.summary;
    const summary = buildAgendaSummary(store.list(), view, viewOpts);
    memo = { key, summary };
    return summary;
  };

  const importLegacyManualItem: AgendaServiceApi["importLegacyManualItem"] = (item) => {
    if (store.get(item.id)) return false;
    const ts = Number.isFinite(Date.parse(item.updatedAt)) ? item.updatedAt : now();
    let links: AgendaLink[] = [];
    try {
      // Same normalization + sealed-path check as any agenda file link; a bad legacy path is dropped.
      if (item.linkPath) links = validateLinks([{ kind: "file", target: item.linkPath }], policy, []);
    } catch {
      links = [];
    }
    let title: string;
    try {
      title = cleanTitle(item.title);
    } catch {
      return false;
    }
    store.put({
      id: item.id,
      parentId: null,
      kind: "objective",
      title,
      subtitle: legacySubtitle(item.subtitle),
      detailsMarkdown: null,
      status: item.status === "done" ? "done" : "open",
      horizon: "today",
      priority: item.priority === "high" ? "high" : "normal",
      rank: nextRank(null),
      owner: "user",
      curator: "user",
      spaceId: item.spaceId ?? null,
      links,
      sourceRef: null,
      userEditedAt: ts,
      dismissedAt: item.status === "dismissed" ? ts : null,
      localFlag: item.local === true,
      createdAt: ts,
      updatedAt: ts,
    });
    return true;
  };

  return {
    revision: () => store.revision(),
    getSummary,
    getItem: (ref, ctx) => {
      const row = resolveRow(ref);
      return row ? toAgendaItem(row, viewOf(ctx), false) : null;
    },
    findUpsertTarget: (req, ctx) => {
      try {
        const row = findUpsertRow(req);
        return { ok: true, item: row ? toAgendaItem(row, viewOf(ctx), false) : null };
      } catch (err) {
        if (err instanceof AgendaInputError) return { ok: false, status: err.status, error: err.message };
        throw err;
      }
    },
    privateWorkspaceIds: (ctx) => viewOf(ctx).privateIds,
    isWorkspacePrivate: (workspaceId, ctx) => isWorkspacePrivate(viewOf(ctx), workspaceId),
    getFamily: (ref, ctx) => {
      const row = resolveRow(ref);
      if (!row) return [];
      const view = viewOf(ctx);
      return familyOf(row).map((r) => toAgendaItem(r, view, false));
    },
    upsert,
    patch,
    remove,
    reconcile: (req, ctx) => {
      try {
        return { ok: true, ...reconcileAgenda(engine, req, ctx) };
      } catch (err) {
        if (err instanceof AgendaInputError) return { ok: false, status: err.status, error: err.message };
        throw err;
      }
    },
    completeForSpace: (workspaceId, lockedCtx) => {
      const view = lockedCtx && viewOf(lockedCtx);
      // As the Agenda routes hide them: the item itself, or the objective above it.
      const hidden = (row: AgendaRow): boolean => {
        const parent = row.parentId ? store.get(row.parentId) : null;
        return view !== undefined && (isRowLocal(row, view) || (parent !== null && isRowLocal(parent, view)));
      };
      return completeSpaceItems(store, workspaceId, now(), hidden);
    },
    reviewQueueItems: (ctx, rqOpts = {}) =>
      projectAgendaToReviewQueue(store.list(), viewOf(ctx), clock(), rqOpts.includeDismissed === true),
    isBridgedItem: (id, ctx) =>
      store.get(id) !== null &&
      projectAgendaToReviewQueue(store.list(), viewOf(ctx), clock(), true).some((i) => i.id === id),
    importLegacyManualItem,
  };
}
