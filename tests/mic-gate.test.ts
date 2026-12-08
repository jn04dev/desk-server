import { describe, expect, it } from "vitest";
import { createMicGate, type SpeakerCheckVerdict, type SpeakerVerifier } from "@desk-v2/server";

function makePcm16(sampleCount: number, amplitude: number): Uint8Array {
  const buf = new Uint8Array(sampleCount * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < sampleCount; i++) {
    view.setInt16(i * 2, i % 2 === 0 ? amplitude : -amplitude, true);
  }
  return buf;
}

function isAllZeros(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

describe("MicGate (pure inbound mic seam)", () => {
  it("1. passes bytes unchanged with verdict 'pass' when not speaking", () => {
    let now = 1_000;
    const gate = createMicGate({
      clock: () => now,
      echoGuardTailMs: 650,
      bargeInBypassMs: 1_500,
      speakEndDebounceMs: 650,
    });

    const frame = makePcm16(320, 1200);
    const res = gate.process(frame, 16000);
    expect(res.verdict).toBe("pass");
    expect(res.out).toBe(frame);
    expect(gate.stats()).toEqual({
      echoGuardedFrames: 0,
      rejectedFrames: 0,
      tailClippedSpeechMs: 0,
      speakingEpisodes: 0,
      shortSpeakingEpisodes: 0,
      micGapsOver120Ms: 0,
    });
  });

  it("2. zeroes frames while speaking and during tail (strict <), passing at exact endedAt + tail", () => {
    let now = 5_000;
    const gate = createMicGate({
      clock: () => now,
      echoGuardTailMs: 650,
      bargeInBypassMs: 1_500,
      speakEndDebounceMs: 650,
    });

    gate.onSpeakingChanged(true);
    const f1 = makePcm16(320, 2000);
    const r1 = gate.process(f1, 16000);
    expect(r1.verdict).toBe("echo_guard");
    expect(r1.out.byteLength).toBe(f1.byteLength);
    expect(isAllZeros(r1.out)).toBe(true);

    now = 7_000;
    gate.onSpeakingChanged(false);

    // At endedAt + 649 (< 650): still echo_guard
    now = 7_649;
    const f2 = makePcm16(320, 2000);
    const r2 = gate.process(f2, 16000);
    expect(r2.verdict).toBe("echo_guard");
    expect(r2.out.byteLength).toBe(f2.byteLength);
    expect(isAllZeros(r2.out)).toBe(true);

    // At exact endedAt + 650: passes unchanged
    now = 7_650;
    const f3 = makePcm16(320, 2000);
    const r3 = gate.process(f3, 16000);
    expect(r3.verdict).toBe("pass");
    expect(Buffer.from(r3.out)).toEqual(Buffer.from(f3));
  });

  it("3. bargeIn() bypasses for 1,500ms, re-engages on speech after expiry, and resetForSwitch() clears bypass", () => {
    let now = 10_000;
    let resetCalls = 0;
    const gate = createMicGate({
      clock: () => now,
      echoGuardTailMs: 650,
      bargeInBypassMs: 1_500,
      speakEndDebounceMs: 650,
      verifier: {
        check: () => "undecided",
        reset: () => {
          resetCalls++;
        },
      },
    });

    gate.onSpeakingChanged(true);
    gate.bargeIn();

    // Immediately and at +1499ms: passes
    const f1 = makePcm16(320, 1500);
    expect(gate.process(f1, 16000).verdict).toBe("pass");
    now = 11_499;
    expect(gate.process(f1, 16000).verdict).toBe("pass");

    // At +1500ms while speaking: re-engages
    now = 11_500;
    expect(gate.process(f1, 16000).verdict).toBe("echo_guard");

    // Another bargeIn cleared by resetForSwitch()
    now = 12_000;
    gate.bargeIn();
    expect(gate.process(f1, 16000).verdict).toBe("pass");
    gate.resetForSwitch();
    expect(resetCalls).toBe(1);

    // New speech right away is NOT bypassed
    gate.onSpeakingChanged(true);
    now = 12_100;
    expect(gate.process(f1, 16000).verdict).toBe("echo_guard");
  });

  it("4. setEnabled(false) disables echo guard and freezes echo counters while still enforcing speaker verification", () => {
    let now = 1_000;
    const plainGate = createMicGate({
      clock: () => now,
      echoGuardTailMs: 650,
      bargeInBypassMs: 1_500,
      speakEndDebounceMs: 650,
    });

    plainGate.setEnabled(false);
    plainGate.onSpeakingChanged(true);
    const f1 = makePcm16(320, 3000);
    const r1 = plainGate.process(f1, 16000);
    expect(r1.verdict).toBe("pass");
    expect(r1.out).toBe(f1);

    now = 2_000; // 1000ms gap + speech end
    plainGate.onSpeakingChanged(false);
    now = 2_100;
    expect(plainGate.process(f1, 16000).verdict).toBe("pass");
    expect(plainGate.stats()).toEqual({
      echoGuardedFrames: 0,
      rejectedFrames: 0,
      tailClippedSpeechMs: 0,
      speakingEpisodes: 0,
      shortSpeakingEpisodes: 0,
      micGapsOver120Ms: 0,
    });

    // With a SpeakerVerifier configured, disabling echo guard (e.g. headset/AirPods) MUST NOT bypass speaker verification!
    const guardedGate = createMicGate({
      clock: () => now,
      echoGuardTailMs: 650,
      bargeInBypassMs: 1_500,
      speakEndDebounceMs: 650,
      verifier: {
        check: () => "other",
        reset: () => {},
      },
    });
    guardedGate.setEnabled(false);
    guardedGate.onSpeakingChanged(true);
    const rRej = guardedGate.process(f1, 16000);
    expect(rRej.verdict).toBe("rejected");
    expect(isAllZeros(rRej.out)).toBe(true);
    expect(guardedGate.stats().echoGuardedFrames).toBe(0);
    expect(guardedGate.stats().rejectedFrames).toBe(1);
  });

  it("5. tracks tailClippedSpeechMs (RMS >= 450 only), speaking episodes, short episodes (<700ms audible), and micGapsOver120Ms", () => {
    let now = 1_000;
    const gate = createMicGate({
      clock: () => now,
      echoGuardTailMs: 650,
      bargeInBypassMs: 1_500,
      speakEndDebounceMs: 650,
    });

    // Episode 1: short notification blip (900ms total - 650ms debounce = 250ms audible < 700ms)
    gate.onSpeakingChanged(true);
    now = 1_900;
    gate.onSpeakingChanged(false);

    // Inside tail: 20ms silence frame (RMS = 0) + 20ms low-noise frame (RMS = 400 < 450) -> adds 0ms
    now = 1_920;
    gate.process(makePcm16(320, 0), 16000);
    now = 1_940;
    gate.process(makePcm16(320, 400), 16000);
    expect(gate.stats().tailClippedSpeechMs).toBe(0);

    // Inside tail: 20ms loud speech frame (RMS = 450) + 20ms louder frame (RMS = 2000) -> adds 40ms
    now = 1_960;
    gate.process(makePcm16(320, 450), 16000);
    now = 1_980;
    gate.process(makePcm16(320, 2000), 16000);
    expect(gate.stats().tailClippedSpeechMs).toBe(40);

    // Episode 2: normal speaking turn (2000ms total - 650ms debounce = 1350ms audible >= 700ms)
    now = 3_000; // note: >120ms gap before next frame
    gate.onSpeakingChanged(true);
    now = 5_000;
    gate.onSpeakingChanged(false);

    // After tail: send frames with normal 20ms cadence, then one 300ms gap
    now = 6_000; // gap #1 from 1980 -> 6000
    gate.process(makePcm16(320, 1000), 16000);
    now = 6_020;
    gate.process(makePcm16(320, 1000), 16000);
    now = 6_320; // 300ms gap -> gap #2
    gate.process(makePcm16(320, 1000), 16000);

    const stats = gate.stats();
    expect(stats.speakingEpisodes).toBe(2);
    expect(stats.shortSpeakingEpisodes).toBe(1);
    expect(stats.tailClippedSpeechMs).toBe(40);
    expect(stats.echoGuardedFrames).toBe(4);
    expect(stats.micGapsOver120Ms).toBe(2);
  });

  it("6. integrates SpeakerVerifier ('other' -> rejected, 'undecided'/'owner' -> pass) and allowOwnerInterrupt + onPlayoutDrained", () => {
    let now = 1_000;
    let verdict: SpeakerCheckVerdict = "other";
    const verifier: SpeakerVerifier = {
      check: () => verdict,
      reset: () => {},
    };

    const gate = createMicGate({
      clock: () => now,
      echoGuardTailMs: 650,
      bargeInBypassMs: 1_500,
      speakEndDebounceMs: 650,
      verifier,
      allowOwnerInterrupt: true,
    });

    const f = makePcm16(320, 1800);
    // Not speaking, verifier says 'other' -> rejected
    const rOther = gate.process(f, 16000);
    expect(rOther.verdict).toBe("rejected");
    expect(isAllZeros(rOther.out)).toBe(true);
    expect(gate.stats().rejectedFrames).toBe(1);

    // Not speaking, verifier says 'undecided' -> pass
    verdict = "undecided";
    now += 20;
    expect(gate.process(f, 16000).verdict).toBe("pass");

    // While speaking, verifier says 'other' -> echo_guard
    gate.onSpeakingChanged(true);
    verdict = "other";
    now += 20;
    expect(gate.process(f, 16000).verdict).toBe("echo_guard");

    // While speaking, allowOwnerInterrupt=true and verifier says 'owner' -> passes!
    verdict = "owner";
    now += 20;
    expect(gate.process(f, 16000).verdict).toBe("pass");

    // Playout drained while NOT speaking releases tail immediately
    verdict = "undecided";
    now += 20;
    gate.onSpeakingChanged(false);
    now += 50; // inside 650ms tail
    expect(gate.process(f, 16000).verdict).toBe("echo_guard");
    gate.onPlayoutDrained(now);
    now += 20;
    expect(gate.process(f, 16000).verdict).toBe("pass");
  });
});
