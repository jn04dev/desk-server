import type { Hono } from "hono";
import type { PortKind } from "../security/guard.js";
import type { EventStoreApi } from "../store/sqlite.js";
import {
  ENROLL_SAMPLE_RATE,
  MAX_ENROLL_PCM_BYTES,
  type SpeakerGateController,
} from "../voice/speakerVerifier.js";
import { isVoiceprintCondition } from "../voice/voiceprintStore.js";

const MAX_ENROLL_BODY_BYTES = 1_500_000; // ~1.28 MB base64 + JSON envelope for 960 KB PCM16
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const STRICT_SAMPLE_RATE_RE = /^\d{1,7}$/;

function isBinaryEnrollContentType(rawHeader: string | undefined): boolean {
  if (!rawHeader) return false;
  const mediaType = rawHeader.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/octet-stream" || mediaType === "audio/l16";
}

function isJsonEnrollContentType(rawHeader: string | undefined): boolean {
  if (!rawHeader) return true;
  const mediaType = rawHeader.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "" || mediaType === "application/json" || mediaType.endsWith("+json");
}

function parseBinarySampleRate(raw: string | undefined): { ok: true; sampleRate: number } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, sampleRate: ENROLL_SAMPLE_RATE };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, sampleRate: ENROLL_SAMPLE_RATE };
  }
  if (!STRICT_SAMPLE_RATE_RE.test(trimmed)) {
    return { ok: false, error: `sampleRate must be ${ENROLL_SAMPLE_RATE}` };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    return { ok: false, error: `sampleRate must be ${ENROLL_SAMPLE_RATE}` };
  }
  return { ok: true, sampleRate: parsed };
}

async function readBoundedBytes(
  req: Request,
  maxBytes: number,
  tooLargeError = "Enrollment payload too large"
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: 400 | 413; error: string }> {
  const stream = req.body;
  if (!stream) return { ok: true, bytes: new Uint8Array(0) };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, error: tooLargeError };
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const ch of chunks) {
      out.set(ch, offset);
      offset += ch.byteLength;
    }
    return { ok: true, bytes: out };
  } catch {
    return { ok: false, status: 400, error: "Failed to read enrollment body" };
  } finally {
    for (const ch of chunks) ch.fill(0);
  }
}

function decodeStrictBase64Pcm(raw: unknown): { ok: true; bytes: Uint8Array } | { ok: false; status: 400 | 413; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, status: 400, error: "pcm16Base64 must be a base64 string" };
  }
  const clean = raw.replace(/\s+/g, "");
  if (!clean) {
    return { ok: false, status: 400, error: "pcm16Base64 is required" };
  }
  const estBytes = Math.floor((clean.length * 3) / 4);
  if (estBytes > MAX_ENROLL_PCM_BYTES + 4) {
    return {
      ok: false,
      status: 413,
      error: `Enrollment audio exceeds maximum size (${MAX_ENROLL_PCM_BYTES} bytes / 30s)`,
    };
  }
  if (clean.length % 4 !== 0 || !STRICT_BASE64_RE.test(clean)) {
    return { ok: false, status: 400, error: "pcm16Base64 is not valid base64" };
  }
  const buf = Buffer.from(clean, "base64");
  if (buf.byteLength > MAX_ENROLL_PCM_BYTES) {
    buf.fill(0);
    return {
      ok: false,
      status: 413,
      error: `Enrollment audio exceeds maximum size (${MAX_ENROLL_PCM_BYTES} bytes / 30s)`,
    };
  }
  return { ok: true, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
}

async function readBoundedText(
  req: Request,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; status: 400 | 413; error: string }> {
  const stream = req.body;
  if (!stream) return { ok: true, text: "" };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, error: "Enrollment payload too large" };
      }
      chunks.push(value);
    }
    return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
  } catch {
    return { ok: false, status: 400, error: "Failed to read enrollment body" };
  } finally {
    for (const ch of chunks) ch.fill(0);
  }
}

export function registerVoiceSpeakerGateRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly store: EventStoreApi;
    readonly speakerGate: SpeakerGateController;
    readonly isDeviceCredentialActive?: (
      deviceId: string,
      source: "sqlite" | "legacy_v1",
      expectedTokenHash?: string | null
    ) => boolean;
  }
): void {
  const { portKind, store, speakerGate, isDeviceCredentialActive } = ctx;

  const checkRemoteDeviceStillActive = (c: { get: (k: never) => unknown }): boolean => {
    if (portKind !== "remote") return true;
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    if (!isDeviceCredentialActive || !deviceId) return false;
    const deviceSource: "sqlite" | "legacy_v1" =
      (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? "sqlite";
    const deviceTokenHash = (c.get("authDeviceTokenHash" as never) as string | null) ?? null;
    return isDeviceCredentialActive(deviceId, deviceSource, deviceTokenHash);
  };

  app.get("/api/voice/speaker-gate", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(speakerGate.getStatus());
  });

  app.post("/api/voice/speaker-gate", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!checkRemoteDeviceStillActive(c)) {
      return c.json({ ok: false, error: "Device credential is no longer active." }, 403);
    }
    const bodyRead = await readBoundedText(c.req.raw, 4096);
    if (!bodyRead.ok) {
      return c.json({ ok: false, error: bodyRead.error }, bodyRead.status);
    }
    let raw: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(bodyRead.text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        raw = parsed as Record<string, unknown>;
      }
    } catch {
      raw = null;
    }
    if (!raw) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }
    if (!checkRemoteDeviceStillActive(c)) {
      return c.json({ ok: false, error: "Device credential is no longer active." }, 403);
    }
    const res = speakerGate.updateSettings({
      mode: raw.mode,
      allowOwnerInterrupt: raw.allowOwnerInterrupt,
      threshold: raw.threshold,
    });
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, res.status as 400);
    }
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    store.logEvent(
      "voice_speaker_gate_updated",
      null,
      `Updated speaker gate (mode=${res.state.mode}, interrupt=${res.state.allowOwnerInterrupt}, threshold=${res.state.threshold})`,
      {
        mode: res.state.mode,
        allowOwnerInterrupt: res.state.allowOwnerInterrupt,
        threshold: res.state.threshold,
        deviceId,
        portKind,
      },
      { deviceId, portKind, isPrivate: false }
    );
    return c.json(res.state);
  });

  app.post("/api/voice/enroll", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!checkRemoteDeviceStillActive(c)) {
      return c.json({ ok: false, error: "Device credential is no longer active." }, 403);
    }

    const rawContentType = c.req.header("content-type");
    const isBinary = isBinaryEnrollContentType(rawContentType);
    if (!isBinary && !isJsonEnrollContentType(rawContentType)) {
      return c.json(
        { ok: false, error: "Unsupported Content-Type; use application/json or application/octet-stream" },
        415
      );
    }

    let condition: unknown;
    let sampleRate: unknown;
    let pcmBytes: Uint8Array;

    if (isBinary) {
      const contentLenHeader = c.req.header("content-length");
      if (contentLenHeader) {
        const parsedLen = Number(contentLenHeader);
        if (Number.isFinite(parsedLen) && parsedLen > MAX_ENROLL_PCM_BYTES) {
          return c.json(
            {
              ok: false,
              error: `Enrollment audio exceeds maximum size (${MAX_ENROLL_PCM_BYTES} bytes / 30s)`,
            },
            413
          );
        }
      }
      const parsedRate = parseBinarySampleRate(
        c.req.header("x-desk-sample-rate") ?? c.req.query("sampleRate")
      );
      if (!parsedRate.ok) {
        return c.json({ ok: false, error: parsedRate.error }, 400);
      }
      const bytesRead = await readBoundedBytes(
        c.req.raw,
        MAX_ENROLL_PCM_BYTES,
        `Enrollment audio exceeds maximum size (${MAX_ENROLL_PCM_BYTES} bytes / 30s)`
      );
      if (!bytesRead.ok) {
        return c.json({ ok: false, error: bytesRead.error }, bytesRead.status);
      }
      condition = c.req.header("x-desk-condition") ?? c.req.query("condition");
      sampleRate = parsedRate.sampleRate;
      pcmBytes = bytesRead.bytes;
    } else {
      const contentLenHeader = c.req.header("content-length");
      if (contentLenHeader) {
        const parsedLen = Number(contentLenHeader);
        if (Number.isFinite(parsedLen) && parsedLen > MAX_ENROLL_BODY_BYTES) {
          return c.json({ ok: false, error: "Enrollment payload too large" }, 413);
        }
      }
      const bodyRead = await readBoundedText(c.req.raw, MAX_ENROLL_BODY_BYTES);
      if (!bodyRead.ok) {
        return c.json({ ok: false, error: bodyRead.error }, bodyRead.status);
      }
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(bodyRead.text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
      }

      const decoded = decodeStrictBase64Pcm(body.pcm16Base64);
      if (!decoded.ok) {
        return c.json({ ok: false, error: decoded.error }, decoded.status);
      }
      condition = body.condition;
      sampleRate = body.sampleRate === undefined ? ENROLL_SAMPLE_RATE : body.sampleRate;
      pcmBytes = decoded.bytes;
    }

    if (!checkRemoteDeviceStillActive(c)) {
      pcmBytes.fill(0);
      return c.json({ ok: false, error: "Device credential is no longer active." }, 403);
    }

    const res = await speakerGate.enrollClip({
      condition,
      sampleRate,
      pcm16: pcmBytes,
      beforeCommit: () => checkRemoteDeviceStillActive(c),
    });
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, res.status as 400);
    }
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    store.logEvent(
      "voice_speaker_enrolled",
      null,
      `Enrolled speaker clip for ${res.condition} (${res.voicedSeconds}s voiced, total clips=${res.clipCount})`,
      {
        condition: res.condition,
        clipCount: res.clipCount,
        voicedSeconds: res.voicedSeconds,
        encoding: isBinary ? "pcm16_binary" : "json_base64",
        deviceId,
        portKind,
      },
      { deviceId, portKind, isPrivate: false }
    );
    return c.json(res);
  });

  app.delete("/api/voice/enroll/:condition", (c) => {
    c.header("Cache-Control", "no-store");
    if (!checkRemoteDeviceStillActive(c)) {
      return c.json({ ok: false, error: "Device credential is no longer active." }, 403);
    }
    const condition = c.req.param("condition") ?? "";
    if (!isVoiceprintCondition(condition)) {
      return c.json(
        { ok: false, error: "condition must be one of: mac_close, mac_far, iphone, airpods, car" },
        400
      );
    }
    const state = speakerGate.deleteCondition(condition);
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    store.logEvent(
      "voice_speaker_cleared",
      null,
      `Cleared speaker voiceprint condition ${condition} (mode=${state.mode})`,
      { condition, mode: state.mode, remainingConditions: state.conditions.length, deviceId, portKind },
      { deviceId, portKind, isPrivate: false }
    );
    return c.json(state);
  });

  app.delete("/api/voice/enroll", (c) => {
    c.header("Cache-Control", "no-store");
    if (!checkRemoteDeviceStillActive(c)) {
      return c.json({ ok: false, error: "Device credential is no longer active." }, 403);
    }
    const state = speakerGate.deleteAll();
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    store.logEvent(
      "voice_speaker_cleared",
      null,
      "Cleared all speaker voiceprints (mode=off)",
      { all: true, mode: state.mode, deviceId, portKind },
      { deviceId, portKind, isPrivate: false }
    );
    return c.json(state);
  });
}
