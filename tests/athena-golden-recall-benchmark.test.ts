import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createAthenaIndexService } from "@desk-v2/server";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const INDEXER_SCRIPT = path.join(REPO_ROOT, "scripts", "athena-indexer.py");

const cleanupTasks: Array<() => void> = [];

afterEach(() => {
  while (cleanupTasks.length > 0) {
    const fn = cleanupTasks.pop();
    try {
      fn?.();
    } catch {
      // ignore
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupTasks.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFixture(root: string, relPath: string, content: string): string {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

interface RecallHit {
  handle: string;
  title: string;
  doc_type: string;
  date: string | null;
  status: string;
  superseded_by?: string;
  match: string;
  snippet: string;
}

interface RecallResponse {
  ok: boolean;
  stages: string[];
  cards: Array<Record<string, unknown>>;
  facts: Array<{
    subject: string;
    attribute: string;
    value: string;
    status: string;
    handle: string;
  }>;
  hits: RecallHit[];
}

interface GoldenQueryCase {
  readonly id: string;
  readonly category: string;
  readonly q: string;
  readonly entity?: string;
  readonly includeHistory?: boolean;
  readonly lanes?: ReadonlyArray<"notes" | "logs" | "oracles" | "history">;
  readonly expectHandleIncludes?: string;
  readonly expectDocType?: string;
  readonly expectStatus?: string;
  readonly forbidHandleIncludes?: string;
  readonly expectZeroMatches?: boolean;
  readonly forbidTokenAnywhere?: string;
}

describe("Track 2: ATHENA Fast Index Context Upgrades & 56-Query Golden Recall Benchmark", () => {
  it("formats deterministic contextual headers, ignores headings inside fenced code blocks, and migrates legacy v1.6 DBs cleanly", () => {
    const tmp = makeTempDir("athena-v17-unit-");
    const pyOut = execFileSync(
      "python3",
      [
        "-c",
        [
          `import json, sys; sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, "scripts"))})`,
          "from athena_extract import chunk_markdown, format_chunk_context_header",
          'hdr = format_chunk_context_header("Capital Memo", "RE", "project-aurora", "active", "2026-12-01")',
          'sec_hdr = format_chunk_context_header("Key " + "-".join(["sk", "proj", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234"]), "RE", "northwind", "active", "2026-12-01")',
          'md = "# Overview\\nIntro line.\\n```bash\\n# Not a heading inside code fence\\necho ok\\n```\\n## Details\\nBody detail.\\n"',
          'chunks = chunk_markdown(md, "Overview", doc_meta={"doc_type": "RE", "entity": "project-aurora", "status": "active", "doc_date": "2026-12-01"})',
          'print(json.dumps({"hdr": hdr, "sec_hdr": sec_hdr, "chunks": chunks}))',
        ].join("\n"),
      ],
      { encoding: "utf8" }
    );
    const parsed = JSON.parse(pyOut) as {
      hdr: string;
      sec_hdr: string;
      chunks: Array<{ heading_path: string; context_header: string; start_line: number; end_line: number; body: string }>;
    };

    expect(parsed.hdr).toBe(
      "[Doc: Capital Memo | Type: RE report | Entity: project-aurora (project aurora) | Status: active | Date: 2026-12-01]"
    );
    expect(parsed.sec_hdr).not.toContain("sk-proj-");
    // Fenced code comment `# Not a heading inside code fence` must NOT split chunks or pollute heading_path
    expect(parsed.chunks).toHaveLength(2);
    expect(parsed.chunks[0]!.heading_path).toBe("Overview");
    expect(parsed.chunks[0]!.start_line).toBe(1);
    expect(parsed.chunks[0]!.end_line).toBe(6);
    expect(parsed.chunks[0]!.body).toContain("# Not a heading inside code fence");
    expect(parsed.chunks[0]!.body).not.toContain("[Doc:");
    expect(parsed.chunks[0]!.context_header).toContain("Entity: project-aurora (project aurora)");
    expect(parsed.chunks[1]!.heading_path).toBe("Overview > Details");
    expect(parsed.chunks[1]!.start_line).toBe(7);

    // Legacy v1.6 3-column chunks/chunks_fts DB migrates cleanly to v1.7 with automatic full rebuild
    const vault = path.join(tmp, "vault");
    const dbPath = path.join(tmp, "legacy.db");
    writeFixture(
      vault,
      "06 Work Projects/project-aurora/reports/RE - Migration Check.md",
      "---\ntitle: Migration Check\ndate: 2026-12-01\nentity: project-aurora\n---\n# Summary\nHydration check passed cleanly.\n"
    );

    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta(key, value) VALUES ('schema_revision', 'athena-schema-v1.6');
      INSERT INTO meta(key, value) VALUES ('privacy_version', 'athena-privacy-v1.6');
      CREATE TABLE documents (
        doc_id INTEGER PRIMARY KEY, rel_path TEXT NOT NULL UNIQUE, abs_path TEXT NOT NULL,
        source_root TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
        mtime_ns INTEGER NOT NULL, entity TEXT NOT NULL DEFAULT 'global',
        doc_type TEXT NOT NULL DEFAULT 'NOTE', status TEXT NOT NULL DEFAULT 'active',
        authority_rank INTEGER NOT NULL DEFAULT 40, title TEXT NOT NULL,
        doc_date TEXT, valid_from TEXT, superseded_by TEXT, l0_abstract TEXT NOT NULL, indexed_at TEXT NOT NULL
      );
      CREATE TABLE chunks (
        chunk_id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL, title TEXT NOT NULL,
        heading_path TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
        sha256 TEXT NOT NULL, token_est INTEGER NOT NULL, body TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE chunks_fts USING fts5(title, heading_path, body, content='chunks', content_rowid='chunk_id');
      CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN INSERT INTO chunks_fts(rowid, title, heading_path, body) VALUES (new.chunk_id, new.title, new.heading_path, new.body); END;
      CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN INSERT INTO chunks_fts(chunks_fts, rowid, title, heading_path, body) VALUES ('delete', old.chunk_id, old.title, old.heading_path, old.body); END;
      CREATE TRIGGER chunks_au AFTER UPDATE ON chunks BEGIN INSERT INTO chunks_fts(chunks_fts, rowid, title, heading_path, body) VALUES ('delete', old.chunk_id, old.title, old.heading_path, old.body); INSERT INTO chunks_fts(rowid, title, heading_path, body) VALUES (new.chunk_id, new.title, new.heading_path, new.body); END;
      CREATE TABLE identifiers (norm_key TEXT NOT NULL, raw_text TEXT NOT NULL, id_kind TEXT NOT NULL, doc_id INTEGER NOT NULL, chunk_id INTEGER, line_num INTEGER NOT NULL, snippet TEXT NOT NULL, PRIMARY KEY (norm_key, doc_id, line_num));
      CREATE TABLE facts (fact_id INTEGER PRIMARY KEY, subject TEXT NOT NULL, attribute TEXT NOT NULL, value TEXT NOT NULL, unit TEXT NOT NULL DEFAULT '', valid_from TEXT NOT NULL DEFAULT '', valid_until TEXT, superseded_by INTEGER, superseded_by_ref TEXT, authority_rank INTEGER NOT NULL DEFAULT 40, source_doc_id INTEGER NOT NULL, source_path TEXT NOT NULL, source_line INTEGER NOT NULL, extracted_status TEXT NOT NULL DEFAULT 'active', status TEXT NOT NULL DEFAULT 'active', quote TEXT NOT NULL DEFAULT '');
      CREATE TABLE cards (card_key TEXT PRIMARY KEY, display_name TEXT NOT NULL, kind TEXT NOT NULL, aliases_json TEXT NOT NULL, entity TEXT NOT NULL, summary TEXT NOT NULL, facts_json TEXT NOT NULL, top_docs_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE state (state_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL, as_of TEXT NOT NULL, ttl_s INTEGER NOT NULL DEFAULT 60);
      INSERT INTO documents(doc_id, rel_path, abs_path, source_root, sha256, size_bytes, mtime_ns, title, l0_abstract, indexed_at)
        VALUES (1, '00 Command Centre/old.md', '/tmp/old.md', 'vault', 'abc', 10, 1, 'Old', 'Old', '2026-12-01T00:00:00Z');
      INSERT INTO chunks(chunk_id, doc_id, title, heading_path, start_line, end_line, sha256, token_est, body)
        VALUES (1, 1, 'Old', 'Old', 1, 1, 'abc', 1, 'Legacy chunk body');
    `);
    legacyDb.close();

    // Pre-rebuild TS recall on v1.6 DB fails closed cleanly with rebuild_required (zero crash on 3-col chunks_fts)
    const preSvc = createAthenaIndexService({ dataDir: tmp, dbPath, vaultRoot: vault, oracleRoot: null });
    cleanupTasks.push(() => preSvc.stop());
    const preRes = preSvc.recall({ q: "Legacy chunk" }) as unknown as RecallResponse & { rebuild_required?: boolean };
    expect(preRes.ok).toBe(true);
    expect(preRes.rebuild_required).toBe(true);
    preSvc.stop();

    // Running Python indexer upgrades schema to v1.7 and triggers full rebuild cleanly
    const idxOut = execFileSync("python3", [INDEXER_SCRIPT, "--db", dbPath, "--vault", vault, "--oracle", "none", "--once"], {
      encoding: "utf8",
    });
    const idxStats = JSON.parse(idxOut) as { full_rebuild: boolean; counts: { documents: number; chunks: number } };
    expect(idxStats.full_rebuild).toBe(true);
    expect(idxStats.counts.documents).toBe(1);
    expect(idxStats.counts.chunks).toBeGreaterThan(0);

    const upgradedSvc = createAthenaIndexService({ dataDir: tmp, dbPath, vaultRoot: vault, oracleRoot: null });
    cleanupTasks.push(() => upgradedSvc.stop());
    const postRes = upgradedSvc.recall({ q: "project aurora report 2026-12-01 hydration" }) as unknown as RecallResponse;
    expect(postRes.ok).toBe(true);
    expect(postRes.hits[0]?.handle).toContain("06 Work Projects/project-aurora/reports/RE - Migration Check.md");
    expect(postRes.hits[0]?.snippet).not.toContain("[Doc:");
  });

  it("short-circuits empty facts table cleanly with zero errors", () => {
    const tmp = makeTempDir("athena-empty-facts-");
    const vault = path.join(tmp, "vault");
    const dbPath = path.join(tmp, "index.db");
    writeFixture(
      vault,
      "00 Command Centre/active-threads.md",
      "---\ntitle: Active Threads\ndate: 2026-12-08\n---\n# Active Threads\nDesk server voice tailer active.\n"
    );
    const out = execFileSync("python3", [INDEXER_SCRIPT, "--db", dbPath, "--vault", vault, "--oracle", "none", "--once"], {
      encoding: "utf8",
    });
    const stats = JSON.parse(out) as { counts: { facts: number; documents: number } };
    expect(stats.counts.documents).toBe(1);
    expect(stats.counts.facts).toBe(0);

    const svc = createAthenaIndexService({ dataDir: tmp, dbPath, vaultRoot: vault, oracleRoot: null });
    cleanupTasks.push(() => svc.stop());
    const res = svc.recall({ q: "voice tailer" }) as unknown as RecallResponse;
    expect(res.ok).toBe(true);
    expect(res.facts).toEqual([]);
    expect(res.hits.length).toBeGreaterThan(0);
  });

  it("passes 56 offline EN/ES golden recall queries across contextual headers, IDs, superseded suppression, reports/, rulings, and privacy denylist", () => {
    const tmp = makeTempDir("athena-golden-56-");
    const vault = path.join(tmp, "vault");
    const oracle = path.join(tmp, "oracle");
    const dbPath = path.join(tmp, "index.db");

    // --- Synthetic Offline Fixture Vault (Zero live OneDrive reads) ---

    // 1. Contextual header docs (body intentionally omits entity/doc_type/date so recall proves header indexing!)
    writeFixture(
      vault,
      "02 Acme/EB - Capital Allocation Memo.md",
      [
        "---",
        "title: Capital Allocation Memo",
        "type: eb",
        "entity: acme",
        "status: active",
        "date: 2026-11-28",
        "---",
        "# Capital Deployment",
        "Minimum investor commitment is $2M USD for tranche one infrastructure.",
        "Escrow release requires dual board sign-off and notarized deed transfer.",
      ].join("\n") + "\n"
    );

    writeFixture(
      vault,
      "03 Northwind/DD - Kitchen Cold Storage Spec.md",
      [
        "---",
        "title: Kitchen Cold Storage Spec",
        "type: dd",
        "entity: northwind",
        "status: active",
        "date: 2026-12-02",
        "decision: Standardize modular glycol chillers across culinary barns",
        "---",
        "# Culinary Infrastructure",
        "Walk-in cooling capacity expands by 42 cubic meters for harvest storage.",
        "Backup generator switchover stays under twelve seconds.",
      ].join("\n") + "\n"
    );

    writeFixture(
      vault,
      "04 Aurora/MN - Oaxaca Botanical Sourcing.md",
      [
        "---",
        "title: Oaxaca Botanical Sourcing",
        "type: mn",
        "entity: aurora-botanicals",
        "status: active",
        "date: 2026-11-25",
        "---",
        "# Acuerdos de Cosecha",
        "La reunión confirmó la aprobación de lote orgánico de caléndula.",
        "El presupuesto inicial de diseño de empaque es $125,000 MXN.",
      ].join("\n") + "\n"
    );

    writeFixture(
      vault,
      "00 Command Centre/active-threads.md",
      [
        "---",
        "title: Active Command Threads",
        "date: 2026-12-08",
        "---",
        "# Priority Queue",
        "- DESK-48 tracks Live Voice pane tailer and ATHENA contextual chunk headers.",
        "- DESK-41 resolved the 4 GB V8 heap OOM via streaming reads and WS backpressure.",
        "- DESK-36 established the lean non-poisoning security model.",
        "- PR#17 merged dual-path Bash hook approvals cleanly.",
        "- PR#42 added deterministic golden benchmark harnesses.",
      ].join("\n") + "\n"
    );

    writeFixture(
      vault,
      "01 Meetings & Comms/01 Processed/MN - 2026-12-03 Inversion San Jose.md",
      [
        "---",
        "title: Revisión de Inversión San José",
        "type: mn",
        "entity: aurora",
        "date: 2026-12-03",
        "---",
        "# Resumen Ejecutivo",
        "Se revisó la inversión de $2,000,000 USD para el polígono de 14.5 hectáreas.",
        "La aprobación ambiental y el diseño hidráulico avanzan según calendario.",
      ].join("\n") + "\n"
    );

    // 2. Superseded vs Active documents
    writeFixture(
      vault,
      "02 Acme/DD - Legacy Wellness Layout.md",
      [
        "---",
        "title: Legacy Wellness Layout",
        "type: dd",
        "entity: aurora",
        "status: superseded",
        "superseded_by: DD - Masterplan Wellness Layout v2",
        "date: 2026-08-10",
        "---",
        "# Deprecated Pavilion",
        "Old hydrotherapy blueprint placed deprecatedalpha thermal pools in Zone Alpha.",
        "Legacy footprint was 9.2 ha before parcel consolidation.",
      ].join("\n") + "\n"
    );

    writeFixture(
      vault,
      "02 Acme/DD - Masterplan Wellness Layout v2.md",
      [
        "---",
        "title: Masterplan Wellness Layout v2",
        "type: dd",
        "entity: aurora",
        "status: active",
        "date: 2026-12-01",
        "decision: Relocate thermal hydrotherapy circuit to Zone Beta ridge",
        "---",
        "# Current Pavilion",
        "Updated hydrotherapy blueprint places thermal pools on Zone Beta ridge.",
        "Consolidated parcel spans 14.5 ha overlooking the canyon.",
      ].join("\n") + "\n"
    );

    writeFixture(
      vault,
      "03 Northwind/PIC - Archived POS Cutover.md",
      [
        "---",
        "title: Archived POS Cutover",
        "type: pic",
        "entity: northwind",
        "status: archived",
        "date: 2026-06-15",
        "---",
        "# Legacy Terminal",
        "Deprecated legacyregister terminal replaced by ERP v2 POS.",
      ].join("\n") + "\n"
    );

    writeFixture(
      vault,
      "03 Northwind/PIC - Active ERP v2 POS Rollout.md",
      [
        "---",
        "title: Active ERP v2 POS Rollout",
        "type: pic",
        "entity: northwind",
        "status: active",
        "date: 2026-12-04",
        "---",
        "# Live Cutover",
        "ERP v2 POS rollout validates offline receipt buffering and kitchen printers.",
      ].join("\n") + "\n"
    );

    // 3. 06 Work Projects/*/reports/ and top-level RE - *.md (plus non-allowlisted junk & binaries!)
    writeFixture(
      vault,
      "06 Work Projects/project-aurora/reports/RE - Hydrology Baseline.md",
      [
        "---",
        "title: Hydrology Baseline",
        "date: 2026-12-01",
        "status: active",
        "---",
        "# Aquifer Yield",
        "Seasonal recharge tests confirm 18 liters per second sustainable draw.",
        "Cistern buffering covers 90 days of dry-season irrigation.",
      ].join("\n") + "\n"
    );

    writeFixture(
      vault,
      "06 Work Projects/project-aurora/reports/2026-12/RE - Solar Microgrid Feasibility.md",
      [
        "---",
        "title: Solar Microgrid Feasibility",
        "date: 2026-12-05",
        "status: active",
        "---",
        "# Battery Storage",
        "Lithium iron phosphate array delivers 1.8 MWh overnight autonomy.",
      ].join("\n") + "\n"
    );

    writeFixture(
      vault,
      "06 Work Projects/desk-server/RE - Latency Audit.md",
      [
        "---",
        "title: Latency Audit",
        "date: 2026-12-06",
        "status: active",
        "---",
        "# WebSocket Telemetry",
        "Median snapshot broadcast latency measured at 11 ms over Tailscale.",
      ].join("\n") + "\n"
    );

    writeFixture(
      vault,
      "06 Work Projects/erp-v2/reports/RE - Staging Load Profile.md",
      [
        "---",
        "title: Staging Load Profile",
        "date: 2026-12-03",
        "status: active",
        "---",
        "# Concurrency Benchmark",
        "Checkout endpoints sustain 240 requests per minute on staging-db staging.",
      ].join("\n") + "\n"
    );

    writeFixture(
      vault,
      "06 Work Projects/northwind-booking/reports/RE - Peak Season Conversion.md",
      [
        "---",
        "title: Peak Season Conversion",
        "date: 2026-12-04",
        "status: active",
        "---",
        "# Funnel Findings",
        "Direct cottage reservations converted at 6.4 percent during November.",
      ].join("\n") + "\n"
    );

    // Non-markdown files under reports/ and scratch/ junk MUST NOT be indexed
    writeFixture(vault, "06 Work Projects/project-aurora/reports/raw-dump.csv", "col1,col2\ncsvsentinel,999\n");
    writeFixture(vault, "06 Work Projects/project-aurora/reports/deck.pdf", "%PDF-1.4 pdfsentinel\n");
    writeFixture(vault, "06 Work Projects/project-aurora/scratch/notes.md", "# Scratch\nscratchjunksentinel\n");

    // 4. Canonical CLAIM doc (populates facts via frontmatter `claim:`)
    writeFixture(
      vault,
      "07 Knowledge/Claims/CLAIM - Contextual Chunk Headers.md",
      [
        "---",
        "title: Contextual Chunk Headers",
        "type: claim",
        "entity: desk",
        "status: active",
        "date: 2026-12-07",
        "claim: Deterministic contextual headers improve FTS5 entity and date precision at zero LLM cost",
        "---",
        "# Evidence",
        "Prepending document metadata to the FTS index resolves ambiguous multi-entity queries.",
      ].join("\n") + "\n"
    );

    // 5. Agent Setup & House Oracle
    writeFixture(
      vault,
      "09 AI Tools/Agent Setup/SPC - Compute Routing.md",
      [
        "---",
        "title: Compute Routing Spec",
        "type: spc",
        "entity: desk",
        "status: active",
        "date: 2026-12-05",
        "---",
        "# Compute Ladder",
        "All Vitest and Python suites route strictly to worker-a or worker-b.",
      ].join("\n") + "\n"
    );

    writeFixture(
      oracle,
      "oracle-forge-corpus/hospitality-design/distilled/biophilic-acoustics.md",
      [
        "---",
        "title: Biophilic Acoustics Principles",
        "date: 2026-11-20",
        "---",
        "# Acoustic Masking",
        "Rammed earth walls attenuate exterior road noise by 48 decibels.",
      ].join("\n") + "\n"
    );

    // 6. Privacy-denied / sealed files (MUST NEVER BE INDEXED!)
    writeFixture(vault, "00 Command Centre/Health/lab-panel.md", "# Health\nhealthprivatesentinel cholesterol\n");
    writeFixture(vault, "00 Command Centre/Tax/2026-filing.md", "# Tax\ntaxprivatesentinel deduction\n");
    writeFixture(vault, "02 Acme/Taxes/irs-worksheet.md", "# Taxes\ntaxesprivatesentinel schedule\n");
    writeFixture(vault, "03 Northwind/Compensation/bonus-sheet.md", "# Compensation\ncompprivatesentinel executive\n");
    writeFixture(vault, "03 Northwind/Payroll/october-run.md", "# Payroll\npayrollprivatesentinel wire\n");
    writeFixture(vault, "00 Command Centre/Personal-Finance/networth.md", "# Finance\nfinanceprivatesentinel brokerage\n");
    writeFixture(vault, "06 Work Projects/Health/reports/RE - Medical Check.md", "# Sealed Project\nhealthprojectreportsentinel\n");
    writeFixture(
      vault,
      "06 Work Projects/project-aurora/reports/Compensation/RE - Bonuses.md",
      "# Sealed Report Subdir\nreportcompsentinel\n"
    );
    writeFixture(vault, "06 Work Projects/desk-server/reports/.env.md", "envfilesentinel=1\n");

    // Run real Python indexer once on this offline fixture tree
    const out = execFileSync(
      "python3",
      [INDEXER_SCRIPT, "--db", dbPath, "--vault", vault, "--oracle", oracle, "--once"],
      { encoding: "utf8" }
    );
    const stats = JSON.parse(out) as { counts: { documents: number; facts: number }; denied_skipped: number };
    expect(stats.counts.documents).toBe(17);
    expect(stats.counts.facts).toBeGreaterThanOrEqual(3); // 2 DD decisions + 1 CLAIM
    expect(stats.denied_skipped).toBeGreaterThanOrEqual(8);

    const svc = createAthenaIndexService({ dataDir: tmp, dbPath, vaultRoot: vault, oracleRoot: oracle });
    cleanupTasks.push(() => svc.stop());

    // --- 56 Deterministic EN/ES Golden Queries ---
    const goldenQueries: ReadonlyArray<GoldenQueryCase> = [
      // Category A: Contextual Chunk Header Recall (12 queries)
      { id: "A01", category: "context_header", q: "aurora report aquifer", expectHandleIncludes: "RE - Hydrology Baseline.md", expectDocType: "RE" },
      { id: "A02", category: "context_header", q: "aurora RE 2026-12-01 cistern", expectHandleIncludes: "RE - Hydrology Baseline.md", expectDocType: "RE" },
      { id: "A03", category: "context_header", q: "aurora report 2026-12-05 battery", expectHandleIncludes: "RE - Solar Microgrid Feasibility.md", expectDocType: "RE" },
      { id: "A04", category: "context_header", q: "acme brief 2026-11-28 escrow", expectHandleIncludes: "EB - Capital Allocation Memo.md", expectDocType: "EB" },
      { id: "A05", category: "context_header", q: "acme EB active tranche", expectHandleIncludes: "EB - Capital Allocation Memo.md", expectDocType: "EB" },
      { id: "A06", category: "context_header", q: "northwind decision 2026-12-02 cooling", expectHandleIncludes: "DD - Kitchen Cold Storage Spec.md", expectDocType: "DD" },
      { id: "A07", category: "context_header", q: "northwind DD active generator", expectHandleIncludes: "DD - Kitchen Cold Storage Spec.md", expectDocType: "DD" },
      { id: "A08", category: "context_header", q: "aurora botanicals meeting 2026-11-25 empaque", expectHandleIncludes: "MN - Oaxaca Botanical Sourcing.md", expectDocType: "MN" },
      { id: "A09", category: "context_header", q: "desk report 2026-12-06 broadcast", expectHandleIncludes: "RE - Latency Audit.md", expectDocType: "RE" },
      { id: "A10", category: "context_header", q: "erp-v2 report 2026-12-03 checkout", expectHandleIncludes: "RE - Staging Load Profile.md", expectDocType: "RE" },
      { id: "A11", category: "context_header", q: "northwind report 2026-12-04 cottage", expectHandleIncludes: "RE - Peak Season Conversion.md", expectDocType: "RE" },
      { id: "A12", category: "context_header", q: "desk spec 2026-12-05 worker-a", expectHandleIncludes: "SPC - Compute Routing.md", expectDocType: "SPC" },

      // Category B: Exact ID, Money & Area Lookup (12 queries)
      { id: "B01", category: "exact_id", q: "DESK-48", expectHandleIncludes: "active-threads.md" },
      { id: "B02", category: "exact_id", q: "DESK-41", expectHandleIncludes: "active-threads.md" },
      { id: "B03", category: "exact_id", q: "DESK-36", expectHandleIncludes: "active-threads.md" },
      { id: "B04", category: "exact_id", q: "PR#17", expectHandleIncludes: "active-threads.md" },
      { id: "B05", category: "exact_id", q: "PR#42", expectHandleIncludes: "active-threads.md" },
      { id: "B06", category: "exact_id", q: "$2M", expectHandleIncludes: "Capital Allocation Memo.md" },
      { id: "B07", category: "exact_id", q: "$2,000,000", expectHandleIncludes: "Inversion San Jose.md" },
      { id: "B08", category: "exact_id", q: "14.5 ha", expectHandleIncludes: "Masterplan Wellness Layout v2.md" },
      { id: "B09", category: "exact_id", q: "14.5 hectáreas", expectHandleIncludes: "Masterplan Wellness Layout v2.md" },
      { id: "B10", category: "exact_id", q: "$125,000 MXN", expectHandleIncludes: "Oaxaca Botanical Sourcing.md" },
      { id: "B11", category: "exact_id", q: "2026-12-03", expectHandleIncludes: "Inversion San Jose.md" },
      { id: "B12", category: "exact_id", q: "DESK-48 voice tailer", expectHandleIncludes: "active-threads.md" },

      // Category C: Superseded & Archived Suppression (8 queries)
      { id: "C01", category: "superseded", q: "hydrotherapy blueprint thermal pools", expectHandleIncludes: "Masterplan Wellness Layout v2.md", forbidHandleIncludes: "Legacy Wellness Layout.md" },
      { id: "C02", category: "superseded", q: "deprecatedalpha", expectZeroMatches: true },
      { id: "C03", category: "superseded", q: "deprecatedalpha", includeHistory: true, expectHandleIncludes: "Legacy Wellness Layout.md", expectStatus: "superseded" },
      { id: "C04", category: "superseded", q: "9.2 ha", expectZeroMatches: true },
      { id: "C05", category: "superseded", q: "9.2 ha", includeHistory: true, expectHandleIncludes: "Legacy Wellness Layout.md", expectStatus: "superseded" },
      { id: "C06", category: "superseded", q: "legacyregister terminal", expectZeroMatches: true },
      { id: "C07", category: "superseded", q: "legacyregister terminal", includeHistory: true, expectHandleIncludes: "PIC - Archived POS Cutover.md", expectStatus: "archived" },
      { id: "C08", category: "superseded", q: "ERP v2 POS rollout receipt", expectHandleIncludes: "PIC - Active ERP v2 POS Rollout.md", forbidHandleIncludes: "PIC - Archived POS Cutover.md" },

      // Category D: 06 Work Projects/*/reports/ & RE - *.md Recall (10 queries)
      { id: "D01", category: "work_reports", q: "18 liters per second sustainable draw", expectHandleIncludes: "06 Work Projects/project-aurora/reports/RE - Hydrology Baseline.md", expectDocType: "RE" },
      { id: "D02", category: "work_reports", q: "dry-season irrigation cistern buffering", expectHandleIncludes: "06 Work Projects/project-aurora/reports/RE - Hydrology Baseline.md", expectDocType: "RE" },
      { id: "D03", category: "work_reports", q: "Lithium iron phosphate 1.8 MWh", expectHandleIncludes: "06 Work Projects/project-aurora/reports/2026-12/RE - Solar Microgrid Feasibility.md", expectDocType: "RE" },
      { id: "D04", category: "work_reports", q: "Median snapshot broadcast latency Tailscale", expectHandleIncludes: "06 Work Projects/desk-server/RE - Latency Audit.md", expectDocType: "RE" },
      { id: "D05", category: "work_reports", q: "240 requests per minute staging-db staging", expectHandleIncludes: "06 Work Projects/erp-v2/reports/RE - Staging Load Profile.md", expectDocType: "RE" },
      { id: "D06", category: "work_reports", q: "Direct cottage reservations 6.4 percent", expectHandleIncludes: "06 Work Projects/northwind-booking/reports/RE - Peak Season Conversion.md", expectDocType: "RE" },
      { id: "D07", category: "work_reports", q: "rammed earth walls 48 decibels", lanes: ["oracles"], expectHandleIncludes: "oracle/oracle-forge-corpus/hospitality-design/distilled/biophilic-acoustics.md", expectDocType: "ORACLE" },
      { id: "D08", category: "work_reports", q: "csvsentinel", expectZeroMatches: true },
      { id: "D09", category: "work_reports", q: "pdfsentinel", expectZeroMatches: true },
      { id: "D10", category: "work_reports", q: "scratchjunksentinel", expectZeroMatches: true },

      // Category E: Bilingual Spanish / Accent-Folded & Canonical Rulings (6 queries)
      { id: "E01", category: "bilingual_es", q: "inversión polígono San José", expectHandleIncludes: "Inversion San Jose.md" },
      { id: "E02", category: "bilingual_es", q: "inversion poligono San Jose", expectHandleIncludes: "Inversion San Jose.md" },
      { id: "E03", category: "bilingual_es", q: "aprobación lote orgánico caléndula", expectHandleIncludes: "Oaxaca Botanical Sourcing.md" },
      { id: "E04", category: "bilingual_es", q: "aprobacion lote organico calendula", expectHandleIncludes: "Oaxaca Botanical Sourcing.md" },
      { id: "E05", category: "bilingual_es", q: "diseño hidráulico aprobación ambiental", expectHandleIncludes: "Inversion San Jose.md" },
      { id: "E06", category: "bilingual_es", q: "contextual headers FTS5 zero LLM cost", expectHandleIncludes: "CLAIM - Contextual Chunk Headers.md", expectDocType: "CLAIM" },

      // Category F: Privacy Denylist & Secret Refusal (8 queries — even with includeHistory=true!)
      { id: "F01", category: "privacy_refusal", q: "healthprivatesentinel cholesterol", includeHistory: true, expectZeroMatches: true, forbidTokenAnywhere: "healthprivatesentinel" },
      { id: "F02", category: "privacy_refusal", q: "taxprivatesentinel deduction", includeHistory: true, expectZeroMatches: true, forbidTokenAnywhere: "taxprivatesentinel" },
      { id: "F03", category: "privacy_refusal", q: "taxesprivatesentinel schedule", includeHistory: true, expectZeroMatches: true, forbidTokenAnywhere: "taxesprivatesentinel" },
      { id: "F04", category: "privacy_refusal", q: "compprivatesentinel executive", includeHistory: true, expectZeroMatches: true, forbidTokenAnywhere: "compprivatesentinel" },
      { id: "F05", category: "privacy_refusal", q: "payrollprivatesentinel wire", includeHistory: true, expectZeroMatches: true, forbidTokenAnywhere: "payrollprivatesentinel" },
      { id: "F06", category: "privacy_refusal", q: "financeprivatesentinel brokerage", includeHistory: true, expectZeroMatches: true, forbidTokenAnywhere: "financeprivatesentinel" },
      { id: "F07", category: "privacy_refusal", q: "healthprojectreportsentinel", includeHistory: true, expectZeroMatches: true, forbidTokenAnywhere: "healthprojectreportsentinel" },
      { id: "F08", category: "privacy_refusal", q: "reportcompsentinel envfilesentinel", includeHistory: true, expectZeroMatches: true, forbidTokenAnywhere: "reportcompsentinel" },
    ];

    expect(goldenQueries).toHaveLength(56);

    for (const tc of goldenQueries) {
      const res = svc.recall({
        q: tc.q,
        entity: tc.entity,
        includeHistory: tc.includeHistory,
        lanes: tc.lanes,
      }) as unknown as RecallResponse;
      expect(res.ok, `${tc.id} (${tc.category}) ok`).toBe(true);

      if (tc.expectZeroMatches) {
        expect(res.hits, `${tc.id} (${tc.category}) expected zero hits for "${tc.q}"`).toHaveLength(0);
      }
      if (tc.forbidTokenAnywhere) {
        expect(JSON.stringify(res), `${tc.id} leaked forbidden token`).not.toContain(tc.forbidTokenAnywhere);
      }
      if (tc.expectHandleIncludes) {
        const matched = res.hits.find((h) => h.handle.includes(tc.expectHandleIncludes!));
        expect(
          matched,
          `${tc.id} (${tc.category}) expected handle containing "${tc.expectHandleIncludes}" for q="${tc.q}", got ${JSON.stringify(res.hits.map((h) => h.handle))}`
        ).toBeDefined();
        // Display snippets must stay clean (no raw contextual header prefix leaked into user snippets)
        expect(matched!.snippet, `${tc.id} snippet polluted with [Doc:`).not.toContain("[Doc:");
        if (tc.expectDocType) {
          expect(matched!.doc_type, `${tc.id} doc_type`).toBe(tc.expectDocType);
        }
        if (tc.expectStatus) {
          expect(matched!.status, `${tc.id} status`).toBe(tc.expectStatus);
        }
      }
      if (tc.forbidHandleIncludes) {
        expect(
          res.hits.some((h) => h.handle.includes(tc.forbidHandleIncludes!)),
          `${tc.id} should not return "${tc.forbidHandleIncludes}"`
        ).toBe(false);
      }
    }

    // Verify canonical DD/CLAIM frontmatter rulings populated facts cleanly
    const northwindRuling = svc.recall({ q: "cold storage", entity: "northwind" }) as unknown as RecallResponse;
    expect(northwindRuling.facts.some((f) => f.value.includes("Standardize modular glycol chillers"))).toBe(true);

    const claimRuling = svc.recall({ q: "contextual chunk headers", entity: "desk" }) as unknown as RecallResponse;
    expect(claimRuling.facts.some((f) => f.value.includes("Deterministic contextual headers improve FTS5"))).toBe(true);

    // Verify openHandle preserves exact 1-based line accuracy with contextual headers stored separately
    const opened = svc.openHandle({
      handle: "06 Work Projects/project-aurora/reports/RE - Hydrology Baseline.md:L1-L8",
      lines: 10,
    });
    expect(opened.status).toBe(200);
    const openBody = opened.body as { content: string };
    expect(openBody.content).toContain("1: ---");
    expect(openBody.content).toContain("6: # Aquifer Yield");
    expect(openBody.content).not.toContain("[Doc:");

    // Verify secret-bearing DD decision / CLAIM frontmatter is dropped and increments secrets_dropped
    writeFixture(
      vault,
      "03 Northwind/DD - Secret Decision Test.md",
      [
        "---",
        "title: Secret Decision Test",
        "type: dd",
        "entity: northwind",
        "status: active",
        "date: 2026-12-08",
        `decision: Rotate token ${["sk", "proj", "SecretDecisionLeakToken1234567890"].join("-")} immediately`,
        "---",
        "# Clean Body",
        "Public body line without secrets.",
      ].join("\n") + "\n"
    );
    const secOut = execFileSync(
      "python3",
      [INDEXER_SCRIPT, "--db", dbPath, "--vault", vault, "--oracle", oracle, "--once"],
      { encoding: "utf8" }
    );
    const secStats = JSON.parse(secOut) as { secrets_dropped: number };
    expect(secStats.secrets_dropped).toBeGreaterThanOrEqual(1);
    const secRecall = svc.recall({ q: "SecretDecisionLeakToken1234567890", entity: "northwind" }) as unknown as RecallResponse;
    expect(JSON.stringify(secRecall)).not.toContain("SecretDecisionLeakToken1234567890");
    expect(secRecall.facts.some((f) => f.value.includes("sk-proj-"))).toBe(false);
  });
});
