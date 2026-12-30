import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MasterFileEntry } from "@desk-v2/schema";
import { makeMasterFileWorld } from "./support/masterFileWorld.js";
import { PROJECT, writeRegistry } from "./support/projectRegistryKit.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
});

const makeWorld = () => {
  const w = makeMasterFileWorld(cleanups);
  return { ...w, registryFile: path.join(w.stateDir, "projects.json") };
};

const names = (items: ReadonlyArray<MasterFileEntry>) => items.map((i) => i.name);
const listed = (items: ReadonlyArray<MasterFileEntry>) => Object.fromEntries(items.map((i) => [i.name, i.project]));

describe("File Map with the project registry", () => {
  it("skips what the registry excludes, in every root", async () => {
    const w = makeWorld();
    writeRegistry(w.registryFile, { excludePatterns: ["*-shots*", "screenshots/", "*-wt/", "evidence/", "keep/out/"] });
    w.write(path.join(w.scratch, "run-shots-red", "a.png"));
    w.write(path.join(w.scratch, "p", "page-shots-1.png"));
    w.write(path.join(w.scratch, "p", "Screenshots", "b.png"));
    w.write(path.join(w.scratch, "q", "screenshots.md")); // the trailing slash means folders only
    w.write(path.join(w.scratch, "p", "lane-wt", "c.md"));
    w.write(path.join(w.work, "p", "evidence", "d.md"));
    w.write(path.join(w.work, "p", "keep", "out", "e.md"));
    w.write(path.join(w.work, "p", "out", "kept-out.md"));
    w.write(path.join(w.work, "p", "evidence.md"));
    w.write(path.join(w.scratch, "p", "node_modules", "f.md"));

    expect(names((await w.service().query()).items).sort()).toEqual(["evidence.md", "kept-out.md", "screenshots.md"]);
  });

  it("groups files under the project that claims them, and leaves the others as before", async () => {
    const w = makeWorld();
    writeRegistry(w.registryFile, { projects: [PROJECT] });
    w.write(path.join(w.work, "garden-shed", "spec.md"));
    w.write(path.join(w.mgh, "03 Projects", "Garden Shed", "deck.pptx"));
    w.write(path.join(w.mgh, "03 Projects", "Other", "other.pptx"));
    w.write(path.join(w.work, "garden-shed-old", "old.md"));
    w.write(path.join(w.scratch, "shed-review-2026-12-20", "index.html"));
    w.write(path.join(w.scratch, "garden-shed.pdf"));
    w.write(path.join(w.dev, "archive", "shed-render-2026-11-02", "render.html"));
    w.write(path.join(w.scratch, "closings-2026-11-02", "shed-closing.md"));

    const res = await w.service().query();
    expect(listed(res.items)).toEqual({
      "spec.md": "Garden Shed",
      "deck.pptx": "Garden Shed",
      "index.html": "Garden Shed",
      "garden-shed.pdf": "Garden Shed",
      "render.html": "Garden Shed",
      "other.pptx": "MGH/Projects",
      "old.md": "garden-shed-old",
      "shed-closing.md": "closings",
    });
    expect(res.projects.find((p) => p.name === "Garden Shed")?.count).toBe(5);
    expect((await w.service().query({ project: "garden shed" })).totalCount).toBe(5);
  });

  it("gives the longest vault path the file", async () => {
    const w = makeWorld();
    writeRegistry(w.registryFile, {
      projects: [
        { id: "all", name: "All Work", vaultPaths: ["06 Work Projects"] },
        { id: "tools", name: "Tools", vaultPaths: ["06 work projects/TOOLS/"] },
      ],
    });
    w.write(path.join(w.work, "tools", "a.md"));
    w.write(path.join(w.work, "bakery", "b.md"));
    expect(listed((await w.service().query()).items)).toEqual({ "a.md": "Tools", "b.md": "All Work" });
  });

  it("never lets a registry name unseal a file", async () => {
    const w = makeWorld();
    writeRegistry(w.registryFile, {
      projects: [{ id: "n", name: "Numbers", scratchPatterns: ["tax-*"], vaultPaths: ["06 Work Projects/Health"] }],
    });
    // Sealed by the folder's project name ("tax"), not by its path.
    const sealed = w.write(path.join(w.scratch, "tax-wt", "a.md"));
    w.write(path.join(w.work, "Health", "b.md"));
    w.write(path.join(w.scratch, "tax-lab-notes", "c.md"));
    const service = w.service();
    expect(names((await service.query()).items)).toEqual(["c.md"]);
    expect(await service.addPin({ targetType: "file", target: sealed })).toMatchObject({ ok: false, status: 403 });
  });

  it("rebuilds on the next query after the registry changed", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "shed-a", "a.md"));
    w.write(path.join(w.scratch, "evidence", "b.md"));
    const service = w.service();
    expect((await service.query()).totalCount).toBe(2);

    writeRegistry(w.registryFile, { excludePatterns: ["evidence/"], projects: [PROJECT] });
    expect(listed((await service.query()).items)).toEqual({ "a.md": "Garden Shed" });

    writeRegistry(w.registryFile, {}, 1);
    expect(listed((await service.query()).items)).toEqual({ "a.md": "shed-a", "b.md": "evidence" });
  });

  it("applies a new registry to the files kept from a root that ran out of time", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "shed-a", "a.md"));
    w.write(path.join(w.scratch, "evidence", "b.md"));
    const service = w.service({ limits: { rootBudgetMs: 500 } });
    expect((await service.query()).totalCount).toBe(2);
    // From now on the scratch folder never finishes listing, so its files are the ones kept from before.
    const real = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
    let letGo = () => {};
    const hung = new Promise<unknown>((resolve) => (letGo = () => resolve([])));
    vi.spyOn(fs.promises, "readdir").mockImplementation(((target: unknown, options: unknown) =>
      target === w.scratch ? hung : real(target, options)) as never);
    cleanups.push(() => letGo());
    writeRegistry(w.registryFile, { excludePatterns: ["evidence/"], projects: [PROJECT] });
    const res = await service.query();
    expect(res.partialRoots).toContain(w.scratch);
    expect(listed(res.items)).toEqual({ "a.md": "Garden Shed" });
  });

  it("keeps a project pin that was made under the folder's old name", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "shed-a", "a.md"), 20);
    const service = w.service();
    await service.addPin({ targetType: "project", target: "shed-a" });
    writeRegistry(w.registryFile, { projects: [PROJECT] });
    expect((await service.query()).items[0]).toMatchObject({ project: "Garden Shed", pinned: true, pinKind: "project" });
    expect((await service.query({ project: "shed-a" })).totalCount).toBe(1);
  });
});

describe("balanced default view", () => {
  /** A busy scratch run with the newest files, and two quiet Vault projects. */
  const flooded = () => {
    const w = makeWorld();
    for (let i = 0; i < 40; i++) w.write(path.join(w.scratch, "busy-run", `busy-${i}.md`), 1 + i / 100);
    for (let i = 0; i < 8; i++) w.write(path.join(w.work, "tools", `tool-${i}.md`), 30 + i);
    for (let i = 0; i < 3; i++) w.write(path.join(w.work, "bakery", `bread-${i}.md`), 60 + i);
    for (let i = 0; i < 6; i++) w.write(path.join(w.scratch, "side", `side-${i}.md`), 10 + i);
    return w;
  };
  const perProject = (items: ReadonlyArray<MasterFileEntry>) =>
    items.reduce<Record<string, number>>((all, i) => ({ ...all, [i.project]: (all[i.project] ?? 0) + 1 }), {});

  it("gives every project a share, Vault and registered projects first, newest first inside each", async () => {
    const w = flooded();
    const res = await w.service().query({ limit: 12 });
    // A Vault project has its 5 newest before a raw folder has its second.
    expect(perProject(res.items)).toEqual({ "tools": 6, bakery: 3, "busy-run": 2, side: 1 });
    expect(res.totalCount).toBe(57);
    expect(names(res.items).filter((n) => n.startsWith("tool-"))).toEqual(
      ["tool-0.md", "tool-1.md", "tool-2.md", "tool-3.md", "tool-4.md", "tool-5.md"]
    );
    // What was chosen is still listed newest first.
    expect(res.items.map((i) => i.mtimeMs)).toEqual([...res.items.map((i) => i.mtimeMs)].sort((a, b) => b - a));
  });

  it("fills the whole limit when the small projects run out", async () => {
    const res = await flooded().service().query({ limit: 50 });
    expect(res.items).toHaveLength(50);
    expect(perProject(res.items)).toMatchObject({ "tools": 8, bakery: 3, side: 6, "busy-run": 33 });
  });

  it("puts pinned files first whatever their project", async () => {
    const w = flooded();
    const service = w.service();
    await service.addPin({ targetType: "file", target: path.join(w.scratch, "busy-run", "busy-39.md") });
    const res = await service.query({ limit: 4 });
    expect(res.items[0]).toMatchObject({ name: "busy-39.md", bucket: "pinned" });
    expect(res.items).toHaveLength(4);
  });

  it("gives a registered scratch project the same standing as a Vault one", async () => {
    const w = flooded();
    writeRegistry(w.registryFile, { projects: [{ id: "s", name: "Side", scratchPatterns: ["side"] }] });
    const res = await w.service().query({ limit: 12 });
    expect(perProject(res.items)["Side"]).toBeGreaterThanOrEqual(4);
  });

  it("stays pinned-then-newest when a project or a search is asked for", async () => {
    const w = flooded();
    const service = w.service();
    const newest = ["busy-0.md", "busy-1.md", "busy-2.md"];
    expect(names((await service.query({ q: "md", limit: 3 })).items)).toEqual(newest);
    expect(names((await service.query({ project: "busy-run", limit: 3 })).items)).toEqual(newest);
    // A kind alone is still the plain view.
    expect(perProject((await service.query({ kind: "markdown", limit: 12 })).items)).toMatchObject({ "tools": 6 });
  });
});
