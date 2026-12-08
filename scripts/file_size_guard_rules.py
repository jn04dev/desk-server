"""Which files over the limit the file-size guard exempts, and why: the shipped default rules (lockfiles, generated or
vendored paths and names, translations and migrations, data, test files, the guard's own files), the config's ignore patterns, git
attributes, binary content and generated markers; and, for CI, which changes newly exempt a file: one the merge base's
rules exempted by no rule, a .gitattributes line that sets an exempting attribute, or a file of any size that an exempting
attribute covers now but not at the merge base; and which entries of a baseline set in a root commit, which no CI checked,
name a file the rules exempt there or exceed its size; the files over the limit a change left untouched; and which
entries of an install's first config name no file over the limit at the merge base that no rule exempts and that keeps its
path, or exceed its size there."""
import fnmatch
import re
from pathlib import Path
from file_size_guard_git import attr_lines, attr_sets, attrs, blob_heads, config_start, git, tree
REBASE = "rebase onto the target and run 'baseline --init --force' again"
LOCK_NAMES = {"pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb", "Cargo.lock", "poetry.lock", "Pipfile.lock", "uv.lock", "pdm.lock", "Gemfile.lock", "composer.lock", "go.sum", "Package.resolved", "Podfile.lock", "flake.lock", "mix.lock", "pubspec.lock", "packages.lock.json"}
GENERATED_SEGMENTS = {"node_modules", "vendor", "third_party", "dist", "build", "out", ".next", "coverage", "__generated__", "Pods", "DerivedData"}
TRANSLATION_EXTS = {".po", ".pot", ".mo", ".xliff", ".xlf", ".arb"}
IGNORE_SEGMENTS = {"locale", "locales", "i18n", "translations", "migrations"}
TEST_NAMES = ("*.test.*", "test-*.sh", "test_*.py")
BINARY_EXTS = set(".png .jpg .jpeg .gif .webp .avif .heic .bmp .tif .tiff .ico .icns .psd .woff .woff2 .ttf .otf .eot .pdf"
                  " .zip .gz .tgz .bz2 .xz .7z .tar .jar .mp3 .mp4 .m4a .mov .wav .ogg .webm .flac".split())
BINARY_ATTRS = {"binary", "binary=true", "-diff"}
EXEMPT_ATTRS = BINARY_ATTRS | {"linguist-generated", "linguist-generated=true", "linguist-vendored", "linguist-vendored=true"}
def known_binary(name):
    return Path(name).suffix.lower() in BINARY_EXTS
def binary_attr(attr):
    return attr.get("binary") in ("set", "true") or attr.get("diff") == "unset"
def attr_reason(attr):
    """Why a file's attributes exempt it, or None."""
    if any(attr.get(x) in ("set", "true") for x in ("linguist-generated", "linguist-vendored")):
        return "git attribute"
    return "binary" if binary_attr(attr) else None
def ignore_reason(path, data, config, attr, guard=()):
    """Why a file over the limit is exempt, or None; `guard` names the guard's own files. Rules on the path come before
    rules on content."""
    base = path.rsplit("/", 1)[-1]
    parts, ext = set(path.split("/")), Path(base).suffix.lower()
    if base in LOCK_NAMES:
        return "lockfile"
    if parts & GENERATED_SEGMENTS:
        return "generated or vendored path"
    if any(fnmatch.fnmatchcase(base, p) for p in ("*.min.js", "*.min.css", "*.map", "*.snap", "*_pb2.py", "*_pb2_grpc.py", "*.pb.go", "*.generated.*", "*.g.dart", "*.freezed.dart")):
        return "generated filename"
    if ext in TRANSLATION_EXTS or parts & IGNORE_SEGMENTS:
        return "translation or migration"
    if ext in (".csv", ".tsv", ".svg"):
        return "data"
    if "tests" in parts or any(fnmatch.fnmatchcase(base, p) for p in TEST_NAMES):
        return "test file"
    if path in guard:
        return "guard file"
    for pattern in config.get("ignore", []):
        if fnmatch.fnmatchcase(path, pattern):
            return f"config ignore '{pattern}'"
    if why := attr_reason(attr):
        return why
    if b"\0" in data[:8000]:
        return "binary"
    if b"@generated" in data[:1024] or re.search(br"Code generated .* DO NOT EDIT", data[:1024]):
        return "generated marker"
    return None
def reasons(repo, items, config, source, guard=()):
    """The exemption reason (or None) for each (path, blob) pair over the limit; blob None judges the path alone."""
    if not items:
        return []
    at, heads = attrs(repo, [p for p, _ in items], source), blob_heads(repo, [s for _, s in items if s])
    return [ignore_reason(p, heads.get(s, b""), config, at.get(p, {}), guard) for p, s in items]
def newly_exempted(repo, base, base_config, exempt, guard=()):
    """Exempt files the merge-base's rules exempt by no rule. An existing file is judged at its
    old path and blob, and may move to a path the merge-base config ignores; a new file by its
    path alone, where the guard's own paths (`guard`) do not count. A file binary only by a NUL byte, or a
    new file binary by any rule, passes with a known binary extension."""
    new = [r["status"] == "A" for r in exempt]
    items = [(r["path"], None) if n else (r["old_path"], r["old_sha"]) for r, n in zip(exempt, new)]
    head_attrs = attrs(repo, [r["path"] for r in exempt], "HEAD")
    out = []
    for r, n, was in zip(exempt, new, reasons(repo, items, base_config, base, guard)):
        if n and was == "guard file":
            was = None
        if was or (not n and any(fnmatch.fnmatchcase(r["path"], p) for p in base_config["ignore"])):
            continue
        content = r["why"] == "binary" and not binary_attr(head_attrs.get(r["path"], {}))
        if not ((content or (n and r["why"] == "binary")) and known_binary(r["path"])):
            out.append(f"newly exempted: {r['path']} ({'binary by content' if content else r['why']})")
    return out
def added_attributes(repo, base, records):
    """Lines new at HEAD in any .gitattributes that set an exempting attribute or a filter, directly
    or by a top-level macro, except `binary`, `-diff` or a filter alone on a plain pattern of a known binary type:
    one not quoted, with no whitespace or control character in it."""
    sets, out = attr_sets(repo, "HEAD"), []
    for p in sorted({r["path"] for r in records if Path(r["path"]).name == ".gitattributes"}):
        old = attr_lines(repo, base, p)
        for words in attr_lines(repo, "HEAD", p):
            given = sets(words[1:])
            filters = {w for w in given if w.startswith("filter=")}  # Git LFS stores a small pointer
            names = EXEMPT_ATTRS & given | filters
            if (names and words not in old and not words[0].startswith("#")
                    and not (names - filters <= BINARY_ATTRS and known_binary(words[0]) and words[0][0] != '"' and words[0].isprintable())):
                out.append(f"attribute added: {p}: {' '.join(words)}; needs maintainer approval")
    return out
def gained_attributes(repo, base, base_config, records, guard=()):
    """Files in HEAD's tree, of any size, that an exempting attribute covers now but not at the merge base (judged at the
    old path for a move), so that removing or reordering an override line counts too. One the merge base's rules exempt
    anyway passes, as does a known binary type that gains only `binary` or `-diff`."""
    old, files = {r["path"]: r["old_path"] for r in records if r["status"] == "R"}, tree(repo, "HEAD")
    now = attrs(repo, list(files), "HEAD")
    gained = {p: w for p in files if (w := attr_reason(now.get(p, {}))) and not (w == "binary" and known_binary(p))}
    was, at_base = attrs(repo, [old.get(p, p) for p in gained], base), tree(repo, base)
    gained = {p: w for p, w in gained.items() if not attr_reason(was.get(old.get(p, p), {}))}
    items = [(old.get(p, p), at_base.get(old.get(p, p), (None,))[0]) for p in gained]
    return [f"newly exempted: {p} ({w})" for (p, w), why in zip(gained.items(), reasons(repo, items, base_config, base, guard)) if not why]
def untouched(repo, config, records, guard=()):
    """Files over the limit in HEAD's tree that the change did not touch, with their size and HEAD's exemption reason."""
    touched, files = {r["path"] for r in records}, tree(repo, "HEAD")
    over = [(p, s) for p, (s, n) in files.items() if n > config["limit_tokens"] * 4 and p not in touched]
    return [{"status": "M", "path": p, "old_path": p, "sha": s, "old_sha": s, "why": why, "size": files[p][1]}
            for (p, s), why in zip(over, reasons(repo, over, config, "HEAD", guard))]
def root_entries(repo, root, config, kept, guard=()):
    """Entries kept from a baseline set in a root commit, which no CI checked (its first run saw only the empty tree):
    each must name a file over the limit there that no rule exempts, at no more than its size there."""
    files, out = tree(repo, root), []
    keys = sorted(k for k in config["baseline"] if k in kept)
    for k, why in zip(keys, reasons(repo, [(k, files.get(k, (None,))[0]) for k in keys], config, root, guard)):
        size, at = files.get(k, (None, 0))[1], f"baseline entry set in the root commit {root[:12]}, which no CI checked,"
        why = why or ("not in it" if k not in files else "at or under the limit there" if size <= config["limit_tokens"] * 4 else None)
        if why:
            out.append(f"{at} for a file the guard does not check there: {k} ({why}); remove the entry")
        elif config["baseline"][k] > size:
            out.append(f"{at} above that commit's size for {k}: {config['baseline'][k]} bytes exceeds {size}; lower it to {size} bytes")
    return out
def bootstrap_baseline_issues(repo, base, config, lineage, merged, guard=()):
    """A first config may only baseline files and bytes present at the merge base that keep their path from
    the merge base to HEAD (`lineage`) and from the config's commit, where `history` starts after the merge,
    to HEAD (`merged`). On a merge ref, `merged` holds target changes that `lineage` lacks, or a merge of the
    target into the branch hides. A rebase moves the config's commit past them, unless it is at or before the merge base."""
    files, limit, out = tree(repo, base), config["limit_tokens"] * 4, []
    over = [(p, files[p][0]) for p in config["baseline"] if files.get(p, (0, 0))[1] > limit]
    why = dict(zip((p for p, _ in over), reasons(repo, over, config, base, guard)))  # the base rules: defaults and `ignore`
    exempt, head = [p for p, w in why.items() if w], tree(repo, "HEAD")
    checked = {p for p, w in zip(exempt, reasons(repo, [(p, head.get(p, (None,))[0]) for p in exempt], config, "HEAD", guard)) if not w}
    renamed = {p for k, v in lineage.items() if v and v != k for p in (k, v)}
    for path, value in sorted(config["baseline"].items()):
        if path in renamed:
            out.append(f"bootstrap baseline entry for a file renamed in this pull request: {path}; an install may not baseline a file it"
                       " renames: land the rename in its own pull request, before the install or after it merges (then 'baseline --tighten'"
                       " re-keys it), or, if every file it was renamed or split into is now at or under the limit, remove the entry")
        elif lineage.get(path, path) == path and merged().get(path, path) != path:
            stuck = path in files and not git(repo, "merge-base", "--is-ancestor", config_start(repo, "HEAD")[0], base, check=False).returncode
            again = "a file is at that path again, so remove the entry" if stuck else f"{REBASE}; otherwise remove the entry"
            out.append(f"bootstrap baseline entry for a path renamed or added since the commit that set the config: {path}; it has no"
                       f" baseline once this merges: {again}")
        elif path not in files:
            out.append(f"bootstrap baseline has no base file: {path}; remove the entry (new files cannot have a baseline); if the target"
                       f" branch renamed the file, instead {REBASE}")
        elif lineage.get(path, path) is None:
            out.append(f"bootstrap baseline entry for a file added again in this pull request: {path}; it is a new file, and new files"
                       " cannot have a baseline: remove the entry")
        elif files[path][1] <= limit:
            out.append(f"bootstrap baseline entry for a file at or under the limit at the base: {path}; remove the entry")
        elif why[path]:
            first = ", or land the change that stops exempting it in its own pull request before the install" if path in checked else ""
            out.append(f"bootstrap baseline entry for a file the guard does not check at the base: {path} ({why[path]}); remove the entry{first}")
        elif value > (size := files[path][1]):
            out.append(f"bootstrap baseline entry above the base size for {path}: {value} bytes exceeds {size} (padded, or the file shrank"
                       f" after the entry was set); lower it to {size} bytes or remove the entry, or {REBASE}")
    return out
