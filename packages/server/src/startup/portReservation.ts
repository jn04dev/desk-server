import http from "node:http";

export interface PortReservation {
  readonly port: number;
  /** From now on `server` answers on the port. */
  readonly handTo: (server: http.Server) => Promise<void>;
  /** Frees the port, unless it was handed over: then it belongs to that server. */
  readonly release: () => Promise<void>;
}

/** Takes the port before anything else starts. Until the real server is ready, every request gets a 503. */
export async function reservePort(port: number, host: string): Promise<PortReservation> {
  const holder = http.createServer((_req, res) => {
    // A connection that stayed open would keep talking to this stand-in.
    res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "1", Connection: "close" });
    res.end(JSON.stringify({ error: "Desk Server is starting" }));
  });
  await new Promise<void>((resolve, reject) => {
    holder.once("error", reject);
    holder.listen(port, host, () => {
      holder.off("error", reject);
      resolve();
    });
  });
  const address = holder.address();
  let handedOver = false;
  return {
    port: typeof address === "object" && address ? address.port : port,
    handTo: (server) =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        // Node lets a server take over the listening socket of another one, so the port is never free in between.
        server.listen(holder, () => {
          handedOver = true;
          server.off("error", reject);
          resolve();
        });
      }),
    release: () =>
      handedOver
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            holder.close(() => resolve());
            holder.closeAllConnections();
          }),
  };
}
