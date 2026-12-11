import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  DESK_CAPABILITIES_HEADER,
  TERMINAL_DIFF_CAPABILITY,
  TerminalWsServerMessage,
  WsTerminalDiffMessage,
  type TerminalReadResponse,
} from "@desk-v2/schema";
import {
  applyTerminalLineDiff,
  buildDemoFixture,
  buildTerminalWsPayload,
  computeTerminalLineDiff,
  createDeskServer,
  createSqliteEventStore,
  hasTerminalDiffCapability,
  loadConfig,
  makeAskJakeAdapter,
  makeHerdrAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  normalizeTerminalAnsi,
  normalizeTerminalOutput,
  splitTerminalLines,
  type HerdrAdapterApi,
} from "@desk-v2/server";

const cleanupHandles: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupHandles.length > 0) {
    const fn = cleanupHandles.pop();
    if (fn) await fn();
  }
});

async function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function build120LineAnsiScreen(spinnerChar: string, extraLine?: { index: number; text: string }): string {
  const lines: string[] = [];
  for (let i = 0; i < 120; i++) {
    if (i === 78) {
      lines.push(
        `\x1b[36m[${spinnerChar}]\x1b[0m\x1b[0m Running suite shard 4/8 (42 passed, 0 failed)   \x1b[0m   `
      );
    } else if (extraLine && i === extraLine.index) {
      lines.push(extraLine.text);
    } else {
      lines.push(
        `\x1b[32m\x1b[32mINFO\x1b[0m\x1b[0m [line ${String(i).padStart(3, "0")}] worker=build-${i % 4} duration=${10 + (i % 90)}ms status=ok -- padding to realistic terminal width   `
      );
    }
  }
  return lines.join("\n");
}

function waitForMessage(
  ws: WebSocket,
  predicate: (msg: Record<string, unknown>, rawBytes: number) => boolean,
  timeoutMs = 4000
): Promise<{ msg: Record<string, unknown>; rawBytes: number }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      ws.off("error", onErr);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS message`));
    }, timeoutMs);
    const onErr = (err: Error) => {
      clearTimeout(timer);
      ws.off("message", onMsg);
      reject(err);
    };
    const onMsg = (raw: WebSocket.RawData) => {
      const text = raw.toString();
      const rawBytes = Buffer.byteLength(text, "utf8");
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (predicate(msg, rawBytes)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        ws.off("error", onErr);
        resolve({ msg, rawBytes });
      }
    };
    ws.on("message", onMsg);
    ws.once("error", onErr);
  });
}

describe("NBR PR6: ANSI normalization & terminal line-diff unit tests", () => {
  it("parses terminal-diff-v1 capability from query param and/or header", () => {
    expect(hasTerminalDiffCapability(new URLSearchParams(""), {})).toBe(false);
    expect(hasTerminalDiffCapability(new URLSearchParams("caps=other-v1"), {})).toBe(false);
    expect(
      hasTerminalDiffCapability(new URLSearchParams(`caps=${TERMINAL_DIFF_CAPABILITY}`), {})
    ).toBe(true);
    expect(
      hasTerminalDiffCapability(
        new URLSearchParams("caps=foo-v1, terminal-diff-v1 ,bar-v2"),
        {}
      )
    ).toBe(true);
    expect(
      hasTerminalDiffCapability(new URLSearchParams(""), {
        [DESK_CAPABILITIES_HEADER]: TERMINAL_DIFF_CAPABILITY,
      })
    ).toBe(true);
    expect(
      hasTerminalDiffCapability(new URLSearchParams(""), {
        [DESK_CAPABILITIES_HEADER]: ["foo-v1", "terminal-diff-v1"],
      })
    ).toBe(true);
  });

  it("losslessly normalizes ANSI sequences and strips only invisible trailing whitespace", () => {
    // Trailing whitespace on plain and fg-colored lines stripped, redundant resets collapsed
    expect(normalizeTerminalAnsi("hello   \t  ")).toBe("hello");
    expect(normalizeTerminalAnsi("\x1b[32m\x1b[32mOK\x1b[0m\x1b[0m   ")).toBe("\x1b[32mOK\x1b[0m");
    expect(normalizeTerminalAnsi("\x1b[32m\x1b[0mplain\x1b[0m\x1b[m")).toBe("plain");
    expect(normalizeTerminalAnsi("line1\r\nline2   \r\n")).toBe("line1\nline2\n");

    // Foreground-only trailing spaces before reset are invisible and safe to strip
    expect(normalizeTerminalAnsi("\x1b[33mwarn   \x1b[0m   ")).toBe("\x1b[33mwarn\x1b[0m");

    // Background / reverse / underline trailing spaces MUST be preserved!
    expect(normalizeTerminalAnsi("\x1b[44m   \x1b[0m   ")).toBe("\x1b[44m   \x1b[0m");
    expect(normalizeTerminalAnsi("\x1b[7m status  \x1b[0m  ")).toBe("\x1b[7m status  \x1b[0m");
    expect(normalizeTerminalAnsi("\x1b[4munder  \x1b[0m  ")).toBe("\x1b[4munder  \x1b[0m");
    expect(normalizeTerminalAnsi("\x1b[48;5;24m bar   \x1b[0m  ")).toBe("\x1b[48;5;24m bar   \x1b[0m");
    expect(normalizeTerminalAnsi("\x1b[48;2;10;20;30m rgb  \x1b[0m  ")).toBe(
      "\x1b[48;2;10;20;30m rgb  \x1b[0m"
    );

    // Cross-line SGR state: if line 1 leaves color open, line 2's reset MUST stay
    expect(normalizeTerminalAnsi("\x1b[32mopen green\nstill green\x1b[0m\nplain\x1b[0m")).toBe(
      "\x1b[32mopen green\nstill green\x1b[0m\nplain"
    );

    // Text format normalization strips trailing whitespace only
    expect(normalizeTerminalOutput("a   \nb\t \nc", "text")).toBe("a\nb\nc");
  });

  it("computes and reconstructs line diffs identically across spinner, grow, shrink, and empty frames", () => {
    const screen1 = normalizeTerminalAnsi(build120LineAnsiScreen("|"));
    const screen2 = normalizeTerminalAnsi(build120LineAnsiScreen("/"));

    const diff12 = computeTerminalLineDiff(splitTerminalLines(screen1), splitTerminalLines(screen2));
    expect(diff12.changed).toBe(true);
    expect(diff12.lineCount).toBe(120);
    expect(diff12.changedLines).toHaveLength(1);
    expect(diff12.changedLines[0]?.index).toBe(78);
    expect(applyTerminalLineDiff(screen1, diff12)).toBe(screen2);

    // Unchanged diff reports changed=false
    const sameDiff = computeTerminalLineDiff(splitTerminalLines(screen2), splitTerminalLines(screen2));
    expect(sameDiff.changed).toBe(false);
    expect(sameDiff.changedLines).toHaveLength(0);

    // Grow lineCount (including trailing empty line)
    const grownPrev = "line0\nline1";
    const grownNext = "line0\nline1\nline2\n";
    const growDiff = computeTerminalLineDiff(
      splitTerminalLines(grownPrev),
      splitTerminalLines(grownNext)
    );
    expect(growDiff.lineCount).toBe(4);
    expect(applyTerminalLineDiff(grownPrev, growDiff)).toBe(grownNext);

    // Shrink lineCount
    const shrinkDiff = computeTerminalLineDiff(
      splitTerminalLines(grownNext),
      splitTerminalLines(grownPrev)
    );
    expect(shrinkDiff.lineCount).toBe(2);
    expect(shrinkDiff.changedLines).toHaveLength(0);
    expect(applyTerminalLineDiff(grownNext, shrinkDiff)).toBe(grownPrev);

    // Non-empty -> empty -> non-empty
    const toEmpty = computeTerminalLineDiff(splitTerminalLines("alpha\nbeta"), splitTerminalLines(""));
    expect(toEmpty.changed).toBe(true);
    expect(toEmpty.lineCount).toBe(0);
    expect(applyTerminalLineDiff("alpha\nbeta", toEmpty)).toBe("");

    const fromEmpty = computeTerminalLineDiff(splitTerminalLines(""), splitTerminalLines("alpha\nbeta"));
    expect(fromEmpty.changed).toBe(true);
    expect(fromEmpty.lineCount).toBe(2);
    expect(applyTerminalLineDiff("", fromEmpty)).toBe("alpha\nbeta");
  });

  it("falls back to full frame when diff exceeds 70% of full frame size or lineCount jumps dramatically", () => {
    const prevLines = Array.from({ length: 40 }, (_, i) => `row-${i}: ${"x".repeat(40)}`);
    const mostlyChanged = Array.from({ length: 40 }, (_, i) =>
      i < 35 ? `row-${i}: ${"Y".repeat(40)}` : prevLines[i]!
    );

    const over70 = buildTerminalWsPayload({
      paneId: "w2D:p8S",
      format: "ansi",
      source: "visible",
      capturedAt: 1000,
      prevLines,
      nextLines: mostlyChanged,
      nextText: mostlyChanged.join("\n"),
      baseSeq: 1,
      seq: 2,
    });
    expect(over70.kind).toBe("full");
    if (over70.kind === "full") {
      expect(over70.payload.type).toBe("terminal");
      expect(over70.payload.seq).toBe(2);
    }

    // Dramatic lineCount drop (120 -> 5 lines) falls back to full frame
    const bigPrev = Array.from({ length: 120 }, (_, i) => `line-${i}`);
    const tinyNext = Array.from({ length: 5 }, (_, i) => `line-${i}`);
    const dramatic = buildTerminalWsPayload({
      paneId: "w2D:p8S",
      format: "ansi",
      source: "visible",
      capturedAt: 1001,
      prevLines: bigPrev,
      nextLines: tinyNext,
      nextText: tinyNext.join("\n"),
      baseSeq: 2,
      seq: 3,
    });
    expect(dramatic.kind).toBe("full");

    // 1-line spinner update on 120-line ANSI screen uses frame_diff and saves >= 85% bytes
    const s1 = normalizeTerminalAnsi(build120LineAnsiScreen("|"));
    const s2 = normalizeTerminalAnsi(build120LineAnsiScreen("/"));
    const fullCheck = buildTerminalWsPayload({
      paneId: "w2D:p8S",
      format: "ansi",
      source: "visible",
      capturedAt: 1002,
      prevLines: null,
      nextLines: splitTerminalLines(s2),
      nextText: s2,
      baseSeq: 0,
      seq: 1,
      forceFull: true,
    });
    const diffCheck = buildTerminalWsPayload({
      paneId: "w2D:p8S",
      format: "ansi",
      source: "visible",
      capturedAt: 1002,
      prevLines: splitTerminalLines(s1),
      nextLines: splitTerminalLines(s2),
      nextText: s2,
      baseSeq: 1,
      seq: 2,
    });
    expect(fullCheck.kind).toBe("full");
    expect(diffCheck.kind).toBe("diff");
    if (fullCheck.kind === "full" && diffCheck.kind === "diff") {
      const savingsPct = (1 - diffCheck.bytes / fullCheck.bytes) * 100;
      expect(savingsPct).toBeGreaterThanOrEqual(85);
      // Validate Effect Schema conformance
      expect(Schema.decodeUnknownEither(WsTerminalDiffMessage)(diffCheck.payload)._tag).toBe("Right");
      expect(Schema.decodeUnknownEither(TerminalWsServerMessage)(diffCheck.payload)._tag).toBe("Right");
      expect(Schema.decodeUnknownEither(TerminalWsServerMessage)(fullCheck.payload)._tag).toBe("Right");
    }
  });
});

describe("NBR PR6: Live WebSocket terminal-diff-v1 integration", () => {
  it("streams legacy full frames without caps, cuts spinner wire bytes >= 85% with caps, suppresses unchanged polls, recovers on resync, and scrubs remote secrets", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-pr6-term-diff-"));
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const cfg = await Effect.runPromise(
      loadConfig({
        stateDir: tmpDir,
        port: 0,
        tailnet: {
          enabled: true,
          port: 8766,
          host: "desk.example.ts.net",
          https: true,
          logins: ["owner@example.com"],
          deviceDays: 30,
        },
        security: { localLockMode: "timeout_15m", requireHardwareKeys: false },
      })
    );

    const store = createSqliteEventStore(":memory:");
    const fixture = buildDemoFixture();
    let liveScreen = build120LineAnsiScreen("|");
    let rawRemoteSecretScreen: string | null = null;
    const baseHerdr = makeHerdrAdapter({
      deskV1StateDir: path.join(tmpDir, "v1"),
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: "Alice",
      privacy: { shareableRoots: [os.homedir(), "/Users/alice/Code"], allowSyntheticPaths: true },
      store,
      fixture,
    });
    const herdr: HerdrAdapterApi = {
      ...baseHerdr,
      readPaneTerminal(paneId, readOpts) {
        if (paneId === "w2D:p8S") {
          const text = rawRemoteSecretScreen ?? liveScreen;
          return Effect.succeed({
            ok: true,
            paneId,
            lines: text,
            local: false,
            format: readOpts?.format ?? "ansi",
            source: readOpts?.source ?? "visible",
          } satisfies TerminalReadResponse);
        }
        return baseHerdr.readPaneTerminal(paneId, readOpts);
      },
    };

    const guard = makeSecurityGuard({
      localPort: 8765,
      devOrigins: [],
      tailnet: cfg.tailnet,
      requireHardwareKeys: false,
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      store,
      herdr,
      fixtureDecisions: fixture.decisions,
    });
    const rollover = makeRolloverAdapter({
      seatsDir: cfg.seatsDir,
      store,
      fixtureMode: true,
    });
    let remoteSrvRef: ReturnType<typeof createDeskServer> | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: cfg.userName,
      stateDir: cfg.stateDir,
      getSnapshot: () => remoteSrvRef!.getSnapshot(),
      herdr,
      askJake,
      store,
    });

    const remoteSrv = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice },
      { portKind: "remote", pollMs: 60_000 }
    );
    remoteSrvRef = remoteSrv;
    cleanupHandles.push(() => remoteSrv.close());

    const rPort = await listenServer(remoteSrv.server);
    await remoteSrv.refreshSnapshot();

    // Pair a remote device
    const rawDeviceKey = "pr6-test-device-key-0123456789abcdef0123456789abcdef";
    store.upsertDevice("dev-pr6", "iPhone PR6 Test", rawDeviceKey, Date.now() + 86_400_000);
    const remoteHeaders = {
      Host: "desk.example.ts.net",
      "Tailscale-User-Login": "owner@example.com",
      Authorization: `Bearer ${rawDeviceKey}`,
      "X-Forwarded-Proto": "https",
    };

    // 1) Connect legacy WS client (NO caps) and terminal-diff-v1 WS client (via ?caps=...) + header client
    const legacyWs = new WebSocket(`ws://127.0.0.1:${rPort}/api/terminal/w2D:p8S/ws?format=ansi`, {
      headers: remoteHeaders,
    });
    const diffWs = new WebSocket(
      `ws://127.0.0.1:${rPort}/api/terminal/w2D:p8S/ws?format=ansi&caps=${TERMINAL_DIFF_CAPABILITY}`,
      { headers: remoteHeaders }
    );
    const headerDiffWs = new WebSocket(`ws://127.0.0.1:${rPort}/api/terminal/w2D:p8S/ws?format=ansi`, {
      headers: {
        ...remoteHeaders,
        [DESK_CAPABILITIES_HEADER]: TERMINAL_DIFF_CAPABILITY,
      },
    });
    cleanupHandles.push(() => {
      legacyWs.close();
      diffWs.close();
      headerDiffWs.close();
    });

    const [legacyInit, diffInit, headerInit] = await Promise.all([
      waitForMessage(legacyWs, (m) => m.type === "terminal"),
      waitForMessage(diffWs, (m) => m.type === "terminal"),
      waitForMessage(headerDiffWs, (m) => m.type === "terminal"),
    ]);

    // Legacy client receives exact origin/main format (no seq, raw lines)
    expect(legacyInit.msg.seq).toBeUndefined();
    expect(legacyInit.msg.lines).toBe(liveScreen);

    // terminal-diff-v1 clients receive normalized initial full frame with seq=1
    const expectedNormalized1 = normalizeTerminalAnsi(liveScreen);
    expect(diffInit.msg.seq).toBe(1);
    expect(diffInit.msg.lines).toBe(expectedNormalized1);
    expect(diffInit.rawBytes).toBeLessThan(legacyInit.rawBytes);
    expect(headerInit.msg.seq).toBe(1);
    expect(headerInit.msg.lines).toBe(expectedNormalized1);

    // 2) Unchanged screen across 2+ poll intervals (650ms) sends ZERO frames to diffWs
    let unexpectedFrames = 0;
    const countUnexpected = (raw: WebSocket.RawData) => {
      const m = JSON.parse(raw.toString()) as { type?: string };
      if (m.type === "terminal" || m.type === "frame_diff") unexpectedFrames += 1;
    };
    diffWs.on("message", countUnexpected);
    await new Promise((r) => setTimeout(r, 650));
    diffWs.off("message", countUnexpected);
    expect(unexpectedFrames).toBe(0);

    // 3) Mutate only line 78 (1-char spinner update) -> legacy gets full frame, diffWs & headerDiffWs get frame_diff
    const nextLegacyPromise = waitForMessage(legacyWs, (m) => m.type === "terminal");
    const nextDiffPromise = waitForMessage(diffWs, (m) => m.type === "frame_diff");
    const nextHeaderDiffPromise = waitForMessage(headerDiffWs, (m) => m.type === "frame_diff");

    liveScreen = build120LineAnsiScreen("/");

    const [legacySpinner, diffSpinner, headerSpinner] = await Promise.all([
      nextLegacyPromise,
      nextDiffPromise,
      nextHeaderDiffPromise,
    ]);

    expect(legacySpinner.msg.seq).toBeUndefined();
    expect(diffSpinner.msg.type).toBe("frame_diff");
    expect(diffSpinner.msg.baseSeq).toBe(1);
    expect(diffSpinner.msg.seq).toBe(2);
    expect(diffSpinner.msg.lineCount).toBe(120);
    expect(Array.isArray(diffSpinner.msg.changedLines)).toBe(true);
    expect((diffSpinner.msg.changedLines as Array<{ index: number; text: string }>).length).toBe(1);
    expect((diffSpinner.msg.changedLines as Array<{ index: number; text: string }>)[0]?.index).toBe(78);

    // Reconstruct and assert byte-for-byte equality with normalized screen
    const reconstructed2 = applyTerminalLineDiff(
      String(diffInit.msg.lines),
      diffSpinner.msg as unknown as WsTerminalDiffMessage
    );
    const expectedNormalized2 = normalizeTerminalAnsi(liveScreen);
    expect(reconstructed2).toBe(expectedNormalized2);

    // Header-negotiated client got identical diff
    expect(headerSpinner.msg.baseSeq).toBe(1);
    expect(headerSpinner.msg.seq).toBe(2);

    // Wire-byte reduction >= 85% vs both legacy full frame and normalized full frame
    const savingsVsLegacyPct = (1 - diffSpinner.rawBytes / legacySpinner.rawBytes) * 100;
    const savingsVsNormalizedFullPct = (1 - diffSpinner.rawBytes / diffInit.rawBytes) * 100;
    expect(savingsVsLegacyPct).toBeGreaterThanOrEqual(85);
    expect(savingsVsNormalizedFullPct).toBeGreaterThanOrEqual(85);
    console.info(
      `[PR6 measured wire bytes] legacy=${legacySpinner.rawBytes}B, normalizedFull=${diffInit.rawBytes}B, frame_diff=${diffSpinner.rawBytes}B (savings: ${savingsVsLegacyPct.toFixed(1)}% vs legacy, ${savingsVsNormalizedFullPct.toFixed(1)}% vs normalized full)`
    );

    // 4) Client sends { type: "resync" } -> receives immediate full frame with seq=3
    const resyncPromise = waitForMessage(diffWs, (m) => m.type === "terminal" && m.seq === 3);
    diffWs.send(JSON.stringify({ type: "resync" }));
    const resyncFrame = await resyncPromise;
    expect(resyncFrame.msg.lines).toBe(expectedNormalized2);

    // 5) Remote credential scrubbing runs BEFORE diffing so raw secrets never appear in frame_diff
    const secretDiffPromise = waitForMessage(diffWs, (m) => m.type === "frame_diff" && m.seq === 4);
    const fakeSecret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
    rawRemoteSecretScreen = build120LineAnsiScreen("/", {
      index: 12,
      text: `\x1b[33mAPI_KEY=${fakeSecret}\x1b[0m   `,
    });
    const secretDiff = await secretDiffPromise;
    const diffJson = JSON.stringify(secretDiff.msg);
    expect(diffJson).not.toContain(fakeSecret);
    expect(diffJson).toContain("[secret hidden]");

    // 6) Remote safety invariants preserved on terminal-diff-v1 stream (ctrl+d and '!' shell-escape refused)
    const ctrlDResPromise = waitForMessage(diffWs, (m) => m.type === "input_result");
    diffWs.send(JSON.stringify({ type: "input", keys: ["ctrl+d"] }));
    const ctrlDRes = await ctrlDResPromise;
    expect(ctrlDRes.msg.ok).toBe(false);
    expect(String(ctrlDRes.msg.error)).toContain("blocked remotely");

    const bangResPromise = waitForMessage(diffWs, (m) => m.type === "input_result");
    diffWs.send(JSON.stringify({ type: "input", text: "!whoami" }));
    const bangRes = await bangResPromise;
    expect(bangRes.msg.ok).toBe(false);
    expect(String(bangRes.msg.error)).toContain("Shell-escape");

    // 7) Sealed private Space (w9T:p1) still blocked 403 remotely even with caps=terminal-diff-v1
    const privateErr = await new Promise<Error>((resolve, reject) => {
      const privWs = new WebSocket(
        `ws://127.0.0.1:${rPort}/api/terminal/w9T:p1/ws?format=ansi&caps=${TERMINAL_DIFF_CAPABILITY}`,
        { headers: remoteHeaders }
      );
      privWs.once("error", resolve);
      privWs.once("open", () => {
        privWs.close();
        reject(new Error("Expected 403 rejection on private pane"));
      });
    });
    expect(privateErr.message).toContain("403");
  });

  it("defers backpressure-dropped forced resyncs to the next poll tick instead of spinning a tight retry loop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-pr6-bp-"));
    cleanupHandles.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const cfg = await Effect.runPromise(
      loadConfig({
        stateDir: tmpDir,
        port: 0,
        tailnet: {
          enabled: true,
          port: 8766,
          host: "desk.example.ts.net",
          https: true,
          logins: ["owner@example.com"],
          deviceDays: 30,
        },
        security: { localLockMode: "timeout_15m", requireHardwareKeys: false },
      })
    );

    const store = createSqliteEventStore(":memory:");
    const fixture = buildDemoFixture();
    const screen = build120LineAnsiScreen("|");
    let readCount = 0;
    const baseHerdr = makeHerdrAdapter({
      deskV1StateDir: path.join(tmpDir, "v1"),
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: "Alice",
      privacy: { shareableRoots: [os.homedir(), "/Users/alice/Code"], allowSyntheticPaths: true },
      store,
      fixture,
    });
    const herdr: HerdrAdapterApi = {
      ...baseHerdr,
      readPaneTerminal(paneId, readOpts) {
        if (paneId === "w2D:p8S") {
          readCount += 1;
          return Effect.succeed({
            ok: true,
            paneId,
            lines: screen,
            local: false,
            format: readOpts?.format ?? "ansi",
            source: readOpts?.source ?? "visible",
          } satisfies TerminalReadResponse);
        }
        return baseHerdr.readPaneTerminal(paneId, readOpts);
      },
    };

    const guard = makeSecurityGuard({
      localPort: 8765,
      devOrigins: [],
      tailnet: cfg.tailnet,
      requireHardwareKeys: false,
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      store,
      herdr,
      fixtureDecisions: fixture.decisions,
    });
    const rollover = makeRolloverAdapter({
      seatsDir: cfg.seatsDir,
      store,
      fixtureMode: true,
    });
    let srvRef: ReturnType<typeof createDeskServer> | null = null;
    const voice = makeVoiceService({
      cfg: cfg.voice,
      userName: cfg.userName,
      stateDir: cfg.stateDir,
      getSnapshot: () => srvRef!.getSnapshot(),
      herdr,
      askJake,
      store,
    });

    const remoteSrv = createDeskServer(
      { cfg, guard, store, herdr, askJake, rollover, voice },
      {
        portKind: "remote",
        pollMs: 60_000,
        wsMaxTerminalBufferedBytes: 1024,
        wsMaxTerminalConsecutiveDrops: 3,
      }
    );
    srvRef = remoteSrv;
    cleanupHandles.push(() => remoteSrv.close());

    const rPort = await listenServer(remoteSrv.server);
    await remoteSrv.refreshSnapshot();

    const rawDeviceKey = "pr6-bp-device-key-0123456789abcdef0123456789abcdef";
    store.upsertDevice("dev-pr6-bp", "Backpressure Test", rawDeviceKey, Date.now() + 86_400_000);
    const remoteHeaders = {
      Host: "desk.example.ts.net",
      "Tailscale-User-Login": "owner@example.com",
      Authorization: `Bearer ${rawDeviceKey}`,
      "X-Forwarded-Proto": "https",
    };

    const ws = new WebSocket(
      `ws://127.0.0.1:${rPort}/api/terminal/w2D:p8S/ws?format=ansi&caps=${TERMINAL_DIFF_CAPABILITY}`,
      { headers: remoteHeaders }
    );
    cleanupHandles.push(() => ws.close());

    const init = await waitForMessage(ws, (m) => m.type === "terminal" && m.seq === 1);
    expect(init.msg.seq).toBe(1);

    // Simulate transient server-side send backpressure (>1024B, <4*1024B)
    const origDesc = Object.getOwnPropertyDescriptor(WebSocket.prototype, "bufferedAmount");
    let simulatedBuffered = 0;
    Object.defineProperty(WebSocket.prototype, "bufferedAmount", {
      configurable: true,
      get() {
        if (simulatedBuffered > 0) return simulatedBuffered;
        return origDesc?.get ? origDesc.get.call(this) : 0;
      },
    });
    cleanupHandles.push(() => {
      if (origDesc) Object.defineProperty(WebSocket.prototype, "bufferedAmount", origDesc);
    });

    // Trigger forced resync while backed up; must NOT spin in a tight loop or evict client
    simulatedBuffered = 2048;
    readCount = 0;
    ws.send(JSON.stringify({ type: "resync" }));
    await new Promise((r) => setTimeout(r, 120));

    expect(ws.readyState).toBe(WebSocket.OPEN);
    // At most 1 resync read + 1 scheduled 250ms poll read (never >= 3 tight-loop spins)
    expect(readCount).toBeLessThanOrEqual(2);

    // Drain backpressure -> next 250ms poll tick delivers the deferred forced full frame (seq=2)
    const recoveredPromise = waitForMessage(ws, (m) => m.type === "terminal" && m.seq === 2);
    simulatedBuffered = 0;
    const recovered = await recoveredPromise;
    expect(recovered.msg.lines).toBe(normalizeTerminalAnsi(screen));
  });
});
