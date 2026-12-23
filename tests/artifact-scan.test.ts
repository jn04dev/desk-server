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
    const privacyResolved = vi.spyOn(fs.realpathSync, "native");
    const resolved = vi.spyOn(fs, "realpathSync");
    expect(names()).toEqual(["doc-99.md", "doc-98.md", "doc-97.md", "doc-96.md"]);
    // Privacy check: the folder twice (as given, resolved) plus the four listed files.
    expect(privacyResolved.mock.calls.length).toBeLessThanOrEqual(6);
    // Containment check: the folder once plus every listed file, and none of the other 96.
    const listed = resolved.mock.calls.map(([p]) => path.basename(String(p))).filter((n) => n.endsWith(".md"));
    expect(listed).toEqual(["doc-99.md", "doc-98.md", "doc-97.md", "doc-96.md"]);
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

  describe("when a folder above the root is swapped for a link while the scan runs", () => {
    /** `parent/project` holds the shown files; `elsewhere/project` holds same-named ones that are not. */
    const setUp = (elsewhere: string) => {
      const parent = path.join(base, "parent");
      root = path.join(parent, "project");
      write("report.md", 1_700_000_100);
      write("report.md", 1_700_000_900, path.join(base, elsewhere, "project"));
      fs.appendFileSync(path.join(base, elsewhere, "project/report.md"), "not for display\n");
      const swap = () => {
        fs.renameSync(parent, path.join(base, "parked"));
        fs.symlinkSync(path.join(base, elsewhere), parent);
      };
      const swapBack = () => {
        fs.unlinkSync(parent);
        fs.renameSync(path.join(base, "parked"), parent);
      };
      return { swap, swapBack };
    };
    const listThen = (after: () => void) => {
      const real = fs.readdirSync;
      vi.spyOn(fs, "readdirSync").mockImplementationOnce(((...args: Parameters<typeof fs.readdirSync>) => {
        const entries = real(...args);
        after();
        return entries;
      }) as typeof fs.readdirSync);
    };

    it.each(["health", "other"])("publishes nothing from the folder it now leads to (%s)", (elsewhere) => {
      const { swap } = setUp(elsewhere);
      expect(names()).toEqual(["report.md"]);
      listThen(swap);
      expect(scanDirectoryArtifacts(root, "space", false)).toEqual([]);
    });

    it("publishes nothing when the swap is undone before the file is resolved", () => {
      const { swap, swapBack } = setUp("health");
      listThen(swap);
      const real = fs.realpathSync;
      const spy = vi.spyOn(fs, "realpathSync").mockImplementation(((p: string) => {
        if (p.endsWith("report.md")) swapBack();
        return real(p);
      }) as typeof fs.realpathSync);
      Object.assign(spy, { native: real.native });
      // The resolved path is fine again, but it is not the file whose date and size were read.
      expect(scanDirectoryArtifacts(root, "space", false)).toEqual([]);
    });
  });

  it("moves an old file up as soon as it is edited in place", () => {
    for (let i = 0; i < 6; i++) write(`doc-${i}.md`, 1_700_000_000 + i);
    expect(names(2)).toEqual(["doc-5.md", "doc-4.md"]);
    fs.appendFileSync(path.join(root, "doc-0.md"), "edited\n");
    expect(names(2)).toEqual(["doc-0.md", "doc-5.md"]);
  });
});
