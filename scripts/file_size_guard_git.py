"""What the file-size guard reads from git: changed-file records; the commit that set the baseline, each path's lineage
since then, and from it the allowance a path may use, the baseline the index earns and how one config is looser than
another (or a config no looser than two others); the files in a tree; blob sizes and heads; attributes, and
.gitattributes lines as git splits them and what each sets; a lefthook config's guard command, and which changes since
the merge base touch the guard itself; and the config in the work tree, the index or a commit."""
import functools
import json
import re
import subprocess
DEFAULT_LIMIT = 8_000
CONFIG_NAME = ".file-size-guard.json"
class GuardError(Exception):
    pass
def git(repo, *args, data=None, check=True):
    p = subprocess.run(["git", *args], cwd=str(repo), input=data, stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE, check=False)
    if check and p.returncode:
        raise GuardError(p.stderr.decode("utf-8", "replace").strip() or "git command failed")
    return p
def decode_path(value):
    return value.decode("utf-8", "surrogateescape")
def changes(raw):
    """Records from `git diff --raw -z` or `git log --raw -z --format=%H` output, each with its
    commit. A merge's record (--cc, `::`) has a status per parent, the first against the first
    parent, and one path."""
    bits, out, i, commit = [b for b in raw.split(b"\0") if b], [], 0, None
    while i < len(bits):
        fields = bits[i].decode("ascii", "replace").split()
        if len(fields) == 1:
            commit, i = fields[0], i + 1
            continue
        if len(fields) < 5:
            raise GuardError("could not parse git diff output")
        old_path = new_path = decode_path(bits[i + 1]); i += 2
        if fields[-1][0] in "RC" and not fields[0].startswith("::"):
            new_path = decode_path(bits[i]); i += 1
        out.append({"status": fields[-1][0], "old_path": old_path, "path": new_path,
                    "mode": fields[1], "sha": fields[3], "old_sha": fields[2], "commit": commit})
    return out
def diff(repo, *revs):
    """Changed files between two trees ("--cached" means the index), with renames."""
    return changes(git(repo, "diff", "--raw", "--abbrev=40", "-z", "-M", *revs).stdout)
def has(repo, rev, path):
    """Whether the commit `rev` has `path`."""
    return not git(repo, "cat-file", "-e", f"{rev}:{path}", check=False).returncode
def last_commit(repo, rev, path, *opts):
    """The last commit at or before `rev` that changed `path`, or ''."""
    return git(repo, "log", "--no-show-signature", "-1", "--format=%H", *opts, rev, "--", path, check=False).stdout.decode().strip()
def config_start(repo, at):
    """The last commit at or before `at` that added or raised an entry in the config's baseline (lowering or removing
    entries does not count), and that commit's baseline; `at` and None when no commit at or before it has a config."""
    since, base, rev = at, None, at
    while rev:
        c = last_commit(repo, rev, CONFIG_NAME)
        try:
            found = c and load_config(repo, c)["baseline"]
        except GuardError:
            break
        if not c or base is not None and any(v > found.get(k, -1) for k, v in base.items()):
            break
        since, base, rev = c, found, c + "^"
    return since, base
def history(repo, at, config, staged=False, walk=True):
    """Where each path came from since the last commit that added or raised an entry in `at`'s
    baseline (unless not `walk`: then since `at`, as if no config came before it, as in an install), and
    that commit's baseline: a renamed path maps to its path then (renames chain
    commit by commit, then through the index if `staged`, and each old path is claimed once), an
    added or renamed-away path to None, as does a rename from a path whose entry is missing from the
    config its commit was made on or, in ci (not `staged`; `at` is the merge base or HEAD), from `at`'s (every
    entry is, when a config is missing or does not load). A copy counts as a rename if its source
    ends that commit at or under the limit (a squashed move)."""
    since, base = config_start(repo, at) if at and walk else (at, None)
    log = at and git(repo, "log", "--no-show-signature", "-C", "-l0", "--cc", "--raw", "--abbrev=40", "-z", "--format=%H", "--topo-order", "--reverse",
                     since + "..HEAD").stdout
    records = changes(log or b"") + (diff(repo, "--cached", "-C", "-l0", at or empty_tree(repo)) if staged else [])
    after, lineage, gone = {(r["commit"], r["path"]): r["sha"] for r in records}, {}, set()
    source, limit = lambda r: after.get((r["commit"], r["old_path"]), ""), config["limit_tokens"] * 4
    sizes = blob_sizes(repo, [source(r) for r in records if r["status"] == "C"])
    def keys(rev):  # a config's baseline keys: none when it is missing or does not load
        try:
            return set(load_config(repo, rev)["baseline"])
        except GuardError:
            return set()
    kept = functools.cache(lambda: set(base) if staged else keys(at))  # in ci, also `at`'s
    @functools.cache
    def removed(commit):  # the base entries missing from the config `commit` was made on (staged: HEAD's)
        return set(base) - (keys(f"{commit}^" if commit else at) & kept())
    for r in records:
        old = r["old_path"]
        if r["status"] == "R" or r["status"] == "C" and old != r["path"] and sizes.get(source(r), limit + 1) <= limit:
            lineage[r["path"]] = lineage.pop(old) if old in lineage else None if old in gone or base and old in removed(r["commit"]) else old
            gone.add(old)
        elif r["status"] in "AC":
            lineage[r["path"]] = None
    return {**dict.fromkeys(gone), **lineage}, base or {}
def owner(path, baseline, hist):
    """The baseline key `path` may use and its allowance: its own if the path has existed since
    the baseline was set; else its old path's, or, once the config has moved that entry, its own
    capped at the old path's value back then."""
    lineage, base = hist
    origin = lineage.get(path, path)
    if origin == path:
        return path, baseline.get(path)
    if origin in baseline:
        key = origin
    elif path in baseline and origin in base:
        key = path
    else:
        return None, None
    return key, min(baseline[key], base.get(origin, baseline[key]))
def index_files(repo):
    """Each regular file in the index, by path: its blob."""
    return {r["path"]: r["sha"] for r in diff(repo, "--cached", empty_tree(repo)) if r["mode"] not in ("120000", "160000")}
def tightened(repo, config):
    """The baseline the index earns: each file over the limit with an allowance, at the lesser of its staged size and
    that allowance, keyed by its own path (renames re-keyed, entries at or under the limit or unused dropped)."""
    entries, head = index_files(repo), head_ref(repo)
    sizes, hist = blob_sizes(repo, entries.values()), history(repo, head, config, True)
    allowed = {p: owner(p, config["baseline"], hist)[1] for p in entries}
    return {p: min(sizes[s], allowed[p]) for p, s in entries.items() if allowed[p] is not None and sizes.get(s, 0) > config["limit_tokens"] * 4}
def strictest(a, b):
    """A config no looser than either: the lower limit, the ignore patterns both have, the entries both have at the lower value."""
    return {"limit_tokens": min(a["limit_tokens"], b["limit_tokens"]), "ignore": [p for p in a["ignore"] if p in b["ignore"]],
            "baseline": {k: min(v, b["baseline"][k]) for k, v in a["baseline"].items() if k in b["baseline"]}}
def config_loosenings(base, head, origin):
    """How head's config is looser than base's. Moving a renamed file's entry to its new path is a
    re-key, not an addition, once the old path's entry is gone."""
    out = [f"limit_tokens raised from {base['limit_tokens']} to {head['limit_tokens']}"] if head["limit_tokens"] > base["limit_tokens"] else []
    out += [f"ignore pattern added: {p}" for p in sorted(set(head["ignore"]) - set(base["ignore"]))]
    old = base["baseline"]
    for key, value in sorted(head["baseline"].items()):
        src = key if key in old else origin(key)
        was = None if src != key and src in head["baseline"] else old.get(src)
        if was is None:
            out.append(f"baseline entry added: {key}")
        elif value > was:
            out.append(f"baseline raised for {key} from {was} to {value} bytes")
    return out
def head_ref(repo):
    return git(repo, "rev-parse", "--verify", "-q", "HEAD", check=False).stdout.decode().strip() or None
def empty_tree(repo):
    return git(repo, "hash-object", "-t", "tree", "/dev/null").stdout.decode().strip()
def tree(repo, rev):
    """Each regular file in a committed tree, including the empty tree, by path: its blob and exact byte size."""
    out = {}
    for entry in filter(None, git(repo, "ls-tree", "-r", "-l", "-z", rev).stdout.split(b"\0")):
        meta, path = entry.split(b"\t", 1)
        mode, kind, sha, size = meta.decode().split()
        if kind == "blob" and mode not in ("120000", "160000"):
            out[decode_path(path)] = sha, int(size)
    return out
def blob_sizes(repo, shas):
    p = git(repo, "cat-file", "--batch-check", data="".join(s + "\n" for s in dict.fromkeys(shas)).encode())
    return {f[0].decode(): int(f[2]) for f in map(bytes.split, p.stdout.splitlines()) if len(f) > 2 and f[1] == b"blob"}
def blob_heads(repo, shas, n=8000):
    """The first n bytes of each blob; the rest is streamed past, never held."""
    p = subprocess.Popen(["git", "cat-file", "--batch"], cwd=str(repo), stdin=subprocess.PIPE,
                         stdout=subprocess.PIPE)
    out = {}
    for sha in dict.fromkeys(shas):
        p.stdin.write(sha.encode() + b"\n"); p.stdin.flush()
        header = p.stdout.readline().split()
        if len(header) < 3:
            continue
        left = int(header[2]) + 1
        out[sha] = p.stdout.read(min(n, left - 1)); left -= len(out[sha])
        while left > 0:
            left -= len(p.stdout.read(min(left, 1 << 16))) or left
    p.stdin.close(); p.wait()
    return out
def attrs(repo, paths, source=None):
    p = git(repo, "check-attr", "-z", "--stdin", "--source=" + source if source else "--cached",
            "linguist-generated", "linguist-vendored", "binary", "diff",
            data=b"".join(x.encode("utf-8", "surrogateescape") + b"\0" for x in paths))
    bits, out = p.stdout.split(b"\0"), {}
    for i in range(0, len(bits) - 2, 3):
        out.setdefault(decode_path(bits[i]), {})[bits[i + 1].decode()] = bits[i + 2].decode()
    return out
C_QUOTED = r'"(?:[^"\\]|\\[abfnrtv"\\]|\\[0-3][0-7]{2})*"'  # a quoted pattern git can unquote
def attr_words(line):
    """A .gitattributes line's words as git reads them: split on space, tab and CR only, but a quoted
    pattern git can unquote ends at its closing quote (kept quoted), whatever follows it."""
    q = re.match(f"[ \t\r]*({C_QUOTED})", line)
    head, rest = (q[1], line[q.end():]) if q else ("", line)
    return [w for w in (head, *re.split("[ \t\r]+", rest)) if w]
def attr_lines(repo, rev, path):
    """The words of each line of a .gitattributes file in a commit."""
    return [attr_words(x) for x in git(repo, "show", f"{rev}:{path}", check=False).stdout.decode("utf-8", "replace").split("\n")]
def attr_sets(repo, rev):
    """The attributes a line's words set at a commit, directly or through its top-level macros."""
    macros = {macro_name(w[0]): w[1:] for w in attr_lines(repo, rev, ".gitattributes") if w and macro_name(w[0])}
    def sets(words, seen=()):
        return set(words).union(*(sets(macros[w], seen + (w,)) for w in words if w in macros and w not in seen))
    return sets
def macro_name(word):
    """The macro an `[attr]name` pattern defines, or None; git unquotes a quoted pattern first."""
    if re.fullmatch(C_QUOTED, word):
        word = re.sub(r"\\([0-3][0-7]{2}|.)", lambda m: chr(int(m[1], 8)) if len(m[1]) == 3
                      else dict(zip("abfnrtv", "\a\b\f\n\r\t\v")).get(m[1], m[1]), word[1:-1])
    return re.split("[ \t\r\n]+", word[6:].lstrip(" \t\r\n"))[0] if word.startswith("[attr]") else None
def hook_block(raw):
    """The lines of a lefthook config's pre-commit file-size-guard command."""
    stack, out = [], []
    for line in raw.decode("utf-8", "replace").splitlines():
        text = line.strip()
        if not text or text.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip())
        while stack and stack[-1][0] >= indent:
            stack.pop()
        stack.append((indent, text.split(":")[0]))
        if [key for _, key in stack[:3]] == ["pre-commit", "commands", "file-size-guard"]:
            out.append(text)
    return out
def guard_changes(repo, base, records, guard=(), hooks=()):
    """Changes since the merge-base to the guard itself: script or its modules, workflow (`guard`), the hook command
    in any YAML lefthook config (`hooks`), or a deleted config."""
    hook = lambda rev, path: hook_block(git(repo, "show", f"{rev}:{path}", check=False).stdout)
    out = []
    for r in records:
        old, status = r["old_path"], r["status"]
        if status == "A":
            continue
        if (old in guard or (old == CONFIG_NAME and status in "DR")
                or (old in hooks and hook(base, old) and hook(base, old) != hook("HEAD", old))):
            out.append(f"guard changed: {old}; needs maintainer approval")
    return out
def load_config(repo, rev=None, default=True):
    """The config in the work tree (rev None), the index ("") or a commit; if missing, the defaults or None."""
    if rev is None:
        path = repo / CONFIG_NAME
        raw, name = (path.read_bytes() if path.exists() else None), str(path)
    else:
        p = git(repo, "show", f"{rev}:{CONFIG_NAME}", check=False)
        raw, name = (None if p.returncode else p.stdout), f"{CONFIG_NAME} ({rev or 'index'})"
    if raw is None:
        return {"limit_tokens": DEFAULT_LIMIT, "ignore": [], "baseline": {}} if default else None
    try:
        value = json.loads(raw.decode("utf-8"))
    except Exception as e:
        raise GuardError(f"{name}: {e}")
    if not isinstance(value, dict):
        raise GuardError(f"{name}: config must be a JSON object")
    unknown = sorted(set(value) - {"limit_tokens", "ignore", "baseline"})
    if unknown:
        raise GuardError(f"{name}: unknown key(s): {', '.join(unknown)}")
    limit, ignores, baseline = value.get("limit_tokens", DEFAULT_LIMIT), value.get("ignore", []), value.get("baseline", {})
    if not isinstance(limit, int) or isinstance(limit, bool) or limit <= 0:
        raise GuardError(f"{name}: limit_tokens must be a positive integer")
    if not isinstance(ignores, list) or not all(isinstance(x, str) for x in ignores):
        raise GuardError(f"{name}: ignore must be a list of strings")
    if not isinstance(baseline, dict) or any(not isinstance(v, int) or isinstance(v, bool) or v < 0 for v in baseline.values()):
        raise GuardError(f"{name}: baseline must map paths to non-negative byte counts")
    return {"limit_tokens": limit, "ignore": ignores, "baseline": baseline}
def write_config(repo, config):
    (repo / CONFIG_NAME).write_text(json.dumps(config, indent=2, sort_keys=True) + "\n", encoding="utf-8")
