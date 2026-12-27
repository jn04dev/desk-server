import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { MemoryColdStatus } from "@desk-v2/schema";
import { debugCatch, isPrivatePath, refuseControlChars, stripBidi, type PrivacyPathPolicy } from "../privacy.js";

/**
 * The cold archive folder. Desk writes and deletes only in a folder that holds its own marker file, so an
 * unmounted drive, a folder left behind under `/Volumes`, or a folder the owner filled with other things
 * is never written to or pruned.
 */

export const COLD_MARKER_NAME = ".desk-memory-store.json";
const MAX_COLD_ROOT_CHARS = 1024;

export interface ColdRootEnv {
  readonly homeDir: string;
  readonly stateDir: string;
  /** Where volumes mount (`/Volumes`). */
  readonly volumesDir: string;
  /** True when a volume is really mounted there, not a plain folder left on the startup disk. */
  readonly isMounted: (volumeDir: string) => boolean;
  readonly privacy?: PrivacyPathPolicy;
}

export function isVolumeMounted(volumeDir: string): boolean {
  try {
    return fs.statSync(volumeDir).dev !== fs.statSync(path.dirname(volumeDir)).dev;
  } catch {
    return false;
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** The volume folder `p` lies on, for a path under `volumesDir`; otherwise null. */
function volumeOf(p: string, volumesDir: string): string | null {
  if (!isInside(volumesDir, p) || p === volumesDir) return null;
  const name = path.relative(volumesDir, p).split(path.sep)[0]!;
  return path.join(volumesDir, name);
}

/** Why `candidate` is not a clean absolute path, or null when it is one. */
function refuseSyntax(candidate: string): string | null {
  if (candidate.length > MAX_COLD_ROOT_CHARS) return "The path is too long.";
  if (refuseControlChars(candidate) || stripBidi(candidate) !== candidate) {
    return "The path holds a control or direction character.";
  }
  if (!path.isAbsolute(candidate) || path.resolve(candidate) !== candidate) {
    return "Give a full path with no '.', '..' or trailing slash.";
  }
  return null;
}

/** Why the canonical path `candidate` may not hold the archive, or null when it may. */
function refuseLocation(candidate: string, env: ColdRootEnv): string | null {
  const home = realOrSelf(env.homeDir);
  const volumes = realOrSelf(env.volumesDir);
  const underHome = isInside(home, candidate) && candidate !== home;
  const volume = volumeOf(candidate, volumes);
  if (!underHome && !(volume && volume !== candidate)) {
    return "The folder must be inside your home folder or inside a folder on a mounted volume.";
  }
  if (isPrivatePath(candidate, env.privacy)) return "That folder is sealed.";
  // Raw transcripts hold whatever the agents saw, so they never go to a folder that syncs to a cloud.
  if (/[\\/]Library[\\/](?:CloudStorage|Mobile Documents)(?:[\\/]|$)/i.test(candidate)) {
    return "The archive cannot be in a cloud-synced folder.";
  }
  const providerRoots = [".claude", ".codex", ".gemini"].map((name) => path.join(home, name));
  for (const taken of [...providerRoots, realOrSelf(env.stateDir)]) {
    if (isInside(taken, candidate) || isInside(candidate, taken)) {
      return "The folder overlaps an agent's or Desk's own data folder.";
    }
  }
  return null;
}

/** Canonical form of the deepest existing ancestor, with the missing tail put back. */
function canonicalise(candidate: string): string {
  const tail: string[] = [];
  let cursor = candidate;
  while (cursor !== path.dirname(cursor) && !fs.existsSync(cursor)) {
    tail.unshift(path.basename(cursor));
    cursor = path.dirname(cursor);
  }
  return path.join(realOrSelf(cursor), ...tail);
}

function readMarker(root: string): { readonly storeId: string } | null {
  try {
    const file = path.join(root, COLD_MARKER_NAME);
    if (!fs.lstatSync(file).isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { storeId?: unknown };
    return typeof parsed.storeId === "string" && parsed.storeId ? { storeId: parsed.storeId } : null;
  } catch {
    return null;
  }
}

export type PreparedColdRoot =
  | { readonly ok: true; readonly root: string; readonly storeId: string }
  | { readonly ok: false; readonly status: 400 | 409; readonly error: string };

/**
 * Makes `candidate` the archive folder: it must be new, empty, or already marked as a Desk archive.
 * Creates the folder and its marker, so the volume has to be mounted now.
 */
export function prepareColdRoot(candidate: string, env: ColdRootEnv): PreparedColdRoot {
  const trimmed = candidate.trim();
  const bad = (error: string) => ({ ok: false, status: 400, error }) as const;
  const syntax = refuseSyntax(trimmed);
  if (syntax) return bad(syntax);
  if (isPrivatePath(trimmed, env.privacy)) return bad("That folder is sealed.");
  const root = canonicalise(trimmed);
  const location = refuseLocation(root, env);
  if (location) return bad(location);
  const volume = volumeOf(root, realOrSelf(env.volumesDir));
  if (volume && !env.isMounted(volume)) {
    return { ok: false, status: 409, error: "That drive is not mounted." };
  }
  try {
    const existing = fs.existsSync(root) ? fs.lstatSync(root) : null;
    if (existing && !existing.isDirectory()) return bad("That path is not a folder.");
    if (existing) {
      const marker = readMarker(root);
      if (marker) return { ok: true, root, storeId: marker.storeId };
      if (fs.readdirSync(root).some((name) => name !== ".DS_Store")) {
        return bad("Choose a new or empty folder: Desk will not take over a folder that holds other files.");
      }
    } else {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    }
    const storeId = crypto.randomUUID();
    fs.writeFileSync(
      path.join(root, COLD_MARKER_NAME),
      `${JSON.stringify({ storeId, createdAt: new Date().toISOString() })}\n`,
      { mode: 0o600, flag: "wx" }
    );
    return { ok: true, root, storeId };
  } catch (err) {
    debugCatch("memory.prepareColdRoot", err);
    return bad("Desk could not write to that folder.");
  }
}

/**
 * Whether the archive can be written now. Never creates the folder: if it or its marker is gone, the
 * archive waits.
 */
export function coldRootStatus(
  root: string | null,
  storeId: string | null,
  env: ColdRootEnv
): MemoryColdStatus {
  if (!root) return "not_configured";
  const volume = volumeOf(root, realOrSelf(env.volumesDir));
  if (volume && !env.isMounted(volume)) return "unmounted";
  if (refuseSyntax(root) || refuseLocation(root, env) || realOrSelf(root) !== root) return "unavailable";
  const marker = readMarker(root);
  return marker && marker.storeId === storeId ? "ready" : "unavailable";
}
