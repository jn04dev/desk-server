import { Schema } from "effect";

/**
 * Shared project registry (JND-214): one hand-written file, `projects.json` in Desk's state folder, that
 * names the real projects so the File Map can group by them. See `docs/PROJECTS-REGISTRY.md`.
 */

export const PROJECT_REGISTRY_FILE = "projects.json";

/** One entry of the file. `vaultPaths` are folders inside the vault; the patterns use `*` only. */
export const RegistryProject = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  linearProject: Schema.optional(Schema.NullOr(Schema.String)),
  vaultPaths: Schema.optional(Schema.Array(Schema.String)),
  scratchPatterns: Schema.optional(Schema.Array(Schema.String)),
  devPatterns: Schema.optional(Schema.Array(Schema.String)),
});
export type RegistryProject = typeof RegistryProject.Type;

/** The file itself. Entries are checked one by one, so one bad line does not lose the rest. */
export const ProjectRegistryFile = Schema.Struct({
  version: Schema.Literal(1),
  excludePatterns: Schema.optional(Schema.Array(Schema.Unknown)),
  projects: Schema.optional(Schema.Array(Schema.Unknown)),
});
export type ProjectRegistryFile = typeof ProjectRegistryFile.Type;

/** What clients learn about a project: its names, never a path or a pattern. */
export const ProjectSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  linearProject: Schema.NullOr(Schema.String),
});
export type ProjectSummary = typeof ProjectSummary.Type;

/** `GET /api/projects`. */
export const ProjectsResponse = Schema.Struct({
  ok: Schema.Literal(true),
  version: Schema.Literal(1),
  projects: Schema.Array(ProjectSummary),
});
export type ProjectsResponse = typeof ProjectsResponse.Type;
