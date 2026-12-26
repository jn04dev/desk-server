import { looseCommands } from "./looseShell.js";

const MAX_VALUE = 2048;
const MAX_TEXT = 65_536;

/** `NAME=value` at the start of a word, or `$NAME` and `${NAME}`. */
const VARIABLE_RE =
  /(?<=^|[\s;|&({`"'])([a-z_]\w*)=((?:"[^"]*"|'[^']*'|\\[\s\S]|[^\s;|&)"'`\\])*)|\$(?:\{([a-z_]\w*)\}|([a-z_]\w*))/gi;
const REFERENCE_RE = /\$(?:\{([a-z_]\w*)\}|([a-z_]\w*))/gi;

/** Common ways to write "the branch I am on". They cannot produce an option. */
const THIS_BRANCH_RE = /\$\(\s*git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|symbolic-ref\s+--short\s+HEAD)\s*\)/g;
export const nameThisBranch = (command: string): string => command.replace(THIS_BRANCH_RE, "HEAD");

/**
 * The command with the variables that it sets itself filled in: `F=--force; git push $F` becomes
 * `F=--force; git push --force`. Other variables stay as they are. Null when the text grows too long to check.
 */
export function fillVariables(command: string): string | null {
  const values = new Map<string, string>();
  let size = command.length;
  let tooLong = false;
  const look = (all: string, name: string): string => {
    const known = values.get(name);
    size += known?.length ?? 0;
    tooLong ||= size > MAX_TEXT;
    return tooLong ? "" : known ?? all;
  };
  const filled = nameThisBranch(command).replace(
    VARIABLE_RE,
    (all, name?: string, value?: string, braced?: string, plain?: string) => {
      if (name === undefined) return look(all, (braced ?? plain)!);
      const inside = value!.replace(REFERENCE_RE, (ref, b?: string, p?: string) => look(ref, (b ?? p)!));
      const bare = inside.replace(/["'\\]/g, "");
      tooLong ||= bare.length > MAX_VALUE;
      values.set(name, tooLong ? "" : bare);
      return `${name}=${inside}`;
    }
  );
  return tooLong ? null : filled;
}

/** Words that can stand before the name of a program. */
const BEFORE_NAME_RE =
  /^(?:[a-z_]\w*=.*|[{!]|do|then|else|elif|if|while|until|sudo|exec|command|builtin|env|time|nohup|eval)$/is;

/** True when a variable stands where the name of a program belongs, so nobody can say what runs. */
export function hidesProgram(command: string): boolean {
  return looseCommands(command, { bracesGroup: false, comments: true }).some((words, i, all) => {
    // What follows `$(...)` is mostly the rest of the same command: `echo $(date) $USER`.
    if (all[i - 1]?.[0] === "$") return false;
    const name = words.find((word) => !BEFORE_NAME_RE.test(word));
    return name !== undefined && /^\$\{?[a-z_]/i.test(name) && !/^\$(?:HOME|\{HOME\})\//.test(name);
  });
}
