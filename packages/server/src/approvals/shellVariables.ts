import { looseCommands } from "./looseShell.js";

const MAX_TEXT = 65_536;
const MAX_ROUNDS = 8;
const MAX_NESTED_VALUES = 256;

/** `NAME=value` or `NAME+=value` at the start of a word. */
const SETS_RE = /(?<=^|[\s;|&({`"'])([a-z_]\w*)(\+?=)((?:"[^"]*"|'[^']*'|\\[\s\S]|[^\s;|&)"'`\\])*)/gi;
/** `$NAME` and `${NAME}`. */
const USES_RE = /\$(?:\{([a-z_]\w*)\}|([a-z_]\w*))/gi;

/** `${NAME:-x}`, `${!NAME}` and, in zsh, `$NAME[1,3]`, `$NAME:h` and `$=NAME`: more than only the value. */
const COMPLEX_USE_RE = /\$\{(?![a-z_]\w*\})|\$(?:[a-z_]\w*|\{\w+\})(?:\[|:[a-z&])|\$[=~^+#]+\{?[a-z_]/i;
/** `$1` and `$@`. They are empty, or hold what a function or a nested shell was given. */
const ARGUMENT_RE = /\$\{?[\d@*]/;
/** Commands that give a variable a value which is not in the text. */
const BINDS_RE = /\b(?:read|mapfile|readarray|getopts|vared|zparseopts|unset|let)\b|\bprintf\s+-v\b|\b\w+\[[^\]]*\]\+?=/;
const LOOP_RE = /\b(?:for|foreach|select)\s+([a-z_]\w*)(?:\s+in\s+([^;\n]*))?/gi;

/** Set in the queue as well, and never empty: an empty one would join the text around it, as in `p${X}ush`. */
const ALWAYS_SET = new Set(["HOME", "PWD", "SHELL", "TERM"]);
const PASSED_ON = new Set(["USER", "LOGNAME", "PATH", "TMPDIR"]);
const isKnown = (name: string): boolean => ALWAYS_SET.has(name) || (PASSED_ON.has(name) && Boolean(process.env[name]));

/** What a loop variable stands for: `{a,b}` in `for x in a b`. Undefined when the list is not plain words. */
function loopValue(list: string | undefined): string | undefined {
  const words = list?.trim().split(/\s+/) ?? [];
  if (words.length === 0 || words.some((w) => !/^[^$`("'\\{},]+$/.test(w))) return undefined;
  return words.length === 1 ? words[0] : `{${words.join(",")}}`;
}

/** What the command sets its variables to. Undefined when only the shell knows, as for one that is set twice. */
function valuesIn(command: string): Map<string, string | undefined> | null {
  const values = new Map<string, string | undefined>();
  const set = (name: string, value: string | undefined) => values.set(name, values.has(name) ? undefined : value);
  // A value can be a script that sets variables of its own.
  const texts = [command];
  for (let i = 0; i < texts.length; i++) {
    if (i > MAX_NESTED_VALUES) return null;
    const text = texts[i]!;
    for (const [, name, list] of text.matchAll(LOOP_RE)) set(name!, loopValue(list));
    for (const match of text.matchAll(SETS_RE)) {
      const [all, name, operator, value] = match as unknown as [string, string, string, string];
      const bare = value.replace(/["'\\]/g, "");
      if (bare.includes("=")) texts.push(bare);
      const usesItself = [...bare.matchAll(USES_RE)].some(([, a, b]) => (a ?? b) === name);
      // `PATH=$PATH:/x` is common, and what it adds cannot turn into anything else.
      if (usesItself && name === "PATH" && !values.has(name)) continue;
      // Not plain text: `X+=b`, `X=$(cat x)`, `X=(a b)`.
      const generated = operator === "+=" || /[(`]/.test(value) || text[match.index + all.length] === "`";
      set(name, usesItself || generated ? undefined : bare);
    }
  }
  return values;
}

/**
 * The command with its variables filled in, wherever they are set: `R=rm; $R -rf x` becomes `R=rm; rm -rf x`.
 * Null when it uses a variable whose value is not in the text. A queued command gets no variables from its
 * Space, so such a command would not do what it says in any case.
 */
export function fillVariables(command: string): string | null {
  const uses = command.search(USES_RE) >= 0;
  if (COMPLEX_USE_RE.test(command) || ARGUMENT_RE.test(command)) return null;
  if (uses && (BINDS_RE.test(command) || BINDS_RE.test(command.replace(/["'\\]/g, "")))) return null;
  const values = valuesIn(command);
  if (!values) return null;
  let text = command;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let unclear = false;
    const next = text.replace(USES_RE, (use, a?: string, b?: string) => {
      const name = (a ?? b)!;
      if (!values.has(name) && isKnown(name)) return use;
      unclear ||= values.get(name) === undefined;
      return values.get(name) ?? "";
    });
    if (unclear || next.length > MAX_TEXT) return null;
    if (next === text) return text;
    text = next;
  }
  return null;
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
  /^(?:[a-z_]\w*\+?=.*|[{!-]|do|then|else|elif|if|while|until|sudo|doas|exec|command|builtin|env|time|nice|nohup|eval|xargs|caffeinate|noglob|nocorrect)$/is;

/** Where the name of a program can stand: `sudo`, `bob` and `rm` in `sudo -u bob rm x`. */
export function programPlaces(words: ReadonlyArray<string>): ReadonlyArray<number> {
  const places: number[] = [];
  let afterOption = false;
  for (const [i, word] of words.entries()) {
    const option = word.startsWith("-");
    if (!option) places.push(i);
    // The word after an option can be its value, so the name may still follow.
    if (!option && !afterOption && !BEFORE_NAME_RE.test(word)) break;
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
