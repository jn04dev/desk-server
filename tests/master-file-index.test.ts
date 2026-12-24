import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { MasterFileIndexResponse, type MasterFileEntry } from "@desk-v2/schema";
import {
  buildDemoFixture,
  createDeskServer,
  createMasterFileIndexService,
  createSqliteEventStore,
  defaultMasterFileRoots,
  inferMasterFileProject,
  MASTER_FILE_DEFAULT_LIMITS,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskConfig,
  type DeskServerHandle,
  type MasterFileIndexApi,
} from "@desk-v2/server";

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 24, 12);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

type ServiceOptions = Partial<Parameters<typeof createMasterFileIndexService>[0]>;

/** Synthetic vault, scratch and (absent) Dev drive in a temp folder. */
function makeWorld() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desk-mfi-")));
  cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vaultDir = path.join(tmp, "vault");
  const work = path.join(vaultDir, "06 Work Projects");
  const mgh = path.join(vaultDir, "02 MGH");
  const scratch = path.join(tmp, "scratch");
  const dev = path.join(tmp, "Dev");
  const stateDir = path.join(tmp, "state");
  for (const dir of [work, mgh, scratch]) fs.mkdirSync(dir, { recursive: true });
  let nowMs = NOW;

  const write = (file: string, ageDays = 1, content = "content"): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    const seconds = (NOW - ageDays * DAY_MS) / 1000;
    fs.utimesSync(file, seconds, seconds);
    return file;
  };
  const service = (options: ServiceOptions = {}): MasterFileIndexApi =>
    createMasterFileIndexService({
      roots: defaultMasterFileRoots({ vaultDir, scratchDir: scratch, devDir: dev }),
      stateDir,
      previewRoots: [scratch, vaultDir],
      clock: () => nowMs,
      ...options,
    });
  return { tmp, work, mgh, scratch, dev, stateDir, write, service, advance: (ms: number) => (nowMs += ms) };
}

const names = (items: ReadonlyArray<MasterFileEntry>) => items.map((item) => item.name);

describe("Master File Index scan", () => {
  it("lists files of every root, newest first, with project, kind, bucket and source", async () => {
    const w = makeWorld();
    w.write(path.join(w.work, "desk-os", "specs", "spec.md"), 1);
    w.write(path.join(w.mgh, "05 Pitch & Capital", "deck.pptx"), 20);
    w.write(path.join(w.scratch, "vg-review-2026-12-20", "index.html"), 3);
    w.write(path.join(w.scratch, "loose.pdf"), 100);
    w.write(path.join(w.work, "desk-os", "old.md"), 200);
    w.write(path.join(w.work, "desk-os", "server.ts"), 1);

    const res = await w.service().query();
    expect(res.items.map((i) => [i.name, i.project, i.kind, i.bucket, i.sourceRoot, i.previewable])).toEqual([
      ["spec.md", "desk-os", "markdown", "last_7d", "vault", true],
      ["index.html", "vg-review", "html", "last_7d", "scratch", true],
      ["deck.pptx", "MGH/Pitch & Capital", "deck", "last_30d", "vault", false],
      ["loose.pdf", "Scratch", "pdf", "last_6m", "scratch", true],
    ]);
    expect(res.totalCount).toBe(4);
    expect(res.projects[0]).toEqual({
      name: "desk-os",
      count: 1,
      latestMtimeMs: NOW - DAY_MS,
      pinned: false,
    });
    expect(res.rootsScanned).toEqual([w.work, w.mgh, w.scratch]);
    expect(Schema.is(MasterFileIndexResponse)(res)).toBe(true);
  });

  it("infers clean project names", () => {
    expect(inferMasterFileProject("projects", ["flora-odoo20", "a", "x.md"])).toBe("flora-odoo20");
    expect(inferMasterFileProject("mgh", ["AGENTS.md"])).toBe("MGH");
    expect(inferMasterFileProject("scratch", ["overnight-20261124T01", "x.md"])).toBe("overnight");
    expect(inferMasterFileProject("scratch", ["desk-voice-wt", "x.md"])).toBe("desk-voice");
    expect(inferMasterFileProject("scratch", ["2026-12-20", "x.md"])).toBe("2026-12-20");
    expect(inferMasterFileProject("dev", ["archive", "closings-2026-11-02", "x.md"])).toBe("closings");
  });

  it("reports the Dev drive as unmounted without failing, and scans it when mounted", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "a.md"));
    const service = w.service();
    expect((await service.query()).devDriveMounted).toBe(false);

    w.write(path.join(w.dev, "archive", "closings-2026-11-02", "report.html"));
    w.write(path.join(w.dev, "cache", "tool", "noise.html"));
    const mounted = await service.query({ refresh: true });
    expect(mounted.devDriveMounted).toBe(true);
    expect(mounted.items.filter((i) => i.sourceRoot === "dev").map((i) => i.project)).toEqual(["closings"]);
  });

  it("skips build folders, git checkouts, dot folders, files too deep and cloud-only placeholders", async () => {
    const w = makeWorld();
    const skipped = ["node_modules", ".next", ".build", "DerivedData", "dist", "venv", "__pycache__", ".venv", ".cache"];
    for (const dir of skipped) w.write(path.join(w.scratch, "proj", dir, "skip.md"));
    w.write(path.join(w.scratch, "checkout", ".git", "description.md"));
    w.write(path.join(w.scratch, "checkout", "README.md"));
    w.write(path.join(w.scratch, "worktree", ".git"), 1, "gitdir: elsewhere");
    w.write(path.join(w.scratch, "worktree", "docs", "README.md"));
    w.write(path.join(w.scratch, "a", "b", "c", "d", "depth5.md"));
    w.write(path.join(w.scratch, "a", "b", "c", "d", "e", "depth6.md"));
    const placeholder = w.write(path.join(w.work, "p", "cloud.pdf"), 1, "");
    fs.truncateSync(placeholder, 5_000_000);
    fs.utimesSync(placeholder, NOW / 1000, NOW / 1000);
    expect(fs.lstatSync(placeholder).blocks).toBe(0); // same shape as a OneDrive placeholder

    expect(names((await w.service().query()).items)).toEqual(["depth5.md"]);
  });

  it("never lists sealed paths, secrets, symlinks or paths the user marked private", async () => {
    const w = makeWorld();
    const sealed = [
      ["Health", "lab.md"],
      ["p", "Tax", "return.pdf"],
      ["p", "Compensation", "plan.md"],
      ["p", "payroll", "run.csv"],
      ["p", "Jake Compensation 2026.xlsx"],
      ["p", "salary-review.md"],
      ["p", "Personal Health", "note.md"],
      ["p", "secrets", "list.md"],
      ["p", ".ssh", "notes.md"],
      [".example-token-store", "readme.md"],
      ["p", ".env.md"],
      ["p", "keynote.key"],
      ["client-x", "brief.md"],
      ["03 client-x", "brief.md"],
      ["p", "05 Health", "lab.md"],
      ["p", "2026-12-20 Tax", "return.md"],
      ["p", "Tax 2026", "return.md"],
      ["p", "health.md"],
      ["p", "payroll-2026.xlsx"],
      ["p", "flora payroll run.csv"],
    ];
    for (const parts of sealed) w.write(path.join(w.work, ...parts));
    w.write(path.join(w.mgh, "05 Health", "x.md"));
    w.write(path.join(w.mgh, "07 Tax", "x.pdf"));
    w.write(path.join(w.scratch, "health-2026-12-01", "x.md"));
    const outside = w.write(path.join(w.tmp, "outside", "secret.md"));
    fs.symlinkSync(outside, path.join(w.work, "p", "link.md"));
    fs.symlinkSync(path.dirname(outside), path.join(w.work, "p", "linkdir"));
    w.write(path.join(w.work, "p", "health-grounds-walk.md")); // a Vitality Grove place, not a health record

    w.write(path.join(w.work, "p", "flora_payroll_mx design.md"), 2); // software notes, no figures

    const res = await w.service({ privatePathPatterns: ["(^|/)client-x(/|$)"] }).query();
    expect(names(res.items)).toEqual(["health-grounds-walk.md", "flora_payroll_mx design.md"]);
    expect(res.projects.map((p) => p.name)).toEqual(["p"]);

    const invalidPattern = await w.service({ privatePathPatterns: ["("] }).query();
    expect(invalidPattern.items).toEqual([]);
  });

  it("defaults to a 50,000-entry 6-month scan cap with 10s root budget (B1)", () => {
    expect(MASTER_FILE_DEFAULT_LIMITS.maxEntries).toBe(50_000);
    expect(MASTER_FILE_DEFAULT_LIMITS.rootBudgetMs).toBe(10_000);
    expect(MASTER_FILE_DEFAULT_LIMITS.lookbackDays).toBe(180);
  });

  it("keeps every recent file and a share of each project's history when the cap is reached", async () => {
    const w = makeWorld();
    for (let i = 0; i < 10; i++) w.write(path.join(w.work, "big", `big-${i}.md`), 10 + i);
    w.write(path.join(w.work, "big", "deck.pptx"), 160);
    w.write(path.join(w.work, "small", "small.md"), 150);
    w.write(path.join(w.work, "big", "today.md"), 0);

    const res = await w.service({ limits: { maxEntries: 5 } }).query();
    expect(names(res.items)).toEqual(["today.md", "big-0.md", "big-1.md", "small.md", "deck.pptx"]);
    expect(res.omittedCount).toBe(8);
  });

  it("names a root whose scan ran out of time", async () => {
    const w = makeWorld();
    for (let i = 0; i < 300; i++) w.write(path.join(w.scratch, `p${i}`, "a.md"));
    const res = await w.service({ limits: { rootBudgetMs: 0 } }).query();
    expect(res.partialRoots).toContain(w.scratch);
  });

  it("serves the cached scan until it expires or refresh is asked for", async () => {
    const w = makeWorld();
    w.write(path.join(w.scratch, "a.md"));
    const service = w.service();
    expect((await service.query()).totalCount).toBe(1);
    w.write(path.join(w.scratch, "b.md"));
    expect((await service.query()).totalCount).toBe(1);
    expect((await service.query({ refresh: true })).totalCount).toBe(2);
    w.write(path.join(w.scratch, "c.md"));
    w.advance(60_000);
    expect((await service.query()).totalCount).toBe(3);
  });
});

describe("Master File Index search and filters", () => {
  it("filters by words, project, kind, bucket and limit", async () => {
    const w = makeWorld();
    w.write(path.join(w.work, "flora-odoo20", "Diseño final.html"), 1);
    w.write(path.join(w.work, "flora-odoo20", "notes.md"), 2);
    w.write(path.join(w.work, "desk-os", "reports", "design.html"), 20);
    const service = w.service();
    const found = async (q: Parameters<typeof service.query>[0]) => names((await service.query(q)).items);

    expect(await found({ q: "DISENO" })).toHaveLength(1);
    expect(await found({ q: "odoo20 html" })).toHaveLength(1);
    expect(await found({ q: "reports" })).toEqual(["design.html"]);
    expect(await found({ q: "vault" })).toEqual([]); // folders above the root are not searched
    expect(await found({ project: "Desk-OS" })).toEqual(["design.html"]);
    expect(await found({ kind: "markdown" })).toEqual(["notes.md"]);
    expect(await found({ bucket: "last_30d" })).toEqual(["design.html"]);
    const limited = await service.query({ limit: 1 });
    expect([limited.items.length, limited.totalCount]).toEqual([1, 3]);
    expect((await service.query({ q: "no such file" })).projects).toHaveLength(2);
  });
});

describe("Master File Index pins", () => {
  it("pins a file of any age, keeps it across a restart and unpins it", async () => {
    const w = makeWorld();
    w.write(path.join(w.work, "desk-os", "new.md"), 0);
    const old = w.write(path.join(w.work, "desk-os", "charter.md"), 900);
    const added = await w.service().addPin({ targetType: "file", target: old });
    expect(added).toMatchObject({ ok: true, created: true, pin: { target: old, label: "charter.md" } });
    expect(fs.statSync(path.join(w.stateDir, "master-file-pins.json")).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(w.stateDir)).toEqual(["master-file-pins.json"]); // no temp file left

    const reloaded = w.service();
    const res = await reloaded.query();
    expect(res.items[0]).toMatchObject({ name: "charter.md", bucket: "pinned", pinned: true, pinKind: "file" });
    expect(res.pins).toHaveLength(1);
    expect(await reloaded.addPin({ targetType: "file", target: old })).toMatchObject({ ok: true, created: false });

    if (!added.ok) throw new Error("pin failed");
    expect(await reloaded.removePin(added.pin.id)).toMatchObject({ ok: true, pins: [] });
    expect(names((await reloaded.query()).items)).toEqual(["new.md"]);
    expect(await reloaded.removePin(added.pin.id)).toMatchObject({ ok: false, status: 404 });
    expect((await w.service().query()).pins).toEqual([]);
  });

  it("pins a project: it leads the project list and its files keep their recency bucket", async () => {
    const w = makeWorld();
    w.write(path.join(w.work, "desk-os", "a.md"), 20);
    w.write(path.join(w.work, "flora", "b.md"), 1);
    const service = w.service();
    expect(await service.addPin({ targetType: "project", target: "Desk-OS", label: "Desk" })).toMatchObject({
      ok: true,
      pin: { target: "desk-os", label: "Desk" },
    });
    const res = await w.service().query();
    expect(res.projects.map((p) => [p.name, p.pinned])).toEqual([
      ["desk-os", true],
      ["flora", false],
    ]);
    expect(res.items.find((i) => i.name === "a.md")).toMatchObject({
      bucket: "last_30d",
      pinned: true,
      pinKind: "project",
    });
    expect(names((await service.query({ bucket: "pinned" })).items)).toEqual(["a.md"]);
    expect(await service.addPin({ targetType: "project", target: "nope" })).toMatchObject({ ok: false, status: 404 });
    expect(await service.addPin({ targetType: "project", target: "Health" })).toMatchObject({ ok: false, status: 403 });
    expect(await service.addPin({ targetType: "project", target: "MGH/Tax" })).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses traversal, outside, sealed, hidden, escaping and unsupported targets", async () => {
    const w = makeWorld();
    const outside = w.write(path.join(w.tmp, "outside", "secret.md"));
    const link = path.join(w.scratch, "link.md");
    fs.symlinkSync(outside, link);
    const service = w.service();
    const status = async (target: string) => {
      const res = await service.addPin({ targetType: "file", target });
      return res.ok ? 200 : res.status;
    };
    expect(await status(`${w.scratch}/../outside/secret.md`)).toBe(403);
    w.write(path.join(w.scratch, "p", "ok.md"));
    expect(await status(`${w.scratch}/p/../p/ok.md`)).toBe(403); // refused even when it stays inside a root
    expect(await status(outside)).toBe(403);
    expect(await status(path.join(w.tmp, "outside", "missing.md"))).toBe(403); // same answer: reveals nothing
    expect(await status(w.write(path.join(`${w.scratch}-evil`, "a.md")))).toBe(403);
    expect(await status(link)).toBe(403);
    expect(await status(w.write(path.join(w.work, "Health", "lab.md")))).toBe(403);
    expect(await status(w.write(path.join(w.mgh, "05 Health", "lab.md")))).toBe(403);
    expect(await status(w.write(path.join(w.scratch, ".hidden", "a.md")))).toBe(403);
    expect(await status(w.scratch)).toBe(403);
    expect(await status(path.join(w.scratch, "missing.md"))).toBe(404);
    expect(await status(w.write(path.join(w.scratch, "code.ts")))).toBe(400);
    expect(await status("relative.md")).toBe(400);
    expect(await status(`${w.scratch}/a\u0000.md`)).toBe(400);
    expect((await service.query()).pins).toEqual([]);
  });

  it("never shows a sealed or outside pin that was written into the pins file", async () => {
    const w = makeWorld();
    const targets = [
      w.write(path.join(w.work, "Health", "lab.md")),
      w.write(path.join(w.tmp, "outside", "secret.md")),
      `${w.scratch}/../outside/secret.md`,
    ];
    const createdAt = "2026-12-24T00:00:00.000Z";
    const pins = targets.map((target, i) => ({ id: `pin-${i}`, targetType: "file", target, label: "x", createdAt }));
    fs.mkdirSync(w.stateDir);
    fs.writeFileSync(path.join(w.stateDir, "master-file-pins.json"), JSON.stringify({ version: 1, pins }));
    const res = await w.service().query();
    expect([res.items, res.pins]).toEqual([[], []]);
  });

  it("keeps an unreadable pins file aside instead of overwriting it", async () => {
    const w = makeWorld();
    fs.mkdirSync(w.stateDir);
    fs.writeFileSync(path.join(w.stateDir, "master-file-pins.json"), "{ broken");
    const service = w.service();
    await service.addPin({ targetType: "file", target: w.write(path.join(w.scratch, "a.md")) });
    const kept = fs.readdirSync(w.stateDir).find((name) => name.includes(".unreadable-"));
    expect(fs.readFileSync(path.join(w.stateDir, kept!), "utf8")).toBe("{ broken");
  });
});

function makeConfig(tmp: string): DeskConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    stateDir: tmp,
    deskV1StateDir: tmp,
    seatsDir: tmp,
    scratchDir: tmp,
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
    security: { requireHardwareKeys: false, localLockMode: "background" },
  };
}

async function startServer(tmp: string, portKind: "local" | "remote", masterFileIndex: MasterFileIndexApi) {
  const fixture = buildDemoFixture();
  const cfg = makeConfig(tmp);
  const store = createSqliteEventStore(path.join(tmp, `desk-${portKind}.db`));
  const herdr = makeHerdrAdapter({
    deskV1StateDir: tmp,
    seatsDir: tmp,
    scratchDir: tmp,
    userName: "Alice",
    store,
    fixture,
  });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: tmp, store, herdr, getSpaces: () => fixture.spaces });
  let handle: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    stateDir: tmp,
    getSnapshot: () => handle!.getSnapshot(),
    herdr,
    askJake,
    store,
  });
  const srv = createDeskServer(
    {
      cfg,
      guard: makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet }),
      store,
      herdr,
      askJake,
      rollover: makeRolloverAdapter({ seatsDir: tmp, store, fixtureMode: true }),
      voice,
      masterFileIndex,
    },
    { portKind, pollMs: 0 }
  );
  handle = srv;
  const port = await new Promise<number>((resolve, reject) => {
    srv.server.once("error", reject);
    srv.server.listen(0, "127.0.0.1", () => {
      const addr = srv.server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
  cleanups.push(async () => {
    await srv.close();
    store.close();
  });
  return { store, baseUrl: `http://127.0.0.1:${port}` };
}

describe("Master File Index HTTP routes", () => {
  it("serves the index and pins on the local port and requires a trusted Origin for mutations", async () => {
    const w = makeWorld();
    const file = w.write(path.join(w.scratch, "review", "index.html"));
    const { baseUrl } = await startServer(w.tmp, "local", w.service());
    const pin = (headers: Record<string, string>, body: unknown = { targetType: "file", target: file }) =>
      fetch(`${baseUrl}/api/files/pins`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    const index = await fetch(`${baseUrl}/api/files/index?q=index&kind=html&bucket=&limit=10&refresh=1`);
    expect(index.status).toBe(200);
    expect(index.headers.get("cache-control")).toBe("private, no-store");
    expect(((await index.json()) as MasterFileIndexResponse).items).toHaveLength(1);
    for (const bad of ["kind=exe", "bucket=yesterday", "limit=0", "limit=x", `q=${"a".repeat(201)}`]) {
      expect((await fetch(`${baseUrl}/api/files/index?${bad}`)).status, bad).toBe(400);
    }

    const local = { Origin: baseUrl };
    expect((await pin({})).status).toBe(403);
    expect((await pin({ Origin: "https://evil.example" })).status).toBe(403);
    expect((await pin(local, { targetType: "file" })).status).toBe(400);
    expect((await pin(local, { targetType: "file", target: "/etc/hosts" })).status).toBe(403);
    expect((await pin(local, { targetType: "file", target: file, label: "x".repeat(20_000) })).status).toBe(413);
    const created = await pin(local);
    expect(created.status).toBe(201);
    expect((await pin(local)).status).toBe(200);

    const { pin: made } = (await created.json()) as { pin: { id: string } };
    const url = `${baseUrl}/api/files/pins/${made.id}`;
    expect((await fetch(url, { method: "DELETE" })).status).toBe(403);
    expect((await fetch(url, { method: "DELETE", headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect((await fetch(url, { method: "DELETE", headers: local })).status).toBe(200);
    expect((await fetch(url, { method: "DELETE", headers: local })).status).toBe(404);
  });

  it("refuses unpaired and locked remote callers, and serves a paired device that is unlocked", async () => {
    const w = makeWorld();
    const file = w.write(path.join(w.scratch, "review", "index.html"));
    const service = w.service();
    const { baseUrl, store } = await startServer(w.tmp, "remote", service);
    const key = "native-bearer-key-1234567890abcdef";
    const secret = "faceid-secret-1234567890abcdef";
    store.upsertDevice("dev-1", "Phone", key, Date.now() + DAY_MS, secret);
    const tail = { "Tailscale-User-Login": "alice@example.com", "Content-Type": "application/json" };
    const paired = { ...tail, Authorization: `Bearer ${key}` };
    const requests = async (headers: Record<string, string>) => [
      await fetch(`${baseUrl}/api/files/index`, { headers }),
      await fetch(`${baseUrl}/api/files/pins`, {
        method: "POST",
        headers,
        body: JSON.stringify({ targetType: "file", target: file }),
      }),
      await fetch(`${baseUrl}/api/files/pins/pin-0`, { method: "DELETE", headers }),
    ];

    for (const res of await requests(tail)) expect(res.status).toBe(403);
    for (const res of await requests(paired)) {
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(JSON.parse(body)).toMatchObject({ ok: false, locked: true });
      expect(body).not.toContain("review");
    }
    expect((await service.query()).pins).toEqual([]);

    const unlock = await fetch(`${baseUrl}/api/local-unlock`, {
      method: "POST",
      headers: paired,
      body: JSON.stringify({ localUnlockSecret: secret }),
    });
    const { localUnlockToken } = (await unlock.json()) as { localUnlockToken: string };
    const unlocked = { ...paired, "X-Desk-Local-Unlock": localUnlockToken };
    expect((await requests(unlocked)).map((res) => res.status)).toEqual([200, 201, 404]);

    // A browser session (cookie) must also send the trusted Origin with a mutation.
    const cookie = { ...tail, Cookie: `desk_v2=${key}`, "X-Desk-Local-Unlock": localUnlockToken };
    const mutationStatuses = async (headers: Record<string, string>) =>
      (await requests(headers)).slice(1).map((res) => res.status);
    expect(await mutationStatuses(cookie)).toEqual([403, 403]);
    expect(await mutationStatuses({ ...cookie, Origin: "https://evil.example" })).toEqual([403, 403]);
  });
});
