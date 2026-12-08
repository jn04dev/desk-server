import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import {
  createSpeakerGateController,
  isVoiceprintCondition,
  loadConfig,
  resamplePcm16Mono,
  resolveCandidateModelPaths,
  TRUSTED_SPEAKER_MODEL_SHA256S,
  verifyModelFileSha256,
  VOICEPRINT_CONDITIONS,
} from "../packages/server/src/index.js";

function parseWavPcm16(buf: Buffer): { sampleRate: number; pcm16: Uint8Array } {
  if (buf.byteLength < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Input file is not a valid RIFF/WAVE file");
  }
  let offset = 12;
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataSlice: Buffer | null = null;

  while (offset + 8 <= buf.byteLength) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(buf.byteLength, bodyStart + size);
    if (id === "fmt " && bodyEnd - bodyStart >= 16) {
      audioFormat = buf.readUInt16LE(bodyStart);
      numChannels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
    } else if (id === "data") {
      dataSlice = buf.subarray(bodyStart, bodyEnd);
      break;
    }
    offset = bodyStart + size + (size % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || !dataSlice || sampleRate < 8000) {
    throw new Error(
      `Unsupported WAV format (need PCM16 LE; got format=${audioFormat}, bits=${bitsPerSample}, rate=${sampleRate})`
    );
  }
  if (numChannels === 1) {
    const copy = new Uint8Array(dataSlice.byteLength);
    copy.set(dataSlice);
    return { sampleRate, pcm16: copy };
  }
  if (numChannels >= 2) {
    // Downmix multi-channel PCM16 to mono
    const frameBytes = numChannels * 2;
    const frames = Math.floor(dataSlice.byteLength / frameBytes);
    const out = new Uint8Array(frames * 2);
    const outView = new DataView(out.buffer);
    for (let f = 0; f < frames; f++) {
      let sum = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        sum += dataSlice.readInt16LE(f * frameBytes + ch * 2);
      }
      outView.setInt16(f * 2, Math.max(-32768, Math.min(32767, Math.round(sum / numChannels))), true);
    }
    return { sampleRate, pcm16: out };
  }
  throw new Error(`Invalid WAV channel count: ${numChannels}`);
}

function usage(): void {
  console.log(`desk-voice-enroll — Local CAM++ speaker gate status, enrollment, and calibration CLI

Usage:
  desk-voice-enroll status
  desk-voice-enroll enroll <condition> <wav-file>
  desk-voice-enroll score <wav-file>
  desk-voice-enroll clear [condition]

Conditions: ${VOICEPRINT_CONDITIONS.join(", ")}
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "status";
  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    usage();
    return;
  }

  const cfg = await Effect.runPromise(loadConfig());
  const controller = createSpeakerGateController({
    stateDir: cfg.stateDir,
    nativeCfg: cfg.voice.nativeCli,
  });

  try {
    if (cmd === "status") {
      const allowed = new Set<string>(TRUSTED_SPEAKER_MODEL_SHA256S);
      if (cfg.voice.nativeCli?.speakerModelSha256) {
        allowed.add(cfg.voice.nativeCli.speakerModelSha256.toLowerCase());
      }
      const candidates = resolveCandidateModelPaths(cfg.stateDir, cfg.voice.nativeCli);
      const checks = candidates.map((p) => ({ path: p, ...verifyModelFileSha256(p, allowed) }));
      const ready = await controller.ensureModelReady();
      const status = controller.getStatus();
      console.log(JSON.stringify({ ok: true, modelReady: ready, status, modelChecks: checks }, null, 2));
      return;
    }

    if (cmd === "enroll") {
      const condition = args[1];
      const wavPath = args[2];
      if (!condition || !wavPath || !isVoiceprintCondition(condition)) {
        console.error(`Usage: desk-voice-enroll enroll <${VOICEPRINT_CONDITIONS.join("|")}> <wav-file>`);
        process.exitCode = 2;
        return;
      }
      const raw = fs.readFileSync(path.resolve(wavPath));
      const { sampleRate, pcm16 } = parseWavPcm16(raw);
      const at16k = sampleRate === 16000 ? pcm16 : resamplePcm16Mono(pcm16, sampleRate, 16000);
      // Extract embedding locally in RAM and commit under the shared cross-process voiceprint lock
      // (never transmits raw audio over loopback; live Desk Server syncs voiceprint.json automatically).
      const res = await controller.enrollClip({ condition, sampleRate: 16000, pcm16: at16k });
      if (at16k !== pcm16) pcm16.fill(0);
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (cmd === "score") {
      const wavPath = args[1];
      if (!wavPath) {
        console.error("Usage: desk-voice-enroll score <wav-file>");
        process.exitCode = 2;
        return;
      }
      const raw = fs.readFileSync(path.resolve(wavPath));
      const { sampleRate, pcm16 } = parseWavPcm16(raw);
      try {
        const res = await controller.scoreClip(pcm16, sampleRate);
        console.log(JSON.stringify(res, null, 2));
        if (!res.ok) process.exitCode = 1;
      } finally {
        pcm16.fill(0);
      }
      return;
    }

    if (cmd === "clear") {
      const cond = args[1];
      if (!cond) {
        console.log(JSON.stringify({ ok: true, state: controller.deleteAll() }, null, 2));
        return;
      }
      if (!isVoiceprintCondition(cond)) {
        console.error(`Invalid condition "${cond}". Expected one of: ${VOICEPRINT_CONDITIONS.join(", ")}`);
        process.exitCode = 2;
        return;
      }
      console.log(JSON.stringify({ ok: true, state: controller.deleteCondition(cond) }, null, 2));
      return;
    }

    console.error(`Unknown subcommand: ${cmd}`);
    usage();
    process.exitCode = 2;
  } finally {
    await controller.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
