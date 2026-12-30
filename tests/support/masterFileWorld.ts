import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMasterFileIndexService, defaultMasterFileRoots, type MasterFileIndexApi } from "@desk-v2/server";
import type { Cleanup } from "./deskOverHerdr.js";

export const DAY_MS = 86_400_000;
export const NOW = Date.UTC(2026, 11, 24, 12);

type ServiceOptions = Partial<Parameters<typeof createMasterFileIndexService>[0]>;

/** Synthetic vault, scratch and (absent) Dev drive in a temp folder, with a clock the test moves. */
export function makeMasterFileWorld(cleanups: Cleanup) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-mfi-")));
  cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vaultDir = path.join(tmp, "vault");
  const work = path.join(vaultDir, "06 Work Projects");
  const mgh = path.join(vaultDir, "02 MGH");
  const scratch = path.join(tmp, "scratch");
  const dev = path.join(tmp, "Dev");
  const stateDir = path.join(tmp, "state");
  for (const dir of [work, mgh, scratch]) fs.mkdirSync(dir, { recursive: true });
  let nowMs = NOW;

  const write = (file: string, ageDays = 1, content = "content"): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    const seconds = (NOW - ageDays * DAY_MS) / 1000;
    fs.utimesSync(file, seconds, seconds);
    return file;
  };
  const roots = defaultMasterFileRoots({ vaultDir, scratchDir: scratch, devDir: dev });
  const service = (options: ServiceOptions = {}): MasterFileIndexApi =>
    createMasterFileIndexService({
      roots,
      stateDir,
      previewRoots: [scratch, vaultDir],
      clock: () => nowMs,
      ...options,
    });
  return { tmp, work, mgh, scratch, dev, stateDir, roots, write, service, advance: (ms: number) => (nowMs += ms) };
}
