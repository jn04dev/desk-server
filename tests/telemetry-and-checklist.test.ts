import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildDemoFixture,
  extractDeterministicChecklist,
  loadConfiguredMachines,
  makeChecklistService,
  parseGcpBurstOutput,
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

describe("Running checklist extractor", () => {
  it("extracts deterministic running checklist items including blocked decisions and active work", () => {
    const fixture = buildDemoFixture();
    const workerSpace = fixture.spaces.find((s) => s.workspaceId === "w2T")!;
    const items = extractDeterministicChecklist(workerSpace, fixture.decisions);
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(items.some((i) => i.status === "blocked" && i.text.includes("J-001"))).toBe(true);
  });

  it("always serves live checklists, and leaves a demo fixture's own checklists alone", () => {
    const fixture = buildDemoFixture();
    const space = fixture.spaces.find((s) => s.workspaceId === "w2T")!;
    const stale = { ...space, checklist: [], checklistSource: "hydrogen" as const };

    const live = makeChecklistService().enrichSpaces([stale], fixture.decisions)[0]!;
    expect(live.checklistSource).toBe("live");
    expect(live.checklist.some((i) => i.text.includes("J-001"))).toBe(true);

    expect(makeChecklistService({ enabled: false }).enrichSpaces([space], fixture.decisions)[0]).toBe(space);
  });
});
