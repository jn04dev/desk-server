import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgendaItem,
  AgendaReconcileRequest,
  AgendaSummary,
  AgendaUpsertRequest,
  DeskSnapshot,
  type Space,
} from "@desk-v2/schema";
import {
  AGENDA_SNAPSHOT_MAX_BYTES,
  applySnapshotDelta,
  buildDemoFixture,
  computeSnapshotDelta,
  computeSnapshotSemanticHash,
  createAgendaService,
  createAgendaStore,
  createReviewQueueService,
  createSqliteEventStore,
  redactAgendaForRemote,
  redactSnapshotForRemote,
  type AgendaServiceApi,
} from "@desk-v2/server";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "desk-agenda-v2-"));
  tmpDirs.push(d);
  return d;
}

const fixture = buildDemoFixture();
/** Fixture Spaces with AURORA BOOKING (w2B) sealed/private. */
const spaces: Space[] = fixture.spaces.map((s) => (s.workspaceId === "w2B" ? { ...s, local: true } : s));
const ctx = { spaces };

function baseSnapshot(): DeskSnapshot {
  return {
    schemaVersion: "desk-v2-1",
    generatedAt: 1_796_500_000_000,
    port: 8765,
    herdrOnline: true,
    herdrError: null,
    spaces,
    decisions: [],
    permissions: [],
    rolloverCandidates: [],
    voice: { engine: "unconfigured", label: "Voice standby", ready: false, isCloud: false, audioOut: "browser_tts", hint: "" },
    telemetry: fixture.telemetry,
    reviewQueue: { openCount: 0, highPriorityCount: 0, items: [] },
  };
}
const USER = { actor: "user" as const };
const AGENT = { actor: "agent" as const };

function makeService(opts: { db?: DatabaseSync | null; clock?: () => number; home?: string; patterns?: string[] } = {}) {
  return createAgendaService({
    store: createAgendaStore(opts.db ?? null),
    homeDir: opts.home ?? tmpDir(),
    clock: opts.clock,
    privatePathPatterns: opts.patterns,
  });
}

function mustOk<T extends { ok: boolean }>(res: T): Extract<T, { ok: true }> {
  if (!res.ok) throw new Error(`expected ok, got ${JSON.stringify(res)}`);
  return res as Extract<T, { ok: true }>;
}

function upsertOk(svc: AgendaServiceApi, req: Parameters<AgendaServiceApi["upsert"]>[0], caller = AGENT) {
  const res = mustOk(svc.upsert(req, ctx, caller));
  return res.item!;
}

describe("Agenda v2 schema", () => {
  it("decodes a valid item and summary and rejects bad kinds, statuses, ranks and oversize titles", () => {
    const item = {
      id: "agd-1",
      parentId: null,
      kind: "objective",
      title: "Ship JND-125",
      subtitle: null,
      detailsMarkdown: "## Plan",
      status: "in_progress",
      horizon: "today",
      priority: "high",
      rank: 1,
      owner: "agent",
      curator: "athena",
      spaceId: "w2D",
      spaceLabel: "ATHENA",
      links: [{ id: "l1", label: "JND-125", kind: "linear", target: "JND-125" }],
      sourceRef: "linear:JND-125",
      userEditedAt: null,
      dismissedAt: null,
      local: false,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
    };
    expect(Schema.decodeUnknownEither(AgendaItem)(item)._tag).toBe("Right");
    expect(
      Schema.decodeUnknownEither(AgendaSummary)({ version: 2, openObjectiveCount: 1, openSubtaskCount: 0, items: [item] })._tag
    ).toBe("Right");
    for (const bad of [
      { ...item, kind: "epic" },
      { ...item, status: "blocked" },
      { ...item, rank: 1.5 },
      { ...item, title: "x".repeat(201) },
      { ...item, title: "" },
      { ...item, links: [{ id: "l", label: "x", kind: "ftp", target: "ftp://x" }] },
    ]) {
      expect(Schema.decodeUnknownEither(AgendaItem)(bad)._tag).toBe("Left");
    }
    expect(Schema.decodeUnknownEither(AgendaUpsertRequest)({ title: "t", actor: "robot" })._tag).toBe("Left");
    expect(Schema.decodeUnknownEither(AgendaReconcileRequest)({ curator: "athena", items: [{ title: "no ref" }] })._tag).toBe(
      "Left"
    );
  });

  it("keeps DeskSnapshot backward compatible: agenda is optional and validates when present", () => {
    const base = baseSnapshot() as unknown as Record<string, unknown>;
    expect(Schema.decodeUnknownEither(DeskSnapshot)(base)._tag).toBe("Right");
    const withAgenda = { ...base, agenda: { version: 2, openObjectiveCount: 0, openSubtaskCount: 0, items: [] } };
    expect(Schema.decodeUnknownEither(DeskSnapshot)(withAgenda)._tag).toBe("Right");
  });
});

describe("Agenda v2 SQLite persistence", () => {
  it("persists inside desk-v2.db (agenda_items + indexes), reloads across restarts, and creates no extra files", () => {
    const dir = tmpDir();
    const dbPath = path.join(dir, "desk-v2.db");
    const store1 = createSqliteEventStore(dbPath);
    const svc1 = makeService({ db: store1.db });
    const obj = upsertOk(svc1, { title: "Creator strategy", sourceRef: "vault:creator-strategy", curator: "athena" });
    upsertOk(svc1, { title: "Draft outline", parent: "vault:creator-strategy", sourceRef: "vault:creator-strategy#1" });
    const indexes = store1.db!
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agenda_items'")
      .all()
      .map((r) => (r as { name: string }).name);
    expect(indexes).toEqual(expect.arrayContaining(["idx_agenda_source_ref", "idx_agenda_parent", "idx_agenda_status"]));
    store1.close();

    expect(fs.readdirSync(dir).filter((f) => !f.startsWith("desk-v2.db"))).toEqual([]);

    const store2 = createSqliteEventStore(dbPath);
    const svc2 = makeService({ db: store2.db });
    const summary = svc2.getSummary(ctx);
    expect(summary.items.map((i) => i.title)).toEqual(["Creator strategy", "Draft outline"]);
    expect(summary.items[1]!.parentId).toBe(obj.id);
    expect(summary.items[1]!.kind).toBe("subtask");
    expect(summary).toMatchObject({ version: 2, openObjectiveCount: 1, openSubtaskCount: 1 });
    store2.close();
  });

  it("rolls back a failed transaction in both SQLite and the in-memory cache", () => {
    const db = new DatabaseSync(":memory:");
    const store = createAgendaStore(db);
    const row = {
      id: "agd-a",
      parentId: null,
      kind: "objective" as const,
      title: "A",
      subtitle: null,
      detailsMarkdown: null,
      status: "open" as const,
      horizon: "today" as const,
      priority: "normal" as const,
      rank: 0,
      owner: "agent" as const,
      curator: null,
      spaceId: null,
      links: [],
      sourceRef: "ref:a",
      userEditedAt: null,
      dismissedAt: null,
      localFlag: false,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
    };
    store.put(row);
    expect(() =>
      store.transaction(() => {
        store.put({ ...row, id: "agd-b", sourceRef: "ref:b" });
        store.put({ ...row, id: "agd-c", sourceRef: "ref:a" }); // unique source_ref violation
      })
    ).toThrow();
    expect(store.list().map((r) => r.id)).toEqual(["agd-a"]);
    expect(store.getBySourceRef("ref:b")).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM agenda_items").get()).toEqual({ n: 1 });
  });
});

describe("Agenda v2 store robustness (Neon R1)", () => {
  it("recovers cleanly when BEGIN IMMEDIATE fails: later transactions stay atomic and revisions keep moving", () => {
    const db = new DatabaseSync(":memory:");
    const store = createAgendaStore(db);
    const realExec = db.exec.bind(db);
    let failBegin = true;
    (db as unknown as { exec: (sql: string) => void }).exec = (sql: string) => {
      if (sql === "BEGIN IMMEDIATE" && failBegin) {
        failBegin = false;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      realExec(sql);
    };
    const svc = createAgendaService({ store, homeDir: tmpDir() });
    expect(() => svc.upsert({ title: "busy" }, ctx, AGENT)).toThrow(/SQLITE_BUSY/);
    const rev = store.revision();
    upsertOk(svc, { title: "after busy", sourceRef: "r:1" });
    expect(store.revision()).toBeGreaterThan(rev);
    expect(svc.getSummary(ctx, { compact: true }).items.map((i) => i.title)).toEqual(["after busy"]);
    // Atomicity still holds: a failing transaction rolls back its earlier writes
    expect(() =>
      store.transaction(() => {
        store.put({ ...store.getBySourceRef("r:1")!, id: "agd-x", sourceRef: "r:2" });
        store.put({ ...store.getBySourceRef("r:1")!, id: "agd-y", sourceRef: "r:1" });
      })
    ).toThrow();
    expect(store.getBySourceRef("r:2")).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM agenda_items").get()).toEqual({ n: 1 });
  });

  it("never evicts a recent tombstoned or done sourceRef (row or child) to make room", () => {
    let now = Date.parse("2026-12-18T00:00:00.000Z");
    const svc = makeService({ clock: () => now });
    const parent = upsertOk(svc, { title: "Done parent" });
    upsertOk(svc, { title: "Tombstoned child", sourceRef: "vault:keep-dead", parent: parent.id });
    mustOk(svc.remove("vault:keep-dead", {}, ctx, USER));
    mustOk(svc.patch(parent.id, { status: "done" }, ctx, USER));
    for (let i = 0; i < 998; i++) upsertOk(svc, { title: `Open ${i}` });
    expect(svc.upsert({ title: "One too many" }, ctx, AGENT)).toMatchObject({ ok: false, status: 409 });
    now += 91 * 24 * 60 * 60 * 1000;
    upsertOk(svc, { title: "Fits after 90 days" });
    expect(svc.getItem("vault:keep-dead", ctx)).toBeNull();
  });

  it("never evicts the objective a new sub-task is being added under (Neon R2)", () => {
    const now = Date.parse("2026-12-18T00:00:00.000Z");
    const svc = makeService({ clock: () => now });
    const target = upsertOk(svc, { title: "Old done target" });
    mustOk(svc.patch(target.id, { status: "done" }, ctx, USER));
    for (let i = 0; i < 999; i++) upsertOk(svc, { title: `Open ${i}` });
    // The only evictable objective is the parent itself, so the agenda is reported full instead of orphaning.
    expect(svc.upsert({ title: "Child", parent: target.id }, ctx, AGENT)).toMatchObject({ ok: false, status: 409 });
    expect(svc.getItem(target.id, ctx)).not.toBeNull();
  });
});

describe("Agenda v2 hierarchy, validation and sanitization", () => {
  it("enforces max depth 1, rejects cycles, self-parenting and orphan parents", () => {
    const svc = makeService();
    const a = upsertOk(svc, { title: "Objective A" });
    const b = upsertOk(svc, { title: "Objective B" });
    const sub = upsertOk(svc, { title: "Sub of A", parent: a.id });
    expect(sub.kind).toBe("subtask");

    expect(svc.upsert({ title: "Grandchild", parent: sub.id }, ctx, AGENT)).toMatchObject({ ok: false, status: 409 });
    expect(svc.upsert({ title: "Orphan", parent: "agd-missing" }, ctx, AGENT)).toMatchObject({ ok: false, status: 404 });
    expect(svc.patch(a.id, { parent: a.id }, ctx, USER)).toMatchObject({ ok: false, status: 409 });
    // A has a child, so it cannot move under B (would be depth 2)
    expect(svc.patch(a.id, { parent: b.id }, ctx, USER)).toMatchObject({ ok: false, status: 409 });
    // B -> under A then A -> under B would be a cycle; the first move is fine, the second is refused
    mustOk(svc.patch(b.id, { parent: a.id }, ctx, USER));
    expect(svc.patch(a.id, { parent: b.id }, ctx, USER)).toMatchObject({ ok: false, status: 409 });
    // Promote back to objective
    const promoted = mustOk(svc.patch(b.id, { parent: null }, ctx, USER)).item!;
    expect(promoted).toMatchObject({ kind: "objective", parentId: null });
  });

  it("refuses control chars, oversize text and details, sealed file links, and non-http URLs; sanitizes display text", () => {
    const home = tmpDir();
    const svc = makeService({ home });
    expect(svc.upsert({ title: "bad\u0007bell" }, ctx, AGENT)).toMatchObject({ ok: false, status: 400 });
    expect(svc.upsert({ title: "x".repeat(201) }, ctx, AGENT)).toMatchObject({ ok: false, status: 400 });
    expect(svc.upsert({ title: "   " }, ctx, AGENT)).toMatchObject({ ok: false, status: 400 });
    expect(svc.upsert({ title: "ok", subtitle: "s".repeat(301) }, ctx, AGENT)).toMatchObject({ ok: false, status: 400 });
    expect(svc.upsert({ title: "ok", detailsMarkdown: "d".repeat(16 * 1024 + 1) }, ctx, AGENT)).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(svc.upsert({ title: "ok", detailsMarkdown: "nul\u0000byte" }, ctx, AGENT)).toMatchObject({ ok: false, status: 400 });

    for (const target of [path.join(home, ".ssh", "id_rsa"), path.join(home, "Health", "labs.pdf"), path.join(home, ".env")]) {
      expect(svc.upsert({ title: "sealed", links: [{ kind: "file", target }] }, ctx, AGENT)).toMatchObject({
        ok: false,
        status: 403,
      });
    }
    expect(svc.upsert({ title: "trav", links: [{ kind: "file", target: "/Users/x/../etc/passwd" }] }, ctx, AGENT)).toMatchObject({
      ok: false,
      status: 403,
    });
    for (const target of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "ftp://x.example"]) {
      expect(svc.upsert({ title: "url", links: [{ kind: "url", target }] }, ctx, AGENT)).toMatchObject({ ok: false, status: 400 });
      expect(svc.upsert({ title: "lin", links: [{ kind: "linear", target }] }, ctx, AGENT)).toMatchObject({ ok: false, status: 400 });
    }
    expect(
      svc.upsert({ title: "many", links: Array.from({ length: 13 }, (_, i) => ({ kind: "url" as const, target: `https://e.x/${i}` })) }, ctx, AGENT)
    ).toMatchObject({ ok: false, status: 400 });

    const good = upsertOk(svc, {
      title: "  Review\u202E   deck  ",
      detailsMarkdown: "Line 1\r\nkey sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n- [link](https://example.com)",
      links: [
        { kind: "file", target: "~/scratch/review/index.html" },
        { kind: "url", label: "Doc", target: "https://example.com/doc" },
        { kind: "linear", target: "JND-125" },
        { kind: "linear", target: "https://linear.app/x/issue/JND-125" },
        { kind: "space", target: "ATHENA" },
      ],
    });
    expect(good.title).toBe("Review deck");
    expect(good.detailsMarkdown).not.toContain("sk-ant-api03");
    expect(good.detailsMarkdown).not.toContain("\r");
    expect(good.links.map((l) => l.kind)).toEqual(["file", "url", "linear", "linear", "space"]);
    expect(good.links[0]!.target).toBe(path.join(home, "scratch", "review", "index.html"));
    expect(good.links[4]).toMatchObject({ target: "w2D", label: "ATHENA" });
    expect(new Set(good.links.map((l) => l.id)).size).toBe(5);
    expect(good.local).toBe(false);
  });

  it("marks items local when tied to or linking a private Space, matching privacy.privatePathPatterns, or flagged local", () => {
    const home = tmpDir();
    const svc = makeService({ home, patterns: ["(?:^|/)clients-private(?:/|$)"] });
    expect(upsertOk(svc, { title: "Private space", space: "AURORA BOOKING" })).toMatchObject({ spaceId: "w2B", local: true });
    expect(upsertOk(svc, { title: "Link private", links: [{ kind: "space", target: "w2B" }] }).local).toBe(true);
    expect(
      upsertOk(svc, { title: "Pattern", links: [{ kind: "file", target: path.join(home, "clients-private", "a.md") }] }).local
    ).toBe(true);
    expect(upsertOk(svc, { title: "Flag", local: true }).local).toBe(true);
    // Neon R1 HIGH: a private-path file link keeps the item local even if a caller sends local:false
    const patterned = svc.getSummary(ctx).items.find((i) => i.title === "Pattern")!;
    expect(mustOk(svc.patch(patterned.id, { local: false }, ctx, USER)).item!.local).toBe(true);
    expect(upsertOk(svc, { title: "Normal", space: "w3A" })).toMatchObject({ local: false, spaceLabel: "DESK V2" });
    expect(svc.upsert({ title: "Unknown space", space: "not a real space!" }, ctx, AGENT)).toMatchObject({
      ok: false,
      status: 400,
    });

    // A sealed Space that briefly disappears from Herdr stays private (fail closed) until seen non-private again.
    const privItem = svc.getSummary(ctx).items.find((i) => i.title === "Private space")!;
    const withoutAurora = { spaces: spaces.filter((s) => s.workspaceId !== "w2B") };
    expect(svc.getItem(privItem.id, withoutAurora)!.local).toBe(true);
    const auroraOpen = { spaces: fixture.spaces };
    expect(svc.getItem(privItem.id, auroraOpen)!.local).toBe(false);

    // Neon R3: fail closed for any Space that is not live (closed, Herdr offline, right after a restart)
    const normal = svc.getSummary(ctx).items.find((i) => i.title === "Normal")!;
    expect(svc.getItem(normal.id, { spaces: [] })!.local).toBe(true);
    expect(svc.getItem(normal.id, ctx)!.local).toBe(false);
  });

  it("never lets an agent un-hide a user-edited private item by rewriting its space or links (Neon R3)", () => {
    const svc = makeService();
    const item = upsertOk(svc, { title: "Sealed by user", sourceRef: "vault:sealed", space: "w2B" }, USER);
    expect(item.local).toBe(true);
    const res = mustOk(
      svc.upsert(
        { sourceRef: "vault:sealed", title: "Sealed by user", space: "w3A", links: [{ kind: "url", target: "https://e.x/a" }] },
        ctx,
        AGENT
      )
    );
    expect(res.skippedByUserOverride).toBe(true);
    expect([...res.protectedFields!].sort()).toEqual(["links", "space"]);
    expect(svc.getItem("vault:sealed", ctx)).toMatchObject({ spaceId: "w2B", local: true, links: [] });
    // Changes that keep it private still apply
    const ok2 = mustOk(
      svc.upsert({ sourceRef: "vault:sealed", title: "Sealed by user", links: [{ kind: "url", target: "https://e.x/b" }] }, ctx, AGENT)
    );
    expect(ok2.changed).toBe(true);
    expect(svc.getItem("vault:sealed", ctx)!.links).toHaveLength(1);
    // With force, the agent may move it
    expect(mustOk(svc.patch("vault:sealed", { space: "w3A" }, ctx, { actor: "agent", force: true })).item!.local).toBe(false);
  });
});

describe("Agenda v2 idempotent upserts, user overrides and tombstones", () => {
  it("upserts by sourceRef without duplicates and reports unchanged writes", () => {
    const svc = makeService();
    const first = mustOk(svc.upsert({ title: "Linear JND-21", sourceRef: "linear:JND-21", curator: "athena" }, ctx, AGENT));
    expect(first.created).toBe(true);
    const again = mustOk(svc.upsert({ title: "Linear JND-21", sourceRef: "linear:JND-21", curator: "athena" }, ctx, AGENT));
    expect(again).toMatchObject({ created: false, changed: false });
    expect(again.item!.id).toBe(first.item!.id);
    const renamed = mustOk(svc.upsert({ title: "Linear JND-21 renamed", sourceRef: "linear:JND-21" }, ctx, AGENT));
    expect(renamed).toMatchObject({ created: false, changed: true });
    expect(svc.getSummary(ctx).items).toHaveLength(1);
    expect(svc.getItem("linear:JND-21", ctx)!.id).toBe(first.item!.id);
  });

  it("never lets an agent overwrite protected fields of a user-edited item without force, but allows details/links and child sub-tasks", () => {
    let now = Date.parse("2026-12-18T09:00:00.000Z");
    const svc = makeService({ clock: () => now });
    const obj = upsertOk(svc, { title: "Adyen follow-up", sourceRef: "meeting:2026-12-18-adyen", priority: "normal" });
    expect(obj.userEditedAt).toBeNull();

    now += 60_000;
    const edited = mustOk(svc.patch(obj.id, { status: "in_progress", priority: "high", rank: 3 }, ctx, USER)).item!;
    expect(edited.userEditedAt).toBe(new Date(now).toISOString());

    now += 60_000;
    const agentRes = mustOk(
      svc.upsert(
        {
          sourceRef: "meeting:2026-12-18-adyen",
          title: "Agent title",
          status: "open",
          priority: "normal",
          horizon: "later",
          rank: 9,
          detailsMarkdown: "Fresh notes",
          links: [{ kind: "url", target: "https://example.com/minutes" }],
        },
        ctx,
        AGENT
      )
    );
    expect(agentRes.skippedByUserOverride).toBe(true);
    expect([...agentRes.protectedFields!].sort()).toEqual(["horizon", "priority", "rank", "status", "title"]);
    expect(agentRes.item).toMatchObject({
      title: "Adyen follow-up",
      status: "in_progress",
      priority: "high",
      rank: 3,
      horizon: "today",
      detailsMarkdown: "Fresh notes",
      userEditedAt: edited.userEditedAt,
    });
    expect(agentRes.item!.links).toHaveLength(1);

    // Agents may still append sub-tasks under a user-edited objective
    const child = upsertOk(svc, { title: "Send recap", parent: "meeting:2026-12-18-adyen" });
    expect(child.parentId).toBe(obj.id);

    // Agent patch / done also respect the override; force overrides it
    expect(mustOk(svc.patch(obj.id, { status: "done" }, ctx, AGENT))).toMatchObject({ skippedByUserOverride: true });
    expect(svc.getItem(obj.id, ctx)!.status).toBe("in_progress");
    expect(mustOk(svc.patch(obj.id, { status: "done" }, ctx, { actor: "agent", force: true })).item!.status).toBe("done");
    // Agent cannot remove a user-edited family without force
    expect(svc.remove(obj.id, {}, ctx, AGENT)).toMatchObject({ ok: false, status: 409, skippedByUserOverride: true });
    // Agent cannot lower an explicit local flag on a user-edited item
    mustOk(svc.patch(obj.id, { local: true }, ctx, USER));
    expect(mustOk(svc.patch(obj.id, { local: false }, ctx, AGENT)).protectedFields).toEqual(["local"]);
    expect(svc.getItem(obj.id, ctx)!.local).toBe(true);
  });

  it("tombstones human dismissals (cascading to sub-tasks) and never resurrects them from agent upserts, even with force", () => {
    const svc = makeService();
    const obj = upsertOk(svc, { title: "Old objective", sourceRef: "vault:old" });
    const sub = upsertOk(svc, { title: "Old sub", sourceRef: "vault:old#1", parent: obj.id });
    const removed = mustOk(svc.remove("vault:old", {}, ctx, USER));
    expect(removed.item!.dismissedAt).not.toBeNull();
    expect(svc.getItem(sub.id, ctx)!.dismissedAt).not.toBeNull();
    expect(svc.getSummary(ctx).items).toHaveLength(0);
    expect(svc.getSummary(ctx, { includeDismissed: true }).items).toHaveLength(2);
    // Re-dismissing a dismissed item is a no-op: no change reported, so nothing is published (Neon R4)
    const rev = svc.revision();
    expect(mustOk(svc.patch(obj.id, { dismissed: true }, ctx, USER)).changed).toBe(false);
    expect(svc.revision()).toBe(rev);

    for (const caller of [AGENT, { actor: "agent" as const, force: true }]) {
      const res = mustOk(svc.upsert({ title: "Resurrected?", sourceRef: "vault:old", status: "open" }, ctx, caller));
      expect(res).toMatchObject({ skippedTombstoned: true, changed: false });
      expect(svc.getItem(obj.id, ctx)!.dismissedAt).not.toBeNull();
    }
    expect(svc.upsert({ title: "child", parent: "vault:old" }, ctx, AGENT)).toMatchObject({
      ok: false,
      status: 409,
      skippedTombstoned: true,
    });
    expect(mustOk(svc.patch(obj.id, { status: "open" }, ctx, AGENT)).skippedTombstoned).toBe(true);
    expect(svc.patch(obj.id, { dismissed: false }, ctx, AGENT)).toMatchObject({ ok: false, status: 403 });
    expect(svc.remove(obj.id, { hard: true }, ctx, { actor: "agent", force: true })).toMatchObject({
      ok: false,
      status: 409,
      skippedTombstoned: true,
    });

    // A human can restore (cascades back to sub-tasks dismissed with it) or hard-delete
    const restored = mustOk(svc.patch(obj.id, { dismissed: false }, ctx, USER)).item!;
    expect(restored.dismissedAt).toBeNull();
    expect(svc.getItem(sub.id, ctx)!.dismissedAt).toBeNull();
    const hard = mustOk(svc.remove(obj.id, { hard: true }, ctx, USER));
    expect([...hard.removedIds!].sort()).toEqual([obj.id, sub.id].sort());
    expect(svc.getSummary(ctx, { includeDismissed: true, includeDone: true }).items).toHaveLength(0);
  });

  it("lets an agent hard-remove its own untouched items (cascade) and refuses changing an existing sourceRef", () => {
    const svc = makeService();
    const obj = upsertOk(svc, { title: "Agent obj", sourceRef: "cal:standup" });
    upsertOk(svc, { title: "Agent sub", parent: obj.id });
    expect(mustOk(svc.remove(obj.id, {}, ctx, AGENT)).removedIds).toHaveLength(2);
    const plain = upsertOk(svc, { title: "Has ref", sourceRef: "a:1" });
    expect(svc.upsert({ id: plain.id, title: "Has ref", sourceRef: "a:2" }, ctx, AGENT)).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(svc.upsert({ id: "agd-000000000000", title: "x" }, ctx, AGENT)).toMatchObject({ ok: false, status: 404 });
  });
});

describe("Agenda v2 reconcile", () => {
  it("creates, updates, keeps user edits, skips tombstones, prunes only this curator's untouched agent items, and is idempotent", () => {
    const svc = makeService();
    const payload = {
      curator: "athena",
      items: [
        { sourceRef: "linear:JND-125", title: "Ship Agenda v2", priority: "high" as const, rank: 1 },
        { sourceRef: "linear:JND-125#server", parentSourceRef: "linear:JND-125", title: "Server + CLI" },
        { sourceRef: "vault:creator-strategy", title: "Creator strategy", horizon: "this_week" as const },
        { sourceRef: "meeting:adyen", title: "Adyen recap" },
      ],
    };
    expect(mustOk(svc.reconcile(payload, ctx))).toMatchObject({ created: 4, updated: 0, unchanged: 0, pruned: 0 });
    expect(mustOk(svc.reconcile(payload, ctx))).toMatchObject({ created: 0, updated: 0, unchanged: 4 });

    // Another curator's item and a user-edited item must survive pruning
    upsertOk(svc, { title: "Nicki item", sourceRef: "command:x", curator: "command" });
    mustOk(svc.patch("vault:creator-strategy", { priority: "high" }, ctx, USER));
    mustOk(svc.remove("meeting:adyen", {}, ctx, USER));

    const next = {
      curator: "athena",
      pruneMissingAgentItems: true,
      items: [
        { sourceRef: "linear:JND-125", title: "Ship Agenda v2 (server)", priority: "high" as const, rank: 1 },
        { sourceRef: "meeting:adyen", title: "Adyen recap again" },
        { sourceRef: "vault:creator-strategy", title: "Agent retitle", priority: "normal" as const },
      ],
    };
    const res = mustOk(svc.reconcile(next, ctx));
    expect(res).toMatchObject({ created: 0, updated: 1, skippedUserEdited: 1, skippedTombstoned: 1, pruned: 1 });
    const all = svc.getSummary(ctx, { includeDone: true, includeDismissed: true }).items;
    const by = (ref: string) => all.find((i) => i.sourceRef === ref)!;
    expect(by("linear:JND-125#server").status).toBe("done");
    expect(by("command:x").status).toBe("open");
    expect(by("vault:creator-strategy")).toMatchObject({ title: "Creator strategy", priority: "high" });
    expect(by("meeting:adyen")).toMatchObject({ title: "Adyen recap" });
    expect(by("meeting:adyen").dismissedAt).not.toBeNull();
    expect(by("linear:JND-125").title).toBe("Ship Agenda v2 (server)");
  });

  it("skips items whose hierarchy a human reshaped instead of aborting the batch (Neon R2)", () => {
    const svc = makeService();
    mustOk(
      svc.reconcile(
        {
          curator: "athena",
          items: [
            { sourceRef: "p", title: "Parent" },
            { sourceRef: "q", title: "Other objective" },
            { sourceRef: "q#1", parentSourceRef: "q", title: "Q child" },
          ],
        },
        ctx
      )
    );
    // The user moves objective "p" under "x", making it a sub-task
    const x = upsertOk(svc, { title: "X" }, USER);
    mustOk(svc.patch("p", { parent: x.id }, ctx, USER));
    const res = mustOk(
      svc.reconcile(
        {
          curator: "athena",
          items: [
            { sourceRef: "p", title: "Parent" },
            { sourceRef: "p#1", parentSourceRef: "p", title: "Child of p" },
            { sourceRef: "q", parentSourceRef: "new", title: "Demote q (has children)" },
            { sourceRef: "new", title: "New objective" },
          ],
        },
        ctx
      )
    );
    expect(res).toMatchObject({ created: 1, skippedConflicts: 2 });
    expect(svc.getItem("p#1", ctx)).toBeNull();
    expect(svc.getItem("q", ctx)!.parentId).toBeNull();
    expect(svc.getItem("new", ctx)).not.toBeNull();
  });

  it("prunes an objective only when every active sub-task would be pruned with it (Neon R3)", () => {
    const svc = makeService();
    mustOk(
      svc.reconcile(
        {
          curator: "athena",
          items: [
            { sourceRef: "keep-me", title: "Has user sub-task" },
            { sourceRef: "close-me", title: "Only agent sub-tasks" },
            { sourceRef: "close-me#1", parentSourceRef: "close-me", title: "Agent sub" },
          ],
        },
        ctx
      )
    );
    upsertOk(svc, { title: "User sub-task", parent: "keep-me" }, USER);
    const res = mustOk(svc.reconcile({ curator: "athena", pruneMissingAgentItems: true, items: [] }, ctx));
    expect(res.pruned).toBe(2);
    expect(svc.getItem("keep-me", ctx)!.status).toBe("open");
    expect(svc.getItem("close-me", ctx)!.status).toBe("done");
    expect(svc.getItem("close-me#1", ctx)!.status).toBe("done");
    expect(svc.getSummary(ctx).items.map((i) => i.title)).toEqual(["Has user sub-task", "User sub-task"]);
  });

  it("skips (not aborts) a partial reconcile whose stored parent a human demoted, and children of conflicted parents", () => {
    const svc = makeService();
    mustOk(svc.reconcile({ curator: "athena", items: [{ sourceRef: "p", title: "P" }] }, ctx));
    const x = upsertOk(svc, { title: "X" }, USER);
    mustOk(svc.patch("p", { parent: x.id }, ctx, USER));
    const partial = mustOk(
      svc.reconcile({ curator: "athena", items: [{ sourceRef: "p#1", parentSourceRef: "p", title: "Child" }] }, ctx)
    );
    expect(partial).toMatchObject({ created: 0, skippedConflicts: 1 });

    const full = makeService();
    for (let i = 0; i < 1000; i++) upsertOk(full, { title: `Open ${i}` });
    const res = mustOk(
      full.reconcile(
        { curator: "athena", items: [{ sourceRef: "n", title: "N" }, { sourceRef: "n#1", parentSourceRef: "n", title: "N1" }] },
        ctx
      )
    );
    expect(res).toMatchObject({ created: 0, skippedConflicts: 2, skippedTombstoned: 0 });
  });

  it("validates the whole payload first: invalid items, duplicates, depth-2 parents or missing parents write nothing", () => {
    const svc = makeService();
    const bad = [
      { curator: "athena", items: [{ sourceRef: "a", title: "A" }, { sourceRef: "a", title: "dup" }] },
      { curator: "athena", items: [{ sourceRef: "a", title: "A" }, { sourceRef: "b", title: "bad\u0001" }] },
      {
        curator: "athena",
        items: [
          { sourceRef: "a", title: "A" },
          { sourceRef: "b", title: "B", parentSourceRef: "a" },
          { sourceRef: "c", title: "C", parentSourceRef: "b" },
        ],
      },
      { curator: "athena", items: [{ sourceRef: "x", title: "X", parentSourceRef: "missing" }] },
      { curator: "athena", items: [{ sourceRef: "u", title: "U", links: [{ kind: "url" as const, target: "javascript:1" }] }] },
      { curator: "", items: [{ sourceRef: "a", title: "A" }] },
      { curator: "athena", items: Array.from({ length: 301 }, (_, i) => ({ sourceRef: `r${i}`, title: `T${i}` })) },
    ];
    for (const payload of bad) {
      expect(svc.reconcile(payload, ctx)).toMatchObject({ ok: false, status: 400 });
    }
    expect(svc.getSummary(ctx, { includeDone: true, includeDismissed: true }).items).toHaveLength(0);
  });
});

describe("Agenda v2 snapshot projection, remote redaction and WS diff", () => {
  it("compact snapshot omits details (hasDetails kept), orders by horizon/rank, and enforces a byte budget", () => {
    const svc = makeService();
    upsertOk(svc, { title: "Later thing", horizon: "later", rank: 0 });
    upsertOk(svc, { title: "Second", rank: 2, detailsMarkdown: "body" });
    upsertOk(svc, { title: "First", rank: 1 });
    const compact = svc.getSummary(ctx, { compact: true });
    expect(compact.items.map((i) => i.title)).toEqual(["First", "Second", "Later thing"]);
    const second = compact.items.find((i) => i.title === "Second")!;
    expect(second).toMatchObject({ detailsMarkdown: null, hasDetails: true });
    expect(svc.getItem(second.id, ctx)!.detailsMarkdown).toBe("body");
    expect(svc.getSummary(ctx, { compact: true })).toBe(compact); // memoized while nothing changes

    const big = makeService();
    for (let i = 0; i < 60; i++) {
      upsertOk(big, {
        title: `Objective ${i}`,
        subtitle: "s".repeat(290),
        links: Array.from({ length: 12 }, (_, j) => ({ kind: "url" as const, label: "l".repeat(100), target: `https://example.com/${i}/${j}/${"p".repeat(120)}` })),
      });
    }
    const budgeted = big.getSummary(ctx, { compact: true });
    expect(budgeted.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(budgeted.items))).toBeLessThanOrEqual(AGENDA_SNAPSHOT_MAX_BYTES);
  });

  it("redacts local and private-Space items (and their sub-tasks) for locked remote callers and recounts", () => {
    const svc = makeService();
    const pub = upsertOk(svc, {
      title: "Public",
      links: [
        { kind: "url", target: "https://example.com/a" },
        { kind: "file", target: "/Users/alice/scratch/a/index.html" },
      ],
    });
    upsertOk(svc, { title: "Public sub", parent: pub.id });
    upsertOk(svc, { title: "Private sub", parent: pub.id, local: true });
    const priv = upsertOk(svc, { title: "Sealed space", space: "w2B" });
    upsertOk(svc, { title: "Child of sealed", parent: priv.id });
    const summary = svc.getSummary(ctx, { compact: true });
    const privateIds = new Set(["w2B"]);
    const red = redactAgendaForRemote(summary, privateIds, false)!;
    expect(red.items.map((i) => i.title)).toEqual(["Public", "Public sub"]);
    expect(red).toMatchObject({ openObjectiveCount: 1, openSubtaskCount: 1 });
    expect(red.items[0]!.links.map((l) => l.kind)).toEqual(["url"]);
    expect(redactAgendaForRemote(summary, privateIds, true)).toBe(summary);

    const snap: DeskSnapshot = { ...baseSnapshot(), agenda: summary };
    const remote = redactSnapshotForRemote(snap, { allowLocalSpaces: false });
    expect(remote.agenda!.items.map((i) => i.title)).toEqual(["Public", "Public sub"]);
    expect(redactSnapshotForRemote(snap, { allowLocalSpaces: true }).agenda!.items).toHaveLength(5);
  });

  it("ships agenda changes as snapshot deltas and changes the semantic broadcast hash", () => {
    const svc = makeService();
    const base: DeskSnapshot = { ...baseSnapshot(), agenda: svc.getSummary(ctx, { compact: true }) };
    upsertOk(svc, { title: "New objective" });
    const next = { ...base, generatedAt: base.generatedAt + 1, agenda: svc.getSummary(ctx, { compact: true }) };
    const diff = computeSnapshotDelta(base, next, { baseSeq: 1, seq: 2 });
    expect(diff.hasChanges).toBe(true);
    expect(diff.delta?.agenda?.items.map((i) => i.title)).toEqual(["New objective"]);
    expect(applySnapshotDelta(base, diff.delta!).agenda).toEqual(next.agenda);
    expect(computeSnapshotSemanticHash(base)).not.toBe(computeSnapshotSemanticHash(next));
    const same = computeSnapshotDelta(next, { ...next, generatedAt: next.generatedAt + 1 }, { baseSeq: 2, seq: 3 });
    expect(same.delta?.agenda).toBeUndefined();
  });
});

describe("Agenda v2 <-> Desk 1.5.x review queue bridge", () => {
  it("defaults the ~/scratch/*/index.html scan off and keeps it opt-in", () => {
    const dir = tmpDir();
    const scratch = path.join(dir, "scratch");
    fs.mkdirSync(path.join(scratch, "dash"), { recursive: true });
    fs.writeFileSync(path.join(scratch, "dash", "index.html"), "<title>Scratch Dash</title>");
    const live = { spaces, decisions: [], permissions: [] };
    const off = createReviewQueueService({ scratchDir: scratch, weeklyReportsDir: "", artifactScanCacheMs: 0 });
    expect(off.getQueue(live).items.some((i) => i.title === "Scratch Dash")).toBe(false);
    const on = createReviewQueueService({
      scratchDir: scratch,
      weeklyReportsDir: "",
      artifactScanCacheMs: 0,
      autoScanScratchArtifacts: true,
    });
    expect(on.getQueue(live).items.some((i) => i.title === "Scratch Dash")).toBe(true);
  });

  it("migrates legacy manual items once, projects today's objectives, and routes POST/PATCH/DELETE through Agenda v2", () => {
    const dir = tmpDir();
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "review-queue.json"),
      JSON.stringify({
        version: 1,
        manualItems: [
          { id: "task-legacy1", title: "Legacy task", status: "open", priority: "high", updatedAt: "2026-12-17T10:00:00.000Z", local: false },
          { id: "task-legacy2", title: "Legacy done", status: "done", updatedAt: "2026-12-17T10:00:00.000Z", local: false },
          { id: "task-legacy3", title: "Bad subtitle", subtitle: "bell\u0007", status: "open", updatedAt: "2026-12-17T10:00:00.000Z", local: true },
          { id: "task-legacy4", title: "Sealed link", linkPath: "~/notes/../.ssh/id_rsa", status: "open", updatedAt: "2026-12-17T10:00:00.000Z", local: false },
          { id: "task-legacy5", title: "Home link", linkPath: "~/notes/plan.md", status: "open", updatedAt: "2026-12-17T10:00:00.000Z", local: false },
        ],
        overrides: {},
      }),
      { mode: 0o600 }
    );
    const now = Date.parse("2026-12-17T12:00:00.000Z");
    const db = new DatabaseSync(":memory:");
    const agenda = makeService({ db, clock: () => now, home: dir });
    const live = { spaces, decisions: [], permissions: [] };
    const rq = createReviewQueueService({ stateDir, agenda, weeklyReportsDir: "", clock: () => now, homeDir: dir });

    const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, "review-queue.json"), "utf8"));
    expect(persisted.manualItems).toEqual([]);
    const legacy = agenda.getItem("task-legacy1", ctx)!;
    expect(legacy).toMatchObject({ kind: "objective", owner: "user", horizon: "today", priority: "high" });
    expect(legacy.userEditedAt).not.toBeNull();
    expect(agenda.getItem("task-legacy3", ctx)).toMatchObject({ subtitle: null, local: true });
    // Legacy file links get the same normalization and sealed-path check as any agenda link.
    expect(agenda.getItem("task-legacy4", ctx)!.links).toEqual([]);
    expect(agenda.getItem("task-legacy5", ctx)!.links).toMatchObject([{ kind: "file", target: path.join(dir, "notes", "plan.md") }]);

    // Recreating the service (restart) does not duplicate anything
    const rq2 = createReviewQueueService({ stateDir, agenda, weeklyReportsDir: "", clock: () => now, homeDir: dir });
    const q = rq2.getQueue(live);
    expect(q.items.filter((i) => i.title === "Legacy task")).toHaveLength(1);
    expect(q.items.find((i) => i.id === "task-legacy1")).toMatchObject({ source: "manual", kind: "task", status: "open" });

    // CoS-curated objectives for today appear immediately in the 1.5.x queue; later/snoozed/subtasks do not
    const cos = upsertOk(agenda, { title: "CoS objective", sourceRef: "linear:JND-125", curator: "athena", priority: "high" });
    upsertOk(agenda, { title: "CoS sub", parent: cos.id });
    upsertOk(agenda, { title: "Next week", horizon: "this_week" });
    upsertOk(agenda, { title: "Snoozed", status: "snoozed" });
    const titles = rq.getQueue(live).items.map((i) => i.title);
    expect(titles).toContain("CoS objective");
    expect(titles).not.toContain("CoS sub");
    expect(titles).not.toContain("Next week");
    expect(titles).not.toContain("Snoozed");

    // The 1.5.x routes only touch items they project: sub-tasks and non-today objectives are 404 there (Neon R2)
    const cosSub = agenda.getSummary(ctx).items.find((i) => i.title === "CoS sub")!;
    const nextWeek = agenda.getSummary(ctx).items.find((i) => i.title === "Next week")!;
    for (const id of [cosSub.id, nextWeek.id]) {
      expect(rq.patchItem(id, { status: "done" }, live)).toMatchObject({ ok: false, status: 404 });
      expect(rq.deleteItem(id, live)).toMatchObject({ ok: false, status: 404 });
    }
    expect(agenda.getItem(cosSub.id, ctx)).toMatchObject({ status: "open", dismissedAt: null });

    // POST via the 1.5.x API creates a user-owned today objective
    const created = rq.createManualItem({ title: "From Desk 1.5 box", priority: "high" }, live);
    if (!created.ok) throw new Error(created.error);
    const item = agenda.getItem(created.item.id, ctx)!;
    expect(item).toMatchObject({ kind: "objective", owner: "user", horizon: "today", curator: "user" });
    expect(item.userEditedAt).not.toBeNull();
    expect(rq.createManualItem({ title: "bad", linkPath: path.join(dir, ".ssh", "id_rsa") }, live)).toMatchObject({
      ok: false,
      status: 403,
    });

    // PATCH done / reopen / dismiss map onto the agenda item (and stamp userEditedAt on the CoS item)
    expect(rq.patchItem(cos.id, { status: "done" }, live).ok).toBe(true);
    expect(agenda.getItem(cos.id, ctx)).toMatchObject({ status: "done" });
    expect(agenda.getItem(cos.id, ctx)!.userEditedAt).not.toBeNull();
    expect(rq.getQueue(live).items.find((i) => i.id === cos.id)?.status).toBe("done");
    mustOk(agenda.patch(created.item.id, { status: "in_progress" }, ctx, USER));
    expect(rq.patchItem(created.item.id, { status: "open" }, live).ok).toBe(true);
    expect(agenda.getItem(created.item.id, ctx)!.status).toBe("in_progress");
    expect(rq.deleteItem(created.item.id, live).ok).toBe(true);
    expect(agenda.getItem(created.item.id, ctx)!.dismissedAt).not.toBeNull();
    expect(rq.getQueue(live).items.some((i) => i.id === created.item.id)).toBe(false);
    expect(rq.getQueue(live, { includeDismissed: true }).items.find((i) => i.id === created.item.id)?.status).toBe(
      "dismissed"
    );
    // The CoS can no longer resurrect the item the user completed on the 1.5.x client
    const agentRetry = mustOk(agenda.upsert({ sourceRef: "linear:JND-125", title: "CoS objective", status: "open" }, ctx, AGENT));
    expect(agentRetry.skippedByUserOverride).toBe(true);
    expect(agenda.getItem(cos.id, ctx)!.status).toBe("done");
  });
});
