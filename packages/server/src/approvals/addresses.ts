/** Web addresses in a command, written the way a server reads them. */

const MAX_ADDRESSES = 1024;

/** `{a,b}`, `{a..c}`, `[a-c]` and `[1-9:2]`, innermost first. */
const GROUP_RE = /\{[^{}]*\}|\[(?:[a-z]-[a-z]|\d+-\d+)(?::\d+)?\]/i;
const RANGE_RE = /^[{[](?:([a-z])(?:-|\.\.)([a-z])|(\d+)(?:-|\.\.)(\d+))(?:(?::|\.\.)-?\d+)?[}\]]$/i;

const decode = (text: string): string =>
  text.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** `/api//ab`, `/api/./ab` and `/api/x/y/../../ab` are all `/api/ab`. */
function plainPath(address: string): string {
  const parts: string[] = [];
  for (const part of address.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** What a group can stand for. Steps are ignored, so a range gives too many choices rather than too few. */
function choices(group: string, numbers: boolean): string[] | null {
  const range = RANGE_RE.exec(group);
  if (!range) return group.slice(1, -1).split(",");
  if (range[3] !== undefined) {
    // Numbers cannot spell a route, except as part of a code such as `%6[1-1]`.
    if (!numbers) return [range[3]];
    const [low, high] = [Number(range[3]), Number(range[4])].sort((a, b) => a - b) as [number, number];
    return high - low >= MAX_ADDRESSES ? null : Array.from({ length: high - low + 1 }, (_, i) => String(low + i));
  }
  const [low, high] = [range[1]!.charCodeAt(0), range[2]!.charCodeAt(0)].sort((a, b) => a - b) as [number, number];
  return Array.from({ length: high - low + 1 }, (_, i) => String.fromCharCode(low + i));
}

/**
 * Every word that the groups in it can make, for `curl` and for the shell. Null when there are too many.
 * Without `numbers`, a range such as `[1-500]` counts as its first number only.
 */
export function expandGroups(word: string, numbers = word.includes("%")): string[] | null {
  const done: string[] = [];
  let open = [word];
  while (open.length > 0) {
    const next: string[] = [];
    for (const w of open) {
      const group = GROUP_RE.exec(w);
      if (!group) {
        done.push(w);
        continue;
      }
      const all = choices(group[0], numbers);
      if (!all) return null;
      for (const c of all) next.push(w.slice(0, group.index) + c + w.slice(group.index + group[0].length));
      if (done.length + next.length > MAX_ADDRESSES) return null;
    }
    open = next;
  }
  return done;
}

/**
 * The command with its addresses made plain, or null when it can stand for too many of them to check.
 * The order is that of `curl`: first the groups, then the path without the query, then the codes.
 */
export function plainAddresses(command: string): string | null {
  const text = command.replace(/["'\\]/g, "");
  // In quotes, `{x y,z}` is one group. Read that way too, next to the reading in which a space ends a word.
  const inner = text.replace(/\{[^{}]*\}/g, (group) => group.replace(/\s+/g, "_"));
  // `curl` takes an escaped `\}` or `\,` as an ordinary character of the group it stands in. It sees `\\}` in
  // single quotes, but `\}` when the same text stands in double quotes, so both readings count.
  const pairs = command.replace(/\\([\s\S])/g, (pair, next: string) => (/[{}[\],\\]/.test(next) ? "_" : pair));
  const singles = command.replace(/\\[{}[\],]/g, "_");
  const escaped = [pairs, singles].map((t) => joinGroups(t.replace(/["'\\]/g, "")));
  const lines = [...new Set([text, inner, joinGroups(text), ...escaped])].map(plainLines);
  return lines.includes(null) ? null : lines.join("\n");
}

/** Closes the spaces between every pair of braces. A brace without a partner changes nothing. */
function joinGroups(text: string): string {
  const open: number[] = [];
  const pairs = new Map<number, number>();
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") open.push(i);
    else if (text[i] === "}" && open.length > 0) pairs.set(open.pop()!, i);
  }
  let end = -1;
  let result = "";
  for (let i = 0; i < text.length; i++) {
    end = Math.max(end, pairs.get(i) ?? -1);
    result += i < end && /\s/.test(text[i]!) ? "_" : text[i]!;
  }
  return result;
}

function plainLines(text: string): string | null {
  const lines: string[] = [];
  // Whole words first: in quotes, `;`, `|` and `&` are part of the address.
  for (const word of text.split(/\s+/)) {
    if (!/[;|&]/.test(word)) continue;
    const expanded = expandGroups(word);
    if (!expanded) return null;
    for (const w of expanded) lines.push(decode(w), plainPath(decode(w.split(/[?#]/)[0]!)));
  }
  for (const part of text.split(/[;|&\n]/)) {
    const words: string[] = [];
    for (const word of part.split(/\s+/)) {
      const expanded = expandGroups(word);
      if (!expanded) return null;
      words.push(...expanded);
    }
    // The words of one command stay together, for rules such as `db push`. Plain paths come on lines of
    // their own, so they can only add a match and never hide one.
    lines.push(words.map(decode).join(" "));
    for (const w of words) if (w.includes("/")) lines.push(plainPath(decode(w.split(/[?#]/)[0]!)));
  }
  return lines.join("\n");
}
