import fs from "node:fs";
import path from "node:path";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectsResponse } from "@desk-v2/schema";
import { createMasterFilePolicy, createProjectRegistry, globMatches } from "@desk-v2/server";
import { makeMasterFileWorld } from "./support/masterFileWorld.js";
import { PROJECT, startIndexServer, writeRegistry } from "./support/projectRegistryKit.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const makeWorld = () => {
  const w = makeMasterFileWorld(cleanups);
  const file = path.join(w.stateDir, "projects.json");
  const registry = () => createProjectRegistry({ file, isSealed: createMasterFilePolicy().isSealed });
  return { ...w, file, registry };
};

describe("registry glob patterns", () => {
  it("matches a whole name, with * as the only wildcard and no regex", () => {
    const yes: Array<[string, string]> = [
      ["shed-*", "shed-review"],
      ["*-shots*", "run-shots-red"],
      ["Garden-Shed*", "garden-shed"],
      ["*", ""],
      ["a*b*c", "aXXbYYc"],
      ["a.(b)+", "a.(b)+"],
    ];
    const no: Array<[string, string]> = [
      ["shed-*", "my-shed-review"],
      ["shots", "shots-2"],
      ["a.c", "abc"],
      ["a?c", "abc"],
      ["a*b", "ac"],
    ];
    for (const [pattern, text] of yes) expect(globMatches(pattern, text), `${pattern} ${text}`).toBe(true);
    for (const [pattern, text] of no) expect(globMatches(pattern, text), `${pattern} ${text}`).toBe(false);
  });

  it("stays fast on a pattern that would stall a backtracking regex", () => {
    const started = performance.now();
    expect(globMatches(`${"*a".repeat(99)}*b`, "a".repeat(5_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("shared project registry", () => {
  it("is empty, without an error, when there is no file", () => {
    const loaded = makeWorld().registry().current();
    expect(loaded).toMatchObject({ stamp: "", projects: [] });
    expect(loaded.excludes(["shed-shots", "a.png"])).toBe(false);
    expect(loaded.projectFor({ layout: "scratch", folder: "scratch" }, ["shed-x", "a.md"])).toBeNull();
  });

  it("reads again only when the file changed", () => {
    const w = makeWorld();
    writeRegistry(w.file, { projects: [PROJECT] });
    const registry = w.registry();
    const first = registry.current();
    expect(registry.current()).toBe(first);
    expect(first.projects).toEqual([{ id: "garden-shed", name: "Garden Shed", linearProject: "shed-build" }]);

    writeRegistry(w.file, { projects: [{ ...PROJECT, name: "Shed" }] }, 1);
    const second = registry.current();
    expect(second.stamp).not.toBe(first.stamp);
    expect(second.projects.map((p) => p.name)).toEqual(["Shed"]);

    fs.rmSync(w.file);
    expect(registry.current()).toMatchObject({ stamp: "", projects: [] });
  });

  it("keeps the last good registry while the file is broken or oversized", () => {
    const w = makeWorld();
    writeRegistry(w.file, { projects: [PROJECT] });
    const registry = w.registry();
    expect(registry.current().projects).toHaveLength(1);
    for (const broken of ["{ half", JSON.stringify({ version: 2, projects: [] }), `{"version":1,"x":"${"a".repeat(300_000)}"}`]) {
      fs.writeFileSync(w.file, broken);
      expect(registry.current().projects).toHaveLength(1);
    }
    writeRegistry(w.file, { projects: [] }, 2);
    expect(registry.current().projects).toEqual([]);
    // A broken file that was never good is an empty registry.
    fs.writeFileSync(w.file, "nope");
    expect(w.registry().current().projects).toEqual([]);
  });

  it("refuses control characters, strips bidi, and drops entries that are malformed or unsafe", () => {
    const w = makeWorld();
    writeRegistry(w.file, {
      excludePatterns: ["shots\u0007", 7, "", "../x", "/abs", "ok-\u202eshots"],
      projects: [
        { id: "a", name: "Al\u202epha", vaultPaths: ["/etc", "../up", "06 Work Projects/alpha\u0000"] },
        { id: "b", name: "Be\u001bta" },
        { id: "c" },
        "nonsense",
        { id: "d", name: "Alpha" },
        { id: "a", name: "Other" },
        { id: "e", name: "Gamma", linearProject: "x\u0007" },
      ],
    });
    const loaded = w.registry().current();
    expect(loaded.projects).toEqual([{ id: "a", name: "Alpha", linearProject: null }]);
    expect(loaded.excludes(["ok-shots"])).toBe(true);
    expect(loaded.projectFor({ layout: "projects", folder: "06 Work Projects" }, ["alpha", "a.md"])).toBeNull();
  });

  it("reads a rule the same way once it is cleaned, and ignores case on the Dev shelves", () => {
    const w = makeWorld();
    writeRegistry(w.file, { excludePatterns: ["only-folders/\u202e"], projects: [PROJECT] });
    const loaded = w.registry().current();
    expect(loaded.excludes(["only-folders"], true)).toBe(true);
    expect(loaded.excludes(["only-folders"], false)).toBe(false);
    expect(loaded.projectFor({ layout: "dev", folder: "Dev" }, ["Parked", "shed-old", "a.md"])).toBe("Garden Shed");
  });

  it("ignores a project that names anything sealed", () => {
    const w = makeWorld();
    writeRegistry(w.file, {
      projects: [
        { id: "h", name: "Health" },
        { id: "w", name: "Wellbeing", vaultPaths: ["02 MGH/05 Health"] },
        { id: "t", name: "Ledger", linearProject: "tax-2026" },
        { id: "k", name: "Keys", vaultPaths: ["06 Work Projects/.ssh"] },
        PROJECT,
      ],
    });
    expect(w.registry().current().projects.map((p) => p.name)).toEqual(["Garden Shed"]);
  });

  it("tests a project's folders as the scan would see them", () => {
    const w = makeWorld();
    writeRegistry(path.join(w.stateDir, "projects.json"), {
      projects: [
        // Sealed by a pattern that needs a slash on both sides.
        { id: "x", name: "Client X", vaultPaths: ["06 Work Projects/client-x"] },
        // Sealed by a pattern that names the vault folder itself.
        { id: "y", name: "Client Y", vaultPaths: ["06 Work Projects/client-y"] },
        { id: "h", name: "Wellness", scratchPatterns: ["Health"] },
        { id: "d", name: "Wellness Drive", devPatterns: ["client-x"] },
        PROJECT,
      ],
    });
    const service = w.service({ privatePathPatterns: ["/client-x/", "/vault/06 Work Projects/client-y(/|$)"] });
    expect(service.registryProjects().map((p) => p.name)).toEqual(["Garden Shed"]);
  });

  it("tests a project's own names as folder names, and its patterns below their roots", () => {
    const w = makeWorld();
    writeRegistry(path.join(w.stateDir, "projects.json"), {
      projects: [
        // Each of the three names the API shows, sealed by a pattern that needs a slash on both sides.
        { id: "client-x", name: "Alpha" },
        { id: "a", name: "Client-X" },
        { id: "b", name: "Beta", linearProject: "client-x" },
        // Sealed by patterns that name a folder below the scratch root or a Dev shelf.
        { id: "s", name: "Gamma", scratchPatterns: ["client-s"] },
        { id: "d", name: "Delta", devPatterns: ["client-d"] },
        PROJECT,
      ],
    });
    const service = w.service({
      privatePathPatterns: ["/client-x/", "/scratch/client-s(/|$)", "/Dev/parked/client-d(/|$)"],
    });
    expect(service.registryProjects().map((p) => p.name)).toEqual(["Garden Shed"]);
  });

  it("still reads the other projects when a whole root is private", () => {
    const w = makeWorld();
    writeRegistry(path.join(w.stateDir, "projects.json"), { projects: [PROJECT] });
    const service = w.service({ privatePathPatterns: ["/Dev/"] });
    expect(service.registryProjects().map((p) => p.name)).toEqual(["Garden Shed"]);
  });
});

describe("GET /api/projects", () => {
  const registryWithPaths = { excludePatterns: ["*-shots*"], projects: [PROJECT] };

  it("names the projects, and never a path or a pattern", async () => {
    const w = makeWorld();
    writeRegistry(w.file, registryWithPaths);
    const { baseUrl } = await startIndexServer(cleanups, w.tmp, "local", w.service());
    const res = await fetch(`${baseUrl}/api/projects`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = (await res.json()) as ProjectsResponse;
    expect(body).toEqual({
      ok: true,
      version: 1,
      projects: [{ id: "garden-shed", name: "Garden Shed", linearProject: "shed-build" }],
    });
    expect(Schema.is(ProjectsResponse)(body)).toBe(true);
    expect((await fetch(`${baseUrl}/api/projects`, { method: "POST", headers: { Origin: baseUrl } })).status).toBe(404);
  });

  it("is for paired devices only on the remote port", async () => {
    const w = makeWorld();
    writeRegistry(w.file, registryWithPaths);
    const { baseUrl, store } = await startIndexServer(cleanups, w.tmp, "remote", w.service());
    const key = "native-bearer-key-1234567890abcdef";
    store.upsertDevice("dev-1", "Phone", key, Date.now() + 86_400_000);
    const tail = { "Tailscale-User-Login": "alice@example.com" };
    expect((await fetch(`${baseUrl}/api/projects`, { headers: tail })).status).toBeGreaterThanOrEqual(401);
    const paired = await fetch(`${baseUrl}/api/projects`, { headers: { ...tail, Authorization: `Bearer ${key}` } });
    expect(paired.status).toBe(200);
    const text = await paired.text();
    expect(text).toContain("Garden Shed");
    expect(text).not.toContain("06 Work Projects");
    expect(text).not.toContain("shed-*");
  });
});
