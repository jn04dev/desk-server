import { Schema } from "effect";

/**
 * Master File Index (JND-148): one recency-ordered list of the human-viewable files across every project,
 * with pinned files and projects, served by `GET /api/files/index`.
 */

export const MASTER_FILE_MAX_QUERY_CHARS = 200;
export const MASTER_FILE_MAX_PIN_TARGET_CHARS = 4096;
export const MASTER_FILE_MAX_PIN_LABEL_CHARS = 200;

/** `folder` is reserved for clients that group rows; the server only returns files. */
export const MasterFileKind = Schema.Literal(
  "html",
  "markdown",
  "pdf",
  "image",
  "spreadsheet",
  "deck",
  "folder",
  "other"
);
export type MasterFileKind = typeof MasterFileKind.Type;

export const MasterFileRecencyBucket = Schema.Literal("pinned", "last_7d", "last_30d", "last_6m", "older");
export type MasterFileRecencyBucket = typeof MasterFileRecencyBucket.Type;

/** `feed` is reserved: no feed root is scanned yet. */
export const MasterFileSourceRoot = Schema.Literal("vault", "scratch", "dev", "feed");
export type MasterFileSourceRoot = typeof MasterFileSourceRoot.Type;

export const MasterFilePinTargetType = Schema.Literal("file", "project");
export type MasterFilePinTargetType = typeof MasterFilePinTargetType.Type;

export const MasterFileEntry = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  name: Schema.String,
  project: Schema.String,
  kind: MasterFileKind,
  sizeBytes: Schema.Number,
  mtimeMs: Schema.Number,
  /** `pinned` only for a file pinned itself. A file of a pinned project keeps its recency bucket. */
  bucket: MasterFileRecencyBucket,
  /** True when the file or its project is pinned; `pinKind` says which. */
  pinned: Schema.Boolean,
  pinKind: Schema.optional(MasterFilePinTargetType),
  sourceRoot: MasterFileSourceRoot,
  /** True when `POST /api/files/resolve` can open the file now, without a cloud download. */
  previewable: Schema.Boolean,
});
export type MasterFileEntry = typeof MasterFileEntry.Type;

export const MasterFilePin = Schema.Struct({
  id: Schema.String,
  targetType: MasterFilePinTargetType,
  /** Canonical absolute path of a file, or a project name as `MasterFileEntry.project` gives it. */
  target: Schema.String,
  label: Schema.String,
  createdAt: Schema.String,
});
export type MasterFilePin = typeof MasterFilePin.Type;

export const MasterFileProject = Schema.Struct({
  name: Schema.String,
  count: Schema.Number,
  latestMtimeMs: Schema.Number,
  pinned: Schema.Boolean,
});
export type MasterFileProject = typeof MasterFileProject.Type;

export const MasterFileIndexResponse = Schema.Struct({
  ok: Schema.Literal(true),
  generatedAt: Schema.Number,
  /** Files that match the filters, before `limit`. */
  totalCount: Schema.Number,
  /** Every indexed project, whatever the filters: pinned first, then the most recently touched. */
  projects: Schema.Array(MasterFileProject),
  pins: Schema.Array(MasterFilePin),
  /** Pinned files first, then the most recently modified. */
  items: Schema.Array(MasterFileEntry),
  rootsScanned: Schema.Array(Schema.String),
  devDriveMounted: Schema.Boolean,
  /** Files inside the lookback that the entry cap left out of the index. Absent when none were. */
  omittedCount: Schema.optional(Schema.Number),
  /** Roots whose scan ran out of time, so some of their files are missing. Absent when none did. */
  partialRoots: Schema.optional(Schema.Array(Schema.String)),
});
export type MasterFileIndexResponse = typeof MasterFileIndexResponse.Type;

export const MasterFilePinRequest = Schema.Struct({
  targetType: MasterFilePinTargetType,
  target: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(MASTER_FILE_MAX_PIN_TARGET_CHARS)),
  label: Schema.optional(Schema.String.pipe(Schema.maxLength(MASTER_FILE_MAX_PIN_LABEL_CHARS))),
});
export type MasterFilePinRequest = typeof MasterFilePinRequest.Type;

export const MasterFilePinResponse = Schema.Struct({
  ok: Schema.Literal(true),
  pin: MasterFilePin,
  pins: Schema.Array(MasterFilePin),
});
export type MasterFilePinResponse = typeof MasterFilePinResponse.Type;
