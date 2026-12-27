import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MEMORY_DEFAULT_SEARCH_LIMIT,
  MEMORY_MAX_SEARCH_LIMIT,
  type MemoryProvider,
  type MemorySearchHit,
  type MemorySearchResponse,
  type MemorySettings,
  type MemorySettingsPatch,
  type MemoryStats,
} from "@desk-v2/schema";
import { debugCatch, isPrivatePath, sanitizeForDisplay, type PrivacyPathPolicy } from "../privacy.js";
import { coldRootStatus, isVolumeMounted, prepareColdRoot, type ColdRootEnv } from "./coldRoot.js";
import { COLD_STORE_META, coldBytes, readyStoreId, runCycle } from "./cycle.js";
import { loadMemorySettings, MEGABYTE, saveMemorySettings } from "./settings.js";
import { discoverTranscripts, type TranscriptSource } from "./sources.js";
import { privacyFingerprint } from "./seal.js";
import { createMemoryStore, ftsQuery, type MemoryDoc, type MemoryStore } from "./store.js";
import { dueForArchive, hotTier, type Clock } from "./tiers.js";

export interface MemoryServiceOptions {
  /** Desk's state folder; the engine keeps everything of its own in `<stateDir>/memory`. */
  readonly stateDir: string;
  readonly homeDir?: string;
  readonly privacy?: PrivacyPathPolicy;
  readonly clock?: () => number;
  readonly volumesDir?: string;
  readonly isMounted?: (volumeDir: string) => boolean;
  readonly quietMs?: number;
  readonly byteBudget?: number;
  readonly initialDelayMs?: number;
  readonly intervalMs?: number;
}

export type UpdateMemorySettingsResult =
  | { readonly ok: true; readonly settings: MemorySettings }
  | { readonly ok: false; readonly status: 400 | 409; readonly error: string };

export interface MemoryServiceApi {
  /** Begins the timer. Until then nothing runs on its own. */
  readonly start: () => void;
  readonly stop: () => Promise<void>;
  /** Runs one pass now, or joins the one in progress. Does nothing while the engine is off. */
  readonly runNow: () => Promise<void>;
  readonly getSettings: () => MemorySettings;
  readonly updateSettings: (patch: MemorySettingsPatch) => UpdateMemorySettingsResult;
  readonly getStats: () => Promise<MemoryStats>;
  readonly search: (query: string, provider?: MemoryProvider, limit?: number) => MemorySearchResponse;
  /** Session ids of the agents running in a pane now. Their transcripts are never archived or evicted. */
  readonly noteLiveSessions: (sessionIds: Iterable<string | null>) => void;
}

const DISCOVERY_CACHE_MS = 30_000;
const BACKLOG_DELAY_MS = 30_000;

export function createMemoryService(opts: MemoryServiceOptions): MemoryServiceApi {
  const dir = path.join(opts.stateDir, "memory");
  const settingsFile = path.join(dir, "settings.json");
  const dbPath = path.join(dir, "memory.db");
  const now = opts.clock ?? Date.now;
  const env: ColdRootEnv = {
    homeDir: opts.homeDir ?? os.homedir(),
    stateDir: opts.stateDir,
    volumesDir: opts.volumesDir ?? "/Volumes",
    isMounted: opts.isMounted ?? isVolumeMounted,
    privacy: opts.privacy,
  };
  let settings = loadMemorySettings(settingsFile);
  let db: MemoryStore | null = null;
  let live = new Set<string>();
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let started = false;
  let stopped = false;
  /** Settings changed during a run: run once more, so they take effect now. */
  let again = false;
  let lastRunAt: string | null = null;
  let lastError: string | null = null;
  let discovered: { at: number; sources: TranscriptSource[] } | null = null;

  /** Opened on first need: an engine that was never turned on leaves no database behind. */
  const openStore = (): MemoryStore => {
    if (db) return db;
    const opened = createMemoryStore(dbPath);
    // Checked on opening, not on a run, so it holds while the engine is off too. The store is kept
    // only once this has worked, so a failure is retried instead of skipped.
    try {
      opened.adoptPrivacyRules(privacyFingerprint(opts.privacy));
    } catch (err) {
      opened.close();
      throw err;
    }
    db = opened;
    return db;
  };
  const existingStore = (): MemoryStore | null => (db || fs.existsSync(dbPath) ? openStore() : null);
  const clock = (): Clock => ({ now: now(), quietMs: opts.quietMs ?? 30 * 60_000, liveSessionIds: live });

  const schedule = (delayMs: number): void => {
    if (!started || stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void runNow(), delayMs);
    timer.unref?.();
  };

  const runOnce = async (): Promise<void> => {
    let next = opts.intervalMs ?? 10 * 60_000;
    try {
      const report = await runCycle({
        store: openStore(),
        env,
        privacy: opts.privacy,
        settings: () => settings,
        clock,
        stopped: () => stopped,
        byteBudget: opts.byteBudget ?? 256 * MEGABYTE,
      });
      lastError = report.failures > 0 ? `${report.failures} transcripts could not be processed.` : null;
      if (report.backlog) next = Math.min(next, BACKLOG_DELAY_MS);
    } catch (err) {
      debugCatch("memory.run", err);
      lastError = "The last run failed. Set DESK_DEBUG=1 to see why.";
    }
    lastRunAt = new Date(now()).toISOString();
    discovered = null;
    schedule(again ? 0 : next);
  };

  const runNow = (): Promise<void> => {
    if (stopped || !settings.enabled) return Promise.resolve();
    again = running !== null && again;
    running ??= runOnce().finally(() => {
      running = null;
    });
    return running;
  };

  const transcripts = async (): Promise<TranscriptSource[]> => {
    if (!discovered || now() - discovered.at > DISCOVERY_CACHE_MS) {
      discovered = { at: now(), sources: await discoverTranscripts(env.homeDir) };
    }
    return discovered.sources;
  };

  /** The archive in use. Null once the folder is cleared, though its id is still on record. */
  const storeIdIn = (store: MemoryStore | null): string | null =>
    settings.coldRoot ? (store?.getMeta(COLD_STORE_META) ?? null) : null;

  const getStats = async (): Promise<MemoryStats> => {
    const sources = await transcripts();
    const store = existingStore();
    const docs: MemoryDoc[] = store?.listDocs() ?? [];
    const storeId = storeIdIn(store);
    const status = coldRootStatus(settings.coldRoot, storeId, env);
    const hot = hotTier(sources, settings, clock());
    const sealed = new Set(docs.filter((d) => d.sealed).map((d) => d.id));
    const warmBytes = store?.sizeBytes() ?? 0;
    const archivedBytes = coldBytes(docs, storeId);
    const cap = (mb: number) => mb * MEGABYTE;
    return {
      ok: true,
      enabled: settings.enabled,
      running: running !== null,
      lastRunAt,
      lastError,
      hot: {
        bytes: hot.bytes,
        sessions: sources.filter((s) => hot.ids.has(s.id) && !s.subagent).length,
        capBytes: cap(settings.hotCapMb),
        overCap: hot.overCap,
        days: settings.hotDays,
      },
      warm: {
        bytes: warmBytes,
        sessions: docs.filter((d) => !d.sealed && !d.subagent && !d.warmEvicted && d.readOffset > 0).length,
        capBytes: cap(settings.warmCapMb),
        overCap: warmBytes > cap(settings.warmCapMb),
      },
      cold: {
        bytes: archivedBytes,
        sessions: docs.filter((d) => d.coldPath && d.coldStore === storeId && !d.subagent).length,
        capBytes: cap(settings.coldCapMb),
        overCap: archivedBytes > cap(settings.coldCapMb),
        status,
        root: settings.coldRoot,
        pending:
          settings.enabled && storeId && settings.coldRoot ? dueForArchive(docs, hot.ids, storeId, clock()).length : 0,
      },
      sources: (["claude", "codex", "agy"] as const).map((provider) => {
        const own = sources.filter((s) => s.provider === provider);
        return {
          provider,
          sessions: own.filter((s) => !s.subagent).length,
          bytes: own.reduce((sum, s) => sum + s.size, 0),
        };
      }),
      sealedSkipped: sealed.size,
    };
  };

  const search = (query: string, provider?: MemoryProvider, limit?: number): MemorySearchResponse => {
    const match = ftsQuery(query);
    const store = existingStore();
    if (!match || !store) return { ok: true, query, hits: [] };
    const want = Math.min(Math.max(1, limit ?? MEMORY_DEFAULT_SEARCH_LIMIT), MEMORY_MAX_SEARCH_LIMIT);
    const storeId = storeIdIn(store);
    const hits: MemorySearchHit[] = [];
    for (const found of store.search(match, provider, want)) {
      const doc = store.getDoc(found.docId);
      // The privacy rules may have been tightened since this session was indexed.
      if (!doc || (doc.cwd && isPrivatePath(doc.cwd, opts.privacy))) continue;
      hits.push({
        id: doc.id,
        provider: doc.provider,
        sessionId: doc.sessionId,
        title: sanitizeForDisplay(doc.digest.title),
        project: sanitizeForDisplay(path.basename(doc.cwd)),
        startedAt: doc.startedAt,
        updatedAt: new Date(doc.mtimeMs).toISOString(),
        snippet: sanitizeForDisplay(found.snippet),
        summary: sanitizeForDisplay(doc.digest.summary),
        location: doc.sourcePresent ? "original" : doc.coldPath && doc.coldStore === storeId ? "archive" : "summary_only",
      });
    }
    return { ok: true, query, hits };
  };

  const updateSettings = (patch: MemorySettingsPatch): UpdateMemorySettingsResult => {
    const next: MemorySettings = { ...settings, ...patch };
    let newArchive = false;
    // Sending back the folder in force changes nothing, unless it needs setting up again.
    const rootChosen =
      typeof patch.coldRoot === "string" &&
      (patch.coldRoot !== settings.coldRoot ||
        coldRootStatus(settings.coldRoot, storeIdIn(existingStore()), env) === "unavailable");
    if (rootChosen) {
      const prepared = prepareColdRoot(patch.coldRoot as string, env);
      if (!prepared.ok) return prepared;
      newArchive = openStore().getMeta(COLD_STORE_META) !== prepared.storeId;
      openStore().setMeta(COLD_STORE_META, prepared.storeId);
      Object.assign(next, { coldRoot: prepared.root });
    }
    const store = existingStore();
    if (next.warmCapMb > settings.warmCapMb) store?.restoreEvicted();
    if (next.coldCapMb > settings.coldCapMb || newArchive) store?.restorePruned();
    saveMemorySettings(settingsFile, next);
    settings = next;
    again = running !== null;
    schedule(0);
    return { ok: true, settings };
  };

  return {
    start: () => {
      started = true;
      schedule(opts.initialDelayMs ?? 60_000);
    },
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
      db?.close();
      db = null;
    },
    runNow,
    getSettings: () => settings,
    updateSettings,
    getStats,
    search,
    noteLiveSessions: (sessionIds) => {
      live = new Set([...sessionIds].filter((id): id is string => Boolean(id)));
    },
  };
}
