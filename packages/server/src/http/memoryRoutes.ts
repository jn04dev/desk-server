import { Schema } from "effect";
import type { Context, Hono } from "hono";
import { MEMORY_MAX_QUERY_CHARS, MEMORY_MAX_SEARCH_LIMIT, MemoryProvider } from "@desk-v2/schema";
import type { MemoryServiceApi } from "../memory/service.js";
import { decodeMemorySettingsPatch } from "../memory/settings.js";
import type { PortKind } from "../security/guard.js";
import { readJsonBounded } from "./agendaRoutes.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

const REMOTE_LOCKED_ERROR = "Unlock private local access to view agent history remotely.";
const COLD_ROOT_LOCAL_ONLY = "The archive folder can only be chosen on the computer that runs Desk.";
const MAX_SETTINGS_BODY_BYTES = 4 * 1024;

/**
 * Tiered agent memory API. History is private, so as for file previews a remote caller needs a paired
 * device and unlocked local access, checked again after every await in case it was withdrawn meanwhile.
 */
export function registerMemoryRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly memory: MemoryServiceApi;
    readonly localUnlock: LocalUnlockController;
    readonly isDeviceCredentialActive: (
      deviceId: string,
      source: "sqlite" | "legacy_v1",
      expectedTokenHash?: string | null
    ) => boolean;
  }
): void {
  const { portKind, memory, localUnlock, isDeviceCredentialActive } = ctx;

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

  app.get("/api/memory/stats", async (c) => {
    setPrivateHeaders(c);
    if (!mayAccess(c)) return locked(c);
    const stats = await memory.getStats();
    return mayAccess(c) ? c.json(stats) : locked(c);
  });

  app.get("/api/memory/search", (c) => {
    setPrivateHeaders(c);
    if (!mayAccess(c)) return locked(c);
    const query = c.req.query("q") ?? "";
    if (query.length > MEMORY_MAX_QUERY_CHARS) {
      return c.json({ ok: false, error: `'q' is limited to ${MEMORY_MAX_QUERY_CHARS} characters.` }, 400);
    }
    const provider = c.req.query("provider") || undefined;
    if (provider !== undefined && !Schema.is(MemoryProvider)(provider)) {
      return c.json({ ok: false, error: "Unknown 'provider'." }, 400);
    }
    const rawLimit = c.req.query("limit") || undefined;
    if (rawLimit !== undefined && !/^[1-9]\d{0,8}$/.test(rawLimit)) {
      return c.json({ ok: false, error: "'limit' must be a positive whole number." }, 400);
    }
    const limit = rawLimit === undefined ? undefined : Math.min(Number(rawLimit), MEMORY_MAX_SEARCH_LIMIT);
    return c.json(memory.search(query, provider, limit));
  });

  app.get("/api/memory/settings", (c) => {
    setPrivateHeaders(c);
    if (!mayAccess(c)) return locked(c);
    return c.json({ ok: true, settings: memory.getSettings() });
  });

  app.patch("/api/memory/settings", async (c) => {
    setPrivateHeaders(c);
    if (!mayAccess(c)) return locked(c);
    const body = await readJsonBounded(c.req.raw, MAX_SETTINGS_BODY_BYTES);
    if (!mayAccess(c)) return locked(c);
    if (!body.ok) return c.json({ ok: false, error: "Valid JSON settings are required." }, body.status);
    const patch = decodeMemorySettingsPatch(body.value);
    if (!patch) return c.json({ ok: false, error: "Unknown setting, or a value out of range." }, 400);
    // Sending back the folder in force is no change, so a client may send all the settings it shows.
    const current = memory.getSettings().coldRoot;
    if (portKind !== "local" && patch.coldRoot !== undefined && patch.coldRoot !== current) {
      return c.json({ ok: false, error: COLD_ROOT_LOCAL_ONLY }, 403);
    }
    const { coldRoot, ...rest } = patch;
    const result = memory.updateSettings(portKind === "local" && coldRoot !== undefined ? patch : rest);
    if (!result.ok) return c.json({ ok: false, error: result.error }, result.status);
    return c.json({ ok: true, settings: result.settings });
  });
}
