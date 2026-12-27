/**
 * Reads what `parseShell` leaves out: loops, groups, variables, comments and redirects. It knows a fixed list of
 * shell syntax and gives up on everything else, so a spelling that nobody thought of is refused, not guessed.
 */

const VARIABLE_RE = /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})/y;
/** The result of the last command, as a word of its own. Joined to other text it could complete a number. */
const LAST_RESULT_RE = /\$\?(?=[\s;|&)]|$)/y;
const REDIRECT_RE = /&>{1,2}[|!]?|>{1,2}&?[|!]?|<<<|<[>&]?/y;
/** zsh: `<1-9>` in a file name stands for numbers. */
const NUMBER_GLOB_RE = /<\d*-\d*>/y;
const NO_ARGUMENTS_RE = /\([ \t]*\)/y;
const FUNCTION_NAME_RE = /^[\w-]+$/;
/** After these words, a new command begins. */
const BEFORE_COMMAND = new Set(["then", "do", "else", "elif", "if", "while", "until", "{", "!"]);
/** Characters that look like a space or like nothing. The shell takes them as a part of the word. */
const ODD_CHAR_RE = /[\x00-\x08\x0b-\x1f\x7f\u0085\u00a0\u1680\u2000-\u200f\u2028-\u202f\u205f\u3000\ufeff]/;

/** The text without its comments and redirects. Null when it holds anything that is not in the list. */
export function readShell(text: string, keepRedirects = false): string | null {
  /** The words so far of the command that is being read. */
  let words: string[] = [];
  let plain = "";
  let word: string | null = null;
  let quoted = false;
  /** Where the word begins in `plain`. */
  let wordAt = 0;
  /** The next word is the file of a redirect. */
  let target = false;

  const at = (re: RegExp, i: number): string | null => {
    re.lastIndex = i;
    return re.exec(text)?.[0] ?? null;
  };
  const add = (value: string, source: string) => {
    if (word === null) wordAt = plain.length;
    word = (word ?? "") + value;
    plain += source;
  };
  const endWord = () => {
    if (word === null) return;
    if (!target) words.push(word);
    else if (!keepRedirects) plain = plain.slice(0, wordAt);
    target = quoted = false;
    word = null;
  };
  /** False when a redirect has no file. */
  const endCommand = (): boolean => {
    endWord();
    if (target) return false;
    words = [];
    return true;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1] ?? "";
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      add(text.slice(i + 1, end), text.slice(i, end + 1));
      quoted = true;
      i = end;
    } else if (ch === '"') {
      let value = "";
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === "`") return null;
        if (text[j] === "$") {
          const variable = at(VARIABLE_RE, j);
          if (!variable) return null;
          value += variable;
          j += variable.length - 1;
        } else if (text[j] === "\\" && '"\\$`'.includes(text[j + 1] ?? "x")) value += text[++j]!;
        else value += text[j]!;
      }
      if (j >= text.length) return null;
      add(value, text.slice(i, j + 1));
      quoted = true;
      i = j;
    } else if (ch === "\\") {
      if (!next || next === "\n" || ODD_CHAR_RE.test(next)) return null;
      add(next, ch + next);
      quoted = true;
      i++;
    } else if (ch === "$") {
      if (next === "'") {
        const end = text.indexOf("'", i + 2);
        // A quote inside the code: `$'a\'b'`.
        if (end < 0 || text[end - 1] === "\\") return null;
        add(text.slice(i + 2, end), text.slice(i, end + 1));
        quoted = true;
        i = end;
        continue;
      }
      const found = at(VARIABLE_RE, i) ?? (word === null ? at(LAST_RESULT_RE, i) : null);
      if (!found) return null;
      add(found, found);
      i += found.length - 1;
    } else if (ch === "<" || ch === ">" || (ch === "&" && next === ">")) {
      const sign = at(REDIRECT_RE, i)!;
      const after = text[i + sign.length] ?? "";
      if (target || after === "(" || (sign === "<" && after === "<") || at(NUMBER_GLOB_RE, i)) return null;
      // In `cd 3>x` the 3 belongs to the redirect. Shells do not agree on longer numbers.
      if (word !== null && !quoted && /^\d+$/.test(word) && ch !== "&") {
        if ((word as string).length > 1) return null;
        if (!keepRedirects) plain = plain.slice(0, wordAt);
        word = null;
      }
      endWord();
      plain += keepRedirects ? sign : " ";
      target = true;
      i += sign.length - 1;
    } else if (ch === "(") {
      const before = word === null ? words : [...words, word];
      const empty = at(NO_ARGUMENTS_RE, i);
      const names = empty !== null && before.length === 1 && FUNCTION_NAME_RE.test(before[0]!);
      // Anywhere else a bracket is a pattern of zsh: `*(.)`, `(a|b)`.
      if (!names && (word !== null || !words.every((w) => BEFORE_COMMAND.has(w)))) return null;
      if (!endCommand()) return null;
      plain += names ? empty : ch;
      if (names) i += empty.length - 1;
    } else if (/[;|&\n)]/.test(ch)) {
      if (!endCommand()) return null;
      plain += ch;
    } else if (ch === " " || ch === "\t") {
      endWord();
      plain += ch;
    } else if (ch === "#" && word === null) {
      const end = text.indexOf("\n", i);
      i = (end < 0 ? text.length : end) - 1;
    } else if (ch === "{" || ch === "}") {
      // The placeholder of `find -exec`, or the two ends of a group. Never a list: `{a,b}`, `{1..3}`.
      if (ch === "{" && next === "}") {
        add("{}", "{}");
        i++;
      } else {
        const opens = ch === "{" && words.every((w) => BEFORE_COMMAND.has(w)) && /\s/.test(next);
        const closes = ch === "}" && words.length === 0 && (!next || /[\s;|&)<>]/.test(next));
        if (word !== null || !(opens || closes)) return null;
        add(ch, ch);
      }
    } else if (ch === "`" || ODD_CHAR_RE.test(ch)) {
      return null;
    } else if (word === null && ch === "=" && !/[=~\s]/.test(next)) {
      // zsh: `=ls` is `/bin/ls`.
      return null;
    } else if (word === null && ch === "~" && next && !/[/\s;|&)]/.test(next)) {
      // `~bob`, and `~+` for this folder.
      return null;
    } else {
      add(ch, ch);
    }
  }
  return endCommand() ? plain : null;
}

/** True when the text ends in the middle of the shell's own syntax, not in quotes and not in a comment. */
export function endsInTheOpen(text: string): boolean {
  // Only in a comment does one more quote change nothing.
  return readShell(text) !== null && readShell(`${text}"`) === null;
}
