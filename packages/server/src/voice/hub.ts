import crypto from "node:crypto";
import { Effect } from "effect";
import type WebSocket from "ws";
import {
  TICKET_PREFIX,
  VOICE_DIRECT_CAPABILITY,
  VOICE_SUBPROTOCOL,
  type DeskSnapshot,
  type VoiceAudioTransport,
  type VoiceEngineStatus,
  type VoiceMode,
} from "@desk-v2/schema";
import { defaultNativeCliConfig, type VoiceConfig } from "../config.js";
import { parseGeminiCallChoice } from "../geminiVoiceConfig.js";
import { WS_DEVICE_REVOKED, type WsLiveCheck } from "../security/wsLiveCheck.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import { timingSafeEqualHex, type PortKind } from "../security/guard.js";
import type { EventStoreApi } from "../store/sqlite.js";
import type { AskJakeAdapterApi } from "../adapters/askJake.js";
import type { HerdrAdapterApi } from "../adapters/herdr.js";
import { createVoiceEngine, type VoiceEngine } from "./engines.js";
import {
  createNativeCliController,
  defaultIsPidAlive,
  findActiveAgyVoicePane,
  NativeCliVoiceEngine,
  readAudioRestoreState,
  readMacAudioRoute,
  recoverStaleAudioStateDetailed,
  restoreMacAudioRoute,
  validateNativeCliTarget,
  withAudioRouteFileLock,
  type NativeCliController,
  type NativeCliExecDeps,
} from "./nativeCliEngine.js";
import {
  createVoiceConfirmationBook,
  createVoiceDiagnosticsLogger,
  negotiateVoiceCapabilities,
  parseVoiceCapabilities,
  resolveSpaceTarget,
  sanitizeVoiceClientMeta,
  type VoiceClientMetadata,
  type VoiceDiagnosticsLogger,
} from "./voiceDiagnostics.js";
import {
  attachVoiceWebSocketSession,
  type AttachedVoiceSessionHandle,
  type VoiceTicketRecord,
} from "./voiceSession.js";
import type { StaleAgyGuardApi } from "./staleAgyGuard.js";
import { voiceRejection } from "./voiceErrors.js";
import type { VoiceSpaceDeps } from "./voiceSpaceLink.js";
import type { SpeakerGateController } from "./speakerVerifier.js";

const TICKET_TTL_MS = 30_000;
const MAX_TICKETS = 64;
const MAX_SESSIONS = 4;

export interface VoiceServiceApi {
  readonly engineStatus: () => Promise<VoiceEngineStatus>;
  readonly getStatusPayload: (origin: string, portKind?: PortKind) => Promise<Record<string, unknown>>;
  readonly handlePost: (
    body: Record<string, unknown>,
    origin: string,
    portKind: PortKind,
    clientMeta?: VoiceClientMetadata,
    requestedCapabilities?: ReadonlyArray<string>
  ) => Promise<Record<string, unknown>>;
  readonly consumeTicket: (
    ticket: string,
    portKind: PortKind,
    origin: string
  ) => VoiceTicketRecord | null;
  readonly attachSession: (
    ws: WebSocket,
    ticket: VoiceTicketRecord,
    liveCheck?: WsLiveCheck,
    wsClientMeta?: VoiceClientMetadata,
    wsRequestedCapabilities?: ReadonlyArray<string>
  ) => void;
  readonly revokeOrigin: (origin: string) => void;
  readonly getActiveSessionCount?: () => number;
  readonly getActiveTargetPaneIds?: () => ReadonlySet<string>;
  readonly stop: () => void;
  readonly stopAsync: () => Promise<void>;
}

export function makeVoiceService(opts: {
  cfg: VoiceConfig;
  userName: string;
  stateDir?: string;
  getSnapshot: () => DeskSnapshot;
  herdr: HerdrAdapterApi;
  askJake: AskJakeAdapterApi;
  store?: EventStoreApi;
  stderrLog?: (line: string) => void;
  engineFactory?: (cfg: VoiceConfig) => VoiceEngine;
  nativeCliController?: NativeCliController;
  nativeCliDeps?: NativeCliExecDeps;
  staleAgyGuard?: StaleAgyGuardApi;
  speakerGate?: SpeakerGateController;
  spaceDeps?: VoiceSpaceDeps;
  clock?: () => number;
}): VoiceServiceApi {
  const clock = opts.clock ?? Date.now;
  const stateDir = opts.stateDir ?? "/tmp/desk-v2-audio";
  const logger: VoiceDiagnosticsLogger =
    opts.nativeCliDeps?.logger ??
    createVoiceDiagnosticsLogger({ store: opts.store, stderrLog: opts.stderrLog });
  const staleAgyGuard = opts.staleAgyGuard ?? opts.nativeCliDeps?.staleAgyGuard;
  const nativeDeps: NativeCliExecDeps = {
    ...(opts.nativeCliDeps ?? {}),
    ...(staleAgyGuard ? { staleAgyGuard } : {}),
    ...(!opts.nativeCliDeps?.speakerVerifier && opts.speakerGate
      ? {
          speakerVerifier: (sessionId: string) =>
            opts.speakerGate!.createSessionVerifier({ sessionId, logger }),
        }
      : {}),
    logger,
  };
  const nativeCfg = opts.cfg.nativeCli ?? defaultNativeCliConfig();
  const nativeController =
    opts.nativeCliController ??
    createNativeCliController({
      stateDir,
      nativeCfg,
      deps: nativeDeps,
      isHerdrOnline: () => opts.getSnapshot().herdrOnline,
    });
  const engineFactory: (cfg: VoiceConfig, transport?: VoiceAudioTransport) => VoiceEngine =
    opts.engineFactory ??
    ((cfg, transport) =>
      cfg.engine === "native_cli"
        ? new NativeCliVoiceEngine(cfg, stateDir, opts.getSnapshot, nativeController, nativeDeps, transport)
        : createVoiceEngine(cfg));
  // Same Mac (local port) and a client that asks for it: `agy` keeps the Mac's own mic/speakers. Else BlackHole.
  const transportFor = (portKind: PortKind, caps: ReadonlyArray<string>) =>
    portKind === "local" && opts.cfg.engine === "native_cli" && caps.includes(VOICE_DIRECT_CAPABILITY)
      ? ("direct" as const)
      : ("tunnel" as const);

  const tickets = new Map<string, VoiceTicketRecord>();
  const confirmBook = createVoiceConfirmationBook({ getSnapshot: opts.getSnapshot, clock });
  const sessions = new Map<string, AttachedVoiceSessionHandle>();
  const sessionTargetPanes = new Map<string, string>();
  let stopping = false;

  const prune = () => {
    const now = clock();
    for (const [k, v] of tickets) {
      if (now - v.createdAt >= TICKET_TTL_MS) tickets.delete(k);
    }
    confirmBook.prune();
  };

  const isCloudVoiceConfigured = () =>
    opts.cfg.engine === "gemini_live" || opts.cfg.engine === "native_cli";
  const isNativeCliConfigured = () => opts.cfg.engine === "native_cli";

  const listTargets = (excludeLocal = false) => {
    const snap = opts.getSnapshot();
    const sorted = [...snap.spaces].sort((a, b) =>
      a.isAthena === b.isAthena ? a.number - b.number : a.isAthena ? -1 : 1
    );
    if (isNativeCliConfigured()) {
      const out: Array<{ spaceKey: string; label: string; paneId: string; isAthena: boolean }> = [];
      for (const s of sorted) {
        const match = validateNativeCliTarget([s], s.spaceKey, null, excludeLocal);
        if (match.ok) {
          out.push({
            spaceKey: match.target.spaceKey,
            label: match.target.label,
            paneId: match.target.paneId,
            isAthena: match.target.isAthena,
          });
        }
      }
      return out;
    }
    return sorted
      .filter((s) => s.primaryPaneId && (!excludeLocal || !isSpacePrivateForRemote(s)))
      .map((s) => ({
        spaceKey: s.spaceKey,
        label: s.label,
        paneId: s.primaryPaneId!,
        isAthena: s.isAthena,
      }));
  };

  const resolveConfirmation = async (
    confirmId: string,
    approved: boolean,
    origin: string
  ): Promise<Record<string, unknown>> => {
    const entry = confirmBook.takeForOrigin(confirmId, origin);
    if (!entry) {
      return { ok: false, error: "confirmation expired or not found" };
    }
    if (entry.dispatch) {
      const card = { kind: "send", action: "dispatch_work" };
      if (!approved) return { ok: true, ...card, cancelled: true };
      const outcome = await entry.dispatch(entry.requestId);
      return { ok: outcome.delivered, ...card, ...outcome };
    }
    if (!approved) {
      return {
        ok: true,
        kind: entry.confirm.kind,
        cancelled: true,
        decisionId: entry.confirm.decisionId ?? undefined,
      };
    }
    if (entry.confirm.kind === "send") {
      if (!entry.confirm.paneId) {
        return { ok: false, kind: "send", delivered: false, error: "missing target pane" };
      }
      const res = await Effect.runPromise(
        opts.herdr.sendPrompt(entry.confirm.paneId, entry.confirm.text, entry.requestId)
      );
      return { ok: res.delivered, kind: "send", label: entry.confirm.space, ...res };
    }
    const res = await Effect.runPromise(
      opts.askJake.answerDecision(
        entry.confirm.decisionId ?? "",
        entry.confirm.text,
        entry.confirm.yes,
        entry.requestId
      )
    );
    return { ok: res.recorded, kind: "decision", ...res };
  };

  const stopAsync = async (): Promise<void> => {
    stopping = true;
    tickets.clear();
    confirmBook.clear();
    const active = Array.from(sessions.values());
    sessions.clear();
    sessionTargetPanes.clear();
    await Promise.all(active.map((s) => s.closeAsync(1001, "Desk v2 stopping")));
    await nativeController.forceCloseActive();
  };

  /**
   * Ends the call a client says it has lost, so that its reconnect does not find itself busy. A phone that
   * leaves Wi-Fi sends no goodbye, and its session can look alive here for minutes. Only the device that owns
   * the call can end it this way, and only by naming that exact session: a request that arrives late names a
   * session that is already gone, and must not touch the one that replaced it.
   */
  const endLostSession = async (sessionId: string, origin: string, portKind: PortKind): Promise<void> => {
    const session = sessions.get(sessionId);
    if (session) {
      if (session.origin !== origin || session.portKind !== portKind) return;
      await session.closeAsync(1000, "resumed on a new connection");
    }
    // The server may have noticed the drop itself and be hanging up already: wait until the Mac is free again.
    const native = nativeController.getActiveSession();
    if (native?.sessionId === sessionId && native.origin === origin && native.portKind === portKind) {
      await nativeController.forceCloseActive();
    }
  };

  return {
    async engineStatus() {
      return engineFactory(opts.cfg).status();
    },

    async getStatusPayload(origin, portKind = "local") {
      prune();
      const [eng, audioRoute] = await Promise.all([
        // Status probes carry no capabilities: report what a direct-capable client would get.
        engineFactory(opts.cfg, transportFor(portKind, [VOICE_DIRECT_CAPABILITY])).status(false),
        readMacAudioRoute(nativeCfg.switchAudioBin, {
          execFile: nativeDeps.execFile,
          platform: nativeDeps.platform,
        }),
      ]);
      const excludeLocal = portKind === "remote" || eng.isCloud;
      const targets = listTargets(excludeLocal);
      return {
        enabled: opts.cfg.enabled,
        engine: eng,
        audioRoute,
        idleResetS: opts.cfg.idleResetS,
        sampleRateIn: opts.cfg.sampleRateIn,
        sampleRateOut: opts.cfg.sampleRateOut,
        activeSessions: sessions.size,
        defaultTarget: targets[0] ?? null,
        targets,
        pendingConfirmations: confirmBook.listForOrigin(origin),
      };
    },

    async handlePost(body, origin, portKind, clientMeta, requestedCapabilities) {
      const action = String(body.action ?? "session");
      const blockLocal = portKind === "remote" || isCloudVoiceConfigured();
      const safeClientMeta = sanitizeVoiceClientMeta(clientMeta);
      const safeRequestedCaps = parseVoiceCapabilities(requestedCapabilities);
      const negotiatedCaps = negotiateVoiceCapabilities(safeRequestedCaps);
      if (action === "session") {
        if (!opts.cfg.enabled || stopping) {
          logger.log({
            kind: "voice_session_rejected",
            spaceKey: null,
            summary: "Voice session rejected: voice mode is unavailable",
            payload: { portKind, engine: opts.cfg.engine, reason: "disabled_or_stopping" },
            level: "warn",
          });
          return { ...voiceRejection.voiceUnavailable() };
        }
        const asked = parseGeminiCallChoice(opts.cfg.engine === "gemini_live" ? body : {});
        if (!asked.ok) {
          return { ...(asked.field === "voiceName" ? voiceRejection.unknownVoiceName() : voiceRejection.unknownSpeakingRate()) };
        }
        const resumeOf = typeof body.resumeSessionId === "string" && body.resumeSessionId ? body.resumeSessionId : null;
        if (resumeOf) await endLostSession(resumeOf, origin, portKind);
        prune();
        if (tickets.size >= MAX_TICKETS) {
          const oldest = [...tickets.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
          if (oldest) tickets.delete(oldest[0]);
        }
        const reqSpaceKey = typeof body.spaceKey === "string" ? body.spaceKey : null;
        const reqPaneId = typeof body.paneId === "string" ? body.paneId : null;
        const explicitTarget = Boolean(reqSpaceKey || reqPaneId);
        const takeover = body.takeover === true;
        const audioTransport = transportFor(portKind, negotiatedCaps);
        const readEngineStatus = () => engineFactory(opts.cfg, audioTransport).status(true);
        let engineStatus: VoiceEngineStatus | null = null;
        let target: ReturnType<typeof resolveSpaceTarget> = null;

        if (isNativeCliConfigured()) {
          const validated = validateNativeCliTarget(
            opts.getSnapshot().spaces,
            reqSpaceKey,
            reqPaneId,
            blockLocal
          );
          if (!validated.ok) {
            logger.log({
              kind: "voice_session_rejected",
              spaceKey: reqSpaceKey,
              summary: `Native CLI voice rejected: ${validated.error}`,
              payload: {
                portKind,
                reqPaneId,
                reason: validated.errorCode,
                ...(validated.foundAgent ? { foundAgent: validated.foundAgent } : {}),
              },
              level: "warn",
            });
            return { ...validated };
          }
          target = validated.target;
          // Three independent reads that change nothing, so they run together.
          const [staleCheck, activeMac, status] = await Promise.all([
            staleAgyGuard?.checkPaneForVoice(target.paneId, target.label),
            findActiveAgyVoicePane({
              spaces: opts.getSnapshot().spaces,
              preferredPaneId: target.paneId,
              herdrBin: nativeCfg.herdrBin,
              execFile: nativeDeps.execFile,
            }),
            readEngineStatus(),
          ]);
          engineStatus = status;
          if (staleCheck?.stale) {
            logger.log({
              kind: "voice_session_rejected",
              spaceKey: target.spaceKey,
              summary: `Native CLI voice blocked: stale agy binary on ${target.label} (${target.paneId})`,
              payload: {
                portKind,
                targetPaneId: target.paneId,
                pid: staleCheck.pid,
                reason: staleCheck.reason ?? "stale_agy_binary",
              },
              level: "warn",
            });
            return { ...voiceRejection.staleAgy(target.label, target.local) };
          }
          if (activeMac?.isPrivate) {
            logger.log({
              kind: "voice_session_rejected",
              spaceKey: null,
              summary: "Native CLI voice blocked: Mac Live Voice is active in a private Space",
              payload: { portKind, targetPaneId: target.paneId, reason: "private_mac_voice_active" },
              level: "warn",
            });
            return { ...voiceRejection.privateMacVoiceActive() };
          }
          const hasExistingNative = sessions.size > 0 || nativeController.getActiveSession() !== null;
          if (hasExistingNative) {
            if (takeover) {
              tickets.clear();
              const existing = Array.from(sessions.values());
              await Promise.all(existing.map((s) => s.closeAsync(1000, "taken over by another device")));
              await nativeController.forceCloseActive();
            } else {
              logger.log({
                kind: "voice_session_rejected",
                spaceKey: target.spaceKey,
                summary: `Native CLI voice busy on another device (${target.label})`,
                payload: { portKind, targetPaneId: target.paneId, reason: "desk_session_active" },
                level: "warn",
              });
              return { ...voiceRejection.deskSessionActive() };
            }
          } else if (activeMac && !takeover) {
            logger.log({
              kind: "voice_session_rejected",
              spaceKey: activeMac.spaceKey,
              summary: `Native CLI voice busy: Mac agy Live Voice already active in ${activeMac.label}`,
              payload: {
                portKind,
                targetPaneId: target.paneId,
                activePaneId: activeMac.paneId,
                activeLabel: activeMac.label,
                reason: "mac_voice_active",
              },
              level: "warn",
            });
            return { ...voiceRejection.macVoiceActive(activeMac.label) };
          }
        } else {
          const rawTarget = resolveSpaceTarget(opts.getSnapshot().spaces, reqSpaceKey, reqPaneId, false);
          if (explicitTarget && !rawTarget) {
            return { ...voiceRejection.paneNotLive() };
          }
          if (rawTarget) {
            const rawSpace = opts.getSnapshot().spaces.find((s) => s.spaceKey === rawTarget.spaceKey);
            const isPrivate = rawTarget.local || isSpacePrivateForRemote(rawSpace);
            if (isPrivate && blockLocal) {
              if (explicitTarget || !resolveSpaceTarget(opts.getSnapshot().spaces, null, null, true)) {
                return { ...voiceRejection.privateSpace() };
              }
            }
          }
          target = resolveSpaceTarget(opts.getSnapshot().spaces, reqSpaceKey, reqPaneId, blockLocal);
        }
        const ticket = crypto.randomBytes(24).toString("hex");
        const sessionId = crypto.randomBytes(8).toString("hex");
        const mode: VoiceMode = body.mode === "dictate" ? "dictate" : "live";
        if (resumeOf) {
          // The client gave up on its earlier tries at this reconnect: only the newest ticket may still open a call.
          for (const [k, t] of [...tickets]) {
            const replaced = t.sessionId === resumeOf || t.resumeOf === resumeOf;
            if (replaced && t.origin === origin && t.portKind === portKind) tickets.delete(k);
          }
        }
        tickets.set(ticket, {
          portKind,
          origin,
          createdAt: clock(),
          mode,
          targetSpaceKey: target?.spaceKey ?? null,
          targetPaneId: target?.paneId ?? null,
          speakReplies: body.speakReplies !== false,
          takeover,
          sessionId,
          ...(resumeOf ? { resumeOf } : {}),
          gemini: asked.choice,
          ...(safeClientMeta ? { clientMeta: safeClientMeta } : {}),
          ...(safeRequestedCaps.length > 0 ? { requestedCapabilities: safeRequestedCaps } : {}),
        });
        logger.log({
          kind: "voice_session_requested",
          spaceKey: target?.spaceKey ?? null,
          summary: `Issued ${opts.cfg.engine} voice ticket for ${target?.label ?? "default"} (${portKind})`,
          payload: {
            sessionId,
            portKind,
            engine: opts.cfg.engine,
            mode,
            targetPaneId: target?.paneId ?? null,
            takeover,
            ...(resumeOf ? { resumed: true } : {}),
            ...asked.choice,
            ...(negotiatedCaps.length > 0 ? { capabilities: negotiatedCaps } : {}),
            ...(safeClientMeta ?? {}),
          },
        });
        return {
          ok: true,
          ticket,
          sessionId,
          subprotocol: VOICE_SUBPROTOCOL,
          ticketPrefix: TICKET_PREFIX,
          engine: engineStatus ?? (await readEngineStatus()),
          audioTransport,
          target,
          idleResetS: opts.cfg.idleResetS,
          ...(resumeOf ? { resumed: true } : {}),
          ...(negotiatedCaps.length > 0 ? { capabilities: negotiatedCaps } : {}),
        };
      }
      if (action === "stop" || action === "restore_audio") {
        const allowAll = portKind === "local" || body.takeover === true;
        if (action === "restore_audio" && portKind !== "local") {
          return { ok: false, error: "Mac audio restore is only available on the local Mac." };
        }
        // Phase 1 (outside opChain): close currently attached matching sessions and drop matching tickets
        // before entering runSerialized so a session whose open() is queued on opChain cannot deadlock
        // waiting on opChain while runSerialized awaits s.closeAsync() (Opus MEDIUM #3).
        const matching = Array.from(sessions.values()).filter((s) => allowAll || s.origin === origin);
        const closedSessionSet = new Set(matching);
        for (const [k, t] of Array.from(tickets.entries())) {
          if (allowAll || t.origin === origin) tickets.delete(k);
        }
        await Promise.all(matching.map((s) => s.closeAsync(1000, "stopped by user")));

        // Phase 2 (F-A1): Serialize force-close, stale recovery, and fallback BlackHole restore on
        // nativeController.opChain (with forceCloseActiveDirect inlined so teardown never waits on itself).
        return nativeController.runSerialized(async ({ forceCloseActiveDirect }) => {
          for (const [k, t] of Array.from(tickets.entries())) {
            if (allowAll || t.origin === origin) tickets.delete(k);
          }
          // Non-blocking close for any late-arriving matching sessions: marks them closed (so F-A2
          // immediately aborts any queued acquire()) without awaiting openingEngine on opChain.
          const lateMatching = Array.from(sessions.values()).filter(
            (s) => !closedSessionSet.has(s) && (allowAll || s.origin === origin)
          );
          for (const s of lateMatching) {
            closedSessionSet.add(s);
            s.close(1000, "stopped by user");
          }
          const activeNative = nativeController.getActiveSession();
          if (activeNative && (allowAll || activeNative.origin === origin)) {
            await forceCloseActiveDirect();
          }
          let recovered = false;
          if (portKind === "local" && isNativeCliConfigured()) {
            const recoveryStatus = await recoverStaleAudioStateDetailed(stateDir, nativeCfg, {
              ...nativeDeps,
              isLiveSession: (sid, nonce) => nativeController.isLiveSession?.(sid, nonce) ?? false,
            });
            recovered = recoveryStatus === "recovered";
            // Astra HIGH #6 + R4 HIGH #4/#5 + Opus R4 LOW #1: Hold kernel flock across fallback
            // BlackHole restore, ignore sessions already in closedSessionSet, and re-verify
            // audio-restore.json inside the lock so a concurrent live sibling PID/session is never disrupted.
            const hasRemainingSessions = () =>
              Array.from(sessions.values()).some((s) => !closedSessionSet.has(s));
            if (
              recoveryStatus === "none" &&
              !hasRemainingSessions() &&
              nativeController.getActiveSession() === null
            ) {
              await withAudioRouteFileLock(stateDir, async () => {
                if (hasRemainingSessions() || nativeController.getActiveSession() !== null) return;
                const currentRestore = readAudioRestoreState(stateDir);
                if (currentRestore) {
                  const checkPidAlive = nativeDeps.isPidAlive ?? defaultIsPidAlive;
                  const liveSibling =
                    currentRestore.pid > 0 &&
                    currentRestore.pid !== process.pid &&
                    checkPidAlive(currentRestore.pid);
                  const liveInProcess =
                    currentRestore.pid === process.pid &&
                    Boolean(currentRestore.sessionId) &&
                    Boolean(
                      nativeController.isLiveSession?.(
                        currentRestore.sessionId!,
                        currentRestore.nonce ?? undefined
                      )
                    );
                  if (liveSibling || liveInProcess) return;
                }
                const route = await readMacAudioRoute(nativeCfg.switchAudioBin, {
                  execFile: nativeDeps.execFile,
                  platform: nativeDeps.platform,
                  forceRefresh: true,
                });
                if (route.blackholeActive) {
                  await restoreMacAudioRoute({
                    nativeCfg,
                    savedOutput: nativeCfg.fallbackOutput,
                    respectUserRescue: false,
                    deps: nativeDeps,
                  });
                  recovered = true;
                }
              });
            }
          }
          const audioRoute = await readMacAudioRoute(nativeCfg.switchAudioBin, {
            execFile: nativeDeps.execFile,
            platform: nativeDeps.platform,
            forceRefresh: true,
          });
          const closedSessions = closedSessionSet.size;
          logger.log({
            kind: "voice_session_stopped",
            spaceKey: null,
            summary: `Stopped voice sessions (${closedSessions} closed, recovered=${recovered})`,
            payload: {
              portKind,
              origin,
              action,
              closedSessions,
              recovered,
              blackholeActive: audioRoute.blackholeActive,
            },
          });
          return { ok: true, closedSessions, recovered, audioRoute };
        });
      }
      if (action === "dictate_send") {
        const text = typeof body.text === "string" ? body.text : "";
        const target = resolveSpaceTarget(
          opts.getSnapshot().spaces,
          typeof body.spaceKey === "string" ? body.spaceKey : null,
          typeof body.paneId === "string" ? body.paneId : null,
          portKind === "remote"
        );
        if (!target) return { delivered: false, error: "no live non-private Space target available" };
        const reqId = typeof body.requestId === "string" && body.requestId.trim()
          ? body.requestId.trim()
          : `voice-${crypto.randomBytes(6).toString("hex")}`;
        const res = await Effect.runPromise(opts.herdr.sendPrompt(target.paneId, text, reqId));
        return { ...res, target };
      }
      if (action === "propose_decision") {
        const out = confirmBook.proposeDecision(
          String(body.decisionId ?? ""),
          typeof body.answer === "string" ? body.answer : undefined,
          body.yes === true,
          origin,
          null,
          blockLocal
        );
        return out.ok ? { ok: true, requiresConfirmation: true, confirm: out.confirm } : out;
      }
      if (action === "confirm") {
        return resolveConfirmation(String(body.confirmId ?? ""), body.approved === true, origin);
      }
      return { ok: false, error: "unknown voice action" };
    },

    consumeTicket(ticket, portKind, origin) {
      prune();
      let matchedKey: string | null = null;
      for (const key of tickets.keys()) {
        if (timingSafeEqualHex(key, ticket)) {
          matchedKey = key;
        }
      }
      if (!matchedKey) {
        logger.log({
          kind: "voice_ticket_rejected",
          spaceKey: null,
          summary: `Rejected invalid or expired voice WS ticket (${portKind})`,
          payload: { portKind, reason: "not_found_or_expired" },
          level: "warn",
        });
        return null;
      }
      const rec = tickets.get(matchedKey)!;
      if (rec.portKind !== portKind || rec.origin !== origin) {
        logger.log({
          kind: "voice_ticket_rejected",
          spaceKey: rec.targetSpaceKey,
          summary: `Rejected voice WS ticket bound to different origin or port (${portKind})`,
          payload: { sessionId: rec.sessionId, portKind, reason: "origin_or_port_mismatch" },
          level: "warn",
        });
        return null;
      }
      tickets.delete(matchedKey);
      return rec;
    },

    attachSession(ws, ticket, liveCheck, wsClientMeta, wsRequestedCapabilities) {
      if (stopping || sessions.size >= MAX_SESSIONS) {
        logger.log({
          kind: "voice_session_rejected",
          spaceKey: ticket.targetSpaceKey,
          summary: "Rejected voice WS attach: server stopping or max sessions reached",
          payload: { sessionId: ticket.sessionId, activeSessions: sessions.size },
          level: "warn",
        });
        ws.close(1013, "too many voice sessions");
        return;
      }
      const handle = attachVoiceWebSocketSession({
        ws,
        ticket,
        wsClientMeta: sanitizeVoiceClientMeta(wsClientMeta),
        wsRequestedCapabilities: parseVoiceCapabilities(wsRequestedCapabilities),
        cfg: { ...opts.cfg, gemini: { ...opts.cfg.gemini, ...ticket.gemini } },
        spaceDeps: opts.spaceDeps,
        userName: opts.userName,
        clock,
        isStopping: () => stopping,
        liveCheck,
        getSnapshot: opts.getSnapshot,
        herdr: opts.herdr,
        engineFactory: (cfg) => engineFactory(cfg, transportFor(ticket.portKind, ticket.requestedCapabilities ?? [])),
        confirmBook,
        resolveConfirmation,
        listTargets,
        logger,
        onTargetChanged: (id, paneId) => {
          if (paneId) sessionTargetPanes.set(id, paneId);
          else sessionTargetPanes.delete(id);
        },
        onRemoved: (id) => {
          sessions.delete(id);
          sessionTargetPanes.delete(id);
        },
      });
      sessions.set(ticket.sessionId, handle);
      if (ticket.targetPaneId) {
        sessionTargetPanes.set(ticket.sessionId, ticket.targetPaneId);
      }
    },

    revokeOrigin(origin) {
      for (const [k, t] of Array.from(tickets.entries())) {
        if (t.origin === origin) tickets.delete(k);
      }
      confirmBook.revokeOrigin(origin);
      for (const s of Array.from(sessions.values())) {
        if (s.origin === origin) {
          s.close(WS_DEVICE_REVOKED.code, WS_DEVICE_REVOKED.reason);
        }
      }
    },

    getActiveSessionCount() {
      return sessions.size;
    },

    getActiveTargetPaneIds() {
      return new Set<string>(sessionTargetPanes.values());
    },

    stop() {
      void stopAsync();
    },

    stopAsync,
  };
}
