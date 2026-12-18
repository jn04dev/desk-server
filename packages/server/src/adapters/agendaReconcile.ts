import { AGENDA_MAX_RECONCILE_ITEMS, type AgendaReconcileRequest } from "@desk-v2/schema";
import type { AgendaChanges, AgendaEngine, AgendaLiveContext } from "./agendaService.js";
import type { AgendaRow } from "./agendaStore.js";
import { AgendaInputError, cleanCurator, cleanSourceRef } from "./agendaValidation.js";

export interface AgendaReconcileCounts {
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly skippedUserEdited: number;
  readonly skippedTombstoned: number;
  readonly skippedConflicts: number;
  readonly pruned: number;
}

interface PlannedItem {
  readonly sourceRef: string;
  readonly parentSourceRef: string | null;
  readonly changes: AgendaChanges;
}

/**
 * Idempotent batch Chief-of-Staff sync. Always runs as `actor: "agent"`:
 * - validates the whole payload first (nothing is written if any item is invalid);
 * - upserts objectives, then sub-tasks, by `sourceRef` inside one SQLite transaction;
 * - never overwrites protected fields of user-edited items (unless `force`) and never resurrects tombstones;
 * - with `pruneMissingAgentItems`, marks this curator's agent-owned, never-user-edited items that are
 *   missing from the payload as `done` (nothing is deleted).
 */
export function reconcileAgenda(
  engine: AgendaEngine,
  req: AgendaReconcileRequest,
  ctx: AgendaLiveContext
): AgendaReconcileCounts {
  const { store } = engine;
  const curator = cleanCurator(req.curator);
  if (!curator) throw new AgendaInputError(400, "curator is required for reconcile.");
  if (req.items.length > AGENDA_MAX_RECONCILE_ITEMS) {
    throw new AgendaInputError(400, `At most ${AGENDA_MAX_RECONCILE_ITEMS} items per reconcile.`);
  }

  const planned: PlannedItem[] = [];
  const payloadParents = new Map<string, string | null>();
  req.items.forEach((item, idx) => {
    try {
      const sourceRef = cleanSourceRef(item.sourceRef);
      if (!sourceRef) throw new AgendaInputError(400, "sourceRef is required.");
      if (payloadParents.has(sourceRef)) throw new AgendaInputError(400, `duplicate sourceRef '${sourceRef}'.`);
      const parentSourceRef = cleanSourceRef(item.parentSourceRef ?? null);
      if (parentSourceRef === sourceRef) throw new AgendaInputError(400, "an item cannot be its own parent.");
      const { sourceRef: _s, parentSourceRef: _p, ...fields } = item;
      const changes = engine.validateChanges(fields, ctx);
      if (changes.title === undefined) throw new AgendaInputError(400, "title is required.");
      changes.curator = curator;
      payloadParents.set(sourceRef, parentSourceRef);
      planned.push({ sourceRef, parentSourceRef, changes });
    } catch (err) {
      if (err instanceof AgendaInputError) {
        throw new AgendaInputError(err.status, `items[${idx}]: ${err.message}`);
      }
      throw err;
    }
  });

  for (const p of planned) {
    if (p.parentSourceRef === null) continue;
    if (payloadParents.has(p.parentSourceRef)) {
      if (payloadParents.get(p.parentSourceRef) !== null) {
        throw new AgendaInputError(400, `'${p.sourceRef}': parent '${p.parentSourceRef}' is itself a sub-task (maximum depth is 1).`);
      }
    } else if (!store.getBySourceRef(p.parentSourceRef)) {
      throw new AgendaInputError(400, `'${p.sourceRef}': parent '${p.parentSourceRef}' not found.`);
    }
    // A stored parent that is now a sub-task (a human reshaped it) is skipped below as a conflict.
  }

  const counts = {
    created: 0,
    updated: 0,
    unchanged: 0,
    skippedUserEdited: 0,
    skippedTombstoned: 0,
    skippedConflicts: 0,
    pruned: 0,
  };
  const caller = { actor: "agent" as const, force: req.force === true };
  const ordered = [
    ...planned.filter((p) => p.parentSourceRef === null),
    ...planned.filter((p) => p.parentSourceRef !== null),
  ];

  const conflicted = new Set<string>();
  store.transaction(() => {
    for (const p of ordered) {
      const existing = store.getBySourceRef(p.sourceRef);
      if (existing && existing.dismissedAt !== null) {
        counts.skippedTombstoned++;
        continue;
      }
      let parentId: string | null = null;
      if (p.parentSourceRef !== null) {
        const parent = store.getBySourceRef(p.parentSourceRef);
        if (conflicted.has(p.parentSourceRef)) {
          counts.skippedConflicts++;
          continue;
        }
        if (!parent || parent.dismissedAt !== null) {
          counts.skippedTombstoned++;
          continue;
        }
        if (parent.parentId !== null) {
          // A human turned the parent into a sub-task; depth 1 forbids nesting under it.
          counts.skippedConflicts++;
          continue;
        }
        parentId = parent.id;
      }
      let res: ReturnType<AgendaEngine["applyUpsert"]>;
      try {
        res = engine.applyUpsert(existing, { ...p.changes, parentId }, caller, { sourceRef: p.sourceRef }, ctx);
      } catch (err) {
        // A hierarchy conflict (objective with sub-tasks cannot be demoted) or a full agenda: applyUpsert
        // throws before writing, so skip this item rather than abort the whole batch.
        if (err instanceof AgendaInputError && err.status === 409) {
          conflicted.add(p.sourceRef);
          counts.skippedConflicts++;
          continue;
        }
        throw err;
      }
      if (res.created) counts.created++;
      else if (res.protectedFields.length > 0) counts.skippedUserEdited++;
      else if (res.changed) counts.updated++;
      else counts.unchanged++;
    }

    if (req.pruneMissingAgentItems === true) {
      const seen = new Set(planned.map((p) => p.sourceRef));
      const ts = engine.now();
      const prunable = (row: AgendaRow) =>
        row.owner === "agent" &&
        row.curator === curator &&
        row.sourceRef !== null &&
        !seen.has(row.sourceRef) &&
        row.userEditedAt === null &&
        row.dismissedAt === null &&
        row.status !== "done";
      const finished = (row: AgendaRow) => row.dismissedAt !== null || row.status === "done";
      // An objective is only closed when every still-active sub-task would be pruned with it, so pruning never
      // hides a user's, another curator's, or a still-listed sub-task under a done objective.
      const victims = store
        .list()
        .filter((row) => prunable(row) && (row.parentId !== null || store.childrenOf(row.id).every((c) => finished(c) || prunable(c))));
      for (const row of victims) {
        store.put({ ...row, status: "done", updatedAt: ts });
        counts.pruned++;
      }
    }
  });
  return counts;
}
