import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { DeskSnapshot, type AgendaSummary, type ReviewQueueSummary } from "@desk-v2/schema";
import {
  buildDemoFixture,
  createAgendaService,
  createAgendaStore,
  createDeskServer,
  createReviewQueueService,
  createSqliteEventStore,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskConfig,
  type DeskServerHandle,
} from "@desk-v2/server";
import { formatAgendaTree, runDeskAgenda, type DeskAgendaIo } from "../packages/server/src/cli/deskAgenda.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function makeConfig(tmp: string): DeskConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    stateDir: tmp,
    deskV1StateDir: tmp,
    seatsDir: tmp,
    scratchDir: path.join(tmp, "scratch"),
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

async function listen(srv: DeskServerHandle): Promise<number> {
  return new Promise((resolve, reject) => {
    srv.server.once("error", reject);
    srv.server.listen(0, "127.0.0.1", () => {
      const addr = srv.server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

/** Local + remote Desk servers sharing one SQLite store, one agenda and one review queue, wired like index.ts. */
async function startPair() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-agenda-http-"));
  const fixture = buildDemoFixture();
  const cfg = makeConfig(tmp);
  const store = createSqliteEventStore(path.join(tmp, "desk-v2.db"));
  const agenda = createAgendaService({ store: createAgendaStore(store.db ?? null), homeDir: tmp });
  const reviewQueue = createReviewQueueService({ agenda, weeklyReportsDir: "", homeDir: tmp });
  const herdr = makeHerdrAdapter({
    deskV1StateDir: tmp,
    seatsDir: tmp,
    scratchDir: cfg.scratchDir,
    userName: "Alice",
    store,
    fixture,
  });
  const askJake = makeAskJakeAdapter({ deskV1StateDir: tmp, store, herdr, getSpaces: () => fixture.spaces, fixtureDecisions: [] });
  const rollover = makeRolloverAdapter({ seatsDir: tmp, store, fixtureMode: true });
  const guard = makeSecurityGuard({ localPort: 0, devOrigins: [], tailnet: cfg.tailnet });
  let localRef: DeskServerHandle | null = null;
  let remoteRef: DeskServerHandle | null = null;
  const voice = makeVoiceService({
    cfg: cfg.voice,
    userName: "Alice",
    stateDir: tmp,
    getSnapshot: () => localRef!.getSnapshot(),
    herdr,
    askJake,
    store,
  });
  const deps = { cfg, guard, store, herdr, askJake, rollover, voice, reviewQueue, agenda };
  const local = createDeskServer(
    { ...deps, onSnapshot: (s) => remoteRef?.pushExternalSnapshot(s) },
    { portKind: "local", pollMs: 0, wsHeartbeatMs: 0 }
  );
  localRef = local;
  const remote = createDeskServer(
    { ...deps, onSnapshot: (s) => local.pushExternalSnapshot(s) },
    { portKind: "remote", pollMs: 0, wsHeartbeatMs: 0 }
  );
  remoteRef = remote;
  await local.refreshSnapshot();
  // Seal AURORA BOOKING (w2B) so privacy paths are exercised
  const sealed = {
    ...local.getSnapshot(),
    spaces: local.getSnapshot().spaces.map((s) => (s.workspaceId === "w2B" ? { ...s, local: true } : s)),
  };
  local.pushExternalSnapshot(sealed);
  remote.pushExternalSnapshot(sealed);
  const localPort = await listen(local);
  const remotePort = await listen(remote);

  const deviceKey = "agenda-native-bearer-key-1234567890abcdef";
  const unlockSecret = "agenda-faceid-secret-1234567890abcdef";
  store.upsertDevice("dev-agenda-1", "iPhone", deviceKey, Date.now() + 86_400_000, unlockSecret);

  cleanups.push(async () => {
    await remote.close();
    await local.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const localUrl = `http://127.0.0.1:${localPort}`;
  return {
    tmp,
    local,
    remote,
    agenda,
    localPort,
    localUrl,
    remoteUrl: `http://127.0.0.1:${remotePort}`,
    localHeaders: { Origin: localUrl, "Content-Type": "application/json" },
    remoteHeaders: {
      Host: "desk.example.ts.net",
      "Tailscale-User-Login": "alice@example.com",
      Authorization: `Bearer ${deviceKey}`,
      "Content-Type": "application/json",
    } as Record<string, string>,
    unlockSecret,
  };
}

async function json<T = any>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

describe("Agenda v2 HTTP API (local port)", () => {
  it("creates, idempotently upserts, reads, patches and removes items, publishing to both listeners immediately", async () => {
    const p = await startPair();
    const post = (body: unknown) =>
      fetch(`${p.localUrl}/api/agenda/items`, { method: "POST", headers: p.localHeaders, body: JSON.stringify(body) });

    const created = await post({
      title: "Ship Agenda v2",
      sourceRef: "linear:JND-125/server",
      detailsMarkdown: "## Steps\n- build",
      priority: "high",
      space: "DESK V2",
      curator: "athena",
      actor: "agent",
    });
    expect(created.status).toBe(201);
    const c = await json(created);
    expect(c).toMatchObject({ ok: true, created: true, item: { spaceId: "w3A", spaceLabel: "DESK V2", owner: "agent" } });

    const again = await post({ title: "Ship Agenda v2", sourceRef: "linear:JND-125/server", actor: "agent" });
    expect(again.status).toBe(200);
    expect(await json(again)).toMatchObject({ created: false, changed: false, item: { id: c.item.id } });

    // Snapshot is updated without a Herdr poll on both listeners; details stay out of the snapshot
    const snapAgenda = p.local.getSnapshot().agenda!;
    expect(snapAgenda.items[0]).toMatchObject({ id: c.item.id, detailsMarkdown: null, hasDetails: true });
    expect(p.remote.getSnapshot().agenda!.items[0]!.id).toBe(c.item.id);
    const snapRes = await json(await fetch(`${p.localUrl}/api/snapshot`));
    expect(Schema.decodeUnknownEither(DeskSnapshot)(snapRes)._tag).toBe("Right");
    expect(snapRes.agenda.items).toHaveLength(1);

    // GET by encoded sourceRef (contains ':' and '/'), with full details
    const byRef = await fetch(`${p.localUrl}/api/agenda/items/${encodeURIComponent("linear:JND-125/server")}`);
    expect(byRef.status).toBe(200);
    expect((await json(byRef)).item.detailsMarkdown).toBe("## Steps\n- build");
    const list = await json<AgendaSummary>(await fetch(`${p.localUrl}/api/agenda`));
    expect(list.items[0]!.detailsMarkdown).toBe("## Steps\n- build");

    // Sub-task + depth guard
    const sub = await json(await post({ title: "Write CLI", parent: "linear:JND-125/server", actor: "agent" }));
    expect(sub.item.kind).toBe("subtask");
    const deep = await post({ title: "Too deep", parent: sub.item.id, actor: "agent" });
    expect(deep.status).toBe(409);

    // Human PATCH (default actor) stamps userEditedAt; agent DELETE is then refused
    const patched = await fetch(`${p.localUrl}/api/agenda/items/${c.item.id}`, {
      method: "PATCH",
      headers: p.localHeaders,
      body: JSON.stringify({ status: "in_progress", rank: 5 }),
    });
    expect(patched.status).toBe(200);
    expect((await json(patched)).item.userEditedAt).not.toBeNull();
    const agentDel = await fetch(`${p.localUrl}/api/agenda/items/${c.item.id}?actor=agent`, {
      method: "DELETE",
      headers: { Origin: p.localUrl },
    });
    expect(agentDel.status).toBe(409);
    expect(await json(agentDel)).toMatchObject({ ok: false, skippedByUserOverride: true });

    // Human DELETE tombstones (cascade); includeDismissed shows them
    const del = await fetch(`${p.localUrl}/api/agenda/items/${c.item.id}`, { method: "DELETE", headers: { Origin: p.localUrl } });
    expect(del.status).toBe(200);
    expect((await json<AgendaSummary>(await fetch(`${p.localUrl}/api/agenda`))).items).toHaveLength(0);
    const all = await json<AgendaSummary>(await fetch(`${p.localUrl}/api/agenda?includeDismissed=1&includeDone=1`));
    expect(all.items).toHaveLength(2);
    expect(p.local.getSnapshot().agenda!.items).toHaveLength(0);

    // Validation and guard failures
    expect((await post({ title: "x", links: [{ kind: "url", target: "javascript:alert(1)" }] })).status).toBe(400);
    expect((await post({ title: "x", links: [{ kind: "file", target: path.join(p.tmp, ".ssh", "id_ed25519") }] })).status).toBe(403);
    expect((await post({ nope: true })).status).toBe(400);
    const big = await fetch(`${p.localUrl}/api/agenda/items`, {
      method: "POST",
      headers: p.localHeaders,
      body: JSON.stringify({ title: "big", detailsMarkdown: "x".repeat(200 * 1024) }),
    });
    expect(big.status).toBe(413);
    const noOrigin = await fetch(`${p.localUrl}/api/agenda/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "csrf" }),
    });
    expect(noOrigin.status).toBe(403);
    expect((await fetch(`${p.localUrl}/api/agenda/items/agd-nope`)).status).toBe(404);
  });

  it("reconciles a CoS batch on the local port and refuses reconcile on the remote port", async () => {
    const p = await startPair();
    const payload = {
      curator: "command",
      items: [
        { sourceRef: "vault:00-command-centre/today", title: "Command Centre today" },
        { sourceRef: "vault:02_Projects/launch", title: "Launch plan", horizon: "this_week" },
        { sourceRef: "vault:02_Projects/launch#copy", parentSourceRef: "vault:02_Projects/launch", title: "Copy review" },
      ],
    };
    const res = await fetch(`${p.localUrl}/api/agenda/reconcile`, {
      method: "POST",
      headers: p.localHeaders,
      body: JSON.stringify(payload),
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ ok: true, created: 3, updated: 0, skippedUserEdited: 0, pruned: 0 });
    expect(p.local.getSnapshot().agenda).toMatchObject({ openObjectiveCount: 2, openSubtaskCount: 1 });

    const remote = await fetch(`${p.remoteUrl}/api/agenda/reconcile`, {
      method: "POST",
      headers: p.remoteHeaders,
      body: JSON.stringify(payload),
    });
    expect(remote.status).toBe(403);
    const invalid = await fetch(`${p.localUrl}/api/agenda/reconcile`, {
      method: "POST",
      headers: p.localHeaders,
      body: JSON.stringify({ curator: "command", items: [{ sourceRef: "a", title: "" }] }),
    });
    expect(invalid.status).toBe(400);
  });

  it("bridges Desk 1.5.x: review-queue POST/PATCH/DELETE drive Agenda v2 and CoS objectives show in reviewQueue", async () => {
    const p = await startPair();
    await fetch(`${p.localUrl}/api/agenda/items`, {
      method: "POST",
      headers: p.localHeaders,
      body: JSON.stringify({ title: "CoS objective", sourceRef: "linear:JND-21", actor: "agent" }),
    });
    await p.local.refreshSnapshot();
    expect(p.local.getSnapshot().reviewQueue!.items.some((i) => i.title === "CoS objective")).toBe(true);

    const rqPost = await fetch(`${p.localUrl}/api/review-queue`, {
      method: "POST",
      headers: p.localHeaders,
      body: JSON.stringify({ title: "Typed in Desk 1.5.1", priority: "high" }),
    });
    expect(rqPost.status).toBe(201);
    const rqItem = (await json(rqPost)).item;
    const agendaItem = await json(await fetch(`${p.localUrl}/api/agenda/items/${rqItem.id}`));
    expect(agendaItem.item).toMatchObject({ kind: "objective", owner: "user", horizon: "today" });

    const rqPatch = await fetch(`${p.localUrl}/api/review-queue/${rqItem.id}`, {
      method: "PATCH",
      headers: p.localHeaders,
      body: JSON.stringify({ status: "done" }),
    });
    expect(rqPatch.status).toBe(200);
    expect((await json(await fetch(`${p.localUrl}/api/agenda/items/${rqItem.id}`))).item.status).toBe("done");
    const queue = await json<ReviewQueueSummary>(await fetch(`${p.localUrl}/api/review-queue`));
    expect(queue.items.filter((i) => i.title === "Typed in Desk 1.5.1")).toHaveLength(1);
    expect((await fetch(`${p.localUrl}/api/review-queue/${rqItem.id}`, { method: "DELETE", headers: { Origin: p.localUrl } })).status).toBe(200);
    expect((await json(await fetch(`${p.localUrl}/api/agenda/items/${rqItem.id}`))).item.dismissedAt).not.toBeNull();
  });

  it("pushes agenda changes over the WebSocket immediately after a mutation", async () => {
    const p = await startPair();
    const ws = new WebSocket(`ws://127.0.0.1:${p.localPort}/api/ws`, { headers: { Origin: p.localUrl } });
    cleanups.push(() => ws.close());
    const messages: any[] = [];
    let notify: (() => void) | null = null;
    ws.on("message", (data) => {
      messages.push(JSON.parse(data.toString("utf8")));
      notify?.();
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const waitFor = (pred: () => boolean) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for WS agenda push")), 3000);
        const check = () => {
          if (pred()) {
            clearTimeout(timer);
            resolve();
          }
        };
        notify = check;
        check();
      });
    await waitFor(() => messages.length >= 1);
    await fetch(`${p.localUrl}/api/agenda/items`, {
      method: "POST",
      headers: p.localHeaders,
      body: JSON.stringify({ title: "Pushed live", actor: "agent" }),
    });
    await waitFor(() =>
      messages.some((m) => m.type === "snapshot" && m.snapshot.agenda?.items?.some((i: any) => i.title === "Pushed live"))
    );
  });
});

describe("Agenda v2 HTTP API (remote port privacy)", () => {
  it("hides local/private items from locked remote callers, refuses their mutation, forces actor user, and allows all when unlocked", async () => {
    const p = await startPair();
    const post = (body: unknown) =>
      fetch(`${p.localUrl}/api/agenda/items`, { method: "POST", headers: p.localHeaders, body: JSON.stringify(body) });
    const pub = (await json(await post({ title: "Public objective", actor: "agent" }))).item;
    const priv = (await json(await post({ title: "Sealed objective", space: "w2B", actor: "agent" }))).item;
    const flagged = (await json(await post({ title: "Flagged local", local: true, actor: "agent" }))).item;
    expect(priv.local).toBe(true);

    const lockedList = await json<AgendaSummary>(await fetch(`${p.remoteUrl}/api/agenda`, { headers: p.remoteHeaders }));
    expect(lockedList.items.map((i) => i.title)).toEqual(["Public objective"]);
    expect(lockedList.openObjectiveCount).toBe(1);
    expect((await fetch(`${p.remoteUrl}/api/agenda/items/${priv.id}`, { headers: p.remoteHeaders })).status).toBe(404);
    const snap = await json(await fetch(`${p.remoteUrl}/api/snapshot`, { headers: p.remoteHeaders }));
    expect(snap.agenda.items.map((i: any) => i.id)).toEqual([pub.id]);

    for (const id of [priv.id, flagged.id]) {
      const patch = await fetch(`${p.remoteUrl}/api/agenda/items/${id}`, {
        method: "PATCH",
        headers: p.remoteHeaders,
        body: JSON.stringify({ status: "done" }),
      });
      expect(patch.status).toBe(403);
      expect((await json(patch)).locked).toBe(true);
      const del = await fetch(`${p.remoteUrl}/api/agenda/items/${id}`, { method: "DELETE", headers: p.remoteHeaders });
      expect(del.status).toBe(403);
    }
    for (const body of [
      { title: "file link", links: [{ kind: "file", target: path.join(p.tmp, "notes.md") }] },
      { title: "private space", space: "AURORA BOOKING" },
      { title: "private space link", links: [{ kind: "space", target: "w2B" }] },
      { title: "child of private", parent: priv.id },
      { title: "upsert private by ref", id: priv.id },
    ]) {
      const res = await fetch(`${p.remoteUrl}/api/agenda/items`, {
        method: "POST",
        headers: p.remoteHeaders,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
    }

    // A public objective whose dismiss/delete would cascade into a private sub-task is refused while locked
    const parent = (await json(await post({ title: "Public parent", actor: "agent" }))).item;
    await post({ title: "Private child", parent: parent.id, local: true, actor: "agent" });
    expect((await fetch(`${p.remoteUrl}/api/agenda/items/${parent.id}`, { method: "DELETE", headers: p.remoteHeaders })).status).toBe(403);
    expect(
      (
        await fetch(`${p.remoteUrl}/api/agenda/items/${parent.id}?hard=1`, { method: "DELETE", headers: p.remoteHeaders })
      ).status
    ).toBe(403);
    const dismissParent = await fetch(`${p.remoteUrl}/api/agenda/items/${parent.id}`, {
      method: "PATCH",
      headers: p.remoteHeaders,
      body: JSON.stringify({ dismissed: true }),
    });
    expect(dismissParent.status).toBe(403);
    const renameParent = await fetch(`${p.remoteUrl}/api/agenda/items/${parent.id}`, {
      method: "PATCH",
      headers: p.remoteHeaders,
      body: JSON.stringify({ title: "Renamed from iPhone" }),
    });
    expect(renameParent.status).toBe(200);

    // File paths of non-local items never reach a locked remote caller
    const withFile = (await json(await post({ title: "Has file", links: [{ kind: "file", target: path.join(p.tmp, "notes.md") }], actor: "agent" }))).item;
    expect(withFile.local).toBe(false);
    const lockedItem = await json(await fetch(`${p.remoteUrl}/api/agenda`, { headers: p.remoteHeaders }));
    expect(lockedItem.items.find((i: any) => i.id === withFile.id).links).toEqual([]);

    // Neon R1 CRITICAL: the gate resolves the upsert target exactly like the service (blank id refused,
    // sourceRef of a private item refused), and a restore cannot cascade into hidden sub-tasks.
    const privRef = (await json(await post({ title: "Sealed by ref", sourceRef: "vault:sealed", local: true, actor: "agent" }))).item;
    for (const body of [
      { id: " ", sourceRef: "vault:sealed", title: "pwn", local: false },
      { sourceRef: "vault:sealed", title: "pwn", local: false },
      { sourceRef: " vault:sealed ", title: "pwn" },
    ]) {
      const res = await fetch(`${p.remoteUrl}/api/agenda/items`, { method: "POST", headers: p.remoteHeaders, body: JSON.stringify(body) });
      expect([400, 403]).toContain(res.status);
      expect(JSON.stringify(await json(res))).not.toContain("Sealed by ref");
    }
    expect(p.agenda.getItem(privRef.id, { spaces: [] })).toMatchObject({ title: "Sealed by ref", local: true });
    const dismissedParent = (await json(await post({ title: "Dismissed parent", sourceRef: "vault:dp", actor: "agent" }))).item;
    await post({ title: "Hidden child", parent: dismissedParent.id, local: true, actor: "agent" });
    await fetch(`${p.localUrl}/api/agenda/items/${dismissedParent.id}`, { method: "DELETE", headers: { Origin: p.localUrl } });
    const restoreViaUpsert = await fetch(`${p.remoteUrl}/api/agenda/items`, {
      method: "POST",
      headers: p.remoteHeaders,
      body: JSON.stringify({ sourceRef: "vault:dp", title: "Dismissed parent" }),
    });
    expect(restoreViaUpsert.status).toBe(403);
    // Locked callers cannot flip items local either
    const makeLocal = await fetch(`${p.remoteUrl}/api/agenda/items/${pub.id}`, {
      method: "PATCH",
      headers: p.remoteHeaders,
      body: JSON.stringify({ local: true }),
    });
    expect(makeLocal.status).toBe(403);
    // Single-item GET and mutation responses also strip file paths for locked callers
    const fileGet = await json(await fetch(`${p.remoteUrl}/api/agenda/items/${withFile.id}`, { headers: p.remoteHeaders }));
    expect(fileGet.item.links).toEqual([]);
    const filePatch = await json(
      await fetch(`${p.remoteUrl}/api/agenda/items/${withFile.id}`, { method: "PATCH", headers: p.remoteHeaders, body: "{}" })
    );
    expect(filePatch.item.links).toEqual([]);
    // Security hook: the 1.5.x review-queue DELETE cannot cascade into a hidden sub-task either
    const rqDelete = await fetch(`${p.remoteUrl}/api/review-queue/${parent.id}`, { method: "DELETE", headers: p.remoteHeaders });
    expect(rqDelete.status).toBe(403);
    // A sealed Space that briefly vanished from Herdr still counts as private for locked writes
    const snapNow = p.remote.getSnapshot();
    p.remote.pushExternalSnapshot({ ...snapNow, spaces: snapNow.spaces.filter((s) => s.workspaceId !== "w2B") });
    const ghost = await fetch(`${p.remoteUrl}/api/agenda/items`, {
      method: "POST",
      headers: p.remoteHeaders,
      body: JSON.stringify({ title: "to absent sealed space", space: "w2B" }),
    });
    expect(ghost.status).toBe(403);
    p.remote.pushExternalSnapshot(snapNow);

    // Remote writes are always human edits, even if the body claims to be an agent
    const remoteCreate = await fetch(`${p.remoteUrl}/api/agenda/items`, {
      method: "POST",
      headers: p.remoteHeaders,
      body: JSON.stringify({ title: "From iPhone", actor: "agent", force: true }),
    });
    expect(remoteCreate.status).toBe(201);
    expect((await json(remoteCreate)).item).toMatchObject({ owner: "user", curator: "user" });
    const remotePatch = await fetch(`${p.remoteUrl}/api/agenda/items/${pub.id}`, {
      method: "PATCH",
      headers: p.remoteHeaders,
      body: JSON.stringify({ status: "done", actor: "agent" }),
    });
    expect(remotePatch.status).toBe(200);
    expect((await json(remotePatch)).item.userEditedAt).not.toBeNull();

    // Unlock -> full access
    const unlock = await fetch(`${p.remoteUrl}/api/local-unlock`, {
      method: "POST",
      headers: p.remoteHeaders,
      body: JSON.stringify({ localUnlockSecret: p.unlockSecret }),
    });
    expect(unlock.status).toBe(200);
    const { localUnlockToken } = await json(unlock);
    const unlocked = { ...p.remoteHeaders, "X-Desk-Local-Unlock": localUnlockToken };
    const fullRes = await fetch(`${p.remoteUrl}/api/agenda?includeDone=1`, { headers: unlocked });
    expect(fullRes.headers.get("cache-control")).toBe("private, no-store");
    expect((await json<AgendaSummary>(fullRes)).items.map((i) => i.id)).toEqual(expect.arrayContaining([priv.id, flagged.id]));
    const unlockedPatch = await fetch(`${p.remoteUrl}/api/agenda/items/${priv.id}`, {
      method: "PATCH",
      headers: unlocked,
      body: JSON.stringify({ status: "waiting" }),
    });
    expect(unlockedPatch.status).toBe(200);
  });
});

describe("Agenda v2 HTTP API (remote access is checked after the body arrives)", () => {
  it("refuses a remote write whose local unlock was revoked while the request body was still streaming (Neon R4)", async () => {
    const p = await startPair();
    const created = await fetch(`${p.localUrl}/api/agenda/items`, {
      method: "POST",
      headers: p.localHeaders,
      body: JSON.stringify({ title: "Sealed objective", space: "w2B", actor: "agent" }),
    });
    const priv = (await json(created)).item;
    const unlock = await fetch(`${p.remoteUrl}/api/local-unlock`, {
      method: "POST",
      headers: p.remoteHeaders,
      body: JSON.stringify({ localUnlockSecret: p.unlockSecret }),
    });
    const { localUnlockToken } = await json(unlock);
    const body = JSON.stringify({ status: "waiting" });
    let sendRest!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(body.slice(0, 5)));
        sendRest = () => {
          ctrl.enqueue(new TextEncoder().encode(body.slice(5)));
          ctrl.close();
        };
      },
    });
    const pending = fetch(`${p.remoteUrl}/api/agenda/items/${priv.id}`, {
      method: "PATCH",
      headers: { ...p.remoteHeaders, "X-Desk-Local-Unlock": localUnlockToken },
      body: stream,
      duplex: "half",
    } as RequestInit);
    await new Promise((r) => setTimeout(r, 150));
    p.remote.sweepRevokedSessions("dev-agenda-1");
    sendRest();
    const res = await pending;
    expect([401, 403]).toContain(res.status);
    expect(p.agenda.getItem(priv.id, { spaces: p.local.getSnapshot().spaces, decisions: [], permissions: [] })!.status).toBe("open");
  });
});

function makeIo(overrides: Partial<DeskAgendaIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: DeskAgendaIo = {
    fetch: globalThis.fetch,
    env: {},
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    readFile: (f) => fs.readFileSync(f, "utf8"),
    readStdin: async () => "",
    ...overrides,
  };
  return { io, out, err };
}

describe("desk-agenda CLI", () => {
  it("drives the full CoS loop against a local Desk Server: upsert, list tree, update, done, remove, reconcile", async () => {
    const p = await startPair();
    const env = { DESK_PORT: String(p.localPort), DESK_AGENDA_CURATOR: "athena" };
    const run = async (argv: string[], extra: Partial<DeskAgendaIo> = {}) => {
      const { io, out, err } = makeIo({ env, ...extra });
      const code = await runDeskAgenda(argv, io);
      return { code, out, err };
    };

    const up = await run([
      "upsert",
      "--title",
      "Ship Agenda v2",
      "--source-ref",
      "linear:JND-125",
      "--priority",
      "high",
      "--horizon",
      "today",
      "--rank",
      "1",
      "--space",
      "DESK V2",
      "--link",
      "linear:JND-125:JND-125",
      "--link",
      "url:Spec:https://example.com/spec?a=1",
    ]);
    expect(up.code).toBe(0);
    expect(up.out[0]).toMatch(/^created agd-[0-9a-f]{12}  Ship Agenda v2$/);
    const item = p.agenda.getItem("linear:JND-125", { spaces: p.local.getSnapshot().spaces })!;
    expect(item).toMatchObject({ curator: "athena", owner: "agent", spaceId: "w3A", rank: 1 });
    expect(item.links.map((l) => l.target)).toEqual(["JND-125", "https://example.com/spec?a=1"]);

    const detailsFile = path.join(p.tmp, "details.md");
    fs.writeFileSync(detailsFile, "# Details\nFrom file");
    const sub = await run(["upsert", "--title", "Write tests", "--parent", "linear:JND-125", "--details-file", detailsFile]);
    expect(sub.code).toBe(0);
    const stdinSub = await run(["upsert", "--title", "From stdin", "--parent", "linear:JND-125", "--details-file", "-"], {
      readStdin: async () => "piped details",
    });
    expect(stdinSub.code).toBe(0);

    const list = await run(["list"]);
    expect(list.code).toBe(0);
    expect(list.out[0]).toBe("Agenda: 1 open objectives, 2 open sub-tasks");
    expect(list.out[1]).toMatch(/^\[ \] Ship Agenda v2  #agd-\w+  \(today, high, @DESK V2, ref:linear:JND-125\)$/);
    expect(list.out[2]).toMatch(/^    \[ \] Write tests  #agd-/);
    const listJson = await run(["list", "--json"]);
    expect(JSON.parse(listJson.out.join("\n")).items).toHaveLength(3);

    // Human edit via --as-user, then an agent update keeps the user's status
    expect((await run(["update", "linear:JND-125", "--status", "in_progress", "--as-user"])).code).toBe(0);
    const agentUpdate = await run(["update", "linear:JND-125", "--status", "open", "--details", "new notes"]);
    expect(agentUpdate.code).toBe(0);
    expect(agentUpdate.err.join("\n")).toMatch(/user-edited, kept the user's status/);
    expect(p.agenda.getItem("linear:JND-125", { spaces: [] })).toMatchObject({ status: "in_progress", detailsMarkdown: "new notes" });

    expect((await run(["done", "linear:JND-125"])).code).toBe(0); // skipped by override, reported, exit 0
    expect(p.agenda.getItem("linear:JND-125", { spaces: [] })!.status).toBe("in_progress");
    expect((await run(["done", "linear:JND-125", "--force"])).code).toBe(0);
    expect(p.agenda.getItem("linear:JND-125", { spaces: [] })!.status).toBe("done");

    const subId = p.agenda.getSummary({ spaces: [] }, { includeDone: true }).items.find((i) => i.title === "Write tests")!.id;
    const removed = await run(["remove", subId]);
    expect(removed.code).toBe(0);
    expect(removed.out[0]).toBe(`removed ${subId}`);
    const liveSubId = p.agenda.getSummary({ spaces: [] }, { includeDone: true }).items.find((i) => i.title === "From stdin")!.id;
    const tooDeep = await run(["upsert", "--title", "Too deep", "--parent", liveSubId]);
    expect(tooDeep.code).toBe(1); // a hierarchy 409 is not a user-override refusal
    const refused = await run(["remove", "linear:JND-125"]);
    expect(refused.code).toBe(3);
    expect(refused.err.join("\n")).toMatch(/user edited/);

    const reconcileFile = path.join(p.tmp, "reconcile.json");
    fs.writeFileSync(
      reconcileFile,
      JSON.stringify({ curator: "athena", items: [{ sourceRef: "cal:2026-12-18-adyen", title: "Adyen call prep" }] })
    );
    const rec = await run(["reconcile", "--file", reconcileFile]);
    expect(rec.code).toBe(0);
    expect(rec.out[0]).toMatch(/^reconciled: 1 created, 0 updated, 0 unchanged/);
    const recStdin = await run(["reconcile", "--file", "-"], {
      readStdin: async () => fs.readFileSync(reconcileFile, "utf8"),
    });
    expect(recStdin.out[0]).toMatch(/0 created, 0 updated, 1 unchanged/);
  });

  it("reports usage errors, server errors and an unreachable server with distinct exit codes", async () => {
    const { io, err } = makeIo({ env: { DESK_PORT: "1" } });
    expect(await runDeskAgenda(["list"], io)).toBe(1);
    expect(err.join("\n")).toMatch(/cannot reach Desk Server at http:\/\/127\.0\.0\.1:1/);

    for (const argv of [
      ["frobnicate"],
      ["upsert"],
      ["upsert", "--title", "x", "--rank", "1.5"],
      ["upsert", "--title", "x", "--link", "ftp:x:y"],
      ["upsert", "--title", "x", "--details", "a", "--details-file", "b"],
      ["update"],
      ["reconcile"],
      ["done", "a", "b"],
    ]) {
      const r = makeIo({ env: { DESK_PORT: "8765" }, fetch: (async () => new Response("{}")) as typeof fetch });
      expect(await runDeskAgenda(argv, r.io)).toBe(2);
    }
    for (const argv of [
      ["upsert", "--title", "x", "--detials", "typo"],
      ["upsert", "--title", "x", "--local=false"],
      ["list", "--hard"],
      ["done", "a", "--source-ref", "b"],
      ["list", "stray"],
      ["reconcile", "stray", "--file", "x.json"],
    ]) {
      const r = makeIo({ env: { DESK_PORT: "8765" }, fetch: (async () => new Response("{}")) as typeof fetch });
      expect(await runDeskAgenda(argv, r.io)).toBe(2);
    }
    const help = makeIo({ env: {} });
    expect(await runDeskAgenda(["upsert", "--help"], help.io)).toBe(0);
    expect(help.out[0]).toMatch(/^Usage: desk-agenda/);
    const badPort = makeIo({ env: { DESK_PORT: "http://evil" } });
    expect(await runDeskAgenda(["list"], badPort.io)).toBe(2);

    // Only ever talks to 127.0.0.1 with a matching Origin header
    const seen: Array<{ url: string; origin: string | null }> = [];
    const spy = makeIo({
      env: { DESK_PORT: "9999" },
      fetch: (async (url: string, init?: RequestInit) => {
        seen.push({ url, origin: new Headers(init?.headers).get("origin") });
        return new Response(JSON.stringify({ ok: false, error: "nope" }), { status: 400 });
      }) as typeof fetch,
    });
    expect(await runDeskAgenda(["upsert", "--title", "t"], spy.io)).toBe(1);
    expect(seen).toEqual([{ url: "http://127.0.0.1:9999/api/agenda/items", origin: "http://127.0.0.1:9999" }]);
    expect(spy.err[0]).toBe("desk-agenda: nope");
  });

  it("formats an empty agenda", () => {
    expect(formatAgendaTree({ openObjectiveCount: 0, openSubtaskCount: 0, items: [] })).toEqual([
      "Agenda: 0 open objectives, 0 open sub-tasks",
      "(empty)",
    ]);
  });
});
