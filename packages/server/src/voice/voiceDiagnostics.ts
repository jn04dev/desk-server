import crypto from "node:crypto";
import {
  VOICE_COMPLETIONS_CAPABILITY,
  VOICE_DIRECT_CAPABILITY,
  VOICE_DTX_CAPABILITY,
  type DecisionCard,
  type DeskSnapshot,
  type Space,
  type VoicePendingConfirm,
} from "@desk-v2/schema";
import { hideCredentials, isLocalRecord, refuseControlChars, sanitizeForDisplay, stripAnsi } from "../privacy.js";
import type { EventStoreApi } from "../store/sqlite.js";
import type { VoiceEngine, VoiceEngineStats } from "./engines.js";

const CONFIRM_TTL_MS = 60_000;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const MAX_CAPABILITY_TOKENS = 16;
const CAPABILITY_TOKEN_RE = /^[a-z0-9._-]{1,64}$/;
export const SUPPORTED_VOICE_CAPABILITIES: ReadonlyArray<string> = [
  VOICE_DTX_CAPABILITY,
  VOICE_DIRECT_CAPABILITY,
  VOICE_COMPLETIONS_CAPABILITY,
];

export interface VoiceClientMetadata {
  readonly userAgent?: string;
  readonly clientApp?: string;
  readonly clientVersion?: string;
  readonly clientBuild?: string;
}

function readHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string {
  if (!headers) return "";
  const direct = headers[name];
  if (typeof direct === "string") return direct;
  if (Array.isArray(direct) && typeof direct[0] === "string") return direct[0];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== lower) continue;
    if (typeof v === "string") return v;
    if (Array.isArray(v) && typeof v[0] === "string") return v[0];
  }
  return "";
}

function sanitizeClientMetaField(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  const normalized = stripAnsi(raw)
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F-\x9F]+/g, " ")
    .replace(/\s+/g, " ");
  const clean = sanitizeForDisplay(normalized)
    .replace(EMAIL_RE, "[redacted]")
    .trim()
    .slice(0, maxLen);
  return clean || undefined;
}

export function sanitizeVoiceClientMeta(
  meta?: VoiceClientMetadata | null
): VoiceClientMetadata | undefined {
  if (!meta) return undefined;
  const userAgent = sanitizeClientMetaField(meta.userAgent, 160);
  const clientApp = sanitizeClientMetaField(meta.clientApp, 64);
  const clientVersion = sanitizeClientMetaField(meta.clientVersion, 32);
  const clientBuild = sanitizeClientMetaField(meta.clientBuild, 32);
  if (!userAgent && !clientApp && !clientVersion && !clientBuild) return undefined;
  return {
    ...(userAgent ? { userAgent } : {}),
    ...(clientApp ? { clientApp } : {}),
    ...(clientVersion ? { clientVersion } : {}),
    ...(clientBuild ? { clientBuild } : {}),
  };
}

export function extractVoiceClientMeta(
  headers?: Record<string, string | string[] | undefined>
): VoiceClientMetadata | undefined {
  if (!headers) return undefined;
  return sanitizeVoiceClientMeta({
    userAgent: readHeaderValue(headers, "user-agent"),
    clientApp: readHeaderValue(headers, "x-desk-client") || readHeaderValue(headers, "x-desk-app"),
    clientVersion: readHeaderValue(headers, "x-desk-version"),
    clientBuild: readHeaderValue(headers, "x-desk-build"),
  });
}

export function mergeVoiceClientMeta(
  base?: VoiceClientMetadata,
  override?: VoiceClientMetadata
): VoiceClientMetadata | undefined {
  return sanitizeVoiceClientMeta({
    userAgent: override?.userAgent ?? base?.userAgent,
    clientApp: override?.clientApp ?? base?.clientApp,
    clientVersion: override?.clientVersion ?? base?.clientVersion,
    clientBuild: override?.clientBuild ?? base?.clientBuild,
  });
}

export function parseVoiceCapabilities(raw: string | ReadonlyArray<string> | null | undefined): string[] {
  if (!raw) return [];
  const pieces = Array.isArray(raw) ? raw : [raw];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of pieces) {
    if (typeof piece !== "string") continue;
    for (const part of piece.split(",")) {
      const token = part.trim().toLowerCase();
      if (!token || !CAPABILITY_TOKEN_RE.test(token) || seen.has(token)) continue;
      seen.add(token);
      out.push(token);
      if (out.length >= MAX_CAPABILITY_TOKENS) return out;
    }
  }
  return out;
}

export function extractVoiceRequestedCapabilities(
  headers?: Record<string, string | string[] | undefined>,
  rawUrl?: string
): string[] {
  const tokens: string[] = [];
  if (headers) {
    const hdrVal = readHeaderValue(headers, "x-desk-capabilities");
    if (hdrVal) tokens.push(hdrVal);
  }
  if (rawUrl && rawUrl.includes("?")) {
    try {
      const qs = new URL(rawUrl, "http://127.0.0.1").searchParams;
      for (const val of qs.getAll("caps")) {
        if (val) tokens.push(val);
      }
    } catch {
      // ignore malformed URL query
    }
  }
  return parseVoiceCapabilities(tokens);
}

export function negotiateVoiceCapabilities(
  requested?: ReadonlyArray<string> | null
): string[] {
  if (!requested || requested.length === 0) return [];
  const requestedSet = new Set(parseVoiceCapabilities(requested));
  return SUPPORTED_VOICE_CAPABILITIES.filter((cap) => requestedSet.has(cap));
}

export interface VoiceDiagnosticEntry {
  readonly kind: string;
  readonly spaceKey: string | null;
  readonly summary: string;
  readonly payload?: Record<string, unknown>;
  readonly level?: "info" | "warn" | "error";
}

export interface VoiceDiagnosticsLogger {
  readonly log: (entry: VoiceDiagnosticEntry) => void;
}

function sanitizePayloadValue(val: unknown): unknown {
  if (typeof val === "string") {
    return sanitizeForDisplay(hideCredentials(val)).slice(0, 300);
  }
  if (typeof val === "number" || typeof val === "boolean" || val === null) {
    return val;
  }
  if (Array.isArray(val)) {
    return val.slice(0, 20).map(sanitizePayloadValue);
  }
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (/token|secret|password|apikey|api_key|rawkey|raw_key|keyhash|key_hash|ticket|cookie|authorization|transcript|spoken/i.test(k)) {
        continue;
      }
      out[k] = sanitizePayloadValue(v);
    }
    return out;
  }
  return undefined;
}

export function createVoiceDiagnosticsLogger(opts: {
  readonly store?: EventStoreApi;
  readonly stderrLog?: (line: string) => void;
}): VoiceDiagnosticsLogger {
  const writeStderr = opts.stderrLog ?? ((line: string) => console.error(line));
  return {
    log(entry) {
      const cleanSummary = sanitizeForDisplay(hideCredentials(entry.summary)).slice(0, 240);
      const cleanPayload = (sanitizePayloadValue(entry.payload ?? {}) ?? {}) as Record<string, unknown>;
      try {
        opts.store?.logEvent(entry.kind, entry.spaceKey, cleanSummary, cleanPayload);
      } catch {
        // never let sqlite logging crash a live voice path
      }
      const level = entry.level ?? (entry.kind.includes("fail") || entry.kind.includes("error") || entry.kind.includes("crash")
        ? "error"
        : entry.kind.includes("reject") || entry.kind.includes("warn")
        ? "warn"
        : "info");
      const meta = Object.keys(cleanPayload).length > 0 ? ` ${JSON.stringify(cleanPayload)}` : "";
      try {
        writeStderr(`[desk-v2 voice] ${level.toUpperCase()} ${entry.kind}: ${cleanSummary}${meta}`);
      } catch {
        // ignore stderr write failures
      }
    },
  };
}

export function resolveSpaceTarget(
  spaces: ReadonlyArray<Space>,
  spaceKey: string | null | undefined,
  paneId: string | null | undefined,
  excludeLocal = false
): { spaceKey: string; label: string; paneId: string; isAthena: boolean; local: boolean } | null {
  const isSpaceLocal = (s: Space) => s.local || s.panes.some((p) => p.local);
  if (paneId) {
    for (const s of spaces) {
      const match = s.panes.find((p) => p.paneId === paneId);
      if (match) {
        const local = isSpaceLocal(s) || match.local;
        if (excludeLocal && local) return null;
        return { spaceKey: s.spaceKey, label: s.label, paneId, isAthena: s.isAthena, local };
      }
    }
    return null;
  }
  if (spaceKey) {
    const found = spaces.find((s) => s.spaceKey === spaceKey && s.primaryPaneId);
    if (found && found.primaryPaneId) {
      const local = isSpaceLocal(found);
      if (excludeLocal && local) return null;
      return {
        spaceKey: found.spaceKey,
        label: found.label,
        paneId: found.primaryPaneId,
        isAthena: found.isAthena,
        local,
      };
    }
    return null;
  }
  const sorted = [...spaces]
    .filter((s) => s.primaryPaneId && (!excludeLocal || !isSpaceLocal(s)))
    .sort((a, b) => (a.isAthena === b.isAthena ? a.number - b.number : a.isAthena ? -1 : 1));
  const first = sorted[0];
  if (!first || !first.primaryPaneId) return null;
  return {
    spaceKey: first.spaceKey,
    label: first.label,
    paneId: first.primaryPaneId,
    isAthena: first.isAthena,
    local: isSpaceLocal(first),
  };
}

export function openDecisionsForVoiceModel(
  snap: DeskSnapshot,
  isCloud: boolean
): ReadonlyArray<Record<string, unknown>> {
  return snap.decisions
    .filter((d: DecisionCard) => d.status === "open")
    .map((d) => {
      if (isCloud && isLocalRecord(d)) {
        return {
          id: d.id,
          space: d.space,
          text: "(private decision on screen)",
          yesDefault: null,
          local: true,
        };
      }
      return {
        id: d.id,
        space: d.space,
        text: sanitizeForDisplay(d.text).slice(0, 300),
        recommendation: d.recommendation,
        yesDefault: d.yesDefault,
        boundary: d.boundary,
        local: false,
      };
    });
}

export interface DispatchOutcome {
  readonly delivered: boolean;
  readonly label?: string;
  readonly uncertain?: boolean;
  readonly error?: string;
}

/** A task for a Space's agent, waiting on a card. */
export interface DispatchProposal {
  readonly space: string;
  readonly paneId: string;
  /** Exactly what `run` sends: the card shows it in full. */
  readonly text: string;
  readonly run: (requestId: string) => Promise<DispatchOutcome>;
}

export interface PendingConfirmRecord {
  readonly origin: string;
  readonly sessionId: string | null;
  readonly requestId: string;
  readonly confirm: VoicePendingConfirm;
  /** Set on a dispatched task: approving runs this, not a plain send. */
  readonly dispatch?: DispatchProposal["run"];
}

export interface VoiceConfirmationBook {
  readonly prune: () => void;
  readonly listForOrigin: (origin: string) => ReadonlyArray<VoicePendingConfirm>;
  readonly proposeSend: (
    text: string,
    targetSpaceKey: string | null,
    targetPaneId: string | null,
    origin: string,
    sessionId: string | null,
    blockLocal?: boolean
  ) => { ok: true; confirm: VoicePendingConfirm } | { ok: false; error: string };
  readonly proposeDecision: (
    decisionId: string,
    answer: string | undefined,
    yes: boolean,
    origin: string,
    sessionId: string | null,
    blockLocal?: boolean
  ) => { ok: true; confirm: VoicePendingConfirm } | { ok: false; error: string };
  readonly proposeDispatch: (proposal: DispatchProposal, origin: string, sessionId: string | null) => VoicePendingConfirm;
  readonly takeForOrigin:(confirmId: string, origin: string) => PendingConfirmRecord | null;
  readonly revokeOrigin: (origin: string) => void;
  readonly clear: () => void;
}

export interface VoiceSessionTruthCounters {
  readonly echoGuardedFrames: number;
  readonly rejectedFrames: number;
  readonly tailClippedSpeechMs: number;
  readonly speakingEpisodes: number;
  readonly shortSpeakingEpisodes: number;
  readonly micGapsOver120Ms: number;
}

export interface VoiceStatsAccumulator {
  readonly harvest: (eng: VoiceEngine | null) => void;
  readonly snapshot: (currentEng?: VoiceEngine | null) => VoiceSessionTruthCounters;
}

export function createVoiceStatsAccumulator(): VoiceStatsAccumulator {
  const counted = new WeakSet<VoiceEngine>();
  const totals = {
    echoGuardedFrames: 0,
    rejectedFrames: 0,
    tailClippedSpeechMs: 0,
    speakingEpisodes: 0,
    shortSpeakingEpisodes: 0,
    micGapsOver120Ms: 0,
  };
  const addStats = (s: VoiceEngineStats | undefined, target: typeof totals): void => {
    if (!s) return;
    target.echoGuardedFrames += s.echoGuardedFrames ?? 0;
    target.rejectedFrames += s.rejectedFrames ?? 0;
    target.tailClippedSpeechMs += s.tailClippedSpeechMs ?? 0;
    target.speakingEpisodes += s.speakingEpisodes ?? 0;
    target.shortSpeakingEpisodes += s.shortSpeakingEpisodes ?? 0;
    target.micGapsOver120Ms += s.micGapsOver120Ms ?? 0;
  };
  return {
    harvest(eng) {
      if (!eng || counted.has(eng)) return;
      counted.add(eng);
      addStats(eng.getStats?.(), totals);
    },
    snapshot(currentEng = null) {
      const out = { ...totals };
      if (currentEng && !counted.has(currentEng)) {
        addStats(currentEng.getStats?.(), out);
      }
      return out;
    },
  };
}

export function createVoiceConfirmationBook(opts: {
  readonly getSnapshot: () => DeskSnapshot;
  readonly clock: () => number;
}): VoiceConfirmationBook {
  const confirmations = new Map<string, PendingConfirmRecord>();

  const prune = () => {
    const now = opts.clock();
    for (const [k, v] of confirmations) {
      if (v.confirm.expiresAt <= now) confirmations.delete(k);
    }
  };

  return {
    prune,
    listForOrigin(origin) {
      prune();
      return [...confirmations.values()]
        .filter((c) => c.origin === origin)
        .map((c) => c.confirm);
    },
    proposeSend(text, targetSpaceKey, targetPaneId, origin, sessionId, blockLocal = false) {
      const clean = text.trim();
      if (!clean) return { ok: false, error: "nothing to send" };
      const bad = refuseControlChars(clean);
      if (bad) return { ok: false, error: `prompt refused: contains ${bad}` };
      const target = resolveSpaceTarget(opts.getSnapshot().spaces, targetSpaceKey, targetPaneId, false);
      if (!target) {
        return { ok: false, error: "no live Space target available" };
      }
      if (blockLocal && target.local) {
        return { ok: false, error: "Private local Spaces are blocked from cloud or remote voice." };
      }
      prune();
      const confirmId = crypto.randomBytes(8).toString("hex");
      const confirm: VoicePendingConfirm = {
        confirmId,
        kind: "send",
        space: target.label,
        paneId: target.paneId,
        decisionId: null,
        question: null,
        text: sanitizeForDisplay(clean),
        yes: false,
        boundary: "voice_send",
        expiresAt: opts.clock() + CONFIRM_TTL_MS,
      };
      confirmations.set(confirmId, {
        origin,
        sessionId,
        requestId: `vsnd-${confirmId}`,
        confirm,
      });
      return { ok: true, confirm };
    },
    proposeDecision(decisionId, answer, yes, origin, sessionId, blockLocal = false) {
      const snap = opts.getSnapshot();
      const rec = snap.decisions.find((d) => d.id === decisionId && d.status === "open");
      if (!rec) return { ok: false, error: `decision ${decisionId} is not open` };
      const ownerSpace = snap.spaces.find((s) => s.spaceKey === rec.spaceKey);
      if (
        blockLocal &&
        (isLocalRecord(rec) || Boolean(ownerSpace && (ownerSpace.local || ownerSpace.panes.some((p) => p.local))))
      ) {
        return { ok: false, error: "Private local decisions can only be answered on the local Mac" };
      }
      if (yes && !rec.yesDefault) {
        return { ok: false, error: "Yes requires yesDefault on this decision card" };
      }
      const words = (yes ? rec.yesDefault! : answer ?? "").trim();
      if (!words) return { ok: false, error: "answer text is required" };
      const bad = refuseControlChars(decisionId, words);
      if (bad) return { ok: false, error: `cannot record ${bad}` };
      prune();
      const confirmId = crypto.randomBytes(8).toString("hex");
      const confirm: VoicePendingConfirm = {
        confirmId,
        kind: "decision",
        space: rec.space,
        paneId: rec.paneId,
        decisionId: rec.id,
        question: sanitizeForDisplay(rec.question).slice(0, 220),
        text: sanitizeForDisplay(words),
        yes,
        boundary: rec.boundary,
        expiresAt: opts.clock() + CONFIRM_TTL_MS,
      };
      confirmations.set(confirmId, {
        origin,
        sessionId,
        requestId: `vdec-${confirmId}`,
        confirm,
      });
      return { ok: true, confirm };
    },
    proposeDispatch(proposal, origin, sessionId) {
      prune();
      const confirmId = crypto.randomBytes(8).toString("hex");
      // A `send` card, so clients that already show one can answer it; `boundary` tells the two apart.
      const confirm: VoicePendingConfirm = {
        confirmId,
        kind: "send",
        space: proposal.space,
        paneId: proposal.paneId,
        decisionId: null,
        question: null,
        text: proposal.text,
        yes: false,
        boundary: "voice_dispatch",
        expiresAt: opts.clock() + CONFIRM_TTL_MS,
      };
      confirmations.set(confirmId, {
        origin,
        sessionId,
        requestId: `vdsp-${confirmId}`,
        confirm,
        dispatch: proposal.run,
      });
      return confirm;
    },
    takeForOrigin(confirmId, origin) {
      prune();
      const entry = confirmations.get(confirmId);
      if (!entry || entry.origin !== origin) return null;
      confirmations.delete(confirmId);
      return entry;
    },
    revokeOrigin(origin) {
      for (const [k, c] of Array.from(confirmations.entries())) {
        if (c.origin === origin) confirmations.delete(k);
      }
    },
    clear() {
      confirmations.clear();
    },
  };
}
