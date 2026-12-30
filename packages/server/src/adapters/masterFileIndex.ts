import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  MasterFileEntry,
  MasterFileIndexResponse,
  MasterFileKind,
  MasterFilePin,
  MasterFilePinRequest,
  MasterFileProject,
  MasterFileRecencyBucket,
} from "@desk-v2/schema";
import { debugCatch, refuseControlChars, stripBidi } from "../privacy.js";
import { classifyPreviewFile, maxBytesForPreviewMime } from "./filePreview.js";
import { createMasterFilePinStore, masterFilePinId, type PinWriteResult } from "./masterFilePins.js";
import {
  createMasterFilePolicy,
  inspectMasterFile,
  isInsideRoot,
  resolveScanRoots,
  scanMasterFiles,
  type MasterFileScan,
  type MasterFileScanLimits,
  type MasterFileScanRoot,
  type ScannedFile,
} from "./masterFileScan.js";

export {
  defaultMasterFileRoots,
  inferMasterFileProject,
  type MasterFileRootLayout,
  type MasterFileScanRoot,
} from "./masterFileScan.js";

export const MASTER_FILE_DEFAULT_LIMIT = 500;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
/** A scan with a partial root is replaced sooner: its disk is warmer now, so the next one gets further. */
const PARTIAL_SCAN_TTL_MS = 60_000;
export const MASTER_FILE_DEFAULT_LIMITS: MasterFileScanLimits = {
  lookbackDays: 180,
  maxDepth: 5,
  maxEntries: 50_000,
  rootBudgetMs: 10_000,
};
const DAY_MS = 24 * 60 * 60 * 1000;

export interface MasterFileIndexQuery {
  /** Every word must occur in the name, project, kind or path below the root. Case and accents are ignored. */
  readonly q?: string;
  readonly project?: string;
  readonly kind?: MasterFileKind;
  /** `pinned` also matches the files of pinned projects; the others match `MasterFileEntry.bucket`. */
  readonly bucket?: MasterFileRecencyBucket;
  readonly limit?: number;
  /** Wait for a new scan (or the one already running) even if the cached scan is still fresh. */
  readonly refresh?: boolean;
}

export type MasterFilePinResult =
  | {
      readonly ok: true;
      readonly created: boolean;
      readonly pin: MasterFilePin;
      readonly pins: ReadonlyArray<MasterFilePin>;
    }
  | { readonly ok: false; readonly status: 400 | 403 | 404 | 409 | 500; readonly error: string };

export interface MasterFileIndexApi {
  /** Scans ahead of the first query. Never rejects. */
  readonly warm: () => Promise<void>;
  readonly query: (query?: MasterFileIndexQuery) => Promise<MasterFileIndexResponse>;
  readonly addPin: (request: MasterFilePinRequest) => Promise<MasterFilePinResult>;
  readonly removePin: (id: string) => Promise<MasterFilePinResult>;
}

/** A scan with the pins applied, ready to filter. */
interface IndexView {
  readonly scan: MasterFileScan;
  readonly storedPins: ReadonlyArray<MasterFilePin>;
  readonly pins: ReadonlyArray<MasterFilePin>;
  readonly rows: ReadonlyArray<{ readonly entry: MasterFileEntry; readonly searchText: string }>;
  readonly projects: ReadonlyArray<MasterFileProject>;
}

function foldText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

function recencyBucket(ageMs: number): MasterFileRecencyBucket {
  if (ageMs <= 7 * DAY_MS) return "last_7d";
  if (ageMs <= 30 * DAY_MS) return "last_30d";
  return ageMs <= 180 * DAY_MS ? "last_6m" : "older";
}

function summarizeProjects(
  rows: IndexView["rows"],
  pinnedProjects: ReadonlyMap<string, string>
): ReadonlyArray<MasterFileProject> {
  const byName = new Map<string, { count: number; latestMtimeMs: number }>();
  for (const { entry } of rows) {
    const seen = byName.get(entry.project);
    if (seen) {
      seen.count++;
      seen.latestMtimeMs = Math.max(seen.latestMtimeMs, entry.mtimeMs);
    } else {
      byName.set(entry.project, { count: 1, latestMtimeMs: entry.mtimeMs });
    }
  }
  const present = new Set([...byName.keys()].map((name) => name.toLowerCase()));
  for (const [key, name] of pinnedProjects) {
    if (!present.has(key)) byName.set(name, { count: 0, latestMtimeMs: 0 });
  }
  return [...byName]
    .map(([name, totals]) => ({ name, ...totals, pinned: pinnedProjects.has(name.toLowerCase()) }))
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) || b.latestMtimeMs - a.latestMtimeMs || a.name.localeCompare(b.name)
    );
}

export function createMasterFileIndexService(opts: {
  readonly roots: ReadonlyArray<MasterFileScanRoot>;
  readonly stateDir?: string;
  /** `privacy.previewRoots`: the folders `POST /api/files/resolve` can open files from. */
  readonly previewRoots?: ReadonlyArray<string>;
  readonly privatePathPatterns?: ReadonlyArray<string>;
  readonly limits?: Partial<MasterFileScanLimits>;
  readonly cacheTtlMs?: number;
  readonly clock?: () => number;
  /** The disk walk; tests replace it to hold or fail a scan. */
  readonly scan?: typeof scanMasterFiles;
}): MasterFileIndexApi {
  const clock = opts.clock ?? Date.now;
  const scanDisk = opts.scan ?? scanMasterFiles;
  const cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const limits: MasterFileScanLimits = { ...MASTER_FILE_DEFAULT_LIMITS, ...opts.limits };
  const policy = createMasterFilePolicy(opts.privatePathPatterns);
  const pinStore = createMasterFilePinStore(opts.stateDir);

  /** The last good scan. It lives only as long as this service, so never outlasts its roots and patterns. */
  let lastScan: MasterFileScan | null = null;
  let runningScan: Promise<MasterFileScan> | null = null;
  let cachedView: IndexView | null = null;

  /** The one scan in progress, starting it if there is none. */
  const startScan = (): Promise<MasterFileScan> => {
    if (runningScan) return runningScan;
    runningScan = scanDisk(opts.roots, limits, policy, clock(), lastScan ?? undefined)
      .then(async (scan) => {
        await buildView(scan); // ready before it replaces the old one, so no caller waits for it
        return (lastScan = scan);
      })
      .finally(() => {
        runningScan = null;
      });
    runningScan.catch((err: unknown) => {
      // The code or class only: a message can carry a path.
      const reason = err instanceof Error ? ((err as NodeJS.ErrnoException).code ?? err.name) : typeof err;
      console.warn(`[desk-server] File index scan failed (${reason}).`);
      debugCatch("masterFileIndex.scan", err);
    });
    return runningScan;
  };

  /** Only the first scan and `refresh` make a caller wait. An expired scan is served while a new one runs. */
  const getScan = async (refresh: boolean): Promise<MasterFileScan> => {
    const last = lastScan;
    if (!last) return startScan();
    if (refresh) return startScan().catch(() => last);
    const ttlMs = last.partialRoots.length > 0 ? Math.min(cacheTtlMs, PARTIAL_SCAN_TTL_MS) : cacheTtlMs;
    if (clock() - last.generatedAt >= ttlMs) void startScan();
    return last;
  };

  /** Pins read back from disk are checked again: rules and roots may have changed since they were made. */
  const visiblePins = async (stored: ReadonlyArray<MasterFilePin>): Promise<ReadonlyArray<MasterFilePin>> => {
    const resolved = await resolveScanRoots(opts.roots, policy);
    // The configured path too, so pins on an unmounted Dev drive stay listed.
    const rootPaths = [...resolved.map((r) => r.realPath), ...opts.roots.map((r) => path.resolve(r.path))];
    return stored.filter(
      (pin) =>
        !policy.isSealed(pin.target) &&
        (pin.targetType === "project" || rootPaths.some((root) => isInsideRoot(path.normalize(pin.target), root)))
    );
  };

  const resolvePreviewRoots = async (): Promise<ReadonlyArray<string>> =>
    Promise.all((opts.previewRoots ?? []).map((root) => fs.promises.realpath(root).catch(() => path.resolve(root))));

  const buildView = async (scan: MasterFileScan): Promise<IndexView> => {
    const storedPins = pinStore.list();
    if (cachedView?.scan === scan && cachedView.storedPins === storedPins) return cachedView;

    const pins = await visiblePins(storedPins);
    const pinnedFiles = new Set(pins.filter((p) => p.targetType === "file").map((p) => p.target));
    const pinnedProjects = new Map(
      pins.filter((p) => p.targetType === "project").map((p) => [p.target.toLowerCase(), p.target])
    );
    const scanned = new Set(scan.files.map((file) => file.path));
    const unscannedPins = await Promise.all(
      [...pinnedFiles]
        .filter((target) => !scanned.has(target))
        .map(async (target) => {
          const inspected = await inspectMasterFile(target, opts.roots, policy);
          return inspected.ok && inspected.file.path === target ? inspected.file : null;
        })
    );
    const previewRoots = await resolvePreviewRoots();
    const isPreviewable = (file: ScannedFile): boolean => {
      const preview = classifyPreviewFile(file.name);
      return (
        preview !== null &&
        !file.cloudOnly &&
        file.sizeBytes <= maxBytesForPreviewMime(preview.mimeType) &&
        previewRoots.some((root) => isInsideRoot(file.path, root))
      );
    };

    const nowMs = clock();
    const rows = [...scan.files, ...unscannedPins.filter((file) => file !== null)]
      .map((file) => {
        const filePinned = pinnedFiles.has(file.path);
        const pinKind = filePinned
          ? ("file" as const)
          : pinnedProjects.has(file.project.toLowerCase())
            ? ("project" as const)
            : undefined;
        const entry: MasterFileEntry = {
          id: `file-${crypto.createHash("sha256").update(file.path).digest("hex").slice(0, 16)}`,
          path: file.path,
          name: file.name,
          project: file.project,
          kind: file.kind,
          sizeBytes: file.sizeBytes,
          mtimeMs: file.mtimeMs,
          bucket: filePinned ? "pinned" : recencyBucket(nowMs - file.mtimeMs),
          pinned: pinKind !== undefined,
          ...(pinKind ? { pinKind } : {}),
          sourceRoot: file.sourceRoot,
          previewable: isPreviewable(file),
        };
        return { entry, searchText: foldText(`${file.project}\n${file.kind}\n${file.relPath}`) };
      })
      .sort(
        (a, b) =>
          Number(b.entry.bucket === "pinned") - Number(a.entry.bucket === "pinned") ||
          b.entry.mtimeMs - a.entry.mtimeMs ||
          a.entry.path.localeCompare(b.entry.path)
      );
    cachedView = { scan, storedPins, pins, rows, projects: summarizeProjects(rows, pinnedProjects) };
    return cachedView;
  };

  const query = async (request: MasterFileIndexQuery = {}): Promise<MasterFileIndexResponse> => {
    const scan = await getScan(request.refresh === true);
    const view = await buildView(scan);
    const words = foldText(request.q ?? "").split(/\s+/).filter(Boolean);
    const project = request.project?.trim().toLowerCase();
    const matches = view.rows.filter(
      ({ entry, searchText }) =>
        (!project || entry.project.toLowerCase() === project) &&
        (!request.kind || entry.kind === request.kind) &&
        (!request.bucket || (request.bucket === "pinned" ? entry.pinned : entry.bucket === request.bucket)) &&
        words.every((word) => searchText.includes(word))
    );
    return {
      ok: true,
      generatedAt: scan.generatedAt,
      totalCount: matches.length,
      projects: view.projects,
      pins: view.pins,
      items: matches.slice(0, request.limit ?? MASTER_FILE_DEFAULT_LIMIT).map(({ entry }) => entry),
      rootsScanned: scan.roots.map((root) => root.path),
      devDriveMounted: scan.roots.some((root) => root.sourceRoot === "dev"),
      ...(scan.omittedCount > 0 ? { omittedCount: scan.omittedCount } : {}),
      ...(scan.partialRoots.length > 0 ? { partialRoots: scan.partialRoots } : {}),
    };
  };

  const pinResult = async (
    written: PinWriteResult,
    pin: MasterFilePin,
    created: boolean
  ): Promise<MasterFilePinResult> => {
    if (written === "full") return { ok: false, status: 409, error: "Too many pins. Remove one first." };
    if (written === "write_failed") return { ok: false, status: 500, error: "The pin could not be saved." };
    return { ok: true, created, pin, pins: await visiblePins(pinStore.list()) };
  };

  const addPin = async (request: MasterFilePinRequest): Promise<MasterFilePinResult> => {
    const badChar = refuseControlChars(request.target, request.label ?? "");
    if (badChar) return { ok: false, status: 400, error: `Pin contains ${badChar}.` };

    let target: string;
    let defaultLabel: string;
    if (request.targetType === "file") {
      const inspected = await inspectMasterFile(request.target, opts.roots, policy);
      if (!inspected.ok) return inspected;
      target = inspected.file.path;
      defaultLabel = inspected.file.name;
    } else {
      const wanted = request.target.trim().toLowerCase();
      if (policy.isSealedName(request.target.trim())) {
        return { ok: false, status: 403, error: "Access to sensitive or private projects is blocked." };
      }
      const { projects } = await buildView(await getScan(false));
      const known = projects.find((project) => project.name.toLowerCase() === wanted);
      if (!known) return { ok: false, status: 404, error: "Project not found in the file index." };
      target = known.name;
      defaultLabel = known.name;
    }

    const id = masterFilePinId(request.targetType, target);
    const existing = pinStore.list().find((pin) => pin.id === id);
    const pin: MasterFilePin = {
      id,
      targetType: request.targetType,
      target,
      label: stripBidi(request.label ?? "").replace(/\s+/g, " ").trim() || existing?.label || defaultLabel,
      createdAt: existing?.createdAt ?? new Date(clock()).toISOString(),
    };
    return pinResult(pinStore.add(pin), pin, !existing);
  };

  const removePin = async (id: string): Promise<MasterFilePinResult> => {
    const pin = pinStore.list().find((candidate) => candidate.id === id);
    if (!pin || policy.isSealed(pin.target)) return { ok: false, status: 404, error: "Pin not found." };
    return pinResult(pinStore.remove(id), pin, false);
  };

  const warm = (): Promise<void> =>
    startScan().then(
      () => undefined,
      () => undefined // logged by `startScan`; the next query tries again
    );

  return { warm, query, addPin, removePin };
}
