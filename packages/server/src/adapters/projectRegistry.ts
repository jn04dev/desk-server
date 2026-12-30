import fs from "node:fs";
import { Schema } from "effect";
import { ProjectRegistryFile, RegistryProject, type ProjectSummary } from "@desk-v2/schema";
import { debugCatch, refuseControlChars, stripBidi } from "../privacy.js";

/**
 * Reads the shared project registry (`projects.json`) and answers two questions about a file the index
 * found: is it excluded, and which project claims it. The file is read again when it changed, noticed by a
 * `stat` at the moment somebody asks: no watcher and no timer.
 *
 * The registry only hides and renames. It never decides what is private: the caller keeps applying its own
 * seal to the path and to the folder's project name.
 */

/** Where a file was found: the layout of its scan root and the root folder's own name. */
export interface RegistryRootRef {
  readonly layout: "projects" | "mgh" | "scratch" | "dev";
  readonly folder: string;
}

export interface LoadedRegistry {
  /** Changes whenever the rules do. Empty when there is no registry. */
  readonly stamp: string;
  readonly projects: ReadonlyArray<ProjectSummary>;
  /** Whether the last entry of `segments` (below its root) is excluded. Its parents are not checked. */
  readonly excludes: (segments: ReadonlyArray<string>, isDirectory?: boolean) => boolean;
  /** The name of the project that claims a file, from its path segments below the root. */
  readonly projectFor: (root: RegistryRootRef, segments: ReadonlyArray<string>) => string | null;
}

export interface ProjectRegistryApi {
  readonly current: () => LoadedRegistry;
}

const MAX_FILE_BYTES = 256 * 1024;
const MAX_PROJECTS = 200;
const MAX_PATTERNS = 100;
const MAX_PATTERN_CHARS = 200;
const MAX_ID_CHARS = 80;
const MAX_NAME_CHARS = 120;
const DEV_SHELVES: ReadonlySet<string> = new Set(["archive", "parked"]);

export const EMPTY_PROJECT_REGISTRY: LoadedRegistry = {
  stamp: "",
  projects: [],
  excludes: () => false,
  projectFor: () => null,
};

const fold = (text: string): string => text.normalize("NFC").toLowerCase();

/**
 * Whole-text match where `*` stands for any run of characters and everything else for itself. No regular
 * expression is built, and the time is bounded by the two lengths multiplied.
 */
export function globMatches(pattern: string, text: string): boolean {
  const want = fold(pattern);
  const have = fold(text);
  let p = 0;
  let t = 0;
  let star = -1;
  let resume = 0;
  while (t < have.length) {
    if (want[p] === "*") {
      star = p++;
      resume = t;
    } else if (want[p] === have[t]) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++resume;
    } else {
      return false;
    }
  }
  while (want[p] === "*") p++;
  return p === want.length;
}

function cleanText(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string" || /[\t\r\n]/.test(value) || refuseControlChars(value)) return null;
  const text = stripBidi(value).normalize("NFC").trim();
  return text && text.length <= maxChars ? text : null;
}

/** The segments of a relative path or pattern. Null for anything absolute, empty or climbing. */
function relativeSegments(value: unknown): ReadonlyArray<string> | null {
  const text = cleanText(value, MAX_PATTERN_CHARS);
  if (!text || text.startsWith("/")) return null;
  const segments = text.replace(/\/$/, "").split("/");
  return segments.some((s) => s === "" || s === "." || s === "..") ? null : segments;
}

const segmentLists = (values: ReadonlyArray<unknown> | undefined): ReadonlyArray<ReadonlyArray<string>> =>
  (values ?? [])
    .slice(0, MAX_PATTERNS)
    .map(relativeSegments)
    .filter((segments) => segments !== null);

/** True when `pattern` matches the segments of `path` from position `start`. */
const matchesAt = (pattern: ReadonlyArray<string>, path: ReadonlyArray<string>, start: number): boolean =>
  start >= 0 && start + pattern.length <= path.length && pattern.every((part, i) => globMatches(part, path[start + i]!));

interface CompiledProject {
  readonly summary: ProjectSummary;
  readonly vaultPaths: ReadonlyArray<ReadonlyArray<string>>;
  readonly scratchPatterns: ReadonlyArray<ReadonlyArray<string>>;
  readonly devPatterns: ReadonlyArray<ReadonlyArray<string>>;
}

export interface RegistrySeal {
  readonly isSealed: (candidate: string) => boolean;
  /**
   * The folders that `vaultPaths`, `scratchPatterns` and `devPatterns` start from, so that each is also judged
   * as the full path the scan sees.
   */
  readonly vaultDirs?: ReadonlyArray<string>;
  readonly scratchDirs?: ReadonlyArray<string>;
  readonly devDirs?: ReadonlyArray<string>;
}

/**
 * Every way a sealing pattern may expect to see a name or a folder: as written, between slashes, and in full
 * below each folder it can start from. A glob is tried as a literal name.
 */
function sealForms(text: string, dirs: ReadonlyArray<string> = []): ReadonlyArray<string> {
  return [text, `/${text}/`, ...dirs.flatMap((dir) => [`${dir}/${text}`, `${dir}/${text}/`])];
}

/** Null for an entry that is malformed, or that names anything sealed. */
function compileProject(raw: unknown, seal: RegistrySeal): CompiledProject | null {
  const decoded = Schema.decodeUnknownEither(RegistryProject)(raw);
  if (decoded._tag === "Left") return null;
  const entry = decoded.right;
  const id = cleanText(entry.id, MAX_ID_CHARS);
  const name = cleanText(entry.name, MAX_NAME_CHARS);
  const linear = entry.linearProject ?? null;
  const linearProject = linear === null ? null : cleanText(linear, MAX_NAME_CHARS);
  if (!id || !name || (linear !== null && !linearProject)) return null;
  const vaultPaths = segmentLists(entry.vaultPaths);
  const scratchPatterns = segmentLists(entry.scratchPatterns);
  const devPatterns = segmentLists(entry.devPatterns);
  // A root that is private as a whole is never scanned, so it must not take every project's entry with it.
  const open = (dirs: ReadonlyArray<string> = []) => dirs.filter((dir) => !seal.isSealed(`${dir}/`));
  const devDirs = open(seal.devDirs).flatMap((dir) => [dir, ...[...DEV_SHELVES].map((shelf) => `${dir}/${shelf}`)]);
  const below = (folders: ReadonlyArray<ReadonlyArray<string>>, dirs: ReadonlyArray<string>) =>
    folders.flatMap((segments) => sealForms(segments.join("/"), dirs));
  const named = [
    ...[id, name, linearProject ?? name].flatMap((text) => sealForms(text)),
    ...below(vaultPaths, open(seal.vaultDirs)),
    ...below(scratchPatterns, open(seal.scratchDirs)),
    ...below(devPatterns, devDirs),
  ];
  if (named.some(seal.isSealed)) return null;
  return { summary: { id, name, linearProject }, vaultPaths, scratchPatterns, devPatterns };
}

function compileRegistry(file: ProjectRegistryFile, stamp: string, seal: RegistrySeal): LoadedRegistry {
  const excluded = (file.excludePatterns ?? []).slice(0, MAX_PATTERNS).flatMap((raw) => {
    const segments = relativeSegments(raw);
    return segments ? [{ segments, directoryOnly: cleanText(raw, MAX_PATTERN_CHARS)!.endsWith("/") }] : [];
  });

  const projects: CompiledProject[] = [];
  const taken = new Set<string>();
  for (const raw of (file.projects ?? []).slice(0, MAX_PROJECTS)) {
    const project = compileProject(raw, seal);
    if (!project) continue;
    const keys = [`id:${fold(project.summary.id)}`, `name:${fold(project.summary.name)}`];
    if (keys.some((key) => taken.has(key))) continue;
    for (const key of keys) taken.add(key);
    projects.push(project);
  }

  /** The longest vault path wins, so a folder inside another project's folder keeps its own name. */
  const byVaultPath = (path: ReadonlyArray<string>): string | null => {
    let best: { name: string; length: number } | null = null;
    for (const project of projects) {
      for (const prefix of project.vaultPaths) {
        if (prefix.length <= (best?.length ?? 0) || prefix.length > path.length) continue;
        if (prefix.every((part, i) => fold(part) === fold(path[i]!))) {
          best = { name: project.summary.name, length: prefix.length };
        }
      }
    }
    return best?.name ?? null;
  };

  return {
    stamp,
    projects: projects.map((p) => p.summary),
    excludes: (segments, isDirectory = false) =>
      excluded.some(
        (rule) =>
          (isDirectory || !rule.directoryOnly) &&
          matchesAt(rule.segments, segments, segments.length - rule.segments.length)
      ),
    projectFor: (root, segments) => {
      if (root.layout === "projects" || root.layout === "mgh") return byVaultPath([root.folder, ...segments]);
      const shelved = root.layout === "dev" && DEV_SHELVES.has(fold(segments[0] ?? ""));
      const path = shelved ? segments.slice(1) : segments;
      const patternsOf = (p: CompiledProject) => (root.layout === "dev" ? p.devPatterns : p.scratchPatterns);
      return projects.find((p) => patternsOf(p).some((pattern) => matchesAt(pattern, path, 0)))?.summary.name ?? null;
    },
  };
}

/**
 * A missing file is an empty registry. A file that cannot be read or parsed leaves the last good rules in
 * place, so a half-saved edit does not regroup the whole File Map.
 */
export function createProjectRegistry(opts: RegistrySeal & { readonly file?: string }): ProjectRegistryApi {
  let loaded = EMPTY_PROJECT_REGISTRY;
  let seen = "";

  const current = (): LoadedRegistry => {
    if (!opts.file) return loaded;
    try {
      const stat = fs.statSync(opts.file);
      const stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      if (stamp === seen) return loaded;
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
        seen = stamp;
        throw new Error("not a readable registry file");
      }
      const text = fs.readFileSync(opts.file, "utf8");
      seen = stamp; // parsed once; only a changed file is worth another try
      const file = Schema.decodeUnknownSync(ProjectRegistryFile)(JSON.parse(text));
      loaded = compileRegistry(file, stamp, opts);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        seen = "";
        loaded = EMPTY_PROJECT_REGISTRY;
      } else {
        // The code or class only: a message can carry a path or a line of the file.
        console.warn(`[desk-server] projects.json was not loaded (${code ?? (err as Error).name}).`);
        debugCatch("projectRegistry.load", err);
      }
    }
    return loaded;
  };

  return { current };
}
