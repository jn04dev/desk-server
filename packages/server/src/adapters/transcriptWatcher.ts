import fs from "node:fs";
import type { LivePaneSessionRef } from "./feedReader.js";

const DEFAULT_MAX_WATCHERS = 8;
export const DEFAULT_TRANSCRIPT_WATCH_DEBOUNCE_MS = 180;

export interface WatchedTranscriptTarget {
  readonly pane: LivePaneSessionRef;
  readonly transcriptPath: string;
  readonly priority: number;
}

export interface TranscriptWatcherApi {
  readonly reconcile: (targets: ReadonlyArray<WatchedTranscriptTarget>) => void;
  readonly getWatchedPaths: () => ReadonlyArray<string>;
  readonly stop: () => void;
}

interface ActiveWatcherEntry {
  readonly watcher: fs.FSWatcher;
  target: WatchedTranscriptTarget;
}

/**
 * Resource-bounded fs.watch fast-path for active transcript files.
 * Caps open OS watchers by priority, debounces rapid write bursts, detaches safely
 * on error or rename so the periodic poll can re-attach, and closes all handles on stop().
 */
export function createTranscriptWatcher(opts: {
  readonly onPathsChanged: (targets: ReadonlyArray<WatchedTranscriptTarget>) => void;
  readonly maxWatchers?: number;
  readonly debounceMs?: number;
  readonly watchFn?: typeof fs.watch;
}): TranscriptWatcherApi {
  const maxWatchers = Math.max(1, opts.maxWatchers ?? DEFAULT_MAX_WATCHERS);
  const debounceMs = Math.max(10, opts.debounceMs ?? DEFAULT_TRANSCRIPT_WATCH_DEBOUNCE_MS);
  const watchFn = opts.watchFn ?? fs.watch;

  const active = new Map<string, ActiveWatcherEntry>();
  const pendingTargets = new Map<string, WatchedTranscriptTarget>();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const closeWatcherPath = (transcriptPath: string) => {
    const entry = active.get(transcriptPath);
    if (!entry) return;
    active.delete(transcriptPath);
    try {
      entry.watcher.close();
    } catch {
      // ignore close errors on already-closed handles
    }
  };

  const flushPending = () => {
    debounceTimer = null;
    if (stopped || pendingTargets.size === 0) {
      pendingTargets.clear();
      return;
    }
    const batch = Array.from(pendingTargets.values());
    pendingTargets.clear();
    try {
      opts.onPathsChanged(batch);
    } catch {
      // non-fatal; periodic poll remains fallback
    }
  };

  const scheduleFlush = (target: WatchedTranscriptTarget) => {
    if (stopped) return;
    pendingTargets.set(target.transcriptPath, target);
    if (debounceTimer) return;
    debounceTimer = setTimeout(flushPending, debounceMs);
    debounceTimer.unref?.();
  };

  return {
    reconcile(targets) {
      if (stopped) return;

      // Deduplicate by transcriptPath keeping highest priority target
      const bestByPath = new Map<string, WatchedTranscriptTarget>();
      for (const target of targets) {
        if (!target.transcriptPath) continue;
        const prev = bestByPath.get(target.transcriptPath);
        if (!prev || target.priority > prev.priority) {
          bestByPath.set(target.transcriptPath, target);
        }
      }

      const desiredList = Array.from(bestByPath.values())
        .sort((a, b) =>
          b.priority !== a.priority
            ? b.priority - a.priority
            : a.transcriptPath.localeCompare(b.transcriptPath)
        )
        .slice(0, maxWatchers);
      const desiredByPath = new Map(desiredList.map((t) => [t.transcriptPath, t]));

      // Close watchers no longer in the bounded desired set
      for (const existingPath of Array.from(active.keys())) {
        if (!desiredByPath.has(existingPath)) {
          closeWatcherPath(existingPath);
          pendingTargets.delete(existingPath);
        }
      }

      // Attach new watchers or refresh target metadata for existing ones
      for (const target of desiredList) {
        const existing = active.get(target.transcriptPath);
        if (existing) {
          existing.target = target;
          continue;
        }
        try {
          let watchTarget = target.transcriptPath;
          if (!opts.watchFn) {
            try {
              watchTarget = fs.realpathSync(target.transcriptPath);
            } catch {
              watchTarget = target.transcriptPath;
            }
          }
          const watcher = watchFn(watchTarget, { persistent: false }, (eventType) => {
            if (stopped) return;
            const current = active.get(target.transcriptPath);
            if (!current) return;
            scheduleFlush(current.target);
            if (eventType === "rename") {
              // File rotated or replaced; detach so next reconcile re-attaches cleanly
              closeWatcherPath(target.transcriptPath);
            }
          });
          watcher.on("error", () => {
            closeWatcherPath(target.transcriptPath);
          });
          active.set(target.transcriptPath, { watcher, target });
        } catch {
          // Non-fatal: file may not exist yet or hit OS limits; 2.5s poll handles fallback
        }
      }
    },

    getWatchedPaths() {
      return Array.from(active.keys());
    },

    stop() {
      stopped = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      pendingTargets.clear();
      for (const p of Array.from(active.keys())) {
        closeWatcherPath(p);
      }
    },
  };
}
