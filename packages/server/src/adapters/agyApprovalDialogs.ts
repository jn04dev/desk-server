/**
 * agy 1.6.0 approval-dialog and window-title patterns (JND-122), kept import-free so
 * `permissionKeys.ts`, `permissionOptions.ts` and `hookApprovals.ts` can all build on them.
 *
 * Question headers are the exact agy 1.6.0 strings (checked against the `agy` binary,
 * 2026-12-18). `Run this command?`, `Trust this folder?`, `Requesting permission for:` and
 * `Do you want to proceed?` were already covered by the older header patterns.
 */
export const AGY_APPROVAL_QUESTION_SOURCE =
  "accept this file edit\\?|allow access to this (?:url|file)\\?|allow administrator elevation\\?|allow calling this tool\\?|allow creation of this file\\?|allow remote debugging\\?|allow sandbox bypass for command execution\\?|grant requested permission\\?";

/** Matches a trimmed line that starts with an agy 1.6.0 approval question. */
export const AGY_APPROVAL_QUESTION_LINE_RE = new RegExp(`^(?:${AGY_APPROVAL_QUESTION_SOURCE})`, "i");

/**
 * File reviews where agy 1.6.0 disables Esc ("Esc disabled during file edits — press N to
 * accept or M to reject"), so a deny must select the numbered reject option instead.
 */
export const ESC_DISABLED_FILE_REVIEW_RE = /accept this file edit\?|allow creation of this file\?/i;

/**
 * agy sets its window title to `⚑ 1 needs you · …` / `⚑ N need you · …` while an approval,
 * question or input request is pending. Herdr 0.9.5 can still report such panes `idle`.
 */
const NEEDS_ATTENTION_TITLE_RE = /(?:^|[\s·|⚑])[1-9]\d*\s+(?:more\s+)?needs?\s+you\b/i;

export function titleSignalsNeedsAttention(title: string | null | undefined): boolean {
  return typeof title === "string" && NEEDS_ATTENTION_TITLE_RE.test(title);
}
