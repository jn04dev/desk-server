import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { DeskSnapshot } from "@desk-v2/schema";
import { isLocalRecord } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import {
  ATHENA_PRIVACY_VERSION,
  containsLikelySecret,
  formatSnippet,
  isAthenaPathDenied,
} from "./queryPlanner.js";

export const ATHENA_INIT_TABLES_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 100;
PRAGMA cache_size = -16384;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS documents (
  doc_id INTEGER PRIMARY KEY,
  rel_path TEXT NOT NULL UNIQUE,
  abs_path TEXT NOT NULL,
  source_root TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mtime_ns INTEGER NOT NULL,
  entity TEXT NOT NULL DEFAULT 'global',
  doc_type TEXT NOT NULL DEFAULT 'NOTE',
  status TEXT NOT NULL DEFAULT 'no status',
  lane TEXT NOT NULL DEFAULT 'notes',
  authority_rank INTEGER NOT NULL DEFAULT 40,
  title TEXT NOT NULL,
  doc_date TEXT,
  valid_from TEXT,
  superseded_by TEXT,
  l0_abstract TEXT NOT NULL,
  indexed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  chunk_id INTEGER PRIMARY KEY,
  doc_id INTEGER NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  heading_path TEXT NOT NULL,
  context_header TEXT NOT NULL DEFAULT '',
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  token_est INTEGER NOT NULL,
  body TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  title, heading_path, context_header, body,
  content='chunks', content_rowid='chunk_id',
  tokenize="unicode61 tokenchars '-_' remove_diacritics 2"
);
CREATE TABLE IF NOT EXISTS identifiers (
  norm_key TEXT NOT NULL,
  raw_text TEXT NOT NULL,
  id_kind TEXT NOT NULL,
  doc_id INTEGER NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
  chunk_id INTEGER REFERENCES chunks(chunk_id) ON DELETE CASCADE,
  line_num INTEGER NOT NULL,
  snippet TEXT NOT NULL,
  PRIMARY KEY (norm_key, doc_id, line_num)
);
CREATE TABLE IF NOT EXISTS facts (
  fact_id INTEGER PRIMARY KEY,
  subject TEXT NOT NULL,
  attribute TEXT NOT NULL,
  value TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  valid_from TEXT NOT NULL DEFAULT '',
  valid_until TEXT,
  superseded_by INTEGER,
  superseded_by_ref TEXT,
  authority_rank INTEGER NOT NULL DEFAULT 40,
  source_doc_id INTEGER NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
  source_path TEXT NOT NULL,
  source_line INTEGER NOT NULL,
  extracted_status TEXT NOT NULL DEFAULT 'active',
  status TEXT NOT NULL DEFAULT 'active',
  quote TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS cards (
  card_key TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  aliases_json TEXT NOT NULL,
  entity TEXT NOT NULL,
  summary TEXT NOT NULL,
  facts_json TEXT NOT NULL,
  top_docs_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS state (
  state_key TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  as_of TEXT NOT NULL,
  ttl_s INTEGER NOT NULL DEFAULT 60
);
`;

export function isoUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function localYmd(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function appendRecallMetric(metricsPath: string, entry: Record<string, unknown>): void {
  try {
    fs.appendFileSync(metricsPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // non-fatal
  }
}

export function atomicWriteStartCard(startCardPath: string, payload: Record<string, unknown>): void {
  const tmpPath = `${startCardPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // ignore
    }
    fs.renameSync(tmpPath, startCardPath);
  } catch {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

function queryDailyNoteHeadline(
  conn: DatabaseSync,
  nowMs: number
): { readonly date: string; readonly handle: string; readonly headline: string } | null {
  const today = localYmd(nowMs);
  const exact = conn
    .prepare(
      `SELECT rel_path, doc_date, title, l0_abstract
       FROM documents
       WHERE lower(rel_path) = ? AND status NOT IN ('superseded', 'archived')
       LIMIT 1`
    )
    .get(`00 command centre/daily/${today}.md`) as
    | { rel_path: string; doc_date: string | null; title: string; l0_abstract: string }
    | undefined;

  const row =
    exact ??
    (conn
      .prepare(
        `SELECT rel_path, doc_date, title, l0_abstract
         FROM documents
         WHERE lower(rel_path) LIKE '00 command centre/daily/%.md'
           AND status NOT IN ('superseded', 'archived')
         ORDER BY COALESCE(doc_date, '') DESC, rel_path DESC
         LIMIT 1`
      )
      .get() as
      | { rel_path: string; doc_date: string | null; title: string; l0_abstract: string }
      | undefined);

  if (!row || isAthenaPathDenied(row.rel_path)) return null;
  return {
    date: row.doc_date ?? today,
    handle: `${row.rel_path}:L1-L40`,
    headline: formatSnippet(row.l0_abstract || row.title, 120),
  };
}

export function buildBriefPayload(
  conn: DatabaseSync,
  snapshot: DeskSnapshot | null,
  nowMs: number
): Record<string, unknown> {
  const asOf = isoUtc(nowMs);
  const spaces = snapshot?.spaces ?? [];
  const privateSpaceKeys = new Set<string>();
  for (const s of spaces) {
    if (s.local || isLocalRecord(s) || s.panes.some((p) => p.local) || isSpacePrivateForRemote(s)) {
      privateSpaceKeys.add(s.spaceKey);
    }
  }

  // Strictly omit local:true decisions and decisions owned by private Spaces so
  // records with local !== false never leave the Mac to cloud-model agents.
  // Screen full question text before truncation so credentials never leak into /brief or start-card.json.
  const openDecisions = (snapshot?.decisions ?? [])
    .filter((d) => d.status === "open" && !isLocalRecord(d) && !privateSpaceKeys.has(d.spaceKey))
    .slice(0, 6)
    .map((d) => ({
      id: d.id,
      space: d.space,
      boundary: d.boundary,
      ...(containsLikelySecret(d.question) ? {} : { question: formatSnippet(d.question, 90) }),
    }));

  let working = 0;
  let blocked = 0;
  let waiting = 0;
  const needsYou: Array<{ label: string; status: string; decisions: number; blocked: number }> = [];
  for (const s of spaces) {
    if (s.status === "working") working++;
    else if (s.status === "blocked") blocked++;
    else if (s.status === "waiting") waiting++;
    if (privateSpaceKeys.has(s.spaceKey)) continue;
    if (s.blockedCount > 0 || s.openDecisionCount > 0 || s.status === "blocked") {
      needsYou.push({
        label: s.label,
        status: s.status,
        decisions: s.openDecisionCount,
        blocked: s.blockedCount,
      });
    }
  }

  const machines = (snapshot?.telemetry.machines ?? []).slice(0, 4).map((m) => ({
    label: m.label,
    health: m.health,
    free_gb: m.memFreeGb !== null ? Number(m.memFreeGb.toFixed(1)) : null,
    jobs: (m.jobs ?? 0) + (m.suites ?? 0),
  }));

  let dailyNote: { readonly date: string; readonly handle: string; readonly headline: string } | null = null;
  let activeThreads: { rel_path: string; l0_abstract: string } | undefined;
  conn.exec("BEGIN");
  try {
    const pvRow = conn.prepare("SELECT value FROM meta WHERE key = 'privacy_version'").get() as
      | { value: string }
      | undefined;
    if (pvRow?.value === ATHENA_PRIVACY_VERSION) {
      dailyNote = queryDailyNoteHeadline(conn, nowMs);
      activeThreads = conn
        .prepare(
          `SELECT rel_path, l0_abstract FROM documents
           WHERE lower(rel_path) = '00 command centre/active-threads.md'
           LIMIT 1`
        )
        .get() as { rel_path: string; l0_abstract: string } | undefined;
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

  // Place as_of strictly LAST for prompt-cache friendliness
  return {
    ok: true,
    ttl_s: 60,
    herdr_online: snapshot?.herdrOnline ?? false,
    spaces: {
      total: spaces.length,
      working,
      blocked,
      waiting,
      needs_you: needsYou.slice(0, 6),
    },
    fleet: machines,
    ask_jake_open: openDecisions,
    daily_note: dailyNote,
    active_threads:
      activeThreads && !isAthenaPathDenied(activeThreads.rel_path)
        ? {
            handle: `${activeThreads.rel_path}:L1-L40`,
            summary: formatSnippet(activeThreads.l0_abstract, 110),
          }
        : null,
    as_of: asOf,
  };
}

export function persistBriefState(
  conn: DatabaseSync,
  startCardPath: string,
  brief: Record<string, unknown>,
  nowMs: number,
  skipSqliteWrite = false
): void {
  const asOf = String(brief.as_of ?? isoUtc(nowMs));
  if (!skipSqliteWrite) {
    try {
      conn
        .prepare("INSERT OR REPLACE INTO state(state_key, payload_json, as_of, ttl_s) VALUES (?, ?, ?, ?)")
        .run("live_brief", JSON.stringify(brief), asOf, 60);
    } catch {
      // non-fatal if indexer briefly holds write lock
    }
  }
  atomicWriteStartCard(startCardPath, brief);
}
