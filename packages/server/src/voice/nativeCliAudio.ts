import { execFile, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { MacAudioRoute, Pane, Space } from "@desk-v2/schema";
import { createHerdrBackend } from "../backend/herdrBackend.js";
import type { SessionBackend } from "../backend/sessionBackend.js";
import type { NativeCliVoiceConfig } from "../config.js";
import { sanitizeForDisplay, stripAnsi } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import {
  clearAudioRestoreState,
  defaultIsPidAlive,
  isBlackHoleDevice,
  isSafeAudioDeviceName,
  normalizeRestoreInput,
  normalizeRestoreOutput,
  PANE_ID_RE,
  readAudioRestoreState,
  withAudioRouteFileLock,
  writeAudioRestoreState,
  type AudioRestoreOwnershipMatch,
  type AudioRestoreState,
} from "./audioRestoreStore.js";
import type { VoiceDiagnosticsLogger } from "./voiceDiagnostics.js";
import type { SpeakerVerifier } from "./micGate.js";
import type { StaleAgyGuardApi } from "./staleAgyGuard.js";
import { asFoundAgent, voiceRejection, type VoiceRejection } from "./voiceErrors.js";

export {
  clearAudioRestoreState,
  defaultIsPidAlive,
  isBlackHoleDevice,
  isSafeAudioDeviceName,
  normalizeRestoreInput,
  normalizeRestoreOutput,
  PANE_ID_RE,
  readAudioRestoreState,
  withAudioRouteFileLock,
  writeAudioRestoreState,
  type AudioRestoreOwnershipMatch,
  type AudioRestoreState,
};

const execFileAsync = promisify(execFile);

export const DEFAULT_WIRED_MIC = "External Microphone";
const ROUTER_MODEL_RE = /\(router\)/i;
const STICKY_BACKDATE_SEC = 30;

export function isRouterAgyPane(pane: Pick<Pane, "agent" | "model"> | null | undefined): boolean {
  if (!pane || pane.agent !== "agy") return false;
  return typeof pane.model === "string" && ROUTER_MODEL_RE.test(pane.model);
}

export interface AudioStickyState {
  readonly mode: "session" | "pinned";
  readonly device: string;
}

export interface NativeCliExecDeps {
  readonly execFile?: (
    file: string,
    args: ReadonlyArray<string>,
    opts?: { timeout?: number }
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly spawnBridge?: (
    file: string,
    args: ReadonlyArray<string>,
    opts: { env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] }
  ) => ChildProcess;
  readonly accessExecutable?: (file: string) => boolean;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly isLiveSession?: (sessionId: string, nonce?: string) => boolean;
  readonly switchDelayMs?: number;
  readonly speakEndDebounceMs?: number;
  readonly echoGuardTailMs?: number;
  readonly clock?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly stickyFilePath?: string;
  readonly logger?: VoiceDiagnosticsLogger;
  readonly staleAgyGuard?: StaleAgyGuardApi;
  readonly speakerVerifier?: SpeakerVerifier | ((sessionId: string) => SpeakerVerifier);
}

export interface NativeCliTargetMatch {
  readonly spaceKey: string;
  readonly label: string;
  readonly paneId: string;
  readonly isAthena: boolean;
  readonly local: boolean;
}

export interface ActiveAgyVoiceMatch {
  readonly spaceKey: string;
  readonly label: string;
  readonly paneId: string;
  readonly muted: boolean;
  readonly isPrivate: boolean;
}

export function isRestoreOwnedByOtherLive(opts: {
  readonly restore: AudioRestoreState | null;
  readonly sessionId: string;
  readonly restoreNonce?: string | null;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly isLiveSession?: (sessionId: string, nonce?: string) => boolean;
}): boolean {
  const { restore, sessionId, restoreNonce } = opts;
  if (!restore) return false;
  if (
    sessionId &&
    restore.sessionId === sessionId &&
    (!restoreNonce || restore.nonce === restoreNonce)
  ) {
    return false;
  }
  const checkPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const liveForeign = restore.pid > 0 && restore.pid !== process.pid && checkPidAlive(restore.pid);
  const liveOtherInProcess =
    restore.pid === process.pid &&
    Boolean(restore.sessionId) &&
    Boolean(opts.isLiveSession?.(restore.sessionId!, restore.nonce ?? undefined));
  return liveForeign || liveOtherInProcess;
}

export function defaultExec(
  file: string,
  args: ReadonlyArray<string>,
  opts?: { timeout?: number }
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, [...args], { timeout: opts?.timeout ?? 5000 }).then((r) => ({
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
  }));
}

/** The backend a voice call uses: `voice.nativeCli.herdrBin`, which is `paths.herdrBin` unless the config says otherwise. */
export function voiceBackend(
  nativeCfg: Pick<NativeCliVoiceConfig, "herdrBin" | "herdrSession">,
  execFile: NativeCliExecDeps["execFile"]
): SessionBackend {
  const { herdrBin, herdrSession } = nativeCfg;
  return createHerdrBackend({ herdrBin, session: herdrSession, exec: execFile ?? defaultExec });
}

export function defaultAccessExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function defaultStickyFilePath(): string {
  return path.join(os.homedir(), ".local", "state", "lock-audio-input", "sticky");
}

export function readAudioInputSticky(stickyPath = defaultStickyFilePath()): AudioStickyState | null {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(stickyPath, flags);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
    if (!st.isFile() || st.uid !== uid || st.size <= 0 || st.size > 4096) {
      return null;
    }
    const buf = Buffer.alloc(st.size);
    const n = fs.readSync(fd, buf, 0, st.size, 0);
    const firstLine = buf.subarray(0, n).toString("utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
    const spaceIdx = firstLine.indexOf(" ");
    if (spaceIdx <= 0) return null;
    const mode = firstLine.slice(0, spaceIdx);
    const device = firstLine.slice(spaceIdx + 1).trim();
    if ((mode !== "session" && mode !== "pinned") || !isSafeAudioDeviceName(device)) {
      return null;
    }
    return { mode, device };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export function writeAudioInputSticky(
  stickyPath: string,
  state: AudioStickyState,
  backdateSec = STICKY_BACKDATE_SEC
): boolean {
  if (!isSafeAudioDeviceName(state.device) || isBlackHoleDevice(state.device)) {
    return false;
  }
  try {
    const dir = path.dirname(stickyPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.sticky-${crypto.randomBytes(6).toString("hex")}.tmp`);
    const fd = fs.openSync(
      tmp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      0o600
    );
    try {
      fs.writeSync(fd, `${state.mode} ${state.device}\n`, 0, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (backdateSec > 0) {
      const past = new Date(Date.now() - backdateSec * 1000);
      fs.utimesSync(tmp, past, past);
    }
    fs.renameSync(tmp, stickyPath);
    return true;
  } catch {
    return false;
  }
}

export function clearAudioInputSticky(stickyPath = defaultStickyFilePath()): void {
  try {
    fs.unlinkSync(stickyPath);
  } catch {
    // ignore ENOENT
  }
}

function isLivePane(pane: Pane | undefined): pane is Pane {
  return Boolean(pane && pane.role !== "retired" && pane.status !== "stopped");
}

function isLiveAgyPane(pane: Pane | undefined): pane is Pane {
  return isLivePane(pane) && pane.agent === "agy";
}

function selectDirectAgyPane(space: Space): {
  readonly direct: Pane | null;
  readonly hasRouterOnly: boolean;
} {
  const primary = space.primaryPaneId
    ? space.panes.find((p) => p.paneId === space.primaryPaneId)
    : undefined;
  if (isLiveAgyPane(primary) && !isRouterAgyPane(primary)) {
    return { direct: primary, hasRouterOnly: false };
  }
  const liveAgy = space.panes.filter(isLiveAgyPane);
  const direct = liveAgy.find((p) => !isRouterAgyPane(p)) ?? null;
  return { direct, hasRouterOnly: !direct && liveAgy.length > 0 };
}

/** Why a Space with no usable Gemini pane was refused: name its agent when every live pane runs the same one. */
function noDirectAgyRejection(space: Space): VoiceRejection {
  const agents = new Set(space.panes.filter(isLivePane).map((p) => p.agent));
  const [only] = [...agents];
  if (agents.size === 1 && only && only !== "agy") {
    return voiceRejection.spaceRunsOtherAgent(asFoundAgent(only), space.label);
  }
  return voiceRejection.noAgyPane(space.label);
}

export function validateNativeCliTarget(
  spaces: ReadonlyArray<Space>,
  spaceKey: string | null | undefined,
  paneId: string | null | undefined,
  blockLocal: boolean
): { ok: true; target: NativeCliTargetMatch } | VoiceRejection {
  if (paneId) {
    for (const s of spaces) {
      const match = s.panes.find((p) => p.paneId === paneId);
      if (!match) continue;
      if (match.role === "retired" || match.status === "stopped") return voiceRejection.paneStopped();
      const isPrivate = isSpacePrivateForRemote(s) || match.local;
      // Never name a private Space, even in a wrong-agent refusal.
      if (match.agent !== "agy") return voiceRejection.unsupportedAgent(asFoundAgent(match.agent), isPrivate ? null : s.label);
      if (blockLocal && isPrivate) return voiceRejection.privateSpace();
      if (isRouterAgyPane(match)) return voiceRejection.routerAgy(isPrivate ? null : s.label);
      return {
        ok: true,
        target: { spaceKey: s.spaceKey, label: s.label, paneId: match.paneId, isAthena: s.isAthena, local: isPrivate },
      };
    }
    return voiceRejection.paneNotLive();
  }

  if (spaceKey) {
    const space = spaces.find((s) => s.spaceKey === spaceKey);
    if (!space) return voiceRejection.paneNotLive();
    const isPrivate = isSpacePrivateForRemote(space);
    if (blockLocal && isPrivate) return voiceRejection.privateSpace();
    const { direct, hasRouterOnly } = selectDirectAgyPane(space);
    if (!direct) {
      if (isPrivate) return hasRouterOnly ? voiceRejection.routerAgy(null) : voiceRejection.noAgyPane(null);
      return hasRouterOnly ? voiceRejection.routerAgy(space.label) : noDirectAgyRejection(space);
    }
    return {
      ok: true,
      target: {
        spaceKey: space.spaceKey,
        label: space.label,
        paneId: direct.paneId,
        isAthena: space.isAthena,
        local: isPrivate || direct.local,
      },
    };
  }

  const sorted = [...spaces].sort((a, b) =>
    a.isAthena === b.isAthena ? a.number - b.number : a.isAthena ? -1 : 1
  );
  let sawRouterOnly = false;
  for (const s of sorted) {
    const isPrivate = isSpacePrivateForRemote(s);
    if (blockLocal && isPrivate) continue;
    const { direct, hasRouterOnly } = selectDirectAgyPane(s);
    if (direct) {
      return {
        ok: true,
        target: {
          spaceKey: s.spaceKey,
          label: s.label,
          paneId: direct.paneId,
          isAthena: s.isAthena,
          local: isPrivate || direct.local,
        },
      };
    }
    if (hasRouterOnly) sawRouterOnly = true;
  }
  return sawRouterOnly ? voiceRejection.routerAgy(null) : voiceRejection.noAgyPane(null);
}

/**
 * Inspect the visible bottom status bar of an `agy` pane to detect whether native Live Voice
 * (`● Live MM:SS ... · f6 mute · f7 hang up`) is already running on the Mac.
 * Checks strictly the trailing 8 non-empty lines so chat scrollback cannot trigger false positives.
 */
export function detectAgyLiveVoiceInScreen(screenText: string): {
  readonly active: boolean;
  readonly muted: boolean;
} {
  const clean = stripAnsi(screenText);
  const nonEmpty = clean
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[─━═\-_]{4,}$/.test(line));
  const tail = nonEmpty.slice(-6);
  for (const line of tail) {
    const hasLiveClock = /^(?:●|•|\*)\s*Live\s+\d{1,2}:\d{2}\b/.test(line);
    const hasFooterKeys = /\bf6\s+(?:un)?mute\b/i.test(line) && /\bf7\s+hang\s*up\b/i.test(line);
    if (hasLiveClock && (hasFooterKeys || /[·•|]/.test(line))) {
      const muted = /\bf6\s+unmute\b/i.test(line) || /[·•|]\s*muted\s*(?:[·•|]|$)/i.test(line);
      return { active: true, muted };
    }
  }
  return { active: false, muted: false };
}

export async function findActiveAgyVoicePane(opts: {
  readonly spaces: ReadonlyArray<Space>;
  readonly preferredPaneId?: string | null;
  readonly backend: Pick<SessionBackend, "readPane">;
}): Promise<ActiveAgyVoiceMatch | null> {
  const candidates: Array<{ spaceKey: string; label: string; paneId: string; isPrivate: boolean }> = [];
  for (const s of opts.spaces) {
    const spacePrivate = isSpacePrivateForRemote(s);
    for (const p of s.panes) {
      if (p.agent !== "agy" || p.role === "retired" || p.status === "stopped" || isRouterAgyPane(p)) continue;
      if (!PANE_ID_RE.test(p.paneId)) continue;
      candidates.push({ spaceKey: s.spaceKey, label: s.label, paneId: p.paneId, isPrivate: spacePrivate || p.local });
    }
  }
  if (candidates.length === 0) return null;
  if (opts.preferredPaneId) {
    candidates.sort((a, b) =>
      a.paneId === opts.preferredPaneId ? -1 : b.paneId === opts.preferredPaneId ? 1 : 0
    );
  }
  const results = await Promise.all(
    candidates.map(async (c) => {
      try {
        const screen = await opts.backend.readPane(c.paneId, { source: "visible", format: "text", timeoutMs: 1500 });
        const state = detectAgyLiveVoiceInScreen(screen);
        return state.active ? { ...c, muted: state.muted } : null;
      } catch {
        return null;
      }
    })
  );
  // Fail-closed priority: report any active private Mac voice call first so it is never disrupted or leaked.
  const privateActive = results.find((r): r is ActiveAgyVoiceMatch => r !== null && r.isPrivate);
  if (privateActive) return privateActive;
  return results.find((r): r is ActiveAgyVoiceMatch => r !== null) ?? null;
}

let cachedAudioRoute: { route: MacAudioRoute; checkedAt: number } | null = null;
const AUDIO_ROUTE_CACHE_TTL_MS = 5_000;

export function invalidateMacAudioRouteCache(): void {
  cachedAudioRoute = null;
}

export async function readMacAudioRoute(
  switchAudioBin = "/opt/homebrew/bin/SwitchAudioSource",
  deps: {
    readonly execFile?: NativeCliExecDeps["execFile"];
    readonly platform?: NodeJS.Platform;
    readonly forceRefresh?: boolean;
  } = {}
): Promise<MacAudioRoute> {
  const platform = deps.platform ?? process.platform;
  const now = Date.now();
  if (!deps.forceRefresh && cachedAudioRoute && now - cachedAudioRoute.checkedAt < AUDIO_ROUTE_CACHE_TTL_MS) {
    return cachedAudioRoute.route;
  }
  if (platform !== "darwin") {
    const route: MacAudioRoute = { input: null, output: null, blackholeActive: false, updatedAt: now };
    cachedAudioRoute = { route, checkedAt: now };
    return route;
  }
  const runExec = deps.execFile ?? defaultExec;
  let input: string | null = null;
  let output: string | null = null;
  try {
    const [inRes, outRes] = await Promise.all([
      runExec(switchAudioBin, ["-c", "-t", "input"], { timeout: 2000 }).catch(() => ({ stdout: "", stderr: "" })),
      runExec(switchAudioBin, ["-c", "-t", "output"], { timeout: 2000 }).catch(() => ({ stdout: "", stderr: "" })),
    ]);
    const cleanIn = sanitizeForDisplay(inRes.stdout.trim());
    const cleanOut = sanitizeForDisplay(outRes.stdout.trim());
    input = cleanIn || null;
    output = cleanOut || null;
  } catch {
    // keep null on read error
  }
  const blackholeActive = isBlackHoleDevice(input) || isBlackHoleDevice(output);
  const route: MacAudioRoute = { input, output, blackholeActive, updatedAt: now };
  cachedAudioRoute = { route, checkedAt: now };
  return route;
}

export interface RestoreAudioOutcome {
  readonly action: "preserved_user_route" | "restored_custom_input" | "restored_desk_default";
  readonly restoredOutput: string | null;
  readonly restoredInput: string | null;
  readonly warnings: ReadonlyArray<string>;
}

/**
 * Restore macOS CoreAudio input, output, and lock-audio-input sticky state without fighting
 * a manual Bluetooth/headset rescue or clobbering a pre-session headset microphone.
 */
export async function restoreMacAudioRoute(opts: {
  readonly nativeCfg: NativeCliVoiceConfig;
  readonly savedOutput: string;
  readonly savedInput?: string | null;
  readonly savedSticky?: AudioStickyState | null;
  readonly respectUserRescue?: boolean;
  readonly deps?: NativeCliExecDeps;
}): Promise<RestoreAudioOutcome> {
  const runExec = opts.deps?.execFile ?? defaultExec;
  const stickyPath = opts.deps?.stickyFilePath ?? defaultStickyFilePath();
  const warnings: string[] = [];

  if (opts.respectUserRescue) {
    const [curInRes, curOutRes] = await Promise.all([
      runExec(opts.nativeCfg.switchAudioBin, ["-c", "-t", "input"], { timeout: 2000 }).catch(() => ({
        stdout: "",
        stderr: "",
      })),
      runExec(opts.nativeCfg.switchAudioBin, ["-c", "-t", "output"], { timeout: 2000 }).catch(() => ({
        stdout: "",
        stderr: "",
      })),
    ]);
    const curIn = curInRes.stdout.trim();
    const curOut = curOutRes.stdout.trim();
    if (curIn && curOut && !isBlackHoleDevice(curIn) && !isBlackHoleDevice(curOut)) {
      // User already rescued both Mac input and output off BlackHole; clear any leftover BlackHole pin
      // without overriding their active headset or manual sticky state.
      const curSticky = readAudioInputSticky(stickyPath);
      if (curSticky && isBlackHoleDevice(curSticky.device)) {
        if (curIn === DEFAULT_WIRED_MIC) {
          clearAudioInputSticky(stickyPath);
        } else {
          writeAudioInputSticky(stickyPath, { mode: "session", device: curIn });
        }
      }
      invalidateMacAudioRouteCache();
      return {
        action: "preserved_user_route",
        restoredOutput: curOut,
        restoredInput: curIn,
        warnings,
      };
    }
  }

  const restoreOut = normalizeRestoreOutput(opts.savedOutput, opts.nativeCfg.fallbackOutput);
  const customInput =
    opts.savedInput && opts.savedInput !== DEFAULT_WIRED_MIC ? normalizeRestoreInput(opts.savedInput) : null;
  const customSticky =
    opts.savedSticky && !isBlackHoleDevice(opts.savedSticky.device) && opts.savedSticky.device !== DEFAULT_WIRED_MIC
      ? opts.savedSticky
      : null;

  const setOutputWithFallback = async (): Promise<string> => {
    try {
      await runExec(opts.nativeCfg.switchAudioBin, ["-s", restoreOut, "-t", "output"], { timeout: 3000 });
      return restoreOut;
    } catch (err) {
      warnings.push(`output restore failed for ${restoreOut}: ${err instanceof Error ? err.message : String(err)}`);
      if (restoreOut !== opts.nativeCfg.fallbackOutput) {
        try {
          await runExec(
            opts.nativeCfg.switchAudioBin,
            ["-s", opts.nativeCfg.fallbackOutput, "-t", "output"],
            { timeout: 3000 }
          );
          return opts.nativeCfg.fallbackOutput;
        } catch (fbErr) {
          warnings.push(
            `fallback output restore failed for ${opts.nativeCfg.fallbackOutput}: ${
              fbErr instanceof Error ? fbErr.message : String(fbErr)
            }`
          );
        }
      }
      // Last-resort scan: never leave macOS output stranded on BlackHole if saved + fallback devices are unplugged.
      try {
        const listRes = await runExec(opts.nativeCfg.switchAudioBin, ["-a", "-t", "output"], { timeout: 2000 });
        const firstReal = listRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => isSafeAudioDeviceName(l) && !isBlackHoleDevice(l));
        if (firstReal) {
          await runExec(opts.nativeCfg.switchAudioBin, ["-s", firstReal, "-t", "output"], { timeout: 3000 });
          return firstReal;
        }
      } catch {
        // best-effort
      }
      return restoreOut;
    }
  };

  if (customInput || customSticky) {
    const targetInput = customInput ?? customSticky!.device;
    const stickyToWrite: AudioStickyState = customSticky ?? { mode: "session", device: targetInput };
    // Write backdated sticky BEFORE switching output so lock-audio-input.sh keeps it across the output event
    // instead of discarding it as collateral or snapping input back to External Microphone.
    if (stickyToWrite.mode === "pinned") {
      try {
        await runExec(opts.nativeCfg.micScript, ["roam", stickyToWrite.device], { timeout: 3000 });
      } catch {
        writeAudioInputSticky(stickyPath, stickyToWrite);
      }
    } else {
      writeAudioInputSticky(stickyPath, stickyToWrite);
    }

    const finalOut = await setOutputWithFallback();
    let finalIn = targetInput;
    try {
      await runExec(opts.nativeCfg.switchAudioBin, ["-s", targetInput, "-t", "input"], { timeout: 3000 });
    } catch (err) {
      warnings.push(`input restore failed for ${targetInput}: ${err instanceof Error ? err.message : String(err)}`);
      finalIn = DEFAULT_WIRED_MIC;
      try {
        await runExec(opts.nativeCfg.micScript, ["desk"], { timeout: 3000 });
      } catch (deskErr) {
        warnings.push(`mic desk fallback failed: ${deskErr instanceof Error ? deskErr.message : String(deskErr)}`);
      }
    }
    invalidateMacAudioRouteCache();
    return {
      action: "restored_custom_input",
      restoredOutput: finalOut,
      restoredInput: finalIn,
      warnings,
    };
  }

  try {
    await runExec(opts.nativeCfg.micScript, ["desk"], { timeout: 3000 });
  } catch (err) {
    warnings.push(`mic desk failed: ${err instanceof Error ? err.message : String(err)}`);
    const curSticky = readAudioInputSticky(stickyPath);
    if (curSticky && isBlackHoleDevice(curSticky.device)) {
      clearAudioInputSticky(stickyPath);
    }
  }
  const finalOut = await setOutputWithFallback();
  invalidateMacAudioRouteCache();
  return {
    action: "restored_desk_default",
    restoredOutput: finalOut,
    restoredInput: DEFAULT_WIRED_MIC,
    warnings,
  };
}

export type StaleAudioRecoveryStatus = "recovered" | "skipped_live" | "none";

/**
 * Crash-safe startup/manual recovery with structured outcome so callers can distinguish
 * "no restore file" (`none`) from "owned by a live sibling PID or live in-process session"
 * (`skipped_live`) and never yank BlackHole via fallback restore under a live owner.
 */
export async function recoverStaleAudioStateDetailed(
  stateDir: string,
  nativeCfg: NativeCliVoiceConfig,
  deps: NativeCliExecDeps = {}
): Promise<StaleAudioRecoveryStatus> {
  return withAudioRouteFileLock(stateDir, async () => {
    const stale = readAudioRestoreState(stateDir);
    if (!stale) return "none";
    const checkPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
    if (stale.pid > 0 && stale.pid !== process.pid && checkPidAlive(stale.pid)) {
      return "skipped_live";
    }
    // F-A3: Never treat a restore record belonging to a live in-process voice session as stale
    if (
      stale.pid === process.pid &&
      stale.sessionId &&
      deps.isLiveSession?.(stale.sessionId, stale.nonce ?? undefined)
    ) {
      return "skipped_live";
    }
    if (stale.paneId && PANE_ID_RE.test(stale.paneId)) {
      try {
        await voiceBackend(nativeCfg, deps.execFile).sendKeys(stale.paneId, ["f7"], 3000);
      } catch {
        // pane may already be gone
      }
    }
    const savedSticky: AudioStickyState | null =
      stale.previousStickyMode && stale.previousStickyDevice
        ? { mode: stale.previousStickyMode, device: stale.previousStickyDevice }
        : null;
    const outcome = await restoreMacAudioRoute({
      nativeCfg,
      savedOutput: stale.previousOutput,
      savedInput: stale.previousInput ?? null,
      savedSticky,
      respectUserRescue: false,
      deps,
    });
    deps.logger?.log({
      kind: "voice_audio_recovered",
      spaceKey: null,
      summary: `Recovered stale Mac audio state after crash (${outcome.action})`,
      payload: {
        paneId: stale.paneId,
        restoredInput: outcome.restoredInput,
        restoredOutput: outcome.restoredOutput,
        warnings: outcome.warnings,
      },
      level: outcome.warnings.length > 0 ? "warn" : "info",
    });
    clearAudioRestoreState(
      stateDir,
      stale.sessionId || stale.nonce
        ? { sessionId: stale.sessionId, nonce: stale.nonce }
        : { legacyMatch: { pid: stale.pid, startedAt: stale.startedAt } }
    );
    return "recovered";
  });
}

export async function recoverStaleAudioState(
  stateDir: string,
  nativeCfg: NativeCliVoiceConfig,
  deps: NativeCliExecDeps = {}
): Promise<boolean> {
  return (await recoverStaleAudioStateDetailed(stateDir, nativeCfg, deps)) === "recovered";
}

export function resamplePcm16Mono(pcm16: Uint8Array, srcRate: number, dstRate: number): Uint8Array {
  if (srcRate === dstRate || pcm16.byteLength < 2) return pcm16;
  const inSamples = Math.floor(pcm16.byteLength / 2);
  if (inSamples === 0) return new Uint8Array(0);
  const ratio = srcRate / dstRate;
  const outSamples = Math.max(1, Math.round(inSamples / ratio));
  const inView = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  const out = new Uint8Array(outSamples * 2);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const i0 = Math.min(inSamples - 1, Math.floor(pos));
    const i1 = Math.min(inSamples - 1, i0 + 1);
    const frac = pos - i0;
    const s0 = inView.getInt16(i0 * 2, true);
    const s1 = inView.getInt16(i1 * 2, true);
    const sample = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
    outView.setInt16(i * 2, sample, true);
  }
  return out;
}
