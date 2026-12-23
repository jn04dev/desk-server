import crypto from "node:crypto";
import type { NativeCliVoiceConfig } from "../config.js";
import {
  clearAudioRestoreState,
  defaultStickyFilePath,
  invalidateMacAudioRouteCache,
  isBlackHoleDevice,
  isRestoreOwnedByOtherLive,
  normalizeRestoreInput,
  normalizeRestoreOutput,
  readAudioInputSticky,
  readAudioRestoreState,
  restoreMacAudioRoute,
  withAudioRouteFileLock,
  writeAudioRestoreState,
  type AudioStickyState,
  type NativeCliExecDeps,
} from "./nativeCliAudio.js";
import type { NativeCliController } from "./nativeCliController.js";
import type { VoiceDiagnosticsLogger } from "./voiceDiagnostics.js";
import { AUDIO_ROUTE_BUSY_ERROR } from "./voiceErrors.js";

export interface AudioRouteTarget {
  readonly sessionId: string;
  readonly spaceKey: string;
  readonly paneId: string;
}

/**
 * One voice call's hold on the Mac's sound: input and output go to BlackHole for the call and back
 * afterwards. What to go back to is on disk before anything changes, so a crash never strands the Mac.
 */
export class MacAudioRouteHold {
  private savedOutput: string;
  private savedInput: string | null = null;
  private savedSticky: AudioStickyState | null = null;
  private sessionId: string | null = null;
  private restoreNonce: string | null = null;
  private restoreWritten = false;
  private audioSwitched = false;

  constructor(
    private readonly opts: {
      readonly stateDir: string;
      readonly nativeCfg: NativeCliVoiceConfig;
      readonly controller: NativeCliController;
      readonly runExec: NonNullable<NativeCliExecDeps["execFile"]>;
      readonly deps: NativeCliExecDeps;
      readonly logger?: VoiceDiagnosticsLogger;
    }
  ) {
    this.savedOutput = opts.nativeCfg.fallbackOutput;
  }

  get switched(): boolean {
    return this.audioSwitched;
  }

  /**
   * Throws if another live call holds the sound, or once `isClosed`. Call `release` after a failure too.
   * `onInputSwitched` runs while the output is still switching, which may yet fail.
   */
  async acquire(target: AudioRouteTarget, isClosed: () => boolean, onInputSwitched: () => void): Promise<void> {
    const { stateDir, nativeCfg, controller, runExec, deps, logger } = this.opts;
    const assertOpen = () => {
      if (isClosed()) throw new Error("Voice session closed");
    };
    // The kernel flock covers live-owner check + route capture + audio-restore.json write + BlackHole
    // switch, and is released before the live call.
    await withAudioRouteFileLock(stateDir, async () => {
      assertOpen();
      // Astra R5 HIGH #2: Never clobber an audio-restore.json owned by a live foreign PID
      // or another live in-process voice session.
      if (
        isRestoreOwnedByOtherLive({
          restore: readAudioRestoreState(stateDir),
          sessionId: target.sessionId,
          isPidAlive: deps.isPidAlive,
          isLiveSession: controller.isLiveSession,
        })
      ) {
        throw new Error(AUDIO_ROUTE_BUSY_ERROR);
      }
      // 1) Capture FULL pre-session macOS audio state (output + input + lock-audio-input sticky)
      const readDevice = (kind: "input" | "output") =>
        runExec(nativeCfg.switchAudioBin, ["-c", "-t", kind], { timeout: 3000 }).catch(() => ({ stdout: "" }));
      const [inRes, outRes] = await Promise.all([readDevice("input"), readDevice("output")]);
      // Closed meanwhile: `release` has already run, so nothing would clear a restore file written now.
      assertOpen();
      const sticky = readAudioInputSticky(deps.stickyFilePath ?? defaultStickyFilePath());
      this.savedOutput = normalizeRestoreOutput(outRes.stdout.trim(), nativeCfg.fallbackOutput);
      this.savedInput = normalizeRestoreInput(inRes.stdout.trim());
      this.savedSticky = sticky && !isBlackHoleDevice(sticky.device) ? sticky : null;

      // 2) Persist crash-safe restore file BEFORE mutating macOS audio routes
      this.sessionId = target.sessionId;
      this.restoreNonce = crypto.randomBytes(12).toString("hex");
      this.writeRestoreFile(target.paneId);
      controller.registerLiveRestoreNonce?.(target.sessionId, this.restoreNonce);
      this.restoreWritten = true;

      assertOpen();
      // 3) Route macOS input -> BlackHole 2ch and output -> BlackHole 16ch
      this.audioSwitched = true;
      await runExec(nativeCfg.micScript, ["roam", nativeCfg.micDevice], { timeout: 4000 });
      assertOpen();
      onInputSwitched();
      await runExec(nativeCfg.switchAudioBin, ["-s", nativeCfg.speakerDevice, "-t", "output"], { timeout: 4000 });
      invalidateMacAudioRouteCache();
    });
    logger?.log({
      kind: "voice_audio_switched",
      spaceKey: target.spaceKey,
      summary: `Switched Mac audio to ${nativeCfg.micDevice} / ${nativeCfg.speakerDevice}`,
      payload: {
        sessionId: target.sessionId,
        paneId: target.paneId,
        previousInput: this.savedInput,
        previousOutput: this.savedOutput,
        previousStickyMode: this.savedSticky?.mode ?? null,
        previousStickyDevice: this.savedSticky?.device ?? null,
      },
    });
  }

  /** The call moved to another pane; the restore file names the pane to hang up after a crash. */
  retarget(paneId: string): void {
    if (this.restoreWritten) this.writeRestoreFile(paneId);
  }

  /** Puts the Mac's sound back, unless another live call has taken it over. No-op when nothing is held. */
  async release(ended: { readonly spaceKey: string | null; readonly paneId: string | null }): Promise<void> {
    const { stateDir, nativeCfg, controller, deps, logger } = this.opts;
    const sessionId = this.sessionId ?? "";
    const nonce = this.restoreNonce;
    const needsRestore = this.audioSwitched;
    const needsClear = needsRestore || this.restoreWritten;
    this.audioSwitched = false;
    this.restoreWritten = false;
    this.restoreNonce = null;
    try {
      if (!needsClear) return;
      // Hold kernel flock across audio restore + ownership-checked audio-restore.json cleanup.
      await withAudioRouteFileLock(stateDir, async () => {
        const ownedByAnotherLive = isRestoreOwnedByOtherLive({
          restore: readAudioRestoreState(stateDir),
          sessionId,
          restoreNonce: nonce,
          isPidAlive: deps.isPidAlive,
          isLiveSession: controller.isLiveSession,
        });
        if (ownedByAnotherLive) return;
        if (needsRestore) {
          const outcome = await restoreMacAudioRoute({
            nativeCfg,
            savedOutput: this.savedOutput,
            savedInput: this.savedInput,
            savedSticky: this.savedSticky,
            respectUserRescue: true,
            deps,
          });
          logger?.log({
            kind: "voice_audio_restored",
            spaceKey: ended.spaceKey,
            summary: `Restored Mac audio (${outcome.action}): in=${outcome.restoredInput ?? "unknown"}, out=${outcome.restoredOutput ?? "unknown"}`,
            payload: {
              sessionId,
              paneId: ended.paneId,
              action: outcome.action,
              restoredInput: outcome.restoredInput,
              restoredOutput: outcome.restoredOutput,
              warnings: outcome.warnings,
            },
            level: outcome.warnings.length > 0 ? "warn" : "info",
          });
        }
        clearAudioRestoreState(stateDir, { sessionId: sessionId || null, nonce });
      });
    } finally {
      if (sessionId) controller.clearLiveRestoreNonce?.(sessionId, nonce ?? undefined);
    }
  }

  private writeRestoreFile(paneId: string): void {
    writeAudioRestoreState(this.opts.stateDir, {
      active: true,
      pid: process.pid,
      sessionId: this.sessionId,
      nonce: this.restoreNonce,
      paneId,
      previousOutput: this.savedOutput,
      previousInput: this.savedInput,
      previousStickyMode: this.savedSticky?.mode ?? null,
      previousStickyDevice: this.savedSticky?.device ?? null,
      startedAt: Date.now(),
    });
  }
}
