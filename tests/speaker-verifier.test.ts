import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMicGate,
  createSherpaSpeakerEmbeddingProvider,
  createSpeakerGateController,
  createVoiceprintStore,
  trimSilencePcm16,
  verifyModelFileSha256,
  verifyModelFileSha256Async,
  type SpeakerEmbeddingProvider,
  type VoiceDiagnosticEntry,
} from "@desk-v2/server";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

/** Generate speech-like 16 kHz PCM16 sine wave (within human speech ZCR + RMS >= 450). */
function makeVoicedPcm16(durationSec: number, freqHz = 220, amplitude = 5000, rate = 16000): Uint8Array {
  const samples = Math.round(durationSec * rate);
  const buf = new Uint8Array(samples * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < samples; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * freqHz * i) / rate) * amplitude);
    view.setInt16(i * 2, s, true);
  }
  return buf;
}

function makeSilentPcm16(durationSec: number, rate = 16000): Uint8Array {
  return new Uint8Array(Math.round(durationSec * rate) * 2);
}

function isAllZeros(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

/** Deterministic fake embedding provider: high-frequency voice -> owner vector, low-frequency -> bystander vector. */
function makeFakeProvider(opts: {
  ready?: boolean;
  nextEmbedding?: () => Float32Array;
} = {}): SpeakerEmbeddingProvider & { calls: number; setNext: (v: Float32Array) => void } {
  let ready = opts.ready ?? true;
  let fixed = new Float32Array([1, 0, 0, 0]);
  const provider = {
    calls: 0,
    setNext(v: Float32Array) {
      fixed = v;
    },
    isReady: () => ready,
    getDiagnostic: () => (ready ? null : "fake model unavailable"),
    ensureReady: async () => ready,
    computeEmbedding: async (samples: Float32Array) => {
      provider.calls++;
      if (opts.nextEmbedding) return opts.nextEmbedding();
      // Estimate zero-crossing rate to distinguish speaker if fixed wasn't overridden
      void samples;
      return new Float32Array(fixed);
    },
    close: async () => {
      ready = false;
    },
  };
  return provider;
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 10));
}

describe("VoiceprintStore, Model SHA-256 Verification, and SpeakerVerifier", () => {
  it("persists multi-condition centroids in mode 0600, caps clips at 10, blocks fast/strict when empty, and resets mode on clear", () => {
    const dir = makeTempDir("desk-vp-store-");
    const store = createVoiceprintStore({ stateDir: dir });

    expect(store.getSettings()).toEqual({ mode: "off", allowOwnerInterrupt: false, threshold: 0.55 });
    expect(store.hasEnrolledConditions()).toBe(false);

    // Refuses fast/strict with 0 clips enrolled
    expect(store.updateSettings({ mode: "fast" }).ok).toBe(false);
    expect(store.updateSettings({ mode: "strict" }).ok).toBe(false);
    // Allows shadow even with 0 clips
    expect(store.updateSettings({ mode: "shadow" }).ok).toBe(true);
    // Rejects out-of-range threshold
    expect(store.updateSettings({ threshold: 0.19 }).ok).toBe(false);
    expect(store.updateSettings({ threshold: 0.91 }).ok).toBe(false);

    // Add 12 clips to iphone -> capped at 10
    for (let i = 0; i < 12; i++) {
      const added = store.addClip("iphone", [1, 0.05 * i, 0, 0], `2026-12-08T00:00:${String(i).padStart(2, "0")}Z`);
      expect(added.ok).toBe(true);
    }
    const summaries = store.getConditionSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ condition: "iphone", clipCount: 10 });

    // Verify 0600 file permissions and zero audio files
    const st = fs.statSync(path.join(dir, "voiceprint.json"));
    expect(st.mode & 0o777).toBe(0o600);
    const files = fs.readdirSync(dir);
    expect(files).toEqual(["voiceprint.json"]);

    // Add a distinct mac_close condition and verify max cosine matching
    expect(store.addClip("mac_close", [0, 0, 1, 0]).ok).toBe(true);
    expect(store.updateSettings({ mode: "strict", allowOwnerInterrupt: true, threshold: 0.6 }).ok).toBe(true);

    const scoreMac = store.scoreEmbedding([0, 0, 0.99, 0.05]);
    expect(scoreMac?.matchedCondition).toBe("mac_close");
    expect(scoreMac!.score).toBeGreaterThan(0.99);

    // Reload from disk preserves settings and centroids
    const reloaded = createVoiceprintStore({ stateDir: dir });
    expect(reloaded.getSettings()).toEqual({ mode: "strict", allowOwnerInterrupt: true, threshold: 0.6 });
    expect(reloaded.getConditionSummaries()).toHaveLength(2);

    // Astra R2 HIGH #2: external store clearing all voiceprints is observed by existing store instance on next mutation
    reloaded.clearAll();
    expect(store.updateSettings({ threshold: 0.58 }).ok).toBe(true);
    expect(store.getConditionSummaries()).toEqual([]);
    expect(store.getSettings().mode).toBe("off");

    // Re-add two conditions and verify per-condition clear auto-resets mode on last delete
    expect(reloaded.addClip("iphone", [1, 0, 0, 0]).ok).toBe(true);
    expect(reloaded.addClip("mac_close", [0, 0, 1, 0]).ok).toBe(true);
    expect(reloaded.updateSettings({ mode: "strict" }).ok).toBe(true);

    // Deleting one condition keeps strict; deleting last condition auto-resets mode to "off"
    reloaded.clearCondition("iphone");
    expect(reloaded.getSettings().mode).toBe("strict");
    reloaded.clearCondition("mac_close");
    expect(reloaded.getSettings().mode).toBe("off");
    expect(reloaded.getConditionSummaries()).toHaveLength(0);
  });

  it("verifies model SHA-256 strictly before loading and trims silence accurately", () => {
    const dir = makeTempDir("desk-model-sha-");
    const modelPath = path.join(dir, "model.onnx");
    const content = Buffer.from("fake-onnx-model-bytes-for-sha-test");
    fs.writeFileSync(modelPath, content);
    const goodHash = crypto.createHash("sha256").update(content).digest("hex");

    expect(verifyModelFileSha256(modelPath, new Set([goodHash]))).toEqual({ ok: true, sha256: goodHash });

    const bad = verifyModelFileSha256(modelPath, new Set(["0".repeat(64)]));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toContain("SHA-256 mismatch");

    const missing = verifyModelFileSha256(path.join(dir, "missing.onnx"), new Set([goodHash]));
    expect(missing.ok).toBe(false);

    // Silence trimmer: 1s silence + 2.5s voiced + 1s silence
    const combined = Buffer.concat([
      Buffer.from(makeSilentPcm16(1.0)),
      Buffer.from(makeVoicedPcm16(2.5, 250, 5000)),
      Buffer.from(makeSilentPcm16(1.0)),
    ]);
    const trimmed = trimSilencePcm16(new Uint8Array(combined), 16000);
    expect(trimmed.voicedSeconds).toBeGreaterThanOrEqual(2.3);
    expect(trimmed.voicedSeconds).toBeLessThanOrEqual(2.6);
  });

  it("runs Shadow mode without blocking audio while logging scores and updating lastScore", async () => {
    const dir = makeTempDir("desk-sv-shadow-");
    const provider = makeFakeProvider();
    const logs: VoiceDiagnosticEntry[] = [];
    const ctrl = createSpeakerGateController({
      stateDir: dir,
      embeddingProvider: provider,
      logger: { log: (e) => logs.push(e) },
    });

    // Enroll owner vector [1, 0, 0, 0]
    provider.setNext(new Float32Array([1, 0, 0, 0]));
    const enrolled = await ctrl.enrollClip({
      condition: "mac_close",
      sampleRate: 16000,
      pcm16: makeVoicedPcm16(2.5),
    });
    expect(enrolled.ok).toBe(true);
    expect(ctrl.updateSettings({ mode: "shadow", threshold: 0.55 }).ok).toBe(true);

    // Switch incoming speaker to bystander [0, 1, 0, 0]
    provider.setNext(new Float32Array([0, 1, 0, 0]));
    const verifier = ctrl.createSessionVerifier({ sessionId: "s-shadow" });
    const frame = makeVoicedPcm16(0.1); // 100ms per frame
    let now = 1_000;
    for (let i = 0; i < 16; i++) {
      now += 100;
      // Shadow ALWAYS returns "undecided" and never alters audio
      const v = verifier.check(frame, 16000, now);
      expect(v).toBe("undecided");
      expect(verifier.transform!(frame, 16000, now, v)).toBe(frame);
    }
    await flushMicrotasks();

    const status = ctrl.getStatus();
    expect(status.lastScore?.verdict).toBe("other");
    expect(status.lastScore?.score).toBe(0);
    expect(logs.some((l) => l.kind === "voice_speaker_gate_shadow")).toBe(true);
  });

  it("enforces Fast mode cold pass -> bystander revoke -> owner verify -> 2 consecutive non-owner revokes & silence TTL", async () => {
    const dir = makeTempDir("desk-sv-fast-");
    const provider = makeFakeProvider();
    const ctrl = createSpeakerGateController({ stateDir: dir, embeddingProvider: provider });

    provider.setNext(new Float32Array([1, 0, 0, 0]));
    await ctrl.enrollClip({ condition: "iphone", sampleRate: 16000, pcm16: makeVoicedPcm16(2.5) });
    expect(ctrl.updateSettings({ mode: "fast", threshold: 0.55 }).ok).toBe(true);

    const verifier = ctrl.createSessionVerifier({ sessionId: "s-fast", silenceTtlMs: 15_000 });
    const frame = makeVoicedPcm16(0.1);
    let now = 1_000;

    // 1) Bystander speaks from cold: passes until 0.9s window scored, then revoked to "other"
    provider.setNext(new Float32Array([0, 1, 0, 0]));
    for (let i = 0; i < 9; i++) {
      now += 100;
      expect(verifier.check(frame, 16000, now)).toBe("undecided");
    }
    await flushMicrotasks();
    now += 100;
    expect(verifier.check(frame, 16000, now)).toBe("other");

    // 2) After 2s silence, resets from rejected -> cold
    now += 2_000;
    expect(verifier.check(makeSilentPcm16(0.1), 16000, now)).toBe("undecided");

    // 3) Owner speaks -> transitions to trusted ("owner")
    provider.setNext(new Float32Array([1, 0, 0, 0]));
    for (let i = 0; i < 10; i++) {
      now += 100;
      verifier.check(frame, 16000, now);
    }
    await flushMicrotasks();
    now += 100;
    expect(verifier.check(frame, 16000, now)).toBe("owner");

    // 4) Two consecutive non-owner sliding 1.5s windows revoke trust back to rejected
    provider.setNext(new Float32Array([0, 1, 0, 0]));
    for (let i = 0; i < 6; i++) {
      now += 100;
      verifier.check(frame, 16000, now);
    }
    await flushMicrotasks();
    // After 1st non-owner window: still trusted (requires 2 consecutive!)
    expect(verifier.check(frame, 16000, now + 20)).toBe("owner");

    for (let i = 0; i < 6; i++) {
      now += 100;
      verifier.check(frame, 16000, now);
    }
    await flushMicrotasks();
    // After 2nd consecutive non-owner window: revoked!
    now += 100;
    expect(verifier.check(frame, 16000, now)).toBe("other");

    // 5) Silence TTL expires Trusted -> Cold
    now += 2_000;
    verifier.check(makeSilentPcm16(0.1), 16000, now); // rejected -> cold
    provider.setNext(new Float32Array([1, 0, 0, 0]));
    for (let i = 0; i < 10; i++) {
      now += 100;
      verifier.check(frame, 16000, now);
    }
    await flushMicrotasks();
    expect(verifier.check(frame, 16000, now + 50)).toBe("owner");
    // Advance past 15s silence TTL
    now += 16_000;
    expect(verifier.check(makeSilentPcm16(0.1), 16000, now)).toBe("undecided");
  });

  it("enforces Strict mode bounded real-time delay buffer (zero leak on cold, paced release <=80ms on owner, drop on bystander) and owner interrupt", async () => {
    const dir = makeTempDir("desk-sv-strict-");
    const provider = makeFakeProvider();
    const ctrl = createSpeakerGateController({ stateDir: dir, embeddingProvider: provider });

    provider.setNext(new Float32Array([1, 0, 0, 0]));
    await ctrl.enrollClip({ condition: "mac_close", sampleRate: 16000, pcm16: makeVoicedPcm16(2.5) });
    expect(ctrl.updateSettings({ mode: "strict", allowOwnerInterrupt: true, threshold: 0.55 }).ok).toBe(true);

    let now = 10_000;
    const verifier = ctrl.createSessionVerifier({ sessionId: "s-strict" });
    const gate = createMicGate({
      clock: () => now,
      echoGuardTailMs: 650,
      bargeInBypassMs: 1_500,
      speakEndDebounceMs: 650,
      verifier,
    });

    const frame50ms = makeVoicedPcm16(0.05); // 50ms = 1600 bytes (< 160ms bridge cap)

    // 1) Cold start: Strict buffers audio and emits silence so unverified speech never leaks!
    for (let i = 0; i < 18; i++) {
      now += 50;
      const res = gate.process(frame50ms, 16000);
      expect(res.verdict).toBe("pass");
      expect(res.out.byteLength).toBe(frame50ms.byteLength);
      expect(isAllZeros(res.out)).toBe(true);
    }
    await flushMicrotasks();

    // 2) Verified owner -> Trusted! Buffered audio paces out at <= 1 frame per call (never bursting > 160ms)
    now += 50;
    const released = gate.process(makeSilentPcm16(0.05), 16000);
    expect(released.verdict).toBe("pass");
    expect(released.out.byteLength).toBe(frame50ms.byteLength);
    expect(isAllZeros(released.out)).toBe(false);

    // 3) Owner hands-free interrupt while ATHENA is speaking:
    // Opus R2 HIGH: Prior trust MUST NOT leak frame 1 of ATHENA's speech; fresh echo-window verification is required!
    gate.onSpeakingChanged(true);
    now += 50;
    const firstDuringSpeech = gate.process(frame50ms, 16000);
    expect(firstDuringSpeech.verdict).toBe("echo_guard");
    expect(isAllZeros(firstDuringSpeech.out)).toBe(true);

    // Owner speaks >= 0.9s during ATHENA's turn and scores >= threshold -> hands-free interrupt passes!
    for (let i = 0; i < 18; i++) {
      now += 50;
      gate.process(frame50ms, 16000);
    }
    await flushMicrotasks();
    now += 50;
    const interruptRes = gate.process(frame50ms, 16000);
    expect(interruptRes.verdict).toBe("pass");

    // 4) Reset and verify bystander cold start drops & zeroes buffer on rejection
    gate.onSpeakingChanged(false);
    gate.resetForSwitch();
    provider.setNext(new Float32Array([0, 1, 0, 0]));
    for (let i = 0; i < 18; i++) {
      now += 50;
      const res = gate.process(frame50ms, 16000);
      expect(isAllZeros(res.out)).toBe(true);
    }
    await flushMicrotasks();
    now += 50;
    const rejected = gate.process(frame50ms, 16000);
    expect(rejected.verdict).toBe("rejected");
    expect(isAllZeros(rejected.out)).toBe(true);
    expect(gate.stats().rejectedFrames).toBe(1);
  });

  it("applies failure cooldown backoff and deduplicates warning logs when model fails SHA-256 verification (Opus R1 HIGH #2)", async () => {
    const dir = makeTempDir("desk-sv-backoff-");
    const badModel = path.join(dir, "tampered.onnx");
    fs.writeFileSync(badModel, "tampered-bytes");

    const asyncCheck = await verifyModelFileSha256Async(badModel, new Set(["f".repeat(64)]));
    expect(asyncCheck.ok).toBe(false);

    let fakeNow = 10_000;
    const logs: VoiceDiagnosticEntry[] = [];
    const provider = createSherpaSpeakerEmbeddingProvider({
      stateDir: dir,
      nativeCfg: { speakerModelPath: badModel, speakerModelSha256: null },
      logger: { log: (e) => logs.push(e) },
      failureCooldownMs: 60_000,
      nowMs: () => fakeNow,
    });

    for (let i = 0; i < 20; i++) {
      fakeNow += 20; // 20ms audio frames
      expect(await provider.ensureReady()).toBe(false);
    }
    // Only ONE diagnostic warning written despite 20 rapid calls!
    expect(logs).toHaveLength(1);
    expect(logs[0]!.summary).toContain("SHA-256 mismatch");
    await provider.close();
  });

  it("isolates assistant echo during allowOwnerInterrupt so non-owner echo never revokes a trusted owner (Opus R1 MEDIUM #3)", async () => {
    const dir = makeTempDir("desk-sv-echo-iso-");
    const provider = makeFakeProvider();
    const ctrl = createSpeakerGateController({ stateDir: dir, embeddingProvider: provider });

    provider.setNext(new Float32Array([1, 0, 0, 0]));
    await ctrl.enrollClip({ condition: "mac_close", sampleRate: 16000, pcm16: makeVoicedPcm16(2.5) });
    expect(ctrl.updateSettings({ mode: "fast", allowOwnerInterrupt: true, threshold: 0.55 }).ok).toBe(true);

    let now = 5_000;
    const verifier = ctrl.createSessionVerifier({ sessionId: "s-iso" });
    const frame = makeVoicedPcm16(0.1);

    // Owner becomes trusted during normal listening
    for (let i = 0; i < 10; i++) {
      now += 100;
      verifier.check(frame, 16000, now);
    }
    await flushMicrotasks();
    expect(verifier.check(frame, 16000, now + 50)).toBe("owner");

    // Assistant speaks: non-owner echo MUST be blocked from frame 1 (never leaking on prior trust),
    // and scoring non-owner across 3 consecutive windows during duringEcho=true never revokes owner trust!
    provider.setNext(new Float32Array([0, 1, 0, 0]));
    now += 100;
    expect(verifier.check(frame, 16000, now, { duringEcho: true })).toBe("undecided");
    for (let w = 0; w < 3; w++) {
      for (let i = 0; i < 10; i++) {
        now += 100;
        const ev = verifier.check(frame, 16000, now, { duringEcho: true });
        expect(ev).not.toBe("owner");
      }
      await flushMicrotasks();
    }
    // During echo, echoBlocked stops echo from interrupting
    expect(verifier.check(frame, 16000, now + 20, { duringEcho: true })).toBe("other");

    // Once assistant stops speaking (duringEcho=false), owner trust is STILL intact!
    now += 100;
    expect(verifier.check(makeSilentPcm16(0.1), 16000, now, { duringEcho: false })).toBe("owner");
  });

  it("drains Strict mode >80ms frames cleanly without zero-padding mid-frame (Opus R1 MEDIUM #1)", async () => {
    const dir = makeTempDir("desk-sv-strict-wide-");
    const provider = makeFakeProvider();
    const ctrl = createSpeakerGateController({ stateDir: dir, embeddingProvider: provider });

    provider.setNext(new Float32Array([1, 0, 0, 0]));
    await ctrl.enrollClip({ condition: "iphone", sampleRate: 16000, pcm16: makeVoicedPcm16(2.5) });
    expect(ctrl.updateSettings({ mode: "strict", threshold: 0.55 }).ok).toBe(true);

    const verifier = ctrl.createSessionVerifier({ sessionId: "s-wide" });
    const frame120ms = makeVoicedPcm16(0.12, 220, 4000, 16000); // 120ms = 3840 bytes (> 80ms)
    let now = 1_000;
    for (let i = 0; i < 8; i++) {
      now += 120;
      const v = verifier.check(frame120ms, 16000, now);
      verifier.transform!(frame120ms, 16000, now, v);
    }
    await flushMicrotasks();

    now += 120;
    const v = verifier.check(makeSilentPcm16(0.12), 16000, now);
    expect(v).toBe("owner");
    const drained = verifier.transform!(makeSilentPcm16(0.12), 16000, now, v);
    expect(drained.byteLength).toBe(frame120ms.byteLength);
    // Tail half of the 120ms frame must contain real audio, NOT zeros!
    expect(isAllZeros(drained.subarray(2600))).toBe(false);
  });

  it("holds Strict mode silent while model is still warming up (Astra R3 HIGH #1) and isolates consecutive speaking episodes + late echo scores (Astra R3 HIGH #2)", async () => {
    const dir = makeTempDir("desk-sv-strict-init-");
    let modelReady = false;
    let resolveDeferred: ((v: Float32Array) => void) | null = null;
    const provider: SpeakerEmbeddingProvider = {
      isReady: () => modelReady,
      isModelAvailable: () => true,
      getDiagnostic: () => null,
      ensureReady: async () => modelReady,
      computeEmbedding: async () => {
        if (resolveDeferred) {
          return new Promise<Float32Array>((r) => {
            resolveDeferred = r;
          });
        }
        return new Float32Array([1, 0, 0, 0]);
      },
      close: async () => {},
    };

    const store = createVoiceprintStore({ stateDir: dir });
    expect(store.addClip("mac_close", [1, 0, 0, 0]).ok).toBe(true);
    expect(store.updateSettings({ mode: "strict", allowOwnerInterrupt: true, threshold: 0.55 }).ok).toBe(true);

    const ctrl = createSpeakerGateController({ stateDir: dir, store, embeddingProvider: provider });
    let now = 2_000;
    const verifier = ctrl.createSessionVerifier({ sessionId: "s-strict-init" });
    const gate = createMicGate({
      clock: () => now,
      echoGuardTailMs: 650,
      bargeInBypassMs: 1_500,
      speakEndDebounceMs: 650,
      verifier,
    });

    const frame = makeVoicedPcm16(0.1);
    // 1) Provider not yet ready -> Strict mode MUST emit silence, NEVER raw PCM
    const startupRes = gate.process(frame, 16000);
    expect(isAllZeros(startupRes.out)).toBe(true);

    // 2) Provider becomes ready -> episode 1 verifies owner interrupt
    modelReady = true;
    gate.onSpeakingChanged(true);
    for (let i = 0; i < 10; i++) {
      now += 100;
      gate.process(frame, 16000);
    }
    await flushMicrotasks();
    now += 100;
    expect(gate.process(frame, 16000).verdict).toBe("pass");

    // 3) Episode 1 ends and episode 2 starts with ZERO intervening non-echo mic frames -> MUST NOT inherit echoVerifiedOwner!
    gate.onSpeakingChanged(false);
    now += 50;
    gate.onSpeakingChanged(true);
    now += 50;
    const ep2First = gate.process(frame, 16000);
    expect(ep2First.verdict).toBe("echo_guard");
    expect(isAllZeros(ep2First.out)).toBe(true);

    // 4) Late owner score from an ended echo episode must NOT promote cold state to trusted
    gate.resetForSwitch();
    let triggerLate: ((v: Float32Array) => void) | null = null;
    const lateProvider: SpeakerEmbeddingProvider = {
      isReady: () => true,
      getDiagnostic: () => null,
      ensureReady: async () => true,
      computeEmbedding: () =>
        new Promise<Float32Array>((r) => {
          triggerLate = r;
        }),
      close: async () => {},
    };
    const ctrl2 = createSpeakerGateController({ stateDir: dir, store, embeddingProvider: lateProvider });
    const verifier2 = ctrl2.createSessionVerifier({ sessionId: "s-late" });
    for (let i = 0; i < 10; i++) {
      now += 100;
      verifier2.check(frame, 16000, now, { duringEcho: true, episodeSeq: 1 });
    }
    // End echo episode BEFORE scoring resolves
    now += 100;
    expect(verifier2.check(makeSilentPcm16(0.1), 16000, now, { duringEcho: false })).toBe("undecided");
    // Now resolve the stale echo score as owner
    triggerLate!(new Float32Array([1, 0, 0, 0]));
    await flushMicrotasks();
    // Must STILL be cold ("undecided"), NOT promoted to "owner"!
    now += 100;
    expect(verifier2.check(makeSilentPcm16(0.1), 16000, now, { duringEcho: false })).toBe("undecided");
  });
});
