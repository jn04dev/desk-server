import { Schema } from "effect";
import type { Context, Hono } from "hono";
import {
  AgendaPatchRequest,
  AgendaReconcileRequest,
  AgendaUpsertRequest,
  type AgendaItem,
  type AgendaLinkInput,
  type AgendaSummary,
  type DeskSnapshot,
} from "@desk-v2/schema";
import type { AgendaCaller, AgendaMutationResult, AgendaServiceApi } from "../adapters/agendaService.js";
import { resolveSpaceRef } from "../adapters/agendaValidation.js";
import {
  isAgendaItemPrivateForRemote,
  redactAgendaForRemote,
  redactAgendaItemLinksForRemote,
} from "../remotePrivacy.js";
import type { PortKind } from "../security/guard.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

const MAX_ITEM_BODY_BYTES = 128 * 1024;
const MAX_RECONCILE_BODY_BYTES = 4 * 1024 * 1024;
const REMOTE_LOCKED_AGENDA_ERROR = "Unlock private local access to modify private or local agenda items.";

type JsonBody = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly status: 400 | 413 };

export async function readJsonBounded(req: Request, maxBytes: number): Promise<JsonBody> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, status: 413 };
  if (!req.body) return { ok: false, status: 400 };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { ok: false, status: 400 };
  }
}

/**
 * Agenda v2 HTTP API, mounted on the local (8765) and remote (8766) listeners.
 * Remote callers are always treated as humans (`actor: "user"`); a locked remote caller never sees or
 * mutates local/private items, never adds file links, and cannot run `reconcile` (local port only).
 */
export function registerAgendaRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly agenda: AgendaServiceApi;
    readonly getSnapshot: () => DeskSnapshot;
    readonly localUnlock: LocalUnlockController;
    /** Recompute the agenda + review queue on the current snapshot and broadcast it (no Herdr poll). */
    readonly publish: () => void;
  }
): void {
  const { portKind, agenda, getSnapshot, localUnlock, publish } = ctx;
  const liveCtx = () => ({ spaces: getSnapshot().spaces });

  const callerFor = (body: { readonly actor?: "user" | "agent"; readonly force?: boolean }): AgendaCaller =>
    portKind === "remote"
      ? { actor: "user" }
      : { actor: body.actor ?? "user", force: body.force === true };

  const access = (c: Context) => {
    const unlocked = localUnlock.isRequestLocalUnlocked(c);
    if (portKind === "remote" && unlocked) c.header("Cache-Control", "private, no-store");
    const locked = portKind === "remote" && !unlocked;
    const privateIds = agenda.privateWorkspaceIds(liveCtx());
    const hidden = (item: AgendaItem | null): boolean => {
      if (!locked || !item) return false;
      if (isAgendaItemPrivateForRemote(item, privateIds)) return true;
      const parent = item.parentId ? agenda.getItem(item.parentId, liveCtx()) : null;
      return Boolean(parent && isAgendaItemPrivateForRemote(parent, privateIds));
    };
    /** Would this write target something a locked remote caller may not touch? */
    const refusesWrite = (body: {
      readonly space?: string | null;
      readonly links?: ReadonlyArray<AgendaLinkInput>;
      readonly parent?: string | null;
      readonly local?: boolean;
    }): boolean => {
      if (!locked) return false;
      if (body.local === true) return true;
      if (body.links?.some((l) => l.kind === "file")) return true;
      const spaces = getSnapshot().spaces;
      const isPrivateRef = (ref: string | null | undefined) => {
        try {
          const id = resolveSpaceRef(ref, spaces);
          return id !== null && agenda.isWorkspacePrivate(id, liveCtx());
        } catch {
          return false;
        }
      };
      if (isPrivateRef(body.space)) return true;
      if (body.links?.some((l) => l.kind === "space" && isPrivateRef(l.target))) return true;
      if (typeof body.parent === "string" && body.parent.trim()) {
        if (hidden(agenda.getItem(body.parent, liveCtx()))) return true;
      }
      return false;
    };
    /** A dismiss or delete cascades to sub-tasks, so every member of the family must be visible. */
    const familyHidden = (ref: string): boolean =>
      locked && agenda.getFamily(ref, liveCtx()).some((member) => hidden(member));
    const filter = (summary: AgendaSummary): AgendaSummary =>
      locked ? redactAgendaForRemote(summary, privateIds, false) ?? summary : summary;
    /** Per-item view for this caller (locked remote: file paths stripped, URLs re-sanitized). */
    const view = (item: AgendaItem): AgendaItem => (locked ? redactAgendaItemLinksForRemote(item) : item);
    return { locked, hidden, familyHidden, refusesWrite, filter, view };
  };

  const lockedResponse = (c: Context) => c.json({ ok: false, locked: true, error: REMOTE_LOCKED_AGENDA_ERROR }, 403);

  const respond = (
    c: Context,
    view: (item: AgendaItem) => AgendaItem,
    res: AgendaMutationResult,
    createdStatus = false
  ) => {
    if (!res.ok) {
      const { ok: _ok, status, ...rest } = res;
      return c.json({ ok: false, ...rest }, status);
    }
    if (res.changed) publish();
    const { ok: _ok, item, ...rest } = res;
    return c.json({ ok: true, ...(item ? { item: view(item) } : {}), ...rest }, createdStatus && res.created ? 201 : 200);
  };

  const itemRef = (c: Context): string => (c.req.param("ref") ?? "").trim();

  app.get("/api/agenda", (c) => {
    const a = access(c);
    const summary = agenda.getSummary(liveCtx(), {
      includeDone: c.req.query("includeDone") === "1",
      includeDismissed: c.req.query("includeDismissed") === "1",
    });
    return c.json(a.filter(summary));
  });

  app.get("/api/agenda/items/:ref", (c) => {
    const a = access(c);
    const item = agenda.getItem(itemRef(c), liveCtx());
    if (!item || a.hidden(item)) return c.json({ ok: false, error: "Agenda item not found." }, 404);
    return c.json({ ok: true, item: a.view(item) });
  });

  app.post("/api/agenda/items", async (c) => {
    const body = await readJsonBounded(c.req.raw, MAX_ITEM_BODY_BYTES);
    if (!body.ok) return c.json({ ok: false, error: "Valid JSON agenda item body is required." }, body.status);
    const decoded = Schema.decodeUnknownEither(AgendaUpsertRequest)(body.value);
    if (decoded._tag === "Left") return c.json({ ok: false, error: "Invalid agenda item payload." }, 400);
    const req = decoded.right;
    // Access is evaluated only after the body has arrived, in the same event-loop turn as the write,
    // so a slow body cannot carry an expired unlock or a stale sealed-Space list into the mutation.
    const a = access(c);
    if (a.locked) {
      // Resolve the target exactly as the service will, so the gate and the write can never disagree.
      const target = agenda.findUpsertTarget(req, liveCtx());
      if (!target.ok) return c.json({ ok: false, error: target.error }, target.status);
      const existing = target.item;
      if (a.hidden(existing) || a.refusesWrite(req)) return lockedResponse(c);
      if (existing?.dismissedAt && a.familyHidden(existing.id)) return lockedResponse(c);
    }
    return respond(c, a.view, agenda.upsert(req, liveCtx(), callerFor(req)), true);
  });

  app.patch("/api/agenda/items/:ref", async (c) => {
    const ref = itemRef(c);
    const body = await readJsonBounded(c.req.raw, MAX_ITEM_BODY_BYTES);
    if (!body.ok) return c.json({ ok: false, error: "Valid JSON patch body is required." }, body.status);
    const decoded = Schema.decodeUnknownEither(AgendaPatchRequest)(body.value);
    if (decoded._tag === "Left") return c.json({ ok: false, error: "Invalid agenda patch payload." }, 400);
    const req = decoded.right;
    const a = access(c); // after the body: see POST above
    if (a.locked) {
      const existing = agenda.getItem(ref, liveCtx());
      if (!existing) return c.json({ ok: false, error: "Agenda item not found." }, 404);
      if (a.hidden(existing) || a.refusesWrite(req)) return lockedResponse(c);
      if (req.dismissed !== undefined && a.familyHidden(ref)) return lockedResponse(c);
    }
    return respond(c, a.view, agenda.patch(ref, req, liveCtx(), callerFor(req)));
  });

  app.delete("/api/agenda/items/:ref", (c) => {
    const a = access(c);
    const ref = itemRef(c);
    if (a.locked) {
      const existing = agenda.getItem(ref, liveCtx());
      if (!existing) return c.json({ ok: false, error: "Agenda item not found." }, 404);
      if (a.hidden(existing) || a.familyHidden(ref)) return lockedResponse(c);
    }
    const actor = c.req.query("actor") === "agent" ? "agent" : "user";
    const caller = callerFor({ actor, force: c.req.query("force") === "1" });
    return respond(c, a.view, agenda.remove(ref, { hard: c.req.query("hard") === "1" }, liveCtx(), caller));
  });

  app.post("/api/agenda/reconcile", async (c) => {
    if (portKind === "remote") {
      return c.json({ ok: false, error: "Agenda reconcile is only available on the local Desk port." }, 403);
    }
    const body = await readJsonBounded(c.req.raw, MAX_RECONCILE_BODY_BYTES);
    if (!body.ok) return c.json({ ok: false, error: "Valid JSON reconcile body is required." }, body.status);
    const decoded = Schema.decodeUnknownEither(AgendaReconcileRequest)(body.value);
    if (decoded._tag === "Left") return c.json({ ok: false, error: "Invalid agenda reconcile payload." }, 400);
    const res = agenda.reconcile(decoded.right, liveCtx());
    if (!res.ok) return c.json({ ok: false, error: res.error }, res.status);
    if (res.created + res.updated + res.pruned + res.skippedUserEdited > 0) publish();
    return c.json(res);
  });
}
