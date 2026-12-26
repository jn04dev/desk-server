import os from "node:os";
import path from "node:path";
import { commandName, GLOB_RE, isInside, parseShell, resolveWord } from "./shellCommands.js";

/**
 * Commands that may never enter the Deferred Approvals Queue and never run from it. This repeats the
 * PreToolUse guard's hard-deny rules on purpose: the queue must hold even if the guard is missing. It
 * runs before a command is stored and again right before it runs, beside the configured guard script.
 */

export interface HardDenyContext {
  readonly cwd: string;
  readonly homeDir?: string;
  /** Folders that may not be deleted as a whole (the vault), next to the home folder and `/`. */
  readonly protectedRoots?: ReadonlyArray<string>;
}

const SEALED_READ = "It touches sealed sign-in tokens, keys or passwords.";
const WHOLE_FOLDER = "It would delete a whole protected folder.";

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\bgit\b[^;|&\n]*\bpush\b[^;|&\n]*\s(?:--force(?:-with-lease|-if-includes)?\b|--mirror\b|-[a-zA-Z]*f[a-zA-Z]*\b|\+\S)/i,
    "It force-pushes, which can erase work on the server.",
  ],
  [/\bsupabase\b[^;|&\n]*\bdb\s+push\b/i, "It changes the live database."],
  [/\bsupabase\b(?=[^;|&\n]*--linked\b)[^;|&\n]*\bdb\s+reset\b/i, "It resets the live database."],
  [/api\.supabase\.com/i, "It talks to the live database service directly."],
  [/flora-db-password/i, SEALED_READ],
  [/\bsecurity\s+(?:-\S+\s+)*(?:(?:find|add|delete|set|dump|unlock|show)-[a-z-]+|export\b)/i, SEALED_READ],
  [/\.keychain(?:-db)?\b|\bKeychains\b/i, SEALED_READ],
  // Dot-folders that hold Microsoft 365 tokens.
  [/\.[a-z0-9._-]*m365|-m365|mango-m3|flora-m3/i, SEALED_READ],
  [/(?:^|[\s/'"=:])\.(?:ssh|gnupg|aws|netrc|kube|docker)(?:$|[\s/'":;,&|])/i, SEALED_READ],
  [/\bid_(?:rsa|ed25519|ecdsa)\b(?!\.pub)/i, SEALED_READ],
  [/\.desk\/web\/key\b/i, SEALED_READ],
  [/(?:^|[\s/'"=:])\.env(?:\.(?!(?:example|sample|template)\b)[a-z0-9._-]+)?(?:$|[\s/'":;,&|])/i, SEALED_READ],
  // The queue must not be able to approve itself.
  [
    /\/api\/(?:approvals|permissions)\b|deferred-approvals\.json|pending-hook-approvals/i,
    "It would answer or change approvals by itself.",
  ],
];

/** `rm` with a recursive flag anywhere, up to the space before one of its targets. */
const RECURSIVE_RM = String.raw`\brm\b(?=[^;|&\n]*\s(?:-[a-zA-Z]*r[a-zA-Z]*|--recursive)\b)[^;|&\n]*\s`;
/** The folder ends here: optionally `/`, `/*` or `/.`, then the end of the word. */
const FOLDER_END = String.raw`(?:\/(?:\*|\.)?)?(?:\s|$|[;&|)])`;

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A Microsoft 365 token folder spelled with a glob or a variable. */
function hasGlobbedTokenFolder(text: string): boolean {
  return text.split(/[\s'";|&]+/).some((t) => /m365/i.test(t) && /[*?[\]$]/.test(t));
}

/** The folder itself, any folder above it, and `/`. */
function isProtectedFolder(target: string, roots: ReadonlyArray<string>): boolean {
  return target === path.parse(target).root || roots.some((root) => target === root || isInside(root, target));
}

function deletesTrees(name: string, args: ReadonlyArray<string>): boolean {
  if (name === "rm") return args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive");
  if (name === "find") return args.some((a) => a === "-delete" || commandName(a) === "rm");
  return name === "trash";
}

/** Returns why the command is refused, or null when no hard-deny rule matches. */
export function hardDenyReason(command: string, ctx: HardDenyContext): string | null {
  if (command.includes("\0")) return "It contains a hidden control character.";
  const home = path.resolve(ctx.homeDir ?? os.homedir());
  const roots = [home, ...(ctx.protectedRoots ?? []).map((r) => path.resolve(r))];
  const folders = ["~", "$HOME", "${HOME}", ...roots].map(escapeRe).join("|");
  const wholeFolderRm = new RegExp(
    `${RECURSIVE_RM}(?:\\/(?:\\*|\\.)?(?:\\s|$|[;&|)])|(?:${folders})${FOLDER_END})`,
    "i"
  );

  // Quotes and backslashes are dropped too, so `r"m" -rf ~` reads the same as `rm -rf ~`.
  for (const text of [command, command.replace(/["'\\]/g, "")]) {
    for (const [rule, reason] of RULES) {
      if (rule.test(text)) return reason;
    }
    if (hasGlobbedTokenFolder(text)) return SEALED_READ;
    if (wholeFolderRm.test(text)) return WHOLE_FOLDER;
  }

  const parsed = parseShell(command, home);
  if (!parsed.ok) return null;
  let cwd: string | null = path.resolve(ctx.cwd || "/");
  for (const { words } of parsed.commands) {
    const name = commandName(words[0]!) ?? path.basename(words[0]!);
    const args = words.slice(1);
    if (name === "cd") {
      cwd = args.length === 0 ? home : cwd && args.length === 1 && args[0] !== "-" ? resolveWord(args[0]!, cwd) : null;
      continue;
    }
    if (!deletesTrees(name, args)) continue;
    for (const arg of args) {
      if (arg.startsWith("-")) {
        if (name === "find") break; // find's folders come before its first option
        continue;
      }
      if (cwd === null && !path.isAbsolute(arg)) return "It deletes files, but Desk cannot tell in which folder.";
      const target = resolveWord(arg, cwd ?? "/");
      const folder = GLOB_RE.test(path.basename(target)) ? path.dirname(target) : target;
      if (isProtectedFolder(folder, roots)) return WHOLE_FOLDER;
    }
  }
  return null;
}
