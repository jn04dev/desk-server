import fs from "node:fs";
import path from "node:path";
import { createLinkReader } from "./followLinks.js";
import { FOLDER_CHANGES, looseCommands } from "./looseShell.js";
import { commandName, GLOB_RE, parseShell, resolveWord, SHELLS, splitArgs, withoutMessages } from "./shellCommands.js";

/**
 * Finds commands that would delete a whole protected folder (the home folder, the vault, `/`, or any
 * folder above them), however the folder is reached. When Desk cannot tell what a recursive delete
 * would hit, that is a reason to refuse it as well.
 */

const WHOLE_FOLDER = "It would delete a whole protected folder.";
const UNKNOWN_FOLDER = "It deletes files, but Desk cannot tell in which folder. Name the full path.";
const UNKNOWN_TARGET = "It deletes files, but Desk cannot tell which ones. Name each path in full.";

const SCRIPT_RUNNERS = new Set([...SHELLS, "eval"]);
/** Words that can stand before the command that matters. */
const STARTERS = new Set([
  "sudo", "doas", "env", "command", "builtin", "exec", "nohup", "nice", "time", "caffeinate", "setsid",
  "do", "then", "else", "if", "elif", "while", "until", "!", "{", "-", "noglob",
]);
/** These run other text in the same shell, so afterwards the shell can be in any folder. */
const RUNS_HERE = new Set(["eval", "source", "."]);
const INPUT_READERS =new Set(["xargs", "parallel"]);
const DELETERS = new Set(["rm", "find", "trash"]);
/** Shell text without quotes, so that `r"m"` reads as `rm`. */
const bareOf = (text: string): string => text.replace(/["'\\]/g, "");
const mentionsDelete = (text: string): boolean => /\b(?:rm|find|trash)(?:[\s<>;|&)]|$)/i.test(bareOf(text));
const MAX_FOLDERS = 16;
const MAX_NESTED = 4;
/** More deletes than this in one command is nothing a person can review. */
const MAX_DELETES = 32;
const MAX_SCRIPTS = 8;

export interface TreeDeleteContext {
  readonly home: string;
  /** Absolute paths that may not be deleted as a whole. The home folder is one of them. */
  readonly roots: ReadonlyArray<string>;
  /** Every real path that a path with globs can lead to. */
  readonly linksOf?: (target: string) => ReadonlyArray<string>;
}

/** Every folder the shell may be in, or null when that is unknown. */
type Folders = ReadonlyArray<string> | null;

const nameOf = (word: string): string => commandName(word) ?? path.basename(word);

/** Lower case, because macOS treats `/users` and `/Users` as one folder. */
function segmentsOf(folder: string): ReadonlyArray<string> {
  const segments = folder.toLowerCase().split("/").filter(Boolean);
  return segments.slice(0, 3).join("/") === "system/volumes/data" ? segments.slice(3) : segments;
}

/** Whether a path part with a glob could name `real`. It compares only the text around the globs. */
function couldName(part: string, real: string): boolean {
  if (!GLOB_RE.test(part)) return part === real;
  const before = part.slice(0, part.search(GLOB_RE));
  const after = /[^*?[\]]*$/.exec(part)![0];
  return real.startsWith(before) && real.endsWith(after);
}

/** The folder itself, any folder above it, and `/`. */
function isProtected(folder: string, roots: ReadonlyArray<string>): boolean {
  const parts = segmentsOf(folder);
  return (
    parts.length === 0 ||
    roots.some((root) => {
      const real = segmentsOf(root);
      return parts.length <= real.length && parts.every((part, i) => couldName(part, real[i]!));
    })
  );
}

/** Where the path really ends up when links are followed, `..` after a link included. */
function realPath(raw: string): string | null {
  try {
    return fs.realpathSync.native(raw);
  } catch {
    return null;
  }
}

/** The folder a delete of `word` empties or removes. Null when `..` climbs out of an unknown folder. */
function hitFolder(target: string): string | null {
  const parts = target.split("/");
  // `x/*/.` is `x/*`.
  while (parts.length > 1 && /^\.?$/.test(parts[parts.length - 1]!)) parts.pop();
  const word = parts.join("/") || "/";
  const firstGlob = parts.findIndex((part) => GLOB_RE.test(part));
  if (firstGlob < 0) return word;
  if (parts.slice(firstGlob + 1).includes("..")) return null;
  // `**` stands for any number of folders, so only what comes before it is certain.
  const anyDepth = parts.findIndex((part) => part.includes("**"));
  if (anyDepth >= 0) return path.dirname([...parts.slice(0, anyDepth), "x"].join("/"));
  // `dist/*` empties `dist`.
  return GLOB_RE.test(path.basename(word)) ? path.dirname(word) : word;
}

function targetReason(word: string, folders: Folders, ctx: TreeDeleteContext): string | null {
  // `{a,b}` stands for several paths, and a variable or a substitution for any.
  if (/[${}`]/.test(word) || /^~[^/]/.test(word)) return UNKNOWN_TARGET;
  const target = word.replace(/^~/, ctx.home);
  const bases = path.isAbsolute(target) ? ["/"] : folders;
  if (!bases) return UNKNOWN_FOLDER;
  const named = hitFolder(target);
  if (named === null) return UNKNOWN_TARGET;
  for (const base of bases) {
    const folder = resolveWord(named, base);
    const real = realPath(`${base}/${named}`);
    if (isProtected(folder, ctx.roots) || (real && isProtected(real, ctx.roots))) return WHOLE_FOLDER;
    // `lin?/*` empties the folder that `link` leads to. So does `lin?/`.
    const followed = [named, ...(/\/\.?$/.test(target) ? [target.replace(/(?:\/\.?)$/, "")] : [])].filter((p) => GLOB_RE.test(p));
    try {
      if (followed.some((p) => ctx.linksOf?.(`${base}/${p}`).some((end) => isProtected(end, ctx.roots)))) return WHOLE_FOLDER;
    } catch {
      return UNKNOWN_TARGET;
    }
  }
  return null;
}

/** Whether these words, read as one command, delete folders with everything in them. */
function deletesTrees(name: string, args: ReadonlyArray<string>): boolean {
  if (name === "rm") return args.some((a) => /^-[a-z]*r/i.test(a) || /^--r[a-z]*$/.test(a));
  if (name === "find") return args.some((a) => a === "-delete" || /(?:^|[\s/;|&])(?:rm|trash)(?:\s|$)/i.test(a));
  return name === "trash" && args.length > 0;
}

/** The folders of `find` stand before its first test, after options such as `-L`. */
function findFolders(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const folders: string[] = [];
  for (const arg of args) {
    if (/^-[HLPEXdfsx]+$/.test(arg) || arg === "--") continue;
    // `-f` takes a folder, also without a space: `find -f/tmp`.
    const joined = /^-[HLPEXdsx]*f(.+)$/s.exec(arg);
    if (joined) {
      // GNU `find` reads `-fstype` as a test, and then searches the folder it is in.
      if (folders.length === 0) folders.push(".");
      folders.push(joined[1]!);
      continue;
    }
    if (/^[-(!]/.test(arg)) break;
    folders.push(arg);
  }
  return folders.length > 0 ? folders : ["."];
}

/** The text that `bash -c '...'` or `eval ...` runs. */
function nestedScript(name: string, args: ReadonlyArray<string>): string | null {
  if (name === "eval") return args.join(" ");
  if (!SHELLS.has(name)) return null;
  const at = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
  // The word after `-o` is the name of a setting: `bash -c -o errexit '...'`.
  return at < 0 ? null : args.find((a, i) => i > at && !/^[-+]/.test(a) && !/^[-+][a-z]*o$/i.test(args[i - 1]!)) ?? null;
}

interface Reading {
  readonly folders: Folders;
  /** The words come from a pipe as well, so not all targets are in the text. */
  readonly fromInput: boolean;
  /** The command makes a link before it deletes. Desk cannot follow a link that is not there yet. */
  readonly afterLink: boolean;
  readonly nested: number;
}

/**
 * Checks one command. A delete counts wherever it stands in the words: after `sudo`, `xargs` or
 * `find -exec`, behind `ssh host`, or inside a quoted script. So no list of such starters has to be complete.
 */
function commandReason(words: ReadonlyArray<string>, how: Reading, ctx: TreeDeleteContext): string | null {
  const names = words.map(nameOf);
  const count = (set: ReadonlySet<string>) => names.filter((name) => set.has(name)).length;
  if (count(DELETERS) > MAX_DELETES || count(SCRIPT_RUNNERS) > MAX_SCRIPTS) return UNKNOWN_TARGET;
  for (let i = 0; i < words.length; i++) {
    const args = words.slice(i + 1);
    const fromInput = how.fromInput || names.slice(0, i).some((name) => INPUT_READERS.has(name));
    const word = words[i]!;
    const quoted = /\s/.test(word) && mentionsDelete(word);
    // `git -c alias.x='!rm ...'` and `git rebase --exec 'rm ...'` run in the top folder of the repository, not
    // in the one the shell is in.
    const setting = quoted ? /^[\w.-]+=!?|^!/.exec(word) : null;
    const script = nestedScript(names[i]!, args) ?? (quoted ? word.slice(setting?.[0].length ?? 0) : null);
    if (script !== null) {
      const folders = setting || names.slice(0, i).includes("git") ? null : how.folders;
      const reason = how.nested >= MAX_NESTED ? UNKNOWN_TARGET : scriptReason(script, { ...how, folders, fromInput, nested: how.nested + 1 }, ctx);
      if (reason) return reason;
      continue;
    }
    // `$X -rf ...` may be `rm`.
    if (words[i]!.startsWith("$") && names.slice(0, i).every((name) => STARTERS.has(name) || name.startsWith("-"))) {
      if (deletesTrees("rm", args)) return UNKNOWN_TARGET;
    }
    const deletes = deletesTrees(names[i]!, args) || (fromInput && names[i] === "trash");
    if (!deletes) continue;
    if (fromInput || how.afterLink) return UNKNOWN_TARGET;
    // `git submodule foreach rm ...` starts in another folder. `git rm` does not.
    const git = names.indexOf("git");
    // `env -C x rm ...` and `sudo -D x rm ...` start in another folder too.
    const moved = words.slice(0, i).some((w) => /^-[a-zA-Z]*[CD]|^--(?:ch|cwd|dir|work)/.test(w));
    const where = moved || (git >= 0 && git < i - 1) ? { ...how, folders: null } : how;
    const reason = names[i] === "find" ? targetsReason(findFolders(args), where.folders, ctx) : deleteReason(words, i, where, ctx);
    if (reason) return reason;
  }
  return null;
}

function targetsReason(targets: ReadonlyArray<string>, folders: Folders, ctx: TreeDeleteContext): string | null {
  for (const target of targets) {
    const reason = targetReason(target, folders, ctx);
    if (reason) return reason;
  }
  return null;
}

/** `rm` or `trash` at `words[at]`, on its own or as what `find -exec` runs. */
function deleteReason(words: ReadonlyArray<string>, at: number, how: Reading, ctx: TreeDeleteContext): string | null {
  const args = words.slice(at + 1);
  const exec = words.slice(0, at).findLast((w) => /^-(?:exec|ok)(?:dir)?$/.test(w));
  if (!exec) {
    const { targets } = splitArgs(args);
    return targets.length === 0 ? UNKNOWN_TARGET : targetsReason(targets, how.folders, ctx);
  }
  const end = args.findIndex((a) => a === ";" || a === "+");
  // `{}` alone is something below the folders of `find`, and those are checked on their own.
  const targets = splitArgs(end < 0 ? args : args.slice(0, end)).targets.filter((t) => t !== "{}");
  // With `-execdir` the command starts in the folder of each file.
  return targetsReason(targets, exec.endsWith("dir") ? null : how.folders, ctx);
}

/** The folders a `cd` can lead to. Null when it is no plain `cd`. */
function afterMove(name: string, args: ReadonlyArray<string>, folders: Folders, home: string): Folders {
  if (name !== "cd" && name !== "chdir") return null;
  if (args.length === 0) return [home];
  const to = args[0]!;
  if (args.length !== 1 || to.startsWith("-") || GLOB_RE.test(to)) return null;
  if (path.isAbsolute(to)) return [path.resolve(to)];
  return folders?.map((folder) => resolveWord(to, folder)) ?? null;
}

/** Whether the shell can be in another folder after this command, as after `builtin -- cd x` or `source x`. */
function mayMove(words: ReadonlyArray<string>): boolean {
  // A `.` further on is only a folder, as in `git add .`.
  const command = words.find((word) => !STARTERS.has(nameOf(word)) && !word.startsWith("-") && !/^\w+=/.test(word));
  return (command !== undefined && RUNS_HERE.has(command)) || words.some((word) => FOLDER_CHANGES.has(word));
}

/** For commands with variables, loops and the like: every delete in the text must have plain targets. */
function unreadableReason(command: string, how: Reading, ctx: TreeDeleteContext): string | null {
  // As the shell reads it, and once more without any quotes, in case Desk misjudged where one ends.
  const bare = command.replace(/["'\\]/g, "");
  const commands = [true, false].flatMap((bracesGroup) => [
    ...looseCommands(command, { bracesGroup, comments: true }),
    ...looseCommands(bare, { bracesGroup, comments: false }),
  ]);
  const moves = commands.some(mayMove);
  for (const words of commands) {
    const reason = commandReason(words, moves ? { ...how, folders: null } : how, ctx);
    if (reason) return reason;
  }
  return null;
}

function scriptReason(command: string, how: Reading, ctx: TreeDeleteContext): string | null {
  const parsed = parseShell(command, ctx.home);
  if (!parsed.ok) return unreadableReason(command, how, ctx);
  // `echo '...' | sh` runs text that another command writes.
  const readsScript = parsed.commands.some(({ words }) => SHELLS.has(nameOf(words[0]!)) && words.slice(1).every((w) => w.startsWith("-")));
  if (readsScript && mentionsDelete(command)) return UNKNOWN_TARGET;
  // After `cd x && ...` the shell is in `x`. With any other join the `cd` may have failed or been skipped.
  const certain = parsed.joins.every((join) => join === "&&");
  let here = how.folders;
  for (const { words } of parsed.commands) {
    const reason = commandReason(withoutMessages(words), { ...how, folders: here }, ctx);
    if (reason) return reason;
    const move = words.findIndex((word) => !STARTERS.has(nameOf(word)));
    const name = move < 0 ? "" : words[move]!;
    if (FOLDER_CHANGES.has(name)) {
      const next = afterMove(name, words.slice(move + 1), here, ctx.home);
      if (certain) here = next;
      else here = next && here ? [...new Set([...here, ...next])] : null;
      if (here && here.length > MAX_FOLDERS) here = null;
    } else if (mayMove(withoutMessages(words))) {
      here = null;
    }
  }
  return null;
}

/** Returns why a command that deletes whole folders is refused, or null. */
export function treeDeleteReason(command: string, folders: Folders, ctx: TreeDeleteContext): string | null {
  const bare = bareOf(command);
  const link = bare.search(/\bln\b/i);
  // In a loop, a function or a script inside the command the text does not show what runs first.
  const parsed = parseShell(command, ctx.home);
  const holdsScript = (word: string): boolean => /\s/.test(word) && /\b(?:rm|find|trash|ln)\b/i.test(bareOf(word));
  const inOrder = parsed.ok && !/\b(?:[a-z]*sh|eval)\b/i.test(bare) && !parsed.commands.some((c) => c.words.some(holdsScript));
  const afterLink = link >= 0 && (!inOrder || /\b(?:rm|find|trash)\b/i.test(bare.slice(link)));
  return scriptReason(command, { folders, fromInput: false, afterLink, nested: 0 }, { linksOf: createLinkReader(), ...ctx });
}
