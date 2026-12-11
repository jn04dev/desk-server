import http from "node:http";
import zlib from "node:zlib";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { LinearRoadmapSnapshot } from "@desk-v2/schema";
import { buildSyntheticBenchmarkBundle } from "./helpers/syntheticFixtures.js";
import {
  formatBenchmarkJsonLine,
  formatBenchmarkSummaryTable,
  listenHttpServer,
  measureHttpEndpoint,
  openInstrumentedWs,
  runWireByteBenchmark,
  ServerSocketTracker,
} from "./helpers/wireByteBenchmark.js";

describe("NBR wire-byte & idle-bandwidth benchmark harness", () => {
  it("verifies socket-level wire-byte accounting truthfully detects HTTP gzip and WS permessage-deflate savings", async () => {
    const samplePayload = JSON.stringify({
      ok: true,
      items: Array.from({ length: 200 }, (_, i) => ({
        id: `item-${i}`,
        status: "healthy",
        summary: `Synthetic verification record #${i} with repeatable structured fields for compression testing.`,
      })),
    });
    const rawBuf = Buffer.from(samplePayload, "utf8");
    const gzipBuf = zlib.gzipSync(rawBuf);

    const server = http.createServer((req, res) => {
      const accept = String(req.headers["accept-encoding"] ?? "");
      if (accept.includes("gzip")) {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          "Content-Length": String(gzipBuf.byteLength),
        });
        res.end(gzipBuf);
      } else {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(rawBuf.byteLength),
        });
        res.end(rawBuf);
      }
    });

    const wss = new WebSocketServer({
      server,
      path: "/compressed-ws",
      perMessageDeflate: true,
    });
    wss.on("connection", (ws) => {
      ws.send(samplePayload);
    });

    const tracker = new ServerSocketTracker(server);
    const port = await listenHttpServer(server);
    try {
      // 1) HTTP gzip wire savings check (verify real TCP socket counters, including headers)
      const httpRes = await measureHttpEndpoint({ port, path: "/test" });
      expect(httpRes.identity.statusCode).toBe(200);
      expect(httpRes.identity.contentEncoding).toBeNull();
      expect(httpRes.identity.wireBodyBytes).toBe(rawBuf.byteLength);
      expect(httpRes.identity.wireBytesSent).toBeGreaterThan(0);
      expect(httpRes.identity.wireBytesReceived).toBeGreaterThan(rawBuf.byteLength);
      expect(httpRes.acceptCompressed.statusCode).toBe(200);
      expect(httpRes.acceptCompressed.contentEncoding).toBe("gzip");
      expect(httpRes.acceptCompressed.wireBodyBytes).toBe(gzipBuf.byteLength);
      expect(httpRes.acceptCompressed.decodedBodyBytes).toBe(rawBuf.byteLength);
      expect(httpRes.acceptCompressed.wireBytesSent).toBeGreaterThan(0);
      expect(httpRes.acceptCompressed.wireBytesReceived).toBeGreaterThan(gzipBuf.byteLength);
      expect(httpRes.acceptCompressed.wireBytesReceived).toBeLessThan(httpRes.identity.wireBytesReceived * 0.35);
      expect(httpRes.wireSavingsPct).toBeGreaterThan(65);

      // 2) WS permessage-deflate wire savings check
      const wsClient = await openInstrumentedWs({
        port,
        path: "/compressed-ws",
        perMessageDeflate: true,
      });
      try {
        await wsClient.waitForMessages(1);
        await wsClient.waitForTcpFlush(tracker.getServerSocket(wsClient.clientSocket));
        const snap = wsClient.snapshot();
        expect(wsClient.negotiatedExtensions).toContain("permessage-deflate");
        expect(snap.payloadBytesReceived).toBe(rawBuf.byteLength);
        // Actual TCP wire bytes received (including HTTP 101 headers) must be dramatically smaller than uncompressed payload
        expect(snap.bytesRead).toBeLessThan(rawBuf.byteLength * 0.35);
      } finally {
        await wsClient.closeCleanly();
      }
    } finally {
      tracker.dispose();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("measures deterministic baseline wire bytes across WS (idle, active, terminal, voice) and HTTP endpoints", async () => {
    // Validate synthetic Linear roadmap fixture against strict Effect Schema
    const bundle = buildSyntheticBenchmarkBundle();
    expect(Schema.decodeUnknownEither(LinearRoadmapSnapshot)(bundle.linearRoadmap)._tag).toBe("Right");

    const report = await runWireByteBenchmark();

    console.log(formatBenchmarkSummaryTable(report));
    console.log(formatBenchmarkJsonLine(report));

    // Fixture sanity: 5 Spaces, 150 primary feed items, ~350-400 KB snapshot, ~1 MB Linear roadmap, ~128 KB artifact
    expect(report.schemaVersion).toBe(1);
    expect(report.fixture.spaces).toBe(5);
    expect(report.fixture.primarySpaceFeedItems).toBe(150);
    expect(report.fixture.snapshotJsonBytes).toBeGreaterThanOrEqual(340 * 1024);
    expect(report.fixture.snapshotJsonBytes).toBeLessThanOrEqual(410 * 1024);
    expect(report.fixture.linearJsonBytes).toBeGreaterThanOrEqual(900 * 1024);
    expect(report.fixture.linearJsonBytes).toBeLessThanOrEqual(1_400 * 1024);
    expect(report.fixture.artifactJsonBytes).toBeGreaterThanOrEqual(120 * 1024);

    // WS /api/ws Idle (forward-compatible: allows 0 frames once idle suppression ships in PR 2)
    expect(report.wsSnapshotIdle.ticks).toBe(24);
    expect(report.wsSnapshotIdle.simulatedDurationSeconds).toBe(60);
    expect(report.wsSnapshotIdle.initialConnect.framesReceived).toBe(1);
    expect(report.wsSnapshotIdle.initialConnect.wireBytesReceived).toBeGreaterThan(0);
    expect(report.wsSnapshotIdle.framesReceived).toBeGreaterThanOrEqual(0);
    expect(report.wsSnapshotIdle.wireBytesTotal).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(report.wsSnapshotIdle.projectedMbPerHourPerClient)).toBe(true);

    // WS /api/ws Active (10 semantic mutations must push frames with positive wire bytes)
    expect(report.wsSnapshotActive.mutations).toBe(10);
    expect(report.wsSnapshotActive.framesReceived).toBeGreaterThanOrEqual(10);
    expect(report.wsSnapshotActive.wireBytesReceived).toBeGreaterThan(0);
    expect(report.wsSnapshotActive.wireBytesTotal).toBeGreaterThan(0);

    // WS /api/terminal/:paneId/ws (initial frame + 6 changed spinner updates; 2 unchanged polls suppressed)
    expect(report.wsTerminal.pollSteps).toBe(8);
    expect(report.wsTerminal.changedSteps).toBe(6);
    expect(report.wsTerminal.unchangedSteps).toBe(2);
    expect(report.wsTerminal.framesReceived).toBe(7);
    expect(report.wsTerminal.initialFrameWireBytes).toBeGreaterThan(0);
    expect(report.wsTerminal.wireBytesTotal).toBeGreaterThan(report.wsTerminal.initialFrameWireBytes);

    // WS /api/voicews (control + PCM16 bursts with binary framing completely intact)
    expect(report.wsVoice.framingIntact).toBe(true);
    expect(report.wsVoice.audioFramesSent).toBe(10);
    expect(report.wsVoice.audioFramesReceived).toBe(10);
    expect(report.wsVoice.controlFramesSent).toBeGreaterThanOrEqual(3);
    expect(report.wsVoice.controlFramesReceived).toBeGreaterThanOrEqual(4);
    expect(report.wsVoice.wireBytesSent).toBeGreaterThan(report.wsVoice.audioPayloadBytesSent);
    expect(report.wsVoice.wireBytesReceived).toBeGreaterThan(report.wsVoice.audioPayloadBytesReceived);

    // HTTP endpoints: positive wire measurements for both identity and gzip/deflate-capable requests
    for (const ep of [report.http.snapshot, report.http.linearRoadmap, report.http.artifactContent]) {
      expect(ep.identity.statusCode).toBe(200);
      expect(ep.acceptCompressed.statusCode).toBe(200);
      expect(ep.identity.wireBytesSent).toBeGreaterThan(0);
      expect(ep.identity.wireBytesReceived).toBeGreaterThan(ep.identity.wireBodyBytes);
      expect(ep.acceptCompressed.wireBytesSent).toBeGreaterThan(0);
      expect(ep.acceptCompressed.wireBytesReceived).toBeGreaterThan(ep.acceptCompressed.wireBodyBytes);
      expect(ep.identity.decodedBodyBytes).toBe(ep.acceptCompressed.decodedBodyBytes);
    }
  });
});
