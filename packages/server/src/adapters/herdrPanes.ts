import type { AgentKind, FeedItem, Pane, PaneStatus } from "@desk-v2/schema";
import { summarizePlainEnglish } from "../privacy.js";

const RETIRED_TITLE_RE = /^RETIRED(?:\s*·|\s*$)/;
const COORDINATOR_TITLE_RE = /^COORDINATOR(?:\s*·|\s*$)/;

export function normalizeAgent(raw: unknown): AgentKind {
  const v = String(raw ?? "").toLowerCase();
  if (v === "agy" || v === "antigravity" || v === "gemini") return "agy";
  if (v === "claude" || v === "claude-code") return "claude";
  if (v === "codex") return "codex";
  if (v === "shell" || v === "zsh" || v === "bash") return "shell";
  return "unknown";
}

export function normalizeStatus(raw: unknown): PaneStatus {
  const v = String(raw ?? "").toLowerCase();
  if (v === "working" || v === "running" || v === "busy" || v === "thinking") return "working";
  if (v === "waiting" || v === "needs_input" || v === "approval" || v === "permission") return "waiting";
  if (v === "blocked" || v === "error" || v === "failed") return "blocked";
  if (v === "idle" || v === "ready" || v === "done") return "idle";
  if (v === "stopped" || v === "exited") return "stopped";
  return "unknown";
}

export function extractPaneRole(
  rawPane: Record<string, unknown>,
  rawAgent?: Record<string, unknown>
): "retired" | "coordinator" | null {
  const paneTokens =
    rawPane.tokens && typeof rawPane.tokens === "object"
      ? (rawPane.tokens as Record<string, unknown>)
      : null;
  const agentTokens =
    rawAgent?.tokens && typeof rawAgent.tokens === "object"
      ? (rawAgent.tokens as Record<string, unknown>)
      : null;
  const rawRole = paneTokens?.role ?? agentTokens?.role;
  if (typeof rawRole === "string" && rawRole.trim()) {
    const norm = rawRole.trim().toLowerCase();
    if (norm === "retired" || norm === "coordinator") return norm;
    return null;
  }
  const title = String(rawPane.title ?? rawAgent?.title ?? "").trim();
  if (RETIRED_TITLE_RE.test(title)) return "retired";
  if (COORDINATOR_TITLE_RE.test(title)) return "coordinator";
  return null;
}

export function isRetiredPane(pane: Pick<Pane, "role" | "title">): boolean {
  if (pane.role !== undefined) {
    return pane.role === "retired";
  }
  return RETIRED_TITLE_RE.test(pane.title.trim());
}

/** No agent that Desk knows runs in it. Herdr names none at all for a bare shell, which reads as "unknown". */
export function isPlainShellPane(pane: Pick<Pane, "agent">): boolean {
  return pane.agent === "shell" || pane.agent === "unknown";
}

/** Whether the agents Herdr lists now leave this pane a plain shell. A shell pane is not in that list at all. */
export function isStillPlainShell(agents: ReadonlyArray<Record<string, unknown>>, paneId: string): boolean {
  return agents
    .filter((rec) => String(rec.pane_id ?? rec.paneId ?? "") === paneId)
    .every((rec) => {
      const name = rec.agent ?? rec.kind ?? rec.program;
      return (!name || normalizeAgent(name) === "shell") && extractPaneRole({}, rec) !== "retired";
    });
}

export function isCoordinatorPane(pane: Pick<Pane, "role" | "title">): boolean {
  if (pane.role !== undefined) {
    return pane.role === "coordinator";
  }
  return COORDINATOR_TITLE_RE.test(pane.title.trim());
}

export function computeAggregateStatus(
  activePanes: ReadonlyArray<Pane>,
  rawPaneCount: number,
  fallbackWsStatus: PaneStatus
): PaneStatus {
  if (activePanes.length === 0) {
    return rawPaneCount > 0 ? "stopped" : fallbackWsStatus;
  }
  const statuses = activePanes.map((p) => p.status);
  if (statuses.includes("blocked")) return "blocked";
  if (statuses.includes("waiting")) return "waiting";
  if (statuses.includes("working")) return "working";
  if (statuses.includes("idle")) return "idle";
  if (statuses.includes("stopped")) return "stopped";
  if (rawPaneCount > activePanes.length) return "unknown";
  return fallbackWsStatus;
}

export function selectWorkspacePanes(
  panes: ReadonlyArray<Pane>,
  tabOrderById: ReadonlyMap<string, number> = new Map()
): {
  readonly activePanes: ReadonlyArray<Pane>;
  readonly primaryPane: Pane | null;
  readonly ctxPct: number | null;
} {
  const active = panes.filter((p) => !isRetiredPane(p));
  if (active.length === 0) {
    return { activePanes: [], primaryPane: null, ctxPct: null };
  }

  const tabRank = (p: Pane): number => tabOrderById.get(p.tabId) ?? Number.MAX_SAFE_INTEGER;
  const isAgentPane = (p: Pane): boolean => p.agent !== "shell" && p.agent !== "unknown";

  const agentPanes = active.filter(isAgentPane);
  const pool = agentPanes.length > 0 ? agentPanes : active;
  const ranked = [...pool].sort((a, b) => {
    const coordDiff = Number(isCoordinatorPane(b)) - Number(isCoordinatorPane(a));
    if (coordDiff !== 0) return coordDiff;
    const tabDiff = tabRank(a) - tabRank(b);
    if (isCoordinatorPane(a) && isCoordinatorPane(b)) {
      if (tabDiff !== 0) return tabDiff;
      return Number(b.focused) - Number(a.focused);
    }
    const focusDiff = Number(b.focused) - Number(a.focused);
    if (focusDiff !== 0) return focusDiff;
    return tabDiff;
  });

  const primaryPane = ranked[0] ?? null;
  const orderedActive: Pane[] = primaryPane
    ? [
        primaryPane,
        ...active
          .filter((p) => p.paneId !== primaryPane.paneId)
          .sort((a, b) => tabRank(a) - tabRank(b)),
      ]
    : [...active];

  let ctxPct: number | null =
    primaryPane && typeof primaryPane.ctxPct === "number" ? primaryPane.ctxPct : null;
  if (ctxPct === null) {
    const ctxSource = agentPanes.length > 0 ? agentPanes : active;
    const ctxValues = ctxSource
      .map((p) => p.ctxPct)
      .filter((n): n is number => typeof n === "number");
    ctxPct = ctxValues.length > 0 ? Math.max(...ctxValues) : null;
  }

  return {
    activePanes: orderedActive,
    primaryPane,
    ctxPct,
  };
}

export function spaceSlug(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function buildSpaceSummary(
  status: PaneStatus,
  panes: ReadonlyArray<Pane>,
  feed: ReadonlyArray<FeedItem>,
  openDecisions: number
): string {
  if (openDecisions > 0) {
    return `${openDecisions} decision${openDecisions === 1 ? "" : "s"} waiting for review`;
  }
  const latestMsg = [...feed].reverse().find((f) => f.role === "assistant" && f.text.trim().length > 8);
  if (latestMsg) {
    return summarizePlainEnglish(latestMsg.text, 130);
  }
  const firstTitle = panes[0]?.title?.trim();
  if (firstTitle) {
    return summarizePlainEnglish(firstTitle, 110);
  }
  if (status === "working") return "Working on active tasks";
  if (status === "waiting" || status === "blocked") return "Waiting for input";
  return "Idle and ready";
}
