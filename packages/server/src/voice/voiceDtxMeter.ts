import { MAX_SAMPLE_RATE, MIN_SAMPLE_RATE, type VoiceDtxReason } from "@desk-v2/schema";
import type { VoiceEngine } from "./engines.js";

/** Follows one session's DTX pauses (the client stops sending a silent mic) and counts what they saved. */
export class VoiceDtxMeter {
  private reason: VoiceDtxReason | null = null;
  private pausedSince: number | null = null;
  private pausedTotalMs = 0;
  private pauseCount = 0;
  private elidedFrames = 0;
  private tailFramesSynthesized = 0;

  constructor(
    private readonly negotiated: boolean,
    private readonly defaultSampleRate: number,
    private readonly clock: () => number,
    private readonly engine: () => VoiceEngine | null
  ) {}

  get paused(): boolean {
    return this.pausedSince !== null;
  }

  pausedMs(): number {
    return this.pausedTotalMs + this.ongoingMs();
  }

  pause(rawReason: unknown, rawSampleRate: unknown): void {
    const reason: VoiceDtxReason = rawReason === "echo_guard" ? "echo_guard" : "silence";
    if (this.reason === reason) return;
    const starting = !this.paused;
    this.reason = reason;
    if (starting) {
      this.pausedSince = this.clock();
      this.pauseCount++;
    }
    const res = this.engine()?.onDtxStateChanged?.(true, reason, this.sampleRate(rawSampleRate));
    if (starting && res && typeof res.synthesizedTailFrames === "number") {
      this.tailFramesSynthesized += res.synthesizedTailFrames;
    }
  }

  resume(): void {
    if (!this.paused) return;
    const durationMs = this.ongoingMs();
    this.pausedTotalMs += durationMs;
    this.elidedFrames += Math.round(durationMs / 20);
    this.reason = null;
    this.pausedSince = null;
    this.engine()?.onDtxStateChanged?.(false);
  }

  diagnostics() {
    return {
      dtxNegotiated: this.negotiated,
      dtxPaused: this.paused,
      dtxPauseCount: this.pauseCount,
      dtxElidedFrames: this.elidedFrames + Math.round(this.ongoingMs() / 20),
      dtxPausedMs: Math.round(this.pausedMs()),
      dtxTailFramesSynthesized: this.tailFramesSynthesized,
    };
  }

  private ongoingMs(): number {
    return this.pausedSince === null ? 0 : Math.max(0, this.clock() - this.pausedSince);
  }

  private sampleRate(raw: unknown): number {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return this.defaultSampleRate;
    return Math.max(MIN_SAMPLE_RATE, Math.min(MAX_SAMPLE_RATE, Math.round(raw)));
  }
}
