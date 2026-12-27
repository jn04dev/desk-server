import { lineFacts, readTranscriptLines, type MemoryChunk } from "./extract.js";
import { createSealCheck } from "./seal.js";
import type { TranscriptSource } from "./sources.js";
import type { MemoryDoc, MemoryStore } from "./store.js";
import type { PrivacyPathPolicy } from "../privacy.js";

const FLUSH_CHUNKS = 500;
const YIELD_EVERY_LINES = 500;

export interface ReadRequest {
  readonly store: MemoryStore;
  readonly doc: MemoryDoc;
  readonly source: TranscriptSource;
  readonly privacy: PrivacyPathPolicy | undefined;
  /** Folders under which a tool's file argument is checked for sealed paths. */
  readonly fileRoots: ReadonlyArray<string>;
  /** The session has gone quiet, so a last line with no newline is complete. */
  readonly settled: boolean;
  readonly stopped: () => boolean;
}

export interface ReadResult {
  readonly bytes: number;
  readonly sealed: boolean;
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Runs the seal check over one of Desk's archived copies, for a session whose original is gone. */
export async function checkArchive(req: {
  readonly file: string;
  readonly cwd: string;
  readonly privacy: PrivacyPathPolicy | undefined;
  readonly fileRoots: ReadonlyArray<string>;
}): Promise<ReadResult> {
  const seal = createSealCheck(req.privacy, req.fileRoots, req.cwd || null);
  let sealed = false;
  let bytes = 0;
  let lines = 0;
  const reader = readTranscriptLines(req.file, {
    start: 0,
    zstd: true,
    settled: true,
    onOversized: (window) => {
      sealed ||= seal.window(window);
    },
  });
  for await (const line of reader) {
    bytes = line.end;
    if (line.text !== null) sealed ||= seal.line(line.text).sealed;
    if (sealed) break;
    if (++lines % YIELD_EVERY_LINES === 0) await nextTurn();
  }
  return { bytes, sealed };
}

/**
 * Reads what is new in one transcript: checks every line for sealed paths and, except for subagents,
 * puts what the person and the model said into the warm index. A transcript that only grew is read from
 * where the last read stopped; anything else is read again from the start.
 */
export async function readIntoIndex(req: ReadRequest): Promise<ReadResult> {
  const { store, doc, source, stopped } = req;
  const resume =
    !source.zstd &&
    !doc.warmEvicted &&
    doc.readOffset > 0 &&
    doc.readInode === source.inode &&
    source.size >= doc.readSize;
  if (!resume) store.resetText(doc.id);
  const seal = createSealCheck(req.privacy, req.fileRoots, doc.cwd || null);
  const fallbackIso = new Date(source.mtimeMs).toISOString();
  const start = resume ? doc.readOffset : 0;
  let offset = start;
  let cwd: string | null = null;
  let lines = 0;
  let pending: MemoryChunk[] = [];
  const flush = () => {
    store.appendText(doc.id, pending, { offset, cwd });
    pending = [];
  };
  let sealedInWindow = false;
  // Set when a half-written line already names a sealed path. The whole line will decide.
  let doubtful = false;
  const reader = readTranscriptLines(source.path, {
    start,
    zstd: source.zstd,
    // A compressed rollout is one Codex has finished with.
    settled: req.settled || source.zstd,
    onOversized: (window) => {
      sealedInWindow ||= seal.window(window);
    },
    onPartial: (text) => {
      doubtful = seal.window(text);
    },
  });
  for await (const line of reader) {
    if (sealedInWindow) {
      store.seal(doc.id);
      return { bytes: line.end - start, sealed: true };
    }
    if (line.text !== null) {
      const facts = lineFacts(line.text, source.provider, source.sessionId, fallbackIso, seal);
      if (facts.sealed) {
        store.seal(doc.id);
        return { bytes: line.end - start, sealed: true };
      }
      cwd ??= facts.cwd;
      if (!source.subagent) pending.push(...facts.chunks);
    }
    offset = line.end;
    if (pending.length >= FLUSH_CHUNKS) flush();
    if (++lines % YIELD_EVERY_LINES === 0) {
      await nextTurn();
      // Leave the read unfinished; the next run carries on from the last flush.
      if (stopped()) break;
    }
  }
  // A line still being written was neither checked nor indexed, so record only what was read: the
  // session is then not read through, and is neither archived nor skipped on the next run.
  if (sealedInWindow) {
    store.seal(doc.id);
    return { bytes: offset - start, sealed: true };
  }
  flush();
  if (!stopped()) store.finishRead(doc.id, { ...source, size: source.zstd ? source.size : offset }, !doubtful);
  return { bytes: offset - start, sealed: false };
}
