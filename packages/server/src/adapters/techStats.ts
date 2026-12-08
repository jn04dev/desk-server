import { execFileSync } from "node:child_process";
import type {
  FleetTechStatsTelemetry,
  PanesByAgentCounts,
  PanesByStatusCounts,
  Space,
  VoiceEngineKind,
} from "@desk-v2/schema";
import { readProcessMemoryStats } from "../memoryGuard.js";

const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

export function resolveServerGitSha(cwd = process.cwd()): string | null {
  const fromEnv = process.env.DESK_V2_GIT_SHA?.trim();
  if (fromEnv && GIT_SHA_RE.test(fromEnv)) {
    return fromEnv.slice(0, 12);
  }
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd,
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString("utf8")
      .trim();
    return GIT_SHA_RE.test(out) ? out : null;
  } catch {
    return null;
  }
}

export function computeTechStats(input: {
  readonly startedAtMs: number;
  readonly nowMs?: number;
  readonly serverGitSha: string | null;
  readonly nodeVersion?: string;
  readonly rssBytes?: number;
  readonly heapUsedBytes?: number;
  readonly heapLimitBytes?: number;
  readonly localWsClients: number;
  readonly remoteWsClients: number;
  readonly pairedDeviceCount: number;
  readonly snapshotRefreshMs: number;
  readonly spaces: ReadonlyArray<Space>;
  readonly herdrOnline: boolean;
  readonly voiceEngine: VoiceEngineKind;
  readonly activeVoiceSessions: number;
}): FleetTechStatsTelemetry {
  const nowMs = input.nowMs ?? Date.now();
  const mem = readProcessMemoryStats();
  const rssMb =
    input.rssBytes !== undefined
      ? Math.max(0, Math.round((input.rssBytes / (1024 * 1024)) * 10) / 10)
      : mem.rssMb;
  const heapUsedMb =
    input.heapUsedBytes !== undefined
      ? Math.max(0, Math.round((input.heapUsedBytes / (1024 * 1024)) * 10) / 10)
      : mem.heapUsedMb;
  const heapLimitMb =
    input.heapLimitBytes !== undefined
      ? Math.max(0, Math.round((input.heapLimitBytes / (1024 * 1024)) * 10) / 10)
      : mem.heapLimitMb;

  const panesByAgent: { agy: number; claude: number; codex: number; shell: number; unknown: number } = {
    agy: 0,
    claude: 0,
    codex: 0,
    shell: 0,
    unknown: 0,
  };
  const panesByStatus: {
    working: number;
    blocked: number;
    waiting: number;
    idle: number;
    stopped: number;
    unknown: number;
  } = {
    working: 0,
    blocked: 0,
    waiting: 0,
    idle: 0,
    stopped: 0,
    unknown: 0,
  };

  for (const space of input.spaces) {
    for (const pane of space.panes) {
      if (pane.agent === "agy") panesByAgent.agy++;
      else if (pane.agent === "claude") panesByAgent.claude++;
      else if (pane.agent === "codex") panesByAgent.codex++;
      else if (pane.agent === "shell") panesByAgent.shell++;
      else panesByAgent.unknown++;

      if (pane.status === "working") panesByStatus.working++;
      else if (pane.status === "blocked") panesByStatus.blocked++;
      else if (pane.status === "waiting") panesByStatus.waiting++;
      else if (pane.status === "idle") panesByStatus.idle++;
      else if (pane.status === "stopped") panesByStatus.stopped++;
      else panesByStatus.unknown++;
    }
  }

  return {
    serverUptimeS: Math.max(0, Math.floor((nowMs - input.startedAtMs) / 1000)),
    serverGitSha: input.serverGitSha,
    nodeVersion: input.nodeVersion ?? process.version,
    serverRssMb: rssMb,
    serverHeapUsedMb: heapUsedMb,
    serverHeapLimitMb: heapLimitMb,
    localWsClients: Math.max(0, Math.trunc(input.localWsClients)),
    remoteWsClients: Math.max(0, Math.trunc(input.remoteWsClients)),
    pairedDeviceCount: Math.max(0, Math.trunc(input.pairedDeviceCount)),
    snapshotRefreshMs: Math.max(0, Math.round(input.snapshotRefreshMs)),
    spacesTotal: input.spaces.length,
    panesByAgent: panesByAgent as PanesByAgentCounts,
    panesByStatus: panesByStatus as PanesByStatusCounts,
    herdrOnline: input.herdrOnline,
    voiceEngine: input.voiceEngine,
    activeVoiceSessions: Math.max(0, Math.trunc(input.activeVoiceSessions)),
  };
}
