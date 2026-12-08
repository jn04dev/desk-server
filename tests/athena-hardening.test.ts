import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildDemoFixture,
  createAthenaIndexService,
  createDeskServer,
  createSqliteEventStore,
  extractQueryIdentifiers,
  isAthenaPathDenied,
  makeAskJakeAdapter,
  makeFleetTelemetryAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskConfig,
} from "@desk-v2/server";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INDEXER_PY = path.join(REPO_ROOT, "scripts", "athena-indexer.py");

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

describe("ATHENA Fast Index v1 — Security & Temporal Hardening Regressions", () => {
  it("denies credentials, tokens, keychain, and ssh private key filenames in TS guard", () => {
    expect(isAthenaPathDenied("03 Northwind/credentials/db.md")).toBe(true);
    expect(isAthenaPathDenied("03 Northwind/tokens/oauth.md")).toBe(true);
    expect(isAthenaPathDenied("03 Northwind/login.keychain")).toBe(true);
    expect(isAthenaPathDenied("03 Northwind/id_rsa")).toBe(true);
    expect(isAthenaPathDenied("03 Northwind/id_ed25519.pub")).toBe(true);
    expect(isAthenaPathDenied("03 Northwind/Contracts/HL-192.md")).toBe(false);
  });

  it("redacts secrets in titles/headings, drops contiguous Luhn cards, blocks archived facts, rejects oracle symlinks, and omits local:true spaces with non-local panes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-athena-hard-"));
    const vaultRoot = path.join(tmp, "vault");
    const oracleRoot = path.join(tmp, "oracle-corpora");
    const dataDir = path.join(tmp, ".athena");
    const dbPath = path.join(dataDir, "index.db");
    const startCardPath = path.join(dataDir, "start-card.json");
    const metricsPath = path.join(dataDir, "recall-metrics.jsonl");
    const store = createSqliteEventStore(path.join(tmp, "desk-v2.db"));

    try {
      fs.mkdirSync(vaultRoot, { recursive: true });
      fs.mkdirSync(oracleRoot, { recursive: true });

      // 1. Secret in frontmatter title + markdown heading + contiguous 16-digit Luhn card + trailing period + PEM block
      const longCleanPara = "Clean follow-up operational text safe_heading_child_marker. ".repeat(35);
      writeFileRel(
        vaultRoot,
        "07 Knowledge/leaked-meta.md",
        [
          "---",
          `title: Notes with ${["sk", "proj", "SECRETINTITLE1234567890ABCDEFGHIJ"].join("-")}`,
          "date: 2026-12-01",
          "facts:",
          "  - subject: northwind",
          "    attribute: bad_vf_secret",
          "    value: clean_val",
          `    valid_from: ${["sk", "proj", "SECRETINVALIDFROM1234567890ABCDEF"].join("-")}`,
          "---",
          "-----BEGIN " + "PRIVATE KEY-----",
          "MIIEvgIBADANBgkqhkiG9w0BAQEFAASC_PEM_BODY_SECRET_LINE_1",
          "MIIEvgIBADANBgkqhkiG9w0BAQEFAASC_PEM_BODY_SECRET_LINE_2",
          "-----END " + "PRIVATE KEY-----",
          `# Section ${["sk", "proj", "SECRETINHEADING1234567890ABCDEFGH"].join("-")}`,
          "Intro text right under secret heading.",
          "",
          "## Safe Subheading",
          longCleanPara,
          "",
          "# Contiguous Card Section",
          "Raw contiguous card 4532015112830366. Sentence ending period must still drop.",
          "",
          "# Timestamp Control Section",
          "Build timestamp 2026120116100042 safe_timestamp_marker should stay indexed.",
          "",
        ].join("\n")
      );

      // 1b. Future-effective ruling must NOT displace today's current fact
      writeFileRel(
        vaultRoot,
        "03 Northwind/DD - Current Tariff.md",
        "---\ntitle: DD - Current Tariff\ntype: dd\nentity: northwind\nvalid_from: 2026-01-01\nfacts:\n  - subject: northwind\n    attribute: resort_fee\n    value: 25\n    unit: usd\n    valid_from: 2026-01-01\n---\nCurrent resort fee is $25.\n"
      );
      writeFileRel(
        vaultRoot,
        "03 Northwind/DD - Future Tariff.md",
        "---\ntitle: DD - Future Tariff\ntype: dd\nentity: northwind\nvalid_from: 2099-01-01\nfacts:\n  - subject: northwind\n    attribute: resort_fee\n    value: 99\n    unit: usd\n    valid_from: 2099-01-01\n---\nFuture resort fee in 2099 is $99.\n"
      );

      // 1c. Symlinked intermediate vault directory (01 Meetings & Comms -> 99 Archive) must be rejected
      const archiveProcessed = path.join(vaultRoot, "99 Archive", "01 Processed");
      fs.mkdirSync(archiveProcessed, { recursive: true });
      writeFileRel(archiveProcessed, "sneak.md", "# Sneak\nSYMLINK_INTERMEDIATE_ARCHIVE_MARKER_333\n");
      fs.symlinkSync(path.join(vaultRoot, "99 Archive"), path.join(vaultRoot, "01 Meetings & Comms"));

      // 2. Archived PIC containing a structured Fact: must NEVER become a current fact
      writeFileRel(
        vaultRoot,
        "06 Work Projects/erp-upgrade/pickups/PIC - Closed Legacy.md",
        [
          "---",
          "title: PIC - Closed Legacy",
          "status: closed",
          "date: 2026-08-15",
          "facts:",
          "  - subject: erp-upgrade",
          "    attribute: legacy_port",
          "    value: 8069",
          "    valid_from: 2026-08-15",
          "---",
          "# Closed Legacy",
          "Fact: erp-upgrade | legacy_mode = deprecated",
          "",
        ].join("\n")
      );

      // 3. Denied credentials/tokens files inside allowlisted root
      writeFileRel(vaultRoot, "03 Northwind/credentials/api-creds.md", "DENIED_CREDS_MARKER_777\n");
      writeFileRel(vaultRoot, "03 Northwind/tokens/refresh.md", "DENIED_TOKENS_MARKER_888\n");
      writeFileRel(vaultRoot, "03 Northwind/id_ed25519", "DENIED_SSH_KEY_MARKER_999\n");

      // 4. Symlinked oracle-forge-corpus pointing into excluded vault folder
      const secretDir = path.join(vaultRoot, "99 Archive", "secret-oracle", "distilled");
      fs.mkdirSync(secretDir, { recursive: true });
      writeFileRel(secretDir, "unit.md", "# Leaked\nSYMLINK_ORACLE_ESCAPE_MARKER_555\n");
      fs.symlinkSync(
        path.join(vaultRoot, "99 Archive"),
        path.join(oracleRoot, "oracle-forge-corpus")
      );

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

      const res = await athena.triggerReindex(true);
      expect(res.ok, res.error).toBe(true);

      // Verify secrets in title/heading/PEM/valid_from/contiguous card and symlink escapes never leak
      for (const forbidden of [
        "SECRETINTITLE1234567890ABCDEFGHIJ",
        "SECRETINHEADING1234567890ABCDEFGH",
        "SECRETINVALIDFROM1234567890ABCDEF",
        "PEM_BODY_SECRET_LINE_1",
        "4532015112830366",
        "DENIED_CREDS_MARKER_777",
        "DENIED_TOKENS_MARKER_888",
        "DENIED_SSH_KEY_MARKER_999",
        "SYMLINK_ORACLE_ESCAPE_MARKER_555",
        "SYMLINK_INTERMEDIATE_ARCHIVE_MARKER_333",
      ]) {
        const rec = athena.recall({ q: forbidden, includeHistory: true }) as {
          hits: unknown[];
          facts: unknown[];
        };
        expect(rec.hits, `Leaked forbidden string: ${forbidden}`).toHaveLength(0);
        expect(JSON.stringify(rec.facts), `Leaked forbidden string in facts: ${forbidden}`).not.toContain(forbidden);
      }

      // Future-effective fact (2099) must NOT displace current (2026) fact
      const feeRec = athena.recall({ q: "resort_fee", entity: "northwind" }) as {
        facts: Array<{ attribute: string; value: string; status: string }>;
      };
      const curFee = feeRec.facts.find((f) => f.attribute === "resort_fee");
      expect(curFee?.value).toBe("25 usd");
      expect(curFee?.status).toBe("current");
      const feeHist = athena.recall({ q: "resort_fee", entity: "northwind", includeHistory: true }) as {
        facts: Array<{ attribute: string; value: string; status: string }>;
      };
      expect(feeHist.facts.some((f) => f.value === "99 usd" && f.status === "future")).toBe(true);

      // Clean timestamp section WAS indexed, and title was scrubbed to filename stem
      const cleanTs = athena.recall({ q: "safe_timestamp_marker" }) as {
        hits: Array<{ title: string }>;
      };
      expect(cleanTs.hits).toHaveLength(1);
      expect(cleanTs.hits[0]?.title).toBe("leaked-meta");

      // Child under secret heading has no secret leaked in its metadata/snippet
      const childHit = athena.recall({ q: "safe_heading_child_marker" }) as {
        hits: Array<{ title: string; snippet: string }>;
      };
      expect(childHit.hits).toHaveLength(1);
      expect(JSON.stringify(childHit)).not.toContain("SECRETINHEADING");

      // Archived PIC fact MUST NOT appear in default recall; only in includeHistory with status=archived
      const defaultFactRec = athena.recall({ q: "legacy_port", entity: "erp-upgrade" }) as {
        facts: Array<{ attribute: string; status: string }>;
      };
      expect(defaultFactRec.facts.filter((f) => f.attribute === "legacy_port")).toHaveLength(0);

      const histFactRec = athena.recall({
        q: "legacy_port",
        entity: "erp-upgrade",
        includeHistory: true,
      }) as {
        facts: Array<{ attribute: string; status: string }>;
      };
      const archivedFact = histFactRec.facts.find((f) => f.attribute === "legacy_port");
      expect(archivedFact?.status).toBe("archived");

      // Local:true Space whose panes all have local:false MUST still be omitted from /api/athena/brief
      const fixture = buildDemoFixture();
      const nonLocalPanes = fixture.spaces[0]!.panes.map((p) => ({ ...p, local: false }));
      const testFixture = {
        ...fixture,
        spaces: [
          ...fixture.spaces,
          {
            ...fixture.spaces[0]!,
            spaceKey: "local-space-nonlocal-panes",
            workspaceId: "w9L",
            label: "LOCAL_SPACE_NONLOCAL_PANES_SECRET",
            local: true,
            panes: nonLocalPanes,
            status: "blocked" as const,
            blockedCount: 1,
            openDecisionCount: 1,
          },
        ],
        decisions: [
          ...fixture.decisions,
          {
            ...fixture.decisions[0]!,
            id: "J-LOCAL-SPACE-DEC",
            space: "LOCAL_SPACE_NONLOCAL_PANES_SECRET",
            spaceKey: "local-space-nonlocal-panes",
            question: "DECISION_IN_LOCAL_SPACE_SECRET",
            status: "open" as const,
            local: false,
          },
          {
            ...fixture.decisions[0]!,
            id: "J-SECRET-IN-Q",
            space: "DESK-V2",
            spaceKey: "desk-v2",
            question: `Approve key ${["sk", "proj", "SECRETINDECISION1234567890ABCDEF"].join("-")} for staging?`,
            status: "open" as const,
            local: false,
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
        fixture: testFixture,
      });
      const askJake = makeAskJakeAdapter({
        deskV1StateDir: tmp,
        store,
        herdr,
        getSpaces: () => testFixture.spaces,
        fixtureDecisions: testFixture.decisions,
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
      const srv = createDeskServer(
        { cfg, guard, store, herdr, askJake, rollover, voice, telemetry, athenaIndex: athena },
        { portKind: "local", pollMs: 0 }
      );
      await srv.refreshSnapshot();
      const briefStr = JSON.stringify(athena.getBrief(srv.getSnapshot()));
      expect(briefStr).not.toContain("LOCAL_SPACE_NONLOCAL_PANES_SECRET");
      expect(briefStr).not.toContain("DECISION_IN_LOCAL_SPACE_SECRET");
      expect(briefStr).not.toContain("SECRETINDECISION1234567890ABCDEF");
      expect(fs.readFileSync(startCardPath, "utf8")).not.toContain("LOCAL_SPACE_NONLOCAL_PANES_SECRET");
      expect(fs.readFileSync(startCardPath, "utf8")).not.toContain("SECRETINDECISION1234567890ABCDEF");

      // Verify downgrade of meta.privacy_version withholds ALL reads until rebuild commits, then triggers full_rebuild
      const pyDowngrade = [
        "import sqlite3",
        `conn = sqlite3.connect(${JSON.stringify(dbPath)})`,
        "conn.execute(\"UPDATE meta SET value = 'legacy-v0' WHERE key = 'privacy_version'\")",
        "conn.commit(); conn.close()",
      ].join("\n");
      execFileSync("python3", ["-c", pyDowngrade]);

      const staleRecall = athena.recall({ q: "safe_timestamp_marker" }) as {
        hits: unknown[];
        rebuild_required?: boolean;
      };
      expect(staleRecall.hits).toHaveLength(0);
      expect(staleRecall.rebuild_required).toBe(true);
      const staleOpen = athena.openHandle({ handle: "07 Knowledge/leaked-meta.md:L1-L5" });
      expect(staleOpen.status).toBe(503);

      const upgradeRes = await athena.triggerReindex(false);
      expect(upgradeRes.ok, upgradeRes.error).toBe(true);
      const upStats = upgradeRes.stats as Record<string, unknown>;
      expect(upStats.full_rebuild).toBe(true);
      expect(upStats.unchanged).toBe(0);
      expect(Number(upStats.indexed)).toBeGreaterThanOrEqual(2);
      await srv.close();
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles currency/decimal money normalization, Stripe/GitHub tokens, person-card isolation, strict --entity scope, chronological supersession, and unavailable vault preservation", async () => {
    // 1. Exact money parsing: $100 MXN, $100 budget, $1,234.56
    expect(extractQueryIdentifiers("Paid $100 MXN out of $100 budget and $1,234.56 total")).toEqual([
      "MONEY:100",
      "MONEY:1234.56",
    ]);
    expect(isAthenaPathDenied(`07 Knowledge/leak-${["sk", "live", "ABCDEF1234567890ABCDEF"].join("_")}.md`)).toBe(true);
    expect(isAthenaPathDenied(`07 Knowledge/leak-${["github", "pat", "1234567890ABCDEFGHIJKL"].join("_")}.md`)).toBe(true);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-athena-r4-"));
    const vaultRoot = path.join(tmp, "vault");
    const dataDir = path.join(tmp, ".athena");
    const dbPath = path.join(dataDir, "index.db");
    const startCardPath = path.join(dataDir, "start-card.json");
    const metricsPath = path.join(dataDir, "recall-metrics.jsonl");

    try {
      fs.mkdirSync(vaultRoot, { recursive: true });
      writeFileRel(
        vaultRoot,
        "07 Knowledge/creds-and-global.md",
        [
          "---",
          "title: Global Budget & Secrets",
          "date: 2026-11-01",
          `superseded_by: ${["sk", "live", "SUPERSESSIONSECRET1234567890"].join("_")}`,
          "facts:",
          "  - subject: global",
          "    attribute: annual_budget",
          "    value: 500000",
          "    unit: usd",
          "    valid_from: 2026-01-01",
          "---",
          "# Clean Part",
          "Budget item $100 MXN and $1,234.56 invoice.",
          "",
          "# Stripe Leak",
          `Key ${["sk", "live", "ABCDEFGHIJKLMNOP1234567890"].join("_")} must drop.`,
          "",
          "# GitHub PAT Leak",
          `Token ${["github", "pat", "11ABCDEF1234567890ABCDEF123456"].join("_")} must drop.`,
          "",
          "# 19-Digit PAN Leak",
          "Card 4532015112830366005 must drop.",
          "",
          "# OpenPGP Key Leak",
          "-----BEGIN " + "PGP PRIVATE KEY BLOCK-----",
          "lQOYBGPGP_PRIVATE_BODY_SECRET_LINE",
          "-----END " + "PGP PRIVATE KEY BLOCK-----",
          "",
        ].join("\n")
      );

      // Allowed filename containing ID-RSA (hyphen, not id_rsa) + card in frontmatter entity must scrub entity
      writeFileRel(
        vaultRoot,
        "07 Knowledge/ID-RSA migration.md",
        "---\ntitle: ID-RSA Migration Guide\nentity: 4532015112830366\ndate: 2026-11-05\n---\n# Migration Notes\nMigrated ssh docs safely id_rsa_doc_marker.\n"
      );

      // 3-step chronological chain (Jan -> Feb -> Mar): Jan must link valid_until=2026-02-01 (not skip Feb!)
      writeFileRel(
        vaultRoot,
        "03 Northwind/DD - Chain Jan.md",
        "---\ntitle: Chain Jan\ntype: dd\nentity: northwind\nvalid_from: 2026-01-01\nfacts:\n  - subject: northwind\n    attribute: hourly_rate\n    value: 100\n    valid_from: 2026-01-01\n---\nRate Jan 100.\n"
      );
      writeFileRel(
        vaultRoot,
        "03 Northwind/DD - Chain Feb.md",
        "---\ntitle: Chain Feb\ntype: dd\nentity: northwind\nvalid_from: 2026-02-01\nfacts:\n  - subject: northwind\n    attribute: hourly_rate\n    value: 110\n    valid_from: 2026-02-01\n---\nRate Feb 110.\n"
      );
      writeFileRel(
        vaultRoot,
        "03 Northwind/DD - Chain Mar.md",
        "---\ntitle: Chain Mar\ntype: dd\nentity: northwind\nvalid_from: 2026-03-01\nfacts:\n  - subject: northwind\n    attribute: hourly_rate\n    value: 120\n    valid_from: 2026-03-01\n---\nRate Mar 120.\n"
      );

      // Nested file below pickups/ must NOT be indexed (pickups/*.md is non-recursive)
      writeFileRel(
        vaultRoot,
        "06 Work Projects/erp-upgrade/pickups/nested/deep.md",
        "# Nested Pickup\nNESTED_PICKUP_EXCLUDED_MARKER_444\n"
      );

      // Active global fact (not superseded) to verify person cards never inherit global facts
      writeFileRel(
        vaultRoot,
        "07 Knowledge/global-active.md",
        "---\ntitle: Global Active Fact\ndate: 2026-11-01\nfacts:\n  - subject: global\n    attribute: global_capex\n    value: 900000\n    unit: usd\n    valid_from: 2026-01-01\n---\nGlobal capex note mentioning Alice.\n"
      );

      // Distinct entity budgets to test strict --entity scope
      writeFileRel(
        vaultRoot,
        "03 Northwind/northwind-budget.md",
        "---\ntitle: Northwind Budget\nentity: northwind\ndate: 2026-11-01\nfacts:\n  - subject: northwind\n    attribute: marketing_budget\n    value: 40000\n    unit: usd\n    valid_from: 2026-02-01\n---\nNorthwind marketing budget is $40,000.\n"
      );
      writeFileRel(
        vaultRoot,
        "02 Acme/acme-budget.md",
        "---\ntitle: Acme Budget\nentity: acme\ndate: 2026-11-01\nfacts:\n  - subject: acme\n    attribute: marketing_budget\n    value: 80000\n    unit: usd\n    valid_from: 2026-02-01\n---\nAcme marketing budget is $80,000.\n"
      );

      // Older high-authority DD (2026-01-01) vs newer lower-authority NOTE (2026-06-01):
      // Older DD wins on authority, MUST NOT create negative valid_until or claim "Replaced <newer>"
      writeFileRel(
        vaultRoot,
        "03 Northwind/DD - Official Seating.md",
        "---\ntitle: DD - Official Seating\ntype: dd\nentity: northwind\nvalid_from: 2026-01-01\nfacts:\n  - subject: northwind\n    attribute: seating_cap\n    value: 120\n    valid_from: 2026-01-01\n---\nOfficial seating cap is 120.\n"
      );
      writeFileRel(
        vaultRoot,
        "03 Northwind/casual-seating-note.md",
        "---\ntitle: Casual Note\ntype: note\nentity: northwind\nvalid_from: 2026-06-01\nfacts:\n  - subject: northwind\n    attribute: seating_cap\n    value: 140\n    valid_from: 2026-06-01\n---\nInformal note mentioning 140 seats.\n"
      );

      const athena = createAthenaIndexService({
        dataDir,
        dbPath,
        startCardPath,
        metricsPath,
        vaultRoot,
        oracleRoot: null,
        indexerScriptPath: INDEXER_PY,
        autoIndex: false,
      });
      const r1 = await athena.triggerReindex(true);
      expect(r1.ok, r1.error).toBe(true);

      // 2. Stripe/GitHub secrets, 19-digit PAN, OpenPGP key, superseded_by secret, and nested pickups never leak
      for (const sec of [
        ["sk", "live", "ABCDEFGHIJKLMNOP1234567890"].join("_"),
        ["github", "pat", "11ABCDEF1234567890ABCDEF123456"].join("_"),
        "4532015112830366005",
        "PGP_PRIVATE_BODY_SECRET_LINE",
        ["sk", "live", "SUPERSESSIONSECRET1234567890"].join("_"),
        "NESTED_PICKUP_EXCLUDED_MARKER_444",
      ]) {
        const rec = athena.recall({ q: sec, includeHistory: true }) as { hits: unknown[] };
        expect(rec.hits).toHaveLength(0);
      }
      expect(isAthenaPathDenied("07 Knowledge/card-4532015112830366005.md")).toBe(true);
      const idRsaDoc = athena.recall({ q: "id_rsa_doc_marker" }) as { hits: Array<{ handle: string }> };
      expect(idRsaDoc.hits).toHaveLength(1);
      const idRsaEntity = execFileSync(
        "python3",
        [
          "-c",
          `import sqlite3; c=sqlite3.connect(${JSON.stringify(dbPath)}); print(c.execute("SELECT entity FROM documents WHERE rel_path='07 Knowledge/ID-RSA migration.md'").fetchone()[0])`,
        ],
        { encoding: "utf8" }
      ).trim();
      expect(idRsaEntity).toBe("global");
      // Verify 3-step chain: Jan valid_until is 2026-02-01 (Feb), NOT 2026-03-01 (Mar)
      const chainOut = execFileSync(
        "python3",
        [
          "-c",
          `import json, sqlite3; c=sqlite3.connect(${JSON.stringify(dbPath)}); print(json.dumps(c.execute("SELECT value, valid_from, valid_until, status FROM facts WHERE attribute='hourly_rate' ORDER BY valid_from").fetchall()))`,
        ],
        { encoding: "utf8" }
      );
      const chainRows = JSON.parse(chainOut) as Array<[string, string, string | null, string]>;
      expect(chainRows).toEqual([
        ["100", "2026-01-01", "2026-02-01", "superseded"],
        ["110", "2026-02-01", "2026-03-01", "superseded"],
        ["120", "2026-03-01", null, "current"],
      ]);
      const histAll = JSON.stringify(athena.recall({ q: "Global Budget", includeHistory: true }));
      expect(histAll).not.toContain("SUPERSESSIONSECRET");

      // 3. $100 MXN matches MONEY:100 (NOT 100M), $1,234.56 matches MONEY:1234.56
      const mxn = athena.recall({ q: "$100 MXN", includeHistory: true }) as { hits: Array<{ match: string }> };
      expect(mxn.hits.some((h) => h.match === "id:MONEY:100")).toBe(true);
      const dec = athena.recall({ q: "$1,234.56", includeHistory: true }) as { hits: Array<{ match: string }> };
      expect(dec.hits.some((h) => h.match === "id:MONEY:1234.56")).toBe(true);

      // 4. Person card (Alice) MUST NOT inherit global_capex fact
      const aliceRes = athena.recall({ q: "Alice" }) as {
        cards: Array<{ key: string; facts: Array<{ attribute: string }> }>;
      };
      const aliceCard = aliceRes.cards.find((c) => c.key === "alice");
      expect(aliceCard).toBeDefined();
      expect(aliceCard!.facts.some((f) => f.attribute === "global_capex")).toBe(false);

      // 5. Explicit --entity northwind MUST NOT return Acme marketing_budget or Acme card
      const scoped = athena.recall({ q: "Acme marketing_budget", entity: "northwind" }) as {
        cards: Array<{ key: string }>;
        facts: Array<{ subject: string }>;
      };
      expect(scoped.cards.every((c) => c.key === "northwind")).toBe(true);
      expect(scoped.facts.every((f) => f.subject === "northwind")).toBe(true);

      // 6. Older high-authority DD wins without claiming "Replaced 140 (2026-06-01)"
      const seatRec = athena.recall({ q: "seating_cap", entity: "northwind" }) as {
        facts: Array<{ attribute: string; value: string; supersedes: string | null }>;
      };
      const seatFact = seatRec.facts.find((f) => f.attribute === "seating_cap");
      expect(seatFact?.value).toBe("120");
      expect(seatFact?.supersedes).toBeNull();

      // 7. Temporarily unavailable vault root MUST NOT wipe indexed documents during incremental pass
      const movedVault = path.join(tmp, "vault-offline");
      fs.renameSync(vaultRoot, movedVault);
      const offlineRes = await athena.triggerReindex(false);
      expect(offlineRes.ok, offlineRes.error).toBe(true);
      const offStats = offlineRes.stats as Record<string, unknown>;
      expect(offStats.incomplete_scan).toBe(true);
      expect(offStats.deleted).toBe(0);
      const statusAfter = athena.getStatus() as { counts: { documents: number } };
      expect(statusAfter.counts.documents).toBeGreaterThanOrEqual(4);
      athena.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("excludes checkpoint-history directories, preserves live parent PICs and disk files, and purges stale DB rows on incremental and full+vacuum rebuilds", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-athena-v11-ch-"));
    const vaultRoot = path.join(tmp, "vault");
    const dataDir = path.join(tmp, ".athena");
    const dbPath = path.join(dataDir, "index.db");
    const startCardPath = path.join(dataDir, "start-card.json");
    const metricsPath = path.join(dataDir, "recall-metrics.jsonl");

    try {
      fs.mkdirSync(vaultRoot, { recursive: true });

      const livePicPath = writeFileRel(
        vaultRoot,
        "00 Command Centre/pickups/PIC - Live Launch.md",
        [
          "---",
          "title: PIC - Live Launch",
          "status: active",
          "date: 2026-12-01",
          "---",
          "# Live Launch Pickup",
          "Current live pickup LIVE_PIC_CURRENT_MARKER_101.",
          "Fact: desk | launch_phase = live_v11",
          "",
        ].join("\n")
      );
      const chPicPath = writeFileRel(
        vaultRoot,
        "00 Command Centre/pickups/checkpoint-history/20261130T120000Z-PIC - Live Launch.md",
        [
          "---",
          "title: Snapshot PIC - Live Launch",
          "status: active",
          "date: 2026-12-01",
          "---",
          "# Historical Snapshot",
          "Historical snapshot CHECKPOINT_HISTORY_EXCLUDED_MARKER_201.",
          "Fact: desk | launch_phase = stale_checkpoint",
          "",
        ].join("\n")
      );
      const chNestedPath = writeFileRel(
        vaultRoot,
        "00 Command Centre/Reports/Triage/2026-10-02/checkpoint-history/nested/20261002T160117Z-assessments.md",
        "# Nested Historical Snapshot\nCHECKPOINT_HISTORY_NESTED_MARKER_202\n"
      );
      const chMixedCasePath = writeFileRel(
        vaultRoot,
        "00 Command Centre/Checkpoint-History/20261101T000000Z-active-threads.md",
        "# Mixed Case Snapshot\nCHECKPOINT_HISTORY_CASE_MARKER_203\n"
      );
      const liveWorkPicPath = writeFileRel(
        vaultRoot,
        "06 Work Projects/erp-upgrade/pickups/PIC - Active ERP.md",
        "---\ntitle: PIC - Active ERP\nstatus: active\ndate: 2026-12-01\n---\n# Active ERP\nLIVE_WORK_PROJECT_PIC_MARKER_102\n"
      );
      const chWorkPicPath = writeFileRel(
        vaultRoot,
        "06 Work Projects/erp-upgrade/pickups/checkpoint-history/20261129T000000Z-old.md",
        "# Work Project Snapshot\nWORK_PROJECT_CHECKPOINT_MARKER_204\n"
      );
      writeFileRel(
        vaultRoot,
        "07 Knowledge/checkpoint-history.md",
        "---\ntitle: Checkpoint History Architecture\ndate: 2026-12-01\n---\n# Docs\nREGULAR_NOTE_NAMED_CHECKPOINT_HISTORY_103\n"
      );

      const athena = createAthenaIndexService({
        dataDir,
        dbPath,
        startCardPath,
        metricsPath,
        vaultRoot,
        oracleRoot: null,
        indexerScriptPath: INDEXER_PY,
        autoIndex: false,
      });

      const r1 = await athena.triggerReindex(true);
      expect(r1.ok, r1.error).toBe(true);

      // 1. Files inside checkpoint-history/ are NEVER indexed
      for (const excluded of [
        "CHECKPOINT_HISTORY_EXCLUDED_MARKER_201",
        "CHECKPOINT_HISTORY_NESTED_MARKER_202",
        "CHECKPOINT_HISTORY_CASE_MARKER_203",
        "WORK_PROJECT_CHECKPOINT_MARKER_204",
      ]) {
        const rec = athena.recall({ q: excluded, includeHistory: true }) as { hits: unknown[]; facts: unknown[] };
        expect(rec.hits, `checkpoint-history leaked: ${excluded}`).toHaveLength(0);
      }

      // 2. Live parent PICs and regular note named checkpoint-history.md ARE indexed
      for (const kept of [
        "LIVE_PIC_CURRENT_MARKER_101",
        "LIVE_WORK_PROJECT_PIC_MARKER_102",
        "REGULAR_NOTE_NAMED_CHECKPOINT_HISTORY_103",
      ]) {
        const rec = athena.recall({ q: kept }) as { hits: Array<{ handle: string }> };
        expect(rec.hits, `Expected live doc to be indexed: ${kept}`).toHaveLength(1);
      }
      const phaseRec = athena.recall({ q: "launch_phase", entity: "desk" }) as {
        facts: Array<{ attribute: string; value: string; status: string }>;
      };
      const phaseFact = phaseRec.facts.find((f) => f.attribute === "launch_phase");
      expect(phaseFact?.value).toBe("live_v11");
      expect(phaseFact?.status).toBe("current");

      // 3. Zero vault files modified or deleted on disk
      for (const diskPath of [livePicPath, chPicPath, chNestedPath, chMixedCasePath, liveWorkPicPath, chWorkPicPath]) {
        expect(fs.existsSync(diskPath), `Vault file must remain intact on disk: ${diskPath}`).toBe(true);
      }

      // 4. Seed stale pre-v1.1 checkpoint-history rows into SQLite and verify incremental reindex purges them cleanly
      const seedStaleScript = [
        "import sqlite3",
        `conn = sqlite3.connect(${JSON.stringify(dbPath)})`,
        "conn.execute('PRAGMA foreign_keys = ON')",
        "for idx, rp in enumerate(['00 Command Centre/pickups/checkpoint-history/legacy-stale.md', '00 Command Centre/Reports/Triage/Checkpoint-History/legacy-stale-2.md']):",
        "  cur = conn.execute(\"INSERT INTO documents(rel_path, abs_path, source_root, sha256, size_bytes, mtime_ns, entity, doc_type, status, authority_rank, title, doc_date, valid_from, superseded_by, l0_abstract, indexed_at) VALUES (?, ?, 'vault', 'deadbeef', 42, 1, 'global', 'PIC', 'active', 100, 'Stale Snapshot', '2026-10-01', '2026-10-01', NULL, 'STALE_DB_CHECKPOINT_MARKER_901', '2026-12-01T00:00:00Z')\", (rp, '/tmp/' + rp))",
        "  did = cur.lastrowid",
        "  ccur = conn.execute(\"INSERT INTO chunks(doc_id, title, heading_path, start_line, end_line, sha256, token_est, body) VALUES (?, 'Stale Snapshot', 'Stale Snapshot', 1, 2, 'cafebabe', 10, 'STALE_DB_CHECKPOINT_MARKER_901 ACME-9999')\", (did,))",
        "  cid = ccur.lastrowid",
        "  conn.execute(\"INSERT INTO identifiers(norm_key, raw_text, id_kind, doc_id, chunk_id, line_num, snippet) VALUES ('ACME-9999', 'ACME-9999', 'code', ?, ?, 1, 'STALE_DB_CHECKPOINT_MARKER_901')\", (did, cid))",
        "  conn.execute(\"INSERT INTO facts(subject, attribute, value, unit, valid_from, valid_until, superseded_by, superseded_by_ref, authority_rank, source_doc_id, source_path, source_line, extracted_status, status, quote) VALUES ('desk', 'stale_attr', 'old', '', '2026-10-01', NULL, NULL, NULL, 100, ?, ?, 1, 'active', 'current', 'stale')\", (did, rp))",
        "conn.commit(); conn.close()",
      ].join("\n");
      execFileSync("python3", ["-c", seedStaleScript]);

      // Confirm stale row was visible before incremental reindex
      const beforePurge = athena.recall({ q: "STALE_DB_CHECKPOINT_MARKER_901", includeHistory: true }) as {
        hits: unknown[];
      };
      expect(beforePurge.hits.length).toBeGreaterThanOrEqual(1);

      const rInc = await athena.triggerReindex(false);
      expect(rInc.ok, rInc.error).toBe(true);
      expect(Number((rInc.stats as Record<string, unknown>).deleted)).toBeGreaterThanOrEqual(2);

      const afterPurge = athena.recall({ q: "STALE_DB_CHECKPOINT_MARKER_901", includeHistory: true }) as {
        hits: unknown[];
        facts: unknown[];
      };
      expect(afterPurge.hits).toHaveLength(0);
      const afterPurgeId = athena.recall({ q: "ACME-9999", includeHistory: true }) as { hits: unknown[] };
      expect(afterPurgeId.hits).toHaveLength(0);

      const remainingChCount = execFileSync(
        "python3",
        [
          "-c",
          `import sqlite3; c=sqlite3.connect(${JSON.stringify(dbPath)}); print(c.execute("SELECT COUNT(*) FROM documents WHERE lower(rel_path) LIKE '%/checkpoint-history/%'").fetchone()[0], c.execute("SELECT COUNT(*) FROM facts WHERE lower(source_path) LIKE '%/checkpoint-history/%'").fetchone()[0])`,
        ],
        { encoding: "utf8" }
      ).trim();
      expect(remainingChCount).toBe("0 0");

      // 5. Verify --full --vacuum CLI flag purges stale rows, runs VACUUM, and keeps 0600 permissions + live PICs
      execFileSync("python3", ["-c", seedStaleScript]);
      const cliOut = execFileSync(
        "python3",
        [INDEXER_PY, "--db", dbPath, "--vault", vaultRoot, "--oracle", "none", "--full", "--vacuum", "--once"],
        { encoding: "utf8" }
      );
      const cliStats = JSON.parse(cliOut) as { vacuumed?: boolean; deleted: number; counts: { documents: number } };
      expect(cliStats.vacuumed).toBe(true);
      expect(cliStats.deleted).toBeGreaterThanOrEqual(2);
      expect(cliStats.counts.documents).toBe(3);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);

      const liveStillThere = athena.recall({ q: "LIVE_PIC_CURRENT_MARKER_101" }) as { hits: unknown[] };
      expect(liveStillThere.hits).toHaveLength(1);
      athena.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
