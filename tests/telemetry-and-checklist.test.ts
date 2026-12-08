import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildDemoFixture,
  buildHydrogenInputPayload,
  createSqliteEventStore,
  extractDeterministicChecklist,
  HYDROGEN_AUTH_BACKOFF_MS,
  isEligibleForHydrogen,
  loadConfiguredMachines,
  makeChecklistService,
  parseGcpBurstOutput,
  parseHydrogenChecklistOutput,
  parseMiniAgentsOutput,
  parseMiniStatusOutput,
  parseVmStatFreeBytes,
  readLicenceRoutes,
  readQuotaAccountFile,
  readWeeklyTokenLedger,
} from "@desk-v2/server";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Fleet telemetry parsers & security boundaries", () => {
  it("loads configured machines dynamically from config.json and rejects invalid hosts/flags", () => {
    const dir = makeTempDir("desk-v2-cfg-");
    try {
      fs.writeFileSync(
        path.join(dir, "config.json"),
        JSON.stringify({
          machines: [
            { label: "Mac" },
            { label: "MiniA", host: "mini-a.local", herdr: "/opt/homebrew/bin/herdr" },
            { label: "BadFlag", host: "-oProxyCommand=evil", herdr: "herdr" },
            { label: "BadHerdr", host: "mini-b.local", herdr: "/bin/sh" },
          ],
        })
      );
      const list = loadConfiguredMachines(dir);
      expect(list.map((m) => m.label)).toEqual(["Mac", "MiniA"]);
      expect(list[1]?.host).toBe("mini-a.local");
      expect(list[1]?.kind).toBe("mini");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("strictly parses mini STATUS_READ and drops arbitrary injected text", () => {
    const valid = [
      "clock=1764192000 4 14",
      "page_size=16384",
      "pages=100000 200000 50000",
      "disk_kb=104857600",
      "jobs=2",
      "suites=1",
      "watch=1764191900 false 4",
      "load=3.45",
      "cpus=10",
      "containers=3",
      "",
    ].join("\n");
    const parsed = parseMiniStatusOutput(valid);
    expect(parsed).not.toBeNull();
    expect(parsed?.mode).toBe("day");
    expect(parsed?.jobs).toBe(2);
    expect(parsed?.suites).toBe(1);
    expect(parsed?.containers).toBe(3);
    expect(parsed?.load1m).toBe(3.45);
    expect(parsed?.cpus).toBe(10);
    expect(parsed?.diskFreeGb).toBe(100);

    // Extra injected lines or unexpected characters must fail closed
    expect(parseMiniStatusOutput(valid + "extra=evil\n")).toBeNull();
    expect(parseMiniStatusOutput("clock=evil;rm -rf /\n")).toBeNull();
  });

  it("strictly parses mini agent list, vm_stat, and GCP burst JSON", () => {
    const ag = parseMiniAgentsOutput(
      JSON.stringify({
        result: {
          agents: [
            { agent: "agy", agent_status: "working", title: "secret text dropped" },
            { agent: "claude", agent_status: "idle" },
          ],
        },
      })
    );
    expect(ag?.total).toBe(2);
    expect(ag?.working).toBe(1);
    expect(ag?.byKind.agy).toBe(1);
    expect(ag?.byKind.claude).toBe(1);
    expect(parseMiniAgentsOutput("not json")).toBeNull();

    const vmOut = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               1000.",
      "Pages inactive:                           2000.",
      "Pages speculative:                         500.",
    ].join("\n");
    expect(parseVmStatFreeBytes(vmOut)).toBe(16384 * 3500);

    const gcp = parseGcpBurstOutput(
      JSON.stringify({
        ok: true,
        costs: { running_count: 1, stopped_count: 2, combined_current_usd_hr: 0.145 },
        ledger_month_to_date_usd: 12.5,
        monthly_spend_cap_usd: 280,
      })
    );
    expect(gcp).toEqual({
      running: 1,
      stopped: 2,
      hourlyUsd: 0.145,
      mtdUsd: 12.5,
      capUsd: 280,
    });
    expect(parseGcpBurstOutput(JSON.stringify({ ok: false }))).toBeNull();
  });

  it("reads quota files with O_NOFOLLOW and inspects licence swap records by lstat ONLY", () => {
    const home = makeTempDir("desk-v2-home-");
    try {
      const usageDir = path.join(home, ".cache", "claude-usage");
      const poolDir = path.join(home, ".claude-pool");
      fs.mkdirSync(usageDir, { recursive: true });
      fs.mkdirSync(poolDir, { recursive: true });

      const nowIso = new Date().toISOString();
      fs.writeFileSync(
        path.join(usageDir, "g.json"),
        JSON.stringify({
          account: "g",
          sessionUsage: 62,
          sessionResetAt: null,
          weeklyUsage: 38,
          weeklyResetAt: null,
          seenAt: nowIso,
        })
      );
      // Symlink must be refused by O_NOFOLLOW
      const target = path.join(home, "outside.json");
      fs.writeFileSync(target, JSON.stringify({ account: "c", weeklyUsage: 50, seenAt: nowIso }));
      fs.symlinkSync(target, path.join(usageDir, "c.json"));

      // Unreadable 0000 swap record still detected by lstat without ever opening it!
      const swapFile = path.join(poolDir, ".active-default.json");
      fs.writeFileSync(swapFile, "NEVER_OPENED_SECRET_DATA");
      fs.chmodSync(swapFile, 0o000);

      const gq = readQuotaAccountFile(home, "g");
      const cq = readQuotaAccountFile(home, "c");
      expect(gq.state).toBe("ok");
      expect(gq.sessionPct).toBe(62);
      expect(gq.weekPct).toBe(38);
      expect(cq.state).toBe("unreadable"); // symlink refused

      const licences = readLicenceRoutes(home, [gq, cq]);
      const cLic = licences.find((l) => l.route === "c");
      const cxLic = licences.find((l) => l.route === "cx");
      expect(cLic?.status).toBe("swapped");
      expect(cLic?.goesTo).toContain("unopened");
      expect(cxLic?.status).toBe("own");

      // Ledger reader returns 7 days gracefully when ledger missing
      const ledger = readWeeklyTokenLedger(home, null);
      expect(ledger.tokenDays.length).toBe(7);
      expect(ledger.weeklyTotalTokens).toBe(0);
    } finally {
      try {
        fs.chmodSync(path.join(home, ".claude-pool", ".active-default.json"), 0o600);
      } catch {
        // ignore
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Running checklist extractor & Hydrogen privacy boundary", () => {
  it("extracts deterministic running checklist items including blocked decisions and active work", () => {
    const fixture = buildDemoFixture();
    const workerSpace = fixture.spaces.find((s) => s.workspaceId === "w2T")!;
    const items = extractDeterministicChecklist(workerSpace, fixture.decisions);
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(items.some((i) => i.status === "blocked" && i.text.includes("J-001"))).toBe(true);
  });

  it("refuses Hydrogen eligibility for any local !== false Space or pane and strips local feed items", () => {
    const fixture = buildDemoFixture();
    const publicSpace = fixture.spaces[1]!;
    expect(isEligibleForHydrogen(publicSpace)).toBe(true);

    const privateSpace = { ...publicSpace, local: true };
    expect(isEligibleForHydrogen(privateSpace)).toBe(false);

    const privatePaneSpace = {
      ...publicSpace,
      local: false,
      panes: publicSpace.panes.map((p) => ({ ...p, local: true })),
    };
    expect(isEligibleForHydrogen(privatePaneSpace)).toBe(false);

    const mixedFeedSpace = {
      ...publicSpace,
      feed: [
        ...publicSpace.feed,
        {
          id: "secret-1",
          paneId: "w3A:p1",
          role: "assistant" as const,
          text: "PRIVATE COMPENSATION $999,999",
          at: new Date().toISOString(),
          local: true,
        },
      ],
    };
    const { payloadJson } = buildHydrogenInputPayload(mixedFeedSpace, []);
    expect(payloadJson).not.toContain("999,999");
  });

  it("parses Hydrogen JSON envelope and strips em-dashes safely", () => {
    const out = JSON.stringify({
      status: "SUCCESS",
      response: JSON.stringify({
        items: [
          { text: "Built Fleet Stats Bar — live telemetry ready", status: "done" },
          { text: "Running Playwright verification on Worker A", status: "in_progress" },
        ],
      }),
    });
    const parsed = parseHydrogenChecklistOutput("k1", out);
    expect(parsed?.length).toBe(2);
    expect(parsed?.[0]?.source).toBe("hydrogen");
    expect(parsed?.[0]?.text).not.toContain("\u2014");
    expect(parsed?.[1]?.status).toBe("in_progress");
  });

  it("does not spawn agy in the background by default, while manual Summarize still runs and caches", async () => {
    const dir = makeTempDir("desk-v2-chk-default-");
    const store = createSqliteEventStore(path.join(dir, "desk-v2.db"));
    try {
      const counterFile = path.join(dir, "spawns.log");
      const fakeAgy = path.join(dir, "fake-agy.sh");
      fs.writeFileSync(
        fakeAgy,
        `#!/bin/sh
echo "run" >> ${JSON.stringify(counterFile)}
printf '%s\\n' '{"status":"SUCCESS","response":"{\\"items\\":[{\\"text\\":\\"Manual Hydrogen summary\\",\\"status\\":\\"done\\"}]}"}'
`,
        { mode: 0o700 }
      );
      const fixture = buildDemoFixture();
      const publicSpace = { ...fixture.spaces[1]!, checklist: [], checklistSource: "live" as const };
      const svc = makeChecklistService({
        stateDir: dir,
        store,
        agyBin: fakeAgy,
      });

      const enriched = svc.enrichSpaces([publicSpace], fixture.decisions);
      expect(enriched[0]?.checklistSource).toBe("live");
      await new Promise((r) => setTimeout(r, 80));
      expect(fs.existsSync(counterFile)).toBe(false);

      const res = await svc.triggerSummarize(publicSpace, fixture.decisions, true);
      expect(res.ok).toBe(true);
      expect(res.source).toBe("hydrogen");
      expect(res.items[0]?.text).toBe("Manual Hydrogen summary");
      expect(fs.readFileSync(counterFile, "utf8").trim().split("\n")).toHaveLength(1);

      // Cached Hydrogen result is now surfaced by enrichSpaces without re-spawning
      const afterCache = svc.enrichSpaces([publicSpace], fixture.decisions);
      expect(afterCache[0]?.checklistSource).toBe("hydrogen");
      expect(afterCache[0]?.checklist[0]?.text).toBe("Manual Hydrogen summary");
      svc.stop();
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("aborts immediately on OAuth auth failure and trips background backoff circuit breaker", async () => {
    const dir = makeTempDir("desk-v2-chk-oauth-");
    const store = createSqliteEventStore(path.join(dir, "desk-v2.db"));
    try {
      const counterFile = path.join(dir, "spawns.log");
      const fakeAgy = path.join(dir, "fake-agy-oauth.sh");
      fs.writeFileSync(
        fakeAgy,
        `#!/bin/sh
echo "run" >> ${JSON.stringify(counterFile)}
echo "Print mode: silent auth failed; consumerOAuth: starting OAuth flow" >&2
sleep 10
`,
        { mode: 0o700 }
      );
      const fixture = buildDemoFixture();
      const spaceA = { ...fixture.spaces[1]!, checklist: [], checklistSource: "live" as const };
      const spaceB = { ...fixture.spaces[0]!, checklist: [], checklistSource: "live" as const };
      let now = 1_700_000_000_000;
      const svc = makeChecklistService({
        stateDir: dir,
        store,
        autoBackground: true,
        agyBin: fakeAgy,
        timeoutMs: 5_000,
        clock: () => now,
      });

      // Manual summarize detects OAuth stderr quickly (well under 5s timeout) and returns clear reason
      const t0 = Date.now();
      const res = await svc.triggerSummarize(spaceA, fixture.decisions, true);
      expect(Date.now() - t0).toBeLessThan(2_500);
      expect(res.source).toBe("live");
      expect(res.reason).toContain("needs sign-in");
      expect(fs.readFileSync(counterFile, "utf8").trim().split("\n")).toHaveLength(1);

      // Even after 5 minutes (past normal 120s cooldown), background enrichment on another Space stays paused
      now += 5 * 60_000;
      svc.enrichSpaces([spaceB], fixture.decisions);
      await new Promise((r) => setTimeout(r, 80));
      expect(fs.readFileSync(counterFile, "utf8").trim().split("\n")).toHaveLength(1);

      // Past HYDROGEN_AUTH_BACKOFF_MS, circuit breaker allows retry again
      expect(HYDROGEN_AUTH_BACKOFF_MS).toBeGreaterThanOrEqual(30 * 60_000);
      svc.stop();
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
