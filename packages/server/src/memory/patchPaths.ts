/**
 * Finds the files a Codex patch names in its headers, such as `*** Update File: src/a.ts`.
 *
 * Codex records a patch as it was sent: by itself, in a shell heredoc, or, most often, inside a script,
 * where it is a string with its line breaks written as `\n`. A header counts only where a patch can have
 * one: at the start of a line or of a quoted string, and not among the changed lines of a file.
 */

const HEADER = String.raw`\*\*\* (?:(?:Update|Add|Delete) File|Move to):`;
const HEADER_RE = new RegExp(HEADER);
/** A quote, if one opens right before the marker; the marker; for a header, its name. */
const MARKER_RE = /(^\s*|["'`])\*\*\* (?:(Begin Patch|End Patch)|(Update File|Add File|Delete File|Move to):)/g;
/** For text that cannot be parsed: a header after a line break or a quote, however deeply either is escaped. */
const LOOSE_HEADER_RE = new RegExp(
  String.raw`(?:^|[\n"'\x60]|\\n)(?:[ \t]|\\+t)*${HEADER}[ \t]*(?:\\*["'\x60])?((?:(?!\\+[nr])[^"\x60\n]){1,4096})`,
  "g"
);

export function mentionsPatchHeader(text: string): boolean {
  return HEADER_RE.test(text);
}

/** The text of a string literal: `\n` is a line break, and any other escaped character is itself. */
function unescapeText(text: string): string {
  return text.replace(/\\([\s\S])/g, (_, char: string) => (char === "n" ? "\n" : char === "r" ? "\r" : char));
}

/** Where a string that uses `quote` ends in `text`, or -1. */
function stringEnd(text: string, quote: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

/** The path in what follows a header. `quote` opened before the header; `literal` says a string holds the line. */
function headerPath(rest: string, quote: string, literal: boolean): string {
  if (quote && rest.startsWith(quote)) return "";
  const text = rest.trim();
  const first = text.charAt(0);
  if (first === '"' || first === "'" || first === "`") return text.slice(1).split(first, 1)[0]!.trim();
  if (quote) return text.split(quote, 1)[0]!.trim();
  // The string may end on this line, with code after it. An apostrophe can also be part of a name.
  const path = literal ? text.replace(/(?:["`]|'(?=\s*(?:[;),+\]}]|$))).*$/, "") : text;
  return path.replace(/["'`][\s);,]*$/, "").trim();
}

export function patchHeaderPaths(text: string): string[] {
  const paths: string[] = [];
  if (!mentionsPatchHeader(text)) return paths;
  let inPatch = false;
  let inUpdate = false;
  /** Past the first changed line of an updated file: a line that starts with a space is now the file's own. */
  let inChanges = false;
  /** The quote of the string that holds a patch with real line breaks, if a string does. */
  let openQuote = "";
  /** A quote that ended the line before, and so may open such a string. */
  let quoteBefore = "";

  const isFileText = (line: string): boolean => {
    if (!inPatch) return false;
    // A `<<-` heredoc may indent every line with tabs. A file's own line has a space, `+` or `-` first.
    const plain = line.replace(/^\t+/, "");
    const own = /^(?:[+-]|@@)/.test(plain) || (plain.startsWith(" ") && (inChanges || !/^\s*\*\*\* /.test(plain)));
    if (own && inUpdate) inChanges = true;
    return own;
  };
  const readMarkers = (line: string, literal: boolean): void => {
    // Only a patch's own lines and blank ones can stand in it, so anything else is past its end.
    if (inPatch && /^\s*[^\s*]/.test(line)) inPatch = false;
    for (const match of line.matchAll(MARKER_RE)) {
      const quote = match[1]!.trim();
      const rest = line.slice(match.index + match[0].length);
      if (match[3]) {
        const file = headerPath(rest, quote, literal);
        if (file) paths.push(file);
      }
      const opened = quote || (inPatch ? openQuote : quoteBefore);
      // A string that closes on this line holds no more of the patch.
      inPatch = match[2] !== "End Patch" && !(quote && rest.includes(quote));
      openQuote = inPatch ? opened : "";
      if (match[3] !== "Move to") inUpdate = match[3] === "Update File";
      inChanges = false;
    }
  };

  for (let raw of text.split("\n")) {
    const end = openQuote ? stringEnd(raw, openQuote) : -1;
    // Checked before unescaping: in a patch with real line breaks, `\n` in a file's text is only text.
    if (isFileText(raw)) {
      if (end < 0) continue;
      raw = raw.slice(end + 1);
      inPatch = false;
    }
    if (end >= 0) openQuote = "";
    const lines = unescapeText(raw).split("\n");
    const escaped = lines.length > 1;
    if (escaped) inPatch = false;
    for (const line of lines) if (!isFileText(line)) readMarkers(line, escaped || end >= 0);
    // A string with escaped line breaks ends on its own line.
    if (escaped || (end >= 0 && !openQuote)) {
      inPatch = false;
      openQuote = "";
    }
    quoteBefore = /<<-?\s*\S+$/.test(raw) ? "" : (/["'`]$/.exec(raw.trimEnd())?.[0] ?? "");
  }
  return paths;
}

/** A shell's `cd` or `pushd` where a command can start, and the folder it is given. */
const CD_RE =
  /(?:^|[;&|({\n"'`]|\b(?:then|do|else)\s)\s*(?:cd|pushd)\s+(?:-[LP]+\s+|--\s+)*((?:"[^"]*"|'[^']*'|\\.|[^\s;&|()<>"'\\])+)/g;

/** The folders a shell command names in a `cd` before its last patch, in order. Text inside a patch is left out. */
export function foldersBeforePatch(command: string): string[] {
  const last = command.lastIndexOf("*** Begin Patch");
  const before = command.slice(0, last >= 0 ? last : Math.max(command.search(HEADER_RE), 0));
  const shell = before.replace(/\*\*\* Begin Patch[\s\S]*?(?:\*\*\* End Patch|$)/g, "");
  return [...shell.matchAll(CD_RE)].map((match) =>
    match[1]!.replace(/"([^"]*)"|'([^']*)'|\\(.)/g, (_, double, single, char) => double ?? single ?? char)
  );
}

export function loosePatchHeaderPaths(text: string): string[] {
  return [...text.matchAll(LOOSE_HEADER_RE)].map((match) => match[1]!.replace(/['\\]+$/, ""));
}

/** An entry of Codex's record of changed files: `"/path/a.ts":{"type":"update"`. */
const LOOSE_CHANGE_RE = /"(\/[^"\\]{1,4096})\\*"\s*:\s*\{\s*\\*"(?:type|content|unified_diff|move_path)\\*"/g;

export function looseChangedPaths(text: string): string[] {
  return [...text.matchAll(LOOSE_CHANGE_RE)].map((match) => match[1]!);
}
