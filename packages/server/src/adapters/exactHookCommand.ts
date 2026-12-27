import crypto from "node:crypto";

/**
 * The command of a hook hint, when the hint holds all of it. The guard hides secrets and cuts long
 * commands before it writes a hint, and hashes the text before the cut. So the command is exact only when
 * that hash matches and nothing in it was hidden. Null means it can be shown, but never run.
 */
export function exactHookCommand(hint: Record<string, unknown>, redacted: string): string | null {
  const { command, commandHash } = hint;
  if (typeof command !== "string" || typeof commandHash !== "string") return null;
  if (command.trim() !== redacted || command.includes("[secret hidden]")) return null;
  const hash = crypto.createHash("sha256").update(command, "utf8").digest("hex").slice(0, 16);
  return hash === commandHash ? command : null;
}
