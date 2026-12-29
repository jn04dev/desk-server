import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BackendMode } from "@desk-v2/schema";

/** Scripts from Jake's own setup. When one is installed Desk uses it; otherwise Desk drives the backend itself. */
export type LauncherName = "ff-neon-lead" | "ff-herdr-order" | "ff-neon-handover";

export function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** First `name` among these folders. Only absolute folders count, so a "." on PATH cannot pick a file from the cwd. */
export function findExecutable(name: string, dirs: ReadonlyArray<string>): string | null {
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, name);
    if (isExecutableFile(file)) return file;
  }
  return null;
}

export const splitPath = (value: string | undefined): string[] => (value ?? "").split(path.delimiter).filter(Boolean);

/** Looked up at each use, so installing or removing a script needs no restart. */
export function resolveLauncher(
  name: LauncherName,
  opts: { readonly mode: BackendMode; readonly ffBinDir?: string; readonly pathEnv?: string }
): string | null {
  // The scripts name no session, so from an embedded setup they would act on the user's own Herdr.
  if (opts.mode === "embedded") return null;
  const ffBinDir = opts.ffBinDir ?? path.join(os.homedir(), ".local", "bin");
  return findExecutable(name, [ffBinDir, ...splitPath(opts.pathEnv ?? process.env.PATH)]);
}
