import { looseCommands } from "./looseShell.js";
import { commandName, parseShell, RUNS_TEXT_RE, SHELLS, withoutMessages } from "./shellCommands.js";
import { endsInTheOpen, readShell } from "./readShell.js";
import { programPlaces } from "./shellVariables.js";

/**
 * Finds commands whose words are made while they run: by `$(...)`, by `xargs`, or by text that is piped into a
 * shell. Desk cannot read those words, and they can be others by the time a person approves.
 */

const MAX_COMMANDS = 5000;

const SUBSTITUTION_RE = /\$\(|`|[<>]\(|(?:^|\s)=\(/;
const AWK_RE = /^[gmn]?awk$/;
/** The option that brings the script along, so nothing is read from the pipe. */
const SHELL_SCRIPT_RE = /^-[a-z]*c[a-z]*$|^--(?:version|help)$/;
const NODE_SCRIPT_RE = /^-[a-z]*[ep]$|^-[vh]$|^--(?:eval|print|version|help|test)\b/;
/**
 * The same letter means other things: `python3 -v` still reads the pipe, `node -v` does not. Letters that take
 * a value are left out: in `ruby -rdate`, the last `e` belongs to a name.
 */
const OWN_SCRIPT: Readonly<Record<string, RegExp>> = {
  python: /^-[bBdEhiIOPqsSuvx]*[cmV]$|^-h$|^--(?:version|help)$/,
  node: NODE_SCRIPT_RE,
  deno: NODE_SCRIPT_RE,
  bun: NODE_SCRIPT_RE,
  ruby: /^-[alnpswvd]*e$|^--(?:version|help)$/,
  perl: /^-[acnpswltT0-9]*[eE]$|^-v$/,
  php: /^-[rvi]$|^--(?:run|version|help)$/,
  osascript: /^-e$/,
};
/** The next word is the value of this option, not a script. */
const SHELL_VALUE_RE = /^[-+][a-zA-Z]*[oO]$|^--(?:rcfile|init-file)$/;
const TAKES_VALUE_RE = /^-[rWXICE]$|^--(?:require|import|loader|experimental-loader|conditions|env-file)$/;
/** A redirect and its target. What is left are the program and its arguments. */
const REDIRECT_RE = /(?:\d|&)?(?:>{1,2}|<{1,3}>?)(?:&\d|\s*[^\s;|&]+)?/g;

/** The next commands come from the pipe, also after a script of its own: `python3 -i -c x`. */
const ASKS_FOR_MORE: Readonly<Record<string, RegExp>> = {
  python: /^-[bBdEhIOPqsSuvx]*i/,
  node: /^-i$|^--interactive$/,
  php: /^-a$|^--interactive$/,
};

/**
 * `-m "$(cat <<'EOF' ... EOF)"` for `git` and `gh`: the usual way to write a long message. It is never run.
 * Only at the start of a command: `eval git commit -m "$(...)"` does run it.
 */
const LONG_MESSAGE_RE =
  /(?<=(?:^|[;|&(\n])[ \t]*)((?:git\s+(?:-C\s+[^\s;|&`$"'()]+\s+)?(?:commit|merge|tag|notes)|gh\s+(?:pr|issue|release))(?=\s)(?:"[^"`$\\]*"|'[^']*'|[^\n;|&`$"'])*?\s(?:-a?m|--message|-b|--body|--notes)(?:\s+|=))"\$\(cat <<-?\s*(['"]?)(\w+)\2\n([\s\S]*?)\n\s*\3\s*\)"/g;

function withoutLongMessages(command: string): string {
  let before = "";
  let last = 0;
  const text = command.replace(LONG_MESSAGE_RE, (all, start: string, quote: string, end: string, body: string, at: number) => {
    before += command.slice(last, at);
    last = at + all.length;
    // In `x "a; git commit -m "$(...)""` it stands in quotes, and its words go to `x`. After a `#`, the lines
    // of the message are commands.
    const hidden = !endsInTheOpen(before);
    const endsEarlier = body.split("\n").some((line) => line.trim() === end);
    const kept = hidden || endsEarlier || (quote === "" && /[$`]/.test(body));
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
  const bare = withoutQuotes(text);
  if (!RUNS_TEXT_RE.test(bare)) return commands;
  commands.push(...splitBoth(bare));
  // `bash -c '...'`: the script is one word here. This also visits the commands that it adds.
  for (const command of commands) {
    for (const word of command) if (/\s/.test(word)) commands.push(...read(word));
    // Too much to check counts as something that cannot be read.
    if (commands.length > MAX_COMMANDS) return [["xargs"]];
  }
  return commands;
}

/** Whether the text, or a script inside it, uses shell syntax that Desk does not know. */
export function isUnreadable(run: RunText): boolean {
  if (!run.words && readShell(run.text) === null) return true;
  if (!RUNS_TEXT_RE.test(withoutQuotes(run.text))) return false;
  return commandsIn(run).some(
    (words) => RUNS_TEXT_RE.test(words.join(" ")) && words.some((w) => /[\s;|&<>()]/.test(w) && readShell(w) === null)
  );
}

/** After these, a word can stand for another one: `alias -g F=--force`, `hash ls=/bin/rm`. */
const CHANGES_SHELL = new Set([
  "alias", "hash", "setopt", "unsetopt", "shopt", "emulate", "enable", "disable", "autoload", "zmodload", "functions",
]);
/** The same through a variable of the shell itself: `commands[ls]=/bin/rm`, `IFS=x`. */
const SHELL_TABLE_RE = /\b(?:commands|functions|[gs]?aliases|options|builtins|nameddirs)(?:\[|\+?=)|\bIFS\+?=/;
/** Settings that make a program run more than its own words say. */
const PROGRAM_SETTING_RE = /\b(?:PYTHONINSPECT|PYTHONSTARTUP|BASH_ENV|ZDOTDIR|PERL5OPT|RUBYOPT|GIT_CONFIG\w*)\+?=/;

export function changesShell(run: RunText): boolean {
  const bare = run.text.replace(/["'\\]/g, "");
  if (SHELL_TABLE_RE.test(bare) || PROGRAM_SETTING_RE.test(bare)) return true;
  return commandsIn(run).some((words) => programPlaces(words).some((at) => CHANGES_SHELL.has(words[at]!)));
}

/** An `awk` program that starts other programs, or one that is in a file. */
const AWK_RUNS_RE = /\bsystem\b|\bgetline\b|@\w+\s*\(|^-[fiEl]|^--(?:file|include|load|exec)/;
const AWK_PIPE_RE = /.(?<!\|)\|(?!\|)/s;

function awkRuns(args: ReadonlyArray<string>): boolean {
  const end = args.indexOf("--");
  return args.some((arg, i) => {
    // `-F'|'` and `-v x='|'`. After `--`, a program can begin with `-` too.
    const option = (/^-[Fv]/.test(arg) || /^-[Fv]$/.test(args[i - 1] ?? "")) && (end < 0 || i < end);
    return AWK_RUNS_RE.test(arg) || (!option && AWK_PIPE_RE.test(arg));
  });
}

/** `... | sh`, `... | python3 -`, `bash -s x`, `... | xargs git` */
function readsInput(words: ReadonlyArray<string>): boolean {
  if (words.some((w) => /^\/dev\/(?:stdin|fd\/)/.test(w))) return true;
  return programPlaces(words).some((at) => {
    const name = commandName(words[at]!) ?? words[at]!.split("/").pop()!;
    if (["xargs", "parallel", "at", "batch"].includes(name)) return true;
    // `curl -K -` and `crontab -` read what to do from the pipe or from a file.
    if (name === "curl") return words.some((w) => /^-[a-zA-Z]*K|^--config/.test(w));
    if (name === "crontab") return !words.includes("-l");
    const shell = SHELLS.has(name);
    const language = name.replace(/[\d.]+$/, "");
    const ownScript = shell ? SHELL_SCRIPT_RE : Object.hasOwn(OWN_SCRIPT, language) ? OWN_SCRIPT[language]! : null;
    if (!ownScript) return false;
    // Only what stands before the first script or value counts: in `sh -s x -c`, `-c` is for the script.
    for (let i = at + 1; i < words.length; i++) {
      const word = words[i]!;
      const asksForMore = (w: string) => Object.hasOwn(ASKS_FOR_MORE, language) && ASKS_FOR_MORE[language]!.test(w);
      if (asksForMore(word)) return true;
      // `node -e 1 -i`. What follows the script of `python3 -c` is not for Python.
      if (ownScript.test(word)) return language !== "python" && words.slice(i + 1).some(asksForMore);
      if (word === "-" || (shell && /^-[a-z]*s[a-z]*$/.test(word))) return true;
      if ((shell ? SHELL_VALUE_RE : TAKES_VALUE_RE).test(word)) i++;
      // `deno run -`
      else if (!/^[-+]/.test(word)) return !shell && words.includes("-", i);
    }
    return true;
  });
}

export function buildsText(run: RunText): boolean {
  const { text, words } = run;
  const runsText = RUNS_TEXT_RE.test(text.replace(/["'\\]/g, ""));
  // `\$(` and an escaped backtick are only text, unless another shell reads them once more.
  if (SUBSTITUTION_RE.test(words || runsText ? text : text.replace(/\\[\s\S]/g, "__"))) return true;
  return commandsIn(run).some((command) => {
    const awk = command.findIndex((word) => AWK_RE.test(commandName(word) ?? ""));
    return readsInput(command) || (awk >= 0 && awkRuns(command.slice(awk + 1)));
  });
}
