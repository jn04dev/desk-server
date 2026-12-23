import crypto from "node:crypto";
import { Effect, Schema } from "effect";
import type { Hono } from "hono";
import {
  PermissionRespondRequest,
  type DeskSnapshot,
  type Space,
} from "@desk-v2/schema";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import { extractPromptFingerprintHashFromPermId } from "../adapters/permissionKeys.js";
import { normalizePermissionActionPayload } from "../adapters/permissionOptions.js";
import { PROMPT_CHANGED_ERROR } from "../adapters/permissionResponder.js";
import { hasRemoteShellEscape, isLocalRecord } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import type { HardwareAuthController } from "../security/cryptoAuth.js";
import { timingSafeEqualHex, type DeviceLookup, type PortKind, type SecurityGuardApi } from "../security/guard.js";
import type { EventStoreApi } from "../store/sqlite.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

const HASHED_PERM_ID_RE = /^perm-(w[A-Za-z0-9]+:p[A-Za-z0-9]+)-([0-9a-f]{8,64})$/i;

export function registerPermissionRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly store?: EventStoreApi;
    readonly guard?: SecurityGuardApi;
    readonly deviceLookup?: DeviceLookup;
    readonly hardwareAuth?: HardwareAuthController;
    readonly deskWorkspaceLabel?: string;
    readonly herdr: HerdrAdapterApi;
    readonly getSnapshot: () => DeskSnapshot;
    readonly findPaneOwner: (paneId: string) => Space | undefined;
    readonly localUnlock: LocalUnlockController;
    readonly triggerRefresh: () => void;
  }
): void {
  const {
    portKind,
    store,
    guard,
    deviceLookup,
    deskWorkspaceLabel = "DESK",
    herdr,
    getSnapshot,
    findPaneOwner,
    localUnlock,
    triggerRefresh,
  } = ctx;
  const protectedDeskLabel = deskWorkspaceLabel.trim().toUpperCase() || "DESK";

  app.post("/api/permissions/:id/respond", async (c) => {
    const permId = c.req.param("id");
    // Astra R2 HIGH #3 + R3 HIGH #4: Snapshot device identity and credential source BEFORE
    // awaiting c.req.json(), so forgetting/expiring a sqlite OR legacy_v1 device mid-body-read
    // or while queued on the pane mutex is always caught.
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const authDeviceSource =
      (c.get("authDeviceSource" as never) as "sqlite" | "legacy_v1" | null) ?? null;
    const authDeviceTokenHash =
      (c.get("authDeviceTokenHash" as never) as string | null) ?? null;

    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(PermissionRespondRequest)(body);
    if (decoded._tag === "Left") {
      return c.json(
        { delivered: false, paneId: "", refused: true, error: "valid permission response payload required" },
        400
      );
    }

    const req = decoded.right;
    const snap = getSnapshot();
    const perm = snap.permissions.find((p) => p.id === permId);
    const hashedMatch = HASHED_PERM_ID_RE.exec(permId);
    const parsedPermPaneId = hashedMatch ? hashedMatch[1]! : null;
    const parsedPermHash = hashedMatch ? hashedMatch[2]!.toLowerCase() : null;
    const reqPaneId = req.paneId?.trim() || "";
    const resolvedPaneId = reqPaneId || perm?.paneId || parsedPermPaneId || "";

    if (!resolvedPaneId) {
      return c.json(
        {
          delivered: false,
          paneId: "",
          refused: true,
          error: portKind === "remote"
            ? "Unknown or mismatched permission prompts cannot be answered remotely."
            : "Unknown permission prompt and paneId was omitted.",
        },
        portKind === "remote" ? 403 : 404
      );
    }

    if ((perm && reqPaneId && perm.paneId !== reqPaneId) || (parsedPermPaneId && reqPaneId && parsedPermPaneId !== reqPaneId)) {
      return c.json(
        { delivered: false, paneId: reqPaneId, refused: true, error: "permission id does not match pane id" },
        portKind === "remote" ? 403 : 400
      );
    }

    const keys = "keys" in req && Array.isArray(req.keys) ? req.keys : [];
    const hasMixedInputMode =
      keys.length > 0 &&
      (req.action !== undefined ||
        req.optionKey !== undefined ||
        (typeof req.text === "string" && req.text.trim().length > 0) ||
        (typeof req.responseText === "string" && req.responseText.trim().length > 0));
    if (hasMixedInputMode) {
      return c.json(
        {
          delivered: false,
          paneId: resolvedPaneId,
          refused: true,
          error: "Provide either explicit keys OR a semantic action/optionKey/responseText, not both.",
        },
        400
      );
    }
    const normalized = normalizePermissionActionPayload({
      action: req.action,
      optionKey: req.optionKey,
      text: req.text,
      responseText: req.responseText,
    });
    if (normalized.kind === "error") {
      return c.json(
        { delivered: false, paneId: resolvedPaneId, refused: true, error: normalized.error },
        400
      );
    }

    const responseText = normalized.kind === "semantic" ? normalized.responseText : "";
    const optionKey = normalized.kind === "option" ? normalized.optionKey : undefined;

    if (!optionKey && !responseText.trim() && keys.length === 0) {
      return c.json(
        { delivered: false, paneId: resolvedPaneId, refused: true, error: "responseText, keys, or action is required" },
        400
      );
    }

    const bodyFp = typeof req.promptFingerprint === "string" ? req.promptFingerprint.trim().toLowerCase() : "";
    const permIdHash = parsedPermHash ?? extractPromptFingerprintHashFromPermId(permId, resolvedPaneId) ?? "";

    const ownerSpace = perm
      ? snap.spaces.find((s) => s.spaceKey === perm.spaceKey)
      : findPaneOwner(resolvedPaneId);
    const targetPane = ownerSpace?.panes.find((p) => p.paneId === resolvedPaneId);

    let isPrivateRemote = false;
    let remoteUnlockHash: string | null = null;
    if (portKind === "remote") {
      remoteUnlockHash = localUnlock.getRequestUnlockHash(c);
      const localUnlocked = remoteUnlockHash !== null;
      const isValidStaleHashedId = Boolean(parsedPermPaneId === resolvedPaneId && parsedPermHash);
      if (!perm && !isValidStaleHashedId) {
        return c.json(
          {
            delivered: false,
            paneId: resolvedPaneId,
            refused: true,
            error: "Unknown or mismatched permission prompts cannot be answered remotely.",
          },
          403
        );
      }
      if (perm && perm.paneId !== resolvedPaneId) {
        return c.json(
          {
            delivered: false,
            paneId: resolvedPaneId,
            refused: true,
            error: "Unknown or mismatched permission prompts cannot be answered remotely.",
          },
          403
        );
      }
      if (!ownerSpace || !targetPane) {
        return c.json(
          {
            delivered: false,
            paneId: resolvedPaneId,
            refused: true,
            error: "Unknown permission pane cannot be answered remotely.",
          },
          403
        );
      }
      if (ownerSpace.label.trim().toUpperCase() === protectedDeskLabel) {
        return c.json(
          {
            delivered: false,
            paneId: resolvedPaneId,
            refused: true,
            error: `${protectedDeskLabel} workspace cannot receive remote permission input.`,
          },
          403
        );
      }
      if (targetPane.agent === "shell" || targetPane.agent === "unknown" || targetPane.role === "retired") {
        return c.json(
          {
            delivered: false,
            paneId: resolvedPaneId,
            refused: true,
            error: "Shell, unknown, or retired panes cannot receive remote permission input.",
          },
          403
        );
      }
      isPrivateRemote = (perm ? isLocalRecord(perm) : targetPane.local) || isSpacePrivateForRemote(ownerSpace);
      if (isPrivateRemote && !localUnlocked) {
        return c.json(
          {
            delivered: false,
            paneId: resolvedPaneId,
            refused: true,
            error: "Private local permission prompts require local access or Face ID unlock.",
          },
          403
        );
      }
      if (isPrivateRemote && localUnlocked) {
        c.header("Cache-Control", "no-store");
      }
      if (keys.some((k) => k === "ctrl+d" || k === "ctrl+z" || k === "f6" || k === "f7")) {
        return c.json(
          {
            delivered: false,
            paneId: resolvedPaneId,
            refused: true,
            error: "Disallowed key for remote permission response.",
          },
          403
        );
      }
      if (responseText && hasRemoteShellEscape(responseText)) {
        return c.json(
          {
            delivered: false,
            paneId: resolvedPaneId,
            refused: true,
            error: "Shell-escape prefix ('!') is blocked remotely.",
          },
          403
        );
      }
      // Valid stale hashed prompt ID on an authorized, unlocked pane -> prompt changed since snapshot (F-B1)
      if (!perm && isValidStaleHashedId) {
        return c.json(
          {
            delivered: false,
            paneId: resolvedPaneId,
            refused: true,
            reason: "prompt_changed",
            error: PROMPT_CHANGED_ERROR,
          },
          409
        );
      }
    }

    if (bodyFp && permIdHash && bodyFp !== permIdHash) {
      return c.json(
        {
          delivered: false,
          paneId: resolvedPaneId,
          refused: true,
          reason: "prompt_changed",
          error: PROMPT_CHANGED_ERROR,
        },
        409
      );
    }

    const initialPermWasLocal = perm ? isLocalRecord(perm) : false;

    const expectedPromptFingerprint =
      bodyFp || permIdHash || perm?.promptFingerprint?.trim().toLowerCase() || undefined;

    // Astra HIGH #5 + R2 HIGH #3 + R3 HIGH #3/#4: Dynamically re-verify active credential
    // (both sqlite AND legacy_v1), fresh snapshot pane/space eligibility, and live privacy + unlock
    // right after body read AND inside the per-pane mutex before sending keys / fallback Enter.
    const assertAuthorized =
      portKind === "remote"
        ? () => {
            if (!deviceId) {
              return {
                ok: false as const,
                status: 403,
                error: "Paired device credential is required for remote permission input.",
              };
            }
            const credSource: "sqlite" | "legacy_v1" = authDeviceSource ?? "sqlite";
            const lookup = deviceLookup ?? store;
            let credActive = false;
            if (guard && lookup) {
              credActive = guard.isDeviceCredentialActive(deviceId, credSource, lookup, authDeviceTokenHash);
            } else if (lookup?.isDeviceActive) {
              try {
                credActive = lookup.isDeviceActive(deviceId, credSource, authDeviceTokenHash);
              } catch {
                credActive = false;
              }
            } else if (credSource === "sqlite" && store) {
              const nowMs = Date.now();
              try {
                credActive = store
                  .listDevices()
                  .some(
                    (d) =>
                      d.id === deviceId &&
                      d.expiresAt > nowMs &&
                      (!authDeviceTokenHash || timingSafeEqualHex(d.keyHash, authDeviceTokenHash))
                  );
              } catch {
                credActive = false;
              }
            }
            if (!credActive) {
              return {
                ok: false as const,
                status: 403,
                error: "Paired device was revoked or expired while permission reply was in flight.",
              };
            }

            const currentSnap = getSnapshot();
            const currentPerm =
              currentSnap.permissions.find((p) => p.id === permId) ??
              currentSnap.permissions.find((p) => p.paneId === resolvedPaneId);
            if (currentPerm && currentPerm.paneId !== resolvedPaneId) {
              return {
                ok: false as const,
                status: 403,
                error: "Unknown or mismatched permission prompts cannot be answered remotely.",
              };
            }
            const currentOwnerSpace = currentPerm
              ? currentSnap.spaces.find((s) => s.spaceKey === currentPerm.spaceKey)
              : currentSnap.spaces.find((s) => s.panes.some((p) => p.paneId === resolvedPaneId));
            const currentTargetPane = currentOwnerSpace?.panes.find((p) => p.paneId === resolvedPaneId);
            if (!currentOwnerSpace || !currentTargetPane) {
              return {
                ok: false as const,
                status: 403,
                error: "Unknown permission pane cannot be answered remotely.",
              };
            }
            if (currentOwnerSpace.label.trim().toUpperCase() === protectedDeskLabel) {
              return {
                ok: false as const,
                status: 403,
                error: `${protectedDeskLabel} workspace cannot receive remote permission input.`,
              };
            }
            if (
              currentTargetPane.agent === "shell" ||
              currentTargetPane.agent === "unknown" ||
              currentTargetPane.role === "retired"
            ) {
              return {
                ok: false as const,
                status: 403,
                error: "Shell, unknown, or retired panes cannot receive remote permission input.",
              };
            }
            const currentIsPrivate =
              initialPermWasLocal ||
              (currentPerm ? isLocalRecord(currentPerm) : false) ||
              currentTargetPane.local ||
              isSpacePrivateForRemote(currentOwnerSpace);
            if (currentIsPrivate && !localUnlock.isUnlockHashActive(remoteUnlockHash, deviceId)) {
              return {
                ok: false as const,
                status: 403,
                error: "Private local permission prompts require local access or Face ID unlock.",
              };
            }
            return { ok: true as const };
          }
        : undefined;

    if (assertAuthorized) {
      const postBodyAuth = assertAuthorized();
      if (!postBodyAuth.ok) {
        return c.json(
          {
            delivered: false,
            paneId: resolvedPaneId,
            refused: true,
            reason: "unauthorized",
            error: postBodyAuth.error,
          },
          403
        );
      }
    }

    // Derive a deterministic prompt-bound 5-second dedupe key if client omitted requestId so double-taps
    // never fire twice while a distinct follow-up prompt on the same pane still goes through
    const fallbackDedupe = crypto
      .createHash("sha256")
      .update(
        `${permId}:${resolvedPaneId}:${perm?.detectedAt ?? ""}:${perm?.promptText ?? ""}:${req.action ?? ""}:${optionKey ?? responseText}:${keys.join(",")}:${Math.floor(Date.now() / 5000)}`
      )
      .digest("hex")
      .slice(0, 16);
    const requestId = req.requestId?.trim() || `perm-auto-${fallbackDedupe}`;
    const res = await Effect.runPromise(
      herdr.respondPermission(resolvedPaneId, {
        responseText: optionKey ? undefined : responseText,
        optionKey,
        parsedOptions: perm?.options,
        keys: keys.length > 0 ? keys : undefined,
        expectedPromptFingerprint,
        assertAuthorized,
        requestId,
        dedupeScope: deviceId ?? "local",
        agent: perm?.agent ?? targetPane?.agent,
        remotePort: portKind === "remote",
        deviceId,
        portKind,
        spaceKey: ownerSpace?.spaceKey ?? null,
        isPrivate: Boolean(
          initialPermWasLocal ||
            (perm ? isLocalRecord(perm) : false) ||
            targetPane?.local ||
            isSpacePrivateForRemote(ownerSpace)
        ),
        requireBiometricForAlways: false,
        biometricVerified: false,
      })
    );
    triggerRefresh();
    // An answer confirmed early is also refreshed early, maybe before a next dialog is drawn: look again.
    if (res.delivered && herdr.permissionPostSendWaitMs > 0) {
      setTimeout(triggerRefresh, herdr.permissionPostSendWaitMs).unref();
    }
    const status = res.delivered
      ? 200
      : res.reason === "unauthorized" ||
        res.reason === "biometric_required" ||
        res.reason === "biometric_invalid"
      ? 403
      : res.stillBlocked ||
        res.reason === "prompt_changed" ||
        res.reason === "prompt_already_answered" ||
        res.reason === "cannot_identify_allow_option"
      ? 409
      : res.refused
      ? 400
      : res.uncertain
      ? 504
      : 500;
    return c.json(res, status);
  });
}
