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

interface CachedRoadmapSerialization {
  readonly snapRef: LinearRoadmapSnapshot;
  readonly updatedAt: number;
  readonly mutationEpoch: number;
  readonly json: string;
  readonly etag: string;
}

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

  let cachedRoadmap: CachedRoadmapSerialization | null = null;
  let mutationEpoch = 0;

  const invalidateCache = () => {
    mutationEpoch += 1;
    cachedRoadmap = null;
  };

  const serializeRoadmap = (snap: LinearRoadmapSnapshot): CachedRoadmapSerialization => {
    if (
      cachedRoadmap &&
      cachedRoadmap.snapRef === snap &&
      cachedRoadmap.updatedAt === snap.updatedAt &&
      cachedRoadmap.mutationEpoch === mutationEpoch
    ) {
      return cachedRoadmap;
    }
    const formatted = formatResponse(snap);
    const json = JSON.stringify(formatted);
    const etag = computeEntityTag(json);
    const entry: CachedRoadmapSerialization = {
      snapRef: snap,
      updatedAt: snap.updatedAt,
      mutationEpoch,
      json,
      etag,
    };
    cachedRoadmap = entry;
    return entry;
  };

  app.get("/api/linear/roadmap", async (c) => {
    c.header("Cache-Control", "private, no-cache");
    c.header("Vary", "Accept-Encoding");
    const snap = linearRoadmap ? await linearRoadmap.ensureLoaded() : UNCONFIGURED_SNAPSHOT;
    const entry = serializeRoadmap(snap);
    c.header("ETag", entry.etag);
    if (ifNoneMatchMatches(c.req.header("if-none-match"), entry.etag)) {
      return c.body(null, 304);
    }
    c.header("Content-Type", "application/json; charset=UTF-8");
    return c.body(entry.json, 200);
  });

  app.post("/api/linear/refresh", async (c) => {
    c.header("Cache-Control", "no-store");
    invalidateCache();
    const snap = linearRoadmap ? await linearRoadmap.refreshNow() : UNCONFIGURED_SNAPSHOT;
    const entry = serializeRoadmap(snap);
    c.header("ETag", entry.etag);
    c.header("Content-Type", "application/json; charset=UTF-8");
    return c.body(entry.json, 200);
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

    invalidateCache();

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
