import v8 from "node:v8";

export interface ProcessMemoryStats {
  readonly rssMb: number;
  readonly heapUsedMb: number;
  readonly heapTotalMb: number;
  readonly heapLimitMb: number;
  readonly heapPct: number;
  readonly externalMb: number;
  readonly arrayBuffersMb: number;
}

export interface MemoryMonitorApi {
  readonly getStats: () => ProcessMemoryStats;
  readonly checkNow: () => ProcessMemoryStats;
  readonly stop: () => void;
}

const BYTES_PER_MIB = 1024 * 1024;
export const DEFAULT_MEMORY_MONITOR_INTERVAL_MS = 60_000;
export const DEFAULT_MEMORY_WARN_HEAP_PCT = 50;
export const DEFAULT_MEMORY_WARN_HEAP_MB = 1024;
export const DEFAULT_MEMORY_CRITICAL_HEAP_PCT = 75;
export const DEFAULT_MEMORY_WARN_COOLDOWN_MS = 5 * 60_000;

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

/**
 * Bounded Map insert/update with simple LRU recency refresh and oldest-entry eviction.
 * Keeps long-running daemon caches strictly capped without adding external dependencies.
 */
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number
): void {
  const cap = Math.max(1, Math.trunc(maxEntries));
  if (map.has(key)) {
    map.delete(key);
  }
  while (map.size >= cap) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

export function readProcessMemoryStats(
  usage: NodeJS.MemoryUsage = process.memoryUsage(),
  heapLimitBytes: number = v8.getHeapStatistics().heap_size_limit
): ProcessMemoryStats {
  const rssMb = round1(Math.max(0, usage.rss) / BYTES_PER_MIB);
  const heapUsedMb = round1(Math.max(0, usage.heapUsed) / BYTES_PER_MIB);
  const heapTotalMb = round1(Math.max(0, usage.heapTotal) / BYTES_PER_MIB);
  const safeLimitBytes = heapLimitBytes > 0 ? heapLimitBytes : 0;
  const heapLimitMb = round1(safeLimitBytes / BYTES_PER_MIB);
  const heapPct =
    safeLimitBytes > 0
      ? round1(Math.min(100, (Math.max(0, usage.heapUsed) / safeLimitBytes) * 100))
      : 0;
  const externalMb = round1(Math.max(0, usage.external) / BYTES_PER_MIB);
  const arrayBuffersMb = round1(Math.max(0, usage.arrayBuffers) / BYTES_PER_MIB);

  return {
    rssMb,
    heapUsedMb,
    heapTotalMb,
    heapLimitMb,
    heapPct,
    externalMb,
    arrayBuffersMb,
  };
}

export function createMemoryMonitor(opts: {
  readonly intervalMs?: number;
  readonly warnHeapPct?: number;
  readonly warnHeapMb?: number;
  readonly criticalHeapPct?: number;
  readonly warnCooldownMs?: number;
  readonly readStats?: () => ProcessMemoryStats;
  readonly getDiagnostics?: () => {
    readonly localWsClients?: number;
    readonly remoteWsClients?: number;
    readonly maxWsBufferedBytes?: number;
    readonly spaces?: number;
  };
  readonly clock?: () => number;
  readonly onWarn?: (line: string, stats: ProcessMemoryStats) => void;
} = {}): MemoryMonitorApi {
  const intervalMs = opts.intervalMs ?? DEFAULT_MEMORY_MONITOR_INTERVAL_MS;
  const warnHeapPct = opts.warnHeapPct ?? DEFAULT_MEMORY_WARN_HEAP_PCT;
  const warnHeapMb = opts.warnHeapMb ?? DEFAULT_MEMORY_WARN_HEAP_MB;
  const criticalHeapPct = opts.criticalHeapPct ?? DEFAULT_MEMORY_CRITICAL_HEAP_PCT;
  const warnCooldownMs = opts.warnCooldownMs ?? DEFAULT_MEMORY_WARN_COOLDOWN_MS;
  const readStats = opts.readStats ?? (() => readProcessMemoryStats());
  const clock = opts.clock ?? Date.now;
  const onWarn = opts.onWarn ?? ((line: string) => console.warn(line));

  let lastWarnAt = 0;
  let lastSeverity: "none" | "warn" | "critical" = "none";

  const checkNow = (): ProcessMemoryStats => {
    const stats = readStats();
    const isCritical = stats.heapPct >= criticalHeapPct;
    const isWarn = isCritical || stats.heapPct >= warnHeapPct || stats.heapUsedMb >= warnHeapMb;
    if (!isWarn) {
      lastSeverity = "none";
      return stats;
    }

    const severity: "warn" | "critical" = isCritical ? "critical" : "warn";
    const nowMs = clock();
    const escalated = severity === "critical" && lastSeverity !== "critical";
    if (lastWarnAt === 0 || escalated || nowMs - lastWarnAt >= warnCooldownMs) {
      lastWarnAt = nowMs;
      lastSeverity = severity;
      const diag = opts.getDiagnostics?.() ?? {};
      const detail = JSON.stringify({
        rssMb: stats.rssMb,
        heapUsedMb: stats.heapUsedMb,
        heapTotalMb: stats.heapTotalMb,
        heapLimitMb: stats.heapLimitMb,
        heapPct: stats.heapPct,
        externalMb: stats.externalMb,
        ...(diag.localWsClients !== undefined ? { localWsClients: diag.localWsClients } : {}),
        ...(diag.remoteWsClients !== undefined ? { remoteWsClients: diag.remoteWsClients } : {}),
        ...(diag.maxWsBufferedBytes !== undefined ? { maxWsBufferedBytes: diag.maxWsBufferedBytes } : {}),
        ...(diag.spaces !== undefined ? { spaces: diag.spaces } : {}),
      });
      const prefix = severity === "critical" ? "CRITICAL" : "WARN";
      onWarn(`[desk-server memory] ${prefix} V8 heap pressure ${stats.heapUsedMb}/${stats.heapLimitMb} MiB (${stats.heapPct}%) ${detail}`, stats);
    }
    return stats;
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  if (intervalMs > 0) {
    timer = setInterval(() => {
      checkNow();
    }, intervalMs);
    timer.unref?.();
  }

  return {
    getStats: readStats,
    checkNow,
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
