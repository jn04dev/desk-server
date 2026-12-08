import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  buildDemoFixture,
  createDeskServer,
  createMacReleaseService,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskServerHandle,
} from "@desk-v2/server";
import { resolvePermissionInput } from "../packages/server/src/adapters/permissionKeys.js";
import { hasRemoteShellEscape } from "../packages/server/src/privacy.js";
import { checkRemoteTerminalInputPolicy } from "../packages/server/src/http/terminalRoutes.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  delete process.env.DESK_DEV_ORIGINS;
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
  bodyObj?: unknown
): Promise<{ status: number; json: unknown; headers: http.IncomingHttpHeaders }> {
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
            ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text), headers: res.headers });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: text, headers: res.headers });
          }
        });
      }
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe("Wave 1 Ash Security Hardening (S2, S5, S7, S10, S11, I1)", () => {
  it("S2: blocks shell-escape '!' on any line including after CR, LF, CRLF, or Unicode line separators", () => {
    expect(hasRemoteShellEscape("!ls")).toBe(true);
    expect(hasRemoteShellEscape("   !rm -rf /")).toBe(true);
    expect(hasRemoteShellEscape("x\r!whoami")).toBe(true);
    expect(hasRemoteShellEscape("x\n!whoami")).toBe(true);
    expect(hasRemoteShellEscape("x\r\n  !whoami")).toBe(true);
    expect(hasRemoteShellEscape("x\u2028!whoami")).toBe(true);
    expect(hasRemoteShellEscape("hello\nworld")).toBe(false);
    expect(hasRemoteShellEscape("say hello!")).toBe(false);

    const fixture = buildDemoFixture();
    const publicSpace = fixture.spaces.find((s) => !s.local)!;
    const paneId = publicSpace.primaryPaneId!;
    expect(checkRemoteTerminalInputPolicy(publicSpace, paneId, "x\r!id", [])).toContain("Shell-escape");
    expect(checkRemoteTerminalInputPolicy(publicSpace, paneId, "x\n  !id", [])).toContain("Shell-escape");
    expect(checkRemoteTerminalInputPolicy(publicSpace, paneId, "line1\nline2", [])).toBeNull();

    // Also blocked in resolvePermissionInput on remote port
    const ynPrompt = "Proceed? [y/N]";
    expect(resolvePermissionInput({ responseText: "ok\r!id", visibleText: ynPrompt, remotePort: true }).ok).toBe(false);
  });

  it("S5: fails closed with cannot_identify_allow_option instead of bare Enter when allow option cannot be identified", () => {
    // Prompt header visible, but no parseable allow option lines
    const unparseablePrompt = "Do you want to proceed?\n(options cut off or obscured)\nEsc to cancel";
    const res1 = resolvePermissionInput({ responseText: "allow_once", visibleText: unparseablePrompt, agent: "agy" });
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.reason).toBe("cannot_identify_allow_option");
    }

    // Numbered menu where option 1 is NOT an allow option (e.g. Edit / Deny only)
    const noAllowNumbered = [
      "Do you want to proceed?",
      "❯ 1. Always allow globally",
      "  2. Edit command",
      "  3. Deny",
    ].join("\n");
    const res2 = resolvePermissionInput({ responseText: "allow", visibleText: noAllowNumbered, agent: "claude" });
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.reason).toBe("cannot_identify_allow_option");
    }

    // Deny still keeps safe esc fallback
    const denyRes = resolvePermissionInput({ responseText: "deny", visibleText: unparseablePrompt, agent: "agy" });
    expect(denyRes).toEqual({ ok: true, mode: "tui_deny", text: "", keys: ["esc"] });

    // Unhighlighted numbered menu with clear allow option sends explicit digit, not blind Enter
    const unhighlightedNumbered = ["Do you want to proceed?", "  1. Allow once", "  2. Deny"].join("\n");
    expect(resolvePermissionInput({ responseText: "allow_once", visibleText: unhighlightedNumbered, agent: "codex" })).toEqual({
      ok: true,
      mode: "tui_allow_once",
      text: "",
      keys: ["1"],
    });
  });

  it("S10: disables dev origin port 5175 by default and enables it only with DESK_DEV_ORIGINS=1 or config.devOrigins=true", async () => {
    const dir = makeTempDir("desk-s10-");
    const cfgDefault = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
    expect(cfgDefault.devOrigins).toEqual([]);

    const guardDefault = makeSecurityGuard({
      localPort: 8765,
      devOrigins: cfgDefault.devOrigins,
      tailnet: cfgDefault.tailnet,
    });
    const blocked = await Effect.runPromise(
      guardDefault
        .checkHttp("local", "POST", "/api/send", { host: "127.0.0.1:8765", origin: "http://127.0.0.1:5175" })
        .pipe(Effect.either)
    );
    expect(blocked._tag).toBe("Left");

    process.env.DESK_DEV_ORIGINS = "1";
    const cfgEnv = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
    expect(cfgEnv.devOrigins).toContain("http://127.0.0.1:5175");
    delete process.env.DESK_DEV_ORIGINS;

    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ devOrigins: true }));
    const cfgJson = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
    expect(cfgJson.devOrigins).toContain("http://localhost:5175");
  });

  it("S7 + S11 + I1 + S2 HTTP/WS: enforces device credential on remote, logs attributed audit events with redaction, and preserves Mac release signature fields", async () => {
    const dir = makeTempDir("desk-wave1-");
    const dbPath = path.join(dir, "desk.sqlite");

    // Pre-create a legacy events table without device_id / port_kind to verify idempotent migration
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        space_key TEXT,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    legacyDb.close();

    const store = createSqliteEventStore(dbPath);
    cleanups.push(() => store.close());

    const releaseDir = path.join(dir, "releases", "mac");
    fs.mkdirSync(releaseDir, { recursive: true });
    const zipBytes = Buffer.from("fake-signed-mac-release-zip-bytes");
    const manifest = {
      version: "1.2.0",
      build: 25,
      bundleId: "dev.jn04.desk.mac",
      minOsVersion: "15.0",
      arch: ["arm64", "x86_64"],
      filename: "Desk-macOS-universal.zip",
      sha256: crypto.createHash("sha256").update(zipBytes).digest("hex"),
      sizeBytes: zipBytes.length,
      publishedAt: "2026-12-03T18:00:00Z",
      notes: "Signed updater build",
      signature: "A".repeat(86) + "==",
      keyId: "desk-mac-ed25519-v1",
      signedAt: "2026-12-03T18:00:01Z",
    };
    fs.writeFileSync(path.join(releaseDir, manifest.filename), zipBytes);
    fs.writeFileSync(path.join(releaseDir, "latest.json"), JSON.stringify(manifest, null, 2));

    const baseFixture = buildDemoFixture();
    const publicSpace = baseFixture.spaces.find((s) => !s.local && !s.isAthena && s.primaryPaneId)!;
    const rawPrivateSpace =
      baseFixture.spaces.find((s) => s.local && s.primaryPaneId) ??
      baseFixture.spaces.find((s) => s.spaceKey !== publicSpace.spaceKey && !s.isAthena && s.primaryPaneId)!;
    const fixture = {
      ...baseFixture,
      spaces: baseFixture.spaces.map((s) =>
        s.spaceKey === rawPrivateSpace.spaceKey
          ? {
              ...s,
              local: true,
              status: "idle" as const,
              blockedCount: 0,
              panes: s.panes.map((p) => ({ ...p, local: true, status: "idle" as const })),
            }
          : s
      ),
      permissions: baseFixture.permissions.filter((p) => p.spaceKey !== rawPrivateSpace.spaceKey),
    };
    const privateSpace = fixture.spaces.find((s) => s.spaceKey === rawPrivateSpace.spaceKey)!;
    const publicPaneId = publicSpace.primaryPaneId!;
    const privatePaneId = privateSpace.primaryPaneId!;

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
        releases: { macDir: releaseDir },
        security: { requireHardwareKeys: false, localLockMode: "background" },
      })
    );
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
    const macReleases = createMacReleaseService(releaseDir);

    const localSrv: DeskServerHandle = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice, macReleases },
      { portKind: "local", pollMs: 0 }
    );
    const remoteSrv: DeskServerHandle = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice, macReleases },
      { portKind: "remote", pollMs: 0 }
    );
    cleanups.push(() => localSrv.close());
    cleanups.push(() => remoteSrv.close());

    await localSrv.refreshSnapshot();
    await remoteSrv.refreshSnapshot();
    const localPort = await listenServer(localSrv.server);
    const remotePort = await listenServer(remoteSrv.server);

    const localHeaders = {
      Host: `127.0.0.1:${localPort}`,
      Origin: `http://127.0.0.1:${localPort}`,
    };

    // I1: Mac release endpoint preserves Ed25519 signature fields verbatim
    const relRes = await rawHttpRequest(localPort, "GET", "/api/releases/mac/latest", localHeaders);
    expect(relRes.status).toBe(200);
    const relJson = relRes.json as { available: boolean; release: Record<string, unknown> };
    expect(relJson.available).toBe(true);
    expect(relJson.release.signature).toBe(manifest.signature);
    expect(relJson.release.keyId).toBe(manifest.keyId);
    expect(relJson.release.signedAt).toBe(manifest.signedAt);

    // S7: Remote snapshot & mutations reject Tailscale-User-Login alone without paired device credential
    const unpairedSnap = await rawHttpRequest(remotePort, "GET", "/api/snapshot", {
      Host: "desk.example.ts.net",
      "Tailscale-User-Login": "alice@example.com",
    });
    expect(unpairedSnap.status).toBe(403);
    const unpairedHealthPost = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/health",
      {
        Host: "desk.example.ts.net",
        Origin: "https://desk.example.ts.net",
        "Tailscale-User-Login": "alice@example.com",
      },
      {}
    );
    expect(unpairedHealthPost.status).toBe(403);

    // Pair a native device
    const pairRes = await rawHttpRequest(localPort, "POST", "/api/devices/pair", localHeaders, { label: "Test iPhone" });
    expect(pairRes.status).toBe(200);
    const code = (pairRes.json as { code: string }).code;
    const claimRes = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/claim",
      { Host: "desk.example.ts.net", "Tailscale-User-Login": "alice@example.com" },
      { code, returnToken: true }
    );
    expect(claimRes.status).toBe(200);
    const claimJson = claimRes.json as { device: { id: string }; token: string; localUnlockSecret: string };
    const remoteAuthHeaders = {
      Host: "desk.example.ts.net",
      "Tailscale-User-Login": "alice@example.com",
      Authorization: `Bearer ${claimJson.token}`,
    };

    // S2 over HTTP & WS: multi-line !cmd refused remotely
    const badTerm = await rawHttpRequest(
      remotePort,
      "POST",
      `/api/terminal/${encodeURIComponent(publicPaneId)}/input`,
      remoteAuthHeaders,
      { text: "ok\r!id", requestId: "s2-http-1" }
    );
    expect(badTerm.status).toBe(403);

    const wsResult = await new Promise<{ ok: boolean; error?: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${remotePort}/api/terminal/${encodeURIComponent(publicPaneId)}/ws`, {
        headers: remoteAuthHeaders,
      });
      ws.on("error", reject);
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "input", text: "ok\n  !whoami", requestId: "s2-ws-1" }));
      });
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString()) as { type: string; ok?: boolean; error?: string };
        if (msg.type === "input_result") {
          ws.close();
          resolve({ ok: Boolean(msg.ok), error: msg.error });
        }
      });
    });
    expect(wsResult.ok).toBe(false);
    expect(wsResult.error).toContain("Shell-escape");

    // S11: Execute local private prompt + remote public terminal input + remote space create/close
    const privSend = await rawHttpRequest(localPort, "POST", "/api/send", localHeaders, {
      paneId: privatePaneId,
      text: "Check private payroll notes",
      requestId: "audit-send-priv-1",
    });
    expect(privSend.status).toBe(200);

    const remTerm = await rawHttpRequest(
      remotePort,
      "POST",
      `/api/terminal/${encodeURIComponent(publicPaneId)}/input`,
      remoteAuthHeaders,
      { text: "echo hi", requestId: "audit-term-rem-1" }
    );
    expect(remTerm.status).toBe(200);

    const remSpaceCreate = await rawHttpRequest(remotePort, "POST", "/api/spaces/create", remoteAuthHeaders, {
      label: "AUDIT TEST",
      cwd: os.homedir(),
    });
    expect(remSpaceCreate.status).toBe(200);

    // Local GET /api/audit-log sees unredacted entries with deviceId & portKind
    const localAudit = await rawHttpRequest(localPort, "GET", "/api/audit-log?limit=50", localHeaders);
    expect(localAudit.status).toBe(200);
    const localEvents = (localAudit.json as { ok: boolean; events: Array<Record<string, unknown>> }).events;
    const termEv = localEvents.find((e) => e.kind === "terminal_input");
    expect(termEv).toBeDefined();
    expect(termEv?.deviceId).toBe(claimJson.device.id);
    expect(termEv?.portKind).toBe("remote");
    const privEv = localEvents.find((e) => e.kind === "send" && e.spaceKey === privateSpace.spaceKey);
    expect(privEv).toBeDefined();
    expect(privEv?.portKind).toBe("local");
    expect(privEv?.redacted).toBeUndefined();

    // Remote GET /api/audit-log WITHOUT local unlock redacts private Space actions
    const remoteAudit = await rawHttpRequest(remotePort, "GET", "/api/audit-log?limit=50", remoteAuthHeaders);
    expect(remoteAudit.status).toBe(200);
    const remoteEvents = (remoteAudit.json as { ok: boolean; events: Array<Record<string, unknown>> }).events;
    const redactedPriv = remoteEvents.find((e) => e.id === privEv?.id);
    expect(redactedPriv?.redacted).toBe(true);
    expect(redactedPriv?.spaceKey).toBeNull();
    expect(String(redactedPriv?.summary)).toContain("redacted");

    // Astra HIGH #4: Even if a new public Space later reuses the former private Space's label/spaceKey,
    // historical events recorded while private MUST stay redacted on locked remote views!
    const curSnap = localSrv.getSnapshot();
    const flippedSnap = {
      ...curSnap,
      spaces: curSnap.spaces.map((s) =>
        s.spaceKey === privateSpace.spaceKey
          ? { ...s, local: false, panes: s.panes.map((p) => ({ ...p, local: false })) }
          : s
      ),
    };
    remoteSrv.pushExternalSnapshot(flippedSnap);
    const remoteAuditAfterReuse = await rawHttpRequest(remotePort, "GET", "/api/audit-log?limit=50", remoteAuthHeaders);
    expect(remoteAuditAfterReuse.status).toBe(200);
    const reusedEvents = (remoteAuditAfterReuse.json as { ok: boolean; events: Array<Record<string, unknown>> }).events;
    const stillRedacted = reusedEvents.find((e) => e.id === privEv?.id);
    expect(stillRedacted?.redacted).toBe(true);
    expect(stillRedacted?.spaceKey).toBeNull();
    // Public Space remote event remains visible
    const visibleRemTerm = remoteEvents.find((e) => e.id === termEv?.id);
    expect(visibleRemTerm?.redacted).toBeUndefined();
    expect(visibleRemTerm?.deviceId).toBe(claimJson.device.id);
  });
});
