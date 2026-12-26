import fs from "node:fs";
import path from "node:path";
import { commandName, GLOB_RE, parseShell, resolveWord } from "./shellCommands.js";

/**
 * Finds commands that would delete a whole protected folder (the home folder, the vault, `/`, or any
 * folder above them), however the folder is reached. When Desk cannot tell what a recursive delete
 * would hit, that is a reason to refuse it as well.
 */

const WHOLE_FOLDER = "It would delete a whole protected folder.";
const UNKNOWN_FOLDER = "It deletes files, but Desk cannot tell in which folder. Name the full path.";
const UNKNOWN_TARGET = "It deletes files, but Desk cannot tell which ones. Name each path in full.";

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const FOLDER_CHANGES = new Set(["cd", "chdir", "pushd", "popd"]);
/** Commands that only start the command named in their arguments. */
const WRAPPERS = new Set([
  "sudo", "doas", "env", "command", "builtin", "exec", "nohup", "nice", "timeout", "gtimeout", "xargs",
  "caffeinate", "stdbuf", "arch", "setsid", "-",
]);
const DELETERS = new Set(["rm", "find", "trash"]);
const MAX_FOLDERS = 16;
const MAX_NESTED = 4;

export interface TreeDeleteContext {
  readonly home: string;
  /** Absolute paths that may not be deleted as a whole. The home folder is one of them. */
  readonly roots: ReadonlyArray<string>;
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
function hitFolder(word: string): string | null {
  const parts = word.split("/");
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
  const bases = path.isAbsolute(word) ? ["/"] : folders;
  if (!bases) return UNKNOWN_FOLDER;
  const named = hitFolder(word);
  if (named === null) return UNKNOWN_TARGET;
  for (const base of bases) {
    const folder = resolveWord(named, base);
    const real = realPath(`${base}/${named}`);
    if (isProtected(folder, ctx.roots) || (real && isProtected(real, ctx.roots))) return WHOLE_FOLDER;
  }
  return null;
}

function deletesTrees(name: string, args: ReadonlyArray<string>): boolean {
  if (name === "rm") return args.some((a) => /^-[a-z]*r/i.test(a) || /^--r[a-z]*$/.test(a));
  if (name === "find") return args.some((a) => a === "-delete" || /(?:^|[\s/;|&])(?:rm|trash)(?:\s|$)/.test(a));
  return name === "trash";
}

function deleteTargets(name: string, args: ReadonlyArray<string>): ReadonlyArray<string> {
  if (name !== "find") return args.filter((a) => !a.startsWith("-"));
  // The folders of `find` stand before its first test, after options such as `-L`.
  const folders: string[] = [];
  for (const arg of args) {
    if (/^-[HLPEXdfsx]+$/.test(arg) || arg === "--") continue;
    if (/^[-(!]/.test(arg)) break;
    folders.push(arg);
  }
  return folders.length > 0 ? folders : ["."];
}

/** Looks through `sudo`, `env` and similar for the command that matters here. */
function unwrap(words: ReadonlyArray<string>): {
  readonly name: string;
  readonly args: ReadonlyArray<string>;
  /** `xargs` adds targets that are not in the text. */
  readonly fromInput: boolean;
} {
  let start = 0;
  if (WRAPPERS.has(nameOf(words[0]!))) {
    const matters = (word: string) => {
      const name = nameOf(word);
      return DELETERS.has(name) || SHELLS.has(name) || FOLDER_CHANGES.has(name) || name === "eval";
    };
    start = Math.max(0, words.findIndex((word, i) => i > 0 && matters(word)));
  }
  return {
    name: nameOf(words[start]!),
    args: words.slice(start + 1),
    fromInput: words.slice(0, start).some((word) => nameOf(word) === "xargs"),
  };
}

/** The text that `bash -c '...'` or `eval ...` runs. */
function nestedScript(name: string, args: ReadonlyArray<string>): string | null {
  if (name === "eval") return args.join(" ");
  if (!SHELLS.has(name)) return null;
  const at = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
  return at < 0 ? null : args.slice(at + 1).find((a) => !a.startsWith("-")) ?? null;
}

function afterMove(name: string, args: ReadonlyArray<string>, folders: Folders, home: string): Folders {
  if (name !== "cd" && name !== "chdir") return null;
  if (args.length === 0) return [home];
  const to = args[0]!;
  if (args.length !== 1 || to.startsWith("-") || GLOB_RE.test(to)) return null;
  if (path.isAbsolute(to)) return [path.resolve(to)];
  return folders?.map((folder) => resolveWord(to, folder)) ?? null;
}

/** Stands for text that only the shell can work out, such as the output of `$(...)`. */
const UNKNOWN_WORD = "$";

/**
 * Splits text that `parseShell` cannot read into commands and words. Quoted and escaped characters stay
 * inside their word. A brace groups commands (`{ls; pwd}`) or lists words (`{a,b}`), so the caller reads
 * the text both ways. Brackets and backticks inside a command leave `UNKNOWN_WORD` on both sides.
 */
function looseCommands(text: string, how: { bracesGroup: boolean; comments: boolean }): ReadonlyArray<ReadonlyArray<string>> {
  const commands: string[][] = [[]];
  let word: string | null = null;
  let inBackticks = false;
  const endWord = () => {
    if (word !== null) commands[commands.length - 1]!.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    commands.push([]);
  };
  const open = () => {
    if (word !== null || commands[commands.length - 1]!.length > 0) word = (word ?? "") + UNKNOWN_WORD;
    endCommand();
  };
  const close = () => {
    endCommand();
    word = UNKNOWN_WORD;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (how.bracesGroup && ch === "{" && text[i + 1] === "}") {
      // The placeholder of `find -exec`.
      word = `${word ?? ""}{}`;
      i++;
    } else if (how.bracesGroup && (ch === "{" || ch === "}")) {
      endCommand();
    } else if (ch === "\\") {
      word = (word ?? "") + (text[++i] ?? "");
    } else if (ch === "'" || ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== ch) end += ch === '"' && text[end] === "\\" ? 2 : 1;
      // Without a closing quote this is an ordinary character.
      if (end >= text.length) continue;
      const inside = text.slice(i + 1, end);
      word = (word ?? "") + (ch === '"' ? inside.replace(/\\(["\\$`])/g, "$1") : inside);
      i = end;
    } else if (ch === "(") {
      open();
    } else if (ch === ")") {
      close();
    } else if (ch === "`") {
      if (inBackticks) close();
      else open();
      inBackticks = !inBackticks;
    } else if (/[;|&\n]/.test(ch)) {
      endCommand();
    } else if (/[\s<>]/.test(ch)) {
      endWord();
    } else if (how.comments && ch === "#" && word === null) {
      const end = text.indexOf("\n", i);
      i = (end < 0 ? text.length : end) - 1;
    } else {
      word = (word ?? "") + ch;
    }
  }
  endWord();
  return commands;
}

/** For commands with variables, loops and the like: every delete in the text must have plain targets. */
function unreadableReason(command: string, folders: Folders, ctx: TreeDeleteContext, nested: number): string | null {
  // As the shell reads it, and once more without any quotes, so a command inside a quoted text is seen too.
  const strict = [true, false].flatMap((bracesGroup) => looseCommands(command, { bracesGroup, comments: true }));
  const bare = command.replace(/["'\\]/g, "");
  const all = [...strict, ...[true, false].flatMap((bracesGroup) => looseCommands(bare, { bracesGroup, comments: false }))];
  const here = all.some((words) => words.some((word) => FOLDER_CHANGES.has(word))) ? null : folders;
  for (const words of all) {
    const reason = looseReason(words, here, ctx);
    if (reason) return reason;
  }
  for (const word of new Set(strict.flat())) {
    if (!/\s/.test(word) || !/(?:rm|find|trash)\s/.test(word)) continue;
    const reason = nested >= MAX_NESTED ? UNKNOWN_TARGET : treeDeleteReason(word, here, ctx, nested + 1);
    if (reason) return reason;
  }
  return null;
}

function looseReason(words: ReadonlyArray<string>, folders: Folders, ctx: TreeDeleteContext): string | null {
  const at = words.findIndex((word, i) => {
    const name = nameOf(word);
    return name === "rm" || name === "find" || (name === "trash" && i === 0);
  });
  if (at < 0) {
    // `$X -rf ...` may be `rm`.
    return words[0]?.startsWith("$") && deletesTrees("rm", words.slice(1)) ? UNKNOWN_TARGET : null;
  }
  const name = nameOf(words[at]!);
  const args = words.slice(at + 1);
  if (!deletesTrees(name, args)) return null;
  const targets = deleteTargets(name, args);
  if (targets.length === 0 || words.slice(0, at).includes("xargs")) return UNKNOWN_TARGET;
  for (const target of targets) {
    // `{a,b}` stands for several paths, and a variable or a substitution for any.
    if (/[${}`]/.test(target) || /^~[^/]/.test(target)) return UNKNOWN_TARGET;
    const reason = targetReason(target.replace(/^~/, ctx.home), folders, ctx);
    if (reason) return reason;
  }
  return null;
}

/** Returns why a command that deletes whole folders is refused, or null. */
export function treeDeleteReason(command: string, folders: Folders, ctx: TreeDeleteContext, nested = 0): string | null {
  const parsed = parseShell(command, ctx.home);
  if (!parsed.ok) return unreadableReason(command, folders, ctx, nested);
  // After `cd x && ...` the shell is in `x`. With any other join the `cd` may have failed or been skipped.
  const certain = parsed.joins.every((join) => join === "&&");
  let here = folders;
  for (const { words } of parsed.commands) {
    const { name, args, fromInput } = unwrap(words);
    if (FOLDER_CHANGES.has(name)) {
      const next = afterMove(name, args, here, ctx.home);
      if (certain) here = next;
      else here = next && here ? [...new Set([...here, ...next])] : null;
      if (here && here.length > MAX_FOLDERS) here = null;
      continue;
    }
    const script = nestedScript(name, args);
    if (script !== null) {
      const reason = nested >= MAX_NESTED ? UNKNOWN_TARGET : treeDeleteReason(script, here, ctx, nested + 1);
      if (reason) return reason;
      if (name === "eval" && /\b(?:cd|chdir|pushd|popd)\b/.test(script)) here = null;
      continue;
    }
    if (!deletesTrees(name, args)) continue;
    const targets = deleteTargets(name, args);
    if (fromInput || targets.length === 0) return UNKNOWN_TARGET;
    for (const target of targets) {
      const reason = targetReason(target, here, ctx);
      if (reason) return reason;
    }
  }
  return null;
}
