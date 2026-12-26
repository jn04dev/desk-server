import { looseCommands } from "./looseShell.js";

const MAX_TEXT = 65_536;
const MAX_ROUNDS = 8;
const MAX_NESTED_VALUES = 256;

/** `NAME=value` or `NAME+=value` at the start of a word. */
const SETS_RE = /(?<=^|[\s;|&({`"'])([a-z_]\w*)(\+?=)((?:"[^"]*"|'[^']*'|\\[\s\S]|[^\s;|&)"'`\\])*)/gi;
/** `$NAME` and `${NAME}`. */
const USES_RE = /\$(?:\{([a-z_]\w*)\}|([a-z_]\w*))/gi;

/** What the command sets its variables to. Undefined when only the shell knows, as for one that is set twice. */
function valuesIn(command: string): Map<string, string | undefined> | null {
  const values = new Map<string, string | undefined>();
  // A value can be a script that sets variables of its own.
  const texts = [command];
  for (let i = 0; i < texts.length; i++) {
    if (i > MAX_NESTED_VALUES) return null;
    for (const [, name, operator, value] of texts[i]!.matchAll(SETS_RE)) {
      const bare = value!.replace(/["'\\]/g, "");
      if (bare.includes("=")) texts.push(bare);
      const known = bare.replace(USES_RE, (use, a?: string, b?: string) => ((a ?? b) === name ? "" : use));
      // `X+=b` and `X=${X}b` add to a value that may not be in the command. `PATH=$PATH:/x` is common and harmless.
      const adds = operator === "+=" || (known !== bare && !name!.endsWith("PATH"));
      values.set(name!, adds || values.has(name!) ? undefined : known);
    }
  }
  return values;
}

/**
 * The command with the variables that it sets itself filled in, wherever they are set: `R=rm; $R -rf x` becomes
 * `R=rm; rm -rf x`. Other variables stay as they are. Null when Desk cannot tell what a variable stands for.
 */
export function fillVariables(command: string): string | null {
  const values = valuesIn(command);
  if (!values) return null;
  let text = command;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let unclear = false;
    const next = text.replace(USES_RE, (use, a?: string, b?: string) => {
      const name = (a ?? b)!;
      if (!values.has(name)) return use;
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
  let hidesQuote = false;
  const text = command.replace(
    /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/g,
    (_, x?: string, u?: string, U?: string, octal?: string) => {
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

function namesVariable(words: ReadonlyArray<string>): boolean {
  let afterOption = false;
  for (const word of words) {
    if (/^\$[^$]/.test(word)) return !word.startsWith("$HOME/");
    // `sudo -u bob $X`: the word after an option can be its value, so the name may still follow.
    const option = word.startsWith("-");
    if (!option && !afterOption && !BEFORE_NAME_RE.test(word)) return false;
    afterOption = option;
  }
  return false;
}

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
