export type TextRange = [start: number, end: number];

const MARKER_RE = /-{4,5} ?(BEGIN|END) ([A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?) ?-{4,5}/g;

// What stands between two lines of a key: a line break, an escaped one (JSON), or a space (`echo $KEY`).
const LINE_BREAK = /\r+\n?|\n/g;
const ESCAPED_BREAK = /(?<!\\)\\+(?:r\\+)?n/g; // starts once in each run of backslashes, to stay linear
const SPACE = /\s+/g;
// The rest of the BEGIN line and the empty lines below it.
const LEADING_BREAKS_RE = /(?:[ \t]*(?:[|│][ \t]*)?[\r\n]+)+/y;

// Quote marks, line numbers and diff signs in front of a line. Every part is optional, so it always matches.
const DECORATION_RE = /^[ \t>|│]*(?:\d+(?:[ \t]*[:|│→\t-]| +))?[ \t>|│]*[+-]?[ \t]*/;
const HEADER_RE = /^[A-Za-z][A-Za-z0-9-]*:/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}/;
const CHECKSUM_RE = /^=[A-Za-z0-9+/]{4}(?![A-Za-z0-9+/=])/;
const BLANK_RE = /^[ \t]*(?:[|│][ \t]*)?$/;
const QUOTED_START_RE = /["'`]([A-Za-z0-9+/]+={0,2})$/; // a string that opens with key data
const FLAT_KEY_END_RE = /[A-Za-z0-9+/]{40}(?:={0,2}| +[A-Za-z0-9+/]+={0,2}) *$/;
const CLIPPED_RE = /^(?:\\*["'`]|…|\.\.)/;

// Words, CamelCase names and paths made of them; commit and file hashes.
const WORDS_RE = /^(?:(?:[A-Z]?[a-z]+(?:[A-Z][a-z]+)*|[A-Z]{2,})?\d{0,4}(?:\/|$))+$/;
const HASH_RE = /^(?:[0-9a-f]{7,}|[0-9A-F]{7,})$/;

const LONG_RUN = 40; // enough base64 to be key data whatever follows it on the line
const LINE_RUN = 16; // enough to be key data on a line of its own
const MAX_BLANK_LINES = 3; // in a row, inside a key that is shown double-spaced
const MAX_PREFIX = 200; // characters in front of a marker on its line
const MAX_LEADING_WORDS = 12; // headers in a key that was flattened to one line

/** Whether a run of base64 characters reads as a word, a name or a path. */
export function looksLikeWords(run: string): boolean {
  return (run.length < 24 || run.includes("/")) && WORDS_RE.test(run);
}

function isKeyRun(line: string): boolean {
  return line !== "" && BASE64_RE.exec(line)?.[0] === line && !looksLikeWords(line) && !HASH_RE.test(line);
}

/** The length of a line that is long enough to be key data, or 0. */
function longKeyRun(line: string): number {
  const run = line.trimEnd();
  return run.length >= LINE_RUN && isKeyRun(run) ? run.length : 0;
}

interface Line {
  /** Where `content` starts in the whole text. */
  readonly at: number;
  readonly raw: string;
  /** The line without its prefix and decoration. */
  readonly content: string;
  readonly afterLineBreak: boolean;
}

function* splitLines(text: string, from: number, to: number, separator: RegExp, prefix: string): Generator<Line> {
  const segment = text.slice(from, to);
  const line = (start: number, end: number, afterLineBreak: boolean): Line => {
    const part = segment.slice(start, end);
    const raw = prefix && part.startsWith(prefix) ? part.slice(prefix.length) : part;
    const content = raw.replace(DECORATION_RE, "");
    return { at: from + end - content.length, raw, content, afterLineBreak };
  };
  let start = 0;
  let afterLineBreak = false;
  for (const gap of segment.matchAll(separator)) {
    yield line(start, gap.index, afterLineBreak);
    start = gap.index + gap[0].length;
    afterLineBreak = /[\r\n]/.test(gap[0]);
  }
  yield line(start, segment.length, afterLineBreak);
}

/** What stands before a marker on its own line, such as a diff sign or a log prefix. */
function linePrefix(text: string, markerAt: number): string {
  const before = text.slice(Math.max(0, markerAt - MAX_PREFIX), markerAt);
  const lineStart = Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r")) + 1;
  return lineStart > 0 || markerAt <= MAX_PREFIX ? before.slice(lineStart) : "";
}

/** Where a key without its END marker stops: after the last line that is still key data. */
function clippedKeyEnd(text: string, markerAt: number, bodyAt: number, limit: number): number {
  LEADING_BREAKS_RE.lastIndex = bodyAt;
  const breaks = LEADING_BREAKS_RE.exec(text)?.[0].length ?? 0;
  const separator = breaks > 0 ? LINE_BREAK : /^[ \t]*\\+(?:r\\+)?n/.test(text.slice(bodyAt, bodyAt + 20)) ? ESCAPED_BREAK : SPACE;
  const flat = separator === SPACE;
  const lines = splitLines(text, bodyAt + breaks, limit, separator, flat ? "" : linePrefix(text, markerAt));

  let end = bodyAt;
  let width = 0; // longest key line so far; 0 until the key data starts
  let previous = 0;
  let inHeaders = false;
  let skipped = 0;
  let hashLike = false; // the key itself is made of hex digits
  let blanks = 0; // directly above this line, once the key data has started
  let doubleSpaced = false;
  let maybeWrapped = false; // the line above read as words; key data below shows it was a wrapped rest
  let padded = false; // the key data has ended; only a checksum can follow
  for (const { at, raw, content, afterLineBreak } of lines) {
    if (padded) {
      const checksum = CHECKSUM_RE.exec(content);
      return checksum ? at + checksum[0].length : end;
    }
    const run = BASE64_RE.exec(content)?.[0] ?? "";
    const tail = content.slice(run.length);
    const wholeLine = BLANK_RE.test(tail);
    if (width === 0) {
      if (run === "" && wholeLine) {
        inHeaders = false;
        continue;
      }
      if (flat && (run.length < LONG_RUN || looksLikeWords(run) || HASH_RE.test(run))) {
        if (afterLineBreak || ++skipped > MAX_LEADING_WORDS) break;
        continue;
      }
      if (!flat && (HEADER_RE.test(content) || (inHeaders && /^[ \t]/.test(raw)))) {
        inHeaders = true;
        continue;
      }
      hashLike = HASH_RE.test(run);
    }
    if (run === "") {
      if (wholeLine && ++blanks <= MAX_BLANK_LINES) continue;
      const checksum = width > 0 ? CHECKSUM_RE.exec(content) : null;
      return checksum ? at + checksum[0].length : end;
    }

    if (!hashLike && HASH_RE.test(run)) break;
    if (maybeWrapped && (blanks > 0 || run.length < LINE_RUN || looksLikeWords(run))) break;
    const clipped = CLIPPED_RE.test(tail);
    const words = looksLikeWords(run);
    const isPath = words && run.includes("/");
    const afterFullLine = blanks === 0 && previous >= width - 1; // a leading `+` may count as decoration
    let isKeyData: boolean;
    if (isPath) isKeyData = false;
    else if (clipped) isKeyData = true;
    else if (!wholeLine) isKeyData = !words && run.length >= (blanks > 0 ? LONG_RUN : LINE_RUN);
    else if (width === 0) isKeyData = true;
    else if (blanks > 0 && !doubleSpaced) isKeyData = !words && run.length >= LINE_RUN;
    // The last line of a key can read as a word, but then its length is a multiple of 4.
    else if (words) isKeyData = afterFullLine && width >= LONG_RUN && run.length % 4 === 0;
    else isKeyData = run.length >= LINE_RUN || previous >= width - 1;
    if (!isKeyData) {
      if (!words || !wholeLine || !afterFullLine || width < LONG_RUN) break;
      maybeWrapped = true;
      continue;
    }
    maybeWrapped = false;
    if (blanks > 0) doubleSpaced = true;
    blanks = 0;

    end = at + run.length;
    previous = run.length;
    width = Math.max(width, run.length);
    if (!wholeLine) break;
    padded = run.endsWith("=");
  }
  return end;
}

/**
 * Where a key without its BEGIN marker starts: at the first of the key lines above END. The line directly above END
 * can have any length, and so can the topmost one, which may be cut.
 */
function headlessKeyStart(text: string, from: number, markerAt: number): number {
  const before = text.slice(Math.max(from, markerAt - MAX_PREFIX), markerAt);
  const above = text.slice(from, markerAt);
  const lastLine = above.slice(Math.max(above.lastIndexOf("\n"), above.lastIndexOf("\r")) + 1);
  const words = lastLine.replace(DECORATION_RE, "");
  let separator = LINE_BREAK;
  let prefix = lastLine;
  let endsInKeyData = isKeyRun(words); // key data directly in front of END, on the same line
  if (/\\n[ \t]*$/.test(before)) separator = ESCAPED_BREAK;
  else if (endsInKeyData) prefix = "";
  else if (FLAT_KEY_END_RE.test(before)) {
    separator = SPACE;
    prefix = "";
    endsInKeyData = !before.endsWith(" ");
  } else if (words !== "") {
    // Words in front of END: a sentence about it, unless they are a log prefix that the lines above have too.
    if (prefix.length > MAX_PREFIX || !above.slice(0, above.length - prefix.length).includes(prefix)) return markerAt;
  }
  const lines = [...splitLines(text, from, markerAt, separator, prefix)];
  let start = markerAt;
  let seenBody = false; // a checksum is not the last line of key data
  let blanks = 0;
  for (let i = lines.length - (endsInKeyData ? 1 : 2); i >= 0; i--) {
    const { at, raw, content } = lines[i]!;
    const run = BASE64_RE.exec(content)?.[0] ?? CHECKSUM_RE.exec(content)?.[0] ?? "";
    if (!BLANK_RE.test(content.slice(run.length))) {
      const quoted = QUOTED_START_RE.exec(content)?.[1] ?? "";
      if (quoted !== "" && !looksLikeWords(quoted)) start = at + content.length - quoted.length;
      break;
    }
    if (run === "") {
      if (++blanks > MAX_BLANK_LINES) break;
      continue;
    }
    // The rest of a line that a narrow terminal wrapped has a longer key line above it.
    const isWrapped = seenBody && run.length < LONG_RUN && longKeyRun(lines[i - 1]?.content ?? "") > run.length;
    if (HASH_RE.test(run) || (looksLikeWords(run) && !isWrapped && (seenBody || run.includes("/")))) break;
    if (blanks > 0 && run.length < LINE_RUN) break;
    blanks = 0;
    // The prefix is already gone, so a `+` directly before the data is part of it.
    start = raw.length > content.length && text[at - 1] === "+" ? at - 1 : at;
    if (seenBody && run.length < LINE_RUN && !isWrapped) break;
    seenBody ||= !run.startsWith("=");
  }
  return start;
}

/**
 * Where the private keys in `text` are, whole or cut off at either end. The text between two markers is read at
 * most twice, so the time grows linearly with the text.
 */
export function privateKeyRanges(text: string): TextRange[] {
  const markers = [...text.matchAll(MARKER_RE)];
  const ranges: TextRange[] = [];
  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i]!;
    const next = markers[i + 1];
    const markerEnd = marker.index + marker[0].length;
    if (marker[1] === "END") {
      const previous = markers[i - 1];
      const start = headlessKeyStart(text, previous ? previous.index + previous[0].length : 0, marker.index);
      if (start < marker.index) ranges.push([start, markerEnd]);
    } else if (next?.[1] === "END" && next[2] === marker[2]) {
      ranges.push([marker.index, next.index + next[0].length]);
      i++;
    } else {
      ranges.push([marker.index, clippedKeyEnd(text, marker.index, markerEnd, next?.index ?? text.length)]);
    }
  }
  return ranges;
}
