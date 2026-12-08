import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDemoFixture,
  createDeskServer,
  createSpeakerGateController,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskServerHandle,
  type SpeakerEmbeddingProvider,
} from "@desk-v2/server";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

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

async function listenPort0(): Promise<number> {
  const pre = http.createServer();
  const port = await new Promise<number>((resolve, reject) => {
    pre.once("error", reject);
    pre.listen(0, "127.0.0.1", () => {
      const addr = pre.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
  await new Promise<void>((r) => pre.close(() => r()));
  return port;
}

function makeFakeProvider(
  ready = true,
  onCompute?: () => void
): SpeakerEmbeddingProvider {
  return {
    isReady: () => ready,
    getDiagnostic: () => (ready ? null : "model not installed"),
    ensureReady: async () => ready,
    computeEmbedding: async () => {
      onCompute?.();
      return new Float32Array([0.6, 0.8, 0, 0]);
    },
    close: async () => {},
  };
}

async function bootTestServer(opts: {
  portKind: "local" | "remote";
  modelReady?: boolean;
  onCompute?: () => void;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `desk-sg-routes-${opts.portKind}-`));
  cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const fixture = buildDemoFixture();
  const store = createSqliteEventStore(":memory:");
  const chosenPort = await listenPort0();
  const cfg = await Effect.runPromise(
    loadConfig({
      port: chosenPort,
      stateDir: tmpDir,
      tailnet: {
        enabled: true,
        port: chosenPort,
        host: "desk.example.ts.net",
        https: true,
        logins: ["alice@example.com"],
        deviceDays: 30,
      },
    })
  );
  const herdr = makeHerdrAdapter({
    deskV1StateDir: "/tmp/desk-v2-unused",
    seatsDir: cfg.seatsDir,
    scratchDir: cfg.scratchDir,
    userName: "Alice",
    store,
    fixture,
  });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: "/tmp/desk-v2-unused", store, fixtureDecisions: [] });
  const rollover = makeRolloverAdapter({ seatsDir: cfg.seatsDir, store, fixtureMode: true });
  const speakerGate = createSpeakerGateController({
    stateDir: tmpDir,
    embeddingProvider: makeFakeProvider(opts.modelReady ?? true, opts.onCompute),
  });

  let srvRef: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    stateDir: tmpDir,
    getSnapshot: () => srvRef!.getSnapshot(),
    herdr,
    askJake,
    store,
    stderrLog: () => {},
    speakerGate,
  });
  const guard = makeSecurityGuard({ localPort: chosenPort, devOrigins: [], tailnet: cfg.tailnet });
  const srv = createDeskServer(
    { cfg, guard, store, herdr, askJake, rollover, voice, speakerGate },
    { portKind: opts.portKind, pollMs: 0 }
  );
  srvRef = srv;
  await srv.refreshSnapshot();
  await new Promise<void>((resolve, reject) => {
    srv.server.once("error", reject);
    srv.server.listen(chosenPort, "127.0.0.1", () => resolve());
  });
  cleanupHandles.push(async () => {
    await srv.close();
    await speakerGate.close();
    store.close();
  });

  return { base: `http://127.0.0.1:${chosenPort}`, tmpDir, store };
}

describe("Voice Speaker Gate & Enrollment HTTP API", () => {
  it("supports GET/POST /api/voice/speaker-gate, POST /api/voice/enroll, DELETE /api/voice/enroll[:condition] with strict validation and zero raw audio persistence", async () => {
    const { base, tmpDir } = await bootTestServer({ portKind: "local", modelReady: true });
    const headers = { "Content-Type": "application/json", Origin: base };

    // 1) Initial GET status
    const get0 = await fetch(`${base}/api/voice/speaker-gate`);
    expect(get0.status).toBe(200);
    expect(get0.headers.get("cache-control")).toBe("no-store");
    const status0 = (await get0.json()) as Record<string, unknown>;
    expect(status0).toEqual({
      available: true,
      modelReady: true,
      mode: "off",
      allowOwnerInterrupt: false,
      threshold: 0.55,
      conditions: [],
      lastScore: null,
    });

    // 2) Refuses switching to fast/strict when 0 clips enrolled (400)
    const badFast = await fetch(`${base}/api/voice/speaker-gate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "fast" }),
    });
    expect(badFast.status).toBe(400);

    // 3) Refuses out-of-range threshold (400)
    const badThresh = await fetch(`${base}/api/voice/speaker-gate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ threshold: 0.95 }),
    });
    expect(badThresh.status).toBe(400);

    // 4) Enrollment validation: invalid base64 (400), wrong sampleRate (400), oversized > 960KB (413), silence (400)
    const badB64 = await fetch(`${base}/api/voice/enroll`, {
      method: "POST",
      headers,
      body: JSON.stringify({ condition: "iphone", sampleRate: 16000, pcm16Base64: "%%%not-base64%%%" }),
    });
    expect(badB64.status).toBe(400);

    const badRate = await fetch(`${base}/api/voice/enroll`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        condition: "iphone",
        sampleRate: 48000,
        pcm16Base64: Buffer.from(makeVoicedPcm16(2.5)).toString("base64"),
      }),
    });
    expect(badRate.status).toBe(400);

    const tooBig = await fetch(`${base}/api/voice/enroll`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        condition: "iphone",
        sampleRate: 16000,
        pcm16Base64: Buffer.alloc(960_002).toString("base64"),
      }),
    });
    expect(tooBig.status).toBe(413);

    const tooQuiet = await fetch(`${base}/api/voice/enroll`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        condition: "iphone",
        sampleRate: 16000,
        pcm16Base64: Buffer.alloc(16000 * 2 * 3).toString("base64"),
      }),
    });
    expect(tooQuiet.status).toBe(400);

    // 5) Valid enrollment clip (>= 2.0s voiced audio)
    const okEnroll = await fetch(`${base}/api/voice/enroll`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        condition: "iphone",
        sampleRate: 16000,
        pcm16Base64: Buffer.from(makeVoicedPcm16(3.0)).toString("base64"),
      }),
    });
    expect(okEnroll.status).toBe(200);
    const enrollJson = (await okEnroll.json()) as {
      ok: boolean;
      condition: string;
      clipCount: number;
      voicedSeconds: number;
      state: { conditions: Array<{ condition: string; clipCount: number; updatedAt: string }> };
    };
    expect(enrollJson.ok).toBe(true);
    expect(enrollJson.condition).toBe("iphone");
    expect(enrollJson.clipCount).toBe(1);
    expect(enrollJson.voicedSeconds).toBeGreaterThanOrEqual(2.5);
    expect(enrollJson.state.conditions).toHaveLength(1);
    // Ensure raw vectors are NEVER returned over HTTP
    expect(JSON.stringify(enrollJson)).not.toContain("centroid");
    expect(JSON.stringify(enrollJson)).not.toContain("0.8");

    // Ensure ONLY voiceprint.json (mode 0600) exists on disk, ZERO WAV/PCM audio files
    const entries = fs.readdirSync(tmpDir);
    expect(entries).toEqual(["voiceprint.json"]);
    expect(fs.statSync(path.join(tmpDir, "voiceprint.json")).mode & 0o777).toBe(0o600);

    // 6) Now switching to strict + allowOwnerInterrupt + threshold works
    const setStrict = await fetch(`${base}/api/voice/speaker-gate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "strict", allowOwnerInterrupt: true, threshold: 0.62 }),
    });
    expect(setStrict.status).toBe(200);
    const strictJson = (await setStrict.json()) as Record<string, unknown>;
    expect(strictJson.mode).toBe("strict");
    expect(strictJson.allowOwnerInterrupt).toBe(true);
    expect(strictJson.threshold).toBe(0.62);

    // 7) DELETE /api/voice/enroll/:condition auto-resets mode to "off" when 0 conditions remain
    const badDel = await fetch(`${base}/api/voice/enroll/not_a_condition`, {
      method: "DELETE",
      headers: { Origin: base },
    });
    expect(badDel.status).toBe(400);

    const delCond = await fetch(`${base}/api/voice/enroll/iphone`, {
      method: "DELETE",
      headers: { Origin: base },
    });
    expect(delCond.status).toBe(200);
    const delJson = (await delCond.json()) as { mode: string; conditions: unknown[] };
    expect(delJson.mode).toBe("off");
    expect(delJson.conditions).toEqual([]);

    // 8) Enroll two conditions and DELETE /api/voice/enroll clears all
    for (const condition of ["mac_close", "car"] as const) {
      const r = await fetch(`${base}/api/voice/enroll`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          condition,
          sampleRate: 16000,
          pcm16Base64: Buffer.from(makeVoicedPcm16(2.5)).toString("base64"),
        }),
      });
      expect(r.status).toBe(200);
    }
    const delAll = await fetch(`${base}/api/voice/enroll`, {
      method: "DELETE",
      headers: { Origin: base },
    });
    expect(delAll.status).toBe(200);
    const delAllJson = (await delAll.json()) as { mode: string; conditions: unknown[] };
    expect(delAllJson.mode).toBe("off");
    expect(delAllJson.conditions).toEqual([]);
  });

  it("enforces remote Tailscale + paired device auth middleware identically to /api/voice", async () => {
    const { base, store } = await bootTestServer({ portKind: "remote", modelReady: false });

    // Unauthenticated remote request -> 403
    const unauth = await fetch(`${base}/api/voice/speaker-gate`, {
      headers: { "Tailscale-User-Login": "alice@example.com" },
    });
    expect(unauth.status).toBe(403);

    // Pair a legacy/native Bearer device in sqlite store
    const rawKey = "desk_test_paired_token_1234567890abcdef";
    store.upsertDevice("dev-iphone-1", "iPhone", rawKey, Date.now() + 86_400_000);

    const authed = await fetch(`${base}/api/voice/speaker-gate`, {
      headers: {
        "Tailscale-User-Login": "alice@example.com",
        Authorization: `Bearer ${rawKey}`,
      },
    });
    expect(authed.status).toBe(200);
    const body = (await authed.json()) as { available: boolean; modelReady: boolean; mode: string };
    expect(body.available).toBe(true);
    expect(body.modelReady).toBe(false);
    expect(body.mode).toBe("off");

    // Enrolling when model is not ready returns 503 cleanly (fail-open)
    const enroll503 = await fetch(`${base}/api/voice/enroll`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Tailscale-User-Login": "alice@example.com",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        condition: "iphone",
        sampleRate: 16000,
        pcm16Base64: Buffer.from(makeVoicedPcm16(2.5)).toString("base64"),
      }),
    });
    expect(enroll503.status).toBe(503);
  });

  it("refuses committing enrollment with 403 if the remote device is revoked mid-extraction (Astra R2 HIGH #4)", async () => {
    let revokeFn: (() => void) | null = null;
    const { base, store } = await bootTestServer({
      portKind: "remote",
      modelReady: true,
      onCompute: () => {
        revokeFn?.();
      },
    });

    const rawKey = "desk_test_revoked_mid_enroll_1234567890";
    store.upsertDevice("dev-revoke-1", "iPhone", rawKey, Date.now() + 86_400_000);
    revokeFn = () => store.forgetDevice("dev-revoke-1");

    const res = await fetch(`${base}/api/voice/enroll`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Tailscale-User-Login": "alice@example.com",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        condition: "iphone",
        sampleRate: 16000,
        pcm16Base64: Buffer.from(makeVoicedPcm16(2.5)).toString("base64"),
      }),
    });
    expect(res.status).toBe(403);
  });
});
