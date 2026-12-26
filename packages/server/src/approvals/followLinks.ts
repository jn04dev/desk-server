import fs from "node:fs";
import path from "node:path";

/** Where paths lead on disk. One reader per check, so that nothing is looked up twice. */

const NOT_THERE = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG"]);
const MAX_LINKS = 40;
/** Together for all paths of one command. */
const MAX_MATCHES = 5000;
const MAX_STARS = 4;

const isNotThere = (error: unknown): boolean => NOT_THERE.has((error as NodeJS.ErrnoException).code ?? "");

/** A test for one part of a path with `*`, `?` or `[...]`, or null when the part is an ordinary name. */
function globTest(part: string): ((name: string) => boolean) | null {
  if (!/[*?[]/.test(part)) return null;
  // As in the shell, `*` leaves out hidden names.
  const mayMatch = (name: string): boolean => part.startsWith(".") || !name.startsWith(".");
  // Brackets have many forms (`[!a]`, `[^a]`, `[[:alpha:]]`), so they count as a match for any text.
  const simple = part.replace(/\[.*\]/s, "*").replace(/\*+/g, "*");
  // A pattern with many stars is slow to test, so it counts as a match for every name.
  if (simple.split("*").length - 1 > MAX_STARS) return mayMatch;
  const source = simple.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  const re = new RegExp(`^${source}$`, "is");
  return (name) => mayMatch(name) && re.test(name);
}

/**
 * Returns a function that gives every real path an absolute path can lead to, part by part: through links
 * (also links to something that is not there yet), globs and `..`. Parts that do not exist stay as written. It
 * throws when a part cannot be read, or when there is too much to look at.
 */
export function createLinkReader(): (target: string) => ReadonlyArray<string> {
  const seen = new Map<string, ReadonlyArray<string>>();
  let matches = 0;

  function step(target: string, links: number): ReadonlyArray<string> {
    let link: string;
    try {
      if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) return [target];
      link = fs.readlinkSync(target);
    } catch (error) {
      if (isNotThere(error)) return [target];
      throw error;
    }
    if (links >= MAX_LINKS) throw new Error("too many links");
    return follow(path.isAbsolute(link) ? link : `${path.dirname(target)}/${link}`, links + 1);
  }

  function names(folder: string, matchesName: (name: string) => boolean): string[] {
    try {
      const found = fs.readdirSync(folder).filter(matchesName);
      matches += found.length;
      if (matches > MAX_MATCHES) throw new Error("too many files");
      return found;
    } catch (error) {
      if (isNotThere(error)) return [];
      throw error;
    }
  }

  function follow(target: string, links: number): ReadonlyArray<string> {
    const known = seen.get(target);
    if (known) return known;
    const parent = path.dirname(target);
    if (parent === target) return [target];
    const part = path.basename(target);
    if (part === ".") return follow(parent, links);
    if (part === "..") return [...new Set(follow(parent, links).map((folder) => path.dirname(folder)))];
    const matchesName = globTest(part);
    const real = new Set<string>();
    for (const folder of follow(parent, links)) {
      // The part as written comes along too: a file can be named `a[1]`.
      const parts = matchesName ? [part, ...names(folder, matchesName)] : [part];
      for (const name of parts) for (const end of step(path.join(folder, name), links)) real.add(end);
    }
    const result = [...real];
    seen.set(target, result);
    return result;
  }

  return (target) => follow(target, 0);
}
