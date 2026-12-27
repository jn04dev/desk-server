import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgendaItem } from "@desk-v2/schema";
import { spaceKey } from "../packages/server/src/privacy.js";
import {
  applyAgenda,
  contentHash,
  planAgendaSync,
  readAgenda,
  shareableAgendaItems,
  type SharedAgendaItem,
} from "../packages/server/src/companion/agendaSync.js";
import {
  handlePeerRequest,
  readAgendaGate,
  type Peer,
  type PeerRequest,
} from "../packages/server/src/companion/peer.js";
import { runSync } from "../packages/server/src/companion/sync.js";
import { startCompanionHost, type CompanionHost } from "./helpers/companionHost.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function pair(opts: { macExcludes?: string[]; piExcludes?: string[] } = {}) {
  const mac = await startCompanionHost();
  const pi = await startCompanionHost();
  cleanups.push(mac.close, pi.close);
  const wire: string[] = [];
  const peer: Peer = async (request) => {
    const sent = JSON.stringify(request);
    wire.push(sent);
    const response = await handlePeerRequest(JSON.parse(sent) as PeerRequest, {
      stateDir: pi.stateDir,
      port: pi.port,
      excludeSpaces: opts.piExcludes ?? [],
    });
    const received = JSON.stringify(response);
    wire.push(received);
    return JSON.parse(received);
  };
  const sync = async (dryRun = false) =>
    (
      await runSync({
        stateDir: mac.stateDir,
        port: mac.port,
        excludeSpaces: opts.macExcludes ?? [],
        peer,
        dryRun,
        feeds: false,
        agenda: true,
      })
    ).agenda!;
  return { mac, pi, wire, sync };
}

async function call(h: CompanionHost, method: string, apiPath: string, body?: unknown) {
  const origin = `http://127.0.0.1:${h.port}`;
  const res = await fetch(`${origin}${apiPath}`, {
    method,
    headers: { Origin: origin, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as any };
}

const upsert = (h: CompanionHost, body: Record<string, unknown>) =>
  call(h, "POST", "/api/agenda/items", { actor: "agent", ...body });
const bySourceRef = async (h: CompanionHost, ref: string): Promise<AgendaItem | undefined> =>
  (await readAgenda(h.port)).find((i) => i.sourceRef === ref);
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("companion agenda sync", () => {
  it("syncs shareable items with their sub-tasks and leaves private ones at home", async () => {
    const { mac, pi, wire, sync } = await pair();
    mac.seal("AURORA BOOKING");
    await upsert(mac, {
      title: "Ship companion",
      sourceRef: "obj-1",
      priority: "high",
      links: [
        { kind: "url", label: "PR", target: "https://example.com/pr" },
        { kind: "file", label: "notes", target: "/tmp/PRIVATE-FILE-PATH.md" },
      ],
      space: "DESK V2",
    });
    await upsert(mac, { title: "Sub one", sourceRef: "sub-1", parent: "obj-1" });
    await upsert(mac, { title: "PRIVATE-FLAGGED", sourceRef: "priv-1", local: true });
    await upsert(mac, { title: "PRIVATE-SEALED-SPACE", sourceRef: "priv-2", space: "AURORA BOOKING" });
    await upsert(mac, { title: "PRIVATE-CHILD", sourceRef: "priv-child", parent: "priv-1" });
    await upsert(mac, { title: "NO-SOURCE-REF" });
    await upsert(pi, { title: "From the pi", sourceRef: "pi-1" });
    await upsert(pi, { title: "PRIVATE-PI", sourceRef: "pi-priv", local: true });

    expect(await sync(true)).toEqual({ pulled: 1, pushed: 2, skipped: 0 });
    expect(await bySourceRef(pi, "obj-1")).toBeUndefined();

    expect(await sync()).toEqual({ pulled: 1, pushed: 2, skipped: 0 });
    expect(wire.join("\n")).not.toContain("PRIVATE-");
    expect(wire.join("\n")).not.toContain("NO-SOURCE-REF");

    const onPi = (await bySourceRef(pi, "obj-1"))!;
    expect(onPi).toMatchObject({ title: "Ship companion", priority: "high", spaceLabel: "DESK V2" });
    expect(onPi.links.map((l) => l.kind)).toEqual(["url"]);
    expect((await bySourceRef(pi, "sub-1"))?.parentId).toBe(onPi.id);
    expect(await bySourceRef(mac, "pi-1")).toBeDefined();
    expect(await bySourceRef(pi, "priv-1")).toBeUndefined();

    expect(await sync()).toEqual({ pulled: 0, pushed: 0, skipped: 0 });
    // Syncing did not strip the file link from the host that owns it.
    expect((await bySourceRef(mac, "obj-1"))?.links.map((l) => l.kind)).toEqual(["url", "file"]);
  });

  it("carries the side that changed, in either direction, and settles", async () => {
    const { mac, pi, sync } = await pair();
    await upsert(mac, { title: "Task", sourceRef: "t-1" });
    await sync();
    await tick();
    await call(pi, "PATCH", "/api/agenda/items/t-1", { status: "done" }); // a person, on the phone
    expect(await sync()).toEqual({ pulled: 1, pushed: 0, skipped: 0 });
    expect((await bySourceRef(mac, "t-1"))?.status).toBe("done");
    expect(await sync()).toEqual({ pulled: 0, pushed: 0, skipped: 0 });
  });

  it("does not let an agent edit overwrite a person's edit on the other host", async () => {
    const { mac, pi, sync } = await pair();
    await upsert(mac, { title: "Original", sourceRef: "t-1" });
    await sync();
    await call(pi, "PATCH", "/api/agenda/items/t-1", { title: "Edited by a person" });
    await sync();
    await tick();
    await upsert(pi, { title: "ignored", sourceRef: "t-1" }); // refused on the pi: protected
    const macSays = await upsert(mac, { title: "Agent rewrite", sourceRef: "t-1", force: true });
    expect(macSays.json.ok).toBe(true);
    const report = await sync();
    expect(report).toEqual({ pulled: 0, pushed: 0, skipped: 1 });
    expect((await bySourceRef(pi, "t-1"))?.title).toBe("Edited by a person");
  });

  it("never brings back an item dismissed on one host, and never deletes one", async () => {
    const { mac, pi, sync } = await pair();
    await upsert(mac, { title: "Short lived", sourceRef: "t-1" });
    await sync();
    const item = (await bySourceRef(pi, "t-1"))!;
    await call(pi, "DELETE", `/api/agenda/items/${item.id}`);
    expect(await sync()).toEqual({ pulled: 0, pushed: 0, skipped: 0 });
    expect((await bySourceRef(pi, "t-1"))?.dismissedAt).not.toBeNull();
    expect((await bySourceRef(mac, "t-1"))?.dismissedAt).toBeNull();
  });

  it("does not write over an item the other host holds as private", async () => {
    const { mac, pi, sync } = await pair();
    await upsert(pi, { title: "pi private version", sourceRef: "t-1", local: true });
    await upsert(mac, { title: "mac public version", sourceRef: "t-1" });
    expect(await sync()).toEqual({ pulled: 0, pushed: 0, skipped: 1 });
    expect((await bySourceRef(pi, "t-1"))?.title).toBe("pi private version");
  });

  it("leaves out items assigned or linked to a withheld Space", async () => {
    const { mac } = await pair();
    await upsert(mac, { title: "Excluded work", sourceRef: "x-1", space: "DESK V2" });
    await upsert(mac, { title: "Its sub-task", sourceRef: "x-2", parent: "x-1" });
    await upsert(mac, { title: "Linked only", sourceRef: "x-3", links: [{ kind: "space", target: "DESK V2" }] });
    await upsert(mac, { title: "Other work", sourceRef: "ok-1" });
    const shared = shareableAgendaItems(await readAgenda(mac.port), new Set([spaceKey("desk v2")]));
    expect(shared.map((i) => i.sourceRef)).toEqual(["ok-1"]);
  });

  it.each([
    ["sealed on the companion", { sealPi: true }],
    ["excluded on the companion", { piExcludes: ["AURORA BOOKING"] }],
    ["excluded on this host", { macExcludes: ["aurora booking"] }],
  ])("never sends an item of a Space that is %s, in either direction", async (_name, how) => {
    const { mac, pi, wire, sync } = await pair(how);
    if ("sealPi" in how) pi.seal("AURORA BOOKING");
    await upsert(mac, { title: "PRIVATE-MAC-ITEM", sourceRef: "m-1", space: "AURORA BOOKING" });
    await upsert(mac, { title: "PRIVATE-MAC-LINKED", sourceRef: "m-2", links: [{ kind: "space", target: "AURORA BOOKING" }] });
    if (!("sealPi" in how)) await upsert(pi, { title: "PRIVATE-PI-ITEM", sourceRef: "p-1", space: "AURORA BOOKING" });
    expect(await sync()).toEqual({ pulled: 0, pushed: 0, skipped: 0 });
    expect(wire.join("\n")).not.toContain("PRIVATE-");
    expect(await bySourceRef(pi, "m-1")).toBeUndefined();
  });

  it("refuses on the writing side an item whose Space is not open and public there", async () => {
    const { mac, pi } = await pair();
    pi.seal("AURORA BOOKING");
    await upsert(mac, { title: "Template", sourceRef: "t" });
    const [template] = shareableAgendaItems(await readAgenda(mac.port), new Set());
    const incoming = ["AURORA BOOKING", "Not open on the pi", "DESK V2", "CORE API WORKER"].map((spaceLabel, i) => ({
      ...template!,
      sourceRef: `in-${i}`,
      spaceLabel,
    }));
    const linked = [["AURORA BOOKING"], ["DESK V2", "Not open on the pi"]].map((linkedSpaceLabels, i) => ({
      ...template!,
      sourceRef: `link-${i}`,
      linkedSpaceLabels,
    }));
    const unstated = { ...template!, sourceRef: "no-list", linkedSpaceLabels: undefined as unknown as string[] };
    const spaces = pi.server.getSnapshot().spaces;
    const withheld = new Set([spaceKey("CORE API WORKER")]);
    const result = await applyAgenda(pi.port, [...incoming, ...linked, unstated], spaces, withheld);
    expect(result.skipped).toBe(6);
    expect(Object.keys(result.written)).toEqual(["in-2"]);
    expect((await bySourceRef(pi, "in-2"))?.spaceLabel).toBe("DESK V2");
  });

  it("rebuilds Space links by label, so sealing that Space also hides the copy", async () => {
    const { mac, pi, sync } = await pair();
    await upsert(mac, { title: "Linked", sourceRef: "l-1", links: [{ kind: "space", target: "DESK V2" }] });
    expect(await sync()).toEqual({ pulled: 0, pushed: 1, skipped: 0 });
    const copy = (await bySourceRef(pi, "l-1"))!;
    expect(copy.links.map((l) => [l.kind, l.label])).toEqual([["space", "DESK V2"]]);
    pi.seal("DESK V2");
    expect((await bySourceRef(pi, "l-1"))?.local).toBe(true);
    expect(await sync()).toEqual({ pulled: 0, pushed: 0, skipped: 0 });
  });

  it.each([
    ["an assignment", { space: "DESK V2" }],
    ["a link", { links: [{ kind: "space", target: "DESK V2" }] }],
  ])("syncs a change that only adds %s, so sealing the Space hides both copies", async (_name, tie) => {
    const { mac, pi, sync } = await pair();
    await upsert(mac, { title: "Task", sourceRef: "t-1" });
    await sync();
    await tick();
    await upsert(mac, { title: "Task", sourceRef: "t-1", ...tie });
    expect(await sync()).toEqual({ pulled: 0, pushed: 1, skipped: 0 });
    expect(await sync()).toEqual({ pulled: 0, pushed: 0, skipped: 0 });
    mac.seal("DESK V2");
    pi.seal("DESK V2");
    expect((await bySourceRef(mac, "t-1"))?.local).toBe(true);
    expect((await bySourceRef(pi, "t-1"))?.local).toBe(true);
  });

  it("settles on keeping a Space tie that one host removed", async () => {
    const { mac, pi, sync } = await pair();
    await upsert(mac, { title: "Task", sourceRef: "t-1", space: "DESK V2" });
    await sync();
    await tick();
    expect((await call(mac, "PATCH", "/api/agenda/items/t-1", { space: null })).status).toBe(200);
    expect((await bySourceRef(mac, "t-1"))?.spaceLabel).toBeNull();
    expect(await sync()).toEqual({ pulled: 0, pushed: 1, skipped: 0 });
    expect(await sync()).toEqual({ pulled: 1, pushed: 0, skipped: 0 });
    expect(await sync()).toEqual({ pulled: 0, pushed: 0, skipped: 0 });
    expect((await bySourceRef(mac, "t-1"))?.spaceLabel).toBe("DESK V2");
    expect((await bySourceRef(pi, "t-1"))?.spaceLabel).toBe("DESK V2");
  });

  it("withholds a closed Space whose newest record is private", async () => {
    const { mac } = await pair();
    const key = spaceKey("CLOSED PRIVATE");
    const record = { id: "r1", text: "x", at: "2026-12-26T10:00:00.000Z", local: true };
    fs.mkdirSync(path.join(mac.stateDir, "feeds"), { recursive: true });
    fs.writeFileSync(path.join(mac.stateDir, "feeds", `${key}.jsonl`), `${JSON.stringify(record)}\n`);
    const gate = await readAgendaGate({ stateDir: mac.stateDir, port: mac.port, excludeSpaces: [] });
    expect([...gate.withheld]).toContain(key);
  });

  it("moves nothing when the other side does not say which Spaces are private", async () => {
    const { mac, pi } = await pair();
    await upsert(mac, { title: "Task", sourceRef: "t-1" });
    const ctx = { stateDir: pi.stateDir, port: pi.port, excludeSpaces: [] };
    const bare = { op: "agenda-export" } as unknown as PeerRequest;
    await expect(handlePeerRequest(bare, ctx)).rejects.toThrow(/which Spaces are private/);
    const silent: Peer = async () => ({ ok: true, v: 1 });
    const here = { stateDir: mac.stateDir, port: mac.port, excludeSpaces: [], peer: silent, dryRun: false };
    for (const feeds of [true, false]) {
      await expect(runSync({ ...here, feeds, agenda: !feeds })).rejects.toThrow(/which Spaces are private/);
    }
  });

  it("syncs no Agenda items while Herdr is offline on either host", async () => {
    const { mac, pi, sync } = await pair();
    await upsert(mac, { title: "Task", sourceRef: "t-1" });
    pi.setHerdrOnline(false);
    await expect(sync()).rejects.toThrow(/Herdr is offline/);
    pi.setHerdrOnline(true);
    mac.setHerdrOnline(false);
    await expect(sync()).rejects.toThrow(/Herdr is offline/);
    expect(await bySourceRef(pi, "t-1")).toBeUndefined();
  });

  it("merges three ways, falling back to the newer edit only when both sides changed", () => {
    const item = (title: string, updatedAt: string): SharedAgendaItem => ({
      sourceRef: "r",
      parentRef: null,
      title,
      subtitle: null,
      detailsMarkdown: null,
      status: "open",
      horizon: "today",
      priority: "normal",
      rank: 0,
      curator: null,
      links: [],
      spaceLabel: null,
      linkedSpaceLabels: [],
      byPerson: false,
      updatedAt,
    });
    const old = item("old", "2026-12-26T10:00:00.000Z");
    const changed = item("changed", "2026-12-26T09:00:00.000Z");
    const later = item("later", "2026-12-26T11:00:00.000Z");
    const last = { r: contentHash(old) };
    expect(planAgendaSync([old], [changed], last).toMine).toEqual([changed]);
    expect(planAgendaSync([changed], [old], last).toTheirs).toEqual([changed]);
    expect(planAgendaSync([changed], [later], last).toMine).toEqual([later]);
    expect(planAgendaSync([later], [changed], {}).toTheirs).toEqual([later]);
    expect(planAgendaSync([old], [], last)).toEqual({ toMine: [], toTheirs: [], same: {} });
  });
});
