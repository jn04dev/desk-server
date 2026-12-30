import type http from "node:http";
import type { Duplex } from "node:stream";
import { Effect, Schema } from "effect";
import WebSocket, { type WebSocketServer } from "ws";
import {
  TerminalInputRequest,
  type Space,
  type TerminalFormat,
  type TerminalSource,
} from "@desk-v2/schema";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import { MAX_SNAPSHOT_AGE_MS } from "../adapters/herdrTerminal.js";
import type { PaneViewer } from "../backend/livePanes.js";
import type { SecuritySettingsController } from "../configPersistence.js";
import { isSpacePrivateForRemote, redactTerminalForRemote } from "../remotePrivacy.js";
import type { HardwareAuthController } from "../security/cryptoAuth.js";
import type { DeviceLookup, PortKind, SecurityGuardApi } from "../security/guard.js";
import type { LocalUnlockController } from "./deviceAuthRoutes.js";
import { createShellUpgradeCheck } from "./remoteShellGate.js";
import {
  buildTerminalWsPayload,
  hasTerminalDiffCapability,
  normalizeTerminalOutput,
  splitTerminalLines,
} from "./terminalLineDiff.js";
import { checkRemoteTerminalInputPolicy, isPlainShellIn, PANE_ID_RE, remoteInputTarget } from "./terminalRoutes.js";
import type { WsLiveCheck } from "../security/wsLiveCheck.js";
import { createTerminalControl, isTerminalControlType, type TerminalControl } from "./terminalControl.js";

export const MAX_TERMINAL_WS = 8;
export const TERMINAL_WS_ACTIVE_POLL_MS = 80;
export const TERMINAL_WS_IDLE_POLL_MS = 300;
export const TERMINAL_WS_ACTIVE_WINDOW_MS = 1_500;
export const TERMINAL_WS_POST_INPUT_ECHO_MS = 40;
export const TERMINAL_WS_POST_INPUT_REFRESH_MS = 500;
/** With a live stream the screen is read when it changes, at most this often. */
export const TERMINAL_WS_STREAM_READ_GAP_MS = 40;
/** And this often without a change: a stream does not show what lies outside its frame. */
export const TERMINAL_WS_STREAM_SAFETY_READ_MS = 1_000;

export interface TerminalClientMeta {
  readonly deviceId: string | null;
  readonly liveCheck: WsLiveCheck;
  readonly localUnlocked: boolean;
  readonly localUnlockCheck: (() => boolean) | null;
  readonly close: (code: number, reason: string) => void;
  readonly terminate: (reason: string) => void;
  alive: boolean;
}

/**
 * Pure adaptive polling delay policy for live terminal WebSockets:
 * - 80 ms (~12.5 FPS) while output is actively changing or within 1.5s of user input
 * - 300 ms when idle or backed up under send backpressure
 */
export function computeNextTerminalPollDelayMs(args: {
  readonly nowMs: number;
  readonly lastActivityAtMs: number;
  readonly outputChanged: boolean;
  readonly backpressured: boolean;
}): number {
  if (args.backpressured) return TERMINAL_WS_IDLE_POLL_MS;
  if (
    args.outputChanged ||
    (args.lastActivityAtMs > 0 && args.nowMs - args.lastActivityAtMs < TERMINAL_WS_ACTIVE_WINDOW_MS)
  ) {
    return TERMINAL_WS_ACTIVE_POLL_MS;
  }
  return TERMINAL_WS_IDLE_POLL_MS;
}

export async function handleTerminalWsUpgrade(args: {
  readonly req: http.IncomingMessage;
  readonly socket: Duplex;
  readonly head: Buffer;
  readonly rawPaneParam: string;
  readonly urlPath: string;
  readonly portKind: PortKind;
  readonly guard: SecurityGuardApi;
  readonly deviceLookup: DeviceLookup;
  readonly herdr: HerdrAdapterApi;
  readonly localUnlock: LocalUnlockController;
  readonly hardwareAuth?: HardwareAuthController;
  readonly securitySettings?: SecuritySettingsController;
  readonly terminalWss: WebSocketServer;
  readonly terminalClients: Map<WebSocket, TerminalClientMeta>;
  readonly maxTerminalBufferedBytes: number;
  readonly maxTerminalConsecutiveDrops: number;
  readonly isStopping: () => boolean;
  readonly findPaneOwner: (paneId: string) => Space | undefined;
  readonly deskWorkspaceLabel?: string;
  readonly triggerRefresh: () => void;
  readonly makeLiveCheck: (
    hdrs: Record<string, string | string[] | undefined>,
    deviceId: string | null
  ) => WsLiveCheck;
  readonly rejectUpgrade: (socket: Duplex, status: number, reason: string) => void;
  readonly clock: () => number;
}): Promise<void> {
  const {
    req,
    socket,
    head,
    rawPaneParam,
    urlPath,
    portKind,
    guard,
    deviceLookup,
    herdr,
    localUnlock,
    terminalWss,
    terminalClients,
    maxTerminalBufferedBytes,
    maxTerminalConsecutiveDrops,
    isStopping,
    findPaneOwner,
    deskWorkspaceLabel,
    triggerRefresh,
    makeLiveCheck,
    rejectUpgrade,
    clock,
  } = args;

  let paneId = "";
  try {
    paneId = decodeURIComponent(rawPaneParam);
  } catch {
    rejectUpgrade(socket, 400, "invalid pane id");
    return;
  }
  if (!PANE_ID_RE.test(paneId)) {
    rejectUpgrade(socket, 400, "invalid pane id");
    return;
  }

  const hdrs = req.headers;
  const checked = await Effect.runPromise(
    guard.checkWsUpgrade(portKind, urlPath, hdrs, false, deviceLookup).pipe(Effect.either)
  );
  if (checked._tag === "Left") {
    rejectUpgrade(socket, checked.left.status, checked.left.reason);
    return;
  }

  const ownerSpace = findPaneOwner(paneId);
  const unlockHeader =
    typeof hdrs["x-desk-local-unlock"] === "string" ? hdrs["x-desk-local-unlock"] : undefined;
  const termUnlockCheck = localUnlock.createLocalUnlockCheck(
    unlockHeader,
    checked.right.deviceId,
    checked.right.authMethod
  );
  if (
    portKind === "remote" &&
    (!ownerSpace || (isSpacePrivateForRemote(ownerSpace) && !termUnlockCheck))
  ) {
    rejectUpgrade(socket, 403, "Private or unknown pane terminal is unavailable remotely");
    return;
  }
  if (!ownerSpace) {
    rejectUpgrade(socket, 404, "pane not found");
    return;
  }
  if (terminalClients.size >= MAX_TERMINAL_WS) {
    rejectUpgrade(socket, 503, "too many live terminal streams");
    return;
  }

  const qs = new URL(req.url ?? urlPath, "http://127.0.0.1").searchParams;
  const format: TerminalFormat = qs.get("format") === "text" ? "text" : "ansi";
  const source: TerminalSource = qs.get("source") === "recent" ? "recent" : "visible";
  const rawWsLines = Number(qs.get("lines") ?? 80);
  const lines = Number.isFinite(rawWsLines) ? rawWsLines : 80;
  const supportsLineDiff = hasTerminalDiffCapability(qs, hdrs);
  const deviceId = checked.right.deviceId;
  const liveCheck = makeLiveCheck(hdrs, deviceId);
  const shellRefusal = createShellUpgradeCheck(args, {
    headers: hdrs,
    paths: [urlPath, `/api/terminal/${paneId}/ws`],
    deviceId,
    deviceSource: checked.right.deviceSource ?? null,
  });
  /** Why a remote client may not type into this pane, or set its size, now. */
  const refuseRemote = (text?: string, keys?: ReadonlyArray<string>): string | null => {
    if (portKind !== "remote") return null;
    const owner = findPaneOwner(paneId);
    return (
      checkRemoteTerminalInputPolicy(owner, paneId, text, keys, deskWorkspaceLabel) ??
      (isPlainShellIn(owner, paneId) ? (shellRefusal()?.error ?? null) : null)
    );
  };

  terminalWss.handleUpgrade(req, socket, head, (ws) => {
    const sock = socket as Duplex & { setKeepAlive?: (enable?: boolean, initialDelay?: number) => void };
    sock.setKeepAlive?.(true, 30_000);
    let closed = false;
    let inFlight = false;
    let hasSentInitialFrame = false;
    let lastRawLines: string | null = null;
    let lastSent: string | null = null;
    let lastSentLines: string[] | null = null;
    let currentSeq = 0;
    let forceQueuedWhileInFlight = false;
    let forceOnNextTick = false;
    let backpressureDrops = 0;
    let lastActivityAtMs = 0;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let postInputEchoTimer: ReturnType<typeof setTimeout> | null = null;
    let postInputRefreshTimer: ReturnType<typeof setTimeout> | undefined;
    let viewer: PaneViewer | undefined;
    let control: TerminalControl | undefined;
    /** The stream reported a change that no read has shown to this client yet. */
    let changePending = false;
    let lastReadAtMs = 0;
    /** The client is slow. Changes then wait for the next poll, so they do not count as many dropped frames. */
    let backedUp = false;

    const clearTimers = () => {
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (postInputEchoTimer) {
        clearTimeout(postInputEchoTimer);
        postInputEchoTimer = null;
      }
    };

    const closeClient = (code = 1000, reason = "closed") => {
      if (closed) return;
      closed = true;
      clearTimers();
      viewer?.leave();
      terminalClients.delete(ws);
      if (ws.readyState <= WebSocket.OPEN) {
        try {
          ws.close(code, reason);
        } catch {
          // ignore
        }
      }
    };

    const terminateClient = (reason: string) => {
      if (closed) return;
      closed = true;
      clearTimers();
      viewer?.leave();
      terminalClients.delete(ws);
      console.warn(`[desk-server ws] terminating stalled ${portKind} terminal client ${paneId} (${reason})`);
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    };

    const termMeta: TerminalClientMeta = {
      deviceId,
      liveCheck,
      localUnlocked: Boolean(termUnlockCheck),
      localUnlockCheck: termUnlockCheck,
      close: closeClient,
      terminate: terminateClient,
      alive: true,
    };
    terminalClients.set(ws, termMeta);
    ws.on("pong", () => {
      termMeta.alive = true;
    });

    // No known owner means Herdr could not be read or the pane is gone. Show and type nothing until a
    // fresh read says whose pane this is, but do not end the stream over one failed read: the app takes
    // a 4403 as "locked" and does not reconnect.
    let ownerMissingSinceMs: number | null = null;
    const remoteAccess = (): "allowed" | "paused" | "denied" => {
      if (portKind !== "remote") return "allowed";
      const curOwner = findPaneOwner(paneId);
      if (!curOwner) {
        ownerMissingSinceMs ??= clock();
        return clock() - ownerMissingSinceMs > MAX_SNAPSHOT_AGE_MS ? "denied" : "paused";
      }
      ownerMissingSinceMs = null;
      if (!isSpacePrivateForRemote(curOwner)) return "allowed";
      return termUnlockCheck && termUnlockCheck() ? "allowed" : "denied";
    };

    const scheduleNextPoll = (delayMs: number) => {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      pollTimer = setTimeout(() => {
        pollTimer = null;
        void pushFrame(false, true);
      }, delayMs);
      pollTimer.unref?.();
    };

    const readSoon = () => scheduleNextPoll(Math.max(0, lastReadAtMs + TERMINAL_WS_STREAM_READ_GAP_MS - clock()));

    const checkBackpressure = (mustSendFull: boolean): "ok" | "dropped" | "terminated" => {
      const socketBuffered = sock.writableLength;
      const buffered = ws.bufferedAmount;
      if (socketBuffered > maxTerminalBufferedBytes * 4) {
        terminateClient(`severe backpressure (${socketBuffered} socket bytes buffered)`);
        return "terminated";
      }
      if (buffered > maxTerminalBufferedBytes) {
        if (mustSendFull || forceQueuedWhileInFlight) {
          forceOnNextTick = true;
          forceQueuedWhileInFlight = false;
        }
        if (socketBuffered > maxTerminalBufferedBytes) {
          backpressureDrops += 1;
          if (backpressureDrops >= maxTerminalConsecutiveDrops) {
            terminateClient(
              `sustained backpressure (${buffered} bytes buffered, ${socketBuffered} socket bytes across ${backpressureDrops} frames)`
            );
            return "terminated";
          }
        }
        return "dropped";
      }
      backpressureDrops = 0;
      return "ok";
    };

    const pushFrame = async (force = false, fromPoll = false) => {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      if (inFlight) {
        if (force) forceQueuedWhileInFlight = true;
        return;
      }
      const mustSendFull = force || forceOnNextTick || forceQueuedWhileInFlight;
      forceQueuedWhileInFlight = false;
      forceOnNextTick = false;
      if (isStopping()) {
        closeClient(1001, "Desk Server stopping");
        return;
      }
      const ended = liveCheck();
      if (ended) {
        closeClient(ended.code, ended.reason);
        return;
      }
      const access = remoteAccess();
      if (access === "denied") {
        closeClient(4403, "Space requires local unlock");
        return;
      }
      if (access === "paused") {
        if (mustSendFull) forceOnNextTick = true;
        scheduleNextPoll(TERMINAL_WS_IDLE_POLL_MS);
        return;
      }

      const liveSocket = viewer?.liveSocket() ?? null;
      if (fromPoll && liveSocket && !mustSendFull && !changePending) {
        // Nothing to read, but the checks above still have to run often.
        const quietMs = clock() - lastReadAtMs;
        if (quietMs < TERMINAL_WS_STREAM_SAFETY_READ_MS) {
          scheduleNextPoll(TERMINAL_WS_IDLE_POLL_MS);
          return;
        }
      }

      inFlight = true;
      changePending = false;
      lastReadAtMs = clock();
      let outputChanged = false;
      let backpressured = false;
      let shown = false;
      const wasInitial = !hasSentInitialFrame;

      try {
        const rawRes = await Effect.runPromise(herdr.readPaneTerminal(paneId, { format, source, lines, liveSocket }));
        if (closed || ws.readyState !== WebSocket.OPEN) return;
        const ended = liveCheck();
        if (ended) {
          closeClient(ended.code, ended.reason);
          return;
        }
        const accessNow = remoteAccess();
        if (accessNow === "denied") {
          closeClient(4403, "Space requires local unlock");
          return;
        }
        if (accessNow === "paused") {
          if (mustSendFull) forceOnNextTick = true;
          return;
        }
        const curOwner = findPaneOwner(paneId);
        const stillUnlocked = Boolean(termUnlockCheck && termUnlockCheck());
        const spaceIsPrivate = isSpacePrivateForRemote(curOwner);
        const res =
          portKind === "remote"
            ? { ...redactTerminalForRemote(rawRes, spaceIsPrivate && !stillUnlocked), format, source }
            : rawRes;
        if (!res.ok) {
          if (mustSendFull) {
            ws.send(JSON.stringify({ type: "error", message: res.error ?? "terminal read failed" }));
          }
          return;
        }

        // Fast idle short-circuit before ANSI normalization or line-diff computation
        if (!mustSendFull && lastRawLines !== null && res.lines === lastRawLines) {
          shown = true;
          return;
        }

        if (!supportsLineDiff) {
          if (mustSendFull || res.lines !== lastSent) {
            const bp = checkBackpressure(mustSendFull);
            if (bp !== "ok") {
              backpressured = bp === "dropped";
              return;
            }
            const changedFromPrior = lastSent !== null && res.lines !== lastSent;
            lastRawLines = res.lines;
            lastSent = res.lines;
            hasSentInitialFrame = true;
            if (changedFromPrior) {
              outputChanged = true;
              lastActivityAtMs = clock();
            }
            const frameBuf = Buffer.from(
              JSON.stringify({
                type: "terminal",
                paneId,
                format,
                source,
                lines: res.lines,
                at: Date.now(),
              }),
              "utf8"
            );
            ws.send(frameBuf, { binary: false });
          }
        } else {
          const normalized = normalizeTerminalOutput(res.lines, format);
          const nextLines = splitTerminalLines(normalized);
          const nextSeq = currentSeq + 1;
          const built = buildTerminalWsPayload({
            paneId,
            format,
            source,
            capturedAt: Date.now(),
            prevLines: mustSendFull ? null : lastSentLines,
            nextLines,
            nextText: normalized,
            baseSeq: currentSeq,
            seq: nextSeq,
            forceFull: mustSendFull,
          });
          if (built.kind === "unchanged") {
            lastRawLines = res.lines;
            shown = true;
            return;
          }
          const bp = checkBackpressure(mustSendFull);
          if (bp !== "ok") {
            backpressured = bp === "dropped";
            return;
          }
          const changedFromPrior = lastSent !== null && normalized !== lastSent;
          currentSeq = nextSeq;
          lastRawLines = res.lines;
          lastSentLines = nextLines;
          lastSent = normalized;
          hasSentInitialFrame = true;
          if (changedFromPrior) {
            outputChanged = true;
            lastActivityAtMs = clock();
          }
          ws.send(Buffer.from(built.json, "utf8"), { binary: false });
        }
        shown = true;
      } catch {
        // ignore transient poll errors
      } finally {
        inFlight = false;
        backedUp = backpressured;
        const changedMeanwhile = changePending;
        if (!shown) changePending = true;
        if (forceQueuedWhileInFlight && !closed && ws.readyState === WebSocket.OPEN) {
          forceQueuedWhileInFlight = false;
          void pushFrame(true, fromPoll);
        } else if (changedMeanwhile && !backedUp) {
          readSoon();
        } else if ((fromPoll || !pollTimer) && !closed && ws.readyState === WebSocket.OPEN) {
          const delayMs = computeNextTerminalPollDelayMs({
            nowMs: clock(),
            lastActivityAtMs,
            outputChanged: outputChanged && !wasInitial,
            backpressured,
          });
          scheduleNextPoll(delayMs);
        }
      }
    };

    // Typing needs its echo at once, but one look at the whole fleet when it pauses is enough. Not
    // cleared on close: keys sent just before the terminal closes still count.
    const refreshFleetWhenTypingPauses = () => {
      clearTimeout(postInputRefreshTimer);
      postInputRefreshTimer = setTimeout(() => {
        if (!isStopping()) triggerRefresh();
      }, TERMINAL_WS_POST_INPUT_REFRESH_MS);
      postInputRefreshTimer.unref();
    };

    viewer = herdr.livePanes?.join(paneId, {
      onChange: () => {
        changePending = true;
        if (!inFlight && !backedUp) readSoon();
      },
      onControl: (reason) => control?.tell(reason),
    });
    if (viewer) {
      const send = (message: object) => {
        if (!closed && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
      };
      control = createTerminalControl({ paneId, viewer, send });
    }

    void pushFrame(true, true);

    ws.on("message", (raw) => {
      termMeta.alive = true;
      if (closed) return;
      if (isStopping()) {
        closeClient(1001, "Desk Server stopping");
        return;
      }
      const ended = liveCheck();
      if (ended) {
        closeClient(ended.code, ended.reason);
        return;
      }
      const access = remoteAccess();
      if (access === "denied") {
        closeClient(4403, "Space requires local unlock");
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        ws.send(JSON.stringify({ type: "error", message: "invalid JSON message" }));
        return;
      }
      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", at: Date.now() }));
        return;
      }
      if (msg.type === "refresh" || msg.type === "resync") {
        void pushFrame(true, false);
        return;
      }
      if (isTerminalControlType(msg.type)) {
        // The same rules as for typing below.
        control?.handle(msg, access === "paused" ? "Herdr is not answering." : refuseRemote());
        return;
      }
      if (msg.type === "input") {
        if (access === "paused") {
          const error = "Herdr is not answering. Try again in a moment.";
          ws.send(JSON.stringify({ type: "input_result", ok: false, paneId, error }));
          return;
        }
        const decoded = Schema.decodeUnknownEither(TerminalInputRequest)(msg);
        if (decoded._tag === "Left") {
          ws.send(
            JSON.stringify({
              type: "input_result",
              ok: false,
              paneId,
              error: "invalid terminal input or disallowed key",
            })
          );
          return;
        }
        const refusal = refuseRemote(decoded.right.text, decoded.right.keys);
        if (refusal) {
          ws.send(JSON.stringify({ type: "input_result", ok: false, paneId, error: refusal }));
          return;
        }
        const curSpace = findPaneOwner(paneId);
        void Effect.runPromise(
          herdr.sendTerminalInput(paneId, {
            text: decoded.right.text,
            keys: decoded.right.keys,
            requestId: decoded.right.requestId,
            dedupeScope: deviceId ?? "local",
            ...(portKind === "remote" ? remoteInputTarget(curSpace, paneId) : {}),
            deviceId,
            portKind,
            spaceKey: curSpace?.spaceKey ?? null,
            isPrivate: isSpacePrivateForRemote(curSpace),
          })
        )
          .then((res) => {
            if (closed || ws.readyState !== WebSocket.OPEN) return;
            ws.send(JSON.stringify({ type: "input_result", ok: res.ok, paneId, error: res.error }));
            if (res.ok) {
              lastActivityAtMs = clock();
              refreshFleetWhenTypingPauses();
              void pushFrame(!supportsLineDiff, false);
              if (postInputEchoTimer) {
                clearTimeout(postInputEchoTimer);
                postInputEchoTimer = null;
              }
              postInputEchoTimer = setTimeout(() => {
                postInputEchoTimer = null;
                if (!closed && ws.readyState === WebSocket.OPEN) {
                  void pushFrame(false, false);
                }
              }, TERMINAL_WS_POST_INPUT_ECHO_MS);
              postInputEchoTimer.unref?.();
              scheduleNextPoll(TERMINAL_WS_ACTIVE_POLL_MS);
            }
          })
          .catch(() => {
            if (!closed && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "input_result", ok: false, paneId, error: "terminal input failed" }));
            }
          });
      }
    });

    ws.on("close", () => closeClient(1000, "client closed"));
    ws.on("error", () => closeClient(1011, "socket error"));
  });
}
