import { HIDES_PROGRAM, runsUnreadCode } from "./interpreters.js";
import { looseCommands } from "./looseShell.js";
import { commandName, parseShell, programName, RUNS_TEXT_RE, SHELLS, withoutMessages } from "./shellCommands.js";
import { endsInTheOpen, readShell } from "./readShell.js";
import { programPlaces } from "./shellVariables.js";

/**
 * Finds commands whose words are made while they run: by `$(...)`, by `xargs`, or by text that is piped into a
 * shell. Desk cannot read those words, and they can be others by the time a person approves. Code for another
 * program, as in `python3 -c`, counts too.
 */

const MAX_COMMANDS = 5000;

const SUBSTITUTION_RE = /\$\(|`|[<>]\(|(?:^|\s)=\(/;
const AWK_RE = /^[gmn]?awk$/;
/** A redirect and its target. What is left are the program and its arguments. */
const REDIRECT_RE = /(?:\d|&)?(?:>{1,2}|<{1,3}>?)(?:&\d|\s*[^\s;|&]+)?/g;

/**
 * `-m "$(cat <<'EOF' ... EOF)"` for `git` and `gh`: the usual way to write a long message. It is never run.
 * Only at the start of a command: `eval git commit -m "$(...)"` does run it.
 */
const LONG_MESSAGE_RE =
  /(?<=(?:^|[;|&(\n])[ \t]*)((?:git[ \t]+(?:-C[ \t]+[^\s;|&`$"'()]+[ \t]+)?(?:commit|merge|tag|notes)|gh[ \t]+(?:pr|issue|release))(?=[ \t])(?:"[^"`$\\]*"|'[^']*'|[^\n;|&`$"'])*?[ \t](?:-a?m|--message|-b|--body|--notes)(?:[ \t]+|=))"\$\(cat <<(-?)[ \t]*(['"]?)(\w+)\3\n([\s\S]*?)\n(\t*)\4\n[ \t\n]*\)"/g;

function withoutLongMessages(command: string): string {
  let before = "";
  let last = 0;
  const text = command.replace(LONG_MESSAGE_RE, (all, start: string, dash: string, quote: string, end: string, body: string, tabs: string, at: number) => {
    before += command.slice(last, at);
    last = at + all.length;
    // In `x "a; git commit -m "$(...)""` it stands in quotes, and its words go to `x`. After a `#`, the lines
    // of the message are commands.
    const hidden = !endsInTheOpen(before) || !endsInTheOpen(before + start);
    const endsEarlier = body.split("\n").some((line) => line.trim() === end);
    // The end marker stands alone on its line. Only `<<-` allows tabs before it.
    const kept = hidden || endsEarlier || (tabs !== "" && dash === "") || (quote === "" && /[$`]/.test(body));
    before += kept ? all : `${start}text`;
    return kept ? all : `${start}text`;
  });
  return RUNS_TEXT_RE.test(text.replace(/["'\\]/g, "")) ? command : text;
}

export interface RunText {
  readonly text: string;
  /** The words of each command, when Desk can read them all. */
  readonly words: ReadonlyArray<ReadonlyArray<string>> | null;
}

/** The part of a command that runs, without the messages of commits and pull requests. */
export function runText(command: string, home: string): RunText {
  const parsed = parseShell(command, home);
  if (!parsed.ok) return { text: withoutLongMessages(command), words: null };
  const words = parsed.commands.map((c) => withoutMessages(c.words));
  // `$1` in quotes belongs to `awk`. The shell does not touch it.
  const text = words.filter((w) => !AWK_RE.test(commandName(w[0] ?? "") ?? "")).map((w) => w.join(" "));
  return { text: text.join("\n"), words };
}

const withoutQuotes = (text: string): string => text.replace(/["'\\]/g, "");

/** The commands in the text. When it holds a script of its own, also as they read without any quotes. */
export function commandsIn({ text, words }: RunText): ReadonlyArray<ReadonlyArray<string>> {
  const split = (from: string) => [true, false].flatMap((bracesGroup) => looseCommands(from, { bracesGroup, comments: true }));
  // Without its quotes, `">"` looks like a redirect that hides the next word, so such text is read both ways.
  const splitBoth = (from: string) => [...split(from), ...split(from.replace(REDIRECT_RE, " "))];
  const read = (from: string) => {
    const plain = readShell(from);
    return plain === null ? splitBoth(from) : split(plain);
  };
  const commands = [...(words ?? read(text))];
  // `find . -exec rm {} +` and `git bisect run make`: the rest is a command of its own.
  for (const command of [...commands]) {
    for (const [i, word] of command.entries()) {
      const starts = /^-(?:exec|ok)(?:dir)?$/.test(word) || (word === "run" && command[i - 1] === "bisect");
      if (starts) commands.push(command.slice(i + 1));
      if (commands.length > MAX_COMMANDS) return [["xargs"]];
    }
  }
  const bare = withoutQuotes(text);
  if (!RUNS_TEXT_RE.test(bare)) return commands;
  commands.push(...splitBoth(bare));
  // `bash -c '...'`: the script is one word here. This also visits the commands that it adds.
  for (const command of commands) {
    const shell = command.findIndex((w) => SHELLS.has(programName(w)));
    const script = shell < 0 ? -1 : command.findIndex((w, i) => i > shell && /^-[a-z]*c[a-z]*$/.test(w));
    for (const [i, word] of command.entries()) {
      // `git rebase --exec='...'`
      const own = word.replace(/^(?:--(?:ex\w*|ca\w*|comm\w*)=|-[a-z]*x(?=[^a-z]))/, "");
      // `bash -c sh`: a script can be a single word.
      if (/\s/.test(word) || own !== word || (script >= 0 && i > script && command.length > 1)) commands.push(...read(own));
    }
    // Too much to check counts as something that cannot be read.
    if (commands.length > MAX_COMMANDS) return [["xargs"]];
  }
  return commands;
}

/** A word that can be a script. `{rm,-rf,x}` and `=rm` are scripts without a space in them. */
const HAS_SYNTAX_RE = /[\s;|&<>()]|\{.*(?:,|\.\.)|^=/;

/** Whether the text, or a script inside it, uses shell syntax that Desk does not know. */
export function isUnreadable(run: RunText): boolean {
  if (!run.words && readShell(run.text) === null) return true;
  if (!RUNS_TEXT_RE.test(withoutQuotes(run.text))) return false;
  return commandsIn(run).some(
    (words) => RUNS_TEXT_RE.test(words.join(" ")) && words.some((w) => HAS_SYNTAX_RE.test(w) && readShell(w) === null)
  );
}

/** Whether a file pattern stands for the name of a program or of what it does: `/bin/r[m]`, `git p*`. */
export function hidesNameInPattern(run: RunText): boolean {
  // One bracket alone is no pattern: `[ -f x ]`.
  const pattern = (word: string) => /[*?]|\[.+\]/.test(word);
  return commandsIn(run).some((words) => {
    const places = programPlaces(words);
    if (places.some((at) => pattern(words[at]!))) return true;
    // `script -q /dev/null /bin/r[m]`. A word with spaces is a script, and is read on its own.
    const starter = places.find((at) => HIDES_PROGRAM.has(programName(words[at]!)));
    if (starter !== undefined && words.slice(starter + 1).some((w) => pattern(w) && !/\s/.test(w))) return true;
    return words.some((word, i) => {
      const name = programName(word);
      const args = words.slice(i + 1);
      if (name === "supabase" || name === "security") return args.some(pattern);
      if (name !== "git") return false;
      // Up to the first word that can only be what git does. The value of an option comes before it.
      const sub = args.findIndex((w, j) => !w.startsWith("-") && !(args[j - 1] ?? "").startsWith("-"));
      return args.slice(0, sub < 0 ? args.length : sub + 1).some(pattern) || (args.includes("push") && args.some(pattern));
    });
  });
}

/** After these, a word can stand for another one: `alias -g F=--force`, `hash ls=/bin/rm`. */
const CHANGES_SHELL = new Set([
  "alias", "hash", "setopt", "unsetopt", "shopt", "emulate", "enable", "disable", "autoload", "zmodload", "functions",
]);
/** The same through a variable of the shell itself: `commands[ls]=/bin/rm`, `IFS=x`. */
const SHELL_TABLE_RE = /\b(?:commands|functions|[gs]?aliases|options|builtins|nameddirs)(?:\[|\+?=)|\b(?:IFS|CDPATH|cdpath)\b/;
/** Settings that make a program run more than its own words say. */
const PROGRAM_SETTING_RE =
  /\b(?:(?:BASH|DYLD|LD)_\w+|PERL5?(?:OPT|LIB|DB)|RUBY(?:OPT|LIB)|PYTHON(?!UNBUFFERED|DONTWRITEBYTECODE|PATH)\w+|NODE_(?!ENV\b)\w+|GIT_(?!TERMINAL_PROMPT\b|AUTHOR_|COMMITTER_)\w+|ZDOTDIR|EDITOR|VISUAL|PAGER)\+?=/;
/** The one setting for Node that people use every day, at the start of a command. */
const NODE_MEMORY_RE = /^[ \t]*NODE_OPTIONS=(["']?)--max[-_]old[-_]space[-_]size=\d+\1(?=[ \t])/;

export function changesShell(run: RunText): boolean {
  const bare = run.text.replace(/["'\\]/g, "");
  if (SHELL_TABLE_RE.test(bare) || PROGRAM_SETTING_RE.test(withoutQuotes(run.text.replace(NODE_MEMORY_RE, "")))) return true;
  return commandsIn(run).some((words) => programPlaces(words).some((at) => CHANGES_SHELL.has(words[at]!)));
}

/** An `awk` program that starts other programs, or one that is in a file. */
const AWK_RUNS_RE = /\bsystem\b|\bgetline\b|@\w+\s*\(|^-[fiEl]|^--(?:file|include|load|exec)/;
const AWK_PIPE_RE = /.(?<!\|)\|(?!\|)/s;

function awkRuns(args: ReadonlyArray<string>): boolean {
  if (args.some((arg) => AWK_RUNS_RE.test(arg))) return true;
  // The values of `-F'|'` and `-v x='|'` are no program. The first word that is neither is.
  let at = 0;
  while (at < args.length && /^-[Fv]/.test(args[at]!)) at += args[at]!.length === 2 ? 2 : 1;
  return args.slice(at).some((arg) => AWK_PIPE_RE.test(arg));
}

export function buildsText(run: RunText): boolean {
  const { text, words } = run;
  const runsText = RUNS_TEXT_RE.test(text.replace(/["'\\]/g, ""));
  // `\$(` and an escaped backtick are only text, unless another shell reads them once more.
  if (SUBSTITUTION_RE.test(words || runsText ? text : text.replace(/\\[\s\S]/g, "__"))) return true;
  return commandsIn(run).some((command) => {
    const awk = command.findIndex((word) => AWK_RE.test(programName(word)));
    return runsUnreadCode(command) || (awk >= 0 && awkRuns(command.slice(awk + 1)));
  });
}
