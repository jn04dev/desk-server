/**
 * Reads shell text that `parseShell` refuses. The result is a guess that leans to finding too much: it is
 * good enough to see that a command names a protected folder, never to decide that a command is harmless.
 */

export const FOLDER_CHANGES = new Set(["cd", "chdir", "pushd", "popd"]);

const REDIRECT_RE = /^(?:&>{1,2}[|!]?|>{1,2}&?[|!]?|<[>&]?)/;

/** Stands for text that only the shell can work out, such as the output of `$(...)`. */
const UNKNOWN_WORD = "$";

/**
 * Splits text that `parseShell` cannot read into commands and words. Quoted and escaped characters stay
 * inside their word. A brace groups commands (`{ls; pwd}`) or lists words (`{a,b}`), so the caller reads
 * the text both ways. Brackets and backticks inside a command leave `UNKNOWN_WORD` on both sides.
 */
export function looseCommands(text: string, how: { bracesGroup: boolean; comments: boolean }): ReadonlyArray<ReadonlyArray<string>> {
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
    commands[commands.length - 1]!.push(UNKNOWN_WORD);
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
    } else if (/[<>&]/.test(ch) && REDIRECT_RE.test(text.slice(i, i + 4))) {
      // The `&` of `>&log` and the `|` of `>|log` end no command. The file stays in the list of words.
      endWord();
      i += REDIRECT_RE.exec(text.slice(i, i + 4))![0].length - 1;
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
  // What follows a closing bracket may go on with the command before it, or be a new one: `a) trash x;;`.
  return commands.flatMap((words) => (words[0] === UNKNOWN_WORD ? [words, words.slice(1)] : [words]));
}
