import { Effect } from "effect";
import { GROUP_NAME_MAX } from "@desk-v2/schema";
import { ConfigError } from "../config.js";
import { cleanGroupName, type GroupCategory } from "./suggestGroup.js";

/** `spaceGroups` in `~/.desk-v2/config.json`. */
export interface SpaceGroupsConfig {
  /** Whether Desk sorts Spaces that nobody placed. */
  readonly autoAssign: boolean;
  /** The groups Desk may make by itself. A list in the file replaces the built-in one. */
  readonly categories: ReadonlyArray<GroupCategory>;
}

export const DEFAULT_SPACE_GROUPS_CONFIG: SpaceGroupsConfig = {
  autoAssign: true,
  categories: [
    { name: "Desk", match: [] },
    { name: "Research", match: [] },
  ],
};

export function resolveSpaceGroupsConfig(
  rawJson: Record<string, unknown>,
  override?: SpaceGroupsConfig
): Effect.Effect<SpaceGroupsConfig, ConfigError> {
  if (override) return Effect.succeed(override);
  const fail = (key: string, message: string) => Effect.fail(new ConfigError({ key, message: `${key} ${message}` }));
  const raw = rawJson.spaceGroups ?? {};
  if (typeof raw !== "object" || Array.isArray(raw)) return fail("spaceGroups", "must be an object");
  const { autoAssign, categories } = { ...DEFAULT_SPACE_GROUPS_CONFIG, ...(raw as Record<string, unknown>) };
  if (typeof autoAssign !== "boolean") return fail("spaceGroups.autoAssign", "must be true or false");
  if (!Array.isArray(categories)) return fail("spaceGroups.categories", "must be a list");
  const parsed: GroupCategory[] = [];
  for (const item of categories as ReadonlyArray<unknown>) {
    const { name, match = [] } = (item ?? {}) as { name?: unknown; match?: unknown };
    const cleaned = typeof name === "string" ? cleanGroupName(name) : null;
    if (!cleaned) return fail("spaceGroups.categories", `must have a name with 1 to ${GROUP_NAME_MAX} characters for each entry`);
    if (!Array.isArray(match) || !match.every((word): word is string => typeof word === "string")) {
      return fail("spaceGroups.categories", "must have a list of words as 'match'");
    }
    parsed.push({ name: cleaned, match });
  }
  return Effect.succeed({ autoAssign, categories: parsed });
}
