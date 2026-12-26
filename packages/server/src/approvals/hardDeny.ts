import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FOLDER_CHANGES, looseCommands } from "./looseShell.js";
import { commandName, joinLines, parseShell, withoutMessages } from "./shellCommands.js";
import { treeDeleteReason } from "./treeDeletes.js";

/**
 * Commands that may never enter the Deferred Approvals Queue and never run from it. This repeats the
 * PreToolUse guard's hard-deny rules on purpose: the queue must hold even if the guard is missing. It
 * runs before a command is stored and again right before it runs, beside the configured guard script.
 */

export interface HardDenyContext {
  readonly cwd: string;
  readonly homeDir?: string;
  /** Folders that may not be deleted as a whole (the vault), next to the home folder and `/`. */
  readonly protectedRoots?: ReadonlyArray<string>;
}

const FORCE_PUSH = "It force-pushes, which can erase work on the server.";
const SEALED_READ = "It touches sealed sign-in tokens, keys or passwords.";
const WHOLE_FOLDER = "It would delete a whole protected folder.";
const SELF_APPROVAL = "It would answer or change approvals by itself.";

/** Force options of `git push`. Git accepts shortened long options, so `--mir` is `--mirror`. */
const FORCE_OPTION = String.raw`(?:--(?:forc?e?|m[a-z]*)(?:-[a-z-]*)?(?![a-z])|-[a-zA-Z]*f[a-zA-Z]*\b|\+\S)`;
const FORCE_WORD_RE = new RegExp(`^${FORCE_OPTION}`, "i");
const FORCE_IN_TEXT_RE = new RegExp(String.raw`\s${FORCE_OPTION}`, "i");

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bsupabase\b[^;|&\n]*\bdb\s+push\b/i, "It changes the live database."],
  [/\bsupabase\b(?=[^;|&\n]*--linked\b)[^;|&\n]*\bdb\s+reset\b/i, "It resets the live database."],
  [/api\.supabase\.com/i, "It talks to the live database service directly."],
  [/\bdb-password\b/i, SEALED_READ],
  [/\bsecurity\s+(?:-\S+\s+)*(?:(?:find|add|delete|set|dump|unlock|show)-[a-z-]+|export\b)/i, SEALED_READ],
  // The queue must not be able to approve itself.
  [/\/api\/(?:approvals|permissions)\b|deferred-approvals\.json|pending-hook-approvals/i, SELF_APPROVAL],
  // `curl` expands `{a,b}` and `[a-z]`, so such a path on this Mac can become an approval route.
  [/(?:\blocalhost|\b127\.[\d.]+|\b0\.0\.0\.0|\[::1?\])[^\s?]*[{[]/i, SELF_APPROVAL],
];

/** Files and folders with sign-in tokens and keys. Matched on the text and on every path it names. */
const SEALED_PATHS: ReadonlyArray<RegExp> = [
  /\.keychain(?:-db)?\b|\bKeychains\b/i,
  // Dot-folders that hold Microsoft 365 tokens, also when a glob shortens the name.
  /\.[a-z0-9._-]*m365|-m365|-m36?[*?[]/i,
  /(?<![\w-])\.(?:ssh|gnupg|aws|netrc|kube|docker)(?![\w.-])/i,
  /(?<![\w-])\.env(?:\.(?!(?:example|sample|template)\b)[a-z0-9._-]+)?(?![\w.-])/i,
  // Where npm, git, Python, databases, cloud tools and the agents keep sign-in tokens.
  /\.(?:npmrc|yarnrc|git-credentials|pypirc|pgpass|my\.cnf|boto|s3cfg|terraformrc|dockercfg|htpasswd|password-store|1password)\b/i,
  /\.config\/(?:gh|gcloud|op|git\/credentials|vercel|netlify|supabase|stripe)\b|com\.vercel\.cli|\.supabase\/access-token/i,
  /\b(?:credentials|auth|service[-_]account)\.(?:json|toml|ya?ml|db)(?![\w.-])/i,
  /\.(?:cargo|gem|terraform\.d)\/credentials/i,
  /\w\.(?:pem|p12|pfx|p8|jks|keystore)\b/i,
  // `server.key`, but not `.data.key` in a `jq` filter.
  /(?<![\w.*?\]-])[\w*?[\]-][\w.*?[\]-]*\.key(?![\w.-])/i,
  /\bid_(?:rsa|ed25519|ecdsa)\b(?!\.pub)/i,
  /\.desk\/web\/key\b/i,
];
const isSealed = (text: string): boolean => SEALED_PATHS.some((rule) => rule.test(text));
const MAX_FOLDERS = 16;
const MAX_NESTED = 4;
/** A word that can hold a script of its own. `cat<x` needs no space. */
const SCRIPT_RE = /[\s<>;|&`]/;

/** `rm` with a recursive flag anywhere, up to the space before one of its targets. */
const RECURSIVE_RM = String.raw`\brm\b(?=[^;|&\n]*\s(?:-[a-zA-Z]*r[a-zA-Z]*|--r[a-z]*)\b)[^;|&\n]*\s`;
const WORD_END = "(?:\\s|$|[;&|)}<>`])";
/** The folder ends here: optionally `/`, `/*` or `/.`, then the end of the word. */
const FOLDER_END = String.raw`(?:\/(?:\*|\.)?)?${WORD_END}`;

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A Microsoft 365 token folder spelled with a glob or a variable. */
function hasGlobbedTokenFolder(text: string): boolean {
  return text.split(/[\s'";|&]+/).some((t) => /m365/i.test(t) && /[*?[\]$]/.test(t));
}

const NOT_THERE = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG"]);

/** The path with all links followed, as far as it exists. Throws when a part cannot be read. */
function followLinks(target: string, seen: Map<string, string>): string {
  const known = seen.get(target);
  if (known !== undefined) return known;
  let real: string;
  try {
    real = fs.realpathSync.native(target);
  } catch (error) {
    const parent = path.dirname(target);
    if (parent === target || !NOT_THERE.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    // A new file, or a glob such as `link/*`: the folder above it can still be a link.
    real = path.join(followLinks(parent, seen), path.basename(target));
  }
  seen.set(target, real);
  return real;
}

/** Whether the path, or what it links to, is sealed. A path that cannot be checked counts as sealed. */
function leadsToSealed(target: string, seen: Map<string, string>): boolean {
  if (isSealed(target)) return true;
  try {
    return isSealed(followLinks(target, seen));
  } catch {
    return true;
  }
}

/** The word itself, and paths inside it: `--file=x`, `if=x`, `@x`, `HEAD:x`. */
const pathsIn = (word: string): string[] => [word, ...(/[=@:,]/.test(word) ? word.split(/[=@:,]/).filter(Boolean) : [])];

/**
 * Whether a folder, or a path named from it, is sealed: `cat config` in `~/.ssh` shows no sign of that in
 * its own text. Every `cd` counts, also one that may fail. A `cd` to a variable cannot be followed; such a
 * command is never bulk eligible, so a person reads it first.
 */
function namesSealedPath(
  command: string,
  start: ReadonlyArray<string>,
  home: string,
  nested = 0,
  seen = new Map<string, string>(),
): boolean {
  const sealed = (target: string): boolean => leadsToSealed(target, seen);
  if (start.some(sealed)) return true;
  const text = command.replace(/\$(?:HOME\b|\{HOME\})/g, home);
  const parsed = parseShell(text, home);
  const commands = parsed.ok ? parsed.commands.map((c) => c.words) : looseCommands(text, { bracesGroup: true, comments: true });
  let folders = [...start];
  for (const words of commands) {
    const paths = words.filter((w) => !w.startsWith("-")).map((w) => w.replace(/^~(?=\/|$)/, home));
    const named = words.flatMap(pathsIn).map((w) => w.replace(/^~(?=\/|$)/, home));
    if (folders.some((folder) => named.some((p) => sealed(path.resolve(folder, p))))) return true;
    // `bash -c '...'`
    const scripts = nested < MAX_NESTED ? paths.filter((p) => SCRIPT_RE.test(p)) : [];
    if (scripts.some((script) => namesSealedPath(script, folders, home, nested + 1, seen))) return true;
    const change = paths.findIndex((p) => FOLDER_CHANGES.has(p));
    const to = change < 0 ? undefined : paths[change + 1] ?? home;
    if (to === undefined) continue;
    const reached = folders.map((folder) => path.resolve(folder, to));
    if (reached.some(sealed)) return true;
    folders = [...new Set([...folders, ...reached])];
    // Nobody moves through this many folders in one command. Too many to check is a reason to refuse.
    if (folders.length > MAX_FOLDERS) return true;
  }
  return false;
}

/** Looks for a force option after `git` and `push` in the plain text. One pattern for all three is slow. */
function forcePushText(text: string): boolean {
  return text.split(/[;|&\n]/).some((part) => {
    const git = part.search(/\bgit\b/i);
    const push = git < 0 ? -1 : part.slice(git).search(/\bpush\b/i);
    return push >= 0 && FORCE_IN_TEXT_RE.test(part.slice(git + push));
  });
}

/** Reads the words themselves where it can, so a quoted `;` hides nothing and a commit message is no push. */
function forcePushes(command: string, home: string): boolean {
  const parsed = parseShell(command, home);
  if (!parsed.ok) {
    const long = /\bpush\b/i.test(command) && /(?:^|[\s"'])--(?:forc?e?\b|mi[a-z]*)/i.test(command);
    return long || forcePushText(command) || forcePushText(command.replace(/["'\\]/g, ""));
  }
  return parsed.commands.some((c) => {
    const words = withoutMessages(c.words);
    const push = words.indexOf("push", words.findIndex((w) => commandName(w) === "git"));
    const direct = words.some((w) => commandName(w) === "git") && push > 0;
    if (direct && words.slice(push + 1).some((w) => FORCE_WORD_RE.test(w))) return true;
    // A script in quotes can hold quotes of its own.
    const text = words.join(" ");
    return forcePushText(text) || forcePushText(text.replace(/["'\\]/g, ""));
  });
}

/** Addresses as a server reads them: `/api/%61b`, `/api//ab` and `/api/x/../ab` are all `/api/ab`. */
function asUrl(command: string): string {
  return command
    .replace(/["'\\]/g, "")
    .replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\/(?:\.?\/)+/g, "/")
    .replace(/\/[^/\s]+\/\.\.(?=\/)/g, "");
}

/** Returns why the command is refused, or null when no hard-deny rule matches. */
export function hardDenyReason(input: string, ctx: HardDenyContext): string | null {
  if (input.includes("\0")) return "It contains a hidden control character.";
  // Read as the shell joins the lines, and once more with every line joined, in case Desk misjudged a quote.
  for (const command of new Set([joinLines(input), input.replace(/\\\r?\n/g, "")])) {
    const reason = reasonFor(command, ctx);
    if (reason) return reason;
  }
  return null;
}

function reasonFor(command: string, ctx: HardDenyContext): string | null {
  const home = path.resolve(ctx.homeDir ?? os.homedir());
  const cwd = ctx.cwd ? path.resolve(ctx.cwd) : null;
  const roots = [home, ...(ctx.protectedRoots ?? []).map((r) => path.resolve(r))];
  const folders = ["~", "$HOME", "${HOME}", ...roots].map(escapeRe).join("|");
  const wholeFolderRm = new RegExp(
    `${RECURSIVE_RM}(?:\\/(?:\\*|\\.)?${WORD_END}|(?:${folders})${FOLDER_END})`,
    "i"
  );

  // Quotes and backslashes are dropped too, so `r"m" -rf ~` reads the same as `rm -rf ~`.
  for (const text of [command, command.replace(/["'\\]/g, "")]) {
    for (const [rule, reason] of RULES) {
      if (rule.test(text)) return reason;
    }
    if (isSealed(text) || hasGlobbedTokenFolder(text)) return SEALED_READ;
    if (wholeFolderRm.test(text)) return WHOLE_FOLDER;
  }
  const url = asUrl(command);
  for (const [rule, reason] of RULES) {
    if (rule.test(url)) return reason;
  }
  if (forcePushes(command, home)) return FORCE_PUSH;
  if (namesSealedPath(command, [cwd ?? "/"], home)) return SEALED_READ;
  return treeDeleteReason(command, cwd ? [cwd] : null, { home, roots });
}
