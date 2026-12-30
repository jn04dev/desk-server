import fs from "node:fs";
import path from "node:path";
import type { MasterFileKind, MasterFileSourceRoot } from "@desk-v2/schema";
import { compilePrivatePathPatterns, debugCatch, DEFAULT_PRIVATE_PATH_PATTERN_SOURCES } from "../privacy.js";
import { isDenylistedPreviewPath } from "./filePreview.js";
import { EMPTY_PROJECT_REGISTRY, type LoadedRegistry } from "./projectRegistry.js";

/**
 * Metadata-only walk behind the Master File Index. It lists folders and reads `lstat`, never file contents,
 * so it cannot make OneDrive download a file. All I/O is async: a sleeping disk or a stalled File Provider
 * delays one scan, not the event loop that carries live voice.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_MS = 7 * DAY_MS;
/**
 * Folders one root reads at once, each with at most one file call in flight. Node runs file calls on four
 * threads shared by the whole server, so a root takes few: a slow disk must not starve the others.
 */
const DIRS_PER_ROOT = 2;
const POLICY_CHECKS_PER_TURN = 250;

const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  "DerivedData",
  "dist",
  "venv",
  "__pycache__",
]); // Dot folders (.git, .next, .build, .venv, .cache, token stores) are all skipped by `isHiddenName`.

/**
 * Folders of notes that tools write about their own runs, thousands at a time. Their markdown is not listed,
 * at any depth below; a report, PDF, deck, sheet or image in them still is.
 */
const LOG_DUMP_DIRS: ReadonlySet<string> = new Set(["checkpoint-history", "ctx"]);

const DEV_SHELVES: ReadonlySet<string> = new Set(["archive", "parked"]);
/** Shelved transcripts, agent histories and proof logs on the Dev drive: many folders, no deliverables. */
const DEV_LOG_ARCHIVE = /^(?:claude-transcripts|claude-projects-remote|codex-sessions|agent-history|verify-evidence)(?:-|$)/;

/** `name` is a folder inside `parent`, which is `depth` levels down (the root is 1). */
function isSkippedDir(layout: MasterFileRootLayout, parent: string, depth: number, name: string): boolean {
  if (SKIPPED_DIRS.has(name)) return true;
  if (layout !== "dev") return false;
  if (depth === 1) return name === "cache";
  return depth === 2 && DEV_SHELVES.has(path.basename(parent)) && DEV_LOG_ARCHIVE.test(name);
}

/** Keynote `.key` is absent on purpose: privacy.ts seals every `*.key` as a private key file. */
const KIND_BY_EXT: Readonly<Record<string, MasterFileKind>> = {
  ".html": "html",
  ".htm": "html",
  ".md": "markdown",
  ".pdf": "pdf",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".webp": "image",
  ".xlsx": "spreadsheet",
  ".csv": "spreadsheet",
  ".pptx": "deck",
  ".docx": "other",
};

/**
 * privacy.ts seals whole names (`Health`, `05 Health`). A cross-project index also refuses the same
 * subjects when a name adds a year or an extension (`Tax 2026`, `health.md`), or holds
 * them inside a longer personal name (`Jake Compensation.xlsx`). Payroll inside a longer name is refused for
 * documents that hold figures only, because Flora's payroll software notes are ordinary project files.
 */
const SEALED_NAME_PATTERNS: ReadonlyArray<RegExp> = [
  ...DEFAULT_PRIVATE_PATH_PATTERN_SOURCES.map((source) => new RegExp(source, "i")),
  /(?:^|\/)(?:health|tax(?:es)?|compensation|payroll|personal[ _-]finances?|secrets|credentials)(?:[ ._-]+(?:19|20)\d{2}[^/]*)?(?:\.[a-z0-9]+)?(?:\/|$)/i,
  /(?:^|[^a-z])(?:compensation|salar(?:y|ies)|payslips?|tax[ _-]+returns?|(?:medical|health)[ _-]+records?|personal[ _-]+(?:health|tax(?:es)?|finances?))(?:[^a-z]|$)/i,
  /payroll[^/]*\.(?:xlsx|csv|pdf|docx)$/i,
];

/** `/02 MGH/05 Health/x.md` becomes `/MGH/Health/x.md`, so an ordering number cannot hide a sealed name. */
const withoutNumberPrefixes = (candidate: string): string => candidate.replace(/(^|\/)(?:\d+[ ._-]+)+(?=[^/])/g, "$1");

/** How folder names under a root become project names. */
export type MasterFileRootLayout = "projects" | "mgh" | "scratch" | "dev";

export interface MasterFileScanRoot {
  readonly path: string;
  readonly sourceRoot: MasterFileSourceRoot;
  readonly layout: MasterFileRootLayout;
}

export interface ResolvedScanRoot extends MasterFileScanRoot {
  readonly realPath: string;
}

export interface ScannedFile {
  readonly path: string;
  readonly relPath: string;
  readonly name: string;
  /** The registry's name for the project that claims the file, else `folderProject`. */
  readonly project: string;
  /** The project name its folders give it. Sealing and older project pins go by this one too. */
  readonly folderProject: string;
  /** True when a registry project claims the file. */
  readonly claimed: boolean;
  readonly kind: MasterFileKind;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly sourceRoot: MasterFileSourceRoot;
  readonly cloudOnly: boolean;
}

export interface MasterFileScan {
  readonly generatedAt: number;
  readonly files: ReadonlyArray<ScannedFile>;
  readonly roots: ReadonlyArray<ResolvedScanRoot>;
  readonly omittedCount: number;
  readonly partialRoots: ReadonlyArray<string>;
}

export interface MasterFileScanLimits {
  readonly lookbackDays: number;
  readonly maxDepth: number;
  readonly maxEntries: number;
  /** A root that takes longer returns what it has and is named in `partialRoots`. */
  readonly rootBudgetMs: number;
}

export interface MasterFilePolicy {
  /** True for a path that must never be listed, pinned or confirmed to exist. */
  readonly isSealed: (candidate: string) => boolean;
  /** The part of `isSealed` that needs no file system: for project names. */
  readonly isSealedName: (name: string) => boolean;
}

export function defaultMasterFileRoots(opts: {
  readonly vaultDir: string | null;
  readonly scratchDir: string;
  readonly devDir?: string;
}): ReadonlyArray<MasterFileScanRoot> {
  const vault: ReadonlyArray<MasterFileScanRoot> = opts.vaultDir
    ? [
        { path: path.join(opts.vaultDir, "06 Work Projects"), sourceRoot: "vault", layout: "projects" },
        { path: path.join(opts.vaultDir, "02 MGH"), sourceRoot: "vault", layout: "mgh" },
      ]
    : [];
  return [
    ...vault,
    { path: opts.scratchDir, sourceRoot: "scratch", layout: "scratch" },
    { path: opts.devDir ?? "/Volumes/Dev", sourceRoot: "dev", layout: "dev" },
  ];
}

export function createMasterFilePolicy(privatePathPatterns?: ReadonlyArray<string>): MasterFilePolicy {
  const extra = compilePrivatePathPatterns(privatePathPatterns);
  const patterns = extra.ok ? [...SEALED_NAME_PATTERNS, ...extra.regexes] : [];
  const isSealedName = (name: string): boolean => {
    if (!extra.ok) return true; // an invalid pattern seals everything rather than exposing what it meant to hide
    const plain = withoutNumberPrefixes(name);
    return patterns.some((rx) => rx.test(name) || rx.test(plain));
  };
  return {
    isSealedName,
    isSealed: (candidate) => isSealedName(candidate) || isDenylistedPreviewPath(candidate),
  };
}

export function classifyMasterFile(name: string): MasterFileKind | null {
  return KIND_BY_EXT[path.extname(name).toLowerCase()] ?? null;
}

const isHiddenName = (name: string): boolean => name.startsWith(".");

/** Drops a trailing date (and what follows it) and a `-wt` worktree suffix, so dated runs group together. */
function undatedName(name: string): string {
  const base = name.replace(/[-_ ]*20\d{2}-?\d{2}-?\d{2}.*$/, "").replace(/-wt\d*$/i, "");
  return base || name;
}

/** Project of a file from its path segments below the root (the last one is the file name). */
export function inferMasterFileProject(layout: MasterFileRootLayout, segments: ReadonlyArray<string>): string {
  const folders = segments.slice(0, -1);
  const first = folders[0];
  switch (layout) {
    case "projects":
      return first ?? "Work Projects";
    case "mgh":
      return first ? `MGH/${first.replace(/^\d+\s+/, "")}` : "MGH";
    case "scratch":
      return first ? undatedName(first) : "Scratch";
    case "dev": {
      const inShelf = first === "archive" || first === "parked";
      const project = inShelf ? folders[1] : first;
      return project ? undatedName(project) : "Dev Drive";
    }
  }
}

function projectNames(
  root: MasterFileScanRoot,
  segments: ReadonlyArray<string>,
  registry: LoadedRegistry
): Pick<ScannedFile, "project" | "folderProject" | "claimed"> {
  const folderProject = inferMasterFileProject(root.layout, segments);
  const claimedBy = registry.projectFor({ layout: root.layout, folder: path.basename(root.path) }, segments);
  return { project: claimedBy ?? folderProject, folderProject, claimed: claimedBy !== null };
}

/** True when the registry excludes the file or any folder above it, below the root. */
const isExcluded = (segments: ReadonlyArray<string>, registry: LoadedRegistry): boolean =>
  segments.some((_, i) => registry.excludes(segments.slice(0, i + 1), i < segments.length - 1));

const isSealedProject = (file: ScannedFile, policy: MasterFilePolicy): boolean =>
  policy.isSealedName(file.project) || policy.isSealedName(file.folderProject);

export async function resolveScanRoots(
  roots: ReadonlyArray<MasterFileScanRoot>,
  policy: MasterFilePolicy
): Promise<ReadonlyArray<ResolvedScanRoot>> {
  const resolved = await Promise.all(
    roots.map(async (root) => {
      try {
        const realPath = await fs.promises.realpath(root.path);
        return policy.isSealed(realPath) ? null : { ...root, realPath };
      } catch {
        return null; // not mounted or not there
      }
    })
  );
  return resolved.filter((root) => root !== null);
}

export function isInsideRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function readScannedFile(
  root: ResolvedScanRoot,
  absPath: string,
  registry: LoadedRegistry
): Promise<ScannedFile | null> {
  const name = path.basename(absPath);
  const kind = classifyMasterFile(name);
  if (!kind) return null;
  const stat = await fs.promises.lstat(absPath);
  if (!stat.isFile()) return null;
  const relPath = path.relative(root.realPath, absPath);
  return {
    path: absPath,
    relPath,
    name,
    ...projectNames(root, relPath.split(path.sep), registry),
    kind,
    sizeBytes: stat.size,
    mtimeMs: Math.round(stat.mtimeMs),
    sourceRoot: root.sourceRoot,
    // A OneDrive placeholder reports its full size but holds no blocks on disk.
    cloudOnly: stat.blocks === 0 && stat.size > 0,
  };
}

export type InspectedFile =
  | { readonly ok: true; readonly file: ScannedFile }
  | { readonly ok: false; readonly status: 400 | 403 | 404; readonly error: string };

/** One named file under the same rules as the scan, except for its age, depth and cloud-only state. */
export async function inspectMasterFile(
  rawPath: string,
  configuredRoots: ReadonlyArray<MasterFileScanRoot>,
  policy: MasterFilePolicy,
  registry: LoadedRegistry = EMPTY_PROJECT_REGISTRY
): Promise<InspectedFile> {
  const sealed = { ok: false, status: 403, error: "Access to sensitive or private files is blocked." } as const;
  const outside = { ok: false, status: 403, error: "File is outside the indexed folders." } as const;
  if (!path.isAbsolute(rawPath)) return { ok: false, status: 400, error: "File path must be absolute." };
  if (rawPath.split(/[\\/]/).includes("..")) {
    return { ok: false, status: 403, error: "Path traversal ('..') is not allowed." };
  }
  if (policy.isSealed(rawPath)) return sealed;

  const roots = await resolveScanRoots(configuredRoots, policy);
  let realPath: string;
  try {
    realPath = await fs.promises.realpath(rawPath);
  } catch {
    // Say "not found" only below a root, so the answer never reveals what exists elsewhere.
    const lexical = path.normalize(rawPath);
    const below = roots.some((r) => isInsideRoot(lexical, r.realPath) || isInsideRoot(lexical, path.resolve(r.path)));
    return below ? { ok: false, status: 404, error: "File not found." } : outside;
  }
  const root = roots.find((r) => isInsideRoot(realPath, r.realPath));
  if (!root) return outside;
  if (path.relative(root.realPath, realPath).split(path.sep).some(isHiddenName) || policy.isSealed(realPath)) {
    return sealed;
  }
  const file = await readScannedFile(root, realPath, registry).catch(() => null);
  if (file && isSealedProject(file, policy)) return sealed;
  return file ? { ok: true, file } : { ok: false, status: 400, error: "This file type is not indexed." };
}

interface PendingDir {
  readonly dir: string;
  readonly depth: number;
  readonly logDump: boolean;
}

/**
 * Adds the indexable files below `root` to `found` until done or `signal` aborts.
 * False if the root folder itself could not be listed.
 */
async function walkRoot(
  root: ResolvedScanRoot,
  opts: {
    readonly cutoffMs: number;
    readonly maxDepth: number;
    readonly signal: AbortSignal;
    readonly registry: LoadedRegistry;
  },
  policy: MasterFilePolicy,
  found: ScannedFile[]
): Promise<boolean> {
  const queue: PendingDir[] = [{ dir: root.realPath, depth: 1, logDump: false }];
  let listedRoot = true;

  const visit = async ({ dir, depth, logDump }: PendingDir) => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      debugCatch("masterFileScan.readdir", err);
      if (depth === 1) listedRoot = false;
      return;
    }
    // A git checkout stamps every file with the checkout time, so its repo docs would pose as recent work.
    if (depth > 1 && entries.some((entry) => entry.name === ".git")) return;
    // Dirent types come from the folder itself, so a symlink is neither a directory nor a file here.
    for (const entry of entries) {
      if (opts.signal.aborted) return;
      if (isHiddenName(entry.name)) continue;
      const child = path.join(dir, entry.name);
      if (opts.registry.excludes(path.relative(root.realPath, child).split(path.sep), entry.isDirectory())) continue;
      if (entry.isDirectory()) {
        if (depth >= opts.maxDepth || isSkippedDir(root.layout, dir, depth, entry.name) || policy.isSealed(child)) {
          continue;
        }
        queue.push({ dir: child, depth: depth + 1, logDump: logDump || LOG_DUMP_DIRS.has(entry.name) });
      } else if (entry.isFile()) {
        const kind = classifyMasterFile(entry.name);
        if (!kind || (logDump && kind === "markdown")) continue;
        const scanned = await readScannedFile(root, child, opts.registry).catch(() => null); // gone since the listing
        if (scanned && !scanned.cloudOnly && scanned.mtimeMs >= opts.cutoffMs && !opts.signal.aborted) {
          found.push(scanned);
        }
      }
    }
  };

  let head = 0;
  while (head < queue.length && !opts.signal.aborted) {
    const batch = queue.slice(head, head + DIRS_PER_ROOT);
    head += batch.length; // not DIRS_PER_ROOT: a short batch is followed by the folders it finds
    await Promise.all(batch.map(visit));
  }
  return listedRoot;
}

/**
 * Order in which files claim the capped index. Everything from the last 7 days comes first, newest first.
 * Older files follow in rounds: the newest of each kind in each project, then each second newest, and so on.
 * So thousands of notes in one project push out neither its own decks nor the history of the others.
 */
function rankForCap(files: ReadonlyArray<ScannedFile>, nowMs: number): ReadonlyArray<ScannedFile> {
  const newestFirst = [...files].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const recentCutoff = nowMs - RECENT_MS;
  const rounds: ScannedFile[][] = [];
  const seenInGroup = new Map<string, number>();
  const recent: ScannedFile[] = [];
  for (const file of newestFirst) {
    if (file.mtimeMs >= recentCutoff) {
      recent.push(file);
      continue;
    }
    const group = `${file.kind}:${file.project}`;
    const round = seenInGroup.get(group) ?? 0;
    seenInGroup.set(group, round + 1);
    (rounds[round] ??= []).push(file);
  }
  return [recent, ...rounds].flat();
}

/**
 * A root that runs out of time, or cannot be listed, is named in `partialRoots` and keeps the files
 * `previous` had for it, so a slow disk does not empty the index. A root that is gone keeps nothing.
 */
export async function scanMasterFiles(
  configuredRoots: ReadonlyArray<MasterFileScanRoot>,
  limits: MasterFileScanLimits,
  policy: MasterFilePolicy,
  nowMs: number,
  previous?: MasterFileScan,
  registry: LoadedRegistry = EMPTY_PROJECT_REGISTRY
): Promise<MasterFileScan> {
  const roots = await resolveScanRoots(configuredRoots, policy);
  const cutoffMs = nowMs - limits.lookbackDays * DAY_MS;
  const partialRoots: string[] = [];
  const perRoot = await Promise.all(
    roots.map(async (root) => {
      const found: ScannedFile[] = [];
      const abort = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const outOfTime = new Promise<false>((resolve) => {
        timer = setTimeout(() => {
          abort.abort();
          resolve(false);
        }, limits.rootBudgetMs);
        timer.unref(); // a scan in progress must not hold up a shutdown
      });
      const walkOpts = { cutoffMs, maxDepth: limits.maxDepth, signal: abort.signal, registry };
      const walk = walkRoot(root, walkOpts, policy, found);
      const complete = await Promise.race([walk, outOfTime]);
      clearTimeout(timer);
      if (complete) return found;
      partialRoots.push(root.path);
      const seen = new Set(found.map((file) => file.path));
      // Kept files were named under the registry of that scan, so they are judged again under this one.
      const kept = (previous?.files ?? []).flatMap((file) => {
        if (seen.has(file.path) || file.mtimeMs < cutoffMs || !isInsideRoot(file.path, root.realPath)) return [];
        const segments = path.relative(root.realPath, file.path).split(path.sep);
        return isExcluded(segments, registry) ? [] : [{ ...file, ...projectNames(root, segments, registry) }];
      });
      return found.concat(kept);
    })
  );

  const unique = new Map(perRoot.flat().map((file) => [file.path, file])); // configured roots may overlap
  const ranked = rankForCap([...unique.values()], nowMs);
  const files: ScannedFile[] = [];
  let checked = 0;
  for (const file of ranked) {
    if (files.length >= limits.maxEntries) break;
    // Every listed file passes the full path policy here, whatever the walk already pruned.
    if (!policy.isSealed(file.path) && !isSealedProject(file, policy)) files.push(file);
    checked++;
    if (checked % POLICY_CHECKS_PER_TURN === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  return { generatedAt: nowMs, files, roots, omittedCount: ranked.length - checked, partialRoots };
}
