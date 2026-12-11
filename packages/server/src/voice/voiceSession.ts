import crypto from "node:crypto";
import { Effect } from "effect";
import WebSocket from "ws";
import {
  MAX_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
  packAudioFrame,
  unpackAudioFrame,
  VOICE_DTX_CAPABILITY,
  type DeskSnapshot,
  type VoiceDtxReason,
  type VoiceMode,
  type VoiceServerEvent,
} from "@desk-v2/schema";
import type { VoiceConfig } from "../config.js";
import { formatForSpeech, hideCredentials, isLocalRecord, refuseControlChars, sanitizeForDisplay } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import type { PortKind } from "../security/guard.js";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import type { EngineEvent, VoiceEngine } from "./engines.js";
import { validateNativeCliTarget } from "./nativeCliAudio.js";
import {
  createVoiceStatsAccumulator,
  mergeVoiceClientMeta,
  negotiateVoiceCapabilities,
  openDecisionsForVoiceModel,
  resolveSpaceTarget,
  type VoiceClientMetadata,
  type VoiceConfirmationBook,
  type VoiceDiagnosticsLogger,
} from "./voiceDiagnostics.js";

const MAX_SEEN_IDS = 256;
const FEED_POLL_MS = 1500;
const ZERO_TX_WARN_MIN_RX_FRAMES = 100;
const ZERO_TX_WARN_ELAPSED_MS = 15_000;
const MAX_VOICE_WS_AUDIO_BUFFERED_BYTES = 512 * 1024;
const MAX_VOICE_WS_HARD_BUFFERED_BYTES = 2 * 1024 * 1024;
const MAX_VOICE_WS_CONSECUTIVE_DROPS = 40;

export interface VoiceTicketRecord {
  readonly portKind: PortKind;
  readonly origin: string;
  readonly createdAt: number;
  readonly mode: VoiceMode;
  readonly targetSpaceKey: string | null;
  readonly targetPaneId: string | null;
  readonly speakReplies: boolean;
  readonly takeover: boolean;
  readonly sessionId: string;
  readonly clientMeta?: VoiceClientMetadata;
  readonly requestedCapabilities?: ReadonlyArray<string>;
}

export interface AttachedVoiceSessionHandle {
  readonly origin: string;
  readonly close: (code?: number, reason?: string) => void;
  readonly closeAsync: (code?: number, reason?: string) => Promise<void>;
}

export function attachVoiceWebSocketSession(opts: {
  readonly ws: WebSocket;
  readonly ticket: VoiceTicketRecord;
  readonly wsClientMeta?: VoiceClientMetadata;
  readonly wsRequestedCapabilities?: ReadonlyArray<string>;
  readonly cfg: VoiceConfig;
  readonly userName: string;
  readonly clock: () => number;
  readonly isStopping: () => boolean;
  readonly liveCheck?: () => boolean;
  readonly getSnapshot: () => DeskSnapshot;
  readonly herdr: HerdrAdapterApi;
  readonly engineFactory: (cfg: VoiceConfig) => VoiceEngine;
  readonly confirmBook: VoiceConfirmationBook;
  readonly resolveConfirmation: (confirmId: string, approved: boolean, origin: string) => Promise<Record<string, unknown>>;
  readonly listTargets: (excludeLocal?: boolean) => ReadonlyArray<{ spaceKey: string; label: string; paneId: string; isAthena: boolean }>;
  readonly logger: VoiceDiagnosticsLogger;
  readonly onTargetChanged?: (sessionId: string, paneId: string | null) => void;
  readonly onRemoved: (sessionId: string) => void;
}): AttachedVoiceSessionHandle {
  const { ws, ticket, cfg, clock, logger } = opts;
  const isCloudVoiceConfigured = () => cfg.engine === "gemini_live" || cfg.engine === "native_cli";
  const isNativeCliConfigured = () => cfg.engine === "native_cli";
  const clientMeta = mergeVoiceClientMeta(ticket.clientMeta, opts.wsClientMeta);
  const negotiatedCapabilities = negotiateVoiceCapabilities([
    ...(ticket.requestedCapabilities ?? []),
    ...(opts.wsRequestedCapabilities ?? []),
  ]);
  const dtxNegotiated = negotiatedCapabilities.includes(VOICE_DTX_CAPABILITY);

  let mode: VoiceMode = ticket.mode;
  let targetSpaceKey = ticket.targetSpaceKey;
  let targetPaneId = ticket.targetPaneId;
  let speakReplies = ticket.speakReplies;
  let echoGuardEnabled = true;
  let muted = false;
  let idleResetSent = false;
  const openedAt = clock();
  let lastActivity = openedAt;
  let rxAudioFrames = 0;
  let txAudioFrames = 0;
  let zeroTxWarned = false;
  let dtxPaused = false;
  let dtxReason: VoiceDtxReason | null = null;
  let dtxPausedSince: number | null = null;
  let dtxPausedTotalMs = 0;
  let dtxPauseCount = 0;
  let dtxElidedFrames = 0;
  let dtxTailFramesSynthesized = 0;
  const statsAcc = createVoiceStatsAccumulator();
  let engine: VoiceEngine | null = null;
  let openingEngInstance: VoiceEngine | null = null;
  let closingEngine: Promise<void> | null = null;
  let openingEngine: Promise<{ eng: VoiceEngine; target: ReturnType<typeof resolveSpaceTarget> }> | null = null;
  let closed = false;
  let audioBackpressureDrops = 0;
  const seenFeed = new Map<string, number>();

  const trackEngineClose = (prev: VoiceEngine | null): void => {
    if (!prev) return;
    if (prev.closeAsync) {
      const p = prev.closeAsync().catch(() => {});
      closingEngine = closingEngine ? closingEngine.then(() => p) : p;
    } else {
      prev.close();
    }
    statsAcc.harvest(prev);
  };

  const emitJson = (ev: VoiceServerEvent) => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_VOICE_WS_HARD_BUFFERED_BYTES) {
      cleanup(1013, "voice client backpressure");
      return;
    }
    try {
      ws.send(Buffer.from(JSON.stringify(ev), "utf8"), { binary: false });
    } catch {
      // ignore
    }
  };

  const emitAudio = (pcm16: Uint8Array, sampleRate: number) => {
    if (closed || ws.readyState !== WebSocket.OPEN || pcm16.byteLength === 0) return;
    const buffered = ws.bufferedAmount;
    if (buffered > MAX_VOICE_WS_HARD_BUFFERED_BYTES) {
      cleanup(1013, "voice audio backpressure");
      return;
    }
    if (buffered > MAX_VOICE_WS_AUDIO_BUFFERED_BYTES) {
      audioBackpressureDrops += 1;
      if (audioBackpressureDrops >= MAX_VOICE_WS_CONSECUTIVE_DROPS) {
        cleanup(1013, "sustained voice audio backpressure");
      }
      return;
    }
    audioBackpressureDrops = 0;
    try {
      txAudioFrames++;
      ws.send(packAudioFrame(pcm16, sampleRate));
    } catch {
      // ignore
    }
  };

  const getCurrentDtxPausedMs = (): number => {
    const ongoing = dtxPaused && dtxPausedSince !== null ? Math.max(0, clock() - dtxPausedSince) : 0;
    return dtxPausedTotalMs + ongoing;
  };

  const getCurrentDtxElidedFrames = (): number => {
    const ongoing = dtxPaused && dtxPausedSince !== null ? Math.max(0, clock() - dtxPausedSince) : 0;
    return dtxElidedFrames + Math.round(ongoing / 20);
  };

  const getDtxDiagnostics = () => ({
    dtxNegotiated,
    dtxPaused,
    dtxPauseCount,
    dtxElidedFrames: getCurrentDtxElidedFrames(),
    dtxPausedMs: Math.round(getCurrentDtxPausedMs()),
    dtxTailFramesSynthesized,
  });

  const parseDtxReason = (raw: unknown): VoiceDtxReason =>
    raw === "echo_guard" ? "echo_guard" : "silence";

  const parseDtxSampleRate = (raw: unknown): number => {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return cfg.sampleRateIn;
    return Math.max(MIN_SAMPLE_RATE, Math.min(MAX_SAMPLE_RATE, Math.round(raw)));
  };

  const enterDtxPause = (reason: VoiceDtxReason, sampleRate?: unknown) => {
    const now = clock();
    if (!dtxPaused) {
      dtxPaused = true;
      dtxReason = reason;
      dtxPausedSince = now;
      dtxPauseCount++;
      const res = engine?.onDtxStateChanged?.(true, reason, parseDtxSampleRate(sampleRate));
      if (res && typeof res.synthesizedTailFrames === "number") {
        dtxTailFramesSynthesized += res.synthesizedTailFrames;
      }
      return;
    }
    if (dtxReason !== reason) {
      dtxReason = reason;
      engine?.onDtxStateChanged?.(true, reason, parseDtxSampleRate(sampleRate));
    }
  };

  const exitDtxPause = () => {
    if (!dtxPaused) return;
    if (dtxPausedSince !== null) {
      const durMs = Math.max(0, clock() - dtxPausedSince);
      dtxPausedTotalMs += durMs;
      dtxElidedFrames += Math.round(durMs / 20);
    }
    dtxPaused = false;
    dtxReason = null;
    dtxPausedSince = null;
    engine?.onDtxStateChanged?.(false);
  };

  const maybeWarnZeroTx = () => {
    if (zeroTxWarned || closed || idleResetSent || dtxPaused || engine?.name !== "native_cli") return;
    const elapsedMs = Math.max(0, clock() - openedAt);
    const activeElapsedMs = Math.max(0, elapsedMs - getCurrentDtxPausedMs());
    if (rxAudioFrames >= ZERO_TX_WARN_MIN_RX_FRAMES && txAudioFrames === 0 && activeElapsedMs >= ZERO_TX_WARN_ELAPSED_MS) {
      zeroTxWarned = true;
      logger.log({
        kind: "voice_zero_tx_warning",
        spaceKey: targetSpaceKey,
        summary: `Outbound BlackHole 16ch audio silent after ${Math.round(elapsedMs / 1000)}s (${rxAudioFrames} rx frames, 0 tx frames)`,
        payload: {
          sessionId: ticket.sessionId,
          engine: engine.name,
          portKind: ticket.portKind,
          paneId: targetPaneId,
          elapsedMs,
          rxAudioFrames,
          txAudioFrames,
        },
        level: "warn",
      });
    }
  };

  const stillLive = () => !closed && !opts.isStopping() && (!opts.liveCheck || opts.liveCheck());

  const recordSeen = (key: string) => {
    seenFeed.delete(key);
    seenFeed.set(key, clock());
    while (seenFeed.size > MAX_SEEN_IDS) {
      const oldest = seenFeed.keys().next().value;
      if (oldest !== undefined) seenFeed.delete(oldest);
      else break;
    }
  };

  const seedSeenFeed = () => {
    for (const s of opts.getSnapshot().spaces) {
      for (const item of s.feed) {
        recordSeen(`${s.spaceKey}:${item.id}`);
      }
    }
  };

  const onEngineEvent = (emittingEngine: VoiceEngine, ev: EngineEvent) => {
    if (closed) return;
    if (engine !== null && emittingEngine !== engine) return;
    if (ev.type === "state" && ev.state === "idle_reset") {
      idleResetSent = true;
      if (engine === emittingEngine) {
        engine = null;
        trackEngineClose(emittingEngine);
      }
    }
    if (ev.type === "audio") {
      emitAudio(ev.pcm16, ev.sampleRate);
      return;
    }
    if (ev.type === "tool_call") {
      void handleToolCall(ev, emittingEngine).catch(() => {
        emitJson({ type: "error", code: "tool_call_error", message: "Voice tool call failed" });
      });
      return;
    }
    if (ev.type === "transcript") {
      emitJson({ ...ev, text: sanitizeForDisplay(hideCredentials(ev.text)) });
      return;
    }
    if (ev.type === "error") {
      logger.log({
        kind: "voice_engine_error",
        spaceKey: targetSpaceKey,
        summary: `Voice engine error (${ev.code}): ${ev.message}`,
        payload: { sessionId: ticket.sessionId, engine: emittingEngine.name, code: ev.code },
        level: "error",
      });
    }
    emitJson(ev as VoiceServerEvent);
  };

  const handleToolCall = async (
    ev: Extract<EngineEvent, { type: "tool_call" }>,
    emittingEngine: VoiceEngine
  ) => {
    if (!stillLive()) {
      cleanup(1008, "session revoked");
      return;
    }
    let toolRes: Record<string, unknown> = { ok: false, error: "unknown tool" };
    if (ev.name === "send_chat") {
      const text = typeof ev.args.text === "string" ? ev.args.text : "";
      const requireConfirm = !emittingEngine || emittingEngine.isCloud || cfg.engine === "gemini_live";
      if (requireConfirm) {
        const staged = opts.confirmBook.proposeSend(
          text,
          targetSpaceKey,
          targetPaneId,
          ticket.origin,
          ticket.sessionId,
          true
        );
        if (staged.ok) {
          emitJson({ type: "confirm_send", confirm: staged.confirm });
          toolRes = {
            ok: true,
            requiresConfirmation: true,
            confirmId: staged.confirm.confirmId,
            space: staged.confirm.space,
          };
        } else {
          emitJson({ type: "action_result", action: "send_chat", delivered: false, error: staged.error });
          toolRes = staged;
        }
      } else {
        const target = resolveSpaceTarget(opts.getSnapshot().spaces, targetSpaceKey, targetPaneId);
        if (!target) {
          toolRes = { delivered: false, error: "no live Space target" };
        } else {
          const reqId = `vstt-${crypto.randomBytes(6).toString("hex")}`;
          const sent = await Effect.runPromise(opts.herdr.sendPrompt(target.paneId, text, reqId));
          toolRes = { ...sent, label: target.label };
          emitJson({
            type: "action_result",
            action: "send_chat",
            delivered: sent.delivered,
            label: target.label,
            error: sent.error,
          });
        }
      }
    } else if (ev.name === "propose_decision") {
      const staged = opts.confirmBook.proposeDecision(
        String(ev.args.decision_id ?? ev.args.decisionId ?? ""),
        typeof ev.args.answer === "string" ? ev.args.answer : undefined,
        ev.args.yes === true,
        ticket.origin,
        ticket.sessionId,
        ticket.portKind === "remote" || !emittingEngine || emittingEngine.isCloud || cfg.engine === "gemini_live"
      );
      if (staged.ok) {
        emitJson({ type: "confirm_decision", confirm: staged.confirm });
        toolRes = { ok: true, requiresConfirmation: true, confirmId: staged.confirm.confirmId };
      } else {
        emitJson({ type: "action_result", action: "propose_decision", error: staged.error });
        toolRes = staged;
      }
    } else if (ev.name === "list_spaces") {
      const excludeLocal =
        ticket.portKind === "remote" || !emittingEngine || emittingEngine.isCloud || cfg.engine === "gemini_live";
      toolRes = { ok: true, spaces: opts.listTargets(excludeLocal) };
    } else if (ev.name === "read_queue") {
      toolRes = {
        ok: true,
        decisions: openDecisionsForVoiceModel(
          opts.getSnapshot(),
          ticket.portKind === "remote" || !emittingEngine || emittingEngine.isCloud || cfg.engine === "gemini_live"
        ),
      };
    }
    emittingEngine.sendToolResult(ev.callId, ev.name, toolRes);
  };

  const openEngine = async (allowTakeover = false) => {
    if (openingEngine) return openingEngine;
    const run = (async () => {
      if (closingEngine) {
        const pendingClose = closingEngine;
        closingEngine = null;
        await pendingClose;
      }
      if (closed) {
        throw new Error("Voice session closed");
      }
      const eng = opts.engineFactory(cfg);
      openingEngInstance = eng;
      const blockLocal = ticket.portKind === "remote" || eng.isCloud || isCloudVoiceConfigured();
      seedSeenFeed();
      let target: ReturnType<typeof resolveSpaceTarget> = null;
      try {
        if (eng.name === "native_cli" || isNativeCliConfigured()) {
          const validated = validateNativeCliTarget(
            opts.getSnapshot().spaces,
            targetSpaceKey,
            targetPaneId,
            blockLocal
          );
          if (!validated.ok) throw new Error(validated.error);
          target = validated.target;
        } else {
          const rawTarget = resolveSpaceTarget(opts.getSnapshot().spaces, targetSpaceKey, targetPaneId, false);
          const rawSpace = rawTarget
            ? opts.getSnapshot().spaces.find((s) => s.spaceKey === rawTarget.spaceKey)
            : undefined;
          if (rawTarget && (rawTarget.local || isSpacePrivateForRemote(rawSpace)) && blockLocal) {
            throw new Error(
              eng.isCloud || isCloudVoiceConfigured()
                ? "Private local Spaces are blocked from cloud voice (Gemini Live)."
                : "Private local Spaces are unavailable on remote voice."
            );
          }
          target = resolveSpaceTarget(opts.getSnapshot().spaces, targetSpaceKey, targetPaneId, blockLocal);
        }
        if (target) {
          targetSpaceKey = target.spaceKey;
          targetPaneId = target.paneId;
        }
        await eng.open(
          {
            sessionId: ticket.sessionId,
            mode,
            targetSpaceKey,
            targetPaneId,
            targetLabel: target?.label ?? "ATHENA",
            userName: opts.userName,
            origin: ticket.origin,
            takeover: allowTakeover,
            echoGuardEnabled,
          },
          (ev) => onEngineEvent(eng, ev)
        );
      } catch (err) {
        if (openingEngInstance === eng) openingEngInstance = null;
        if (eng.closeAsync) await eng.closeAsync();
        else eng.close();
        engine = null;
        idleResetSent = true;
        throw err;
      }
      if (openingEngInstance === eng) openingEngInstance = null;
      if (closed) {
        if (eng.closeAsync) await eng.closeAsync();
        else eng.close();
        throw new Error("Voice session closed");
      }
      eng.setEchoGuard?.(echoGuardEnabled);
      engine = eng;
      idleResetSent = false;
      return { eng, target };
    })();
    openingEngine = run;
    try {
      return await run;
    } finally {
      if (openingEngine === run) openingEngine = null;
    }
  };

  const pollFeed = () => {
    if (!stillLive()) {
      cleanup(1008, "session revoked");
      return;
    }
    const idleMs = cfg.idleResetS * 1000;
    if (!idleResetSent && clock() - lastActivity >= idleMs) {
      idleResetSent = true;
      const prevEng = engine;
      engine = null;
      trackEngineClose(prevEng);
      logger.log({
        kind: "voice_idle_reset",
        spaceKey: targetSpaceKey,
        summary: `Voice session paused after ${cfg.idleResetS}s idle`,
        payload: {
          sessionId: ticket.sessionId,
          rxAudioFrames,
          txAudioFrames,
          ...getDtxDiagnostics(),
          ...statsAcc.snapshot(null),
        },
      });
      emitJson({
        type: "state",
        state: "idle_reset",
        detail: "Voice paused after idle gap; tap Resume to reconnect.",
      });
      return;
    }
    if (!engine || idleResetSent) return;
    maybeWarnZeroTx();
    const target = resolveSpaceTarget(opts.getSnapshot().spaces, targetSpaceKey, targetPaneId, false);
    if (!target) return;
    const space = opts.getSnapshot().spaces.find((s) => s.spaceKey === target.spaceKey);
    if (!space) return;
    const spaceOrPaneLocal = space.local || space.panes.some((p) => p.local);
    if (
      (isSpacePrivateForRemote(space) && (engine.isCloud || isCloudVoiceConfigured())) ||
      (spaceOrPaneLocal && ticket.portKind === "remote")
    ) {
      const prevEng = engine;
      engine = null;
      idleResetSent = true;
      trackEngineClose(prevEng);
      logger.log({
        kind: "voice_local_blocked",
        spaceKey: space.spaceKey,
        summary: `Disconnected voice mid-session because ${space.label} became private local`,
        payload: { sessionId: ticket.sessionId, portKind: ticket.portKind },
        level: "warn",
      });
      emitJson({
        type: "error",
        code: "local_space_blocked",
        message: "Space became private local; cloud/remote voice disconnected.",
      });
      emitJson({
        type: "state",
        state: "idle_reset",
        detail: "Voice disconnected for private local Space.",
      });
      return;
    }
    if (!speakReplies) return;
    const suppressTts = engine.name === "native_cli";
    for (const item of space.feed) {
      const key = `${space.spaceKey}:${item.id}`;
      if (seenFeed.has(key)) continue;
      recordSeen(key);
      if (item.role !== "assistant") continue;
      const isLocal = isLocalRecord(item) || space.local;
      if (isLocal && (engine.isCloud || ticket.portKind === "remote")) {
        const notice = `New private reply from ${space.label} is on screen.`;
        emitJson({
          type: "feed_reply",
          spaceKey: space.spaceKey,
          label: space.label,
          localOnly: true,
          spokenText: notice,
        });
        if (!suppressTts) engine.speakText(notice, space.label);
        continue;
      }
      const spoken = formatForSpeech(item.text);
      if (!spoken) continue;
      emitJson({
        type: "feed_reply",
        spaceKey: space.spaceKey,
        label: space.label,
        localOnly: false,
        spokenText: spoken,
      });
      if (!suppressTts) engine.speakText(spoken, space.label);
    }
  };

  const feedTimer = setInterval(pollFeed, FEED_POLL_MS);

  let cleanupPromise: Promise<void> | null = null;
  const cleanupAsync = (code = 1000, reason = "closed"): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    closed = true;
    clearInterval(feedTimer);
    opts.onRemoved(ticket.sessionId);
    const eng = engine;
    engine = null;
    const inFlightEng = openingEngInstance;
    if (inFlightEng) {
      inFlightEng.close();
    }
    if (ws.readyState <= WebSocket.OPEN) {
      try {
        ws.close(code, reason);
      } catch {
        // ignore
      }
    }
    cleanupPromise = (async () => {
      if (openingEngine) {
        await openingEngine.catch(() => {});
      }
      const finalEng = eng ?? engine;
      engine = null;
      if (finalEng?.closeAsync) {
        await finalEng.closeAsync();
      } else {
        finalEng?.close();
      }
      statsAcc.harvest(finalEng);
      logger.log({
        kind: "voice_session_closed",
        spaceKey: targetSpaceKey,
        summary: `Voice session closed (code=${code}, reason=${reason})`,
        payload: {
          sessionId: ticket.sessionId,
          engine: cfg.engine,
          portKind: ticket.portKind,
          paneId: targetPaneId,
          code,
          reason,
          durationMs: Math.max(0, clock() - openedAt),
          rxAudioFrames,
          txAudioFrames,
          ...getDtxDiagnostics(),
          ...statsAcc.snapshot(finalEng),
        },
      });
    })();
    return cleanupPromise;
  };
  const cleanup = (code = 1000, reason = "closed") => {
    void cleanupAsync(code, reason);
  };

  void openEngine(ticket.takeover)
    .then(async ({ eng, target }) => {
      logger.log({
        kind: "voice_session_opened",
        spaceKey: target?.spaceKey ?? null,
        summary: `Voice session live on ${target?.label ?? "ATHENA"} via ${eng.name} (${ticket.portKind})`,
        payload: {
          sessionId: ticket.sessionId,
          engine: eng.name,
          portKind: ticket.portKind,
          paneId: target?.paneId ?? null,
          mode,
          ...(negotiatedCapabilities.length > 0 ? { capabilities: negotiatedCapabilities } : {}),
          ...(clientMeta ?? {}),
        },
      });
      emitJson({
        type: "ready",
        sessionId: ticket.sessionId,
        mode,
        muted,
        speakReplies,
        targetSpaceKey: target?.spaceKey ?? null,
        targetLabel: target?.label ?? "ATHENA",
        targetPaneId: target?.paneId ?? null,
        engine: await eng.status(),
        idleResetS: cfg.idleResetS,
        ...(negotiatedCapabilities.length > 0 ? { capabilities: negotiatedCapabilities } : {}),
      });
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : "Voice engine could not start";
      logger.log({
        kind: "voice_session_failed",
        spaceKey: targetSpaceKey,
        summary: `Voice session failed to start: ${message}`,
        payload: {
          sessionId: ticket.sessionId,
          engine: cfg.engine,
          portKind: ticket.portKind,
          paneId: targetPaneId,
          stage: "init",
        },
        level: "error",
      });
      emitJson({ type: "error", code: "engine_init_failed", message });
      emitJson({ type: "state", state: "error", detail: message });
      cleanup(1011, "engine error");
    });

  const handleWsMessage = async (raw: WebSocket.RawData, isBinary: boolean) => {
    if (!stillLive()) {
      cleanup(1008, "session revoked");
      return;
    }
    if (isBinary) {
      if (muted) return;
      const buf = Buffer.isBuffer(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : new Uint8Array(raw as ArrayBuffer);
      let unpacked;
      try {
        unpacked = unpackAudioFrame(buf);
      } catch {
        emitJson({ type: "error", code: "bad_audio", message: "Invalid audio frame" });
        return;
      }
      lastActivity = clock();
      if (idleResetSent || !engine) return;
      if (dtxPaused) {
        exitDtxPause();
      }
      rxAudioFrames++;
      maybeWarnZeroTx();
      engine.sendAudio(unpacked.pcm16, unpacked.sampleRate);
      return;
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      emitJson({ type: "error", code: "bad_json", message: "Invalid control message" });
      return;
    }
    const mtype = String(msg.type ?? "");
    if (mtype === "ping") {
      emitJson({ type: "pong" });
      return;
    }
    lastActivity = clock();
    if (mtype === "resume") {
      exitDtxPause();
      if (idleResetSent || !engine) {
        emitJson({ type: "state", state: "connecting", detail: "Reconnecting voice..." });
        try {
          const { eng, target } = await openEngine(false);
          emitJson({
            type: "ready",
            sessionId: ticket.sessionId,
            mode,
            muted,
            speakReplies,
            targetSpaceKey: target?.spaceKey ?? null,
            targetLabel: target?.label ?? "ATHENA",
            targetPaneId: target?.paneId ?? null,
            engine: await eng.status(),
            idleResetS: cfg.idleResetS,
            ...(negotiatedCapabilities.length > 0 ? { capabilities: negotiatedCapabilities } : {}),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : "Voice engine unavailable";
          logger.log({
            kind: "voice_session_failed",
            spaceKey: targetSpaceKey,
            summary: `Voice resume failed: ${message}`,
            payload: { sessionId: ticket.sessionId, engine: cfg.engine, stage: "resume" },
            level: "error",
          });
          emitJson({ type: "error", code: "engine_open_failed", message });
          emitJson({ type: "state", state: "idle_reset", detail: message });
        }
      } else {
        emitJson({ type: "state", state: muted ? "muted" : mode === "live" ? "listening" : "ready" });
      }
      return;
    }
    if (mtype === "set_mode" && (msg.mode === "live" || msg.mode === "dictate")) {
      mode = msg.mode;
      engine?.updateContext({ mode });
      emitJson({ type: "mode", mode });
      return;
    }
    if (mtype === "dtx_pause") {
      if (!idleResetSent && engine) {
        enterDtxPause(parseDtxReason(msg.reason), msg.sampleRate);
      }
      return;
    }
    if (mtype === "dtx_resume") {
      exitDtxPause();
      return;
    }
    if (mtype === "dtx_state") {
      if (msg.active === true) {
        if (!idleResetSent && engine) {
          enterDtxPause(parseDtxReason(msg.reason), msg.sampleRate);
        }
      } else if (msg.active === false) {
        exitDtxPause();
      }
      return;
    }
    if (mtype === "set_mute") {
      muted = Boolean(msg.muted);
      if (muted) {
        exitDtxPause();
      }
      emitJson({ type: "mute", muted });
      return;
    }
    if (mtype === "set_speak_replies") {
      speakReplies = Boolean(msg.enabled);
      emitJson({ type: "speak_replies", enabled: speakReplies });
      return;
    }
    if (mtype === "set_echo_guard") {
      if (typeof msg.enabled === "boolean" && (isNativeCliConfigured() || engine?.name === "native_cli")) {
        echoGuardEnabled = msg.enabled;
        engine?.setEchoGuard?.(echoGuardEnabled);
        emitJson({ type: "echo_guard", enabled: echoGuardEnabled });
      }
      return;
    }
    if (mtype === "playout_drained") {
      if (typeof msg.sessionId === "string" && msg.sessionId && msg.sessionId !== ticket.sessionId) {
        return;
      }
      engine?.notifyPlayoutDrained?.();
      return;
    }
    if (mtype === "set_target") {
      exitDtxPause();
      const excludeLocal =
        ticket.portKind === "remote" || Boolean(engine?.isCloud) || isCloudVoiceConfigured();
      const reqSpaceKey = typeof msg.spaceKey === "string" ? msg.spaceKey : null;
      const reqPaneId = typeof msg.paneId === "string" ? msg.paneId : null;
      if (isNativeCliConfigured() || engine?.name === "native_cli") {
        const validated = validateNativeCliTarget(
          opts.getSnapshot().spaces,
          reqSpaceKey,
          reqPaneId,
          excludeLocal
        );
        if (!validated.ok) {
          emitJson({
            type: "error",
            code: validated.error.toLowerCase().includes("private") ? "local_space_blocked" : "no_target",
            message: validated.error,
          });
          return;
        }
        const next = validated.target;
        if (engine?.switchTarget) {
          const switched = await engine.switchTarget({
            spaceKey: next.spaceKey,
            paneId: next.paneId,
            label: next.label,
          });
          if (!switched.ok) {
            emitJson({ type: "error", code: "switch_target_failed", message: switched.error });
            return;
          }
        }
        const prevPane = targetPaneId;
        targetSpaceKey = next.spaceKey;
        targetPaneId = next.paneId;
        opts.onTargetChanged?.(ticket.sessionId, targetPaneId);
        logger.log({
          kind: "voice_target_switched",
          spaceKey: next.spaceKey,
          summary: `Switched voice target to ${next.label} (${next.paneId})`,
          payload: { sessionId: ticket.sessionId, prevPaneId: prevPane, nextPaneId: next.paneId },
        });
        emitJson({ type: "target", spaceKey: next.spaceKey, label: next.label, paneId: next.paneId });
        return;
      }
      const rawTarget = resolveSpaceTarget(opts.getSnapshot().spaces, reqSpaceKey, reqPaneId, false);
      const rawSpace = rawTarget
        ? opts.getSnapshot().spaces.find((s) => s.spaceKey === rawTarget.spaceKey)
        : undefined;
      if (rawTarget && (rawTarget.local || isSpacePrivateForRemote(rawSpace)) && excludeLocal) {
        emitJson({
          type: "error",
          code: "local_space_blocked",
          message: "Private local Spaces are blocked from cloud or remote voice.",
        });
        return;
      }
      const target = resolveSpaceTarget(opts.getSnapshot().spaces, reqSpaceKey, reqPaneId, excludeLocal);
      if (target) {
        targetSpaceKey = target.spaceKey;
        targetPaneId = target.paneId;
        opts.onTargetChanged?.(ticket.sessionId, targetPaneId);
        engine?.updateContext({
          targetSpaceKey: target.spaceKey,
          targetPaneId: target.paneId,
          targetLabel: target.label,
        });
        emitJson({ type: "target", spaceKey: target.spaceKey, label: target.label, paneId: target.paneId });
      } else {
        emitJson({ type: "error", code: "no_target", message: "That Space is not live." });
      }
      return;
    }
    if (mtype === "barge_in") {
      exitDtxPause();
      if (engine) engine.bargeIn();
      else emitJson({ type: "barge_in_ack" });
      return;
    }
    if (mtype === "end_turn") {
      engine?.endTurn();
      return;
    }
    if (mtype === "text" && typeof msg.text === "string" && msg.text.trim()) {
      const bad = refuseControlChars(msg.text);
      if (bad) {
        emitJson({ type: "error", code: "refused", message: `Voice input refused: contains ${bad}` });
        return;
      }
      if (msg.action === "send") {
        const target = resolveSpaceTarget(
          opts.getSnapshot().spaces,
          typeof msg.spaceKey === "string" ? msg.spaceKey : targetSpaceKey,
          typeof msg.paneId === "string" ? msg.paneId : targetPaneId,
          ticket.portKind === "remote"
        );
        if (!target) {
          emitJson({ type: "action_result", action: "send_chat", delivered: false, error: "no live non-private Space target" });
          return;
        }
        const reqId = typeof msg.requestId === "string" && msg.requestId.trim()
          ? msg.requestId.trim()
          : `vtxt-${crypto.randomBytes(6).toString("hex")}`;
        const sent = await Effect.runPromise(opts.herdr.sendPrompt(target.paneId, msg.text, reqId));
        emitJson({
          type: "action_result",
          action: "send_chat",
          delivered: sent.delivered,
          label: target.label,
          error: sent.error,
        });
        return;
      }
      if (idleResetSent) {
        try {
          await openEngine(false);
        } catch (err) {
          emitJson({
            type: "error",
            code: "engine_open_failed",
            message: err instanceof Error ? err.message : "Voice engine unavailable",
          });
          return;
        }
      }
      engine?.sendText(msg.text);
      return;
    }
    if (mtype === "propose_decision") {
      const staged = opts.confirmBook.proposeDecision(
        String(msg.decisionId ?? ""),
        typeof msg.answer === "string" ? msg.answer : undefined,
        msg.yes === true,
        ticket.origin,
        ticket.sessionId,
        ticket.portKind === "remote" || Boolean(engine?.isCloud) || isCloudVoiceConfigured()
      );
      if (staged.ok) emitJson({ type: "confirm_decision", confirm: staged.confirm });
      else emitJson({ type: "action_result", action: "propose_decision", error: staged.error });
      return;
    }
    if (mtype === "confirm_decision" || mtype === "confirm_send") {
      const res = await opts.resolveConfirmation(String(msg.confirmId ?? ""), msg.approved === true, ticket.origin);
      if (res.kind === "send") {
        emitJson({
          type: "action_result",
          action: "send_chat",
          delivered: res.delivered === true,
          cancelled: res.cancelled === true,
          label: typeof res.label === "string" ? res.label : undefined,
          error: typeof res.error === "string" ? res.error : undefined,
        });
      } else {
        emitJson({
          type: "decision_result",
          ok: res.ok === true,
          cancelled: res.cancelled === true,
          recorded: res.recorded === true,
          decisionId: typeof res.decisionId === "string" ? res.decisionId : undefined,
          error: typeof res.error === "string" ? res.error : undefined,
        });
      }
    }
  };

  ws.on("message", (raw, isBinary) => {
    void handleWsMessage(raw, isBinary).catch((err) => {
      const msg = err instanceof Error ? err.message : "Voice message handling failed";
      logger.log({
        kind: "voice_ws_message_error",
        spaceKey: targetSpaceKey,
        summary: `Voice WS handler error: ${msg}`,
        payload: { sessionId: ticket.sessionId },
        level: "error",
      });
      emitJson({ type: "error", code: "session_error", message: msg });
    });
  });

  ws.on("close", (code) => cleanup(code || 1000, "client closed"));
  ws.on("error", () => cleanup(1011, "socket error"));

  return {
    origin: ticket.origin,
    close: cleanup,
    closeAsync: cleanupAsync,
  };
}
