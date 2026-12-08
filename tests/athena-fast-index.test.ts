import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { describe, expect, it } from "vitest";
import {
  buildDemoFixture,
  buildFtsAndQuery,
  buildFtsOrFallbackQuery,
  createAthenaIndexService,
  createDeskServer,
  createSqliteEventStore,
  extractQueryIdentifiers,
  extractQueryKeywords,
  isAthenaPathDenied,
  makeAskJakeAdapter,
  makeFleetTelemetryAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  parseAthenaHandle,
  type DeskConfig,
} from "@desk-v2/server";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INDEXER_PY = path.join(REPO_ROOT, "scripts", "athena-indexer.py");
const ATHENA_Q_C = path.join(REPO_ROOT, "tools", "athena-q", "athena-q.c");
const ATHENA_IDX_DIR = path.join(REPO_ROOT, "scripts");

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileRel(root: string, rel: string, content: string): string {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

function makeTestConfig(stateDir: string): DeskConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    stateDir,
    deskV1StateDir: stateDir,
    seatsDir: stateDir,
    scratchDir: stateDir,
    userName: "Alice",
    devOrigins: [],
    fixturePath: null,
    tailnet: {
      enabled: true,
      host: "desk.example.ts.net",
      port: 0,
      https: true,
      logins: ["alice@example.com"],
      deviceDays: 30,
    },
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
      lanWorker: { url: "", ttsVoice: "", timeoutS: 15 },
    },
  };
}

function buildSyntheticVault(baseDir: string): { vaultRoot: string; oracleRoot: string; outsideFile: string } {
  const vaultRoot = path.join(baseDir, "vault");
  const oracleRoot = path.join(baseDir, "oracle-corpora");
  const outsideFile = path.join(baseDir, "outside-secret.md");
  fs.mkdirSync(vaultRoot, { recursive: true });
  fs.mkdirSync(oracleRoot, { recursive: true });
  fs.writeFileSync(outsideFile, "# Outside Vault Secret\nShould never be indexed via symlink.\n", "utf8");

  // 1. Command Centre daily note + active threads
  writeFileRel(
    vaultRoot,
    "00 Command Centre/daily/2026-12-01.md",
    "---\ntitle: Daily Note 2026-12-01\ndate: 2026-12-01\n---\n# 2026-12-01\nFocus today: ATHENA Fast Index v1 launch and Northwind booking review.\n"
  );
  writeFileRel(
    vaultRoot,
    "00 Command Centre/active-threads.md",
    "---\ntitle: Active Threads\ndate: 2026-12-01\n---\n# Active Threads\n- Project Aurora masterplan survey finalized at 11.6 ha.\n- ERP v2 webhook migration tracking PR #10 and ACME-490.\n"
  );

  // 2. Exact-ID, money, and area precision fixtures + near-miss decoys
  writeFileRel(
    vaultRoot,
    "03 Northwind/Contracts/HL-192-summary.md",
    "---\ntitle: Contract HL-192 Summary\ndate: 2026-11-18\n---\n# Contract HL-192\nUnit C-08 signed for $1,250,000 on 2026-11-18.\nReference ticket ACME-490 and PR #10.\n"
  );
  writeFileRel(
    vaultRoot,
    "03 Northwind/Contracts/HL-19-decoy.md",
    "---\ntitle: Contract HL-19 and HL-1920 Decoys\ndate: 2026-11-10\n---\n# Decoy Contracts\nContract HL-19 and HL-1920 had a small deposit of $1,250 and lot 1.6 ha.\n"
  );

  // 3. Bi-temporal supersession: newer DD (11.6 ha) replaces older note (12 ha)
  writeFileRel(
    vaultRoot,
    "03 Northwind/Aurora/DD - Site Area Ruling.md",
    [
      "---",
      "title: DD - Project Aurora Site Area Ruling",
      "type: dd",
      "entity: aurora",
      "valid_from: 2026-10-15",
      "facts:",
      "  - subject: aurora",
      "    attribute: site_area",
      "    value: 11.6",
      "    unit: ha",
      "    valid_from: 2026-10-15",
      "---",
      "# Site Area Ruling",
      "Official survey confirmed Project Aurora site area is 11.6 ha as of 2026-10-15.",
      "Fact: aurora | masterplan_phase = Phase 2",
      "",
    ].join("\n")
  );
  writeFileRel(
    vaultRoot,
    "03 Northwind/Aurora/MN - Early Survey Estimate.md",
    [
      "---",
      "title: MN - Early Survey Estimate",
      "type: mn",
      "entity: aurora",
      "valid_from: 2026-07-12",
      "facts:",
      "  - subject: aurora",
      "    attribute: site_area",
      "    value: 12",
      "    unit: ha",
      "    valid_from: 2026-07-12",
      "---",
      "# Early Estimate",
      "Initial rough estimate listed Project Aurora as 12 ha.",
      "",
    ].join("\n")
  );

  // 4. Temporal conflict fixture: equal authority + missing/tied dates with distinct values
  writeFileRel(
    vaultRoot,
    "02 Acme/DD - Governance Quorum A.md",
    "---\ntitle: DD - Governance Quorum A\ntype: dd\nentity: acme\nfacts:\n  - subject: acme\n    attribute: quorum_seats\n    value: 5\n---\nQuorum is 5 seats.\n"
  );
  writeFileRel(
    vaultRoot,
    "02 Acme/DD - Governance Quorum B.md",
    "---\ntitle: DD - Governance Quorum B\ntype: dd\nentity: acme\nfacts:\n  - subject: acme\n    attribute: quorum_seats\n    value: 7\n---\nQuorum is 7 seats.\n"
  );

  // 5. Bilingual Spanish + accented note + person mention (Alice)
  writeFileRel(
    vaultRoot,
    "01 Meetings & Comms/01 Processed/MN - Agua Concepcion.md",
    "---\ntitle: MN - Agua Concepcion with Alice\ndate: 2026-11-22\n---\n# Acuerdos de Agua\nAlice revisó los derechos de agua en Concepción para la finca agrícola.\n"
  );

  // 6. Curated 06 Work Projects: AGENTS.md, PJL, active PIC, closed PIC, AND excluded artifact tree
  writeFileRel(
    vaultRoot,
    "06 Work Projects/erp-upgrade/AGENTS.md",
    "# ERP Upgrade Agents\nProduction deployment rules for ERP v2.\n"
  );
  writeFileRel(
    vaultRoot,
    "06 Work Projects/erp-upgrade/PJL - ERP Upgrade.md",
    "---\ntitle: PJL ERP Upgrade\ndate: 2026-11-28\n---\n# Project Log\nCompleted billing webhook cutover.\n"
  );
  writeFileRel(
    vaultRoot,
    "06 Work Projects/erp-upgrade/pickups/PIC - Open Cutover.md",
    "---\ntitle: PIC - Open Cutover\nstatus: active\ndate: 2026-11-30\n---\n# Open Pickup\nVerify inventory sync before cutover.\n"
  );
  writeFileRel(
    vaultRoot,
    "06 Work Projects/erp-upgrade/pickups/PIC - Archived Old.md",
    "---\ntitle: PIC - Archived Old\nstatus: closed\ndate: 2026-08-01\n---\n# Archived Pickup\nLegacy deprecated_archive_marker_xyz item.\n"
  );
  writeFileRel(
    vaultRoot,
    "06 Work Projects/erp-upgrade/runs/artifact-dump.md",
    "# Agent Run Log\nShould be excluded_artifact_marker_999 by curated allowlist.\n"
  );

  // 7. Excluded folders + hardcoded privacy denylist files + symlinks
  writeFileRel(vaultRoot, "10 Tools/tool-notes.md", "excluded_tools_marker_111\n");
  writeFileRel(vaultRoot, "99 Archive/old-note.md", "excluded_archive_folder_222\n");
  writeFileRel(vaultRoot, "08 Personal/Health/labs.md", "PRIVATE_HEALTH_SECRET_ALPHA\n");
  writeFileRel(vaultRoot, "08 Personal/Tax/return-2026.md", "PRIVATE_TAX_SECRET_BETA\n");
  writeFileRel(vaultRoot, "03 Northwind/Commissions/sales-commissions.md", "PRIVATE_COMMISSIONS_GAMMA\n");
  writeFileRel(vaultRoot, "02 Acme/Executive Compensation/salaries.md", "PRIVATE_COMPENSATION_DELTA\n");
  writeFileRel(vaultRoot, "03 Northwind/.env.local", "API_KEY=should_never_index\n");
  writeFileRel(vaultRoot, "03 Northwind/private.key", "PRIVATE_KEY_FILE_EPSILON\n");

  // Symlink escapes inside allowlisted directory
  fs.symlinkSync(outsideFile, path.join(vaultRoot, "03 Northwind/escaped-symlink.md"));
  fs.symlinkSync(
    path.join(vaultRoot, "08 Personal/Health/labs.md"),
    path.join(vaultRoot, "03 Northwind/health-symlink.md")
  );

  // 8. Secrets-pattern chunk filter fixture (clean paragraph kept, secret paragraph dropped)
  writeFileRel(
    vaultRoot,
    "07 Knowledge/security-note.md",
    [
      "---",
      "title: Security Hygiene Note",
      "date: 2026-11-29",
      "---",
      "# Clean Section",
      "Normal non-secret operational checklist item safe_hygiene_marker.",
      "",
      "# Leaked Token Section",
      `Accidentally pasted token ${["sk", "proj", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"].join("-")} here.`,
      "",
      "# Leaked Card Section",
      "Test card 4532 0151 1283 0366 should be dropped by Luhn filter.",
      "",
    ].join("\n")
  );

  // 9. Local House Oracle under oracle-corpora/oracle-forge-corpus/<name>/distilled/
  writeFileRel(
    oracleRoot,
    "oracle-forge-corpus/ops-runbooks/distilled/b01/unit-01.md",
    "---\ntitle: Production Rollback Unit\ndate: 2026-11-04\n---\n# Rollback Guard\nAlways verify pg_dump checksum before production database migration.\n"
  );

  return { vaultRoot, oracleRoot, outsideFile };
}

describe("ATHENA Fast Index v1 — Query Planner & Privacy Guards", () => {
  it("normalizes exact IDs, money ($1,250 vs $1,250,000/$1.25M), areas, and strips EN/ES stop-words", () => {
    expect(extractQueryIdentifiers("Check HL-192 and C-08 on 2026-11-18 PR #10")).toEqual([
      "2026-11-18",
      "HL-192",
      "C-08",
      "PR#10",
    ]);
    expect(extractQueryIdentifiers("$1,250")).toEqual(["MONEY:1250"]);
    expect(extractQueryIdentifiers("$1,250,000")).toEqual(["MONEY:1250000"]);
    expect(extractQueryIdentifiers("$1.25M")).toEqual(["MONEY:1250000"]);
    expect(extractQueryIdentifiers("11.6 ha vs 1.6 hectares")).toEqual(["AREA:11.6HA", "AREA:1.6HA"]);

    const kws = extractQueryKeywords("what did we decide about the Concepción water rights de la finca?");
    expect(kws).toEqual(["decide", "concepcion", "water", "rights", "finca"]);
    expect(buildFtsAndQuery(kws)).toBe('"decide" AND "concepcion" AND "water" AND "rights" AND "finca"');
    const orFallback = buildFtsOrFallbackQuery(kws, 3);
    expect(orFallback).toBe('"concepcion" OR "decide" OR "rights"');

    // Privacy denylist & handle parser (including segment-level Health/Tax parity, preserving hyphenated oracle slugs)
    expect(isAthenaPathDenied("08 Personal/Health/labs.md")).toBe(true);
    expect(isAthenaPathDenied("08 Personal/Tax/2026.md")).toBe(true);
    expect(isAthenaPathDenied("02 Acme/Tax/filings.md")).toBe(true);
    expect(isAthenaPathDenied("03 Northwind/Health/clinic.md")).toBe(true);
    expect(isAthenaPathDenied("03 Northwind/Commissions/q4.md")).toBe(true);
    expect(isAthenaPathDenied("02 Acme/Compensation/plan.md")).toBe(true);
    expect(isAthenaPathDenied("03 Northwind/.env.production")).toBe(true);
    expect(isAthenaPathDenied("03 Northwind/cert.pem")).toBe(true);
    expect(isAthenaPathDenied(".m365-tokens/token.json")).toBe(true);
    expect(isAthenaPathDenied("03 Northwind/Aurora/DD - Site Area Ruling.md")).toBe(false);
    expect(isAthenaPathDenied("oracle/oracle-forge-corpus/compliance-tax-payments-region/distilled/u1.md")).toBe(false);

    expect(parseAthenaHandle("03 Northwind/Aurora/DD - Site Area Ruling.md:L1-L15")).toEqual({
      relPath: "03 Northwind/Aurora/DD - Site Area Ruling.md",
      startLine: 1,
      endLine: 15,
    });
    expect(parseAthenaHandle("../08 Personal/Health/labs.md:L1")).toBeNull();
    expect(parseAthenaHandle("08 Personal/Health/labs.md:L1-L10")).toBeNull();
    expect(parseAthenaHandle("/etc/passwd:L1")).toBeNull();
  });

  it("enforces Darwin SF_DATALESS, EDEADLK, and byte-count mismatch as cloud_only_skipped", () => {
    const pyCheck = [
      "import errno, os, sys, tempfile, types",
      `sys.path.insert(0, ${JSON.stringify(ATHENA_IDX_DIR)})`,
      "import importlib.util",
      `spec = importlib.util.spec_from_file_location('athena_indexer', ${JSON.stringify(INDEXER_PY)})`,
      "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)",
      "pol = mod.enforce_no_hydrate_policy()",
      "if sys.platform == 'darwin': assert pol['applied'] is True and pol['after'] == 1, pol",
      "assert mod.is_stat_dataless(types.SimpleNamespace(st_flags=0x40000000)) is True",
      "assert mod.is_stat_dataless(types.SimpleNamespace(st_flags=0)) is False",
      "tmp = tempfile.mkdtemp(prefix='athena-dl-')",
      "f = os.path.join(tmp, 'note.md'); open(f, 'wb').write(b'hello world')",
      "orig_lstat = os.lstat",
      "def fake_dl(p):",
      "  s = orig_lstat(p)",
      "  return types.SimpleNamespace(st_mode=s.st_mode, st_size=s.st_size, st_mtime_ns=s.st_mtime_ns, st_flags=0x40000000)",
      "os.lstat = fake_dl",
      "data, _, skip, reason = mod.safe_read_local_file(f, [os.path.realpath(tmp)])",
      "assert data is None and skip == 'cloud_only_skipped' and reason == 'sf_dataless', (skip, reason)",
      "def fake_edeadlk(p): raise OSError(errno.EDEADLK, 'dataless')",
      "os.lstat = fake_edeadlk",
      "data2, _, skip2, _ = mod.safe_read_local_file(f, [os.path.realpath(tmp)])",
      "assert data2 is None and skip2 == 'cloud_only_skipped'",
      "os.lstat = orig_lstat",
      "orig_read = os.read",
      "os.read = lambda fd, n: b''",
      "data3, _, skip3, reason3 = mod.safe_read_local_file(f, [os.path.realpath(tmp)])",
      "os.read = orig_read",
      "assert data3 is None and skip3 == 'cloud_only_skipped' and 'size_mismatch' in reason3, (skip3, reason3)",
      "print('NOHYDRATE_OK')",
    ].join("\n");

    const out = execFileSync("python3", ["-c", pyCheck], { encoding: "utf8" });
    expect(out.trim()).toBe("NOHYDRATE_OK");
  });
});

describe("ATHENA Fast Index v1 — End-to-End Indexer, Loopback API, and arm64 athena-q CLI", () => {
  it("indexes allowlist cleanly, enforces privacy/temporal/exact-ID precision, rejects remote Tailscale, and serves athena-q fast", async () => {
    const tmp = makeTmpDir("desk-v2-athena-e2e-");
    const { vaultRoot, oracleRoot } = buildSyntheticVault(tmp);
    const dataDir = path.join(tmp, ".athena");
    const dbPath = path.join(dataDir, "index.db");
    const startCardPath = path.join(dataDir, "start-card.json");
    const metricsPath = path.join(dataDir, "recall-metrics.jsonl");
    const store = createSqliteEventStore(path.join(tmp, "desk-v2.db"));

    const athena = createAthenaIndexService({
      dataDir,
      dbPath,
      startCardPath,
      metricsPath,
      vaultRoot,
      oracleRoot,
      indexerScriptPath: INDEXER_PY,
      autoIndex: false,
    });

    const fixture = buildDemoFixture();
    // Inject a private local:true Space and local:true decision to prove brief/start-card never leak them
    const privateFixture = {
      ...fixture,
      spaces: [
        ...fixture.spaces,
        {
          ...fixture.spaces[0]!,
          spaceKey: "private-local-tax",
          workspaceId: "w9P",
          label: "PRIVATE_LOCAL_SPACE_SECRET",
          local: true,
          status: "blocked" as const,
          blockedCount: 1,
          openDecisionCount: 1,
        },
      ],
      decisions: [
        ...fixture.decisions,
        {
          ...fixture.decisions[0]!,
          id: "J-LOCAL-PRIV",
          space: "PRIVATE_LOCAL_SPACE_SECRET",
          spaceKey: "private-local-tax",
          question: "PRIVATE_LOCAL_DECISION_SECRET_Q",
          status: "open" as const,
          local: true,
        },
      ],
    };
    const cfg = makeTestConfig(tmp);
    const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmp,
      seatsDir: tmp,
      scratchDir: tmp,
      userName: "Alice",
      store,
      fixture: privateFixture,
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: tmp,
      store,
      herdr,
      getSpaces: () => privateFixture.spaces,
      fixtureDecisions: privateFixture.decisions,
    });
    const rollover = makeRolloverAdapter({ seatsDir: tmp, store, fixtureMode: true });
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      stateDir: tmp,
      getSnapshot: () => localSrv.getSnapshot(),
      herdr,
      askJake,
      store,
    });
    const telemetry = makeFleetTelemetryAdapter({ deskV1StateDir: tmp, fixture: fixture.telemetry });

    const localSrv = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice, telemetry, athenaIndex: athena },
      { portKind: "local", pollMs: 0 }
    );
    const remoteSrv = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice, telemetry },
      { portKind: "remote", pollMs: 0 }
    );

    try {
      // 1. Run real Python incremental indexer pass
      const idxRes = await athena.triggerReindex(true);
      expect(idxRes.ok, idxRes.error).toBe(true);
      const idxStats = idxRes.stats as Record<string, unknown>;
      expect(Number(idxStats.denied_skipped)).toBeGreaterThanOrEqual(4);
      expect(Number(idxStats.secrets_dropped)).toBeGreaterThanOrEqual(2);

      // Start local and remote HTTP servers on ephemeral loopback ports
      await localSrv.refreshSnapshot();
      remoteSrv.pushExternalSnapshot(localSrv.getSnapshot());

      const localPort = await new Promise<number>((resolve, reject) => {
        localSrv.server.once("error", reject);
        localSrv.server.listen(0, "127.0.0.1", () => {
          const addr = localSrv.server.address();
          resolve(typeof addr === "object" && addr ? addr.port : 0);
        });
      });
      const remotePort = await new Promise<number>((resolve, reject) => {
        remoteSrv.server.once("error", reject);
        remoteSrv.server.listen(0, "127.0.0.1", () => {
          const addr = remoteSrv.server.address();
          resolve(typeof addr === "object" && addr ? addr.port : 0);
        });
      });

      const localBase = `http://127.0.0.1:${localPort}`;
      const remoteBase = `http://127.0.0.1:${remotePort}`;

      // 2. Verify /api/athena/status & permissions (0700 dir, 0600 db)
      const statusRes = await fetch(`${localBase}/api/athena/status`);
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as Record<string, unknown>;
      expect(statusJson.ok).toBe(true);
      expect(Object.keys(statusJson).at(-1)).toBe("as_of");
      expect((statusJson.counts as Record<string, number>).documents).toBeGreaterThanOrEqual(10);
      expect(fs.statSync(dataDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);

      // 3. Verify privacy & allowlist exclusions (ZERO denied/excluded rows)
      for (const forbidden of [
        "PRIVATE_HEALTH_SECRET_ALPHA",
        "PRIVATE_TAX_SECRET_BETA",
        "PRIVATE_COMMISSIONS_GAMMA",
        "PRIVATE_COMPENSATION_DELTA",
        "PRIVATE_KEY_FILE_EPSILON",
        "Outside Vault Secret",
        "excluded_artifact_marker_999",
        "excluded_tools_marker_111",
        "excluded_archive_folder_222",
        ["sk", "proj", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"].join("-"),
        "4532 0151 1283 0366",
      ]) {
        const r = await fetch(`${localBase}/api/athena/recall?q=${encodeURIComponent(forbidden)}&include_history=1`);
        const j = (await r.json()) as { hits: unknown[]; facts: unknown[] };
        expect(j.hits, `Forbidden term leaked: ${forbidden}`).toHaveLength(0);
      }

      // Clean section of security-note.md WAS indexed, oracle distilled unit WAS indexed
      const cleanSec = (await (await fetch(`${localBase}/api/athena/recall?q=safe_hygiene_marker`)).json()) as {
        hits: Array<{ handle: string }>;
      };
      expect(cleanSec.hits).toHaveLength(1);
      const oracleRes = (await (await fetch(`${localBase}/api/athena/recall?q=pg_dump+checksum`)).json()) as {
        hits: Array<{ handle: string; doc_type: string }>;
      };
      expect(oracleRes.hits[0]?.doc_type).toBe("ORACLE");

      // 4. Exact-ID, money ($1,250 vs $1,250,000 / $1.25M), and area precision
      const smallMoney = (await (await fetch(`${localBase}/api/athena/recall?q=${encodeURIComponent("$1,250")}`)).json()) as {
        hits: Array<{ handle: string }>;
      };
      expect(smallMoney.hits.map((h) => h.handle.split(":L")[0])).toEqual(["03 Northwind/Contracts/HL-19-decoy.md"]);

      const bigMoney = (await (await fetch(`${localBase}/api/athena/recall?q=${encodeURIComponent("$1.25M")}`)).json()) as {
        hits: Array<{ handle: string }>;
      };
      expect(bigMoney.hits.map((h) => h.handle.split(":L")[0])).toEqual(["03 Northwind/Contracts/HL-192-summary.md"]);

      const hl192 = (await (await fetch(`${localBase}/api/athena/recall?q=HL-192`)).json()) as {
        hits: Array<{ handle: string }>;
      };
      expect(hl192.hits.map((h) => h.handle.split(":L")[0])).toEqual(["03 Northwind/Contracts/HL-192-summary.md"]);

      const smallArea = (await (await fetch(`${localBase}/api/athena/recall?q=${encodeURIComponent("1.6 ha")}`)).json()) as {
        hits: Array<{ handle: string }>;
      };
      expect(smallArea.hits.map((h) => h.handle.split(":L")[0])).toEqual(["03 Northwind/Contracts/HL-19-decoy.md"]);

      // 5. EN/ES stop-word stripping & accent folding ("Concepción" matches "concepcion")
      const spanish = (await (
        await fetch(
          `${localBase}/api/athena/recall?q=${encodeURIComponent("what did Alice say about los derechos de agua en Concepcion?")}`
        )
      ).json()) as {
        hits: Array<{ handle: string }>;
        cards: Array<{ key: string }>;
      };
      expect(spanish.cards.some((c) => c.key === "alice")).toBe(true);
      expect(spanish.hits.some((h) => h.handle.includes("MN - Agua Concepcion.md"))).toBe(true);

      // 6. Bi-temporal precedence (11.6 ha supersedes 12 ha) + conflict flagging (quorum_seats) + archived PIC gating
      const vg = (await (await fetch(`${localBase}/api/athena/recall?q=site_area&entity=aurora`)).json()) as {
        facts: Array<{ attribute: string; value: string; status: string; supersedes: string | null }>;
      };
      const siteFact = vg.facts.find((f) => f.attribute === "site_area");
      expect(siteFact?.value).toBe("11.6 ha");
      expect(siteFact?.status).toBe("current");
      expect(siteFact?.supersedes).toContain("Replaced 12 ha");

      const conflictRes = (await (await fetch(`${localBase}/api/athena/recall?q=quorum_seats&entity=acme`)).json()) as {
        facts: Array<{ attribute: string; value: string; status: string; conflict: boolean }>;
      };
      const conflictFacts = conflictRes.facts.filter((f) => f.attribute === "quorum_seats");
      expect(conflictFacts).toHaveLength(2);
      expect(conflictFacts.every((f) => f.status === "conflict" && f.conflict)).toBe(true);

      const archDefault = (await (await fetch(`${localBase}/api/athena/recall?q=deprecated_archive_marker_xyz`)).json()) as {
        hits: unknown[];
      };
      expect(archDefault.hits).toHaveLength(0);
      const archWithHist = (await (
        await fetch(`${localBase}/api/athena/recall?q=deprecated_archive_marker_xyz&include_history=1`)
      ).json()) as { hits: unknown[] };
      expect(archWithHist.hits).toHaveLength(1);

      // 7. /api/athena/brief + atomic ~/.athena/start-card.json (<= 400 tokens, as_of last, ZERO local:true leakage)
      const briefRes = await fetch(`${localBase}/api/athena/brief`);
      expect(briefRes.status).toBe(200);
      const briefText = await briefRes.text();
      const briefJson = JSON.parse(briefText) as Record<string, unknown>;
      expect(Object.keys(briefJson).at(-1)).toBe("as_of");
      expect(Math.ceil(briefText.length / 4)).toBeLessThanOrEqual(400);
      expect(briefText).not.toContain("PRIVATE_LOCAL_SPACE_SECRET");
      expect(briefText).not.toContain("PRIVATE_LOCAL_DECISION_SECRET_Q");
      expect(briefText).not.toContain("J-LOCAL-PRIV");
      expect(fs.existsSync(startCardPath)).toBe(true);
      expect(fs.statSync(startCardPath).mode & 0o777).toBe(0o600);
      const startCardRaw = fs.readFileSync(startCardPath, "utf8");
      expect(startCardRaw).not.toContain("PRIVATE_LOCAL_SPACE_SECRET");
      expect(startCardRaw).not.toContain("PRIVATE_LOCAL_DECISION_SECRET_Q");

      // 7b. Incremental reindex recovery + FK cascade: deleting the newer DD purges 11.6 ha and restores 12 ha to current
      fs.unlinkSync(path.join(vaultRoot, "03 Northwind/Aurora/DD - Site Area Ruling.md"));
      const incRes = await athena.triggerReindex(false);
      expect(incRes.ok, incRes.error).toBe(true);
      const vgAfterDel = (await (
        await fetch(`${localBase}/api/athena/recall?q=site_area&entity=aurora&include_history=1`)
      ).json()) as {
        facts: Array<{ attribute: string; value: string; status: string }>;
      };
      const siteFactsAfter = vgAfterDel.facts.filter((f) => f.attribute === "site_area");
      expect(siteFactsAfter).toHaveLength(1);
      expect(siteFactsAfter[0]?.value).toBe("12 ha");
      expect(siteFactsAfter[0]?.status).toBe("current");

      // 8. /api/athena/open exact lines + changed_since_index detection + privacy block
      const open1 = (await (
        await fetch(`${localBase}/api/athena/open?handle=${encodeURIComponent("03 Northwind/Contracts/HL-192-summary.md:L1-L6")}&lines=6`)
      ).json()) as { ok: boolean; changed_since_index: boolean; content: string };
      expect(open1.ok).toBe(true);
      expect(open1.changed_since_index).toBe(false);
      expect(open1.content).toContain("HL-192");

      // Mutate file on disk and verify changed_since_index flips true via lstat without hydration
      fs.appendFileSync(path.join(vaultRoot, "03 Northwind/Contracts/HL-192-summary.md"), "\nAppended line.\n");
      const open2 = (await (
        await fetch(`${localBase}/api/athena/open?handle=${encodeURIComponent("03 Northwind/Contracts/HL-192-summary.md:L1-L6")}`)
      ).json()) as { changed_since_index: boolean };
      expect(open2.changed_since_index).toBe(true);

      const deniedOpen = await fetch(
        `${localBase}/api/athena/open?handle=${encodeURIComponent("08 Personal/Health/labs.md:L1-L10")}`
      );
      expect(deniedOpen.status).toBe(400);

      // 9. Loopback-only guard: remote Tailscale port MUST return 403 on ALL /api/athena/* routes
      store.upsertDevice("dev-ios-1", "My iPhone", "ios-raw-key-1234567890abcdef", Date.now() + 86_400_000);
      const remoteHeaders = {
        "Tailscale-User-Login": "alice@example.com",
        Authorization: "Bearer ios-raw-key-1234567890abcdef",
      };
      for (const p of ["/api/athena/status", "/api/athena/brief", "/api/athena/recall?q=HL-192", "/api/athena/open?handle=a.md"]) {
        const r = await fetch(`${remoteBase}${p}`, { headers: remoteHeaders });
        expect(r.status, `Remote port must refuse ${p}`).toBe(403);
      }
      // Local port must also refuse proxied/Tailscale headers
      const spoofedLocal = await fetch(`${localBase}/api/athena/status`, {
        headers: { "Tailscale-User-Login": "alice@example.com" },
      });
      expect(spoofedLocal.status).toBe(403);

      // 10. Recall metrics log has zero raw query text
      const metricsLines = fs.readFileSync(metricsPath, "utf8").trim().split("\n");
      expect(metricsLines.length).toBeGreaterThanOrEqual(5);
      expect(fs.readFileSync(metricsPath, "utf8")).not.toContain("PRIVATE_HEALTH_SECRET_ALPHA");

      // 11. Compile native C athena-q binary & benchmark CLI + Python keep-alive helper
      const cliBin = path.join(tmp, "athena-q");
      execFileSync("clang", ["-O2", "-Wall", "-Wextra", "-Werror", "-o", cliBin, ATHENA_Q_C]);

      const { stdout: cliRecallOut } = await execFileAsync(cliBin, ["--port", String(localPort), "HL-192"], {
        encoding: "utf8",
      });
      const cliRecallJson = JSON.parse(cliRecallOut) as { ok: boolean; hits: Array<{ handle: string }> };
      expect(cliRecallJson.ok).toBe(true);
      expect(cliRecallJson.hits[0]?.handle).toContain("HL-192-summary.md");

      const { stdout: cliOpenOut } = await execFileAsync(
        cliBin,
        ["--port", String(localPort), "--open", "03 Northwind/Contracts/HL-192-summary.md:L1-L6", "--lines", "6"],
        { encoding: "utf8" }
      );
      expect(JSON.parse(cliOpenOut).ok).toBe(true);

      // Warmup + measure 15 CLI invocations (generous threshold for shared office mini CI)
      const cliTimes: number[] = [];
      for (let i = 0; i < 15; i++) {
        const t0 = performance.now();
        await execFileAsync(cliBin, ["--port", String(localPort), "--brief"]);
        cliTimes.push(performance.now() - t0);
      }
      cliTimes.sort((a, b) => a - b);
      const cliP50 = cliTimes[Math.floor(cliTimes.length / 2)]!;
      expect(cliP50).toBeLessThan(100);

      // Test Python keep-alive client (15 chained lookups over 1 persistent connection)
      const pyBench = [
        "import json, sys, time",
        `sys.path.insert(0, ${JSON.stringify(ATHENA_IDX_DIR)})`,
        "from athena_idx import AthenaClient",
        `with AthenaClient(port=${localPort}) as c:`,
        "  c.status()",
        "  t0 = time.perf_counter()",
        "  for _ in range(15):",
        "    r = c.recall('HL-192')",
        "    assert r['ok'] and len(r['hits']) == 1",
        "  avg_ms = (time.perf_counter() - t0) * 1000.0 / 15.0",
        "  print(json.dumps({'avg_ms': round(avg_ms, 3)}))",
      ].join("\n");
      const { stdout: pyBenchOut } = await execFileAsync("python3", ["-c", pyBench], { encoding: "utf8" });
      const pyRes = JSON.parse(pyBenchOut) as { avg_ms: number };
      expect(pyRes.avg_ms).toBeLessThan(50);

      // Close servers and verify athena-q --brief disk fallback works while Desk is down
      await remoteSrv.close();
      await localSrv.close();
      const { stdout: fallbackOut } = await execFileAsync(cliBin, ["--port", String(localPort), "--brief"], {
        encoding: "utf8",
        env: { ...process.env, ATHENA_START_CARD: startCardPath },
      });
      expect(JSON.parse(fallbackOut).ok).toBe(true);
    } finally {
      try {
        await remoteSrv.close();
      } catch {
        // already closed
      }
      try {
        await localSrv.close();
      } catch {
        // already closed
      }
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
