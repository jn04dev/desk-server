import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { DeskSnapshot, FleetTelemetry } from "@desk-v2/schema";
import {
  buildDemoFixture,
  computeTechStats,
  createDeskServer,
  createSqliteEventStore,
  deriveDeterministicDeviceUuid,
  deriveRoutingUrlFromEndpoint,
  makeAskJakeAdapter,
  makeFleetTelemetryAdapter,
  makeHerdrAdapter,
  makeLicensePoolAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeTokenLedger30dAdapter,
  makeVoiceService,
  parseLicensePoolResponse,
  readTokenSummary30d,
  redactSnapshotForRemote,
  sanitizeLicenseAccountLabel,
  scanLiveAgyDayTokensStreamingAsync,
  type DeskConfig,
  type LicensePoolFetch,
} from "@desk-v2/server";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writePrivateRouterFixture(
  rootDir: string,
  opts: {
    readonly endpoint?: string;
    readonly token?: string;
    readonly deviceId?: string;
    readonly tokenMode?: number;
    readonly configMode?: number;
    readonly dirMode?: number;
  } = {}
): string {
  const routerDir = path.join(rootDir, ".config", "license-router");
  fs.mkdirSync(routerDir, { recursive: true, mode: 0o700 });
  const cfgPath = path.join(routerDir, "config.json");
  const tokPath = path.join(routerDir, "token");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 1,
      endpoint: opts.endpoint ?? "https://licenses.example.com/licenses/inference",
      binaries: { claude: "/opt/homebrew/bin/claude" },
    }),
    { mode: 0o600 }
  );
  fs.chmodSync(cfgPath, opts.configMode ?? 0o600);
  fs.writeFileSync(
    tokPath,
    opts.token ?? "lpt_0123456789abcdef0123456789abcdef0123456789abcdef",
    { mode: 0o600 }
  );
  fs.chmodSync(tokPath, opts.tokenMode ?? 0o600);
  if (opts.deviceId) {
    const devPath = path.join(routerDir, "device.json");
    fs.writeFileSync(devPath, JSON.stringify({ version: 1, id: opts.deviceId, name: "mac-test" }), { mode: 0o600 });
    fs.chmodSync(devPath, 0o600);
  }
  fs.chmodSync(routerDir, opts.dirMode ?? 0o700);
  return routerDir;
}

function jsonFetchResponse(status: number, body: unknown): ReturnType<LicensePoolFetch> {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const bytes = Buffer.from(raw, "utf8");
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
}

describe("License Pool adapter", () => {
  it("derives routing URL and safe local-part labels without exposing email domains", () => {
    expect(deriveRoutingUrlFromEndpoint("https://licenses.example.com/licenses/inference")).toBe(
      "https://licenses.example.com/licenses/api/pool/routing?view=device"
    );
    expect(() => deriveRoutingUrlFromEndpoint("http://licenses.example.com/licenses/inference")).toThrow();
    expect(() => deriveRoutingUrlFromEndpoint("https://licenses.example.com/wrong")).toThrow();

    expect(sanitizeLicenseAccountLabel("alice.dev@example.com", "acct-123456789")).toBe("alice.dev");
    expect(sanitizeLicenseAccountLabel("   @secret.com", "abcdef123456")).toBe("acct-abcdef12");
    expect(sanitizeLicenseAccountLabel(null, "xyz987654321")).toBe("acct-xyz98765");

    const id1 = deriveDeterministicDeviceUuid("desk-v2-license-device:mac1:/Users/alice");
    const id2 = deriveDeterministicDeviceUuid("desk-v2-license-device:mac1:/Users/alice");
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("parses all three providers cleanly and strips full emails and tokens from all fields", () => {
    const parsed = parseLicensePoolResponse(
      {
        version: 1,
        deviceId: "11111111-1111-4111-8111-111111111111",
        providers: [
          {
            provider: "google",
            selection: { mode: "automatic", revision: 3 },
            accounts: [
              {
                accountId: "g-1",
                email: "ops-neon@example.com",
                plan_label: "pro",
                ready: true,
                reason: null,
                subscriptionState: "active",
                subscriptionExpiresAt: "2027-01-01T00:00:00Z",
                cappedModels: ["opus"],
                usage: {
                  fiveHourPercentUsed: 42.6,
                  fiveHourResetsAt: "2026-11-30T23:00:00Z",
                  weeklyPercentUsed: 18,
                  weeklyResetsAt: "2026-12-06T00:00:00Z",
                  modelPercentUsed: 75,
                  modelResetsAt: "2026-12-01T00:00:00Z",
                  bankedResetCount: 2,
                  observedAt: "2026-11-30T19:00:00Z",
                  stale: false,
                },
              },
            ],
          },
          {
            provider: "anthropic",
            selection: { mode: "manual", revision: 5 },
            accounts: [
              {
                accountId: "a-1",
                email: "alice@example.com",
                planLabel: "max",
                ready: false,
                reason: "Cooling for alice@example.com with Bearer secret_token_1234567890",
                usage: { fiveHourPercentUsed: 100, weeklyPercentUsed: 88, stale: true },
              },
              {
                accountId: "a-2",
                email: "bob@example.com",
                planLabel: "team",
                ready: true,
                usage: { fiveHourPercentUsed: 15, weeklyPercentUsed: 20, stale: false },
              },
            ],
          },
          {
            provider: "openai",
            selection: { mode: "automatic", revision: 1 },
            accounts: [],
          },
        ],
      },
      1_764_500_000_000
    );

    expect(parsed.error).toBeNull();
    expect(parsed.providers.map((p) => p.provider)).toEqual(["anthropic", "openai", "google"]);

    const anth = parsed.providers[0]!;
    expect(anth.displayName).toBe("Claude");
    expect(anth.mode).toBe("manual");
    expect(anth.readyCount).toBe(1);
    expect(anth.totalCount).toBe(2);
    expect(anth.accounts[0]?.label).toBe("alice");
    expect(anth.accounts[0]?.planLabel).toBe("Max");
    expect(anth.accounts[0]?.reason).not.toContain("@");
    expect(anth.accounts[0]?.reason).not.toContain("secret_token_1234567890");
    expect(anth.accounts[0]?.stale).toBe(true);

    const goog = parsed.providers[2]!;
    expect(goog.displayName).toBe("Antigravity");
    expect(goog.accounts[0]?.label).toBe("ops-neon");
    expect(goog.accounts[0]?.planLabel).toBe("Pro");
    expect(goog.accounts[0]?.fiveHourPct).toBe(43);
    expect(goog.accounts[0]?.modelPct).toBe(75);
    expect(goog.accounts[0]?.bankedResetCount).toBe(2);
    expect(goog.accounts[0]?.cappedModels).toEqual(["opus"]);
    expect(goog.accounts[0]?.subscriptionState).toBe("active");
    expect(JSON.stringify(parsed)).not.toContain("@");
  });

  it("normalizes antigravity and gemini aliases (case-insensitive) to google / Antigravity and merges duplicate alias rows", () => {
    for (const alias of ["antigravity", "Antigravity", "GEMINI", " gemini ", "GOOGLE"]) {
      const parsed = parseLicensePoolResponse(
        {
          version: 1,
          providers: [
            {
              provider: alias,
              selection: { mode: "automatic" },
              accounts: [
                {
                  accountId: `acct-${alias.trim().toLowerCase()}`,
                  email: "neon-pool@example.com",
                  planLabel: "pro",
                  ready: true,
                  usage: { fiveHourPercentUsed: 12, weeklyPercentUsed: 22 },
                },
              ],
            },
          ],
        },
        1_764_500_000_000
      );

      expect(parsed.error).toBeNull();
      expect(parsed.providers).toHaveLength(1);
      const goog = parsed.providers[0]!;
      expect(goog.provider).toBe("google");
      expect(goog.displayName).toBe("Antigravity");
      expect(goog.mode).toBe("automatic");
      expect(goog.readyCount).toBe(1);
      expect(goog.totalCount).toBe(1);
      expect(goog.accounts[0]?.label).toBe("neon-pool");
    }

    // Duplicate aliases in one payload merge accounts cleanly without duplicate accountIds
    const merged = parseLicensePoolResponse(
      {
        version: 1,
        providers: [
          {
            provider: "google",
            selection: { mode: "automatic" },
            accounts: [{ accountId: "g-1", email: "a@example.com", ready: true }],
          },
          {
            provider: "antigravity",
            selection: { mode: "manual" },
            accounts: [
              { accountId: "g-1", email: "a@example.com", ready: true },
              { accountId: "g-2", email: "b@example.com", ready: false, reason: "cooling" },
            ],
          },
        ],
      },
      1_764_500_000_000
    );
    expect(merged.providers).toHaveLength(1);
    expect(merged.providers[0]?.provider).toBe("google");
    expect(merged.providers[0]?.readyCount).toBe(1);
    expect(merged.providers[0]?.totalCount).toBe(2);
    expect(merged.providers[0]?.accounts.map((a) => a.accountId)).toEqual(["g-1", "g-2"]);
  });

  it("synthesizes an explicit google (Antigravity) router_unexposed entry when router returns anthropic/openai without google", () => {
    const parsed = parseLicensePoolResponse(
      {
        version: 1,
        providers: [
          {
            provider: "anthropic",
            selection: { mode: "automatic" },
            accounts: [{ accountId: "a-1", email: "alice@example.com", ready: true }],
          },
          {
            provider: "openai",
            selection: { mode: "automatic" },
            accounts: [{ accountId: "o-1", email: "bob@example.com", ready: true }],
          },
        ],
      },
      1_764_500_000_000
    );

    expect(parsed.error).toBeNull();
    expect(parsed.providers.map((p) => p.provider)).toEqual(["anthropic", "openai", "google"]);
    expect(parsed.providers[2]).toEqual({
      provider: "google",
      displayName: "Antigravity",
      mode: "router_unexposed",
      readyCount: 0,
      totalCount: 0,
      accounts: [],
    });

    // Explicitly returned empty google provider keeps its router mode instead of router_unexposed
    const explicitEmpty = parseLicensePoolResponse(
      {
        version: 1,
        providers: [
          { provider: "anthropic", selection: { mode: "automatic" }, accounts: [] },
          { provider: "google", selection: { mode: "automatic" }, accounts: [] },
        ],
      },
      1_764_500_000_000
    );
    expect(explicitEmpty.providers[1]).toEqual({
      provider: "google",
      displayName: "Antigravity",
      mode: "automatic",
      readyCount: 0,
      totalCount: 0,
      accounts: [],
    });

    // Empty providers array stays empty (does not fabricate providers)
    const emptyRes = parseLicensePoolResponse({ version: 1, providers: [] }, 1_764_500_000_000);
    expect(emptyRes.providers).toEqual([]);
  });

  it("enforces 0600 permissions and O_NOFOLLOW, sends required headers, and fails open preserving cache", async () => {
    const home = makeTempDir("desk-v2-lic-");
    try {
      const secretToken = "lpt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const deviceUuid = "22222222-2222-4222-8222-222222222222";
      const routerDir = writePrivateRouterFixture(home, { token: secretToken, deviceId: deviceUuid });

      // 1) Loose permissions on token must refuse without making HTTP call
      fs.chmodSync(path.join(routerDir, "token"), 0o644);
      let calls = 0;
      const badPermAdapter = makeLicensePoolAdapter({
        homeDir: home,
        fetchImpl: async () => {
          calls++;
          return jsonFetchResponse(200, { version: 1, providers: [] });
        },
      });
      const badPermRes = await badPermAdapter.pollNow();
      expect(calls).toBe(0);
      expect(badPermRes.error).toContain("0600");
      expect(badPermRes.error).not.toContain(secretToken);

      // 2) Symlinked token must be refused by O_NOFOLLOW
      const outside = path.join(home, "outside-token");
      fs.writeFileSync(outside, secretToken, { mode: 0o600 });
      fs.unlinkSync(path.join(routerDir, "token"));
      fs.symlinkSync(outside, path.join(routerDir, "token"));
      const symRes = await badPermAdapter.pollNow();
      expect(calls).toBe(0);
      expect(symRes.error).toContain("symlink");

      // 3) Valid 0600 regular files succeed, then preserve cached providers on subsequent HTTP 503
      fs.unlinkSync(path.join(routerDir, "token"));
      fs.writeFileSync(path.join(routerDir, "token"), secretToken, { mode: 0o600 });
      fs.chmodSync(path.join(routerDir, "token"), 0o600);

      let seenUrl = "";
      let seenHeaders: Record<string, string> = {};
      let seenRedirect = "";
      let failNext = false;

      const adapter = makeLicensePoolAdapter({
        homeDir: home,
        clock: () => 1_764_500_000_000,
        fetchImpl: async (url, init) => {
          seenUrl = url;
          seenHeaders = init.headers;
          seenRedirect = init.redirect;
          if (failNext) return jsonFetchResponse(503, { error: "down" });
          return jsonFetchResponse(200, {
            version: 1,
            providers: [
              {
                provider: "anthropic",
                selection: { mode: "automatic", revision: 1 },
                accounts: [{ accountId: "acct-1", email: "alice@example.com", ready: true, usage: { weeklyPercentUsed: 25 } }],
              },
            ],
          });
        },
      });

      const okRes = await adapter.pollNow();
      expect(seenUrl).toBe("https://licenses.example.com/licenses/api/pool/routing?view=device");
      expect(seenHeaders.Authorization).toBe(`Bearer ${secretToken}`);
      expect(seenHeaders["X-License-Device-Id"]).toBe(deviceUuid);
      expect(seenRedirect).toBe("error");
      expect(okRes.error).toBeNull();
      expect(okRes.providers).toHaveLength(2);
      expect(okRes.providers[0]?.accounts[0]?.label).toBe("alice");
      expect(okRes.providers[1]).toEqual({
        provider: "google",
        displayName: "Antigravity",
        mode: "router_unexposed",
        readyCount: 0,
        totalCount: 0,
        accounts: [],
      });

      // Fail-open on 503 keeps cached providers and sets clean error
      failNext = true;
      const errRes = await adapter.pollNow();
      expect(errRes.error).toBe("License service returned HTTP 503");
      expect(errRes.providers).toHaveLength(2);
      expect(JSON.stringify(errRes)).not.toContain(secretToken);
      expect(JSON.stringify(errRes)).not.toContain("example.com");
      adapter.stop();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("30-day token ledger adapter", () => {
  it("computes rolling 30-day totals, activeDays, avgDailyTokens, peakDay, and live agy overlay", async () => {
    const home = makeTempDir("desk-v2-30d-");
    try {
      const dashDir = path.join(home, ".orchestration-dashboard");
      fs.mkdirSync(dashDir, { recursive: true });
      const nowMs = new Date(2026, 10, 30, 14, 0, 0).getTime(); // 2026-11-30 14:00 local

      fs.writeFileSync(
        path.join(dashDir, "usage-ledger.json"),
        JSON.stringify([
          // Outside 30d window (2026-10-20) -> must be ignored
          { day: "2026-10-20", cl_input: 999999, cl_output: 1, cl_cache_write: 0, cx_input: 0, cx_cached_input: 0, cx_output: 0, ag_input: 0, ag_output: 0 },
          // Inside window day 1
          { day: "2026-11-10", cl_input: 100, cl_output: 200, cl_cache_write: 300, cx_input: 500, cx_cached_input: 100, cx_output: 50, ag_input: 1000, ag_output: 500 },
          // Inside window peak day
          { day: "2026-11-28", cl_input: 1000, cl_output: 2000, cl_cache_write: 3000, cx_input: 0, cx_cached_input: 0, cx_output: 0, ag_input: 4000, ag_output: 2000 },
          // Today partial row
          { day: "2026-11-30", cl_input: 50, cl_output: 50, cl_cache_write: 0, cx_input: 0, cx_cached_input: 0, cx_output: 0, ag_input: 100, ag_output: 100 },
        ])
      );

      // Live brain transcript with deduplicated step_index for today
      const brainDir = path.join(home, ".gemini", "antigravity-cli", "brain");
      const convLogDir = path.join(brainDir, "conv-1", ".system_generated", "logs");
      fs.mkdirSync(convLogDir, { recursive: true });
      const createdToday = new Date(2026, 10, 30, 11, 0, 0).toISOString();
      const transcriptPath = path.join(convLogDir, "transcript.jsonl");
      fs.writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: createdToday, input_tokens: 700, output_tokens: 300 }),
          JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: createdToday, input_tokens: 700, output_tokens: 300 }), // dup step
          JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, created_at: createdToday, input_tokens: 400, output_tokens: 100 }),
        ].join("\n") + "\n"
      );
      const mtimeDate = new Date(nowMs);
      fs.utimesSync(transcriptPath, mtimeDate, mtimeDate);

      const live = await scanLiveAgyDayTokensStreamingAsync(brainDir, "2026-11-30");
      expect(live?.total).toBe(1500);
      expect(live?.turns).toBe(2);

      const summary = readTokenSummary30d(home, { day: "2026-11-30", total: live!.total }, nowMs);
      expect(summary.windowDays).toBe(30);
      expect(summary.days).toHaveLength(30);
      expect(summary.days[0]?.day).toBe("2026-11-01");
      expect(summary.days[29]?.day).toBe("2026-11-30");
      // Nov 10: claude 600, codex 450, agy 1500 => 2550
      // Nov 28: claude 6000, codex 0, agy 6000 => 12000 (peak)
      // Nov 30: claude 100, codex 0, agy max(200, 1500)=1500 => 1600
      expect(summary.claudeTokens).toBe(6700);
      expect(summary.codexTokens).toBe(450);
      expect(summary.agyTokens).toBe(9000);
      expect(summary.totalTokens).toBe(16150);
      expect(summary.activeDays).toBe(3);
      expect(summary.avgDailyTokens).toBe(Math.round(16150 / 3));
      expect(summary.peakDay).toEqual({ day: "2026-11-28", totalTokens: 12000 });
      expect(summary.reason).toBeNull();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("handles missing usage-ledger.json gracefully with 30 empty days", () => {
    const home = makeTempDir("desk-v2-30d-empty-");
    try {
      const summary = readTokenSummary30d(home, null, Date.now());
      expect(summary.windowDays).toBe(30);
      expect(summary.days).toHaveLength(30);
      expect(summary.totalTokens).toBe(0);
      expect(summary.activeDays).toBe(0);
      expect(summary.avgDailyTokens).toBe(0);
      expect(summary.peakDay).toBeNull();
      expect(summary.reason).toBe("usage-ledger.json missing");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("TechStats, schema optionality, and remotePrivacy redaction", () => {
  it("computes pane agent/status tallies and server runtime metrics accurately", () => {
    const fixture = buildDemoFixture();
    const stats = computeTechStats({
      startedAtMs: 1_000_000,
      nowMs: 1_125_500,
      serverGitSha: "dec6ce2",
      nodeVersion: "v22.14.0",
      rssBytes: 128 * 1024 * 1024,
      localWsClients: 2,
      remoteWsClients: 1,
      pairedDeviceCount: 3,
      snapshotRefreshMs: 42,
      spaces: fixture.spaces,
      herdrOnline: true,
      voiceEngine: "native_cli",
      activeVoiceSessions: 1,
    });

    expect(stats.serverUptimeS).toBe(125);
    expect(stats.serverGitSha).toBe("dec6ce2");
    expect(stats.nodeVersion).toBe("v22.14.0");
    expect(stats.serverRssMb).toBe(128);
    expect(stats.localWsClients).toBe(2);
    expect(stats.remoteWsClients).toBe(1);
    expect(stats.pairedDeviceCount).toBe(3);
    expect(stats.snapshotRefreshMs).toBe(42);
    expect(stats.spacesTotal).toBe(fixture.spaces.length);
    const totalPanes = fixture.spaces.reduce((sum, s) => sum + s.panes.length, 0);
    const agentSum =
      stats.panesByAgent.agy +
      stats.panesByAgent.claude +
      stats.panesByAgent.codex +
      stats.panesByAgent.shell +
      stats.panesByAgent.unknown;
    const statusSum =
      stats.panesByStatus.working +
      stats.panesByStatus.blocked +
      stats.panesByStatus.waiting +
      stats.panesByStatus.idle +
      stats.panesByStatus.stopped +
      stats.panesByStatus.unknown;
    expect(agentSum).toBe(totalPanes);
    expect(statusSum).toBe(totalPanes);
    expect(stats.herdrOnline).toBe(true);
    expect(stats.voiceEngine).toBe("native_cli");
    expect(stats.activeVoiceSessions).toBe(1);
  });

  it("keeps new FleetTelemetry fields optional in schema and enforces strict remote redaction", async () => {
    const fixture = buildDemoFixture();
    // 1) Older snapshot without the three new optional fields still decodes cleanly
    const legacyTelemetry = {
      updatedAt: fixture.telemetry.updatedAt,
      machines: fixture.telemetry.machines,
      gcpBurst: fixture.telemetry.gcpBurst,
      quotas: fixture.telemetry.quotas,
      licences: fixture.telemetry.licences,
      tokenDays: fixture.telemetry.tokenDays,
      weeklyTotalTokens: fixture.telemetry.weeklyTotalTokens,
      ledgerReason: fixture.telemetry.ledgerReason,
    };
    expect(Schema.decodeUnknownEither(FleetTelemetry)(legacyTelemetry)._tag).toBe("Right");

    // 2) Full DeskServer refresh populates all three fields and validates against DeskSnapshot schema
    const tmp = makeTempDir("desk-v2-srv-tech-");
    const store = createSqliteEventStore(path.join(tmp, "desk-v2.db"));
    try {
      store.upsertDevice("dev-1", "My iPhone", "raw-device-key-1234567890", Date.now() + 86_400_000);
      const cfg: DeskConfig = {
        host: "127.0.0.1",
        port: 0,
        stateDir: tmp,
        deskV1StateDir: tmp,
        seatsDir: tmp,
        scratchDir: tmp,
        userName: "Alice",
        devOrigins: [],
        fixturePath: null,
        tailnet: { enabled: false, host: "", port: 8766, https: true, logins: [], deviceDays: 30 },
        voice: {
          enabled: false,
          engine: "unconfigured",
          idleResetS: 120,
          sampleRateIn: 16000,
          sampleRateOut: 24000,
          gemini: {
            model: "gemini-live-2.5-flash",
            voiceName: "Aoede",
            apiKeyEnv: "GEMINI_API_KEY",
            apiKeyFile: null,
            keychainService: "desk-v2-test-none",
            wsUrl: "wss://example.invalid/ws",
          },
          lanWorker: {
            url: "",
            ttsVoice: "",
            timeoutS: 15,
          },
        },
      };
      const herdr = makeHerdrAdapter({
        deskV1StateDir: tmp,
        seatsDir: tmp,
        scratchDir: tmp,
        userName: "Alice",
        store,
        fixture,
      });
      const askJake = makeAskJakeAdapter({
        deskV1StateDir: tmp,
        store,
        herdr,
        getSpaces: () => fixture.spaces,
        fixtureDecisions: fixture.decisions,
      });
      const rollover = makeRolloverAdapter({ seatsDir: tmp, store, fixtureMode: true });
      const voice = makeVoiceService({
        cfg: cfg.voice,
        userName: "Alice",
        stateDir: tmp,
        getSnapshot: () => srv.getSnapshot(),
        herdr,
        askJake,
        store,
      });
      const telemetry = makeFleetTelemetryAdapter({ deskV1StateDir: tmp, fixture: fixture.telemetry });
      const licensePool = makeLicensePoolAdapter({ fixture: fixture.telemetry.licensePool! });
      const tokenLedger30d = makeTokenLedger30dAdapter({ fixture: fixture.telemetry.tokenSummary30d! });

      const srv = createDeskServer(
        {
          cfg,
          guard: makeSecurityGuard({ localPort: 8765, devOrigins: [], tailnet: cfg.tailnet }),
          store,
          herdr,
          askJake,
          rollover,
          voice,
          telemetry,
          licensePool,
          tokenLedger30d,
          serverStartedAtMs: Date.now() - 60_000,
          serverGitSha: "dec6ce2",
          getRemoteWsClientCount: () => 2,
        },
        { portKind: "local", pollMs: 0 }
      );

      const snap = await srv.refreshSnapshot();
      expect(Schema.decodeUnknownEither(DeskSnapshot)(snap)._tag).toBe("Right");
      expect(snap.telemetry.licensePool?.providers.length).toBe(3);
      expect(snap.telemetry.tokenSummary30d?.windowDays).toBe(30);
      expect(snap.telemetry.techStats?.pairedDeviceCount).toBe(1);
      expect(snap.telemetry.techStats?.remoteWsClients).toBe(2);
      expect(snap.telemetry.techStats?.serverGitSha).toBe("dec6ce2");

      // 3) Remote redaction strips private Space content AND any leaked emails/tokens in licensePool
      const taintedSnap: DeskSnapshot = {
        ...snap,
        spaces: snap.spaces.map((s, idx) =>
          idx === 1 ? { ...s, local: true, summary: "TOP SECRET COMPENSATION DATA" } : s
        ),
        telemetry: {
          ...snap.telemetry,
          licensePool: {
            updatedAt: Date.now(),
            error: "Upstream auth failed Bearer lpt_deadbeefdeadbeefdeadbeefdeadbeef for alice@example.com",
            providers: [
              {
                provider: "anthropic",
                displayName: "Claude",
                mode: "automatic",
                readyCount: 0,
                totalCount: 1,
                accounts: [
                  {
                    accountId: "secret.id@example.com",
                    label: "secret.user@example.com",
                    planLabel: "Max",
                    ready: false,
                    reason: "Revoked secret.user@example.com lpt_1234567890abcdef1234567890abcdef",
                    subscriptionState: "past_due",
                    subscriptionExpiresAt: null,
                    fiveHourPct: 50,
                    fiveHourResetsAt: null,
                    weeklyPct: 80,
                    weeklyResetsAt: null,
                    modelPct: null,
                    modelResetsAt: null,
                    bankedResetCount: 0,
                    cappedModels: [],
                    observedAt: null,
                    stale: false,
                  },
                ],
              },
              {
                provider: "google",
                displayName: "Antigravity",
                mode: "router_unexposed",
                readyCount: 0,
                totalCount: 0,
                accounts: [],
              },
            ],
          },
        },
      };

      const remoteRedacted = redactSnapshotForRemote(taintedSnap, { allowLocalSpaces: false });
      const serialized = JSON.stringify(remoteRedacted);
      expect(serialized).not.toContain("TOP SECRET COMPENSATION DATA");
      expect(serialized).not.toContain("example.com");
      expect(serialized).not.toContain("lpt_deadbeef");
      expect(serialized).not.toContain("lpt_1234567890abcdef");
      expect(remoteRedacted.telemetry.licensePool?.providers[0]?.accounts[0]?.label).toBe("secret.user");
      expect(remoteRedacted.telemetry.licensePool?.providers[1]?.provider).toBe("google");
      expect(remoteRedacted.telemetry.licensePool?.providers[1]?.mode).toBe("router_unexposed");
      expect(remoteRedacted.telemetry.tokenSummary30d?.windowDays).toBe(30);
      expect(remoteRedacted.telemetry.techStats?.pairedDeviceCount).toBe(1);

      // Even when allowLocalSpaces is true (Face ID unlock), emails and tokens in licensePool stay scrubbed!
      const unlockedRemote = redactSnapshotForRemote(taintedSnap, { allowLocalSpaces: true });
      const unlockedJson = JSON.stringify(unlockedRemote.telemetry.licensePool);
      expect(unlockedJson).not.toContain("@");
      expect(unlockedJson).not.toContain("lpt_");

      await srv.close();
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
