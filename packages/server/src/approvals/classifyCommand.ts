import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeferredApprovalCategory } from "@desk-v2/schema";
import { knownGitOptions, knownToolOptions } from "./knownOptions.js";
import { commandName, GLOB_RE, isInside, parseShell, resolveWord, splitArgs, stepsUp } from "./shellCommands.js";

/**
 * Decides whether a queued command may be part of a Bulk Approve. This is an allowlist: a command is
 * bulk eligible only when every part of it is a known, non-production action on known targets. Live
 * production work, and everything Desk cannot read in full, needs its own approval.
 */

export interface ClassifyContext {
  readonly cwd: string;
  readonly homeDir?: string;
  readonly scratchDir?: string;
  /** Push address of each git remote in `cwd`. Without it, no push is bulk eligible. */
  readonly pushRemotes?: ReadonlyMap<string, string>;
  /** The branches of the repository. When given, only a push of these is bulk eligible. */
  readonly branches?: ReadonlySet<string>;
  /** GitHub owners whose repositories deploy to production. */
  readonly productionOwners: ReadonlyArray<string>;
}

export interface CommandClass {
  readonly category: DeferredApprovalCategory;
  readonly bulkEligible: boolean;
}

type Verdict = CommandClass | "neutral";

/** Where a part of the command runs. */
interface Place {
  readonly here: string;
  /** Desk is sure that this is the folder the item was queued from. Only there is git drift checked. */
  readonly inWorkFolder: boolean;
  /** The work folder or a real folder below it. Tools run code from the folder they start in. */
  readonly inProject: boolean;
  /** Only what lies below these folders may be changed in bulk. */
  readonly roots: ReadonlyArray<string>;
}

const PRODUCTION: CommandClass = { category: "production", bulkEligible: false };
const OTHER: CommandClass = { category: "other", bulkEligible: false };
const safe = (category: DeferredApprovalCategory): CommandClass => ({ category, bulkEligible: true });
const alone = (category: DeferredApprovalCategory): CommandClass => ({ category, bulkEligible: false });

const PRODUCTION_WORD_RE = /(?:^|[^a-z])(?:prod|production|deploy(?:ment|s)?|promote|publish|release|live)(?:$|[^a-z])/i;
/** Tools that act on live services. Matched on the raw text, so an unreadable command is still labelled. */
const PRODUCTION_TEXT_RE =
  /\bgit\b[^;|&\n]*\bpush\b|\bgh\b[^;|&\n]*\b(?:pr\s+merge|release|workflow|api)\b|\b(?:vercel|netlify|wrangler|flyctl|fly|heroku|firebase|gcloud|aws|terraform|pulumi|kubectl|helm|supabase|psql|pg_restore|mysql|mariadb|sqlite3|redis-cli|railway|alembic|flyway|liquibase|dbmate|pg_\w+|createdb|dropdb|createuser|dropuser|vacuumdb|reindexdb|clusterdb|drizzle-kit|mysqldump|mysqlimport|pgloader)\b|\b(?:dbt|pgbench|mysqladmin|mysqlsh|sqlcmd|sqlplus|duckdb|cqlsh|clickhouse(?:-client)?|snowsql|cockroach|pgcli|mycli|litecli|usql|turso|neonctl|mongo\w*|knex|typeorm|sequelize)\b|\bdotnet[\s-]+ef\b|\b(?:sqlx|diesel|sea-orm-cli|az|doctl|cdk|serverless|sls|ansible(?:-playbook)?|kamal|gsutil|rclone)\b|\b(?:rails|rake)\s+db:|\bprisma\s+db\b|\b(?:npm|pnpm|yarn|bun)\s+publish\b|\bdocker\s+push\b|\bmigrat(?:e|ion)\b/i;
const LIVE_REFS = new Set(["main", "master", "production", "prod", "live", "release", "releases", "deploy", "head", "gh-pages", "trunk"]);
const REF_RE = /^\w[\w./-]*(?::\w[\w./-]*)?$/;
const REMOTE_NAME_RE = /^\w[\w.-]*$/;

const READ_ONLY = new Set(["pwd", "echo", "true", "test", "which"]);
const LISTS_FILES = new Set(["ls", "stat", "du"]);
/** These show what is in a file, and the queue keeps an excerpt of it. */
const READS_FILES = new Set(["cat", "head", "tail", "wc", "grep"]);
const READ_OPTION_RE = /^-(?:[nciLlvEFqwoh]+|[nc]?\d+)$/;
/** Hidden files and key files often hold tokens. */
const PRIVATE_FILE_RE = /(?:^|\/)\.[^./]|\.key$/i;
const DELETES = new Set(["rm", "rmdir", "unlink", "trash"]);
const DELETE_OPTION_RE = /^-[rRfvdiI]+$/;
const FILE_ACTIONS = new Set(["mkdir", "touch", "mv", "cp"]);
const FILE_ACTION_OPTIONS = new Set(["-p", "-v", "-n", "-f"]);
const LOCAL_TOOLS = new Set(["tsc", "vitest", "jest", "eslint", "prettier", "pytest", "ruff"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const INSTALL_ACTIONS = new Set(["install", "i", "add", "ci", "remove", "uninstall", "rm", "update", "up", "dedupe", "prune"]);
/** `x`, `@scope/x`, `x@^1.2`. Not `owner/repo` or `x@owner/repo` (from GitHub), and not `./x` or `x@../y`. */
const REGISTRY_PACKAGE_RE = /^(?:@[^/@:]+\/)?[^/@:.][^/@:]*(?:@(?!\.)[^/@:]*)?$/;
/** Not from the registry: `file:../x`, `github:owner/repo`, `x@git+ssh:...`. */
const PACKAGE_ADDRESS_RE = /^git[+@]|(?:^|@)(?:file|link|portal|patch|github|gitlab|bitbucket|gist|git|ssh|https?)(?:\+\w+)?:/i;
/** A package script can be anything, so only the three names whose meaning everybody shares are in. */
const SAFE_SCRIPTS = new Set(["build", "test", "lint"]);
const GIT_READ_ONLY = new Set(["status", "log", "diff", "show", "fetch", "rev-parse"]);
const GIT_LOCAL = new Set(["add", "commit", "checkout", "switch", "restore", "merge", "rebase", "cherry-pick", "reset", "clean", "pull", "mv", "rm"]);
const STASH_ACTIONS = new Set(["push", "save", "apply", "pop", "list", "show"]);
/** Without `remove`: Git also finds a worktree by the end of its path, so `remove x` can hit one elsewhere. */
const WORKTREE_ACTIONS = new Set(["add", "prune", "list"]);

function isLiveRef(ref: string): boolean {
  const parts = ref.toLowerCase().split(/[/:]/);
  // A version tag can start a release.
  return parts.some((p) => LIVE_REFS.has(p)) || /^v?\d+(?:\.\d+)*/.test(parts[parts.length - 1]!);
}

/** True when following links from the nearest existing parent still ends up below `root`. */
function staysInside(target: string, root: string): boolean {
  if (!isInside(target, root)) return false;
  try {
    // A link can point anywhere, and `rm -rf link/` empties what it points at.
    if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
    const realRoot = fs.realpathSync(root);
    let parent = path.dirname(target);
    while (!fs.existsSync(parent)) parent = path.dirname(parent);
    const real = fs.realpathSync(parent);
    return real === realRoot || isInside(real, realRoot);
  } catch {
    return false;
  }
}

function isSafeTarget(word: string, { here, roots }: Place, globs = false): boolean {
  if (stepsUp(word)) return false;
  const target = resolveWord(word, here);
  if (target.toLowerCase().split(path.sep).includes(".git")) return false;
  // To delete, a glob is fine as the last part below a named folder (`dist/*`): a link goes, not what it
  // points at. Further up, or for any other action, it could follow a link.
  const parts = word.split("/");
  const firstGlob = parts.findIndex((p) => GLOB_RE.test(p));
  if (firstGlob >= 0 && (!globs || firstGlob !== parts.length - 1)) return false;
  const named = firstGlob < 0 ? target : path.dirname(target);
  return roots.some((root) => staysInside(named, root));
}

/** Checked on the whole path, because a harmless name can lie in a hidden folder. */
const isPrivateFile = (word: string, { here }: Place): boolean => PRIVATE_FILE_RE.test(resolveWord(word, here));

function classifySimple(words: ReadonlyArray<string>, place: Place, ctx: ClassifyContext): Verdict {
  const name = commandName(words[0]!);
  const args = words.slice(1);
  if (!name) return OTHER;
  if (READ_ONLY.has(name)) return "neutral";

  const { options, targets, unclear } = splitArgs(args);
  if (LISTS_FILES.has(name)) {
    return !unclear && targets.every((t) => resolveWord(t, place.here) === place.here || isSafeTarget(t, place, true)) ? "neutral" : OTHER;
  }
  if (READS_FILES.has(name)) {
    const plain = !unclear && options.every((o) => READ_OPTION_RE.test(o));
    return plain && targets.every((t) => !isPrivateFile(t, place) && isSafeTarget(t, place)) ? "neutral" : OTHER;
  }
  if (DELETES.has(name)) {
    const known = !unclear && targets.length > 0 && options.every((o) => DELETE_OPTION_RE.test(o));
    return known && targets.every((t) => isSafeTarget(t, place, true)) ? safe("cleanup") : alone("cleanup");
  }
  if (FILE_ACTIONS.has(name)) {
    const last = targets[targets.length - 1] ?? "";
    // `cp x folder` writes to `folder/x`, and that may be a link.
    const moves = name === "cp" || name === "mv";
    const written = moves ? targets.slice(0, -1).map((t) => path.join(last, path.basename(t))) : [];
    // Overwriting a file loses what was in it.
    const exists = (t: string) => fs.existsSync(resolveWord(t, place.here));
    const overFile = moves && exists(last) && !fs.statSync(resolveWord(last, place.here)).isDirectory();
    const sameName = new Set(written.map((t) => t.toLowerCase())).size < written.length;
    if (overFile || sameName || written.some(exists)) return alone("local");
    const known = !unclear && targets.length > 0 && options.every((o) => FILE_ACTION_OPTIONS.has(o));
    // A copy under another name would hide what is in it.
    if (moves && targets.some((t) => isPrivateFile(t, place))) return alone("local");
    return known && [...targets, ...written].every((t) => isSafeTarget(t, place)) ? safe("local") : alone("local");
  }
  if (name === "git") return classifyGit(args, ctx, place);
  if (name === "gh") return args[0] === "pr" && args[1] === "merge" ? PRODUCTION : OTHER;

  // From here on the words themselves say what is reached, so any hint of live work decides.
  if (words.some((w) => PRODUCTION_WORD_RE.test(w))) return PRODUCTION;
  if (args.some((a) => a.includes("://") || PACKAGE_ADDRESS_RE.test(a))) return OTHER;
  // `npm test -- --x` hands `--x` on to the script, so every word that looks like an option counts as one.
  if (!place.inProject || !knownToolOptions(args.filter((a) => a.startsWith("-"))) || targets.some((t) => path.isAbsolute(t) || stepsUp(t))) return OTHER;
  const action = args[0] ?? "";
  if (PACKAGE_MANAGERS.has(name)) {
    if (INSTALL_ACTIONS.has(action)) return targets.every((t) => REGISTRY_PACKAGE_RE.test(t)) ? safe("install") : OTHER;
    return SAFE_SCRIPTS.has(action === "run" ? args[1] ?? "" : action) ? safe("local") : OTHER;
  }
  if (name === "brew") return ["install", "upgrade", "uninstall"].includes(action) ? safe("install") : OTHER;
  if (name === "pip" || name === "pip3") return ["install", "uninstall"].includes(action) ? safe("install") : OTHER;
  if (name === "uv") return ["add", "sync", "remove", "lock"].includes(action) ? safe("install") : OTHER;
  if (name === "swift" || name === "cargo") return ["build", "test"].includes(action) ? safe("local") : OTHER;
  return LOCAL_TOOLS.has(name) ? safe("local") : OTHER;
}

/** `refs/tags/x`, `tags/x` and `tag x`. `refs/heads/x` is a branch. */
const namesNoBranch = (ref: string): boolean => ref.split(":").some((part) => /^(?:refs\/(?!heads\/)|tags\/|tag$)/i.test(part));

function classifyGit(args: ReadonlyArray<string>, ctx: ClassifyContext, place: Place): Verdict {
  const sub = args[0] ?? "";
  // A global option (`-C`, `-c`, `--git-dir`) can point at another repository or change what git runs.
  if (sub.startsWith("-")) return args.includes("push") ? PRODUCTION : alone("git");
  const options = args.slice(1).filter((a) => a.startsWith("-"));
  const names = args.slice(1).filter((a) => !a.startsWith("-"));
  const known = knownGitOptions(sub, options);
  if (sub === "push") {
    // Only `git push <remote> <named branches>` in the folder the item was queued from is bulk eligible.
    const [remote, ...refs] = names;
    const url = remote && place.inWorkFolder ? ctx.pushRemotes?.get(remote) : undefined;
    if (!known || !url || refs.length === 0) return PRODUCTION;
    if (refs.some((r) => !REF_RE.test(r) || isLiveRef(r) || namesNoBranch(r))) return PRODUCTION;
    // `--delete x` also deletes a tag named `x`, when the server has no branch of that name.
    if (options.some((o) => o === "--delete" || o === "-d") && !refs.every((r) => r.startsWith("refs/heads/"))) return PRODUCTION;
    const isBranch = (name: string) => ctx.branches?.has(name.replace(/^refs\/heads\//, "")) ?? true;
    if (!refs.every((r) => r.split(":").every(isBranch))) return PRODUCTION;
    const owned = ctx.productionOwners.some((o) => url.toLowerCase().split(/[/:@]/).includes(o.toLowerCase()));
    return owned ? PRODUCTION : safe("git");
  }
  // `git mv .secrets x`, `git show HEAD:.secrets`, `git show :0:.secrets`, `git show ':(top).secrets'`
  if (!known || names.some((n) => n.startsWith(":(") || n.split(":").some((part) => PRIVATE_FILE_RE.test(part)))) return alone("git");
  // An address instead of the name of a remote can make git run a program.
  if ((sub === "fetch" || sub === "pull") && names[0] !== undefined && !REMOTE_NAME_RE.test(names[0])) return alone("git");
  // `git fetch origin +x:main` overwrites the local branch `main`.
  if ((sub === "fetch" || sub === "pull") && names.slice(1).some((n) => /[:+]/.test(n))) return alone("git");
  // Even `git status` can run a program that the settings of that folder name.
  if (!place.inWorkFolder) return alone("git");
  if (GIT_READ_ONLY.has(sub)) return "neutral";
  // Both can overwrite files with changes that were never committed: `git restore x`, `git checkout x`.
  const ends = args.indexOf("--");
  // After `--`, `-n` is the name of a file.
  const has = (...wanted: ReadonlyArray<string>) => args.slice(0, ends < 0 ? args.length : ends).some((a) => wanted.includes(a));
  if (sub === "restore" && !has("--staged", "-S")) return alone("git");
  // Without `-n`, only a git setting decides whether it deletes.
  if (sub === "clean" && !has("-n", "--dry-run")) return alone("git");
  if (sub === "checkout" && !has("-b")) {
    const branch = names.length === 1 && !options.includes("--") && REF_RE.test(names[0]!);
    if (!branch || fs.existsSync(resolveWord(names[0]!, place.here))) return alone("git");
  }
  if (GIT_LOCAL.has(sub)) return safe("git");
  if (sub === "branch") {
    // `git branch -m x` renames the branch that is checked out, which can be `main`. `-M` also overwrites `x`.
    if (has("-M") || (has("-m") && names.length !== 2)) return alone("git");
    // `@{-1}` is the branch from before, whatever its name is.
    const named = names.length > 0 && !options.includes("-") && names.every((n) => REF_RE.test(n) && !isLiveRef(n));
    return named ? safe("git") : alone("git");
  }
  if (sub === "stash") return names.length === 0 || STASH_ACTIONS.has(names[0]!) ? safe("git") : alone("git");
  if (sub === "worktree") {
    // A worktree is a folder of its own, so its path must be allowed too. A branch name passes as well.
    const known = WORKTREE_ACTIONS.has(names[0] ?? "") && names.slice(1).every((n) => isSafeTarget(n, place));
    return known ? safe("git") : alone("git");
  }
  return alone("git");
}

export function classifyCommand(command: string, ctx: ClassifyContext): CommandClass {
  const parsed = parseShell(command, ctx.homeDir);
  if (!parsed.ok) return PRODUCTION_TEXT_RE.test(command) || PRODUCTION_WORD_RE.test(command) ? PRODUCTION : OTHER;

  const work = path.resolve(ctx.cwd);
  const home = path.resolve(ctx.homeDir ?? os.homedir());
  // Lower case, because macOS treats `/users` and `/Users` as one folder.
  const holdsHome = work.toLowerCase() === home.toLowerCase() || isInside(home.toLowerCase(), work.toLowerCase());
  // Always the folder the item was queued from: a `cd` must not make another folder trusted.
  const isProject = !holdsHome && work !== path.parse(work).root;
  const roots = [
    ...(isProject ? [work] : []),
    ...(ctx.scratchDir ? [path.resolve(ctx.scratchDir)] : []),
    "/tmp",
    "/private/tmp",
  ];
  // After `cd x && ...` the shell is in `x`. With any other join the `cd` may have failed or been skipped.
  const certain = parsed.joins.every((join) => join === "&&");
  let here = work;
  let known = true;
  let changed = false;
  let result: CommandClass | null = null;
  for (const { words } of parsed.commands) {
    if (words[0] === "cd") {
      const to = words[1] ?? "";
      if (!certain || words.length !== 2 || to.startsWith("-") || GLOB_RE.test(to) || stepsUp(to)) {
        known = false;
      } else {
        here = resolveWord(to, here);
        known &&= here === work || roots.some((root) => here === root || staysInside(here, root));
      }
      continue;
    }
    const inWorkFolder = known && isProject && here === work;
    const inProject = inWorkFolder || (known && isProject && staysInside(here, work));
    let verdict = classifySimple(words, { here, inWorkFolder, inProject, roots }, ctx);
    if (verdict === "neutral") continue;
    // `mv a c && mv b c`: whether a file is overwritten depends on what ran before.
    const name = commandName(words[0]!);
    if (changed && (name === "cp" || name === "mv") && verdict.bulkEligible) verdict = alone("local");
    changed ||= name !== "mkdir";
    if (verdict.category === "production") return PRODUCTION;
    if (!result || (result.bulkEligible && !verdict.bulkEligible)) result = verdict;
  }
  result ??= safe("local");
  if (!known) result = alone(result.category);
  return !result.bulkEligible && PRODUCTION_TEXT_RE.test(command) ? PRODUCTION : result;
}
