import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { MemoryProvider } from "@desk-v2/schema";
import { parseTranscriptLine } from "../adapters/transcriptParser.js";
import { isPrivatePath, sanitizeForDisplay, type PrivacyPathPolicy } from "../privacy.js";

/** A line longer than this is a tool's output, never something a person or a model said. */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_CHUNK_CHARS = 8_000;

export interface TranscriptLine {
  /** Null for a line over `MAX_LINE_BYTES`, which is skipped. */
  readonly text: string | null;
  /** Byte position just past the line's newline, in the uncompressed transcript. */
  readonly end: number;
}

/**
 * Yields the lines of a transcript from byte `start`. A last line without a newline may still be being
 * written, so it is left for the next read unless `settled`. Holds at most one line in memory.
 */
export async function* readTranscriptLines(
  file: string,
  opts: { readonly start: number; readonly zstd: boolean; readonly settled?: boolean }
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
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let from = 0;
      for (;;) {
        const newline = chunk.indexOf(10, from);
        const piece = chunk.subarray(from, newline === -1 ? chunk.length : newline);
        position += piece.length;
        held += piece.length;
        if (held > MAX_LINE_BYTES) {
          oversized = true;
          parts = [];
        } else if (!oversized) {
          parts.push(piece);
        }
        if (newline === -1) break;
        position += 1;
        yield { text: oversized ? null : Buffer.concat(parts).toString("utf8"), end: position };
        parts = [];
        held = 0;
        oversized = false;
        from = newline + 1;
      }
    }
    if (opts.settled && held > 0) {
      yield { text: oversized ? null : Buffer.concat(parts).toString("utf8"), end: position };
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

// The string body is written "unrolled" so a very long value cannot make the pattern backtrack.
const CWD_RE = /"(?:cwd|Cwd)":"([^"\\]*(?:\\.[^"\\]*)*)"/g;
const PATH_ARG_RE = /"(?:file_path|notebook_path|AbsolutePath|TargetFile|path)":"([^"\\]*(?:\\.[^"\\]*)*)"/g;

function unescapeJson(raw: string): string {
  try {
    const value = JSON.parse(`"${raw}"`) as string;
    // Antigravity stores some tool arguments as a JSON string inside a string.
    return value.length > 1 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  } catch {
    return raw;
  }
}

/**
 * Sealed means: the session worked in a sealed folder, or a tool call opened a file in a sealed folder
 * under one of `fileRoots`. A "path" argument elsewhere is as likely a web route such as `/api/health`.
 * `.env` files are left to credential redaction, or every coding session would be sealed.
 */
export function createSealCheck(
  privacy: PrivacyPathPolicy | undefined,
  fileRoots: ReadonlyArray<string>
): (line: string) => {
  cwd: string | null;
  sealed: boolean;
} {
  const seen = new Map<string, boolean>();
  const isSealed = (value: string): boolean => {
    let answer = seen.get(value);
    if (answer === undefined) {
      answer = path.isAbsolute(value) && isPrivatePath(value, privacy);
      if (seen.size < 5_000) seen.set(value, answer);
    }
    return answer;
  };
  return (line) => {
    let cwd: string | null = null;
    let sealed = false;
    for (const match of line.matchAll(CWD_RE)) {
      const value = unescapeJson(match[1]!);
      cwd ??= value || null;
      sealed ||= isSealed(value);
    }
    for (const match of line.matchAll(PATH_ARG_RE)) {
      const value = unescapeJson(match[1]!);
      const onDisk = fileRoots.some((root) => value.startsWith(`${root}${path.sep}`));
      if (onDisk && !path.basename(value).startsWith(".env")) sealed ||= isSealed(value);
    }
    return { cwd, sealed };
  };
}

export function lineFacts(
  line: string,
  provider: MemoryProvider,
  sessionId: string,
  fallbackIso: string,
  seal: ReturnType<typeof createSealCheck>
): LineFacts {
  const chunks: MemoryChunk[] = [];
  for (const event of parseTranscriptLine(line, provider, false, fallbackIso, sessionId)) {
    if (event.role !== "user" && event.role !== "assistant") continue;
    const text = sanitizeForDisplay(event.text).slice(0, MAX_CHUNK_CHARS);
    if (text) chunks.push({ role: event.role, at: event.at, text });
  }
  return { chunks, ...seal(line) };
}
