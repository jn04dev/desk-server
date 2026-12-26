import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeferredApprovalCategory } from "@desk-v2/schema";
import { commandName, GLOB_RE, isInside, parseShell, resolveWord } from "./shellCommands.js";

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
  /** GitHub owners whose repositories deploy to production. */
  readonly productionOwners: ReadonlyArray<string>;
}

export interface CommandClass {
  readonly category: DeferredApprovalCategory;
  readonly bulkEligible: boolean;
}

type Verdict = CommandClass | "neutral";

const PRODUCTION: CommandClass = { category: "production", bulkEligible: false };
const OTHER: CommandClass = { category: "other", bulkEligible: false };
const safe = (category: DeferredApprovalCategory): CommandClass => ({ category, bulkEligible: true });
const alone = (category: DeferredApprovalCategory): CommandClass => ({ category, bulkEligible: false });

const PRODUCTION_WORD_RE = /(?:^|[^a-z])(?:prod|production|deploy(?:ment|s)?|promote|publish|release|live)(?:$|[^a-z])/i;
/** Tools that act on live services. Matched on the raw text, so an unreadable command is still labelled. */
const PRODUCTION_TEXT_RE =
  /\bgit\b[^;|&\n]*\bpush\b|\bgh\b[^;|&\n]*\b(?:pr\s+merge|release|workflow|api)\b|\b(?:vercel|netlify|wrangler|flyctl|fly|heroku|firebase|gcloud|aws|terraform|pulumi|kubectl|helm|supabase|psql|pg_restore|railway)\b|\b(?:npm|pnpm|yarn|bun)\s+publish\b|\bdocker\s+push\b|\bmigrat(?:e|ion)\b/i;
const LIVE_REFS = new Set(["main", "master", "production", "prod", "live", "release", "releases", "deploy", "head", "gh-pages", "trunk"]);
const REF_RE = /^\w[\w./-]*(?::\w[\w./-]*)?$/;

const READ_ONLY = new Set(["ls", "pwd", "echo", "true", "cat", "head", "tail", "wc", "grep", "test", "which", "stat", "du"]);
const FILE_ACTIONS = new Set(["mkdir", "touch", "mv", "cp"]);
const LOCAL_TOOLS = new Set(["tsc", "vitest", "jest", "eslint", "prettier", "pytest", "ruff"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const INSTALL_ACTIONS = new Set(["install", "i", "add", "ci", "remove", "uninstall", "rm", "update", "up", "dedupe", "prune"]);
const SAFE_SCRIPT_RE = /^(?:build|test|lint|typecheck|check|format|fmt|clean)(?:[:-][a-z0-9:-]+)?$/i;
const GIT_ESCAPE_RE = /^--(?:exec|upload-pack|receive-pack|output|ext-diff|textconv|config|strategy)/;
const GIT_READ_ONLY =new Set(["status", "log", "diff", "show", "fetch", "rev-parse"]);
const GIT_LOCAL = new Set(["add", "commit", "checkout", "switch", "restore", "merge", "rebase", "cherry-pick", "reset", "clean", "pull", "mv", "rm"]);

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

function classifySimple(words: ReadonlyArray<string>, cwd: string, ctx: ClassifyContext): Verdict {
  const name = commandName(words[0]!);
  const args = words.slice(1);
  if (!name) return OTHER;
  if (READ_ONLY.has(name)) return "neutral";

  const home = path.resolve(ctx.homeDir ?? os.homedir());
  const workFolder = cwd !== home && !isInside(home, cwd) && cwd !== path.parse(cwd).root ? [cwd] : [];
  const roots = [...workFolder, ...(ctx.scratchDir ? [path.resolve(ctx.scratchDir)] : []), "/tmp", "/private/tmp"];
  const isSafeTarget = (word: string): boolean => {
    const target = resolveWord(word, cwd);
    const segments = target.split(path.sep);
    if (segments.includes(".git")) return false;
    // A glob is fine below a named folder (`dist/*`), never as the folder itself (`*`).
    const firstGlob = segments.findIndex((s) => GLOB_RE.test(s));
    const literal = firstGlob < 0 ? target : segments.slice(0, firstGlob).join(path.sep);
    return roots.some((root) => staysInside(literal, root));
  };
  const targets = args.filter((a) => !a.startsWith("-"));
  const allTargetsSafe = targets.length > 0 && targets.every(isSafeTarget);

  if (name === "rm" || name === "rmdir" || name === "unlink" || name === "trash") {
    return allTargetsSafe ? safe("cleanup") : alone("cleanup");
  }
  if (FILE_ACTIONS.has(name)) return allTargetsSafe ? safe("local") : alone("local");
  if (name === "git") return classifyGit(args, ctx, cwd);
  if (name === "gh") return args[0] === "pr" && args[1] === "merge" ? PRODUCTION : OTHER;

  // From here on the words themselves say what is reached, so any hint of live work decides.
  if (words.some((w) => PRODUCTION_WORD_RE.test(w))) return PRODUCTION;
  if (args.some((a) => a.includes("://") || a.startsWith("git+") || a.startsWith("git@"))) return OTHER;
  if (PACKAGE_MANAGERS.has(name)) {
    const action = args[0] ?? "";
    if (INSTALL_ACTIONS.has(action)) return safe("install");
    const script = action === "run" ? args[1] ?? "" : action;
    return SAFE_SCRIPT_RE.test(script) ? safe("local") : OTHER;
  }
  if (name === "brew") return ["install", "upgrade", "uninstall"].includes(args[0] ?? "") ? safe("install") : OTHER;
  if (name === "pip" || name === "pip3") return ["install", "uninstall"].includes(args[0] ?? "") ? safe("install") : OTHER;
  if (name === "uv") return ["add", "sync", "remove", "lock"].includes(args[0] ?? "") ? safe("install") : OTHER;
  if (name === "swift" || name === "cargo") return ["build", "test"].includes(args[0] ?? "") ? safe("local") : OTHER;
  return LOCAL_TOOLS.has(name) ? safe("local") : OTHER;
}

function classifyGit(args: ReadonlyArray<string>, ctx: ClassifyContext, cwd: string): Verdict {
  const sub = args[0] ?? "";
  const rest = args.slice(1);
  const names = rest.filter((a) => !a.startsWith("-"));
  // A global option (`-C`, `-c`, `--git-dir`) can point at another repository or change what git runs.
  if (sub.startsWith("-")) return args.includes("push") ? PRODUCTION : alone("git");
  // Options that make git run another program or write to a chosen file.
  if (sub !== "push" && rest.some((a) => GIT_ESCAPE_RE.test(a) || (sub === "rebase" && /^-\w*x/.test(a)))) {
    return alone("git");
  }
  if (GIT_READ_ONLY.has(sub)) return "neutral";
  if (GIT_LOCAL.has(sub)) return safe("git");
  if (sub === "branch") return names.length > 0 && !names.some(isLiveRef) ? safe("git") : alone("git");
  if (sub === "stash") return safe("git");
  if (sub === "worktree") return ["add", "remove", "prune", "list"].includes(rest[0] ?? "") ? safe("git") : alone("git");
  if (sub !== "push") return alone("git");

  // Only `git push <remote> <named branches>` in the folder the item was queued from is bulk eligible.
  const flags = rest.filter((a) => a.startsWith("-"));
  const plainFlags = flags.every((f) => ["-u", "--set-upstream", "-q", "--quiet", "-d", "--delete"].includes(f));
  const [remote, ...refs] = names;
  const url = remote && cwd === path.resolve(ctx.cwd) ? ctx.pushRemotes?.get(remote) : undefined;
  if (!plainFlags || !url || refs.length === 0) return PRODUCTION;
  if (refs.some((r) => !REF_RE.test(r) || isLiveRef(r))) return PRODUCTION;
  const owned = ctx.productionOwners.some((o) => url.toLowerCase().split(/[/:@]/).includes(o.toLowerCase()));
  return owned ? PRODUCTION : safe("git");
}

export function classifyCommand(command: string, ctx: ClassifyContext): CommandClass {
  const parsed = parseShell(command, ctx.homeDir);
  if (!parsed.ok) return PRODUCTION_TEXT_RE.test(command) || PRODUCTION_WORD_RE.test(command) ? PRODUCTION : OTHER;
  let cwd = path.resolve(ctx.cwd);
  let result: CommandClass | null = null;
  for (const { words } of parsed.commands) {
    if (words[0] === "cd") {
      if (words.length !== 2 || words[1] === "-" || GLOB_RE.test(words[1]!)) return OTHER;
      cwd = resolveWord(words[1]!, cwd);
      continue;
    }
    const verdict = classifySimple(words, cwd, ctx);
    if (verdict === "neutral") continue;
    if (verdict.category === "production") return PRODUCTION;
    if (!result || (result.bulkEligible && !verdict.bulkEligible)) result = verdict;
  }
  if (result?.bulkEligible === false && PRODUCTION_TEXT_RE.test(command)) return PRODUCTION;
  return result ?? safe("local");
}
