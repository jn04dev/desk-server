import { Schema } from "effect";

/**
 * Tiered agent memory (JND-149): `GET /api/memory/stats`, `GET /api/memory/search` and
 * `GET`/`PATCH /api/memory/settings`.
 *
 * Hot is the raw transcripts each agent tool keeps on the local disk. Desk only reads them.
 * Warm is Desk's SQLite FTS5 index. Cold is Desk's Zstd copies under the archive folder.
 */

export const MEMORY_MAX_QUERY_CHARS = 200;
export const MEMORY_DEFAULT_SEARCH_LIMIT = 20;
export const MEMORY_MAX_SEARCH_LIMIT = 50;

const wholeNumber = (min: number, max: number) => Schema.Number.pipe(Schema.int(), Schema.between(min, max));

export const MemoryProvider = Schema.Literal("claude", "codex", "agy");
export type MemoryProvider = typeof MemoryProvider.Type;

export const MEMORY_SETTING_LIMITS = {
  hotDays: { min: 1, max: 365 },
  hotCapMb: { min: 1, max: 2_000_000 },
  warmCapMb: { min: 1, max: 200_000 },
  coldCapMb: { min: 1, max: 4_000_000 },
} as const;

const settingsFields = {
  enabled: Schema.Boolean,
  hotDays: wholeNumber(MEMORY_SETTING_LIMITS.hotDays.min, MEMORY_SETTING_LIMITS.hotDays.max),
  hotCapMb: wholeNumber(MEMORY_SETTING_LIMITS.hotCapMb.min, MEMORY_SETTING_LIMITS.hotCapMb.max),
  warmCapMb: wholeNumber(MEMORY_SETTING_LIMITS.warmCapMb.min, MEMORY_SETTING_LIMITS.warmCapMb.max),
  coldCapMb: wholeNumber(MEMORY_SETTING_LIMITS.coldCapMb.min, MEMORY_SETTING_LIMITS.coldCapMb.max),
  /** Absolute path of the folder that holds the cold archive, or null when none is set. */
  coldRoot: Schema.NullOr(Schema.String),
};

export const MemorySettings = Schema.Struct(settingsFields);
export type MemorySettings = typeof MemorySettings.Type;

/** Every field is optional; an absent field keeps its value. `coldRoot` may be changed on the local port only. */
export const MemorySettingsPatch = Schema.partial(MemorySettings);
export type MemorySettingsPatch = typeof MemorySettingsPatch.Type;

export const MemorySettingsResponse = Schema.Struct({
  ok: Schema.Boolean,
  settings: MemorySettings,
});
export type MemorySettingsResponse = typeof MemorySettingsResponse.Type;

/**
 * `not_configured`: no folder set. `unmounted`: its volume is not mounted. `unavailable`: the folder or
 * Desk's marker in it is missing. Archiving waits in every state but `ready`.
 */
export const MemoryColdStatus = Schema.Literal("ready", "not_configured", "unmounted", "unavailable");
export type MemoryColdStatus = typeof MemoryColdStatus.Type;

const tierFields = {
  bytes: Schema.Number,
  sessions: Schema.Number,
  capBytes: Schema.Number,
  overCap: Schema.Boolean,
};

export const MemoryStats = Schema.Struct({
  ok: Schema.Boolean,
  enabled: Schema.Boolean,
  running: Schema.Boolean,
  lastRunAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  hot: Schema.Struct({ ...tierFields, days: Schema.Number }),
  warm: Schema.Struct(tierFields),
  cold: Schema.Struct({
    ...tierFields,
    status: MemoryColdStatus,
    root: Schema.NullOr(Schema.String),
    /** Sessions due for archiving that are not archived yet. */
    pending: Schema.Number,
  }),
  /** Every transcript the agent tools hold on this host, whatever its tier. Desk never deletes these. */
  sources: Schema.Array(
    Schema.Struct({ provider: MemoryProvider, sessions: Schema.Number, bytes: Schema.Number })
  ),
  /** Transcripts left out because they ran in a sealed folder. */
  sealedSkipped: Schema.Number,
});
export type MemoryStats = typeof MemoryStats.Type;

/** Where the whole transcript can still be read: the tool's own file, Desk's archive, or nowhere. */
export const MemoryRawLocation = Schema.Literal("original", "archive", "summary_only");
export type MemoryRawLocation = typeof MemoryRawLocation.Type;

export const MemorySearchHit = Schema.Struct({
  id: Schema.String,
  provider: MemoryProvider,
  sessionId: Schema.String,
  title: Schema.String,
  project: Schema.String,
  startedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  /** The matching text. */
  snippet: Schema.String,
  /** The session's last reply, from its digest. */
  summary: Schema.String,
  location: MemoryRawLocation,
});
export type MemorySearchHit = typeof MemorySearchHit.Type;

export const MemorySearchResponse = Schema.Struct({
  ok: Schema.Boolean,
  query: Schema.String,
  hits: Schema.Array(MemorySearchHit),
});
export type MemorySearchResponse = typeof MemorySearchResponse.Type;
