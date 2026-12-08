import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDemoFixture,
  createDeskServer,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  MAX_SYNTHESIZED_HANDOVER_BYTES,
  parseHandoverJsonOutput,
  resolveContainedSeatPath,
  spaceKey,
  STALE_ROLLOVER_MINUTES,
  synthesizeHandoverMarkdown,
  type DeskServerHandle,
} from "@desk-v2/server";
import { RolloverRequest, RolloverResponse, type Space } from "@desk-v2/schema";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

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

async function httpPostJson(
  port: number,
  urlPath: string,
  headers: Record<string, string>,
  body: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(text) as Record<string, unknown>,
          });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function makeFakeHandoverBin(dir: string): { binPath: string; logPath: string } {
  const binPath = path.join(dir, "fake-ff-neon-handover.mjs");
  const logPath = path.join(dir, "handover-calls.jsonl");
  fs.writeFileSync(
    binPath,
    `#!/usr/bin/env node
import fs from "node:fs";
const argv = process.argv.slice(2);
const stateIdx = argv.indexOf("--state");
const statePath = stateIdx >= 0 ? argv[stateIdx + 1] : "";
const wsIdx = argv.indexOf("--workspace");
const wsId = wsIdx >= 0 ? argv[wsIdx + 1] : "w0";
const dryRun = argv.includes("--dry-run");
const stateContent = statePath && fs.existsSync(statePath) ? fs.readFileSync(statePath, "utf8") : "";
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, statePath, stateBytes: Buffer.byteLength(stateContent, "utf8"), dryRun }) + "\\n");
console.log(JSON.stringify({
  ok: true,
  dry_run: dryRun,
  workspace: wsId,
  new_pane: wsId + ":p99",
  new_tab: wsId + ":t99",
  old_tab_action: dryRun ? "kept" : "closed",
  agent_name: "athena-2",
  clean_label: "ATHENA"
}));
`,
    { mode: 0o700 }
  );
  fs.chmodSync(binPath, 0o700);
  return { binPath, logPath };
}

describe("One-Tap Rollover, Auto-Synthesized HANDOVER.md & Remote Safety", () => {
  it("validates optional statePath on RolloverRequest and new fields on RolloverResponse", () => {
    const req = Schema.decodeUnknownSync(RolloverRequest)({
      workspaceId: "w2D",
      paneId: "w2D:p8S",
      confirmed: true,
      requestId: "roll-min-1",
    });
    expect(req.statePath).toBeUndefined();
    expect(req.dryRun).toBeUndefined();

    const resp = Schema.decodeUnknownSync(RolloverResponse)({
      ok: true,
      dryRun: false,
      workspaceId: "w2D",
      newPaneId: "w2D:p99",
      newTabId: "w2D:t99",
      oldTabAction: "closed",
    });
    expect(resp.newPaneId).toBe("w2D:p99");
    expect(resp.oldTabAction).toBe("closed");

    const parsed = parseHandoverJsonOutput(
      'warning line\n{"ok":true,"new_pane":"w2D:p42","new_tab":"w2D:t42","old_tab_action":"closed"}'
    );
    expect(parsed).toEqual({
      newPaneId: "w2D:p42",
      newTabId: "w2D:t42",
      oldTabAction: "closed",
    });
  });

  it("enforces strict seat containment including symlink and traversal rejection, and 60m stale candidate threshold", () => {
    expect(STALE_ROLLOVER_MINUTES).toBe(60);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-rollover-unit-"));
    cleanupHandles.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const seatsDir = path.join(tmp, "seats");
    const outsideDir = path.join(tmp, "outside");
    fs.mkdirSync(seatsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // Valid nested path inside seatsDir
    const okPath = resolveContainedSeatPath(seatsDir, path.join(seatsDir, "athena-lead", "HANDOVER.md"));
    expect(okPath.ok).toBe(true);

    // Traversal outside seatsDir rejected
    const traversal = resolveContainedSeatPath(seatsDir, path.join(seatsDir, "..", "outside", "HANDOVER.md"));
    expect(traversal.ok).toBe(false);

    // Symlink directory inside seatsDir pointing outside rejected
    const symDir = path.join(seatsDir, "evil-lead");
    fs.symlinkSync(outsideDir, symDir);
    const symEscape = resolveContainedSeatPath(seatsDir, path.join(symDir, "HANDOVER.md"));
    expect(symEscape.ok).toBe(false);

    // Symlink leaf inside seatsDir rejected
    const goodDir = path.join(seatsDir, "good-lead");
    fs.mkdirSync(goodDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "secret.md");
    fs.writeFileSync(outsideFile, "top secret\n");
    const symLeaf = path.join(goodDir, "HANDOVER.md");
    fs.symlinkSync(outsideFile, symLeaf);
    expect(resolveContainedSeatPath(seatsDir, symLeaf).ok).toBe(false);

    // Stale threshold: 65m idle qualifies, 45m idle does not, DESK workspace never qualifies
    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());
    const rollover = makeRolloverAdapter({ seatsDir, store });
    const fixture = buildDemoFixture();
    const baseSpace = fixture.spaces[0]!;
    const now = Date.now();
    const mkSpace = (overrides: Partial<Space>, ageMin: number): Space => ({
      ...baseSpace,
      ...overrides,
      panes: [
        {
          ...baseSpace.panes[0]!,
          paneId: overrides.primaryPaneId ?? baseSpace.primaryPaneId!,
          workspaceId: overrides.workspaceId ?? baseSpace.workspaceId,
          ctxPct: overrides.ctxPct ?? 20,
          updatedAt: now - ageMin * 60_000,
        },
      ],
    });

    const candidates = rollover.computeCandidates([
      mkSpace({ spaceKey: "k-stale-65", workspaceId: "w1", label: "OLD LEAD", status: "idle", ctxPct: 20, primaryPaneId: "w1A:p1" }, 65),
      mkSpace({ spaceKey: "k-fresh-45", workspaceId: "w2", label: "FRESH LEAD", status: "idle", ctxPct: 20, primaryPaneId: "w2A:p1" }, 45),
      mkSpace({ spaceKey: "k-desk", workspaceId: "w4D", label: "DESK", status: "idle", ctxPct: 92, primaryPaneId: "w4D:p1" }, 180),
    ]);
    expect(candidates.map((c) => c.workspaceId)).toEqual(["w1"]);
  });

  it("synthesizes compact <= 4 KB HANDOVER.md with credential redaction and non-local feed filtering while preserving existing non-empty files", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-rollover-synth-"));
    cleanupHandles.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const seatsDir = path.join(tmp, "seats");
    const { binPath } = makeFakeHandoverBin(tmp);

    const fixture = buildDemoFixture();
    const bigText = "Recent progress update with multi-byte emoji-free text: " + "A".repeat(900);
    const space: Space = {
      ...fixture.spaces[0]!,
      workspaceId: "w2D",
      label: "ATHENA",
      local: false,
      ctxPct: 18,
      status: "idle",
      summary: "Coordinating \x1b[32mfleet\x1b[0m with Bearer\x00secretTokenValue1234567890abcdef",
      primaryPaneId: "w2D:p8S",
      panes: [
        {
          ...fixture.spaces[0]!.panes[0]!,
          paneId: "w2D:p8S",
          workspaceId: "w2D",
          cwd: "/Users/alice/Code/desk-v2",
          model: "Gemini 4 Neon (XHigh)",
          local: false,
        },
      ],
      feed: [
        { id: "f1", paneId: "w2D:p8S", role: "user", text: "secret local note", at: "10:00", local: true },
        ...Array.from({ length: 8 }, (_, idx) => ({
          id: `f-pub-${idx}`,
          paneId: "w2D:p8S",
          role: "assistant" as const,
          text: `Item ${idx}: ${bigText} ${["sk", "proj", "supersecretapikey1234567890"].join("-")}`,
          at: `10:0${idx}`,
          local: false,
        })),
      ],
    };

    const md = synthesizeHandoverMarkdown(space, "w2D:p8S", "2026-11-29T18:55:00Z");
    expect(Buffer.byteLength(md, "utf8")).toBeLessThanOrEqual(MAX_SYNTHESIZED_HANDOVER_BYTES);
    expect(md).toContain("# ATHENA Handover");
    expect(md).toContain("w2D:p8S");
    expect(md).toContain("Gemini 4 Neon (XHigh)");
    expect(md).toContain("[secret hidden]");
    expect(md).not.toContain("secretTokenValue1234567890abcdef");
    expect(md).not.toContain(["sk", "proj", "supersecretapikey1234567890"].join("-"));
    expect(md).not.toContain("secret local note");
    expect(md).not.toContain("\x1b");
    // Only last 6 non-local entries included (items 2..7, not 0 or 1)
    expect(md).not.toContain("Item 0:");
    expect(md).not.toContain("Item 1:");
    expect(md).toContain("Item 2:");

    // Clean space without local feed for end-to-end adapter synthesis + preservation check
    const cleanSpace: Space = {
      ...space,
      feed: space.feed.filter((f) => !f.local),
    };
    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());
    const rollover = makeRolloverAdapter({ seatsDir, store, handoverBin: binPath });
    const expectedPath = rollover.resolveCanonicalSeatPath(cleanSpace);
    expect(expectedPath).toBe(path.join(seatsDir, "athena-lead", "HANDOVER.md"));

    // 1) Dry run when HANDOVER.md is missing must NOT write to disk
    const dryRes = await Effect.runPromise(
      rollover.triggerHandover(
        { workspaceId: "w2D", paneId: "w2D:p8S", confirmed: true, dryRun: true, requestId: "synth-dry-1" },
        cleanSpace
      )
    );
    expect(dryRes.ok).toBe(true);
    expect(dryRes.dryRun).toBe(true);
    expect(fs.existsSync(expectedPath)).toBe(false);

    // 2) Real run (dryRun omitted -> false) synthesizes HANDOVER.md with 0600 perms and executes handover
    const liveRes = await Effect.runPromise(
      rollover.triggerHandover(
        { workspaceId: "w2D", paneId: "w2D:p8S", confirmed: true, requestId: "synth-live-1" },
        cleanSpace
      )
    );
    expect(liveRes.ok).toBe(true);
    expect(liveRes.dryRun).toBe(false);
    expect(liveRes.newPaneId).toBe("w2D:p99");
    expect(liveRes.newTabId).toBe("w2D:t99");
    expect(liveRes.oldTabAction).toBe("closed");
    expect(fs.existsSync(expectedPath)).toBe(true);
    const stat = fs.statSync(expectedPath);
    expect(stat.size).toBeGreaterThan(0);
    expect(stat.size).toBeLessThanOrEqual(MAX_SYNTHESIZED_HANDOVER_BYTES);
    expect(stat.mode & 0o777).toBe(0o600);

    // 3) Existing non-empty HANDOVER.md MUST be preserved untouched
    const customHandover = "# Custom Lead Handover\nKeep my exact hand-crafted notes.\n";
    fs.writeFileSync(expectedPath, customHandover, { mode: 0o600 });
    const preserveRes = await Effect.runPromise(
      rollover.triggerHandover(
        { workspaceId: "w2D", paneId: "w2D:p8S", confirmed: true, requestId: "synth-preserve-1" },
        cleanSpace
      )
    );
    expect(preserveRes.ok).toBe(true);
    expect(fs.readFileSync(expectedPath, "utf8")).toBe(customHandover);
  });

  it("allows one-tap remote rollover for ANY live non-private Space without statePath, while blocking private Spaces, DESK, shell panes, and path mismatches", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-rollover-http-"));
    cleanupHandles.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const seatsDir = path.join(tmp, "seats");
    const { binPath, logPath } = makeFakeHandoverBin(tmp);

    const fixture = buildDemoFixture();
    const now = Date.now();
    // Fresh non-private Space (ctxPct=12%, updated 2 min ago -> NOT in rolloverCandidates)
    const freshAthena: Space = {
      ...fixture.spaces[0]!,
      spaceKey: spaceKey("ATHENA"),
      workspaceId: "w2D",
      label: "ATHENA",
      isAthena: true,
      local: false,
      ctxPct: 12,
      status: "idle",
      primaryPaneId: "w2D:p8S",
      panes: [
        {
          ...fixture.spaces[0]!.panes[0]!,
          paneId: "w2D:p8S",
          workspaceId: "w2D",
          agent: "agy",
          status: "idle",
          ctxPct: 12,
          local: false,
          updatedAt: now - 2 * 60_000,
        },
        {
          ...fixture.spaces[0]!.panes[0]!,
          paneId: "w2D:pSH",
          workspaceId: "w2D",
          agent: "shell",
          status: "idle",
          ctxPct: null,
          local: false,
          updatedAt: now - 2 * 60_000,
        },
      ],
      feed: [
        {
          id: "pub-1",
          paneId: "w2D:p8S",
          role: "assistant",
          text: "Ready for next brief.",
          at: "11:45",
          local: false,
        },
      ],
    };

    const privateSpace: Space = {
      ...freshAthena,
      spaceKey: spaceKey("PERSONAL TAX"),
      workspaceId: "w9P",
      label: "PERSONAL TAX",
      isAthena: false,
      local: true,
      primaryPaneId: "w9P:p1",
      panes: [{ ...freshAthena.panes[0]!, paneId: "w9P:p1", workspaceId: "w9P", local: true }],
    };

    const deskSpace: Space = {
      ...freshAthena,
      spaceKey: spaceKey("DESK"),
      workspaceId: "w4D",
      label: "DESK",
      isAthena: false,
      local: false,
      primaryPaneId: "w4D:p1",
      panes: [{ ...freshAthena.panes[0]!, paneId: "w4D:p1", workspaceId: "w4D", local: false }],
    };

    const allSpaces = [freshAthena, privateSpace, deskSpace];
    const store = createSqliteEventStore(":memory:");
    const localPort = await listenPort0();
    const remotePort = await listenPort0();
    const cfg = await Effect.runPromise(
      loadConfig({
        port: localPort,
        stateDir: tmp,
        seatsDir,
        tailnet: {
          enabled: true,
          port: remotePort,
          host: "desk.example.ts.net",
          https: true,
          logins: ["alice@example.com"],
        },
      })
    );

    const herdr = makeHerdrAdapter({
      deskV1StateDir: "/tmp/unused",
      seatsDir,
      scratchDir: tmp,
      userName: "Alice",
      store,
      fixture: { spaces: allSpaces, permissions: [] },
    });
    const askJake = makeAskJakeAdapter({ deskV1StateDir: "/tmp/unused", store, fixtureDecisions: [] });
    const rollover = makeRolloverAdapter({ seatsDir, store, handoverBin: binPath });
    const guard = makeSecurityGuard({ localPort, devOrigins: [], tailnet: cfg.tailnet });

    let localRef: DeskServerHandle | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      stateDir: tmp,
      getSnapshot: () => localRef!.getSnapshot(),
      herdr,
      askJake,
      store,
      stderrLog: () => {},
    });

    const localSrv = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice },
      { portKind: "local", pollMs: 0 }
    );
    localRef = localSrv;
    const remoteSrv = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice },
      { portKind: "remote", pollMs: 0 }
    );
    const snap = await localSrv.refreshSnapshot();
    remoteSrv.pushExternalSnapshot(snap);
    // Confirm ATHENA is NOT in rolloverCandidates (ctxPct=12%, idle=2m)
    expect(snap.rolloverCandidates.some((c) => c.workspaceId === "w2D")).toBe(false);

    await new Promise<void>((resolve, reject) => {
      localSrv.server.once("error", reject);
      localSrv.server.listen(localPort, "127.0.0.1", () => resolve());
    });
    await new Promise<void>((resolve, reject) => {
      remoteSrv.server.once("error", reject);
      remoteSrv.server.listen(remotePort, "127.0.0.1", () => resolve());
    });
    cleanupHandles.push(async () => {
      await remoteSrv.close();
      await localSrv.close();
      store.close();
    });

    const localBase = `http://127.0.0.1:${localPort}`;

    // Pair a native iOS device (Bearer token + Face ID unlock token)
    const pairRes = await httpPostJson(
      localPort,
      "/api/devices/pair",
      { Origin: localBase },
      { label: "iPhone" }
    );
    expect(pairRes.status).toBe(200);
    const pairCode = String(pairRes.json.code ?? "");
    expect(pairCode.length).toBeGreaterThan(0);

    const claimRes = await httpPostJson(
      remotePort,
      "/api/claim",
      {
        Host: "desk.example.ts.net",
        "Tailscale-User-Login": "alice@example.com",
      },
      { code: pairCode, label: "iPhone", returnToken: true }
    );
    expect(claimRes.status).toBe(200);
    const claimToken = String(claimRes.json.token ?? "");
    const claimUnlockSecret = String(claimRes.json.localUnlockSecret ?? "");
    expect(claimToken.length).toBeGreaterThan(0);
    expect(claimUnlockSecret.length).toBeGreaterThan(0);

    const unlockRes = await httpPostJson(
      remotePort,
      "/api/local-unlock",
      {
        Host: "desk.example.ts.net",
        "Tailscale-User-Login": "alice@example.com",
        Authorization: `Bearer ${claimToken}`,
      },
      { localUnlockSecret: claimUnlockSecret }
    );
    expect(unlockRes.status).toBe(200);
    const localUnlockToken = String(unlockRes.json.localUnlockToken ?? "");
    expect(localUnlockToken.length).toBeGreaterThan(0);

    const remoteHdrs = {
      Host: "desk.example.ts.net",
      "Tailscale-User-Login": "alice@example.com",
      Authorization: `Bearer ${claimToken}`,
    };

    // 1) One-tap remote rollover on ATHENA (NOT in rolloverCandidates, statePath omitted, dryRun omitted) -> 200 OK
    const oneTapRes = await httpPostJson(remotePort, "/api/rollover", remoteHdrs, {
      workspaceId: "w2D",
      paneId: "w2D:p8S",
      confirmed: true,
      requestId: "iphone-onetap-1",
    });
    expect(oneTapRes.status).toBe(200);
    expect(oneTapRes.json.ok).toBe(true);
    expect(oneTapRes.json.dryRun).toBe(false);
    expect(oneTapRes.json.newPaneId).toBe("w2D:p99");
    expect(oneTapRes.json.newTabId).toBe("w2D:t99");
    expect(oneTapRes.json.oldTabAction).toBe("closed");

    // Verify HANDOVER.md was auto-synthesized and passed to ff-neon-handover
    const synthesizedPath = path.join(seatsDir, "athena-lead", "HANDOVER.md");
    expect(fs.existsSync(synthesizedPath)).toBe(true);
    const logLines = fs.readFileSync(logPath, "utf8").trim().split("\n");
    expect(logLines.length).toBe(1);

    // 2) Remote rollover STILL blocks private local Space (even with valid X-Desk-Local-Unlock!)
    const privRes = await httpPostJson(
      remotePort,
      "/api/rollover",
      { ...remoteHdrs, "X-Desk-Local-Unlock": localUnlockToken },
      {
        workspaceId: "w9P",
        paneId: "w9P:p1",
        confirmed: true,
        requestId: "iphone-priv-1",
      }
    );
    expect(privRes.status).toBe(403);

    // 3) Protected DESK workspace refused on BOTH remote AND local ports
    const remoteDeskRes = await httpPostJson(remotePort, "/api/rollover", remoteHdrs, {
      workspaceId: "w4D",
      paneId: "w4D:p1",
      confirmed: true,
      requestId: "iphone-desk-1",
    });
    expect(remoteDeskRes.status).toBe(403);

    const localDeskRes = await httpPostJson(
      localPort,
      "/api/rollover",
      { Origin: localBase },
      {
        workspaceId: "w4D",
        paneId: "w4D:p1",
        confirmed: true,
        requestId: "local-desk-1",
      }
    );
    expect(localDeskRes.status).toBe(403);

    // 4) Remote rollover refuses shell pane
    const shellRes = await httpPostJson(remotePort, "/api/rollover", remoteHdrs, {
      workspaceId: "w2D",
      paneId: "w2D:pSH",
      confirmed: true,
      requestId: "iphone-shell-1",
    });
    expect(shellRes.status).toBe(403);

    // 5) Remote rollover refuses mismatched/traversal explicit statePath
    const mismatchRes = await httpPostJson(remotePort, "/api/rollover", remoteHdrs, {
      workspaceId: "w2D",
      paneId: "w2D:p8S",
      statePath: path.join(seatsDir, "other-lead", "HANDOVER.md"),
      confirmed: true,
      requestId: "iphone-mismatch-1",
    });
    expect(mismatchRes.status).toBe(403);

    const travRes = await httpPostJson(remotePort, "/api/rollover", remoteHdrs, {
      workspaceId: "w2D",
      paneId: "w2D:p8S",
      statePath: path.join(seatsDir, "..", "etc", "passwd"),
      confirmed: true,
      requestId: "iphone-trav-1",
    });
    expect(travRes.status).toBe(403);
  });

  it("blocks concurrent rollovers for the same workspace and protects protectedWorkspaceId even without ownerSpace", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-rollover-lock-"));
    cleanupHandles.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const seatsDir = path.join(tmp, "seats");
    const seatFile = path.join(seatsDir, "athena-lead", "HANDOVER.md");
    fs.mkdirSync(path.dirname(seatFile), { recursive: true });
    fs.writeFileSync(seatFile, "# Handover\nReady.\n", { mode: 0o600 });

    const slowBin = path.join(tmp, "slow-ok.mjs");
    fs.writeFileSync(
      slowBin,
      `#!/usr/bin/env node
setTimeout(() => console.log(JSON.stringify({ ok: true, new_pane: "w2D:p88", new_tab: "w2D:t88", old_tab_action: "closed" })), 250);
`,
      { mode: 0o700 }
    );
    fs.chmodSync(slowBin, 0o700);

    const store = createSqliteEventStore(":memory:");
    cleanupHandles.push(() => store.close());
    const rollover = makeRolloverAdapter({
      seatsDir,
      store,
      handoverBin: slowBin,
      protectedWorkspaceId: "w4D",
    });

    // Protected workspace ID refused even when ownerSpace is omitted
    const selfBlocked = await Effect.runPromise(
      rollover.triggerHandover({
        workspaceId: "w4D",
        paneId: "w4D:p1",
        statePath: seatFile,
        confirmed: true,
        requestId: "self-block-1",
      })
    );
    expect(selfBlocked.ok).toBe(false);
    expect(selfBlocked.error).toMatch(/protected/i);

    // Concurrent rollover for the same workspace returns in-progress conflict; lock clears afterward
    const firstP = Effect.runPromise(
      rollover.triggerHandover({
        workspaceId: "w2D",
        paneId: "w2D:p8S",
        statePath: seatFile,
        confirmed: true,
        requestId: "conc-1",
      })
    );
    const secondRes = await Effect.runPromise(
      rollover.triggerHandover({
        workspaceId: "w2D",
        paneId: "w2D:p8S",
        statePath: seatFile,
        confirmed: true,
        requestId: "conc-2",
      })
    );
    expect(secondRes.ok).toBe(false);
    expect(secondRes.error).toMatch(/already in progress/i);

    const firstRes = await firstP;
    expect(firstRes.ok).toBe(true);
    expect(firstRes.newPaneId).toBe("w2D:p88");

    // Lock is released once the first rollover finishes
    const thirdRes = await Effect.runPromise(
      rollover.triggerHandover({
        workspaceId: "w2D",
        paneId: "w2D:p8S",
        statePath: seatFile,
        confirmed: true,
        requestId: "conc-3",
      })
    );
    expect(thirdRes.ok).toBe(true);
  });
});
