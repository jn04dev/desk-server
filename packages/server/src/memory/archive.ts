import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import type { MemoryProvider } from "@desk-v2/schema";

/** Writes, checks and removes Desk's Zstd copies. Callers have already checked the archive folder. */

const ARCHIVE_NAME_RE = /^(?:claude|codex|agy)\/\d{4}-\d{2}\/[0-9a-f]{32}\.jsonl\.zst$/;
const ZSTD_LEVEL = 10;

export function archiveRelPath(provider: MemoryProvider, id: string, mtimeMs: number): string {
  return `${provider}/${new Date(mtimeMs).toISOString().slice(0, 7)}/${id}.jsonl.zst`;
}

function digestPath(file: string): string {
  return file.replace(/\.jsonl\.zst$/, ".digest.json");
}

function hashing(hash: crypto.Hash): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
}

async function hashOfArchive(file: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  await pipeline(
    fs.createReadStream(file),
    zlib.createZstdDecompress(),
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        done();
      },
    })
  );
  return hash.digest("hex");
}

/** Creates the two folders under the archive root one level at a time, refusing any that is a link. */
function ensureFolders(root: string, rel: string): void {
  let dir = root;
  for (const part of path.dirname(rel).split("/")) {
    dir = path.join(dir, part);
    try {
      // Not recursive: if the drive has gone, this fails instead of building the tree somewhere else.
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (!fs.lstatSync(dir).isDirectory()) throw new Error("An archive folder is not a real folder");
    }
  }
}

export interface ArchiveInput {
  readonly root: string;
  readonly rel: string;
  readonly sourcePath: string;
  readonly sourceZstd: boolean;
  readonly digest: Record<string, unknown>;
  /** Asked last, so a copy of a transcript that moved on never replaces an older good one. */
  readonly stillCurrent: () => boolean;
}

/**
 * Compresses a transcript into the archive and reads the copy back before it takes its final name.
 * Returns the size of the archive file, or null when the transcript changed meanwhile.
 */
export async function writeArchive(input: ArchiveInput): Promise<number | null> {
  const { root, rel, sourcePath, sourceZstd } = input;
  if (!ARCHIVE_NAME_RE.test(rel)) throw new Error("Not an archive name");
  ensureFolders(root, rel);
  const file = path.join(root, rel);
  const partial = `${file}.partial`;
  fs.rmSync(partial, { force: true });
  const source = await fs.promises.open(sourcePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const written = crypto.createHash("sha256");
    const steps: Array<NodeJS.ReadableStream | NodeJS.ReadWriteStream | NodeJS.WritableStream> = [
      source.createReadStream(),
      ...(sourceZstd ? [zlib.createZstdDecompress()] : []),
      hashing(written),
      zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } }),
      fs.createWriteStream(partial, { flags: "wx", mode: 0o600 }),
    ];
    await pipeline(steps as [NodeJS.ReadableStream, NodeJS.WritableStream]);
    if ((await hashOfArchive(partial)) !== written.digest("hex")) throw new Error("Archive copy does not match");
    if (!input.stillCurrent()) {
      fs.rmSync(partial, { force: true });
      return null;
    }
    fs.renameSync(partial, file);
    fs.writeFileSync(digestPath(file), `${JSON.stringify(input.digest, null, 2)}\n`, { mode: 0o600 });
    return fs.statSync(file).size;
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  } finally {
    await source.close().catch(() => {});
  }
}

/**
 * Removes one of Desk's own archive files and its digest. Returns false, touching nothing, for any path
 * that is not an archive name inside the archive folder.
 */
export function removeArchive(root: string, rel: string): boolean {
  if (!ARCHIVE_NAME_RE.test(rel)) return false;
  const file = path.join(root, rel);
  const folder = path.dirname(file);
  let base: string;
  try {
    base = fs.realpathSync(root);
  } catch {
    // The drive or the folder has gone, so nothing was removed.
    return false;
  }
  try {
    // A folder swapped for a link would point the delete somewhere else.
    if (fs.realpathSync(folder) !== path.join(base, path.dirname(rel))) return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  for (const target of [file, digestPath(file)]) {
    try {
      if (fs.lstatSync(target).isFile()) fs.unlinkSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
  }
  return true;
}
