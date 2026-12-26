/** Web addresses in a command, written the way a server reads them. */

const MAX_ADDRESSES = 1024;

/** `/api/%61b`, `/api//ab`, `/api/./ab` and `/api/x/y/../../ab` are all `/api/ab`. */
function plainPath(word: string): string {
  if (!word.includes("/")) return word;
  const parts: string[] = [];
  for (const part of word.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** The choices of `{a,b}` or `[a-c]`. Numbers cannot spell a route, so `[1-9]` counts as one choice. */
function choices(group: string): string[] {
  if (group.startsWith("{")) return group.slice(1, -1).split(",");
  const from = group.charCodeAt(1);
  const to = group.charCodeAt(3);
  if (/\d/.test(group[1]!) || to < from) return [group[1]!];
  return Array.from({ length: to - from + 1 }, (_, i) => String.fromCharCode(from + i));
}

/** Every word that `{a,b}` and `[a-z]` can become, for `curl` and for the shell. Null when there are too many. */
export function expandGroups(word: string): string[] | null {
  let words = [word];
  for (;;) {
    const next = words.flatMap((w) => {
      const group = /\{[^{}]*\}|\[(?:[a-z]-[a-z]|\d+-\d+)(?::\d+)?\]/i.exec(w);
      if (!group) return [w];
      return choices(group[0]).map((c) => w.slice(0, group.index) + c + w.slice(group.index + group[0].length));
    });
    if (next.length > MAX_ADDRESSES) return null;
    if (next.length === words.length && next.every((w, i) => w === words[i])) return next;
    words = next;
  }
}

/** The command with its addresses made plain, or null when it can stand for too many of them to check. */
export function plainAddresses(command: string): string | null {
  const text = command
    .replace(/["'\\]/g, "")
    .replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const result: string[] = [];
  for (const word of text.split(/\s+/)) {
    const words = expandGroups(word);
    if (!words || result.length + words.length > MAX_ADDRESSES + text.length) return null;
    result.push(...words.map(plainPath));
  }
  return result.join(" ");
}
