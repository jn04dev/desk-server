import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  buildDemoFixture,
  createDeskServer,
  createHardwareAuthController,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  normalizeP256PublicKeySpkiBase64,
  verifyEs256Signature,
  type DeskServerHandle,
} from "@desk-v2/server";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") resolve(addr.port);
      else reject(new Error("failed to bind ephemeral port"));
    });
  });
}

function rawHttpRequest(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  bodyObj?: Record<string, unknown>
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: unknown }> {
  const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: {
          ...(payload !== undefined
            ? {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(payload)),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // keep text
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function generateP256KeyPair() {
  const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiBase64 = Buffer.from(pair.publicKey.export({ format: "der", type: "spki" })).toString("base64");
  const signIeeeP1363 = (msg: string): string =>
    crypto
      .sign("sha256", Buffer.from(msg, "utf8"), { key: pair.privateKey, dsaEncoding: "ieee-p1363" })
      .toString("base64url");
  const signDer = (msg: string): string =>
    crypto
      .sign("sha256", Buffer.from(msg, "utf8"), { key: pair.privateKey, dsaEncoding: "der" })
      .toString("base64url");
  return { pair, spkiBase64, signIeeeP1363, signDer };
}

describe("Wave 2 Cryptographic Device & Biometric Identity (S1, S3, I2, I3)", () => {
  it("validates P-256 SPKI and uncompressed 65-byte public keys and verifies IEEE P1363 + DER ES256 signatures", () => {
    const k = generateP256KeyPair();
    const norm = normalizeP256PublicKeySpkiBase64(k.spkiBase64);
    expect(norm).toBe(k.spkiBase64);

    // Raw 65-byte uncompressed SEC1 point
    const spkiDer = Buffer.from(k.spkiBase64, "base64");
    const rawPoint = spkiDer.subarray(spkiDer.length - 65);
    expect(rawPoint.length).toBe(65);
    expect(rawPoint[0]).toBe(0x04);
    expect(normalizeP256PublicKeySpkiBase64(rawPoint.toString("base64url"))).toBe(k.spkiBase64);

    // Non-P256 keys (Ed25519) rejected
    const ed = crypto.generateKeyPairSync("ed25519");
    const edSpki = Buffer.from(ed.publicKey.export({ format: "der", type: "spki" })).toString("base64");
    expect(normalizeP256PublicKeySpkiBase64(edSpki)).toBeNull();
    expect(normalizeP256PublicKeySpkiBase64("not-a-key")).toBeNull();

    const msg = "ch-123:nonce-abc:dev-001";
    expect(verifyEs256Signature(k.spkiBase64, msg, k.signIeeeP1363(msg))).toBe(true);
    expect(verifyEs256Signature(k.spkiBase64, msg, k.signDer(msg))).toBe(true);
    expect(verifyEs256Signature(k.spkiBase64, `${msg}:tampered`, k.signIeeeP1363(msg))).toBe(false);
  });

  it("enforces S1 device-bound ES256 sessions while allowing lean zero-friction remote actions without biometric step-up and keeping legacy devices backward compatible", async () => {
    const dir = makeTempDir("desk-v2-w2-");
    const store = createSqliteEventStore(path.join(dir, "desk.db"));
    cleanups.push(() => store.close());

    const baseFixture = buildDemoFixture();
    const publicSpace = baseFixture.spaces.find((s) => !s.local && !s.isAthena && s.primaryPaneId)!;
    const closeableSpace = baseFixture.spaces.find(
      (s) => s.spaceKey !== publicSpace.spaceKey && !s.isAthena && !s.local && s.status !== "working"
    ) ?? baseFixture.spaces.find((s) => s.spaceKey !== publicSpace.spaceKey && !s.isAthena)!;
    const permPaneId = publicSpace.primaryPaneId!;
    const permMenu = [
      "Requesting permission for: run_command",
      "  git status",
      "❯ 1. Allow once",
      "  2. Allow for this conversation",
      "  3. Deny",
      "Esc to cancel",
    ].join("\n");
    const fixture = {
      ...baseFixture,
      spaces: baseFixture.spaces.map((s) =>
        s.spaceKey === closeableSpace.spaceKey
          ? { ...s, local: false, status: "idle" as const, panes: s.panes.map((p) => ({ ...p, local: false, status: "idle" as const })) }
          : s.spaceKey === publicSpace.spaceKey
          ? {
              ...s,
              local: false,
              panes: s.panes.map((p) =>
                p.paneId === permPaneId ? { ...p, local: false, status: "blocked" as const } : { ...p, local: false }
              ),
            }
          : s
      ),
      permissions: [
        {
          id: `perm-${permPaneId}`,
          spaceKey: publicSpace.spaceKey,
          spaceLabel: publicSpace.label,
          paneId: permPaneId,
          agent: "agy" as const,
          promptText: "Allow git status?",
          kind: "approval" as const,
          detectedAt: Date.now(),
          local: false,
        },
      ],
      terminals: {
        ...(baseFixture.terminals ?? {}),
        [permPaneId]: permMenu,
      },
    };

    const cfg = await Effect.runPromise(
      loadConfig({
        stateDir: dir,
        deskV1StateDir: dir,
        tailnet: {
          enabled: true,
          port: 0,
          host: "desk.example.ts.net",
          https: true,
          logins: ["alice@example.com"],
          deviceDays: 30,
        },
      })
    );
    let nowMs = Date.now();
    const hardwareAuth = createHardwareAuthController({
      store,
      requireHardwareKeys: false,
      sessionTtlMs: 60_000,
      now: () => nowMs,
    });
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
    const herdr = makeHerdrAdapter({
      deskV1StateDir: dir,
      stateDir: dir,
      seatsDir: dir,
      scratchDir: dir,
      userName: "Alice",
      privacy: { shareableRoots: [os.homedir()] },
      store,
      fixture,
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: dir,
      store,
      herdr,
      getSpaces: () => localSrv.getSnapshot().spaces,
      fixtureDecisions: fixture.decisions,
    });
    const rollover = makeRolloverAdapter({ store, seatsDir: dir, fixtureMode: true });
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: cfg.userName,
      stateDir: cfg.stateDir,
      store,
      herdr,
      askJake,
      getSnapshot: () => localSrv.getSnapshot(),
    });

    const localSrv: DeskServerHandle = createDeskServer(
      {
        cfg,
        guard,
        store,
        hardwareAuth,
        herdr,
        askJake,
        rollover,
        voice,
        onDeviceRevoked: (id) => remoteSrv.sweepRevokedSessions(id),
      },
      { portKind: "local", pollMs: 0 }
    );
    const remoteSrv: DeskServerHandle = createDeskServer(
      { cfg, guard, store, hardwareAuth, herdr, askJake, rollover, voice },
      { portKind: "remote", pollMs: 0 }
    );
    cleanups.push(() => localSrv.close());
    cleanups.push(() => remoteSrv.close());

    const snap = await localSrv.refreshSnapshot();
    remoteSrv.pushExternalSnapshot(snap);
    const permPrompt = snap.permissions.find((p) => p.paneId === permPaneId)!;
    expect(permPrompt.promptFingerprint).toBeTruthy();

    const localPort = await listenServer(localSrv.server);
    const remotePort = await listenServer(remoteSrv.server);
    const localHeaders = { Host: `127.0.0.1:${localPort}`, Origin: `http://127.0.0.1:${localPort}` };
    const baseRemoteHeaders = {
      Host: "desk.example.ts.net",
      "Tailscale-User-Login": "alice@example.com",
    };

    // 1. Pair hardware-keyed native device (S1 + S3)
    const deviceKey = generateP256KeyPair();
    const bioKey = generateP256KeyPair();
    const pairHw = await rawHttpRequest(localPort, "POST", "/api/devices/pair", localHeaders, { label: "iPhone SE" });
    const pairHwCode = (pairHw.json as { code: string }).code;

    // Invalid key rejected before consuming code
    const badClaim = await rawHttpRequest(remotePort, "POST", "/api/claim", baseRemoteHeaders, {
      code: pairHwCode,
      returnToken: true,
      devicePublicKey: "not-valid-base64-key",
    });
    expect(badClaim.status).toBe(400);

    // Astra HIGH #1 + R2 HIGH #1: Reject reusing the same key OR partial enrollment (devicePublicKey without biometricPublicKey) before consuming code
    const sameKeyClaim = await rawHttpRequest(remotePort, "POST", "/api/claim", baseRemoteHeaders, {
      code: pairHwCode,
      returnToken: true,
      devicePublicKey: deviceKey.spkiBase64,
      biometricPublicKey: deviceKey.spkiBase64,
      keyAlgorithm: "ES256",
    });
    expect(sameKeyClaim.status).toBe(400);

    const partialKeyClaim = await rawHttpRequest(remotePort, "POST", "/api/claim", baseRemoteHeaders, {
      code: pairHwCode,
      returnToken: true,
      devicePublicKey: deviceKey.spkiBase64,
      keyAlgorithm: "ES256",
    });
    expect(partialKeyClaim.status).toBe(400);

    const claimHw = await rawHttpRequest(remotePort, "POST", "/api/claim", baseRemoteHeaders, {
      code: pairHwCode,
      returnToken: true,
      devicePublicKey: deviceKey.spkiBase64,
      biometricPublicKey: bioKey.spkiBase64,
      keyAlgorithm: "ES256",
    });
    expect(claimHw.status).toBe(200);
    const hwBody = claimHw.json as {
      ok: boolean;
      token: string;
      localUnlockSecret?: string;
      device: { id: string; hasDeviceKey: boolean; hasBiometricKey: boolean };
    };
    expect(hwBody.device.hasDeviceKey).toBe(true);
    expect(hwBody.device.hasBiometricKey).toBe(true);
    expect(hwBody.localUnlockSecret).toBeUndefined();

    // S1: Raw static pairing token is refused with HTTP 401 on normal routes for hardware-enrolled device
    const rawSnapRefused = await rawHttpRequest(remotePort, "GET", "/api/snapshot", {
      ...baseRemoteHeaders,
      Authorization: `Bearer ${hwBody.token}`,
    });
    expect(rawSnapRefused.status).toBe(401);

    // S1: Exchange signed challenge for short-lived device-bound session token
    const ch1 = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/auth/challenge",
      { ...baseRemoteHeaders, Authorization: `Bearer ${hwBody.token}` },
      { deviceId: hwBody.device.id }
    );
    expect(ch1.status).toBe(200);
    const ch1Body = ch1.json as { challengeId: string; nonce: string; expiresAt: number };

    const devSig = deviceKey.signIeeeP1363(`${ch1Body.challengeId}:${ch1Body.nonce}:${hwBody.device.id}`);
    const sess1 = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/auth/session",
      { ...baseRemoteHeaders, Authorization: `Bearer ${hwBody.token}` },
      { deviceId: hwBody.device.id, challengeId: ch1Body.challengeId, signature: devSig }
    );
    expect(sess1.status).toBe(200);
    const sessBody = sess1.json as { ok: boolean; sessionToken: string; token: string; expiresAt: number };
    expect(sessBody.sessionToken).toBeTruthy();
    expect(sessBody.token).toBe(sessBody.sessionToken);

    // Pruned/unknown Bearer token on /api/auth/challenge still allows self-healing via body.deviceId + ES256 signature,
    // while normal protected routes still reject the unknown Bearer with 403 (Astra final MEDIUM #1).
    const unknownOnProtected = await rawHttpRequest(remotePort, "GET", "/api/snapshot", {
      ...baseRemoteHeaders,
      Authorization: "Bearer pruned-or-evicted-session-token-1234567890",
    });
    expect(unknownOnProtected.status).toBe(403);
    const chPruned = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/auth/challenge",
      { ...baseRemoteHeaders, Authorization: "Bearer pruned-or-evicted-session-token-1234567890" },
      { deviceId: hwBody.device.id }
    );
    expect(chPruned.status).toBe(200);

    // Challenge replay is rejected (single-use)
    const replaySess = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/auth/session",
      { ...baseRemoteHeaders, Authorization: `Bearer ${hwBody.token}` },
      { deviceId: hwBody.device.id, challengeId: ch1Body.challengeId, signature: devSig }
    );
    expect(replaySess.status).toBe(403);

    const sessionHeaders = {
      ...baseRemoteHeaders,
      Authorization: `Bearer ${sessBody.sessionToken}`,
    };

    // Snapshot succeeds with short-lived session token
    const okSnap = await rawHttpRequest(remotePort, "GET", "/api/snapshot", sessionHeaders);
    expect(okSnap.status).toBe(200);

    const getBioHeaders = async (method: string, reqPath: string, useWrongKey = false) => {
      const ch = await rawHttpRequest(
        remotePort,
        "POST",
        "/api/auth/challenge",
        { ...baseRemoteHeaders, Authorization: `Bearer ${hwBody.token}` },
        { deviceId: hwBody.device.id }
      );
      const body = ch.json as { challengeId: string; nonce: string };
      const msg = `${body.challengeId}:${body.nonce}:${method}:${reqPath}`;
      const sig = useWrongKey ? deviceKey.signIeeeP1363(msg) : bioKey.signIeeeP1363(msg);
      return {
        "X-Desk-Biometric-Challenge": body.challengeId,
        "X-Desk-Biometric-Signature": sig,
        challengeId: body.challengeId,
        signature: sig,
      };
    };

    // Lean Security: paired ES256 device session succeeds on /api/local-unlock, "always" approvals,
    // terminal HTTP/WS input, and Space create/close WITHOUT biometric step-up headers, while still
    // rejecting invalid explicit localUnlockSecret, unauthenticated requests, and shell-escape '!'.
    const unlockBadSecret = await rawHttpRequest(remotePort, "POST", "/api/local-unlock", sessionHeaders, {
      localUnlockSecret: "a".repeat(32),
    });
    expect(unlockBadSecret.status).toBe(403);

    const unlockNoBio = await rawHttpRequest(remotePort, "POST", "/api/local-unlock", sessionHeaders, {});
    expect(unlockNoBio.status).toBe(200);
    expect((unlockNoBio.json as { localUnlockToken: string }).localUnlockToken).toBeTruthy();

    // Backward compatibility: existing 1.3.0/1.3.1 clients that still attach biometric headers also succeed
    const goodUnlockBio = await getBioHeaders("POST", "/api/local-unlock");
    const unlockOk = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/local-unlock",
      {
        ...sessionHeaders,
        "X-Desk-Biometric-Challenge": goodUnlockBio["X-Desk-Biometric-Challenge"],
        "X-Desk-Biometric-Signature": goodUnlockBio["X-Desk-Biometric-Signature"],
      },
      {}
    );
    expect(unlockOk.status).toBe(200);
    expect((unlockOk.json as { localUnlockToken: string }).localUnlockToken).toBeTruthy();

    // "always" permission approval succeeds one-tap with paired session auth (no biometric headers required)
    const permPath = `/api/permissions/${encodeURIComponent(permPrompt.id)}/respond`;
    const alwaysNoBio = await rawHttpRequest(remotePort, "POST", permPath, sessionHeaders, {
      paneId: permPaneId,
      action: "always",
      promptFingerprint: permPrompt.promptFingerprint,
      confirmed: true,
      requestId: "always-no-bio-1",
    });
    expect(alwaysNoBio.status).toBe(200);

    // HTTP terminal input succeeds without biometric headers, while still blocking shell-escape '!'
    const termPath = `/api/terminal/${encodeURIComponent(permPaneId)}/input`;
    const termEscapeBlocked = await rawHttpRequest(remotePort, "POST", termPath, sessionHeaders, {
      text: "!rm -rf /",
      requestId: "term-escape-1",
    });
    expect(termEscapeBlocked.status).toBe(403);

    const termNoBio = await rawHttpRequest(remotePort, "POST", termPath, sessionHeaders, {
      text: "echo hi",
      requestId: "term-no-bio-1",
    });
    expect(termNoBio.status).toBe(200);

    // WS terminal input succeeds without biometric headers, while still blocking shell-escape '!'
    const termWsPath = `/api/terminal/${encodeURIComponent(permPaneId)}/ws`;
    const wsInputResults = await new Promise<Array<{ ok: boolean; error?: string }>>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${remotePort}${termWsPath}`, {
        headers: sessionHeaders,
      });
      const results: Array<{ ok: boolean; error?: string }> = [];
      ws.on("error", reject);
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "input", text: "!cat /etc/passwd", requestId: "ws-escape" }));
        ws.send(JSON.stringify({ type: "input", text: "echo no-bio", requestId: "ws-no-bio" }));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; ok?: boolean; error?: string };
        if (msg.type === "input_result") {
          results.push({ ok: Boolean(msg.ok), error: msg.error });
          if (results.length === 2) {
            ws.close();
            resolve(results);
          }
        }
      });
    });
    expect(wsInputResults[0]?.ok).toBe(false);
    expect(wsInputResults[1]?.ok).toBe(true);

    // Space create & close succeed with paired session auth without biometric headers (sealed paths still blocked)
    const createSealedBlocked = await rawHttpRequest(remotePort, "POST", "/api/spaces/create", sessionHeaders, {
      label: "SEALED TEST",
      cwd: path.join(os.homedir(), ".ssh"),
    });
    expect(createSealedBlocked.status).toBe(400);

    const createNoBio = await rawHttpRequest(remotePort, "POST", "/api/spaces/create", sessionHeaders, {
      label: "BIO TEST",
      cwd: os.homedir(),
    });
    expect(createNoBio.status).toBe(200);

    const closePath = `/api/spaces/${encodeURIComponent(closeableSpace.spaceKey)}/close`;
    const closeNoBio = await rawHttpRequest(remotePort, "POST", closePath, sessionHeaders, { force: true });
    expect(closeNoBio.status).toBe(200);

    // Expired session returns HTTP 401 on normal routes, AND does NOT block /api/auth/challenge (Opus MEDIUM #2)
    nowMs += 61_000;
    const expiredSnap = await rawHttpRequest(remotePort, "GET", "/api/snapshot", sessionHeaders);
    expect(expiredSnap.status).toBe(401);
    const chWithExpiredSess = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/auth/challenge",
      sessionHeaders,
      { deviceId: hwBody.device.id }
    );
    expect(chWithExpiredSess.status).toBe(200);

    // Astra HIGH #5: Unauthenticated failures under the same Tailscale login CANNOT lock out an authenticated device
    for (let i = 0; i < 22; i++) {
      await rawHttpRequest(remotePort, "POST", "/api/auth/session", baseRemoteHeaders, {
        deviceId: hwBody.device.id,
        challengeId: `ch-bogus-${i}`,
        signature: "AAAA",
      });
    }
    const unauthBlocked = await rawHttpRequest(remotePort, "POST", "/api/auth/session", baseRemoteHeaders, {
      deviceId: hwBody.device.id,
      challengeId: "ch-bogus-final",
      signature: "AAAA",
    });
    expect(unauthBlocked.status).toBe(429);
    const authDeviceStillWorks = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/auth/challenge",
      { ...baseRemoteHeaders, Authorization: `Bearer ${hwBody.token}` },
      { deviceId: hwBody.device.id }
    );
    expect(authDeviceStillWorks.status).toBe(200);

    // Opus MEDIUM #3: SQLite-persisted session token survives a fresh HardwareAuthController restart
    nowMs = Date.now();
    const freshAuthCtrl = createHardwareAuthController({ store, requireHardwareKeys: false, now: () => nowMs });
    // Astra R2 HIGH #2 + MEDIUM #1: Revoked SQLite device is refused by verifyBiometricStepUp (never treated as legacy)
    // and unauthenticated challenge bursts cannot evict an authenticated device's pending challenge
    const authPending = freshAuthCtrl.issueChallenge(hwBody.device.id, { authenticated: true });
    expect(authPending.ok).toBe(true);
    for (let i = 0; i < 12; i++) {
      freshAuthCtrl.issueChallenge(hwBody.device.id, { authenticated: false });
    }
    if (authPending.ok) {
      const stillValidAfterFlood = freshAuthCtrl.exchangeDeviceSession({
        deviceId: hwBody.device.id,
        challengeId: authPending.challengeId,
        signature: deviceKey.signIeeeP1363(`${authPending.challengeId}:${authPending.nonce}:${hwBody.device.id}`),
      });
      expect(stillValidAfterFlood.ok).toBe(true);
    }
    const revokedBioCheck = freshAuthCtrl.verifyBiometricStepUp({
      deviceId: "dev-nonexistent-revoked",
      deviceSource: "sqlite",
      challengeId: undefined,
      signature: undefined,
      method: "POST",
      paths: ["/api/spaces/create"],
    });
    expect(revokedBioCheck.ok).toBe(false);
    if (!revokedBioCheck.ok) {
      expect(revokedBioCheck.reason).toBe("device_revoked");
    }

    const chRestart = freshAuthCtrl.issueChallenge(hwBody.device.id);
    expect(chRestart.ok).toBe(true);
    if (chRestart.ok) {
      const exRestart = freshAuthCtrl.exchangeDeviceSession({
        deviceId: hwBody.device.id,
        challengeId: chRestart.challengeId,
        signature: deviceKey.signIeeeP1363(`${chRestart.challengeId}:${chRestart.nonce}:${hwBody.device.id}`),
      });
      expect(exRestart.ok).toBe(true);
      if (exRestart.ok) {
        const afterRestartCtrl = createHardwareAuthController({ store, requireHardwareKeys: false, now: () => nowMs });
        const looked = afterRestartCtrl.lookupSessionToken(exRestart.sessionToken);
        expect(looked.status).toBe("valid");
      }
    }

    // Backward compatibility: legacy paired device without public keys continues working when requireHardwareKeys=false
    const pairLegacy = await rawHttpRequest(localPort, "POST", "/api/devices/pair", localHeaders, { label: "Legacy Phone" });
    const legacyClaim = await rawHttpRequest(remotePort, "POST", "/api/claim", baseRemoteHeaders, {
      code: (pairLegacy.json as { code: string }).code,
      returnToken: true,
    });
    expect(legacyClaim.status).toBe(200);
    const legacyBody = legacyClaim.json as { token: string; localUnlockSecret: string; device: { hasDeviceKey: boolean } };
    expect(legacyBody.device.hasDeviceKey).toBe(false);
    expect(legacyBody.localUnlockSecret).toBeTruthy();

    const legacySnap = await rawHttpRequest(remotePort, "GET", "/api/snapshot", {
      ...baseRemoteHeaders,
      Authorization: `Bearer ${legacyBody.token}`,
    });
    expect(legacySnap.status).toBe(200);
    const legacyUnlock = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/local-unlock",
      { ...baseRemoteHeaders, Authorization: `Bearer ${legacyBody.token}` },
      { localUnlockSecret: legacyBody.localUnlockSecret }
    );
    expect(legacyUnlock.status).toBe(200);

    // Forgetting hardware device immediately revokes its sessions (403, not 401)
    nowMs = Date.now();
    const ch2 = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/auth/challenge",
      { ...baseRemoteHeaders, Authorization: `Bearer ${hwBody.token}` },
      { deviceId: hwBody.device.id }
    );
    const ch2Body = ch2.json as { challengeId: string; nonce: string };
    const sess2 = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/auth/session",
      { ...baseRemoteHeaders, Authorization: `Bearer ${hwBody.token}` },
      {
        deviceId: hwBody.device.id,
        challengeId: ch2Body.challengeId,
        signature: deviceKey.signIeeeP1363(`${ch2Body.challengeId}:${ch2Body.nonce}:${hwBody.device.id}`),
      }
    );
    const freshSessToken = (sess2.json as { sessionToken: string }).sessionToken;
    const forgetRes = await rawHttpRequest(
      localPort,
      "POST",
      `/api/devices/${encodeURIComponent(hwBody.device.id)}/forget`,
      localHeaders
    );
    expect(forgetRes.status).toBe(200);
    const afterForget = await rawHttpRequest(remotePort, "GET", "/api/snapshot", {
      ...baseRemoteHeaders,
      Authorization: `Bearer ${freshSessToken}`,
    });
    expect(afterForget.status).toBe(403);
  });

  it("enforces requireHardwareKeys=true by refusing legacy devices without enrolled P-256 keys", async () => {
    const dir = makeTempDir("desk-v2-w2-strict-");
    const store = createSqliteEventStore(path.join(dir, "desk.db"));
    cleanups.push(() => store.close());
    const cfg = await Effect.runPromise(
      loadConfig({
        stateDir: dir,
        deskV1StateDir: dir,
        tailnet: {
          enabled: true,
          port: 0,
          host: "desk.example.ts.net",
          https: true,
          logins: ["alice@example.com"],
          deviceDays: 30,
        },
        security: { requireHardwareKeys: true },
      })
    );
    const guard = makeSecurityGuard({
      localPort: 0,
      devOrigins: [],
      tailnet: cfg.tailnet,
      requireHardwareKeys: true,
    });
    store.upsertDevice("dev-legacy-1", "Old Phone", "legacy-secret-token-1234567890", Date.now() + 86_400_000);
    const res = await Effect.runPromise(
      guard
        .checkHttp(
          "remote",
          "GET",
          "/api/snapshot",
          {
            host: "desk.example.ts.net",
            "tailscale-user-login": "alice@example.com",
            authorization: "Bearer legacy-secret-token-1234567890",
          },
          store
        )
        .pipe(Effect.either)
    );
    expect(res._tag).toBe("Left");
    if (res._tag === "Left") {
      expect(res.left.status).toBe(403);
      expect(res.left.reason).toContain("hardware P-256");
    }
  });
});
