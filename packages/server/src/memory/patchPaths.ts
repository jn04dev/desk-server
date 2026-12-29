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
  String.raw`(?:^|[\n"'\x60]|\\n)[ \t]*${HEADER}[ \t]*(?:\\*["'\x60])?((?:(?!\\+[nr])[^"\x60\n]){1,4096})`,
  "g"
);

export function mentionsPatchHeader(text: string): boolean {
  return HEADER_RE.test(text);
}

/** The text of a string literal: `\n` is a line break, and any other escaped character is itself. */
function unescapeText(text: string): string {
  return text.replace(/\\([\s\S])/g, (_, char: string) => (char === "n" ? "\n" : char === "r" ? "\r" : char));
}

/** The path in what follows a header. `quote` opened before the header; `literal` says a string holds the line. */
function headerPath(rest: string, quote: string, literal: boolean): string {
  const text = rest.trim();
  const first = text.charAt(0);
  if (quote && first === quote) return "";
  if (first === '"' || first === "'" || first === "`") return text.slice(1).split(first, 1)[0]!.trim();
  if (quote) return text.split(quote, 1)[0]!.trim();
  // The string may end on this line, with code after it.
  return (literal ? text.replace(/["`].*$/, "") : text).replace(/["'`][\s);,]*$/, "").trim();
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

  const isFileText = (line: string): boolean => {
    if (!inPatch) return false;
    const own = /^(?:[+-]|@@)/.test(line) || (/^[ \t]/.test(line) && (inChanges || !/^\s*\*\*\* /.test(line)));
    if (own && inUpdate) inChanges = true;
    return own;
  };
  const readMarkers = (line: string, literal: boolean): void => {
    for (const match of line.matchAll(MARKER_RE)) {
      const quote = match[1]!.trim();
      const rest = line.slice(match.index + match[0].length);
      if (match[3]) {
        const file = headerPath(rest, quote, literal);
        if (file) paths.push(file);
      }
      // A string that closes on this line holds no more of the patch.
      inPatch = match[2] !== "End Patch" && !(quote && rest.includes(quote));
      openQuote = inPatch ? quote || openQuote : "";
      if (match[3] !== "Move to") inUpdate = match[3] === "Update File";
      inChanges = false;
    }
  };

  for (const raw of text.split("\n")) {
    const closes = openQuote !== "" && raw.replace(/\\[\s\S]/g, "").includes(openQuote);
    if (closes) openQuote = "";
    // Checked before unescaping: in a patch with real line breaks, `\n` in a file's text is only text.
    if (isFileText(raw)) {
      if (closes) inPatch = false;
      continue;
    }
    const lines = unescapeText(raw).split("\n");
    const escaped = lines.length > 1;
    if (escaped) inPatch = false;
    for (const line of lines) if (!isFileText(line)) readMarkers(line, escaped || closes);
    // A string with escaped line breaks ends on its own line.
    if (escaped || (closes && !openQuote)) {
      inPatch = false;
      openQuote = "";
    }
  }
  return paths;
}

export function loosePatchHeaderPaths(text: string): string[] {
  return [...text.matchAll(LOOSE_HEADER_RE)].map((match) => match[1]!.replace(/\\+$/, ""));
}
