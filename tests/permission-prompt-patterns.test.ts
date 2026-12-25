import { describe, expect, it } from "vitest";
import {
  APPROVAL_HEADER_RE,
  detectPermissionPromptStyle,
  extractStructuredPromptOptions,
  extractVisiblePermissionSnippet,
  MENU_HEADER_RE,
  resolveOptionSelection,
} from "@desk-v2/server";

const APPROVAL_HEADERS = [
  "Requesting permission for: npm install",
  "Would you like to run the following command?",
  "Do you want to proceed?",
  "Run this command?",
  "Allow command?",
  "Allow access to ~/Code/app?",
  "Do you trust the files in this folder?",
  "Trust this folder?",
  "Trust this workspace?",
  'MCP server "docs" requests your input',
  "Waiting for user confirmation",
  "Accept this file edit?",
  "Allow creation of this file?",
  "Grant requested permission?",
];

/** Headers only when a menu sits beside them. */
const MENU_ONLY_HEADERS = [
  "Bash command",
  "Hook PreToolUse:Bash requires confirmation for this command:",
  "Confirmation required: heredoc with python3",
  "Would you like to proceed?",
  "How would you like to continue?",
  "Choose an option",
  "Select an option",
];

const ORDINARY_LINES = [
  "I ran the bash command and it passed.",
  "The proceeds were allowed for in the budget.",
  "Tell me what you would like changed.",
  "Updated the permission tests.",
];

/** Only a recognized header makes the options parser accept a bulleted list as a menu. */
const bulletMenu = (header: string) => [header, "○ First choice", "● Second choice"].join("\n");

const cursorMenu = (header: string) => [`  ${header}`, "  Yes, continue", "❯ No, exit"].join("\n");

describe("shared permission prompt patterns", () => {
  it.each(APPROVAL_HEADERS)("both modules recognize the approval header: %s", (header) => {
    expect(APPROVAL_HEADER_RE.test(header)).toBe(true);
    expect(MENU_HEADER_RE.test(header)).toBe(true);
    // permissionKeys: the header alone means a prompt is live
    expect(detectPermissionPromptStyle(header).hasVisiblePrompt).toBe(true);
    // permissionOptions: the header turns the bullets into choices
    expect(extractStructuredPromptOptions(bulletMenu(header)).options.map((o) => o.label)).toEqual([
      "First choice",
      "Second choice",
    ]);
  });

  it.each(MENU_ONLY_HEADERS)("treats as a header only beside a menu: %s", (header) => {
    expect(MENU_HEADER_RE.test(header)).toBe(true);
    expect(APPROVAL_HEADER_RE.test(header)).toBe(false);
    expect(detectPermissionPromptStyle(header, "claude").hasVisiblePrompt).toBe(false);
    expect(extractStructuredPromptOptions(bulletMenu(header)).options).toHaveLength(2);
  });

  it.each(ORDINARY_LINES)("neither module takes ordinary text for a header: %s", (line) => {
    expect(MENU_HEADER_RE.test(line)).toBe(false);
    expect(detectPermissionPromptStyle(line, "claude").hasVisiblePrompt).toBe(false);
    expect(extractStructuredPromptOptions(bulletMenu(line)).options).toEqual([]);
  });

  it.each([...APPROVAL_HEADERS, ...MENU_ONLY_HEADERS])(
    "never counts an indented header as a cursor-menu choice: %s",
    (header) => {
      const screen = cursorMenu(header);
      expect(detectPermissionPromptStyle(screen, "claude").cursorOptions.map((o) => o.label)).toEqual([
        "Yes, continue",
        "No, exit",
      ]);
      expect(extractStructuredPromptOptions(screen, "claude").options.map((o) => [o.key, o.label])).toEqual([
        ["1", "Yes, continue"],
        ["2", "No, exit"],
      ]);
      expect(resolveOptionSelection({ optionKey: "1", visibleText: screen, agent: "claude" })).toMatchObject({
        ok: true,
        keys: ["up", "enter"],
      });
    }
  );

  it("keeps outer tool headers as snippet starts without treating them as live prompts", () => {
    const screen = ["older output", "Edit file", "  src/app.ts", "Do you want to proceed?", "❯ 1. Yes", "  2. No"];
    expect(extractVisiblePermissionSnippet(screen.join("\n"), "fallback").split("\n")[0]).toBe("Edit file");
    expect(MENU_HEADER_RE.test("Edit file")).toBe(false);
    expect(detectPermissionPromptStyle("Edit file", "claude").hasVisiblePrompt).toBe(false);
  });
});
