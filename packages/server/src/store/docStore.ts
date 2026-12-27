import type { DatabaseSync } from "node:sqlite";
import { Schema } from "effect";

/**
 * Small documents of one kind, one row each, in the shared `desk-v2.db`. All rows are read once at the start
 * and kept in memory; every change is written to disk first and shown only when that worked.
 */
export interface DocStore<T> {
  readonly list: () => ReadonlyArray<T>;
  readonly get: (id: string) => T | undefined;
  /** Throws when it cannot be saved, and then changes nothing. */
  readonly put: (id: string, doc: T) => void;
  readonly remove: (id: string) => boolean;
}

/** `table` is a name from the code, never from a request. Without a `db` everything stays in memory (demo mode). */
export function createDocStore<T, I>(db: DatabaseSync | null, table: string, schema: Schema.Schema<T, I>): DocStore<T> {
  const docs = new Map<string, T>();
  db?.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, doc TEXT NOT NULL)`);
  const encode = Schema.encodeSync(schema);
  const decode = Schema.decodeUnknownSync(schema);
  for (const row of db?.prepare(`SELECT id, doc FROM ${table}`).all() ?? []) {
    const { id, doc } = row as { id: string; doc: string };
    try {
      docs.set(id, decode(JSON.parse(doc)));
    } catch {
      // The row stays on disk for a person to look at. One damaged row must not stop the server.
      console.warn(`[desk-server] ${table}: the row ${id} could not be read and is left out.`);
    }
  }
  const upsert = db?.prepare(
    `INSERT INTO ${table} (id, doc) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET doc = excluded.doc`
  );
  const del = db?.prepare(`DELETE FROM ${table} WHERE id = ?`);
  return {
    list: () => [...docs.values()],
    get: (id) => docs.get(id),
    put(id, doc) {
      upsert?.run(id, JSON.stringify(encode(doc)));
      docs.set(id, doc);
    },
    remove(id) {
      if (!docs.has(id)) return false;
      del?.run(id);
      return docs.delete(id);
    },
  };
}
