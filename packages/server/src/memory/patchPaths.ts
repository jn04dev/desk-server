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
  /** The end of the last patch read, and the start and end of the line being looked at. */
  let done = 0;
  let line = 0;
  let lineEnd = text.indexOf("\n");
  const markers = new RegExp(String.raw`\*\*\* Begin Patch|${HEADER}`, "g");
  for (let match = markers.exec(text); match; match = markers.exec(text)) {
    const at = match.index;
    while (lineEnd >= 0 && lineEnd < at) {
      line = lineEnd + 1;
      lineEnd = text.indexOf("\n", line);
    }
    const start = Math.max(done, line);
    let indent = at;
    while (indent > start && /\s/.test(text[indent - 1]!)) indent--;
    let from = at;
    let quote = "";
    let escapedBreak = false;
    if (indent === start) {
      quote = quoteLeftOpen(text.slice(done, start));
    } else {
      const tail = text.slice(Math.max(start, at - 64), at);
      const opening = OPENING_QUOTE_RE.exec(tail);
      // An odd run of backslashes before a quote or an `n` escapes it.
      const before = tail.slice(0, opening?.index ?? ESCAPED_BREAK_RE.exec(tail)?.index ?? 0);
      const escape = before.replace(/\\+$/, "").length;
      const escaped = (before.length - escape) % 2 === 1;
      if (opening && !escaped) {
        quote = opening[0];
      } else if (!opening && !escaped && ESCAPED_BREAK_RE.test(tail)) {
        const open = openString(text.slice(start, at));
        quote = open?.quote ?? "";
        from = open ? start + open.from : at;
        escapedBreak = true;
      } else if (escaped) {
        // In a string inside another. Read the outer one's text by itself, or, if it started on an
        // earlier line, the rest of this line.
        const outer = openString(text.slice(start, at));
        const outerFrom = outer ? start + outer.from : at - tail.length + escape;
        const outerEnd = outer ? stringEnd(text, outer.quote, outerFrom) : lineEnd;
        const inner = unescapeText(text.slice(outerFrom, outerEnd < 0 ? text.length : outerEnd));
        // One line of a patched file, as when a script joins a list of lines, is not a script itself.
        const fileText = outer
          ? /^(?:[+-]|@@)/.test(inner) || (inner.startsWith(" ") && !inner.trimEnd().includes("\n"))
          : /^\t*(?:[+-]|@@)/.test(text.slice(start, start + 64));
        if (!fileText) paths.push(...patchHeaderPaths(inner));
        done = outerEnd < 0 ? text.length : outerEnd + (outer?.quote.length ?? 0);
        markers.lastIndex = Math.max(done, at + 1);
        continue;
      } else {
        continue;
      }
    }
    if (quote || escapedBreak) {
      let end = quote ? stringEnd(text, quote, from) : lineEnd;
      // With escaped line breaks, a string that seems to go on past its line was only an apostrophe.
      if (escapedBreak && lineEnd >= 0 && (end < 0 || end > lineEnd)) end = lineEnd;
      const body = text.slice(from, end < 0 ? text.length : end);
      // A plain quoted string with real line breaks is a shell's, where `\n` is only text.
      const plain = !escapedBreak && (quote === '"' || quote === "'") && body.includes("\n");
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
  /(?:^|[;&|({\n"'`]|\b(?:then|do|else)\s)[ \t]*(?:cd|pushd)\s+(?:-[LP]+\s+|--\s+)*((?:"[^"]*"|'[^']*'|\\.|[^\s;&|()<>"'\\])+)/g;

/** The text of a command before its last patch, without any whole patch in it. */
function shellBeforePatch(command: string): string {
  const markers = [...command.matchAll(new RegExp(String.raw`(^[ \t]*|["'\x60])\*\*\* Begin Patch|${HEADER}`, "gm"))];
  const last = markers.at(-1)?.index ?? 0;
  const ends = /(?:^\t*|\\n|["'`])\*\*\* End Patch/gm;
  let shell = "";
  let at = 0;
  for (const { index, 1: lead } of markers) {
    if (lead === undefined || index < at) continue;
    shell += command.slice(at, index + lead.length);
    ends.lastIndex = index;
    const end = ends.exec(command);
    if (!end || end.index > last) return shell;
    at = ends.lastIndex;
  }
  return shell + command.slice(at, Math.max(at, last));
}

/** The folders a shell command names in a `cd` before its last patch, in order. */
export function foldersBeforePatch(command: string): string[] {
  return [...shellBeforePatch(command).matchAll(CD_RE)].map((match) =>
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
