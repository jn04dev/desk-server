import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadConfig, saveRequireBiometricForRemoteShell } from "@desk-v2/server";
import { startDesk, type Cleanup } from "./support/deskOverHerdr.js";
import { createFakeBackend } from "./support/fakeBackend.js";

const cleanup: Cleanup = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

type Answer = Record<string, unknown>;
const SETTINGS = "/api/settings/security";
const CREATE = "/api/spaces/create";
const inputRoute = (paneId: string) => `/api/terminal/${encodeURIComponent(paneId)}/input`;
const wsRoute = (paneId: string) => `/api/terminal/${encodeURIComponent(paneId)}/ws`;

function newKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    sign: (text: string) =>
      crypto.sign("sha256", Buffer.from(text), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url"),
  };
}

/**
 * Both listeners over one fleet: `~` with a shell, ALPHA with a shell and an agent, and DESK. The phone of the kit
 * has no biometric key; `phone` has one, and a session as the app gets it.
 */
async function start() {
  const fake = createFakeBackend(os.tmpdir());
  const [home] = fake.addSpace("~", [null]);
  const [zsh, agent, other] = fake.addSpace("ALPHA", ["zsh", "claude", "some-other-agent"]);
  const [server] = fake.addSpace("DESK", [null]);
  const [retired] = fake.addSpace("OLD", [null, "claude"]);
  retired!.role = "retired";
  const desk = await startDesk(cleanup, { backend: fake.backend });

  const [deviceKey, faceKey] = [newKey(), newKey()];
  desk.store.upsertDevice("phone", "Phone", "pairing-key-0123456789abcdef", Date.now() + 86_400_000, null, {
    devicePublicKey: deviceKey.spki,
    biometricPublicKey: faceKey.spki,
  });
  const challenge = () => {
    const issued = desk.hardwareAuth.issueChallenge("phone");
    if (!issued.ok) throw new Error(issued.error);
    return issued;
  };
  const first = challenge();
  const session = desk.hardwareAuth.exchangeDeviceSession({
    deviceId: "phone",
    challengeId: first.challengeId,
    signature: deviceKey.sign(`${first.challengeId}:${first.nonce}:phone`),
  });
  if (!session.ok) throw new Error(session.error);
  const phone = { Authorization: `Bearer ${session.sessionToken}` };
  /** The headers of a Face ID proof for one request. */
  const proof = (method: string, route: string) => {
    const { challengeId, nonce } = challenge();
    return {
      ...phone,
      "X-Desk-Biometric-Challenge": challengeId,
      "X-Desk-Biometric-Signature": faceKey.sign(`${challengeId}:${nonce}:${method}:${route}`),
    };
  };

  const ask = async (port: "local" | "remote", method: string, route: string, body?: object, headers?: Record<string, string>) => {
    const res = await desk.request(port, method, route, body, headers);
    return { status: res.status, json: (await res.json()) as Answer };
  };
  const type = (paneId: string, input: object, headers?: Record<string, string>) =>
    ask("remote", "POST", inputRoute(paneId), input, headers);

  /** A terminal connection that answers one message at a time. */
  const connect = async (paneId: string, headers: Record<string, string> = {}) => {
    const ws = new WebSocket(desk.wsUrl("remote", wsRoute(paneId)), { headers: { ...desk.headers("remote"), ...headers } });
    cleanup.push(() => ws.terminate());
    await new Promise((resolve, reject) => {
      ws.once("message", resolve);
      ws.once("error", reject);
    });
    const send = (message: object, answerType: string) =>
      new Promise<Answer>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${answerType}`)), 3000);
        const listen = (raw: WebSocket.RawData) => {
          const msg = JSON.parse(String(raw)) as Answer;
          if (msg.type !== answerType) return;
          clearTimeout(timer);
          ws.off("message", listen);
          resolve(msg);
        };
        ws.on("message", listen);
        ws.send(JSON.stringify(message));
      });
    return {
      type: (input: object) => send({ type: "input", ...input }, "input_result"),
      resize: () => send({ type: "control", cols: 90, rows: 30 }, "control_state"),
    };
  };
  const turnGateOn = () => ask("local", "PATCH", SETTINGS, { requireBiometricForRemoteShell: true });
  const typed = () => [...fake.callsTo("sendText"), ...fake.callsTo("sendKeys")];

  return {
    ...desk, fake, ask, type, typed, connect, proof, phone, turnGateOn,
    panes: { home: home!.paneId, zsh: zsh!.paneId, agent: agent!.paneId, other: other!.paneId, server: server!.paneId, retired: retired!.paneId },
  };
}

describe("a remote device in a plain shell", () => {
  it.each(["home", "zsh"] as const)("types, pastes and sends control keys into the %s pane over HTTP", async (name) => {
    const desk = await start();
    const paneId = desk.panes[name];
    const paste = "! grep -q x file\nfor f in *; do echo \"$f\"; done";
    expect(await desk.type(paneId, { text: paste })).toMatchObject({ status: 200, json: { ok: true } });
    expect(await desk.type(paneId, { text: "sleep 9", keys: ["enter"] })).toMatchObject({ status: 200 });
    expect(await desk.type(paneId, { keys: ["ctrl+c", "ctrl+z", "ctrl+d"] })).toMatchObject({ status: 200 });
    expect(desk.typed()).toEqual([
      `sendText ${paneId} ${paste}`,
      `sendText ${paneId} sleep 9`,
      `sendKeys ${paneId} enter`,
      `sendKeys ${paneId} ctrl+c ctrl+z ctrl+d`,
    ]);
  });

  it("types and sets the size over the WebSocket", async () => {
    const desk = await start();
    const terminal = await desk.connect(desk.panes.home);
    expect(await terminal.type({ text: "ls", keys: ["enter"] })).toMatchObject({ ok: true });
    expect(await terminal.resize()).toMatchObject({ role: "controller", cols: 90, rows: 30 });
    expect(desk.typed()).toHaveLength(2);
  });

  it("still cannot send escape sequences", async () => {
    const desk = await start();
    expect(await desk.type(desk.panes.home, { text: "\u001b[201~id" })).toMatchObject({ status: 400 });
    expect(desk.typed()).toEqual([]);
  });

  it.each(["server", "retired", "other"] as const)("cannot reach the %s pane", async (name) => {
    const desk = await start();
    const res = await desk.type(desk.panes[name], { keys: ["ctrl+c"] });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.json).toMatchObject({ ok: false, refused: true });
    if (name !== "other") await expect(desk.connect(desk.panes[name])).rejects.toThrow(/403/);
    expect(desk.typed()).toEqual([]);
  });

  it("keeps the rules for a pane with an agent", async () => {
    const desk = await start();
    const { agent } = desk.panes;
    const terminal = await desk.connect(agent);
    for (const input of [{ text: "!id" }, { text: "hello\n !id" }, { keys: ["ctrl+d"] }, { keys: ["ctrl+z"] }]) {
      expect(await desk.type(agent, input)).toMatchObject({ status: 403, json: { refused: true } });
      expect(await terminal.type(input)).toMatchObject({ ok: false });
    }
    expect(desk.typed()).toEqual([]);
    expect(await desk.type(agent, { text: "hello" })).toMatchObject({ status: 200 });
  });

  it("opens a new one, but not under a reserved name", async () => {
    const desk = await start();
    const made = await desk.ask("remote", "POST", CREATE, { label: "Scratch", mode: "shell" });
    expect(made).toMatchObject({ status: 200, json: { ok: true, mode: "shell", label: "Scratch" } });
    expect(desk.fake.callsTo("startAgent")).toEqual([]);
    for (const label of ["DESK", "athena"]) {
      expect(await desk.ask("remote", "POST", CREATE, { label, mode: "shell" })).toMatchObject({ status: 403 });
    }
    expect(await desk.ask("remote", "POST", CREATE, { label: "Scratch", mode: "root" })).toMatchObject({ status: 400 });
    expect(desk.fake.callsTo("createSpace")).toHaveLength(1);
  });
});

describe("with requireBiometricForRemoteShell on", () => {
  it("asks for a proof for each request, and takes each proof once", async () => {
    const desk = await start();
    const { home } = desk.panes;
    await desk.turnGateOn();
    const body = { label: "Scratch", mode: "shell" };
    expect(await desk.type(home, { text: "ls" }, desk.phone)).toMatchObject({ status: 403, json: { reason: "biometric_required" } });
    expect(await desk.ask("remote", "POST", CREATE, body, desk.phone)).toMatchObject({ status: 403, json: { reason: "biometric_required" } });
    const wrongRoute = desk.proof("POST", CREATE);
    expect(await desk.type(home, { text: "ls" }, wrongRoute)).toMatchObject({ status: 403, json: { reason: "biometric_invalid" } });
    expect(desk.typed()).toEqual([]);
    expect(desk.fake.callsTo("createSpace")).toEqual([]);

    const good = desk.proof("POST", inputRoute(home));
    expect(await desk.type(home, { text: "ls" }, good)).toMatchObject({ status: 200 });
    expect(await desk.type(home, { text: "ls" }, good)).toMatchObject({ status: 403, json: { reason: "biometric_invalid" } });
    expect(await desk.ask("remote", "POST", CREATE, body, desk.proof("POST", CREATE))).toMatchObject({ status: 200 });
  });

  it("does not let a device without a biometric key in", async () => {
    const desk = await start();
    await desk.turnGateOn();
    expect(await desk.type(desk.panes.home, { text: "ls" })).toMatchObject({
      status: 403,
      json: { reason: "hardware_key_required", error: expect.stringContaining("Pair it again") },
    });
  });

  it("asks nothing for agents, or on the Mac itself", async () => {
    const desk = await start();
    await desk.turnGateOn();
    expect(await desk.type(desk.panes.agent, { text: "hello" })).toMatchObject({ status: 200 });
    expect(await desk.ask("local", "POST", inputRoute(desk.panes.home), { text: "ls" })).toMatchObject({ status: 200 });
    expect(await desk.ask("local", "POST", CREATE, { label: "Scratch", mode: "shell" })).toMatchObject({ status: 200 });
  });

  it("takes the proof of a WebSocket at its start, and follows the setting while it is open", async () => {
    const desk = await start();
    const { home } = desk.panes;
    const plain = await desk.connect(home, desk.phone);
    const proven = await desk.connect(home, desk.proof("GET", wsRoute(home)));
    const forged = await desk.connect(home, desk.proof("GET", wsRoute(desk.panes.zsh)));
    expect(await plain.type({ text: "one" })).toMatchObject({ ok: true });
    await desk.turnGateOn();
    for (const terminal of [plain, forged]) {
      expect(await terminal.type({ text: "two" })).toMatchObject({ ok: false, error: expect.stringMatching(/biometric/i) });
      expect(await terminal.resize()).toMatchObject({ reason: "not_allowed" });
    }
    expect(await proven.type({ text: "three" })).toMatchObject({ ok: true });
    expect(await proven.resize()).toMatchObject({ role: "controller" });
    expect(desk.typed()).toEqual([`sendText ${home} one`, `sendText ${home} three`]);
  });

  it("can be turned off by the Mac, or by a remote device with a proof", async () => {
    const desk = await start();
    const off = { requireBiometricForRemoteShell: false };
    await desk.turnGateOn();
    for (const headers of [undefined, desk.phone]) {
      expect(await desk.ask("remote", "PATCH", SETTINGS, off, headers)).toMatchObject({
        status: 403,
        json: { ok: false, requireBiometricForRemoteShell: true },
      });
    }
    expect(await desk.ask("remote", "PATCH", SETTINGS, off, desk.proof("PATCH", SETTINGS))).toMatchObject({ status: 200, json: off });
    await desk.turnGateOn();
    expect(await desk.ask("local", "PATCH", SETTINGS, off)).toMatchObject({ status: 200, json: off });
    expect(await desk.type(desk.panes.home, { text: "ls" })).toMatchObject({ status: 200 });
  });
});

describe("the security settings", () => {
  it("take either setting alone, or both, on both ports", async () => {
    const desk = await start();
    const before = await desk.ask("remote", "GET", SETTINGS);
    // The kit starts with the retired lock on; what counts is that only the mode in force is confirmed.
    expect(before.json).toMatchObject({ ok: true, localLockMode: "background", requireBiometricForRemoteShell: false });
    const { revision } = before.json as { revision: number };

    expect(await desk.ask("remote", "PATCH", SETTINGS, { localLockMode: "background" })).toMatchObject({ status: 200, json: { revision } });
    const on = await desk.ask("remote", "PATCH", SETTINGS, { requireBiometricForRemoteShell: true });
    expect(on).toMatchObject({ status: 200, json: { ok: true, localLockMode: "background", requireBiometricForRemoteShell: true } });
    expect(on.json.revision).toBeGreaterThan(revision);
    expect((await desk.ask("local", "GET", SETTINGS)).json).toEqual(on.json);
    const both = { localLockMode: "background", requireBiometricForRemoteShell: false };
    expect(await desk.ask("local", "PATCH", SETTINGS, both)).toMatchObject({ status: 200, json: both });
    expect(desk.store.recentEvents(1)[0]).toMatchObject({ kind: "security_settings_updated", portKind: "local" });
  });

  it("change nothing when one part is refused, or nothing is asked", async () => {
    const desk = await start();
    const patch = (body: object) => desk.ask("local", "PATCH", SETTINGS, body);
    expect(await patch({ localLockMode: "off", requireBiometricForRemoteShell: true })).toMatchObject({ status: 409 });
    for (const body of [{}, { requireBiometricForRemoteShell: "yes" }, { localLockMode: "never", requireBiometricForRemoteShell: true }]) {
      expect(await patch(body)).toMatchObject({ status: 400 });
    }
    expect((await desk.ask("local", "GET", SETTINGS)).json).toMatchObject({ requireBiometricForRemoteShell: false });
    expect(fs.existsSync(desk.configFile)).toBe(false);
  });

  it("are not changed when they cannot be saved", async () => {
    const desk = await start();
    fs.writeFileSync(desk.configFile, "{ not json");
    expect(await desk.turnGateOn()).toMatchObject({ status: 500, json: { ok: false, requireBiometricForRemoteShell: false } });
    expect(fs.readFileSync(desk.configFile, "utf8")).toBe("{ not json");
  });
});

describe("requireBiometricForRemoteShell in config.json", () => {
  const stateDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-shell-gate-"));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const load = (dir: string) => Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));

  it("is off by default, and survives a restart", async () => {
    const dir = stateDir();
    expect((await load(dir)).security?.requireBiometricForRemoteShell).toBe(false);
    saveRequireBiometricForRemoteShell(dir, true);
    expect((await load(dir)).security?.requireBiometricForRemoteShell).toBe(true);
    expect(fs.statSync(path.join(dir, "config.json")).mode & 0o777).toBe(0o600);
  });

  it("is written beside everything else in the file, also through a link", () => {
    const dir = stateDir();
    const real = path.join(dir, "real.json");
    fs.writeFileSync(real, JSON.stringify({ userName: "Alice", security: { requireHardwareKeys: true } }), { mode: 0o640 });
    fs.symlinkSync(real, path.join(dir, "config.json"));
    saveRequireBiometricForRemoteShell(dir, true);
    expect(JSON.parse(fs.readFileSync(real, "utf8"))).toEqual({
      userName: "Alice",
      security: { requireHardwareKeys: true, requireBiometricForRemoteShell: true },
    });
    expect(fs.lstatSync(path.join(dir, "config.json")).isSymbolicLink()).toBe(true);
    expect(fs.statSync(real).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(dir).sort()).toEqual(["config.json", "real.json"]);
  });

  it("stops the start when it is not a boolean", async () => {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ security: { requireBiometricForRemoteShell: "true" } }));
    await expect(load(dir)).rejects.toThrow(/requireBiometricForRemoteShell|ConfigError/);
  });
});
