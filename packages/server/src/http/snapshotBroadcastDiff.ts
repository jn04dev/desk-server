import crypto from "node:crypto";
import type {
  DeskSnapshot,
  FleetTechStatsTelemetry,
  FleetTelemetry,
  LicenceRouteTelemetry,
  MachineTelemetry,
  PermissionPrompt,
  QuotaAccountTelemetry,
  ReviewQueueItem,
  ReviewQueueSummary,
  Space,
} from "@desk-v2/schema";
import type { PortKind } from "../security/guard.js";

/**
 * Default interval for allowing a pure volatile-telemetry refresh (e.g. serverUptimeS,
 * serverRssMb, serverHeapUsedMb, snapshotRefreshMs, generatedAt, ageS) to emit over
 * `/api/ws` when nothing semantically meaningful changed.
 */
export const DEFAULT_VOLATILE_TELEMETRY_THROTTLE_MS = 45_000;

export type SnapshotBroadcastScope =
  | "local:unlocked"
  | "local:locked"
  | "remote:unlocked"
  | "remote:locked";

/**
 * One change check per group of clients that receive the same projection: the privacy scope, plus
 * the open Space for lazy-feed clients.
 */
export type SnapshotBroadcastKey = SnapshotBroadcastScope | `${SnapshotBroadcastScope}|${string}`;

export type SnapshotBroadcastDecisionReason =
  | "initial"
  | "semantic_change"
  | "telemetry_throttle_elapsed"
  | "suppressed";

export interface SnapshotBroadcastDecision {
  readonly shouldBroadcast: boolean;
  readonly reason: SnapshotBroadcastDecisionReason;
  readonly semanticHash: string;
}

export interface SnapshotBroadcastTrackerOptions {
  readonly volatileTelemetryThrottleMs?: number;
  readonly clock?: () => number;
}

export interface SnapshotBroadcastTrackerApi {
  readonly observeInitialClientSend: (
    scope: SnapshotBroadcastKey,
    scopedSnapshot: DeskSnapshot,
    nowMs?: number
  ) => string;
  readonly evaluateBroadcast: (
    scope: SnapshotBroadcastKey,
    scopedSnapshot: DeskSnapshot,
    nowMs?: number
  ) => SnapshotBroadcastDecision;
  readonly retainScopes: (activeScopes: ReadonlySet<SnapshotBroadcastKey>) => void;
  readonly clearScope: (scope: SnapshotBroadcastKey) => void;
  readonly clearAll: () => void;
}

export function resolveSnapshotBroadcastScope(
  portKind: PortKind,
  isUnlocked: boolean
): SnapshotBroadcastScope {
  if (portKind === "remote") {
    return isUnlocked ? "remote:unlocked" : "remote:locked";
  }
  return isUnlocked ? "local:unlocked" : "local:locked";
}

export function resolveSnapshotBroadcastKey(
  portKind: PortKind,
  isUnlocked: boolean,
  client: { readonly caps: { readonly lazyFeeds: boolean }; readonly activeSpaceKey: string | null }
): SnapshotBroadcastKey {
  const scope = resolveSnapshotBroadcastScope(portKind, isUnlocked);
  return client.caps.lazyFeeds ? `${scope}|${client.activeSpaceKey ?? ""}` : scope;
}

function projectSpaceForSemanticHash(space: Space): unknown {
  const { updatedAt: _spaceUpdatedAt, panes, ...spaceRest } = space;
  return {
    ...spaceRest,
    panes: panes.map((pane) => {
      const { updatedAt: _paneUpdatedAt, ...paneRest } = pane;
      return paneRest;
    }),
  };
}

function projectPermissionForSemanticHash(perm: PermissionPrompt): unknown {
  const { detectedAt: _detectedAt, ...permRest } = perm;
  return permRest;
}

function projectReviewQueueForSemanticHash(
  queue: ReviewQueueSummary | null | undefined
): unknown {
  if (!queue) return queue;
  return {
    ...queue,
    items: queue.items.map((item: ReviewQueueItem) => {
      if (item.source === "auto_blocker" || item.source === "auto_decision") {
        const { updatedAt: _updatedAt, ...rest } = item;
        return rest;
      }
      return item;
    }),
  };
}

function projectTechStatsForSemanticHash(
  stats: FleetTechStatsTelemetry | null | undefined
): unknown {
  if (!stats) return stats;
  const {
    serverUptimeS: _serverUptimeS,
    serverRssMb: _serverRssMb,
    serverHeapUsedMb: _serverHeapUsedMb,
    snapshotRefreshMs: _snapshotRefreshMs,
    localWsClients: _localWsClients,
    remoteWsClients: _remoteWsClients,
    ...semanticTechStats
  } = stats;
  return semanticTechStats;
}

function projectTelemetryForSemanticHash(telemetry: FleetTelemetry): unknown {
  const {
    updatedAt: _updatedAt,
    machines,
    gcpBurst,
    quotas,
    licences,
    audioRoute,
    quotaBurn,
    licensePool,
    techStats,
    ...telemetryRest
  } = telemetry;

  const projectedMachines = machines.map((m: MachineTelemetry) => {
    const { ageS: _ageS, load1m: _load1m, ...rest } = m;
    return rest;
  });

  const { ageS: _gcpAgeS, ...projectedGcpBurst } = gcpBurst;

  const projectedQuotas = quotas.map((q: QuotaAccountTelemetry) => {
    const { ageS: _ageS, ...rest } = q;
    return rest;
  });

  const projectedLicences = licences.map((l: LicenceRouteTelemetry) => {
    const { ageS: _ageS, ...rest } = l;
    return rest;
  });

  const projectedAudioRoute = audioRoute
    ? (() => {
        const { updatedAt: _audioUpdatedAt, ...rest } = audioRoute;
        return rest;
      })()
    : audioRoute;

  const projectedQuotaBurn = quotaBurn
    ? (() => {
        const { updatedAt: _burnUpdatedAt, ...rest } = quotaBurn;
        return rest;
      })()
    : quotaBurn;

  const projectedLicensePool = licensePool
    ? (() => {
        const { updatedAt: _poolUpdatedAt, ...rest } = licensePool;
        return rest;
      })()
    : licensePool;

  return {
    ...telemetryRest,
    machines: projectedMachines,
    gcpBurst: projectedGcpBurst,
    quotas: projectedQuotas,
    licences: projectedLicences,
    ...(audioRoute !== undefined ? { audioRoute: projectedAudioRoute } : {}),
    ...(quotaBurn !== undefined ? { quotaBurn: projectedQuotaBurn } : {}),
    ...(licensePool !== undefined ? { licensePool: projectedLicensePool } : {}),
    ...(techStats !== undefined ? { techStats: projectTechStatsForSemanticHash(techStats) } : {}),
  };
}

/**
 * Strip per-tick volatile wall-clock/counter fields from a `DeskSnapshot` while keeping
 * all semantically meaningful state (spaces, panes, feeds, decisions, permissions, queues,
 * rollover candidates, voice state, security settings, and meaningful telemetry/alerts).
 * Uses object-rest destructuring so any future semantic schema fields are included by default.
 */
export function projectSnapshotForSemanticHash(snap: DeskSnapshot): unknown {
  const {
    generatedAt: _generatedAt,
    spaces,
    permissions,
    telemetry,
    reviewQueue,
    ...snapshotRest
  } = snap;

  return {
    ...snapshotRest,
    spaces: spaces.map(projectSpaceForSemanticHash),
    permissions: permissions.map(projectPermissionForSemanticHash),
    telemetry: projectTelemetryForSemanticHash(telemetry),
    ...(reviewQueue !== undefined
      ? { reviewQueue: projectReviewQueueForSemanticHash(reviewQueue) }
      : {}),
  };
}

const HASH_BATCH_FLUSH_CHARS = 16_384;
const semanticHashCache = new WeakMap<DeskSnapshot, string>();

interface HashChunkBuffer {
  readonly hash: crypto.Hash;
  readonly parts: string[];
  chars: number;
}

function pushHashChunk(buf: HashChunkBuffer, chunk: string): void {
  buf.parts.push(chunk);
  buf.chars += chunk.length;
  if (buf.chars >= HASH_BATCH_FLUSH_CHARS) {
    buf.hash.update(buf.parts.join(""));
    buf.parts.length = 0;
    buf.chars = 0;
  }
}

function flushHashBuffer(buf: HashChunkBuffer): void {
  if (buf.parts.length > 0) {
    buf.hash.update(buf.parts.join(""));
    buf.parts.length = 0;
    buf.chars = 0;
  }
}

function updateCanonicalJsonHash(buf: HashChunkBuffer, value: unknown): void {
  if (value === null || value === undefined) {
    pushHashChunk(buf, "null");
    return;
  }
  const t = typeof value;
  if (t === "boolean" || t === "number" || t === "string") {
    pushHashChunk(buf, JSON.stringify(value));
    return;
  }
  if (Array.isArray(value)) {
    pushHashChunk(buf, "[");
    for (let i = 0; i < value.length; i++) {
      if (i > 0) pushHashChunk(buf, ",");
      updateCanonicalJsonHash(buf, value[i]);
    }
    pushHashChunk(buf, "]");
    return;
  }
  if (t === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    pushHashChunk(buf, "{");
    let first = true;
    for (const k of keys) {
      const v = rec[k];
      if (v === undefined) continue;
      if (!first) pushHashChunk(buf, ",");
      first = false;
      pushHashChunk(buf, JSON.stringify(k));
      pushHashChunk(buf, ":");
      updateCanonicalJsonHash(buf, v);
    }
    pushHashChunk(buf, "}");
  }
}

/**
 * Compute a deterministic SHA-256 semantic digest of a scope-sanitized `DeskSnapshot`,
 * excluding per-tick volatile timestamps and runtime telemetry counters.
 * Batches canonical JSON fragments into 16 KB chunks to minimize OpenSSL binding overhead
 * and memoizes per immutable snapshot instance.
 */
export function computeSnapshotSemanticHash(snap: DeskSnapshot): string {
  const cached = semanticHashCache.get(snap);
  if (cached !== undefined) return cached;
  const buf: HashChunkBuffer = {
    hash: crypto.createHash("sha256"),
    parts: [],
    chars: 0,
  };
  updateCanonicalJsonHash(buf, projectSnapshotForSemanticHash(snap));
  flushHashBuffer(buf);
  const digest = buf.hash.digest("hex");
  semanticHashCache.set(snap, digest);
  return digest;
}

interface ScopeBroadcastState {
  lastHash: string;
  lastBroadcastAtMs: number;
}

/**
 * Tracks per-scope semantic hashes and volatile-telemetry heartbeat timestamps so
 * `/api/ws` suppresses idle redundant full-snapshot broadcasts while delivering
 * real semantic mutations immediately and isolating local vs remote privacy scopes.
 */
export function createSnapshotBroadcastTracker(
  opts: SnapshotBroadcastTrackerOptions = {}
): SnapshotBroadcastTrackerApi {
  const rawThrottle = opts.volatileTelemetryThrottleMs ?? DEFAULT_VOLATILE_TELEMETRY_THROTTLE_MS;
  const volatileTelemetryThrottleMs =
    Number.isFinite(rawThrottle) && rawThrottle >= 0 ? rawThrottle : DEFAULT_VOLATILE_TELEMETRY_THROTTLE_MS;
  const clock = opts.clock ?? (() => Date.now());
  const scopeStates = new Map<SnapshotBroadcastKey, ScopeBroadcastState>();

  return {
    observeInitialClientSend(scope, scopedSnapshot, nowMs = clock()) {
      const semanticHash = computeSnapshotSemanticHash(scopedSnapshot);
      if (!scopeStates.has(scope)) {
        scopeStates.set(scope, { lastHash: semanticHash, lastBroadcastAtMs: nowMs });
      }
      return semanticHash;
    },

    evaluateBroadcast(scope, scopedSnapshot, nowMs = clock()) {
      const semanticHash = computeSnapshotSemanticHash(scopedSnapshot);
      const prev = scopeStates.get(scope);
      if (!prev) {
        scopeStates.set(scope, { lastHash: semanticHash, lastBroadcastAtMs: nowMs });
        return { shouldBroadcast: true, reason: "initial", semanticHash };
      }
      if (prev.lastHash !== semanticHash) {
        prev.lastHash = semanticHash;
        prev.lastBroadcastAtMs = nowMs;
        return { shouldBroadcast: true, reason: "semantic_change", semanticHash };
      }
      if (nowMs - prev.lastBroadcastAtMs >= volatileTelemetryThrottleMs) {
        prev.lastBroadcastAtMs = nowMs;
        return { shouldBroadcast: true, reason: "telemetry_throttle_elapsed", semanticHash };
      }
      return { shouldBroadcast: false, reason: "suppressed", semanticHash };
    },

    retainScopes(activeScopes) {
      for (const scope of Array.from(scopeStates.keys())) {
        if (!activeScopes.has(scope)) {
          scopeStates.delete(scope);
        }
      }
    },

    clearScope(scope) {
      scopeStates.delete(scope);
    },

    clearAll() {
      scopeStates.clear();
    },
  };
}
