import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import type { AgentKind, FeedItem, Pane, PaneStatus } from "@desk-v2/schema";
import { isPrivatePath } from "../privacy.js";
import { isRouterAgyPane } from "../voice/nativeCliAudio.js";
import { parseAgyLiveVoicePane, type ParsedLiveVoiceScreen } from "./liveVoiceScreenParser.js";
import { LiveVoiceTurnTracker, type SettleWindows } from "./liveVoiceTurnTracker.js";

export { normalizeVoiceTurnText } from "./agyFeedIds.js";
export {
  parseAgyLiveVoicePane,
  type ParsedLiveVoiceScreen,
  type ParsedLiveVoiceTurn,
} from "./liveVoiceScreenParser.js";

const execFileAsync = promisify(execFileCb);

const PANE_ID_RE = /^[A-Za-z0-9:_-]{2,64}$/;

const DEFAULT_POLL_MS = 1_000;
const DEFAULT_GRACE_MS = 15_000;
const DEFAULT_READ_TIMEOUT_MS = 1_500;
const DEFAULT_SETTLE_MS = 2_000;
const DEFAULT_UNFINISHED_SETTLE_MS = 6_000;

export interface LiveVoicePaneCandidate {
  readonly spaceKey: string;
  readonly paneId: string;
  readonly agent: AgentKind;
  readonly role?: Pane["role"];
  readonly status: PaneStatus;
  readonly model?: string | null;
  readonly title?: string | null;
  readonly cwd?: string | null;
  readonly sessionId?: string | null;
  readonly local: boolean;
  readonly spaceLocal: boolean;
  readonly isVoiceActive: boolean;
}

export type LiveVoiceExecFn = (
  file: string,
  args: ReadonlyArray<string>,
  options: { readonly timeout?: number; readonly maxBuffer?: number }
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface LiveVoicePaneTailerOptions extends Partial<SettleWindows> {
  readonly herdrBin?: string;
  readonly pollMs?: number;
  readonly graceMs?: number;
  readonly clock?: () => number;
  readonly execFile?: LiveVoiceExecFn;
  readonly onFastFeedUpdate?: (spaceKeys: ReadonlyArray<string>) => void;
}

export interface LiveVoicePaneTailerApi {
  /** Read every live pane once. Resolves to the Spaces whose feed rows changed. */
  readonly syncPanes: (panes: ReadonlyArray<LiveVoicePaneCandidate>) => Promise<ReadonlyArray<string>>;
  /** Completed turns only: one still being spoken is held back until it settles. */
  readonly getItemsForSpace: (spaceKey: string) => ReadonlyArray<FeedItem>;
  readonly getActivePaneIds: () => ReadonlyArray<string>;
  readonly stop: () => void;
}

interface ActivePaneState {
  readonly spaceKey: string;
  readonly tracker: LiveVoiceTurnTracker;
  endedAtMs: number | null;
}

function hasLiveTitleHint(title: string | null | undefined): boolean {
  if (!title) return false;
  return /(?:●|•)\s*Live\b/i.test(title);
}

function defaultExec(
  file: string,
  args: ReadonlyArray<string>,
  options: { readonly timeout?: number; readonly maxBuffer?: number }
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return execFileAsync(file, [...args], {
    timeout: options.timeout ?? DEFAULT_READ_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? 1024 * 1024,
  }) as Promise<{ readonly stdout: string; readonly stderr: string }>;
}

export function createLiveVoicePaneTailer(opts: LiveVoicePaneTailerOptions = {}): LiveVoicePaneTailerApi {
  const herdrBin = opts.herdrBin ?? "herdr";
  const pollMs = Math.max(250, opts.pollMs ?? DEFAULT_POLL_MS);
  const graceMs = Math.max(0, opts.graceMs ?? DEFAULT_GRACE_MS);
  const windows: SettleWindows = {
    settleMs: opts.settleMs ?? DEFAULT_SETTLE_MS,
    unfinishedSettleMs: opts.unfinishedSettleMs ?? DEFAULT_UNFINISHED_SETTLE_MS,
  };
  const clock = opts.clock ?? (() => Date.now());
  const runExec = opts.execFile ?? defaultExec;

  const paneStates = new Map<string, ActivePaneState>();
  let lastCandidates = new Map<string, LiveVoicePaneCandidate>();
  let pollTimer: NodeJS.Timeout | null = null;
  let pollInFlight: Promise<ReadonlyArray<string>> | null = null;
  let stopped = false;

  const pruneExpiredStates = (nowMs: number): void => {
    for (const [paneId, st] of paneStates.entries()) {
      if (st.endedAtMs !== null && nowMs - st.endedAtMs >= graceMs) paneStates.delete(paneId);
    }
  };

  const stopTimer = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const isEligibleCandidate = (p: LiveVoicePaneCandidate): boolean => {
    if (p.agent !== "agy") return false;
    if (p.role === "retired" || p.status === "stopped") return false;
    if (!PANE_ID_RE.test(p.paneId)) return false;
    if (isRouterAgyPane({ agent: p.agent, model: p.model ?? null })) return false;
    // Fail-closed privacy: never read, stream, or cache sealed/private Space pane output
    if (p.local || p.spaceLocal || isPrivatePath(p.cwd ?? null)) return false;
    const state = paneStates.get(p.paneId);
    const isCurrentlyLive = Boolean(state && state.endedAtMs === null);
    return p.isVoiceActive || isCurrentlyLive || hasLiveTitleHint(p.title);
  };

  const reconcileTimer = () => {
    if (stopped) {
      stopTimer();
      return;
    }
    const shouldPoll =
      Array.from(paneStates.values()).some((s) => s.endedAtMs === null) ||
      Array.from(lastCandidates.values()).some((c) => isEligibleCandidate(c));
    if (!shouldPoll) {
      stopTimer();
      return;
    }
    if (!pollTimer && opts.onFastFeedUpdate) {
      pollTimer = setInterval(() => {
        if (stopped || pollInFlight) return;
        const candidates = Array.from(lastCandidates.values());
        void syncPanesInternal(candidates, true);
      }, pollMs);
      pollTimer.unref?.();
    }
  };

  /** Close a call: nothing more will be said, so held turns are complete. True when a feed row changed. */
  const endCall = (paneId: string, st: ActivePaneState, nowMs: number): boolean => {
    if (st.endedAtMs !== null) return false;
    st.endedAtMs = nowMs;
    if (graceMs === 0) {
      paneStates.delete(paneId);
      return false;
    }
    return st.tracker.settle(nowMs, true);
  };

  const applyScreen = (cand: LiveVoicePaneCandidate, parsed: ParsedLiveVoiceScreen, nowMs: number): boolean => {
    let st = paneStates.get(cand.paneId);
    if (!parsed.active) return st ? endCall(cand.paneId, st, nowMs) : false;

    const sid = cand.sessionId?.trim() ?? "";
    if (!st || st.spaceKey !== cand.spaceKey || !st.tracker.adoptSession(sid)) {
      st = {
        spaceKey: cand.spaceKey,
        tracker: new LiveVoiceTurnTracker(cand.paneId, sid, windows, nowMs),
        endedAtMs: null,
      };
      paneStates.set(cand.paneId, st);
    }
    st.endedAtMs = null;
    st.tracker.read(parsed.turns, nowMs);
    return st.tracker.settle(nowMs);
  };

  const syncPanesInternal = async (
    panes: ReadonlyArray<LiveVoicePaneCandidate>,
    fromFastTimer: boolean
  ): Promise<ReadonlyArray<string>> => {
    if (stopped) return [];
    while (pollInFlight) {
      await pollInFlight;
    }
    if (stopped) return [];

    const task = (async (): Promise<ReadonlyArray<string>> => {
      const nowMs = clock();
      pruneExpiredStates(nowMs);

      const currentPaneIds = new Set<string>();
      const nextCandidateMap = new Map<string, LiveVoicePaneCandidate>();
      const eligible: LiveVoicePaneCandidate[] = [];
      const changedSpaces = new Set<string>();

      for (const p of panes) {
        currentPaneIds.add(p.paneId);
        // Immediately drop any tracked state if a pane became private/sealed
        if (p.local || p.spaceLocal || isPrivatePath(p.cwd ?? null)) {
          paneStates.delete(p.paneId);
          continue;
        }
        if (isEligibleCandidate(p)) {
          nextCandidateMap.set(p.paneId, p);
          eligible.push(p);
        }
      }

      // Mark disappeared panes as ended
      for (const [paneId, st] of paneStates.entries()) {
        if (!currentPaneIds.has(paneId) && endCall(paneId, st, nowMs)) changedSpaces.add(st.spaceKey);
      }

      lastCandidates = nextCandidateMap;

      await Promise.all(
        eligible.map(async (cand) => {
          try {
            const { stdout } = await runExec(
              herdrBin,
              ["pane", "read", cand.paneId, "--source", "visible", "--format", "text"],
              { timeout: DEFAULT_READ_TIMEOUT_MS }
            );
            const parsed = parseAgyLiveVoicePane(stdout);
            if (applyScreen(cand, parsed, clock())) {
              changedSpaces.add(cand.spaceKey);
            }
          } catch {
            // Non-fatal: transient herdr read failure never crashes feed sync
          }
        })
      );

      reconcileTimer();
      const changedList = Array.from(changedSpaces);
      if (fromFastTimer && changedList.length > 0 && !stopped) {
        opts.onFastFeedUpdate?.(changedList);
      }
      return changedList;
    })();

    pollInFlight = task;
    try {
      return await task;
    } finally {
      pollInFlight = null;
    }
  };

  return {
    syncPanes(panes) {
      return syncPanesInternal(panes, false);
    },

    getItemsForSpace(spaceKey) {
      pruneExpiredStates(clock());
      const out: FeedItem[] = [];
      for (const st of paneStates.values()) {
        if (st.spaceKey === spaceKey) out.push(...st.tracker.items());
      }
      return out;
    },

    getActivePaneIds() {
      pruneExpiredStates(clock());
      const ids: string[] = [];
      for (const [paneId, st] of paneStates.entries()) {
        if (st.endedAtMs === null) ids.push(paneId);
      }
      return ids;
    },

    stop() {
      stopped = true;
      stopTimer();
      paneStates.clear();
      lastCandidates.clear();
    },
  };
}
