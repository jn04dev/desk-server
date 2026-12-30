import type { AgendaRow, AgendaStoreApi } from "./agendaStore.js";

/**
 * What a finished Space leaves done. Only items an agent made and no person has touched change; a human
 * edit or a dismissal always wins.
 */

const ACTIVE: ReadonlySet<AgendaRow["status"]> = new Set(["open", "in_progress", "waiting"]);

const agentsOwn = (row: AgendaRow): boolean => row.owner === "agent" && row.userEditedAt === null;
const live = (row: AgendaRow): boolean => row.dismissedAt === null && ACTIVE.has(row.status);

/**
 * Returns how many items it marked done. `hidden` names what the person who settled may not see: a locked
 * remote caller changes no such item by settling a Space either.
 */
export function completeSpaceItems(
  store: AgendaStoreApi,
  workspaceId: string,
  now: string,
  hidden: (row: AgendaRow) => boolean = () => false
): number {
  if (!workspaceId) return 0;
  const finished = store.list().filter(
    (row) =>
      row.spaceId === workspaceId &&
      agentsOwn(row) &&
      live(row) &&
      !hidden(row) &&
      // A done objective is folded away, which would hide a person's open sub-task under it.
      !store.childrenOf(row.id).some((child) => live(child) && !agentsOwn(child))
  );
  if (finished.length === 0) return 0;
  store.transaction(() => {
    for (const row of finished) store.put({ ...row, status: "done", updatedAt: now });
  });
  return finished.length;
}
