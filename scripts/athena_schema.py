#!/usr/bin/env python3
"""SQLite WAL/FTS5 schema, bi-temporal fact resolver, card materializer, and post-index privacy guard.

Python 3.9+ stdlib only.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import sqlite3
from typing import Any, Dict, List, Optional, Tuple

from athena_extract import (
    CARD_SPECS,
    contains_secret,
)
from athena_policy import SQL_DENIED_LIKE_PATTERNS, is_path_in_excluded_dir, is_path_segment_denied

PRIVACY_RULES_VERSION = "athena-privacy-v1.8"
SCHEMA_REVISION = "athena-schema-v1.8"

SCHEMA_SQL = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA cache_size = -16384;

CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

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
CREATE INDEX IF NOT EXISTS idx_documents_entity_status ON documents(entity, status, authority_rank DESC, doc_date DESC);
CREATE INDEX IF NOT EXISTS idx_documents_type_date ON documents(doc_type, doc_date DESC);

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
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    title,
    heading_path,
    context_header,
    body,
    content='chunks',
    content_rowid='chunk_id',
    tokenize="unicode61 tokenchars '-_' remove_diacritics 2"
);

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, title, heading_path, context_header, body)
    VALUES (new.chunk_id, new.title, new.heading_path, new.context_header, new.body);
END;

CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, title, heading_path, context_header, body)
    VALUES ('delete', old.chunk_id, old.title, old.heading_path, old.context_header, old.body);
END;

CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, title, heading_path, context_header, body)
    VALUES ('delete', old.chunk_id, old.title, old.heading_path, old.context_header, old.body);
    INSERT INTO chunks_fts(rowid, title, heading_path, context_header, body)
    VALUES (new.chunk_id, new.title, new.heading_path, new.context_header, new.body);
END;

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
CREATE INDEX IF NOT EXISTS idx_identifiers_key ON identifiers(norm_key);
CREATE INDEX IF NOT EXISTS idx_identifiers_doc ON identifiers(doc_id);
-- Deleting a passage cascades here; without this index each delete scans the whole table
CREATE INDEX IF NOT EXISTS idx_identifiers_chunk ON identifiers(chunk_id);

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
CREATE INDEX IF NOT EXISTS idx_facts_subj_attr ON facts(subject, attribute);
CREATE INDEX IF NOT EXISTS idx_facts_doc ON facts(source_doc_id);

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
"""


def ensure_schema_migrations(conn: sqlite3.Connection) -> bool:
    """Idempotent schema migrations. Returns True when a full transactional rebuild is required."""
    needs_full_rebuild = False
    fact_cols = {row[1] for row in conn.execute("PRAGMA table_info(facts)").fetchall()}
    if "extracted_status" not in fact_cols:
        conn.execute("ALTER TABLE facts ADD COLUMN extracted_status TEXT NOT NULL DEFAULT 'active'")
        needs_full_rebuild = True

    doc_cols = {row[1] for row in conn.execute("PRAGMA table_info(documents)").fetchall()}
    if "lane" not in doc_cols:
        conn.execute("ALTER TABLE documents ADD COLUMN lane TEXT NOT NULL DEFAULT 'notes'")
        needs_full_rebuild = True

    chunk_cols = {row[1] for row in conn.execute("PRAGMA table_info(chunks)").fetchall()}
    fts_cols = {row[1] for row in conn.execute("PRAGMA table_info(chunks_fts)").fetchall()}
    trigger_rows = conn.execute(
        "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('chunks_ai', 'chunks_ad', 'chunks_au')"
    ).fetchall()
    triggers_stale = len(trigger_rows) < 3 or any("context_header" not in (row[1] or "") for row in trigger_rows)
    # The prefix index was never queried and was most of the file's size
    fts_sql = conn.execute("SELECT sql FROM sqlite_master WHERE name = 'chunks_fts'").fetchone()
    fts_has_prefix = "prefix=" in str(fts_sql[0] if fts_sql else "")
    if "context_header" not in chunk_cols or "context_header" not in fts_cols or triggers_stale or fts_has_prefix:
        if "context_header" not in chunk_cols:
            conn.execute("ALTER TABLE chunks ADD COLUMN context_header TEXT NOT NULL DEFAULT ''")
        conn.execute("DROP TRIGGER IF EXISTS chunks_ai")
        conn.execute("DROP TRIGGER IF EXISTS chunks_ad")
        conn.execute("DROP TRIGGER IF EXISTS chunks_au")
        conn.execute("DROP TABLE IF EXISTS chunks_fts")
        conn.executescript(SCHEMA_SQL)
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')")
        needs_full_rebuild = True

    meta_rows = dict(conn.execute("SELECT key, value FROM meta").fetchall())
    doc_count = int(conn.execute("SELECT COUNT(*) FROM documents").fetchone()[0])
    if doc_count > 0 and (
        meta_rows.get("schema_revision") != SCHEMA_REVISION
        or meta_rows.get("privacy_version") != PRIVACY_RULES_VERSION
    ):
        needs_full_rebuild = True

    conn.execute("DELETE FROM chunks WHERE doc_id NOT IN (SELECT doc_id FROM documents)")
    conn.execute("DELETE FROM identifiers WHERE doc_id NOT IN (SELECT doc_id FROM documents)")
    conn.execute("DELETE FROM facts WHERE source_doc_id NOT IN (SELECT doc_id FROM documents)")
    return needs_full_rebuild


def resolve_temporal_facts(conn: sqlite3.Connection, as_of_date: Optional[str] = None) -> None:
    """Deterministically resolve active vs superseded vs conflict vs future across (subject, attribute).

    Reads immutable extracted_status + superseded_by_ref + parent document status as input,
    and writes resolved status, valid_until, and superseded_by purely as output so incremental
    reindexes always recompute cleanly, archived documents never supply current facts, and
    future-effective facts (valid_from > as_of_date) never displace current facts early.
    """
    if conn.execute("SELECT 1 FROM facts LIMIT 1").fetchone() is None:
        return
    effective_as_of = as_of_date or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    rows = conn.execute(
        """
        SELECT f.fact_id, f.subject, f.attribute, f.value, f.unit, f.valid_from,
               f.superseded_by_ref, f.authority_rank, f.source_path, f.extracted_status, d.status
        FROM facts f
        JOIN documents d ON d.doc_id = f.source_doc_id
        ORDER BY f.subject, f.attribute, f.fact_id
        """
    ).fetchall()

    by_key: Dict[Tuple[str, str], List[Dict[str, Any]]] = {}
    for r in rows:
        item = {
            "fact_id": r[0],
            "subject": r[1],
            "attribute": r[2],
            "value": r[3],
            "unit": r[4],
            "valid_from": r[5] or "",
            "superseded_by_ref": r[6],
            "authority_rank": r[7],
            "source_path": r[8],
            "orig_status": r[9],
            "doc_status": r[10],
        }
        by_key.setdefault((item["subject"], item["attribute"]), []).append(item)

    updates: List[Tuple[str, Optional[str], Optional[int], int]] = []
    for _, group in by_key.items():
        inactive_map: Dict[int, str] = {}
        future_ids: set = set()
        for g in group:
            if g["orig_status"] == "archived" or g["doc_status"] == "archived":
                inactive_map[g["fact_id"]] = "archived"
            elif g["orig_status"] == "superseded" or g["doc_status"] == "superseded" or g["superseded_by_ref"]:
                inactive_map[g["fact_id"]] = "superseded"
            elif g["valid_from"] and g["valid_from"] > effective_as_of:
                future_ids.add(g["fact_id"])

        active_pool = [g for g in group if g["fact_id"] not in inactive_map and g["fact_id"] not in future_ids]
        if not active_pool:
            for g in group:
                if g["fact_id"] in future_ids:
                    updates.append(("future", None, None, g["fact_id"]))
                else:
                    updates.append((inactive_map.get(g["fact_id"], "superseded"), None, None, g["fact_id"]))
            continue

        ranked = sorted(
            active_pool,
            key=lambda x: (x["authority_rank"], x["valid_from"], x["fact_id"]),
            reverse=True,
        )
        top = ranked[0]
        tied = [
            x
            for x in ranked
            if x["authority_rank"] == top["authority_rank"]
            and (x["valid_from"] == top["valid_from"] or not x["valid_from"] or not top["valid_from"])
        ]
        distinct_tied_vals = {(x["value"].lower(), x["unit"].lower()) for x in tied}
        has_conflict = len(distinct_tied_vals) > 1

        def chrono_link(loser: Dict[str, Any]) -> Tuple[Optional[str], Optional[int]]:
            # Link to the actual immediate chronological successor (not skipping intermediate replacements)
            loser_vf = loser["valid_from"] or ""
            # Prefer active facts strictly later in valid_from (or same valid_from with higher rank/id)
            later = [
                s
                for s in active_pool
                if s["fact_id"] != loser["fact_id"]
                and s["valid_from"]
                and s["authority_rank"] >= loser["authority_rank"]
                and (
                    (not loser_vf)
                    or (s["valid_from"] > loser_vf)
                    or (s["valid_from"] == loser_vf and (s["authority_rank"], s["fact_id"]) > (loser["authority_rank"], loser["fact_id"]))
                )
            ]
            if later:
                succ = min(later, key=lambda x: (x["valid_from"], -x["authority_rank"], x["fact_id"]))
                return succ["valid_from"], succ["fact_id"]
            return None, None

        if has_conflict:
            tied_ids = {x["fact_id"] for x in tied}
            for g in group:
                if g["fact_id"] in future_ids:
                    updates.append(("future", None, None, g["fact_id"]))
                elif g["fact_id"] in inactive_map:
                    vu, sb = chrono_link(g)
                    updates.append((inactive_map[g["fact_id"]], vu, sb, g["fact_id"]))
                elif g["fact_id"] in tied_ids:
                    updates.append(("conflict", None, None, g["fact_id"]))
                else:
                    vu, sb = chrono_link(g)
                    updates.append(("superseded", vu, sb, g["fact_id"]))
        else:
            for g in group:
                if g["fact_id"] in future_ids:
                    updates.append(("future", None, None, g["fact_id"]))
                elif g["fact_id"] in inactive_map:
                    vu, sb = chrono_link(g)
                    updates.append((inactive_map[g["fact_id"]], vu, sb, g["fact_id"]))
                elif g["fact_id"] == top["fact_id"]:
                    updates.append(("current", None, None, g["fact_id"]))
                else:
                    vu, sb = chrono_link(g)
                    updates.append(("superseded", vu, sb, g["fact_id"]))

    conn.executemany(
        "UPDATE facts SET status = ?, valid_until = ?, superseded_by = ? WHERE fact_id = ?",
        updates,
    )


def rebuild_cards(conn: sqlite3.Connection, now_iso: str) -> None:
    """Materialize compact pre-built entity/project/person cards for instant recall."""
    conn.execute("DELETE FROM cards")
    has_facts = conn.execute("SELECT 1 FROM facts LIMIT 1").fetchone() is not None
    for spec in CARD_SPECS:
        key = spec["key"]
        display = spec["display"]
        kind = spec["kind"]
        entity = spec["entity"]
        aliases = spec["aliases"]

        if kind in ("entity", "project"):
            doc_rows = conn.execute(
                """
                SELECT rel_path, title, doc_type, doc_date, authority_rank, l0_abstract
                FROM documents
                WHERE status NOT IN ('superseded', 'archived')
                  AND (entity = ? OR lower(title) LIKE ? OR lower(rel_path) LIKE ?)
                ORDER BY authority_rank DESC, COALESCE(doc_date, '') DESC, rel_path ASC
                LIMIT 5
                """,
                (entity, f"%{aliases[0]}%", f"%{aliases[0]}%"),
            ).fetchall()
        else:
            q_pat = f"%{aliases[0]}%"
            doc_rows = conn.execute(
                """
                SELECT rel_path, title, doc_type, doc_date, authority_rank, l0_abstract
                FROM documents
                WHERE status NOT IN ('superseded', 'archived')
                  AND (lower(title) LIKE ? OR lower(rel_path) LIKE ? OR lower(l0_abstract) LIKE ?)
                ORDER BY authority_rank DESC, COALESCE(doc_date, '') DESC, rel_path ASC
                LIMIT 5
                """,
                (q_pat, q_pat, q_pat),
            ).fetchall()

        if kind == "person":
            subj_keys = list({key.lower(), *[a.lower() for a in aliases]})
        else:
            subj_keys = list({key.lower(), *([entity.lower()] if entity and entity.lower() != "global" else []), *[a.lower() for a in aliases]})
        placeholders = ",".join("?" for _ in subj_keys)
        fact_rows = (
            conn.execute(
                f"""
            SELECT fact_id, subject, attribute, value, unit, valid_from, status, source_path, source_line
            FROM facts
            WHERE lower(subject) IN ({placeholders})
              AND status IN ('current', 'conflict')
            ORDER BY authority_rank DESC, valid_from DESC, fact_id ASC
            LIMIT 8
            """,
                subj_keys,
            ).fetchall()
            if has_facts
            else []
        )

        card_facts: List[Dict[str, Any]] = []
        for fr in fact_rows:
            prev = conn.execute(
                """
                SELECT value, unit, valid_from
                FROM facts
                WHERE superseded_by = ?
                ORDER BY valid_from DESC, fact_id DESC
                LIMIT 1
                """,
                (fr[0],),
            ).fetchone()
            note = None
            if prev:
                prev_val = f"{prev[0]} {prev[1]}".strip()
                note = f"Replaced {prev_val}" + (f" ({prev[2]})" if prev[2] else "")
            card_facts.append({
                "attribute": fr[2],
                "value": f"{fr[3]} {fr[4]}".strip(),
                "valid_from": fr[5] or None,
                "status": fr[6],
                "supersedes": note,
                "handle": f"{fr[7]}:L{fr[8]}",
            })

        top_docs = [
            {
                "handle": f"{r[0]}:L1-L40",
                "title": r[1],
                "doc_type": r[2],
                "date": r[3],
            }
            for r in doc_rows
        ]

        summary = (
            doc_rows[0][5][:220]
            if doc_rows
            else f"{display} ({kind}): no active indexed notes matched yet."
        )

        conn.execute(
            """
            INSERT INTO cards(card_key, display_name, kind, aliases_json, entity, summary, facts_json, top_docs_json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                key,
                display,
                kind,
                json.dumps(aliases, separators=(",", ":")),
                entity,
                summary,
                json.dumps(card_facts, separators=(",", ":")),
                json.dumps(top_docs, separators=(",", ":")),
                now_iso,
            ),
        )


def assert_zero_denied_rows(conn: sqlite3.Connection) -> None:
    """Post-index fail-closed invariant: assert zero rows across all tables match denied paths."""
    checks = (
        ("documents", "rel_path"),
        ("documents", "abs_path"),
        ("facts", "source_path"),
    )
    for table, col in checks:
        for (val,) in conn.execute(f"SELECT {col} FROM {table}"):
            if not val:
                continue
            denied, reason = is_path_segment_denied(val)
            if denied or contains_secret(val):
                raise RuntimeError(
                    f"PRIVACY_INVARIANT_VIOLATION: {table}.{col} matched denied rule ({reason or 'secret'})"
                )
            if col in ("rel_path", "source_path") and is_path_in_excluded_dir(val):
                raise RuntimeError(
                    f"EXCLUDED_DIR_INVARIANT_VIOLATION: {table}.{col} matched excluded directory"
                )
        for pat in SQL_DENIED_LIKE_PATTERNS:
            row = conn.execute(
                f"SELECT COUNT(*) FROM {table} WHERE lower(replace({col}, '\\', '/')) LIKE ? ESCAPE '\\'",
                (pat,),
            ).fetchone()
            cnt = int(row[0]) if row else 0
            if cnt > 0:
                raise RuntimeError(
                    f"PRIVACY_INVARIANT_VIOLATION: {cnt} rows in {table}.{col} matched denied pattern {pat}"
                )
