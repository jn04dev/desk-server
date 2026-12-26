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
import { MacAudioRouteHold } from "./macAudioRouteHold.js";
import { startNativeAudioBridge, type NativeAudioBridgeHandle } from "./nativeAudioBridge.js";
import {
  defaultExec,
  detectAgyLiveVoiceInScreen,
  findActiveAgyVoicePane,
  PANE_ID_RE,
  validateNativeCliTarget,
  type NativeCliExecDeps,
  type NativeCliTargetMatch,
} from "./nativeCliAudio.js";
import { createNativeCliController, type NativeCliController } from "./nativeCliController.js";
import type { VoiceDiagnosticsLogger } from "./voiceDiagnostics.js";
import { formatStaleAgyVoiceError, voiceRejection } from "./voiceErrors.js";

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
  /** The pane to hang up. Set before F6 goes out: a send that fails or times out may still have arrived. */
  private f6Pane: string | null = null;
  private readonly route: MacAudioRouteHold;
  private lockAcquired = false;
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
    stateDir: string,
    private readonly getSnapshot: () => DeskSnapshot,
    private readonly controller: NativeCliController,
    private readonly deps: NativeCliExecDeps = {},
    /** "direct": agy keeps the Mac's own mic/speakers. */
    readonly audioTransport: VoiceAudioTransport = "tunnel"
  ) {
    this.nativeCfg = cfg.nativeCli ?? defaultNativeCliConfig();
    this.runExec = deps.execFile ?? defaultExec;
    this.switchDelayMs = deps.switchDelayMs ?? DEFAULT_SWITCH_DELAY_MS;
    this.logger = deps.logger;
    this.route = new MacAudioRouteHold({
      stateDir,
      nativeCfg: this.nativeCfg,
      controller,
      runExec: this.runExec,
      deps,
      logger: this.logger,
    });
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

  private async sendF6(paneId: string): Promise<void> {
    this.f6Pane = paneId;
    await this.runExec(this.nativeCfg.herdrBin, ["pane", "send-keys", paneId, "f6"], { timeout: 4000 });
    if (!this.closed) this.f6Sent = true;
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

    const lockRes = await this.controller.acquire(ctx.sessionId, ctx.origin, () => this.closeAsync(), ctx.portKind);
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
      // The session request has just checked this; ask again only if that failed or is old.
      let readiness = await this.controller.checkStatus(false, this.audioTransport);
      if (!readiness.ready) readiness = await this.controller.checkStatus(true, this.audioTransport);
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
          throw new Error(voiceRejection.privateMacVoiceActive().error);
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
          throw new Error(voiceRejection.macVoiceActive(existingMacVoice.label).error);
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
            `Couldn't move the call from ${existingMacVoice.label} on your Mac. Hang up there, then start Live Voice again.`
          );
        }
      }
      if (this.closed) throw new Error("Voice session closed");

      this.activePaneId = target.paneId;
      this.activeSpaceKey = target.spaceKey;
      if (this.audioTransport === "tunnel") await this.openTunnel(ctx, target);

      if (this.closed) throw new Error("Voice session closed");
      // 5) Activate native `agy` Live Voice on target pane via F6
      await this.sendF6(target.paneId);
      if (this.closed) throw new Error("Voice session closed");

      finishOpenBody();
      this.schedulePostF6Verification(target.paneId, target.spaceKey, target.label);
      this.emit({ type: "state", state: "listening", detail: `Native agy Voice live (${target.label})` });
    } catch (err) {
      finishOpenBody();
      const msg = err instanceof Error ? err.message : String(err);
      const isExpectedRefusal =
        msg === "Voice session closed" || msg.includes("already running on your Mac");
      if (!isExpectedRefusal) {
        this.logger?.log({
          kind: "voice_engine_open_failed",
          spaceKey: target.spaceKey,
          summary: `Engine C open failed for ${target.label}: ${msg}`,
          payload: {
            sessionId: ctx.sessionId,
            paneId: target.paneId,
            audioSwitched: this.route.switched,
            f6Sent: this.f6Sent,
            ...(err instanceof Error && typeof err.cause === "string" ? { detail: err.cause } : {}),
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
    let bridgeReady: Promise<void> | undefined;
    const routed = this.route.acquire(
      { sessionId: ctx.sessionId, spaceKey: target.spaceKey, paneId: target.paneId },
      () => this.closed,
      () => {
        // 4) The bridge opens its devices by name, so it need not wait for the output switch.
        bridgeReady = this.startBridge();
        bridgeReady.catch(() => {});
      }
    );
    // Teardown must find the bridge even if the switch failed.
    await routed.finally(() => bridgeReady?.catch(() => {}));
    await bridgeReady;
  }

  /** Launches the Swift CoreAudio full-duplex helper and awaits its ready handshake on stderr. */
  private async startBridge(): Promise<void> {
    const handle = await startNativeAudioBridge({
      nativeCfg: this.nativeCfg,
      sampleRateIn: this.cfg.sampleRateIn,
      sampleRateOut: this.cfg.sampleRateOut,
      spawnBridge: this.deps.spawnBridge,
      speakEndDebounceMs: this.speakEndDebounceMs,
      isClosed: () => this.closed,
      // Until the bridge runs, the output is switched and `agy` has got F6, the bridge can hear whatever
      // else the Mac plays. None of that belongs in the call.
      isLive: () => this.f6Sent,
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
          spaceKey: this.activeSpaceKey,
          summary: `Restored ${diag.device} (${diag.scope}) unity gain during ${diag.phase} (${scalarLabel}, muted=${diag.previousMuted})`,
          payload: {
            sessionId: this.ctx?.sessionId ?? "",
            paneId: this.activePaneId,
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
      onRuntimeError: (code, message, detail) => this.endWithoutBridge(code, message, detail),
    });
    if (this.closed) {
      await handle.stopAsync();
      return;
    }
    this.bridge = handle;
  }

  /** A call cannot go on without its bridge: hang up, put the sound back and tell the client. */
  private endWithoutBridge(
    code: "native_bridge_error" | "native_bridge_crashed",
    message: string,
    detail: Record<string, unknown>
  ): void {
    this.logger?.log({
      kind: code === "native_bridge_crashed" ? "voice_bridge_crashed" : "voice_bridge_error",
      spaceKey: this.activeSpaceKey,
      summary: message,
      payload: { sessionId: this.ctx?.sessionId ?? "", paneId: this.activePaneId, ...detail },
      level: "error",
    });
    void this.closeAsync();
    this.emit({ type: "error", code, message });
    this.emit({ type: "state", state: "idle_reset", detail: "Live Voice ended. Your Mac's sound is back to normal." });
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
        result = voiceRejection.staleAgy(nextTarget.label, nextTarget.local);
        return;
      }
      const prevPane = this.activePaneId;
      const prevBridge = this.bridge;
      this.bridge = null;
      this.switching = true;
      this.dtxPaused = false;
      this.micGate.resetForSwitch();
      const closedDuringSwitch = () => {
        if (this.closed) result = { ok: false, error: "Voice session closed during Space switch." };
        return this.closed;
      };
      const hangUp = this.f6Sent && prevPane && PANE_ID_RE.test(prevPane);
      try {
        // The old bridge still holds speech meant for the old pane: in its pipe, its resampler and its
        // playback buffer. It is gone before the next `agy` listens, and the new one starts empty.
        await Promise.all([
          hangUp &&
            this.runExec(this.nativeCfg.herdrBin, ["pane", "send-keys", prevPane, "f7"], { timeout: 3000 }).catch(() => {
              // previous pane may have closed
            }),
          prevBridge?.stopAsync(),
        ]);
        this.f6Sent = false;
        this.f6Pane = null;
        if (closedDuringSwitch()) return;
        this.activePaneId = nextTarget.paneId;
        this.activeSpaceKey = nextTarget.spaceKey;
        this.route.retarget(nextTarget.paneId);
        await Promise.all([
          hangUp && this.switchDelayMs > 0 && new Promise((r) => setTimeout(r, this.switchDelayMs)),
          prevBridge && this.startBridge(),
        ]);
        if (closedDuringSwitch()) return;
        await this.sendF6(nextTarget.paneId);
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
        const error = sanitizeForDisplay(err instanceof Error ? err.message : "Failed to switch Space voice");
        result = { ok: false, error };
        // The old call is gone, so there is nothing to fall back to. The teardown waits for this switch to
        // end, then stops the new bridge if it had already started.
        if ((hangUp || prevBridge) && !this.closed) {
          const cause = err instanceof Error && typeof err.cause === "string" ? { detail: err.cause } : {};
          this.endWithoutBridge("native_bridge_error", error, { during: "space_switch", ...cause });
        }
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
    this.bridge?.dropCurrentReply();
    this.micGate.onSpeakingChanged(false); // no longer heard, so no reason to shut the mic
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
      const paneToHangUp = this.f6Pane;
      this.f6Sent = false;
      this.f6Pane = null;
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

      // 3) Put the Mac's sound back, and ALWAYS release controller ownership so controller.active can never leak.
      try {
        await this.route.release({ spaceKey, paneId: paneToHangUp });
      } finally {
        if (this.lockAcquired && sessionId) {
          this.lockAcquired = false;
          this.controller.release(sessionId);
        }
      }
    })();

    return this.teardownPromise;
  }
}
