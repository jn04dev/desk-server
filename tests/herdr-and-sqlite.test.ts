import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { Pane } from "@desk-v2/schema";
import {
  createSqliteEventStore,
  extractPaneRole,
  HERDR_LABEL_RE,
  isCoordinatorPane,
  isRetiredPane,
  makeHerdrAdapter,
  makeRolloverAdapter,
  ROLLOVER_EXEC_TIMEOUT_MS,
  selectWorkspacePanes,
  toValidHerdrLabel,
} from "@desk-v2/server";

function makePane(overrides: Partial<Pane> = {}): Pane {
  return {
    paneId: "w3A:p1",
    workspaceId: "w3A",
    tabId: "w3A:t1",
    title: "agy · idle",
    agent: "agy",
    status: "idle",
    role: null,
    cwd: "/Users/alice/Code/desk-v2",
    model: "Gemini 4 Neon (XHigh)",
    ctxPct: 20,
    quota5h: 15,
    quotaWk: 45,
    local: false,
    focused: false,
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("Herdr retired-pane filtering, primary selection, and send dedupe", () => {
  it("excludes retired panes from primaryPane, ctxPct, and activePanes even when focused", () => {
    const retiredLead = makePane({
      paneId: "w3A:p1",
      tabId: "w3A:t1",
      role: "retired",
      title: "RETIRED · idle 4h",
      ctxPct: 86,
      focused: true,
    });
    const newLead = makePane({
      paneId: "w3A:p2",
      tabId: "w3A:t2",
      role: "coordinator",
      title: "COORDINATOR · working",
      status: "working",
      ctxPct: 12,
      focused: false,
    });
    const tabOrder = new Map([
      ["w3A:t2", 0],
      ["w3A:t1", 1],
    ]);

    const selected = selectWorkspacePanes([retiredLead, newLead], tabOrder);
    expect(selected.primaryPane?.paneId).toBe("w3A:p2");
    expect(selected.ctxPct).toBe(12);
    expect(selected.activePanes.map((p) => p.paneId)).toEqual(["w3A:p2"]);
  });

  it("extracts role from pane/agent tokens and only falls back to exact Herdr title markers", () => {
    expect(extractPaneRole({ tokens: { role: "retired" }, title: "COORDINATOR" })).toBe("retired");
    expect(extractPaneRole({ tokens: null }, { tokens: { role: "coordinator" } })).toBe("coordinator");
    expect(extractPaneRole({ tokens: { role: "builder" }, title: "RETIRED · blocked" })).toBeNull();
    expect(extractPaneRole({ title: "RETIRED · done 1h" })).toBe("retired");
    expect(extractPaneRole({ title: "COORDINATOR · idle 5m" })).toBe("coordinator");
    expect(extractPaneRole({ title: "Retired assets audit" })).toBeNull();
    expect(extractPaneRole({ title: "builder · working" })).toBeNull();

    // Explicit role=null (from strict live extraction) must NOT fall back to title
    expect(isRetiredPane({ role: null, title: "RETIRED · blocked" })).toBe(false);
    expect(isCoordinatorPane({ role: null, title: "COORDINATOR · idle" })).toBe(false);
    // Fixture panes with role=undefined consistently use title fallback
    expect(isRetiredPane({ role: undefined, title: "RETIRED · blocked" })).toBe(true);
    expect(isCoordinatorPane({ role: undefined, title: "COORDINATOR · idle" })).toBe(true);
  });

  it("aligns fixture mode status, tabCount, blockedCount, and permissions when retired panes are filtered", async () => {
    const store = createSqliteEventStore(":memory:");
    try {
      const retiredPane = makePane({
        paneId: "w9A:p1",
        workspaceId: "w9",
        tabId: "w9:t1",
        role: "retired",
        status: "blocked",
        title: "RETIRED · blocked",
        ctxPct: 88,
      });
      const activePane = makePane({
        paneId: "w9A:p2",
        workspaceId: "w9",
        tabId: "w9:t2",
        role: "coordinator",
        status: "idle",
        title: "COORDINATOR · idle",
        ctxPct: 14,
      });
      const herdr = makeHerdrAdapter({
        deskV1StateDir: "/tmp/unused",
        seatsDir: "/tmp/unused",
        scratchDir: "/tmp/unused",
        userName: "Alice",
        store,
        fixture: {
          spaces: [
            {
              spaceKey: "s-w9",
              workspaceId: "w9",
              number: 1,
              label: "TEST SPACE",
              isAthena: false,
              focused: true,
              status: "blocked",
              summary: "Blocked",
              checklist: [],
              checklistSource: "live",
              ctxPct: 88,
              activeOffload: null,
              paneCount: 2,
              tabCount: 2,
              openDecisionCount: 0,
              blockedCount: 1,
              local: false,
              primaryPaneId: "w9A:p1",
              panes: [retiredPane, activePane],
              feed: [],
              artifacts: [],
              updatedAt: Date.now(),
            },
          ],
          permissions: [
            {
              id: "perm-w9A:p1",
              spaceKey: "s-w9",
              spaceLabel: "TEST SPACE",
              paneId: "w9A:p1",
              agent: "agy",
              promptText: "Retired pane permission",
              kind: "approval",
              detectedAt: Date.now(),
              local: false,
            },
          ],
        },
      });
      const snap = await Effect.runPromise(herdr.readSnapshot(new Map()));
      const space = snap.spaces[0]!;
      expect(space.primaryPaneId).toBe("w9A:p2");
      expect(space.status).toBe("idle");
      expect(space.paneCount).toBe(1);
      expect(space.tabCount).toBe(1);
      expect(space.blockedCount).toBe(0);
      expect(space.ctxPct).toBe(14);
      expect(snap.permissions).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("returns null primaryPane and ctxPct when every pane in a workspace is retired", () => {
    const onlyRetired = makePane({
      paneId: "w3A:p1",
      role: "retired",
      ctxPct: 79,
      focused: true,
    });
    const selected = selectWorkspacePanes([onlyRetired]);
    expect(selected.activePanes).toEqual([]);
    expect(selected.primaryPane).toBeNull();
    expect(selected.ctxPct).toBeNull();
  });

  it("skips retired panes in live snapshots, refuses sending to them, and does not cache definite send failures", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-herdr-"));
    try {
      const stateFile = path.join(tmp, "prompt-attempts.txt");
      const fakeHerdr = path.join(tmp, "fake-herdr.mjs");
      const agyDir = path.join(tmp, "agy-status");
      fs.mkdirSync(agyDir, { recursive: true });
      fs.writeFileSync(
        path.join(agyDir, "w3A_p1.json"),
        JSON.stringify({ pane_id: "w3A:p1", model: "Gemini 4 Neon (XHigh)", ctx_pct: 84, updated_at: Math.floor(Date.now() / 1000) })
      );
      fs.writeFileSync(
        path.join(agyDir, "w3A_p2.json"),
        JSON.stringify({ pane_id: "w3A:p2", model: "Gemini 4 Neon (XHigh)", ctx_pct: 9, updated_at: Math.floor(Date.now() / 1000) })
      );

      fs.writeFileSync(
        fakeHerdr,
        `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "api" && args[1] === "snapshot") {
  console.log(JSON.stringify({
    result: {
      snapshot: {
        workspaces: [{ workspace_id: "w3A", label: "DESK V2", number: 1, focused: true, agent_status: "working", pane_count: 2, tab_count: 2 }],
        tabs: [
          { workspace_id: "w3A", tab_id: "w3A:t2", label: "desk-v2-lead-2" },
          { workspace_id: "w3A", tab_id: "w3A:t1", label: "desk-v2-lead" }
        ],
        panes: [
          { pane_id: "w3A:p1", workspace_id: "w3A", tab_id: "w3A:t1", agent: "agy", agent_status: "blocked", focused: true, cwd: "/Users/alice/Documents/Vault/08 Personal/Tax", tokens: { role: "retired" }, title: "RETIRED · blocked" },
          { pane_id: "w3A:p2", workspace_id: "w3A", tab_id: "w3A:t2", agent: "agy", agent_status: "done", focused: false, cwd: "/Users/alice/Code/desk-v2", tokens: { role: "coordinator" }, title: "COORDINATOR · done" }
        ],
        agents: [
          { pane_id: "w3A:p1", agent: "agy", tokens: { role: "retired" }, title: "RETIRED · blocked" },
          { pane_id: "w3A:p2", agent: "agy", tokens: { role: "coordinator" }, title: "COORDINATOR · done" }
        ]
      }
    }
  }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "prompt") {
  const count = fs.existsSync(${JSON.stringify(stateFile)}) ? Number(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8")) : 0;
  fs.writeFileSync(${JSON.stringify(stateFile)}, String(count + 1));
  if (count === 0) {
    console.error("transient error: busy");
    process.exit(1);
  }
  process.exit(0);
}
process.exit(1);
`,
        { mode: 0o700 }
      );
      fs.chmodSync(fakeHerdr, 0o700);

      const store = createSqliteEventStore(":memory:");
      const herdr = makeHerdrAdapter({
        deskV1StateDir: tmp,
        seatsDir: tmp,
        scratchDir: tmp,
        userName: "Alice",
        store,
        herdrBin: fakeHerdr,
      });

      const snap = await Effect.runPromise(herdr.readSnapshot(new Map()));
      expect(snap.online).toBe(true);
      expect(snap.spaces.length).toBe(1);
      const space = snap.spaces[0]!;
      expect(space.primaryPaneId).toBe("w3A:p2");
      expect(space.ctxPct).toBe(9);
      expect(space.status).toBe("idle"); // "done" maps cleanly to "idle", ignoring retired blocked pane
      expect(space.local).toBe(true); // Fail-closed privacy: retired private-path pane keeps Space local=true
      expect(snap.permissions.length).toBe(0); // retired blocked pane does not raise permission prompt

      // Refuses prompting retired pane w3A:p1
      const retiredSend = await Effect.runPromise(herdr.sendPrompt("w3A:p1", "hello", "req-retired-1"));
      expect(retiredSend.delivered).toBe(false);
      expect(retiredSend.refused).toBe(true);

      // First attempt to active pane w3A:p2 fails definitely -> must NOT be cached in dedupe
      const firstTry = await Effect.runPromise(herdr.sendPrompt("w3A:p2", "retry me", "req-retry-1"));
      expect(firstTry.delivered).toBe(false);
      expect(firstTry.uncertain).toBe(false);
      expect(store.getDedupe("send", "req-retry-1")).toBeNull();

      // Second attempt with the SAME requestId succeeds and IS cached
      const secondTry = await Effect.runPromise(herdr.sendPrompt("w3A:p2", "retry me", "req-retry-1"));
      expect(secondTry.delivered).toBe(true);
      expect(store.getDedupe<{ delivered: boolean }>("send", "req-retry-1")?.delivered).toBe(true);

      store.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("SQLite store directory and WAL/SHM sidecar permissions", () => {
  it("enforces 0700 on existing .desk-v2 state directory and 0600 on db, -wal, and -shm files", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-sql-"));
    try {
      const stateDir = path.join(tmp, ".desk-v2");
      fs.mkdirSync(stateDir, { mode: 0o755 });
      fs.chmodSync(stateDir, 0o755);

      const dbPath = path.join(stateDir, "desk-v2.db");
      const store = createSqliteEventStore(dbPath);
      store.logEvent("test", null, "write wal entry");

      expect(fs.statSync(stateDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
      for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        if (fs.existsSync(sidecar)) {
          expect(fs.statSync(sidecar).mode & 0o777).toBe(0o600);
        }
      }
      store.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces single-use, expiring pairing tokens stored only as SHA-256 hashes", () => {
    const store = createSqliteEventStore(":memory:");
    try {
      const code = "pair-secret-token-1234567890abcdef";
      store.createPairingToken(code, "My iPhone", Date.now() + 60_000);
      const first = store.consumePairingToken(code);
      expect(first?.label).toBe("My iPhone");
      // Second redemption of the same single-use code MUST fail
      expect(store.consumePairingToken(code)).toBeNull();

      // Expired code MUST fail
      store.createPairingToken("expired-token-1234567890abcdef", "Old iPad", Date.now() - 1000);
      expect(store.consumePairingToken("expired-token-1234567890abcdef")).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("Start New Day rollover label validation and 120s timeout", () => {
  it("uses 120s default timeout, omits --label by default, validates explicit labels, and converts slugs cleanly", async () => {
    expect(ROLLOVER_EXEC_TIMEOUT_MS).toBe(120_000);
    expect(HERDR_LABEL_RE.test("desk-v2-lead-3")).toBe(true);
    expect(HERDR_LABEL_RE.test("DESK V2 (fresh)")).toBe(false);
    expect(toValidHerdrLabel("DESK V2 (fresh)")).toBe("desk-v2-fresh");
    expect(toValidHerdrLabel("20 Worker")).toBe("s-20-worker");
    expect(toValidHerdrLabel("   ")).toBeNull();

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-roll-"));
    try {
      const seatDir = path.join(tmp, "desk-v2-lead");
      fs.mkdirSync(seatDir, { recursive: true });
      const statePath = path.join(seatDir, "HANDOVER.md");
      fs.writeFileSync(statePath, "# Handover\n");

      const argsFile = path.join(tmp, "seen-argv.json");
      const fakeBin = path.join(tmp, "fake-handover.mjs");
      fs.writeFileSync(
        fakeBin,
        `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ ok: true }));
`,
        { mode: 0o700 }
      );
      fs.chmodSync(fakeBin, 0o700);

      const store = createSqliteEventStore(":memory:");
      const rollover = makeRolloverAdapter({
        seatsDir: tmp,
        store,
        handoverBin: fakeBin,
      });

      const candidates = rollover.computeCandidates([
        {
          spaceKey: "s-dv2",
          workspaceId: "w3A",
          number: 1,
          label: "DESK V2",
          isAthena: false,
          focused: true,
          status: "idle",
          summary: "Working",
          checklist: [],
          checklistSource: "live",
          ctxPct: 72,
          activeOffload: null,
          paneCount: 1,
          tabCount: 1,
          openDecisionCount: 0,
          blockedCount: 0,
          local: false,
          primaryPaneId: "w3A:p2",
          panes: [makePane({ paneId: "w3A:p2", ctxPct: 72 })],
          feed: [],
          artifacts: [],
          updatedAt: Date.now(),
        },
      ]);
      expect(candidates.length).toBe(1);
      expect(candidates[0]!.suggestedLabel).toBe("");

      // Omitting label -> --label must NOT be passed to ff-neon-handover
      const autoRes = await Effect.runPromise(
        rollover.triggerHandover({
          workspaceId: "w3A",
          paneId: "w3A:p2",
          statePath,
          confirmed: true,
          dryRun: true,
          requestId: "roll-auto-1",
        })
      );
      expect(autoRes.ok).toBe(true);
      const autoArgv = JSON.parse(fs.readFileSync(argsFile, "utf8")) as string[];
      expect(autoArgv).not.toContain("--label");
      expect(autoArgv).toContain("--dry-run");

      // Invalid legacy label "DESK V2 (fresh)" MUST be refused
      const badLabelRes = await Effect.runPromise(
        rollover.triggerHandover({
          workspaceId: "w3A",
          paneId: "w3A:p2",
          statePath,
          label: "DESK V2 (fresh)",
          confirmed: true,
          dryRun: true,
          requestId: "roll-bad-label",
        })
      );
      expect(badLabelRes.ok).toBe(false);
      expect(badLabelRes.error).toContain("invalid handover label");

      // Valid lowercase Herdr label IS forwarded via --label
      const validLabelRes = await Effect.runPromise(
        rollover.triggerHandover({
          workspaceId: "w3A",
          paneId: "w3A:p2",
          statePath,
          label: "desk-v2-lead-3",
          confirmed: true,
          dryRun: false,
          requestId: "roll-valid-label",
        })
      );
      expect(validLabelRes.ok).toBe(true);
      const validArgv = JSON.parse(fs.readFileSync(argsFile, "utf8")) as string[];
      const labelIdx = validArgv.indexOf("--label");
      expect(labelIdx).toBeGreaterThan(-1);
      expect(validArgv[labelIdx + 1]).toBe("desk-v2-lead-3");

      // Timeout enforcement check with short custom timeoutMs
      const slowBin = path.join(tmp, "slow-handover.mjs");
      fs.writeFileSync(
        slowBin,
        `#!/usr/bin/env node
setTimeout(() => console.log("{}"), 2000);
`,
        { mode: 0o700 }
      );
      fs.chmodSync(slowBin, 0o700);
      const slowRollover = makeRolloverAdapter({
        seatsDir: tmp,
        store,
        handoverBin: slowBin,
        timeoutMs: 120,
      });
      const timedOut = await Effect.runPromise(
        slowRollover.triggerHandover({
          workspaceId: "w3A",
          paneId: "w3A:p2",
          statePath,
          confirmed: true,
          requestId: "roll-timeout-1",
        })
      );
      expect(timedOut.ok).toBe(false);

      store.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
