import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { spaceKey } from "../packages/server/src/privacy.js";
import {
  appendFeedRecords,
  planFeedSync,
  scanFeed,
  SYNC_WINDOW_ITEMS,
  toWireRecord,
} from "../packages/server/src/companion/feedSync.js";
import { handlePeerRequest, type Peer, type PeerRequest } from "../packages/server/src/companion/peer.js";
import { runSync } from "../packages/server/src/companion/sync.js";
import { startCompanionHost, type CompanionHost } from "./helpers/companionHost.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const OPEN = spaceKey("DESK V2");
const SEALED = spaceKey("AURORA BOOKING");
const EXCLUDED = spaceKey("Excluded Thing");
const CLOSED_PRIVATE = spaceKey("Closed Private Thing");

async function host(): Promise<CompanionHost> {
  const h = await startCompanionHost();
  cleanups.push(h.close);
  return h;
}

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 26, 10, 0, seconds)).toISOString();

function rec(id: string, text: string, seconds: number, extra: Record<string, unknown> = {}) {
  return { id, paneId: "w3A:p1", role: "assistant", text, at: at(seconds), local: false, _s: 1, ...extra };
}

const feedPath = (h: CompanionHost, key: string) => path.join(h.stateDir, "feeds", `${key}.jsonl`);

function writeFeed(h: CompanionHost, key: string, records: ReadonlyArray<object>): void {
  fs.mkdirSync(path.join(h.stateDir, "feeds"), { recursive: true });
  fs.appendFileSync(feedPath(h, key), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

const readFeed = (h: CompanionHost, key: string): string =>
  fs.existsSync(feedPath(h, key)) ? fs.readFileSync(feedPath(h, key), "utf8") : "";

/** An in-process companion that keeps the exact bytes that would cross SSH, in both directions. */
function wiredPeer(companion: CompanionHost, excludeSpaces: ReadonlyArray<string> = []) {
  const wire: string[] = [];
  const peer: Peer = async (request) => {
    const sent = JSON.stringify(request);
    wire.push(sent);
    const response = await handlePeerRequest(JSON.parse(sent) as PeerRequest, {
      stateDir: companion.stateDir,
      port: companion.port,
      excludeSpaces,
    });
    const received = JSON.stringify(response);
    wire.push(received);
    return JSON.parse(received);
  };
  return { peer, wire };
}

const sync = (mac: CompanionHost, peer: Peer, more: { dryRun?: boolean; excludeSpaces?: string[] } = {}) =>
  runSync({
    stateDir: mac.stateDir,
    port: mac.port,
    excludeSpaces: more.excludeSpaces ?? [],
    peer,
    dryRun: more.dryRun ?? false,
    feeds: true,
    agenda: false,
  });

describe("companion feed sync", () => {
  it("syncs public records both ways and never puts a private record on the wire or on the other host", async () => {
    const mac = await host();
    const pi = await host();
    mac.seal("AURORA BOOKING");

    writeFeed(mac, OPEN, [
      rec("a-1", "public from mac", 1),
      rec("a-secret", "PRIVATE-MAC-LOCAL", 2, { local: true }),
      { id: "a-legacy", role: "assistant", text: "PRIVATE-MAC-NOFLAG", at: at(3) },
      rec("a-string", "PRIVATE-MAC-STRINGFLAG", 4, { local: "false" }),
      // One private copy blocks the id for good, even when a longer copy claims to be public.
      rec("a-sticky", "PRIVATE-MAC-STICKY", 5, { local: true }),
      rec("a-sticky", "PRIVATE-MAC-STICKY and a longer public-looking copy", 6),
      rec("a-2", "newest public from mac", 7),
    ]);
    writeFeed(pi, OPEN, [rec("b-secret", "PRIVATE-PI-LOCAL", 8, { local: true }), rec("b-1", "public from pi", 9)]);
    writeFeed(mac, SEALED, [rec("s-1", "PRIVATE-SEALED-SPACE", 1)]);
    writeFeed(pi, SEALED, [rec("s-2", "PRIVATE-SEALED-SPACE-ON-PI", 2)]);
    writeFeed(mac, EXCLUDED, [rec("x-1", "PRIVATE-EXCLUDED-SPACE", 1)]);
    writeFeed(mac, CLOSED_PRIVATE, [rec("c-1", "PRIVATE-CLOSED-OLDER", 1), rec("c-2", "PRIVATE-CLOSED", 2, { local: true })]);

    const macBefore = readFeed(mac, OPEN);
    const piBefore = readFeed(pi, OPEN);
    const { peer, wire } = wiredPeer(pi);
    const report = await sync(mac, peer, { excludeSpaces: ["Excluded Thing"] });

    expect(report.feeds).toEqual({ pulled: 1, pushed: 2 });
    const everything = wire.join("\n");
    expect(everything).toContain("public from mac");
    expect(everything).not.toContain("PRIVATE-");
    expect(everything).not.toMatch(/"local":\s*true/);
    for (const id of ["a-secret", "a-legacy", "a-string", "a-sticky", "b-secret"]) expect(everything).not.toContain(id);

    // Append only: what was there is byte for byte unchanged.
    expect(readFeed(mac, OPEN).startsWith(macBefore)).toBe(true);
    expect(readFeed(pi, OPEN).startsWith(piBefore)).toBe(true);
    const added = readFeed(pi, OPEN).slice(piBefore.length);
    expect(added).toContain("public from mac");
    expect(added).toContain("newest public from mac");
    expect(added).not.toContain("PRIVATE-");
    expect(added).not.toContain('"_s"'); // the receiving server redacts again on read
    expect(readFeed(mac, OPEN).slice(macBefore.length)).toContain("public from pi");
    expect(readFeed(pi, EXCLUDED)).toBe("");
    expect(readFeed(pi, CLOSED_PRIVATE)).toBe("");
    expect(readFeed(mac, SEALED)).not.toContain("ON-PI");

    const second = await sync(mac, peer, { excludeSpaces: ["Excluded Thing"] });
    expect(second.feeds).toEqual({ pulled: 0, pushed: 0 });
  });

  it("honours a Space that is sealed or excluded only on the companion", async () => {
    const mac = await host();
    const pi = await host();
    pi.seal("AURORA BOOKING");
    writeFeed(mac, SEALED, [rec("s-1", "mac side of a space the pi seals", 1)]);
    writeFeed(pi, SEALED, [rec("s-2", "PRIVATE-PI-SEALED", 2)]);
    writeFeed(mac, EXCLUDED, [rec("x-1", "mac side of a space the pi excludes", 1)]);
    const { peer, wire } = wiredPeer(pi, ["Excluded Thing"]);
    const report = await sync(mac, peer);
    expect(report.feeds).toEqual({ pulled: 0, pushed: 0 });
    expect(wire.join("\n")).not.toContain("PRIVATE-");
    expect(wire.join("\n")).not.toContain("mac side");
  });

  it("appends a longer copy of a record it already has", async () => {
    const mac = await host();
    const pi = await host();
    writeFeed(mac, OPEN, [rec("a-1", "partial", 1)]);
    const { peer } = wiredPeer(pi);
    await sync(mac, peer);
    writeFeed(mac, OPEN, [rec("a-1", "partial and now complete", 1)]);
    expect((await sync(mac, peer)).feeds).toEqual({ pulled: 0, pushed: 1 });
    expect(scanFeed(pi.stateDir, OPEN).records.get("a-1")?.text).toBe("partial and now complete");
  });

  it("writes nothing on a dry run", async () => {
    const mac = await host();
    const pi = await host();
    writeFeed(mac, OPEN, [rec("a-1", "from mac", 1)]);
    writeFeed(pi, OPEN, [rec("b-1", "from pi", 2)]);
    const macBefore = readFeed(mac, OPEN);
    const piBefore = readFeed(pi, OPEN);
    const report = await sync(mac, wiredPeer(pi).peer, { dryRun: true });
    expect(report.feeds).toEqual({ pulled: 1, pushed: 1 });
    expect(readFeed(mac, OPEN)).toBe(macBefore);
    expect(readFeed(pi, OPEN)).toBe(piBefore);
  });

  it("syncs nothing when Herdr is offline on either host", async () => {
    const mac = await host();
    const pi = await host();
    writeFeed(mac, OPEN, [rec("a-1", "from mac", 1)]);
    const { peer, wire } = wiredPeer(pi);
    mac.setHerdrOnline(false);
    await expect(sync(mac, peer)).rejects.toThrow(/Herdr is offline/);
    expect(wire).toHaveLength(0);
    mac.setHerdrOnline(true);
    pi.setHerdrOnline(false);
    await expect(sync(mac, peer)).rejects.toThrow(/Herdr is offline/);
    expect(readFeed(pi, OPEN)).toBe("");
  });

  it("refuses private, malformed and out-of-tree records on the writing side", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-append-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const none = new Set<string>();
    fs.mkdirSync(path.join(dir, "feeds"));
    const file = path.join(dir, "feeds", `${OPEN}.jsonl`);
    // A blocked id, and a last line with no newline yet.
    fs.writeFileSync(file, JSON.stringify(rec("blocked", "kept here", 1, { local: true })));

    const refused = [
      rec("blocked", "public copy of a private id", 2),
      rec("p", "private", 2, { local: true }),
      { id: "n", role: "assistant", text: "no flag", at: at(2) },
      rec("", "no id", 2),
      rec("bad-role", "x", 2, { role: "root" }),
      rec("bad-time", "x", 2, { at: "yesterday" }),
    ];
    expect(appendFeedRecords(dir, OPEN, refused, none)).toBe(0);
    expect(appendFeedRecords(dir, "../../escape", [rec("ok", "x", 1)], none)).toBe(0);
    expect(appendFeedRecords(dir, OPEN, [rec("ok", "x", 1)], new Set([OPEN]))).toBe(0);
    expect(appendFeedRecords(dir, OPEN, [rec("ok", "good", 3)], none)).toBe(1);
    const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { id: string });
    expect(lines.map((l) => l.id)).toEqual(["blocked", "ok"]);
  });

  it("keeps only the wire fields", () => {
    const wire = toWireRecord({ ...rec("a", "t", 1), cwd: "/Users/someone/secret", _s: 1 });
    expect(Object.keys(wire!).sort()).toEqual(["at", "id", "local", "paneId", "role", "text"]);
  });

  it("syncs only the newest records, so old history is never back-filled", async () => {
    const mac = await host();
    const pi = await host();
    const many = Array.from({ length: SYNC_WINDOW_ITEMS + 50 }, (_, i) => rec(`m-${i}`, `line ${i}`, i));
    writeFeed(mac, OPEN, many);
    const { peer } = wiredPeer(pi);
    expect((await sync(mac, peer)).feeds).toEqual({ pulled: 0, pushed: SYNC_WINDOW_ITEMS });
    const got = scanFeed(pi.stateDir, OPEN).records;
    expect(got.has("m-49")).toBe(false);
    expect(got.has("m-50")).toBe(true);
    expect((await sync(mac, peer)).feeds).toEqual({ pulled: 0, pushed: 0 });
  });

  it("never plans a private Space or a key that is not a Space key", () => {
    const entries = [["id", 3, 1]] as const;
    const plan = planFeedSync({ [OPEN]: entries, [SEALED]: entries, "../x": entries }, {}, new Set([SEALED]));
    expect(plan).toEqual({ pull: {}, push: { [OPEN]: ["id"] } });
  });
});
