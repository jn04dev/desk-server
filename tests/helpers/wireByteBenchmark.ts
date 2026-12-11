import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { packAudioFrame, unpackAudioFrame, VOICE_SUBPROTOCOL } from "@desk-v2/schema";
import {
  createDeskServer,
  createSqliteEventStore,
  loadConfig,
  makeAskJakeAdapter,
  makeFleetTelemetryAdapter,
  makeHerdrAdapter,
  makeLinearRoadmapAdapter,
  makeRolloverAdapter,
  makeSecurityGuard,
  makeVoiceService,
  type DeskServerHandle,
  type EngineEvent,
  type VoiceConfig,
  type VoiceEngine,
  type VoiceEngineContext,
} from "@desk-v2/server";
import {
  applySyntheticSpaceMutation,
  buildSyntheticBenchmarkBundle,
  buildSyntheticPcm16Frame,
  buildSyntheticTerminalScreen,
} from "./syntheticFixtures.js";
import {
  listenHttpServer,
  measureHttpEndpoint,
  openInstrumentedWs,
  ServerSocketTracker,
  waitForCondition,
  type HttpEndpointBenchmark,
} from "./wireSocketMeter.js";

export {
  listenHttpServer,
  measureHttpEndpoint,
  measureSingleHttpGet,
  openInstrumentedWs,
  ServerSocketTracker,
  type HttpEndpointBenchmark,
  type HttpWireMeasurement,
  type InstrumentedWsClient,
  type SocketSnapshot,
} from "./wireSocketMeter.js";

export interface NbrBenchmarkReport {
  readonly schemaVersion: 1;
  readonly fixture: {
    readonly spaces: number;
    readonly primarySpaceFeedItems: number;
    readonly snapshotJsonBytes: number;
    readonly linearProjects: number;
    readonly linearIssues: number;
    readonly linearJsonBytes: number;
    readonly artifactJsonBytes: number;
  };
  readonly wsSnapshotIdle: {
    readonly ticks: number;
    readonly pollCadenceSeconds: number;
    readonly simulatedDurationSeconds: number;
    readonly negotiatedExtensions: string;
    readonly initialConnect: {
      readonly framesReceived: number;
      readonly payloadBytesReceived: number;
      readonly wireBytesReceived: number;
      readonly wireBytesSent: number;
      readonly wireBytesTotal: number;
    };
    readonly framesReceived: number;
    readonly payloadBytesReceived: number;
    readonly wireBytesReceived: number;
    readonly wireBytesSent: number;
    readonly wireBytesTotal: number;
    readonly wireBytesPerSecond: number;
    readonly projectedMbPerHourPerClient: number;
  };
  readonly wsSnapshotActive: {
    readonly mutations: number;
    readonly negotiatedExtensions: string;
    readonly framesReceived: number;
    readonly payloadBytesReceived: number;
    readonly wireBytesReceived: number;
    readonly wireBytesSent: number;
    readonly wireBytesTotal: number;
    readonly wireBytesPerMutation: number;
  };
  readonly wsTerminal: {
    readonly pollSteps: number;
    readonly changedSteps: number;
    readonly unchangedSteps: number;
    readonly negotiatedExtensions: string;
    readonly framesReceived: number;
    readonly initialFrameWireBytes: number;
    readonly payloadBytesReceived: number;
    readonly wireBytesReceived: number;
    readonly wireBytesSent: number;
    readonly wireBytesTotal: number;
  };
  readonly wsVoice: {
    readonly negotiatedExtensions: string;
    readonly controlFramesSent: number;
    readonly controlFramesReceived: number;
    readonly audioFramesSent: number;
    readonly audioFramesReceived: number;
    readonly audioPayloadBytesSent: number;
    readonly audioPayloadBytesReceived: number;
    readonly wireBytesSent: number;
    readonly wireBytesReceived: number;
    readonly wireBytesTotal: number;
    readonly framingIntact: boolean;
  };
  readonly http: {
    readonly snapshot: HttpEndpointBenchmark;
    readonly linearRoadmap: HttpEndpointBenchmark;
    readonly artifactContent: HttpEndpointBenchmark;
  };
}

function createDeterministicBenchVoiceEngine(
  outboundAudioFrames = 10
): VoiceEngine {
  let emitFn: ((ev: EngineEvent) => void) | null = null;
  let closed = false;

  return {
    name: "lan_worker",
    label: "Synthetic Voice Engine",
    isCloud: false,
    audioOut: "pcm16",
    async status() {
      return {
        engine: "lan_worker",
        label: "Synthetic Voice Engine",
        ready: true,
        isCloud: false,
        audioOut: "pcm16",
        hint: "Deterministic benchmark voice engine",
      };
    },
    async open(_ctx: VoiceEngineContext, emit: (ev: EngineEvent) => void) {
      closed = false;
      emitFn = emit;
      emit({ type: "state", state: "listening" });
    },
    updateContext() {
      // no-op
    },
    sendAudio() {
      // accepted deterministically
    },
    sendText() {
      // no-op
    },
    speakText() {
      // no-op
    },
    sendToolResult() {
      // no-op
    },
    bargeIn() {
      if (!closed) {
        emitFn?.({ type: "barge_in_ack" });
      }
    },
    endTurn() {
      if (closed || !emitFn) return;
      emitFn({
        type: "transcript",
        role: "user",
        text: "Run synthetic status check",
        final: true,
      });
      emitFn({ type: "state", state: "thinking" });
      emitFn({ type: "state", state: "speaking" });
      for (let i = 0; i < outboundAudioFrames; i++) {
        emitFn({
          type: "audio",
          pcm16: buildSyntheticPcm16Frame(24000, 20, 440, i),
          sampleRate: 24000,
        });
      }
      emitFn({ type: "state", state: "listening" });
    },
    close() {
      closed = true;
      emitFn = null;
    },
  };
}

export async function runWireByteBenchmark(): Promise<NbrBenchmarkReport> {
  const bundle = buildSyntheticBenchmarkBundle();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-nbr-bench-"));
  const seatsDir = path.join(tmpDir, "seats");
  fs.mkdirSync(seatsDir, { recursive: true });
  const store = createSqliteEventStore(":memory:");

  let srv: DeskServerHandle | null = null;
  let socketTracker: ServerSocketTracker | null = null;

  try {
    const voiceCfg: VoiceConfig = {
      enabled: true,
      engine: "lan_worker",
      idleResetS: 360,
      sampleRateIn: 16000,
      sampleRateOut: 24000,
      gemini: {
        model: "gemini-2.5-flash-native-audio-preview",
        voiceName: "Aoede",
        apiKeyEnv: "UNUSED_BENCH_KEY",
        apiKeyFile: null,
        keychainService: "unused-bench",
        wsUrl: "wss://unused.example.test/ws",
      },
      lanWorker: { url: "http://127.0.0.1:9", ttsVoice: "synthetic", timeoutS: 5 },
    };

    // Reserve an ephemeral port so SecurityGuard binds the exact local origin
    const probe = http.createServer();
    const port = await listenHttpServer(probe);
    await new Promise<void>((r) => probe.close(() => r()));

    const cfg = await Effect.runPromise(
      loadConfig({
        port,
        seatsDir,
        stateDir: path.join(tmpDir, "state"),
        deskV1StateDir: path.join(tmpDir, "v1"),
        scratchDir: tmpDir,
        voice: voiceCfg,
      })
    );
    const guard = makeSecurityGuard({ localPort: port, devOrigins: [], tailnet: cfg.tailnet });
    const herdr = makeHerdrAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      seatsDir: cfg.seatsDir,
      scratchDir: cfg.scratchDir,
      userName: "Operator",
      store,
      fixture: bundle.deskFixture,
    });
    const askJake = makeAskJakeAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      store,
      fixtureDecisions: bundle.deskFixture.decisions,
    });
    const rollover = makeRolloverAdapter({
      seatsDir: cfg.seatsDir,
      store,
      fixtureMode: true,
    });
    const telemetry = makeFleetTelemetryAdapter({
      deskV1StateDir: cfg.deskV1StateDir,
      fixture: bundle.deskFixture.telemetry,
    });
    const linearRoadmap = makeLinearRoadmapAdapter({
      defaultTeamKey: "SYN",
      fixture: bundle.linearRoadmap,
    });

    const voice = makeVoiceService({
      cfg: voiceCfg,
      userName: "Operator",
      stateDir: cfg.stateDir,
      getSnapshot: () => srv!.getSnapshot(),
      herdr,
      askJake,
      store,
      engineFactory: () => createDeterministicBenchVoiceEngine(10),
    });

    srv = createDeskServer(
      {
        cfg,
        guard,
        store,
        herdr,
        askJake,
        rollover,
        voice,
        telemetry,
        linearRoadmap,
      },
      {
        portKind: "local",
        pollMs: 0,
        wsHeartbeatMs: 0,
        memoryMonitorIntervalMs: 0,
      }
    );

    await srv.refreshSnapshot();
    socketTracker = new ServerSocketTracker(srv.server);

    await new Promise<void>((resolve, reject) => {
      srv!.server.once("error", reject);
      srv!.server.listen(port, "127.0.0.1", () => resolve());
    });

    const origin = `http://127.0.0.1:${port}`;
    const wsHeaders = { Origin: origin };

    // 1) HTTP Benchmarks (before active mutations so snapshot reflects pristine seeded state)
    const httpSnapshot = await measureHttpEndpoint({
      port,
      path: "/api/snapshot",
      headers: wsHeaders,
    });
    const httpLinear = await measureHttpEndpoint({
      port,
      path: "/api/linear/roadmap",
      headers: wsHeaders,
    });
    const httpArtifact = await measureHttpEndpoint({
      port,
      path: `/api/artifacts/${encodeURIComponent(bundle.artifactId)}/content`,
      headers: wsHeaders,
    });

    // 2) WS /api/ws Idle workload (24 poll ticks @ 2.5s cadence = 60s simulated)
    let wsSnapshotIdle!: NbrBenchmarkReport["wsSnapshotIdle"];
    const idleClient = await openInstrumentedWs({
      port,
      path: "/api/ws",
      headers: wsHeaders,
      perMessageDeflate: true,
    });
    try {
      await idleClient.waitForMessages(1);
      const idleSrvSock = socketTracker.getServerSocket(idleClient.clientSocket);
      await idleClient.waitForTcpFlush(idleSrvSock, () => srv!.getMaxWsBufferedBytes());

      const initialSnap = idleClient.snapshot();
      const initialConnect = {
        framesReceived: initialSnap.framesReceived,
        payloadBytesReceived: initialSnap.payloadBytesReceived,
        wireBytesReceived: initialSnap.bytesRead,
        wireBytesSent: initialSnap.bytesWritten,
        wireBytesTotal: initialSnap.bytesRead + initialSnap.bytesWritten,
      };

      const idleTicks = 24;
      const pollCadenceSeconds = 2.5;
      const simulatedDurationSeconds = idleTicks * pollCadenceSeconds;
      for (let i = 0; i < idleTicks; i++) {
        await srv.refreshSnapshot();
        await idleClient.waitForTcpDrain(idleSrvSock, () => srv!.getMaxWsBufferedBytes());
      }
      await idleClient.waitForTcpFlush(idleSrvSock, () => srv!.getMaxWsBufferedBytes());
      const idleDelta = idleClient.deltaSince(initialSnap);

      const wireBytesPerSecond = Number((idleDelta.wireBytesTotal / simulatedDurationSeconds).toFixed(2));
      const projectedMbPerHourPerClient = Number(
        ((idleDelta.wireBytesTotal * (3600 / simulatedDurationSeconds)) / (1024 * 1024)).toFixed(3)
      );

      wsSnapshotIdle = {
        ticks: idleTicks,
        pollCadenceSeconds,
        simulatedDurationSeconds,
        negotiatedExtensions: idleClient.negotiatedExtensions,
        initialConnect,
        framesReceived: idleDelta.framesReceived,
        payloadBytesReceived: idleDelta.payloadBytesReceived,
        wireBytesReceived: idleDelta.wireBytesReceived,
        wireBytesSent: idleDelta.wireBytesSent,
        wireBytesTotal: idleDelta.wireBytesTotal,
        wireBytesPerSecond,
        projectedMbPerHourPerClient,
      };
    } finally {
      await idleClient.closeCleanly();
    }

    // 3) WS /api/ws Active workload (10 semantic mutations across 5 Spaces)
    let wsSnapshotActive!: NbrBenchmarkReport["wsSnapshotActive"];
    const activeClient = await openInstrumentedWs({
      port,
      path: "/api/ws",
      headers: wsHeaders,
      perMessageDeflate: true,
    });
    try {
      await activeClient.waitForMessages(1);
      const activeSrvSock = socketTracker.getServerSocket(activeClient.clientSocket);
      await activeClient.waitForTcpFlush(activeSrvSock, () => srv!.getMaxWsBufferedBytes());

      const activeBaseline = activeClient.snapshot();
      const mutations = 10;
      for (let m = 0; m < mutations; m++) {
        applySyntheticSpaceMutation(bundle.deskFixture, m);
        await srv.refreshSnapshot();
        await activeClient.waitForTcpFlush(activeSrvSock, () => srv!.getMaxWsBufferedBytes());
      }
      const activeDelta = activeClient.deltaSince(activeBaseline);

      wsSnapshotActive = {
        mutations,
        negotiatedExtensions: activeClient.negotiatedExtensions,
        framesReceived: activeDelta.framesReceived,
        payloadBytesReceived: activeDelta.payloadBytesReceived,
        wireBytesReceived: activeDelta.wireBytesReceived,
        wireBytesSent: activeDelta.wireBytesSent,
        wireBytesTotal: activeDelta.wireBytesTotal,
        wireBytesPerMutation: Number((activeDelta.wireBytesTotal / mutations).toFixed(2)),
      };
    } finally {
      await activeClient.closeCleanly();
    }

    // 4) WS /api/terminal/:paneId/ws (initial frame + 8 poll steps: mix of unchanged & 1-line spinner updates)
    let wsTerminal!: NbrBenchmarkReport["wsTerminal"];
    const termClient = await openInstrumentedWs({
      port,
      path: `/api/terminal/${encodeURIComponent(bundle.primaryPaneId)}/ws?format=ansi&source=visible&lines=80`,
      headers: wsHeaders,
      perMessageDeflate: true,
    });
    try {
      await termClient.waitForMessages(1);
      const termSrvSock = socketTracker.getServerSocket(termClient.clientSocket);
      await termClient.waitForTcpFlush(termSrvSock, () => srv!.getMaxWsBufferedBytes());
      const afterInitial = termClient.snapshot();

      const schedule: Array<{ readonly changed: boolean; readonly spinner: string }> = [
        { changed: true, spinner: "⠙" },
        { changed: false, spinner: "⠙" },
        { changed: true, spinner: "⠹" },
        { changed: true, spinner: "⠸" },
        { changed: false, spinner: "⠸" },
        { changed: true, spinner: "⠼" },
        { changed: true, spinner: "⠴" },
        { changed: true, spinner: "✓" },
      ];
      let expectedFrames = afterInitial.framesReceived;
      for (let i = 0; i < schedule.length; i++) {
        const step = schedule[i]!;
        if (step.changed) {
          bundle.deskFixture.terminals[bundle.primaryPaneId] = buildSyntheticTerminalScreen(
            step.spinner,
            i + 1
          );
          expectedFrames += 1;
          await termClient.waitForMessages(expectedFrames, 2_500);
        } else {
          await new Promise((r) => setTimeout(r, 310));
        }
      }
      await termClient.waitForTcpFlush(termSrvSock, () => srv!.getMaxWsBufferedBytes());
      const finalTerm = termClient.snapshot();

      wsTerminal = {
        pollSteps: schedule.length,
        changedSteps: schedule.filter((s) => s.changed).length,
        unchangedSteps: schedule.filter((s) => !s.changed).length,
        negotiatedExtensions: termClient.negotiatedExtensions,
        framesReceived: finalTerm.framesReceived,
        initialFrameWireBytes: afterInitial.bytesRead,
        payloadBytesReceived: finalTerm.payloadBytesReceived,
        wireBytesReceived: finalTerm.bytesRead,
        wireBytesSent: finalTerm.bytesWritten,
        wireBytesTotal: finalTerm.bytesRead + finalTerm.bytesWritten,
      };
    } finally {
      await termClient.closeCleanly();
    }

    // 5) WS /api/voicews (control frames + PCM16 audio bursts + binary framing check)
    const ticketRes = await fetch(`${origin}/api/voice`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({
        action: "session",
        mode: "live",
        spaceKey: bundle.primarySpaceKey,
      }),
    });
    const ticketBody = (await ticketRes.json()) as { ok: boolean; ticket?: string };
    if (!ticketBody.ok || !ticketBody.ticket) {
      throw new Error(`Failed to mint benchmark voice ticket: ${JSON.stringify(ticketBody)}`);
    }

    let wsVoice!: NbrBenchmarkReport["wsVoice"];
    const voiceClient = await openInstrumentedWs({
      port,
      path: "/api/voicews",
      protocols: [VOICE_SUBPROTOCOL, `desk-ticket-${ticketBody.ticket}`],
      headers: wsHeaders,
      perMessageDeflate: true,
    });
    try {
      const hasJsonType = (type: string, extra?: (o: Record<string, unknown>) => boolean) =>
        voiceClient.messages.some((m) => {
          if (m.isBinary) return false;
          try {
            const parsed = JSON.parse(m.data.toString("utf8")) as Record<string, unknown>;
            return parsed.type === type && (!extra || extra(parsed));
          } catch {
            return false;
          }
        });

      const readyOk = await waitForCondition(
        () => hasJsonType("ready") && hasJsonType("state", (o) => o.state === "listening"),
        3_000
      );
      if (!readyOk) {
        throw new Error("Timed out waiting for /api/voicews ready + listening state");
      }

      const voiceSrvSock = socketTracker.getServerSocket(voiceClient.clientSocket);
      const inboundAudioFrames = 10;
      let audioPayloadBytesSent = 0;
      for (let i = 0; i < inboundAudioFrames; i++) {
        const pcm = buildSyntheticPcm16Frame(16000, 20, 320, i);
        const packed = packAudioFrame(pcm, 16000);
        audioPayloadBytesSent += packed.byteLength;
        voiceClient.ws.send(packed);
      }

      let controlFramesSent = 0;
      voiceClient.ws.send(JSON.stringify({ type: "end_turn" }));
      controlFramesSent++;

      const audioReceivedOk = await waitForCondition(
        () => voiceClient.messages.filter((m) => m.isBinary).length >= 10,
        3_000
      );
      if (!audioReceivedOk) {
        throw new Error("Timed out waiting for 10 outbound PCM16 audio frames on /api/voicews");
      }

      voiceClient.ws.send(JSON.stringify({ type: "barge_in" }));
      controlFramesSent++;
      voiceClient.ws.send(JSON.stringify({ type: "ping" }));
      controlFramesSent++;

      const acksOk = await waitForCondition(
        () => hasJsonType("barge_in_ack") && hasJsonType("pong"),
        3_000
      );
      if (!acksOk) {
        throw new Error("Timed out waiting for barge_in_ack and pong on /api/voicews");
      }

      await voiceClient.waitForTcpFlush(voiceSrvSock);

      let audioFramesReceived = 0;
      let audioPayloadBytesReceived = 0;
      let controlFramesReceived = 0;
      let framingIntact = true;

      for (const msg of voiceClient.messages) {
        if (msg.isBinary) {
          audioFramesReceived++;
          audioPayloadBytesReceived += msg.data.byteLength;
          const unpacked = unpackAudioFrame(msg.data);
          if (!unpacked || unpacked.sampleRate !== 24000 || unpacked.pcm16.byteLength !== 960) {
            framingIntact = false;
          }
        } else {
          controlFramesReceived++;
          try {
            JSON.parse(msg.data.toString("utf8"));
          } catch {
            framingIntact = false;
          }
        }
      }

      const finalVoice = voiceClient.snapshot();
      wsVoice = {
        negotiatedExtensions: voiceClient.negotiatedExtensions,
        controlFramesSent,
        controlFramesReceived,
        audioFramesSent: inboundAudioFrames,
        audioFramesReceived,
        audioPayloadBytesSent,
        audioPayloadBytesReceived,
        wireBytesSent: finalVoice.bytesWritten,
        wireBytesReceived: finalVoice.bytesRead,
        wireBytesTotal: finalVoice.bytesRead + finalVoice.bytesWritten,
        framingIntact,
      };
    } finally {
      await voiceClient.closeCleanly();
    }

    const linearIssues = bundle.linearRoadmap.projects.reduce((sum, p) => sum + p.issues.length, 0);

    return {
      schemaVersion: 1,
      fixture: {
        spaces: bundle.deskFixture.spaces.length,
        primarySpaceFeedItems: bundle.deskFixture.spaces[0]!.feed.length,
        snapshotJsonBytes: httpSnapshot.identity.decodedBodyBytes,
        linearProjects: bundle.linearRoadmap.projects.length,
        linearIssues,
        linearJsonBytes: httpLinear.identity.decodedBodyBytes,
        artifactJsonBytes: httpArtifact.identity.decodedBodyBytes,
      },
      wsSnapshotIdle,
      wsSnapshotActive,
      wsTerminal,
      wsVoice,
      http: {
        snapshot: httpSnapshot,
        linearRoadmap: httpLinear,
        artifactContent: httpArtifact,
      },
    };
  } finally {
    socketTracker?.dispose();
    if (srv) {
      await srv.close();
    }
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function formatBenchmarkSummaryTable(r: NbrBenchmarkReport): string {
  const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
  const rows: Array<[string, string, string, string, string]> = [
    ["Workload", "Frames / Status", "Wire Total", "Encoding / Ext", "Rate / Notes"],
    [
      "WS /api/ws (idle 60s)",
      `${r.wsSnapshotIdle.framesReceived} frames (${r.wsSnapshotIdle.ticks} ticks)`,
      kb(r.wsSnapshotIdle.wireBytesTotal),
      r.wsSnapshotIdle.negotiatedExtensions || "none",
      `${kb(r.wsSnapshotIdle.wireBytesPerSecond)}/s | ${r.wsSnapshotIdle.projectedMbPerHourPerClient.toFixed(2)} MB/hr`,
    ],
    [
      "WS /api/ws (10 mutations)",
      `${r.wsSnapshotActive.framesReceived} frames`,
      kb(r.wsSnapshotActive.wireBytesTotal),
      r.wsSnapshotActive.negotiatedExtensions || "none",
      `${kb(r.wsSnapshotActive.wireBytesPerMutation)}/mutation`,
    ],
    [
      "WS /api/terminal/:id/ws",
      `${r.wsTerminal.framesReceived} frames (${r.wsTerminal.changedSteps} chg / ${r.wsTerminal.unchangedSteps} same)`,
      kb(r.wsTerminal.wireBytesTotal),
      r.wsTerminal.negotiatedExtensions || "none",
      `init ${kb(r.wsTerminal.initialFrameWireBytes)}`,
    ],
    [
      "WS /api/voicews",
      `${r.wsVoice.audioFramesSent}tx/${r.wsVoice.audioFramesReceived}rx audio + ${r.wsVoice.controlFramesReceived} ctrl`,
      kb(r.wsVoice.wireBytesTotal),
      r.wsVoice.negotiatedExtensions || "none",
      `framingIntact=${r.wsVoice.framingIntact}`,
    ],
    [
      "HTTP GET /api/snapshot",
      `${r.http.snapshot.identity.statusCode} / ${r.http.snapshot.acceptCompressed.statusCode}`,
      `${kb(r.http.snapshot.identity.wireBytesReceived)} -> ${kb(r.http.snapshot.acceptCompressed.wireBytesReceived)}`,
      r.http.snapshot.acceptCompressed.contentEncoding ?? "identity",
      `savings ${r.http.snapshot.wireSavingsPct.toFixed(1)}%`,
    ],
    [
      "HTTP GET /api/linear/roadmap",
      `${r.http.linearRoadmap.identity.statusCode} / ${r.http.linearRoadmap.acceptCompressed.statusCode}`,
      `${kb(r.http.linearRoadmap.identity.wireBytesReceived)} -> ${kb(r.http.linearRoadmap.acceptCompressed.wireBytesReceived)}`,
      r.http.linearRoadmap.acceptCompressed.contentEncoding ?? "identity",
      `savings ${r.http.linearRoadmap.wireSavingsPct.toFixed(1)}%`,
    ],
    [
      "HTTP GET /api/artifacts/:id",
      `${r.http.artifactContent.identity.statusCode} / ${r.http.artifactContent.acceptCompressed.statusCode}`,
      `${kb(r.http.artifactContent.identity.wireBytesReceived)} -> ${kb(r.http.artifactContent.acceptCompressed.wireBytesReceived)}`,
      r.http.artifactContent.acceptCompressed.contentEncoding ?? "identity",
      `savings ${r.http.artifactContent.wireSavingsPct.toFixed(1)}%`,
    ],
  ];

  const widths = [0, 1, 2, 3, 4].map((col) => Math.max(...rows.map((row) => row[col]!.length)));
  const fmtRow = (row: [string, string, string, string, string]) =>
    `| ${row.map((cell, i) => cell.padEnd(widths[i]!)).join(" | ")} |`;
  const sep = `|-${widths.map((w) => "-".repeat(w)).join("-|-")}-|`;

  return [
    "",
    "=== NBR Wire-Byte & Idle-Bandwidth Benchmark ===",
    `Fixture: ${r.fixture.spaces} Spaces (${r.fixture.primarySpaceFeedItems} primary feed items, snapshot ${kb(r.fixture.snapshotJsonBytes)}), Linear ${r.fixture.linearProjects} projects / ${r.fixture.linearIssues} issues (${kb(r.fixture.linearJsonBytes)}), Artifact ${kb(r.fixture.artifactJsonBytes)}`,
    fmtRow(rows[0]!),
    sep,
    ...rows.slice(1).map(fmtRow),
    "",
  ].join("\n");
}

export function formatBenchmarkJsonLine(report: NbrBenchmarkReport): string {
  return `NBR_BENCHMARK_JSON:${JSON.stringify(report)}`;
}
