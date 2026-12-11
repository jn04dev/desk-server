import { Schema } from "effect";
import type { Hono } from "hono";
import {
  EMPTY_LINEAR_ROADMAP_SNAPSHOT,
  LinearStageIssueRequest,
  type LinearRoadmapSnapshot,
} from "@desk-v2/schema";
import type { LinearRoadmapAdapterApi } from "../adapters/linearRoadmap.js";
import {
  buildNonJndRefusalMessage,
  isAllowedLinearWriteIdentifier,
  isAllowedLinearWriteTeam,
  type LinearWriteAdapterApi,
} from "../adapters/linearWrite.js";
import { sanitizeLinearRoadmapForRemote } from "../remotePrivacy.js";
import type { PortKind } from "../security/guard.js";
import { computeEntityTag, ifNoneMatchMatches } from "./httpCache.js";

const UNCONFIGURED_SNAPSHOT: LinearRoadmapSnapshot = {
  ...EMPTY_LINEAR_ROADMAP_SNAPSHOT,
  available: false,
  error: "Linear roadmap service is not configured.",
};

export function registerLinearRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly linearRoadmap?: LinearRoadmapAdapterApi;
    readonly linearWrite?: LinearWriteAdapterApi;
  }
): void {
  const { portKind, linearRoadmap, linearWrite } = ctx;

  const formatResponse = (snap: LinearRoadmapSnapshot): LinearRoadmapSnapshot =>
    portKind === "remote" ? sanitizeLinearRoadmapForRemote(snap) : snap;

  // Serialize directly from the shared adapter snapshot on every read so local (8765) and
  // remote (8766) listeners can never diverge or serve stale 304s after cross-listener mutations.
  const serializeRoadmap = (snap: LinearRoadmapSnapshot): { readonly json: string; readonly etag: string } => {
    const json = JSON.stringify(formatResponse(snap));
    return { json, etag: computeEntityTag(json) };
  };

  app.get("/api/linear/roadmap", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Vary", "Accept-Encoding");
    const snap = linearRoadmap ? await linearRoadmap.ensureLoaded() : UNCONFIGURED_SNAPSHOT;
    const { json, etag } = serializeRoadmap(snap);
    c.header("ETag", etag);
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304);
    }
    c.header("Content-Type", "application/json; charset=UTF-8");
    return c.body(json, 200);
  });

  app.post("/api/linear/refresh", async (c) => {
    c.header("Cache-Control", "no-store");
    const snap = linearRoadmap ? await linearRoadmap.refreshNow() : UNCONFIGURED_SNAPSHOT;
    const { json, etag } = serializeRoadmap(snap);
    c.header("ETag", etag);
    c.header("Content-Type", "application/json; charset=UTF-8");
    return c.body(json, 200);
  });

  app.post("/api/linear/issues/:id/stage", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const issueId = (c.req.param("id") ?? "").trim();
    if (!issueId) {
      return c.json({ ok: false, error: "Linear issue id is required." }, 400);
    }
    const rawBody = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(LinearStageIssueRequest)(rawBody);
    if (decoded._tag === "Left") {
      return c.json(
        {
          ok: false,
          error:
            "Valid JSON body with 'action' (overnight_goal | stretch_goal | staged_next | backlog) is required.",
        },
        400
      );
    }

    // Defense-in-depth fast pre-check against cached roadmap snapshot before touching Linear API.
    if (linearRoadmap) {
      const snap = linearRoadmap.getSnapshot();
      for (const proj of snap.projects) {
        const hit = proj.issues.find((i) => i.id === issueId || i.identifier === issueId);
        if (hit) {
          if (
            !isAllowedLinearWriteTeam(hit.teamKey) ||
            !isAllowedLinearWriteIdentifier(hit.identifier)
          ) {
            return c.json(
              { ok: false, error: buildNonJndRefusalMessage(hit.teamKey) },
              403
            );
          }
          break;
        }
      }
    }

    if (!linearWrite) {
      return c.json({ ok: false, error: "Linear staging service is not configured." }, 503);
    }

    const result = await linearWrite.stageIssue(issueId, decoded.right.action);
    if (!result.ok) {
      return c.json({ ok: false, error: result.error }, result.status);
    }

    return c.json(
      {
        ok: true,
        issueId: result.issueId,
        identifier: result.identifier,
        teamKey: result.teamKey,
        action: result.action,
        stateName: result.stateName,
        stateType: result.stateType,
        labels: result.labels,
      },
      200
    );
  });
}
