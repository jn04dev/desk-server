import { DatabaseSync } from "node:sqlite";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { DeskSnapshot, type Space } from "@desk-v2/schema";
import {
  applySnapshotDelta,
  buildDemoFixture,
  computeSnapshotDelta,
  createSpaceGroups,
  redactSpaceGroupsForRemote,
  resolveSpaceGroupsConfig,
  suggestGroup,
  type SpaceGroupsConfig,
} from "@desk-v2/server";
import { DAY, T0, pane, space } from "./support/inboxKit.js";

const CONFIG: SpaceGroupsConfig = {
  autoAssign: true,
  categories: [
    { name: "Orchard", match: ["orc", "apple trees"] },
    { name: "Shop Floor", match: ["shop", "till 20"] },
    { name: "Desk", match: [] },
  ],
};

const named = (workspaceId: string, label: string, over: Partial<Space> = {}): Space =>
  space({ workspaceId, spaceKey: `key-${label.toLowerCase()}`, label, ...over });
const sealed = (workspaceId: string, label: string) =>
  named(workspaceId, label, { local: true, panes: [pane({ paneId: `${workspaceId}:p1`, workspaceId, local: true })] });

function kit(config: SpaceGroupsConfig = CONFIG) {
  const db = new DatabaseSync(":memory:");
  let now = T0;
  const start = () => createSpaceGroups({ db, config, clock: () => now });
  const groups = start();
  const groupOf = (s: Space, from = groups) => {
    const { groups: all, assignments } = from.getSummary();
    const place = assignments.find((a) => a.workspaceId === s.workspaceId);
    return place ? { group: all.find((g) => g.id === place.groupId)?.name ?? null, by: place.assignedBy } : undefined;
  };
  const create = (name: string, over: Parameters<typeof groups.create>[1] = {}) => {
    const made = groups.create(name, over);
    if (!made.ok) throw new Error(made.reason);
    return made.group;
  };
  return { groups, restart: start, tick: (ms: number) => (now += ms), groupOf, create, names: () => groups.getSummary().groups.map((g) => g.name) };
}

describe("a person's choice always wins", () => {
  it("never lets an agent move a Space that a person placed, by id, by name, by reset or by itself", () => {
    const k = kit();
    const a = named("w1", "ORC PICKING");
    const [mine, other] = [k.create("Mine"), k.create("Other")];
    k.groups.assign(a, mine.id, "user");
    expect(k.groups.assign(a, other.id, "agent")).toEqual({ ok: false, reason: "kept" });
    expect(k.groups.assign(a, null, "agent")).toEqual({ ok: false, reason: "kept" });
    expect(k.groups.assignByName(a, "Brand New")).toEqual({ ok: false, reason: "kept" });
    expect(k.groups.reset(a, "agent")).toEqual({ ok: false, reason: "kept" });
    k.groups.observe([a]);
    expect(k.groupOf(a)).toEqual({ group: "Mine", by: "user" });
    expect(k.names()).toEqual(["Mine", "Other"]);
    // The choice is as strong after a restart.
    const again = k.restart();
    expect(again.assign(a, other.id, "agent")).toEqual({ ok: false, reason: "kept" });
  });

  it("keeps a Space that a person took out of its group out of every group", () => {
    const k = kit();
    const a = named("w1", "ORC PICKING");
    k.groups.observe([a]);
    expect(k.groupOf(a)).toEqual({ group: "Orchard", by: "agent" });
    k.groups.assign(a, null, "user");
    k.groups.observe([a]);
    expect(k.groupOf(a)).toEqual({ group: null, by: "user" });
    expect(k.groups.assignByName(a, "Orchard")).toEqual({ ok: false, reason: "kept" });
  });

  it("lets agents choose again after a person resets the Space or deletes the group", () => {
    const k = kit();
    const a = named("w1", "ORC PICKING");
    const mine = k.create("Mine");
    k.groups.assign(a, mine.id, "user");
    expect(k.groups.reset(a, "user").ok).toBe(true);
    expect(k.groupOf(a)).toEqual({ group: "Orchard", by: "agent" });
    k.groups.assign(a, mine.id, "user");
    k.groups.remove(mine.id);
    expect(k.groups.assignByName(a, "Orchard").ok).toBe(true);
  });

  it("lets a person overrule an agent, and an agent overrule an agent", () => {
    const k = kit();
    const a = named("w1", "SOMETHING");
    expect(k.groups.assignByName(a, "First")).toMatchObject({ ok: true });
    expect(k.groups.assignByName(a, "Second")).toMatchObject({ ok: true });
    expect(k.groupOf(a)).toEqual({ group: "Second", by: "agent" });
    k.groups.assign(a, null, "user");
    expect(k.groupOf(a)).toEqual({ group: null, by: "user" });
  });
});

describe("groups", () => {
  it("creates, renames, moves and keeps them over a restart", () => {
    const k = kit();
    const [a, b, c] = [k.create("A"), k.create("B"), k.create("C")];
    expect(k.groups.update(c.id, { beforeId: a.id }).ok).toBe(true);
    expect(k.names()).toEqual(["C", "A", "B"]);
    expect(k.groups.update(c.id, { beforeId: null }).ok).toBe(true);
    expect(k.groups.update(b.id, { beforeId: a.id }).ok).toBe(true);
    expect(k.groups.update(b.id, { beforeId: "gone" })).toEqual({ ok: false, reason: "missing" });
    expect(k.groups.update(a.id, { name: "Alpha" })).toMatchObject({ ok: true, group: { name: "Alpha" } });
    expect(k.names()).toEqual(["B", "Alpha", "C"]);
    expect(k.restart().getSummary().groups).toEqual(k.groups.getSummary().groups);
  });

  it("renames and moves in one step, or does neither", () => {
    const k = kit();
    const [a, b] = [k.create("A"), k.create("B")];
    expect(k.groups.update(b.id, { name: "Beta", beforeId: "gone" })).toEqual({ ok: false, reason: "missing" });
    expect(k.groups.update(b.id, { name: "A", beforeId: a.id })).toEqual({ ok: false, reason: "taken" });
    expect(k.names()).toEqual(["A", "B"]);
    expect(k.groups.update(b.id, { name: "Beta", beforeId: a.id })).toMatchObject({ ok: true, group: { id: b.id, name: "Beta" } });
    expect(k.names()).toEqual(["Beta", "A"]);
  });

  it("cleans a name, and refuses an empty one, a long one and one that is taken", () => {
    const k = kit();
    expect(k.create("  Two \n words\u202e ").name).toBe("Two words");
    expect(k.groups.create("two-WORDS")).toEqual({ ok: false, reason: "taken" });
    for (const bad of ["", "  ", "x".repeat(41), "a\u001bb"]) {
      expect(k.groups.create(bad)).toEqual({ ok: false, reason: "invalid" });
    }
    const other = k.create("Other");
    expect(k.groups.update(other.id, { name: "Two Words" })).toEqual({ ok: false, reason: "taken" });
    expect(k.groups.update(other.id, { name: "OTHER" }).ok).toBe(true);
    // Names without letters are names as well, and are not all the same one.
    k.create("🌳");
    expect(k.groups.create("🍎").ok).toBe(true);
  });

  it("ungroups the Spaces of a deleted group, and does not bring that group back by itself", () => {
    const k = kit();
    const [a, b, c] = [named("w1", "ORC PICKING"), named("w2", "ORC PRUNING"), named("w3", "UNRELATED")];
    k.groups.observe([a, b, c]);
    const [orchard] = k.groups.getSummary().groups;
    k.groups.assign(c, orchard!.id, "user");
    k.groups.remove(orchard!.id);
    expect(k.names()).toEqual([]);
    const late = named("w4", "ORC NEW");
    k.groups.observe([a, b, c, late]);
    expect(k.names()).toEqual([]);
    for (const s of [a, b, c]) expect(k.groupOf(s)).toEqual({ group: null, by: "agent" });
    expect(k.groups.assignByName(a, "Orchard")).toEqual({ ok: false, reason: "deleted" });
    // The person may, and from then on it works as before.
    k.create("Orchard");
    k.groups.observe([a, b, c, late]);
    expect(k.groupOf(late)).toEqual({ group: "Orchard", by: "agent" });
  });

  it("does not bring a deleted category back under its old name after a person renamed it", () => {
    const k = kit();
    const a = named("w1", "ORC PICKING");
    k.groups.observe([a]);
    const [orchard] = k.groups.getSummary().groups;
    k.groups.update(orchard!.id, { name: "Fruit" });
    const b = named("w2", "ORC PRUNING");
    k.groups.observe([a, b]);
    expect(k.groupOf(b)).toEqual({ group: "Fruit", by: "agent" });
    k.groups.remove(orchard!.id);
    k.groups.observe([a, b, named("w3", "ORC AGAIN")]);
    expect(k.names()).toEqual([]);
  });
});

describe("which Space a choice belongs to", () => {
  it("follows a rename, and finds a Space again that was closed and opened under the same name", () => {
    const k = kit();
    const mine = k.create("Mine");
    const a = named("w1", "BLUE");
    k.groups.observe([a]);
    k.groups.assign(a, mine.id, "user");
    const renamed = named("w1", "GREEN");
    k.groups.observe([renamed]);
    expect(k.groupOf(renamed)).toEqual({ group: "Mine", by: "user" });
    k.groups.observe([named("w2", "OTHER")]);
    expect(k.groupOf(renamed)).toBeUndefined();
    k.tick(3 * DAY);
    const reopened = named("w7", "GREEN");
    k.groups.observe([reopened]);
    expect(k.groupOf(reopened)).toEqual({ group: "Mine", by: "user" });
  });

  it("does not mix up Spaces when Herdr deals out its ids again", () => {
    const k = kit();
    const mine = k.create("Mine");
    const [a, b] = [named("w1", "BLUE"), named("w2", "RED")];
    k.groups.observe([a, b]);
    k.groups.assign(a, mine.id, "user");
    const [red, blue] = [named("w1", "RED"), named("w2", "BLUE")];
    k.groups.observe([red, blue]);
    expect(k.groupOf(blue)).toEqual({ group: "Mine", by: "user" });
    expect(k.groupOf(red)).toBeUndefined();
    // A new Space that got the id of a closed one starts without its choice.
    k.groups.observe([red]);
    k.groups.observe([red, named("w2", "NEW")]);
    expect(k.groupOf(named("w2", "NEW"))).toBeUndefined();
  });

  it("forgets a Space that stayed closed for months, and nothing after one empty read", () => {
    const k = kit();
    const mine = k.create("Mine");
    const [a, b] = [named("w1", "BLUE"), named("w2", "RED")];
    k.groups.observe([a, b]);
    k.groups.assign(a, mine.id, "user");
    k.groups.observe([]);
    expect(k.groupOf(a)).toEqual({ group: "Mine", by: "user" });
    k.groups.observe([b]);
    k.tick(100 * DAY);
    k.groups.observe([b]);
    k.groups.observe([a, b]);
    expect(k.groupOf(a)).toBeUndefined();
  });
});

describe("sorting Spaces by itself", () => {
  const known = (name: string, createdBy: "user" | "agent" = "user", category: string | null = null) => ({ id: name, name, createdBy, category });
  const pick = (label: string, folder: string | null, groups: ReturnType<typeof known>[] = []) =>
    suggestGroup({ label, folder }, groups, CONFIG.categories);

  it.each<[string, string, string | null, ReturnType<typeof known>[], unknown]>([
    ["a category word in the title", "ORC PICKING", null, [], { category: "Orchard" }],
    ["a category word in the folder", "MONDAY", "/x/apple-trees-server", [], { category: "Orchard" }],
    ["digits next to letters", "TILL20 REFUNDS", null, [], { category: "Shop Floor" }],
    ["the title before the folder", "SHOP SIGN", "/x/orc-tools", [], { category: "Shop Floor" }],
    ["the word that comes first", "ORC SHOP", null, [], { category: "Orchard" }],
    ["a person's group before a category", "ORC HARVEST PLAN", null, [known("Harvest")], { groupId: "Harvest" }],
    ["a person's group in the folder before a category in the title", "ORC PLAN", "/x/harvest", [known("Harvest")], { groupId: "Harvest" }],
    ["the longer of two names at one place", "HARVEST TEAM", null, [known("Harvest"), known("Harvest Team")], { groupId: "Harvest Team" }],
    ["the group a category already has", "ORC PICKING", null, [known("Fruit", "agent", "orchard")], { groupId: "Fruit" }],
    ["accents and case", "ÓRC", null, [], { category: "Orchard" }],
    ["no part of a word", "ORCHESTRA", null, [], null],
    ["no parent folder", "MONDAY", "/orc/elsewhere", [], null],
    ["nothing it knows", "MONDAY", null, [known("Harvest")], null],
  ])("goes by %s", (_name, label, folder, groups, expected) => {
    expect(pick(label, folder, groups)).toEqual(expected);
  });

  it("gives the same answer whatever the order of the Spaces, and leaves ATHENA alone", () => {
    const spaces = [named("w1", "SHOP A"), named("w2", "ORC A"), named("w3", "DESK A"), named("w0", "DESK", { isAthena: true })];
    const run = (list: Space[]) => {
      const k = kit();
      k.groups.observe(list);
      k.groups.observe(list);
      return spaces.map((s) => k.groupOf(s));
    };
    expect(run(spaces)).toEqual(run([...spaces].reverse()));
    expect(run(spaces)).toEqual([
      { group: "Shop Floor", by: "agent" },
      { group: "Orchard", by: "agent" },
      { group: "Desk", by: "agent" },
      undefined,
    ]);
  });

  it("puts a Space nobody placed into a group that a person makes later", () => {
    const k = kit();
    const a = named("w1", "HARVEST PLAN");
    k.groups.observe([a]);
    expect(k.groupOf(a)).toBeUndefined();
    k.create("Harvest");
    k.groups.observe([a]);
    expect(k.groupOf(a)).toEqual({ group: "Harvest", by: "agent" });
  });

  it("can be switched off", () => {
    const k = kit({ ...CONFIG, autoAssign: false });
    k.groups.observe([named("w1", "ORC PICKING")]);
    expect(k.groups.getSummary()).toMatchObject({ groups: [], assignments: [] });
  });

  it("reads its settings, and refuses wrong ones", () => {
    const read = (spaceGroups: unknown) => Effect.runSyncExit(resolveSpaceGroupsConfig({ spaceGroups }));
    expect(read(undefined)).toMatchObject({ _tag: "Success", value: { autoAssign: true } });
    expect(read({ autoAssign: false, categories: [{ name: "Orchard", match: ["orc"] }, { name: "Desk" }] })).toMatchObject({
      value: { autoAssign: false, categories: [{ name: "Orchard", match: ["orc"] }, { name: "Desk", match: [] }] },
    });
    for (const bad of [[], { autoAssign: 1 }, { categories: "x" }, { categories: [{ match: [] }] }, { categories: [{ name: "A", match: [1] }] }, { categories: [{ name: "x".repeat(41) }] }, { categories: [{ name: "a\u001bb" }] }]) {
      expect(read(bad)._tag).toBe("Failure");
    }
  });
});

describe("what a locked phone sees", () => {
  const view = (k: ReturnType<typeof kit>, publicIds: string[]) =>
    redactSpaceGroupsForRemote(k.groups.getSummary(), new Set(publicIds), false)!;

  it("hides private Spaces, and a group that holds only private ones", () => {
    const k = kit();
    const [open, secret] = [named("w1", "OPEN"), sealed("w2", "SECRET")];
    const [shared, hidden] = [k.create("Shared"), k.create("Clinic")];
    k.groups.assign(open, shared.id, "user");
    k.groups.assign(secret, shared.id, "user");
    k.groups.assign(sealed("w3", "SECRET 2"), hidden.id, "user");
    const seen = view(k, ["w1"]);
    expect(seen.groups.map((g) => g.name)).toEqual(["Shared"]);
    expect(seen.assignments.map((a) => a.workspaceId)).toEqual(["w1"]);
    expect(JSON.stringify(seen)).not.toMatch(/Clinic|w2|w3|secret/i);
    expect(redactSpaceGroupsForRemote(k.groups.getSummary(), new Set(["w1"]), true)).toEqual(k.groups.getSummary());
  });

  it("hides an empty group made on an unlocked device, and shows one made on the locked phone itself", () => {
    const k = kit();
    k.create("Clinic");
    const mine = k.create("From Phone", { lockedTo: new Set() });
    expect(view(k, []).groups.map((g) => g.name)).toEqual(["From Phone"]);
    // Renamed where private things are open: the new name was not typed on the phone.
    k.groups.update(mine.id, { name: "Clinic B" });
    expect(view(k, []).groups).toEqual([]);
  });

  it("never shows a name that was made for a private Space, not even with a public Space in it", () => {
    const k = kit();
    const [secret, open] = [sealed("w1", "SECRET"), named("w2", "OPEN")];
    const made = k.create("Nightshade", { space: secret });
    k.groups.assign(open, made.id, "user");
    expect(k.groupOf(secret)).toEqual({ group: "Nightshade", by: "user" });
    expect(view(k, ["w2"])).toMatchObject({ groups: [], assignments: [] });
    k.groups.update(made.id, { name: "Nightshade 2" });
    expect(view(k, ["w2"]).groups).toEqual([]);
  });

  it("hides the name as soon as the Space it was made for turns private", () => {
    const k = kit();
    const a = named("w1", "ALPHA");
    k.groups.observe([a]);
    k.groups.assignByName(a, "Nightshade");
    const open = named("w2", "OPEN");
    k.groups.assign(open, k.groups.getSummary().groups[0]!.id, "user");
    expect(view(k, ["w1", "w2"]).groups).toHaveLength(1);
    k.groups.observe([sealed("w1", "ALPHA"), open]);
    expect(view(k, ["w2"]).groups).toEqual([]);
    k.groups.observe([a, open]);
    expect(view(k, ["w1", "w2"]).groups).toEqual([]);
  });

  it("never makes a group for a private Space by itself, but uses one that exists", () => {
    const k = kit();
    const secret = sealed("w1", "ORC PRIVATE");
    k.groups.observe([secret]);
    expect(k.names()).toEqual([]);
    k.groups.observe([secret, named("w2", "ORC PUBLIC")]);
    k.groups.observe([secret, named("w2", "ORC PUBLIC")]);
    expect(k.groupOf(secret)).toEqual({ group: "Orchard", by: "agent" });
  });

  it("never shows the new name of a hidden group because Desk sorted a public Space into it", () => {
    const k = kit();
    const [secret, open] = [sealed("w1", "SECRET"), named("w2", "ORC OPEN")];
    k.groups.observe([secret, open]);
    const [orchard] = k.groups.getSummary().groups;
    k.groups.assign(secret, orchard!.id, "user");
    k.groups.assign(open, null, "user");
    k.groups.update(orchard!.id, { name: "Nightshade" });
    const late = named("w3", "ORC LATER");
    k.groups.observe([secret, open, late]);
    expect(k.groups.reset(open, "user").ok).toBe(true);
    expect(view(k, ["w2", "w3"]).groups).toEqual([]);
    expect(k.names()).toEqual(["Nightshade"]);
    // Once a person puts a public Space there, the name is no secret and sorting goes on.
    k.groups.assign(open, orchard!.id, "user");
    k.groups.observe([secret, open, late]);
    expect(k.groupOf(late)).toEqual({ group: "Nightshade", by: "agent" });
  });

  it("takes the group a locked phone can see when an agent names one of two, and never opens the hidden one", () => {
    const k = kit();
    const [secret, a, b] = [sealed("w1", "SECRET"), named("w2", "A"), named("w3", "B")];
    k.create("Clinic", { space: secret });
    // Only the hidden one is there: the Space goes there, and the phone learns nothing of it.
    expect(k.groups.assignByName(a, "Clinic")).toMatchObject({ ok: true, group: { privacy: "private" } });
    expect(k.names()).toEqual(["Clinic"]);
    expect(view(k, ["w2", "w3"])).toMatchObject({ groups: [], assignments: [] });
    k.create("Clinic", { lockedTo: new Set(["w2", "w3"]) });
    expect(k.groups.assignByName(b, "Clinic")).toMatchObject({ ok: true, group: { privacy: "public" } });
    expect(view(k, ["w2", "w3"]).assignments.map((p) => p.workspaceId)).toEqual(["w3"]);
  });

  it("lets a locked phone delete a group without touching the private Spaces in it", () => {
    const k = kit();
    const [open, secret] = [named("w1", "ORC OPEN"), sealed("w2", "SECRET")];
    k.groups.observe([open, secret]);
    const [group] = k.groups.getSummary().groups;
    k.groups.assign(secret, group!.id, "user");
    k.groups.remove(group!.id, new Set(["w1"]));
    expect(k.groupOf(open)).toEqual({ group: null, by: "agent" });
    expect(k.groupOf(secret)).toEqual({ group: "Orchard", by: "user" });
    expect(view(k, ["w1"])).toMatchObject({ groups: [] });
    expect(k.groups.assignByName(open, "Orchard")).toEqual({ ok: false, reason: "deleted" });
    // What is new and public does not fall into the group the phone deleted.
    k.groups.observe([open, secret, named("w3", "ORC LATER")]);
    expect(k.groupOf(named("w3", "ORC LATER"))).toBeUndefined();
  });
});

describe("snapshot", () => {
  it("sends the groups in a delta, keeps them when nothing changed, and clears them", () => {
    const k = kit();
    k.create("Mine");
    const base = buildDemoFixture();
    const next = { ...base, spaceGroups: k.groups.getSummary() };
    const { delta } = computeSnapshotDelta(base, next, { baseSeq: 1, seq: 2 });
    const applied = applySnapshotDelta(base, delta!);
    expect(applied.spaceGroups).toMatchObject({ groups: [{ name: "Mine" }] });
    const wire = Schema.decodeUnknownSync(DeskSnapshot.pick("spaceGroups"))(JSON.parse(JSON.stringify(applied)));
    expect(wire).toEqual({ spaceGroups: next.spaceGroups });
    const same = computeSnapshotDelta(next, { ...next, generatedAt: 1 }, { baseSeq: 2, seq: 3 }).delta;
    expect(same ?? {}).not.toHaveProperty("spaceGroups");
    const cleared = computeSnapshotDelta(next, { ...next, spaceGroups: null }, { baseSeq: 2, seq: 3 }).delta;
    expect(applySnapshotDelta(next, cleared!).spaceGroups).toBeNull();
  });
});
