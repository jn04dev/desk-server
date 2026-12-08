import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeAskJakeAdapter } from "../packages/server/src/adapters/askJake.js";
import { createSqliteEventStore } from "../packages/server/src/store/sqlite.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setupTempEnv(queueObj: unknown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-v2-askjake-"));
  tmpDirs.push(dir);
  const stateDir = path.join(dir, "desk-v1");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "queue.json"), JSON.stringify(queueObj), "utf8");
  const argvLog = path.join(dir, "argv.json");
  const stubBin = path.join(dir, "ask-jake-stub");
  fs.writeFileSync(
    stubBin,
    `#!/usr/bin/env node\nconst fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(
      argvLog
    )}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write("Recorded answer\\n");\n`,
    { mode: 0o755 }
  );
  const store = createSqliteEventStore(path.join(dir, "desk-v2.db"));
  return { stateDir, stubBin, argvLog, store };
}

describe("AskJakeAdapter answerDecision argv formatting", () => {
  it("passes --answer=<words> and -- <id> to ask-jake answer", async () => {
    const { stateDir, stubBin, argvLog, store } = setupTempEnv({
      decisions: [
        {
          id: "J-005",
          space: "SYSTEM ARCHITECTURE",
          boundary: "architecture",
          question: "Approve blueprint?",
          status: "open",
          yes_default: "Approve full blueprint",
        },
      ],
    });
    try {
      const adapter = makeAskJakeAdapter({ deskV1StateDir: stateDir, store, askJakeBin: stubBin });
      const res = await Effect.runPromise(adapter.answerDecision("J-005", "Yes go ahead", false, "req-1"));
      expect(res.recorded).toBe(true);
      const argv = JSON.parse(fs.readFileSync(argvLog, "utf8")) as string[];
      expect(argv).toEqual(["answer", "--answer=Yes go ahead", "--", "J-005"]);
    } finally {
      store.close();
    }
  });

  it("safely passes answer text starting with a hyphen using --answer=", async () => {
    const { stateDir, stubBin, argvLog, store } = setupTempEnv({
      decisions: [
        {
          id: "J-006",
          space: "SYSTEM ARCHITECTURE",
          boundary: "architecture",
          question: "Any notes?",
          status: "open",
        },
      ],
    });
    try {
      const adapter = makeAskJakeAdapter({ deskV1StateDir: stateDir, store, askJakeBin: stubBin });
      const res = await Effect.runPromise(adapter.answerDecision("J-006", "-skip phase 2c", false, "req-2"));
      expect(res.recorded).toBe(true);
      const argv = JSON.parse(fs.readFileSync(argvLog, "utf8")) as string[];
      expect(argv).toEqual(["answer", "--answer=-skip phase 2c", "--", "J-006"]);
    } finally {
      store.close();
    }
  });

  it("relays recorded answers back to the originating live Herdr pane (or owning Space primary pane if retired)", async () => {
    const { stateDir, stubBin, store } = setupTempEnv({
      decisions: [
        {
          id: "J-007",
          space: "SYSTEM ARCHITECTURE",
          boundary: "architecture",
          pane_id: "w3C:p1",
          question: "Apply sync commands?",
          status: "open",
          yes_default: "Review and apply listed sync commands",
        },
        {
          id: "J-008",
          space: "SYSTEM ARCHITECTURE",
          boundary: "architecture",
          pane_id: "w3C:p0",
          question: "Confirm retired pane fallback",
          status: "open",
          yes_default: "Proceed on active lead",
        },
      ],
    });
    const delivered: Array<{ paneId: string; text: string; requestId: string }> = [];
    const fakeHerdr = {
      sendPrompt(paneId: string, text: string, requestId: string) {
        delivered.push({ paneId, text, requestId });
        return Effect.succeed({ delivered: true, paneId });
      },
    };
    const fakeSpaces = [
      {
        spaceKey: "d8d463c12a243d6b",
        workspaceId: "w3C",
        number: 3,
        label: "SYSTEM ARCHITECTURE",
        isAthena: false,
        status: "idle" as const,
        primaryPaneId: "w3C:p2",
        tabCount: 2,
        ctxPct: 12,
        blockedCount: 0,
        openDecisionCount: 2,
        local: false,
        summary: "",
        checklist: [],
        checklistSource: "live" as const,
        panes: [
          {
            paneId: "w3C:p0",
            tabId: "w3C:t0",
            workspaceId: "w3C",
            title: "RETIRED",
            agent: "agy",
            role: "retired" as const,
            status: "idle" as const,
            ctxPct: null,
            cwd: "/Users/alice",
            local: false,
          },
          {
            paneId: "w3C:p1",
            tabId: "w3C:t1",
            workspaceId: "w3C",
            title: "lead",
            agent: "agy",
            role: "coordinator" as const,
            status: "idle" as const,
            ctxPct: 12,
            cwd: "/Users/alice",
            local: false,
          },
          {
            paneId: "w3C:p2",
            tabId: "w3C:t2",
            workspaceId: "w3C",
            title: "lead-2",
            agent: "agy",
            role: "coordinator" as const,
            status: "idle" as const,
            ctxPct: 8,
            cwd: "/Users/alice",
            local: false,
          },
        ],
        feed: [],
        artifacts: [],
        activeOffload: null,
      },
    ];
    try {
      const adapter = makeAskJakeAdapter({
        deskV1StateDir: stateDir,
        store,
        askJakeBin: stubBin,
        herdr: fakeHerdr,
        getSpaces: () => fakeSpaces,
      });

      const res1 = await Effect.runPromise(adapter.answerDecision("J-007", undefined, true, "req-relay-1"));
      expect(res1.recorded).toBe(true);
      expect(res1.output).toContain("delivered to w3C:p1");
      expect(delivered[0]).toEqual({
        paneId: "w3C:p1",
        text: "Decision J-007 answered: Review and apply listed sync commands",
        requestId: "relay-decide-J-007-req-relay-1",
      });

      // Retired pane w3C:p0 must fall back to the owning Space's live primaryPaneId (w3C:p2)
      const res2 = await Effect.runPromise(adapter.answerDecision("J-008", undefined, true, "req-relay-2"));
      expect(res2.recorded).toBe(true);
      expect(res2.output).toContain("delivered to w3C:p2");
      expect(delivered[1]?.paneId).toBe("w3C:p2");
      expect(delivered[1]?.requestId).toBe("relay-decide-J-008-req-relay-2");
    } finally {
      store.close();
    }
  });
});
