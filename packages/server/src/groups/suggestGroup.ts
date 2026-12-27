import { GROUP_NAME_MAX } from "@desk-v2/schema";
import { refuseControlChars, stripBidi } from "../privacy.js";

/** A group that Desk may make by itself, and the words that lead to it besides its name. */
export interface GroupCategory {
  readonly name: string;
  readonly match: ReadonlyArray<string>;
}

export interface KnownGroup {
  readonly id: string;
  readonly name: string;
  readonly createdBy: "user" | "agent";
  /** The slug of the category it was made for. It stays when a person renames the group. */
  readonly category: string | null;
}

export type GroupSuggestion = { readonly groupId: string } | { readonly category: string };

/** "OrchardTools", "ORCHARD-20" and "Órchard 20" fall into the same words. */
export function wordsOf(text: string): string[] {
  const spaced = text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .replace(/(\p{N})(\p{L})/gu, "$1 $2");
  return spaced.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** The name as it is stored, or null when it cannot be one. */
export function cleanGroupName(raw: string): string | null {
  const name = stripBidi(raw).replace(/\s+/g, " ").trim();
  return name && [...name].length <= GROUP_NAME_MAX && !refuseControlChars(name) ? name : null;
}

/** Two names with the same slug are the same name. */
export function groupSlug(name: string): string {
  return wordsOf(name).join("-") || name.trim().toLowerCase();
}

/** Where the words of `phrase` stand next to each other in `text`, or -1. */
function positionOf(phrase: ReadonlyArray<string>, text: ReadonlyArray<string>): number {
  if (phrase.length === 0) return -1;
  return text.findIndex((_, at) => phrase.every((word, i) => text[at + i] === word));
}

interface Candidate {
  readonly target: GroupSuggestion;
  readonly phrases: ReadonlyArray<ReadonlyArray<string>>;
}

/** The candidate named first in the text. At one place the longer name wins, then the one that comes first. */
function bestIn(text: ReadonlyArray<string>, candidates: ReadonlyArray<Candidate>): GroupSuggestion | null {
  let best: { at: number; length: number; target: GroupSuggestion } | null = null;
  for (const { target, phrases } of candidates) {
    for (const phrase of phrases) {
      const at = positionOf(phrase, text);
      if (at < 0) continue;
      if (!best || at < best.at || (at === best.at && phrase.length > best.length)) best = { at, length: phrase.length, target };
    }
  }
  return best?.target ?? null;
}

/**
 * Where a Space belongs, from its title and the name of its folder, or null. No clock, no disk and no model:
 * the same words always give the same answer. The groups that a person made come first, then the categories.
 */
export function suggestGroup(
  space: { readonly label: string; readonly folder: string | null },
  groups: ReadonlyArray<KnownGroup>,
  categories: ReadonlyArray<GroupCategory>
): GroupSuggestion | null {
  const byPerson = groups.filter((g) => g.createdBy === "user");
  const known = (slug: string) => groups.find((g) => g.category === slug) ?? groups.find((g) => groupSlug(g.name) === slug);
  const rounds: ReadonlyArray<ReadonlyArray<Candidate>> = [
    byPerson.map((g) => ({ target: { groupId: g.id }, phrases: [wordsOf(g.name)] })),
    [
      ...categories.map((c) => {
        const group = known(groupSlug(c.name));
        return { target: group ? { groupId: group.id } : { category: c.name }, phrases: [c.name, ...c.match].map(wordsOf) };
      }),
      ...groups.filter((g) => g.createdBy === "agent").map((g) => ({ target: { groupId: g.id }, phrases: [wordsOf(g.name)] })),
    ],
  ];
  // Only the last part of the path: the folders above it are the same for many Spaces.
  const folder = space.folder?.split("/").filter(Boolean).pop() ?? "";
  for (const candidates of rounds) {
    for (const text of [space.label, folder]) {
      const hit = bestIn(wordsOf(text), candidates);
      if (hit) return hit;
    }
  }
  return null;
}
