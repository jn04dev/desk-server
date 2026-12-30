import { Effect, Schema } from "effect";
import type { Hono } from "hono";
import {
  TerminalInputRequest,
  type DeskSnapshot,
  type Space,
  type TerminalFormat,
  type TerminalSource,
} from "@desk-v2/schema";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import { isPlainShellPane, isRetiredPane } from "../adapters/herdrPanes.js";
import type { SecuritySettingsController } from "../configPersistence.js";
import { hasRemoteShellEscape } from "../privacy.js";
import {
  isSpacePrivateForRemote,
  redactTerminalForRemote,
  REMOTE_REDACTED_TERMINAL_TEXT,
} from "../remotePrivacy.js";
import type { HardwareAuthController } from "../security/cryptoAuth.js";
import type { PortKind } from "../security/guard.js";
import { readCaller, type CallerContext } from "./callerAccess.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";
import { refuseRemoteShellRequest } from "./remoteShellGate.js";

export const PANE_ID_RE = /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/;

export function isPlainShellIn(space: Space | undefined, paneId: string): boolean {
  const pane = space?.panes.find((p) => p.paneId === paneId);
  return pane !== undefined && isPlainShellPane(pane);
}

/**
 * What the checks above assumed about the pane. The adapter looks again just before it types: an agent has
 * other rules than a shell, and one can start or end in between.
 */
export const remoteInputTarget = (space: Space | undefined, paneId: string) =>
  isPlainShellIn(space, paneId) ? { verifyPlainShell: true } : { verifyLiveAgent: true };

/**
 * Shared fail-closed safety policy for remote interactive terminal input (HTTP + WebSocket).
 * Returns an error reason string when refused, or null when allowed.
 */
export function checkRemoteTerminalInputPolicy(
  ownerSpace: Space | undefined,
  paneId: string,
  text: string | undefined,
  keys: ReadonlyArray<string> | undefined,
  deskWorkspaceLabel = "DESK"
): string | null {
  const protectedLabel = deskWorkspaceLabel.trim().toUpperCase() || "DESK";
  if (!ownerSpace || ownerSpace.label.trim().toUpperCase() === protectedLabel) {
    return `${protectedLabel} workspace terminal cannot receive remote input.`;
  }
  const targetPane = ownerSpace.panes.find((p) => p.paneId === paneId);
  if (!targetPane || isRetiredPane(targetPane)) {
    return "Retired or missing panes cannot receive remote terminal input.";
  }
  const keyList = keys ?? [];
  // These two rules keep a remote caller from getting a shell out of an agent. A plain shell already is
  // one: there `!` is ordinary syntax, ctrl+d ends input and ctrl+z suspends a job, so nothing is gained
  // by refusing them and pasted commands would break.
  if (!isPlainShellPane(targetPane)) {
    if (keyList.some((k) => k === "ctrl+d" || k === "ctrl+z")) {
      return "Job-control/EOF keys (ctrl+d, ctrl+z) are blocked remotely.";
    }
    if (text && hasRemoteShellEscape(text)) {
      return "Shell-escape prefix ('!') is blocked remotely.";
    }
  }
  if (isSpacePrivateForRemote(ownerSpace) && keyList.some((k) => k === "f6" || k === "f7")) {
    return "Voice activation keys (f6/f7) are blocked on private local Spaces.";
  }
  return null;
}

export function registerTerminalRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly herdr: HerdrAdapterApi;
    readonly getSnapshot: () => DeskSnapshot;
    readonly findPaneOwner: (paneId: string) => Space | undefined;
    readonly localUnlock: LocalUnlockController;
    readonly hardwareAuth?: HardwareAuthController;
    readonly securitySettings?: SecuritySettingsController;
    readonly isDeviceCredentialActive: CallerContext["isDeviceCredentialActive"];
    readonly deskWorkspaceLabel?: string;
    readonly triggerRefresh: () => void;
  }
): void {
  const {
    portKind,
    herdr,
    getSnapshot,
    findPaneOwner,
    localUnlock,
    deskWorkspaceLabel = "DESK",
    triggerRefresh,
  } = ctx;

  app.get("/api/terminal/:paneId", async (c) => {
    const paneId = c.req.param("paneId");
    if (!PANE_ID_RE.test(paneId)) {
      return c.json({ ok: false, paneId, lines: "", local: true, error: "invalid pane id" }, 400);
    }
    const format: TerminalFormat = c.req.query("format") === "ansi" ? "ansi" : "text";
    const sourceRaw = c.req.query("source");
    const source: TerminalSource =
      sourceRaw === "visible" || (sourceRaw === undefined && format === "ansi") ? "visible" : "recent";
    const rawLines = Number(c.req.query("lines") ?? 80);
    const lines = Number.isFinite(rawLines) ? rawLines : 80;
    const ownerSpace = findPaneOwner(paneId);
    const spaceIsLocal = isSpacePrivateForRemote(ownerSpace);
    const localUnlocked = localUnlock.isRequestLocalUnlocked(c);
    if (portKind === "remote" && (!ownerSpace || (spaceIsLocal && !localUnlocked))) {
      return c.json(
        {
          ok: false,
          paneId,
          lines: REMOTE_REDACTED_TERMINAL_TEXT,
          local: true,
          format,
          source,
          error: "Private or unknown pane terminal is only visible on the local Mac.",
        },
        403
      );
    }
    if (!ownerSpace) {
      return c.json({ ok: false, paneId, lines: "", local: true, format, source, error: "pane not found" }, 404);
    }
    if (portKind === "remote" && spaceIsLocal && localUnlocked) {
      c.header("Cache-Control", "no-store");
    }
    const rawRes = await Effect.runPromise(herdr.readPaneTerminal(paneId, { format, source, lines }));
    const res =
      portKind === "remote" && !localUnlocked
        ? { ...redactTerminalForRemote(rawRes, spaceIsLocal), format, source }
        : rawRes;
    return c.json(res, res.ok ? 200 : 400);
  });

  app.post("/api/terminal/:paneId/input", async (c) => {
    const paneId = c.req.param("paneId");
    if (!PANE_ID_RE.test(paneId)) {
      return c.json({ ok: false, paneId, refused: true, error: "invalid pane id" }, 400);
    }
    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(TerminalInputRequest)(body);
    if (decoded._tag === "Left") {
      return c.json({ ok: false, paneId, refused: true, error: "invalid terminal input payload or disallowed key" }, 400);
    }
    const text = decoded.right.text ?? "";
    const keys = decoded.right.keys ?? [];
    if (!text && keys.length === 0) {
      return c.json({ ok: false, paneId, refused: true, error: "text or keys is required" }, 400);
    }
    // The device may have been forgotten while its request body was still arriving.
    if (!readCaller(c, ctx).isPaired()) {
      return c.json({ ok: false, paneId, refused: true, error: "Device credential is no longer active." }, 403);
    }
    const ownerSpace = findPaneOwner(paneId);
    const localUnlocked = localUnlock.isRequestLocalUnlocked(c);
    if (portKind === "remote" && (!ownerSpace || (isSpacePrivateForRemote(ownerSpace) && !localUnlocked))) {
      return c.json(
        {
          ok: false,
          paneId,
          refused: true,
          error: "Private or unknown panes cannot receive remote terminal input.",
        },
        403
      );
    }
    if (!ownerSpace) {
      return c.json({ ok: false, paneId, refused: true, error: "pane not found" }, 404);
    }
    if (portKind === "remote") {
      const policyError = checkRemoteTerminalInputPolicy(ownerSpace, paneId, text, keys, deskWorkspaceLabel);
      if (policyError) {
        return c.json({ ok: false, paneId, refused: true, error: policyError }, 403);
      }
      const shellRefusal = isPlainShellIn(ownerSpace, paneId) ? refuseRemoteShellRequest(c, ctx) : null;
      if (shellRefusal) {
        return c.json({ ok: false, paneId, refused: true, ...shellRefusal }, 403);
      }
    }
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const res = await Effect.runPromise(
      herdr.sendTerminalInput(paneId, {
        text,
        keys,
        requestId: decoded.right.requestId,
        dedupeScope: deviceId ?? "local",
        ...(portKind === "remote" ? remoteInputTarget(ownerSpace, paneId) : {}),
        deviceId,
        portKind,
        spaceKey: ownerSpace.spaceKey,
        isPrivate: isSpacePrivateForRemote(ownerSpace),
      })
    );
    triggerRefresh();
    return c.json(res, res.ok ? 200 : res.refused ? 400 : 500);
  });

  app.get("/api/terminal/:paneId/ws", (c) => c.json({ error: "WebSocket upgrade required" }, 426));

  app.get("/api/spaces/:spaceKey/terminal", async (c) => {
    const key = c.req.param("spaceKey");
    const space = getSnapshot().spaces.find((s) => s.spaceKey === key);
    const reqPaneId = c.req.query("paneId");
    if (portKind === "remote" && reqPaneId) {
      if (!space || !space.panes.some((p) => p.paneId === reqPaneId)) {
        return c.json({ ok: false, paneId: reqPaneId, lines: "", local: true, error: "pane not found in Space" }, 404);
      }
    }
    const paneId = reqPaneId ?? space?.primaryPaneId ?? "";
    const rawLines = Number(c.req.query("lines") ?? 80);
    const lines = Number.isFinite(rawLines) ? rawLines : 80;
    if (!paneId) {
      return c.json({ ok: false, paneId: "", lines: "", local: true, error: "no pane found" }, 404);
    }
    const spaceIsLocal = isSpacePrivateForRemote(space);
    const localUnlocked = localUnlock.isRequestLocalUnlocked(c);
    if (portKind === "remote" && spaceIsLocal && !localUnlocked) {
      return c.json({
        ok: true,
        paneId,
        lines: REMOTE_REDACTED_TERMINAL_TEXT,
        local: true,
      });
    }
    if (portKind === "remote" && spaceIsLocal && localUnlocked) {
      c.header("Cache-Control", "no-store");
    }
    const rawRes = await Effect.runPromise(herdr.readTerminal(paneId, lines));
    const res = portKind === "remote" && !localUnlocked ? redactTerminalForRemote(rawRes, spaceIsLocal) : rawRes;
    return c.json(res, res.ok ? 200 : 400);
  });
}
