import { Schema } from "effect";
import type { Context, Hono } from "hono";
import {
  BackendSettings,
  HookAgent,
  HookInstallRequest,
  type DeskSnapshot,
  type SystemRefreshResponse,
} from "@desk-v2/schema";
import type { AgentHooks, HookFailure } from "../backend/agentHooks.js";
import type { EmbeddedControl } from "../backend/startBackend.js";
import type { PortKind } from "../security/guard.js";
import { readJsonBounded } from "./agendaRoutes.js";

const MAX_BODY_BYTES = 4 * 1024;
const LOCAL_ONLY = "This is only available on the computer that runs Desk.";
const NOT_EMBEDDED = "Desk uses your own Herdr. Change its settings in Herdr.";
const FAILURE_STATUS: Record<HookFailure, 404 | 409 | 500> = { no_agent: 404, changed: 409, failed: 500 };

/** What the server offers about its backend, shared by both listeners. */
export interface BackendControl {
  readonly embedded: EmbeddedControl | null;
  readonly hooks: AgentHooks;
  /** Looks at Herdr and its event stream at once, without waiting for a delay. */
  readonly wake: () => Promise<void>;
}

export function registerBackendRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly control?: BackendControl;
    readonly refreshFromNow: () => Promise<DeskSnapshot>;
  }
): void {
  const { portKind, control, refreshFromNow } = ctx;
  let refreshing: Promise<SystemRefreshResponse> | null = null;

  const refresh = async (): Promise<SystemRefreshResponse> => {
    await control?.wake();
    const snap = await refreshFromNow();
    return { ok: snap.herdrOnline, herdrOnline: snap.herdrOnline, refreshedAt: snap.generatedAt };
  };

  /** For a Mac that just woke up. Calls at the same time share one look. */
  app.post("/api/system/refresh", async (c) => {
    refreshing ??= refresh().finally(() => {
      refreshing = null;
    });
    try {
      return c.json(await refreshing);
    } catch {
      return c.json({ ok: false, error: "Herdr could not be read." }, 503);
    }
  });

  /** These show or change files and settings of the Mac's user, so not even a paired device may use them. */
  const refuseRemote = (c: Context) => (portKind === "remote" ? c.json({ ok: false, error: LOCAL_ONLY }, 403) : null);
  const readBody = async <A, I>(c: Context, schema: Schema.Schema<A, I>): Promise<A | null> => {
    const body = await readJsonBounded(c.req.raw, MAX_BODY_BYTES);
    if (!body.ok) return null;
    const decoded = Schema.decodeUnknownEither(schema, { onExcessProperty: "error" })(body.value);
    return decoded._tag === "Right" ? decoded.right : null;
  };

  app.get("/api/settings/backend", (c) => {
    const refused = refuseRemote(c);
    if (refused) return refused;
    if (!control?.embedded) return c.json({ ok: false, error: NOT_EMBEDDED }, 409);
    return c.json({ ok: true, settings: control.embedded.settings() });
  });

  app.patch("/api/settings/backend", async (c) => {
    const refused = refuseRemote(c);
    if (refused) return refused;
    if (!control?.embedded) return c.json({ ok: false, error: NOT_EMBEDDED }, 409);
    const settings = await readBody(c, BackendSettings);
    if (!settings) return c.json({ ok: false, error: "detectionRuleUpdates must be true or false" }, 400);
    try {
      const { applied } = await control.embedded.setSettings(settings);
      if (applied) return c.json({ ok: true, settings });
      return c.json({ ok: false, settings, error: "Saved. The running Herdr did not take it and will after its next start." }, 502);
    } catch {
      return c.json({ ok: false, error: "The setting could not be saved." }, 500);
    }
  });

  const agentOf = (c: Context): HookAgent | null => {
    const agent = c.req.param("agent");
    return Schema.is(HookAgent)(agent) ? agent : null;
  };
  const UNKNOWN_AGENT = { ok: false, error: "agent must be claude or codex" };

  app.get("/api/system/agent-hooks/:agent", async (c) => {
    c.header("Cache-Control", "no-store");
    const refused = refuseRemote(c);
    if (refused) return refused;
    const agent = agentOf(c);
    if (!agent || !control) return c.json(UNKNOWN_AGENT, 404);
    const res = await control.hooks.preview(agent);
    return res.ok ? c.json(res.value) : c.json({ ok: false, error: res.error }, FAILURE_STATUS[res.reason]);
  });

  app.post("/api/system/agent-hooks/:agent/install", async (c) => {
    c.header("Cache-Control", "no-store");
    const refused = refuseRemote(c);
    if (refused) return refused;
    const agent = agentOf(c);
    if (!agent || !control) return c.json(UNKNOWN_AGENT, 404);
    const body = await readBody(c, HookInstallRequest);
    if (!body) return c.json({ ok: false, error: "consent: true and the previewId of a preview are required" }, 400);
    const res = await control.hooks.install(agent, body.previewId);
    return res.ok ? c.json({ ...res.value, installed: true }) : c.json({ ok: false, error: res.error }, FAILURE_STATUS[res.reason]);
  });
}
