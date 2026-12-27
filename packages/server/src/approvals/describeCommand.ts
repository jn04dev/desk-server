import path from "node:path";
import type { DeferredApprovalCategory } from "@desk-v2/schema";
import { commandName, parseShell, splitArgs } from "./shellCommands.js";

/**
 * The words a person reads before approving. They are made from the command itself, never from what an
 * agent says about it, so a misleading description cannot get a command approved.
 */

const MAX_TITLE_CHARS = 72;
const QUIET = new Set(["cd", "ls", "pwd", "echo", "true", "cat", "head", "tail", "wc", "grep", "test", "which", "stat", "du"]);

const DELETES = new Set(["rm", "rmdir", "unlink", "trash"]);
const FILE_COMMANDS = new Set([...DELETES, "mv", "cp"]);

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 3).trimEnd()}...`);

function listOf(items: ReadonlyArray<string>): string {
  if (items.length <= 3) return items.join(", ");
  return `${items.slice(0, 2).join(", ")} and ${items.length - 2} more`;
}

function describeOne(words: ReadonlyArray<string>): { readonly title: string; readonly action: string } {
  const name = commandName(words[0]!) ?? path.basename(words[0]!);
  const args = words.slice(1);
  const plain = FILE_COMMANDS.has(name) ? splitArgs(args).targets : args.filter((a) => !a.startsWith("-"));
  const whole = { title: oneLine([name, ...args].join(" ")), action: `Runs ${name}` };
  if (DELETES.has(name) && plain.length > 0) {
    return { title: oneLine(`${name} ${plain.join(" ")}`), action: `Deletes ${listOf(plain)}` };
  }
  if (name === "mv" && plain.length > 1) return { ...whole, action: `Moves ${listOf(plain.slice(0, -1))} to ${plain[plain.length - 1]}` };
  if (name === "cp" && plain.length > 1) return { ...whole, action: `Copies ${listOf(plain.slice(0, -1))} to ${plain[plain.length - 1]}` };
  if (name === "gh" && plain[0] === "pr" && plain[1] === "merge") {
    return { ...whole, action: `Merges pull request ${plain[2] ?? "for the current branch"}` };
  }
  if (name === "git") {
    const [sub, ...rest] = plain;
    if (sub === "push") {
      const refs = rest.slice(1);
      const all = [
        ...(args.some((a) => a === "--all" || a === "--branches") ? ["every local branch"] : []),
        ...(args.includes("--tags") ? ["every tag"] : []),
      ];
      // `git push origin :topic` deletes `topic`.
      const empty = refs.length > 0 && refs.every((r) => r.startsWith(":"));
      const deletes = empty || args.includes("--delete") || args.includes("-d");
      const shown = empty ? refs.map((r) => r.slice(1)) : refs;
      const what = refs.length + all.length > 0 ? listOf([...shown, ...all]) : "the current branch";
      return { ...whole, action: `${deletes ? "Deletes" : "Pushes"} ${what} ${deletes ? "on" : "to"} ${rest[0] ?? "the default remote"}` };
    }
    return { ...whole, action: `Runs git ${sub ?? ""}`.trimEnd() };
  }
  if (["npm", "pnpm", "yarn", "bun", "brew", "pip", "pip3", "uv"].includes(name) && plain.length > 0) {
    const [sub, ...rest] = plain;
    if (["install", "i", "add", "ci", "sync"].includes(sub!)) {
      return { ...whole, action: rest.length > 0 ? `Installs ${listOf(rest)} with ${name}` : `Installs the project's packages with ${name}` };
    }
    return { ...whole, action: `Runs ${name} ${sub}` };
  }
  return whole;
}

export function describeCommand(
  command: string,
  opts: { readonly cwd: string; readonly homeDir: string; readonly category: DeferredApprovalCategory }
): { readonly title: string; readonly plainSummary: string } {
  const folder =
    opts.cwd === opts.homeDir
      ? "your home folder"
      : opts.cwd.startsWith(`${opts.homeDir}/`)
      ? `~/${path.relative(opts.homeDir, opts.cwd)}`
      : opts.cwd;
  const warning =
    opts.category === "production" ? " This can change something live, so approve it on its own." : "";
  const parsed = parseShell(command, opts.homeDir);
  if (!parsed.ok) {
    return {
      title: cut(oneLine(command), MAX_TITLE_CHARS),
      plainSummary: `Runs a script in ${folder}. Desk cannot tell in full what it does (it contains ${parsed.why}), so read the command first.${warning}`,
    };
  }
  const visible = parsed.commands.filter((c) => !QUIET.has(commandName(c.words[0]!) ?? ""));
  const steps = (visible.length > 0 ? visible : parsed.commands).map((c) => describeOne(c.words));
  const more = steps.length > 1 ? ` (+${steps.length - 1} more)` : "";
  const actions = steps.slice(0, 4).map((s, i) => (i === 0 ? s.action : s.action[0]!.toLowerCase() + s.action.slice(1)));
  if (steps.length > 4) actions.push(`does ${steps.length - 4} more things`);
  const moves = parsed.commands.filter((c) => c.words[0] === "cd").map((c) => c.words[1] ?? "your home folder");
  const place = moves.length > 0 ? `It starts in ${folder} and moves to ${cut(moves.join(", then "), 200)}.` : `It runs in ${folder}.`;
  return {
    title: `${cut(steps[0]!.title, MAX_TITLE_CHARS - more.length)}${more}`,
    plainSummary: `${cut(actions.join(", then "), 400)}. ${place}${warning}`,
  };
}
