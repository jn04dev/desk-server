import { Schema } from "effect";
import type { Context, Hono } from "hono";
import {
  MASTER_FILE_MAX_QUERY_CHARS,
  MasterFileKind,
  MasterFilePinRequest,
  MasterFileRecencyBucket,
  type ProjectsResponse,
} from "@desk-v2/schema";
import {
  MASTER_FILE_DEFAULT_LIMIT,
  type MasterFileIndexApi,
  type MasterFileIndexQuery,
} from "../adapters/masterFileIndex.js";
import type { PortKind } from "../security/guard.js";
import { readJsonBounded } from "./agendaRoutes.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

const REMOTE_LOCKED_ERROR = "Unlock private local access to view Mac Mini files remotely.";
const MAX_PIN_BODY_BYTES = 16 * 1024;
const MAX_LIMIT = 10_000;

function parseQuery(c: Context): MasterFileIndexQuery | { readonly error: string } {
  const q = c.req.query("q");
  const project = c.req.query("project");
  if ((q?.length ?? 0) > MASTER_FILE_MAX_QUERY_CHARS || (project?.length ?? 0) > MASTER_FILE_MAX_QUERY_CHARS) {
    return { error: `'q' and 'project' are limited to ${MASTER_FILE_MAX_QUERY_CHARS} characters.` };
  }
  // An empty parameter means "no filter", so a client can always send all of them.
  const kind = c.req.query("kind") || undefined;
  if (kind !== undefined && !Schema.is(MasterFileKind)(kind)) return { error: "Unknown 'kind'." };
  const bucket = c.req.query("bucket") || undefined;
  if (bucket !== undefined && !Schema.is(MasterFileRecencyBucket)(bucket)) return { error: "Unknown 'bucket'." };
  const rawLimit = c.req.query("limit") || String(MASTER_FILE_DEFAULT_LIMIT);
  if (!/^[1-9]\d{0,8}$/.test(rawLimit)) return { error: "'limit' must be a positive whole number." };
  const limit = Math.min(Number(rawLimit), MAX_LIMIT);
  return { q, project, kind, bucket, limit, refresh: c.req.query("refresh") === "1" };
}

/**
 * Master File Index API on the local (8765) and remote (8766) listeners. The `/api/*` guard has already
 * checked the host, the `Origin` of every mutation and the paired device. As for file previews, a remote
 * caller also needs unlocked local access, checked again after every await in case it was withdrawn meanwhile.
 */
export function registerMasterFileIndexRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly masterFileIndex: MasterFileIndexApi;
    readonly localUnlock: LocalUnlockController;
    readonly isDeviceCredentialActive: (
      deviceId: string,
      source: "sqlite" | "legacy_v1",
      expectedTokenHash?: string | null
    ) => boolean;
  }
): void {
  const { portKind, masterFileIndex, localUnlock, isDeviceCredentialActive } = ctx;

  const mayAccess = (c: Context): boolean => {
    if (portKind === "local") return true;
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    if (!deviceId || localUnlock.getRequestUnlockHash(c) === null) return false;
    const source = (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? "sqlite";
    return isDeviceCredentialActive(deviceId, source, (c.get("authDeviceTokenHash" as never) as string | null) ?? null);
  };
  const locked = (c: Context) => c.json({ ok: false, locked: true, error: REMOTE_LOCKED_ERROR }, 403);
  const setPrivateHeaders = (c: Context) => {
    c.header("Cache-Control", "private, no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
  };

  // Names only, never a path or a pattern, so a paired device may read it without unlocking local access.
  app.get("/api/projects", (c) => {
    setPrivateHeaders(c);
    const response: ProjectsResponse = { ok: true, version: 1, projects: masterFileIndex.registryProjects() };
    return c.json(response);
  });

  app.get("/api/files/index", async (c) => {
    setPrivateHeaders(c);
    if (!mayAccess(c)) return locked(c);
    const query = parseQuery(c);
    if ("error" in query) return c.json({ ok: false, error: query.error }, 400);
    const response = await masterFileIndex.query(query);
    return mayAccess(c) ? c.json(response) : locked(c);
  });

  app.post("/api/files/pins", async (c) => {
    setPrivateHeaders(c);
    if (!mayAccess(c)) return locked(c);
    const body = await readJsonBounded(c.req.raw, MAX_PIN_BODY_BYTES);
    if (!mayAccess(c)) return locked(c);
    if (!body.ok) return c.json({ ok: false, error: "Valid JSON pin body is required." }, body.status);
    const decoded = Schema.decodeUnknownEither(MasterFilePinRequest)(body.value);
    if (decoded._tag === "Left") {
      return c.json({ ok: false, error: "'targetType' (file or project) and 'target' are required." }, 400);
    }
    const res = await masterFileIndex.addPin(decoded.right);
    if (!mayAccess(c)) return locked(c);
    if (!res.ok) return c.json({ ok: false, error: res.error }, res.status);
    return c.json({ ok: true, pin: res.pin, pins: res.pins }, res.created ? 201 : 200);
  });

  app.delete("/api/files/pins/:id", async (c) => {
    setPrivateHeaders(c);
    if (!mayAccess(c)) return locked(c);
    const res = await masterFileIndex.removePin(c.req.param("id"));
    if (!mayAccess(c)) return locked(c);
    if (!res.ok) return c.json({ ok: false, error: res.error }, res.status);
    return c.json({ ok: true, pin: res.pin, pins: res.pins });
  });
}
