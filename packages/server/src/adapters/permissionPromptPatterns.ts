/**
 * Single source of truth for the terminal-dialog line patterns shared by `permissionKeys.ts`
 * (is a prompt live, and which keys answer it) and `permissionOptions.ts` (which choices the
 * card shows). Both must agree on what is a header, an option or a footer: when they drift, the
 * card can offer choices that the key planner counts differently.
 */
import { AGY_APPROVAL_QUESTION_SOURCE } from "./agyApprovalDialogs.js";

export const DECORATION_ONLY_LINE_RE = /^[\s─━═\-_|│┃║┌┐└┘├┤┬┴┼╭╮╰╯·•]+$/;
export const NUMBERED_OPTION_RE = /^\s*(?:([❯›>*•▸▶])\s*)?([1-9])[.)]\s+(.+)$/;
export const CURSOR_OPTION_RE = /^\s*([❯›▸▶>])\s+(.+)$/;
export const FOOTER_HINT_RE =
  /esc to cancel|enter to confirm|enter confirm|enter to select|tab amend|tab to amend|↑\/↓\s*navigate|arrow keys to navigate/i;

const APPROVAL_HEADER_SOURCE = `${
  /requesting permission for:|would\s+you\s+like\s+to\s+run|do you want to proceed|run this command\?|allow command\?|allow access|do you trust|trust this folder|trust this workspace|mcp server\s+["“].+["”]\s+requests|waiting for user confirmation/.source
}|${AGY_APPROVAL_QUESTION_SOURCE}`;

/**
 * Approval questions specific enough to mean "a permission prompt is on screen" with no menu
 * beside them.
 */
export const APPROVAL_HEADER_RE = new RegExp(APPROVAL_HEADER_SOURCE, "i");

/**
 * Every approval header above, plus wording that is only a header when a choice menu sits next to
 * it. The extra phrases also appear in ordinary agent prose and in the transcript left behind by
 * an answered dialog ("Hook PreToolUse:Bash confirmed by user."), so never use this pattern alone
 * to decide that a prompt is live; use `APPROVAL_HEADER_RE` for that.
 */
export const MENU_HEADER_RE = new RegExp(
  `${APPROVAL_HEADER_SOURCE}|${/hook\s+pretooluse\b|confirmation\s+required:|^\s*bash\s+command\b|would you like|choose an option|select an option/.source}`,
  "i"
);
