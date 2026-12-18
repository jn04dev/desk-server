import type {
  AgentKind,
  PermissionAction,
  PromptOption,
  TerminalAllowedKey,
} from "@desk-v2/schema";
import { sanitizeForDisplay, stripAnsi } from "../privacy.js";
import {
  buildNumberedOptionKeys,
  detectPermissionPromptStyle,
  isAlwaysOptionLabel,
  isAlwaysPermissionResponseText,
  NO_VISIBLE_PERMISSION_PROMPT_ERROR,
  resolveEscDisabledRejectKeys,
  stripBoxBorder,
  type PermissionInputPlan,
} from "./permissionKeys.js";
import { AGY_APPROVAL_QUESTION_SOURCE } from "./agyApprovalDialogs.js";

const MAX_OPTION_LABEL_CHARS = 120;
const MAX_OPTION_DESC_CHARS = 200;
const MAX_OPTIONS = 9;
const SAFE_OPTION_KEY_RE = /^[1-9a-zA-Z]$/;

const DECORATION_ONLY_LINE_RE = /^[\s─━═\-_|│┃║┌┐└┘├┤┬┴┼╭╮╰╯·•]+$/;
const NUMBERED_OPTION_RE = /^\s*(?:([❯›>*•▸▶])\s*)?([1-9])[.)]\s+(.+)$/;
const CURSOR_OPTION_RE = /^\s*([❯›▸▶>])\s+(.+)$/;
const BULLET_OPTION_RE = /^\s*([•◦○●])\s+(.+)$/;
const FOOTER_HINT_RE =
  /esc to cancel|enter to confirm|enter confirm|enter to select|tab amend|tab to amend|↑\/↓\s*navigate|arrow keys to navigate/i;
const PROMPT_HEADER_RE = new RegExp(
  `${/requesting permission for:|hook\s+pretooluse\b|confirmation\s+required:|^\s*bash\s+command\b|do you want to proceed|would you like|run this command\?|allow command\?|allow access|do you trust|trust this folder|trust this workspace|waiting for user confirmation|choose an option|select an option|how would you like|mcp server\s+["“].+["”]\s+requests/.source}|${AGY_APPROVAL_QUESTION_SOURCE}`,
  "i"
);
const ALLOW_OTHER_OPTION_RE =
  /\bother\b|\btell\s+(?:claude|codex|agent|me)\b|\bsomething\s+else\b|\bcustom\b|\btype\s+(?:a|your|custom)\b|\bamend\b|\bfeedback\b|\bprovide\s+instructions\b|\bdifferently\b/i;
const ALLOW_OTHER_FOOTER_RE =
  /\btab\s+(?:to\s+)?amend\b|\btype\s+(?:to|your|a)\b|\bcustom\s+reply\b|\bor\s+type\b/i;
const YN_MATCH_RE = /\[([yY])\/([nN])(?:\/([aA]))?\]|\(([yY])\/([nN])(?:\/([aA]))?\)/;

function cleanOptionText(raw: string, maxChars: number): string {
  const clean = sanitizeForDisplay(stripAnsi(raw)).replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function isDescriptionContinuation(line: string, prevRawLine: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || DECORATION_ONLY_LINE_RE.test(trimmed)) return false;
  if (FOOTER_HINT_RE.test(trimmed) || PROMPT_HEADER_RE.test(trimmed)) return false;
  if (NUMBERED_OPTION_RE.test(line) || CURSOR_OPTION_RE.test(line) || BULLET_OPTION_RE.test(line)) {
    return false;
  }
  const lineIndent = line.length - line.trimStart().length;
  const prevIndent = prevRawLine.length - prevRawLine.trimStart().length;
  return lineIndent >= Math.max(3, prevIndent + 2);
}

/**
 * Parse interactive numbered, cursor-selected, bulleted, or [y/N] choice menus from a blocked
 * pane's visible text across Antigravity (`agy`), Claude Code (`claude`), and Codex (`codex`).
 * Falls back safely to `{ options: [], allowOther: true }` when no clean menu is detected.
 */
export function extractStructuredPromptOptions(
  visibleText: string,
  agent?: AgentKind
): { readonly options: ReadonlyArray<PromptOption>; readonly allowOther: boolean } {
  const clean = sanitizeForDisplay(stripAnsi(visibleText));
  const rawLines = clean
    .split(/\r?\n/)
    .map((l) => stripBoxBorder(l).trimEnd())
    .filter((l) => l.trim().length > 0 && !DECORATION_ONLY_LINE_RE.test(l.trim()));

  if (rawLines.length === 0) {
    return { options: [], allowOther: true };
  }

  const tail = rawLines.slice(-24);
  const tailJoined = tail.join("\n");
  const hasHeaderOrFooter = PROMPT_HEADER_RE.test(tailJoined) || FOOTER_HINT_RE.test(tailJoined);

  // 1) Numbered choice menu (e.g. "❯ 1. Allow once", "2) Yes, proceed (y)")
  interface RawNumOpt {
    readonly key: string;
    readonly label: string;
    readonly selected: boolean;
    readonly lineIndex: number;
    readonly rawLine: string;
    description: string | null;
  }
  const allNumbered: RawNumOpt[] = [];
  for (let i = 0; i < tail.length; i++) {
    const line = tail[i]!;
    const m = NUMBERED_OPTION_RE.exec(line);
    if (!m) continue;
    allNumbered.push({
      key: m[2]!,
      label: cleanOptionText(m[3]!, MAX_OPTION_LABEL_CHARS),
      selected: Boolean(m[1]),
      lineIndex: i,
      rawLine: line,
      description: null,
    });
  }

  if (allNumbered.length >= 2) {
    const block: RawNumOpt[] = [];
    let lastLine = allNumbered[allNumbered.length - 1]!.lineIndex;
    for (let i = allNumbered.length - 1; i >= 0; i--) {
      const opt = allNumbered[i]!;
      if (lastLine - opt.lineIndex <= 3) {
        block.unshift(opt);
        lastLine = opt.lineIndex;
      } else {
        break;
      }
    }

    const keysSequential =
      block.length >= 2 &&
      block.length <= MAX_OPTIONS &&
      block[0]!.key === "1" &&
      block.every((o, idx) => Number(o.key) === idx + 1);
    const hasHighlight = block.some((o) => o.selected);
    const isInteractiveAgent = agent === "agy" || agent === "claude" || agent === "codex";

    if (keysSequential && (hasHighlight || hasHeaderOrFooter || isInteractiveAgent)) {
      for (let i = 0; i < block.length; i++) {
        const cur = block[i]!;
        const nextLineIdx = i + 1 < block.length ? block[i + 1]!.lineIndex : tail.length;
        if (cur.lineIndex + 1 < nextLineIdx) {
          const candidate = tail[cur.lineIndex + 1]!;
          if (isDescriptionContinuation(candidate, cur.rawLine)) {
            cur.description = cleanOptionText(candidate, MAX_OPTION_DESC_CHARS);
          }
        }
      }

      const options: PromptOption[] = block.map((o) => ({
        key: o.key,
        label: o.label,
        ...(o.description ? { description: o.description } : {}),
        selected: o.selected,
      }));
      const allowOther =
        ALLOW_OTHER_FOOTER_RE.test(tailJoined) ||
        options.some((o) => ALLOW_OTHER_OPTION_RE.test(`${o.label} ${o.description ?? ""}`));
      return { options, allowOther };
    }
  }

  // 2) Unnumbered cursor-highlighted choice menu (e.g. "> Yes, I trust this folder" / "  No, exit")
  const detected = detectPermissionPromptStyle(visibleText, agent);
  if (detected.cursorOptions.length >= 2 && detected.cursorOptions.length <= MAX_OPTIONS) {
    const options: PromptOption[] = detected.cursorOptions.map((o, idx) => ({
      key: String(idx + 1),
      label: cleanOptionText(o.label, MAX_OPTION_LABEL_CHARS),
      selected: o.highlighted,
    }));
    const allowOther =
      ALLOW_OTHER_FOOTER_RE.test(tailJoined) ||
      options.some((o) => ALLOW_OTHER_OPTION_RE.test(o.label));
    return { options, allowOther };
  }

  // 3) Bulleted choice menu when paired with a prompt header or footer hint
  if (hasHeaderOrFooter) {
    const bulleted: Array<{ label: string; selected: boolean; lineIndex: number }> = [];
    for (let i = 0; i < tail.length; i++) {
      const m = BULLET_OPTION_RE.exec(tail[i]!);
      if (!m) continue;
      bulleted.push({
        label: cleanOptionText(m[2]!, MAX_OPTION_LABEL_CHARS),
        selected: m[1] === "●",
        lineIndex: i,
      });
    }
    if (bulleted.length >= 2 && bulleted.length <= MAX_OPTIONS) {
      const block: typeof bulleted = [];
      let lastIdx = bulleted[bulleted.length - 1]!.lineIndex;
      for (let i = bulleted.length - 1; i >= 0; i--) {
        const b = bulleted[i]!;
        if (lastIdx - b.lineIndex <= 2) {
          block.unshift(b);
          lastIdx = b.lineIndex;
        } else {
          break;
        }
      }
      if (block.length >= 2) {
        const options: PromptOption[] = block.map((o, idx) => ({
          key: String(idx + 1),
          label: o.label,
          selected: o.selected,
        }));
        const allowOther =
          ALLOW_OTHER_FOOTER_RE.test(tailJoined) ||
          options.some((o) => ALLOW_OTHER_OPTION_RE.test(o.label));
        return { options, allowOther };
      }
    }
  }

  // 4) Explicit [y/N] or [y/n/a] confirmation prompts
  const ynMatch = YN_MATCH_RE.exec(tailJoined);
  if (ynMatch) {
    const yCh = ynMatch[1] ?? ynMatch[4] ?? "y";
    const nCh = ynMatch[2] ?? ynMatch[5] ?? "n";
    const aCh = ynMatch[3] ?? ynMatch[6] ?? "";
    const options: PromptOption[] = [
      { key: "y", label: "Yes", selected: yCh === "Y" },
      { key: "n", label: "No", selected: nCh === "N" },
    ];
    if (aCh) {
      options.push({ key: "a", label: "Always", selected: aCh === "A" });
    }
    return { options, allowOther: true };
  }

  return { options: [], allowOther: true };
}

/**
 * Translate a structured `action: "option"` + `optionKey` against the live visible pane screen
 * into an exact, validated Herdr key sequence. Refuses invalid or out-of-range keys fail-closed.
 */
export function resolveOptionSelection(input: {
  readonly optionKey: string;
  readonly visibleText: string;
  readonly agent?: AgentKind;
  readonly parsedOptions?: ReadonlyArray<PromptOption>;
}): PermissionInputPlan {
  const key = typeof input.optionKey === "string" ? input.optionKey.trim() : "";
  if (!SAFE_OPTION_KEY_RE.test(key)) {
    return {
      ok: false,
      error: "optionKey must be a single alphanumeric menu key (1-9 or a-z)",
    };
  }

  const detected = detectPermissionPromptStyle(input.visibleText, input.agent);
  if (!detected.hasVisiblePrompt) {
    return {
      ok: false,
      error: NO_VISIBLE_PERMISSION_PROMPT_ERROR,
    };
  }
  const lower = key.toLowerCase();

  // Numbered interactive TUI menu
  if (detected.numberedOptions.length >= 2) {
    if (/^[1-9]$/.test(key)) {
      const matched = detected.numberedOptions.find((o) => o.num === key);
      if (!matched) {
        return {
          ok: false,
          error: `Option '${key}' is not available in the current prompt menu.`,
        };
      }
      return {
        ok: true,
        mode: "tui_option",
        text: "",
        keys: buildNumberedOptionKeys(detected.numberedOptions, matched),
      };
    }

    // Match explicit shortcut suffix like "(y)" or "(p)" on a numbered option
    const shortcutRe = new RegExp(`\\(${lower}\\)\\s*$`, "i");
    const shortcutOpt = detected.numberedOptions.find((o) => shortcutRe.test(o.label));
    if (shortcutOpt?.num) {
      return {
        ok: true,
        mode: "tui_option",
        text: "",
        keys: buildNumberedOptionKeys(detected.numberedOptions, shortcutOpt),
      };
    }
    if (lower === "n") {
      const fileReviewReject = resolveEscDisabledRejectKeys(input.visibleText, detected);
      if (fileReviewReject) return fileReviewReject.ok ? { ...fileReviewReject, mode: "tui_option" } : fileReviewReject;
      if (detected.hasEscCancelHint) return { ok: true, mode: "tui_option", text: "", keys: ["esc"] };
    }
    return {
      ok: false,
      error: `Option '${key}' does not match any choice in the current numbered menu.`,
    };
  }

  // Unnumbered cursor-highlighted TUI menu -> navigate with up/down + enter
  if (detected.cursorOptions.length >= 2) {
    if (!/^[1-9]$/.test(key)) {
      return {
        ok: false,
        error: `Cursor menu requires a numeric optionKey (1-${detected.cursorOptions.length}).`,
      };
    }
    const targetIdx = Number(key) - 1;
    if (targetIdx < 0 || targetIdx >= detected.cursorOptions.length) {
      return {
        ok: false,
        error: `Option '${key}' is out of range for the current menu.`,
      };
    }
    const curIdx = detected.cursorOptions.findIndex((o) => o.highlighted);
    if (curIdx < 0) {
      return {
        ok: false,
        error: "Could not determine active cursor position in prompt menu.",
      };
    }
    const delta = targetIdx - curIdx;
    const nav: TerminalAllowedKey[] =
      delta > 0
        ? Array<TerminalAllowedKey>(delta).fill("down")
        : delta < 0
        ? Array<TerminalAllowedKey>(-delta).fill("up")
        : [];
    return { ok: true, mode: "tui_option", text: "", keys: [...nav, "enter"] };
  }

  // [y/N] or [y/n/a] prompt
  if (detected.style === "yn_prompt") {
    if (lower === "y") {
      return { ok: true, mode: "yn_option", text: "", keys: ["y", "enter"] };
    }
    if (lower === "n") {
      return { ok: true, mode: "yn_option", text: "", keys: ["n", "enter"] };
    }
    if (lower === "a" && detected.hasAlwaysChar) {
      return { ok: true, mode: "yn_option", text: "a", keys: ["enter"] };
    }
    return {
      ok: false,
      error: `Option '${key}' is not valid for this confirmation prompt.`,
    };
  }

  return {
    ok: false,
    error: `Option '${key}' could not be matched to a live choice menu.`,
  };
}

/**
 * Normalize structured `action` + `text`/`optionKey` onto either `optionKey` or semantic `responseText`.
 */
export function normalizePermissionActionPayload(input: {
  readonly action?: PermissionAction;
  readonly optionKey?: string;
  readonly text?: string;
  readonly responseText?: string;
}):
  | { readonly kind: "option"; readonly optionKey: string }
  | { readonly kind: "semantic"; readonly responseText: string }
  | { readonly kind: "error"; readonly error: string } {
  if (!input.action) {
    return { kind: "semantic", responseText: input.responseText ?? "" };
  }
  switch (input.action) {
    case "allow":
      return { kind: "semantic", responseText: "allow_once" };
    case "always":
      return { kind: "semantic", responseText: "allow_always" };
    case "deny":
      return { kind: "semantic", responseText: "deny" };
    case "reply": {
      const reply = (input.text ?? input.responseText ?? "").trim();
      if (!reply) {
        return { kind: "error", error: "text is required when action is 'reply'" };
      }
      return { kind: "semantic", responseText: reply };
    }
    case "option": {
      const key = typeof input.optionKey === "string" ? input.optionKey.trim() : "";
      if (!SAFE_OPTION_KEY_RE.test(key)) {
        return { kind: "error", error: "valid single-character optionKey is required when action is 'option'" };
      }
      return { kind: "option", optionKey: key };
    }
  }
}

const PURE_NAV_KEYS = new Set<TerminalAllowedKey>(["up", "down", "left", "right"]);

/**
 * Determine whether a resolved permission input plan selects a standing "Always allow" option
 * on the live visible screen (across semantic tokens, digit choices, optionKey selections,
 * custom text, and explicit key sequences). Fails closed when the prompt is a menu or [y/n/a]
 * prompt and the target option cannot be proven non-always.
 */
export function planSelectsAlwaysOption(
  plan: PermissionInputPlan,
  visibleText: string,
  agent?: AgentKind
): boolean {
  if (!plan.ok) return false;
  if (plan.mode === "tui_allow_always" || plan.mode === "yn_always") return true;
  if (
    plan.mode === "tui_deny" ||
    plan.mode === "yn_deny" ||
    plan.mode === "raw_n" ||
    plan.mode === "tui_allow_once" ||
    plan.mode === "yn_approve" ||
    plan.mode === "raw_y"
  ) {
    return false;
  }

  const detected = detectPermissionPromptStyle(visibleText, agent);
  const trimmedText = plan.text.trim().toLowerCase();

  if (plan.mode === "yn_option" || plan.mode === "custom_text") {
    if (trimmedText === "a" || isAlwaysPermissionResponseText(trimmedText)) return true;
    if (plan.mode === "custom_text" && detected.style === "yn_prompt" && detected.hasAlwaysChar) {
      return true;
    }
    return false;
  }

  // tui_choice, tui_option, explicit_keys
  if (plan.keys.length > 0 && plan.keys.every((k) => PURE_NAV_KEYS.has(k) || k === "esc")) {
    return false;
  }
  if (trimmedText === "a" || isAlwaysPermissionResponseText(trimmedText)) {
    return true;
  }

  if (detected.style === "yn_prompt") {
    if (
      plan.keys.length > 0 &&
      (plan.keys[0] === "y" || plan.keys[0] === "n") &&
      plan.keys.every((k) => k === "y" || k === "n" || k === "enter")
    ) {
      return false;
    }
    return detected.hasAlwaysChar;
  }

  // Direct digit key selection (e.g. ["2"] or ["2", "enter"])
  if (
    (plan.keys.length === 1 || (plan.keys.length === 2 && plan.keys[1] === "enter")) &&
    /^[1-9]$/.test(plan.keys[0] ?? "")
  ) {
    const digit = plan.keys[0]!;
    if (detected.numberedOptions.length > 0) {
      const opt = detected.numberedOptions.find((o) => o.num === digit);
      return opt ? isAlwaysOptionLabel(opt.label) : true;
    }
    if (detected.cursorOptions.length > 0) {
      const idx = Number(digit) - 1;
      const opt = detected.cursorOptions[idx];
      return opt ? isAlwaysOptionLabel(opt.label) : true;
    }
    return true;
  }

  // Cursor navigation + confirm (e.g. ["down", "enter"] or ["enter"])
  if (
    plan.keys.length >= 1 &&
    plan.keys[plan.keys.length - 1] === "enter" &&
    plan.keys.slice(0, -1).every((k) => k === "up" || k === "down")
  ) {
    const options =
      detected.numberedOptions.length > 0 ? detected.numberedOptions : detected.cursorOptions;
    const curIdx = options.findIndex((o) => o.highlighted);
    if (curIdx < 0) return true;
    let idx = curIdx;
    for (const k of plan.keys.slice(0, -1)) {
      idx += k === "down" ? 1 : -1;
      if (idx < 0 || idx >= options.length) {
        // Boundary clamping vs wrap-around is TUI-dependent; fail closed on any overshoot.
        return true;
      }
    }
    const target = options[idx];
    return target ? isAlwaysOptionLabel(target.label) : true;
  }

  // Fail closed on unidentifiable approving explicit key sequences
  return true;
}
