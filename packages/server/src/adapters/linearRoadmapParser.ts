import {
  DEFAULT_LINEAR_TEAM_KEY,
  type LinearDateResolution,
  type LinearIssue,
  type LinearMilestone,
  type LinearMilestoneStatus,
  type LinearProject,
  type LinearProjectHealth,
  type LinearRoadmapSnapshot,
  type LinearTeam,
  type LinearViewer,
} from "@desk-v2/schema";

const LINEAR_API_KEY_RE = /\blin_api_[A-Za-z0-9._~+/-]{6,}/gi;
const LINEAR_OAUTH_RE = /\blin_oauth_[A-Za-z0-9._~+/-]{6,}/gi;
const BEARER_SECRET_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const AUTH_HEADER_RE = /\bAuthorization\s*:\s*\S+(?:\s+\S+)?/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function scrubLinearError(raw: string): string {
  const cleaned = raw
    .replace(LINEAR_API_KEY_RE, "[redacted]")
    .replace(LINEAR_OAUTH_RE, "[redacted]")
    .replace(BEARER_SECRET_RE, "Bearer [redacted]")
    .replace(AUTH_HEADER_RE, "Authorization: [redacted]")
    .replace(EMAIL_RE, "[redacted-email]")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Linear request failed.";
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

export function scrubLinearName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(LINEAR_API_KEY_RE, "")
    .replace(LINEAR_OAUTH_RE, "")
    .replace(BEARER_SECRET_RE, "")
    .replace(AUTH_HEADER_RE, "")
    .replace(EMAIL_RE, "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
}

export function sanitizeExternalUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return "";
  } catch {
    return "";
  }
}

function asNonEmptyString(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  return t.length > 0 ? t : null;
}

function asNullableString(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  return t.length > 0 ? t : null;
}

function asFiniteNumber(raw: unknown, fallback = 0): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

function normalizeDateOnly(raw: unknown): string | null {
  const s = asNullableString(raw);
  if (!s) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1]! : null;
}

function normalizeDateResolution(raw: unknown): LinearDateResolution | null {
  const s = asNullableString(raw);
  if (s === "month" || s === "quarter" || s === "halfYear" || s === "year") {
    return s;
  }
  return null;
}

function normalizeProjectHealth(raw: unknown): LinearProjectHealth | null {
  const s = asNullableString(raw);
  if (s === "onTrack" || s === "atRisk" || s === "offTrack") {
    return s;
  }
  return null;
}

function normalizeMilestoneStatus(raw: unknown): LinearMilestoneStatus | null {
  const s = asNullableString(raw);
  if (s === "done" || s === "next" || s === "overdue" || s === "unstarted") {
    return s;
  }
  return null;
}

function normalizeMilestoneProgress(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  if (raw <= 0) return 0;
  // Linear GraphQL ProjectMilestone.progress is 0..100 (whereas Project.progress is 0..1).
  if (raw > 1) return Math.min(1, raw / 100);
  return raw;
}

export function parseBaselineAndSlips(description: string | null | undefined): {
  readonly baselineDate: string | null;
  readonly slipCount: number | null;
} {
  if (!description) return { baselineDate: null, slipCount: null };
  const baseMatch = /^\s*Baseline:\s*(\d{4}-\d{2}-\d{2})\b/im.exec(description);
  const slipMatch = /^\s*Slips:\s*(\d+)\b/im.exec(description);
  const baselineDate = baseMatch ? baseMatch[1]! : null;
  const parsedSlips = slipMatch ? Number(slipMatch[1]) : NaN;
  const slipCount = Number.isInteger(parsedSlips) && parsedSlips >= 0 ? parsedSlips : null;
  return { baselineDate, slipCount };
}

function normalizeProjectState(raw: unknown): string {
  const s = asNullableString(raw)?.toLowerCase() ?? "planned";
  switch (s) {
    case "backlog":
    case "planned":
    case "started":
    case "paused":
    case "completed":
    case "canceled":
      return s;
    case "cancelled":
      return "canceled";
    case "in_progress":
    case "in progress":
      return "started";
    default:
      return s;
  }
}

function normalizeIssueStateType(raw: unknown): string {
  const s = asNullableString(raw)?.toLowerCase() ?? "unstarted";
  switch (s) {
    case "triage":
    case "backlog":
    case "unstarted":
    case "started":
    case "completed":
    case "canceled":
      return s;
    case "cancelled":
      return "canceled";
    default:
      return s;
  }
}

function defaultPriorityLabel(priority: number): string {
  switch (priority) {
    case 1:
      return "Urgent";
    case 2:
      return "High";
    case 3:
      return "Medium";
    case 4:
      return "Low";
    default:
      return "No priority";
  }
}

export function parseLinearViewer(raw: unknown): LinearViewer | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = asNonEmptyString(obj.id);
  const name = asNonEmptyString(obj.name);
  if (!id || !name) return null;
  return { id, name };
}

export function parseLinearTeams(
  nodes: unknown,
  defaultTeamKey = DEFAULT_LINEAR_TEAM_KEY
): ReadonlyArray<LinearTeam> {
  if (!Array.isArray(nodes)) return [];
  const seen = new Set<string>();
  const out: LinearTeam[] = [];
  for (const raw of nodes) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const id = asNonEmptyString(obj.id);
    const key = asNonEmptyString(obj.key);
    const name = asNonEmptyString(obj.name);
    if (!id || !key || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      key,
      name,
      isPersonal: key === defaultTeamKey,
    });
  }
  out.sort((a, b) => {
    if (a.isPersonal !== b.isPersonal) return a.isPersonal ? -1 : 1;
    return a.key.localeCompare(b.key);
  });
  return out;
}

export function parseLinearMilestone(raw: unknown): LinearMilestone | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = asNonEmptyString(obj.id);
  const name = asNonEmptyString(obj.name);
  if (!id || !name) return null;
  const description = asNullableString(obj.description);
  const status = normalizeMilestoneStatus(obj.status);
  const progress = normalizeMilestoneProgress(obj.progress);
  const { baselineDate, slipCount } = parseBaselineAndSlips(description);
  return {
    id,
    name,
    description,
    targetDate: normalizeDateOnly(obj.targetDate),
    sortOrder: asFiniteNumber(obj.sortOrder, 0),
    ...(status !== null ? { status } : {}),
    ...(progress !== null ? { progress } : {}),
    ...(baselineDate !== null ? { baselineDate } : {}),
    ...(slipCount !== null ? { slipCount } : {}),
  };
}

export function parseLinearIssue(
  raw: unknown,
  viewerId: string | null,
  defaultTeamKey = DEFAULT_LINEAR_TEAM_KEY
): LinearIssue | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = asNonEmptyString(obj.id);
  const identifier = asNonEmptyString(obj.identifier);
  const title = asNonEmptyString(obj.title);
  if (!id || !identifier || !title) return null;

  const teamObj = obj.team && typeof obj.team === "object" ? (obj.team as Record<string, unknown>) : null;
  const teamKey = asNonEmptyString(teamObj?.key) ?? identifier.split("-")[0] ?? "";

  const stateObj = obj.state && typeof obj.state === "object" ? (obj.state as Record<string, unknown>) : null;
  const stateName = asNonEmptyString(stateObj?.name) ?? "Todo";
  const stateType = normalizeIssueStateType(stateObj?.type);

  const rawPriority = Math.round(asFiniteNumber(obj.priority, 0));
  const priority = rawPriority >= 0 && rawPriority <= 4 ? rawPriority : 0;
  const priorityLabel = asNonEmptyString(obj.priorityLabel) ?? defaultPriorityLabel(priority);

  const assigneeObj =
    obj.assignee && typeof obj.assignee === "object" ? (obj.assignee as Record<string, unknown>) : null;
  const assigneeId = asNonEmptyString(assigneeObj?.id);
  const assigneeName = asNonEmptyString(assigneeObj?.name);

  const milestoneObj =
    obj.projectMilestone && typeof obj.projectMilestone === "object"
      ? (obj.projectMilestone as Record<string, unknown>)
      : null;
  const milestoneId = asNonEmptyString(milestoneObj?.id);

  const parentObj =
    obj.parent && typeof obj.parent === "object" ? (obj.parent as Record<string, unknown>) : null;
  const parentId = asNonEmptyString(parentObj?.id);

  const cycleObj =
    obj.cycle && typeof obj.cycle === "object" ? (obj.cycle as Record<string, unknown>) : null;
  const cycleStartsAt = asNullableString(cycleObj?.startsAt);
  const cycleEndsAt = asNullableString(cycleObj?.endsAt);

  const blockedSet = new Set<string>();
  const blocksSet = new Set<string>();
  const invNodes = (obj.inverseRelations as { nodes?: unknown } | null | undefined)?.nodes;
  if (Array.isArray(invNodes)) {
    for (const rel of invNodes) {
      if (!rel || typeof rel !== "object") continue;
      const r = rel as Record<string, unknown>;
      const relType = asNullableString(r.type)?.toLowerCase();
      if (relType === "blocks") {
        const blockerObj = r.issue && typeof r.issue === "object" ? (r.issue as Record<string, unknown>) : null;
        const blockerId = asNonEmptyString(blockerObj?.id);
        if (blockerId && blockerId !== id) blockedSet.add(blockerId);
      } else if (relType === "blocked" || relType === "blocked_by") {
        const downstreamObj = r.issue && typeof r.issue === "object" ? (r.issue as Record<string, unknown>) : null;
        const downstreamId = asNonEmptyString(downstreamObj?.id);
        if (downstreamId && downstreamId !== id) blocksSet.add(downstreamId);
      }
    }
  }
  const relNodes = (obj.relations as { nodes?: unknown } | null | undefined)?.nodes;
  if (Array.isArray(relNodes)) {
    for (const rel of relNodes) {
      if (!rel || typeof rel !== "object") continue;
      const r = rel as Record<string, unknown>;
      const relType = asNullableString(r.type)?.toLowerCase();
      const relatedObj =
        r.relatedIssue && typeof r.relatedIssue === "object"
          ? (r.relatedIssue as Record<string, unknown>)
          : null;
      const relatedId = asNonEmptyString(relatedObj?.id);
      if (!relatedId || relatedId === id) continue;
      if (relType === "blocked" || relType === "blocked_by") {
        blockedSet.add(relatedId);
      } else if (relType === "blocks") {
        blocksSet.add(relatedId);
      }
    }
  }

  const labels: string[] = [];
  const labelSeen = new Set<string>();
  const labelNodes = (obj.labels as { nodes?: unknown } | null | undefined)?.nodes;
  if (Array.isArray(labelNodes)) {
    for (const rawLabel of labelNodes) {
      if (!rawLabel || typeof rawLabel !== "object") continue;
      const labelName = asNonEmptyString((rawLabel as Record<string, unknown>).name);
      if (!labelName) continue;
      const clean = scrubLinearName(labelName);
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (labelSeen.has(key)) continue;
      labelSeen.add(key);
      labels.push(clean.slice(0, 64));
      if (labels.length >= 10) break;
    }
  }

  const rawDesc = asNullableString(obj.description);
  const description = rawDesc
    ? scrubLinearError(rawDesc.slice(0, 320))
    : null;

  const isMine = teamKey === defaultTeamKey || (viewerId !== null && assigneeId === viewerId);

  return {
    id,
    identifier,
    title,
    url: sanitizeExternalUrl(obj.url),
    teamKey,
    stateName,
    stateType,
    priority,
    priorityLabel,
    assigneeId,
    assigneeName,
    isMine,
    milestoneId,
    parentId,
    createdAt: asNonEmptyString(obj.createdAt) ?? new Date(0).toISOString(),
    startedAt: asNullableString(obj.startedAt),
    completedAt: asNullableString(obj.completedAt),
    dueDate: normalizeDateOnly(obj.dueDate),
    cycleStartsAt,
    cycleEndsAt,
    blockedByIds: [...blockedSet].sort(),
    ...(blocksSet.size > 0 ? { blocksIds: [...blocksSet].sort() } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(description !== null ? { description } : {}),
  };
}

export function parseLinearProject(
  raw: unknown,
  issues: ReadonlyArray<LinearIssue>,
  viewerId: string | null,
  defaultTeamKey = DEFAULT_LINEAR_TEAM_KEY,
  opts: { readonly issuesTruncated?: boolean } = {}
): LinearProject | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = asNonEmptyString(obj.id);
  const name = asNonEmptyString(obj.name);
  if (!id || !name) return null;

  const statusObj =
    obj.status && typeof obj.status === "object" ? (obj.status as Record<string, unknown>) : null;
  const state = normalizeProjectState(statusObj?.type ?? obj.state);

  const rawProgress = asFiniteNumber(obj.progress, 0);
  const progress = Math.max(0, Math.min(1, rawProgress));
  const description = asNullableString(obj.description);
  const health = normalizeProjectHealth(obj.health);
  const healthUpdatedAt = asNullableString(obj.healthUpdatedAt);
  const startDateResolution = normalizeDateResolution(obj.startDateResolution);
  const targetDateResolution = normalizeDateResolution(obj.targetDateResolution);
  const { baselineDate, slipCount } = parseBaselineAndSlips(description);

  const teamNodes = (obj.teams as { nodes?: unknown } | null | undefined)?.nodes;
  const teamIds: string[] = [];
  const teamKeys: string[] = [];
  if (Array.isArray(teamNodes)) {
    for (const t of teamNodes) {
      if (!t || typeof t !== "object") continue;
      const to = t as Record<string, unknown>;
      const tid = asNonEmptyString(to.id);
      const tkey = asNonEmptyString(to.key);
      if (tid && !teamIds.includes(tid)) teamIds.push(tid);
      if (tkey && !teamKeys.includes(tkey)) teamKeys.push(tkey);
    }
  }

  const leadObj =
    obj.lead && typeof obj.lead === "object" ? (obj.lead as Record<string, unknown>) : null;
  const leadId = asNonEmptyString(leadObj?.id);
  const leadName = asNonEmptyString(leadObj?.name);

  const msNodes = (obj.projectMilestones as { nodes?: unknown } | null | undefined)?.nodes;
  const milestones: LinearMilestone[] = [];
  if (Array.isArray(msNodes)) {
    for (const m of msNodes) {
      const parsed = parseLinearMilestone(m);
      if (parsed) milestones.push(parsed);
    }
  }
  milestones.sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    const da = a.targetDate ?? "9999-99-99";
    const db = b.targetDate ?? "9999-99-99";
    if (da !== db) return da.localeCompare(db);
    return a.name.localeCompare(b.name);
  });

  const isMine =
    teamKeys.includes(defaultTeamKey) ||
    (viewerId !== null && leadId === viewerId) ||
    issues.some((i) => i.isMine);

  return {
    id,
    name,
    description,
    url: sanitizeExternalUrl(obj.url),
    state,
    progress,
    color: asNullableString(obj.color),
    startDate: normalizeDateOnly(obj.startDate),
    targetDate: normalizeDateOnly(obj.targetDate),
    ...(startDateResolution !== null ? { startDateResolution } : {}),
    ...(targetDateResolution !== null ? { targetDateResolution } : {}),
    ...(health !== null ? { health } : {}),
    ...(healthUpdatedAt !== null ? { healthUpdatedAt } : {}),
    ...(baselineDate !== null ? { baselineDate } : {}),
    ...(slipCount !== null ? { slipCount } : {}),
    ...(opts.issuesTruncated ? { issuesTruncated: true } : {}),
    teamIds,
    teamKeys,
    leadId,
    leadName,
    isMine,
    milestones,
    issues: [...issues],
  };
}

function isoDayOffset(baseDateMs: number, dayOffset: number): string {
  const d = new Date(baseDateMs + dayOffset * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function isoTimeOffset(baseDateMs: number, dayOffset: number): string {
  return new Date(baseDateMs + dayOffset * 86_400_000).toISOString();
}

export function buildDemoLinearRoadmapFixture(nowMs = Date.now()): LinearRoadmapSnapshot {
  const day = (offset: number) => isoDayOffset(nowMs, offset);
  const ts = (offset: number) => isoTimeOffset(nowMs, offset);

  return {
    version: 1,
    available: true,
    updatedAt: nowMs,
    error: null,
    viewer: {
      id: "viewer-alice",
      name: "Alice Dev",
    },
    defaultTeamKey: DEFAULT_LINEAR_TEAM_KEY,
    teams: [
      { id: "team-desk", key: DEFAULT_LINEAR_TEAM_KEY, name: "Personal", isPersonal: true },
      { id: "team-ops", key: "OPS", name: "Operations", isPersonal: false },
      { id: "team-eng", key: "ENG", name: "Engineering", isPersonal: false },
    ],
    projects: [
      {
        id: "proj-desk-roadmap",
        name: "Desk v2 Roadmap & Voice Polish",
        description: "Ship read-only Linear Gantt roadmap, voice audio guards, and iOS companion parity.",
        url: "https://linear.app/example/project/desk-v2-roadmap",
        state: "started",
        progress: 0.62,
        health: "onTrack",
        healthUpdatedAt: ts(-1),
        color: "#b45309",
        startDate: day(-14),
        targetDate: day(21),
        teamIds: ["team-desk"],
        teamKeys: [DEFAULT_LINEAR_TEAM_KEY],
        leadId: "viewer-alice",
        leadName: "Alice Dev",
        isMine: true,
        milestones: [
          {
            id: "ms-api",
            name: "Frozen API & Keychain Adapter",
            description: "Read-only GraphQL client with Tailscale remote scrubbing.",
            targetDate: day(-2),
            sortOrder: 1,
            status: "done",
            progress: 1,
          },
          {
            id: "ms-web",
            name: "Web Gantt & Inspector",
            description: "Expandable hierarchy tree, synchronized timeline, and drawer.",
            targetDate: day(10),
            sortOrder: 2,
            status: "next",
            progress: 0.5,
          },
          {
            id: "ms-ga",
            name: "iOS & macOS Companion Parity",
            description: "Align SwiftUI Gantt client against frozen v1 snapshot.",
            targetDate: day(21),
            sortOrder: 3,
            status: "unstarted",
            progress: 0,
          },
        ],
        issues: [
          {
            id: "iss-1",
            identifier: `${DEFAULT_LINEAR_TEAM_KEY}-101`,
            title: "Build Keychain-backed read-only Linear adapter",
            url: `https://linear.app/example/issue/${DEFAULT_LINEAR_TEAM_KEY}-101`,
            teamKey: DEFAULT_LINEAR_TEAM_KEY,
            stateName: "Done",
            stateType: "completed",
            priority: 2,
            priorityLabel: "High",
            assigneeId: "viewer-alice",
            assigneeName: "Alice Dev",
            isMine: true,
            milestoneId: "ms-api",
            parentId: null,
            createdAt: ts(-14),
            startedAt: ts(-12),
            completedAt: ts(-3),
            dueDate: day(-2),
            cycleStartsAt: null,
            cycleEndsAt: null,
            blockedByIds: [],
            blocksIds: ["iss-2"],
            labels: ["Overnight Goal"],
            description: "Keychain-backed GraphQL client with strict remote privacy scrubbing.",
          },
          {
            id: "iss-2",
            identifier: `${DEFAULT_LINEAR_TEAM_KEY}-102`,
            title: "Render collapsible Project -> Milestone -> Issue Gantt",
            url: `https://linear.app/example/issue/${DEFAULT_LINEAR_TEAM_KEY}-102`,
            teamKey: DEFAULT_LINEAR_TEAM_KEY,
            stateName: "In Progress",
            stateType: "started",
            priority: 2,
            priorityLabel: "High",
            assigneeId: "viewer-alice",
            assigneeName: "Alice Dev",
            isMine: true,
            milestoneId: "ms-web",
            parentId: null,
            createdAt: ts(-5),
            startedAt: ts(-2),
            completedAt: null,
            dueDate: day(8),
            cycleStartsAt: null,
            cycleEndsAt: null,
            blockedByIds: ["iss-1"],
            blocksIds: ["iss-3"],
            labels: ["Overnight Goal"],
            description: "Tree outline + synchronized Lanes and Timeline matrix with inspector drawer.",
          },
          {
            id: "iss-3",
            identifier: `${DEFAULT_LINEAR_TEAM_KEY}-103`,
            title: "Verify SwiftUI roadmap decoding over Tailscale",
            url: `https://linear.app/example/issue/${DEFAULT_LINEAR_TEAM_KEY}-103`,
            teamKey: DEFAULT_LINEAR_TEAM_KEY,
            stateName: "Todo",
            stateType: "unstarted",
            priority: 3,
            priorityLabel: "Medium",
            assigneeId: "viewer-alice",
            assigneeName: "Alice Dev",
            isMine: true,
            milestoneId: "ms-ga",
            parentId: null,
            createdAt: ts(-4),
            startedAt: null,
            completedAt: null,
            dueDate: day(18),
            cycleStartsAt: ts(8),
            cycleEndsAt: ts(20),
            blockedByIds: ["iss-2"],
            labels: ["Stretch Goal"],
            description: "Verify SwiftUI decoding stays backward compatible over Tailscale.",
          },
          {
            id: "iss-4",
            identifier: `${DEFAULT_LINEAR_TEAM_KEY}-104`,
            title: "Audit keyboard focus flow on timeline controls",
            url: `https://linear.app/example/issue/${DEFAULT_LINEAR_TEAM_KEY}-104`,
            teamKey: DEFAULT_LINEAR_TEAM_KEY,
            stateName: "Backlog",
            stateType: "backlog",
            priority: 4,
            priorityLabel: "Low",
            assigneeId: "viewer-alice",
            assigneeName: "Alice Dev",
            isMine: true,
            milestoneId: null,
            parentId: null,
            createdAt: ts(-3),
            startedAt: null,
            completedAt: null,
            dueDate: null,
            cycleStartsAt: null,
            cycleEndsAt: null,
            blockedByIds: [],
          },
        ],
      },
      {
        id: "proj-ops-inferred",
        name: "Guest Booking Operations Refresh",
        description: "Coordinated rollout with inferred dates from child milestones.",
        url: "https://linear.app/example/project/guest-booking-ops",
        state: "planned",
        progress: 0.2,
        color: "#1d4ed8",
        startDate: null,
        targetDate: null,
        teamIds: ["team-ops"],
        teamKeys: ["OPS"],
        leadId: "user-bob",
        leadName: "Bob",
        isMine: true,
        milestones: [
          {
            id: "ms-ops-1",
            name: "Confirm seasonal staffing slots",
            description: null,
            targetDate: day(12),
            sortOrder: 1,
          },
        ],
        issues: [
          {
            id: "iss-ops-1",
            identifier: "OPS-42",
            title: "Review vendor pricing schedule",
            url: "https://linear.app/example/issue/OPS-42",
            teamKey: "OPS",
            stateName: "In Progress",
            stateType: "started",
            priority: 2,
            priorityLabel: "High",
            assigneeId: "viewer-alice",
            assigneeName: "Alice Dev",
            isMine: true,
            milestoneId: "ms-ops-1",
            parentId: null,
            createdAt: ts(-4),
            startedAt: ts(1),
            completedAt: null,
            dueDate: day(12),
            cycleStartsAt: null,
            cycleEndsAt: null,
            blockedByIds: [],
          },
          {
            id: "iss-ops-2",
            identifier: "OPS-43",
            title: "Update front desk SOP binder",
            url: "https://linear.app/example/issue/OPS-43",
            teamKey: "OPS",
            stateName: "Todo",
            stateType: "unstarted",
            priority: 3,
            priorityLabel: "Medium",
            assigneeId: "user-bob",
            assigneeName: "Bob",
            isMine: false,
            milestoneId: "ms-ops-1",
            parentId: null,
            createdAt: ts(-2),
            startedAt: null,
            completedAt: null,
            dueDate: day(16),
            cycleStartsAt: null,
            cycleEndsAt: null,
            blockedByIds: [],
          },
        ],
      },
      {
        id: "proj-eng-other",
        name: "Infrastructure Telemetry Upgrade",
        description: "Non-personal Engineering roadmap item visible under All Linear.",
        url: "https://linear.app/example/project/infra-telemetry",
        state: "started",
        progress: 0.45,
        color: "#15803d",
        startDate: day(-7),
        targetDate: day(28),
        teamIds: ["team-eng"],
        teamKeys: ["ENG"],
        leadId: "user-carol",
        leadName: "Carol",
        isMine: false,
        milestones: [],
        issues: [
          {
            id: "iss-eng-1",
            identifier: "ENG-88",
            title: "Migrate metrics exporter to arm64",
            url: "https://linear.app/example/issue/ENG-88",
            teamKey: "ENG",
            stateName: "In Progress",
            stateType: "started",
            priority: 3,
            priorityLabel: "Medium",
            assigneeId: "user-carol",
            assigneeName: "Carol",
            isMine: false,
            milestoneId: null,
            parentId: null,
            createdAt: ts(-7),
            startedAt: ts(-6),
            completedAt: null,
            dueDate: day(14),
            cycleStartsAt: null,
            cycleEndsAt: null,
            blockedByIds: [],
          },
        ],
      },
      {
        id: "proj-unscheduled",
        name: "Unscheduled Ideas Backlog",
        description: "Project without dates to verify zero projects vanish.",
        url: "https://linear.app/example/project/unscheduled-ideas",
        state: "backlog",
        progress: 0,
        color: null,
        startDate: null,
        targetDate: null,
        teamIds: ["team-desk"],
        teamKeys: [DEFAULT_LINEAR_TEAM_KEY],
        leadId: "viewer-alice",
        leadName: "Alice Dev",
        isMine: true,
        milestones: [],
        issues: [],
      },
      {
        id: "proj-completed",
        name: "ATHENA Fast Index v1.1",
        description: "Completed project visible under Completed or All filter.",
        url: "https://linear.app/example/project/athena-fast-index",
        state: "completed",
        progress: 1,
        color: "#15803d",
        startDate: day(-30),
        targetDate: day(-5),
        teamIds: ["team-desk"],
        teamKeys: [DEFAULT_LINEAR_TEAM_KEY],
        leadId: "viewer-alice",
        leadName: "Alice Dev",
        isMine: true,
        milestones: [],
        issues: [],
      },
    ],
  };
}
