/**
 * Finds the files a Codex patch names in its headers, such as `*** Update File: src/a.ts`.
 *
 * A patch sent by itself or in a shell heredoc is read exactly: a line of a patched file is never taken for
 * a header. Most patches are in a string inside a script, though, and telling a header there from other text
 * would take a full parser of that language. So there, whatever may be a header counts as one, at the cost
 * of now and then sealing a session that only wrote about a sealed file.
 */

const HEADER = String.raw`\*\*\* (?:(?:Update|Add|Delete) File|Move to):`;
const HEADER_RE = new RegExp(HEADER);
const LINE_RE = /^\s*\*\*\* (?:(Begin Patch|End Patch|End of File)|(Update File|Add File|Delete File|Move to):([\s\S]*))/;
const HEREDOC_RE = /<<-?\s*(?:\\?\w|["'])/;
/** A header after a quote, a bracket or a line break, however deeply that is escaped. */
const LOOSE_HEADER_RE = new RegExp(
  String.raw`(^|[\n\r"'\x60}(]|\\(?:[nrt]|x0[aAdD]|u000[aAdD]))(?:[ \t]|\\+t)*${HEADER}`,
  "g"
);
const LINE_BREAK_RE = /[\n\r]|\\(?:[nr]|x0[aAdD]|u000[aAdD])/;
const MAX_PATH_CHARS = 4_096;

export interface PatchHeaders {
  /** Files named in patches that were read exactly. */
  readonly files: ReadonlyArray<string>;
  /** Files that text in a script may name. One can appear in several forms, where its end is unclear. */
  readonly possibleFiles: ReadonlyArray<string>;
  /** The text around the exact patches, and the part of it before the last of them. */
  readonly around: string;
  readonly before: string;
}

export function mentionsPatchHeader(text: string): boolean {
  return HEADER_RE.test(text);
}

function headerPath(rest: string): string {
  const text = rest.trim();
  const quote = /^["'`]/.exec(text)?.[0];
  return quote ? text.slice(1).split(quote, 1)[0]!.trim() : text;
}

/** Reads the patch at `from`, up to its end marker or to a line that no patch can have. */
function readPatch(text: string, from: number): { files: string[]; end: number; stop: "marker" | "text" | "end" } {
  const files: string[] = [];
  let updating = false;
  /** Past the first changed line of an updated file: a line that starts with a space is now the file's own. */
  let inChanges = false;
  for (let at = from; at < text.length; ) {
    const newline = text.indexOf("\n", at);
    const next = newline < 0 ? text.length : newline + 1;
    // A `<<-` heredoc may indent every line with tabs. A file's own line has a space, `+` or `-` first.
    const line = text.slice(at, next).replace(/^\t+/, "").trimEnd();
    const marker: RegExpExecArray | null = line.startsWith(" ") && inChanges ? null : LINE_RE.exec(line);
    if (marker?.[2]) {
      const file = headerPath(marker[3]!);
      if (file) files.push(file);
      if (marker[2] !== "Move to") updating = marker[2] === "Update File";
      inChanges = false;
    } else if (marker) {
      if (marker[1] === "End Patch") return { files, end: next, stop: "marker" };
      if (marker[1] === "Begin Patch") updating = inChanges = false;
    } else if (/^(?:[ +-]|@@)/.test(line)) {
      inChanges ||= updating;
    } else if (line) {
      return { files, end: at, stop: "text" };
    }
    at = next;
  }
  return { files, end: text.length, stop: "end" };
}

/** What a script may mean as the path after a header. `quote` is the one right before it, with its backslashes. */
function possiblePaths(rest: string, quote: string): string[] {
  let text = rest.split(LINE_BREAK_RE, 1)[0]!.trimStart();
  const first = /^\\*["'`]/.exec(text)?.[0];
  if (first) {
    text = text.slice(first.length);
    // The string ended before any path, so the script adds one: written out next, or not known here.
    if (first === quote || /^\s*(?:[+,);\]}]|$)/.test(text)) {
      const next = /^[\s+,]*\\*["'`]/.exec(text)?.[0];
      if (!next) return [];
      text = text.slice(next.length);
    }
  }
  const ends: number[] = [];
  let ended = false;
  for (const match of text.matchAll(/["'`]/g)) {
    ends.push(match.index);
    // An apostrophe can be part of a name, unless code follows it.
    ended = match[0] !== "'" || /^\s*(?:[+,;:)\]}]|$)/.test(text.slice(match.index + 1, match.index + 64));
    if (ended || ends.length === 8) break;
  }
  if (!ended) ends.push(text.length);
  return ends.map((end) => text.slice(0, end).replace(/\\+$/, "").replace(/\\+'/g, "'").trim()).filter(Boolean);
}

export function readPatchHeaders(text: string): PatchHeaders {
  const files: string[] = [];
  let around = "";
  let before = "";
  let done = 0;
  const first = text.search(/\S/);
  const starts = new RegExp(String.raw`^[ \t]*(?=\*\*\* Begin Patch|${HEADER})`, "gm");
  for (let match = starts.exec(text); match; match = starts.exec(text)) {
    const alone = match.index + match[0].length === first;
    const lineBefore = text.slice(text.lastIndexOf("\n", match.index - 2) + 1, Math.max(match.index - 1, 0));
    if (alone || HEREDOC_RE.test(lineBefore)) {
      const patch = readPatch(text, match.index);
      if (patch.stop === "marker" || (alone && patch.stop === "end")) {
        files.push(...patch.files);
        around += `${text.slice(done, match.index)}\n`;
        before = around;
        done = starts.lastIndex = patch.end;
        continue;
      }
      // With no end marker from here on, no later patch has one either.
      if (patch.stop === "end") break;
    }
    // The match can be empty, which would find the same place again.
    starts.lastIndex = match.index + match[0].length + 1;
  }
  around += text.slice(done);

  const possibleFiles: string[] = [];
  for (const match of around.matchAll(LOOSE_HEADER_RE)) {
    let quoteFrom = match.index;
    while (around[quoteFrom - 1] === "\\") quoteFrom--;
    const tripled = around.slice(match.index - 2, match.index + 1) === match[1]!.repeat(3);
    const quote = tripled ? "" : around.slice(quoteFrom, match.index + match[1]!.length);
    const from = match.index + match[0].length;
    possibleFiles.push(...possiblePaths(around.slice(from, from + MAX_PATH_CHARS), quote));
  }
  return { files, possibleFiles, around, before };
}

const MOVE = String.raw`\b(?:cd|pushd|chdir|cwd|workdir|working_directory)\b`;
const MOVE_RE = new RegExp(MOVE, "i");
/** A folder given to `cd` in a form that has one reading: plain, or in quotes that hold nothing special. */
const PLAIN_FOLDER_RE = /\s+(?:--\s+)?(~|(?:~\/)?(?:[\w./@+,:%=][\w./@+,:%=-]*|'[^'"\\$`\n]*'|"[^"'\\$`\n]*"))(?=[\s;&|)]|$)/y;

/** Whether a script may run anything in another folder than its own. */
export function mayChangeFolder(script: string): boolean {
  return MOVE_RE.test(script);
}

/** The folders a shell command moves to, in order, or null when one of them is not plain to read. */
export function foldersMovedTo(command: string): string[] | null {
  const folders: string[] = [];
  for (const match of command.matchAll(new RegExp(MOVE, "gi"))) {
    PLAIN_FOLDER_RE.lastIndex = match.index + match[0].length;
    const folder = PLAIN_FOLDER_RE.exec(command)?.[1];
    if (!folder) return null;
    folders.push(folder.replace(/["']/g, ""));
  }
  return folders;
}

/** An entry of Codex's record of changed files: `"/path/a.ts":{"type":"update"`. */
const LOOSE_CHANGE_RE = /"(\/[^"\\]{1,4096})\\*"\s*:\s*\{\s*\\*"(?:type|content|unified_diff|move_path)\\*"/g;

export function looseChangedPaths(text: string): string[] {
  return [...text.matchAll(LOOSE_CHANGE_RE)].map((match) => match[1]!);
}
