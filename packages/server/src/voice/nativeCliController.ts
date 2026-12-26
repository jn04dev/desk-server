import type { VoiceAudioTransport } from "@desk-v2/schema";
import type { NativeCliVoiceConfig } from "../config.js";
import type { PortKind } from "../security/guard.js";
import {
  defaultAccessExecutable,
  defaultExec,
  type NativeCliExecDeps,
} from "./nativeCliAudio.js";
import { voiceRejection } from "./voiceErrors.js";

const DEVICE_CACHE_TTL_MS = 15_000;

export interface NativeCliController {
  readonly getActiveSession: () => { sessionId: string; origin: string; portKind?: PortKind | undefined } | null;
  readonly isLiveSession?: (sessionId: string, nonce?: string) => boolean;
  readonly registerLiveRestoreNonce?: (sessionId: string, nonce: string) => void;
  readonly clearLiveRestoreNonce?: (sessionId: string, nonce?: string) => void;
  readonly acquire: (
    sessionId: string,
    origin: string,
    closeFn: () => Promise<void>,
    portKind?: PortKind
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  readonly release: (sessionId: string) => void;
  readonly forceCloseActive: () => Promise<void>;
  readonly runSerialized: <T>(
    fn: (helpers: { readonly forceCloseActiveDirect: () => Promise<void> }) => Promise<T>
  ) => Promise<T>;
  readonly checkStatus: (
    forceCheck?: boolean,
    transport?: VoiceAudioTransport
  ) => Promise<{ ready: boolean; hint: string }>;
}

export function createNativeCliController(opts: {
  readonly stateDir: string;
  readonly nativeCfg: NativeCliVoiceConfig;
  readonly deps?: NativeCliExecDeps;
  readonly isHerdrOnline?: () => boolean;
}): NativeCliController {
  const runExec = opts.deps?.execFile ?? defaultExec;
  const checkExec = opts.deps?.accessExecutable ?? defaultAccessExecutable;
  const platform = opts.deps?.platform ?? process.platform;

  let active: { sessionId: string; origin: string; portKind: PortKind | undefined; close: () => Promise<void> } | null = null;
  const liveRestoreNonces = new Map<string, string>();
  let opChain: Promise<void> = Promise.resolve();
  let cachedStatus: { ready: boolean; hint: string; checkedAt: number } | null = null;

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const forceCloseActiveDirect = async (): Promise<void> => {
    if (!active) return;
    const prev = active;
    active = null;
    liveRestoreNonces.delete(prev.sessionId);
    try {
      await prev.close();
    } catch {
      // ignore teardown errors during takeover
    }
  };

  return {
    getActiveSession() {
      return active ? { sessionId: active.sessionId, origin: active.origin, portKind: active.portKind } : null;
    },

    isLiveSession(sessionId, nonce) {
      if (!active || active.sessionId !== sessionId) return false;
      if (!nonce) return true;
      const recorded = liveRestoreNonces.get(sessionId);
      return !recorded || recorded === nonce;
    },

    registerLiveRestoreNonce(sessionId, nonce) {
      liveRestoreNonces.set(sessionId, nonce);
    },

    clearLiveRestoreNonce(sessionId, nonce) {
      if (!nonce || liveRestoreNonces.get(sessionId) === nonce) {
        liveRestoreNonces.delete(sessionId);
      }
    },

    acquire(sessionId, origin, closeFn, portKind) {
      return serialize(async () => {
        if (active && active.sessionId !== sessionId) {
          return { ...voiceRejection.deskSessionActive() };
        }
        active = { sessionId, origin, portKind, close: closeFn };
        return { ok: true as const };
      });
    },

    release(sessionId) {
      if (active && active.sessionId === sessionId) {
        active = null;
      }
      liveRestoreNonces.delete(sessionId);
    },

    forceCloseActive() {
      return serialize(forceCloseActiveDirect);
    },

    runSerialized(fn) {
      return serialize(() => fn({ forceCloseActiveDirect }));
    },

    async checkStatus(forceCheck = false, transport = "tunnel") {
      if (platform !== "darwin") {
        return { ready: false, hint: "Engine C requires macOS with BlackHole 2ch and 16ch" };
      }
      // Direct (same-Mac) sessions never touch BlackHole, mic roam, SwitchAudioSource or the bridge.
      if (transport === "direct") {
        return opts.isHerdrOnline?.() === false
          ? { ready: false, hint: "Herdr is offline" }
          : { ready: true, hint: "Engine C ready (direct Mac audio)" };
      }
      const now = Date.now();
      if (!forceCheck && cachedStatus && now - cachedStatus.checkedAt < DEVICE_CACHE_TTL_MS) {
        return { ready: cachedStatus.ready, hint: cachedStatus.hint };
      }
      if (!checkExec(opts.nativeCfg.bridgeBin)) {
        const res = { ready: false, hint: "Build bin/desk-audio-bridge first (packages/audio-bridge/build.sh)" };
        cachedStatus = { ...res, checkedAt: now };
        return res;
      }
      if (!checkExec(opts.nativeCfg.micScript)) {
        const res = { ready: false, hint: `Missing mic control script at ${opts.nativeCfg.micScript}` };
        cachedStatus = { ...res, checkedAt: now };
        return res;
      }
      if (!checkExec(opts.nativeCfg.switchAudioBin)) {
        const res = { ready: false, hint: "Install SwitchAudioSource (brew install switchaudio-osx)" };
        cachedStatus = { ...res, checkedAt: now };
        return res;
      }
      try {
        const { stdout } = await runExec(opts.nativeCfg.bridgeBin, ["list"], { timeout: 3000 });
        const devs = JSON.parse(stdout) as Array<{ name?: string; inputChannels?: number; outputChannels?: number }>;
        const hasMicBus = Array.isArray(devs) && devs.some(
          (d) => d.name === opts.nativeCfg.micDevice && Number(d.outputChannels ?? 0) > 0
        );
        const hasSpkBus = Array.isArray(devs) && devs.some(
          (d) => d.name === opts.nativeCfg.speakerDevice && Number(d.inputChannels ?? 0) > 0
        );
        if (!hasMicBus || !hasSpkBus) {
          const missing = [
            !hasMicBus ? opts.nativeCfg.micDevice : null,
            !hasSpkBus ? opts.nativeCfg.speakerDevice : null,
          ].filter(Boolean);
          const res = { ready: false, hint: `Missing CoreAudio device(s): ${missing.join(", ")}` };
          cachedStatus = { ...res, checkedAt: now };
          return res;
        }
        const res = { ready: true, hint: "Engine C ready (Native agy Voice via BlackHole)" };
        cachedStatus = { ...res, checkedAt: now };
        return res;
      } catch {
        const res = { ready: false, hint: "Could not inspect CoreAudio devices via desk-audio-bridge" };
        cachedStatus = { ...res, checkedAt: now };
        return res;
      }
    },
  };
}
