import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  MAX_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
  type DeskSnapshot,
  type VoiceAudioTransport,
  type VoiceDtxReason,
  type VoiceEngineStatus,
} from "@desk-v2/schema";
import {
  DEFAULT_NATIVE_SPEAK_END_DEBOUNCE_MS,
  defaultNativeCliConfig,
  type NativeCliVoiceConfig,
  type VoiceConfig,
} from "../config.js";
import { sanitizeForDisplay } from "../privacy.js";
import type { EngineEvent, VoiceEngine, VoiceEngineContext, VoiceEngineStats } from "./engines.js";
import { createMicGate, type MicGate, type SpeakerVerifier } from "./micGate.js";
import { startNativeAudioBridge, type NativeAudioBridgeHandle } from "./nativeAudioBridge.js";
import {
  clearAudioRestoreState,
  defaultExec,
  defaultIsPidAlive,
  defaultStickyFilePath,
  detectAgyLiveVoiceInScreen,
  findActiveAgyVoicePane,
  invalidateMacAudioRouteCache,
  isBlackHoleDevice,
  isRestoreOwnedByOtherLive,
  normalizeRestoreInput,
  normalizeRestoreOutput,
  PANE_ID_RE,
  readAudioInputSticky,
  readAudioRestoreState,
  restoreMacAudioRoute,
  validateNativeCliTarget,
  withAudioRouteFileLock,
  writeAudioRestoreState,
  type AudioStickyState,
  type NativeCliExecDeps,
  type NativeCliTargetMatch,
} from "./nativeCliAudio.js";
import { createNativeCliController, type NativeCliController } from "./nativeCliController.js";
import type { VoiceDiagnosticsLogger } from "./voiceDiagnostics.js";
import { formatStaleAgyVoiceError } from "./staleAgyGuard.js";

export { createNativeCliController, type NativeCliController };

export {
  clearAudioInputSticky,
  clearAudioRestoreState,
  DEFAULT_WIRED_MIC,
  defaultIsPidAlive,
  detectAgyLiveVoiceInScreen,
  findActiveAgyVoicePane,
  invalidateMacAudioRouteCache,
  isBlackHoleDevice,
  isRouterAgyPane,
  normalizeRestoreInput,
  normalizeRestoreOutput,
  readAudioInputSticky,
  readAudioRestoreState,
  readMacAudioRoute,
  recoverStaleAudioState,
  recoverStaleAudioStateDetailed,
  resamplePcm16Mono,
  restoreMacAudioRoute,
  ROUTER_AGY_VOICE_ERROR,
  validateNativeCliTarget,
  withAudioRouteFileLock,
  writeAudioInputSticky,
  writeAudioRestoreState,
  type ActiveAgyVoiceMatch,
  type AudioRestoreOwnershipMatch,
  type AudioRestoreState,
  type AudioStickyState,
  type NativeCliExecDeps,
  type NativeCliTargetMatch,
  type RestoreAudioOutcome,
  type StaleAudioRecoveryStatus,
} from "./nativeCliAudio.js";

const DEFAULT_SWITCH_DELAY_MS = 300;
const POST_F6_VERIFY_DELAY_MS = 2_200;
export const DEFAULT_ECHO_GUARD_TAIL_MS = 650;
export const ECHO_GUARD_BARGE_IN_BYPASS_MS = 1_500;

/**
 * Engine C: drives a live `agy` pane's native Live Voice (F6 on, F7 hang up).
 * "tunnel": client mic PCM16 -> BlackHole 2ch -> `agy` -> BlackHole 16ch -> client speaker, with fail-safe Mac
 * audio restore on hangup, error, crash, idle timeout and signals. "direct" (same Mac): no audio routing at all.
 */
export class NativeCliVoiceEngine implements VoiceEngine {
  readonly name = "native_cli" as const;
  readonly label = "Engine C (Native agy Voice)";
  readonly isCloud = true;
  readonly audioOut = "pcm16" as const;

  private readonly nativeCfg: NativeCliVoiceConfig;
  private readonly runExec: NonNullable<NativeCliExecDeps["execFile"]>;
  private readonly switchDelayMs: number;
  private readonly stickyFilePath: string;
  private readonly logger?: VoiceDiagnosticsLogger;
  private readonly clock: () => number;
  private readonly echoGuardTailMs: number;
  private readonly speakEndDebounceMs: number;

  private emit: (ev: EngineEvent) => void = () => {};
  private ctx: VoiceEngineContext | null = null;
  private bridge: NativeAudioBridgeHandle | null = null;
  private activePaneId: string | null = null;
  private activeSpaceKey: string | null = null;
  private f6Sent = false;
  private audioSwitched = false;
  private restoreWritten = false;
  private restoreNonce: string | null = null;
  private lockAcquired = false;
  private savedOutputDevice: string;
  private savedInputDevice: string | null = null;
  private savedSticky: AudioStickyState | null = null;
  private closed = false;
  private switching = false;
  private dtxPaused = false;
  private lastOutboundAudioAt = 0;
  private micGate: MicGate;
  private postF6Timer: ReturnType<typeof setTimeout> | null = null;
  private openBodyPromise: Promise<void> | null = null;
  private teardownPromise: Promise<void> | null = null;
  private switchChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly cfg: VoiceConfig,
    private readonly stateDir: string,
    private readonly getSnapshot: () => DeskSnapshot,
    private readonly controller: NativeCliController,
    private readonly deps: NativeCliExecDeps = {},
    /** "direct": agy keeps the Mac's own mic/speakers. */
    readonly audioTransport: VoiceAudioTransport = "tunnel"
  ) {
    this.nativeCfg = cfg.nativeCli ?? defaultNativeCliConfig();
    this.savedOutputDevice = this.nativeCfg.fallbackOutput;
    this.runExec = deps.execFile ?? defaultExec;
    this.switchDelayMs = deps.switchDelayMs ?? DEFAULT_SWITCH_DELAY_MS;
    this.stickyFilePath = deps.stickyFilePath ?? defaultStickyFilePath();
    this.logger = deps.logger;
    this.clock = deps.clock ?? (() => performance.now());
    const validMs = (v: number | undefined, min: number) =>
      typeof v === "number" && Number.isFinite(v) && v >= min ? v : undefined;
    this.echoGuardTailMs =
      validMs(deps.echoGuardTailMs, 0) ?? validMs(this.nativeCfg.echoGuardTailMs, 0) ?? DEFAULT_ECHO_GUARD_TAIL_MS;
    this.speakEndDebounceMs =
      validMs(deps.speakEndDebounceMs, 1) ??
      validMs(this.nativeCfg.speakEndDebounceMs, 1) ??
      DEFAULT_NATIVE_SPEAK_END_DEBOUNCE_MS;
    this.micGate = this.buildMicGate(null);
  }

  private buildMicGate(sessionId: string | null): MicGate {
    const rawVerifier = sessionId === null ? undefined : this.deps.speakerVerifier;
    const verifier: SpeakerVerifier | undefined =
      typeof rawVerifier === "function" ? rawVerifier(sessionId!) : rawVerifier;
    return createMicGate({
      clock: this.clock,
      echoGuardTailMs: this.echoGuardTailMs,
      bargeInBypassMs: ECHO_GUARD_BARGE_IN_BYPASS_MS,
      speakEndDebounceMs: this.speakEndDebounceMs,
      verifier,
    });
  }

  async status(forceCheck = false): Promise<VoiceEngineStatus> {
    const info = await this.controller.checkStatus(forceCheck, this.audioTransport);
    return {
      engine: this.name,
      label: this.label,
      ready: info.ready,
      isCloud: true,
      audioOut: this.audioOut,
      hint: info.hint,
    };
  }

  private async waitForVoiceStopped(paneId: string): Promise<boolean> {
    const stepMs = Math.max(10, Math.min(250, this.switchDelayMs));
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, stepMs));
      if (this.closed) return false;
      try {
        const { stdout } = await this.runExec(
          this.nativeCfg.herdrBin,
          ["pane", "read", paneId, "--source", "visible", "--format", "text"],
          { timeout: 1500 }
        );
        if (!detectAgyLiveVoiceInScreen(stdout).active) return true;
      } catch {
        // Fail closed: keep polling rather than assuming a read timeout means voice stopped.
      }
    }
    return false;
  }

  private schedulePostF6Verification(paneId: string, spaceKey: string, label: string): void {
    if (this.postF6Timer) {
      clearTimeout(this.postF6Timer);
      this.postF6Timer = null;
    }
    const timer = setTimeout(() => {
      this.postF6Timer = null;
      if (this.closed || this.activePaneId !== paneId || !this.f6Sent) return;
      void this.runExec(
        this.nativeCfg.herdrBin,
        ["pane", "read", paneId, "--source", "visible", "--format", "text"],
        { timeout: 1500 }
      )
        .then(({ stdout }) => {
          if (this.closed || this.activePaneId !== paneId || !stdout.trim()) return;
          const state = detectAgyLiveVoiceInScreen(stdout);
          if (state.active && !state.muted) {
            this.logger?.log({
              kind: "voice_agy_verified",
              spaceKey,
              summary: `Confirmed agy Live Voice active on ${label} (${paneId})`,
              payload: { sessionId: this.ctx?.sessionId ?? "", paneId, muted: false },
            });
            return;
          }
          this.logger?.log({
            kind: "voice_agy_warning",
            spaceKey,
            summary: state.active
              ? `agy Live Voice on ${label} (${paneId}) appeared muted after F6`
              : `agy pane ${label} (${paneId}) did not show Live Voice footer after F6`,
            payload: { sessionId: this.ctx?.sessionId ?? "", paneId, active: state.active, muted: state.muted },
            level: "warn",
          });
        })
        .catch(() => {
          // ignore transient diagnostic read failure
        });
    }, POST_F6_VERIFY_DELAY_MS);
    timer.unref?.();
    this.postF6Timer = timer;
  }

  async open(ctx: VoiceEngineContext, emit: (ev: EngineEvent) => void): Promise<void> {
    this.ctx = ctx;
    this.emit = emit;
    this.closed = false;
    this.dtxPaused = false;
    this.teardownPromise = null;
    const prevEnabled = this.micGate.isEnabled();
    this.micGate = this.buildMicGate(ctx.sessionId);
    this.micGate.setEnabled(typeof ctx.echoGuardEnabled === "boolean" ? ctx.echoGuardEnabled : prevEnabled);
    this.lastOutboundAudioAt = 0;

    const validated = validateNativeCliTarget(
      this.getSnapshot().spaces,
      ctx.targetSpaceKey,
      ctx.targetPaneId,
      true
    );
    if (!validated.ok) throw new Error(validated.error);
    const target = validated.target;

    const staleCheck = await this.deps.staleAgyGuard?.checkPaneForVoice(target.paneId, target.label);
    if (staleCheck?.stale) {
      const msg = formatStaleAgyVoiceError(target.label);
      this.logger?.log({
        kind: "voice_stale_agy_blocked",
        spaceKey: target.spaceKey,
        summary: `Blocked Engine C open on stale agy pane ${target.label} (${target.paneId})`,
        payload: {
          sessionId: ctx.sessionId,
          paneId: target.paneId,
          pid: staleCheck.pid,
          reason: staleCheck.reason ?? "stale_agy_binary",
        },
        level: "warn",
      });
      throw new Error(msg);
    }

    const lockRes = await this.controller.acquire(ctx.sessionId, ctx.origin, () => this.closeAsync());
    if (!lockRes.ok) throw new Error(lockRes.error);
    // F-A2: If closeAsync() ran while waiting on acquire, release synchronously and abort without leaking `active`.
    if (this.closed) {
      this.controller.release(ctx.sessionId);
      throw new Error("Voice session closed");
    }
    this.lockAcquired = true;

    this.emit({ type: "state", state: "connecting", detail: `Bridging ${target.label} audio` });

    let resolveOpenBody!: () => void;
    this.openBodyPromise = new Promise<void>((resolve) => {
      resolveOpenBody = resolve;
    });
    const finishOpenBody = () => {
      if (this.openBodyPromise) {
        this.openBodyPromise = null;
        resolveOpenBody();
      }
    };

    try {
      const readiness = await this.controller.checkStatus(true, this.audioTransport);
      if (!readiness.ready) throw new Error(readiness.hint);
      if (this.closed) throw new Error("Voice session closed");

      // 0) Detect pre-existing active Mac agy Live Voice call BEFORE mutating CoreAudio
      const existingMacVoice = await findActiveAgyVoicePane({
        spaces: this.getSnapshot().spaces,
        preferredPaneId: target.paneId,
        herdrBin: this.nativeCfg.herdrBin,
        execFile: this.runExec,
      });
      if (existingMacVoice) {
        if (existingMacVoice.isPrivate) {
          this.logger?.log({
            kind: "voice_mac_collision",
            spaceKey: null,
            summary: "Refused Engine C open because Mac Live Voice is active in a private Space",
            payload: { sessionId: ctx.sessionId, targetPaneId: target.paneId, privateMacCall: true },
            level: "warn",
          });
          throw new Error(
            "Live Voice is already active on your Mac in a private Space. Hang up on the Mac first."
          );
        }
        if (ctx.takeover !== true) {
          this.logger?.log({
            kind: "voice_mac_collision",
            spaceKey: existingMacVoice.spaceKey,
            summary: `Refused Engine C open because Mac agy Live Voice is already active in ${existingMacVoice.label}`,
            payload: {
              sessionId: ctx.sessionId,
              targetPaneId: target.paneId,
              activePaneId: existingMacVoice.paneId,
              activeLabel: existingMacVoice.label,
            },
            level: "warn",
          });
          throw new Error(
            `Live Voice is already active on your Mac in ${existingMacVoice.label}. Hang up on the Mac first, or tap Take Over to move it to this device.`
          );
        }
        this.logger?.log({
          kind: "voice_takeover_mac",
          spaceKey: existingMacVoice.spaceKey,
          summary: `Transferring active Mac voice call from ${existingMacVoice.label} (${existingMacVoice.paneId})`,
          payload: { sessionId: ctx.sessionId, activePaneId: existingMacVoice.paneId, targetPaneId: target.paneId },
        });
        await this.runExec(this.nativeCfg.herdrBin, ["pane", "send-keys", existingMacVoice.paneId, "f7"], {
          timeout: 3000,
        });
        const stopped = await this.waitForVoiceStopped(existingMacVoice.paneId);
        if (!stopped) {
          throw new Error(
            `Could not stop the active Mac voice session in ${existingMacVoice.label} before transferring. Hang up on the Mac and retry.`
          );
        }
      }
      if (this.closed) throw new Error("Voice session closed");

      if (this.audioTransport === "tunnel") await this.openTunnel(ctx, target);
      else [this.activePaneId, this.activeSpaceKey] = [target.paneId, target.spaceKey];

      if (this.closed) throw new Error("Voice session closed");
      // 5) Activate native `agy` Live Voice on target pane via F6
      await this.runExec(this.nativeCfg.herdrBin, ["pane", "send-keys", target.paneId, "f6"], { timeout: 4000 });
      this.f6Sent = true;
      if (this.closed) throw new Error("Voice session closed");

      finishOpenBody();
      this.schedulePostF6Verification(target.paneId, target.spaceKey, target.label);
      this.emit({ type: "state", state: "listening", detail: `Native agy Voice live (${target.label})` });
    } catch (err) {
      finishOpenBody();
      const msg = err instanceof Error ? err.message : String(err);
      const isExpectedRefusal =
        msg === "Voice session closed" || msg.includes("already active on your Mac");
      if (!isExpectedRefusal) {
        this.logger?.log({
          kind: "voice_engine_open_failed",
          spaceKey: target.spaceKey,
          summary: `Engine C open failed for ${target.label}: ${msg}`,
          payload: {
            sessionId: ctx.sessionId,
            paneId: target.paneId,
            audioSwitched: this.audioSwitched,
            f6Sent: this.f6Sent,
          },
          level: "error",
        });
      }
      await this.closeAsync();
      throw err;
    }
  }

  /** Tunnel steps 1-4: BlackHole route, crash-safe restore file, audio bridge. */
  private async openTunnel(ctx: VoiceEngineContext, target: NativeCliTargetMatch): Promise<void> {
    // 1-3) Hold kernel flock across live-owner check + route capture + audio-restore.json write + BlackHole switch
    // (released immediately after switch completes, BEFORE bridge spawn / F6 / live call).
    await withAudioRouteFileLock(this.stateDir, async () => {
      if (this.closed) throw new Error("Voice session closed");
      // Astra R5 HIGH #2: Never clobber an audio-restore.json owned by a live foreign PID
      // or another live in-process voice session.
      if (
        isRestoreOwnedByOtherLive({
          restore: readAudioRestoreState(this.stateDir),
          sessionId: ctx.sessionId,
          isPidAlive: this.deps.isPidAlive,
          isLiveSession: this.controller.isLiveSession,
        })
      ) {
        throw new Error(
          "Native Live Voice audio route is already owned by another active Desk process or session."
        );
      }
      // 1) Capture FULL pre-session macOS audio state (output + input + lock-audio-input sticky)
      const [inRes, outRes] = await Promise.all([
        this.runExec(this.nativeCfg.switchAudioBin, ["-c", "-t", "input"], { timeout: 3000 }).catch(() => ({
          stdout: "",
          stderr: "",
        })),
        this.runExec(this.nativeCfg.switchAudioBin, ["-c", "-t", "output"], { timeout: 3000 }).catch(() => ({
          stdout: "",
          stderr: "",
        })),
      ]);
      const capturedSticky = readAudioInputSticky(this.stickyFilePath);
      this.savedOutputDevice = normalizeRestoreOutput(outRes.stdout.trim(), this.nativeCfg.fallbackOutput);
      this.savedInputDevice = normalizeRestoreInput(inRes.stdout.trim());
      this.savedSticky =
        capturedSticky && !isBlackHoleDevice(capturedSticky.device) ? capturedSticky : null;
      this.activePaneId = target.paneId;
      this.activeSpaceKey = target.spaceKey;

      // 2) Persist crash-safe restore file BEFORE mutating macOS audio routes
      this.restoreNonce = crypto.randomBytes(12).toString("hex");
      writeAudioRestoreState(this.stateDir, {
        active: true,
        pid: process.pid,
        sessionId: ctx.sessionId,
        nonce: this.restoreNonce,
        paneId: target.paneId,
        previousOutput: this.savedOutputDevice,
        previousInput: this.savedInputDevice,
        previousStickyMode: this.savedSticky?.mode ?? null,
        previousStickyDevice: this.savedSticky?.device ?? null,
        startedAt: Date.now(),
      });
      this.controller.registerLiveRestoreNonce?.(ctx.sessionId, this.restoreNonce);
      this.restoreWritten = true;

      if (this.closed) throw new Error("Voice session closed");
      // 3) Route macOS input -> BlackHole 2ch and output -> BlackHole 16ch
      this.audioSwitched = true;
      await this.runExec(this.nativeCfg.micScript, ["roam", this.nativeCfg.micDevice], { timeout: 4000 });
      if (this.closed) throw new Error("Voice session closed");
      await this.runExec(
        this.nativeCfg.switchAudioBin,
        ["-s", this.nativeCfg.speakerDevice, "-t", "output"],
        { timeout: 4000 }
      );
      invalidateMacAudioRouteCache();
    });
    this.logger?.log({
      kind: "voice_audio_switched",
      spaceKey: target.spaceKey,
      summary: `Switched Mac audio to ${this.nativeCfg.micDevice} / ${this.nativeCfg.speakerDevice}`,
      payload: {
        sessionId: ctx.sessionId,
        paneId: target.paneId,
        previousInput: this.savedInputDevice,
        previousOutput: this.savedOutputDevice,
        previousStickyMode: this.savedSticky?.mode ?? null,
        previousStickyDevice: this.savedSticky?.device ?? null,
      },
    });

    if (this.closed) throw new Error("Voice session closed");
    // 4) Launch Swift CoreAudio full-duplex helper and await ready handshake on stderr
    this.bridge = await startNativeAudioBridge({
      nativeCfg: this.nativeCfg,
      sampleRateIn: this.cfg.sampleRateIn,
      sampleRateOut: this.cfg.sampleRateOut,
      spawnBridge: this.deps.spawnBridge,
      speakEndDebounceMs: this.speakEndDebounceMs,
      isClosed: () => this.closed,
      onSpeakingChanged: (speaking) => {
        this.micGate.onSpeakingChanged(speaking);
        this.emit({ type: "state", state: speaking ? "speaking" : "listening" });
      },
      onAudio: (pcm16, sampleRate) => {
        this.lastOutboundAudioAt = Date.now();
        this.emit({ type: "audio", pcm16, sampleRate });
      },
      onDiagnostic: (diag) => {
        if (diag.event !== "gain_restored") return;
        const scalarLabel = diag.previousScalar !== null ? `scalar=${diag.previousScalar}` : "scalar=unknown";
        this.logger?.log({
          kind: "voice_audio_warning",
          spaceKey: this.activeSpaceKey ?? target.spaceKey,
          summary: `Restored ${diag.device} (${diag.scope}) unity gain during ${diag.phase} (${scalarLabel}, muted=${diag.previousMuted})`,
          payload: {
            sessionId: this.ctx?.sessionId ?? ctx.sessionId,
            paneId: this.activePaneId ?? target.paneId,
            event: diag.event,
            phase: diag.phase,
            device: diag.device,
            scope: diag.scope,
            previousScalar: diag.previousScalar,
            previousMuted: diag.previousMuted,
          },
          level: "warn",
        });
      },
      onRuntimeError: (code, message, detail) => {
        this.logger?.log({
          kind: code === "native_bridge_crashed" ? "voice_bridge_crashed" : "voice_bridge_error",
          spaceKey: this.activeSpaceKey,
          summary: message,
          payload: { sessionId: this.ctx?.sessionId ?? "", paneId: this.activePaneId, ...detail },
          level: "error",
        });
        void this.closeAsync();
        this.emit({ type: "error", code, message });
        this.emit({ type: "state", state: "idle_reset", detail: "Audio bridge stopped; desk audio restored." });
      },
    });
  }

  updateContext(patch: Partial<VoiceEngineContext>): void {
    if (this.ctx) this.ctx = { ...this.ctx, ...patch };
  }

  async switchTarget(next: {
    spaceKey: string;
    paneId: string;
    label: string;
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    let result: { ok: true } | { ok: false; error: string } = { ok: false, error: "Session closed" };
    const run = async () => {
      if (this.closed) {
        result = { ok: false, error: "Voice session is closed." };
        return;
      }
      const validated = validateNativeCliTarget(this.getSnapshot().spaces, next.spaceKey, next.paneId, true);
      if (!validated.ok) {
        result = validated;
        return;
      }
      const nextTarget = validated.target;
      if (nextTarget.paneId === this.activePaneId) {
        result = { ok: true };
        return;
      }
      const staleCheck = await this.deps.staleAgyGuard?.checkPaneForVoice(
        nextTarget.paneId,
        nextTarget.label
      );
      if (staleCheck?.stale) {
        const msg = formatStaleAgyVoiceError(nextTarget.label);
        this.logger?.log({
          kind: "voice_stale_agy_blocked",
          spaceKey: nextTarget.spaceKey,
          summary: `Blocked Engine C switch to stale agy pane ${nextTarget.label} (${nextTarget.paneId})`,
          payload: {
            sessionId: this.ctx?.sessionId ?? "",
            paneId: nextTarget.paneId,
            pid: staleCheck.pid,
            reason: staleCheck.reason ?? "stale_agy_binary",
          },
          level: "warn",
        });
        result = { ok: false, error: msg };
        return;
      }
      const prevPane = this.activePaneId;
      this.switching = true;
      this.dtxPaused = false;
      this.micGate.resetForSwitch();
      try {
        if (prevPane && this.f6Sent && PANE_ID_RE.test(prevPane)) {
          try {
            await this.runExec(this.nativeCfg.herdrBin, ["pane", "send-keys", prevPane, "f7"], { timeout: 3000 });
          } catch {
            // previous pane may have closed
          }
          this.f6Sent = false;
          if (this.switchDelayMs > 0) {
            await new Promise((r) => setTimeout(r, this.switchDelayMs));
          }
        }
        if (this.closed) {
          result = { ok: false, error: "Voice session closed during Space switch." };
          return;
        }
        this.activePaneId = nextTarget.paneId;
        this.activeSpaceKey = nextTarget.spaceKey;
        if (this.restoreWritten) writeAudioRestoreState(this.stateDir, {
          active: true,
          pid: process.pid,
          sessionId: this.ctx?.sessionId ?? null,
          nonce: this.restoreNonce,
          paneId: nextTarget.paneId,
          previousOutput: this.savedOutputDevice,
          previousInput: this.savedInputDevice,
          previousStickyMode: this.savedSticky?.mode ?? null,
          previousStickyDevice: this.savedSticky?.device ?? null,
          startedAt: Date.now(),
        });
        await this.runExec(this.nativeCfg.herdrBin, ["pane", "send-keys", nextTarget.paneId, "f6"], { timeout: 4000 });
        this.f6Sent = true;
        if (this.ctx) {
          this.ctx = {
            ...this.ctx,
            targetSpaceKey: nextTarget.spaceKey,
            targetPaneId: nextTarget.paneId,
            targetLabel: nextTarget.label,
          };
        }
        this.schedulePostF6Verification(nextTarget.paneId, nextTarget.spaceKey, nextTarget.label);
        this.emit({ type: "state", state: "listening", detail: `Native agy Voice live (${nextTarget.label})` });
        result = { ok: true };
      } catch (err) {
        result = {
          ok: false,
          error: sanitizeForDisplay(err instanceof Error ? err.message : "Failed to switch Space voice"),
        };
      } finally {
        this.switching = false;
      }
    };
    const chained = this.switchChain.then(run, run);
    this.switchChain = chained.then(
      () => undefined,
      () => undefined
    );
    await chained;
    return result;
  }

  setEchoGuard(enabled: boolean): void {
    this.micGate.setEnabled(Boolean(enabled));
  }

  notifyPlayoutDrained(): void {
    this.micGate.onPlayoutDrained();
  }

  onDtxStateChanged(
    paused: boolean,
    reason: VoiceDtxReason = "silence",
    sampleRate?: number
  ): { readonly synthesizedTailFrames: number; readonly synthesizedTailMs: number } {
    this.micGate.onDtxStateChanged(paused, reason);
    if (!paused) {
      this.dtxPaused = false;
      return { synthesizedTailFrames: 0, synthesizedTailMs: 0 };
    }
    if (this.dtxPaused) {
      return { synthesizedTailFrames: 0, synthesizedTailMs: 0 };
    }
    this.dtxPaused = true;
    if (this.closed || this.switching || !this.bridge) {
      return { synthesizedTailFrames: 0, synthesizedTailMs: 0 };
    }
    const rawRate = typeof sampleRate === "number" && Number.isFinite(sampleRate)
      ? Math.round(sampleRate)
      : this.cfg.sampleRateIn;
    const safeRate = Math.max(MIN_SAMPLE_RATE, Math.min(MAX_SAMPLE_RATE, rawRate));
    const tailMs = reason === "echo_guard" ? 200 : 300;
    const sampleCount = Math.round((safeRate * tailMs) / 1000);
    const zeroTail = new Uint8Array(sampleCount * 2);
    this.bridge.writePcm16(zeroTail, safeRate);
    return { synthesizedTailFrames: Math.round(tailMs / 20), synthesizedTailMs: tailMs };
  }

  getStats(): VoiceEngineStats {
    return {
      ...this.micGate.stats(),
      echoGuardEnabled: this.micGate.isEnabled(),
      lastOutboundAudioAt: this.lastOutboundAudioAt,
    };
  }

  sendAudio(pcm16: Uint8Array, sampleRate = 16000): void {
    if (this.closed || this.switching || !this.bridge || pcm16.byteLength < 2) return;
    if (this.dtxPaused) {
      this.dtxPaused = false;
      this.micGate.onDtxStateChanged(false);
    }
    const { out } = this.micGate.process(pcm16, sampleRate);
    this.bridge.writePcm16(out, sampleRate);
  }

  sendText(text: string): void {
    const clean = text.trim();
    if (this.closed || !clean) return;
    this.emit({ type: "transcript", role: "user", text: clean, final: true });
    this.emit({ type: "tool_call", callId: `native-${Date.now()}`, name: "send_chat", args: { text: clean } });
  }

  speakText(): void {}
  sendToolResult(): void {}

  bargeIn(): void {
    this.dtxPaused = false;
    this.micGate.onDtxStateChanged(false);
    this.micGate.bargeIn();
    this.emit({ type: "barge_in_ack" });
    this.emit({ type: "state", state: "listening" });
  }

  endTurn(): void {}

  close(): void {
    void this.closeAsync();
  }

  closeAsync(): Promise<void> {
    this.closed = true;
    this.dtxPaused = false;
    if (this.postF6Timer) {
      clearTimeout(this.postF6Timer);
      this.postF6Timer = null;
    }
    if (this.teardownPromise) return this.teardownPromise;

    this.teardownPromise = (async () => {
      // Wait for any in-flight open() or switchTarget() step to observe this.closed BEFORE tearing down,
      // preventing late mic roam / SwitchAudioSource / bridge spawn from stranding Mac audio on BlackHole.
      if (this.openBodyPromise) {
        await this.openBodyPromise.catch(() => {});
      }
      await this.switchChain.catch(() => {});

      const sessionId = this.ctx?.sessionId ?? "";
      const spaceKey = this.activeSpaceKey;
      const paneToHangUp = this.f6Sent ? this.activePaneId : null;
      this.f6Sent = false;
      const needAudioRestore = this.audioSwitched;
      this.audioSwitched = false;
      const shouldClearRestore = needAudioRestore || this.restoreWritten;
      this.restoreWritten = false;
      const restoreNonce = this.restoreNonce;
      this.restoreNonce = null;
      const bridgeHandle = this.bridge;
      this.bridge = null;

      // 1) Hang up agy Live Voice on the active pane cleanly with F7
      if (paneToHangUp && PANE_ID_RE.test(paneToHangUp)) {
        try {
          await this.runExec(this.nativeCfg.herdrBin, ["pane", "send-keys", paneToHangUp, "f7"], { timeout: 3000 });
        } catch {
          // best-effort hangup
        }
      }

      // 2) Stop the Swift CoreAudio bridge cleanly
      if (bridgeHandle) {
        await bridgeHandle.stopAsync();
      }
      this.micGate.resetForSwitch();

      // 3) Hold kernel flock across audio restore + ownership-checked audio-restore.json cleanup,
      // and ALWAYS release controller ownership in finally so controller.active can never leak.
      try {
        if (needAudioRestore || shouldClearRestore) {
          await withAudioRouteFileLock(this.stateDir, async () => {
            const ownedByAnotherLive = isRestoreOwnedByOtherLive({
              restore: readAudioRestoreState(this.stateDir),
              sessionId,
              restoreNonce,
              isPidAlive: this.deps.isPidAlive,
              isLiveSession: this.controller.isLiveSession,
            });

            if (!ownedByAnotherLive) {
              if (needAudioRestore) {
                const outcome = await restoreMacAudioRoute({
                  nativeCfg: this.nativeCfg,
                  savedOutput: this.savedOutputDevice,
                  savedInput: this.savedInputDevice,
                  savedSticky: this.savedSticky,
                  respectUserRescue: true,
                  deps: this.deps,
                });
                this.logger?.log({
                  kind: "voice_audio_restored",
                  spaceKey,
                  summary: `Restored Mac audio (${outcome.action}): in=${outcome.restoredInput ?? "unknown"}, out=${outcome.restoredOutput ?? "unknown"}`,
                  payload: {
                    sessionId,
                    paneId: paneToHangUp,
                    action: outcome.action,
                    restoredInput: outcome.restoredInput,
                    restoredOutput: outcome.restoredOutput,
                    warnings: outcome.warnings,
                  },
                  level: outcome.warnings.length > 0 ? "warn" : "info",
                });
              }
              if (shouldClearRestore) {
                clearAudioRestoreState(this.stateDir, {
                  sessionId: sessionId || null,
                  nonce: restoreNonce,
                });
              }
            }
          });
        }
      } finally {
        if (sessionId) {
          this.controller.clearLiveRestoreNonce?.(sessionId, restoreNonce ?? undefined);
        }
        if (this.lockAcquired && sessionId) {
          this.lockAcquired = false;
          this.controller.release(sessionId);
        }
      }
    })();

    return this.teardownPromise;
  }
}
