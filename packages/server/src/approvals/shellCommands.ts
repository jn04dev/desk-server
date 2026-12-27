import os from "node:os";
import path from "node:path";

/**
 * A deliberately small shell reader for the Deferred Approvals policy. It understands plain commands
 * joined by `&&`, `||`, `;`, `|` or a new line, with quotes and simple globs. Anything else (variables,
 * substitutions, heredocs, loops, redirects into files, background jobs) is reported as unreadable, and
 * the policy then treats the command as something only a person may approve, one at a time.
 */

export interface SimpleCommand {
  readonly words: ReadonlyArray<string>;
}

export type ShellJoin = "&&" | "||" | ";" | "|";

export type ParsedShell =
  /** `joins[i]` stands between `commands[i]` and `commands[i + 1]`. */
  | { readonly ok: true; readonly commands: ReadonlyArray<SimpleCommand>; readonly joins: ReadonlyArray<ShellJoin> }
  | { readonly ok: false; readonly why: string };

const HARMLESS_REDIRECT_RE = /^>\s*(?:&[12]|\/dev\/null)(?=[\s;|&]|$)/;
const HARMLESS_BOTH_REDIRECT_RE = /^&>\s*\/dev\/null(?=[\s;|&]|$)/;
const RESERVED_WORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "foreach", "while", "until", "do", "done", "case", "esac",
  "select", "repeat", "function", "time", "coproc", "nocorrect", "noglob", "!", "[[", "end",
]);
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

export const GLOB_RE = /[*?[\]]/;

export function parseShell(command: string, homeDir = os.homedir()): ParsedShell {
  const commands: SimpleCommand[] = [];
  const joins: ShellJoin[] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quoted = false;
  const no = (why: string): ParsedShell => ({ ok: false, why });

  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
    quoted = false;
  };
  /** Ends the command before a join. False when there was none, as in `&& ls`. */
  const endCommand = (join: ShellJoin): boolean => {
    endWord();
    if (words.length === 0) return false;
    commands.push({ words });
    joins.push(join);
    words = [];
    return true;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1] ?? "";
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return no("unbalanced quotes");
      word += command.slice(i + 1, end);
      inWord = quoted = true;
      i = end;
    } else if (ch === '"') {
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        const c = command[j]!;
        if (c === "$" || c === "`" || c === "!") return no("a variable or substitution");
        if (c === "\\") {
          const escaped = command[j + 1] ?? "";
          if (!['"', "\\", "$", "`"].includes(escaped)) return no("an unusual escape");
          word += escaped;
          j++;
        } else word += c;
      }
      if (j >= command.length) return no("unbalanced quotes");
      inWord = quoted = true;
      i = j;
    } else if (ch === "\\") {
      if (!next || next === "\n") return no("a line continuation");
      word += next;
      inWord = quoted = true;
      i++;
    } else if (ch === " " || ch === "\t") {
      endWord();
    } else if (ch === "\n") {
      endCommand(";");
    } else if (ch === ";") {
      if (next === ";") return no("a case block");
      if (!endCommand(";")) return no("a join without a command");
    } else if (ch === "&") {
      const redirect = HARMLESS_BOTH_REDIRECT_RE.exec(command.slice(i));
      if (redirect) {
        if (inWord && !quoted && /^\d+$/.test(word)) return no("an unusual redirect");
        endWord();
        i += redirect[0].length - 1;
      } else if (next === "&") {
        if (!endCommand("&&")) return no("a join without a command");
        i++;
      } else return no("a background job");
    } else if (ch === "|") {
      if (next === "&") return no("an unusual pipe");
      if (!endCommand(next === "|" ? "||" : "|")) return no("a join without a command");
      if (next === "|") i++;
    } else if (ch === ">") {
      const redirect = HARMLESS_REDIRECT_RE.exec(command.slice(i));
      if (!redirect) return no("a redirect into a file");
      // In `cd 3>/dev/null` the 3 belongs to the redirect, and `cd` goes to the home folder. Shells do not
      // agree on longer numbers.
      if (inWord && !quoted && /^\d+$/.test(word)) {
        if (word.length > 1) return no("an unusual redirect");
        word = "";
        inWord = false;
      }
      endWord();
      i += redirect[0].length - 1;
    } else if (ch === "{" && next === "}") {
      // `find -exec ... {}`: the shell passes this pair on as it is.
      word += "{}";
      inWord = true;
      i++;
    } else if ("<$`(){}".includes(ch)) {
      return no("a variable, substitution, group or input redirect");
    } else if (ch === "#" && !inWord) {
      return no("a comment");
    } else if (ch === "=" && !inWord) {
      return no("a command path expansion");
    } else if (ch === "~" && !inWord) {
      if (next && !/[/\s;|&]/.test(next)) return no("another user's home folder");
      word = homeDir;
      inWord = true;
    } else if (ch < " " || ch === "\x7f") {
      return no("a control character");
    } else {
      word += ch;
      inWord = true;
    }
  }
  endCommand(";");
  if (commands.length === 0) return no("no command");
  for (const { words: w } of commands) {
    if (RESERVED_WORDS.has(w[0]!)) return no("a shell block");
    if (ASSIGNMENT_RE.test(w[0]!)) return no("an environment change");
  }
  return { ok: true, commands, joins: joins.slice(0, -1) };
}

/**
 * Removes line continuations the way the shell does: a backslash right before a line feed, unless that
 * backslash is itself escaped, stands in single quotes or in a comment. (`\\` + CR + LF is none.)
 */
export function joinLines(command: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\\" && quote !== "'") {
      if (command[i + 1] !== "\n") out += ch + (command[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === "#" && !quote && (i === 0 || /[\s;|&()]/.test(command[i - 1]!))) {
      const end = command.indexOf("\n", i);
      const stop = end < 0 ? command.length : end;
      out += command.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (quote ? ch === quote : ch === "'" || ch === '"') quote = quote ? "" : ch;
    out += ch;
  }
  return out;
}

/** The absolute path a word names when used in `cwd`, without following links. */
export function resolveWord(word: string, cwd: string): string {
  return path.resolve(cwd, word);
}

/**
 * Splits the arguments of a file command. After `--`, or on macOS after the first target, a word that
 * begins with `-` is a target too. Where GNU and macOS tools would disagree, it is `unclear`.
 */
export function splitArgs(args: ReadonlyArray<string>): {
  readonly options: ReadonlyArray<string>;
  readonly targets: ReadonlyArray<string>;
  readonly unclear: boolean;
} {
  const first = args.findIndex((a) => a === "--" || !a.startsWith("-"));
  if (first < 0) return { options: args, targets: [], unclear: false };
  const rest = args.slice(args[first] === "--" ? first + 1 : first);
  const late = args[first] === "--" ? [] : rest.filter((a) => a.startsWith("-"));
  return { options: [...args.slice(0, first), ...late], targets: rest, unclear: late.length > 0 };
}

export const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "csh", "tcsh", "fish"]);
/** Programs that run the text they are given. */
export const RUNS_TEXT_RE = new RegExp(String.raw`(?<!\.)\b(?:eval|ssh|xargs|su|flock|watch|tmux|screen|(?:npx|pnpx|bunx|npm|pnpm|yarn|script)\b[^\n]*\s(?:-[a-z]*c[a-z]*|--ca\w*|--comm\w*|--sh\w*)|submodule\b[^\n]*\sforeach|rebase\b[^\n]*\s(?:--ex\w*|-[a-z]*x\S*)|${[...SHELLS].join("|")})\b`, "i");

const MESSAGE_OPTIONS: Readonly<Record<string, RegExp>> = {
  git: /^(?:-a?m|--message)$/,
  gh: /^(?:-b|--body|-t|--title)$/,
};
const GIT_WITH_MESSAGE = new Set(["commit", "merge", "tag", "notes", "stash"]);

/** The words without commit messages and pull request texts. Those are never run, whatever they talk about. */
export function withoutMessages(words: ReadonlyArray<string>): ReadonlyArray<string> {
  const name = commandName(words[0] ?? "");
  const option = name && Object.hasOwn(MESSAGE_OPTIONS, name) ? MESSAGE_OPTIONS[name]! : null;
  if (!option || (name === "git" && !GIT_WITH_MESSAGE.has(words[1] ?? ""))) return words;
  return words.filter((word, i) => i < 2 || word.startsWith("-") || !option.test(words[i - 1]!));
}

/** After a link or a glob, `..` leads somewhere else than the text says. */
export const stepsUp = (word: string): boolean => word.split("/").includes("..");

/** True when `target` is strictly below `root`. */
export function isInside(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * A command name, when it is a bare word or lives in a standard bin folder. Null for anything else. In lower
 * case, because on a Mac `GIT` and `/BIN/SH` run the same programs.
 */
export function commandName(word: string): string | null {
  if (!word.includes("/")) return word.toLowerCase();
  if (stepsUp(word)) return null;
  // `/bin//rm` and `/usr/bin/./rm` are the same file.
  const m = /^(?:\/usr)?(?:\/local)?\/s?bin\/([^/]+)$|^\/opt\/homebrew\/bin\/([^/]+)$/.exec(path.posix.normalize(word).toLowerCase());
  return m ? m[1] ?? m[2] ?? null : null;
}

/** The same for a program in any folder. For checks that refuse: `/opt/x/bash` is most likely a shell too. */
export const programName = (word: string): string => commandName(word) ?? path.posix.basename(word).toLowerCase();
