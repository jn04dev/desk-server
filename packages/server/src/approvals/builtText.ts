import { looseCommands } from "./looseShell.js";
import { commandName, parseShell, withoutMessages } from "./shellCommands.js";
import { programPlaces } from "./shellVariables.js";

/**
 * Finds commands whose words are made while they run: by `$(...)`, by `xargs`, or by text that is piped into a
 * shell. Desk cannot read those words, and they can be others by the time a person approves.
 */

/** Programs that run the text they are given. */
const RUNS_TEXT_RE = /\b(?:eval|ssh|xargs|(?:ba|z|da|k)?sh)\b/;
const SUBSTITUTION_RE = /\$\(|`|[<>]\(|(?:^|\s)=\(/;
const SHELL_RE = /^(?:ba|z|da|k)?sh$/;
const INTERPRETER_RE = /^(?:python|node|deno|bun|ruby|perl|php|osascript)[\d.]*$/;
const OWN_SCRIPT_RE = /^-[a-z]*[ce]$|^-[mpvV]$|^--(?:eval|print|version|help|test)\b/i;
/** A redirect and its target. What is left are the program and its arguments. */
const REDIRECT_RE = /(?:\d|&)?>{1,2}(?:&\d|\s*[^\s;|&]+)?/g;

/** `-m "$(cat <<'EOF' ... EOF)"` for `git` and `gh`: the usual way to write a long message. It is never run. */
const LONG_MESSAGE_RE =
  /(\b(?:git|gh)\s(?:"[^"`$\\]*"|'[^']*'|[^\n;|&`$"'])*?\s(?:-a?m|--message|-b|--body|--notes)(?:\s+|=))"\$\(cat <<-?\s*(['"]?)(\w+)\2\n([\s\S]*?)\n\s*\3\s*\)"/g;

function withoutLongMessages(command: string): string {
  return command.replace(LONG_MESSAGE_RE, (all, start: string, quote: string, end: string, body: string) => {
    const endsEarlier = body.split("\n").some((line) => line.trim() === end);
    return endsEarlier || (quote === "" && /[$`]/.test(body)) ? all : `${start}text`;
  });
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
  return { text: words.map((w) => w.join(" ")).join("\n"), words };
}

/** `... | sh`, `... | python3 -`, `bash -s x`, `... | xargs git` */
function readsInput(words: ReadonlyArray<string>): boolean {
  if (words.some((w) => /^\/dev\/(?:stdin|fd\/)/.test(w))) return true;
  return programPlaces(words).some((at) => {
    const name = commandName(words[at]!) ?? words[at]!.split("/").pop()!;
    if (name === "xargs" || name === "parallel") return true;
    const shell = SHELL_RE.test(name);
    if (!shell && !INTERPRETER_RE.test(name)) return false;
    const args = words.slice(at + 1);
    if (args.some((a) => OWN_SCRIPT_RE.test(a) || (shell && /^-[a-z]*c[a-z]*$/i.test(a)))) return false;
    if (shell && args.some((a) => /^-[a-z]*s[a-z]*$/i.test(a))) return true;
    return !args.some((a, i) => !/^[-+]/.test(a) && !/^[-+][a-z]*o$/i.test(args[i - 1] ?? ""));
  });
}

export function buildsText({ text, words }: RunText): boolean {
  const runsText = RUNS_TEXT_RE.test(text);
  // `\$(` and an escaped backtick are only text, unless another shell reads them once more.
  if (SUBSTITUTION_RE.test(words || runsText ? text : text.replace(/\\[\s\S]/g, "__"))) return true;
  const loose = (from: string) =>
    [true, false].flatMap((bracesGroup) => looseCommands(from.replace(REDIRECT_RE, " "), { bracesGroup, comments: true }));
  const commands = [...(words ?? loose(text)), ...(runsText ? loose(text.replace(/["'\\]/g, "")) : [])];
  return commands.some(readsInput);
}
