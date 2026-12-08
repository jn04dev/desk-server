#!/usr/bin/env python3
"""Pure extraction, privacy denylist, secrets filter, and bi-temporal fact helpers for ATHENA Fast Index v1.

Python 3.9+ stdlib only. Zero external dependencies.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
from typing import Any, Dict, List, Optional, Sequence, Tuple


def _load_entities_config() -> Dict[str, Any]:
    """Load optional local entity/directory configuration from ATHENA_ENTITIES_JSON."""
    cfg_path = os.environ.get("ATHENA_ENTITIES_JSON", "").strip()
    if not cfg_path or not os.path.isfile(cfg_path):
        return {}
    try:
        with open(cfg_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


_ENTITIES_CFG = _load_entities_config()

# Curated vault allowlist (relative to vault root; override via ATHENA_ENTITIES_JSON)
_DEFAULT_CURATED_VAULT_DIRS: Tuple[str, ...] = (
    "00 Command Centre", "01 Meetings & Comms/01 Processed", "01 Meetings & Comms/02 Comms Log",
    "02 Acme", "03 Northwind", "04 Aurora", "07 Knowledge", "09 AI Tools/Agent Setup",
)
CURATED_VAULT_DIRS: Tuple[str, ...] = tuple(
    str(d) for d in _ENTITIES_CFG.get("curated_vault_dirs", _DEFAULT_CURATED_VAULT_DIRS) if isinstance(d, str) and d.strip()
) or _DEFAULT_CURATED_VAULT_DIRS

_EXTRA_DENIED = frozenset(
    str(s).strip().lower()
    for s in list(_ENTITIES_CFG.get("extra_denied_segments", []))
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
DENIED_BASENAME_PREFIXES: Tuple[str, ...] = (".env", "id_rsa", "id_ed25519")

# SQL LIKE patterns for post-index fail-closed invariant verification
SQL_DENIED_LIKE_PATTERNS: Tuple[str, ...] = (
    "%/health/%", "health/%", "%/tax/%", "tax/%", "%/taxes/%", "taxes/%",
    "%/payroll/%", "payroll/%", "%/personal-finance/%", "personal-finance/%",
    "%/credentials/%", "credentials/%", "%/tokens/%", "tokens/%",
    "%commissions%", "%compensation%", "%/.env", "%/.env.%", ".env", ".env.%",
    "%/id\\_rsa%", "%/id\\_ed25519%", "%.key", "%.pem", "%.p12", "%.pfx", "%.keychain",
    "%/.ssh/%", "%/.aws/%", "%/.m365-tokens/%",
)

# Secret / credential / payment-card drop patterns
_PRIVATE_KEY_RE = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----")
_PRIVATE_KEY_END_RE = re.compile(r"-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----")
_TOKEN_SECRET_RE = re.compile(
    r"\b(?:"
    r"sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}"
    r"|sk_(?:live|test)_[A-Za-z0-9]{16,}"
    r"|rk_(?:live|test)_[A-Za-z0-9]{16,}"
    r"|github_pat_[A-Za-z0-9_]{20,}"
    r"|glpat-[A-Za-z0-9_-]{20,}"
    r"|lpt_[A-Za-z0-9._~+/-]{16,}"
    r"|gh[pousr]_[A-Za-z0-9]{20,}"
    r"|AIza[0-9A-Za-z_-]{30,}"
    r"|xox[baprs]-[A-Za-z0-9-]{16,}"
    r"|AKIA[0-9A-Z]{16}"
    r")\b"
)
_BEARER_SECRET_RE = re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{24,}\b", re.IGNORECASE)
_CARD_CANDIDATE_RE = re.compile(
    r"(?<![0-9$])(?<![0-9][.\-])(?:"
    r"(?:\d{4}[ \-]){3}\d{4,7}"
    r"|\d{4}[ \-]\d{6}[ \-]\d{5}"
    r"|[23456]\d{12,18}"
    r")(?![0-9])(?![.\-][0-9])"
)

# Exact-identifier extraction regexes
_ISO_DATE_RE = re.compile(r"\b((?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\b")
_CODE_ID_RE = re.compile(r"\b([A-Za-z]{1,6}-\d{1,6})\b")
_PR_ID_RE = re.compile(r"\bPR\s*#\s*(\d{1,6})\b", re.IGNORECASE)
_MONEY_RE = re.compile(
    r"(?:(?:\$|USD\s*|MXN\s*|GBP\s*|EUR\s*|£|€)\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s*([KkMmBb])\b)?)(?![0-9,])(?!\.[0-9])"
)
_AREA_RE = re.compile(
    r"(?<![0-9\.])(\d+(?:\.\d+)?)\s*(?:ha|hectares?|hectáreas?)\b",
    re.IGNORECASE,
)

# Inline deterministic fact syntax: Fact: subject | attribute = value [unit]
_INLINE_FACT_RE = re.compile(
    r"^\s*(?:[-*]\s*)?(?:>\s*)?Fact:\s*([^|=\n]{2,64})\|\s*([^=\n]{2,64})=\s*([^\n]{1,120})$",
    re.IGNORECASE,
)

# Pre-built card specifications (entity/project/person dossiers; override via ATHENA_ENTITIES_JSON)
def _card(key: str, display: str, kind: str, entity: str, aliases: List[str]) -> Dict[str, Any]:
    return {"key": key, "display": display, "kind": kind, "entity": entity, "aliases": aliases}

_DEFAULT_CARD_SPECS: Tuple[Dict[str, Any], ...] = (
    _card("northwind", "Northwind Labs", "entity", "northwind", ["northwind", "northwind labs", "northwind-labs"]),
    _card("acme", "Acme Corp", "entity", "acme", ["acme", "acme corp", "acme-corp"]),
    _card("aurora", "Project Aurora", "project", "aurora", ["project aurora", "aurora"]),
    _card("erp-upgrade", "ERP Upgrade", "project", "erp-upgrade", ["erp", "erp v2", "erp-upgrade"]),
    _card("desk", "Desk Server", "project", "desk", ["desk", "desk v2", "desk-v2", "desk-server", "cockpit"]),
    _card("alice", "Alice", "person", "global", ["alice", "alice chen"]),
    _card("bob", "Bob", "person", "global", ["bob"]),
    _card("carol", "Carol", "person", "global", ["carol"]),
    _card("dana", "Dana", "person", "global", ["dana"]),
    _card("evan", "Evan", "person", "global", ["evan"]),
)
CARD_SPECS: Tuple[Dict[str, Any], ...] = tuple(
    s for s in _ENTITIES_CFG.get("card_specs", _DEFAULT_CARD_SPECS) if isinstance(s, dict) and s.get("key")
) or _DEFAULT_CARD_SPECS

_ENTITY_PATH_RULES: Tuple[Dict[str, Any], ...] = tuple(
    r for r in _ENTITIES_CFG.get("entity_path_rules", ()) if isinstance(r, dict) and r.get("entity")
)


def _norm_slash(p: str) -> str:
    return p.replace("\\", "/")


def _path_segments_lower(p: str) -> List[str]:
    return [seg.lower() for seg in _norm_slash(p).split("/") if seg]


def is_path_in_excluded_dir(p: str) -> bool:
    """Return True if any directory component of relative path p is in EXCLUDED_DIR_NAMES."""
    segs = _path_segments_lower(p)
    return any(seg in EXCLUDED_DIR_NAMES for seg in segs[:-1])


def is_path_segment_denied(p: str) -> Tuple[bool, str]:
    segs = _path_segments_lower(p)
    if not segs:
        return True, "empty_path"
    for i, seg in enumerate(segs):
        if seg in DENIED_SEGMENTS:
            return True, f"denied_dir:{seg}"
        for sub in DENIED_SUBSTRINGS_IN_SEGMENT:
            if sub in seg:
                return True, f"denied_segment:{sub}"
        if seg == "08 personal" and i + 1 < len(segs) and segs[i + 1] in ("health", "tax"):
            return True, f"denied_personal:{segs[i + 1]}"
    base = segs[-1]
    if base == ".env" or base.startswith(".env.") or base.startswith("id_rsa") or base.startswith("id_ed25519"):
        return True, "denied_secret_file"
    for suf in DENIED_SUFFIXES:
        if base.endswith(suf):
            return True, f"denied_suffix:{suf}"
    return False, ""


def is_path_denied(raw_path: str, real_path: str, canonical_roots: Sequence[str]) -> Tuple[bool, str]:
    """Fail-closed privacy denylist checked on BOTH raw path and canonical realpath."""
    denied_raw, reason_raw = is_path_segment_denied(raw_path)
    if denied_raw:
        return True, reason_raw
    denied_real, reason_real = is_path_segment_denied(real_path)
    if denied_real:
        return True, reason_real
    if contains_secret(raw_path) or contains_secret(real_path):
        return True, "secret_in_path"

    real_norm = os.path.normpath(real_path)
    inside = False
    for root in canonical_roots:
        r_norm = os.path.normpath(root)
        if real_norm == r_norm or real_norm.startswith(r_norm + os.sep):
            inside = True
            break
    if not inside:
        return True, "symlink_root_escape"
    return False, ""


def _luhn_valid(digits: str) -> bool:
    if not (13 <= len(digits) <= 19) or not digits.isdigit():
        return False
    if digits[0] not in ("2", "3", "4", "5", "6"):
        return False
    if digits == digits[0] * len(digits):
        return False
    total = 0
    for idx, ch in enumerate(reversed(digits)):
        n = ord(ch) - 48
        if idx % 2 == 1:
            n *= 2
            if n > 9:
                n -= 9
        total += n
    return total % 10 == 0


def contains_secret(text: str) -> bool:
    """Return True if chunk contains private keys, API tokens, or Luhn-valid payment cards."""
    if _PRIVATE_KEY_RE.search(text):
        return True
    if _TOKEN_SECRET_RE.search(text):
        return True
    if _BEARER_SECRET_RE.search(text):
        return True
    for m in _CARD_CANDIDATE_RE.finditer(text):
        digits = re.sub(r"\D", "", m.group(0))
        if _luhn_valid(digits):
            return True
    return False


def strip_private_key_blocks(text: str) -> Tuple[str, int]:
    """Remove complete PEM private-key blocks (or through EOF if unterminated), preserving 1-based line numbers."""
    if not _PRIVATE_KEY_RE.search(text):
        return text, 0
    out_lines: List[str] = []
    in_key = False
    blocks = 0
    for line in text.splitlines():
        if not in_key and _PRIVATE_KEY_RE.search(line):
            in_key = True
            blocks += 1
            out_lines.append("")
            if _PRIVATE_KEY_END_RE.search(line):
                in_key = False
            continue
        if in_key:
            out_lines.append("")
            if _PRIVATE_KEY_END_RE.search(line):
                in_key = False
            continue
        out_lines.append(line)
    return "\n".join(out_lines), blocks


def fact_contains_secret(fct: Dict[str, Any]) -> bool:
    """Screen every persisted fact field before SQLite insertion."""
    for field in ("subject", "attribute", "value", "unit", "valid_from", "superseded_by_ref", "quote"):
        val = fct.get(field)
        if val and contains_secret(str(val)):
            return True
    return False


def parse_frontmatter(text: str) -> Tuple[Dict[str, Any], int]:
    """Parse YAML frontmatter without PyYAML. Returns (meta_dict, body_start_line_1based)."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, 1
    end_idx = -1
    for i in range(1, min(len(lines), 220)):
        if lines[i].strip() in ("---", "..."):
            end_idx = i
            break
    if end_idx < 0:
        return {}, 1

    meta: Dict[str, Any] = {}
    list_key: Optional[str] = None
    cur_item: Optional[Dict[str, str]] = None

    for raw_line in lines[1:end_idx]:
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw_line) - len(raw_line.lstrip(" "))

        if indent == 0 and ":" in raw_line and not stripped.startswith("- "):
            list_key = None
            cur_item = None
            k, v = raw_line.split(":", 1)
            key = k.strip().lower().replace(" ", "_")
            val = v.strip().strip('"').strip("'")
            if val == "":
                meta[key] = []
                list_key = key
            else:
                meta[key] = val
            continue

        if list_key is not None:
            if stripped.startswith("- "):
                rest = stripped[2:].strip()
                if ":" in rest:
                    k2, v2 = rest.split(":", 1)
                    cur_item = {k2.strip().lower(): v2.strip().strip('"').strip("'")}
                    if isinstance(meta.get(list_key), list):
                        meta[list_key].append(cur_item)
                else:
                    cur_item = None
                    if isinstance(meta.get(list_key), list):
                        meta[list_key].append(rest.strip('"').strip("'"))
            elif cur_item is not None and ":" in stripped:
                k2, v2 = stripped.split(":", 1)
                cur_item[k2.strip().lower()] = v2.strip().strip('"').strip("'")

    return meta, end_idx + 2


def classify_document(rel_path: str, source_root_kind: str, meta: Dict[str, Any]) -> Dict[str, Any]:
    """Determine doc_type, entity, status, authority_rank, title, doc_date, valid_from, superseded_by."""
    norm = _norm_slash(rel_path)
    low = norm.lower()
    base = os.path.basename(norm)
    stem = os.path.splitext(base)[0]

    # Doc type
    fm_type = str(meta.get("type") or "").strip().lower()
    if source_root_kind == "oracle" or "/oracles/" in low:
        doc_type = "ORACLE"
    elif stem.startswith("DD - ") or stem.startswith("DD-") or fm_type in ("dd", "decision", "decision-doc"):
        doc_type = "DD"
    elif stem.startswith("PIC - ") or stem.startswith("PIC-") or "/pickups/" in low or fm_type in ("pic", "pickup"):
        doc_type = "PIC"
    elif stem.startswith("SPC - ") or stem.startswith("SPC-") or fm_type in ("spc", "spec"):
        doc_type = "SPC"
    elif stem.startswith("PD - ") or stem.startswith("PD-") or fm_type in ("pd", "product-definition"):
        doc_type = "PD"
    elif stem.upper().startswith("PJL") or fm_type in ("pjl", "project-log"):
        doc_type = "PJL"
    elif stem.startswith("MN - ") or stem.startswith("MN-") or "01 meetings & comms/01 processed" in low or fm_type in ("mn", "meeting"):
        doc_type = "MN"
    elif stem.startswith("EB - ") or stem.startswith("EB-") or fm_type in ("eb", "exec-brief"):
        doc_type = "EB"
    elif stem.startswith("RE - ") or stem.startswith("RE-") or "/reports/" in low or fm_type in ("re", "report"):
        doc_type = "RE"
    elif "07 knowledge/claims/" in low or fm_type == "claim":
        doc_type = "CLAIM"
    elif low.startswith("00 command centre/") or base.lower() == "agents.md" or low.startswith("09 ai tools/agent setup/"):
        doc_type = "CORE"
    else:
        doc_type = "NOTE"

    # Entity (screen frontmatter entity before normalization; fall back to path-derived entity if sensitive)
    raw_fm_entity = str(meta.get("entity") or "").strip()
    fm_entity = "" if (raw_fm_entity and contains_secret(raw_fm_entity)) else raw_fm_entity.lower()
    if fm_entity:
        entity = fm_entity
    else:
        matched_custom = ""
        for rule in _ENTITY_PATH_RULES:
            prefixes = rule.get("prefixes") or ()
            contains = rule.get("contains") or ()
            if any(low.startswith(str(p).lower()) for p in prefixes) or any(str(c).lower() in low for c in contains):
                matched_custom = str(rule["entity"]).strip().lower()
                break
        if matched_custom:
            entity = matched_custom
        elif (
            low.startswith("04 aurora/")
            or "project aurora" in low
            or "project-aurora" in low
            or "/aurora" in low
            or "aurora-" in low
            or "aurora " in low
        ):
            entity = "aurora"
        elif low.startswith("03 northwind/") or "northwind" in low:
            entity = "northwind"
        elif low.startswith("02 acme/") or "/acme/" in low or "/acme-" in low or "acme " in low:
            entity = "acme"
        elif "erp-upgrade" in low or "erp-v2" in low:
            entity = "erp-upgrade"
        elif "desk" in low:
            entity = "desk"
        else:
            entity = "global"

    # Status & supersession (never persist a credential-bearing superseded_by string)
    raw_superseded_by = str(meta.get("superseded_by") or meta.get("merged_into") or "").strip() or None
    superseded_by = None if (raw_superseded_by and contains_secret(raw_superseded_by)) else raw_superseded_by
    raw_status = str(meta.get("status") or "").strip().lower()
    if raw_superseded_by or raw_status in ("superseded", "merged", "replaced"):
        status = "superseded"
    elif low.startswith("99 archive/") or raw_status in (
        "archived",
        "closed",
        "done",
        "completed",
        "complete",
        "retired",
        "cancelled",
        "canceled",
    ):
        status = "archived"
    elif raw_status in ("draft", "wip"):
        status = "draft"
    elif raw_status == "parked":
        status = "parked"
    else:
        status = "active"

    # Authority rank
    if status in ("superseded", "archived"):
        authority_rank = 5
    elif status == "draft":
        authority_rank = 40
    elif doc_type in ("DD", "CORE", "PIC", "ORACLE", "CLAIM"):
        authority_rank = 100
    elif doc_type in ("MN", "PJL", "SPC", "PD", "EB", "RE"):
        authority_rank = 75
    else:
        authority_rank = 40

    # Date & valid_from (from frontmatter or filename, NEVER file mtime)
    doc_date: Optional[str] = None
    for k in ("valid_from", "date_modified", "date", "date_created", "updated"):
        v = str(meta.get(k) or "").strip()
        m = _ISO_DATE_RE.search(v)
        if m:
            doc_date = m.group(1)
            break
    if not doc_date:
        m = _ISO_DATE_RE.search(norm)
        if m:
            doc_date = m.group(1)

    valid_from: Optional[str] = None
    vf_raw = str(meta.get("valid_from") or "").strip()
    if vf_raw:
        m = _ISO_DATE_RE.search(vf_raw)
        if m:
            valid_from = m.group(1)
    if not valid_from and doc_date:
        valid_from = doc_date

    raw_title = str(meta.get("title") or "").strip() or stem
    title = (stem if not contains_secret(stem) else "Untitled") if contains_secret(raw_title) else raw_title

    return {
        "doc_type": doc_type,
        "entity": entity,
        "status": status,
        "authority_rank": authority_rank,
        "title": title[:200],
        "doc_date": doc_date,
        "valid_from": valid_from,
        "superseded_by": superseded_by,
    }


def make_l0_abstract(text: str, body_start_line: int, title: str) -> str:
    """Deterministic <= 320-char L0 abstract from first meaningful non-heading paragraph."""
    lines = text.splitlines()[max(0, body_start_line - 1) :]
    parts: List[str] = []
    for line in lines:
        s = line.strip()
        if not s or s.startswith("#") or s.startswith("---") or s.startswith("```"):
            continue
        s = re.sub(r"\s+", " ", s)
        parts.append(s)
        if sum(len(x) for x in parts) >= 280:
            break
    joined = " ".join(parts).strip()
    if not joined:
        return title[:240]
    return joined[:320]


_DOC_TYPE_NOUNS: Dict[str, str] = {
    "RE": "report",
    "DD": "decision",
    "SPC": "spec",
    "PIC": "pickup",
    "MN": "meeting",
    "PJL": "log",
    "EB": "brief",
    "PD": "product",
    "ORACLE": "oracle",
    "CLAIM": "claim",
    "CORE": "core",
    "NOTE": "note",
}


def format_chunk_context_header(
    title: str,
    doc_type: Optional[str] = None,
    entity: Optional[str] = None,
    status: Optional[str] = None,
    doc_date: Optional[str] = None,
) -> str:
    """Build a compact deterministic one-line metadata header for FTS5 chunk indexing ($0 LLM cost)."""
    parts: List[str] = []
    clean_title = re.sub(r"\s+", " ", (title or "").strip())[:140]
    if clean_title and not contains_secret(clean_title):
        parts.append(f"Doc: {clean_title}")
    if doc_type:
        dt = doc_type.strip().upper()
        noun = _DOC_TYPE_NOUNS.get(dt, "")
        parts.append(f"Type: {dt} {noun}".strip() if noun else f"Type: {dt}")
    if entity:
        ent = entity.strip().lower()
        if ent and not contains_secret(ent):
            spaced = re.sub(r"[-_]+", " ", ent).strip()
            ent_label = f"{ent} ({spaced})" if spaced != ent else ent
            parts.append(f"Entity: {ent_label}")
    if status:
        st = status.strip().lower()
        if st:
            parts.append(f"Status: {st}")
    if doc_date:
        dd = doc_date.strip()
        if dd and not contains_secret(dd):
            parts.append(f"Date: {dd}")
    return f"[{' | '.join(parts)}]" if parts else ""


def chunk_markdown(
    text: str,
    title: str,
    max_chars: int = 1600,
    doc_meta: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """Heading-aware Markdown chunker with exact 1-based start_line..end_line, context header, and sha256."""
    lines = text.splitlines()
    if not lines:
        return []

    context_header = format_chunk_context_header(
        title=title,
        doc_type=str(doc_meta.get("doc_type") or "") if doc_meta else None,
        entity=str(doc_meta.get("entity") or "") if doc_meta else None,
        status=str(doc_meta.get("status") or "") if doc_meta else None,
        doc_date=str(doc_meta.get("doc_date") or "") if doc_meta else None,
    )

    heading_stack: List[Tuple[int, str]] = []
    chunks: List[Dict[str, Any]] = []
    buf: List[str] = []
    buf_start = 1
    buf_chars = 0
    cur_heading = title
    in_fence = False
    fence_char = ""

    def flush(end_line: int) -> None:
        nonlocal buf, buf_chars
        if not buf:
            return
        start_trim = 0
        while start_trim < len(buf) and buf[start_trim].strip() == "":
            start_trim += 1
        end_trim = len(buf)
        while end_trim > start_trim and buf[end_trim - 1].strip() == "":
            end_trim -= 1
        trimmed = buf[start_trim:end_trim]
        if trimmed:
            body = "\n".join(trimmed)
            actual_start = buf_start + start_trim
            actual_end = actual_start + len(trimmed) - 1
            sha = hashlib.sha256(body.encode("utf-8", errors="replace")).hexdigest()
            chunks.append({
                "title": title,
                "heading_path": cur_heading[:220],
                "context_header": context_header,
                "start_line": actual_start,
                "end_line": actual_end,
                "sha256": sha,
                "token_est": max(1, (len(body) + 3) // 4),
                "body": body,
            })
        buf = []
        buf_chars = 0

    for idx, line in enumerate(lines, 1):
        stripped = line.lstrip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            ch = stripped[0]
            if not in_fence:
                in_fence = True
                fence_char = ch
            elif ch == fence_char:
                in_fence = False
                fence_char = ""

        hm = None if in_fence else re.match(r"^(#{1,4})\s+(.+?)\s*#*$", line)
        if hm:
            flush(idx - 1)
            level = len(hm.group(1))
            raw_h = hm.group(2).strip()
            h_text = "[redacted-heading]" if contains_secret(raw_h) else raw_h
            heading_stack = [(lvl, txt) for (lvl, txt) in heading_stack if lvl < level]
            heading_stack.append((level, h_text))
            cur_heading = " > ".join(txt for _, txt in heading_stack) or title
            buf_start = idx
            buf.append(line)
            buf_chars = len(line) + 1
            continue

        if not buf:
            buf_start = idx
        buf.append(line)
        buf_chars += len(line) + 1

        if buf_chars >= max_chars and (line.strip() == "" or buf_chars >= max_chars + 400):
            flush(idx)

    flush(len(lines))
    return chunks


def normalize_money(num_str: str, suffix: Optional[str]) -> Optional[str]:
    clean = num_str.replace(",", "")
    try:
        val = float(clean)
    except ValueError:
        return None
    if suffix:
        s = suffix.lower()
        if s == "k":
            val *= 1_000.0
        elif s == "m":
            val *= 1_000_000.0
        elif s == "b":
            val *= 1_000_000_000.0
    if abs(val - round(val)) < 1e-6:
        return f"MONEY:{int(round(val))}"
    formatted = f"{val:.2f}".rstrip("0").rstrip(".")
    return f"MONEY:{formatted}"


def normalize_area(num_str: str) -> Optional[str]:
    try:
        val = float(num_str)
    except ValueError:
        return None
    if abs(val - round(val)) < 1e-6:
        return f"AREA:{int(round(val))}HA"
    formatted = f"{val:.3f}".rstrip("0").rstrip(".")
    return f"AREA:{formatted}HA"


def extract_identifiers(body: str, start_line: int) -> List[Dict[str, Any]]:
    """Extract exact codes, PRs, ISO dates, normalized money, and areas with line numbers."""
    found: Dict[Tuple[str, int], Dict[str, Any]] = {}
    for offset, raw_line in enumerate(body.splitlines()):
        line_no = start_line + offset
        snippet = re.sub(r"\s+", " ", raw_line).strip()[:140]
        if not snippet:
            continue

        date_spans: List[Tuple[int, int]] = []
        for m in _ISO_DATE_RE.finditer(raw_line):
            date_spans.append((m.start(), m.end()))
            key = m.group(1)
            found[(key, line_no)] = {
                "norm_key": key,
                "raw_text": key,
                "id_kind": "date",
                "line_num": line_no,
                "snippet": snippet,
            }

        for m in _CODE_ID_RE.finditer(raw_line):
            ms, me = m.start(), m.end()
            if any(ds <= ms and me <= de for ds, de in date_spans):
                continue
            key = m.group(1).upper()
            found[(key, line_no)] = {
                "norm_key": key,
                "raw_text": m.group(1),
                "id_kind": "code",
                "line_num": line_no,
                "snippet": snippet,
            }

        for m in _PR_ID_RE.finditer(raw_line):
            key = f"PR#{m.group(1)}"
            found[(key, line_no)] = {
                "norm_key": key,
                "raw_text": m.group(0),
                "id_kind": "pr",
                "line_num": line_no,
                "snippet": snippet,
            }

        for m in _MONEY_RE.finditer(raw_line):
            key = normalize_money(m.group(1), m.group(2))
            if key:
                found[(key, line_no)] = {
                    "norm_key": key,
                    "raw_text": m.group(0).strip(),
                    "id_kind": "money",
                    "line_num": line_no,
                    "snippet": snippet,
                }

        for m in _AREA_RE.finditer(raw_line):
            key = normalize_area(m.group(1))
            if key:
                found[(key, line_no)] = {
                    "norm_key": key,
                    "raw_text": m.group(0).strip(),
                    "id_kind": "area",
                    "line_num": line_no,
                    "snippet": snippet,
                }

    return list(found.values())


def extract_facts(
    text: str,
    rel_path: str,
    meta: Dict[str, Any],
    doc_info: Dict[str, Any],
) -> List[Dict[str, Any]]:
    """Deterministically extract bi-temporal facts from frontmatter and structured Fact: lines."""
    facts: List[Dict[str, Any]] = []
    default_subject = str(meta.get("subject") or doc_info["entity"] or "global").strip().lower()
    default_valid_from = doc_info.get("valid_from") or ""
    default_authority = int(doc_info["authority_rank"])
    doc_superseded_by = doc_info.get("superseded_by")
    doc_fact_status = (
        "superseded"
        if doc_info["status"] == "superseded"
        else "archived"
        if doc_info["status"] == "archived"
        else "active"
    )

    # 1. Single fact in frontmatter (subject + attribute + value)
    if meta.get("attribute") and meta.get("value"):
        facts.append({
            "subject": default_subject,
            "attribute": str(meta["attribute"]).strip().lower(),
            "value": str(meta["value"]).strip(),
            "unit": str(meta.get("unit") or "").strip(),
            "valid_from": default_valid_from,
            "superseded_by_ref": doc_superseded_by,
            "authority_rank": default_authority,
            "source_path": rel_path,
            "source_line": 1,
            "status": doc_fact_status,
            "quote": f"{default_subject}.{meta['attribute']} = {meta['value']} {meta.get('unit') or ''}".strip()[:220],
        })

    # 2. List of facts/claims in frontmatter
    for list_field in ("facts", "claims"):
        items = meta.get(list_field)
        if isinstance(items, list):
            for entry in items:
                if not isinstance(entry, dict):
                    continue
                attr = str(entry.get("attribute") or entry.get("key") or "").strip().lower()
                val = str(entry.get("value") or "").strip()
                if not attr or not val:
                    continue
                subj = str(entry.get("subject") or default_subject).strip().lower()
                raw_vf = str(entry.get("valid_from") or "").strip()
                vf_match = _ISO_DATE_RE.search(raw_vf) if raw_vf else None
                vf = vf_match.group(1) if vf_match else default_valid_from
                sup_ref = str(entry.get("superseded_by") or doc_superseded_by or "").strip() or None
                facts.append({
                    "subject": subj,
                    "attribute": attr,
                    "value": val,
                    "unit": str(entry.get("unit") or "").strip(),
                    "valid_from": vf,
                    "superseded_by_ref": sup_ref,
                    "authority_rank": default_authority,
                    "source_path": rel_path,
                    "source_line": 1,
                    "status": "superseded" if sup_ref else doc_fact_status,
                    "quote": f"{subj}.{attr} = {val} {entry.get('unit') or ''}".strip()[:220],
                })

    # 2b. Canonical structured frontmatter rulings in DD / CLAIM documents (zero regex prose heuristics)
    if doc_info.get("doc_type") in ("DD", "CLAIM"):
        for ruling_key in ("decision", "ruling", "claim"):
            raw_ruling = meta.get(ruling_key)
            if isinstance(raw_ruling, str) and raw_ruling.strip():
                val_str = re.sub(r"\s+", " ", raw_ruling).strip()[:220]
                attr_slug = re.sub(r"[^a-z0-9]+", "_", doc_info["title"].lower()).strip("_")[:48] or ruling_key
                facts.append({
                    "subject": default_subject,
                    "attribute": f"{ruling_key}:{attr_slug}",
                    "value": val_str,
                    "unit": "",
                    "valid_from": default_valid_from,
                    "superseded_by_ref": doc_superseded_by,
                    "authority_rank": default_authority,
                    "source_path": rel_path,
                    "source_line": 1,
                    "status": doc_fact_status,
                    "quote": f"{ruling_key}: {val_str}"[:220],
                })

    # 3. Structured Fact: subject | attribute = value lines
    for line_no, raw_line in enumerate(text.splitlines(), 1):
        m = _INLINE_FACT_RE.match(raw_line)
        if not m:
            continue
        subj = m.group(1).strip().lower()
        attr = m.group(2).strip().lower()
        val_raw = m.group(3).strip()
        if not subj or not attr or not val_raw:
            continue
        unit = ""
        um = re.match(r"^([0-9][0-9,\.]*)\s+(ha|hectares?|usd|mxn|gbp|eur|units?|lots?|rooms?)$", val_raw, re.IGNORECASE)
        if um:
            val_clean = um.group(1)
            unit = um.group(2).lower()
            if unit.startswith("hectare"):
                unit = "ha"
        else:
            val_clean = val_raw
        facts.append({
            "subject": subj,
            "attribute": attr,
            "value": val_clean,
            "unit": unit,
            "valid_from": default_valid_from,
            "superseded_by_ref": doc_superseded_by,
            "authority_rank": default_authority,
            "source_path": rel_path,
            "source_line": line_no,
            "status": doc_fact_status,
            "quote": re.sub(r"\s+", " ", raw_line).strip()[:220],
        })

    return facts
