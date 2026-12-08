import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  buildDeviceCookie,
  computeContextPct,
  createDeskV1DeviceLookup,
  createSqliteEventStore,
  formatForSpeech,
  GEMINI_4_NEON_CONTEXT_WINDOW,
  hashDeviceKey,
  hideCredentials,
  isLocalRecord,
  isPrivateLanUrl,
  isSafeGeminiWsUrl,
  loadConfig,
  makeSecurityGuard,
  readAgyStatusMap,
  readSecretFile,
  refuseControlChars,
  stripBidi,
  validateVoiceConfig,
} from "@desk-v2/server";

describe("SecurityGuard, config validation, privacy, and context window", () => {
  it("refuses literal api_key in config and non-loopback ws:// for Gemini", () => {
    const bad1 = Effect.runSync(Effect.either(validateVoiceConfig({ voice: { api_key: "sk-123" } })));
    expect(bad1._tag).toBe("Left");

    const bad2 = Effect.runSync(
      Effect.either(validateVoiceConfig({ voice: { gemini: { api_key: "AIza-secret" } } }))
    );
    expect(bad2._tag).toBe("Left");

    const badWs = Effect.runSync(
      Effect.either(validateVoiceConfig({ voice: { gemini: { wsUrl: "ws://example.com/live" } } }))
    );
    expect(badWs._tag).toBe("Left");

    const okLoopback = Effect.runSync(
      Effect.either(validateVoiceConfig({ voice: { gemini: { wsUrl: "ws://127.0.0.1:9999/live" } } }))
    );
    expect(okLoopback._tag).toBe("Right");
    expect(isSafeGeminiWsUrl("wss://generativelanguage.googleapis.com/ws")).toBe(true);
    expect(isSafeGeminiWsUrl("ws://192.168.1.20:8080/ws")).toBe(false);
  });

  it("restricts LAN worker URLs strictly to private LAN/tailnet and blocks link-local/public", () => {
    expect(isPrivateLanUrl("http://127.0.0.1:8771")).toBe(true);
    expect(isPrivateLanUrl("http://192.168.1.40:8771")).toBe(true);
    expect(isPrivateLanUrl(`http://${[100, 64, 12, 3].join(".")}:8771`)).toBe(true);
    expect(isPrivateLanUrl("http://host.example.ts.net:8771")).toBe(true);
    expect(isPrivateLanUrl("https://evil.example.com")).toBe(false);
    expect(isPrivateLanUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isPrivateLanUrl("http://8.8.8.8:8771")).toBe(false);
    expect(isPrivateLanUrl("http://0.0.0.0:8771")).toBe(false);
  });

  it("enforces owner-only 0600 file permissions for api_key_file", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-key-"));
    try {
      const badFile = path.join(tmp, "wide.key");
      fs.writeFileSync(badFile, "secret-key\n", { mode: 0o644 });
      fs.chmodSync(badFile, 0o644);
      expect(() => readSecretFile(badFile)).toThrow(/0600/);

      const goodFile = path.join(tmp, "strict.key");
      fs.writeFileSync(goodFile, "secret-key-ok\n", { mode: 0o600 });
      fs.chmodSync(goodFile, 0o600);
      expect(readSecretFile(goodFile)).toBe("secret-key-ok");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces Tailscale HTTPS guard, Funnel refusal, Secure cookie, and WS ticket subprotocol", () => {
    const store = createSqliteEventStore(":memory:");
    const rawDeviceKey = crypto.randomBytes(24).toString("hex");
    store.upsertDevice("dev-iphone", "iPhone", rawDeviceKey, Date.now() + 86_400_000);

    const guard = makeSecurityGuard({
      localPort: 8775,
      devOrigins: ["http://127.0.0.1:5175"],
      tailnet: {
        enabled: true,
        port: 8776,
        host: "desk.example.ts.net",
        https: true,
        logins: ["owner@example.com"],
        deviceDays: 30,
      },
    });

    const baseRemoteHeaders = {
      host: "desk.example.ts.net",
      origin: "https://desk.example.ts.net",
      "tailscale-user-login": "owner@example.com",
      cookie: `desk_v2=${rawDeviceKey}`,
    };

    // Valid remote HTTPS HTTP request succeeds
    const okHttp = Effect.runSync(
      Effect.either(guard.checkHttp("remote", "GET", "/api/snapshot", baseRemoteHeaders, store))
    );
    expect(okHttp._tag).toBe("Right");
    if (okHttp._tag === "Right") {
      expect(okHttp.right.isHttps).toBe(true);
      expect(okHttp.right.deviceId).toBe("dev-iphone");
    }

    // DNS rebinding Host attack refused on local HTTP GET and WS upgrade (HIGH Opus fix)
    const dnsRebindGet = Effect.runSync(
      Effect.either(guard.checkHttp("local", "GET", "/api/snapshot", { host: "evil.example:8775" }))
    );
    expect(dnsRebindGet._tag).toBe("Left");

    const okLocalGet = Effect.runSync(
      Effect.either(guard.checkHttp("local", "GET", "/api/snapshot", { host: "127.0.0.1:8775" }))
    );
    expect(okLocalGet._tag).toBe("Right");

    // Local POST mutation without Origin header is refused (MEDIUM Opus fix)
    const localPostNoOrigin = Effect.runSync(
      Effect.either(guard.checkHttp("local", "POST", "/api/send", { host: "127.0.0.1:8775" }))
    );
    expect(localPostNoOrigin._tag).toBe("Left");

    const localPostWithOrigin = Effect.runSync(
      Effect.either(
        guard.checkHttp("local", "POST", "/api/send", {
          host: "127.0.0.1:8775",
          origin: "http://127.0.0.1:8775",
        })
      )
    );
    expect(localPostWithOrigin._tag).toBe("Right");

    // Funnel request hard-refused on both remote and local
    const funnelRemote = Effect.runSync(
      Effect.either(
        guard.checkHttp(
          "remote",
          "GET",
          "/api/snapshot",
          { ...baseRemoteHeaders, "tailscale-funnel-request": "?1" },
          store
        )
      )
    );
    expect(funnelRemote._tag).toBe("Left");

    const funnelLocal = Effect.runSync(
      Effect.either(guard.checkHttp("local", "GET", "/api/snapshot", { "tailscale-funnel-request": "?1" }))
    );
    expect(funnelLocal._tag).toBe("Left");

    // HTTP origin refused when tailnet.https is true
    const httpOrigin = Effect.runSync(
      Effect.either(
        guard.checkHttp(
          "remote",
          "GET",
          "/api/snapshot",
          { ...baseRemoteHeaders, origin: "http://desk.example.ts.net" },
          store
        )
      )
    );
    expect(httpOrigin._tag).toBe("Left");

    // X-Desk-Token refused on remote port
    const leakedToken = Effect.runSync(
      Effect.either(
        guard.checkHttp(
          "remote",
          "GET",
          "/api/snapshot",
          { ...baseRemoteHeaders, "x-desk-token": "page-secret" },
          store
        )
      )
    );
    expect(leakedToken._tag).toBe("Left");

    // WebSocket upgrade requires exact Origin (never absent) and single-use ticket
    const ticket = crypto.randomBytes(24).toString("hex");
    const wsHeaders = {
      ...baseRemoteHeaders,
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-protocol": `desk-voice-v1, desk-ticket-${ticket}`,
    };
    const okWs = Effect.runSync(Effect.either(guard.checkWsUpgrade("remote", "/api/voicews", wsHeaders, true, store)));
    expect(okWs._tag).toBe("Right");
    if (okWs._tag === "Right") expect(okWs.right.wsTicket).toBe(ticket);

    // Absent Origin on local WS is refused (CSWSH defense)
    const noOriginLocalWs = Effect.runSync(
      Effect.either(
        guard.checkWsUpgrade(
          "local",
          "/api/voicews",
          {
            host: "127.0.0.1:8775",
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-version": "13",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-protocol": `desk-voice-v1, desk-ticket-${ticket}`,
          },
          true
        )
      )
    );
    expect(noOriginLocalWs._tag).toBe("Left");

    // DNS rebinding Host on local WS is refused (HIGH Opus fix)
    const badHostLocalWs = Effect.runSync(
      Effect.either(
        guard.checkWsUpgrade(
          "local",
          "/api/voicews",
          {
            host: "evil.example:8775",
            origin: "http://127.0.0.1:8775",
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-version": "13",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-protocol": `desk-voice-v1, desk-ticket-${ticket}`,
          },
          true
        )
      )
    );
    expect(badHostLocalWs._tag).toBe("Left");

    // Secure cookie flag preserved on HTTPS
    expect(buildDeviceCookie(rawDeviceKey, true)).toContain("; HttpOnly; SameSite=Strict; Secure");
    expect(buildDeviceCookie(rawDeviceKey, false)).not.toContain("; Secure");

    store.close();
  });

  it("hides credentials, strips bidi controls, refuses terminal escapes, and treats missing local as private", () => {
    expect(hideCredentials("Bearer abcdefghijklmnopqrstuvwxyz123456")).toContain("[secret hidden]");
    expect(hideCredentials(`key=${["sk", "proj", "1234567890abcdefghijklmnop"].join("-")}`)).toBe("key=[secret hidden]");
    expect(stripBidi("safe\u202Eevil")).toBe("safeevil");
    expect(refuseControlChars("hello\x1b[31mred")).toContain("U+001B");
    expect(refuseControlChars("line1\n\tline2")).toBeNull();
    expect(isLocalRecord({})).toBe(true);
    expect(isLocalRecord({ local: true })).toBe(true);
    expect(isLocalRecord({ local: false })).toBe(false);
    expect(formatForSpeech("Here is code:\n```ts\nconst x = 1;\n```\nDone.")).toContain("See the code block on screen.");
  });

  it("never expires idle agy-status files after 120s and uses 1,000,000-token Neon fallback window", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-agy-"));
    try {
      const agyDir = path.join(tmp, "agy-status");
      fs.mkdirSync(agyDir, { recursive: true });
      const threeHoursAgo = Math.floor(Date.now() / 1000) - 3 * 3600;
      fs.writeFileSync(
        path.join(agyDir, "w20_p36.json"),
        JSON.stringify({
          pane_id: "w2B:p4A",
          model: "Gemini 4 Neon (XHigh)",
          ctx_pct: 39,
          updated_at: threeHoursAgo,
        })
      );
      fs.writeFileSync(
        path.join(agyDir, "w20_p37.json"),
        JSON.stringify({
          pane_id: "w2B:p4B",
          model: "Gemini 4 Neon (High)",
          ctx_tokens: 350_000,
          updated_at: threeHoursAgo,
        })
      );
      const map = readAgyStatusMap(tmp);
      expect(map.get("w2B:p4A")?.ctxPct).toBe(39);
      // 350,000 / 1,000,000 = 35% (NOT 68% from legacy 512,000 window)
      expect(GEMINI_4_NEON_CONTEXT_WINDOW).toBe(1_000_000);
      expect(map.get("w2B:p4B")?.ctxPct).toBe(35);
      expect(computeContextPct({ model: "Gemini 4 Neon", tokens: 500_000 }, "agy")).toBe(50);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports already-paired Desk v1 devices.json cookies, same-origin remote GET without Origin, and tailnet inheritance", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-v1dev-"));
    try {
      const v1Dir = path.join(tmp, "v1");
      const v2Dir = path.join(tmp, "v2");
      fs.mkdirSync(path.join(v1Dir, "web"), { recursive: true });
      fs.writeFileSync(
        path.join(v1Dir, "config.json"),
        JSON.stringify({
          tailnet: {
            enabled: true,
            port: 8766,
            host: "desk.example.ts.net",
            logins: ["owner@example.com"],
            device_days: 30,
          },
        })
      );
      const rawV1Key = crypto.randomBytes(24).toString("base64url");
      const devFile = path.join(v1Dir, "web", "devices.json");
      fs.writeFileSync(
        devFile,
        JSON.stringify({
          devices: [
            {
              id: "v1-iphone",
              label: "My iPhone",
              sha256: hashDeviceKey(rawV1Key),
              created: Math.floor(Date.now() / 1000) - 3600,
              expires: Math.floor(Date.now() / 1000) + 86400,
              last_used: null,
            },
          ],
        }),
        { mode: 0o600 }
      );
      fs.chmodSync(devFile, 0o600);

      // Inherits tailnet config from ~/.desk/config.json when ~/.desk-v2/config.json is absent
      const cfg = await Effect.runPromise(loadConfig({ stateDir: v2Dir, deskV1StateDir: v1Dir }));
      expect(cfg.tailnet.enabled).toBe(true);
      expect(cfg.tailnet.port).toBe(8766);
      expect(cfg.tailnet.host).toBe("desk.example.ts.net");
      expect(cfg.tailnet.https).toBe(false);
      expect(cfg.tailnet.logins).toEqual(["owner@example.com"]);

      // Partial ~/.desk-v2/config.json tailnet override (https: true) merges over inherited v1 fields
      fs.mkdirSync(v2Dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(v2Dir, "config.json"),
        JSON.stringify({ tailnet: { https: true }, voice: { enabled: true, engine: "gemini_live" } }),
        { mode: 0o600 }
      );
      const cfgHttps = await Effect.runPromise(loadConfig({ stateDir: v2Dir, deskV1StateDir: v1Dir }));
      expect(cfgHttps.tailnet.enabled).toBe(true);
      expect(cfgHttps.tailnet.https).toBe(true);
      expect(cfgHttps.tailnet.host).toBe("desk.example.ts.net");
      expect(cfgHttps.tailnet.logins).toEqual(["owner@example.com"]);
      expect(cfgHttps.voice.engine).toBe("gemini_live");

      const store = createSqliteEventStore(":memory:");
      const lookup = createDeskV1DeviceLookup(v1Dir, store);
      const guard = makeSecurityGuard({ localPort: 8765, devOrigins: [], tailnet: cfg.tailnet });

      // Remote GET /api/snapshot with Desk v1 `desk=` cookie and absent Origin (same-origin Safari GET) succeeds!
      const okGetNoOrigin = Effect.runSync(
        Effect.either(
          guard.checkHttp(
            "remote",
            "GET",
            "/api/snapshot",
            {
              host: "desk.example.ts.net",
              "tailscale-user-login": "owner@example.com",
              cookie: `desk=${rawV1Key}`,
            },
            lookup
          )
        )
      );
      expect(okGetNoOrigin._tag).toBe("Right");
      if (okGetNoOrigin._tag === "Right") {
        expect(okGetNoOrigin.right.deviceId).toBe("v1-iphone");
      }

      // Remote POST /api/send without Origin MUST still be refused (CSRF defense)!
      const badPostNoOrigin = Effect.runSync(
        Effect.either(
          guard.checkHttp(
            "remote",
            "POST",
            "/api/send",
            {
              host: "desk.example.ts.net",
              "tailscale-user-login": "owner@example.com",
              cookie: `desk=${rawV1Key}`,
            },
            lookup
          )
        )
      );
      expect(badPostNoOrigin._tag).toBe("Left");

      // Duplicate `desk` cookies MUST be refused!
      const dupCookie = Effect.runSync(
        Effect.either(
          guard.checkHttp(
            "remote",
            "GET",
            "/api/snapshot",
            {
              host: "desk.example.ts.net",
              "tailscale-user-login": "owner@example.com",
              cookie: `desk=${rawV1Key}; desk=other`,
            },
            lookup
          )
        )
      );
      expect(dupCookie._tag).toBe("Left");

      store.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
