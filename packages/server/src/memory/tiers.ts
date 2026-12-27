import type { MemorySettings } from "@desk-v2/schema";
import { MEGABYTE } from "./settings.js";
import type { MemoryDoc } from "./store.js";

/** Which session is in which tier, and what may be given up first. Pure rules, no file access. */

const DAY_MS = 86_400_000;

export interface SourceState {
  readonly id: string;
  readonly sessionId: string;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface Clock {
  readonly now: number;
  /** A transcript written this recently belongs to a session that is still going. */
  readonly quietMs: number;
  readonly liveSessionIds: ReadonlySet<string>;
}

export function isActive(source: { sessionId: string; mtimeMs: number }, clock: Clock): boolean {
  return clock.liveSessionIds.has(source.sessionId) || clock.now - source.mtimeMs < clock.quietMs;
}

/**
 * Hot is every running session, plus the newest of the rest that are younger than `hotDays` and fit
 * under the hot cap. `overCap` says the age window alone held more than the cap.
 */
export function hotTier(
  sources: ReadonlyArray<SourceState>,
  settings: MemorySettings,
  clock: Clock
): { readonly ids: ReadonlySet<string>; readonly bytes: number; readonly overCap: boolean } {
  const ids = new Set<string>();
  const cap = settings.hotCapMb * MEGABYTE;
  let bytes = 0;
  for (const s of sources) {
    if (isActive(s, clock)) {
      ids.add(s.id);
      bytes += s.size;
    }
  }
  let overCap = bytes > cap;
  for (const s of [...sources].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    if (ids.has(s.id) || clock.now - s.mtimeMs >= settings.hotDays * DAY_MS) continue;
    if (bytes + s.size > cap) {
      overCap = true;
      break;
    }
    ids.add(s.id);
    bytes += s.size;
  }
  return { ids, bytes, overCap };
}

/** True when the whole transcript has been read, and so checked for sealed paths, as it is now. */
export function isReadThrough(doc: MemoryDoc): boolean {
  return doc.readSize === doc.size && doc.readMtimeMs === doc.mtimeMs && doc.readInode === doc.inode;
}

/** Sessions that have left the hot tier and have no current copy in this archive. */
export function dueForArchive(
  docs: ReadonlyArray<MemoryDoc>,
  hot: ReadonlySet<string>,
  storeId: string,
  clock: Clock
): MemoryDoc[] {
  const session = (d: MemoryDoc) => `${d.provider}:${d.sessionId}`;
  // One sealed, uncleared or partly read file holds back every file of its session.
  const unread = (d: MemoryDoc) => d.sourcePresent && !isReadThrough(d);
  const held = new Set(docs.filter((d) => d.sealed || d.check !== "done" || unread(d)).map(session));
  return docs
    .filter((d) => {
      if (!d.sourcePresent || held.has(session(d)) || hot.has(d.id) || isActive(d, clock)) return false;
      if (d.coldPruned && d.coldSourceSize === d.size && d.coldSourceMtimeMs === d.mtimeMs) return false;
      if (d.coldStore !== storeId) return true;
      // A transcript that got shorter was rewritten by its tool: keep the fuller copy.
      if (d.size < d.coldSourceSize) return false;
      return d.coldSourceSize !== d.size || d.coldSourceMtimeMs !== d.mtimeMs;
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Archives to remove first: those whose original is still on disk, then the oldest. */
export function coldVictims(docs: ReadonlyArray<MemoryDoc>, storeId: string, clock: Clock): MemoryDoc[] {
  return docs
    .filter((d) => d.coldPath !== null && d.coldStore === storeId && !isActive(d, clock))
    .sort((a, b) => Number(b.sourcePresent) - Number(a.sourcePresent) || a.mtimeMs - b.mtimeMs);
}

/**
 * Sessions whose full text may leave the warm index: only text that can be read again, from the archive
 * or from the tool's own file. Archived sessions go first, then the oldest.
 */
export function warmVictims(
  docs: ReadonlyArray<MemoryDoc>,
  readyStoreId: string | null,
  clock: Clock
): MemoryDoc[] {
  const archived = (d: MemoryDoc) => d.coldPath !== null && d.coldStore === readyStoreId;
  return docs
    .filter(
      (d) =>
        !d.sealed &&
        !d.subagent &&
        !d.warmEvicted &&
        d.readOffset > 0 &&
        !isActive(d, clock) &&
        (archived(d) || d.sourcePresent)
    )
    .sort((a, b) => Number(archived(b)) - Number(archived(a)) || a.mtimeMs - b.mtimeMs);
}
