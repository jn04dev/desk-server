import type fs from "node:fs";

const NEWLINE = 0x0a;

export interface BackwardReadLimits {
  /** Bytes read per step. Peak memory is about one chunk plus the longest line. */
  readonly chunkBytes: number;
  /** Hard ceiling on the bytes read from one file. */
  readonly maxBytes: number;
}

async function readExactly(handle: fs.promises.FileHandle, start: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buf, filled, length - filled, start + filled);
    if (bytesRead <= 0) throw new Error("file shrank while it was being read");
    filled += bytesRead;
  }
  return buf;
}

/**
 * Read the first `size` bytes of a JSONL file from the end towards the start, one chunk at a time.
 * `onLines` gets each batch of complete lines in file order, newest batch first; return "stop" to
 * read no further. Chunks are split on newline bytes and a line cut by a seam is held back until its
 * start has been read, so every line arrives whole (UTF-8 included) and exactly once.
 *
 * Resolves with `hitCeiling: true` when `maxBytes` ran out before the start of the file or a "stop".
 * Throws when the file is truncated during the read.
 */
export async function readJsonlBackward(
  handle: fs.promises.FileHandle,
  size: number,
  limits: BackwardReadLimits,
  onLines: (lines: ReadonlyArray<string>) => "continue" | "stop"
): Promise<{ readonly hitCeiling: boolean }> {
  if (!Number.isInteger(limits.chunkBytes) || limits.chunkBytes <= 0 || !Number.isFinite(limits.maxBytes) || limits.maxBytes < 0) {
    throw new RangeError("Invalid backward read limits: chunkBytes must be a positive integer and maxBytes >= 0");
  }
  const floor = Math.max(0, size - limits.maxBytes);
  let pos = size;
  // Pieces, in file order, of the line whose start has not been read yet
  let pending: Buffer[] = [];

  while (pos > floor) {
    const start = Math.max(floor, pos - limits.chunkBytes);
    const chunk = await readExactly(handle, start, pos - start);
    pos = start;

    let linesFrom = 0;
    if (start > 0) {
      const newlineAt = chunk.indexOf(NEWLINE);
      if (newlineAt === -1) {
        pending.unshift(chunk);
        continue;
      }
      linesFrom = newlineAt + 1;
    }
    const text = Buffer.concat([chunk.subarray(linesFrom), ...pending]).toString("utf8");
    // Copy the cut line's tail so that holding it does not keep the whole chunk in memory
    pending = linesFrom > 0 ? [Buffer.from(chunk.subarray(0, linesFrom - 1))] : [];
    if (onLines(text.split("\n")) === "stop") return { hitCeiling: false };
  }
  return { hitCeiling: floor > 0 };
}
