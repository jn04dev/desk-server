#!/usr/bin/env python3
"""Which paths ATHENA may index, and which lane each document belongs to.

Holds the local folder configuration, the hard privacy block, the lexical denylist, the bulk and
backup rules, and the lane rules. Pure functions over path strings: nothing here opens a vault file.
Python 3.9+ stdlib only.
"""
from __future__ import annotations

import json
import os
import re
import unicodedata
from typing import Any, Dict, List, Optional, Sequence, Tuple

DEFAULT_ENTITIES_PATH = os.path.join(os.path.expanduser("~"), ".desk-v2", "athena-entities.json")

# Placeholder folder names shipped as an example. They belong to no real vault, so an index built from
# them silently stops refreshing the real folders while old rows keep answering searches.
DEMO_VAULT_DIRS = frozenset({"02 acme", "03 northwind", "04 aurora"})

_DEFAULT_CURATED_VAULT_DIRS: Tuple[str, ...] = (
    "00 Command Centre", "01 Meetings & Comms/01 Processed", "01 Meetings & Comms/02 Comms Log",
    "02 Acme", "03 Northwind", "04 Aurora", "07 Knowledge", "09 AI Tools/Agent Setup",
)


class ConfigRefused(RuntimeError):
    """The folder configuration is missing, unreadable or still the shipped example."""


def _load_entities_config() -> Tuple[Dict[str, Any], str]:
    """Return (config, problem). An explicit but unusable config is a problem, never a silent default."""
    explicit = os.environ.get("ATHENA_ENTITIES_JSON", "").strip()
    cfg_path = explicit or DEFAULT_ENTITIES_PATH
    if not os.path.isfile(cfg_path):
        return {}, (f"ATHENA_ENTITIES_JSON names a file that does not exist: {cfg_path}" if explicit else "")
    try:
        with open(cfg_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError) as ex:
        return {}, f"folder config is unreadable: {cfg_path} ({type(ex).__name__})"
    if not isinstance(data, dict):
        return {}, f"folder config is not a JSON object: {cfg_path}"
    dirs = data.get("curated_vault_dirs")
    if dirs is not None and (
        not isinstance(dirs, list) or not dirs or not all(isinstance(d, str) and d.strip(" /") for d in dirs)
    ):
        return {}, f"curated_vault_dirs must be a non-empty list of folder names: {cfg_path}"
    return data, ""


ENTITIES_CFG, CONFIG_PROBLEM = _load_entities_config()

CURATED_VAULT_DIRS: Tuple[str, ...] = tuple(
    d.strip().strip("/") for d in ENTITIES_CFG.get("curated_vault_dirs", _DEFAULT_CURATED_VAULT_DIRS)
)

_EXTRA_DENIED = frozenset(
    str(s).strip().lower()
    for s in list(ENTITIES_CFG.get("extra_denied_segments", []))
    + [x for x in os.environ.get("ATHENA_EXTRA_DENIED_DIRS", "").split(",") if x.strip()]
    if isinstance(s, str) and s.strip()
)

EXCLUDED_DIR_NAMES = frozenset({
    ".git", ".obsidian", ".smart-env", ".ssh", ".aws", ".m365-tokens",
    "node_modules", "__pycache__", "checkpoint-history",
}) | _EXTRA_DENIED

DENIED_SEGMENTS = frozenset({
    "health", "tax", "taxes", "payroll", "personal-finance", "credentials", "tokens",
    ".ssh", ".aws", ".git", ".obsidian", ".smart-env", ".m365-tokens", "node_modules",
}) | _EXTRA_DENIED

DENIED_SUBSTRINGS_IN_SEGMENT: Tuple[str, ...] = ("commissions", "compensation")
DENIED_SUFFIXES: Tuple[str, ...] = (".key", ".pem", ".p12", ".pfx", ".keychain")

# SQL LIKE patterns for post-index fail-closed invariant verification
SQL_DENIED_LIKE_PATTERNS: Tuple[str, ...] = (
    "%/08 personal/%", "08 personal/%",
    "%/health/%", "health/%", "%/tax/%", "tax/%", "%/taxes/%", "taxes/%",
    "%/payroll/%", "payroll/%", "%/personal-finance/%", "personal-finance/%",
    "%/credentials/%", "credentials/%", "%/tokens/%", "tokens/%",
    "%commissions%", "%compensation%", "%/.env", "%/.env.%", ".env", ".env.%",
    "%/id\\_rsa%", "%/id\\_ed25519%", "%.key", "%.pem", "%.p12", "%.pfx", "%.keychain",
    "%/.ssh/%", "%/.aws/%", "%/.m365-tokens/%",
)

# The personal folder is refused wherever its name appears in a path: as a folder, inside an archived copy,
# or flattened into a file name. Dates such as "2026-12-08 personal note" are not the folder.
_PERSONAL_RE = re.compile(r"(?<![0-9])(?<![0-9]{4} [0-9]{2} )0?8 ?personal(?![a-z])")

# Agent output kept beside notes: review rounds, gate runs, fixtures and copies. Searchable history, not notes.
BULK_DIR_NAMES = frozenset({
    "reviews", "review", "gates", "gate", "snapshots", "_snapshots", "backups", "_backups", "backup",
    "fixtures", "test-results", "test-artifacts", "build", "dist", "venv", "scratch", "runs",
})
_INSTRUCTION_DOT_DIRS = frozenset({".claude", ".agents"})
_BULK_DIR_PREFIXES: Tuple[str, ...] = ("gate-", "review-", "rg-", "regate")
_BULK_ROOTS: Tuple[str, ...] = ("06 work projects/", "09 ai tools/", "10 tools/")
_AGENT_MESSAGE_RE = re.compile(r"(?:BRIEF|RATINGS|RESULT|GATE|HANDBACK|ASK|PROMPT|REPLY)\b")
_BACKUP_RE = re.compile(
    r"\.bak|\.snapshot|\.pre-|\.proposed|[-. ]snapshot-20|\.orig$|\.journal-20|-conflict|\.before"
    r"|[-._ ]backup-20|^20\d{6}t\d{6}z-",
    re.IGNORECASE,
)

LANES: Tuple[str, ...] = ("notes", "logs", "oracles", "history")
_LOG_PATH_PARTS: Tuple[str, ...] = (
    "98 session memory/", "/98 memory/", "/daily/", "/daily notes/", "/transcripts/", "/02 comms log/", "/logs/",
)


def assert_config_usable() -> None:
    """Refuse to index with a broken config or with the shipped example folder names."""
    if CONFIG_PROBLEM:
        raise ConfigRefused(f"ATHENA_CONFIG_REFUSED: {CONFIG_PROBLEM}")
    unsafe = [d for d in CURATED_VAULT_DIRS if is_path_segment_denied(d)[0] or ".." in norm_slash(d).split("/") or d == "."]
    if unsafe:
        raise ConfigRefused(f"ATHENA_CONFIG_REFUSED: the folder list names {len(unsafe)} private or unsafe folder(s)")
    demo = [d for d in CURATED_VAULT_DIRS if d.split("/")[0].lower() in DEMO_VAULT_DIRS]
    if demo and os.environ.get("ATHENA_ALLOW_DEMO_FOLDERS") != "1":
        raise ConfigRefused(
            f"ATHENA_CONFIG_REFUSED: the folder list still has the example names {demo}. List your real folders "
            f"in {DEFAULT_ENTITIES_PATH} or in the file ATHENA_ENTITIES_JSON names (README, Custom ATHENA Entities)"
        )


def norm_slash(p: str) -> str:
    return p.replace("\\", "/")


def path_segments_lower(p: str) -> List[str]:
    return [seg.lower() for seg in norm_slash(p).split("/") if seg]


def is_personal_path(p: str) -> bool:
    """True when the personal folder's name appears anywhere in the path, in any case or separator style."""
    folded = unicodedata.normalize("NFKC", norm_slash(p)).replace("%20", " ")
    folded = "".join(ch for ch in folded if unicodedata.category(ch) != "Cf").lower()
    return _PERSONAL_RE.search(re.sub(r"[\s_.+\-]+", " ", folded)) is not None


def is_path_in_excluded_dir(p: str) -> bool:
    """Return True if any directory component of relative path p is in EXCLUDED_DIR_NAMES."""
    return any(seg in EXCLUDED_DIR_NAMES for seg in path_segments_lower(p)[:-1])


def is_path_segment_denied(p: str) -> Tuple[bool, str]:
    segs = path_segments_lower(p)
    if not segs:
        return True, "empty_path"
    if is_personal_path(p):
        return True, "denied_personal"
    for seg in segs:
        if seg in DENIED_SEGMENTS:
            return True, f"denied_dir:{seg}"
        for sub in DENIED_SUBSTRINGS_IN_SEGMENT:
            if sub in seg:
                return True, f"denied_segment:{sub}"
    base = segs[-1]
    if base == ".env" or base.startswith((".env.", "id_rsa", "id_ed25519")):
        return True, "denied_secret_file"
    for suf in DENIED_SUFFIXES:
        if base.endswith(suf):
            return True, f"denied_suffix:{suf}"
    return False, ""


def is_bulk_dir(rel_dir: str) -> bool:
    """True when the last folder of rel_dir holds copies or agent output that is never indexed."""
    low = norm_slash(rel_dir).lower()
    name = low.rsplit("/", 1)[-1]
    if (name.startswith(".") and name not in _INSTRUCTION_DOT_DIRS) or _BACKUP_RE.search(name) or name in ("snapshots", "_snapshots", "backups", "_backups"):
        return True
    if not f"{low}/".startswith(_BULK_ROOTS):
        return False
    return name in BULK_DIR_NAMES or name.startswith(_BULK_DIR_PREFIXES)


def is_bulk_file(rel_path: str) -> bool:
    """True for a dated backup of a note anywhere, or an agent hand-off file outside a project's reports."""
    norm = norm_slash(rel_path)
    name = norm.rsplit("/", 1)[-1]
    if _BACKUP_RE.search(name):
        return True
    low = norm.lower()
    if not low.startswith(_BULK_ROOTS) or "/reports/" in low:
        return False
    return _AGENT_MESSAGE_RE.match(name) is not None


def classify_lane(rel_path: str, source_root_kind: str, doc_type: str, status: str) -> str:
    """One lane per document. Retired documents are history wherever they live."""
    if status in ("superseded", "archived"):
        return "history"
    if source_root_kind == "oracle":
        return "oracles"
    low = f"/{norm_slash(rel_path).lower()}"
    if doc_type == "PJL" or any(part in low for part in _LOG_PATH_PARTS):
        return "logs"
    return "notes"


def split_configured(dirs: Optional[Sequence[str]] = None) -> Tuple[str, ...]:
    """Configured folders with nested duplicates removed, so no file is walked twice."""
    out: List[str] = []
    for d in sorted(set(dirs if dirs is not None else CURATED_VAULT_DIRS), key=len):
        if not any(d == kept or d.startswith(f"{kept}/") for kept in out):
            out.append(d)
    return tuple(sorted(out))
