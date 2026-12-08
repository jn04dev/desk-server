import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { EMPTY_FLEET_TELEMETRY, type DeskSnapshot, type Space } from "@desk-v2/schema";
import {
  buildDemoFixture,
  createDeskServer,
  createFilePreviewService,
  createHardwareAuthController,
  createSecuritySettingsController,
  createSqliteEventStore,
  isPrivatePath,
  isSpacePrivateForRemote,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  persistLocalLockMode,
  redactSnapshotForRemote,
  REMOTE_REDACTED_DECISION_TEXT,
  REMOTE_REDACTED_FEED_TEXT,
  spaceKey,
  validateNativeCliTarget,
  type DeskServerHandle,
} from "@desk-v2/server";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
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
  const sign = (msg: string): string =>
    crypto
      .sign("sha256", Buffer.from(msg, "utf8"), { key: pair.privateKey, dsaEncoding: "ieee-p1363" })
      .toString("base64url");
  return { spkiBase64, sign };
}

function waitForWsMessage(
  ws: WebSocket,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 3000
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error("timed out waiting for WS message"));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (predicate(parsed)) {
          clearTimeout(timer);
          ws.off("message", onMsg);
          resolve(parsed);
        }
      } catch {
        // ignore non-JSON
      }
    };
    ws.on("message", onMsg);
  });
}

describe("Lean Sealed-Path Denylist, Non-Poisoning Feed & ATHENA Live Voice / Roll Over", () => {
  it("defaults normal workspaces (ATHENA, Aurora scout, Vault work, Code) to local:false while failing closed on sealed boundaries, symlinks into sealed paths, dangling symlinks, bidi chars, and custom privatePathPatterns", () => {
    const home = makeTempDir("desk-v2-athena-home-");
    const docsDir = path.join(home, "Documents");
    const sshDir = path.join(home, ".ssh");
    const m365Dir = path.join(home, ".m365-tokens");
    const awsDir = path.join(home, ".aws");
    const gnupgDir = path.join(home, ".gnupg");
    const vaultWorkDir = path.join(home, "Library", "CloudStorage", "OneDrive", "Vault", "06 Work Projects", "aurora");
    const healthDir = path.join(home, "Library", "CloudStorage", "OneDrive", "Vault", "08 Personal", "Health");
    const taxDir = path.join(home, "Library", "CloudStorage", "OneDrive", "Vault", "08 Personal", "Tax");
    const codeDir = path.join(home, "Code", "desk-v2");
    for (const d of [docsDir, sshDir, m365Dir, awsDir, gnupgDir, vaultWorkDir, healthDir, taxDir, codeDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const envFile = path.join(codeDir, ".env");
    const keyFile = path.join(codeDir, "server.key");
    const pemFile = path.join(codeDir, "tls.pem");
    const privSshKey = path.join(codeDir, "id_ed25519");
    const pubSshKey = path.join(codeDir, "id_ed25519.pub");
    const kubeDir = path.join(home, ".kube");
    const dockerDir = path.join(home, ".docker");
    const keychainsDir = path.join(home, "Library", "Keychains");
    const netrcFile = path.join(home, ".netrc");
    for (const d of [kubeDir, dockerDir, keychainsDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(envFile, "TOKEN=abc");
    fs.writeFileSync(keyFile, "KEY");
    fs.writeFileSync(pemFile, "PEM");
    fs.writeFileSync(privSshKey, "PRIV");
    fs.writeFileSync(pubSshKey, "ssh-ed25519 AAAAC3...");
    fs.writeFileSync(netrcFile, "machine example");

    const symlinkToHealth = path.join(home, "work-link-health");
    fs.symlinkSync(healthDir, symlinkToHealth);
    const symlinkToSsh = path.join(home, "work-link-ssh");
    fs.symlinkSync(sshDir, symlinkToSsh);
    const danglingLink = path.join(home, "dangling-link");
    fs.symlinkSync(path.join(home, "nonexistent-sealed"), danglingLink);

    const policy = { shareableRoots: [path.join(home, "Code")], privatePathPatterns: [] };

    // Normal workspaces default to local:false (ATHENA at ~, Aurora scout at ~, Vault work dirs, Code, empty)
    expect(isPrivatePath(home, policy, { isAthenaWorkspace: true, homeDir: home })).toBe(false);
    expect(isPrivatePath(`${home}${path.sep}`, policy, { isAthenaWorkspace: true, homeDir: home })).toBe(false);
    expect(isPrivatePath(home, { shareableRoots: [] }, { isAthenaWorkspace: false, homeDir: home })).toBe(false);
    expect(isPrivatePath(vaultWorkDir, policy)).toBe(false);
    expect(isPrivatePath(docsDir, policy)).toBe(false);
    expect(isPrivatePath(codeDir, policy)).toBe(false);
    expect(isPrivatePath(null, policy)).toBe(false);
    expect(isPrivatePath("", policy)).toBe(false);

    // Genuine sealed boundaries ALWAYS classify local:true (direct & via symlink)
    expect(isPrivatePath(healthDir, policy)).toBe(true);
    expect(isPrivatePath(taxDir, policy)).toBe(true);
    expect(isPrivatePath(sshDir, policy)).toBe(true);
    expect(isPrivatePath(m365Dir, policy)).toBe(true);
    expect(isPrivatePath(awsDir, policy)).toBe(true);
    expect(isPrivatePath(gnupgDir, policy)).toBe(true);
    expect(isPrivatePath(envFile, policy)).toBe(true);
    expect(isPrivatePath(keyFile, policy)).toBe(true);
    expect(isPrivatePath(pemFile, policy)).toBe(true);
    expect(isPrivatePath(privSshKey, policy)).toBe(true);
    expect(isPrivatePath(pubSshKey, policy)).toBe(false);
    expect(isPrivatePath(kubeDir, policy)).toBe(true);
    expect(isPrivatePath(dockerDir, policy)).toBe(true);
    expect(isPrivatePath(keychainsDir, policy)).toBe(true);
    expect(isPrivatePath(netrcFile, policy)).toBe(true);
    expect(isPrivatePath(symlinkToHealth, policy)).toBe(true);
    expect(isPrivatePath(symlinkToSsh, policy)).toBe(true);
    expect(isPrivatePath(danglingLink, policy)).toBe(true);
    expect(isPrivatePath(`${home}/.ssh/..`, policy)).toBe(true);
    expect(isPrivatePath(`${home}\u202e`, policy)).toBe(true);

    // Custom privatePathPatterns still override and fail closed
    expect(
      isPrivatePath(
        home,
        { ...policy, privatePathPatterns: [path.basename(home)] },
        { isAthenaWorkspace: true, homeDir: home }
      )
    ).toBe(true);
  });

  it("classifies ATHENA and AURORA SCOUT at homeDir as local:false without scanning ~ artifacts, stops historical local:true feed rows from poisoning ATHENA Live Voice or Roll Over, and still blocks sealed Health/Tax Spaces", async () => {
    const tmp = makeTempDir("desk-v2-herdr-athena-");
    const home = path.join(tmp, "fake-home");
    const healthDir = path.join(home, "Vault", "08 Personal", "Health");
    const codeDir = path.join(home, "Code");
    const seatsDir = path.join(home, ".desk-server", "seats");
    const feedsDir = path.join(tmp, "feeds");
    fs.mkdirSync(healthDir, { recursive: true });
    fs.mkdirSync(codeDir, { recursive: true });
    fs.mkdirSync(seatsDir, { recursive: true });
    fs.mkdirSync(feedsDir, { recursive: true });
    // Put a sensitive markdown file directly in fake homeDir: must NEVER appear in ATHENA or SCOUT artifacts
    fs.writeFileSync(path.join(home, "home-secret-notes.md"), "Private home note");
    // Seed historical local:true feed rows for ATHENA (simulating legacy feed stamping)
    fs.writeFileSync(
      path.join(feedsDir, `${spaceKey("ATHENA")}.jsonl`),
      JSON.stringify({
        id: "hist-1",
        paneId: "w1A:p1",
        role: "assistant",
        text: "Historical message stamped local:true under legacy policy",
        at: new Date().toISOString(),
        local: true,
      }) + "\n"
    );

    const modeFile = path.join(tmp, "mode.txt");
    fs.writeFileSync(modeFile, "home");

    const mockHerdr = path.join(tmp, "mock-herdr.mjs");
    fs.writeFileSync(
      mockHerdr,
      `#!/usr/bin/env node
import fs from "node:fs";
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const athenaCwd = mode === "sealed" ? ${JSON.stringify(healthDir)} : ${JSON.stringify(home)};
const snap = {
  result: {
    snapshot: {
      workspaces: [
        { workspace_id: "w1", number: 1, label: "ATHENA", focused: true, agent_status: "idle" },
        { workspace_id: "w2", number: 2, label: "AURORA SCOUT", focused: false, agent_status: "idle" },
        { workspace_id: "w3", number: 3, label: "HEALTH", focused: false, agent_status: "idle" },
      ],
      tabs: [
        { workspace_id: "w1", tab_id: "t1" },
        { workspace_id: "w2", tab_id: "t2" },
        { workspace_id: "w3", tab_id: "t3" },
      ],
      panes: [
        { pane_id: "w1A:p1", workspace_id: "w1", tab_id: "t1", title: "athena", agent: "agy", agent_status: "idle", foreground_cwd: athenaCwd, focused: true },
        { pane_id: "w2A:p1", workspace_id: "w2", tab_id: "t2", title: "aurora", agent: "claude", agent_status: "idle", foreground_cwd: ${JSON.stringify(home)}, focused: false },
        { pane_id: "w3A:p1", workspace_id: "w3", tab_id: "t3", title: "health", agent: "agy", agent_status: "idle", foreground_cwd: ${JSON.stringify(healthDir)}, focused: false },
      ],
      agents: [],
    },
  },
};
process.stdout.write(JSON.stringify(snap));
`,
      { mode: 0o755 }
    );

    const store = createSqliteEventStore(path.join(tmp, "desk.db"));
    cleanups.push(() => store.close());
    const adapter = makeHerdrAdapter({
      deskV1StateDir: tmp,
      stateDir: tmp,
      seatsDir,
      scratchDir: tmp,
      userName: "Tester",
      herdrBin: mockHerdr,
      homeDir: home,
      privacy: { shareableRoots: [codeDir], privatePathPatterns: [], shareableAthenaHome: true },
      store,
    });

    const snap1 = await Effect.runPromise(adapter.readSnapshot(new Map()));
    expect(snap1.online).toBe(true);
    const athena1 = snap1.spaces.find((s) => s.label === "ATHENA")!;
    const scout1 = snap1.spaces.find((s) => s.label === "AURORA SCOUT")!;
    const health1 = snap1.spaces.find((s) => s.label === "HEALTH")!;
    expect(athena1.local).toBe(false);
    expect(athena1.panes[0]?.local).toBe(false);
    expect(athena1.artifacts.some((a) => a.title.includes("home-secret-notes"))).toBe(false);
    // Historical local:true feed rows exist on ATHENA yet MUST NOT taint isSpacePrivateForRemote!
    expect(athena1.feed.some((f) => f.local === true)).toBe(true);
    expect(isSpacePrivateForRemote(athena1)).toBe(false);

    // Non-ATHENA work Space at ~ (AURORA SCOUT) is also local:false with zero ~ artifacts
    expect(scout1.local).toBe(false);
    expect(scout1.panes[0]?.local).toBe(false);
    expect(scout1.artifacts.some((a) => a.title.includes("home-secret-notes"))).toBe(false);

    // Sealed Health Space stays local:true and blocked from Live Voice
    expect(health1.local).toBe(true);
    expect(health1.panes[0]?.local).toBe(true);
    expect(isSpacePrivateForRemote(health1)).toBe(true);

    // Native CLI Live Voice resolves ATHENA cleanly (even with historical local:true feed rows) while blocking HEALTH
    const voiceAthena = validateNativeCliTarget(snap1.spaces, athena1.spaceKey, null, true);
    expect(voiceAthena.ok).toBe(true);
    if (voiceAthena.ok) expect(voiceAthena.target.paneId).toBe("w1A:p1");

    const voiceHealth = validateNativeCliTarget(snap1.spaces, health1.spaceKey, null, true);
    expect(voiceHealth.ok).toBe(false);
    if (!voiceHealth.ok) expect(voiceHealth.error).toMatch(/private local/i);

    // Rollover candidates include ATHENA cleanly when ctxPct >= 50
    const rolloverAdapter = makeRolloverAdapter({ seatsDir, store, fixtureMode: true });
    const candidates = rolloverAdapter.computeCandidates(
      snap1.spaces.map((s) => (s.label === "ATHENA" ? { ...s, ctxPct: 62 } : s))
    );
    expect(candidates.some((c) => c.workspaceId === "w1" && c.label === "ATHENA")).toBe(true);

    // If ATHENA pane actually enters a sealed directory (08 Personal/Health), it immediately flips to local:true and blocks Live Voice
    fs.writeFileSync(modeFile, "sealed");
    const snap2 = await Effect.runPromise(adapter.readSnapshot(new Map()));
    const athena2 = snap2.spaces.find((s) => s.label === "ATHENA")!;
    expect(athena2.local).toBe(true);
    expect(athena2.panes[0]?.local).toBe(true);
    const voiceAthenaSealed = validateNativeCliTarget(snap2.spaces, athena2.spaceKey, null, true);
    expect(voiceAthenaSealed.ok).toBe(false);
  });
});

describe("Config Defaults, Atomic Persistence & Client-Core", () => {
  it("defaults localLockMode to off and shareableAthenaHome to true, rejects invalid values, and persists atomically (0600) without clobbering unrelated fields", async () => {
    const dir = makeTempDir("desk-v2-sec-cfg-");
    const fresh = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
    expect(fresh.security?.localLockMode).toBe("off");
    expect(fresh.privacy?.shareableAthenaHome).toBe(true);

    // Write config with unrelated fields + snake_case legacy field
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          userName: "Alice",
          tailnet: { enabled: true, host: "desk.example.ts.net" },
          security: { requireHardwareKeys: true, local_lock_mode: "background" },
          features: { vaultBackup: true },
        },
        null,
        2
      ),
      { mode: 0o600 }
    );

    persistLocalLockMode(dir, "off");
    const st = fs.statSync(cfgPath);
    expect(st.mode & 0o777).toBe(0o600);
    const saved = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    expect(saved.userName).toBe("Alice");
    expect((saved.features as { vaultBackup: boolean }).vaultBackup).toBe(true);
    expect((saved.security as Record<string, unknown>).requireHardwareKeys).toBe(true);
    expect((saved.security as Record<string, unknown>).localLockMode).toBe("off");
    expect((saved.security as Record<string, unknown>).local_lock_mode).toBeUndefined();

    const reloaded = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
    expect(reloaded.security?.localLockMode).toBe("off");

    // Rejects invalid localLockMode and non-boolean shareableAthenaHome
    const badDir = makeTempDir("desk-v2-bad-sec-");
    fs.writeFileSync(path.join(badDir, "config.json"), JSON.stringify({ security: { localLockMode: "never" } }));
    const badMode = await Effect.runPromise(loadConfig({ stateDir: badDir, deskV1StateDir: badDir }).pipe(Effect.either));
    expect(badMode._tag).toBe("Left");

    fs.writeFileSync(path.join(badDir, "config.json"), JSON.stringify({ privacy: { shareableAthenaHome: "yes" } }));
    const badAthena = await Effect.runPromise(loadConfig({ stateDir: badDir, deskV1StateDir: badDir }).pipe(Effect.either));
    expect(badAthena._tag).toBe("Left");

    // Astra HIGH #2: Persisted tighter lock mode in config.json MUST NOT be overridden by DESK_LOCAL_LOCK_MODE=off on restart
    const prevEnvLock = process.env.DESK_LOCAL_LOCK_MODE;
    process.env.DESK_LOCAL_LOCK_MODE = "off";
    try {
      persistLocalLockMode(dir, "background");
      const reloadedWithEnv = await Effect.runPromise(loadConfig({ stateDir: dir, deskV1StateDir: dir }));
      expect(reloadedWithEnv.security?.localLockMode).toBe("background");
    } finally {
      if (prevEnvLock === undefined) delete process.env.DESK_LOCAL_LOCK_MODE;
      else process.env.DESK_LOCAL_LOCK_MODE = prevEnvLock;
    }

    // Astra R3 HIGH #6: privacy override supplying roots without shareableAthenaHome MUST preserve persisted opt-out (false)
    const optOutDir = makeTempDir("desk-v2-optout-");
    fs.writeFileSync(
      path.join(optOutDir, "config.json"),
      JSON.stringify({ privacy: { shareableAthenaHome: false } })
    );
    const overriddenWithPersistedOptOut = await Effect.runPromise(
      loadConfig({
        stateDir: optOutDir,
        deskV1StateDir: optOutDir,
        privacy: { shareableRoots: [optOutDir], previewRoots: [], privatePathPatterns: [] },
      })
    );
    expect(overriddenWithPersistedOptOut.privacy?.shareableAthenaHome).toBe(false);

    // Refuses symlinked config.json
    const symDir = makeTempDir("desk-v2-sym-cfg-");
    const outsideTarget = path.join(dir, "outside.json");
    fs.writeFileSync(outsideTarget, JSON.stringify({ untouched: true }));
    fs.symlinkSync(outsideTarget, path.join(symDir, "config.json"));
    expect(() => persistLocalLockMode(symDir, "off")).toThrow();
    expect(JSON.parse(fs.readFileSync(outsideTarget, "utf8"))).toEqual({ untouched: true });
  });

  it("maintains restart-safe monotonic epoch-ms policy revision in createSecuritySettingsController", async () => {
    const ctrlA = createSecuritySettingsController({ initialMode: "background" });
    const firstRev = ctrlA.getRevision();
    const updatedA = ctrlA.updateLocalLockMode("off");
    expect(updatedA.revision).toBeGreaterThan(firstRev);
    await new Promise((r) => setTimeout(r, 5));
    const ctrlAfterRestart = createSecuritySettingsController({ initialMode: "off" });
    expect(ctrlAfterRestart.getRevision()).toBeGreaterThanOrEqual(updatedA.revision);
  });
});

describe("Lean Security & Lock Mode Backward Compatibility", () => {
  it("reports requireBiometricStepUp:false, allows zero-friction paired remote operations & ATHENA rollover (even with historical local:true feed rows), preserves lock-mode toggle/tighten revocation, and keeps sealed Voice/files/DESK/shell-escape hard-blocks intact", async () => {
    const dir = makeTempDir("desk-v2-lockmode-e2e-");
    const previewRoot = path.join(dir, "preview");
    const sealedPreviewDir = path.join(previewRoot, "08 Personal", "Health");
    fs.mkdirSync(sealedPreviewDir, { recursive: true });
    const previewFile = path.join(previewRoot, "plan.md");
    fs.writeFileSync(previewFile, "# Confidential Private Plan\nSecret line 42");
    const sealedPreviewFile = path.join(sealedPreviewDir, "labs.md");
    fs.writeFileSync(sealedPreviewFile, "# Sealed Health Record");

    const store = createSqliteEventStore(path.join(dir, "desk.db"));
    cleanups.push(() => store.close());

    const baseFixture = buildDemoFixture();
    const privSpaceKey = spaceKey("PRIVATE-TAX");
    const privPaneId = "w9P:p1";
    const privIdlePaneId = "w9P:p2";
    const pubSpaceKey = spaceKey("PUBLIC-APP");
    const pubPaneId = "w2A:p1";
    const permMenu = [
      "Requesting permission for: run_command",
      "  git status",
      "❯ 1. Allow once",
      "  2. Allow for this conversation",
      "  3. Deny",
      "Esc to cancel",
    ].join("\n");

    const privSpace: Space = {
      spaceKey: privSpaceKey,
      workspaceId: "w9P",
      number: 1,
      label: "PRIVATE-TAX",
      isAthena: false,
      focused: false,
      status: "blocked",
      summary: "Private tax summary",
      checklist: [{ id: "c1", text: "Private checklist item", status: "pending", source: "live" }],
      checklistSource: "live",
      ctxPct: 22,
      activeOffload: null,
      paneCount: 1,
      tabCount: 1,
      openDecisionCount: 1,
      blockedCount: 1,
      local: true,
      primaryPaneId: privPaneId,
      panes: [
        {
          paneId: privPaneId,
          workspaceId: "w9P",
          tabId: "t9P",
          title: "Private tax agent",
          agent: "agy",
          status: "blocked",
          role: "coordinator",
          cwd: null,
          model: "gemini-4-neon",
          ctxPct: 22,
          quota5h: null,
          quotaWk: null,
          local: true,
          focused: false,
          updatedAt: Date.now(),
        },
        {
          paneId: privIdlePaneId,
          workspaceId: "w9P",
          tabId: "t9P",
          title: "Private tax worker",
          agent: "agy",
          status: "idle",
          role: null,
          cwd: null,
          model: "gemini-4-neon",
          ctxPct: 10,
          quota5h: null,
          quotaWk: null,
          local: true,
          focused: false,
          updatedAt: Date.now(),
        },
      ],
      feed: [
        {
          id: "f-priv-1",
          paneId: privPaneId,
          role: "assistant",
          text: "SUPER SECRET TAX MESSAGE",
          at: new Date().toISOString(),
          local: true,
        },
      ],
      artifacts: [],
      updatedAt: Date.now(),
    };

    const pubSpace: Space = {
      ...privSpace,
      spaceKey: pubSpaceKey,
      workspaceId: "w2A",
      number: 2,
      label: "PUBLIC-APP",
      status: "idle",
      summary: "Public app summary",
      openDecisionCount: 0,
      blockedCount: 0,
      local: false,
      primaryPaneId: pubPaneId,
      panes: [
        {
          ...privSpace.panes[0]!,
          paneId: pubPaneId,
          workspaceId: "w2A",
          tabId: "t2A",
          title: "Public app agent",
          status: "idle",
          local: false,
        },
      ],
      feed: [
        {
          id: "f-pub-1",
          paneId: pubPaneId,
          role: "assistant",
          text: "Public build green",
          at: new Date().toISOString(),
          local: false,
        },
      ],
    };

    const athenaSpaceKey = spaceKey("ATHENA");
    const athenaPaneId = "w2D:pA1";
    const athenaSpace: Space = {
      ...pubSpace,
      spaceKey: athenaSpaceKey,
      workspaceId: "w2D",
      number: 0,
      label: "ATHENA",
      isAthena: true,
      ctxPct: 58,
      local: false,
      primaryPaneId: athenaPaneId,
      panes: [
        {
          ...pubSpace.panes[0]!,
          paneId: athenaPaneId,
          workspaceId: "w2D",
          tabId: "t2D",
          title: "athena",
          agent: "agy",
          status: "idle",
          ctxPct: 58,
          local: false,
          cwd: os.homedir(),
        },
      ],
      feed: [
        {
          id: "f-athena-hist-local",
          paneId: athenaPaneId,
          role: "assistant",
          text: "Stale legacy message",
          at: new Date().toISOString(),
          local: true,
        },
      ],
    };

    const deskSpace: Space = {
      ...pubSpace,
      spaceKey: spaceKey("DESK"),
      workspaceId: "w4D",
      number: 99,
      label: "DESK",
      local: false,
      primaryPaneId: "w4D:p1",
      panes: [
        {
          ...pubSpace.panes[0]!,
          paneId: "w4D:p1",
          workspaceId: "w4D",
          tabId: "t24",
          title: "desk-server",
          agent: "shell",
          status: "idle",
          local: false,
        },
      ],
      feed: [],
    };

    const fixture = {
      ...baseFixture,
      spaces: [athenaSpace, privSpace, pubSpace, deskSpace],
      decisions: [
        {
          id: "DEC-PRIV-1",
          space: "PRIVATE-TAX",
          spaceKey: privSpaceKey,
          boundary: "finance",
          paneId: privPaneId,
          question: "Approve private tax filing?",
          text: "Approve private tax filing?",
          ifYes: "File",
          ifNo: "Hold",
          recommendation: "File",
          reason: "Due soon",
          yesDefault: "Yes, file",
          group: 0,
          groupLabel: "agent waiting",
          status: "open" as const,
          local: true,
          since: new Date().toISOString(),
          answeredBy: null,
          answer: null,
          answeredAt: null,
        },
      ],
      permissions: [
        {
          id: `perm-${privPaneId}`,
          spaceKey: privSpaceKey,
          spaceLabel: "PRIVATE-TAX",
          paneId: privPaneId,
          agent: "agy" as const,
          promptText: "Allow private command?",
          kind: "approval" as const,
          detectedAt: Date.now(),
          local: true,
        },
      ],
      terminals: {
        [privPaneId]: `PRIVATE TERMINAL OUTPUT\n${permMenu}`,
        [pubPaneId]: "PUBLIC TERMINAL OUTPUT",
      },
    };

    const cfg = await Effect.runPromise(
      loadConfig({
        stateDir: dir,
        deskV1StateDir: dir,
        privacy: { shareableRoots: [previewRoot], previewRoots: [previewRoot], privatePathPatterns: [] },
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
    const hardwareAuth = createHardwareAuthController({ store, requireHardwareKeys: false });
    const securitySettings = createSecuritySettingsController({
      initialMode: "background",
      persist: (mode) => persistLocalLockMode(dir, mode),
    });
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
    const filePreview = createFilePreviewService({ allowedRoots: [previewRoot], homeDir: dir });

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
      cfg: { ...cfg.voice, engine: "native_cli" },
      userName: "Alice",
      stateDir: dir,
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
        securitySettings,
        filePreview,
        herdr,
        askJake,
        rollover,
        voice,
      },
      { portKind: "local", pollMs: 0 }
    );
    const remoteSrv: DeskServerHandle = createDeskServer(
      {
        cfg,
        guard,
        store,
        hardwareAuth,
        securitySettings,
        filePreview,
        herdr,
        askJake,
        rollover,
        voice,
      },
      { portKind: "remote", pollMs: 0 }
    );
    cleanups.push(() => localSrv.close());
    cleanups.push(() => remoteSrv.close());

    const initialSnap = await localSrv.refreshSnapshot();
    remoteSrv.pushExternalSnapshot(initialSnap);
    const permPrompt = initialSnap.permissions.find((p) => p.paneId === privPaneId)!;

    const localPort = await listenServer(localSrv.server);
    const remotePort = await listenServer(remoteSrv.server);
    const localHdrs = { Host: `127.0.0.1:${localPort}`, Origin: `http://127.0.0.1:${localPort}` };
    const baseRemote = { Host: "desk.example.ts.net", "Tailscale-User-Login": "alice@example.com" };

    // Pair hardware-keyed iPhone (deviceKey + bioKey)
    const devKey = generateP256KeyPair();
    const bioKey = generateP256KeyPair();
    const pair1 = await rawHttpRequest(localPort, "POST", "/api/devices/pair", localHdrs, { label: "My iPhone" });
    const claim1 = await rawHttpRequest(remotePort, "POST", "/api/claim", baseRemote, {
      code: (pair1.json as { code: string }).code,
      returnToken: true,
      devicePublicKey: devKey.spkiBase64,
      biometricPublicKey: bioKey.spkiBase64,
      keyAlgorithm: "ES256",
    });
    expect(claim1.status).toBe(200);
    const hwDevice = (claim1.json as { token: string; device: { id: string } });
    const chSess = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/auth/challenge",
      { ...baseRemote, Authorization: `Bearer ${hwDevice.token}` },
      { deviceId: hwDevice.device.id }
    );
    const chSessBody = chSess.json as { challengeId: string; nonce: string };
    const sessResp = await rawHttpRequest(
      remotePort,
      "POST",
      "/api/auth/session",
      { ...baseRemote, Authorization: `Bearer ${hwDevice.token}` },
      {
        deviceId: hwDevice.device.id,
        challengeId: chSessBody.challengeId,
        signature: devKey.sign(`${chSessBody.challengeId}:${chSessBody.nonce}:${hwDevice.device.id}`),
      }
    );
    const sessionToken = (sessResp.json as { sessionToken: string }).sessionToken;
    const phoneHdrs = { ...baseRemote, Authorization: `Bearer ${sessionToken}` };

    // Pair browser cookie device (no hardware biometric key)
    const pairCookie = await rawHttpRequest(localPort, "POST", "/api/devices/pair", localHdrs, { label: "Safari" });
    const claimCookie = await rawHttpRequest(remotePort, "POST", "/api/claim", {
      ...baseRemote,
      Origin: "https://desk.example.ts.net",
      "Sec-Fetch-Mode": "cors",
    }, { code: (pairCookie.json as { code: string }).code });
    expect(claimCookie.status).toBe(200);
    const setCookie = String(claimCookie.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    const cookieHdrs = { ...baseRemote, Origin: "https://desk.example.ts.net", Cookie: setCookie };

    // 1. Unauthenticated remote device is blocked from GET/PATCH /api/settings/security
    expect((await rawHttpRequest(remotePort, "GET", "/api/settings/security", baseRemote)).status).toBe(403);
    expect(
      (await rawHttpRequest(remotePort, "PATCH", "/api/settings/security", baseRemote, { localLockMode: "off" })).status
    ).toBe(403);

    // 2. When explicitly started in "background" mode, sealed Spaces/decisions/files are locked on remote,
    // and requireBiometricStepUp is always false under Lean Security
    const secGet = await rawHttpRequest(remotePort, "GET", "/api/settings/security", phoneHdrs);
    expect(secGet.status).toBe(200);
    expect(secGet.json).toMatchObject({ ok: true, localLockMode: "background", requireBiometricStepUp: false });
    const rev1 = (secGet.json as { revision: number }).revision;
    expect(typeof rev1).toBe("number");
    expect(rev1).toBeGreaterThan(0);

    const lockedSnap = (await rawHttpRequest(remotePort, "GET", "/api/snapshot", phoneHdrs)).json as DeskSnapshot;
    expect(lockedSnap.security).toMatchObject({ localLockMode: "background", requireBiometricStepUp: false });
    expect(lockedSnap.spaces.find((s) => s.spaceKey === privSpaceKey)?.feed[0]?.text).toBe(REMOTE_REDACTED_FEED_TEXT);
    expect(lockedSnap.decisions[0]?.question).toBe(REMOTE_REDACTED_DECISION_TEXT);
    expect(
      (await rawHttpRequest(remotePort, "POST", "/api/files/resolve", phoneHdrs, { path: previewFile })).status
    ).toBe(403);
    expect(
      (
        await rawHttpRequest(remotePort, "POST", "/api/decide", phoneHdrs, {
          decisionId: "DEC-PRIV-1",
          answer: "Yes",
          requestId: "d-locked",
        })
      ).status
    ).toBe(403);

    // Even while locked, ATHENA (with historical local:true feed row) stays in rolloverCandidates,
    // succeeds on remote Roll Over, and succeeds on Live Voice!
    expect(lockedSnap.rolloverCandidates.some((c) => c.workspaceId === "w2D" && c.label === "ATHENA")).toBe(true);
    expect(lockedSnap.rolloverCandidates.some((c) => c.workspaceId === "w9P")).toBe(false);

    const athenaRollover = await rawHttpRequest(remotePort, "POST", "/api/rollover", phoneHdrs, {
      workspaceId: "w2D",
      paneId: athenaPaneId,
      confirmed: true,
      dryRun: true,
      requestId: "roll-athena-lean-1",
    });
    expect(athenaRollover.status).toBe(200);
    expect((athenaRollover.json as { ok: boolean }).ok).toBe(true);

    // DESK and genuinely sealed Space remain hard-refused (403) on remote Roll Over
    expect(
      (
        await rawHttpRequest(remotePort, "POST", "/api/rollover", phoneHdrs, {
          workspaceId: "w4D",
          paneId: "w4D:p1",
          confirmed: true,
          dryRun: true,
          requestId: "roll-desk-refused",
        })
      ).status
    ).toBe(403);
    expect(
      (
        await rawHttpRequest(remotePort, "POST", "/api/rollover", phoneHdrs, {
          workspaceId: "w9P",
          paneId: privPaneId,
          confirmed: true,
          dryRun: true,
          requestId: "roll-priv-refused",
        })
      ).status
    ).toBe(403);

    // Connect a persistent remote push WS while locked (no X-Desk-Local-Unlock)
    const pushWs = new WebSocket(`ws://127.0.0.1:${remotePort}/api/ws`, { headers: phoneHdrs });
    cleanups.push(() => pushWs.close());
    const firstPush = await waitForWsMessage(pushWs, (m) => m.type === "snapshot");
    expect((firstPush.snapshot as DeskSnapshot).security?.localLockMode).toBe("background");
    expect(
      (firstPush.snapshot as DeskSnapshot).spaces.find((s) => s.spaceKey === privSpaceKey)?.feed[0]?.text
    ).toBe(REMOTE_REDACTED_FEED_TEXT);

    // 3. Switching to "off" remotely works cleanly WITHOUT biometric step-up, persists, logs audit, and broadcasts live WS snapshot!
    const nextSnapAfterOff = waitForWsMessage(
      pushWs,
      (m) => m.type === "snapshot" && (m.snapshot as DeskSnapshot).security?.localLockMode === "off"
    );
    const weakenOk = await rawHttpRequest(remotePort, "PATCH", "/api/settings/security", phoneHdrs, {
      localLockMode: "off",
    });
    expect(weakenOk.status).toBe(200);
    const rev2 = (weakenOk.json as { revision: number }).revision;
    expect(rev2).toBeGreaterThan(rev1);
    expect(weakenOk.json).toMatchObject({ ok: true, localLockMode: "off", requireBiometricStepUp: false, revision: rev2 });
    expect((await rawHttpRequest(localPort, "GET", "/api/settings/security", localHdrs)).json).toMatchObject({
      ok: true,
      localLockMode: "off",
      requireBiometricStepUp: false,
      revision: rev2,
    });
    const persistedJson = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")) as {
      security: { localLockMode: string };
    };
    expect(persistedJson.security.localLockMode).toBe("off");

    const wsUnlockedSnap = (await nextSnapAfterOff).snapshot as DeskSnapshot;
    expect(wsUnlockedSnap.spaces.find((s) => s.spaceKey === privSpaceKey)?.feed[0]?.text).toBe(
      "SUPER SECRET TAX MESSAGE"
    );
    expect(wsUnlockedSnap.decisions[0]?.question).toBe("Approve private tax filing?");

    // 4. Under localLockMode === "off", authenticated phone accesses Spaces, feed, non-sealed files,
    // decisions, terminal input, "always" approvals, and Space lifecycle WITHOUT biometric or local-unlock headers
    // Unauthenticated remote STILL blocked (403)
    expect((await rawHttpRequest(remotePort, "GET", "/api/snapshot", baseRemote)).status).toBe(403);

    const offSnap = (await rawHttpRequest(remotePort, "GET", "/api/snapshot", phoneHdrs)).json as DeskSnapshot;
    expect(offSnap.spaces.find((s) => s.spaceKey === privSpaceKey)?.feed[0]?.text).toBe("SUPER SECRET TAX MESSAGE");
    expect(offSnap.decisions[0]?.question).toBe("Approve private tax filing?");

    const offFile = await rawHttpRequest(remotePort, "POST", "/api/files/resolve", phoneHdrs, { path: previewFile });
    expect(offFile.status).toBe(200);
    const fileViewUrl = (offFile.json as { viewUrl: string }).viewUrl;
    expect((await rawHttpRequest(remotePort, "GET", fileViewUrl, baseRemote)).status).toBe(200);

    // Sealed Health file inside previewRoot STILL hard-blocked (403) even under localLockMode === "off"
    expect(
      (await rawHttpRequest(remotePort, "POST", "/api/files/resolve", phoneHdrs, { path: sealedPreviewFile })).status
    ).toBe(403);

    const offSend = await rawHttpRequest(remotePort, "POST", "/api/send", phoneHdrs, {
      paneId: privIdlePaneId,
      text: "Check private status",
      requestId: "send-off-1",
    });
    expect(offSend.status).toBe(200);

    const offDecide = await rawHttpRequest(remotePort, "POST", "/api/decide", phoneHdrs, {
      decisionId: "DEC-PRIV-1",
      answer: "Approved",
      requestId: "dec-off-1",
    });
    expect(offDecide.status).toBe(200);

    // Zero-friction authenticated terminal input, "always" approval, Space create/rename/close (NO biometric headers)
    const termInNoBio = await rawHttpRequest(remotePort, "POST", `/api/terminal/${privPaneId}/input`, phoneHdrs, {
      keys: ["ctrl+c"],
    });
    expect(termInNoBio.status).toBe(200);

    // Shell-escape '!' STILL hard-blocked (403) remotely
    expect(
      (
        await rawHttpRequest(remotePort, "POST", `/api/terminal/${pubPaneId}/input`, phoneHdrs, {
          text: "!whoami",
        })
      ).status
    ).toBe(403);

    const alwaysNoBio = await rawHttpRequest(
      remotePort,
      "POST",
      `/api/permissions/${encodeURIComponent(permPrompt.id)}/respond`,
      phoneHdrs,
      { action: "always", paneId: privPaneId, confirmed: true, requestId: "always-nobio" }
    );
    expect(alwaysNoBio.status).toBe(200);

    const createNoBio = await rawHttpRequest(remotePort, "POST", "/api/spaces/create", phoneHdrs, {
      label: "NEW-SPACE",
      cwd: os.homedir(),
    });
    expect(createNoBio.status).toBe(200);

    const renameNoBio = await rawHttpRequest(remotePort, "POST", `/api/spaces/${pubSpaceKey}/rename`, phoneHdrs, {
      label: "RENAMED",
    });
    expect(renameNoBio.status).toBe(200);

    const closeNoBio = await rawHttpRequest(remotePort, "POST", `/api/spaces/${pubSpaceKey}/close`, phoneHdrs, {});
    expect(closeNoBio.status).toBe(200);

    // Reserved ATHENA/DESK label spoofing STILL refused (403)
    expect(
      (await rawHttpRequest(localPort, "POST", "/api/spaces/create", localHdrs, { label: "ATHENA", cwd: previewRoot }))
        .status
    ).toBe(403);
    expect(
      (await rawHttpRequest(localPort, "POST", `/api/spaces/${pubSpaceKey}/rename`, localHdrs, { label: "ATHENA" }))
        .status
    ).toBe(403);

    // Voice & f6/f7 STILL hard-blocked on sealed local:true Space even when localLockMode === "off"
    const voiceBlocked = await rawHttpRequest(remotePort, "POST", "/api/voice", phoneHdrs, {
      action: "session",
      spaceKey: privSpaceKey,
    });
    expect((voiceBlocked.json as { ok: boolean; error?: string }).ok).toBe(false);
    expect((voiceBlocked.json as { error?: string }).error).toMatch(/private local/i);

    const f6Blocked = await rawHttpRequest(remotePort, "POST", `/api/terminal/${privPaneId}/input`, phoneHdrs, {
      keys: ["f6"],
    });
    expect(f6Blocked.status).toBe(403);

    // Open private terminal WS under mode "off" -> streams output and accepts non-escape input without biometric headers
    const termWs = new WebSocket(`ws://127.0.0.1:${remotePort}/api/terminal/${privPaneId}/ws`, {
      headers: phoneHdrs,
    });
    cleanups.push(() => termWs.close());
    const termFrame = await waitForWsMessage(termWs, (m) => m.type === "terminal");
    expect(String(termFrame.lines)).toContain("PRIVATE TERMINAL OUTPUT");

    const wsInputNoBioPromise = waitForWsMessage(termWs, (m) => m.type === "input_result");
    termWs.send(JSON.stringify({ type: "input", keys: ["ctrl+c"] }));
    expect((await wsInputNoBioPromise).ok).toBe(true);

    // Also mint an explicit local-unlock token while mode is "off" (without biometric headers) to prove tightening revokes it too
    const explicitUnlock = await rawHttpRequest(remotePort, "POST", "/api/local-unlock", phoneHdrs, {});
    expect(explicitUnlock.status).toBe(200);
    const explicitUnlockToken = (explicitUnlock.json as { localUnlockToken: string }).localUnlockToken;

    // 5. Tightening from "off" -> "timeout_15m" immediately revokes unlock tokens,
    // closes private terminal WS (4403), invalidates file preview token (403), and broadcasts redacted WS snapshot!
    const termClosed = new Promise<number>((resolve) => termWs.once("close", (code) => resolve(code)));
    const nextSnapAfterTighten = waitForWsMessage(
      pushWs,
      (m) => m.type === "snapshot" && (m.snapshot as DeskSnapshot).security?.localLockMode === "timeout_15m"
    );

    const tightenRes = await rawHttpRequest(remotePort, "PATCH", "/api/settings/security", phoneHdrs, {
      localLockMode: "timeout_15m",
    });
    expect(tightenRes.status).toBe(200);
    const rev3 = (tightenRes.json as { revision: number }).revision;
    expect(rev3).toBeGreaterThan(rev2);
    expect(tightenRes.json).toMatchObject({ ok: true, localLockMode: "timeout_15m", requireBiometricStepUp: false, revision: rev3 });
    expect(await termClosed).toBe(4403);

    const redactedAfterTighten = (await nextSnapAfterTighten).snapshot as DeskSnapshot;
    expect(redactedAfterTighten.spaces.find((s) => s.spaceKey === privSpaceKey)?.feed[0]?.text).toBe(
      REMOTE_REDACTED_FEED_TEXT
    );

    // Explicit unlock token minted before tighten is immediately revoked
    const snapWithOldToken = (
      await rawHttpRequest(remotePort, "GET", "/api/snapshot", {
        ...phoneHdrs,
        "X-Desk-Local-Unlock": explicitUnlockToken,
      })
    ).json as DeskSnapshot;
    expect(snapWithOldToken.spaces.find((s) => s.spaceKey === privSpaceKey)?.feed[0]?.text).toBe(
      REMOTE_REDACTED_FEED_TEXT
    );

    // Previously issued file preview capability URL immediately returns 403 locked
    expect((await rawHttpRequest(remotePort, "GET", fileViewUrl, baseRemote)).status).toBe(403);

    // Also verify: (a) cookie-authenticated remote session CANNOT weaken localLockMode to "off" (403),
    // while a paired Bearer device CAN cycle off -> tighten -> off without resurrecting pre-tighten fileViewUrl, AND
    // (b) revoking a device while localLockMode === "off" immediately invalidates its new file preview URL (403)
    expect(
      (
        await rawHttpRequest(remotePort, "PATCH", "/api/settings/security", cookieHdrs, {
          localLockMode: "off",
        })
      ).status
    ).toBe(403);
    expect(
      (
        await rawHttpRequest(remotePort, "PATCH", "/api/settings/security", phoneHdrs, {
          localLockMode: "off",
        })
      ).status
    ).toBe(200);
    // Pre-tighten fileViewUrl stays permanently dead even after returning to "off" (Opus R2 LOW #2)
    expect((await rawHttpRequest(remotePort, "GET", fileViewUrl, baseRemote)).status).toBe(403);
    const offFile2 = await rawHttpRequest(remotePort, "POST", "/api/files/resolve", phoneHdrs, { path: previewFile });
    expect(offFile2.status).toBe(200);
    const fileViewUrl2 = (offFile2.json as { viewUrl: string }).viewUrl;
    expect((await rawHttpRequest(remotePort, "GET", fileViewUrl2, baseRemote)).status).toBe(200);
    expect(
      (await rawHttpRequest(localPort, "POST", `/api/devices/${hwDevice.device.id}/forget`, localHdrs)).status
    ).toBe(200);
    expect((await rawHttpRequest(remotePort, "GET", fileViewUrl2, baseRemote)).status).toBe(403);

    // Audit log recorded security_settings_updated events
    const audit = (await rawHttpRequest(localPort, "GET", "/api/audit-log?limit=20", localHdrs)).json as {
      ok: boolean;
      events: Array<{ kind: string; summary: string }>;
    };
    expect(audit.ok).toBe(true);
    const secEvents = audit.events.filter((e) => e.kind === "security_settings_updated");
    expect(secEvents.length).toBe(3);
    expect(secEvents.some((e) => e.summary.includes("from background to off"))).toBe(true);
    expect(secEvents.some((e) => e.summary.includes("from off to timeout_15m"))).toBe(true);
    expect(secEvents.some((e) => e.summary.includes("from timeout_15m to off"))).toBe(true);
  });

  it("scrubs per-row local:true feed, queuedPrompts, and artifacts on non-sealed Spaces during server remote redaction while preserving non-local rows", () => {
    const base = buildDemoFixture();
    const nonSealedSpace: Space = {
      ...base.spaces[0]!,
      local: false,
      summary: "SECRET SUMMARY FROM LOCAL ROW",
      lastLine: "SECRET LOCAL FEED LINE",
      checklist: [{ id: "chk-1", text: "SECRET CHECKLIST ITEM", status: "pending", source: "live" }],
      panes: base.spaces[0]!.panes.map((p) => ({ ...p, local: false })),
      feed: [
        {
          id: "f-pub",
          paneId: base.spaces[0]!.primaryPaneId!,
          role: "assistant",
          text: "PUBLIC VISIBLE LINE",
          at: new Date().toISOString(),
          local: false,
        },
        {
          id: "f-loc",
          paneId: base.spaces[0]!.primaryPaneId!,
          role: "assistant",
          text: "SECRET LOCAL FEED LINE",
          at: new Date().toISOString(),
          local: true,
        },
      ],
      queuedPrompts: [
        {
          id: "qp-pub",
          spaceKey: base.spaces[0]!.spaceKey,
          paneId: base.spaces[0]!.primaryPaneId!,
          text: "PUBLIC QUEUED PROMPT",
          mode: "queue",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          local: false,
        },
        {
          id: "qp-loc",
          spaceKey: base.spaces[0]!.spaceKey,
          paneId: base.spaces[0]!.primaryPaneId!,
          text: "SECRET QUEUED PROMPT",
          mode: "queue",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          local: true,
        },
      ],
      artifacts: [
        {
          id: "a-pub",
          spaceKey: base.spaces[0]!.spaceKey,
          kind: "markdown",
          title: "public-report.md",
          relativePath: "public-report.md",
          sizeBytes: 64,
          updatedAt: Date.now(),
          local: false,
        },
        {
          id: "a-loc",
          spaceKey: base.spaces[0]!.spaceKey,
          kind: "markdown",
          title: "secret-health-note.md",
          relativePath: "secret-health-note.md",
          sizeBytes: 64,
          updatedAt: Date.now(),
          local: true,
        },
      ],
    };

    const remoteSnap: DeskSnapshot = {
      schemaVersion: "desk-v2-1",
      generatedAt: Date.now(),
      port: 8766,
      portKind: "remote",
      herdrOnline: true,
      herdrError: null,
      spaces: [nonSealedSpace],
      decisions: [],
      permissions: [],
      rolloverCandidates: [],
      voice: {
        engine: "native_cli",
        label: "Native CLI",
        ready: true,
        isCloud: false,
        audioOut: "pcm16",
        hint: "",
      },
      telemetry: EMPTY_FLEET_TELEMETRY,
    };

    const scrubbed = redactSnapshotForRemote(remoteSnap, { allowLocalSpaces: false });
    const out = scrubbed.spaces[0]!;
    expect(out.feed[0]?.text).toBe("PUBLIC VISIBLE LINE");
    expect(out.feed[1]?.text).not.toContain("SECRET LOCAL FEED LINE");
    expect(out.lastLine).toBe("PUBLIC VISIBLE LINE");
    expect(out.summary).toContain("PUBLIC VISIBLE LINE");
    expect(out.summary).not.toContain("SECRET SUMMARY");
    expect(JSON.stringify(out.checklist)).not.toContain("SECRET CHECKLIST");
    expect(out.queuedPrompts?.map((q) => q.text)).toEqual(["PUBLIC QUEUED PROMPT"]);
    expect(out.artifacts[0]?.title).toBe("public-report.md");
    expect(out.artifacts[1]?.title).not.toContain("secret-health-note.md");
  });
});
