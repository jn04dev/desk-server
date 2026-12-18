import type { DatabaseSync, StatementSync } from "node:sqlite";
import type {
  AgendaHorizon,
  AgendaItemKind,
  AgendaItemStatus,
  AgendaLink,
  AgendaOwner,
  AgendaPriority,
} from "@desk-v2/schema";

/**
 * Agenda v2 persistence inside the existing `desk-v2.db` SQLite WAL file (table `agenda_items`).
 *
 * Every row is loaded once at startup into an in-memory cache; mutations write through to SQLite.
 * Snapshot refreshes therefore read the agenda with zero disk I/O and no polling timer.
 */

export interface AgendaRow {
  readonly id: string;
  readonly parentId: string | null;
  readonly kind: AgendaItemKind;
  readonly title: string;
  readonly subtitle: string | null;
  readonly detailsMarkdown: string | null;
  readonly status: AgendaItemStatus;
  readonly horizon: AgendaHorizon;
  readonly priority: AgendaPriority;
  readonly rank: number;
  readonly owner: AgendaOwner;
  readonly curator: string | null;
  readonly spaceId: string | null;
  readonly links: ReadonlyArray<AgendaLink>;
  readonly sourceRef: string | null;
  readonly userEditedAt: string | null;
  readonly dismissedAt: string | null;
  /** Explicit private-to-this-Mac flag (set by the caller or carried over from a legacy local item). */
  readonly localFlag: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgendaStoreApi {
  /** Monotonic counter bumped on every committed change (cheap memo key for summaries). */
  readonly revision: () => number;
  readonly list: () => ReadonlyArray<AgendaRow>;
  readonly get: (id: string) => AgendaRow | null;
  readonly getBySourceRef: (sourceRef: string) => AgendaRow | null;
  readonly childrenOf: (parentId: string) => ReadonlyArray<AgendaRow>;
  readonly put: (row: AgendaRow) => void;
  readonly remove: (ids: ReadonlyArray<string>) => void;
  /** Run `fn` atomically: SQLite `BEGIN IMMEDIATE`/`COMMIT`, cache restored on failure. */
  readonly transaction: <T>(fn: () => T) => T;
}

const AGENDA_DDL = `
  CREATE TABLE IF NOT EXISTS agenda_items (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    subtitle TEXT,
    details_markdown TEXT,
    status TEXT NOT NULL,
    horizon TEXT NOT NULL,
    priority TEXT NOT NULL,
    rank INTEGER NOT NULL,
    owner TEXT NOT NULL,
    curator TEXT,
    space_id TEXT,
    links_json TEXT NOT NULL DEFAULT '[]',
    source_ref TEXT,
    user_edited_at TEXT,
    dismissed_at TEXT,
    local_flag INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_agenda_source_ref ON agenda_items(source_ref) WHERE source_ref IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_agenda_parent ON agenda_items(parent_id);
  CREATE INDEX IF NOT EXISTS idx_agenda_status ON agenda_items(status);
`;

const COLUMNS =
  "id, parent_id, kind, title, subtitle, details_markdown, status, horizon, priority, rank, owner, curator, space_id, links_json, source_ref, user_edited_at, dismissed_at, local_flag, created_at, updated_at";

const STATUSES: ReadonlySet<string> = new Set(["open", "in_progress", "waiting", "done", "snoozed"]);
const HORIZONS: ReadonlySet<string> = new Set(["today", "this_week", "later"]);
const LINK_KINDS: ReadonlySet<string> = new Set(["file", "url", "linear", "space"]);

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function parseLinks(raw: unknown): AgendaLink[] {
  if (typeof raw !== "string") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: AgendaLink[] = [];
  for (const l of parsed) {
    if (!l || typeof l !== "object") continue;
    const r = l as Record<string, unknown>;
    const id = str(r.id);
    const label = str(r.label);
    const kind = str(r.kind);
    const target = str(r.target);
    if (!id || label === null || !kind || !LINK_KINDS.has(kind) || !target) continue;
    out.push({ id, label, kind: kind as AgendaLink["kind"], target });
  }
  return out;
}

/** Defensive row decode: a corrupt row is skipped rather than crashing the server. */
export function decodeAgendaRow(r: Record<string, unknown>): AgendaRow | null {
  const id = str(r.id);
  const title = str(r.title);
  const status = str(r.status);
  const horizon = str(r.horizon);
  const createdAt = str(r.created_at);
  const updatedAt = str(r.updated_at);
  if (!id || !title || !status || !STATUSES.has(status) || !horizon || !HORIZONS.has(horizon)) return null;
  if (!createdAt || !updatedAt) return null;
  const parentId = str(r.parent_id);
  const rank = Number(r.rank);
  return {
    id,
    parentId,
    kind: parentId ? "subtask" : "objective",
    title,
    subtitle: str(r.subtitle),
    detailsMarkdown: str(r.details_markdown),
    status: status as AgendaItemStatus,
    horizon: horizon as AgendaHorizon,
    priority: r.priority === "high" ? "high" : "normal",
    rank: Number.isFinite(rank) ? Math.trunc(rank) : 0,
    owner: r.owner === "user" ? "user" : "agent",
    curator: str(r.curator),
    spaceId: str(r.space_id),
    links: parseLinks(r.links_json),
    sourceRef: str(r.source_ref),
    userEditedAt: str(r.user_edited_at),
    dismissedAt: str(r.dismissed_at),
    localFlag: Number(r.local_flag) === 1,
    createdAt,
    updatedAt,
  };
}

function rowParams(row: AgendaRow): Array<string | number | null> {
  return [
    row.id,
    row.parentId,
    row.kind,
    row.title,
    row.subtitle,
    row.detailsMarkdown,
    row.status,
    row.horizon,
    row.priority,
    row.rank,
    row.owner,
    row.curator,
    row.spaceId,
    JSON.stringify(row.links),
    row.sourceRef,
    row.userEditedAt,
    row.dismissedAt,
    row.localFlag ? 1 : 0,
    row.createdAt,
    row.updatedAt,
  ];
}

/**
 * Create the agenda store on the shared `desk-v2.db` handle. Pass `null` for a memory-only store
 * (demo fixture mode or tests without SQLite).
 */
export function createAgendaStore(db: DatabaseSync | null): AgendaStoreApi {
  const cache = new Map<string, AgendaRow>();
  const bySourceRef = new Map<string, string>();
  let revision = 0;
  let inTransaction = false;
  let wroteInTransaction = false;
  const bump = () => {
    if (inTransaction) wroteInTransaction = true;
    else revision++;
  };

  let upsertStmt: StatementSync | null = null;
  let deleteStmt: StatementSync | null = null;

  const indexRow = (row: AgendaRow) => {
    cache.set(row.id, row);
    if (row.sourceRef) bySourceRef.set(row.sourceRef, row.id);
  };

  const loadAll = () => {
    cache.clear();
    bySourceRef.clear();
    if (!db) return;
    const rows = db.prepare(`SELECT ${COLUMNS} FROM agenda_items`).all() as Array<Record<string, unknown>>;
    for (const raw of rows) {
      const row = decodeAgendaRow(raw);
      if (row) indexRow(row);
    }
  };

  if (db) {
    db.exec(AGENDA_DDL);
    upsertStmt = db.prepare(
      `INSERT INTO agenda_items (${COLUMNS}) VALUES (${COLUMNS.split(",").map(() => "?").join(", ")})
       ON CONFLICT(id) DO UPDATE SET parent_id = excluded.parent_id, kind = excluded.kind, title = excluded.title,
         subtitle = excluded.subtitle, details_markdown = excluded.details_markdown, status = excluded.status,
         horizon = excluded.horizon, priority = excluded.priority, rank = excluded.rank, owner = excluded.owner,
         curator = excluded.curator, space_id = excluded.space_id, links_json = excluded.links_json,
         source_ref = excluded.source_ref, user_edited_at = excluded.user_edited_at,
         dismissed_at = excluded.dismissed_at, local_flag = excluded.local_flag,
         created_at = excluded.created_at, updated_at = excluded.updated_at`
    );
    deleteStmt = db.prepare("DELETE FROM agenda_items WHERE id = ?");
    loadAll();
  }

  const put = (row: AgendaRow) => {
    const prev = cache.get(row.id);
    upsertStmt?.run(...rowParams(row));
    if (prev?.sourceRef && prev.sourceRef !== row.sourceRef) bySourceRef.delete(prev.sourceRef);
    indexRow(row);
    bump();
  };

  const remove = (ids: ReadonlyArray<string>) => {
    for (const id of ids) {
      const prev = cache.get(id);
      if (!prev) continue;
      deleteStmt?.run(id);
      cache.delete(id);
      if (prev.sourceRef) bySourceRef.delete(prev.sourceRef);
    }
    bump();
  };

  const transaction = <T>(fn: () => T): T => {
    if (inTransaction) return fn();
    const snapshot = new Map(cache);
    db?.exec("BEGIN IMMEDIATE"); // throws before any state changes if the database is busy
    inTransaction = true;
    try {
      const out = fn();
      db?.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        db?.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      cache.clear();
      bySourceRef.clear();
      for (const row of snapshot.values()) indexRow(row);
      throw err;
    } finally {
      inTransaction = false;
      // Only a transaction that wrote invalidates the memoized summary.
      if (wroteInTransaction) revision++;
      wroteInTransaction = false;
    }
  };

  return {
    revision: () => revision,
    list: () => Array.from(cache.values()),
    get: (id) => cache.get(id) ?? null,
    getBySourceRef: (sourceRef) => {
      const id = bySourceRef.get(sourceRef);
      return id ? cache.get(id) ?? null : null;
    },
    childrenOf: (parentId) => {
      const out: AgendaRow[] = [];
      for (const row of cache.values()) if (row.parentId === parentId) out.push(row);
      return out;
    },
    put,
    remove,
    transaction,
  };
}
