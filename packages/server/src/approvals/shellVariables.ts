import { looseCommands } from "./looseShell.js";
import { RUNS_TEXT_RE } from "./shellCommands.js";

const MAX_TEXT = 65_536;

/** `$NAME` and `${NAME}`. */
const USES_RE = /\$(?:\{([a-z_]\w*)\}|([a-z_]\w*))/gi;
/** `${NAME:-x}`, `${!NAME}` and, in zsh, `$NAME[1,3]`, `$NAME:h` and `$=NAME`: more than only the value. */
const COMPLEX_USE_RE = /\$\{(?![a-z_]\w*\})|\$(?:[a-z_]\w*|\{\w+\})(?:\[|:[a-z&])|\$[=~^+#]+\{?[a-z_]/i;
/** `$1`, `$@`, `$!` and the like. They are empty, or hold what a function or a nested shell was given. */
const ARGUMENT_RE = /\$\{?[\d@*!#$-]|\$\{\?|[\w.]\$\?|\$\?[\w.]/;
/** Commands that give a variable another value, or take it away, without a `NAME=` that says so. */
const BINDS_RE =
  /\b(?:read|mapfile|readarray|sysread|getopts|getln|vared|zparseopts|zstat|strftime|zformat|unset|let|local|declare|typeset|integer|float|private|env|exec)\b|\bprintf?\b[^;|&\n]*\s-\w*v|\bset\s+[-+]A\b|\(\(|\b(?:for|foreach|select)\s+\w+\s+(?!in\b)\w/;

/** `NAME=value` as a command of its own, at the place where the last one ended. */
const FIRST_SET_RE =
  /\s*(?:export\s+)?([A-Za-z_]\w*)=((?:"[^"`\\]*"|'[^'$]*'|\$\{\w+\}|[^\s;|&<>(){}"'`\\])*)[ \t]*(?:;(?!;)|&&|\n)/y;
const FIRST_LOOP_RE = /\s*for\s+([A-Za-z_]\w*)\s+in[ \t]+([^;\n]*)[;\n]\s*do\s/y;
/** Every place that sets a variable, wherever it stands. */
const ANY_SET_RE = /(?<![\w-])([a-z_]\w*)(?:\[[^\]]*\])?\+?=|\b(?:for|foreach|select)\s+([a-z_]\w*)/gi;
/** Text in which the shell leaves `$NAME` (single quotes) or `\$NAME` as it is, for whoever reads it next. */
const QUOTED_RE = /"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]/g;
const LONGER_PATH_RE = /\bPATH=\S*\$(?:PATH\b|\{PATH\})/g;

/** More rounds than this are too many to check one by one. */
const MAX_LOOP = 50;

/** What `commandRunner.ts` gives every command. An empty one would join the text around it, as in `p${X}ush`. */
const FIXED = new Map(
  Object.entries({ TERM: "dumb", USER: process.env.USER, LOGNAME: process.env.LOGNAME }).filter(([, value]) => value)
);
/** The checks that read paths know `$HOME` themselves. */
const isKnown = (name: string): boolean => name === "HOME" || (name === "PATH" && Boolean(process.env.PATH)) || FIXED.has(name);

/**
 * The command with its variables filled in: `R=rm; $R -rf x` becomes `R=rm; rm -rf x`. A loop gives one text
 * for each word of its list. Only what the command sets first of all counts, as plain text and only once, or
 * as the list of a loop. Anywhere else it may not run, or not in time: `true X=a`, `false && X=a`, `(X=a)`.
 * The command must come without its comments: `for X in # a` is a loop over nothing.
 * Null when it uses any other variable. A queued command gets none of its Space's variables, so it would not
 * do what it says in any case.
 */
export function fillVariables(command: string): ReadonlyArray<string> | null {
  if (COMPLEX_USE_RE.test(command) || ARGUMENT_RE.test(command)) return null;
  if (command.search(USES_RE) < 0) return [command];
  const bare = command.replace(/["'\\]/g, "");
  if (BINDS_RE.test(command) || BINDS_RE.test(bare)) return null;

  const timesSet = new Map<string, number>();
  for (const [, a, b] of bare.replace(LONGER_PATH_RE, "").matchAll(ANY_SET_RE)) {
    timesSet.set((a ?? b)!, (timesSet.get((a ?? b)!) ?? 0) + 1);
  }
  // Another shell does not get these values: `X=a; bash -c 'echo $X'` prints nothing.
  const leavesSome = [...command.matchAll(QUOTED_RE)].some(([all]) => (all.startsWith("'") ? all.includes("$") : all.includes("\\$")));
  const reaches = !leavesSome && !RUNS_TEXT_RE.test(bare);
  const values = new Map<string, string>();
  const fill = (text: string): string | null => {
    let unclear = false;
    const filled = text.replace(USES_RE, (use, a?: string, b?: string) => {
      const name = (a ?? b)!;
      const value = reaches && timesSet.get(name) === 1 ? values.get(name) : undefined;
      unclear ||= value === undefined && (timesSet.has(name) || !isKnown(name));
      return value ?? FIXED.get(name) ?? use;
    });
    return unclear || filled.length > MAX_TEXT ? null : filled;
  };

  let at = 0;
  const next = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = at;
    const match = re.exec(command);
    if (match) at = re.lastIndex;
    return match;
  };
  for (let set = next(FIRST_SET_RE); set; set = next(FIRST_SET_RE)) {
    const value = fill(set[2]!.replace(/["']/g, ""));
    if (value !== null) values.set(set[1]!, value);
  }
  const loop = next(FIRST_LOOP_RE);
  const list = loop?.[2]!.trim().split(/\s+/) ?? [];
  if (list.length > MAX_LOOP) return null;
  if (!loop || !list.every((word) => /^[^$`("'\\{}*?[\]#<>&|]+$/.test(word))) {
    const filled = fill(command);
    return filled === null ? null : [filled];
  }
  const texts = list.map((word) => {
    values.set(loop[1]!, word);
    return fill(command);
  });
  return texts.some((text) => text === null) ? null : (texts as string[]);
}

/**
 * In zsh and bash, `$'\x2df'` is `-f`. Reads such codes everywhere, wherever the quotes begin or end. Null when
 * a code stands for a quote or a backslash, which could begin or end a word in a script inside the command.
 */
export function readCodes(command: string): string | null {
  if (!command.includes("$'")) return command;
  // `\cJ` is a new line and `\cI` a tab. Nobody writes them that way without a reason to hide something.
  let hidesQuote = /\\(?:c|C-|M-)/.test(command);
  const text = command.replace(
    /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|[fnrtv])/g,
    (all, x?: string, u?: string, U?: string, octal?: string) => {
      // `\n`, `\t` and the like: what counts is that the word can be split there.
      if (!(x ?? u ?? U ?? octal)) return all === "\\n" ? "\n" : " ";
      const code = octal === undefined ? parseInt((x ?? u ?? U)!, 16) : parseInt(octal, 8) & 0xff;
      const char = code > 0x10ffff ? "" : String.fromCodePoint(code);
      hidesQuote ||= /["'\\]/.test(char);
      return char;
    }
  );
  return hidesQuote ? null : text.replaceAll("$'", "'");
}

/** Words that can stand before the name of a program. */
const BEFORE_NAME_RE =
  /^(?:[a-z_]\w*\+?=.*|[{!-]|do|then|else|elif|if|while|until|sudo|doas|exec|command|builtin|env|time|nice|nohup|eval|xargs|caffeinate|noglob|nocorrect|repeat|g?timeout|setsid|stdbuf|arch|chroot|npx|pnpx|bunx?|x|uvx?|poetry|pipx|npm|pnpm|yarn|docker|podman|kubectl|run|dlx|\d+(?:\.\d+)?[smhd]?)$/is;

/** Where the name of a program can stand: `sudo`, `bob` and `rm` in `sudo -u bob rm x`. */
export function programPlaces(words: ReadonlyArray<string>): ReadonlyArray<number> {
  const places: number[] = [];
  let afterOption = false;
  for (const [i, word] of words.entries()) {
    const option = word.startsWith("-");
    if (!option) places.push(i);
    // The word after an option can be its value, so the name may still follow.
    if (!option && !afterOption && !BEFORE_NAME_RE.test(word.slice(word.lastIndexOf("/") + 1)) && !BEFORE_NAME_RE.test(word)) break;
    afterOption = option;
  }
  return places;
}

const namesVariable = (words: ReadonlyArray<string>): boolean =>
  programPlaces(words).some((at) => /^\$[^$]/.test(words[at]!) && !words[at]!.startsWith("$HOME/"));

/**
 * True when a variable stands where the name of a program belongs, so nobody can say what runs. A variable
 * right after `$(...)` counts too, although it is mostly an argument: after `f()` the same place is a name.
 */
export function hidesProgram(command: string): boolean {
  const text = command.replace(/\$\{(\w+)\}/g, "$$$1");
  return [true, false].some((bracesGroup) =>
    looseCommands(text, { bracesGroup, comments: true }).some(namesVariable)
  );
}
