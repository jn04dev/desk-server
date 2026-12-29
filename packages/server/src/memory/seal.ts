import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  compilePrivatePathPatterns,
  DEFAULT_PRIVATE_PATH_PATTERN_SOURCES,
  isPrivatePath,
  type PrivacyPathPolicy,
} from "../privacy.js";
import {
  foldersMovedTo,
  looseChangedPaths,
  mayChangeFolder,
  mentionsPatchHeader,
  readPatchHeaders,
} from "./patchPaths.js";

/**
 * Decides whether a transcript touched a sealed folder. Sealed means: the session worked in one, or a
 * tool was given a path inside one, or a Codex patch named one. Shell command text is not otherwise
 * parsed for paths.
 *
 * A path is checked as written, with its `..` resolved as text (as most tools do), and as the system
 * would follow either through links. Any of these can seal; a path that cannot be followed does. So does a
 * patch whose files cannot be placed: a relative path when the folder it starts from is unclear.
 *
 * An absolute argument called just "path" that leads nowhere under `fileRoots` is as likely a web route
 * such as `/api/health`, so only the owner's own patterns can seal it. The name `.env` alone seals nothing, or every coding session would
 * be sealed: such a file counts as an ordinary file of its folder, and credential redaction does the rest.
 */

/** Raise when what this module looks at changes, so stored sessions are checked again. */
const SEAL_RULES_VERSION = 6;

const ENV_FILE_RE = /^\.env(?:\.|$)/;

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
  "move_path",
]);
/** Keys whose string value is itself JSON: Codex and Antigravity pass tool arguments that way. */
const ENCODED_KEYS = new Set(["arguments", "input", "args"]);
/** Keys whose text, or list of texts, may hold a Codex patch. A message or a tool's output is not one. */
const PATCH_KEYS = new Set([...ENCODED_KEYS, "cmd", "command", "patch"]);
/** Codex's record of an applied patch: an object with each changed file's absolute path as a key. */
const CHANGES_KEY = "changes";
const MAX_DEPTH = 16;
/** How many folders a patch may start from, and how many paths that may give, before it counts as unclear. */
const MAX_PATCH_FOLDERS = 64;
const MAX_PATCH_PATHS = 5_000;

const KEY_NAMES = [...FOLDER_KEYS, ...PATH_KEYS].join("|");
/** Lines without one of these have nothing to check, and are not parsed a second time. */
const MENTIONS_RE = new RegExp(`(?:${KEY_NAMES}|${CHANGES_KEY})\\\\*"`, "i");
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

/**
 * Where an absolute path leads, following each link before the `..` after it. The part that no longer
 * exists is taken as text. Null when a link leads nowhere or a folder may not be read. Opens no file.
 */
function followPath(file: string): string | null {
  const names = file.split(path.sep).filter((name) => name && name !== ".");
  for (let known = names.length; ; known--) {
    const existing = path.sep + names.slice(0, known).join(path.sep);
    try {
      return path.join(fs.realpathSync.native(existing), ...names.slice(known));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (known === 0 || (code !== "ENOENT" && code !== "ENOTDIR")) return null;
      if (isLink(existing)) return null;
    }
  }
}

function isLink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/** For a `.env` file, an ordinary name in the same folder; any other path as it is. */
function withoutEnvName(file: string): string {
  return ENV_FILE_RE.test(path.basename(file)) ? `${path.dirname(file)}${path.sep}env` : file;
}

/** `fileRoots[0]` is the home folder; `cwd` is what earlier lines of the session recorded. */
export function createSealCheck(
  privacy: PrivacyPathPolicy | undefined,
  fileRoots: ReadonlyArray<string>,
  cwd: string | null
): SealCheck {
  const seen = new Map<string, boolean>();
  let folder = cwd;
  const roots = fileRoots.flatMap((root) => [root, followPath(root) ?? root]);
  const underRoot = (file: string) => roots.some((root) => file.startsWith(`${root}${path.sep}`));
  /** The owner's patterns see a `.env` file's real name: only the built-in rule for that name is set aside. */
  const owner = compilePrivatePathPatterns(privacy?.privatePathPatterns);
  const namedByOwner = (file: string) => !owner.ok || owner.regexes.some((pattern) => pattern.test(file));

  type Kind = "folder" | "file" | "file or web route";
  const leadsToSealed = (value: string, kind: Kind): boolean => {
    const plain = path.resolve(value);
    const followed = followPath(value);
    const plainFollowed = followPath(plain);
    if (followed === null || plainFollowed === null) return true;
    const targets = [plain, followed, plainFollowed];
    const forms = [value, ...targets];
    if (forms.some(namedByOwner)) return true;
    if (kind === "file or web route" && !targets.some(underRoot)) return false;
    return forms.some((form) => isPrivatePath(kind === "folder" ? form : withoutEnvName(form), privacy));
  };
  const isSealed = (value: string, kind: Kind): boolean => {
    const id = `${kind}:${value}`;
    let answer = seen.get(id);
    if (answer === undefined) {
      answer = leadsToSealed(value, kind);
      if (seen.size < 5_000) seen.set(id, answer);
    }
    return answer;
  };

  /** Joined as text: `path.join` would drop a `..` that means something else after a link. */
  const absolute = (value: string, base: string | null): string => {
    if (value === "~" || value.startsWith("~/")) return `${fileRoots[0]!}${value.slice(1)}`;
    // With no folder on record it could be anywhere, so its own names decide.
    return path.isAbsolute(value) ? value : `${base ?? fileRoots[0]!}${path.sep}${value}`;
  };
  const check = (key: string, raw: string, base = folder): boolean => {
    let value = raw.trim();
    // Antigravity stores some arguments as a JSON string inside a string.
    if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!value || value.length > 4_096 || value.includes("\n")) return false;
    let kind: Kind = "file";
    if (FOLDER_KEYS.has(key)) kind = "folder";
    else if (key === "path" && path.isAbsolute(value)) kind = "file or web route";
    return isSealed(absolute(value, base), kind);
  };

  const looseKeys = (text: string): boolean => {
    let sealed = false;
    for (const match of text.matchAll(LOOSE_RE)) sealed = check(match[1]!.toLowerCase(), match[2]!) || sealed;
    return sealed;
  };
  const window = (text: string): boolean => {
    const sealed = looseKeys(text);
    return looseChangedPaths(text).some((file) => check("file_path", file)) || patchSealed({}, text) || sealed;
  };

  /** The folder a tool call names for itself, which its patch's relative paths start from. */
  const callFolder = (node: object): string | null => {
    const named = Object.entries(node).find(([name, value]) => FOLDER_KEYS.has(name.toLowerCase()) && typeof value === "string");
    const value = (named?.[1] as string | undefined)?.trim();
    return value ? absolute(value, folder) : folder;
  };
  const patchSealed = (node: object, text: unknown): boolean => {
    if (Array.isArray(text)) return text.some((part) => typeof part === "string" && patchSealed(node, part));
    if (typeof text !== "string" || !mentionsPatchHeader(text)) return false;
    const { files, possibleFiles, around } = readPatchHeaders(text);
    const start = callFolder(node);
    const isRelative = (file: string) => !path.isAbsolute(file) && file !== "~" && !file.startsWith("~/");
    // A backslash left in a path is an escape that was not read.
    if (possibleFiles.some((file) => file.includes("\\"))) return true;
    if (possibleFiles.some(isRelative) && mayChangeFolder(around)) return true;
    if (possibleFiles.some((file) => check("file_path", file, start))) return true;

    const relative = files.filter(isRelative);
    const folders = relative.length > 0 ? foldersMovedTo(around) : [];
    if (folders === null) return true;
    // A `cd` may fail, be undone when a subshell ends, or come after the patch and still apply, as in a loop,
    // so each one either counts or does not.
    const bases = new Set([start]);
    for (const to of folders) {
      for (const from of [...bases]) bases.add(absolute(to, from));
      if (bases.size > MAX_PATCH_FOLDERS) return true;
    }
    if (bases.size > 1 && bases.size * relative.length > MAX_PATCH_PATHS) return true;
    return (
      files.some((file) => check("file_path", file, start)) ||
      relative.some((file) => [...bases].some((base) => check("file_path", file, base)))
    );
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
    for (const [name, raw] of Object.entries(node)) {
      const key = name.toLowerCase();
      let value: unknown = raw;
      if (typeof raw === "string" && ENCODED_KEYS.has(key) && /^\s*[[{]/.test(raw)) {
        try {
          value = JSON.parse(raw);
        } catch {
          sealed = looseKeys(raw) || sealed;
        }
      }
      if (PATCH_KEYS.has(key)) sealed = patchSealed(node, value) || sealed;
      if (typeof value !== "string") {
        if (key === CHANGES_KEY && value && !Array.isArray(value)) {
          sealed = Object.keys(value).some((file) => path.isAbsolute(file) && check("file_path", file)) || sealed;
        }
        sealed = walk(value, depth + 1) || sealed;
      } else if (FOLDER_KEYS.has(key) || PATH_KEYS.has(key)) {
        sealed = check(key, value) || sealed;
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
      if (!MENTIONS_RE.test(text) && !mentionsPatchHeader(text)) return { cwd: null, sealed: false };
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
