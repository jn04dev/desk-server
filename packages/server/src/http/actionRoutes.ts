import { Effect, Schema } from "effect";
import type { Context, Hono } from "hono";
import { DecideRequest, SendPromptRequest, type DeskSnapshot } from "@desk-v2/schema";
import type { AskJakeAdapterApi } from "../adapters/askJake.js";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import { isLocalRecord } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import type { PortKind } from "../security/guard.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";

export function registerActionRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly herdr: HerdrAdapterApi;
    readonly askJake: AskJakeAdapterApi;
    readonly localUnlock: LocalUnlockController;
    readonly getSnapshot: () => DeskSnapshot;
    readonly triggerRefresh: () => void;
    readonly refreshAfterSend: (paneId: string) => void;
  }
): void {
  const { portKind, herdr, askJake, localUnlock, getSnapshot, triggerRefresh, refreshAfterSend } = ctx;

  const handleSendPrompt = async (c: Context) => {
    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(SendPromptRequest)(body);
    if (decoded._tag === "Left") {
      return c.json({ delivered: false, paneId: "", refused: true, error: "invalid send payload" }, 400);
    }
    const snapshot = getSnapshot();
    const ownerSpace = snapshot.spaces.find((s) =>
      s.panes.some((p) => p.paneId === decoded.right.paneId)
    );
    if (portKind === "remote") {
      const localUnlocked = localUnlock.isRequestLocalUnlocked(c);
      if (!ownerSpace || (isSpacePrivateForRemote(ownerSpace) && !localUnlocked)) {
        return c.json(
          {
            delivered: false,
            paneId: decoded.right.paneId,
            refused: true,
            error: "Private local Spaces can only be messaged from the local Mac.",
          },
          403
        );
      }
    }
    const deviceId = (c.get("authDeviceId" as never) as string | null) ?? null;
    const res = await Effect.runPromise(
      herdr.sendPrompt(decoded.right.paneId, decoded.right.text, decoded.right.requestId, {
        deviceId,
        portKind,
        spaceKey: ownerSpace?.spaceKey ?? null,
        isPrivate: ownerSpace ? isSpacePrivateForRemote(ownerSpace) : true,
      })
    );
    if (res.delivered) refreshAfterSend(res.paneId);
    else triggerRefresh();
    const status = res.delivered
      ? 200
      : res.blockedByPermission || res.reason === "blocked_by_permission"
      ? 409
      : res.refused
      ? 400
      : res.uncertain || res.reason === "timeout"
      ? 504
      : 500;
    return c.json(res, status);
  };

  app.post("/api/send", handleSendPrompt);
  app.post("/api/prompt", handleSendPrompt);

  app.post("/api/decide", async (c) => {
    const body = await c.req.json().catch(() => null);
    const decoded = Schema.decodeUnknownEither(DecideRequest)(body);
    if (decoded._tag === "Left") {
      return c.json({ recorded: false, decisionId: "", refused: true, error: "invalid decide payload" }, 400);
    }
    if (portKind === "remote") {
      const snapshot = getSnapshot();
      const dec = snapshot.decisions.find((d) => d.id === decoded.right.decisionId);
      const ownerSpace = dec ? snapshot.spaces.find((s) => s.spaceKey === dec.spaceKey) : null;
      const isPrivDecision =
        !dec ||
        isLocalRecord(dec) ||
        Boolean(ownerSpace && (ownerSpace.local || ownerSpace.panes.some((p) => p.local)));
      const localUnlocked = localUnlock.isRequestLocalUnlocked(c);
      if (!dec || (isPrivDecision && !localUnlocked)) {
        return c.json(
          {
            recorded: false,
            decisionId: decoded.right.decisionId,
            refused: true,
            error: "Private local decisions require local access or Face ID unlock.",
          },
          403
        );
      }
      if (isPrivDecision && localUnlocked) {
        c.header("Cache-Control", "no-store");
      }
    }
    const res = await Effect.runPromise(
      askJake.answerDecision(
        decoded.right.decisionId,
        decoded.right.answer,
        decoded.right.yes === true,
        decoded.right.requestId
      )
    );
    triggerRefresh();
    return c.json(res, res.recorded ? 200 : res.refused ? 400 : 500);
  });
}
