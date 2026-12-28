import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DecisionFact } from "@desk-v2/schema";

const execFileAsync = promisify(execFile);

/** Runs one read-only command in a folder and returns what it printed. Rejects with `stderr` when it fails. */
export type FactRunner = (bin: "git" | "gh", args: ReadonlyArray<string>, cwd: string) => Promise<string>;

export const runFactCommand: FactRunner = async (bin, args, cwd) => {
  const { PATH, HOME } = process.env;
  const { stdout } = await execFileAsync(bin, args, {
    cwd,
    timeout: bin === "gh" ? 10_000 : 5_000,
    maxBuffer: 4 * 1024 * 1024,
    // A clean environment: GIT_DIR and friends would point at another repository.
    env: { PATH, HOME, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
  });
  return stdout.trim();
};

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** `3 files changed, 10 insertions(+), 2 deletions(-)` in short. */
function shortStat(stat: string): string {
  const number = (re: RegExp) => Number(re.exec(stat)?.[1] ?? 0);
  return `${count(number(/(\d+) files? changed/), "file")}, +${number(/(\d+) insertion/)} -${number(/(\d+) deletion/)}`;
}

interface CheckRow {
  readonly name?: string;
  readonly workflowName?: string;
  readonly context?: string;
  readonly status?: string;
  readonly conclusion?: string;
  readonly state?: string;
  readonly startedAt?: string;
}

/** GitHub lists a check that ran again twice. Only its last run counts. */
function lastRuns(rows: ReadonlyArray<CheckRow>): CheckRow[] {
  const byName = new Map<string, CheckRow>();
  for (const row of rows) {
    const key = row.context ?? `${row.workflowName ?? ""}/${row.name ?? ""}`;
    const other = byName.get(key);
    if (!other || (row.startedAt ?? "") >= (other.startedAt ?? "")) byName.set(key, row);
  }
  return [...byName.values()];
}

function checkState(row: CheckRow): "passed" | "failed" | "running" {
  const result = (row.conclusion || row.state || "").toUpperCase();
  if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(result)) return "passed";
  if (["", "PENDING", "EXPECTED"].includes(result)) return "running";
  return "failed";
}

function ciFact(rows: ReadonlyArray<CheckRow>, sameCommit: boolean): DecisionFact | null {
  const states = lastRuns(rows).map(checkState);
  if (states.length === 0) return null;
  const failed = states.filter((s) => s === "failed").length;
  const running = states.filter((s) => s === "running").length;
  const value =
    failed > 0
      ? `${failed} of ${count(states.length, "check")} failed`
      : running > 0
        ? `${running} of ${count(states.length, "check")} still running`
        : `${count(states.length, "check")} passed`;
  const tone = failed > 0 ? "bad" : running > 0 || !sameCommit ? "warn" : "good";
  return { key: "ci", label: "CI", value: sameCommit ? value : `${value}, for another commit than the local one`, tone };
}

async function pullRequestFacts(run: FactRunner, cwd: string, head: string): Promise<DecisionFact[]> {
  let raw: string;
  try {
    raw = await run("gh", ["pr", "view", "--json", "number,isDraft,state,headRefOid,statusCheckRollup"], cwd);
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? "");
    // Any other failure says nothing about the pull request, so then there is no fact.
    if (!/no pull requests found/i.test(stderr)) return [];
    return [{ key: "pr", label: "Pull request", value: "None for this branch", tone: "neutral" }];
  }
  const pr = JSON.parse(raw) as {
    number: number;
    isDraft: boolean;
    state: string;
    headRefOid: string;
    statusCheckRollup: ReadonlyArray<CheckRow> | null;
  };
  if (typeof pr.number !== "number" || typeof pr.state !== "string") return [];
  const state = pr.state === "OPEN" ? (pr.isDraft ? "draft" : "open") : String(pr.state).toLowerCase();
  const ci = ciFact(pr.statusCheckRollup ?? [], pr.headRefOid === head);
  return [
    { key: "pr", label: "Pull request", value: `#${pr.number}, ${state}`, tone: "neutral" },
    ...(ci ? [ci] : []),
  ];
}

/**
 * A repository can name a program that filters its files, or one that Git LFS starts, and `git status` would
 * start it. Filters from the person's own settings (Git LFS itself for example) are fine.
 */
async function hasOwnFilters(run: FactRunner, cwd: string): Promise<boolean> {
  try {
    const list = await run("git", ["config", "--show-scope", "--name-only", "--get-regexp", "^(filter|lfs\\.extension)\\."], cwd);
    return list.split("\n").some((line) => !/^(system|global)\s/.test(line));
  } catch (err) {
    // Git ends with 1 when there is none.
    return (err as { code?: unknown }).code !== 1;
  }
}

/**
 * What git and GitHub say about the folder an agent works in. Every fact stands on its own: one that
 * cannot be read is left out, never guessed. Nothing here writes, fetches or asks for a password.
 */
export async function readDecisionFacts(cwd: string, run: FactRunner = runFactCommand): Promise<DecisionFact[]> {
  // A repository can name a program as its file system monitor, and `git status` would start it.
  const git = (...args: string[]) => run("git", ["-c", "core.fsmonitor=false", ...args], cwd).catch(() => null);
  const head = await git("rev-parse", "--verify", "--quiet", "HEAD");
  if (!head) return [];
  const [branch, status, base, remotes] = await Promise.all([
    git("symbolic-ref", "--quiet", "--short", "HEAD"),
    // Without a look into submodules, which have settings of their own.
    hasOwnFilters(run, cwd).then((has) => (has ? null : git("status", "--porcelain", "--ignore-submodules=dirty"))),
    git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"),
    git("remote"),
  ]);
  const facts: DecisionFact[] = [
    { key: "branch", label: "Branch", value: `${branch || "No branch"} at ${head.slice(0, 7)}`, tone: "neutral" },
  ];
  if (status !== null) {
    const changed = status ? status.split("\n").length : 0;
    facts.push(
      changed === 0
        ? { key: "worktree", label: "Working tree", value: "Clean", tone: "good" }
        : { key: "worktree", label: "Working tree", value: count(changed, "uncommitted file"), tone: "warn" }
    );
  }
  if (base) {
    // The repository chooses the name of its base branch, which can look like an option that writes a file.
    const stat = await git("diff", "--shortstat", "--no-ext-diff", "--no-textconv", "--end-of-options", `${base}...HEAD`);
    if (stat !== null) {
      const name = base.replace(/^origin\//, "");
      const value = stat ? `${shortStat(stat)} against ${name}` : `No changes against ${name}`;
      facts.push({ key: "diff", label: "Diff", value, tone: "neutral" });
    }
  }
  if (!remotes) return facts;
  const unpushed = await git("rev-list", "--count", "HEAD", "--not", "--remotes");
  if (unpushed !== null) {
    facts.push(
      unpushed === "0"
        ? { key: "push", label: "Pushed", value: "Everything", tone: "good" }
        : { key: "push", label: "Pushed", value: `${count(Number(unpushed), "commit")} not pushed`, tone: "warn" }
    );
  }
  return [...facts, ...(branch ? await pullRequestFacts(run, cwd, head).catch(() => []) : [])];
}
