import net from "node:net";

const MAX_LINE_CHARS = 1_000_000;

export interface HerdrReply {
  readonly result?: { readonly type?: string; readonly agent?: { readonly agent_status?: string } };
  readonly error?: { readonly code?: string; readonly message?: string };
}

/** One request on its own connection: Herdr answers a single request per connection. */
export function herdrRequest(
  socketPath: string,
  method: string,
  params: unknown,
  onReply: (reply: HerdrReply) => void,
  onClose: () => void
): net.Socket {
  const socket = net.connect(socketPath);
  let pending = "";
  socket.setEncoding("utf8");
  socket.unref();
  socket.on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    if (pending.length > MAX_LINE_CHARS) socket.destroy();
    for (const line of lines) {
      if (socket.destroyed) return;
      try {
        onReply(JSON.parse(line) as HerdrReply);
      } catch {
        socket.destroy();
      }
    }
  });
  socket.on("error", () => {});
  socket.on("close", onClose);
  socket.write(`${JSON.stringify({ id: `desk:${method}`, method, params })}\n`);
  return socket;
}

/** One request with one answer, for the few actions the `herdr` command line does not offer. */
export function herdrCall(socketPath: string, method: string, params: unknown, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(new Error(`herdr ${method} failed: ${error}`));
      else resolve();
    };
    const timer = setTimeout(() => settle("timed out"), timeoutMs);
    const socket = herdrRequest(
      socketPath,
      method,
      params,
      (reply) => settle(reply.error ? reply.error.message ?? reply.error.code ?? "unknown error" : undefined),
      () => settle("connection closed without an answer")
    );
  });
}
