import type { PaneStatus } from "@desk-v2/schema";

// Parsers for `herdr agent list` / `herdr agent get` JSON (split out of permissionKeys.ts).

/**
 * Parses `herdr agent list` JSON output across current (`{ result: { agents: [...] } }`)
 * and fallback array shapes.
 */
export function parseAgentListEntries(stdout: string): ReadonlyArray<Record<string, unknown>> {
  const raw = JSON.parse(stdout) as {
    result?: { agents?: unknown } | unknown[];
    agents?: unknown;
  } | unknown[];
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.result)
    ? raw.result
    : Array.isArray((raw?.result as { agents?: unknown } | undefined)?.agents)
    ? ((raw.result as { agents: unknown[] }).agents)
    : Array.isArray(raw?.agents)
    ? raw.agents
    : [];
  return list.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
}

function normalizeAgentStatusString(raw: unknown): PaneStatus | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const v = raw.trim().toLowerCase();
  if (v === "working" || v === "running" || v === "busy" || v === "thinking") return "working";
  if (v === "waiting" || v === "needs_input" || v === "approval" || v === "permission") return "waiting";
  if (v === "blocked" || v === "error" || v === "failed") return "blocked";
  if (v === "idle" || v === "ready" || v === "done") return "idle";
  if (v === "stopped" || v === "exited") return "stopped";
  return "unknown";
}

/**
 * Parses `herdr agent get <paneId>` JSON output across `{ result: { agent: {...} } }`
 * and fallback shapes, returning both the normalized `PaneStatus` and live `state_change_seq`.
 */
export function parseAgentGetInfo(stdout: string): {
  readonly status: PaneStatus | null;
  readonly stateSeq: string | null;
} {
  try {
    const raw = JSON.parse(stdout) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") return { status: null, stateSeq: null };
    const result = raw.result && typeof raw.result === "object" ? (raw.result as Record<string, unknown>) : null;
    const agentObj =
      result?.agent && typeof result.agent === "object"
        ? (result.agent as Record<string, unknown>)
        : raw.agent && typeof raw.agent === "object"
        ? (raw.agent as Record<string, unknown>)
        : result ?? raw;
    const status = normalizeAgentStatusString(agentObj.agent_status ?? agentObj.status ?? agentObj.state);
    const rawSeq = agentObj.state_change_seq ?? agentObj.stateChangeSeq;
    const stateSeq =
      rawSeq !== undefined && rawSeq !== null && String(rawSeq).trim() !== ""
        ? String(rawSeq).trim()
        : null;
    return { status, stateSeq };
  } catch {
    return { status: null, stateSeq: null };
  }
}

export function parseAgentGetStatus(stdout: string): PaneStatus | null {
  return parseAgentGetInfo(stdout).status;
}
