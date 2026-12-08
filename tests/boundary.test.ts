import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

describe("Architecture boundary guards (Lean Backend-Only Daemon)", () => {
  it("apps/web and packages/client-core are retired and absent from the repository", () => {
    expect(fs.existsSync(path.join(ROOT, "apps/web"))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, "packages/client-core"))).toBe(false);
  });

  it("packages/schema has zero React, Node-only, or Whiteboard imports/files", () => {
    const files = walkFiles(path.join(ROOT, "packages/schema/src")).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const rel = path.relative(ROOT, file);
      expect(rel.toLowerCase(), `${rel} must not contain whiteboard schema`).not.toContain("whiteboard");
      expect(text, `${rel} must not import react`).not.toMatch(/from\s+["']react/);
      expect(text, `${rel} must not import node:*`).not.toMatch(/from\s+["']node:/);
    }
  });

  it("packages/server has zero React imports, zero Whiteboard modules/routes, and clean adminPage copy", () => {
    const files = walkFiles(path.join(ROOT, "packages/server/src")).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const rel = path.relative(ROOT, file);
      expect(rel.toLowerCase(), `${rel} must not contain whiteboard module`).not.toContain("whiteboard");
      expect(text, `${rel} must not import react`).not.toMatch(/from\s+["']react/);
      expect(text, `${rel} must not register /api/whiteboard`).not.toContain("/api/whiteboard");
    }

    const emojiRx = /\p{Extended_Pictographic}/u;
    for (const adminFile of [
      "packages/server/src/http/adminPage.ts",
      "packages/server/src/http/adminPageClient.ts",
    ]) {
      const adminSrc = fs.readFileSync(path.join(ROOT, adminFile), "utf8");
      expect(adminSrc, `${adminFile} must not contain em-dashes`).not.toContain("\u2014");
      expect(adminSrc, `${adminFile} must not use emojis in UI chrome`).not.toMatch(emojiRx);
    }
  });
});
