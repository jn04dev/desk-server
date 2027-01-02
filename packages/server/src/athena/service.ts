import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { DeskSnapshot } from "@desk-v2/schema";
import {
  ATHENA_INIT_TABLES_SQL,
  buildBriefPayload,
  isoUtc,
  persistBriefState,
  safeParseJson,
} from "./briefStore.js";
import {
  isAthenaPathDenied,
  parseAthenaHandle,
} from "./queryPlanner.js";
import { isPrivacyVersionCurrent, runRecallQuery, type AthenaLane } from "./recallEngine.js";

const DEFAULT_INDEX_INTERVAL_MS = 5 * 60_000;
const STALE_INDEX_MS = 60 * 60_000;
const START_CARD_THROTTLE_MS = 15_000;
const DEFAULT_OPEN_LINES = 60;
const MAX_OPEN_LINES = 60;

export interface AthenaIndexOptions {
  readonly dataDir?: string;
  readonly dbPath?: string;
  readonly startCardPath?: string;
  readonly metricsPath?: string;
  readonly vaultRoot?: string | null;
  readonly oracleRoot?: string | null;
  readonly indexerScriptPath?: string;
  readonly pythonBin?: string;
  readonly autoIndex?: boolean;
  readonly indexIntervalMs?: number;
  readonly clock?: () => number;
}

export interface AthenaRecallParams {
  readonly q?: string;
  readonly entity?: string;
  readonly detail?: "compact" | "full";
  readonly includeHistory?: boolean;
  readonly lanes?: ReadonlyArray<AthenaLane>;
}

export interface AthenaOpenParams {
  readonly handle: string;
  readonly lines?: number;
}

export interface AthenaReindexResult {
  readonly ok: boolean;
  readonly stats?: Record<string, unknown>;
  readonly error?: string;
}

export interface AthenaIndexServiceApi {
  readonly start: () => void;
  readonly stop: () => void;
  readonly getStatus: () => Record<string, unknown>;
  readonly getBrief: (snapshot: DeskSnapshot | null) => Record<string, unknown>;
  readonly syncLiveState: (snapshot: DeskSnapshot, forceWrite?: boolean) => void;
  readonly recall: (params: AthenaRecallParams) => Record<string, unknown>;
  readonly openHandle: (params: AthenaOpenParams) => { readonly status: number; readonly body: Record<string, unknown> };
  readonly triggerReindex: (full?: boolean) => Promise<AthenaReindexResult>;
}

function defaultIndexerScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../../scripts/athena-indexer.py");
}

function toFileUrl(absPath: string): string {
  return `file://${encodeURI(absPath).replace(/#/g, "%23")}`;
}

export function createAthenaIndexService(opts: AthenaIndexOptions = {}): AthenaIndexServiceApi {
  const home = os.homedir();
  const dataDir = opts.dataDir ?? path.join(home, ".athena");
  const dbPath = opts.dbPath ?? path.join(dataDir, "index.db");
  const startCardPath = opts.startCardPath ?? path.join(dataDir, "start-card.json");
  const metricsPath = opts.metricsPath ?? path.join(dataDir, "recall-metrics.jsonl");
  const vaultRoot =
    opts.vaultRoot !== undefined
      ? opts.vaultRoot
      : process.env.DESK_VAULT_DIR?.trim() || "";
  const oracleRoot = opts.oracleRoot !== undefined ? opts.oracleRoot : path.join(home, "oracle-corpora");
  const indexerScriptPath = opts.indexerScriptPath ?? defaultIndexerScriptPath();
  const pythonBin = opts.pythonBin ?? "python3";
  const autoIndex = opts.autoIndex ?? false;
  const indexIntervalMs = opts.indexIntervalMs ?? DEFAULT_INDEX_INTERVAL_MS;
  const clock = opts.clock ?? Date.now;

  const dataDirExisted = fs.existsSync(dataDir);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (!dataDirExisted || path.basename(dataDir) === ".athena") {
    try {
      fs.chmodSync(dataDir, 0o700);
    } catch {
      // ignore
    }
  }

  let db: DatabaseSync | null = null;
  let closed = false;
  let activeChild: ChildProcess | null = null;
  let reindexPromise: Promise<AthenaReindexResult> | null = null;
  let lastIndexerError: string | null = null;
  let lastStartCardWriteMs = 0;
  const timers: Array<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>> = [];

  const getDb = (): DatabaseSync => {
    if (db) return db;
    const conn = new DatabaseSync(dbPath);
    conn.exec(ATHENA_INIT_TABLES_SQL);
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {
      // ignore
    }
    db = conn;
    return conn;
  };

  const readMetaMap = (conn: DatabaseSync): Record<string, string> => {
    const out: Record<string, string> = {};
    const rows = conn.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>;
    for (const r of rows) out[r.key] = r.value;
    return out;
  };

  const triggerReindex = (full = false): Promise<AthenaReindexResult> => {
    if (closed) {
      return Promise.resolve({ ok: false, error: "ATHENA index service is stopped" });
    }
    if (reindexPromise) return reindexPromise;

    const promise: Promise<AthenaReindexResult> = new Promise<AthenaReindexResult>((resolve) => {
      const args = [
        indexerScriptPath,
        "--db",
        dbPath,
        "--vault",
        vaultRoot ?? "none",
        "--oracle",
        oracleRoot ?? "none",
        "--once",
      ];
      if (full) args.push("--full");

      const child = spawn(pythonBin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      });
      activeChild = child;

      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < 256_000) stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < 64_000) stderr += chunk.toString("utf8");
      });

      child.once("error", (err) => {
        activeChild = null;
        lastIndexerError = err.message;
        resolve({ ok: false, error: err.message });
      });

      child.once("close", (code) => {
        activeChild = null;
        if (code !== 0) {
          const msg = stderr.trim().slice(-600) || `Indexer exited with code ${code}`;
          if (msg !== lastIndexerError) console.error(`[desk-server] ATHENA index not refreshed: ${msg}`);
          lastIndexerError = msg;
          resolve({ ok: false, error: msg });
          return;
        }
        lastIndexerError = null;
        const parsed = safeParseJson<Record<string, unknown> | null>(stdout.trim(), null);
        resolve({ ok: true, ...(parsed ? { stats: parsed } : {}) });
      });
    }).finally(() => {
      reindexPromise = null;
    });

    reindexPromise = promise;
    return promise;
  };

  /** Says so when the index is not being refreshed: old rows keep answering, and would otherwise look healthy. */
  const indexWarning = (conn: DatabaseSync): string | null => {
    if (lastIndexerError) return `The index is not refreshing, so results may be old: ${lastIndexerError.slice(0, 300)}`;
    const row = conn.prepare("SELECT value FROM meta WHERE key = 'indexed_at'").get() as { value: string } | undefined;
    const indexedMs = row ? Date.parse(row.value) : Number.NaN;
    if (autoIndex && Number.isFinite(indexedMs) && clock() - indexedMs > STALE_INDEX_MS) {
      return `The index was last refreshed at ${row!.value}, so results may be old.`;
    }
    return null;
  };

  return {
    start() {
      if (!autoIndex || closed) return;
      timers.push(setTimeout(() => void triggerReindex(false), 2000));
      if (indexIntervalMs > 0) {
        timers.push(setInterval(() => void triggerReindex(false), indexIntervalMs));
      }
    },

    stop() {
      closed = true;
      for (const t of timers) {
        clearTimeout(t as ReturnType<typeof setTimeout>);
        clearInterval(t as ReturnType<typeof setInterval>);
      }
      timers.length = 0;
      if (activeChild && !activeChild.killed) {
        try {
          activeChild.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      activeChild = null;
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
        db = null;
      }
    },

    getStatus() {
      if (closed) {
        return { ok: false, error: "ATHENA index service is stopped", as_of: isoUtc(clock()) };
      }
      const conn = getDb();
      const meta = readMetaMap(conn);
      const countOf = (table: string): number => {
        const r = conn.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number } | undefined;
        return Number(r?.c ?? 0);
      };
      return {
        ok: true,
        schema_version: meta.schema_version ?? "athena-index-v1",
        db_path: dbPath,
        start_card_path: startCardPath,
        counts: {
          documents: countOf("documents"),
          chunks: countOf("chunks"),
          identifiers: countOf("identifiers"),
          facts: countOf("facts"),
          cards: countOf("cards"),
        },
        cloud_only_skipped: Number(meta.cloud_only_skipped ?? 0),
        cloud_only_sample: safeParseJson<string[]>(meta.cloud_only_sample, []).filter(
          (p) => typeof p === "string" && !isAthenaPathDenied(p)
        ),
        denied_skipped: Number(meta.denied_skipped ?? 0),
        secrets_dropped: Number(meta.secrets_dropped ?? 0),
        iopolicy: safeParseJson<Record<string, unknown> | null>(meta.iopolicy, null),
        last_build_ms: meta.last_build_ms ? Number(meta.last_build_ms) : null,
        indexed_at: meta.indexed_at ?? null,
        folders: safeParseJson<Record<string, unknown>>(meta.folders, {}),
        index_warning: indexWarning(conn),
        indexer_running: activeChild !== null,
        last_indexer_error: lastIndexerError,
        as_of: isoUtc(clock()),
      };
    },

    getBrief(snapshot) {
      if (closed) {
        return { ok: false, error: "ATHENA index service is stopped", as_of: isoUtc(clock()) };
      }
      const nowMs = clock();
      const conn = getDb();
      const brief = buildBriefPayload(conn, snapshot, nowMs);
      persistBriefState(conn, startCardPath, brief, nowMs, activeChild !== null);
      lastStartCardWriteMs = nowMs;
      return brief;
    },

    syncLiveState(snapshot, forceWrite = false) {
      if (closed) return;
      const nowMs = clock();
      if (!forceWrite && nowMs - lastStartCardWriteMs < START_CARD_THROTTLE_MS) return;
      try {
        const conn = getDb();
        const brief = buildBriefPayload(conn, snapshot, nowMs);
        // Never contend with an active indexer SQLite transaction on the Desk snapshot path
        persistBriefState(conn, startCardPath, brief, nowMs, activeChild !== null);
        lastStartCardWriteMs = nowMs;
      } catch {
        // Non-fatal: never break Desk v2 snapshot refreshes
      }
    },

    recall(params) {
      if (closed) {
        return { ok: false, error: "ATHENA index service is stopped", as_of: isoUtc(clock()) };
      }
      const conn = getDb();
      const warning = indexWarning(conn);
      const result = runRecallQuery(conn, params, { metricsPath, clock });
      return warning ? { ...result, index_warning: warning } : result;
    },

    openHandle(params) {
      if (closed) {
        return { status: 503, body: { ok: false, error: "ATHENA index service is stopped", as_of: isoUtc(clock()) } };
      }
      const parsed = parseAthenaHandle(params.handle);
      if (!parsed) {
        return { status: 400, body: { ok: false, error: "Invalid or denied handle", as_of: isoUtc(clock()) } };
      }

      const requestedLines = Math.max(
        1,
        Math.min(MAX_OPEN_LINES, Number.isFinite(params.lines) ? Math.trunc(params.lines!) : DEFAULT_OPEN_LINES)
      );
      const startLine = parsed.startLine;
      const targetEnd =
        parsed.endLine !== null ? Math.min(parsed.endLine, startLine + requestedLines - 1) : startLine + requestedLines - 1;

      const conn = getDb();
      let doc:
        | {
            doc_id: number;
            rel_path: string;
            abs_path: string;
            sha256: string;
            size_bytes: number;
            mtime_ns_str: string;
            title: string;
            doc_type: string;
            status: string;
            doc_date: string | null;
          }
        | undefined;
      let chunkRows: Array<{ start_line: number; end_line: number; body: string }> = [];
      let docMaxLine = 0;

      // Single SQLite read transaction enforces privacy_version parity atomically with document & chunk reads
      let privacyCurrent = false;
      conn.exec("BEGIN");
      try {
        privacyCurrent = isPrivacyVersionCurrent(conn);
        if (privacyCurrent) {
          doc = conn
            .prepare(
              `SELECT doc_id, rel_path, abs_path, sha256, size_bytes, CAST(mtime_ns AS TEXT) AS mtime_ns_str, title, doc_type, status, doc_date
               FROM documents WHERE rel_path = ? LIMIT 1`
            )
            .get(parsed.relPath) as typeof doc;

          if (doc && !isAthenaPathDenied(doc.rel_path) && !isAthenaPathDenied(doc.abs_path)) {
            chunkRows = conn
              .prepare(
                `SELECT start_line, end_line, body
                 FROM chunks WHERE doc_id = ? AND end_line >= ? AND start_line <= ?
                 ORDER BY start_line ASC`
              )
              .all(doc.doc_id, startLine, targetEnd) as Array<{ start_line: number; end_line: number; body: string }>;

            const maxLineRow = conn
              .prepare("SELECT MAX(end_line) AS max_line FROM chunks WHERE doc_id = ?")
              .get(doc.doc_id) as { max_line: number | null } | undefined;
            docMaxLine = Number(maxLineRow?.max_line ?? 0);
          }
        }
        conn.exec("COMMIT");
      } catch (err) {
        try {
          conn.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      }

      if (!privacyCurrent) {
        return {
          status: 503,
          body: {
            ok: false,
            error: "ATHENA index rebuild required for updated privacy rules",
            as_of: isoUtc(clock()),
          },
        };
      }

      if (!doc) {
        return { status: 404, body: { ok: false, error: "Document not found in ATHENA index", as_of: isoUtc(clock()) } };
      }
      if (isAthenaPathDenied(doc.rel_path) || isAthenaPathDenied(doc.abs_path)) {
        return {
          status: 403,
          body: { ok: false, error: "Path is restricted by ATHENA privacy denylist", as_of: isoUtc(clock()) },
        };
      }

      const lineMap = new Map<number, string>();
      for (const ch of chunkRows) {
        const split = ch.body.split("\n");
        for (let i = 0; i < split.length; i++) {
          const ln = ch.start_line + i;
          if (ln >= startLine && ln <= targetEnd && !lineMap.has(ln)) {
            lineMap.set(ln, split[i] ?? "");
          }
        }
      }

      const orderedLines = Array.from(lineMap.entries()).sort((a, b) => a[0] - b[0]);
      const actualEnd = orderedLines.length > 0 ? orderedLines[orderedLines.length - 1]![0] : startLine;
      const content = orderedLines.map(([ln, text]) => `${ln}: ${text}`).join("\n");

      let changedSinceIndex = false;
      let fileMissing = false;
      try {
        const st = fs.lstatSync(doc.abs_path, { bigint: true });
        const indexedMtimeNs = BigInt(doc.mtime_ns_str);
        const diffNs = st.mtimeNs >= indexedMtimeNs ? st.mtimeNs - indexedMtimeNs : indexedMtimeNs - st.mtimeNs;
        if (Number(st.size) !== doc.size_bytes || diffNs > 5_000_000n) {
          changedSinceIndex = true;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          fileMissing = true;
          changedSinceIndex = true;
        }
      }

      const nextHandle =
        docMaxLine > actualEnd
          ? `${doc.rel_path}:L${actualEnd + 1}-L${Math.min(docMaxLine, actualEnd + requestedLines)}`
          : null;

      return {
        status: 200,
        body: {
          ok: true,
          handle: `${doc.rel_path}:L${startLine}-L${actualEnd}`,
          rel_path: doc.rel_path,
          file_url: toFileUrl(doc.abs_path),
          title: doc.title,
          doc_type: doc.doc_type,
          date: doc.doc_date,
          status: doc.status,
          start_line: startLine,
          end_line: actualEnd,
          lines_returned: orderedLines.length,
          changed_since_index: changedSinceIndex,
          file_missing: fileMissing,
          next_handle: nextHandle,
          content,
          as_of: isoUtc(clock()),
        },
      };
    },

    triggerReindex,
  };
}
