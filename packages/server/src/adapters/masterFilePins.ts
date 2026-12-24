import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Schema } from "effect";
import { MasterFilePin, type MasterFilePinTargetType } from "@desk-v2/schema";
import { debugCatch } from "../privacy.js";

const MAX_PINS = 200;
const MAX_PINS_FILE_BYTES = 1024 * 1024; // 1 MiB

const PinsFile = Schema.Struct({ version: Schema.Literal(1), pins: Schema.Array(MasterFilePin) });

export type PinWriteResult = "saved" | "full" | "write_failed";

/** Durable list of pins. It holds what was pinned; the index service decides which pins may be shown. */
export interface MasterFilePinStore {
  readonly list: () => ReadonlyArray<MasterFilePin>;
  readonly add: (pin: MasterFilePin) => PinWriteResult;
  readonly remove: (id: string) => PinWriteResult;
}

/** Same target, same id: pinning twice is one pin. */
export function masterFilePinId(targetType: MasterFilePinTargetType, target: string): string {
  const key = targetType === "project" ? target.toLowerCase() : target;
  return `pin-${crypto.createHash("sha256").update(`${targetType}:${key}`).digest("hex").slice(0, 16)}`;
}

function readPins(filePath: string): ReadonlyArray<MasterFilePin> {
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (err) {
    debugCatch("masterFilePins.open", err);
    return [];
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_PINS_FILE_BYTES) throw new Error("not a readable pins file");
    return Schema.decodeUnknownSync(PinsFile)(JSON.parse(fs.readFileSync(fd, "utf8"))).pins.slice(0, MAX_PINS);
  } catch (err) {
    // Keep the unreadable file: the next pin would otherwise overwrite every pin in it.
    const aside = `${filePath}.unreadable-${Date.now()}`;
    console.warn(`[desk-server] master-file-pins.json could not be read; kept as ${path.basename(aside)}.`);
    debugCatch("masterFilePins.read", err);
    try {
      fs.renameSync(filePath, aside);
    } catch (renameErr) {
      debugCatch("masterFilePins.keepUnreadable", renameErr);
    }
    return [];
  } finally {
    fs.closeSync(fd);
  }
}

function writePinsAtomic(filePath: string, pins: ReadonlyArray<MasterFilePin>): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.master-file-pins.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify({ version: 1, pins }, null, 2)}\n`, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

/** `stateDir` undefined keeps pins in memory only (demo mode). */
export function createMasterFilePinStore(stateDir: string | undefined): MasterFilePinStore {
  const filePath = stateDir ? path.join(stateDir, "master-file-pins.json") : null;
  let pins = filePath ? readPins(filePath) : [];

  const save = (next: ReadonlyArray<MasterFilePin>): PinWriteResult => {
    try {
      if (filePath) writePinsAtomic(filePath, next);
    } catch (err) {
      debugCatch("masterFilePins.write", err);
      return "write_failed";
    }
    pins = next;
    return "saved";
  };

  return {
    list: () => pins,
    add: (pin) => {
      const others = pins.filter((existing) => existing.id !== pin.id);
      return others.length >= MAX_PINS ? "full" : save([...others, pin]);
    },
    remove: (id) => save(pins.filter((pin) => pin.id !== id)),
  };
}
