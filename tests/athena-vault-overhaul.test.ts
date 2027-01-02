import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createAthenaIndexService, extractQueryKeywords, isAthenaPathDenied, isPersonalPath } from "@desk-v2/server";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPTS = path.join(REPO_ROOT, "scripts");
const INDEXER = path.join(SCRIPTS, "athena-indexer.py");
const ATHENA_Q = ["athena-q.c", "athena_direct.c", "athena_text.c"].map((f) => path.join(REPO_ROOT, "tools", "athena-q", f));
const FOLDERS = ["00 Command Centre", "02 Acme", "07 Knowledge", "09 AI Tools", "98 Session Memory"];

interface Hit { handle: string; lane: string; status: string; match?: string; snippet: string }
interface Recall {
  ok: boolean; hits: Hit[]; source?: string; index_warning?: string; rebuild_required?: boolean;
  hidden?: { count: number; by_lane: Record<string, number> };
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function makeWorld(folders: ReadonlyArray<string> = FOLDERS) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "athena-overhaul-"));
  cleanup.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vault = path.join(tmp, "vault");
  const dbPath = path.join(tmp, "data", "index.db");
  const config = path.join(tmp, "entities.json");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const setFolders = (dirs: ReadonlyArray<string>) => fs.writeFileSync(config, JSON.stringify({ curated_vault_dirs: dirs }));
  setFolders(folders);
  const note = (rel: string, body: string, frontmatter = "") => {
    const full = path.join(vault, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `${frontmatter ? `---\n${frontmatter}\n---\n` : ""}${body}\n`);
  };
  const index = (env: Record<string, string> = {}) =>
    spawnSync("python3", [INDEXER, "--db", dbPath, "--vault", vault, "--oracle", "none", "--once"], {
      encoding: "utf8",
      env: { ...process.env, ATHENA_ENTITIES_JSON: config, ...env },
    });
  const mustIndex = () => {
    const res = index();
    expect(res.status, res.stderr).toBe(0);
    return JSON.parse(res.stdout) as { folders: Record<string, { documents: number; checked_at: string | null }> };
  };
  const paths = (): string[] => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("SELECT rel_path FROM documents ORDER BY rel_path").all() as Array<{ rel_path: string }>;
    db.close();
    return rows.map((r) => r.rel_path);
  };
  const service = (extra: Record<string, unknown> = {}) => {
    const svc = createAthenaIndexService({ dataDir: path.dirname(dbPath), dbPath, vaultRoot: vault, oracleRoot: null, ...extra });
    cleanup.push(() => svc.stop());
    return svc;
  };
  return { tmp, vault, dbPath, config, setFolders, note, index, mustIndex, paths, service };
}

const noteOf = (h: Hit) => h.handle.replace(/:L\d+-L\d+$/, "");

const PERSONAL = [
  "08 Personal/about.md", "08 PERSONAL/x.md", "07 Knowledge/old copy/08 personal/x.md", "x/08_Personal__about.md",
  "x/20260924__08 Personal__about.md", "8 Personal/x.md", "08  Personal/x.md", "08-Personal/x.md", "08%20Personal/x.md",
  "08\u200b Personal/x.md", "08Personal/x.md", "0８ Personal/x.md",
];
const DENIED = [
  "02 Acme/Tax/x.md", "02 Acme/TAXES/x.md", "a/health/x.md", "a/Payroll/x.md", "a/personal-finance/x.md", "a/tokens/x.md",
  "a/credentials/x.md", "a/.ssh/x.md", "a/.aws/x.md", "a/.git/x.md", "a/.obsidian/x.md", "a/.smart-env/x.md",
  "a/.m365-tokens/x.md", "a/node_modules/x.md", "a/Q3 Compensation plan.md", "a/commissions-2026/x.md", "a/.env", "a/.env.local",
  "a/id_rsa.pub", "a/id_ed25519", "a/server.KEY", "a/x.pem", "a/x.p12", "a/x.pfx", "a/x.keychain", "a/../b.md", "a\\tax\\x.md",
  `a/${"gh"}${"p_"}${"a1B2".repeat(6)}.md`,
];
const ALLOWED = ["02 Acme/Taxonomy/x.md", "a/healthy/x.md", "a/keys.md", "a/Café – plan é.md", "a/risk-assessment-of-the-north-field.md"];
const NOT_PERSONAL = [
  "00 Command Centre/2026-12-08 personal note.md", "00 Command Centre/2026-08-08 Personal.md",
  "07 Knowledge/personal/x.md", "07 Knowledge/08 personalization.md", "07 Knowledge/18 Personal.md",
];

describe("ATHENA: the personal folder is refused by name", () => {
  it("gives the same answer in the indexer and in the query code", () => {
    const script = `import sys, json; sys.path.insert(0, ${JSON.stringify(SCRIPTS)}); from athena_policy import is_path_segment_denied as d
print(json.dumps([d(p)[0] for p in json.load(sys.stdin)]))`;
    const all = [...PERSONAL, ...NOT_PERSONAL];
    const py = JSON.parse(execFileSync("python3", ["-c", script], { encoding: "utf8", input: JSON.stringify(all) })) as boolean[];
    const want = all.map((p) => PERSONAL.includes(p));
    expect(py).toEqual(want);
    expect(all.map(isPersonalPath)).toEqual(want);
    expect(all.map(isAthenaPathDenied)).toEqual(want);
  });

  it("indexes no row from it, wherever the folder or a copy of it sits", () => {
    const w = makeWorld();
    w.note("08 Personal/about.md", "personalsentinel");
    w.note("00 Command Centre/old/08 personal/about.md", "personalsentinel");
    w.note("06 Work Projects/p/08 PERSONAL/about.md", "personalsentinel");
    w.note("07 Knowledge/08_Personal__about.md", "personalsentinel");
    w.note("07 Knowledge/fine.md", "ordinary words");
    w.mustIndex();
    expect(w.paths()).toEqual(["07 Knowledge/fine.md"]);
  });

  it("never answers from a personal row that reached the index some other way", () => {
    const w = makeWorld();
    w.note("07 Knowledge/fine.md", "ordinary words");
    w.mustIndex();
    const db = new DatabaseSync(w.dbPath);
    db.exec("UPDATE documents SET rel_path = '99 Archive/08 Personal/fine.md'");
    db.close();
    const svc = w.service();
    expect((svc.recall({ q: "ordinary words" }) as unknown as Recall).hits).toEqual([]);
    expect(svc.openHandle({ handle: "99 Archive/08 Personal/fine.md:L1-L2" }).status).toBe(400);
  });
});

describe("ATHENA: the folder list", () => {
  it("refuses example names, a missing file, bad JSON and private folders, and keeps the rows it had", async () => {
    const w = makeWorld(["07 Knowledge"]);
    w.note("07 Knowledge/fine.md", "ordinary words");
    w.mustIndex();

    w.setFolders(["02 Acme", "07 Knowledge"]);
    const demo = w.index({ ATHENA_ALLOW_DEMO_FOLDERS: "0" });
    expect(demo.status).toBe(78);
    expect(demo.stderr).toContain("example names");
    expect(w.index({ ATHENA_ENTITIES_JSON: path.join(w.tmp, "gone.json") }).status).toBe(78);
    w.setFolders(["07 Knowledge", "08 Personal"]);
    expect(w.index().stderr).toContain("private or unsafe");
    fs.writeFileSync(w.config, "{not json");
    expect(w.index().status).toBe(78);
    expect(w.paths()).toEqual(["07 Knowledge/fine.md"]);

    // The server keeps answering, and says the index is not being refreshed
    process.env.ATHENA_ENTITIES_JSON = w.config;
    try {
      const svc = w.service();
      expect((await svc.triggerReindex()).ok).toBe(false);
      const res = svc.recall({ q: "ordinary words" }) as unknown as Recall;
      expect(res.hits).toHaveLength(1);
      expect(res.index_warning).toContain("ATHENA_CONFIG_REFUSED");
      expect(svc.getStatus().index_warning).toContain("ATHENA_CONFIG_REFUSED");
    } finally {
      process.env.ATHENA_ENTITIES_JSON = path.join(REPO_ROOT, "tests/fixtures/athena-entities.json");
    }
  });

  it("drops rows of a folder that leaves the list, and keeps rows of a folder it could not read", () => {
    const w = makeWorld(["02 Acme", "07 Knowledge"]);
    w.note("02 Acme/a.md", "alpha");
    w.note("07 Knowledge/b.md", "bravo");
    w.note("07 Knowledge/locked/c.md", "charlie");
    w.mustIndex();
    expect(w.paths()).toHaveLength(3);
    const locked = path.join(w.vault, "07 Knowledge/locked");
    fs.chmodSync(locked, 0o000);
    cleanup.push(() => fs.chmodSync(locked, 0o700));
    w.setFolders(["07 Knowledge"]);
    const stats = w.mustIndex();
    expect(w.paths()).toEqual(["07 Knowledge/b.md", "07 Knowledge/locked/c.md"]);
    expect(stats.folders["07 Knowledge"]).toMatchObject({ documents: 2 });
    expect(stats.folders["07 Knowledge"]!.checked_at).toBeTruthy();
  });
});

describe("ATHENA: removing passages", () => {
  it("finds a passage's identifiers through an index, so a rebuild of a large file stays quick", () => {
    const w = makeWorld();
    w.note("07 Knowledge/a.md", "See ABC-12.");
    w.mustIndex();
    const db = new DatabaseSync(w.dbPath);
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM identifiers WHERE chunk_id = 1").all() as Array<{ detail: string }>;
    db.close();
    expect(plan.map((p) => p.detail).join()).toContain("idx_identifiers_chunk");
  });
});

describe("ATHENA: a folder that cannot be looked at", () => {
  const NESTED = ["01 Talks/01 Done", "07 Knowledge"];
  const seeded = () => {
    const w = makeWorld(NESTED);
    w.note("01 Talks/01 Done/a.md", "alpha");
    w.note("07 Knowledge/b.md", "bravo");
    w.mustIndex();
    const db = new DatabaseSync(w.dbPath);
    db.exec("UPDATE meta SET value = replace(value, substr(value, instr(value, '20'), 20), '2020-01-01T00:00:00Z') WHERE key = 'folders'");
    db.close();
    return w;
  };
  const OLD = "2020-01-01T00:00:00Z";

  it("keeps its rows and its old check time when a parent folder is unreadable", () => {
    const w = seeded();
    const parent = path.join(w.vault, "01 Talks");
    fs.chmodSync(parent, 0o000);
    cleanup.push(() => fs.chmodSync(parent, 0o700));
    const { folders } = w.mustIndex();
    expect(w.paths()).toEqual(["01 Talks/01 Done/a.md", "07 Knowledge/b.md"]);
    expect(folders["01 Talks/01 Done"]).toMatchObject({ documents: 1, checked_at: OLD });
    expect(folders["07 Knowledge"]!.checked_at).not.toBe(OLD);
  });

  it("tells a cloud-only folder from a missing one and from a symlink", () => {
    const w = makeWorld(["01 Talks/01 Done", "02 Acme", "07 Knowledge", "09 AI Tools"]);
    w.note("01 Talks/01 Done/a.md", "alpha");
    w.note("07 Knowledge/b.md", "bravo");
    fs.symlinkSync(path.join(w.vault, "07 Knowledge"), path.join(w.vault, "09 AI Tools"));
    const script = `import os, sys, json; sys.path.insert(0, ${JSON.stringify(SCRIPTS)}); import athena_scan as s
root = sys.argv[1]; cloud = os.lstat(root + "/01 Talks").st_ino
s.is_stat_dataless = lambda st: st.st_ino == cloud
files, done, unread, errors = s.collect_allowlisted_files(root, None, {"denied_skipped": 0, "cloud_only_skipped": 0})
print(json.dumps([[f[0] for f in files], sorted(done), sorted(unread), errors]))`;
    const out = execFileSync("python3", ["-c", script, w.vault], { encoding: "utf8", env: { ...process.env, ATHENA_ENTITIES_JSON: w.config } });
    expect(JSON.parse(out)).toEqual([
      ["07 Knowledge/b.md"], ["02 Acme/", "06 Work Projects/", "07 Knowledge/", "09 AI Tools/"], ["01 Talks/01 Done/"], [],
    ]);
  });

  it("does not mark vault folders as checked in a pass without the vault", () => {
    const w = seeded();
    const res = spawnSync("python3", [INDEXER, "--db", w.dbPath, "--vault", "none", "--oracle", "none", "--once"], {
      encoding: "utf8", env: { ...process.env, ATHENA_ENTITIES_JSON: w.config },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(w.paths()).toHaveLength(2);
    expect(JSON.parse(res.stdout).folders["01 Talks/01 Done"].checked_at).toBe(OLD);
  });
});

describe("ATHENA: what is indexed", () => {
  it("takes dated pickups, specs, research and session memory, and leaves copies and review output out", () => {
    const w = makeWorld();
    const kept = [
      "06 Work Projects/p/SPC - Thing.md", "06 Work Projects/p/pickups/2026-12-30/PIC - Thing.md",
      "06 Work Projects/p/plans/2026-12-30/PL - Thing.md", "06 Work Projects/p/reports/x/RESULT - Kept.md",
      "06 Work Projects/p/research/topic.md", "98 Session Memory/2026-12-30.md",
    ];
    const skipped = [
      "00 Command Centre/active-threads.pre-closeout-20261001.md", "00 Command Centre/daily/DN.snapshot-20261014T014832Z.md",
      "06 Work Projects/p/RESULT - lane 3.md", "06 Work Projects/p/pickups/checkpoint-history/old.md",
      "06 Work Projects/p/reviews/r1.md", "06 Work Projects/p/plans/gate-3/out.md", "07 Knowledge/_snapshots/x.md",
      "09 AI Tools/Setup/memory-index.md.bak-2026-09-10.md",
    ];
    for (const rel of [...kept, ...skipped]) w.note(rel, "words");
    w.mustIndex();
    expect(w.paths()).toEqual([...kept].sort());
  });
});

describe("ATHENA: ranking, lanes and status", () => {
  function seeded() {
    const w = makeWorld();
    w.note("07 Knowledge/well.md", "The aquifer test at the north well gave eighteen litres.");
    w.note("07 Knowledge/pump.md", "Pump maintenance calendar.", "status: active");
    w.note("07 Knowledge/old-well.md", "aquifer aquifer north well test", "status: superseded\nsuperseded_by: well.md");
    w.note("06 Work Projects/p/PJL - Water.md", "aquifer north well test log entry");
    w.mustIndex();
    return w;
  }

  it("finds a note when only some words match, labels lanes, says 'no status' and counts hidden notes", () => {
    const svc = seeded().service();
    const res = svc.recall({ q: "aquifer north well hydrologist estimate" }) as unknown as Recall;
    expect(res.hits.map(noteOf)).toEqual(["07 Knowledge/well.md"]);
    expect(res.hits[0]).toMatchObject({ lane: "notes", status: "no status", match: "any_word" });
    expect(res.hidden).toMatchObject({ count: 2, by_lane: { history: 1, logs: 1 } });

    const logs = svc.recall({ q: "aquifer north well", lanes: ["logs"] }) as unknown as Recall;
    expect(logs.hits.map((h) => h.lane)).toEqual(["logs"]);
    const withHistory = svc.recall({ q: "aquifer north well", includeHistory: true }) as unknown as Recall;
    expect(withHistory.hits.map((h) => h.status).sort()).toEqual(["no status", "superseded"]);
  });

  it("fills the list from the searched lane when another lane takes the whole ranked window", () => {
    const w = makeWorld();
    for (let i = 0; i < 320; i++) w.note(`98 Session Memory/s${i}.md`, "zebra zebra zebra");
    w.note("07 Knowledge/zebra-note.md", `zebra ${"filler words here ".repeat(60)}`);
    w.mustIndex();
    const res = w.service().recall({ q: "zebra" }) as unknown as Recall;
    expect(res.hits.map(noteOf)).toEqual(["07 Knowledge/zebra-note.md"]);
  });

  it("warns when the index has not been refreshed for over an hour", () => {
    const w = seeded();
    const later = Date.now() + 2 * 3_600_000;
    const res = w.service({ autoIndex: true, clock: () => later }).recall({ q: "pump" }) as unknown as Recall;
    expect(res.index_warning).toContain("last refreshed");
  });
});

describe("athena-q reads the index file when Desk Server cannot be reached", () => {
  function cli(w: ReturnType<typeof makeWorld>) {
    const bin = path.join(w.tmp, "athena-q");
    execFileSync("clang", ["-O2", "-Wall", "-Wextra", "-Werror", "-o", bin, ...ATHENA_Q, "-lsqlite3"]);
    return (...args: string[]) => {
      // Port 1 has no listener, so every call takes the fallback
      const res = spawnSync(bin, ["--port", "1", ...args], { encoding: "utf8", env: { ...process.env, ATHENA_DB: w.dbPath } });
      return { code: res.status, body: JSON.parse(res.stdout) as Recall & { lines?: string[]; error?: string } };
    };
  }

  it("ranks, labels and hides like the server, opens lines, and refuses personal rows and old privacy rules", () => {
    const w = makeWorld();
    w.note("07 Knowledge/well.md", 'The "aquifer" test at the\nnorth well: inversión aprobada.');
    w.note("07 Knowledge/2026-12-08 personal well.md", "north");
    w.note("06 Work Projects/p/PJL - Water.md", "aquifer north well test log entry");
    w.mustIndex();
    const q = cli(w);

    const server = w.service().recall({ q: "the aquifer north inversion" }) as unknown as Recall;
    const res = q("the aquifer north inversion");
    expect(res.code).toBe(0);
    expect(res.body.source).toBe("index-file");
    expect(res.body.hits.map((h) => h.handle)).toEqual(server.hits.map((h) => h.handle));
    expect(res.body.hits[0]).toMatchObject({ lane: "notes", status: "no status" });
    expect(res.body.hidden).toMatchObject({ count: 1, by_lane: { logs: 1 } });
    expect(q("--lane", "transcripts", "aquifer").body.hits.map(noteOf)).toEqual(["06 Work Projects/p/PJL - Water.md"]);
    expect(q("--lane", "nonsense", "aquifer").body.ok).toBe(false);
    expect(q("--open", "07 Knowledge/well.md:L2-L2").body.lines).toEqual(["2: north well: inversión aprobada."]);
    expect(q("--status").body.ok).toBe(true);

    const db = new DatabaseSync(w.dbPath);
    db.exec("UPDATE documents SET rel_path = 'x/08 Personal/well.md' WHERE rel_path = '07 Knowledge/well.md'");
    db.close();
    expect(q("--lane", "all", "aquifer").body.hits.map(noteOf)).toEqual(["06 Work Projects/p/PJL - Water.md"]);
    expect(q("--open", "x/08 Personal/well.md:L1-L2").body.ok).toBe(false);

    const old = new DatabaseSync(w.dbPath);
    old.exec("UPDATE meta SET value = 'athena-privacy-v1.7' WHERE key = 'privacy_version'");
    old.close();
    const refused = q("aquifer");
    expect(refused.code).toBe(3);
    expect(refused.body.error).toContain("rebuild");
  });

  it("works from a folder it may not write to, as in an agent sandbox", () => {
    const w = makeWorld();
    w.note("07 Knowledge/well.md", "aquifer");
    w.mustIndex();
    const q = cli(w);
    const dir = path.dirname(w.dbPath);
    fs.chmodSync(dir, 0o500);
    cleanup.push(() => fs.chmodSync(dir, 0o700));
    expect(q("aquifer").body.hits).toHaveLength(1);
  });

  it("refuses every path the server refuses", () => {
    const w = makeWorld();
    w.note("07 Knowledge/well.md", "aquifer");
    w.mustIndex();
    const q = cli(w);
    const all = [...PERSONAL, ...DENIED, ...NOT_PERSONAL, ...ALLOWED];
    const want = all.map((p) => PERSONAL.includes(p) || DENIED.includes(p));
    expect(all.map(isAthenaPathDenied)).toEqual(want);
    expect(all.map((p) => q("--open", `${p}:L1-L2`).body.error === "Invalid or denied handle")).toEqual(want);

    const db = new DatabaseSync(w.dbPath);
    db.exec("UPDATE documents SET rel_path = '02 Acme/Tax/well.md'");
    db.close();
    expect(q("aquifer").body).toMatchObject({ ok: true, hits: [] });
  });

  it("lists each note once and counts each hidden note once, however many rank ahead", () => {
    const w = makeWorld();
    const long = (word: string) => Array.from({ length: 6 }, (_, i) => `# Part ${i}\n\n${word} ${"filler words here ".repeat(70)}`).join("\n\n");
    for (let i = 0; i < 90; i++) w.note(`98 Session Memory/s${i}.md`, i < 80 ? "zebra zebra zebra" : long("zebra"));
    w.note("07 Knowledge/one.md", long("zebra"));
    w.note("07 Knowledge/two.md", long("zebra"));
    w.mustIndex();
    const res = cli(w)("zebra").body;
    const server = w.service().recall({ q: "zebra" }) as unknown as Recall;
    expect(res.hits.map(noteOf).sort()).toEqual(["07 Knowledge/one.md", "07 Knowledge/two.md"]);
    expect(res.hits.map((h) => h.handle)).toEqual(server.hits.map((h) => h.handle));
    expect(res.hidden).toMatchObject({ count: server.hidden!.count, by_lane: server.hidden!.by_lane });
    expect(res.hidden!.count).toBeLessThanOrEqual(90);

    const full = cli(w)("--full", "zebra").body;
    const serverFull = w.service().recall({ q: "zebra", detail: "full" }) as unknown as Recall;
    expect(full.hits.map((h) => h.handle)).toEqual(serverFull.hits.map((h) => h.handle));
    expect(full.hits).toHaveLength(4);
    expect(full.hidden).toMatchObject({ count: serverFull.hidden!.count });
    expect(cli(w)("--lane", " , ", "zebra").body.hits).toHaveLength(2);
  });

  it("prints one valid answer for a passage with no lines, a huge line number and a backwards range", () => {
    const w = makeWorld();
    w.note("07 Knowledge/well.md", "aquifer\nsecond");
    w.mustIndex();
    const q = cli(w);
    expect(q("--open", "07 Knowledge/well.md:L2").body.lines).toEqual(["2: second"]);
    expect(q("--open", "07 Knowledge/well.md:L1-1").body.lines).toEqual(["1: aquifer"]);
    expect(q("--open", "07 Knowledge/well.md:L99999999999999999999-L99999999999999999999").body.ok).toBe(false);
    expect(q("--open", "07 Knowledge/well.md:L5-L2").body.error).toContain("denied handle");
    expect(q("--open", `${"x".repeat(3000)}.md`).body.error).toContain("denied handle");
    const db = new DatabaseSync(w.dbPath);
    db.exec("UPDATE chunks SET body = ''");
    db.close();
    expect(q("--open", "07 Knowledge/well.md").body).toMatchObject({ ok: false, error: "Document or lines not found in the index" });
  });

  it("splits words and drops accented stop-words like the server", () => {
    const w = makeWorld();
    w.note("07 Knowledge/well.md", "bravo then alpha; inversión");
    w.mustIndex();
    const q = cli(w);
    expect(q("¿qué está más también?").body.error).toContain("no searchable words");
    for (const query of ["alpha—bravo", "¿alpha…", "“INVERSIO\u0301N”", "inversion\u00a0zulu"]) expect(q(query).body.hits, query).toHaveLength(1);
  });

  it("drops the same stop-words as the server", () => {
    const src = fs.readFileSync(ATHENA_Q[2]!, "utf8");
    const block = /STOP_WORDS =([\s\S]*?);/.exec(src)![1]!;
    const words = [...block.matchAll(/"([^"]*)"/g)].map((m) => m[1]!).join("").trim().split(/\s+/);
    expect(extractQueryKeywords(words.join(" "))).toEqual([]);
    const planner = fs.readFileSync(path.join(REPO_ROOT, "packages/server/src/athena/queryPlanner.ts"), "utf8");
    const set = /EN_ES_STOP_WORDS = new Set\(\[([\s\S]*?)\]\)/.exec(planner)![1]!;
    expect(new Set(words)).toEqual(new Set([...set.matchAll(/"([a-z]+)"/g)].map((m) => m[1]!)));
  });
});
