import { createMicGate, frameDurationMs, type MicGate } from "./micGate.js";

/** Names one stretch of model audio. The client echoes the newest stamp it saw in `playout_drained`. */
export interface TurnStamp {
  readonly turnId: number;
  /** Moves on when the turn's audio is complete, and whenever the turn is cut off. */
  readonly turnGen: number;
}

export interface TurnPlayoutTiming {
  /** Grace after the last sent audio should have ended, for network delay and the client's cushion. */
  readonly drainGraceMs: number;
  /** How long a turn may stay silent mid-generation (a slow tool, a stall) before the mic opens. */
  readonly openStallMs: number;
  /** Longest hold after the newest audio, whatever the arithmetic says. */
  readonly maxHoldMs: number;
  readonly echoGuardTailMs: number;
  readonly bargeInBypassMs: number;
}

export const DEFAULT_TURN_PLAYOUT_TIMING: TurnPlayoutTiming = {
  drainGraceMs: 600,
  openStallMs: 1_500,
  maxHoldMs: 120_000,
  echoGuardTailMs: 450,
  bargeInBypassMs: 1_500,
};

export interface TurnPlayoutEvents {
  readonly onSpeaking: (stamp: TurnStamp) => void;
  readonly onListening: () => void;
}

/** Shared by every engine in the process, so an ack from an earlier engine can never name a later turn. */
let lastTurnId = 0;

/**
 * Tracks what the client is still playing, for an engine that generates speech faster than real time.
 *
 * Gemini Live sends 15 s of speech in about 5 s and then reports the turn complete. The call stays in
 * `speaking`, with the mic guarded, until the client reports the turn's audio played, or until that
 * audio must have ended. The transitions are those proved in TLA+ (JND-168, `GeminiTurnFixed`):
 *
 * - An ack counts only if it carries the current stamp. The stamp moves on when the turn's audio is
 *   complete, and that marker follows the audio on the same socket, so an ack for an earlier turn, or
 *   for a gap in the middle of this one, never opens the mic.
 * - `speaking` always has a live timer that ends it. Each event that changes the deadline replaces the
 *   timer, and a replaced timer does nothing.
 * - After an interrupt, the rest of the interrupted turn is dropped up to its end marker, not for a
 *   fixed time: generation can go on for seconds after the user pressed Interrupt.
 */
export class TurnPlayout {
  readonly gate: MicGate;
  private readonly timing: TurnPlayoutTiming;
  private turnId = 0;
  private turnGen = 0;
  private speaking = false;
  /** The model is still generating the current turn. */
  private generating = false;
  private discarding = false;
  private closed = false;
  private playoutEndsAtMs = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerGen = 0;
  private timerDueAtMs = 0;

  constructor(
    private readonly events: TurnPlayoutEvents,
    private readonly clock: () => number,
    timing: Partial<TurnPlayoutTiming> = {}
  ) {
    this.timing = { ...DEFAULT_TURN_PLAYOUT_TIMING, ...timing };
    this.gate = createMicGate({
      clock,
      echoGuardTailMs: this.timing.echoGuardTailMs,
      bargeInBypassMs: this.timing.bargeInBypassMs,
      speakEndDebounceMs: 0,
    });
  }

  /**
   * One chunk from the model. `deliver` returns false when the chunk was not sent (backpressure), and
   * then it does not count as playing.
   */
  audio(pcm16: Uint8Array, sampleRate: number, deliver: (aligned: Uint8Array) => boolean): void {
    // PCM16 frames of odd length cannot be sent or played at all.
    const aligned = pcm16.byteLength % 2 === 0 ? pcm16 : pcm16.subarray(0, pcm16.byteLength - 1);
    if (this.closed || this.discarding || aligned.byteLength === 0) return;
    this.cancelTimer();
    if (!this.generating) {
      this.generating = true;
      this.turnId = ++lastTurnId;
      this.turnGen++;
    }
    this.speaking = true;
    this.gate.onSpeakingChanged(true);
    this.events.onSpeaking(this.stamp());
    const delivered = deliver(aligned);
    if (this.closed) return; // sending can end the session
    if (delivered) {
      this.playoutEndsAtMs = Math.max(this.playoutEndsAtMs, this.clock()) + frameDurationMs(aligned.byteLength, sampleRate);
    }
    this.armTimer(this.timing.openStallMs);
  }

  /** `generationComplete` or `turnComplete`: no more audio belongs to this turn. */
  complete(): void {
    if (this.closed) return;
    const wasGenerating = this.generating;
    this.generating = false;
    this.discarding = false;
    if (!this.speaking) {
      this.events.onListening(); // text-only turn, or its audio already ended
      return;
    }
    if (!wasGenerating) return; // an earlier turn is still playing, and keeps its own deadline
    this.turnGen++;
    this.armTimer(this.timing.drainGraceMs);
    this.events.onSpeaking(this.stamp());
  }

  /** A tool call or its result: the model is about to continue, so an older deadline must not act. */
  continueTurn(): void {
    if (this.closed || !this.timer) return;
    this.armTimerAt(this.timerDueAtMs);
  }

  /** The model itself cut the turn off. */
  interrupted(): void {
    if (this.closed) return;
    this.silence();
    this.discarding = false;
    this.gate.onPlayoutDrained();
  }

  /** The user pressed Interrupt or spoke over the reply. */
  bargeIn(): void {
    if (this.closed) return;
    this.discarding ||= this.generating;
    this.silence();
    this.gate.onDtxStateChanged(false);
    this.gate.bargeIn();
  }

  /** The client played everything it had. Clients up to 1.5.6 send no stamp. */
  drained(stamp?: Partial<TurnStamp>): void {
    if (this.closed) return;
    const tagged = stamp?.turnId !== undefined;
    if (tagged && (stamp.turnId !== this.turnId || stamp.turnGen !== this.turnGen)) return;
    if (!this.speaking) {
      this.gate.onPlayoutDrained();
      return;
    }
    if (this.generating) return;
    // Without a stamp the ack may be for an earlier turn: believe it only once this one must have ended.
    if (!tagged && this.clock() < this.playoutEndsAtMs) return;
    this.finish();
    this.gate.onPlayoutDrained();
  }

  close(): void {
    this.closed = true;
    this.speaking = false;
    this.cancelTimer();
  }

  private stamp(): TurnStamp {
    return { turnId: this.turnId, turnGen: this.turnGen };
  }

  private silence(): void {
    this.cancelTimer();
    this.speaking = false;
    this.generating = false;
    this.turnGen++;
    this.playoutEndsAtMs = 0;
    this.gate.onSpeakingChanged(false);
  }

  private finish(): void {
    this.cancelTimer();
    this.speaking = false;
    this.playoutEndsAtMs = 0;
    this.gate.onSpeakingChanged(false);
    this.events.onListening();
  }

  private armTimer(graceMs: number): void {
    const now = this.clock();
    this.armTimerAt(Math.min(Math.max(this.playoutEndsAtMs, now) + graceMs, now + this.timing.maxHoldMs));
  }

  private armTimerAt(dueAtMs: number): void {
    this.cancelTimer();
    const gen = this.timerGen;
    this.timerDueAtMs = dueAtMs;
    this.timer = setTimeout(() => {
      if (gen !== this.timerGen) return;
      this.finish();
    }, Math.max(0, dueAtMs - this.clock()));
  }

  private cancelTimer(): void {
    this.timerGen++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
