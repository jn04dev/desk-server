import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setBoundedMapEntry } from "../memoryGuard.js";

const DAY_STARTS_HOUR = 3;
export const LIVE_AGY_TRANSCRIPT_MAX_BYTES = 50 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
export const MAX_SCAN_LINE_BYTES = 1024 * 1024;
const MAX_FILE_SCAN_CACHE = 256;
const MAX_DAY_SCAN_CACHE = 16;
const SHARED_SCAN_TTL_MS = 30_000;

export interface LiveAgyDayTokenScanResult {
  readonly total: number;
  readonly turns: number;
}

interface CachedFileDayScan {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly total: number;
  readonly turns: number;
}

interface CachedDaySummary {
  readonly scannedAtMs: number;
  readonly result: LiveAgyDayTokenScanResult;
}

const fileScanCache = new Map<string, CachedFileDayScan>();
const dayScanCache = new Map<string, CachedDaySummary>();
const inFlightDayScans = new Map<string, Promise<LiveAgyDayTokenScanResult | null>>();

export function clearLiveAgyTokenScanCache(): void {
  fileScanCache.clear();
  dayScanCache.clear();
  inFlightDayScans.clear();
}

function logicalDayWindowMs(dayIso: string): { readonly startMs: number; readonly endMs: number } {
  const [y, m, d] = dayIso.split("-").map(Number);
  const start = new Date(y!, m! - 1, d!, DAY_STARTS_HOUR, 0, 0, 0);
  const end = new Date(y!, m! - 1, d! + 1, DAY_STARTS_HOUR, 0, 0, 0);
  return { startMs: start.getTime(), endMs: end.getTime() };
}

function parseIsoWithTz(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Stream-scan a single Antigravity `transcript.jsonl` in fixed 64 KB chunks without ever
 * materializing the whole file in RAM. Lines longer than `maxLineBytes` are skipped safely.
 */
export async function scanSingleAgyTranscriptStreamingAsync(
  filePath: string,
  startMs: number,
  endMs: number,
  opts: {
    readonly maxFileBytes?: number;
    readonly maxLineBytes?: number;
    readonly dayIso?: string;
  } = {}
): Promise<LiveAgyDayTokenScanResult | null> {
  const maxFileBytes = opts.maxFileBytes ?? LIVE_AGY_TRANSCRIPT_MAX_BYTES;
  const maxLineBytes = opts.maxLineBytes ?? MAX_SCAN_LINE_BYTES;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, flags);
  } catch {
    return null;
  }

  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxFileBytes || st.mtimeMs < startMs) {
      return null;
    }

    const cacheKey = opts.dayIso ? `${filePath}:${opts.dayIso}` : null;
    if (cacheKey) {
      const cached = fileScanCache.get(cacheKey);
      if (
        cached &&
        cached.dev === st.dev &&
        cached.ino === st.ino &&
        cached.size === st.size &&
        cached.mtimeMs === st.mtimeMs
      ) {
        return { total: cached.total, turns: cached.turns };
      }
    }

    const decoder = new StringDecoder("utf8");
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const seenSteps = new Set<number>();
    let total = 0;
    let turns = 0;
    let totalRead = 0;
    let carry = "";
    let skippingOversizedLine = false;

    const processLine = (line: string) => {
      if (!line || !line.includes("PLANNER_RESPONSE")) return;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (rec.type !== "PLANNER_RESPONSE") return;
      const createdMs = parseIsoWithTz(rec.created_at);
      if (createdMs === null || createdMs < startMs || createdMs >= endMs) return;
      if (typeof rec.step_index === "number" && Number.isInteger(rec.step_index)) {
        if (seenSteps.has(rec.step_index)) return;
        seenSteps.add(rec.step_index);
      }
      const inp =
        typeof rec.input_tokens === "number" && rec.input_tokens > 0 ? Math.trunc(rec.input_tokens) : 0;
      const out =
        typeof rec.output_tokens === "number" && rec.output_tokens > 0 ? Math.trunc(rec.output_tokens) : 0;
      if (inp + out <= 0) return;
      turns++;
      total += inp + out;
    };

    const feedText = (chunkText: string) => {
      let startIdx = 0;
      while (startIdx < chunkText.length) {
        const nlIdx = chunkText.indexOf("\n", startIdx);
        if (nlIdx === -1) {
          if (!skippingOversizedLine) {
            const tail = chunkText.slice(startIdx);
            if (carry.length + tail.length > maxLineBytes) {
              carry = "";
              skippingOversizedLine = true;
            } else {
              carry += tail;
            }
          }
          break;
        }
        if (skippingOversizedLine) {
          skippingOversizedLine = false;
          carry = "";
        } else {
          const piece = chunkText.slice(startIdx, nlIdx);
          if (carry.length + piece.length <= maxLineBytes) {
            processLine(carry ? carry + piece : piece);
          }
          carry = "";
        }
        startIdx = nlIdx + 1;
      }
    };

    while (totalRead < maxFileBytes) {
      const toRead = Math.min(buf.length, maxFileBytes - totalRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      feedText(decoder.write(buf.subarray(0, bytesRead)));
    }

    const trailing = decoder.end();
    if (trailing) feedText(trailing);
    if (!skippingOversizedLine && carry.length > 0 && carry.length <= maxLineBytes) {
      processLine(carry);
    }

    if (cacheKey) {
      setBoundedMapEntry(
        fileScanCache,
        cacheKey,
        {
          dev: st.dev,
          ino: st.ino,
          size: st.size,
          mtimeMs: st.mtimeMs,
          total,
          turns,
        },
        MAX_FILE_SCAN_CACHE
      );
    }
    return { total, turns };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function runLiveAgyBrainScanAsync(
  brainDir: string,
  dayIso: string
): Promise<LiveAgyDayTokenScanResult | null> {
  if (!brainDir) return null;
  let dirs: fs.Dirent[];
  try {
    dirs = await fs.promises.readdir(brainDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const { startMs, endMs } = logicalDayWindowMs(dayIso);
  let total = 0;
  let turns = 0;

  for (const entry of dirs) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const tPath = path.join(brainDir, entry.name, ".system_generated", "logs", "transcript.jsonl");
    try {
      const lst = await fs.promises.lstat(tPath);
      if (!lst.isFile() || lst.size > LIVE_AGY_TRANSCRIPT_MAX_BYTES || lst.mtimeMs < startMs) continue;
      const res = await scanSingleAgyTranscriptStreamingAsync(tPath, startMs, endMs, { dayIso });
      if (!res) continue;
      total += res.total;
      turns += res.turns;
    } catch {
      continue;
    }
  }
  return { total, turns };
}

/**
 * Shared single-flight, streaming, mtime-cached Antigravity daily token scanner.
 * Prevents `telemetry.ts` and `tokenLedger30d.ts` from concurrently scanning and
 * buffering 50 MB transcript files in full on the V8 heap every 60 seconds.
 */
export async function scanLiveAgyDayTokensStreamingAsync(
  brainDir: string,
  dayIso: string,
  opts: { readonly sharedTtlMs?: number; readonly nowMs?: number } = {}
): Promise<LiveAgyDayTokenScanResult | null> {
  if (!brainDir) return null;
  const key = `${brainDir}::${dayIso}`;
  const nowMs = opts.nowMs ?? Date.now();
  const sharedTtlMs = opts.sharedTtlMs ?? 0;
  if (sharedTtlMs > 0) {
    const cached = dayScanCache.get(key);
    if (cached && nowMs - cached.scannedAtMs < sharedTtlMs) {
      return cached.result;
    }
  }
  const existing = inFlightDayScans.get(key);
  if (existing) return existing;

  const job = runLiveAgyBrainScanAsync(brainDir, dayIso)
    .then((res) => {
      if (res) {
        setBoundedMapEntry(dayScanCache, key, { scannedAtMs: Date.now(), result: res }, MAX_DAY_SCAN_CACHE);
      }
      return res;
    })
    .finally(() => {
      if (inFlightDayScans.get(key) === job) {
        inFlightDayScans.delete(key);
      }
    });

  inFlightDayScans.set(key, job);
  return job;
}
