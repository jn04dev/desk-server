import crypto from "node:crypto";
import type { ChecklistItem, ChecklistStatus, DecisionCard, Space } from "@desk-v2/schema";
import { sanitizeForDisplay, summarizePlainEnglish } from "../privacy.js";

function cleanChecklistText(raw: string, maxLen = 88): string {
  const noEmDash = raw.replace(/\u2014/g, " - ").replace(/\u2013/g, "-");
  const stripped = sanitizeForDisplay(noEmDash)
    .replace(/^[-*•\d.)\s\[\]xX✓✔]+/, "")
    .replace(/\*\*/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/\s+([:,.;!?])/g, "$1")
    .trim();
  if (stripped.length <= maxLen) return stripped;
  return `${stripped.slice(0, maxLen - 3).trimEnd()}...`;
}

function humanizeActivity(text: string): string {
  const clean = sanitizeForDisplay(text).trim();
  const m = /^([a-z_]+)\((.+)\)$/i.exec(clean);
  if (!m) return cleanChecklistText(clean, 84);
  const fn = m[1]!.toLowerCase();
  const arg = cleanChecklistText(m[2]!, 64);
  if (fn.includes("command") || fn.includes("shell")) return cleanChecklistText(`Running ${arg}`, 84);
  if (fn.includes("edit") || fn.includes("write")) return cleanChecklistText(`Updating ${arg}`, 84);
  if (fn.includes("read")) return cleanChecklistText(`Inspecting ${arg}`, 84);
  return cleanChecklistText(`${fn.replace(/_/g, " ")}: ${arg}`, 84);
}

/**
 * Instant deterministic running checklist extractor.
 * Safe for all Spaces including local=true private Spaces (zero cloud calls).
 */
export function extractDeterministicChecklist(
  space: Pick<Space, "spaceKey" | "label" | "status" | "summary" | "panes" | "feed" | "blockedCount" | "openDecisionCount">,
  openDecisions: ReadonlyArray<DecisionCard> = []
): ReadonlyArray<ChecklistItem> {
  const items: ChecklistItem[] = [];
  const seen = new Set<string>();

  const push = (status: ChecklistStatus, rawText: string) => {
    const text = cleanChecklistText(rawText, 88);
    if (text.length < 4) return;
    const norm = text.toLowerCase().slice(0, 42);
    if (seen.has(norm) || items.length >= 4) return;
    seen.add(norm);
    const id = crypto
      .createHash("sha1")
      .update(`${space.spaceKey}:${status}:${text}`)
      .digest("hex")
      .slice(0, 10);
    items.push({ id, text, status, source: "live" });
  };

  // 1) Open decisions waiting for owner -> blocked
  for (const d of openDecisions) {
    if (d.spaceKey === space.spaceKey && d.status === "open") {
      push("blocked", `Decision ${d.id}: ${d.question}`);
    }
  }

  // 2) Waiting/blocked panes -> blocked
  if (items.length < 4) {
    for (const p of space.panes) {
      if (p.status === "blocked" || p.status === "waiting") {
        const desc = p.title && p.title.length > 4 ? p.title : `Pane ${p.paneId} waiting for input`;
        push("blocked", desc);
      }
    }
  }

  // 3) Current live activity when working -> in_progress
  const reversed = [...space.feed].reverse();
  if (space.status === "working") {
    const latestAct = reversed.find((f) => f.role === "activity");
    if (latestAct) {
      push("in_progress", humanizeActivity(latestAct.text));
    }
  }

  // 4) Explicit markdown checkboxes or bullet progress in latest assistant replies
  const recentAssistant = reversed.filter((f) => f.role === "assistant").slice(0, 4);
  for (const msg of recentAssistant) {
    for (const line of msg.text.split("\n")) {
      const trimmed = line.trim();
      const checked = /^[-*]\s*\[[xX]\]\s+(.+)$/.exec(trimmed);
      if (checked) {
        push("done", checked[1]!);
        continue;
      }
      const unchecked = /^[-*]\s*\[\s\]\s+(.+)$/.exec(trimmed);
      if (unchecked) {
        push("pending", unchecked[1]!);
        continue;
      }
      if (items.length >= 4) break;
    }
  }

  // 5) Concise milestone from latest assistant message(s)
  for (const msg of recentAssistant) {
    if (items.length >= 4) break;
    const firstSentence = summarizePlainEnglish(msg.text, 88);
    const isCompleted = /\b(passed|green|verified|fixed|built|completed|merged|shipped|live|ready|saved|upgraded|created|done)\b/i.test(
      firstSentence
    );
    const isNext = /\b(next|pending|waiting|queued|blocked|needs)\b/i.test(firstSentence);
    push(
      isNext ? "pending" : isCompleted || space.status === "idle" ? "done" : "in_progress",
      firstSentence
    );
  }

  // 6) Recent user goal if we still have room
  if (items.length < 3) {
    const latestUser = reversed.find((f) => f.role === "user");
    if (latestUser) {
      push(
        space.status === "working" ? "in_progress" : "done",
        summarizePlainEnglish(latestUser.text, 88)
      );
    }
  }

  // 7) Fallback from summary / pane title if feed is empty
  if (items.length === 0) {
    const fallbackText = space.summary || space.panes[0]?.title || "Idle and ready";
    push(
      space.status === "working"
        ? "in_progress"
        : space.status === "blocked" || space.status === "waiting"
        ? "blocked"
        : "done",
      fallbackText
    );
  }

  return items;
}

export interface ChecklistServiceApi {
  readonly enrichSpaces: (
    spaces: ReadonlyArray<Space>,
    decisions: ReadonlyArray<DecisionCard>
  ) => ReadonlyArray<Space>;
}

/** Live checklists for every Space. `enabled: false` keeps checklists a fixture already carries. */
export function makeChecklistService(opts: { readonly enabled?: boolean } = {}): ChecklistServiceApi {
  const enabled = opts.enabled !== false;
  return {
    enrichSpaces(spaces, decisions) {
      return spaces.map((space) => {
        if (!enabled && (space.checklist?.length ?? 0) > 0) {
          return space;
        }
        const spaceDecisions = decisions.filter((d) => d.spaceKey === space.spaceKey && d.status === "open");
        return {
          ...space,
          checklist: extractDeterministicChecklist(space, spaceDecisions),
          checklistSource: "live",
        };
      });
    },
  };
}
