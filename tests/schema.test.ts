import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  AUDIO_MAGIC,
  DeskSnapshot,
  EMPTY_FLEET_TELEMETRY,
  packAudioFrame,
  unpackAudioFrame,
  VoiceCommand,
  VoiceServerEvent,
} from "@desk-v2/schema";

describe("@desk-v2/schema", () => {
  it("packs and unpacks PCM16 binary audio frames with 4-byte header", () => {
    const pcm = new Uint8Array([0x01, 0x02, 0xfe, 0xff, 0x10, 0x20]);
    const packed = packAudioFrame(pcm, 16000, 3);
    expect(packed.byteLength).toBe(10);
    expect(packed[0]).toBe(AUDIO_MAGIC);

    const unpacked = unpackAudioFrame(packed);
    expect(unpacked.sampleRate).toBe(16000);
    expect(unpacked.flags).toBe(3);
    expect(Array.from(unpacked.pcm16)).toEqual(Array.from(pcm));
  });

  it("rejects out-of-range sample rates and odd-length PCM buffers", () => {
    expect(() => packAudioFrame(new Uint8Array(4), 4000)).toThrow(RangeError);
    expect(() => packAudioFrame(new Uint8Array(4), 96000)).toThrow(RangeError);
    expect(() => packAudioFrame(new Uint8Array(3), 16000)).toThrow(RangeError);
    expect(() => unpackAudioFrame(new Uint8Array([0x02, 0x3e, 0x80, 0x00]))).toThrow(RangeError);
  });

  it("validates DeskSnapshot (with FleetTelemetry), VoiceCommand, and VoiceServerEvent schemas", () => {
    const snap = Schema.decodeUnknownSync(DeskSnapshot)({
      schemaVersion: "desk-v2-1",
      generatedAt: Date.now(),
      port: 8775,
      herdrOnline: true,
      herdrError: null,
      spaces: [],
      decisions: [],
      permissions: [],
      rolloverCandidates: [],
      voice: {
        engine: "unconfigured",
        label: "Voice standby",
        ready: false,
        isCloud: false,
        audioOut: "browser_tts",
        hint: "Voice ready when Gemini key is set",
      },
      telemetry: EMPTY_FLEET_TELEMETRY,
    });
    expect(snap.port).toBe(8775);
    expect(snap.telemetry.machines).toEqual([]);

    const cmd = Schema.decodeUnknownSync(VoiceCommand)({
      type: "confirm_send",
      confirmId: "abc123",
      approved: true,
    });
    expect(cmd.type).toBe("confirm_send");

    const ev = Schema.decodeUnknownSync(VoiceServerEvent)({
      type: "speak_fallback",
      text: "Hello from Desk v2",
    });
    expect(ev.type).toBe("speak_fallback");
  });
});
