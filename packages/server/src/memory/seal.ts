import crypto from "node:crypto";
import path from "node:path";
import { DEFAULT_PRIVATE_PATH_PATTERN_SOURCES, isPrivatePath, type PrivacyPathPolicy } from "../privacy.js";

/**
 * Decides whether a transcript touched a sealed folder. Sealed means: the session worked in one, or a
 * tool was given a path inside one. Shell command text is not parsed for paths.
 *
 * A "path" argument outside `fileRoots` is as likely a web route such as `/api/health`, so it is not a
 * file. `.env` files are left to credential redaction, or every coding session would be sealed.
 */

/** Raise when what this module looks at changes, so stored sessions are checked again. */
const SEAL_RULES_VERSION = 3;

const FOLDER_KEYS = new Set(["cwd", "workdir", "working_directory"]);
const PATH_KEYS = new Set([
  "path",
  "file_path",
  "filepath",
  "notebook_path",
  "absolutepath",
  "targetfile",
  "scriptpath",
  "directorypath",
  "searchdirectory",
  "searchpath",
]);
/** Keys whose string value is itself JSON: Codex and Antigravity pass tool arguments that way. */
const ENCODED_KEYS = new Set(["arguments", "input", "args"]);
const MAX_DEPTH = 16;

const KEY_NAMES = [...FOLDER_KEYS, ...PATH_KEYS].join("|");
/** Lines without one of these have nothing to check, and are not parsed a second time. */
const MENTIONS_RE = new RegExp(`(?:${KEY_NAMES})\\\\*"`, "i");
/** For text that cannot be parsed or walked: any such key and value, however deeply its quotes are escaped. */
const LOOSE_RE = new RegExp(`"(${KEY_NAMES})\\\\*"\\s*:\\s*(?:\\\\*")+([^"\\\\]+)`, "gi");

export function privacyFingerprint(privacy: PrivacyPathPolicy | undefined): string {
  const rules = [SEAL_RULES_VERSION, DEFAULT_PRIVATE_PATH_PATTERN_SOURCES, privacy?.privatePathPatterns ?? []];
  return crypto.createHash("sha256").update(JSON.stringify(rules)).digest("hex");
}

export interface SealCheck {
  /** For a whole JSONL line. `cwd` is the working folder the line records, if any. */
  readonly line: (text: string) => { cwd: string | null; sealed: boolean };
  /** For a part of a line too long to parse. */
  readonly window: (text: string) => boolean;
}

/** `fileRoots[0]` is the home folder; `cwd` is what earlier lines of the session recorded. */
export function createSealCheck(
  privacy: PrivacyPathPolicy | undefined,
  fileRoots: ReadonlyArray<string>,
  cwd: string | null
): SealCheck {
  const seen = new Map<string, boolean>();
  let folder = cwd;
  const isSealed = (value: string): boolean => {
    let answer = seen.get(value);
    if (answer === undefined) {
      answer = isPrivatePath(value, privacy);
      if (seen.size < 5_000) seen.set(value, answer);
    }
    return answer;
  };

  const check = (key: string, raw: string): boolean => {
    let value = raw.trim();
    // Antigravity stores some arguments as a JSON string inside a string.
    if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!value || value.length > 4_096 || value.includes("\n")) return false;
    if (value === "~" || value.startsWith("~/")) value = path.join(fileRoots[0]!, value.slice(1));
    else if (!path.isAbsolute(value)) {
      if (!folder) return false;
      value = path.join(folder, value);
    }
    if (FOLDER_KEYS.has(key)) return isSealed(value);
    const onDisk = fileRoots.some((root) => value.startsWith(`${root}${path.sep}`));
    return onDisk && !path.basename(value).startsWith(".env") && isSealed(value);
  };

  const window = (text: string): boolean => {
    let sealed = false;
    for (const match of text.matchAll(LOOSE_RE)) sealed = check(match[1]!.toLowerCase(), match[2]!) || sealed;
    return sealed;
  };

  /** Set when `walk` stops short of the bottom, so the line needs the loose scan too. */
  let tooDeep = false;
  const walk = (node: unknown, depth: number): boolean => {
    if (!node || typeof node !== "object") return false;
    if (depth > MAX_DEPTH) {
      tooDeep = true;
      return false;
    }
    let sealed = false;
    for (const [name, value] of Object.entries(node)) {
      const key = name.toLowerCase();
      if (typeof value !== "string") {
        sealed = walk(value, depth + 1) || sealed;
      } else if (FOLDER_KEYS.has(key) || PATH_KEYS.has(key)) {
        sealed = check(key, value) || sealed;
      } else if (ENCODED_KEYS.has(key) && /^\s*[[{]/.test(value)) {
        try {
          sealed = walk(JSON.parse(value), depth + 1) || sealed;
        } catch {
          sealed = window(value) || sealed;
        }
      }
    }
    return sealed;
  };

  const recordedFolder = (entry: unknown): string | null => {
    const record = entry as { cwd?: unknown; payload?: { cwd?: unknown } } | null;
    const value = record?.cwd ?? record?.payload?.cwd;
    return typeof value === "string" && path.isAbsolute(value) ? value : null;
  };

  return {
    line: (text) => {
      if (!MENTIONS_RE.test(text)) return { cwd: null, sealed: false };
      let entry: unknown;
      try {
        entry = JSON.parse(text);
      } catch {
        return { cwd: null, sealed: window(text) };
      }
      const here = recordedFolder(entry);
      folder = here ?? folder;
      tooDeep = false;
      const sealed = walk(entry, 0);
      return { cwd: here, sealed: sealed || (tooDeep && window(text)) };
    },
    window,
  };
}
