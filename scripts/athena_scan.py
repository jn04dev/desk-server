#!/usr/bin/env python3
"""No-hydration Darwin file I/O and allowlisted vault/oracle scanner for ATHENA Fast Index.

Python 3.9+ stdlib only. Enforces setiopolicy_np(3, 0, 1), O_NOFOLLOW directory walks,
SF_DATALESS checks, byte-count verification, and strict privacy denylist screening.
"""
from __future__ import annotations

import ctypes
import errno
import os
import stat
import sys
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from athena_extract import is_path_denied
from athena_policy import (
    CURATED_VAULT_DIRS,
    EXCLUDED_DIR_NAMES,
    is_bulk_dir,
    is_bulk_file,
    is_path_in_excluded_dir,
    split_configured,
)

# Apple TN3150 verified constants on Darwin arm64
IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES = 3
IOPOL_SCOPE_PROCESS = 0
IOPOL_MATERIALIZE_DATALESS_FILES_OFF = 1
SF_DATALESS = 0x40000000

MAX_DOC_BYTES = 2 * 1024 * 1024  # 2 MB cap per Markdown file

_ORACLE_EXCLUDED_DIRS = frozenset({"staging", "sources", "snapshots", "raw", "cache"})


def enforce_no_hydrate_policy() -> Dict[str, Any]:
    """Set Darwin IOPOL_MATERIALIZE_DATALESS_FILES_OFF (3, 0, 1) before touching any file."""
    if sys.platform != "darwin":
        return {"platform": sys.platform, "applied": False, "before": None, "after": None, "rc": 0}
    libc = ctypes.CDLL(None, use_errno=True)
    before = libc.getiopolicy_np(IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES, IOPOL_SCOPE_PROCESS)
    rc = libc.setiopolicy_np(
        IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES,
        IOPOL_SCOPE_PROCESS,
        IOPOL_MATERIALIZE_DATALESS_FILES_OFF,
    )
    after = libc.getiopolicy_np(IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES, IOPOL_SCOPE_PROCESS)
    return {
        "platform": "darwin",
        "applied": rc == 0 and after == 1,
        "before": int(before),
        "after": int(after),
        "rc": int(rc),
    }


def is_stat_dataless(st: os.stat_result) -> bool:
    flags = getattr(st, "st_flags", 0)
    return bool(flags & SF_DATALESS)


def safe_read_local_file(
    raw_path: str,
    canonical_roots: Sequence[str],
    root_fd: int = -1,
    root_canon: Optional[str] = None,
) -> Tuple[Optional[bytes], Optional[os.stat_result], Optional[str], Optional[str]]:
    """Triple-lock safe local read anchored to a trusted O_NOFOLLOW directory descriptor."""
    try:
        st = os.lstat(raw_path)
    except OSError as ex:
        if ex.errno == errno.EDEADLK:
            return None, None, "cloud_only_skipped", "lstat_edeadlk"
        return None, None, "read_error", str(ex.errno)

    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return None, st, "denied_skipped", "not_regular_file_or_symlink"

    try:
        real_path = os.path.realpath(raw_path)
    except OSError:
        return None, st, "denied_skipped", "realpath_failed"

    denied, reason = is_path_denied(raw_path, real_path, canonical_roots)
    if denied:
        return None, st, "denied_skipped", reason

    if is_stat_dataless(st):
        return None, st, "cloud_only_skipped", "sf_dataless"

    if st.st_size > MAX_DOC_BYTES:
        return None, st, "oversize_skipped", f"size={st.st_size}"

    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    real_norm = os.path.normpath(real_path)
    if root_fd >= 0 and root_canon:
        base_norm = os.path.normpath(root_canon)
        if not real_norm.startswith(base_norm + os.sep):
            return None, st, "denied_skipped", "outside_root_fd"
        rel_inside = os.path.relpath(real_norm, base_norm)
    else:
        anchor_root: Optional[str] = None
        for root in canonical_roots:
            r_norm = os.path.normpath(root)
            if real_norm.startswith(r_norm + os.sep):
                anchor_root = r_norm
                break
        if anchor_root is None:
            return None, st, "denied_skipped", "no_matching_anchor_root"
        rel_inside = os.path.relpath(real_norm, anchor_root)

    rel_parts = [p for p in rel_inside.split(os.sep) if p and p != "."]
    if not rel_parts or any(p == ".." for p in rel_parts):
        return None, st, "denied_skipped", "invalid_rel_parts"

    dir_fd = -1
    owns_dir_fd = False
    fd = -1
    try:
        if root_fd >= 0 and root_canon:
            dir_fd = root_fd
        else:
            dir_fd = os.open(anchor_root, dir_flags)  # type: ignore[arg-type]
            owns_dir_fd = True
        for part in rel_parts[:-1]:
            next_fd = os.open(part, dir_flags, dir_fd=dir_fd)
            if owns_dir_fd:
                os.close(dir_fd)
            dir_fd = next_fd
            owns_dir_fd = True
        fd = os.open(rel_parts[-1], flags, dir_fd=dir_fd)
        if owns_dir_fd:
            os.close(dir_fd)
            owns_dir_fd = False
        dir_fd = -1

        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode):
            return None, fst, "denied_skipped", "fstat_not_regular"
        if is_stat_dataless(fst):
            return None, fst, "cloud_only_skipped", "fstat_sf_dataless"
        chunks: List[bytes] = []
        total = 0
        while True:
            block = os.read(fd, 65536)
            if not block:
                break
            chunks.append(block)
            total += len(block)
            if total > MAX_DOC_BYTES:
                return None, fst, "oversize_skipped", "read_exceeded_cap"
        data = b"".join(chunks)
        if len(data) != fst.st_size:
            return None, fst, "cloud_only_skipped", f"size_mismatch:{len(data)}!={fst.st_size}"
        return data, fst, None, None
    except OSError as ex:
        if ex.errno == errno.EDEADLK:
            return None, st, "cloud_only_skipped", "open_or_read_edeadlk"
        if ex.errno in (errno.ELOOP, errno.ENOTDIR):
            return None, st, "denied_skipped", "symlink_eloop"
        return None, st, "read_error", str(ex.errno)
    finally:
        if owns_dir_fd and dir_fd >= 0:
            try:
                os.close(dir_fd)
            except OSError:
                pass
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass


def _is_non_symlink_dir(p: str) -> bool:
    try:
        st = os.lstat(p)
        return not stat.S_ISLNK(st.st_mode) and stat.S_ISDIR(st.st_mode)
    except OSError:
        return False


def probe_subpath(root_dir: str, rel_subpath: str) -> str:
    """What sits at rel_subpath, checking every component: "ok", "missing", "refused" (a symlink, a non-folder or
    ".."), "cloud_only", or "unreadable". Only the first three prove what is there; the last two prove nothing,
    so rows under them are kept."""
    cur = root_dir
    for part in [p for p in rel_subpath.replace("\\", "/").split("/") if p and p != "."]:
        if part == "..":
            return "refused"
        cur = os.path.join(cur, part)
        try:
            st = os.lstat(cur)
        except (FileNotFoundError, NotADirectoryError):
            return "missing"
        except OSError as ex:
            return "cloud_only" if ex.errno == errno.EDEADLK else "unreadable"
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            return "refused"
        if is_stat_dataless(st):
            return "cloud_only"
    try:
        real, want = os.path.realpath(cur), os.path.join(os.path.realpath(root_dir), os.path.relpath(cur, root_dir))
    except OSError:
        return "unreadable"
    return "ok" if real == os.path.normpath(want) else "refused"


WORK_PROJECTS_DIR = "06 Work Projects"


def configured_folders() -> Tuple[str, ...]:
    """Every vault folder the index maintains: the configured list plus the work projects."""
    return split_configured((*CURATED_VAULT_DIRS, WORK_PROJECTS_DIR))


def collect_allowlisted_files(
    vault_root: Optional[str],
    oracle_root: Optional[str],
    stats: Dict[str, Any],
) -> Tuple[List[Tuple[str, str, str, str]], Set[str], Set[str], List[str]]:
    """Return (candidates, completed_prefixes, unread_prefixes, scan_errors).

    completed_prefixes names every tree that was walked. unread_prefixes names the folders inside them that
    could not be listed (cloud-only or a read error). A row may be dropped only when its path is under a
    completed prefix and under no unread one, so a folder OneDrive has not downloaded never loses its rows.
    """
    candidates: List[Tuple[str, str, str, str]] = []
    completed_prefixes: Set[str] = set()
    unread_prefixes: Set[str] = set()
    scan_errors: List[str] = []

    def probe(root_dir: str, rel: str, label: str) -> str:
        """probe_subpath, counted. A folder that could not be looked at goes to unread_prefixes as label/."""
        state = probe_subpath(root_dir, rel)
        if state == "refused":
            stats["denied_skipped"] += 1
        elif state in ("cloud_only", "unreadable"):
            unread_prefixes.add(f"{label}/")
            if state == "cloud_only":
                stats["cloud_only_skipped"] += 1
            else:
                scan_errors.append(f"folder_unreadable:{os.path.basename(label)}")
        return state

    def walk_md_tree(start_dir: str, root_base: str, prefix: str, root_kind: str) -> bool:
        if not _is_non_symlink_dir(start_dir):
            if os.path.islink(start_dir):
                stats["denied_skipped"] += 1
            return False
        subtree_root = os.path.realpath(start_dir)
        canon_base = os.path.realpath(root_base)
        if subtree_root != canon_base and not subtree_root.startswith(canon_base + os.sep):
            stats["denied_skipped"] += 1
            return False

        def rel_key_of(p: str) -> str:
            return prefix + os.path.relpath(p, root_base).replace("\\", "/")

        stack = [start_dir]
        while stack:
            cur = stack.pop()
            try:
                with os.scandir(cur) as it:
                    for entry in it:
                        name = entry.name
                        low_name = name.lower()
                        if name in EXCLUDED_DIR_NAMES or low_name in EXCLUDED_DIR_NAMES:
                            continue
                        if root_kind == "oracle" and low_name in _ORACLE_EXCLUDED_DIRS:
                            continue
                        try:
                            st = entry.stat(follow_symlinks=False)
                        except OSError as ex:
                            unread_prefixes.add(f"{rel_key_of(entry.path)}/")  # matches the entry and all under it
                            if ex.errno == errno.EDEADLK:
                                stats["cloud_only_skipped"] += 1
                            continue
                        if entry.is_symlink():
                            stats["denied_skipped"] += 1
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            real_d = os.path.realpath(entry.path)
                            denied, _ = is_path_denied(entry.path, real_d, [subtree_root])
                            if denied:
                                stats["denied_skipped"] += 1
                                continue
                            rel_dir = rel_key_of(entry.path)
                            if root_kind == "vault" and is_bulk_dir(rel_dir):
                                stats["bulk_dirs_skipped"] = stats.get("bulk_dirs_skipped", 0) + 1
                                continue
                            if is_stat_dataless(st):
                                unread_prefixes.add(f"{rel_dir}/")
                                stats["cloud_only_skipped"] += 1
                                continue
                            stack.append(entry.path)
                            continue
                        if not low_name.endswith(".md"):
                            continue
                        rel_key = rel_key_of(entry.path)
                        if is_path_in_excluded_dir(rel_key):
                            continue
                        if root_kind == "vault" and is_bulk_file(rel_key):
                            stats["bulk_files_skipped"] = stats.get("bulk_files_skipped", 0) + 1
                            continue
                        candidates.append((rel_key, entry.path, root_kind, subtree_root))
            except OSError as ex:
                unread_prefixes.add(f"{rel_key_of(cur)}/")
                if ex.errno == errno.EDEADLK:
                    stats["cloud_only_skipped"] += 1
                else:
                    scan_errors.append(f"scandir_error:{os.path.basename(cur)}:{ex.errno}")
        return True

    if vault_root:
        if not _is_non_symlink_dir(vault_root):
            scan_errors.append("vault_root_unavailable")
        else:
            # 1. Configured vault folders, then the work projects (every path component verified non-symlink)
            missing: List[str] = []
            for rel_dir in configured_folders():
                state = probe(vault_root, rel_dir, rel_dir)
                if state == "missing":
                    missing.append(rel_dir)
                if state in ("missing", "refused"):
                    completed_prefixes.add(f"{rel_dir}/")
                elif state == "ok":
                    if walk_md_tree(os.path.join(vault_root, rel_dir), vault_root, "", "vault"):
                        completed_prefixes.add(f"{rel_dir}/")
                    else:  # it changed between the two looks
                        unread_prefixes.add(f"{rel_dir}/")
            stats["missing_folders"] = missing

    # 2. Local House Oracles under ~/oracle-corpora/ (ONLY approved <corpus>/distilled/ subtrees)
    if oracle_root:
        if not _is_non_symlink_dir(oracle_root):
            scan_errors.append("oracle_root_unavailable")
        else:
            forge = "oracle-forge-corpus"
            state = probe(oracle_root, forge, "oracle")
            if state in ("ok", "missing"):
                scan_base = os.path.join(oracle_root, forge) if state == "ok" else oracle_root
                oracle_ok = True
                try:
                    with os.scandir(scan_base) as it:
                        for entry in it:
                            if entry.is_symlink():
                                stats["denied_skipped"] += 1
                                continue
                            lname = entry.name.lower()
                            if lname in _ORACLE_EXCLUDED_DIRS or entry.name in EXCLUDED_DIR_NAMES or lname in EXCLUDED_DIR_NAMES:
                                continue
                            if entry.is_dir(follow_symlinks=False):
                                distilled = os.path.join(entry.path, "distilled")
                                label = "oracle/" + os.path.relpath(distilled, oracle_root).replace("\\", "/")
                                if probe(entry.path, "distilled", label) == "ok":
                                    if not walk_md_tree(distilled, oracle_root, "oracle/", "oracle"):
                                        oracle_ok = False
                except OSError as ex:
                    oracle_ok = False
                    scan_errors.append(f"oracle_scan_error:{ex.errno}")
                if oracle_ok:
                    completed_prefixes.add("oracle/")
            elif state == "refused":
                completed_prefixes.add("oracle/")

    candidates.sort(key=lambda x: x[0])
    return candidates, completed_prefixes, unread_prefixes, scan_errors
