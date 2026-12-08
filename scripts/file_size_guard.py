#!/usr/bin/env python3
"""A dependency-free staged file-size guard."""
import argparse
import functools
import json
import sys
from pathlib import Path
SCRIPT_NAME = "scripts/file_size_guard.py"  # where the installer puts the guard's files, and where CI looks for them
MODULE, RULES = "scripts/file_size_guard_git.py", "scripts/file_size_guard_rules.py"
WORKFLOW = ".github/workflows/file-size-guard.yml"
HOOKS = [f"{d}{n}.{e}" for d in ("", ".config/") for n in ("lefthook", ".lefthook") for e in ("yml", "yaml")]  # lefthook's YAML configs
sys.dont_write_bytecode = True  # no __pycache__ beside the copies in a target repo
sys.path.insert(0, str(Path(__file__).resolve().parent))  # the modules beside it, even with PYTHONSAFEPATH set
try:
    from file_size_guard_git import (CONFIG_NAME, DEFAULT_LIMIT, GuardError, blob_sizes, config_loosenings, config_start, diff,
                                     empty_tree, git, guard_changes, has, head_ref, history, hook_block, index_files, last_commit,
                                     load_config, owner, strictest, tightened, tree, write_config)  # install.py uses hook_block
    from file_size_guard_rules import (REBASE, added_attributes, bootstrap_baseline_issues, gained_attributes, newly_exempted,
                                       reasons as rule_reasons, root_entries, untouched)
except ImportError as exc:
    import subprocess
    mod, a = f"scripts/{exc.name}.py", sys.argv[1:]
    sh = lambda *x: subprocess.run(["git", *x], capture_output=True, text=True).stdout.split()
    mb = sh("merge-base", a[2], "HEAD")[:1] if a[:2] == ["ci", "--base"] and len(a) == 3 else []
    # `ci --base` ran the merge base's guard, and the workflow did not copy the module that base has, at this checkout's blob
    old = mb and sh("ls-tree", mb[0], mod) == sh("ls-tree", "HEAD", mod) != [] and not Path(__file__).with_name(mod[8:]).is_file()
    print(f"file-size-guard: {mod} is missing or out of date beside the guard" + (", but this checkout has it, so the workflow is"
          f" likely older than the guard and does not copy it: update {WORKFLOW} to the guard's ci/file-size-guard.yml, which copies"
          " every scripts/file_size_guard*.py, in its own pull request (a guard change: a maintainer approves it)." if old else ". In CI,"
          " no check could run without it, so the merge base's config was never checked: before merging, a maintainer checks this change"
          " as an install, with 'ci --base <the commit before the config>'."), file=sys.stderr)
    sys.exit(2)
GUARD_FILES = (CONFIG_NAME, SCRIPT_NAME, MODULE, RULES)  # copies of this repo's guard, not agent-written where installed
reasons = functools.partial(rule_reasons, guard=GUARD_FILES)
R7 = """\nHow to fix this:\nSplit the file by responsibility. Find the separate jobs it does and move each into its own module.\nMake each new module deep: a small interface (few functions or exports) hiding a lot of behaviour. Do not split into thin pass-through files, part1/part2 files, or by line count; a split that only moves lines around makes the code harder to follow.\nMove each piece's tests with it; update imports; re-stage; commit again.\nFor a file that was already over the limit when the guard was installed (a baseline file): it may not grow. In this same commit, move one responsibility out of it so the file ends at or under its baseline.\nDo not bypass: never git commit --no-verify, never LEFTHOOK=0, never add the file to ignore or raise its baseline. Those loosen the guard, CI fails on them, and they need maintainer approval.\nIf the file is genuinely not agent-written (generated, vendored, data), say so to the person you work for; do not change the config yourself.\n"""
def tokens(size):
    return (size + 3) // 4
def evaluate(repo, records, config, source, hist, rekeyed=True):
    """Judge candidate files against the ignore rules, baseline and limit. `check` and `ci` differ only
    in where records, attributes and `hist()` (read only for files over the limit or from a baseline path) come from,
    and in that an install notes no allowance through a rename (not `rekeyed`), as it does not survive the merge."""
    limit, baseline = config["limit_tokens"] * 4, config["baseline"]
    records = [r for r in records if r["status"] != "D" and r["mode"] not in ("160000", "120000")]
    sizes = blob_sizes(repo, [r["sha"] for r in records])
    over = [r for r in records if sizes.get(r["sha"], 0) > limit]
    for r, why in zip(over, reasons(repo, [(r["path"], r["sha"]) for r in over], config, source)):
        r["why"] = why
    me, top = Path(__file__).resolve(), repo.resolve()
    tighten = f"python3 {me.relative_to(top) if top in me.parents else SCRIPT_NAME} baseline --tighten"
    failures, notes = [], []
    for r in records:
        path, size = r["path"], sizes.get(r["sha"], 0)
        if r.get("why"):
            notes.append(f"IGNORED {path}: {tokens(size):,} tokens ({r['why']})")
            continue
        key = allowance = None
        if size > limit and baseline or r["status"] != "A" and r["old_path"] in baseline:
            key, allowance = owner(path, baseline, hist())
        if allowance is not None and key != path and size > limit and rekeyed:
            notes.append(f"{path} inherits the baseline of renamed {key}; run '{tighten}' to re-key it. A squash merge keeps"
                         f" the allowance only while {path} holds at least half of {key}'s old content; land a bigger rewrite later."
                         " If the guard's install has not merged yet, land the rename in its own pull request instead.")
        if allowance is None:
            if size > limit:
                failures.append((path, size, None))
        elif size > allowance:
            failures.append((path, size, allowance))
        elif size < allowance and (rekeyed or key == path):
            same = tokens(size) == tokens(allowance)  # then bytes show the change
            was, now = (f"{allowance:,}", f"{size:,} bytes") if same else (f"{tokens(allowance):,}", f"{tokens(size):,} tokens")
            notes.append(f"{path} shrank from {was} to {now}; run '{tighten}' to lock it in.")
    return failures, notes, [r for r in over if r["why"]]
def report(failures, notes, config, loosen=(), fix=()):
    for note in notes:
        print(note)
    if fix:
        print("Fix these bootstrap baseline entries:", *("- " + x for x in fix), sep="\n")
        print("If this run is on the target branch after a merge, make these fixes in a new pull request.")
    if loosen:
        print("This change loosens the guard. Loosening the guard needs maintainer approval:", *("- " + x for x in loosen), sep="\n")
    for path, size, cap in failures:
        word, cap = ("limit", config["limit_tokens"] * 4) if cap is None else ("baseline", cap)
        print(f"FAIL {path}: {tokens(size):,} tokens, {word} {tokens(cap):,}, {tokens(size - cap):,} over")
    if failures:
        print(R7.rstrip())
    return 1 if failures or loosen or fix else 0
def check(repo):
    config, head = load_config(repo, ""), head_ref(repo)
    records = diff(repo, "--cached", head or empty_tree(repo))
    hist = functools.cache(lambda: history(repo, head, config, True))
    failures, notes, _ = evaluate(repo, records, config, None, hist)
    return report(failures, notes, config)
def stale_after_merge(config, files):
    """Untouched files an install leaves over their baseline or the limit: the first edit after the merge fails."""
    out = []
    for r in files:
        word, cap = ("baseline", config["baseline"][r["path"]]) if r["path"] in config["baseline"] else ("limit", config["limit_tokens"] * 4)
        if not r["why"] and r["size"] > cap:
            out.append(f"{r['path']} is over its {word} ({tokens(r['size']):,} tokens, {word} {tokens(cap):,}) and unchanged in this pull"
                       f" request, so its first edit after the merge fails: if the target branch grew or added it, {REBASE}")
    return out
def install_modes(repo, base, base_config, adds):
    """How `ci` judges the change: as an install (True) when no CI checked the base's config: there is none, or the change
    adds a guard file that no commit at or before `base` had: the workflow (CI runs only once it exists) or, where the base
    has the workflow, the script (CI stops without it). Only the script clause needs the workflow at the base, since a
    change that adds the script alone, as in the guard's own repo, runs no CI without it and so is judged against the base
    config. A workflow an earlier commit had and a later one removed is judged both ways, and fails if either fails: as an
    install, and as a workflow added again (False), against the stricter of the base config and the config at the commit
    before it went. No CI ran while it was gone, nor, when the removal landed by a rebase merge or a direct push, on that
    commit. When that commit lacks the script or a module the script imports, no guard could run there: an install alone.
    Any other change, including a script added again where the base has the workflow, is judged against the base config."""
    new = lambda path: path in adds and not last_commit(repo, base, path)
    def ran(rev):  # the script and each module it imports
        script = git(repo, "show", f"{rev}:{SCRIPT_NAME}", check=False)
        return not script.returncode and all(has(repo, rev, m) for m in (MODULE, RULES) if Path(m).stem.encode() in script.stdout)
    gone = WORKFLOW in adds and last_commit(repo, base, WORKFLOW, "--first-parent")  # the commit that removed it
    if base_config is None or new(WORKFLOW) or (new(SCRIPT_NAME) and has(repo, base, WORKFLOW)):
        return [True]
    return [False] if not gone else [True, False] if ran(gone + "^") else [True]
def ci(repo, base_ref):
    """`base_ref` may be the empty tree, for a repo's first push."""
    p, empty = git(repo, "merge-base", base_ref, "HEAD", check=False), empty_tree(repo)
    if p.returncode and base_ref != empty:
        err = p.stderr.decode().strip()
        raise GuardError(f"no merge base for {base_ref} and HEAD{': ' + err if err else ''}; a history without a merge base needs maintainer review")
    base = p.stdout.decode().strip() or empty
    head_config, base0 = load_config(repo, "HEAD"), load_config(repo, base, False)
    records, rest = diff(repo, base, "HEAD"), functools.cache(lambda: untouched(repo, head_config, records, GUARD_FILES))
    adds = {r["path"] for r in records if r["status"] in "AR"}  # added, or moved onto (diff finds no copies)
    out = ([], [], [], [])  # failures, notes, loosening and fixes from each way the change is judged
    for install in install_modes(repo, base, base0, adds):
        base_config = base0
        hist = functools.cache(lambda: history(repo, base != empty and base, head_config, walk=not install))
        failures, notes, exempt = evaluate(repo, records, head_config, "HEAD", hist, not install)
        loosen, origin, fix = guard_changes(repo, base, records, (SCRIPT_NAME, MODULE, RULES, WORKFLOW), HOOKS), lambda k: hist()[0].get(k), []
        if install:  # the base rules are the defaults and the first config's ignore list
            fix = bootstrap_baseline_issues(repo, base, head_config, hist()[0], functools.cache(lambda: history(repo, "HEAD", head_config)[0]),
                                            GUARD_FILES)
            notes += [f"REVIEW bootstrap ignore pattern: {json.dumps(p)}" for p in sorted(set(head_config["ignore"]))]
            notes += stale_after_merge(head_config, rest())
            exempt = [r for r in exempt if r["why"] != "guard file" or r["status"] != "A"]  # the install adds these
            # A base config's limit and ignore list still bind (a workflow elsewhere may have checked them); entries are judged above.
            base_config = dict(head_config, limit_tokens=DEFAULT_LIMIT) if base_config is None else dict(
                base_config, limit_tokens=min(DEFAULT_LIMIT, base_config["limit_tokens"]), baseline=head_config["baseline"])
        else:
            if WORKFLOW in adds:  # added again: no CI ran while it was gone, so the config before it went binds too
                base_config = strictest(base_config, load_config(repo, last_commit(repo, base, WORKFLOW, "--first-parent") + "^"))
            start, kept = config_start(repo, base)
            if kept and git(repo, "rev-parse", "-q", "--verify", start + "^", check=False).returncode:
                fix = root_entries(repo, start, head_config, kept, GUARD_FILES)
        if ".gitattributes" in {Path(p).name for r in records for p in (r["path"], r["old_path"])}:
            exempt += [r for r in rest() if r["why"]]
            loosen += gained_attributes(repo, base, base_config, records, GUARD_FILES)
        loosen += config_loosenings(base_config, head_config, origin) + added_attributes(repo, base, records)
        loosen += newly_exempted(repo, base, base_config, exempt, GUARD_FILES)
        for acc, found in zip(out, (failures, notes, loosen, fix)):
            acc += dict.fromkeys(x for x in found if x not in acc)
    failures, notes, loosen, fix = out
    if base == empty and (failures or loosen or fix):
        notes.append("The base is the empty tree (a repo's first commit): commit the code first, then install the guard in a"
                     " second commit, so that CI checks the install against that commit.")
    return report(failures, notes, head_config, loosen, fix)
def baseline_entries(repo, config):
    """Every file in the index over the limit that no rule exempts, with its size. One not in HEAD
    is left out with a warning, because check judges it as new."""
    entries = index_files(repo)
    sizes, head = blob_sizes(repo, entries.values()), head_ref(repo)
    over = [(p, s) for p, s in entries.items() if sizes.get(s, 0) > config["limit_tokens"] * 4]
    found = {p: sizes[s] for (p, s), why in zip(over, reasons(repo, over, config, None)) if not why}
    for path in sorted(set(found) - set(tree(repo, head) if head else ())):
        print(f"Not in the baseline, because it is not committed yet: {path} ({tokens(found.pop(path)):,} tokens)")
    return found
def list_baseline(found):
    print(f"Baseline entries: {len(found)}")
    for path, size in sorted(found.items(), key=lambda x: (-x[1], x[0])):
        print(f"- {path}: {size} bytes ({tokens(size):,} tokens)")
def baseline_init(repo, force=False, dry_run=False):
    config = load_config(repo)
    if config["baseline"] and not force:
        raise GuardError("baseline already exists; --force replaces it with every file now over the limit, which can"
                         " add or raise entries: that loosens the guard and needs maintainer approval")
    config["baseline"] = baseline_entries(repo, config)
    list_baseline(config["baseline"])
    if not dry_run:
        write_config(repo, config)
    return 0
def baseline_tighten(repo, dry_run=False):
    """Lower entries to staged sizes, re-key renames, drop entries at or under the limit or unused."""
    config = load_config(repo)
    config["baseline"] = result = tightened(repo, config)
    if not result:
        config.pop("baseline", None)
    if not dry_run:
        write_config(repo, config)
    print(f"Baseline entries after tighten: {len(result)}")
    return 0
def main(argv=None):
    parser = argparse.ArgumentParser(description="Guard staged agent-authored files by size")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("check")
    sub.add_parser("ci").add_argument("--base", required=True)
    b = sub.add_parser("baseline"); bg = b.add_mutually_exclusive_group(required=True)
    bg.add_argument("--init", action="store_true"); bg.add_argument("--tighten", action="store_true")
    b.add_argument("--force", action="store_true"); b.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="backslashreplace")  # a path that is not UTF-8
    try:
        repo = Path(git(".", "rev-parse", "--show-toplevel").stdout.decode().strip())
        if args.command == "check": return check(repo)
        if args.command == "ci": return ci(repo, args.base)
        return baseline_init(repo, args.force, args.dry_run) if args.init else baseline_tighten(repo, args.dry_run)
    except (GuardError, OSError, ValueError) as exc:
        print(f"file-size-guard: {exc}", file=sys.stderr)
        return 2

if __name__ == "__main__":
    sys.exit(main())
