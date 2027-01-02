import type { Hono } from "hono";
import type { DeskSnapshot } from "@desk-v2/schema";
import type { AthenaIndexServiceApi } from "../athena/service.js";
import { ATHENA_LANES, parseLanes } from "../athena/recallEngine.js";
import type { PortKind } from "../security/guard.js";

const LOOPBACK_ONLY_ERROR = "ATHENA index endpoints are restricted to local loopback (127.0.0.1) only.";

const FORBIDDEN_PROXY_HEADERS = [
  "tailscale-user-login",
  "tailscale-funnel-request",
  "x-forwarded-for",
  "x-forwarded-host",
] as const;

export function registerAthenaRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly athenaIndex?: AthenaIndexServiceApi;
    readonly getSnapshot: () => DeskSnapshot;
  }
): void {
  const { portKind, athenaIndex, getSnapshot } = ctx;

  // Hard loopback-only gate on every /api/athena* route (defense-in-depth over SecurityGuard)
  app.use("/api/athena/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (portKind !== "local") {
      return c.json({ ok: false, error: LOOPBACK_ONLY_ERROR }, 403);
    }
    for (const hdr of FORBIDDEN_PROXY_HEADERS) {
      const val = c.req.header(hdr);
      if (val && val.trim().length > 0) {
        return c.json({ ok: false, error: LOOPBACK_ONLY_ERROR }, 403);
      }
    }
    await next();
  });

  app.all("/api/athena", (c) => {
    c.header("Cache-Control", "no-store");
    if (portKind !== "local") {
      return c.json({ ok: false, error: LOOPBACK_ONLY_ERROR }, 403);
    }
    return c.json(
      {
        ok: true,
        endpoints: [
          "/api/athena/status",
          "/api/athena/brief",
          "/api/athena/recall",
          "/api/athena/open",
        ],
      },
      200
    );
  });

  if (portKind !== "local") {
    app.all("/api/athena/*", (c) => c.json({ ok: false, error: LOOPBACK_ONLY_ERROR }, 403));
    return;
  }

  const unavailable = () => ({ ok: false, error: "ATHENA index service is not enabled on this server." });

  app.get("/api/athena/status", (c) => {
    if (!athenaIndex) return c.json(unavailable(), 503);
    return c.json(athenaIndex.getStatus(), 200);
  });

  app.get("/api/athena/brief", (c) => {
    if (!athenaIndex) return c.json(unavailable(), 503);
    return c.json(athenaIndex.getBrief(getSnapshot()), 200);
  });

  app.get("/api/athena/recall", (c) => {
    if (!athenaIndex) return c.json(unavailable(), 503);
    const q = c.req.query("q") ?? "";
    const entity = c.req.query("entity") ?? undefined;
    const rawDetail = (c.req.query("detail") ?? "compact").trim().toLowerCase();
    const detail = rawDetail === "full" ? "full" : "compact";
    const includeHistory = c.req.query("include_history") === "1" || c.req.query("include_history") === "true";
    const lanes = parseLanes(c.req.query("lane"));
    if (!lanes) {
      return c.json({ ok: false, error: `Query parameter 'lane' takes ${ATHENA_LANES.join(", ")} or all.` }, 400);
    }

    if (!q.trim() && !(entity && entity.trim())) {
      return c.json({ ok: false, error: "Query parameter 'q' or 'entity' is required." }, 400);
    }
    return c.json(athenaIndex.recall({ q, entity, detail, includeHistory, lanes }), 200);
  });

  app.get("/api/athena/open", (c) => {
    if (!athenaIndex) return c.json(unavailable(), 503);
    const handle = c.req.query("handle") ?? "";
    if (!handle.trim()) {
      return c.json({ ok: false, error: "Query parameter 'handle' is required." }, 400);
    }
    const rawLines = c.req.query("lines");
    const parsedLines = rawLines !== undefined ? Number(rawLines) : undefined;
    if (rawLines !== undefined && (!Number.isFinite(parsedLines) || parsedLines! < 1)) {
      return c.json({ ok: false, error: "Query parameter 'lines' must be a positive integer." }, 400);
    }
    const res = athenaIndex.openHandle({ handle, lines: parsedLines });
    return c.json(res.body, res.status as 200 | 400 | 403 | 404);
  });

  app.post("/api/athena/reindex", async (c) => {
    if (!athenaIndex) return c.json(unavailable(), 503);
    const full = c.req.query("full") === "1";
    const res = await athenaIndex.triggerReindex(full);
    return c.json(res, res.ok ? 200 : 500);
  });
}
