/**
 * Calls to the Desk Server on this same machine. Every request carries the loopback `Host` and
 * `Origin` that `security/guard.ts` already demands; nothing here loosens that check.
 * `node:http` is used because `fetch` does not let a caller set `Host`.
 */
import http from "node:http";

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export interface LoopbackResponse {
  readonly status: number;
  readonly json: any;
}

export function loopbackJson(
  port: number,
  method: "GET" | "POST",
  apiPath: string,
  body?: unknown,
  timeoutMs = 15_000
): Promise<LoopbackResponse> {
  const authority = `127.0.0.1:${port}`;
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
  return new Promise((resolve, reject) => {
    const unreachable = () => reject(new Error(`cannot reach Desk Server at http://${authority} (is desk-server running?)`));
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: apiPath,
        headers: {
          Host: authority,
          Origin: `http://${authority}`,
          Accept: "application/json",
          ...(payload ? { "Content-Type": "application/json", "Content-Length": String(payload.length) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy();
            reject(new Error("Desk Server response is too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", unreachable);
        res.on("end", () => {
          let json: any = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("timeout")));
    req.on("error", unreachable);
    if (payload) req.write(payload);
    req.end();
  });
}
