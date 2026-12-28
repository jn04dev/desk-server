import fs from "node:fs";
import zlib from "node:zlib";
import type { MemoryProvider } from "@desk-v2/schema";
import { parseTranscriptLine } from "../adapters/transcriptParser.js";
import { sanitizeForDisplay } from "../privacy.js";
import type { SealCheck } from "./seal.js";

/** A line longer than this is a tool's output, never something a person or a model said. */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_CHUNK_CHARS = 8_000;

export interface TranscriptLine {
  /** Null for a line over `MAX_LINE_BYTES`, which is skipped. */
  readonly text: string | null;
  /** Byte position just past the line's newline, in the uncompressed transcript. */
  readonly end: number;
}

const WINDOW_OVERLAP_BYTES = 16 * 1024;

/**
 * Yields the lines of a transcript from byte `start`. A last line without a newline may still be being
 * written, so it is left for the next read unless `settled`. Holds at most one line in memory.
 */
export async function* readTranscriptLines(
  file: string,
  opts: {
    readonly start: number;
    readonly zstd: boolean;
    readonly settled?: boolean;
    /** Given every part of a line over `MAX_LINE_BYTES`, in overlapping windows. */
    readonly onOversized?: (window: string) => void;
    /** Given the unfinished last line that is left for the next read. */
    readonly onPartial?: (text: string) => void;
  }
): AsyncGenerator<TranscriptLine> {
  const noFollow = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await fs.promises.open(file, noFollow);
  const raw = handle.createReadStream({ start: opts.zstd ? 0 : opts.start });
  const stream = opts.zstd ? raw.pipe(zlib.createZstdDecompress()) : raw;
  if (opts.zstd) raw.on("error", (err) => stream.destroy(err));
  let parts: Buffer[] = [];
  let held = 0;
  let oversized = false;
  let position = opts.zstd ? 0 : opts.start;
  let tail: Buffer = Buffer.alloc(0);
  const scan = (piece: Buffer) => {
    const window = Buffer.concat([tail, piece]);
    tail = Buffer.from(window.subarray(Math.max(0, window.length - WINDOW_OVERLAP_BYTES)));
    opts.onOversized?.(window.toString("utf8"));
  };
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let from = 0;
      for (;;) {
        const newline = chunk.indexOf(10, from);
        const piece = chunk.subarray(from, newline === -1 ? chunk.length : newline);
        position += piece.length;
        held += piece.length;
        if (oversized) {
          scan(piece);
        } else {
          parts.push(piece);
          if (held > MAX_LINE_BYTES) {
            oversized = true;
            scan(Buffer.concat(parts));
            parts = [];
          }
        }
        if (newline === -1) break;
        position += 1;
        yield { text: oversized ? null : Buffer.concat(parts).toString("utf8"), end: position };
        parts = [];
        held = 0;
        oversized = false;
        tail = Buffer.alloc(0);
        from = newline + 1;
      }
    }
    if (opts.settled && held > 0) {
      yield { text: oversized ? null : Buffer.concat(parts).toString("utf8"), end: position };
    } else if (held > 0 && !oversized) {
      opts.onPartial?.(Buffer.concat(parts).toString("utf8"));
    }
  } finally {
    raw.destroy();
    await handle.close().catch(() => {});
  }
}

export interface MemoryChunk {
  readonly role: "user" | "assistant";
  readonly at: string;
  readonly text: string;
}

export interface LineFacts {
  readonly chunks: ReadonlyArray<MemoryChunk>;
  /** The working folder the line records, if it records one. */
  readonly cwd: string | null;
  /** True when the line ran in a sealed folder or touched a sealed personal file. */
  readonly sealed: boolean;
}

export function lineFacts(
  line: string,
  provider: MemoryProvider,
  sessionId: string,
  fallbackIso: string,
  seal: SealCheck
): LineFacts {
  const chunks: MemoryChunk[] = [];
  for (const event of parseTranscriptLine(line, provider, false, fallbackIso, sessionId)) {
    if (event.role !== "user" && event.role !== "assistant") continue;
    const text = sanitizeForDisplay(event.text).slice(0, MAX_CHUNK_CHARS);
    if (text) chunks.push({ role: event.role, at: event.at, text });
  }
  return { chunks, ...seal.line(line) };
}
