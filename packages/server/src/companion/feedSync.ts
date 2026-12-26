/**
 * Two-way, append-only sync of Space feed files (`<stateDir>/feeds/<spaceKey>.jsonl`).
 *
 * Privacy rules, all fail closed:
 * - A record without an explicit `local: false` is private. One private copy of an id blocks that id
 *   for good, whatever later or longer copies say. Private records and their ids are never put on the wire.
 * - A private Space does not sync at all: sealed live, sealed by the newest record of a Space that is not
 *   live, or listed in `excludeSpaces`, on either host.
 * - If Herdr cannot be read, nothing syncs, because nobody can say which Spaces are private.
 */
import fs from "node:fs";
import path from "node:path";
import type { Space } from "@desk-v2/schema";
import { MAX_FEED_FILE_READ_BYTES } from "../adapters/feedReader.js";
import { isLocalRecord, spaceKey } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";

export const SPACE_KEY_RE = /^[0-9a-f]{16}$/;
/**
 * Only the newest records of a Space sync (counted over both hosts together). Older history is never
 * back-filled, so the server's own file trimming and this sync cannot keep undoing each other, and a
 * first sync cannot push a host's recent messages out of the window the server reads.
 */
export const SYNC_WINDOW_ITEMS = 200;
export const SYNC_WINDOW_CHARS = 768 * 1024;
const MAX_TEXT_CHARS = 100_000;
const ROLES: ReadonlySet<string> = new Set(["user", "you", "assistant", "activity", "system"]);

export interface WireRecord {
  readonly id: string;
  readonly paneId: string | null;
  readonly role: string;
  readonly text: string;
  readonly at: string;
  readonly local: false;
  readonly turnReceipt?: unknown;
}

export interface SpaceScan {
  /** Shareable records, longest copy per id. */
  readonly records: ReadonlyMap<string, WireRecord>;
  /** Ids with at least one private copy. */
  readonly blocked: ReadonlySet<string>;
  readonly newestIsLocal: boolean;
}

/** `[id, text length, time in ms]` */
export type IndexEntry = readonly [string, number, number];
export type FeedIndex = Readonly<Record<string, ReadonlyArray<IndexEntry>>>;

export interface LiveSpaces {
  readonly herdrOnline: boolean;
  readonly spaces: ReadonlyArray<Space>;
}

const atMs = (at: unknown): number => {
  const ms = typeof at === "string" ? Date.parse(at) : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
};

/** The only fields that cross the wire. `_s` is dropped, so the receiving server redacts the text again. */
export function toWireRecord(raw: unknown): WireRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (isLocalRecord(r)) return null;
  const at = typeof r.at === "string" ? r.at : typeof r.ts === "string" ? r.ts : "";
  const role = typeof r.role === "string" ? r.role.toLowerCase() : "assistant";
  // eslint-disable-next-line no-control-regex
  if (typeof r.id !== "string" || !r.id || r.id.length > 256 || /[\x00-\x1f\x7f]/.test(r.id)) return null;
  if (typeof r.text !== "string" || !r.text.trim() || r.text.length > MAX_TEXT_CHARS) return null;
  if (!ROLES.has(role) || atMs(at) === 0) return null;
  const paneId = typeof r.paneId === "string" ? r.paneId : typeof r.pane_id === "string" ? r.pane_id : null;
  return {
    id: r.id,
    paneId,
    role,
    text: r.text,
    at,
    local: false,
    ...(r.turnReceipt && typeof r.turnReceipt === "object" ? { turnReceipt: r.turnReceipt } : {}),
  };
}

function readTail(file: string): string {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return "";
    const length = Math.min(st.size, MAX_FEED_FILE_READ_BYTES);
    const start = st.size - length;
    const buf = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const n = fs.readSync(fd, buf, got, length - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    const text = buf.subarray(0, got).toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

export function scanFeed(stateDir: string, key: string): SpaceScan {
  const records = new Map<string, WireRecord>();
  const blocked = new Set<string>();
  let newest = 0;
  let newestIsLocal = false;
  for (const line of readTail(path.join(stateDir, "feeds", `${key}.jsonl`)).split("\n")) {
    if (!line.trimStart().startsWith("{")) continue;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // a line still being written
    }
    const isLocal = isLocalRecord(raw);
    const ms = atMs(raw.at ?? raw.ts);
    if (ms > newest || (ms === newest && isLocal)) {
      newest = ms;
      newestIsLocal = isLocal;
    }
    const id = typeof raw.id === "string" ? raw.id : null;
    if (id === null) continue;
    if (isLocal) {
      blocked.add(id);
      records.delete(id);
      continue;
    }
    if (blocked.has(id)) continue;
    const rec = toWireRecord(raw);
    const prev = records.get(id);
    if (rec && (!prev || rec.text.length > prev.text.length)) records.set(id, rec);
  }
  return { records, blocked, newestIsLocal };
}

export function scanAllFeeds(stateDir: string): Map<string, SpaceScan> {
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(stateDir, "feeds"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const scans = new Map<string, SpaceScan>();
  for (const name of names) {
    const key = name.endsWith(".jsonl") ? name.slice(0, -6) : "";
    if (SPACE_KEY_RE.test(key)) scans.set(key, scanFeed(stateDir, key));
  }
  return scans;
}

export function privateSpaceKeys(
  live: LiveSpaces,
  scans: ReadonlyMap<string, SpaceScan>,
  excludeSpaces: ReadonlyArray<string>
): Set<string> {
  if (!live.herdrOnline) {
    throw new Error("Herdr is offline, so private Spaces cannot be identified; nothing was synced");
  }
  const keys = new Set<string>(excludeSpaces.map(spaceKey));
  const liveKeys = new Set<string>();
  for (const space of live.spaces) {
    liveKeys.add(space.spaceKey);
    if (isSpacePrivateForRemote(space)) keys.add(space.spaceKey);
  }
  for (const [key, scan] of scans) {
    if (!liveKeys.has(key) && scan.newestIsLocal) keys.add(key);
  }
  return keys;
}

export function indexFeeds(scans: ReadonlyMap<string, SpaceScan>, privateKeys: ReadonlySet<string>): FeedIndex {
  const out: Record<string, IndexEntry[]> = {};
  for (const [key, scan] of scans) {
    if (privateKeys.has(key) || scan.records.size === 0) continue;
    out[key] = [...scan.records.values()].map((r) => [r.id, r.text.length, atMs(r.at)] as const);
  }
  return out;
}

export interface FeedPlan {
  /** Ids to fetch from the companion, by Space key. */
  readonly pull: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Ids to send to the companion, by Space key. */
  readonly push: Readonly<Record<string, ReadonlyArray<string>>>;
}

export function planFeedSync(mine: FeedIndex, theirs: FeedIndex, privateKeys: ReadonlySet<string>): FeedPlan {
  const pull: Record<string, string[]> = {};
  const push: Record<string, string[]> = {};
  for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    if (!SPACE_KEY_RE.test(key) || privateKeys.has(key)) continue;
    const ids = new Map<string, { mine: number; theirs: number; at: number }>();
    for (const [side, entries] of [["mine", mine[key] ?? []], ["theirs", theirs[key] ?? []]] as const) {
      for (const [id, length, at] of entries) {
        const row = ids.get(id) ?? { mine: -1, theirs: -1, at: 0 };
        row[side] = Math.max(row[side], length);
        row.at = Math.max(row.at, at);
        ids.set(id, row);
      }
    }
    const newestFirst = [...ids].sort((a, b) => b[1].at - a[1].at || (a[0] < b[0] ? -1 : 1));
    let chars = 0;
    for (const [id, row] of newestFirst.slice(0, SYNC_WINDOW_ITEMS)) {
      chars += Math.max(row.mine, row.theirs);
      if (chars > SYNC_WINDOW_CHARS) break;
      if (row.mine > row.theirs) (push[key] ??= []).push(id);
      else if (row.theirs > row.mine) (pull[key] ??= []).push(id);
    }
  }
  return { pull, push };
}

export function pickRecords(
  scans: ReadonlyMap<string, SpaceScan>,
  want: Readonly<Record<string, ReadonlyArray<string>>>,
  privateKeys: ReadonlySet<string>
): Record<string, WireRecord[]> {
  const out: Record<string, WireRecord[]> = {};
  for (const [key, ids] of Object.entries(want)) {
    const scan = scans.get(key);
    if (!scan || privateKeys.has(key)) continue;
    const found = ids.map((id) => scan.records.get(id)).filter((r): r is WireRecord => r !== undefined);
    if (found.length > 0) out[key] = found;
  }
  return out;
}

/** Appends the records this host is missing. Never rewrites, truncates or deletes. Returns how many. */
export function appendFeedRecords(
  stateDir: string,
  key: string,
  incoming: ReadonlyArray<unknown>,
  privateKeys: ReadonlySet<string>
): number {
  if (!SPACE_KEY_RE.test(key) || privateKeys.has(key)) return 0;
  const scan = scanFeed(stateDir, key);
  const fresh = new Map<string, WireRecord>();
  for (const raw of incoming) {
    const rec = toWireRecord(raw);
    if (!rec || scan.blocked.has(rec.id)) continue;
    const have = Math.max(scan.records.get(rec.id)?.text.length ?? -1, fresh.get(rec.id)?.text.length ?? -1);
    if (rec.text.length > have) fresh.set(rec.id, rec);
  }
  if (fresh.size === 0) return 0;

  const dir = path.join(stateDir, "feeds");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const flags = fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(path.join(dir, `${key}.jsonl`), flags, 0o600);
  try {
    const size = fs.fstatSync(fd).size;
    const last = Buffer.alloc(1);
    // Start on a new line if the file ends part way through one.
    const lead = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a ? "\n" : "";
    const ordered = [...fresh.values()].sort((a, b) => atMs(a.at) - atMs(b.at));
    fs.writeSync(fd, lead + ordered.map((r) => JSON.stringify(r)).join("\n") + "\n", null, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  return fresh.size;
}
