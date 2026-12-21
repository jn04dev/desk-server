import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDemoFixture,
  createDeskServer,
  createNativeCliController,
  createReviewQueueService,
  createSqliteEventStore,
  createStaleAgyGuard,
  defaultNativeCliConfig,
  evaluateMappedAgyBinary,
  extractAgyPidFromProcessInfo,
  formatStaleAgyVoiceError,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  NativeCliVoiceEngine,
  parseLsofTxtEntries,
  redactSnapshotForRemote,
  spaceKey,
  STALE_AGY_ROLLOVER_REASON,
  type NativeCliExecDeps,
  type StaleAgyNotificationPayload,
  type VoiceConfig,
} from "@desk-v2/server";
import type { Space } from "@desk-v2/schema";
import { Effect } from "effect";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAthenaAndRouterSpaces(): { athena: Space; routerSpace: Space; privateSpace: Space } {
  const demo = buildDemoFixture();
  const now = Date.now();
  const athena: Space = {
    ...demo.spaces[0]!,
    spaceKey: spaceKey("ATHENA"),
    workspaceId: "w2D",
    number: 1,
    label: "ATHENA",
    isAthena: true,
    local: false,
    ctxPct: 18,
    status: "working",
    primaryPaneId: "w2D:p9T",
    panes: [
      {
        ...demo.spaces[0]!.panes[0]!,
        paneId: "w2D:p9T",
        workspaceId: "w2D",
        agent: "agy",
        model: "Gemini 4 Neon (XHigh)",
        status: "working",
        local: false,
        updatedAt: now,
      },
    ],
  };

  const routerSpace: Space = {
    ...demo.spaces[1]!,
    spaceKey: spaceKey("DESK V2"),
    workspaceId: "w3A",
    number: 2,
    label: "DESK V2",
    isAthena: false,
    local: false,
    ctxPct: 22,
    status: "idle",
    primaryPaneId: "w3A:pA",
    panes: [
      {
        ...demo.spaces[1]!.panes[0]!,
        paneId: "w3A:pA",
        workspaceId: "w3A",
        agent: "agy",
        model: "Gemini 4 Neon XHigh (router)",
        status: "idle",
        local: false,
        updatedAt: now,
      },
    ],
  };

  const privateSpace: Space = {
    ...demo.spaces[1]!,
    spaceKey: spaceKey("TAX PRIVATE"),
    workspaceId: "w9P",
    number: 3,
    label: "TAX PRIVATE",
    isAthena: false,
    local: true,
    ctxPct: 10,
    status: "idle",
    primaryPaneId: "w9P:p1",
    panes: [
      {
        ...demo.spaces[1]!.panes[0]!,
        paneId: "w9P:p1",
        workspaceId: "w9P",
        agent: "agy",
        model: "Gemini 4 Neon (XHigh)",
        status: "idle",
        local: true,
        updatedAt: now,
      },
    ],
  };

  return { athena, routerSpace, privateSpace };
}

function makeFakeBridgeProc(): ChildProcess {
  const proc = new EventEmitter() as ChildProcess;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  (proc as { stdin: PassThrough }).stdin = stdin;
  (proc as { stdout: PassThrough }).stdout = stdout;
  (proc as { stderr: PassThrough }).stderr = stderr;
  (proc as { killed: boolean }).killed = false;
  (proc as { kill: () => boolean }).kill = () => {
    (proc as { killed: boolean }).killed = true;
    proc.emit("exit", 0, null);
    return true;
  };
  queueMicrotask(() => {
    stderr.write('{"event":"ready"}\n');
  });
  return proc;
}

function makeVoiceConfig(): VoiceConfig {
  return {
    enabled: true,
    engine: "native_cli",
    idleResetS: 360,
    sampleRateIn: 16000,
    sampleRateOut: 24000,
    gemini: {
      model: "gemini-2.5-flash-native-audio-preview",
      voiceName: "Aoede",
      apiKeyEnv: "GEMINI_API_KEY",
      apiKeyFile: null,
      keychainService: "unused",
      wsUrl: "wss://example.invalid",
    },
    lanWorker: { url: "", ttsVoice: "af_heart", timeoutS: 10 },
    nativeCli: defaultNativeCliConfig(),
  };
}

describe("Stale agy binary parser & classifier", () => {
  it("extracts direct agy PID and detects atg router processes from herdr pane process-info", () => {
    const directOut = JSON.stringify({
      id: "cli:pane:process_info",
      result: {
        process_info: {
          pane_id: "w2D:p9T",
          shell_pid: 75100,
          foreground_processes: [
            {
              pid: 75205,
              name: "agy",
              argv0: "agy",
              argv: ["agy", "--model", "gemini-4-neon-xhigh"],
              cmdline: "agy --model gemini-4-neon-xhigh",
            },
          ],
        },
      },
    });
    expect(extractAgyPidFromProcessInfo(directOut)).toEqual({ pid: 75205, isRouter: false });

    const routerOut = JSON.stringify({
      result: {
        process_info: {
          pane_id: "w3A:pA",
          foreground_processes: [
            {
              pid: 41612,
              name: "agy",
              argv0: "agy",
              argv: ["/Users/alice/.local/bin/agy", "--model", "Gemini 4 Neon XHigh (router)"],
              cmdline: "/Users/alice/.local/bin/agy --model Gemini 4 Neon XHigh (router)",
            },
            {
              pid: 41587,
              name: "bash",
              argv0: "bash",
              argv: ["bash", "/Users/alice/.local/bin/atg"],
              cmdline: "bash /Users/alice/.local/bin/atg",
            },
          ],
        },
      },
    });
    expect(extractAgyPidFromProcessInfo(routerOut)).toEqual({ pid: 41612, isRouter: true });
    expect(extractAgyPidFromProcessInfo("not json")).toBeNull();
  });

  it("parses lsof -a -Fni -d txt output strictly for the target PID and handles 64-bit inodes", () => {
    const raw = [
      "p1194",
      "ftxt",
      "i999",
      "n/System/Library/CoreServices/loginwindow",
      "p75205",
      "ftxt",
      "i1152921500312613838",
      "n/Users/alice/.local/bin/agy.1764578739.old",
      "fcwd",
      "i12345",
      "n/Users/alice",
      "ftxt",
      "i879230591",
      "n/usr/lib/dyld",
    ].join("\n");

    const parsed = parseLsofTxtEntries(raw, 75205);
    expect(parsed).toEqual([
      { inode: "1152921500312613838", path: "/Users/alice/.local/bin/agy.1764578739.old" },
      { inode: "879230591", path: "/usr/lib/dyld" },
    ]);
  });

  it("classifies clean match, .old binary, unlinked vnode, inode mismatch, and non-agy PID accurately", () => {
    // Clean binary match
    expect(
      evaluateMappedAgyBinary({
        entries: [
          { inode: "879230591", path: "/Users/alice/.local/bin/agy" },
          { inode: "999999", path: "/usr/lib/dyld" },
        ],
        liveInode: "879230591",
        livePaths: ["/Users/alice/.local/bin/agy"],
      })
    ).toMatchObject({ stale: false, status: "clean", reason: null });

    // Renamed .old binary (the 2026-12-01 ATHENA incident)
    expect(
      evaluateMappedAgyBinary({
        entries: [
          { inode: "879200001", path: "/Users/alice/.local/bin/agy.1764578739.old" },
          { inode: "999999", path: "/usr/lib/dyld" },
        ],
        liveInode: "879230591",
        livePaths: ["/Users/alice/.local/bin/agy"],
      })
    ).toMatchObject({ stale: true, status: "stale", reason: "renamed_old" });

    // Unlinked binary with evicted path name on macOS
    expect(
      evaluateMappedAgyBinary({
        entries: [
          { inode: "879200001", path: null },
          { inode: "999999", path: "/usr/lib/dyld" },
        ],
        liveInode: "879230591",
        livePaths: ["/Users/alice/.local/bin/agy"],
      })
    ).toMatchObject({ stale: true, status: "stale", reason: "unlinked" });

    // Replaced in-place with new inode
    expect(
      evaluateMappedAgyBinary({
        entries: [{ inode: "879200001", path: "/Users/alice/.local/bin/agy" }],
        liveInode: "879230591",
        livePaths: ["/Users/alice/.local/bin/agy"],
      })
    ).toMatchObject({ stale: true, status: "stale", reason: "inode_mismatch" });

    // Recycled PID running zsh should not false-positive
    expect(
      evaluateMappedAgyBinary({
        entries: [{ inode: "12345", path: "/bin/zsh" }],
        liveInode: "879230591",
        livePaths: ["/Users/alice/.local/bin/agy"],
      })
    ).toMatchObject({ stale: false, status: "unknown", reason: null });
  });
});

describe("Stale agy guard: caching, simulated update, and deduplicated proactive alerts", () => {
  it("detects inode mismatch after simulated on-disk update, avoids polling spam, and fires one Herdr notification per (pane_id, live_inode)", async () => {
    const tmpDir = makeTempDir("desk-v2-stale-agy-");
    const agyBin = path.join(tmpDir, "agy");
    fs.writeFileSync(agyBin, "agy-1.5.20", { mode: 0o700 });
    const v1Inode = fs.statSync(agyBin, { bigint: true }).ino.toString();

    const { athena, routerSpace } = makeAthenaAndRouterSpaces();
    const spaces = [athena, routerSpace];

    let processInfoCalls = 0;
    let lsofCalls = 0;
    let currentMappedPath = agyBin;
    let currentMappedInode = v1Inode;
    const notifications: StaleAgyNotificationPayload[] = [];
    const execCommands: Array<{ file: string; args: ReadonlyArray<string> }> = [];

    const guard = createStaleAgyGuard({
      agyBinPath: agyBin,
      platform: "darwin",
      enabled: true,
      isPidAlive: () => true,
      notify: async (payload) => {
        notifications.push(payload);
      },
      execFile: async (file, args) => {
        execCommands.push({ file, args });
        if (args[0] === "pane" && args[1] === "process-info") {
          processInfoCalls++;
          return {
            stdout: JSON.stringify({
              result: {
                process_info: {
                  pane_id: args[3],
                  foreground_processes: [
                    { pid: 75205, name: "agy", argv0: "agy", argv: ["agy", "--model", "gemini-4-neon-xhigh"] },
                  ],
                },
              },
            }),
            stderr: "",
          };
        }
        if (file.endsWith("lsof")) {
          lsofCalls++;
          return {
            stdout: `p75205\nftxt\ni${currentMappedInode}\nn${currentMappedPath}\n`,
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });

    // 1) Initial observation: clean binary match (only ATHENA probed; routerSpace skipped)
    const r1 = await guard.scanSpaces(spaces);
    expect(r1.get("w2D:p9T")).toMatchObject({ stale: false, status: "clean", pid: 75205 });
    expect(processInfoCalls).toBe(1);
    expect(lsofCalls).toBe(1);
    expect(notifications).toHaveLength(0);

    // 2) Subsequent polls with unchanged inode spawn ZERO subprocesses
    await guard.scanSpaces(spaces);
    await guard.scanSpaces(spaces);
    expect(processInfoCalls).toBe(1);
    expect(lsofCalls).toBe(1);

    // 3) Simulate background auto-update: rename old binary -> .old, write new binary with fresh inode, unlink .old
    const oldBackup = `${agyBin}.1764578739.old`;
    fs.renameSync(agyBin, oldBackup);
    fs.writeFileSync(agyBin, "agy-1.5.21-updated-binary", { mode: 0o700 });
    fs.unlinkSync(oldBackup);
    const v2Inode = fs.statSync(agyBin, { bigint: true }).ino.toString();
    expect(v2Inode).not.toBe(v1Inode);
    currentMappedPath = oldBackup; // macOS vnode cache still remembers .old name

    const r2 = await guard.scanSpaces(spaces);
    expect(r2.get("w2D:p9T")).toMatchObject({
      stale: true,
      status: "stale",
      reason: "renamed_old",
      liveInode: v2Inode,
    });
    expect(processInfoCalls).toBe(2);
    expect(lsofCalls).toBe(2);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      paneId: "w2D:p9T",
      spaceLabel: "ATHENA",
      liveInode: v2Inode,
    });

    // 4) Repeated scans (and a transient stopped status flicker) do NOT send duplicate notifications
    await guard.scanSpaces(spaces);
    const flickeredSpaces: Space[] = [
      { ...athena, panes: [{ ...athena.panes[0]!, status: "stopped" }] },
      routerSpace,
    ];
    await guard.scanSpaces(flickeredSpaces);
    await guard.scanSpaces(spaces);
    expect(notifications).toHaveLength(1);

    // 4b) Back-to-back Engine C pre-flight reuses fresh 2.5s cache for the same inode/PID
    const preLsof = lsofCalls;
    const pre1 = await guard.checkPaneForVoice("w2D:p9T", "ATHENA");
    const pre2 = await guard.checkPaneForVoice("w2D:p9T", "ATHENA");
    expect(pre1.stale).toBe(true);
    expect(pre2.stale).toBe(true);
    expect(lsofCalls).toBe(preLsof);

    // 5) A second update producing v3Inode fires exactly one new notification for (w2D:p9T, v3Inode)
    const nextTmp = path.join(tmpDir, "agy.v3.tmp");
    fs.writeFileSync(nextTmp, "agy-1.5.22-next", { mode: 0o700 });
    fs.renameSync(nextTmp, agyBin);
    const v3Inode = fs.statSync(agyBin, { bigint: true }).ino.toString();
    expect(v3Inode).not.toBe(v2Inode);

    await guard.scanSpaces(spaces);
    expect(notifications).toHaveLength(2);
    expect(notifications[1]?.liveInode).toBe(v3Inode);

    // Guard never silently kills, closes, or sends keys to active panes
    expect(
      execCommands.some((c) => c.args.includes("close") || c.args.includes("send-keys"))
    ).toBe(false);
  });

  it("surfaces stale agy panes in Rollover Candidates and Daily Review Queue with inode-fingerprinted reopen and remote privacy", async () => {
    const tmpDir = makeTempDir("desk-v2-stale-surface-");
    const seatsDir = path.join(tmpDir, "seats");
    const stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(seatsDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const { athena, privateSpace } = makeAthenaAndRouterSpaces();
    let liveInode = "1001";
    const guard = createStaleAgyGuard({
      platform: "darwin",
      enabled: true,
      statBinary: () => ({ inode: liveInode, mtimeMs: Date.now(), realPath: "/Users/alice/.local/bin/agy" }),
      isPidAlive: () => true,
      notify: async () => {},
      execFile: async (file, args) => {
        if (args[0] === "pane" && args[1] === "process-info") {
          const pid = args[3] === "w2D:p9T" ? 75205 : 75300;
          return {
            stdout: JSON.stringify({
              result: {
                process_info: {
                  foreground_processes: [{ pid, name: "agy", argv0: "agy", argv: ["agy"] }],
                },
              },
            }),
            stderr: "",
          };
        }
        if (file.endsWith("lsof")) {
          const pid = args[args.length - 1];
          return {
            stdout: `p${pid}\nftxt\ni900\nn/Users/alice/.local/bin/agy.1764578739.old\n`,
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });

    await guard.scanSpaces([athena, privateSpace]);
    const guarded = guard.applyToSpaces([athena, privateSpace]);
    expect(guarded[0]?.panes[0]?.staleAgyBinary).toBe(true);
    expect(guarded[1]?.panes[0]?.staleAgyBinary).toBe(true);

    // 1) Rollover candidates include stale ATHENA even though ctxPct is 18% and status is working
    const store = createSqliteEventStore(":memory:");
    cleanups.push(() => store.close());
    const rollover = makeRolloverAdapter({ seatsDir, store, fixtureMode: true });
    const candidates = rollover.computeCandidates(guarded);
    expect(candidates.map((c) => c.spaceKey)).toContain(athena.spaceKey);
    const athenaCand = candidates.find((c) => c.spaceKey === athena.spaceKey)!;
    expect(athenaCand.reason).toBe(STALE_AGY_ROLLOVER_REASON);
    expect(athenaCand.paneId).toBe("w2D:p9T");

    // 2) Daily Review Queue surfaces high-priority blocker, respects dismiss for same inode, and reopens on next update
    const rq = createReviewQueueService({ stateDir, scratchDir: path.join(tmpDir, "empty-scratch") });
    const q1 = rq.getQueue({
      spaces: guarded,
      decisions: [],
      permissions: [],
      staleAgyInodes: guard.getStaleInodeMap(),
    });
    const athenaItem = q1.items.find((i) => i.spaceId === "w2D");
    const privateItem = q1.items.find((i) => i.spaceId === "w9P");
    expect(athenaItem).toMatchObject({
      kind: "blocker",
      priority: "high",
      status: "open",
      local: false,
    });
    expect(privateItem).toMatchObject({
      kind: "blocker",
      priority: "high",
      local: true,
    });

    // Dismiss ATHENA warning for inode 1001
    const delRes = rq.deleteItem(athenaItem!.id, {
      spaces: guarded,
      decisions: [],
      permissions: [],
      staleAgyInodes: guard.getStaleInodeMap(),
    });
    expect(delRes.ok).toBe(true);
    const qAfterDismiss = rq.getQueue({
      spaces: guarded,
      decisions: [],
      permissions: [],
      staleAgyInodes: guard.getStaleInodeMap(),
    });
    expect(qAfterDismiss.items.some((i) => i.id === athenaItem!.id)).toBe(false);

    // Simulate next agy update -> inode 1002 -> item automatically reopens
    liveInode = "1002";
    await guard.scanSpaces([athena, privateSpace]);
    const qAfterNewUpdate = rq.getQueue({
      spaces: guard.applyToSpaces([athena, privateSpace]),
      decisions: [],
      permissions: [],
      staleAgyInodes: guard.getStaleInodeMap(),
    });
    expect(qAfterNewUpdate.items.some((i) => i.id === athenaItem!.id && i.status === "open")).toBe(true);

    // 3) Locked remote snapshot redacts private Space stale flag & queue item while keeping public ATHENA visible
    const demo = buildDemoFixture();
    const redacted = redactSnapshotForRemote(
      {
        schemaVersion: "desk-v2-1",
        generatedAt: Date.now(),
        port: 8765,
        herdrOnline: true,
        herdrError: null,
        spaces: guarded,
        decisions: [],
        permissions: [],
        rolloverCandidates: candidates,
        voice: {
          engine: "native_cli",
          label: "Engine C",
          ready: true,
          isCloud: true,
          audioOut: "pcm16",
          hint: "ready",
        },
        telemetry: demo.telemetry,
        reviewQueue: q1,
      },
      { allowLocalSpaces: false }
    );
    expect(redacted.spaces.find((s) => s.workspaceId === "w2D")?.panes[0]?.staleAgyBinary).toBe(true);
    expect(redacted.spaces.find((s) => s.workspaceId === "w9P")?.panes[0]?.staleAgyBinary).toBeUndefined();
    expect(redacted.reviewQueue?.items.some((i) => i.spaceId === "w2D")).toBe(true);
    expect(redacted.reviewQueue?.items.some((i) => i.spaceId === "w9P")).toBe(false);
  });
});

describe("Engine C pre-flight stale-agy guard", () => {
  it("short-circuits VoiceService session creation and NativeCliVoiceEngine.open() before touching CoreAudio or sending F6", async () => {
    const tmpDir = makeTempDir("desk-v2-engine-c-stale-");
    const { athena } = makeAthenaAndRouterSpaces();
    const demo = buildDemoFixture();
    const store = createSqliteEventStore(":memory:");
    cleanups.push(() => store.close());

    const audioOrKeyCalls: string[] = [];
    const staleGuard = createStaleAgyGuard({
      platform: "darwin",
      enabled: true,
      statBinary: () => ({ inode: "2002", mtimeMs: Date.now(), realPath: "/Users/alice/.local/bin/agy" }),
      isPidAlive: () => true,
      notify: async () => {},
      execFile: async (file, args) => {
        if (args[0] === "pane" && args[1] === "process-info") {
          return {
            stdout: JSON.stringify({
              result: {
                process_info: {
                  foreground_processes: [{ pid: 75205, name: "agy", argv0: "agy", argv: ["agy"] }],
                },
              },
            }),
            stderr: "",
          };
        }
        if (file.endsWith("lsof")) {
          return {
            stdout: "p75205\nftxt\ni1001\nn/Users/alice/.local/bin/agy.1764578739.old\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const nativeDeps: NativeCliExecDeps = {
      platform: "darwin",
      accessExecutable: () => true,
      staleAgyGuard: staleGuard,
      spawnBridge: () => {
        audioOrKeyCalls.push("spawnBridge");
        return makeFakeBridgeProc();
      },
      execFile: async (file, args) => {
        if (args[0] === "list") {
          return {
            stdout: JSON.stringify([
              { id: 1, name: "BlackHole 2ch", inputChannels: 2, outputChannels: 2 },
              { id: 2, name: "BlackHole 16ch", inputChannels: 16, outputChannels: 16 },
            ]),
            stderr: "",
          };
        }
        if (args[0] === "roam" || args[0] === "-s" || (args[0] === "pane" && args[1] === "send-keys")) {
          audioOrKeyCalls.push(`${path.basename(file)} ${args.join(" ")}`);
        }
        return { stdout: "", stderr: "" };
      },
    };

    const voiceCfg = makeVoiceConfig();
    const cfg = await Effect.runPromise(loadConfig({ stateDir: tmpDir, seatsDir: tmpDir, voice: voiceCfg }));
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: tmpDir,
      userName: "Alice",
      store,
      fixture: { spaces: [athena], permissions: [] },
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: tmpDir,
      store,
      herdr,
      getSpaces: () => [athena],
      fixtureDecisions: [],
    });

    const voice = makeVoiceService({
      cfg: voiceCfg,
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => ({
        schemaVersion: "desk-v2-1",
        generatedAt: Date.now(),
        port: cfg.port,
        herdrOnline: true,
        herdrError: null,
        spaces: [athena],
        decisions: [],
        permissions: [],
        rolloverCandidates: [],
        voice: {
          engine: "native_cli",
          label: "Engine C",
          ready: true,
          isCloud: true,
          audioOut: "pcm16",
          hint: "ready",
        },
        telemetry: demo.telemetry,
      }),
      herdr,
      askJake,
      store,
      nativeCliDeps: nativeDeps,
      staleAgyGuard: staleGuard,
    });

    const expectedError = formatStaleAgyVoiceError("ATHENA");
    expect(expectedError).toContain("ATHENA");
    expect(expectedError).toBe(
      "ATHENA is running an older Gemini session after an update. Restart that Space (or roll it over) to use Live Voice."
    );

    // 1) POST /api/voice action=session rejects immediately
    const postRes = await voice.handlePost({ action: "session", spaceKey: athena.spaceKey }, "local", "local");
    expect(postRes).toEqual({
      ok: false,
      staleAgyBinary: true,
      error: expectedError,
      errorCode: "stale_agy_binary",
      spaceLabel: "ATHENA",
    });
    expect(audioOrKeyCalls).toEqual([]);

    // 2) Direct NativeCliVoiceEngine.open() also fails fast before touching CoreAudio or F6
    const controller = createNativeCliController({
      stateDir: tmpDir,
      nativeCfg: voiceCfg.nativeCli!,
      deps: nativeDeps,
    });
    const engine = new NativeCliVoiceEngine(
      voiceCfg,
      tmpDir,
      () => ({
        schemaVersion: "desk-v2-1",
        generatedAt: Date.now(),
        port: cfg.port,
        herdrOnline: true,
        herdrError: null,
        spaces: [athena],
        decisions: [],
        permissions: [],
        rolloverCandidates: [],
        voice: {
          engine: "native_cli",
          label: "Engine C",
          ready: true,
          isCloud: true,
          audioOut: "pcm16",
          hint: "ready",
        },
        telemetry: demo.telemetry,
      }),
      controller,
      nativeDeps
    );

    await expect(
      engine.open(
        {
          sessionId: "sess-1",
          origin: "local",
          mode: "live",
          targetSpaceKey: athena.spaceKey,
          targetPaneId: "w2D:p9T",
          targetLabel: "ATHENA",
          speakReplies: true,
        },
        () => {}
      )
    ).rejects.toThrow(expectedError);
    expect(audioOrKeyCalls).toEqual([]);
    expect(controller.getActiveSession()).toBeNull();
  });

  it("blocks switchTarget() to a stale pane without hanging up the active clean voice pane", async () => {
    const tmpDir = makeTempDir("desk-v2-engine-c-switch-stale-");
    const { athena } = makeAthenaAndRouterSpaces();
    const staleSpace: Space = {
      ...athena,
      spaceKey: spaceKey("RESEARCH"),
      workspaceId: "w7R",
      number: 2,
      label: "RESEARCH",
      isAthena: false,
      primaryPaneId: "w7R:p2",
      panes: [
        {
          ...athena.panes[0]!,
          paneId: "w7R:p2",
          workspaceId: "w7R",
        },
      ],
    };
    const demo = buildDemoFixture();

    const sentKeys: Array<{ paneId: string; key: string }> = [];
    const staleGuard = createStaleAgyGuard({
      platform: "darwin",
      enabled: true,
      statBinary: () => ({ inode: "5005", mtimeMs: Date.now(), realPath: "/Users/alice/.local/bin/agy" }),
      isPidAlive: () => true,
      notify: async () => {},
      execFile: async (file, args) => {
        if (args[0] === "pane" && args[1] === "process-info") {
          const pid = args[3] === "w2D:p9T" ? 8001 : 8002;
          return {
            stdout: JSON.stringify({
              result: {
                process_info: {
                  foreground_processes: [{ pid, name: "agy", argv0: "agy", argv: ["agy"] }],
                },
              },
            }),
            stderr: "",
          };
        }
        if (file.endsWith("lsof")) {
          const pid = args[args.length - 1];
          if (pid === "8001") {
            return { stdout: "p8001\nftxt\ni5005\nn/Users/alice/.local/bin/agy\n", stderr: "" };
          }
          return { stdout: "p8002\nftxt\ni4004\nn/Users/alice/.local/bin/agy.1764578739.old\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const nativeDeps: NativeCliExecDeps = {
      platform: "darwin",
      accessExecutable: () => true,
      staleAgyGuard: staleGuard,
      switchDelayMs: 0,
      spawnBridge: () => makeFakeBridgeProc(),
      execFile: async (_file, args) => {
        if (args[0] === "list") {
          return {
            stdout: JSON.stringify([
              { id: 1, name: "BlackHole 2ch", inputChannels: 2, outputChannels: 2 },
              { id: 2, name: "BlackHole 16ch", inputChannels: 16, outputChannels: 16 },
            ]),
            stderr: "",
          };
        }
        if (args[0] === "-c" && args[2] === "input") return { stdout: "External Microphone\n", stderr: "" };
        if (args[0] === "-c" && args[2] === "output") return { stdout: "External Headphones\n", stderr: "" };
        if (args[0] === "pane" && args[1] === "send-keys") {
          sentKeys.push({ paneId: args[2]!, key: args[3]! });
        }
        return { stdout: "", stderr: "" };
      },
    };

    const voiceCfg = makeVoiceConfig();
    const controller = createNativeCliController({
      stateDir: tmpDir,
      nativeCfg: voiceCfg.nativeCli!,
      deps: nativeDeps,
    });
    const engine = new NativeCliVoiceEngine(
      voiceCfg,
      tmpDir,
      () => ({
        schemaVersion: "desk-v2-1",
        generatedAt: Date.now(),
        port: 8765,
        herdrOnline: true,
        herdrError: null,
        spaces: [athena, staleSpace],
        decisions: [],
        permissions: [],
        rolloverCandidates: [],
        voice: {
          engine: "native_cli",
          label: "Engine C",
          ready: true,
          isCloud: true,
          audioOut: "pcm16",
          hint: "ready",
        },
        telemetry: demo.telemetry,
      }),
      controller,
      nativeDeps
    );
    cleanups.push(() => engine.closeAsync());

    // Open succeeds on clean ATHENA
    await engine.open(
      {
        sessionId: "sess-clean",
        origin: "local",
        mode: "live",
        targetSpaceKey: athena.spaceKey,
        targetPaneId: "w2D:p9T",
        targetLabel: "ATHENA",
        speakReplies: true,
      },
      () => {}
    );
    expect(sentKeys).toEqual([{ paneId: "w2D:p9T", key: "f6" }]);

    // Switching to stale RESEARCH fails fast and does NOT send f7 to ATHENA or f6 to RESEARCH
    const switchRes = await engine.switchTarget({
      spaceKey: staleSpace.spaceKey,
      paneId: "w7R:p2",
      label: "RESEARCH",
    });
    expect(switchRes).toEqual({
      ok: false,
      staleAgyBinary: true,
      error: formatStaleAgyVoiceError("RESEARCH"),
      errorCode: "stale_agy_binary",
      spaceLabel: "RESEARCH",
    });
    expect(sentKeys).toEqual([{ paneId: "w2D:p9T", key: "f6" }]);
  });

  it("integrates with createDeskServer snapshot refresh to surface stale alerts in snapshot and rolloverCandidates", async () => {
    const tmpDir = makeTempDir("desk-v2-server-stale-");
    const { athena } = makeAthenaAndRouterSpaces();
    const store = createSqliteEventStore(":memory:");
    cleanups.push(() => store.close());

    const cfg = await Effect.runPromise(
      loadConfig({
        stateDir: tmpDir,
        deskV1StateDir: tmpDir,
        seatsDir: tmpDir,
        scratchDir: path.join(tmpDir, "scratch"),
        voice: makeVoiceConfig(),
      })
    );
    const guard = makeSecurityGuard({ localPort: cfg.port, devOrigins: cfg.devOrigins, tailnet: cfg.tailnet });
    const herdr = makeHerdrAdapter({
      deskV1StateDir: tmpDir,
      seatsDir: tmpDir,
      scratchDir: cfg.scratchDir,
      userName: "Alice",
      store,
      fixture: { spaces: [athena], permissions: [] },
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: tmpDir,
      store,
      herdr,
      getSpaces: () => [athena],
      fixtureDecisions: [],
    });
    const rollover = makeRolloverAdapter({ seatsDir: tmpDir, store, fixtureMode: true });
    const staleAgyGuard = createStaleAgyGuard({
      platform: "darwin",
      enabled: true,
      statBinary: () => ({ inode: "9999", mtimeMs: Date.now(), realPath: "/Users/alice/.local/bin/agy" }),
      isPidAlive: () => true,
      notify: async () => {},
      execFile: async (file, args) => {
        if (args[0] === "pane" && args[1] === "process-info") {
          return {
            stdout: JSON.stringify({
              result: {
                process_info: {
                  foreground_processes: [{ pid: 75205, name: "agy", argv0: "agy", argv: ["agy"] }],
                },
              },
            }),
            stderr: "",
          };
        }
        if (file.endsWith("lsof")) {
          return {
            stdout: "p75205\nftxt\ni8888\nn/Users/alice/.local/bin/agy.1764578739.old\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: "Alice",
      stateDir: tmpDir,
      getSnapshot: () => serverHandle.getSnapshot(),
      herdr,
      askJake,
      store,
      staleAgyGuard,
    });
    const serverHandle = createDeskServer(
      {
        cfg,
        guard,
        store,
        herdr,
        askJake,
        rollover,
        voice,
        staleAgyGuard,
      },
      { portKind: "local", pollMs: 0 }
    );
    cleanups.push(() => serverHandle.close());

    await staleAgyGuard.scanSpaces([athena]);
    const snap = await serverHandle.refreshSnapshot();
    expect(snap.spaces[0]?.panes[0]?.staleAgyBinary).toBe(true);
    expect(snap.rolloverCandidates.some((c) => c.spaceKey === athena.spaceKey && c.reason === STALE_AGY_ROLLOVER_REASON)).toBe(true);
    expect(snap.reviewQueue?.items.some((i) => i.spaceId === "w2D" && i.kind === "blocker")).toBe(true);
  });
});
