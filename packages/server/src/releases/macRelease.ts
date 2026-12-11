import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import type { Hono } from "hono";
import {
  MAC_RELEASE_BUNDLE_ID,
  MAC_RELEASE_DOWNLOAD_PATH,
  MAX_MAC_RELEASE_BYTES,
  createMacReleaseManifestSchema,
  type MacReleaseManifest,
  type MacReleaseResponse,
} from "@desk-v2/schema";
import type { DeskConfig } from "../config.js";
import { timingSafeEqualHex } from "../security/guard.js";

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_HASH_CACHE_ENTRIES = 8;
const IO_CHUNK_BYTES = 64 * 1024;

interface HashCacheEntry {
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
  readonly sha256: string;
}

export interface VerifiedMacReleaseHandle {
  readonly manifest: MacReleaseManifest;
  readonly archiveReal: string;
  readonly sizeBytes: number;
  readonly handle: fs.promises.FileHandle;
}

export interface MacReleaseServiceApi {
  readonly releaseDir: string;
  readonly getLatestResponse: () => Promise<MacReleaseResponse>;
  readonly openVerifiedArchive: () => Promise<VerifiedMacReleaseHandle | null>;
}

export function resolveMacReleaseDir(cfg: Pick<DeskConfig, "stateDir" | "releases">): string {
  if (cfg.releases?.macDir && cfg.releases.macDir.trim()) {
    return path.resolve(cfg.releases.macDir.trim());
  }
  const envDir = process.env.DESK_MAC_RELEASE_DIR?.trim();
  if (envDir) {
    const expanded = envDir.startsWith("~/") ? path.join(os.homedir(), envDir.slice(2)) : envDir;
    return path.resolve(expanded);
  }
  return path.resolve(path.join(cfg.stateDir, "releases", "mac"));
}

export function resolveMacReleaseBundleId(cfg: Pick<DeskConfig, "releases">): string {
  const configured = cfg.releases?.macBundleId?.trim();
  if (configured) return configured;
  const envId = process.env.DESK_MAC_BUNDLE_ID?.trim();
  if (envId) return envId;
  return MAC_RELEASE_BUNDLE_ID;
}

function readManifestFromDir(
  rootReal: string,
  warn: (message: string) => void,
  manifestSchema: ReturnType<typeof createMacReleaseManifestSchema>
): MacReleaseManifest | null {
  const manifestPath = path.join(rootReal, "latest.json");
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = fs.openSync(manifestPath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      warn(`Unable to open latest.json (${code ?? "error"})`);
    }
    return null;
  }

  let rawText: string;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      warn("Ignoring latest.json: not a regular file");
      return null;
    }
    if (st.size <= 0 || st.size > MAX_MANIFEST_BYTES) {
      warn(`Ignoring latest.json: invalid size ${st.size} bytes`);
      return null;
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const read = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    rawText = buf.subarray(0, offset).toString("utf8");
  } catch {
    warn("Failed reading latest.json");
    return null;
  } finally {
    fs.closeSync(fd);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    warn("Ignoring latest.json: invalid JSON");
    return null;
  }

  const decoded = Schema.decodeUnknownEither(manifestSchema)(parsed);
  if (decoded._tag === "Left") {
    warn("Ignoring latest.json: schema validation failed");
    return null;
  }
  return decoded.right;
}

async function computeFileHandleSha256(
  handle: fs.promises.FileHandle,
  expectedSize: number
): Promise<string | null> {
  const hash = crypto.createHash("sha256");
  const buf = Buffer.allocUnsafe(Math.min(IO_CHUNK_BYTES, Math.max(1, expectedSize)));
  let offset = 0;
  while (offset < expectedSize) {
    const want = Math.min(buf.length, expectedSize - offset);
    const { bytesRead } = await handle.read(buf, 0, want, offset);
    if (bytesRead <= 0) return null;
    hash.update(buf.subarray(0, bytesRead));
    offset += bytesRead;
  }
  // Verify the file did not grow past expectedSize during hashing
  const extra = Buffer.allocUnsafe(1);
  const { bytesRead: trailing } = await handle.read(extra, 0, 1, offset);
  if (trailing > 0) return null;
  return hash.digest("hex");
}

function createArchiveWebStream(
  handle: fs.promises.FileHandle,
  sizeBytes: number,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  let offset = 0;
  let closed = false;

  const onAbort = () => {
    void closeOnce();
  };

  const closeOnce = async () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", onAbort);
    try {
      await handle.close();
    } catch {
      // ignore close errors on abort
    }
  };

  if (signal) {
    if (signal.aborted) {
      void closeOnce();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) {
        controller.close();
        return;
      }
      const remaining = sizeBytes - offset;
      if (remaining <= 0) {
        await closeOnce();
        controller.close();
        return;
      }
      try {
        const want = Math.min(IO_CHUNK_BYTES, remaining);
        const chunk = Buffer.allocUnsafe(want);
        const { bytesRead } = await handle.read(chunk, 0, want, offset);
        if (bytesRead <= 0) {
          await closeOnce();
          controller.error(new Error("Archive truncated during download"));
          return;
        }
        offset += bytesRead;
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, bytesRead));
        if (offset >= sizeBytes) {
          await closeOnce();
          controller.close();
        }
      } catch (err) {
        await closeOnce();
        controller.error(err);
      }
    },
    async cancel() {
      await closeOnce();
    },
  });
}

export function createMacReleaseService(
  releaseDir: string,
  opts: { readonly onWarn?: (message: string) => void; readonly expectedBundleId?: string } = {}
): MacReleaseServiceApi {
  const resolvedDir = path.resolve(releaseDir);
  const expectedBundleId = opts.expectedBundleId?.trim() || MAC_RELEASE_BUNDLE_ID;
  const manifestSchema = createMacReleaseManifestSchema(expectedBundleId);
  const warn = (message: string) => {
    if (opts.onWarn) {
      opts.onWarn(message);
    } else {
      console.warn(`[desk-v2 releases] ${message}`);
    }
  };
  const shaCache = new Map<string, HashCacheEntry>();
  const inFlightHashes = new Map<string, Promise<string | null>>();

  const getOrComputeSha256 = async (
    archiveReal: string,
    st: fs.Stats,
    handle: fs.promises.FileHandle
  ): Promise<string | null> => {
    const cached = shaCache.get(archiveReal);
    if (
      cached &&
      cached.dev === st.dev &&
      cached.ino === st.ino &&
      cached.mtimeMs === st.mtimeMs &&
      cached.ctimeMs === st.ctimeMs &&
      cached.size === st.size
    ) {
      return cached.sha256;
    }

    const flightKey = `${archiveReal}:${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
    const existing = inFlightHashes.get(flightKey);
    if (existing) return existing;

    const job = computeFileHandleSha256(handle, st.size)
      .then((digest) => {
        if (digest) {
          if (shaCache.size >= MAX_HASH_CACHE_ENTRIES) {
            const oldestKey = shaCache.keys().next().value;
            if (oldestKey !== undefined) shaCache.delete(oldestKey);
          }
          shaCache.set(archiveReal, {
            dev: st.dev,
            ino: st.ino,
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            size: st.size,
            sha256: digest,
          });
        }
        return digest;
      })
      .finally(() => {
        inFlightHashes.delete(flightKey);
      });

    inFlightHashes.set(flightKey, job);
    return job;
  };

  const openVerifiedArchive = async (): Promise<VerifiedMacReleaseHandle | null> => {
    let rootReal: string;
    try {
      rootReal = fs.realpathSync(resolvedDir);
      const dirStat = fs.statSync(rootReal);
      if (!dirStat.isDirectory()) return null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        warn(`Release directory unavailable (${code ?? "error"})`);
      }
      return null;
    }

    const manifest = readManifestFromDir(rootReal, warn, manifestSchema);
    if (!manifest) return null;

    const candidate = path.join(rootReal, manifest.filename);
    let archiveReal: string;
    try {
      archiveReal = fs.realpathSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      warn(`Archive file missing or unreadable (${code ?? "error"})`);
      return null;
    }

    const rootPrefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
    if (archiveReal === rootReal || !archiveReal.startsWith(rootPrefix)) {
      warn("Refusing archive whose realpath escapes the macOS release directory");
      return null;
    }

    const openFlags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0);

    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(archiveReal, openFlags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      warn(`Unable to open archive file (${code ?? "error"})`);
      return null;
    }

    let keepOpen = false;
    try {
      const st = await handle.stat();
      if (!st.isFile()) {
        warn("Refusing archive: not a regular file");
        return null;
      }
      if (st.size !== manifest.sizeBytes || st.size <= 0 || st.size > MAX_MAC_RELEASE_BYTES) {
        warn(`Refusing archive: size mismatch (disk=${st.size}, manifest=${manifest.sizeBytes})`);
        return null;
      }
      const actualSha = await getOrComputeSha256(archiveReal, st, handle);
      if (!actualSha || !timingSafeEqualHex(actualSha, manifest.sha256)) {
        warn("Refusing archive: SHA-256 checksum mismatch");
        return null;
      }
      keepOpen = true;
      return {
        manifest,
        archiveReal,
        sizeBytes: st.size,
        handle,
      };
    } catch {
      warn("Failed verifying macOS release archive");
      return null;
    } finally {
      if (!keepOpen) {
        await handle.close().catch(() => {});
      }
    }
  };

  return {
    releaseDir: resolvedDir,
    openVerifiedArchive,
    async getLatestResponse(): Promise<MacReleaseResponse> {
      const verified = await openVerifiedArchive();
      if (!verified) {
        return { available: false, release: null };
      }
      await verified.handle.close().catch(() => {});
      return {
        available: true,
        release: {
          ...verified.manifest,
          downloadPath: MAC_RELEASE_DOWNLOAD_PATH,
        },
      };
    },
  };
}

export function registerMacReleaseRoutes(app: Hono, service: MacReleaseServiceApi): void {
  app.get("/api/releases/mac/latest", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    const payload = await service.getLatestResponse();
    return c.json(payload, 200);
  });

  app.get("/api/releases/mac/download", async (c) => {
    const verified = await service.openVerifiedArchive();
    if (!verified) {
      c.header("Cache-Control", "no-store");
      c.header("X-Content-Type-Options", "nosniff");
      return c.json({ error: "No valid macOS release available" }, 404);
    }

    const { manifest, sizeBytes, handle } = verified;
    const headers = new Headers({
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${manifest.filename}"`,
      "Content-Length": String(sizeBytes),
      "X-Desk-Version": manifest.version,
      "X-Desk-Build": String(manifest.build),
      "X-Desk-Sha256": manifest.sha256,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
    if (c.req.method === "HEAD") {
      await handle.close().catch(() => {});
      return new Response(null, { status: 200, headers });
    }
    const stream = createArchiveWebStream(handle, sizeBytes, c.req.raw.signal);
    return new Response(stream, { status: 200, headers });
  });
}
