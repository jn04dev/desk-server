import { commandName, SHELLS } from "./shellCommands.js";
import { programPlaces } from "./shellVariables.js";

/**
 * Finds programs that run code Desk cannot read: from a pipe (`... | sh`, `... | python3 -`), or as an argument
 * in another language (`python3 -c '...'`). A script file is fine. Only options on these lists are accepted,
 * because behind an unknown one the next word can be its value and not a script: `osascript -l JavaScript`.
 */
interface Options {
  /** Stands alone, or holds its own value. */
  readonly alone: RegExp;
  /** The next word is its value. */
  readonly withValue: RegExp;
  /** With one of these it needs no script file, and it does not read the pipe. */
  readonly enough?: RegExp;
  /** The first word is what to do, as in `bun run build`. */
  readonly tasks?: true;
}

const NONE_RE = /(?!)/;
const NODE: Options = {
  alone:
    /^--(?:watch|check|no-warnings|no-deprecation|enable-source-maps|trace-(?:warnings|uncaught|deprecation)|experimental-(?:strip-types|transform-types|vm-modules)|max-old-space-size=\d+|env-file=.+|test-[\w-]+(?:=.+)?|inspect(?:-brk)?(?:=.+)?)$/,
  withValue: /^(?:-[rC]|--(?:require|import|conditions|env-file))$/,
  enough: /^--(?:test|run)$/,
};
const TASKS: Options = { alone: /^--(?:bun|hot|watch|silent)$/, withValue: NONE_RE, tasks: true };
const SHELL: Options = {
  alone: /^[-+][efhiklmnpuvx]+$|^--(?:login|norc|noprofile|posix)$/,
  withValue: /^[-+][a-zA-Z]*[oO]$|^--(?:rcfile|init-file)$/,
  // Desk reads the script of `bash -c '...'` itself.
  enough: /^-[a-z]*c[a-z]*$/,
};
const LANGUAGES: Readonly<Record<string, Options>> = {
  python: {
    alone: /^-[bBdEIOPqsSuvx]+$|^-[WX]./,
    withValue: /^-[WX]$/,
    // `-m pytest`, but not a module that runs code itself.
    enough: /^-[bBdEIOPqsSuvx]*m/,
  },
  node: NODE,
  tsx: NODE,
  "ts-node": NODE,
  deno: TASKS,
  bun: TASKS,
  swift: TASKS,
  ruby: { alone: /^-w$|^-W\d?$|^-[Ir]./, withValue: /^-[Ir]$/ },
  perl: { alone: /^-[wT]+$|^-I./, withValue: /^-I$/ },
  php: { alone: /^-[ln]$/, withValue: NONE_RE },
  osascript: { alone: NONE_RE, withValue: /^-l$/ },
};
const CODE_MODULE_RE = /^(?:code|codeop|timeit|trace|cProfile|profile|pdb|idlelib|IPython)\b/;
const CODE_TASKS = new Set(["eval", "repl", "exec", "-"]);
const ONLY_INFORMS_RE = /^(?:--version|--help|-V|-h)$/;
/** They always run what they are given or what they read. */
const ALWAYS = new Set([
  "xargs", "parallel", "at", "batch", "irb", "pry", "ipython", "bpython", "lua", "tclsh", "expect", "groovy", "jshell",
  "ghci", "gdb", "lldb", "ed", "ex",
]);

function takesCode(args: ReadonlyArray<string>, options: Options): boolean {
  if (args.length === 1 && ONLY_INFORMS_RE.test(args[0]!)) return false;
  let enough = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (options.enough?.test(word)) {
      if (options === SHELL) return false;
      if (options === LANGUAGES.python) return CODE_MODULE_RE.test(word.replace(/^-[a-zA-Z]*?m/, "") || (args[i + 1] ?? "code"));
      enough = true;
    } else if (options.withValue.test(word)) {
      // `node --import data:text/javascript,...`
      if (/^data:/i.test(args[++i] ?? "data:")) return true;
    } else if (options.alone.test(word)) continue;
    else if (options.tasks && !word.startsWith("-")) return CODE_TASKS.has(word) || args.includes("-", i);
    else return /^[-+]/.test(word);
  }
  return !enough;
}

/** Whether the command, or a program that it starts, runs code that Desk cannot read. */
export function runsUnreadCode(words: ReadonlyArray<string>): boolean {
  if (words.some((w) => /^\/dev\/(?:stdin|fd\/)/.test(w))) return true;
  // `find . -exec python3 -c '...'`
  const started = words.findIndex((w) => /^-(?:exec|ok)(?:dir)?$/.test(w));
  if (started >= 0 && runsUnreadCode(words.slice(started + 1))) return true;
  return programPlaces(words).some((at) => {
    const name = commandName(words[at]!) ?? words[at]!.split("/").pop()!;
    const language = name.replace(/[\d.]+$/, "");
    if (ALWAYS.has(name) || ALWAYS.has(language)) return true;
    // `curl -K -` and `crontab -` read what to do from the pipe or from a file.
    if (name === "curl") return words.some((w) => /^-[a-zA-Z]*K|^--config/.test(w));
    if (name === "crontab") return !words.includes("-l");
    const options = SHELLS.has(name) ? SHELL : Object.hasOwn(LANGUAGES, language) ? LANGUAGES[language]! : null;
    return options !== null && takesCode(words.slice(at + 1), options);
  });
}
