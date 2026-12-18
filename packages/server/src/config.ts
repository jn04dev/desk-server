import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Data, Effect } from "effect";
import { DEFAULT_LINEAR_TEAM_KEY, type LocalLockMode, type VoiceEngineKind } from "@desk-v2/schema";
import {
  createSecuritySettingsController,
  DEFAULT_LOCAL_LOCK_MODE,
  isLockModeWeakening,
  isValidLocalLockMode,
  LOCK_MODE_STRICTNESS_RANK,
  persistLocalLockMode,
  resolveSecurityAndPrivacyConfig,
  type LocalLockModeChangeEvent,
  type SecuritySettingsController,
} from "./configPersistence.js";
import { debugCatch, refuseControlChars } from "./privacy.js";

export {
  createSecuritySettingsController,
  DEFAULT_LOCAL_LOCK_MODE,
  isLockModeWeakening,
  isValidLocalLockMode,
  LOCK_MODE_STRICTNESS_RANK,
  persistLocalLockMode,
  type LocalLockModeChangeEvent,
  type SecuritySettingsController,
};

const execFileAsync = promisify(execFile);

export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly key: string;
  readonly message: string;
}> {}

export interface TailnetConfig {
  readonly enabled: boolean;
  readonly port: number;
  readonly host: string;
  readonly https: boolean;
  readonly logins: ReadonlyArray<string>;
  readonly deviceDays: number;
}

export interface NativeCliVoiceConfig {
  readonly bridgeBin: string;
  readonly micDevice: string;
  readonly speakerDevice: string;
  readonly fallbackOutput: string;
  readonly micScript: string;
  readonly switchAudioBin: string;
  readonly herdrBin: string;
  readonly echoGuardTailMs: number;
  readonly speakEndDebounceMs: number;
  readonly speakerModelPath: string | null;
  readonly speakerModelSha256?: string | null;
}

export interface VoiceConfig {
  readonly enabled: boolean;
  readonly engine: VoiceEngineKind;
  readonly idleResetS: number;
  readonly sampleRateIn: number;
  readonly sampleRateOut: number;
  readonly gemini: {
    readonly model: string;
    readonly voiceName: string;
    readonly apiKeyEnv: string;
    readonly apiKeyFile: string | null;
    readonly keychainService: string;
    readonly wsUrl: string;
  };
  readonly lanWorker: {
    readonly url: string;
    readonly ttsVoice: string;
    readonly timeoutS: number;
  };
  readonly nativeCli?: NativeCliVoiceConfig;
}

export interface ReleasesConfig {
  readonly macDir: string;
  readonly macBundleId?: string;
}

export interface SecurityConfig {
  readonly requireHardwareKeys: boolean;
  readonly localLockMode?: LocalLockMode;
}

export interface PrivacyConfig {
  readonly shareableRoots: ReadonlyArray<string>;
  readonly previewRoots: ReadonlyArray<string>;
  readonly privatePathPatterns: ReadonlyArray<string>;
  readonly shareableAthenaHome?: boolean;
}

export interface FeaturesConfig {
  readonly vaultBackup: boolean;
  readonly athenaIndexer: boolean;
  readonly autoScanScratchArtifacts?: boolean;
}

export interface PathsConfig {
  readonly vaultDir: string | null;
  readonly herdrBin: string;
  readonly ffBinDir: string;
}

export interface LinearConfig {
  readonly keychainAccount: string;
  readonly teamKey: string;
}

export interface DeskConfig {
  readonly port: number;
  readonly host: string;
  readonly stateDir: string;
  readonly deskV1StateDir: string;
  readonly seatsDir: string;
  readonly scratchDir: string;
  readonly userName: string;
  readonly deskWorkspaceLabel?: string;
  readonly devOrigins: ReadonlyArray<string>;
  readonly tailnet: TailnetConfig;
  readonly voice: VoiceConfig;
  readonly releases?: ReleasesConfig;
  readonly security?: SecurityConfig;
  readonly privacy?: PrivacyConfig;
  readonly features?: FeaturesConfig;
  readonly paths?: PathsConfig;
  readonly linear?: LinearConfig;
  readonly fixturePath: string | null;
}

export const DEFAULT_GEMINI_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-2.5-flash-native-audio-preview-12-2025";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AUDIO_BRIDGE_BIN = path.resolve(THIS_DIR, "../../../bin/desk-audio-bridge");

export const DEFAULT_NATIVE_ECHO_GUARD_TAIL_MS = 650;
export const DEFAULT_NATIVE_SPEAK_END_DEBOUNCE_MS = 650;
export const DEFAULT_SPEAKER_MODEL_REL_PATH = path.join(
  "Library",
  "Application Support",
  "Escuchito",
  "models",
  "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced",
  "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
);

export function defaultNativeCliConfig(): NativeCliVoiceConfig {
  return {
    bridgeBin: DEFAULT_AUDIO_BRIDGE_BIN,
    micDevice: "BlackHole 2ch",
    speakerDevice: "BlackHole 16ch",
    fallbackOutput: "External Headphones",
    micScript: path.join(os.homedir(), ".local", "bin", "mic"),
    switchAudioBin: "/opt/homebrew/bin/SwitchAudioSource",
    herdrBin: "herdr",
    echoGuardTailMs: DEFAULT_NATIVE_ECHO_GUARD_TAIL_MS,
    speakEndDebounceMs: DEFAULT_NATIVE_SPEAK_END_DEBOUNCE_MS,
    speakerModelPath: path.join(os.homedir(), DEFAULT_SPEAKER_MODEL_REL_PATH),
    speakerModelSha256: null,
  };
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const LAN_HOST_RE =
  /^(?:localhost|(?=[a-z0-9-]*[a-z])(?!0x[0-9a-f]+$)[a-z0-9][a-z0-9-]{0,62}|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:ts\.net|local))$/;

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

export function isLoopbackIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, "").toLowerCase();
  if (clean === "::1" || clean === "::ffff:127.0.0.1") return true;
  const v4 = parseIpv4(clean);
  return v4 !== null && v4[0] === 127;
}

/**
 * Allow loopback, RFC1918 private IPs, Tailscale CGNAT (RFC 6598, 100.64/10), and IPv6 ULA (fc00::/7).
 * Explicitly reject link-local (169.254.0.0/16, fe80::/10), unspecified (0.0.0.0, ::), and multicast.
 */
export function isPrivateIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, "").toLowerCase();
  const ver = net.isIP(ip);
  if (ver === 4) {
    const v4 = parseIpv4(ip);
    if (!v4) return false;
    const [a, b] = v4;
    if (a === 0) return false; // unspecified
    if (a === 169 && b === 254) return false; // link-local / cloud metadata
    if (a >= 224) return false; // multicast / reserved
    if (a === 127) return true; // loopback
    if (a === 10) return true; // RFC1918
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT (RFC 6598)
    return false;
  }
  if (ver === 6) {
    if (ip === "::1") return true;
    if (ip === "::" || ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) {
      return false; // unspecified or link-local
    }
    if (ip.startsWith("ff")) return false; // multicast
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // ULA (includes Tailscale IPv6)
    if (ip.startsWith("::ffff:")) return isPrivateIp(ip.slice(7));
    return false;
  }
  return false;
}

/**
 * Require wss:// for Gemini Live URLs; allow ws:// strictly for loopback test stand-ins.
 */
export function isSafeGeminiWsUrl(raw: string): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return false;
  }
  if (!parsed.hostname) return false;
  if (parsed.protocol === "wss:") return true;
  if (parsed.protocol !== "ws:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "localhost" || isLoopbackIp(host);
}

/**
 * Allow private LAN/Tailnet URLs only for Engine B (lan_worker).
 */
export function isPrivateLanUrl(raw: string): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return false;
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol) || !parsed.hostname) {
    return false;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(host) !== 0) {
    return isPrivateIp(host);
  }
  return LAN_HOST_RE.test(host);
}

/**
 * Read a server-side secret from an owner-only (0600) regular file opened with O_NOFOLLOW.
 */
export function readSecretFile(filePath: string): string {
  const expanded = filePath.startsWith("~/")
    ? path.join(os.homedir(), filePath.slice(2))
    : filePath;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(expanded, flags);
  try {
    const st = fs.fstatSync(fd);
    const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o777) !== 0o600) {
      throw new Error("api_key_file must be a regular file owned by this user with mode 0600");
    }
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const val = buf.subarray(0, n).toString("utf8").trim();
    if (!val) throw new Error("api_key_file is empty");
    return val;
  } finally {
    fs.closeSync(fd);
  }
}

const keychainPresenceCache = new Map<string, { present: boolean; checkedAt: number }>();
const KEYCHAIN_CACHE_TTL_MS = 15_000;

export async function hasKeychainSecret(service: string, forceRefresh = false): Promise<boolean> {
  if (process.platform !== "darwin" || !service) return false;
  const now = Date.now();
  const cached = keychainPresenceCache.get(service);
  if (!forceRefresh && cached && now - cached.checkedAt < KEYCHAIN_CACHE_TTL_MS) {
    return cached.present;
  }
  try {
    // Deliberately omits -w so the secret value is never returned during a status check.
    await execFileAsync("/usr/bin/security", ["find-generic-password", "-s", service], {
      timeout: 2000,
    });
    keychainPresenceCache.set(service, { present: true, checkedAt: now });
    return true;
  } catch {
    keychainPresenceCache.set(service, { present: false, checkedAt: now });
    return false;
  }
}

export async function readKeychainSecret(service: string): Promise<string | null> {
  if (process.platform !== "darwin" || !service) return null;
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-w"],
      { timeout: 2000 }
    );
    const key = stdout.trim();
    return key || null;
  } catch {
    return null;
  }
}

export function validateVoiceConfig(raw: unknown): Effect.Effect<VoiceConfig, ConfigError> {
  return Effect.try({
    try: () => {
      const root = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const block = (root.voice ?? {}) as Record<string, unknown>;
      if (typeof block !== "object" || block === null || Array.isArray(block)) {
        throw new ConfigError({ key: "voice", message: "voice must be an object" });
      }
      if ("api_key" in block || "apiKey" in block) {
        throw new ConfigError({
          key: "voice.api_key",
          message: "literal api_key is not allowed in config.json; use env var, 0600 file, or Keychain",
        });
      }
      const enabled = block.enabled === undefined ? true : block.enabled;
      if (typeof enabled !== "boolean") {
        throw new ConfigError({ key: "voice.enabled", message: "voice.enabled must be boolean" });
      }
      const engine = (block.engine ?? "unconfigured") as string;
      if (
        engine !== "unconfigured" &&
        engine !== "gemini_live" &&
        engine !== "lan_worker" &&
        engine !== "native_cli"
      ) {
        throw new ConfigError({
          key: "voice.engine",
          message: "voice.engine must be unconfigured, gemini_live, lan_worker, or native_cli",
        });
      }
      const idleResetS = block.idleResetS ?? block.idle_reset_s ?? 360;
      if (typeof idleResetS !== "number" || !Number.isInteger(idleResetS) || idleResetS < 60 || idleResetS > 1800) {
        throw new ConfigError({
          key: "voice.idleResetS",
          message: "voice.idleResetS must be an integer between 60 and 1800",
        });
      }
      const sampleRateIn = block.sampleRateIn ?? block.sample_rate_in ?? 16000;
      if (typeof sampleRateIn !== "number" || !Number.isInteger(sampleRateIn) || sampleRateIn < 8000 || sampleRateIn > 48000) {
        throw new ConfigError({ key: "voice.sampleRateIn", message: "sampleRateIn must be 8000 to 48000" });
      }
      const sampleRateOut = block.sampleRateOut ?? block.sample_rate_out ?? 24000;
      if (typeof sampleRateOut !== "number" || !Number.isInteger(sampleRateOut) || sampleRateOut < 8000 || sampleRateOut > 48000) {
        throw new ConfigError({ key: "voice.sampleRateOut", message: "sampleRateOut must be 8000 to 48000" });
      }

      const gRaw = (block.gemini ?? {}) as Record<string, unknown>;
      if (typeof gRaw !== "object" || gRaw === null || Array.isArray(gRaw)) {
        throw new ConfigError({ key: "voice.gemini", message: "voice.gemini must be an object" });
      }
      if ("api_key" in gRaw || "apiKey" in gRaw) {
        throw new ConfigError({
          key: "voice.gemini.api_key",
          message: "literal api_key is not allowed in config.json; use env var, 0600 file, or Keychain",
        });
      }
      const apiKeyEnv = String(gRaw.apiKeyEnv ?? gRaw.api_key_env ?? "GEMINI_API_KEY");
      if (!ENV_NAME_RE.test(apiKeyEnv)) {
        throw new ConfigError({ key: "voice.gemini.apiKeyEnv", message: "must be a valid env var name" });
      }
      const apiKeyFileRaw = gRaw.apiKeyFile ?? gRaw.api_key_file ?? null;
      if (apiKeyFileRaw !== null && (typeof apiKeyFileRaw !== "string" || !apiKeyFileRaw.trim())) {
        throw new ConfigError({ key: "voice.gemini.apiKeyFile", message: "must be a file path or null" });
      }
      const wsUrl = String(gRaw.wsUrl ?? gRaw.ws_url ?? DEFAULT_GEMINI_WS_URL);
      if (!isSafeGeminiWsUrl(wsUrl)) {
        throw new ConfigError({
          key: "voice.gemini.wsUrl",
          message: "voice.gemini.wsUrl must use wss:// (ws:// allowed only for loopback)",
        });
      }

      const lRaw = (block.lanWorker ?? block.lan_worker ?? {}) as Record<string, unknown>;
      if (typeof lRaw !== "object" || lRaw === null || Array.isArray(lRaw)) {
        throw new ConfigError({ key: "voice.lanWorker", message: "voice.lanWorker must be an object" });
      }
      const lanUrl = String(lRaw.url ?? "").trim();
      if (engine === "lan_worker" && !isPrivateLanUrl(lanUrl)) {
        throw new ConfigError({
          key: "voice.lanWorker.url",
          message: "voice.lanWorker.url must be a private LAN or tailnet URL",
        });
      }
      if (lanUrl && !isPrivateLanUrl(lanUrl)) {
        throw new ConfigError({
          key: "voice.lanWorker.url",
          message: "voice.lanWorker.url must be a private LAN or tailnet URL",
        });
      }
      const timeoutS = Number(lRaw.timeoutS ?? lRaw.timeout_s ?? 20);
      if (!Number.isFinite(timeoutS) || timeoutS < 1 || timeoutS > 120) {
        throw new ConfigError({ key: "voice.lanWorker.timeoutS", message: "timeoutS must be 1 to 120" });
      }

      const nRaw = (block.nativeCli ?? block.native_cli ?? {}) as Record<string, unknown>;
      if (typeof nRaw !== "object" || nRaw === null || Array.isArray(nRaw)) {
        throw new ConfigError({ key: "voice.nativeCli", message: "voice.nativeCli must be an object" });
      }
      const nDefaults = defaultNativeCliConfig();
      const readSafeDevice = (key: string, val: unknown, fallback: string): string => {
        const s = String(val ?? fallback).trim();
        if (!s || s.startsWith("-") || s.length > 128 || refuseControlChars(s)) {
          throw new ConfigError({ key, message: `${key} must be a valid CoreAudio device name` });
        }
        return s;
      };
      const readSafeBin = (key: string, val: unknown, fallback: string): string => {
        const s = String(val ?? fallback).trim();
        if (!s || s.startsWith("-") || s.length > 512 || refuseControlChars(s)) {
          throw new ConfigError({ key, message: `${key} must be a valid executable path` });
        }
        return s;
      };
      const readBoundedMs = (
        key: string,
        val: unknown,
        fallback: number,
        min: number,
        max: number
      ): number => {
        if (val === undefined) return fallback;
        if (typeof val !== "number" || !Number.isFinite(val) || !Number.isInteger(val) || val < min || val > max) {
          throw new ConfigError({
            key,
            message: `${key} must be an integer between ${min} and ${max}`,
          });
        }
        return val;
      };
      const rawSpeakerModelPath =
        nRaw.speakerModelPath !== undefined ? nRaw.speakerModelPath : nRaw.speaker_model_path;
      let speakerModelPath: string | null = nDefaults.speakerModelPath;
      if (rawSpeakerModelPath === null || rawSpeakerModelPath === "") {
        speakerModelPath = null;
      } else if (rawSpeakerModelPath !== undefined) {
        if (
          typeof rawSpeakerModelPath !== "string" ||
          !rawSpeakerModelPath.trim() ||
          rawSpeakerModelPath.trim().startsWith("-") ||
          rawSpeakerModelPath.trim().length > 1024 ||
          refuseControlChars(rawSpeakerModelPath)
        ) {
          throw new ConfigError({
            key: "voice.nativeCli.speakerModelPath",
            message: "voice.nativeCli.speakerModelPath must be a valid file path or null",
          });
        }
        speakerModelPath = expandHomePath(rawSpeakerModelPath, os.homedir());
      }
      const rawSpeakerSha = nRaw.speakerModelSha256 ?? nRaw.speaker_model_sha256;
      let speakerModelSha256: string | null = null;
      if (rawSpeakerSha !== undefined && rawSpeakerSha !== null && rawSpeakerSha !== "") {
        if (typeof rawSpeakerSha !== "string" || !/^[0-9a-f]{64}$/i.test(rawSpeakerSha.trim())) {
          throw new ConfigError({
            key: "voice.nativeCli.speakerModelSha256",
            message: "voice.nativeCli.speakerModelSha256 must be a 64-character hex SHA-256 digest",
          });
        }
        speakerModelSha256 = rawSpeakerSha.trim().toLowerCase();
      }
      const nativeCli: NativeCliVoiceConfig = {
        bridgeBin: readSafeBin("voice.nativeCli.bridgeBin", nRaw.bridgeBin ?? nRaw.bridge_bin, nDefaults.bridgeBin),
        micDevice: readSafeDevice("voice.nativeCli.micDevice", nRaw.micDevice ?? nRaw.mic_device, nDefaults.micDevice),
        speakerDevice: readSafeDevice(
          "voice.nativeCli.speakerDevice",
          nRaw.speakerDevice ?? nRaw.speaker_device,
          nDefaults.speakerDevice
        ),
        fallbackOutput: readSafeDevice(
          "voice.nativeCli.fallbackOutput",
          nRaw.fallbackOutput ?? nRaw.fallback_output,
          nDefaults.fallbackOutput
        ),
        micScript: readSafeBin("voice.nativeCli.micScript", nRaw.micScript ?? nRaw.mic_script, nDefaults.micScript),
        switchAudioBin: readSafeBin(
          "voice.nativeCli.switchAudioBin",
          nRaw.switchAudioBin ?? nRaw.switch_audio_bin,
          nDefaults.switchAudioBin
        ),
        herdrBin: readSafeBin("voice.nativeCli.herdrBin", nRaw.herdrBin ?? nRaw.herdr_bin, nDefaults.herdrBin),
        echoGuardTailMs: readBoundedMs(
          "voice.nativeCli.echoGuardTailMs",
          nRaw.echoGuardTailMs ?? nRaw.echo_guard_tail_ms,
          nDefaults.echoGuardTailMs,
          0,
          3000
        ),
        speakEndDebounceMs: readBoundedMs(
          "voice.nativeCli.speakEndDebounceMs",
          nRaw.speakEndDebounceMs ?? nRaw.speak_end_debounce_ms,
          nDefaults.speakEndDebounceMs,
          100,
          3000
        ),
        speakerModelPath,
        speakerModelSha256,
      };

      return {
        enabled,
        engine,
        idleResetS,
        sampleRateIn,
        sampleRateOut,
        gemini: {
          model: String(gRaw.model ?? DEFAULT_GEMINI_LIVE_MODEL).trim(),
          voiceName: String(gRaw.voiceName ?? gRaw.voice_name ?? "Aoede").trim(),
          apiKeyEnv,
          apiKeyFile: typeof apiKeyFileRaw === "string" ? apiKeyFileRaw.trim() : null,
          keychainService: String(gRaw.keychainService ?? "desk-voice-gemini").trim(),
          wsUrl,
        },
        lanWorker: {
          url: lanUrl,
          ttsVoice: String(lRaw.ttsVoice ?? lRaw.tts_voice ?? "af_heart").trim(),
          timeoutS,
        },
        nativeCli,
      };
    },
    catch: (err) =>
      err instanceof ConfigError
        ? err
        : new ConfigError({ key: "voice", message: String(err) }),
  });
}

const DEFAULT_DEV_ORIGINS = ["http://127.0.0.1:5175", "http://localhost:5175"] as const;
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}$/;

function resolveDevOrigins(
  override: ReadonlyArray<string> | undefined,
  rawJson: Record<string, unknown>
): ReadonlyArray<string> {
  if (override !== undefined) return override;
  const envVal = (process.env.DESK_DEV_ORIGINS ?? "").trim().toLowerCase();
  if (envVal === "1" || envVal === "true") {
    return [...DEFAULT_DEV_ORIGINS];
  }
  const raw = rawJson.devOrigins ?? rawJson.dev_origins;
  if (raw === true) {
    return [...DEFAULT_DEV_ORIGINS];
  }
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string" && LOOPBACK_ORIGIN_RE.test(v.trim()));
  }
  return [];
}

function expandHomePath(raw: string, home: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return path.join(home, trimmed.slice(2));
  return trimmed;
}

function defaultSystemUser(): string {
  try {
    return os.userInfo().username || "User";
  } catch (err) {
    debugCatch("config.defaultSystemUser", err);
    return "User";
  }
}

export function loadConfig(overrides: Partial<DeskConfig> = {}): Effect.Effect<DeskConfig, ConfigError> {
  return Effect.gen(function* () {
    const home = os.homedir();
    const stateDir = overrides.stateDir ?? process.env.DESK_V2_STATE_DIR ?? path.join(home, ".desk-v2");
    const deskV1StateDir = overrides.deskV1StateDir ?? process.env.DESK_V1_STATE_DIR ?? path.join(home, ".desk");
    const configPath = path.join(stateDir, "config.json");
    let rawJson: Record<string, unknown> = {};
    if (fs.existsSync(configPath)) {
      try {
        rawJson = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
      } catch (err) {
        return yield* Effect.fail(new ConfigError({ key: "config.json", message: `invalid JSON: ${String(err)}` }));
      }
    }
    const voice = overrides.voice ?? (yield* validateVoiceConfig(rawJson));
    const port = overrides.port ?? Number(process.env.DESK_V2_PORT ?? 8765);
    const host = overrides.host ?? "127.0.0.1";
    let v1Tailnet: Record<string, unknown> = {};
    const v1CfgPath = path.join(deskV1StateDir, "config.json");
    if (fs.existsSync(v1CfgPath)) {
      try {
        const v1Json = JSON.parse(fs.readFileSync(v1CfgPath, "utf8")) as Record<string, unknown>;
        if (v1Json && typeof v1Json.tailnet === "object" && v1Json.tailnet !== null && !Array.isArray(v1Json.tailnet)) {
          v1Tailnet = v1Json.tailnet as Record<string, unknown>;
        }
      } catch (err) {
        debugCatch("config.loadV1Tailnet", err);
      }
    }
    const v2Tailnet =
      rawJson.tailnet && typeof rawJson.tailnet === "object" && !Array.isArray(rawJson.tailnet)
        ? (rawJson.tailnet as Record<string, unknown>)
        : {};
    const tObj: Record<string, unknown> = { ...v1Tailnet, ...v2Tailnet };
    const tailnet: TailnetConfig = overrides.tailnet ?? {
      enabled: tObj.enabled === true,
      port: Number(tObj.port ?? 8766),
      host: String(tObj.host ?? "").trim().toLowerCase(),
      https: tObj.https === true,
      logins: Array.isArray(tObj.logins) ? tObj.logins.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [],
      deviceDays: Number(tObj.deviceDays ?? tObj.device_days ?? 30),
    };
    const rRaw =
      rawJson.releases && typeof rawJson.releases === "object" && !Array.isArray(rawJson.releases)
        ? (rawJson.releases as Record<string, unknown>)
        : {};
    const rawMacDir =
      overrides.releases?.macDir ??
      (process.env.DESK_MAC_RELEASE_DIR?.trim() || undefined) ??
      (typeof rRaw.macDir === "string" && rRaw.macDir.trim()
        ? rRaw.macDir.trim()
        : typeof rRaw.mac_dir === "string" && rRaw.mac_dir.trim()
        ? rRaw.mac_dir.trim()
        : undefined) ??
      path.join(stateDir, "releases", "mac");
    if (typeof rawMacDir !== "string" || !rawMacDir.trim() || refuseControlChars(rawMacDir)) {
      return yield* Effect.fail(new ConfigError({ key: "releases.macDir", message: "releases.macDir must be a valid directory path" }));
    }
    const expandedMacDir = rawMacDir.trim().startsWith("~/")
      ? path.join(home, rawMacDir.trim().slice(2))
      : rawMacDir.trim();
    const rawMacBundleId =
      overrides.releases?.macBundleId ??
      (process.env.DESK_MAC_BUNDLE_ID?.trim() || undefined) ??
      (typeof rRaw.macBundleId === "string" && rRaw.macBundleId.trim()
        ? rRaw.macBundleId.trim()
        : typeof rRaw.mac_bundle_id === "string" && rRaw.mac_bundle_id.trim()
        ? rRaw.mac_bundle_id.trim()
        : undefined);
    if (
      rawMacBundleId !== undefined &&
      (refuseControlChars(rawMacBundleId) || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+){2,}$/.test(rawMacBundleId))
    ) {
      return yield* Effect.fail(
        new ConfigError({
          key: "releases.macBundleId",
          message: "releases.macBundleId must be a valid reverse-DNS bundle identifier",
        })
      );
    }
    const releases: ReleasesConfig = {
      macDir: path.resolve(expandedMacDir),
      ...(rawMacBundleId ? { macBundleId: rawMacBundleId } : {}),
    };
    const secPriv = resolveSecurityAndPrivacyConfig({
      rawJson,
      home,
      securityOverride: overrides.security,
      privacyOverride: overrides.privacy,
    });
    if (!secPriv.ok) {
      return yield* Effect.fail(new ConfigError({ key: secPriv.key, message: secPriv.message }));
    }
    const { security, privacy } = secPriv;

    const fRaw =
      rawJson.features && typeof rawJson.features === "object" && !Array.isArray(rawJson.features)
        ? (rawJson.features as Record<string, unknown>)
        : {};
    const envVaultBackup = (process.env.DESK_V2_ENABLE_VAULT_BACKUP ?? "").trim().toLowerCase();
    const envAthenaIdx = (process.env.DESK_V2_ENABLE_ATHENA_INDEX ?? "").trim().toLowerCase();
    const features: FeaturesConfig = overrides.features ?? {
      vaultBackup:
        process.env.DESK_V2_DISABLE_VAULT_BACKUP === "1"
          ? false
          : envVaultBackup === "1" ||
            envVaultBackup === "true" ||
            fRaw.vaultBackup === true ||
            fRaw.vault_backup === true,
      athenaIndexer:
        process.env.DESK_V2_DISABLE_ATHENA_INDEX === "1"
          ? false
          : envAthenaIdx === "1" ||
            envAthenaIdx === "true" ||
            fRaw.athenaIndexer === true ||
            fRaw.athena_indexer === true,
      autoScanScratchArtifacts: fRaw.autoScanScratchArtifacts === true,
    };

    const pathsRaw =
      rawJson.paths && typeof rawJson.paths === "object" && !Array.isArray(rawJson.paths)
        ? (rawJson.paths as Record<string, unknown>)
        : {};
    const rawSeatsDir =
      overrides.seatsDir ??
      (process.env.DESK_SEATS_DIR?.trim() || undefined) ??
      (typeof pathsRaw.seatsDir === "string" && pathsRaw.seatsDir.trim() ? pathsRaw.seatsDir.trim() : undefined) ??
      (typeof rawJson.seatsDir === "string" && rawJson.seatsDir.trim() ? rawJson.seatsDir.trim() : undefined) ??
      path.join(home, ".desk-server", "seats");
    const rawScratchDir =
      overrides.scratchDir ??
      (process.env.DESK_SCRATCH_DIR?.trim() || undefined) ??
      (typeof pathsRaw.scratchDir === "string" && pathsRaw.scratchDir.trim() ? pathsRaw.scratchDir.trim() : undefined) ??
      (typeof rawJson.scratchDir === "string" && rawJson.scratchDir.trim() ? rawJson.scratchDir.trim() : undefined) ??
      path.join(home, "scratch");
    const rawVaultDir =
      overrides.paths?.vaultDir ??
      (process.env.DESK_VAULT_DIR?.trim() || undefined) ??
      (typeof pathsRaw.vaultDir === "string" && pathsRaw.vaultDir.trim() ? pathsRaw.vaultDir.trim() : undefined) ??
      (typeof rawJson.vaultDir === "string" && rawJson.vaultDir.trim() ? rawJson.vaultDir.trim() : undefined) ??
      null;
    const rawHerdrBin =
      overrides.paths?.herdrBin ??
      (process.env.DESK_HERDR_BIN?.trim() || undefined) ??
      (typeof pathsRaw.herdrBin === "string" && pathsRaw.herdrBin.trim() ? pathsRaw.herdrBin.trim() : undefined) ??
      (typeof rawJson.herdrBin === "string" && rawJson.herdrBin.trim() ? rawJson.herdrBin.trim() : undefined) ??
      "herdr";
    const rawFfBinDir =
      overrides.paths?.ffBinDir ??
      (process.env.DESK_FF_BIN_DIR?.trim() || undefined) ??
      (typeof pathsRaw.ffBinDir === "string" && pathsRaw.ffBinDir.trim() ? pathsRaw.ffBinDir.trim() : undefined) ??
      (typeof rawJson.ffBinDir === "string" && rawJson.ffBinDir.trim() ? rawJson.ffBinDir.trim() : undefined) ??
      path.join(home, ".local", "bin");
    const pathsCfg: PathsConfig = {
      vaultDir: rawVaultDir ? path.resolve(expandHomePath(rawVaultDir, home)) : null,
      herdrBin: rawHerdrBin.includes("/") || rawHerdrBin.startsWith("~") ? expandHomePath(rawHerdrBin, home) : rawHerdrBin,
      ffBinDir: path.resolve(expandHomePath(rawFfBinDir, home)),
    };

    const linRaw =
      rawJson.linear && typeof rawJson.linear === "object" && !Array.isArray(rawJson.linear)
        ? (rawJson.linear as Record<string, unknown>)
        : {};
    const linear: LinearConfig = overrides.linear ?? {
      keychainAccount:
        (process.env.DESK_LINEAR_KEYCHAIN_ACCOUNT?.trim() || undefined) ??
        (typeof linRaw.keychainAccount === "string" && linRaw.keychainAccount.trim()
          ? linRaw.keychainAccount.trim()
          : undefined) ??
        defaultSystemUser().toLowerCase(),
      teamKey:
        (process.env.DESK_LINEAR_TEAM_KEY?.trim() || undefined) ??
        (typeof linRaw.teamKey === "string" && linRaw.teamKey.trim() ? linRaw.teamKey.trim() : undefined) ??
        DEFAULT_LINEAR_TEAM_KEY,
    };

    const deskWorkspaceLabel = (
      overrides.deskWorkspaceLabel ??
      (process.env.DESK_WORKSPACE_LABEL?.trim() || undefined) ??
      (typeof rawJson.deskWorkspaceLabel === "string" && rawJson.deskWorkspaceLabel.trim()
        ? rawJson.deskWorkspaceLabel.trim()
        : undefined) ??
      "DESK"
    ).trim();

    const userName =
      overrides.userName ??
      (process.env.DESK_V2_USER?.trim() || undefined) ??
      (typeof rawJson.userName === "string" && rawJson.userName.trim() ? rawJson.userName.trim() : undefined) ??
      defaultSystemUser();

    return {
      port,
      host,
      stateDir,
      deskV1StateDir,
      seatsDir: path.resolve(expandHomePath(rawSeatsDir, home)),
      scratchDir: path.resolve(expandHomePath(rawScratchDir, home)),
      userName,
      deskWorkspaceLabel,
      devOrigins: resolveDevOrigins(overrides.devOrigins, rawJson),
      tailnet,
      voice,
      releases,
      security,
      privacy,
      features,
      paths: pathsCfg,
      linear,
      fixturePath: overrides.fixturePath ?? process.env.DESK_V2_FIXTURE ?? null,
    };
  });
}
