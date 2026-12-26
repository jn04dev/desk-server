/**
 * The options Desk knows to be harmless, per command. Git and package managers have many options that
 * run another program, write to a chosen file or work in another folder, and git accepts shortened
 * spellings, so an option that is not in this list means: a person approves the command on its own.
 */

const words = (text: string): ReadonlySet<string> => new Set(text.split(" "));

// Left out on purpose: `reset --hard`, `clean -f`, `rm -f` and `restore --worktree` throw away work that was never
// committed. Nothing brings it back, so a person approves each of them on its own.
const GIT_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  status: words("-s --short -b --branch --porcelain -u -uno"),
  log: words("--oneline --stat --graph --all --decorate -p -n --name-only --name-status"),
  diff: words("--stat --name-only --name-status --cached --staged --check -p"),
  show: words("--stat --name-only --name-status --oneline -s -p"),
  fetch: words("--all --prune -p --tags -t -q --quiet"),
  "rev-parse": words("--abbrev-ref --short --show-toplevel --verify -q"),
  add: words("-A --all -u --update -v"),
  commit: words("-m --message -a --all -am --amend --no-edit --allow-empty -q --quiet -s --signoff"),
  checkout: words("-b -q --quiet"),
  switch: words("-c --create -q --quiet --detach"),
  restore: words("--staged -S"),
  merge: words("--no-ff --ff-only --squash --no-edit --abort --continue -m -q --quiet"),
  rebase: words("--continue --abort --skip --autostash --onto -q --quiet"),
  "cherry-pick": words("-x -n --no-commit --continue --abort --skip"),
  reset: words("--soft --mixed --keep -q --quiet"),
  clean: words("-d -n --dry-run -q"),
  pull: words("--ff-only --rebase --no-rebase --no-edit --prune -q --quiet"),
  mv: words("-k -v"),
  rm: words("-r --cached -q --quiet"),
  branch: words("-d -D -m -M --delete --list -a -r -v -vv --show-current"),
  stash: words("-u -m --include-untracked --message -q --quiet"),
  worktree: words("-b --detach"),
  push: words("-u --set-upstream -q --quiet -d --delete"),
};

const TOOL_OPTIONS = words(
  "--frozen-lockfile -D --save-dev -E --save-exact --no-save --legacy-peer-deps --prefer-offline --offline " +
    "--ignore-scripts --silent -s -q --quiet -v --verbose --cask --upgrade -U --noEmit --run --coverage --fix " +
    "--write --check --parallel"
);

export function knownGitOptions(sub: string, options: ReadonlyArray<string>): boolean {
  const known = Object.hasOwn(GIT_OPTIONS, sub) ? GIT_OPTIONS[sub]! : null;
  return known !== null && options.every((o) => o === "--" || known.has(o) || (sub === "log" && /^-\d+$/.test(o)));
}

export function knownToolOptions(options: ReadonlyArray<string>): boolean {
  return options.every((o) => o === "--" || TOOL_OPTIONS.has(o));
}
