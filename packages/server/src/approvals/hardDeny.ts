import os from "node:os";
import path from "node:path";
import { expandGroups, plainAddresses } from "./addresses.js";
import { buildsText, changesShell, commandsIn, hidesNameInPattern, isUnreadable, runText, type RunText } from "./builtText.js";
import { createLinkReader } from "./followLinks.js";
import { FOLDER_CHANGES, looseCommands } from "./looseShell.js";
import { joinLines, parseShell, programName, withoutMessages } from "./shellCommands.js";
import { readShell } from "./readShell.js";
import { fillVariables, hidesProgram, readCodes } from "./shellVariables.js";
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

const FORCE_PUSH =
  "It force-pushes, which can erase work on the server, or a variable hides whether it does. Write the branch name out, or use HEAD.";
const SEALED_READ = "It touches sealed sign-in tokens, keys or passwords.";
const WHOLE_FOLDER = "It would delete a whole protected folder.";
const BUILT_TEXT =
  "Desk cannot read a part of it: words that another program writes while it runs, as with $(...), xargs or a pipe into a shell, or code for another program, as with python3 -c. Write it out, or put it in a script file.";
const UNREADABLE =
  "It uses shell syntax that Desk cannot read, such as a here-document, a list in braces or a bracket pattern. Write it in a simpler way, or put it in a script file.";
const UNKNOWN_VARIABLE =
  "It uses a variable that Desk cannot work out. A queued command gets no variables from its Space, so write the value out.";
const GIT_ALIAS = "It gives git a command of its own (an alias), so Desk cannot see what git runs.";
const SELF_APPROVAL ="It would answer or change approvals by itself.";

/** Force options of `git push`. Git accepts shortened long options, so `--mir` is `--mirror`. */
const FORCE_OPTION = String.raw`(?:--(?:forc?e?|m[a-z]*)(?:-[a-z-]*)?(?![a-z])|-[a-zA-Z0-9]*f[a-zA-Z0-9]*\b|\+\S)`;
const FORCE_WORD_RE = new RegExp(`^${FORCE_OPTION}`, "i");
const FORCE_IN_TEXT_RE = new RegExp(String.raw`\s${FORCE_OPTION}`, "i");
/**
 * A variable, `$(...)` or backticks. After `git push` any of them can be a force option. A queued command gets
 * none of its Space's variables, so a push that needs one would not work from the queue in any case.
 */
const GENERATED_RE = /[$`]/;

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/api\.supabase\.com/i, "It talks to the live database service directly."],
  [/\bdb-password\b/i, SEALED_READ],
  // `git -c remote.origin.push=+main push` needs no force option.
  [/\bremote\.[^\s=]*\.?(?:push|mirror)\b/i, FORCE_PUSH],
  // The queue must not be able to approve itself.
  [/\/api\/(?:approvals|permissions)\b|deferred-approvals\.json|pending-hook-approvals/i, SELF_APPROVAL],
];

/** Whether all of these stand in the text in this order. One pattern for all of them is slow. */
function inOrder(text: string, ...parts: ReadonlyArray<RegExp>): boolean {
  let rest = text;
  return parts.every((part) => {
    const match = part.exec(rest);
    if (match) rest = rest.slice(match.index + match[0].length);
    return match !== null;
  });
}

/** The first rule that the text breaks. Options can stand between the words: `db --debug push`. */
function brokenRule(text: string): string | null {
  for (const [rule, reason] of RULES) if (rule.test(text)) return reason;
  for (const part of text.split(/[;|&\n]/)) {
    if (inOrder(part, /\bsupabase\b/i, /\bdb\b/i, /\bpush\b/i)) return "It changes the live database.";
    const live = /--(?:linked|db-url)\b/i.test(part);
    if (live && inOrder(part, /\bsupabase\b/i, /\bdb\b/i, /\breset\b/i)) return "It resets the live database.";
    // The Keychain. With `-i` it takes its commands from what is piped into it.
    if (inOrder(part, /(?:^|[^\w.-])security(?=\s)/i, /\s(?:(?:find|add|delete|set|dump|unlock|show)-[a-z]|export\b|-[a-z]*i[a-z]*\b)/i)) return SEALED_READ;
    if (inOrder(part, /\bgit\b/i, /\s(?:-c|--config-env|config)\b/i, /(?:^|[\s=])alias\./i)) return GIT_ALIAS;
  }
  return null;
}

/** The same for the words of each command. There, a quoted `;` and the `&` of `2>&1` do not end a command. */
function brokenInWords(run: RunText): string | null {
  for (const words of commandsIn(run)) {
    const reason = brokenRule(words.join(" ").replace(/[;|&\n]/g, " "));
    if (reason) return reason;
  }
  return null;
}

/** `python3 -c "shutil.rmtree(...)"` and the same in other languages. Desk cannot read which folder that is. */
const INTERPRETER_RE = /\b(?:python|node|deno|bun|tsx|ruby|perl|php|swift|osascript)[\d.]*\b/i;
const DELETES_IN_CODE_RE =
  /\brmtree\b|\brm(?:dir)?Sync\b|\brimraf\b|\.rm(?:dir)?\b|\brm(?:dir)?\s*\(|\[\s*["'`]rm|\brm_r?f\b|\brm_r\b|\bremove_(?:dir|entry|tree)\w*|\bremoveItem\b/i;
const DELETES_IN_CODE = "It deletes folders from inside a script, where Desk cannot see which ones. Use rm with the full path.";

/** An address on this Mac with a group that is not a plain number range. A second net below `plainAddresses`. */
function hasLocalPattern(command: string): boolean {
  return command.split(/[\s"']+/).some((word) => {
    const host = /\blocalhost|\b127\.\d|\b0\.0\.0\.0|\[::1?\]/i.exec(word);
    return host !== null && /\{|\[(?!\d+-\d+\])/.test(word.slice(host.index + host[0].length).split("?")[0]!);
  });
}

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
  /\.(?:pem|p12|pfx|p8|jks|keystore)\b|\/\.key(?![\w.-])/i,
  // `server.key`, but not `.data.key` in a `jq` filter.
  /(?<![\w.*?\]-])[\w*?[\]-][\w.*?[\]-]*\.key(?![\w.-])/i,
  /\bid_(?:rsa|ed25519|ecdsa)\b(?!\.pub)/i,
  /\.desk\/web\/key\b/i,
];
const isSealed = (text: string): boolean => SEALED_PATHS.some((rule) => rule.test(text));
const MAX_FOLDERS = 32;
const MAX_LINKED = 32;
const MAX_DEPTH = 24;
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

/** Letters before a path that is joined to its option: `-fx`, `-sSfx`. */
const MAX_JOINED = 6;

/** The word itself, and paths inside it: `--file=x`, `if=x`, `@x`, `HEAD:x`, `-fx`, `{x,y}`. Null when there are too many. */
function pathsIn(word: string): string[] | null {
  const words = word.includes("{") ? expandGroups(word, true) : [word];
  if (!words) return null;
  return words.flatMap((w) => [
    w,
    ...(/[=@:,]/.test(w) ? w.split(/[=@:,]/).filter(Boolean) : []),
    ...(/^-[a-z]/i.test(w) ? Array.from({ length: MAX_JOINED }, (_, i) => w.slice(i + 2)).filter(Boolean) : []),
  ]);
}

/** `a/b/c`, `b/c` and `c`. Null when the path is too deep to try them all. */
function endsOf(name: string): string[] | null {
  const parts = name.split("/").filter((part) => part !== "" && part !== ".");
  return parts.length > MAX_DEPTH ? null : parts.map((_, i) => parts.slice(i).join("/"));
}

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
  linksOf = createLinkReader(),
  /** What the links point at that this command makes itself. They are not on disk yet. */
  linked = new Set<string>(),
): boolean {
  /** Whether the path, or what it leads to, is sealed. A path that cannot be checked counts as sealed. */
  const sealed = (folder: string, name = "."): boolean => {
    const plain = path.resolve(folder, name);
    if (isSealed(plain)) return true;
    // `link/..` is the folder of the link for `cd`, and the folder above its target for all other commands.
    const asWritten = path.isAbsolute(name) ? name : `${folder}/${name}`;
    try {
      return linksOf(plain).some(isSealed) || (name.includes("..") && linksOf(asWritten).some(isSealed));
    } catch {
      return true;
    }
  };
  if (start.some((folder) => sealed(folder))) return true;
  const text = command.replace(/\$(?:HOME\b|\{HOME\})/g, home);
  const parsed = parseShell(text, home);
  // A brace can group commands or list words, so text with braces is read both ways.
  const commands = parsed.ok
    ? parsed.commands.map((c) => c.words)
    : [true, false].flatMap((bracesGroup) => looseCommands(text, { bracesGroup, comments: true }));
  let folders = [...start];
  for (const words of commands) {
    const paths = words.filter((w) => !w.startsWith("-")).map((w) => w.replace(/^~(?=\/|$)/, home));
    const named = new Set<string>();
    for (const word of words) {
      const inside = pathsIn(word);
      if (!inside) return true;
      for (const w of inside) named.add(w.replace(/^~(?=\/|$)/, home));
    }
    if (folders.some((folder) => [...named].some((p) => sealed(folder, p)))) return true;
    // After `ln -s ~/x c`, `c/y` is `~/x/y`. Any part of a path can be the new link.
    for (const target of linked) {
      if ([...named].some((p) => endsOf(p)?.some((end) => sealed(target, end)) ?? true)) return true;
    }
    if (words.some((w) => programName(w) === "ln")) {
      const beside = folders.map((folder) => path.dirname(path.resolve(folder, paths[paths.length - 1] ?? ".")));
      for (const folder of [...folders, ...beside]) for (const p of named) linked.add(path.resolve(folder, p));
      if (linked.size > MAX_LINKED) return true;
    }
    // `bash -c '...'`
    const scripts = paths.filter((p) => SCRIPT_RE.test(p));
    if (scripts.length > 0 && nested >= MAX_NESTED) return true;
    if (scripts.some((script) => namesSealedPath(script, folders, home, nested + 1, linksOf, linked))) return true;
    const change = paths.findIndex((p) => FOLDER_CHANGES.has(p));
    if (change < 0) continue;
    // In text that Desk only half understands, a word after `cd` can be part of a redirect: `cd 2>/dev/null`
    // goes to the home folder.
    const ways = parsed.ok ? [paths[change + 1] ?? home] : [home, ...paths.slice(change + 1)];
    if (folders.some((folder) => ways.some((to) => sealed(folder, to)))) return true;
    // `cd -P` goes to the real folder behind a link, and a later `cd ..` starts from there.
    let reached: string[];
    try {
      reached = folders.flatMap((folder) =>
        ways.flatMap((to) => [
          path.resolve(folder, to),
          ...linksOf(path.resolve(folder, to)),
          ...linksOf(path.isAbsolute(to) ? to : `${folder}/${to}`),
        ])
      );
    } catch {
      return true;
    }
    if (reached.some((folder) => sealed(folder))) return true;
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
function forcePushes(command: string, home: string, nested = 0): boolean {
  const parsed = parseShell(command, home);
  if (!parsed.ok) {
    const long = /\bpush\b/i.test(command) && /(?:^|[\s"'])--(?:forc?e?\b|mi[a-z]*)/i.test(command);
    if (long || forcePushText(command) || forcePushText(command.replace(/["'\\]/g, ""))) return true;
    if (plainAddresses(command)?.split("\n").some(forcePushText) ?? true) return true;
  }
  const commands = parsed.ok
    ? parsed.commands.map((c) => c.words)
    : [true, false].flatMap((bracesGroup) => looseCommands(command, { bracesGroup, comments: true }));
  return commands.some((all) => {
    // In text that Desk only half understands, a message can hold a `$(...)` that runs.
    const own = parsed.ok ? withoutMessages(all) : all;
    // `--{force,x}` is `--force --x`.
    const words: string[] = [];
    for (const word of own) {
      const expanded = expandGroups(word);
      if (!expanded) return true;
      words.push(...expanded);
    }
    const git = words.findIndex((w) => programName(w) === "git");
    const push = git < 0 ? -1 : words.indexOf("push", git);
    if (push >= 0 && words.slice(push + 1).some((w) => FORCE_WORD_RE.test(w) || GENERATED_RE.test(w))) return true;
    const text = words.join(" ");
    if (forcePushText(text) || forcePushText(text.replace(/["'\\]/g, ""))) return true;
    // A script in quotes can hold quotes of its own.
    const scripts = own.filter((w) => SCRIPT_RE.test(w));
    if (scripts.length > 0 && nested >= MAX_NESTED) return true;
    return scripts.some((script) => forcePushes(script, home, nested + 1));
  });
}

/** Returns why the command is refused, or null when no hard-deny rule matches. */
export function hardDenyReason(input: string, ctx: HardDenyContext): string | null {
  // Read as the shell joins the lines, and once more with every line joined, in case Desk misjudged a quote.
  const commands = new Set([joinLines(input), input.replace(/\\\r?\n/g, "")]);
  for (const command of [...commands]) {
    const read = readCodes(command);
    if (read === null) return "It hides a quote, a backslash or a control character in a code.";
    commands.add(read);
  }
  for (const command of commands) {
    if (command.includes("\0")) return "It contains a hidden control character.";
    const reason = reasonFor(command, ctx);
    if (reason) return reason;
  }
  const home = path.resolve(ctx.homeDir ?? os.homedir());
  for (const command of commands) {
    const run = runText(command, home);
    const reason = unreadReason(run, ctx);
    if (reason) return reason;
    if (run.words && fillVariables(run.text)?.every((text) => text === run.text)) continue;
    // Without its comments, but with its redirects: `cat < ~/$X` reads a file too. `isUnreadable` has made sure
    // that there is such a text.
    const texts = fillVariables(run.words ? command : readShell(run.text, true) ?? run.text);
    if (texts === null) return UNKNOWN_VARIABLE;
    for (const filled of texts) {
      if (hidesProgram(filled) || hidesProgram(readShell(filled) ?? filled)) return "A variable hides which program it runs.";
      if (filled === command) continue;
      const now = reasonFor(filled, ctx) ?? unreadReason(runText(filled, home), ctx);
      if (now) return now;
    }
  }
  return null;
}

/** Why Desk cannot read all of the command, or what it finds once redirects and comments are out of the way. */
function unreadReason(run: RunText, ctx: HardDenyContext): string | null {
  if (buildsText(run)) return BUILT_TEXT;
  if (isUnreadable(run)) return UNREADABLE;
  if (hidesNameInPattern(run)) return "A file pattern hides which program it runs, or what that does. Write the name out.";
  if (changesShell(run)) return "It changes how the shell reads the rest of the command, as alias and setopt do.";
  const broken = brokenInWords(run);
  if (broken || run.words) return broken;
  const plain = readShell(run.text);
  return plain === null || plain === run.text ? null : reasonFor(plain, ctx);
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
  const bare = command.replace(/["'\\]/g, "");
  for (const text of [command, bare]) {
    const reason = brokenRule(text);
    if (reason) return reason;
    if (isSealed(text) || hasGlobbedTokenFolder(text)) return SEALED_READ;
    if (wholeFolderRm.test(text)) return WHOLE_FOLDER;
  }
  if (INTERPRETER_RE.test(bare) && (DELETES_IN_CODE_RE.test(command) || DELETES_IN_CODE_RE.test(bare))) return DELETES_IN_CODE;
  if (hasLocalPattern(command)) return SELF_APPROVAL;
  const addresses = plainAddresses(command);
  if (addresses === null) return "It can stand for too many addresses to check.";
  const reason = brokenRule(addresses);
  if (reason) return reason;
  if (forcePushes(command, home)) return FORCE_PUSH;
  if (namesSealedPath(command, [cwd ?? "/"], home)) return SEALED_READ;
  return treeDeleteReason(command, cwd ? [cwd] : null, { home, roots });
}
