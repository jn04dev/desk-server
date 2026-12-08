import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import {
  DEFAULT_LINEAR_TEAM_KEY,
  type LinearRoadmapSnapshot,
  type LinearStagingAction,
} from "@desk-v2/schema";
import { refuseControlChars } from "../privacy.js";
import type { LinearGraphqlFetch } from "./linearRoadmap.js";
import { sanitizeExternalUrl, scrubLinearError } from "./linearRoadmapParser.js";

const execFileAsync = promisify(execFile);

export const ALLOWED_LINEAR_WRITE_TEAM_KEY = DEFAULT_LINEAR_TEAM_KEY;

const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";
const KEYCHAIN_SECURITY_BIN = "/usr/bin/security";
function getDefaultKeychainAccount(): string {
  try {
    return os.userInfo().username.toLowerCase() || "user";
  } catch {
    return "user";
  }
}
const KEYCHAIN_SERVICE = "linear-api-key";
const KEYCHAIN_TIMEOUT_MS = 8_000;
const REQUEST_TIMEOUT_MS = 15_000;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;

export const STAGING_LABEL_NAMES: Record<Exclude<LinearStagingAction, "backlog">, string> = {
  overnight_goal: "Overnight Goal",
  stretch_goal: "Stretch Goal",
  staged_next: "Staged Next",
};

const STAGING_LABEL_COLORS: Record<Exclude<LinearStagingAction, "backlog">, string> = {
  overnight_goal: "#d97706",
  stretch_goal: "#2563eb",
  staged_next: "#475569",
};

const ALL_STAGING_LABEL_LOWER = new Set<string>([
  "overnight goal",
  "nightly goal",
  "stretch goal",
  "staged next",
]);

const INSPECT_ISSUE_FOR_WRITE_QUERY = `
query DeskLinearInspectIssueForWrite($id: String!) {
  issue(id: $id) {
    id
    identifier
    title
    team {
      id
      key
      states(first: 50) {
        nodes {
          id
          name
          type
        }
      }
      labels(first: 100) {
        nodes {
          id
          name
        }
      }
    }
    state {
      id
      name
      type
    }
    labels(first: 50) {
      nodes {
        id
        name
      }
    }
  }
  issueLabels(first: 100) {
    nodes {
      id
      name
      team {
        key
      }
    }
  }
}
`;

const LOOKUP_JND_TEAM_QUERY = `
query DeskLinearLookupJndTeam($key: String!) {
  teams(filter: { key: { eq: $key } }, first: 5) {
    nodes {
      id
      key
      name
      states(first: 50) {
        nodes {
          id
          name
          type
        }
      }
      labels(first: 100) {
        nodes {
          id
          name
        }
      }
    }
  }
  issueLabels(first: 100) {
    nodes {
      id
      name
      team {
        key
      }
    }
  }
}
`;

const CREATE_TEAM_LABEL_MUTATION = `
mutation DeskLinearCreateJndLabel($input: IssueLabelCreateInput!) {
  issueLabelCreate(input: $input) {
    success
    issueLabel {
      id
      name
    }
  }
}
`;

const UPDATE_ISSUE_MUTATION = `
mutation DeskLinearUpdatePersonalIssue($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) {
    success
    issue {
      id
      identifier
      team {
        key
      }
      state {
        name
        type
      }
      labels(first: 20) {
        nodes {
          name
        }
      }
    }
  }
}
`;

const CREATE_ISSUE_MUTATION = `
mutation DeskLinearCreateJndIssue($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success
    issue {
      id
      identifier
      title
      url
      team {
        key
      }
    }
  }
}
`;

export interface LinearWriteAdapterOptions {
  readonly readApiKey?: () => Promise<string>;
  readonly fetcher?: LinearGraphqlFetch;
  readonly keychainAccount?: string;
  readonly requestTimeoutMs?: number;
  readonly fixtureMode?: boolean;
  readonly getSnapshot?: () => LinearRoadmapSnapshot;
  readonly patchIssue?: (
    issueId: string,
    patch: { stateName?: string; stateType?: string; labels?: ReadonlyArray<string> }
  ) => boolean;
}

export type LinearStageResult =
  | {
      readonly ok: true;
      readonly issueId: string;
      readonly identifier: string;
      readonly teamKey: string;
      readonly action: LinearStagingAction;
      readonly stateName: string;
      readonly stateType: string;
      readonly labels: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404 | 502 | 503;
      readonly error: string;
    };

export interface CreateJndIssueInput {
  readonly title: string;
  readonly description?: string;
  readonly priority?: "overnight" | "stretch" | "normal";
}

export type CreateJndIssueResult =
  | {
      readonly ok: true;
      readonly id: string;
      readonly identifier: string;
      readonly url: string;
      readonly teamKey: string;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 502 | 503;
      readonly error: string;
    };

export interface LinearWriteAdapterApi {
  readonly stageIssue: (issueId: string, action: LinearStagingAction) => Promise<LinearStageResult>;
  readonly createJndIssue: (input: CreateJndIssueInput) => Promise<CreateJndIssueResult>;
}

export function isAllowedLinearWriteTeam(teamKey: string | null | undefined): boolean {
  return typeof teamKey === "string" && teamKey.trim().toUpperCase() === ALLOWED_LINEAR_WRITE_TEAM_KEY;
}

export function isAllowedLinearWriteIdentifier(identifier: string | null | undefined): boolean {
  if (typeof identifier !== "string") return false;
  return identifier.trim().toUpperCase().startsWith(`${ALLOWED_LINEAR_WRITE_TEAM_KEY}-`);
}

export function buildNonJndRefusalMessage(teamKey: string | null | undefined): string {
  const cleanTeam = typeof teamKey === "string" && teamKey.trim() ? teamKey.trim().toUpperCase() : "UNKNOWN";
  return `Write refused: Linear mutations are restricted strictly to private team ${ALLOWED_LINEAR_WRITE_TEAM_KEY}. Team ${cleanTeam} is read-only.`;
}

class LinearWriteHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "LinearWriteHttpError";
    this.status = status;
  }
}

async function readLinearApiKeyFromKeychain(account = getDefaultKeychainAccount()): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      KEYCHAIN_SECURITY_BIN,
      ["find-generic-password", "-a", account, "-s", KEYCHAIN_SERVICE, "-w"],
      {
        timeout: KEYCHAIN_TIMEOUT_MS,
        maxBuffer: 8 * 1024,
        encoding: "utf8",
      }
    );
    const key = stdout.trim();
    if (!key) {
      throw new Error("Linear API key in macOS Keychain is empty.");
    }
    return key;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(scrubLinearError(`Could not read Linear API key: ${msg}`));
  }
}

function isStagingLabelName(name: string): boolean {
  return ALL_STAGING_LABEL_LOWER.has(name.trim().toLowerCase());
}

interface RawWorkflowState {
  readonly id: string;
  readonly name: string;
  readonly type: string;
}

interface RawLabel {
  readonly id: string;
  readonly name: string;
  readonly teamKey?: string | null;
}

function parseStates(raw: unknown): RawWorkflowState[] {
  const nodes = (raw as { nodes?: unknown } | null | undefined)?.nodes;
  if (!Array.isArray(nodes)) return [];
  const out: RawWorkflowState[] = [];
  for (const n of nodes) {
    if (!n || typeof n !== "object") continue;
    const o = n as Record<string, unknown>;
    if (typeof o.id === "string" && typeof o.name === "string" && typeof o.type === "string") {
      out.push({ id: o.id, name: o.name, type: o.type.toLowerCase() });
    }
  }
  return out;
}

function parseLabels(raw: unknown): RawLabel[] {
  const nodes = (raw as { nodes?: unknown } | null | undefined)?.nodes;
  if (!Array.isArray(nodes)) return [];
  const out: RawLabel[] = [];
  for (const n of nodes) {
    if (!n || typeof n !== "object") continue;
    const o = n as Record<string, unknown>;
    if (typeof o.id === "string" && typeof o.name === "string") {
      const teamObj = o.team && typeof o.team === "object" ? (o.team as Record<string, unknown>) : null;
      out.push({
        id: o.id,
        name: o.name,
        teamKey: typeof teamObj?.key === "string" ? teamObj.key : null,
      });
    }
  }
  return out;
}

function pickWorkflowStateForAction(
  currentStateType: string,
  teamStates: ReadonlyArray<RawWorkflowState>,
  action: LinearStagingAction
): RawWorkflowState | null {
  const cur = currentStateType.trim().toLowerCase();
  if (action === "backlog") {
    if (cur === "completed" || cur === "canceled" || cur === "cancelled") return null;
    if (cur === "backlog") return null;
    return teamStates.find((s) => s.type === "backlog") ?? null;
  }
  // For overnight_goal / stretch_goal / staged_next:
  // Promote from backlog/triage to unstarted ("Todo" / "Staged"), without regressing started/completed.
  if (cur === "backlog" || cur === "triage") {
    const stagedNamed = teamStates.find(
      (s) => s.type === "unstarted" && /\b(?:staged|todo|next)\b/i.test(s.name)
    );
    return stagedNamed ?? teamStates.find((s) => s.type === "unstarted") ?? null;
  }
  return null;
}

function findReusableLabelId(
  desiredName: string,
  teamLabels: ReadonlyArray<RawLabel>,
  workspaceLabels: ReadonlyArray<RawLabel>
): string | null {
  const target = desiredName.trim().toLowerCase();
  const teamHit = teamLabels.find((l) => l.name.trim().toLowerCase() === target);
  if (teamHit) return teamHit.id;
  // Workspace-level (team === null) or JND-scoped labels are safe to attach to JND issues.
  const wsHit = workspaceLabels.find(
    (l) =>
      l.name.trim().toLowerCase() === target &&
      (!l.teamKey || isAllowedLinearWriteTeam(l.teamKey))
  );
  return wsHit?.id ?? null;
}

export function makeLinearWriteAdapter(
  opts: LinearWriteAdapterOptions = {}
): LinearWriteAdapterApi {
  const requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const keychainAccount = opts.keychainAccount?.trim() || getDefaultKeychainAccount();
  const readApiKey = opts.readApiKey ?? (() => readLinearApiKeyFromKeychain(keychainAccount));
  const fetcher: LinearGraphqlFetch = opts.fetcher ?? ((url, init) => fetch(url, init));
  let cachedApiKey: string | null = null;
  let demoCreatedSeq = 900;

  const getApiKey = async (forceReload = false): Promise<string> => {
    if (!forceReload && cachedApiKey) return cachedApiKey;
    const key = (await readApiKey()).trim();
    if (!key) throw new Error("Linear API key is empty.");
    cachedApiKey = key;
    return key;
  };

  const executeGraphqlOnce = async (
    apiKey: string,
    query: string,
    variables: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const res = await fetcher(LINEAR_GRAPHQL_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: apiKey,
        },
        body: JSON.stringify({ query: query.trim(), variables }),
        redirect: "error",
        signal: controller.signal,
      });
      const buf = await res.arrayBuffer();
      if (buf.byteLength > RESPONSE_MAX_BYTES) {
        throw new Error("Linear GraphQL response exceeded size limit.");
      }
      const text = Buffer.from(buf).toString("utf8");
      if (!res.ok) {
        let detail = "";
        try {
          const errDoc = JSON.parse(text) as { errors?: Array<{ message?: unknown }> };
          const firstMsg = errDoc?.errors?.[0]?.message;
          if (typeof firstMsg === "string") detail = `: ${firstMsg}`;
        } catch {
          // ignore
        }
        throw new LinearWriteHttpError(res.status, `Linear API HTTP ${res.status}${detail}`);
      }
      const doc = JSON.parse(text) as { data?: unknown; errors?: Array<{ message?: unknown }> };
      if (Array.isArray(doc.errors) && doc.errors.length > 0) {
        const msg = doc.errors
          .map((e) => (typeof e?.message === "string" ? e.message : "GraphQL error"))
          .join("; ");
        throw new Error(`Linear GraphQL error: ${msg}`);
      }
      if (!doc.data || typeof doc.data !== "object") {
        throw new Error("Linear API response missing data.");
      }
      return doc.data as Record<string, unknown>;
    } catch (err) {
      if (err instanceof LinearWriteHttpError) throw err;
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error("Linear API request timed out.");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };

  const executeGraphql = async (
    query: string,
    variables: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const key = await getApiKey(false);
    try {
      return await executeGraphqlOnce(key, query, variables);
    } catch (err) {
      if (err instanceof LinearWriteHttpError && err.status === 401) {
        cachedApiKey = null;
        const reloaded = await getApiKey(true);
        return executeGraphqlOnce(reloaded, query, variables);
      }
      throw err;
    }
  };

  const ensureStagingLabel = async (
    action: Exclude<LinearStagingAction, "backlog">,
    jndTeamId: string,
    teamLabels: ReadonlyArray<RawLabel>,
    workspaceLabels: ReadonlyArray<RawLabel>
  ): Promise<{ id: string; name: string }> => {
    const desiredName = STAGING_LABEL_NAMES[action];
    const existingId = findReusableLabelId(desiredName, teamLabels, workspaceLabels);
    if (existingId) {
      return { id: existingId, name: desiredName };
    }
    const created = await executeGraphql(CREATE_TEAM_LABEL_MUTATION, {
      input: {
        name: desiredName,
        teamId: jndTeamId,
        color: STAGING_LABEL_COLORS[action],
      },
    });
    const res = created.issueLabelCreate as
      | { success?: boolean; issueLabel?: { id?: string; name?: string } | null }
      | undefined;
    if (!res?.success || !res.issueLabel?.id) {
      throw new Error(`Could not create Linear label "${desiredName}" in team ${ALLOWED_LINEAR_WRITE_TEAM_KEY}.`);
    }
    return {
      id: res.issueLabel.id,
      name: res.issueLabel.name ?? desiredName,
    };
  };

  const stageIssue = async (
    rawIssueId: string,
    action: LinearStagingAction
  ): Promise<LinearStageResult> => {
    const issueId = rawIssueId.trim();
    if (!issueId || issueId.length > 128 || refuseControlChars(issueId)) {
      return { ok: false, status: 400, error: "Valid Linear issue id is required." };
    }

    if (opts.fixtureMode) {
      const snap = opts.getSnapshot?.();
      let found:
        | {
            id: string;
            identifier: string;
            teamKey: string;
            stateName: string;
            stateType: string;
            labels?: ReadonlyArray<string>;
          }
        | undefined;
      for (const p of snap?.projects ?? []) {
        const hit = p.issues.find((i) => i.id === issueId || i.identifier === issueId);
        if (hit) {
          found = hit;
          break;
        }
      }
      if (!found) {
        return { ok: false, status: 404, error: "Linear issue not found." };
      }
      if (
        !isAllowedLinearWriteTeam(found.teamKey) ||
        !isAllowedLinearWriteIdentifier(found.identifier)
      ) {
        return {
          ok: false,
          status: 403,
          error: buildNonJndRefusalMessage(found.teamKey),
        };
      }
      const preserved = (found.labels ?? []).filter((l) => !isStagingLabelName(l));
      const nextLabels =
        action === "backlog" ? preserved : [...preserved, STAGING_LABEL_NAMES[action]];
      let nextStateName = found.stateName;
      let nextStateType = found.stateType;
      if (action === "backlog" && found.stateType !== "completed" && found.stateType !== "canceled") {
        nextStateName = "Backlog";
        nextStateType = "backlog";
      } else if (
        action !== "backlog" &&
        (found.stateType === "backlog" || found.stateType === "triage")
      ) {
        nextStateName = "Todo";
        nextStateType = "unstarted";
      }
      opts.patchIssue?.(found.id, {
        stateName: nextStateName,
        stateType: nextStateType,
        labels: nextLabels,
      });
      return {
        ok: true,
        issueId: found.id,
        identifier: found.identifier,
        teamKey: ALLOWED_LINEAR_WRITE_TEAM_KEY,
        action,
        stateName: nextStateName,
        stateType: nextStateType,
        labels: nextLabels,
      };
    }

    try {
      const inspected = await executeGraphql(INSPECT_ISSUE_FOR_WRITE_QUERY, { id: issueId });
      const issue = inspected.issue as
        | {
            id?: string;
            identifier?: string;
            team?: { id?: string; key?: string; states?: unknown; labels?: unknown } | null;
            state?: { id?: string; name?: string; type?: string } | null;
            labels?: unknown;
          }
        | null
        | undefined;

      if (!issue || typeof issue.id !== "string" || typeof issue.identifier !== "string") {
        return { ok: false, status: 404, error: "Linear issue not found." };
      }

      const teamKey = issue.team?.key ?? "";
      const teamId = issue.team?.id ?? "";
      // HARD TEAM SAFETY GUARD: refuse any non-JND team BEFORE any mutation runs.
      if (
        !teamId ||
        !isAllowedLinearWriteTeam(teamKey) ||
        !isAllowedLinearWriteIdentifier(issue.identifier)
      ) {
        return {
          ok: false,
          status: 403,
          error: buildNonJndRefusalMessage(teamKey),
        };
      }

      const existingLabels = parseLabels(issue.labels);
      const teamLabels = parseLabels(issue.team?.labels);
      const workspaceLabels = parseLabels(inspected.issueLabels);
      const teamStates = parseStates(issue.team?.states);

      const keptLabelIds = existingLabels
        .filter((l) => !isStagingLabelName(l.name))
        .map((l) => l.id);

      const nextLabelIds = [...keptLabelIds];
      if (action !== "backlog") {
        const stagingLabel = await ensureStagingLabel(action, teamId, teamLabels, workspaceLabels);
        if (!nextLabelIds.includes(stagingLabel.id)) {
          nextLabelIds.push(stagingLabel.id);
        }
      }

      const currentStateType = issue.state?.type ?? "unstarted";
      const nextState = pickWorkflowStateForAction(currentStateType, teamStates, action);
      const updateInput: Record<string, unknown> = {
        labelIds: nextLabelIds,
      };
      if (nextState) {
        updateInput.stateId = nextState.id;
      }

      const updated = await executeGraphql(UPDATE_ISSUE_MUTATION, {
        id: issue.id,
        input: updateInput,
      });
      const mut = updated.issueUpdate as
        | {
            success?: boolean;
            issue?: {
              id?: string;
              identifier?: string;
              team?: { key?: string } | null;
              state?: { name?: string; type?: string } | null;
              labels?: { nodes?: Array<{ name?: string }> } | null;
            } | null;
          }
        | undefined;

      if (!mut?.success || !mut.issue) {
        return { ok: false, status: 502, error: "Linear rejected the staging update." };
      }

      const finalLabels = (mut.issue.labels?.nodes ?? [])
        .map((l) => (typeof l?.name === "string" ? l.name.trim() : ""))
        .filter(Boolean);
      const finalStateName = mut.issue.state?.name ?? nextState?.name ?? issue.state?.name ?? "Todo";
      const finalStateType = (
        mut.issue.state?.type ??
        nextState?.type ??
        issue.state?.type ??
        "unstarted"
      ).toLowerCase();

      opts.patchIssue?.(issue.id, {
        stateName: finalStateName,
        stateType: finalStateType,
        labels: finalLabels,
      });

      return {
        ok: true,
        issueId: issue.id,
        identifier: mut.issue.identifier ?? issue.identifier,
        teamKey: ALLOWED_LINEAR_WRITE_TEAM_KEY,
        action,
        stateName: finalStateName,
        stateType: finalStateType,
        labels: finalLabels,
      };
    } catch (err) {
      const msg = scrubLinearError(err instanceof Error ? err.message : String(err));
      return { ok: false, status: 502, error: msg };
    }
  };

  const createJndIssue = async (input: CreateJndIssueInput): Promise<CreateJndIssueResult> => {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title || title.length > 200 || refuseControlChars(title)) {
      return { ok: false, status: 400, error: "Issue title must be between 1 and 200 valid characters." };
    }
    const description =
      typeof input.description === "string" ? input.description.trim().slice(0, 4000) : "";

    if (opts.fixtureMode) {
      demoCreatedSeq += 1;
      const identifier = `${ALLOWED_LINEAR_WRITE_TEAM_KEY}-${demoCreatedSeq}`;
      return {
        ok: true,
        id: `demo-iss-${demoCreatedSeq}`,
        identifier,
        url: `https://linear.app/example/issue/${identifier}`,
        teamKey: ALLOWED_LINEAR_WRITE_TEAM_KEY,
      };
    }

    try {
      const lookup = await executeGraphql(LOOKUP_JND_TEAM_QUERY, {
        key: ALLOWED_LINEAR_WRITE_TEAM_KEY,
      });
      const teamNodes = (lookup.teams as { nodes?: unknown[] } | undefined)?.nodes ?? [];
      const jndTeam = teamNodes.find((t) => {
        if (!t || typeof t !== "object") return false;
        const o = t as Record<string, unknown>;
        return typeof o.id === "string" && isAllowedLinearWriteTeam(o.key as string);
      }) as { id: string; key: string; states?: unknown; labels?: unknown } | undefined;

      if (!jndTeam || !isAllowedLinearWriteTeam(jndTeam.key)) {
        return {
          ok: false,
          status: 403,
          error: `Private team ${ALLOWED_LINEAR_WRITE_TEAM_KEY} was not found in Linear.`,
        };
      }

      const teamLabels = parseLabels(jndTeam.labels);
      const workspaceLabels = parseLabels(lookup.issueLabels);
      const labelIds: string[] = [];

      if (input.priority === "overnight" || input.priority === "stretch") {
        const action: Exclude<LinearStagingAction, "backlog"> =
          input.priority === "overnight" ? "overnight_goal" : "stretch_goal";
        const lbl = await ensureStagingLabel(action, jndTeam.id, teamLabels, workspaceLabels);
        labelIds.push(lbl.id);
      }

      const linearPriority =
        input.priority === "overnight" ? 2 : input.priority === "stretch" ? 3 : 0;

      const createPayload: Record<string, unknown> = {
        teamId: jndTeam.id,
        title,
        priority: linearPriority,
      };
      if (description) createPayload.description = description;
      if (labelIds.length > 0) createPayload.labelIds = labelIds;

      const created = await executeGraphql(CREATE_ISSUE_MUTATION, { input: createPayload });
      const res = created.issueCreate as
        | {
            success?: boolean;
            issue?: {
              id?: string;
              identifier?: string;
              url?: string;
              team?: { key?: string } | null;
            } | null;
          }
        | undefined;

      if (!res?.success || !res.issue?.id || !res.issue?.identifier) {
        return { ok: false, status: 502, error: "Linear could not create the JND issue." };
      }

      const createdTeamKey = res.issue.team?.key ?? ALLOWED_LINEAR_WRITE_TEAM_KEY;
      if (!isAllowedLinearWriteTeam(createdTeamKey)) {
        return {
          ok: false,
          status: 403,
          error: buildNonJndRefusalMessage(createdTeamKey),
        };
      }

      return {
        ok: true,
        id: res.issue.id,
        identifier: res.issue.identifier,
        url: sanitizeExternalUrl(res.issue.url),
        teamKey: ALLOWED_LINEAR_WRITE_TEAM_KEY,
      };
    } catch (err) {
      const msg = scrubLinearError(err instanceof Error ? err.message : String(err));
      return { ok: false, status: 502, error: msg };
    }
  };

  return {
    stageIssue,
    createJndIssue,
  };
}
