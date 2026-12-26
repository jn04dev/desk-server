import { looseCommands } from "./looseShell.js";
import { commandName, parseShell, SHELLS, withoutMessages } from "./shellCommands.js";
import { programPlaces } from "./shellVariables.js";

/**
 * Finds commands whose words are made while they run: by `$(...)`, by `xargs`, or by text that is piped into a
 * shell. Desk cannot read those words, and they can be others by the time a person approves.
 */

/** Programs that run the text they are given. */
const RUNS_TEXT_RE = new RegExp(String.raw`\b(?:eval|ssh|xargs|${[...SHELLS].join("|")})\b`);
const SUBSTITUTION_RE = /\$\(|`|[<>]\(|(?:^|\s)=\(/;
const INTERPRETER_RE = /^(?:python|node|deno|bun|ruby|perl|php|osascript)[\d.]*$/;
const AWK_RE = /^[gmn]?awk$/;
/** The option that brings the script along, so nothing is read from the pipe. */
const SHELL_SCRIPT_RE = /^-[a-z]*c[a-z]*$|^--(?:version|help)$/;
const OWN_SCRIPT_RE = /^-[a-zA-Z]*[ce]$|^-[mpvV]$|^--(?:eval|print|version|help|test)\b/;
/** The next word is the value of this option, not a script. */
const TAKES_VALUE_RE = /^[-+][a-zA-Z]*o$|^-[rWXI]$|^--(?:require|import|loader)$/;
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
  // `$1` in quotes belongs to `awk`. The shell does not touch it.
  const text = words.filter((w) => !AWK_RE.test(commandName(w[0] ?? "") ?? "")).map((w) => w.join(" "));
  return { text: text.join("\n"), words };
}

/** After these, a word can stand for another one: `alias -g F=--force`, `hash ls=/bin/rm`, `IFS=x`. */
const CHANGES_SHELL_RE =
  /(?:^|[;|&({}\n]|\b(?:builtin|command|do|then|else|eval)\s)\s*(?:alias|hash|setopt|unsetopt|shopt|emulate|enable|disable|autoload|zmodload|functions)(?:\s|$)|\b[gs]?aliases\b|\bIFS=/;

export function changesShell({ text }: RunText): boolean {
  return [text, text.replace(/["'\\]/g, "")].some((t) => CHANGES_SHELL_RE.test(t));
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
    if (!shell && !INTERPRETER_RE.test(name)) return false;
    // Only what stands before the first script or value counts: in `sh -s x -c`, `-c` is for the script.
    for (let i = at + 1; i < words.length; i++) {
      const word = words[i]!;
      if ((shell ? SHELL_SCRIPT_RE : OWN_SCRIPT_RE).test(word)) return false;
      if (word === "-" || (shell && /^-[a-z]*s[a-z]*$/.test(word))) return true;
      if (TAKES_VALUE_RE.test(word)) i++;
      else if (!/^[-+]/.test(word)) return false;
    }
    return true;
  });
}

export function buildsText({ text, words }: RunText): boolean {
  const runsText = RUNS_TEXT_RE.test(text.replace(/["'\\]/g, ""));
  // `\$(` and an escaped backtick are only text, unless another shell reads them once more.
  if (SUBSTITUTION_RE.test(words || runsText ? text : text.replace(/\\[\s\S]/g, "__"))) return true;
  const loose = (from: string) =>
    [true, false].flatMap((bracesGroup) => looseCommands(from.replace(REDIRECT_RE, " "), { bracesGroup, comments: true }));
  const commands = [...(words ?? loose(text)), ...(runsText ? loose(text.replace(/["'\\]/g, "")) : [])];
  return commands.some(readsInput);
}
