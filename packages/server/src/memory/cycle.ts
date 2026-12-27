import fs from "node:fs";
import path from "node:path";
import type { MemorySettings } from "@desk-v2/schema";
import { debugCatch, isPrivatePath, type PrivacyPathPolicy } from "../privacy.js";
import { archiveRelPath, removeArchive, writeArchive } from "./archive.js";
import { coldRootStatus, type ColdRootEnv } from "./coldRoot.js";
import { checkArchive, readIntoIndex } from "./indexer.js";
import { MEGABYTE } from "./settings.js";
import { discoverTranscripts, type TranscriptSource } from "./sources.js";
import type { MemoryDoc, MemoryStore } from "./store.js";
import {
  coldVictims,
  dueForArchive,
  hotTier,
  isActive,
  isReadThrough,
  warmVictims,
  type Clock,
} from "./tiers.js";

/** One pass of the engine: read what is new, archive what has cooled, then hold the caps. */

export const COLD_STORE_META = "cold_store_id";
const WARM_TRIM_TO = 0.9;

export interface CycleContext {
  readonly store: MemoryStore;
  readonly env: ColdRootEnv;
  readonly privacy: PrivacyPathPolicy | undefined;
  /** Read at every step, so turning the engine off or raising a cap takes effect mid-run. */
  readonly settings: () => MemorySettings;
  readonly clock: () => Clock;
  readonly stopped: () => boolean;
  /** Most bytes to read, and separately to archive, in one run. */
  readonly byteBudget: number;
}

export interface CycleReport {
  /** True when the byte budget ran out with work left. */
  readonly backlog: boolean;
  readonly failures: number;
}

/** The archive folder's store id when it can be written now, otherwise null. */
export function readyStoreId(ctx: Pick<CycleContext, "store" | "env" | "settings">): string | null {
  const storeId = ctx.store.getMeta(COLD_STORE_META);
  return coldRootStatus(ctx.settings().coldRoot, storeId, ctx.env) === "ready" ? storeId : null;
}

async function indexStep(ctx: CycleContext, sources: ReadonlyArray<TranscriptSource>) {
  let spent = 0;
  let failures = 0;
  let backlog = false;
  for (const source of sources) {
    if (ctx.stopped() || !ctx.settings().enabled) break;
    const doc = ctx.store.getDoc(source.id);
    if (!doc || doc.sealed || (isReadThrough(doc) && doc.check === "done")) continue;
    if (spent >= ctx.byteBudget) {
      backlog = true;
      break;
    }
    try {
      const settled = !isActive(source, ctx.clock());
      const fileRoots = [ctx.env.homeDir, ctx.env.volumesDir];
      const read = await readIntoIndex({ ...ctx, fileRoots, doc, source, settled });
      spent += read.bytes;
    } catch (err) {
      failures++;
      debugCatch("memory.index", err);
    }
  }
  return { backlog, failures };
}

/**
 * After a change of privacy rules, a session whose original is gone can only be checked from Desk's
 * copy. Without a copy it stays out of search.
 */
async function recheckStep(ctx: CycleContext) {
  let spent = 0;
  let failures = 0;
  const storeId = readyStoreId(ctx);
  if (!storeId) return { backlog: false, failures };
  for (const doc of ctx.store.listDocs()) {
    if (ctx.stopped() || !ctx.settings().enabled || readyStoreId(ctx) !== storeId) break;
    if (doc.check !== "due" || doc.sealed || doc.sourcePresent || !doc.coldPath || doc.coldStore !== storeId) continue;
    if (spent >= ctx.byteBudget) return { backlog: true, failures };
    try {
      const file = path.join(ctx.settings().coldRoot!, doc.coldPath);
      const fileRoots = [ctx.env.homeDir, ctx.env.volumesDir];
      const checked = await checkArchive({ file, cwd: doc.cwd, privacy: ctx.privacy, fileRoots });
      spent += checked.bytes;
      // A copy of another version says nothing about the text that was indexed.
      const sameVersion = doc.coldSourceSize === doc.size && doc.coldSourceMtimeMs === doc.mtimeMs;
      if (checked.sealed) ctx.store.seal(doc.id);
      else ctx.store.markRechecked(doc.id, sameVersion);
    } catch (err) {
      failures++;
      debugCatch("memory.recheck", err);
    }
  }
  return { backlog: false, failures };
}

/** A session sealed through any of its files is sealed in all of them, and loses any copy Desk made. */
function sealStep(ctx: CycleContext): void {
  const docs = ctx.store.listDocs();
  const sealed = new Set(docs.filter((d) => d.sealed).map((d) => `${d.provider}:${d.sessionId}`));
  // Also sessions whose source is gone: a rule added later can seal their recorded folder.
  for (const doc of docs) {
    if (!doc.sealed && doc.cwd && isPrivatePath(doc.cwd, ctx.privacy)) sealed.add(`${doc.provider}:${doc.sessionId}`);
  }
  const root = ctx.settings().coldRoot;
  for (const doc of docs) {
    if (!sealed.has(`${doc.provider}:${doc.sessionId}`)) continue;
    if (!doc.sealed) ctx.store.seal(doc.id);
    // Checked before each file: the drive can leave while a run is going.
    if (doc.coldPath && root && doc.coldStore === readyStoreId(ctx) && removeArchive(root, doc.coldPath)) {
      ctx.store.clearCold(doc.id, false);
    }
  }
}

function digestRecord(doc: MemoryDoc): Record<string, unknown> {
  return {
    provider: doc.provider,
    sessionId: doc.sessionId,
    subagent: doc.subagent,
    cwd: doc.cwd,
    startedAt: doc.startedAt,
    updatedAt: new Date(doc.mtimeMs).toISOString(),
    sourcePath: doc.sourcePath,
    ...doc.digest,
  };
}

/** True when the file is still as discovery saw it, so what was read is what will be copied. */
function unchanged(doc: MemoryDoc): boolean {
  try {
    const st = fs.lstatSync(doc.sourcePath);
    return st.isFile() && st.size === doc.size && Math.floor(st.mtimeMs) === doc.mtimeMs;
  } catch {
    return false;
  }
}

async function archiveStep(ctx: CycleContext, hot: ReadonlySet<string>) {
  let spent = 0;
  let failures = 0;
  const storeId = readyStoreId(ctx);
  if (!storeId) return { backlog: false, failures };
  for (const doc of dueForArchive(ctx.store.listDocs(), hot, storeId, ctx.clock())) {
    // Checked before each file: the drive can leave while a run is going.
    if (ctx.stopped() || !ctx.settings().enabled || readyStoreId(ctx) !== storeId) break;
    if (!isReadThrough(doc) || !unchanged(doc)) continue;
    if (spent >= ctx.byteBudget) return { backlog: true, failures };
    const root = ctx.settings().coldRoot!;
    const rel = doc.coldStore === storeId && doc.coldPath ? doc.coldPath : archiveRelPath(doc.provider, doc.id, doc.mtimeMs);
    try {
      const bytes = await writeArchive({
        root,
        rel,
        sourcePath: doc.sourcePath,
        sourceZstd: path.extname(doc.sourcePath) === ".zst",
        digest: digestRecord(doc),
        stillCurrent: () => unchanged(doc),
      });
      spent += doc.size;
      if (bytes === null) continue;
      ctx.store.markCold(doc.id, { path: rel, storeId, bytes, sourceSize: doc.size, sourceMtimeMs: doc.mtimeMs });
    } catch (err) {
      failures++;
      debugCatch("memory.archive", err);
    }
  }
  return { backlog: false, failures };
}

export function coldBytes(docs: ReadonlyArray<MemoryDoc>, storeId: string | null): number {
  return docs.reduce((sum, d) => sum + (d.coldStore === storeId && d.coldPath ? d.coldBytes : 0), 0);
}

function coldCapStep(ctx: CycleContext): void {
  const storeId = readyStoreId(ctx);
  const { coldRoot, coldCapMb, enabled } = ctx.settings();
  if (!storeId || !coldRoot || !enabled) return;
  const docs = ctx.store.listDocs();
  let total = coldBytes(docs, storeId);
  for (const doc of coldVictims(docs, storeId, ctx.clock())) {
    if (total <= coldCapMb * MEGABYTE || readyStoreId(ctx) !== storeId) break;
    if (!removeArchive(coldRoot, doc.coldPath!)) continue;
    ctx.store.clearCold(doc.id, true);
    total -= doc.coldBytes;
  }
}

async function warmCapStep(ctx: CycleContext): Promise<void> {
  if (!ctx.settings().enabled) return;
  const cap = () => ctx.settings().warmCapMb * MEGABYTE;
  if (ctx.store.sizeBytes() <= cap()) return;
  await ctx.store.reclaim();
  if (ctx.store.sizeBytes() <= cap()) return;
  // Go a tenth below the cap, so a full index is not trimmed again on every run.
  const over = () => ctx.store.sizeBytes() > cap() * WARM_TRIM_TO;
  const victims = warmVictims(ctx.store.listDocs(), readyStoreId(ctx), ctx.clock());
  const batch = Math.max(1, Math.ceil(victims.length / 50));
  for (let i = 0; i < victims.length && over() && !ctx.stopped(); i += batch) {
    for (const doc of victims.slice(i, i + batch)) ctx.store.evictText(doc.id);
    await ctx.store.reclaim();
  }
}

export async function runCycle(ctx: CycleContext): Promise<CycleReport> {
  const sources = await discoverTranscripts(ctx.env.homeDir);
  if (ctx.stopped()) return { backlog: false, failures: 0 };
  ctx.store.recordSources(sources);
  const indexed = await indexStep(ctx, sources);
  const rechecked = await recheckStep(ctx);
  sealStep(ctx);
  const hot = hotTier(sources, ctx.settings(), ctx.clock()).ids;
  const archived = await archiveStep(ctx, hot);
  coldCapStep(ctx);
  await warmCapStep(ctx);
  return {
    backlog: indexed.backlog || rechecked.backlog || archived.backlog,
    failures: indexed.failures + rechecked.failures + archived.failures,
  };
}
