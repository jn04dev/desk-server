import { describe, expect, it } from "vitest";
import { isPrivatePath } from "@desk-v2/server";

// Made-up paths only: nothing here exists on disk or names a real account.
const VAULT = "/nonexistent-desk-test/Vault";
const USER_DIR = "/nonexistent-desk-test/alice";

describe("default sealed folders", () => {
  it.each([
    `${VAULT}/05 Health/labs.pdf`,
    `${VAULT}/04 Tax/2026.pdf`,
    `${VAULT}/04_Taxes/2026.pdf`,
    `${VAULT}/06 Compensation`,
    `${VAULT}/06. Payroll/run.csv`,
    `${VAULT}/2026-12-20 Tax/return.md`,
    `${VAULT}/07 Personal Finance/sheet.xlsx`,
    `${VAULT}/07 - Personal Finances/sheet.xlsx`,
    `${VAULT}/Personal Finance/sheet.xlsx`,
    `${VAULT}/personal-finance/sheet.xlsx`,
    `${VAULT}/personal_finance`,
    `${VAULT}/Health`,
    "05 Health/labs.pdf",
    "C:\\Vault\\05 Health\\labs.pdf",
  ])("seals the personal folder in %s", (p) => {
    expect(isPrivatePath(p)).toBe(true);
  });

  it.each([
    `${USER_DIR}/.m365-tokens/mail.json`,
    `${USER_DIR}/.example-m365/mail.json`,
    `${USER_DIR}/.example-m365`,
    `${USER_DIR}/.Example_Org-M365.bak/mail.json`,
    `${USER_DIR}/.m365/mail.json`,
    `${USER_DIR}/.ssh/config`,
    `${USER_DIR}/Library/Keychains/login`,
  ])("seals the credential folder in %s", (p) => {
    expect(isPrivatePath(p)).toBe(true);
  });

  it.each([
    "/repo/src/healthcheck.ts",
    "/repo/src/syntax.ts",
    "/repo/src/taxonomies/index.ts",
    "/repo/src/05 healthcheck/index.ts",
    "/repo/src/04-taxonomy/index.ts",
    "/repo/src/health-probe/index.ts",
    "/repo/src/v2health/index.ts",
    "/repo/src/personal-finance-app/index.ts",
    "/repo/docs/m365-connect/setup.md",
    "/repo/docs/example-m365/setup.md",
    "/repo/06 Work Projects/aurora",
  ])("leaves the ordinary path %s open", (p) => {
    expect(isPrivatePath(p)).toBe(false);
  });
});
