import { describe, expect, it } from "vitest";
import { isHookHintPrivate, type PendingHookApprovalHint } from "@desk-v2/server";

// Made-up paths only: nothing here exists on disk or names a real account.
const VAULT = "/nonexistent-desk-test/Vault";
const USER_DIR = "/nonexistent-desk-test/alice";

const sealed = (command: string): boolean => {
  const hint: PendingHookApprovalHint = {
    paneId: "w1A:p1",
    workspaceId: "w1A",
    confirmTag: "",
    toolName: "Bash",
    command,
    reason: "",
    cwd: "",
    isPrivate: false,
    app: "claude",
    createdAt: 0,
    filePath: "",
  };
  return isHookHintPrivate(hint, {});
};

describe("sealed paths in hook approval commands", () => {
  it.each([
    `cat '${VAULT}/05 Health/labs.pdf'`,
    `cat "${VAULT}/05 Health/labs.pdf"`,
    `cat ${VAULT}/05\\ Health/labs.pdf`,
    `ls '${VAULT}/05 Health'`,
    `ls ${VAULT}/05\\ Health -la`,
    `ls "${VAULT}/2025/05 Health"`,
    `ls ${VAULT}/04_Tax`,
    `ls ${VAULT}/06.Payroll/run.csv`,
    `ls "${VAULT}/2026-12-20 Tax"`,
    `open '${VAULT}/07 Personal Finance/sheet.xlsx'`,
    `open "${VAULT}/07 - Personal Finances"`,
    `open '${VAULT}/Personal Finance'`,
    `open ${VAULT}/Personal\\ Finance/sheet.xlsx`,
    `open ${VAULT}/personal_finance`,
    `open ${VAULT}/personal-finance/sheet.xlsx`,
    "cat 05_Health/labs.pdf",
    "cat '2025/05 Health/labs.pdf'",
    "cat 2025/05\\ Health/labs.pdf",
    "cat 2025/05_Health/labs.pdf",
    "cat 01/02/05-Health/labs.pdf",
    "ls '2025/05 Health'",
    "ls 2025/05\\ Health -la",
    "ls 2025/04_Tax",
    "open '2026/07 Personal Finance/sheet.xlsx'",
    "ls '2026/07 Personal Finance'",
    'ls "2026/07 Personal Finances" -la',
    "ls '2025/05 Health' -la",
    "cat '2025/05 Tax Returns/2025.pdf'",
    `ls '${VAULT}/FY 2026/07 Personal Finance'`,
    `ls '${VAULT}/FY 2026/05 Health'`,
    `cat '${VAULT}/FY 2026/05 Tax Returns/2025.pdf'`,
    `ls ${VAULT}/FY 2026/05 Health`,
    // Prose, but no different in form from the path above, so it is sealed as well.
    "keep the 24/7 health probe running",
    "ls 2025/Health",
    "cat 'Personal Finance/sheet.xlsx'",
    'type "C:\\Vault\\05 Health\\labs.pdf"',
    `cat ${VAULT}/Health/labs.pdf`,
  ])("seals the personal folder in %s", (command) => {
    expect(sealed(command)).toBe(true);
  });

  it.each([
    `cat ${USER_DIR}/.example-m365/mail.json`,
    `ls '${USER_DIR}/.example-m365'`,
    `ls ${USER_DIR}/.Example_Org-M365.bak`,
    "cat .m365/mail.json",
    `cat ${USER_DIR}/.m365-tokens/mail.json`,
    `cat ${USER_DIR}/.ssh/config`,
  ])("seals the credential folder in %s", (command) => {
    expect(sealed(command)).toBe(true);
  });

  it.each([
    "Run health probe?",
    "check tax rate",
    "Run 05 health checks",
    "review personal finance copy",
    "curl http://localhost:3000/health",
    "cat /repo/src/healthcheck.ts",
    "cat '/repo/src/05 healthcheck/index.ts'",
    "cat /repo/src/04-taxonomy/index.ts",
    "cat /repo/src/health-probe/index.ts",
    "cat /repo/src/personal-finance-app/index.ts",
    "cat /repo/docs/m365-connect/setup.md",
    "cat /repo/docs/example-m365/setup.md",
    "ls '/repo/06 Work Projects/aurora'",
  ])("leaves %s open", (command) => {
    expect(sealed(command)).toBe(false);
  });

  it("stays fast on long repetitive commands", () => {
    const started = performance.now();
    for (const unit of ["/1", "\\1", "/1 ", "1/", ".m365", " .m365", "/personal\\"]) {
      sealed(`${unit.repeat(Math.ceil(8192 / unit.length))}!`);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
