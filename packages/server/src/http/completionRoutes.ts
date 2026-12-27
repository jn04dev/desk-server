import type { Hono } from "hono";
import type { AgentCompletionEvent } from "@desk-v2/schema";
import type { CompletionWatcherApi } from "../events/completionWatcher.js";
import { extractRemoteDeviceCredential, type DeviceLookup, type PortKind } from "../security/guard.js";
import { createWsLiveCheck } from "../security/wsLiveCheck.js";

const HEARTBEAT_MS = 15_000;
const MAX_STREAMS = 8;
const MAX_UNREAD_CHUNKS = 64;

/**
 * `GET /api/events/completions`: a server-sent event for each agent that finishes work, for companions that
 * should not have to poll. The `/api/*` guard decides who may open it. After that the stream lasts no longer
 * than the credential that opened it: that is checked before every event and heartbeat.
 */
export function registerCompletionRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly completions: CompletionWatcherApi;
    readonly deviceLookup: DeviceLookup;
    readonly shutdown: AbortSignal;
    readonly heartbeatMs?: number;
  }
): void {
  let streams = 0;

  app.get("/api/events/completions", (c) => {
    if (streams >= MAX_STREAMS) return c.json({ error: "Too many event streams are open." }, 503);
    const cred =
      ctx.portKind === "remote"
        ? extractRemoteDeviceCredential({
            authorization: c.req.header("authorization"),
            cookie: c.req.header("cookie"),
          })
        : null;
    const rawKey = cred && "rawKey" in cred ? cred.rawKey : null;
    const deviceId = ctx.portKind === "remote" ? ((c.get("authDeviceId" as never) as string | null | undefined) ?? null) : null;
    // Without both, the live check would treat the caller as the local port and never end the stream.
    if (ctx.portKind === "remote" && (!rawKey || !deviceId)) return c.json({ error: "This device is not paired." }, 401);
    const liveCheck = createWsLiveCheck({
      deviceLookup: ctx.deviceLookup,
      rawKey,
      deviceId,
      isStopping: () => ctx.shutdown.aborted,
    });

    const encoder = new TextEncoder();
    let stop = () => {};
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          let open = true;
          streams++;
          const close = () => {
            if (!open) return;
            open = false;
            streams--;
            unsubscribe();
            clearInterval(heartbeat);
            ctx.shutdown.removeEventListener("abort", close);
            c.req.raw.signal.removeEventListener("abort", close);
            try {
              controller.close();
            } catch {
              // the client is gone already
            }
          };
          const send = (chunk: string) => {
            if (!open) return;
            // A client that stopped reading must not make the server keep events for it.
            if (liveCheck() || (controller.desiredSize ?? 0) < -MAX_UNREAD_CHUNKS) return close();
            controller.enqueue(encoder.encode(chunk));
          };
          const unsubscribe = ctx.completions.subscribe((ev: AgentCompletionEvent) =>
            send(`id: ${ev.id}\nevent: completion\ndata: ${JSON.stringify(ev)}\n\n`)
          );
          const heartbeat = setInterval(() => send(": keep-alive\n\n"), ctx.heartbeatMs ?? HEARTBEAT_MS);
          heartbeat.unref();
          ctx.shutdown.addEventListener("abort", close);
          c.req.raw.signal.addEventListener("abort", close);
          stop = close;
          send("retry: 5000\n\n");
        },
        cancel() {
          stop();
        },
      }
    );
    return c.body(body, 200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
  });
}
