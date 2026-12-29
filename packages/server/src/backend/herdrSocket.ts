import net from "node:net";

const MAX_LINE_CHARS = 1_000_000;

export interface HerdrReply {
  readonly result?: {
    readonly type?: string;
    readonly agent?: { readonly agent_status?: string };
    readonly read?: { readonly text?: string };
  };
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

/** One request with one answer, for what the `herdr` command line does not offer or is too slow for. */
export function herdrCall(socketPath: string, method: string, params: unknown, timeoutMs = 5000): Promise<HerdrReply> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (reply: HerdrReply | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (reply) resolve(reply);
      else reject(new Error(`herdr ${method} failed: ${error}`));
    };
    const timer = setTimeout(() => settle(null, "timed out"), timeoutMs);
    const socket = herdrRequest(
      socketPath,
      method,
      params,
      (reply) =>
        reply.error ? settle(null, reply.error.message ?? reply.error.code ?? "unknown error") : settle(reply),
      () => settle(null, "connection closed without an answer")
    );
  });
}

/** Whether anything listens on the socket. */
export function socketAnswers(socketPath: string, timeoutMs = 2000): Promise<boolean> {
  // Node takes an empty path for a TCP port.
  if (!socketPath) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    const settle = (answers: boolean) => {
      socket.destroy();
      resolve(answers);
    };
    socket.setTimeout(timeoutMs, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
}
