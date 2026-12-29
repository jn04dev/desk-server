/**
 * Finds the files a Codex patch names in its headers, such as `*** Update File: src/a.ts`.
 *
 * Codex records a patch as it was sent: by itself, in a shell heredoc, or, most often, in a string inside
 * a script. So this first finds the text that holds the patch (the whole string, unescaped, if it is in
 * one), then reads that line by line. A line of a patched file is never taken for a header.
 */

const HEADER = String.raw`\*\*\* (?:(?:Update|Add|Delete) File|Move to):`;
const HEADER_RE = new RegExp(HEADER);
const LINE_RE = /^\s*\*\*\* (?:(Begin Patch|End Patch|End of File)|(Update File|Add File|Delete File|Move to):([\s\S]*))/;
const OPENING_QUOTE_RE = /(?:"""|'''|["'`])$/;
/** An escaped line break, and any indent after it. */
const ESCAPED_BREAK_RE = /\\n(?:[ \t]|\\t)*$/;
/** For text that cannot be parsed: a header after a line break or a quote, however deeply either is escaped. */
const LOOSE_HEADER_RE = new RegExp(
  String.raw`(?:^|[\n"'\x60]|\\n)(?:[ \t]|\\+t)*${HEADER}[ \t]*(?:\\*["'\x60])?((?:(?!\\+[nr])[^"\x60\n]){1,4096})`,
  "g"
);

export function mentionsPatchHeader(text: string): boolean {
  return HEADER_RE.test(text);
}

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", "\n": "" };

function unescapeText(text: string): string {
  return text.replace(/\\([\s\S])/g, (_, char: string) => ESCAPES[char] ?? char);
}

/** Where the string that uses `quote` ends, or -1. */
function stringEnd(text: string, quote: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text.startsWith(quote, i)) return i;
  }
  return -1;
}

/** The string still open at the end of `code`: its quote, and where its text starts. */
function openString(code: string): { quote: string; from: number } | null {
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "\\") i++;
    else if (/["'`]/.test(code[i]!)) {
      const triple = code[i]!.repeat(3);
      const quote = triple !== "```" && code.startsWith(triple, i) ? triple : code[i]!;
      const from = i + quote.length;
      const end = stringEnd(code, quote, from);
      if (end < 0) return { quote, from };
      i = end + quote.length - 1;
    }
  }
  return null;
}

/** The quote of a string that `code`, the lines before a patch, leaves open for it. */
function quoteLeftOpen(code: string): string {
  const line = code.trimEnd().split("\n").at(-1)!;
  const open = openString(line);
  // An apostrophe in a comment opens nothing, so a plain quote counts only as the last thing on its line.
  return open && (open.quote === "`" || open.quote.length === 3 || open.from === line.length) ? open.quote : "";
}

function headerPath(rest: string): string {
  const text = rest.trim();
  const quote = /^["'`]/.exec(text)?.[0];
  return quote ? text.slice(1).split(quote, 1)[0]!.trim() : text;
}

/**
 * Adds the files named in the patch at `from` to `paths` and returns where it stopped. `alone` says the
 * patch is not in a string, so it stops at its end marker or at a line that no patch can have.
 */
function readPatch(text: string, from: number, alone: boolean, paths: string[]): number {
  /** Whether the current file is updated, not added or deleted. Null before the first header. */
  let updating: boolean | null = null;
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
      if (file) paths.push(file);
      if (marker[2] !== "Move to") updating = marker[2] === "Update File";
      inChanges = false;
    } else if (marker) {
      if (marker[1] === "End Patch" && alone) return next;
      if (marker[1] !== "End of File") updating = inChanges = false;
    } else if (/^(?:[+-]|@@)/.test(line)) {
      inChanges = updating !== false;
    } else if (line.startsWith(" ")) {
      inChanges ||= updating === true;
    } else if (line) {
      if (alone) return at;
      updating = null;
      inChanges = false;
    }
    at = next;
  }
  return text.length;
}

export function patchHeaderPaths(text: string): string[] {
  const paths: string[] = [];
  if (!mentionsPatchHeader(text)) return paths;
  /** The end of the last patch read, and the start of the line being looked at. */
  let done = 0;
  let line = 0;
  const markers = new RegExp(String.raw`\*\*\* Begin Patch|${HEADER}`, "g");
  for (let match = markers.exec(text); match; match = markers.exec(text)) {
    const at = match.index;
    for (let next = text.indexOf("\n", line); next >= 0 && next < at; next = text.indexOf("\n", line)) line = next + 1;
    const start = Math.max(done, line);
    let from = at;
    let quote = "";
    let escapedOnly = false;
    if (!text.slice(start, at).trim()) {
      quote = quoteLeftOpen(text.slice(done, start));
    } else {
      const tail = text.slice(Math.max(start, at - 64), at);
      const opening = OPENING_QUOTE_RE.exec(tail);
      // An odd run of backslashes before a quote or an `n` escapes it.
      const escaped = (/\\*$/.exec(tail.slice(0, opening?.index ?? ESCAPED_BREAK_RE.exec(tail)?.index ?? 0))![0].length) % 2 === 1;
      if (opening && !escaped) {
        quote = opening[0];
      } else if (!opening && !escaped && ESCAPED_BREAK_RE.test(tail)) {
        const open = openString(text.slice(start, at));
        quote = open?.quote ?? "";
        from = open ? start + open.from : at;
        escapedOnly = !open;
      } else {
        continue;
      }
    }
    if (quote || escapedOnly) {
      const newline = text.indexOf("\n", at);
      const end = quote ? stringEnd(text, quote, from) : newline;
      const body = text.slice(from, end < 0 ? text.length : end);
      // A plain quoted string with real line breaks is a shell's, where `\n` is only text.
      const plain = (quote === '"' || quote === "'") && body.includes("\n");
      readPatch(plain ? body : unescapeText(body), 0, false, paths);
      done = end < 0 ? text.length : end + quote.length;
    } else {
      done = readPatch(text, at, true, paths);
    }
    markers.lastIndex = Math.max(done, at + 1);
  }
  return paths;
}

/** A shell's `cd` or `pushd` where a command can start, and the folder it is given. */
const CD_RE =
  /(?:^|[;&|({\n"'`]|\b(?:then|do|else)\s)\s*(?:cd|pushd)\s+(?:-[LP]+\s+|--\s+)*((?:"[^"]*"|'[^']*'|\\.|[^\s;&|()<>"'\\])+)/g;

/** The folders a shell command names in a `cd` before its last patch, in order. Text inside a whole patch is left out. */
export function foldersBeforePatch(command: string): string[] {
  const last = command.lastIndexOf("*** Begin Patch");
  const before = command.slice(0, last >= 0 ? last : Math.max(command.search(HEADER_RE), 0));
  const shell = before.replace(/(^[ \t]*|["'`])\*\*\* Begin Patch[\s\S]*?\*\*\* End Patch/gm, "$1");
  return [...shell.matchAll(CD_RE)].map((match) =>
    match[1]!.replace(/"([^"]*)"|'([^']*)'|\\(.)/g, (_, double, single, char) => double ?? single ?? char)
  );
}

export function loosePatchHeaderPaths(text: string): string[] {
  return [...text.matchAll(LOOSE_HEADER_RE)].map((match) => match[1]!.replace(/'(?=\s*(?:[;),+\]}\\]|$)).*$/, "").replace(/\\+$/, ""));
}

/** An entry of Codex's record of changed files: `"/path/a.ts":{"type":"update"`. */
const LOOSE_CHANGE_RE = /"(\/[^"\\]{1,4096})\\*"\s*:\s*\{\s*\\*"(?:type|content|unified_diff|move_path)\\*"/g;

export function looseChangedPaths(text: string): string[] {
  return [...text.matchAll(LOOSE_CHANGE_RE)].map((match) => match[1]!);
}
