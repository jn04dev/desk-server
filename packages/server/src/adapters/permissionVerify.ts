import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentKind, PaneStatus } from "@desk-v2/schema";
import {
  detectPermissionPromptStyle,
  normalizePermissionPromptFingerprint,
  readVisiblePaneScreen,
} from "./permissionKeys.js";
import { parseAgentGetInfo } from "./herdrAgentInfo.js";

const execFileAsync = promisify(execFile);

const CONSUMED_PROMPT_TTL_MS = 60_000;
const MAX_CONSUMED_PROMPTS = 512;
const POST_SEND_POLL_MS = 40;

export interface PostSendPaneState {
  readonly status: PaneStatus | null;
  readonly stateSeq: string | null;
  readonly screenOk: boolean;
  readonly visibleText: string;
  readonly fingerprint: string;
}

/**
 * Per-pane async mutex serializing read -> verify -> send -> post-read -> blocked-set -> dedupe.
 */
export function createPaneMutex() {
  const paneLocks = new Map<string, Promise<void>>();
  return async <T>(paneId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = paneLocks.get(paneId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    paneLocks.set(paneId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (paneLocks.get(paneId) === tail) {
        paneLocks.delete(paneId);
      }
    }
  };
}

/**
 * Bounded consume-once prompt identity ledger preventing cross-device or queued double-taps
 * from firing confirming keystrokes twice against the same prompt instance.
 */
export function createConsumedPromptLedger() {
  const consumedPromptHashes = new Map<string, number>();

  const prune = (now: number) => {
    for (const [k, ts] of consumedPromptHashes) {
      if (now - ts >= CONSUMED_PROMPT_TTL_MS) {
        consumedPromptHashes.delete(k);
      }
    }
    while (consumedPromptHashes.size > MAX_CONSUMED_PROMPTS) {
      const oldest = consumedPromptHashes.keys().next().value;
      if (oldest !== undefined) consumedPromptHashes.delete(oldest);
      else break;
    }
  };

  return {
    isConsumed(paneId: string, promptHash: string): boolean {
      if (!promptHash) return false;
      const now = Date.now();
      prune(now);
      const ts = consumedPromptHashes.get(`${paneId}:${promptHash}`);
      return ts !== undefined && now - ts < CONSUMED_PROMPT_TTL_MS;
    },
    markConsumed(paneId: string, promptHash: string): void {
      if (!promptHash) return;
      const now = Date.now();
      prune(now);
      consumedPromptHashes.set(`${paneId}:${promptHash}`, now);
    },
  };
}

function readAgentInfo(
  herdrBin: string,
  paneId: string,
  timeout = 3000
): Promise<Pick<PostSendPaneState, "status" | "stateSeq">> {
  return execFileAsync(herdrBin, ["agent", "get", paneId], { timeout })
    .then((r) => parseAgentGetInfo(r.stdout))
    .catch(() => ({ status: null, stateSeq: null }));
}

async function readPostSendPaneState(
  herdrBin: string,
  paneId: string
): Promise<PostSendPaneState> {
  const [agentInfo, screen] = await Promise.all([
    readAgentInfo(herdrBin, paneId),
    readVisiblePaneScreen(herdrBin, paneId, 3000),
  ]);
  return {
    status: agentInfo.status,
    stateSeq: agentInfo.stateSeq,
    screenOk: screen.ok,
    visibleText: screen.ok ? screen.text : "",
    fingerprint: screen.ok ? normalizePermissionPromptFingerprint(screen.text) : "",
  };
}

/**
 * Waits for the answered prompt to go away, for at most `waitMs`. Only a clear success ends the wait
 * early: Herdr reports a new state that is not a prompt, and the screen confirms none is showing. Anything
 * else (still blocked, unreadable, a next dialog) is judged on a read made after the full wait, because
 * the caller may press Enter or report failure on it.
 */
export async function awaitPostSendPaneState(
  herdrBin: string,
  paneId: string,
  answeredStateSeq: string,
  waitMs: number,
  agent?: AgentKind
): Promise<PostSendPaneState> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return readPostSendPaneState(herdrBin, paneId);
    // Without a sequence number a new state cannot be told from the old one, so wait the full time.
    await new Promise((r) => setTimeout(r, answeredStateSeq ? Math.min(POST_SEND_POLL_MS, remaining) : remaining));
    const timeLeft = Math.ceil(deadline - performance.now());
    if (!answeredStateSeq || timeLeft <= 0) continue;
    const info = await readAgentInfo(herdrBin, paneId, timeLeft);
    if (!hasLeftPrompt(info, answeredStateSeq)) continue;
    const post = await readPostSendPaneState(herdrBin, paneId);
    if (hasLeftPrompt(post, answeredStateSeq) && post.fingerprint && !postHasVisiblePrompt(post, agent)) {
      return post;
    }
  }
}

function hasLeftPrompt(info: Pick<PostSendPaneState, "status" | "stateSeq">, answeredStateSeq: string): boolean {
  return (
    (info.status === "working" || info.status === "idle") &&
    info.stateSeq !== null &&
    info.stateSeq !== answeredStateSeq
  );
}

export function postHasVisiblePrompt(
  post: Pick<PostSendPaneState, "screenOk" | "visibleText">,
  agent?: AgentKind
): boolean {
  return post.screenOk && detectPermissionPromptStyle(post.visibleText, agent).hasVisiblePrompt;
}

export function isSameFingerprintStillBlocked(
  post: PostSendPaneState,
  beforeFingerprint: string,
  agent?: AgentKind
): boolean {
  return (
    (post.status === "blocked" || post.status === "waiting" || postHasVisiblePrompt(post, agent)) &&
    post.screenOk &&
    beforeFingerprint.length > 0 &&
    post.fingerprint === beforeFingerprint
  );
}

export function isSamePromptInstanceUnverifiable(
  post: PostSendPaneState,
  beforeFingerprint: string,
  effectiveStateSeq: string,
  agent?: AgentKind
): boolean {
  return (
    isSameFingerprintStillBlocked(post, beforeFingerprint, agent) &&
    (effectiveStateSeq.length === 0 || post.stateSeq === null)
  );
}

export function isStillSameBlockedPrompt(
  post: PostSendPaneState,
  beforeFingerprint: string,
  effectiveStateSeq: string,
  agent?: AgentKind
): boolean {
  return (
    isSameFingerprintStillBlocked(post, beforeFingerprint, agent) &&
    effectiveStateSeq.length > 0 &&
    post.stateSeq !== null &&
    post.stateSeq === effectiveStateSeq
  );
}

export function isPostSendStateUnreadable(post: PostSendPaneState): boolean {
  return (
    post.status === null ||
    !post.screenOk ||
    ((post.status === "blocked" || post.status === "waiting") && post.fingerprint.length === 0)
  );
}
