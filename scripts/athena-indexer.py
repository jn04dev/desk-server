#!/usr/bin/env python3
"""ATHENA Fast Index v1 — Incremental No-Hydration SQLite WAL + FTS5 Indexer.

Spawned by Desk v2 inside the logged-in Herdr session (NEVER launchd).
Sets Darwin setiopolicy_np(3, 0, 1) immediately on startup to prevent OneDrive
cloud hydration, verifies SF_DATALESS (0x40000000) and byte-count match,
enforces a triple-lock privacy denylist, and builds ~/.athena/index.db (0600).
"""
from __future__ import annotations

import argparse
import errno
import fcntl
import hashlib
import json
import os
import sqlite3
import sys
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

# Ensure sibling module imports work regardless of CWD
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from athena_extract import (  # noqa: E402
    chunk_markdown,
    classify_document,
    contains_secret,
    extract_facts,
    extract_identifiers,
    fact_contains_secret,
    is_path_denied,
    make_l0_abstract,
    parse_frontmatter,
    strip_private_key_blocks,
)
from athena_policy import ConfigRefused, assert_config_usable, is_path_in_excluded_dir  # noqa: E402
from athena_scan import (  # noqa: E402
    IOPOL_MATERIALIZE_DATALESS_FILES_OFF,
    IOPOL_SCOPE_PROCESS,
    IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES,
    MAX_DOC_BYTES,
    SF_DATALESS,
    _is_non_symlink_dir,
    _verify_no_symlink_subpath,
    collect_allowlisted_files,
    configured_folders,
    enforce_no_hydrate_policy,
    is_stat_dataless,
    safe_read_local_file,
)
from athena_schema import (  # noqa: E402
    PRIVACY_RULES_VERSION,
    SCHEMA_REVISION,
    SCHEMA_SQL,
    assert_zero_denied_rows,
    ensure_schema_migrations,
    rebuild_cards,
    resolve_temporal_facts,
)


def folder_report(
    conn: sqlite3.Connection,
    now_iso: str,
    scan_errors: Sequence[str],
    unread_prefixes: Set[str],
    missing: Sequence[str],
) -> Dict[str, Dict[str, Any]]:
    """Per configured folder: when it was last checked, how many notes it holds and when one last changed.

    A folder that was not listed in this pass keeps its earlier checked_at, so a frozen folder shows its age.
    """
    row = conn.execute("SELECT value FROM meta WHERE key = 'folders'").fetchone()
    try:
        before = json.loads(row[0]) if row else {}
    except ValueError:
        before = {}
    report: Dict[str, Dict[str, Any]] = {}
    for folder in configured_folders():
        docs, newest = conn.execute(
            "SELECT COUNT(*), MAX(indexed_at) FROM documents WHERE substr(rel_path, 1, ?) = ?",
            (len(folder) + 1, f"{folder}/"),
        ).fetchone()
        listed = "vault_root_unavailable" not in scan_errors and f"{folder}/" not in unread_prefixes
        checked_at = now_iso if listed else (before.get(folder) or {}).get("checked_at")
        report[folder] = {"checked_at": checked_at, "documents": int(docs), "last_change_indexed_at": newest}
        if folder in missing:
            report[folder]["missing"] = True
    return report


def run_index_pass(
    db_path: str,
    vault_root: Optional[str],
    oracle_root: Optional[str],
    full_rebuild: bool = False,
    vacuum: bool = False,
) -> Dict[str, Any]:
    t0 = time.perf_counter()
    if vault_root:
        assert_config_usable()
    iopol = enforce_no_hydrate_policy()
    if sys.platform == "darwin" and not iopol.get("applied"):
        raise RuntimeError(
            f"NOHYDRATE_POLICY_FAILED: setiopolicy_np(3,0,1) failed ({iopol}); aborting before traversing OneDrive"
        )

    db_dir = os.path.dirname(os.path.abspath(db_path))
    dir_existed = os.path.exists(db_dir)
    os.makedirs(db_dir, mode=0o700, exist_ok=True)
    # Only restrict directory mode when we created it or it is a dedicated .athena dir
    if not dir_existed or os.path.basename(db_dir) == ".athena":
        try:
            os.chmod(db_dir, 0o700)
        except OSError:
            pass

    stats: Dict[str, Any] = {
        "scanned": 0,
        "indexed": 0,
        "unchanged": 0,
        "deleted": 0,
        "cloud_only_skipped": 0,
        "cloud_only_sample": [],
        "denied_skipped": 0,
        "secrets_dropped": 0,
        "oversize_skipped": 0,
        "read_errors": 0,
        "iopolicy": iopol,
    }

    lock_path = f"{db_path}.lock"
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    root_fds: Dict[str, Tuple[int, str]] = {}
    conn: Optional[sqlite3.Connection] = None
    try:
        try:
            os.chmod(lock_path, 0o600)
        except OSError:
            pass
        fcntl.flock(lock_fd, fcntl.LOCK_EX)

        dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
        for kind_key, r_path in (("vault", vault_root), ("oracle", oracle_root)):
            if r_path and _is_non_symlink_dir(r_path):
                try:
                    r_canon = os.path.realpath(r_path)
                    r_fd = os.open(r_canon, dir_flags)
                    root_fds[kind_key] = (r_fd, r_canon)
                except OSError:
                    pass

        conn = sqlite3.connect(db_path, timeout=15.0, isolation_level=None)
        conn.execute("PRAGMA foreign_keys = ON")
        conn.executescript(SCHEMA_SQL)
        conn.execute("PRAGMA foreign_keys = ON")
        migration_requires_rebuild = ensure_schema_migrations(conn)
        if migration_requires_rebuild:
            full_rebuild = True
        stats["full_rebuild"] = bool(full_rebuild)
        try:
            os.chmod(db_path, 0o600)
        except OSError:
            pass

        candidates, completed_prefixes, unread_prefixes, scan_errors = collect_allowlisted_files(vault_root, oracle_root, stats)
        stats["incomplete_scan"] = len(scan_errors) > 0
        stats["scan_errors"] = scan_errors[:10]
        if full_rebuild and scan_errors:
            raise RuntimeError(f"INCOMPLETE_SCAN: aborting full rebuild before wiping index ({scan_errors[:3]})")

        vault_listed = bool(vault_root) and "vault_root_unavailable" not in scan_errors
        folder_prefixes = tuple(f"{d}/" for d in configured_folders())

        def is_droppable(rel: str) -> bool:
            """An unseen row goes only when its folder was listed, or is no longer configured at all."""
            if rel.startswith(tuple(unread_prefixes)):
                return False
            if rel.startswith(tuple(completed_prefixes)):
                return True
            return vault_listed and not rel.startswith("oracle/") and not rel.startswith(folder_prefixes)

        seen_rel_paths: Set[str] = set()
        now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        conn.execute("BEGIN IMMEDIATE")
        existing: Dict[str, Tuple[int, int, int, str]] = {}
        for row in conn.execute("SELECT rel_path, doc_id, size_bytes, mtime_ns, sha256 FROM documents"):
            existing[row[0]] = (row[1], row[2], row[3], row[4])
        if full_rebuild:
            if migration_requires_rebuild:
                # Privacy/schema upgrade MUST fail closed: wipe all legacy-rule rows before stamping new version
                conn.execute("DELETE FROM documents")
                conn.execute("DELETE FROM chunks")
                conn.execute("DELETE FROM identifiers")
                conn.execute("DELETE FROM facts")
                conn.execute("DELETE FROM cards")
                existing.clear()
            else:
                # Non-migration full rebuild: preserve cached rows in any prefix with dataless subdirs,
                # except always purge rows residing in excluded directories (e.g. checkpoint-history/)
                for rel_p, (d_id, _, _, _) in list(existing.items()):
                    excluded_row = is_path_in_excluded_dir(rel_p)
                    if excluded_row or is_droppable(rel_p):
                        conn.execute("DELETE FROM documents WHERE doc_id = ?", (d_id,))
                        del existing[rel_p]
                        if excluded_row:
                            stats["deleted"] += 1
                if not existing:
                    conn.execute("DELETE FROM chunks")
                    conn.execute("DELETE FROM identifiers")
                    conn.execute("DELETE FROM facts")
                conn.execute("DELETE FROM cards")
        for rel_path, abs_path, root_kind, subtree_root in candidates:
            if is_path_in_excluded_dir(rel_path):
                prev_excl = existing.get(rel_path)
                if prev_excl is not None:
                    conn.execute("DELETE FROM documents WHERE doc_id = ?", (prev_excl[0],))
                    del existing[rel_path]
                    stats["deleted"] += 1
                continue
            stats["scanned"] += 1
            seen_rel_paths.add(rel_path)
            allowed_roots = [subtree_root]

            # Fast metadata-only skip when size and mtime_ns match (zero open!)
            prev = existing.get(rel_path)
            try:
                lst = os.lstat(abs_path)
            except OSError as ex:
                if ex.errno == errno.EDEADLK:
                    stats["cloud_only_skipped"] += 1
                else:
                    stats["read_errors"] += 1
                continue

            # Enforce lexical path denylist BEFORE dataless sampling so denied names never enter cloud_only_sample
            pre_denied, _ = is_path_denied(abs_path, os.path.realpath(abs_path), allowed_roots)
            if pre_denied or os.path.islink(abs_path):
                stats["denied_skipped"] += 1
                if prev is not None:
                    conn.execute("DELETE FROM documents WHERE doc_id = ?", (prev[0],))
                    stats["deleted"] += 1
                continue
            if is_stat_dataless(lst):
                stats["cloud_only_skipped"] += 1
                if len(stats["cloud_only_sample"]) < 10:
                    stats["cloud_only_sample"].append(rel_path)
                continue

            if prev is not None and not full_rebuild:
                if lst.st_size == prev[1] and lst.st_mtime_ns == prev[2]:
                    # Still enforce pre-open privacy check on unchanged paths
                    real_p = os.path.realpath(abs_path)
                    denied, _ = is_path_denied(abs_path, real_p, allowed_roots)
                    if denied:
                        stats["denied_skipped"] += 1
                        conn.execute("DELETE FROM documents WHERE doc_id = ?", (prev[0],))
                        stats["deleted"] += 1
                        continue
                    stats["unchanged"] += 1
                    continue

            r_fd, r_canon = root_fds.get(root_kind, (-1, ""))
            raw_bytes, fst, skip_kind, _ = safe_read_local_file(
                abs_path, allowed_roots, root_fd=r_fd, root_canon=r_canon or None
            )
            if skip_kind is not None or raw_bytes is None or fst is None:
                if skip_kind == "cloud_only_skipped":
                    stats["cloud_only_skipped"] += 1
                    if len(stats["cloud_only_sample"]) < 10:
                        stats["cloud_only_sample"].append(rel_path)
                elif skip_kind == "denied_skipped":
                    stats["denied_skipped"] += 1
                    if prev is not None:
                        conn.execute("DELETE FROM documents WHERE doc_id = ?", (prev[0],))
                        stats["deleted"] += 1
                elif skip_kind == "oversize_skipped":
                    stats["oversize_skipped"] += 1
                else:
                    stats["read_errors"] += 1
                continue

            sha = hashlib.sha256(raw_bytes).hexdigest()
            if prev is not None and not full_rebuild and sha == prev[3]:
                conn.execute(
                    "UPDATE documents SET size_bytes = ?, mtime_ns = ?, indexed_at = ? WHERE doc_id = ?",
                    (fst.st_size, fst.st_mtime_ns, now_iso, prev[0]),
                )
                stats["unchanged"] += 1
                continue

            raw_text = raw_bytes.decode("utf-8", errors="replace")
            text, key_blocks = strip_private_key_blocks(raw_text)
            if key_blocks:
                stats["secrets_dropped"] += key_blocks
            meta, body_start_line = parse_frontmatter(text)
            doc_info = classify_document(rel_path, root_kind, meta)
            abstract = make_l0_abstract(text, body_start_line, doc_info["title"])
            if contains_secret(abstract):
                abstract = doc_info["title"]

            if prev is not None:
                conn.execute("DELETE FROM documents WHERE doc_id = ?", (prev[0],))

            cur = conn.execute(
                """
                INSERT INTO documents(
                    rel_path, abs_path, source_root, sha256, size_bytes, mtime_ns,
                    entity, doc_type, status, lane, authority_rank, title, doc_date,
                    valid_from, superseded_by, l0_abstract, indexed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    rel_path,
                    abs_path,
                    root_kind,
                    sha,
                    fst.st_size,
                    fst.st_mtime_ns,
                    doc_info["entity"],
                    doc_info["doc_type"],
                    doc_info["status"],
                    doc_info["lane"],
                    doc_info["authority_rank"],
                    doc_info["title"],
                    doc_info["doc_date"],
                    doc_info["valid_from"],
                    doc_info["superseded_by"],
                    abstract,
                    now_iso,
                ),
            )
            doc_id = int(cur.lastrowid)

            for ch in chunk_markdown(text, doc_info["title"], doc_meta=doc_info):
                if contains_secret(ch["body"]):
                    stats["secrets_dropped"] += 1
                    continue
                c_cur = conn.execute(
                    """
                    INSERT INTO chunks(doc_id, title, heading_path, context_header, start_line, end_line, sha256, token_est, body)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        doc_id,
                        ch["title"],
                        ch["heading_path"],
                        ch.get("context_header", ""),
                        ch["start_line"],
                        ch["end_line"],
                        ch["sha256"],
                        ch["token_est"],
                        ch["body"],
                    ),
                )
                chunk_id = int(c_cur.lastrowid)

                for ident in extract_identifiers(ch["body"], ch["start_line"]):
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO identifiers(norm_key, raw_text, id_kind, doc_id, chunk_id, line_num, snippet)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            ident["norm_key"],
                            ident["raw_text"],
                            ident["id_kind"],
                            doc_id,
                            chunk_id,
                            ident["line_num"],
                            ident["snippet"],
                        ),
                    )

            for fct in extract_facts(text, rel_path, meta, doc_info):
                if fact_contains_secret(fct):
                    stats["secrets_dropped"] += 1
                    continue
                conn.execute(
                    """
                    INSERT INTO facts(
                        subject, attribute, value, unit, valid_from, valid_until,
                        superseded_by, superseded_by_ref, authority_rank,
                        source_doc_id, source_path, source_line, extracted_status, status, quote
                    ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        fct["subject"],
                        fct["attribute"],
                        fct["value"],
                        fct["unit"],
                        fct["valid_from"],
                        fct["superseded_by_ref"],
                        fct["authority_rank"],
                        doc_id,
                        fct["source_path"],
                        fct["source_line"],
                        fct["status"],
                        fct["status"],
                        fct["quote"],
                    ),
                )

            stats["indexed"] += 1

        # Remove documents no longer in allowlist or deleted on disk ONLY for cleanly enumerated subtrees,
        # and ALWAYS purge stale rows under excluded directories (e.g. checkpoint-history/)
        for rel_path, (doc_id, _, _, _) in existing.items():
            if is_path_in_excluded_dir(rel_path):
                conn.execute("DELETE FROM documents WHERE doc_id = ?", (doc_id,))
                stats["deleted"] += 1
            elif rel_path not in seen_rel_paths:
                if is_droppable(rel_path):
                    conn.execute("DELETE FROM documents WHERE doc_id = ?", (doc_id,))
                    stats["deleted"] += 1

        # Belt-and-suspenders orphan sweep before temporal resolution & card rebuild
        conn.execute("DELETE FROM chunks WHERE doc_id NOT IN (SELECT doc_id FROM documents)")
        conn.execute("DELETE FROM identifiers WHERE doc_id NOT IN (SELECT doc_id FROM documents)")
        conn.execute("DELETE FROM facts WHERE source_doc_id NOT IN (SELECT doc_id FROM documents)")

        resolve_temporal_facts(conn, as_of_date=now_iso[:10])
        rebuild_cards(conn, now_iso)
        assert_zero_denied_rows(conn)

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        stats["elapsed_ms"] = elapsed_ms
        stats["indexed_at"] = now_iso

        counts = {
            "documents": int(conn.execute("SELECT COUNT(*) FROM documents").fetchone()[0]),
            "chunks": int(conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]),
            "identifiers": int(conn.execute("SELECT COUNT(*) FROM identifiers").fetchone()[0]),
            "facts": int(conn.execute("SELECT COUNT(*) FROM facts").fetchone()[0]),
            "cards": int(conn.execute("SELECT COUNT(*) FROM cards").fetchone()[0]),
        }
        stats["counts"] = counts

        stats["folders"] = folder_report(conn, now_iso, scan_errors, unread_prefixes, stats.get("missing_folders", []))
        meta_entries = {
            "folders": json.dumps(stats["folders"], separators=(",", ":")),
            "schema_version": "athena-index-v1",
            "schema_revision": SCHEMA_REVISION,
            "privacy_version": PRIVACY_RULES_VERSION,
            "indexed_at": now_iso,
            "last_build_ms": str(elapsed_ms),
            "cloud_only_skipped": str(stats["cloud_only_skipped"]),
            "cloud_only_sample": json.dumps(stats["cloud_only_sample"], separators=(",", ":")),
            "denied_skipped": str(stats["denied_skipped"]),
            "secrets_dropped": str(stats["secrets_dropped"]),
            "iopolicy": json.dumps(iopol, separators=(",", ":")),
        }
        for mk, mv in meta_entries.items():
            conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", (mk, mv))

        conn.execute("COMMIT")
        if stats["indexed"] > 0 or stats["deleted"] > 0 or full_rebuild:
            conn.execute("INSERT INTO chunks_fts(chunks_fts) VALUES('optimize')")
        if vacuum:
            conn.execute("VACUUM")
        if vacuum or stats["indexed"] > 0 or stats["deleted"] > 0:
            # Without this the write-ahead log keeps the size of the largest pass it ever held
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        if vacuum:
            try:
                os.chmod(db_path, 0o600)
            except OSError:
                pass
            stats["vacuumed"] = True
    except Exception:
        try:
            if conn is not None and conn.in_transaction:
                conn.execute("ROLLBACK")
        except Exception:
            pass
        raise
    finally:
        if conn is not None:
            conn.close()
        for r_fd, _ in root_fds.values():
            try:
                os.close(r_fd)
            except OSError:
                pass
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(lock_fd)

    return stats


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="ATHENA Fast Index v1 incremental indexer")
    home = os.path.expanduser("~")
    parser.add_argument("--db", default=os.path.join(home, ".athena", "index.db"))
    parser.add_argument(
        "--vault",
        default=os.environ.get("DESK_VAULT_DIR") or os.path.join(home, "Documents", "Vault"),
    )
    parser.add_argument("--oracle", default=os.path.join(home, "oracle-corpora"))
    parser.add_argument("--full", action="store_true", help="Force full reindex")
    parser.add_argument("--vacuum", action="store_true", help="Run SQLite VACUUM and WAL truncate checkpoint after indexing")
    parser.add_argument("--once", action="store_true", help="Run a single pass and exit")
    args = parser.parse_args(argv)

    vault_arg = args.vault if args.vault and args.vault != "none" else None
    oracle_arg = args.oracle if args.oracle and args.oracle != "none" else None

    try:
        result = run_index_pass(
            db_path=args.db,
            vault_root=vault_arg,
            oracle_root=oracle_arg,
            full_rebuild=args.full,
            vacuum=args.vacuum,
        )
    except ConfigRefused as ex:
        print(str(ex), file=sys.stderr)
        return 78  # EX_CONFIG
    print(json.dumps(result, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
