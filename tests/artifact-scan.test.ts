import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scanDirectoryArtifacts } from "../packages/server/src/adapters/herdrArtifacts.js";

describe("artifact folder scan", () => {
  let base: string;
  let root: string;
  const write = (name: string, mtimeSec: number, dir = root) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `# ${name}\n`);
    fs.utimesSync(file, mtimeSec, mtimeSec);
    return file;
  };
  const names = (maxCount = 4) =>
    scanDirectoryArtifacts(root, "space", false, maxCount).map((a) => a.preview.relativePath);

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-artifact-scan-")));
    root = path.join(base, "project");
    fs.mkdirSync(root);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("resolves and checks only the files it can list, however many the folder holds", () => {
    for (let i = 0; i < 100; i++) write(`doc-${i}.md`, 1_700_000_000 + i);
    const resolved = vi.spyOn(fs.realpathSync, "native");
    expect(names()).toEqual(["doc-99.md", "doc-98.md", "doc-97.md", "doc-96.md"]);
    // The folder twice (as given, resolved) plus the four listed files.
    expect(resolved.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it("skips private and escaping files and fills their places with older ones", () => {
    const outside = write("outside.md", 1_700_000_900, base);
    write("health/report.md", 1_700_000_800);
    write("sub/linked.md", 1_700_000_500);
    write("old.md", 1_700_000_100);
    write("new.md", 1_700_000_600);
    write("id_rsa.md", 1_700_000_700);
    fs.symlinkSync(outside, path.join(root, "escape.md"));
    fs.symlinkSync(path.join(root, "health/report.md"), path.join(root, "sealed.md"));
    fs.symlinkSync(path.join(root, "sub/linked.md"), path.join(root, "alias.md"));
    fs.symlinkSync(path.join(root, "nowhere.md"), path.join(root, "dangling.md"));
    fs.mkdirSync(path.join(root, "folder.md"));

    expect(names(3)).toEqual(["new.md", "alias.md", "old.md"]);
    const alias = scanDirectoryArtifacts(root, "space", false).find((a) => a.preview.relativePath === "alias.md");
    expect(alias?.realPath).toBe(path.join(root, "sub/linked.md"));
  });

  it("drops a listed file on the next scan once it, or a link's target, is swapped for a private one", () => {
    const secret = write("health/secret.md", 1_700_000_900, base);
    const plain = write("plain.md", 1_700_000_200);
    const target = write("sub/target.md", 1_700_000_100);
    fs.symlinkSync(target, path.join(root, "alias.md"));
    expect(names()).toEqual(["plain.md", "alias.md"]);

    // Swapping the link's target leaves the scanned folder's own mtime alone.
    fs.rmSync(target);
    fs.symlinkSync(secret, target);
    expect(names()).toEqual(["plain.md"]);

    fs.rmSync(plain);
    fs.symlinkSync(secret, plain);
    expect(names()).toEqual([]);
  });

  it("moves an old file up as soon as it is edited in place", () => {
    for (let i = 0; i < 6; i++) write(`doc-${i}.md`, 1_700_000_000 + i);
    expect(names(2)).toEqual(["doc-5.md", "doc-4.md"]);
    fs.appendFileSync(path.join(root, "doc-0.md"), "edited\n");
    expect(names(2)).toEqual(["doc-0.md", "doc-5.md"]);
  });
});
