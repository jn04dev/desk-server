import {
  DESK_CAPABILITIES_HEADER,
  TERMINAL_DIFF_CAPABILITY,
  type TerminalFormat,
  type TerminalLineDiffPatch,
  type TerminalSource,
  type WsTerminalDiffMessage,
} from "@desk-v2/schema";

export const TERMINAL_DIFF_MAX_RATIO = 0.7;
export const TERMINAL_DIFF_MAX_CHANGED_LINE_RATIO = 0.65;
export const TERMINAL_DIFF_DRAMATIC_LINE_DELTA_MIN = 20;
export const TERMINAL_DIFF_DRAMATIC_LINE_DELTA_RATIO = 0.5;

export interface WsTerminalFullFrameMessage {
  readonly type: "terminal";
  readonly paneId: string;
  readonly format: TerminalFormat;
  readonly source: TerminalSource;
  readonly lines: string;
  readonly at: number;
  readonly seq: number;
}

export type TerminalWsFramePayloadResult =
  | { readonly kind: "unchanged" }
  | {
      readonly kind: "full";
      readonly payload: WsTerminalFullFrameMessage;
      readonly json: string;
      readonly bytes: number;
    }
  | {
      readonly kind: "diff";
      readonly payload: WsTerminalDiffMessage;
      readonly json: string;
      readonly bytes: number;
    };

/**
 * Parses advertised capability tokens from `?caps=...` query parameters and/or
 * the `X-Desk-Capabilities` HTTP upgrade header (comma-separated, trimmed).
 */
export function parseTerminalCapabilities(
  qs: URLSearchParams,
  headers: Record<string, string | string[] | undefined>
): Set<string> {
  const caps = new Set<string>();
  const addTokens = (raw: string) => {
    for (const part of raw.split(",")) {
      const token = part.trim().toLowerCase();
      if (token) caps.add(token);
    }
  };
  for (const val of qs.getAll("caps")) {
    addTokens(val);
  }
  const hdrVal = headers[DESK_CAPABILITIES_HEADER];
  if (typeof hdrVal === "string") {
    addTokens(hdrVal);
  } else if (Array.isArray(hdrVal)) {
    for (const v of hdrVal) addTokens(v);
  }
  return caps;
}

export function hasTerminalDiffCapability(
  qs: URLSearchParams,
  headers: Record<string, string | string[] | undefined>
): boolean {
  return parseTerminalCapabilities(qs, headers).has(TERMINAL_DIFF_CAPABILITY);
}

// ---------------------------------------------------------------------------
// Lossless ANSI SGR Normalizer
// ---------------------------------------------------------------------------

interface SgrStyleState {
  styled: boolean;
  bg: boolean;
  reverse: boolean;
  underline: boolean;
  strike: boolean;
  overline: boolean;
  unknown: boolean;
}

function defaultSgrState(): SgrStyleState {
  return {
    styled: false,
    bg: false,
    reverse: false,
    underline: false,
    strike: false,
    overline: false,
    unknown: false,
  };
}

function cloneSgrState(s: SgrStyleState): SgrStyleState {
  return { ...s };
}

function paintsSpaces(s: SgrStyleState): boolean {
  return s.bg || s.reverse || s.underline || s.strike || s.overline || s.unknown;
}

function isPureResetParams(params: string): boolean {
  if (params === "" || params === "0") return true;
  const parts = params.split(";");
  return parts.length > 0 && parts.every((p) => p === "" || p === "0");
}

function startsWithResetParams(params: string): boolean {
  if (params === "" || params === "0") return true;
  const first = params.split(";", 1)[0] ?? "";
  return first === "" || first === "0";
}

function applySgrParams(prev: SgrStyleState, params: string): SgrStyleState {
  const next = cloneSgrState(prev);
  if (params === "") {
    return defaultSgrState();
  }
  const parts = params.split(";");
  for (let i = 0; i < parts.length; i++) {
    const rawPart = parts[i]!;
    if (rawPart === "" || rawPart === "0") {
      next.styled = false;
      next.bg = false;
      next.reverse = false;
      next.underline = false;
      next.strike = false;
      next.overline = false;
      next.unknown = false;
      continue;
    }

    // Handle colon-separated subparameters (e.g. 38:2::R:G:B, 48:5:N, 4:3)
    const colonIdx = rawPart.indexOf(":");
    if (colonIdx !== -1) {
      const lead = Number(rawPart.slice(0, colonIdx));
      next.styled = true;
      if (lead === 48) {
        next.bg = true;
      } else if (lead === 4) {
        const sub = rawPart.slice(colonIdx + 1);
        next.underline = sub !== "0";
      } else if (lead === 38 || lead === 58) {
        // foreground / underline color does not itself paint spaces
      } else {
        next.unknown = true;
      }
      continue;
    }

    const code = Number(rawPart);
    if (!Number.isInteger(code) || code < 0) {
      next.styled = true;
      next.unknown = true;
      continue;
    }

    next.styled = true;
    if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      next.bg = true;
    } else if (code === 49) {
      next.bg = false;
    } else if (code === 48) {
      next.bg = true;
      const mode = Number(parts[i + 1]);
      if (mode === 5) i += 2;
      else if (mode === 2) i += 4;
      else next.unknown = true;
    } else if (code === 38 || code === 58) {
      const mode = Number(parts[i + 1]);
      if (mode === 5) i += 2;
      else if (mode === 2) i += 4;
      else next.unknown = true;
    } else if (code === 7) {
      next.reverse = true;
    } else if (code === 27) {
      next.reverse = false;
    } else if (code === 4 || code === 21) {
      next.underline = true;
    } else if (code === 24) {
      next.underline = false;
    } else if (code === 9) {
      next.strike = true;
    } else if (code === 29) {
      next.strike = false;
    } else if (code === 53) {
      next.overline = true;
    } else if (code === 55) {
      next.overline = false;
    } else if (
      code === 1 ||
      code === 2 ||
      code === 3 ||
      code === 5 ||
      code === 6 ||
      code === 8 ||
      code === 22 ||
      code === 23 ||
      code === 25 ||
      code === 28 ||
      (code >= 30 && code <= 37) ||
      code === 39 ||
      code === 59 ||
      (code >= 90 && code <= 97)
    ) {
      // Safe foreground / text-weight SGR codes that do not paint space glyphs
    } else {
      next.unknown = true;
    }
  }
  return next;
}

type LineToken =
  | { readonly kind: "sgr"; readonly raw: string; readonly params: string }
  | { readonly kind: "other_esc"; readonly raw: string }
  | { readonly kind: "text"; text: string; readonly state: SgrStyleState };

// Matches any CSI SGR sequence ESC[<digits/semicolons/colons>m or other ESC sequences
// eslint-disable-next-line no-control-regex
const ESC_TOKEN_RE = /\x1B(?:\[([0-9;:]*)m|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

function collapseAndEmitTokens(
  rawTokens: ReadonlyArray<
    | { readonly kind: "sgr"; readonly raw: string; readonly params: string }
    | { readonly kind: "other_esc"; readonly raw: string }
    | { readonly kind: "text"; readonly text: string }
  >,
  initialState: SgrStyleState
): { readonly tokens: LineToken[]; readonly endState: SgrStyleState } {
  const out: LineToken[] = [];
  let runStartState = cloneSgrState(initialState);
  let curState = cloneSgrState(initialState);
  let pending: Array<{ readonly raw: string; readonly params: string }> = [];

  const flushPending = () => {
    for (const s of pending) {
      out.push({ kind: "sgr", raw: s.raw, params: s.params });
    }
    pending = [];
    runStartState = cloneSgrState(curState);
  };

  for (const tok of rawTokens) {
    if (tok.kind === "sgr") {
      if (isPureResetParams(tok.params)) {
        pending = runStartState.styled ? [{ raw: "\x1b[0m", params: "0" }] : [];
        curState = defaultSgrState();
      } else {
        if (startsWithResetParams(tok.params)) {
          pending = [];
        }
        const prevPending = pending[pending.length - 1];
        if (!prevPending || prevPending.raw !== tok.raw) {
          pending.push({ raw: tok.raw, params: tok.params });
        }
        curState = applySgrParams(curState, tok.params);
      }
    } else if (tok.kind === "other_esc") {
      flushPending();
      out.push(tok);
      curState = { ...curState, styled: true, unknown: true };
      runStartState = cloneSgrState(curState);
    } else if (tok.text.length > 0) {
      flushPending();
      out.push({ kind: "text", text: tok.text, state: cloneSgrState(curState) });
    }
  }

  flushPending();
  return { tokens: out, endState: curState };
}

function normalizeSingleAnsiLine(
  line: string,
  initialState: SgrStyleState
): { readonly line: string; readonly endState: SgrStyleState } {
  // Fast path: plain line with no escape codes
  if (!line.includes("\x1b")) {
    const trimmed = paintsSpaces(initialState) ? line : line.replace(/[ \t]+$/, "");
    return { line: trimmed, endState: initialState };
  }

  // Tokenize raw line
  const rawTokens: Array<
    | { readonly kind: "sgr"; readonly raw: string; readonly params: string }
    | { readonly kind: "other_esc"; readonly raw: string }
    | { readonly kind: "text"; readonly text: string }
  > = [];
  ESC_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ESC_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      rawTokens.push({ kind: "text", text: line.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if (match[1] !== undefined) {
      rawTokens.push({ kind: "sgr", raw, params: match[1] });
    } else {
      rawTokens.push({ kind: "other_esc", raw });
    }
    lastIndex = ESC_TOKEN_RE.lastIndex;
  }
  if (lastIndex < line.length) {
    rawTokens.push({ kind: "text", text: line.slice(lastIndex) });
  }

  // First pass: collapse consecutive SGRs and compute state per text token
  const pass1 = collapseAndEmitTokens(rawTokens, initialState);

  // Second pass: strip trailing ASCII spaces/tabs where active SGR does not paint spaces
  const trimmedTokens: Array<
    | { readonly kind: "sgr"; readonly raw: string; readonly params: string }
    | { readonly kind: "other_esc"; readonly raw: string }
    | { readonly kind: "text"; readonly text: string }
  > = pass1.tokens.map((t) =>
    t.kind === "text" ? { kind: "text", text: t.text } : t
  );

  let strippedAny = false;
  for (let i = pass1.tokens.length - 1; i >= 0; i--) {
    const tok = pass1.tokens[i]!;
    if (tok.kind === "sgr") {
      continue;
    }
    if (tok.kind === "other_esc") {
      break;
    }
    if (paintsSpaces(tok.state)) {
      break;
    }
    const stripped = tok.text.replace(/[ \t]+$/, "");
    if (stripped.length !== tok.text.length) {
      strippedAny = true;
      trimmedTokens[i] = { kind: "text", text: stripped };
    }
    if (stripped.length > 0) {
      break;
    }
  }

  // Re-collapse SGRs if stripping empty trailing text made SGRs adjacent
  const finalPass = strippedAny
    ? collapseAndEmitTokens(
        trimmedTokens.filter((t) => t.kind !== "text" || t.text.length > 0),
        initialState
      )
    : pass1;

  let out = "";
  for (const t of finalPass.tokens) {
    out += t.kind === "text" ? t.text : t.raw;
  }
  return { line: out, endState: finalPass.endState };
}

/**
 * Losslessly normalizes an ANSI terminal snapshot:
 * - Normalizes CRLF line breaks to LF
 * - Strips invisible trailing spaces/tabs per line (preserving spaces under bg/reverse/underline/strike/overline)
 * - Collapses redundant consecutive SGR sequences and empty style+reset pairs
 * - Strips redundant SGR resets when already in default reset state (preserving active cross-line resets)
 */
export function normalizeTerminalAnsi(input: string): string {
  if (!input) return "";
  const lf = input.includes("\r\n") ? input.replace(/\r\n/g, "\n") : input;
  const rawLines = lf.split("\n");
  let state = defaultSgrState();
  const outLines = new Array<string>(rawLines.length);
  for (let i = 0; i < rawLines.length; i++) {
    const res = normalizeSingleAnsiLine(rawLines[i]!, state);
    outLines[i] = res.line;
    state = res.endState;
  }
  return outLines.join("\n");
}

export function normalizeTerminalOutput(input: string, format: TerminalFormat): string {
  if (!input) return "";
  if (format === "ansi") {
    return normalizeTerminalAnsi(input);
  }
  const lf = input.includes("\r\n") ? input.replace(/\r\n/g, "\n") : input;
  return lf
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n");
}

// ---------------------------------------------------------------------------
// Line-Diff Computation & Reconstruction
// ---------------------------------------------------------------------------

export function splitTerminalLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.split("\n");
}

export function joinTerminalLines(lines: ReadonlyArray<string>): string {
  return lines.join("\n");
}

export interface ComputedTerminalLineDiff {
  readonly changed: boolean;
  readonly lineCount: number;
  readonly changedLines: ReadonlyArray<TerminalLineDiffPatch>;
}

export function computeTerminalLineDiff(
  prevLines: ReadonlyArray<string>,
  nextLines: ReadonlyArray<string>
): ComputedTerminalLineDiff {
  const changedLines: TerminalLineDiffPatch[] = [];
  const nextLen = nextLines.length;
  const prevLen = prevLines.length;

  for (let i = 0; i < nextLen; i++) {
    const nextLine = nextLines[i]!;
    if (i < prevLen) {
      if (prevLines[i] !== nextLine) {
        changedLines.push({ index: i, text: nextLine });
      }
    } else if (nextLine !== "") {
      // Newly grown slots default to "" on the receiver; only send non-empty new lines.
      changedLines.push({ index: i, text: nextLine });
    }
  }

  const changed = nextLen !== prevLen || changedLines.length > 0;
  return { changed, lineCount: nextLen, changedLines };
}

export function applyTerminalLineDiffLines(
  prevLines: ReadonlyArray<string>,
  diff: {
    readonly lineCount: number;
    readonly changedLines: ReadonlyArray<TerminalLineDiffPatch>;
  }
): string[] {
  const targetCount = Math.max(0, Math.floor(diff.lineCount));
  const out = prevLines.slice(0, targetCount);
  while (out.length < targetCount) {
    out.push("");
  }
  for (const patch of diff.changedLines) {
    if (patch.index >= 0 && patch.index < targetCount) {
      out[patch.index] = patch.text;
    }
  }
  return out;
}

export function applyTerminalLineDiff(
  prevText: string,
  diff: {
    readonly lineCount: number;
    readonly changedLines: ReadonlyArray<TerminalLineDiffPatch>;
  }
): string {
  return joinTerminalLines(applyTerminalLineDiffLines(splitTerminalLines(prevText), diff));
}

export function isDramaticLineCountChange(prevLineCount: number, nextLineCount: number): boolean {
  if (prevLineCount <= 0) return false;
  const delta = Math.abs(nextLineCount - prevLineCount);
  const threshold = Math.max(
    TERMINAL_DIFF_DRAMATIC_LINE_DELTA_MIN,
    Math.floor(prevLineCount * TERMINAL_DIFF_DRAMATIC_LINE_DELTA_RATIO)
  );
  return delta > threshold;
}

export function buildTerminalWsPayload(args: {
  readonly paneId: string;
  readonly format: TerminalFormat;
  readonly source: TerminalSource;
  readonly capturedAt: number;
  readonly prevLines: ReadonlyArray<string> | null;
  readonly nextLines: ReadonlyArray<string>;
  readonly nextText: string;
  readonly baseSeq: number;
  readonly seq: number;
  readonly forceFull?: boolean;
}): TerminalWsFramePayloadResult {
  const {
    paneId,
    format,
    source,
    capturedAt,
    prevLines,
    nextLines,
    nextText,
    baseSeq,
    seq,
    forceFull = false,
  } = args;

  const makeFull = (): TerminalWsFramePayloadResult => {
    const payload: WsTerminalFullFrameMessage = {
      type: "terminal",
      paneId,
      format,
      source,
      lines: nextText,
      at: capturedAt,
      seq,
    };
    const json = JSON.stringify(payload);
    return { kind: "full", payload, json, bytes: Buffer.byteLength(json, "utf8") };
  };

  if (forceFull || prevLines === null) {
    return makeFull();
  }

  const diff = computeTerminalLineDiff(prevLines, nextLines);
  if (!diff.changed) {
    return { kind: "unchanged" };
  }

  if (isDramaticLineCountChange(prevLines.length, nextLines.length)) {
    return makeFull();
  }

  // Fast short-circuit on scroll / full-screen redraw: skip diff serialization completely
  // when >65% of lines changed (avoids triple JSON.stringify on heavy terminal frames).
  if (
    nextLines.length > 0 &&
    diff.changedLines.length > nextLines.length * TERMINAL_DIFF_MAX_CHANGED_LINE_RATIO
  ) {
    return makeFull();
  }

  const diffPayload: WsTerminalDiffMessage = {
    type: "frame_diff",
    paneId,
    baseSeq,
    seq,
    format,
    source,
    lineCount: diff.lineCount,
    changedLines: diff.changedLines,
    capturedAt,
  };
  const diffJson = JSON.stringify(diffPayload);
  const diffBytes = Buffer.byteLength(diffJson, "utf8");
  const fullTextBytes = Buffer.byteLength(nextText, "utf8");

  // Because fullPayload wraps nextText (so fullBytes > fullTextBytes) and diffPayload wraps
  // changedLines (so diffBytes > changedTextBytes), diffBytes <= fullTextBytes * 0.7 guarantees
  // the diff is strictly within both byte-ratio budgets without serializing fullPayload at all.
  if (fullTextBytes > 0 && diffBytes <= fullTextBytes * TERMINAL_DIFF_MAX_RATIO) {
    return { kind: "diff", payload: diffPayload, json: diffJson, bytes: diffBytes };
  }

  const fullPayload: WsTerminalFullFrameMessage = {
    type: "terminal",
    paneId,
    format,
    source,
    lines: nextText,
    at: capturedAt,
    seq,
  };
  const fullJson = JSON.stringify(fullPayload);
  const fullBytes = Buffer.byteLength(fullJson, "utf8");

  if (diffBytes > fullBytes * TERMINAL_DIFF_MAX_RATIO) {
    return { kind: "full", payload: fullPayload, json: fullJson, bytes: fullBytes };
  }

  return { kind: "diff", payload: diffPayload, json: diffJson, bytes: diffBytes };
}
