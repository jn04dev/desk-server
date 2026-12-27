import fs from "node:fs";
import path from "node:path";
import { Schema } from "effect";
import { MemorySettings, MemorySettingsPatch } from "@desk-v2/schema";
import { debugCatch } from "../privacy.js";

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  enabled: false,
  hotDays: 14,
  hotCapMb: 10_240,
  warmCapMb: 4_096,
  coldCapMb: 51_200,
  coldRoot: null,
};

export const MEGABYTE = 1024 * 1024;

/**
 * Reads `settings.json`. A missing file gives the defaults. A file that cannot be read or understood
 * gives the defaults too, which leaves the engine off rather than running on guessed caps.
 */
export function loadMemorySettings(file: string): MemorySettings {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return Schema.decodeUnknownSync(MemorySettings)({ ...DEFAULT_MEMORY_SETTINGS, ...raw });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") debugCatch("memory.loadSettings", err);
    return DEFAULT_MEMORY_SETTINGS;
  }
}

export function saveMemorySettings(file: string, settings: MemorySettings): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Refuses unknown keys, so a misspelt cap is an error and not silently ignored. */
export function decodeMemorySettingsPatch(body: unknown): MemorySettingsPatch | null {
  const decoded = Schema.decodeUnknownEither(MemorySettingsPatch, { onExcessProperty: "error" })(body);
  if (decoded._tag === "Left") return null;
  // `partial` lets a key be present and undefined; drop those so they cannot erase a value.
  return Object.fromEntries(
    Object.entries(decoded.right).filter(([, value]) => value !== undefined)
  ) as MemorySettingsPatch;
}
