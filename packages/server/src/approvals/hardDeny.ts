import os from "node:os";
import path from "node:path";

/**
 * A small set of plain text checks for commands that may never enter the Deferred Approvals Queue and never
 * run from it. The configured guard script (`guardScript.ts`) is the real safety check and reads the shell
 * properly. This is the floor that holds without it, on purpose without any shell parsing: every queued
 * command still needs one tap from a person who sees the exact text.
 */

export interface HardDenyContext {
  readonly cwd: string;
  readonly homeDir?: string;
  /** Folders that may not be deleted as a whole (the vault), next to the home folder and `/`. */
  readonly protectedRoots?: ReadonlyArray<string>;
}

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/api\.supabase\.com/i, "It talks to the live database service directly."],
  // Options, with or without a value, may stand between the words.
  [/\bsupabase\b.*\bdb\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*push\b/i, "It changes the live database."],
  [
    /[.-][^\s/]*m365|\bKeychains\b|\.keychain\b|\bsecurity\s+(?:-\S+\s+)*(?:find|dump|unlock|delete|set|add|show)-[a-z]|\bdb-password\b/i,
    "It touches sealed sign-in tokens, keys or passwords.",
  ],
  // The queue must not be able to approve itself.
  [/\/api\/(?:approvals|permissions)\b|deferred-approvals\.json|pending-hook-approvals/i, "It would answer or change approvals by itself."],
];

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The folder and every folder above it, without `/`. */
function withParents(folder: string): string[] {
  const parent = path.dirname(folder);
  return parent === folder ? [] : [folder, ...withParents(parent)];
}

function forcePushes(part: string): boolean {
  const options = /\bgit\b.*?\bpush\b(.*)/i.exec(part)?.[1] ?? "";
  // Git accepts a long option as soon as its first letters are clear.
  return /\s(?:--for|--m|-[a-z0-9]*f|\+\S)/i.test(options);
}

function deletesTree(part: string, target: RegExp): boolean {
  const args = /\brm\b(.*)/i.exec(part)?.[1] ?? "";
  return /\s-(?:-recursive\b|[a-z]*r)/i.test(args) && target.test(args);
}

/** Returns why the command is refused, or null when no hard-deny rule matches. */
export function hardDenyReason(command: string, ctx: HardDenyContext): string | null {
  const home = path.resolve(ctx.homeDir ?? os.homedir());
  // Lines joined, quotes and backslashes dropped, the home folder written out.
  const text = command
    .replace(/\\\n/g, "")
    .replace(/["'\\]/g, "")
    .replace(/\$HOME\b|\$\{HOME\}|(?<=^|\s)~(?=\/|\s|$|[;|&)}>`])/g, () => home);

  for (const [rule, reason] of RULES) if (rule.test(text) || rule.test(ctx.cwd)) return reason;

  const folders = [home, ...(ctx.protectedRoots ?? []).map((root) => path.resolve(root))].flatMap(withParents);
  const names = folders.map(escapeRe).join("|");
  // `cd ~ && rm -rf *`, and a plain `cd`, which goes to the home folder.
  const goesThere = new RegExp(String.raw`\bcd(?:\s+(?:/|(?:${names})/?))?\s*(?:[;|&\n]|$)`, "i").test(text);
  const inside = goesThere || folders.includes(ctx.cwd) || ctx.cwd === "/" ? String.raw`|[.*][/.*]*` : "";
  // The folder itself, or everything in it: `x`, `x/`, `x/*`.
  const target = new RegExp(String.raw`\s(?:/[/.*]*|(?:${names})(?:/[/.*]*)?${inside})(?=\s|$|[)}>${"`"}])`, "i");
  for (const part of text.split(/[;|&\n]/)) {
    if (forcePushes(part)) return "It force-pushes, which can erase work on the server.";
    if (deletesTree(part, target)) return "It would delete a whole protected folder.";
  }
  return null;
}
