import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import WebSocket from "ws";

export interface HttpWireMeasurement {
  readonly statusCode: number;
  readonly contentEncoding: string | null;
  readonly wireBytesReceived: number;
  readonly wireBytesSent: number;
  readonly wireBytesTotal: number;
  readonly wireBodyBytes: number;
  readonly decodedBodyBytes: number;
}

export interface HttpEndpointBenchmark {
  readonly path: string;
  readonly identity: HttpWireMeasurement;
  readonly acceptCompressed: HttpWireMeasurement;
  readonly wireSavingsPct: number;
}

export interface SocketSnapshot {
  readonly bytesRead: number;
  readonly bytesWritten: number;
  readonly framesReceived: number;
  readonly payloadBytesReceived: number;
}

export interface InstrumentedWsClient {
  readonly ws: WebSocket;
  readonly clientSocket: net.Socket;
  readonly negotiatedExtensions: string;
  readonly messages: Array<{ readonly isBinary: boolean; readonly data: Buffer }>;
  snapshot: () => SocketSnapshot;
  deltaSince: (snap: SocketSnapshot) => {
    readonly framesReceived: number;
    readonly payloadBytesReceived: number;
    readonly wireBytesReceived: number;
    readonly wireBytesSent: number;
    readonly wireBytesTotal: number;
  };
  waitForMessages: (count: number, timeoutMs?: number) => Promise<void>;
  waitForTcpDrain: (serverSocket: net.Socket | undefined, getServerBuffered?: () => number) => Promise<void>;
  waitForTcpFlush: (serverSocket: net.Socket | undefined, getServerBuffered?: () => number) => Promise<void>;
  closeCleanly: () => Promise<void>;
}

export class ServerSocketTracker {
  private readonly byRemotePort = new Map<number, net.Socket>();
  private readonly onConnection: (sock: net.Socket) => void;

  constructor(private readonly server: http.Server) {
    this.onConnection = (sock: net.Socket) => {
      const rPort = sock.remotePort;
      if (typeof rPort === "number") {
        this.byRemotePort.set(rPort, sock);
        sock.once("close", () => {
          if (this.byRemotePort.get(rPort) === sock) {
            this.byRemotePort.delete(rPort);
          }
        });
      }
    };
    this.server.on("connection", this.onConnection);
  }

  getServerSocket(clientSocket: net.Socket): net.Socket | undefined {
    const lPort = clientSocket.localPort;
    return typeof lPort === "number" ? this.byRemotePort.get(lPort) : undefined;
  }

  dispose(): void {
    this.server.off("connection", this.onConnection);
    this.byRemotePort.clear();
  }
}

export async function listenHttpServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

export async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  stepMs = 5
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

function decodeHttpBody(raw: Buffer, contentEncoding: string | null): Buffer {
  const enc = (contentEncoding ?? "").trim().toLowerCase();
  if (!enc || enc === "identity") return raw;
  if (enc === "gzip" || enc === "x-gzip") return zlib.gunzipSync(raw);
  if (enc === "deflate") return zlib.inflateSync(raw);
  if (enc === "br") return zlib.brotliDecompressSync(raw);
  throw new Error(`Unsupported Content-Encoding in benchmark: ${enc}`);
}

export async function measureSingleHttpGet(opts: {
  readonly port: number;
  readonly path: string;
  readonly acceptEncoding: string;
  readonly headers?: Record<string, string>;
}): Promise<{ readonly measurement: HttpWireMeasurement; readonly decodedText: string }> {
  return new Promise((resolve, reject) => {
    let clientSocket: net.Socket | null = null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        path: opts.path,
        method: "GET",
        agent: false,
        headers: {
          "Accept-Encoding": opts.acceptEncoding,
          Connection: "close",
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        if (!clientSocket && res.socket) {
          clientSocket = res.socket;
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          const rawBody = Buffer.concat(chunks);
          const rawEncodingHeader = res.headers["content-encoding"];
          const contentEncoding =
            typeof rawEncodingHeader === "string" && rawEncodingHeader.trim().length > 0
              ? rawEncodingHeader.trim().toLowerCase()
              : null;
          const sock = clientSocket ?? res.socket;
          try {
            const decoded = decodeHttpBody(rawBody, contentEncoding);
            if (!sock) {
              throw new Error(`Failed to capture net.Socket for HTTP GET ${opts.path}`);
            }
            const wireBytesReceived = sock.bytesRead;
            const wireBytesSent = sock.bytesWritten;
            resolve({
              measurement: {
                statusCode: res.statusCode ?? 0,
                contentEncoding,
                wireBytesReceived,
                wireBytesSent,
                wireBytesTotal: wireBytesReceived + wireBytesSent,
                wireBodyBytes: rawBody.byteLength,
                decodedBodyBytes: decoded.byteLength,
              },
              decodedText: decoded.toString("utf8"),
            });
          } catch (err) {
            reject(err);
          } finally {
            sock?.destroy();
          }
        });
        res.on("error", (err) => {
          (clientSocket ?? res.socket)?.destroy();
          reject(err);
        });
      }
    );
    req.on("socket", (sock) => {
      clientSocket = sock;
    });
    req.on("error", (err) => {
      clientSocket?.destroy();
      reject(err);
    });
    req.end();
  });
}

export async function measureHttpEndpoint(opts: {
  readonly port: number;
  readonly path: string;
  readonly headers?: Record<string, string>;
}): Promise<HttpEndpointBenchmark> {
  const idRes = await measureSingleHttpGet({
    port: opts.port,
    path: opts.path,
    acceptEncoding: "identity",
    headers: opts.headers,
  });
  const compRes = await measureSingleHttpGet({
    port: opts.port,
    path: opts.path,
    acceptEncoding: "gzip, deflate",
    headers: opts.headers,
  });

  JSON.parse(idRes.decodedText);
  JSON.parse(compRes.decodedText);

  const savings =
    idRes.measurement.wireBytesReceived > 0
      ? Number(
          (
            (1 - compRes.measurement.wireBytesReceived / idRes.measurement.wireBytesReceived) *
            100
          ).toFixed(2)
        )
      : 0;

  return {
    path: opts.path,
    identity: idRes.measurement,
    acceptCompressed: compRes.measurement,
    wireSavingsPct: savings,
  };
}

export async function openInstrumentedWs(opts: {
  readonly port: number;
  readonly path: string;
  readonly protocols?: string[];
  readonly headers?: Record<string, string>;
  readonly perMessageDeflate?: boolean;
}): Promise<InstrumentedWsClient> {
  let capturedSocket: net.Socket | null = null;
  let negotiatedExtensions = "";
  const messages: Array<{ readonly isBinary: boolean; readonly data: Buffer }> = [];
  let payloadBytesReceived = 0;

  const url = `ws://127.0.0.1:${opts.port}${opts.path}`;
  const ws = new WebSocket(url, opts.protocols, {
    headers: opts.headers,
    perMessageDeflate: opts.perMessageDeflate ?? true,
    createConnection: () => {
      const sock = net.connect({ host: "127.0.0.1", port: opts.port });
      capturedSocket = sock;
      return sock;
    },
  });

  ws.on("upgrade", (res) => {
    const ext = res.headers["sec-websocket-extensions"];
    negotiatedExtensions = typeof ext === "string" ? ext.trim() : "";
  });

  ws.on("message", (raw, isBinary) => {
    const buf = Buffer.isBuffer(raw)
      ? raw
      : Array.isArray(raw)
      ? Buffer.concat(raw)
      : Buffer.from(raw);
    payloadBytesReceived += buf.byteLength;
    messages.push({ isBinary, data: buf });
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => {
      reject(new Error(`Unexpected WS status ${res.statusCode ?? 0} on ${opts.path}`));
    });
  });

  const clientSocket =
    capturedSocket ?? (ws as unknown as { _socket?: net.Socket })._socket;
  if (!clientSocket) {
    ws.terminate();
    throw new Error(`Failed to capture net.Socket for WS ${opts.path}`);
  }

  const snapshot = (): SocketSnapshot => ({
    bytesRead: clientSocket.bytesRead,
    bytesWritten: clientSocket.bytesWritten,
    framesReceived: messages.length,
    payloadBytesReceived,
  });

  const deltaSince = (snap: SocketSnapshot) => {
    const wireBytesReceived = Math.max(0, clientSocket.bytesRead - snap.bytesRead);
    const wireBytesSent = Math.max(0, clientSocket.bytesWritten - snap.bytesWritten);
    return {
      framesReceived: messages.length - snap.framesReceived,
      payloadBytesReceived: payloadBytesReceived - snap.payloadBytesReceived,
      wireBytesReceived,
      wireBytesSent,
      wireBytesTotal: wireBytesReceived + wireBytesSent,
    };
  };

  const waitForMessages = async (count: number, timeoutMs = 4_000): Promise<void> => {
    const ok = await waitForCondition(() => messages.length >= count, timeoutMs, 5);
    if (!ok) {
      throw new Error(`Timed out waiting for ${count} WS messages on ${opts.path} (got ${messages.length})`);
    }
  };

  const waitForTcpDrain = async (
    serverSocket: net.Socket | undefined,
    getServerBuffered?: () => number
  ): Promise<void> => {
    await waitForCondition(
      () => {
        const srvBuf = getServerBuffered ? getServerBuffered() : 0;
        if (srvBuf > 0) return false;
        if (!serverSocket) return true;
        return serverSocket.writableLength === 0 && clientSocket.bytesRead >= serverSocket.bytesWritten;
      },
      3_000,
      2
    );
  };

  const waitForTcpFlush = async (
    serverSocket: net.Socket | undefined,
    getServerBuffered?: () => number
  ): Promise<void> => {
    await waitForTcpDrain(serverSocket, getServerBuffered);
    for (let attempt = 0; attempt < 10; attempt++) {
      const r0 = clientSocket.bytesRead;
      const w0 = serverSocket?.bytesWritten ?? r0;
      const m0 = messages.length;
      await new Promise((r) => setTimeout(r, 15));
      const srvBuf = getServerBuffered ? getServerBuffered() : 0;
      if (
        srvBuf === 0 &&
        clientSocket.bytesRead === r0 &&
        (serverSocket ? serverSocket.bytesWritten === w0 && clientSocket.bytesRead >= w0 : true) &&
        messages.length === m0
      ) {
        return;
      }
    }
  };

  const closeCleanly = async (): Promise<void> => {
    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        resolve();
      }, 500);
      ws.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        ws.close(1000, "benchmark done");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  };

  return {
    ws,
    clientSocket,
    negotiatedExtensions,
    messages,
    snapshot,
    deltaSince,
    waitForMessages,
    waitForTcpDrain,
    waitForTcpFlush,
    closeCleanly,
  };
}
