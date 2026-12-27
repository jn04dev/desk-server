import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MemoryProvider } from "@desk-v2/schema";
import { digestText, extendDigest, type Digest } from "./digest.js";
import type { MemoryChunk } from "./extract.js";
import type { TranscriptSource } from "./sources.js";

export interface MemoryDoc {
  readonly id: string;
  readonly provider: MemoryProvider;
  readonly sessionId: string;
  readonly subagent: boolean;
  readonly sourcePath: string;
  readonly sourcePresent: boolean;
  readonly inode: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** How far the text has been read, and the file state at that read. */
  readonly readOffset: number;
  readonly readSize: number;
  readonly readMtimeMs: number;
  readonly readInode: string;
  readonly cwd: string;
  readonly digest: Digest;
  readonly startedAt: string | null;
  readonly sealed: boolean;
  /** Full text dropped for the warm cap; the digest is still searchable. */
  readonly warmEvicted: boolean;
  /** Archive file, relative to the archive folder. */
  readonly coldPath: string | null;
  readonly coldStore: string | null;
  readonly coldBytes: number;
  readonly coldSourceSize: number;
  readonly coldSourceMtimeMs: number;
  /** Removed for the cold cap, so it is not archived again. */
  readonly coldPruned: boolean;
  /**
   * Where this file stands against the privacy rules in force: `due` while it has not been read as it
   * is now, or after the rules changed, and `unverifiable` when the only copy left cannot prove what
   * was indexed.
   */
  readonly check: "done" | "due" | "unverifiable";
}

export interface MemoryMatch {
  readonly docId: string;
  readonly snippet: string;
}

const DDL = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS docs (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL, subagent INTEGER NOT NULL,
    source_path TEXT NOT NULL, source_present INTEGER NOT NULL DEFAULT 1,
    inode TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL,
    read_offset INTEGER NOT NULL DEFAULT 0, read_size INTEGER NOT NULL DEFAULT 0,
    read_mtime_ms INTEGER NOT NULL DEFAULT 0, read_inode TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
    decisions TEXT NOT NULL DEFAULT '[]', started_at TEXT,
    sealed INTEGER NOT NULL DEFAULT 0, warm_evicted INTEGER NOT NULL DEFAULT 0,
    cold_path TEXT, cold_store TEXT, cold_bytes INTEGER NOT NULL DEFAULT 0,
    cold_source_size INTEGER NOT NULL DEFAULT 0, cold_source_mtime_ms INTEGER NOT NULL DEFAULT 0,
    cold_pruned INTEGER NOT NULL DEFAULT 0,
    unchecked INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS chunks (
    id INTEGER PRIMARY KEY, doc_id TEXT NOT NULL, role TEXT NOT NULL, at TEXT NOT NULL, text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id, role);
  CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    text, content='chunks', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER IF NOT EXISTS chunks_insert AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS chunks_delete AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
`;

type Row = Record<string, unknown>;

const PRIVACY_META = "privacy_rules";
const MERGE_PAGES = 200;

function toDoc(row: Row): MemoryDoc {
  let decisions: string[] = [];
  try {
    decisions = JSON.parse(String(row.decisions)) as string[];
  } catch {
    // a damaged digest only loses its decision lines
  }
  return {
    id: String(row.id),
    provider: row.provider as MemoryProvider,
    sessionId: String(row.session_id),
    subagent: row.subagent === 1,
    sourcePath: String(row.source_path),
    sourcePresent: row.source_present === 1,
    inode: String(row.inode),
    size: Number(row.size),
    mtimeMs: Number(row.mtime_ms),
    readOffset: Number(row.read_offset),
    readSize: Number(row.read_size),
    readMtimeMs: Number(row.read_mtime_ms),
    readInode: String(row.read_inode),
    cwd: String(row.cwd),
    digest: { title: String(row.title), summary: String(row.summary), decisions },
    startedAt: row.started_at === null ? null : String(row.started_at),
    sealed: row.sealed === 1,
    warmEvicted: row.warm_evicted === 1,
    coldPath: row.cold_path === null ? null : String(row.cold_path),
    coldStore: row.cold_store === null ? null : String(row.cold_store),
    coldBytes: Number(row.cold_bytes),
    coldSourceSize: Number(row.cold_source_size),
    coldSourceMtimeMs: Number(row.cold_source_mtime_ms),
    coldPruned: row.cold_pruned === 1,
    check: row.unchecked === 1 ? "due" : row.unchecked === 2 ? "unverifiable" : "done",
  };
}

export function createMemoryStore(dbPath: string) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  // auto_vacuum only takes effect before the first table exists; it lets an eviction shrink the file.
  db.exec("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  db.exec(DDL);
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // not created yet, or the filesystem has no modes
    }
  }

  const statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const sql = (text: string) => {
    let statement = statements.get(text);
    if (!statement) {
      statement = db.prepare(text);
      statements.set(text, statement);
    }
    return statement;
  };
  const transaction = <T>(work: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  const getDoc = (id: string): MemoryDoc | null => {
    const row = sql("SELECT * FROM docs WHERE id = ?").get(id) as Row | undefined;
    return row ? toDoc(row) : null;
  };
  const writeDigest = (id: string, digest: Digest): void => {
    sql("UPDATE docs SET title = ?, summary = ?, decisions = ? WHERE id = ?").run(
      digest.title,
      digest.summary,
      JSON.stringify(digest.decisions),
      id
    );
    sql("DELETE FROM chunks WHERE doc_id = ? AND role = 'digest'").run(id);
    const text = digestText(digest);
    if (text) sql("INSERT INTO chunks (doc_id, role, at, text) VALUES (?, 'digest', '', ?)").run(id, text);
  };

  return {
    getDoc,
    listDocs: (): MemoryDoc[] => (sql("SELECT * FROM docs").all() as Row[]).map(toDoc),

    /** Records what discovery sees on disk now. */
    recordSources(sources: ReadonlyArray<TranscriptSource>): void {
      transaction(() => {
        sql("UPDATE docs SET source_present = 0").run();
        for (const s of sources) {
          sql(
            `INSERT INTO docs (id, provider, session_id, subagent, source_path, inode, size, mtime_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET source_path = excluded.source_path, inode = excluded.inode,
               size = excluded.size, mtime_ms = excluded.mtime_ms, source_present = 1,
               unchecked = CASE WHEN read_size = excluded.size AND read_mtime_ms = excluded.mtime_ms
                 AND read_inode = excluded.inode THEN unchecked ELSE 1 END`
          ).run(s.id, s.provider, s.sessionId, s.subagent ? 1 : 0, s.path, s.inode, s.size, s.mtimeMs);
        }
      });
    },

    /** Drops the indexed text and digest before a transcript is read again from the start. */
    resetText(id: string): void {
      transaction(() => {
        sql("DELETE FROM chunks WHERE doc_id = ?").run(id);
        sql(
          `UPDATE docs SET read_offset = 0, title = '', summary = '', decisions = '[]', started_at = NULL,
             warm_evicted = 0 WHERE id = ?`
        ).run(id);
      });
    },

    /** Stores newly read text and how far it was read, in one transaction. */
    appendText(
      id: string,
      chunks: ReadonlyArray<MemoryChunk>,
      read: { offset: number; cwd: string | null }
    ): void {
      transaction(() => {
        const doc = getDoc(id);
        if (!doc) return;
        for (const c of chunks) {
          sql("INSERT INTO chunks (doc_id, role, at, text) VALUES (?, ?, ?, ?)").run(id, c.role, c.at, c.text);
        }
        if (chunks.length > 0) writeDigest(id, extendDigest(doc.digest, chunks));
        sql(
          `UPDATE docs SET read_offset = ?, cwd = CASE WHEN cwd = '' THEN ? ELSE cwd END,
             started_at = COALESCE(started_at, ?) WHERE id = ?`
        ).run(read.offset, read.cwd ?? "", chunks[0]?.at ?? null, id);
      });
    },

    /** Records how far a file was read, and whether what is on disk cleared it. */
    finishRead(id: string, seen: { size: number; mtimeMs: number; inode: string }, cleared: boolean): void {
      sql("UPDATE docs SET read_size = ?, read_mtime_ms = ?, read_inode = ?, unchecked = ? WHERE id = ?").run(
        seen.size,
        seen.mtimeMs,
        seen.inode,
        cleared ? 0 : 1,
        id
      );
    },

    /** A sealed session keeps no text at all. */
    seal(id: string): void {
      transaction(() => {
        sql("DELETE FROM chunks WHERE doc_id = ?").run(id);
        sql(
          `UPDATE docs SET sealed = 1, cwd = '', title = '', summary = '', decisions = '[]',
             started_at = NULL, read_offset = 0 WHERE id = ?`
        ).run(id);
      });
    },

    /**
     * Records the privacy rules in force. When they changed, every session is left out of search and
     * the archive until it has been checked again, from its original or from Desk's copy.
     */
    adoptPrivacyRules(fingerprint: string): void {
      transaction(() => {
        const row = sql("SELECT value FROM meta WHERE key = ?").get(PRIVACY_META) as Row | undefined;
        if (row && String(row.value) === fingerprint) return;
        sql("UPDATE docs SET read_size = 0, read_inode = '', unchecked = 1 WHERE sealed = 0").run();
        sql("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
          PRIVACY_META,
          fingerprint
        );
      });
    },

    /** For a file with no original left, after its archived copy showed nothing sealed. */
    markRechecked(id: string, verified: boolean): void {
      sql("UPDATE docs SET unchecked = ? WHERE id = ?").run(verified ? 0 : 2, id);
    },

    evictText(id: string): void {
      transaction(() => {
        sql("DELETE FROM chunks WHERE doc_id = ? AND role != 'digest'").run(id);
        sql("UPDATE docs SET warm_evicted = 1 WHERE id = ?").run(id);
      });
    },

    /** After a raised warm cap, evicted sessions that still have a source are read again. */
    restoreEvicted(): void {
      sql("UPDATE docs SET read_size = 0, read_offset = 0 WHERE warm_evicted = 1 AND source_present = 1").run();
    },

    markCold(
      id: string,
      cold: { path: string; storeId: string; bytes: number; sourceSize: number; sourceMtimeMs: number }
    ): void {
      sql(
        `UPDATE docs SET cold_path = ?, cold_store = ?, cold_bytes = ?, cold_source_size = ?,
           cold_source_mtime_ms = ?, cold_pruned = 0 WHERE id = ?`
      ).run(cold.path, cold.storeId, cold.bytes, cold.sourceSize, cold.sourceMtimeMs, id);
    },

    /** A pruned session keeps the size and time it was archived at, so only new content brings it back. */
    clearCold(id: string, pruned: boolean): void {
      sql(
        `UPDATE docs SET cold_path = NULL, cold_store = NULL, cold_bytes = 0, cold_pruned = ?,
           cold_source_size = CASE WHEN ? THEN cold_source_size ELSE 0 END,
           cold_source_mtime_ms = CASE WHEN ? THEN cold_source_mtime_ms ELSE 0 END
         WHERE id = ?`
      ).run(pruned ? 1 : 0, pruned ? 1 : 0, pruned ? 1 : 0, id);
    },

    /** After a raised cold cap, removed sessions that still have a source may be archived again. */
    restorePruned(): void {
      sql("UPDATE docs SET cold_pruned = 0").run();
    },

    /** Bytes the index really uses. */
    sizeBytes(): number {
      const value = (pragma: string) => Number(Object.values(db.prepare(`PRAGMA ${pragma}`).get() as Row)[0]);
      return (value("page_count") - value("freelist_count")) * value("page_size");
    },

    /**
     * Merges away deleted FTS entries and gives the freed pages back to the disk. Done in small steps
     * with the event loop free between them: one `optimize` of a large index would freeze the server.
     */
    async reclaim(): Promise<void> {
      const changes = () => Number((sql("SELECT total_changes() AS n").get() as Row).n);
      const merge = (pages: number) =>
        sql("INSERT INTO chunks_fts(chunks_fts, rank) VALUES ('merge', ?)").run(pages);
      merge(-MERGE_PAGES);
      for (;;) {
        const before = changes();
        merge(MERGE_PAGES);
        if (changes() - before < 2) break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      db.exec("PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);");
    },

    /**
     * Best match per session, best first. `match` is an FTS5 expression built by `ftsQuery`. A session
     * is left out while any of its files is sealed or not cleared.
     */
    search(match: string, provider: MemoryProvider | undefined, limit: number): MemoryMatch[] {
      // With MIN(), SQLite takes `chunk_id` from the row that has the best rank.
      const winners = sql(
        `SELECT c.doc_id AS doc_id, c.id AS chunk_id, MIN(m.rank) AS best
         FROM (SELECT rowid, rank FROM chunks_fts WHERE chunks_fts MATCH ?) m
         JOIN chunks c ON c.id = m.rowid
         JOIN docs d ON d.id = c.doc_id
         WHERE (d.provider, d.session_id) NOT IN
           (SELECT provider, session_id FROM docs WHERE sealed = 1 OR unchecked != 0)
           AND (? IS NULL OR d.provider = ?)
         GROUP BY c.doc_id ORDER BY best LIMIT ?`
      ).all(match, provider ?? null, provider ?? null, limit) as Row[];
      const snippet = sql(
        `SELECT snippet(chunks_fts, 0, '', '', '…', 24) AS snippet
         FROM chunks_fts WHERE chunks_fts MATCH ? AND rowid = ?`
      );
      return winners.map((row) => ({
        docId: String(row.doc_id),
        snippet: String((snippet.get(match, Number(row.chunk_id)) as Row | undefined)?.snippet ?? ""),
      }));
    },

    getMeta(key: string): string | null {
      const row = sql("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
      return row ? String(row.value) : null;
    },

    setMeta(key: string, value: string): void {
      sql("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
        key,
        value
      );
    },

    close: (): void => db.close(),
  };
}

export type MemoryStore = ReturnType<typeof createMemoryStore>;

/**
 * Turns what a person typed into an FTS5 expression that cannot be a syntax error: every word is quoted,
 * all must match, and the last one matches as a prefix. Null when there is no word to search for.
 */
export function ftsQuery(typed: string): string | null {
  const words = typed.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 12);
  if (!words || words.length === 0) return null;
  return words.map((word, i) => (i === words.length - 1 ? `"${word}"*` : `"${word}"`)).join(" ");
}
