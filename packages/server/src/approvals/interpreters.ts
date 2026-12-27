import path from "node:path";
import { programName, SHELLS } from "./shellCommands.js";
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
  /** Alone, it only shows the version. */
  readonly version?: string;
  /** The first word is what to do, as in `bun run build`. */
  readonly tasks?: true;
}

const NONE_RE = /(?!)/;
const NODE: Options = {
  alone:
    /^--(?:watch|check|no-warnings|no-deprecation|enable-source-maps|trace-(?:warnings|uncaught|deprecation)|experimental-(?:strip-types|transform-types|vm-modules)|max-old-space-size=\d+|env-file=.+|test-[\w-]+(?:=.+)?|inspect(?:-brk)?(?:=.+)?)$/,
  withValue: /^(?:-[rC]|--(?:require|import|conditions|env-file))$/,
  enough: /^--(?:test|run)$/,
  version: "-v",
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
    version: "-V",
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
/** Any other module can run code itself, as `timeit` and `asyncio` do. */
const SAFE_MODULE_RE = /^(?:pytest|unittest|pip|venv|virtualenv|build|twine|black|ruff|isort|flake8|pylint|mypy|pyright|coverage|tox|nox|pre_commit|compileall|json\.tool|http\.server|uvicorn)$/;
/** Code in an address: `deno run data:...`, `bun https://...`. */
const ADDRESS_RE = /^(?:data|blob|https?|npm|jsr):/i;
const CODE_TASKS = new Set(["eval", "repl", "exec", "-"]);
const ONLY_INFORMS_RE = /^(?:--version|--help)$/;
/** They always run what they are given or what they read. */
const ALWAYS = new Set([
  "xargs", "parallel", "at", "batch", "irb", "pry", "ipython", "bpython", "lua", "tclsh", "expect", "groovy", "jshell",
  "ghci", "gdb", "lldb", "ed", "ex",
]);

/** Programs that start another one. */
const WRAPPERS = new Set([
  "env", "ssh", "sudo", "doas", "nice", "nohup", "time", "command", "timeout", "gtimeout", "setsid", "stdbuf", "arch", "chroot", "npx", "pnpx", "bunx", "uv", "uvx", "poetry", "pipx", "docker",
  "podman", "kubectl", "exec", "dlx", "script", "watch", "caffeinate", "flock", "su", "runuser", "unshare", "nsenter", "ionice", "taskset",
]);
/** The program can stand anywhere in their arguments, so `programPlaces` does not find it. */
export const HIDES_PROGRAM: ReadonlySet<string> = new Set([
  "script", "watch", "flock", "su", "runuser", "unshare", "nsenter", "ionice", "taskset", "ssh", "docker", "podman", "kubectl",
]);
/** They can start a program too, by its name: `bun x tsx`, `yarn workspace a tsx`. */
const TASK_RUNNERS = new Set(["bun", "npm", "pnpm", "yarn"]);
/** After these, `tsx` is the name of a package: `pnpm add tsx -D`. */
const INSTALLS = new Set(["install", "i", "add", "remove", "uninstall", "rm", "update", "up", "why", "info", "view"]);
const RUNNER_VALUE_RE = /^(?:-C|-F|--prefix|--filter|--cwd|--dir|workspace)$/;
/** Whether the first word that can be the action is one of these. An unknown option makes that a no. */
function installs(args: ReadonlyArray<string>): boolean {
  let at = 0;
  while (at < args.length && (args[at]!.startsWith("-") || args[at] === "workspace")) at += RUNNER_VALUE_RE.test(args[at]!) ? 2 : 1;
  return INSTALLS.has(args[at] ?? "");
}
const languageOf = (name: string): string => name.replace(/[\d.]+$/, "");
const SHORT_NAMES = new Set(["at", "ed", "ex", "batch"]);
const isInterpreter = (name: string): boolean =>
  name === "security" || (ALWAYS.has(languageOf(name)) && !SHORT_NAMES.has(name)) || SHELLS.has(name) || Object.hasOwn(LANGUAGES, languageOf(name));

function takesCode(args: ReadonlyArray<string>, options: Options): boolean {
  if (args.length === 1 && (ONLY_INFORMS_RE.test(args[0]!) || args[0] === options.version)) return false;
  let enough = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (options.enough?.test(word)) {
      if (options === SHELL) return false;
      if (options === LANGUAGES.python) return !SAFE_MODULE_RE.test(word.replace(/^-[a-zA-Z]*?m/, "") || (args[i + 1] ?? ""));
      enough = true;
    } else if (options.withValue.test(word)) {
      // `node --import data:text/javascript,...`
      if (ADDRESS_RE.test(args[++i] ?? "data:")) return true;
    } else if (options.alone.test(word)) continue;
    else if (options.tasks && !word.startsWith("-")) return args.slice(i).some((w) => w === "-" || ADDRESS_RE.test(w)) || CODE_TASKS.has(word);
    else return /^[-+]/.test(word);
  }
  return !enough;
}

/** `env -S 'python3 -c ...'` makes a whole command out of one word. */
function splitsWord(args: ReadonlyArray<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (/^-[0iv]*S|^--s/.test(word)) return true;
    // The next word is the value of the option.
    if (/^-[0iv]*[uPCa]$|^--(?:u|c|a)[a-z-]*$/.test(word)) i++;
    else if (!word.startsWith("-") && !/^\w+=/.test(word)) return false;
  }
  return false;
}

/** Whether the command, or a program that it starts, runs code that Desk cannot read. */
export function runsUnreadCode(words: ReadonlyArray<string>): boolean {
  // Also as `/dev/./stdin`.
  if (words.some((w) => /(?:^|\/)(?:dev\/(?:stdin|fd\/|tty)|proc\/\w+\/fd\/)/i.test(path.posix.normalize(w)))) return true;
  const nameAt = (at: number) => programName(words[at]!);
  if (words.some((_, at) => nameAt(at) === "env" && splitsWord(words.slice(at + 1)))) return true;
  const places = programPlaces(words);
  // `docker exec box sh`: only the wrapper knows which word is the program, so any later one can be.
  const startsAny = (at: number) => TASK_RUNNERS.has(nameAt(at)) && !installs(words.slice(at + 1));
  const wrapper = places.find((at) => WRAPPERS.has(nameAt(at)) || startsAny(at));
  const later = wrapper === undefined ? [] : words.flatMap((_, at) => (at > wrapper && isInterpreter(nameAt(at)) ? [at] : []));
  return [...places, ...later].some((at) => {
    const name = nameAt(at);
    const language = languageOf(name);
    if (name === "uv" || name === "uvx") return words.slice(at).some((w) => w === "-" || (ADDRESS_RE.test(w) && words.includes("run", at)));
    if (ALWAYS.has(name) || ALWAYS.has(language)) return true;
    // `curl -K -` and `crontab -` read what to do from the pipe or from a file.
    if (name === "curl") return words.some((w) => /^-[a-zA-Z]*K|^--config/.test(w));
    // Without a subcommand, the Keychain tool reads its commands from the pipe.
    if (name === "security") return !/^[a-z]/i.test(words[at + 1] ?? "");
    if (name === "crontab") return !words.includes("-l");
    const options = SHELLS.has(name) ? SHELL : Object.hasOwn(LANGUAGES, language) ? LANGUAGES[language]! : null;
    return options !== null && takesCode(words.slice(at + 1), options);
  });
}
