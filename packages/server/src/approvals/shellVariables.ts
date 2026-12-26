import { looseCommands } from "./looseShell.js";

const MAX_VALUE = 2048;
const MAX_TEXT = 65_536;

/** `NAME=value` at the start of a word, or `$NAME` and `${NAME}`. */
const VARIABLE_RE =
  /(?<=^|[\s;|&({`"'])([a-z_]\w*)\+?=((?:"[^"]*"|'[^']*'|\\[\s\S]|[^\s;|&)"'`\\])*)|\$(?:\{([a-z_]\w*)\}|([a-z_]\w*))/gi;
const REFERENCE_RE = /\$(?:\{([a-z_]\w*)\}|([a-z_]\w*))/gi;

/**
 * The command with the variables that it sets itself filled in: `R=rm; $R -rf x` becomes `R=rm; rm -rf x`.
 * Other variables stay as they are, and so does one that is set twice: after `R=rm; (R=ls)` only the shell
 * knows which value counts. Null when the text grows too long to check.
 */
export function fillVariables(command: string): string | null {
  const values = new Map<string, string | undefined>();
  let size = command.length;
  let tooLong = false;
  const look = (all: string, name: string): string => {
    const known = values.get(name);
    size += known?.length ?? 0;
    tooLong ||= size > MAX_TEXT;
    return tooLong ? "" : known ?? all;
  };
  const filled = command.replace(
    VARIABLE_RE,
    (all, name?: string, value?: string, braced?: string, plain?: string) => {
      if (name === undefined) return look(all, (braced ?? plain)!);
      const inside = value!.replace(REFERENCE_RE, (ref, b?: string, p?: string) => look(ref, (b ?? p)!));
      const bare = inside.replace(/["'\\]/g, "");
      tooLong ||= bare.length > MAX_VALUE;
      values.set(name, values.has(name) ? undefined : tooLong ? "" : bare);
      return `${name}=${inside}`;
    }
  );
  // A function can use a variable that is set after it: `f() { cat $X; }; X=a; f`.
  const all = filled.replace(REFERENCE_RE, (ref, b?: string, p?: string) => look(ref, (b ?? p)!));
  return tooLong ? null : all;
}

/** In zsh and bash, `$'\x2df'` is `-f`. Reads such codes everywhere, wherever the quotes begin or end. */
export function readCodes(command: string): string {
  if (!command.includes("$'")) return command;
  return command
    .replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/g, (_, x?: string, u?: string, U?: string, octal?: string) => {
      const code = octal === undefined ? parseInt((x ?? u ?? U)!, 16) : parseInt(octal, 8) & 0xff;
      const char = code > 0x10ffff ? "" : String.fromCodePoint(code);
      // A quote made this way is an ordinary character. It must not end the word here.
      return /["'\\]/.test(char) ? "_" : char;
    })
    .replaceAll("$'", "'");
}

/** Words that can stand before the name of a program. */
const BEFORE_NAME_RE =
  /^(?:[a-z_]\w*=.*|[{!]|do|then|else|elif|if|while|until|sudo|exec|command|builtin|env|time|nohup|eval)$/is;

/**
 * True when a variable stands where the name of a program belongs, so nobody can say what runs. A variable
 * right after `$(...)` counts too, although it is mostly an argument: after `f()` the same place is a name.
 */
export function hidesProgram(command: string): boolean {
  const text = command.replace(/\$\{(\w+)\}/g, "$$$1");
  return [true, false].some((bracesGroup) =>
    looseCommands(text, { bracesGroup, comments: true }).some((words) => {
      const name = words.find((word) => !BEFORE_NAME_RE.test(word));
      return name !== undefined && /^\$[^$]/.test(name) && !name.startsWith("$HOME/");
    })
  );
}
