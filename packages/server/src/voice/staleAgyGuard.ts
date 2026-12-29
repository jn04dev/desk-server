// cost: 1 statSync (~0.02 ms) per snapshot tick; lsof only on first pane observation, agy inode change, or voice pre-flight; review_by: 2027-03-01
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Pane, Space } from "@desk-v2/schema";
import { createHerdrBackend } from "../backend/herdrBackend.js";
import type { SessionBackend } from "../backend/sessionBackend.js";
import { sanitizeForDisplay } from "../privacy.js";
import {
  defaultExec,
  isRouterAgyPane,
  PANE_ID_RE,
  type NativeCliExecDeps,
} from "./nativeCliAudio.js";
import type { VoiceDiagnosticsLogger } from "./voiceDiagnostics.js";

export const DEFAULT_AGY_BIN_PATH = path.join(os.homedir(), ".local", "bin", "agy");
export const DEFAULT_LSOF_BIN = "/usr/sbin/lsof";
export const STALE_AGY_ROLLOVER_REASON =
  "Running a pre-update agy binary replaced on disk; roll over to restore Live Voice";

const OLD_AGY_PATH_RE = /(?:^|\/)agy(?:\.[^/]+)?\.old(?:\s+\((?:deleted|unlinked)\))?$/i;
const OLD_SUFFIX_RE = /\.old(?:\s+\((?:deleted|unlinked)\))?$/i;
const UNLINKED_SUFFIX_RE = /\((?:deleted|unlinked|revoked)\)\s*$/i;
const ROUTER_ARG_RE = /\(router\)/i;

export type StaleAgyReason = "renamed_old" | "unlinked" | "inode_mismatch";

export interface AgyBinaryStat {
  readonly inode: string;
  readonly mtimeMs: number;
  readonly realPath: string | null;
}

export interface LsofTxtEntry {
  readonly inode: string | null;
  readonly path: string | null;
}

export interface AgyProcessInfoMatch {
  readonly pid: number;
  readonly isRouter: boolean;
}

export interface StaleAgyCheckResult {
  readonly paneId: string;
  readonly pid: number | null;
  readonly stale: boolean;
  readonly status: "clean" | "stale" | "unknown";
  readonly reason: StaleAgyReason | null;
  readonly mappedPath: string | null;
  readonly mappedInode: string | null;
  readonly liveInode: string | null;
  readonly isRouter: boolean;
  readonly checkedAt: number;
}

export interface StaleAgyNotificationPayload {
  readonly title: string;
  readonly body: string;
  readonly paneId: string;
  readonly spaceLabel: string;
  readonly liveInode: string;
}

export interface StaleAgyGuardDeps {
  readonly agyBinPath?: string;
  readonly backend?: SessionBackend;
  /** Used, with `execFile`, when no `backend` is given. */
  readonly herdrBin?: string;
  readonly lsofBin?: string;
  readonly platform?: NodeJS.Platform;
  readonly enabled?: boolean;
  readonly execFile?: NativeCliExecDeps["execFile"];
  readonly statBinary?: (filePath: string) => AgyBinaryStat | null;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly clock?: () => number;
  readonly logger?: VoiceDiagnosticsLogger;
  readonly onStateChanged?: () => void;
  readonly notify?: (payload: StaleAgyNotificationPayload) => Promise<void>;
}

export interface StaleAgyGuardApi {
  readonly applyToSpaces: (spaces: ReadonlyArray<Space>) => ReadonlyArray<Space>;
  readonly scanSpaces: (spaces: ReadonlyArray<Space>) => Promise<ReadonlyMap<string, StaleAgyCheckResult>>;
  readonly checkPaneForVoice: (paneId: string, spaceLabel: string) => Promise<StaleAgyCheckResult>;
  readonly getStaleInodeMap: () => ReadonlyMap<string, string>;
  readonly getCachedResult: (paneId: string) => StaleAgyCheckResult | null;
}

function defaultStatBinary(filePath: string): AgyBinaryStat | null {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    if (!st.isFile()) return null;
    let realPath: string | null = null;
    try {
      realPath = fs.realpathSync(filePath);
    } catch {
      realPath = null;
    }
    return {
      inode: st.ino.toString(),
      mtimeMs: Number(st.mtimeMs),
      realPath,
    };
  } catch {
    return null;
  }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isAgyExecutableName(raw: string): boolean {
  const base = path.basename(raw.trim()).toLowerCase();
  return base === "agy" || base.startsWith("agy.");
}

export function extractAgyPidFromProcessInfo(stdout: string): AgyProcessInfoMatch | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const root = parsed as Record<string, unknown>;
  const resultObj =
    root.result && typeof root.result === "object" ? (root.result as Record<string, unknown>) : root;
  const info =
    resultObj.process_info && typeof resultObj.process_info === "object"
      ? (resultObj.process_info as Record<string, unknown>)
      : resultObj;
  const fg = Array.isArray(info.foreground_processes) ? info.foreground_processes : [];
  let hasAtgWrapper = false;
  for (const proc of fg) {
    if (!proc || typeof proc !== "object") continue;
    const rec = proc as Record<string, unknown>;
    const cmdline = typeof rec.cmdline === "string" ? rec.cmdline : "";
    const argv = Array.isArray(rec.argv)
      ? rec.argv.filter((a): a is string => typeof a === "string")
      : [];
    if (
      argv.some((a) => path.basename(a) === "atg") ||
      /\b(?:^|\/)atg(?:\s|$)/.test(cmdline)
    ) {
      hasAtgWrapper = true;
    }
  }
  for (const proc of fg) {
    if (!proc || typeof proc !== "object") continue;
    const rec = proc as Record<string, unknown>;
    const pid = typeof rec.pid === "number" ? rec.pid : Number(rec.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const name = typeof rec.name === "string" ? rec.name : "";
    const argv0 = typeof rec.argv0 === "string" ? rec.argv0 : "";
    const argv = Array.isArray(rec.argv)
      ? rec.argv.filter((a): a is string => typeof a === "string")
      : [];
    const cmdline = typeof rec.cmdline === "string" ? rec.cmdline : argv.join(" ");
    const matchesAgy =
      isAgyExecutableName(name) ||
      isAgyExecutableName(argv0) ||
      (argv[0] !== undefined && isAgyExecutableName(argv[0]));
    if (!matchesAgy) continue;
    const isRouter =
      hasAtgWrapper || ROUTER_ARG_RE.test(cmdline) || argv.some((a) => ROUTER_ARG_RE.test(a));
    return { pid, isRouter };
  }
  return null;
}

/**
 * Parse field-formatted `lsof -a -Fni -d txt -p <pid>` output.
 * Restricts entries strictly to `expectedPid` (when provided) and `f === "txt"`.
 */
export function parseLsofTxtEntries(
  stdout: string,
  expectedPid?: number
): ReadonlyArray<LsofTxtEntry> {
  const entries: LsofTxtEntry[] = [];
  let currentPid: number | null = null;
  let inTxt = false;
  let current: { inode: string | null; path: string | null } | null = null;

  const flush = () => {
    if (!inTxt || !current) return;
    if (expectedPid !== undefined && currentPid !== expectedPid) return;
    if (current.inode !== null || current.path !== null) {
      entries.push({ inode: current.inode, path: current.path });
    }
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1);
    if (tag === "p") {
      flush();
      current = null;
      inTxt = false;
      const parsedPid = Number(value.trim());
      currentPid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null;
      continue;
    }
    if (tag === "f") {
      flush();
      if (value.trim() === "txt") {
        inTxt = true;
        current = { inode: null, path: null };
      } else {
        inTxt = false;
        current = null;
      }
      continue;
    }
    if (!inTxt || !current) continue;
    if (tag === "i") {
      const cleanIno = value.trim();
      if (/^\d+$/.test(cleanIno)) {
        current.inode = cleanIno;
      }
    } else if (tag === "n") {
      const cleanPath = value.trim();
      current.path = cleanPath.length > 0 ? cleanPath : null;
    }
  }
  flush();
  return entries;
}

export function evaluateMappedAgyBinary(opts: {
  readonly entries: ReadonlyArray<LsofTxtEntry>;
  readonly liveInode: string | null;
  readonly livePaths: ReadonlyArray<string>;
}): {
  readonly stale: boolean;
  readonly status: "clean" | "stale" | "unknown";
  readonly reason: StaleAgyReason | null;
  readonly mappedPath: string | null;
  readonly mappedInode: string | null;
} {
  if (opts.entries.length === 0) {
    return { stale: false, status: "unknown", reason: null, mappedPath: null, mappedInode: null };
  }

  for (const entry of opts.entries) {
    if (entry.path && OLD_AGY_PATH_RE.test(entry.path)) {
      return {
        stale: true,
        status: "stale",
        reason: "renamed_old",
        mappedPath: entry.path,
        mappedInode: entry.inode,
      };
    }
  }

  const expectedBasenames = new Set(
    opts.livePaths
      .map((p) => path.basename(p).toLowerCase())
      .filter((b) => b.length > 0)
  );
  const matchesAgyBasename = (entryPath: string | null): boolean => {
    if (!entryPath) return false;
    const base = path.basename(entryPath).toLowerCase();
    return base === "agy" || base.startsWith("agy.") || expectedBasenames.has(base);
  };

  const execEntry =
    opts.entries.find((e) => matchesAgyBasename(e.path)) ??
    opts.entries.find((e) => e.path === null) ??
    opts.entries[0]!;
  if (execEntry.path && OLD_SUFFIX_RE.test(execEntry.path)) {
    return {
      stale: true,
      status: "stale",
      reason: "renamed_old",
      mappedPath: execEntry.path,
      mappedInode: execEntry.inode,
    };
  }
  if (execEntry.path && UNLINKED_SUFFIX_RE.test(execEntry.path)) {
    return {
      stale: true,
      status: "stale",
      reason: "unlinked",
      mappedPath: execEntry.path,
      mappedInode: execEntry.inode,
    };
  }

  if (opts.liveInode !== null) {
    const cleanMatch = opts.entries.find((e) => e.inode === opts.liveInode);
    if (cleanMatch) {
      return {
        stale: false,
        status: "clean",
        reason: null,
        mappedPath: cleanMatch.path,
        mappedInode: cleanMatch.inode,
      };
    }

    if (!execEntry.path) {
      return {
        stale: true,
        status: "stale",
        reason: "unlinked",
        mappedPath: null,
        mappedInode: execEntry.inode,
      };
    }

    if (matchesAgyBasename(execEntry.path)) {
      return {
        stale: true,
        status: "stale",
        reason: "inode_mismatch",
        mappedPath: execEntry.path,
        mappedInode: execEntry.inode,
      };
    }

    return {
      stale: false,
      status: "unknown",
      reason: null,
      mappedPath: execEntry.path,
      mappedInode: execEntry.inode,
    };
  }

  return {
    stale: false,
    status: "unknown",
    reason: null,
    mappedPath: execEntry.path,
    mappedInode: execEntry.inode,
  };
}

function isCandidateDirectAgyPane(pane: Pane): boolean {
  return (
    pane.agent === "agy" &&
    pane.role !== "retired" &&
    pane.status !== "stopped" &&
    !isRouterAgyPane(pane) &&
    PANE_ID_RE.test(pane.paneId)
  );
}

interface CachedPaneRecord {
  readonly result: StaleAgyCheckResult;
  readonly observedLiveInode: string | null;
  readonly spaceLabel: string;
}

const UNKNOWN_RETRY_COOLDOWN_MS = 30_000;
const VOICE_PREFLIGHT_CACHE_TTL_MS = 2_500;

export function createStaleAgyGuard(deps: StaleAgyGuardDeps = {}): StaleAgyGuardApi {
  const agyBinPath = deps.agyBinPath ?? DEFAULT_AGY_BIN_PATH;
  const lsofBin = deps.lsofBin ?? DEFAULT_LSOF_BIN;
  const platform = deps.platform ?? process.platform;
  const enabled = deps.enabled ?? platform === "darwin";
  const runExec = deps.execFile ?? defaultExec;
  const backend = deps.backend ?? createHerdrBackend({ herdrBin: deps.herdrBin, exec: runExec });
  const statBinary = deps.statBinary ?? defaultStatBinary;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const clock = deps.clock ?? Date.now;
  const logger = deps.logger;

  const sendNotification =
    deps.notify ??
    (async (payload: StaleAgyNotificationPayload) => {
      try {
        await backend.notify(payload.title, payload.body);
      } catch {
        // Herdr notifications are best-effort; never fail snapshot or voice checks.
      }
    });

  const paneCache = new Map<string, CachedPaneRecord>();
  const notifiedKeys = new Set<string>();
  let lastLiveInode: string | null = null;
  let backgroundScanInFlight: Promise<void> | null = null;

  const storeResult = (
    paneId: string,
    spaceLabel: string,
    liveInode: string | null,
    result: StaleAgyCheckResult,
    triggerChangeCallback: boolean
  ): StaleAgyCheckResult => {
    const prevStale = paneCache.get(paneId)?.result.stale ?? false;
    paneCache.set(paneId, {
      result,
      observedLiveInode: liveInode,
      spaceLabel,
    });
    if (triggerChangeCallback && prevStale !== result.stale) {
      deps.onStateChanged?.();
    }
    return result;
  };

  const inspectPane = async (
    paneId: string,
    spaceLabel: string,
    liveStat: AgyBinaryStat | null,
    triggerChangeCallback: boolean
  ): Promise<StaleAgyCheckResult> => {
    const now = clock();
    const liveInode = liveStat?.inode ?? null;
    if (!enabled || !PANE_ID_RE.test(paneId)) {
      return {
        paneId,
        pid: null,
        stale: false,
        status: "unknown",
        reason: null,
        mappedPath: null,
        mappedInode: null,
        liveInode,
        isRouter: false,
        checkedAt: now,
      };
    }

    let procMatch: AgyProcessInfoMatch | null = null;
    try {
      procMatch = extractAgyPidFromProcessInfo(await backend.readProcessInfo(paneId));
    } catch {
      procMatch = null;
    }

    if (!procMatch) {
      return storeResult(
        paneId,
        spaceLabel,
        liveInode,
        {
          paneId,
          pid: null,
          stale: false,
          status: "unknown",
          reason: null,
          mappedPath: null,
          mappedInode: null,
          liveInode,
          isRouter: false,
          checkedAt: now,
        },
        triggerChangeCallback
      );
    }

    if (procMatch.isRouter) {
      return storeResult(
        paneId,
        spaceLabel,
        liveInode,
        {
          paneId,
          pid: procMatch.pid,
          stale: false,
          status: "clean",
          reason: null,
          mappedPath: null,
          mappedInode: null,
          liveInode,
          isRouter: true,
          checkedAt: now,
        },
        triggerChangeCallback
      );
    }

    let entries: ReadonlyArray<LsofTxtEntry> = [];
    try {
      const { stdout } = await runExec(
        lsofBin,
        ["-a", "-Fni", "-d", "txt", "-p", String(procMatch.pid)],
        { timeout: 2500 }
      );
      entries = parseLsofTxtEntries(stdout, procMatch.pid);
    } catch {
      entries = [];
    }

    const livePaths = [agyBinPath, ...(liveStat?.realPath ? [liveStat.realPath] : [])];
    const evalRes = evaluateMappedAgyBinary({
      entries,
      liveInode,
      livePaths,
    });

    return storeResult(
      paneId,
      spaceLabel,
      liveInode,
      {
        paneId,
        pid: procMatch.pid,
        stale: evalRes.stale,
        status: evalRes.status,
        reason: evalRes.reason,
        mappedPath: evalRes.mappedPath,
        mappedInode: evalRes.mappedInode,
        liveInode,
        isRouter: false,
        checkedAt: now,
      },
      triggerChangeCallback
    );
  };

  const maybeNotifyStale = async (
    paneId: string,
    spaceKey: string | null,
    spaceLabel: string,
    result: StaleAgyCheckResult
  ): Promise<void> => {
    if (!result.stale) return;
    const inodeKey = result.liveInode ?? "unlinked";
    const dedupeKey = `${paneId}:${inodeKey}`;
    if (notifiedKeys.has(dedupeKey)) return;
    notifiedKeys.add(dedupeKey);

    const cleanLabel = sanitizeForDisplay(spaceLabel).trim() || "Space";
    const title = `Live Voice needs rollover (${cleanLabel})`;
    const body = `${cleanLabel} is running a pre-update agy binary replaced on disk. Roll over the tab before pressing F6.`;

    logger?.log({
      kind: "voice_stale_agy_detected",
      spaceKey,
      summary: `${cleanLabel} (${paneId}) is pinned to a stale agy binary (${result.reason ?? "stale"})`,
      payload: {
        paneId,
        pid: result.pid,
        reason: result.reason,
        mappedPath: result.mappedPath,
      },
      level: "warn",
    });

    await sendNotification({
      title,
      body,
      paneId,
      spaceLabel: cleanLabel,
      liveInode: inodeKey,
    });
  };

  const findTargetsNeedingScan = (
    spaces: ReadonlyArray<Space>,
    currentLiveInode: string | null,
    inodeChanged: boolean,
    pruneCaches: boolean
  ): Array<{ paneId: string; spaceKey: string; spaceLabel: string }> => {
    const allKnownPaneIds = new Set<string>();
    const liveCandidateIds = new Set<string>();
    const toProbe: Array<{ paneId: string; spaceKey: string; spaceLabel: string }> = [];

    const now = clock();
    for (const space of spaces) {
      for (const pane of space.panes) {
        allKnownPaneIds.add(pane.paneId);
        if (!isCandidateDirectAgyPane(pane)) continue;
        liveCandidateIds.add(pane.paneId);
        const cached = paneCache.get(pane.paneId);
        const pidDead =
          cached?.result.pid !== null &&
          cached?.result.pid !== undefined &&
          !isPidAlive(cached.result.pid);
        const unknownExpired =
          cached?.result.status === "unknown" &&
          now - cached.result.checkedAt >= UNKNOWN_RETRY_COOLDOWN_MS;
        const needsProbe =
          !cached ||
          inodeChanged ||
          cached.observedLiveInode !== currentLiveInode ||
          pidDead ||
          unknownExpired;
        if (needsProbe) {
          toProbe.push({ paneId: pane.paneId, spaceKey: space.spaceKey, spaceLabel: space.label });
        }
      }
    }

    if (pruneCaches) {
      for (const paneId of Array.from(paneCache.keys())) {
        if (!liveCandidateIds.has(paneId)) {
          paneCache.delete(paneId);
        }
      }
      // Only clear notification dedupe when a pane disappears completely from all Spaces
      // (not on a transient status flicker like stopped/unknown).
      if (spaces.length > 0) {
        for (const key of Array.from(notifiedKeys)) {
          const sep = key.lastIndexOf(":");
          const keyPane = sep > 0 ? key.slice(0, sep) : key;
          if (!allKnownPaneIds.has(keyPane)) {
            notifiedKeys.delete(key);
          }
        }
      }
    }

    return toProbe;
  };

  const scanSpaces = async (
    spaces: ReadonlyArray<Space>
  ): Promise<ReadonlyMap<string, StaleAgyCheckResult>> => {
    if (!enabled) return new Map();

    const liveStat = statBinary(agyBinPath);
    const currentLiveInode = liveStat?.inode ?? null;
    const inodeChanged =
      currentLiveInode !== null && lastLiveInode !== null && currentLiveInode !== lastLiveInode;
    if (currentLiveInode !== null) {
      lastLiveInode = currentLiveInode;
    }

    const toProbe = findTargetsNeedingScan(spaces, currentLiveInode, inodeChanged, true);
    let anyChanged = false;

    for (const target of toProbe) {
      const prevStale = paneCache.get(target.paneId)?.result.stale ?? false;
      const res = await inspectPane(target.paneId, target.spaceLabel, liveStat, false);
      if (res.stale !== prevStale) {
        anyChanged = true;
      }
      if (res.stale) {
        await maybeNotifyStale(target.paneId, target.spaceKey, target.spaceLabel, res);
      }
    }

    if (anyChanged) {
      deps.onStateChanged?.();
    }

    const out = new Map<string, StaleAgyCheckResult>();
    for (const [paneId, rec] of paneCache.entries()) {
      out.set(paneId, rec.result);
    }
    return out;
  };

  return {
    applyToSpaces(spaces) {
      if (!enabled) return spaces;

      const liveStat = statBinary(agyBinPath);
      const currentLiveInode = liveStat?.inode ?? null;
      const inodeChanged =
        currentLiveInode !== null && lastLiveInode !== null && currentLiveInode !== lastLiveInode;

      const needsWork = findTargetsNeedingScan(spaces, currentLiveInode, inodeChanged, spaces.length > 0).length > 0;
      if (needsWork && !backgroundScanInFlight) {
        backgroundScanInFlight = scanSpaces(spaces)
          .then(() => undefined)
          .catch(() => undefined)
          .finally(() => {
            backgroundScanInFlight = null;
          });
      }

      let mutatedAny = false;
      const enriched = spaces.map((space) => {
        let spaceMutated = false;
        const panes = space.panes.map((pane) => {
          const cached = paneCache.get(pane.paneId);
          const pidStillAlive =
            cached?.result.pid === null || cached?.result.pid === undefined || isPidAlive(cached.result.pid);
          if (cached?.result.stale && pidStillAlive) {
            spaceMutated = true;
            return { ...pane, staleAgyBinary: true };
          }
          return pane;
        });
        if (!spaceMutated) return space;
        mutatedAny = true;
        return { ...space, panes };
      });
      return mutatedAny ? enriched : spaces;
    },

    scanSpaces,

    async checkPaneForVoice(paneId, spaceLabel) {
      const liveStat = statBinary(agyBinPath);
      const liveInode = liveStat?.inode ?? null;
      if (liveInode) {
        lastLiveInode = liveInode;
      }
      const cached = paneCache.get(paneId);
      const now = clock();
      // A process keeps the binary it started with: one that runs the file now on disk stays clean while both last.
      const runsLiveBinary =
        cached?.result.status === "clean" && liveInode !== null && cached.result.mappedInode === liveInode;
      if (
        cached &&
        cached.result.status !== "unknown" &&
        cached.observedLiveInode === liveInode &&
        (runsLiveBinary || now - cached.result.checkedAt < VOICE_PREFLIGHT_CACHE_TTL_MS) &&
        (cached.result.pid === null || isPidAlive(cached.result.pid))
      ) {
        return cached.result;
      }
      return inspectPane(paneId, spaceLabel, liveStat, true);
    },

    getStaleInodeMap() {
      const out = new Map<string, string>();
      for (const [paneId, rec] of paneCache.entries()) {
        if (rec.result.stale) {
          out.set(paneId, rec.result.liveInode ?? "unlinked");
        }
      }
      return out;
    },

    getCachedResult(paneId) {
      return paneCache.get(paneId)?.result ?? null;
    },
  };
}
