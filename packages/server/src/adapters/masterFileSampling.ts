/**
 * Which files the unfiltered File Map shows when they do not all fit. Taking the newest ones let one busy
 * scratch run push every other project out, so projects take turns instead.
 */

/** How many of its newest files a registry or Vault project has before a raw folder gets its second. */
const HEAD_START = 4;

export interface SampleTraits {
  /** A file pinned itself: always chosen first. */
  readonly filePinned: boolean;
  /** Files of one group share a turn. */
  readonly group: string;
  /** A registry, Vault or pinned project rather than a folder that happened to hold files. */
  readonly preferred: boolean;
}

/**
 * Picks `limit` rows and returns them in the order they came. `rows` must be newest first within a group,
 * which also makes the groups take their turns in order of latest activity, preferred ones first.
 */
export function sampleByProject<T>(
  rows: ReadonlyArray<T>,
  limit: number,
  traitsOf: (row: T) => SampleTraits
): ReadonlyArray<T> {
  if (rows.length <= limit) return rows;
  const pinned: number[] = [];
  const groups = new Map<string, { preferred: boolean; indexes: number[] }>();
  rows.forEach((row, index) => {
    const { filePinned, group, preferred } = traitsOf(row);
    if (filePinned) {
      pinned.push(index);
      return;
    }
    const known = groups.get(group);
    if (known) {
      known.preferred ||= preferred;
      known.indexes.push(index);
    } else {
      groups.set(group, { preferred, indexes: [index] });
    }
  });

  const turns: number[][] = [];
  const ordered = [...groups.values()].sort((a, b) => Number(b.preferred) - Number(a.preferred));
  for (const { preferred, indexes } of ordered) {
    indexes.forEach((index, i) => (turns[i + (preferred ? 0 : HEAD_START)] ??= []).push(index));
  }
  const chosen = new Set([...pinned, ...turns.flat()].slice(0, limit));
  return rows.filter((_, index) => chosen.has(index));
}
