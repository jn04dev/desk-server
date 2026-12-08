import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import {
  DEFAULT_LINEAR_TEAM_KEY,
  EMPTY_LINEAR_ROADMAP_SNAPSHOT,
  type LinearIssue,
  type LinearProject,
  type LinearRoadmapSnapshot,
  type LinearTeam,
  type LinearViewer,
} from "@desk-v2/schema";
import { setBoundedMapEntry } from "../memoryGuard.js";
import {
  parseLinearIssue,
  parseLinearProject,
  parseLinearTeams,
  parseLinearViewer,
  scrubLinearError,
} from "./linearRoadmapParser.js";

const execFileAsync = promisify(execFile);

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
const DEFAULT_POLL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const RESPONSE_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_PROJECTS = 400;
const MAX_PROJECT_PAGES_PER_PHASE = 25;
const MAX_ISSUES_PER_PROJECT = 250;
const MAX_ISSUE_PAGES_PER_PROJECT = 25;
const MAX_TEAM_PAGES = 5;
const ISSUE_FETCH_CONCURRENCY = 4;
const RATE_LIMIT_BACKOFF_MS = 60_000;
const DEFAULT_MIN_REFRESH_GAP_MS = 10_000;
const MAX_RECENT_PATCHES = 256;

// Strictly read-only GraphQL queries (zero mutations).
export const VIEWER_AND_TEAMS_QUERY = `
query DeskLinearViewerAndTeams($after: String) {
  viewer {
    id
    name
  }
  teams(first: 100, after: $after) {
    nodes {
      id
      key
      name
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
`;

export const PROJECTS_PAGE_QUERY = `
query DeskLinearProjectsPage($after: String, $filter: ProjectFilter) {
  projects(first: 25, after: $after, includeArchived: false, filter: $filter) {
    nodes {
      id
      name
      description
      url
      state
      status {
        type
      }
      progress
      health
      healthUpdatedAt
      color
      startDate
      targetDate
      startDateResolution
      targetDateResolution
      lead {
        id
        name
      }
      teams(first: 10) {
        nodes {
          id
          key
        }
      }
      projectMilestones(first: 30) {
        nodes {
          id
          name
          description
          targetDate
          sortOrder
          status
          progress
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
`;

export const PROJECT_ISSUES_PAGE_QUERY = `
query DeskLinearProjectIssuesPage($projectId: String!, $after: String) {
  project(id: $projectId) {
    issues(first: 25, after: $after, includeArchived: false) {
      nodes {
        id
        identifier
        title
        url
        team {
          key
        }
        state {
          name
          type
        }
        priority
        priorityLabel
        assignee {
          id
          name
        }
        projectMilestone {
          id
        }
        parent {
          id
        }
        createdAt
        startedAt
        completedAt
        dueDate
        description
        cycle {
          startsAt
          endsAt
        }
        labels(first: 8) {
          nodes {
            name
          }
        }
        relations(first: 8) {
          nodes {
            type
            relatedIssue {
              id
            }
          }
        }
        inverseRelations(first: 8) {
          nodes {
            type
            issue {
              id
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
}
`;

export type LinearGraphqlFetch = (
  url: string,
  init: {
    readonly method: "POST";
    readonly headers: Record<string, string>;
    readonly body: string;
    readonly redirect: "error";
    readonly signal: AbortSignal;
  }
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly arrayBuffer: () => Promise<ArrayBuffer>;
}>;

export interface LinearRoadmapAdapterOptions {
  readonly defaultTeamKey?: string;
  readonly keychainAccount?: string;
  readonly pollMs?: number;
  readonly minRefreshGapMs?: number;
  readonly requestTimeoutMs?: number;
  readonly maxProjects?: number;
  readonly maxIssuesPerProject?: number;
  readonly readApiKey?: () => Promise<string>;
  readonly fetcher?: LinearGraphqlFetch;
  readonly fixture?: LinearRoadmapSnapshot;
  readonly now?: () => number;
  readonly onUpdated?: (snap: LinearRoadmapSnapshot) => void;
}

export interface LinearRoadmapAdapterApi {
  readonly start: () => void;
  readonly stop: () => void;
  readonly getSnapshot: () => LinearRoadmapSnapshot;
  readonly ensureLoaded: () => Promise<LinearRoadmapSnapshot>;
  readonly refreshNow: (opts?: { readonly force?: boolean }) => Promise<LinearRoadmapSnapshot>;
  readonly patchIssue?: (
    issueId: string,
    patch: Partial<Pick<LinearIssue, "stateName" | "stateType" | "labels">>
  ) => boolean;
}

class LinearHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "LinearHttpError";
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
    if (/could not be found|SecKeychainSearchCopyNext/i.test(msg)) {
      throw new Error("Linear API key (linear-api-key) was not found in macOS Keychain.");
    }
    if (/User interaction is not allowed|locked|authorization/i.test(msg)) {
      throw new Error("macOS Keychain is locked; unlock Keychain to load Linear roadmap.");
    }
    if (/timed out|ETIMEDOUT|killed/i.test(msg)) {
      throw new Error("Timed out reading Linear API key from macOS Keychain.");
    }
    throw new Error(scrubLinearError(`Could not read Linear API key from macOS Keychain: ${msg}`));
  }
}

async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  fn: (item: T, isAborted: () => boolean) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  let aborted = false;
  let firstError: unknown = null;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!aborted && nextIdx < items.length) {
        const idx = nextIdx++;
        try {
          results[idx] = await fn(items[idx]!, () => aborted);
        } catch (err) {
          if (!aborted) {
            aborted = true;
            firstError = err;
          }
          return;
        }
      }
    })
  );
  if (aborted) throw firstError;
  return results;
}

export function makeLinearRoadmapAdapter(
  opts: LinearRoadmapAdapterOptions = {}
): LinearRoadmapAdapterApi {
  const defaultTeamKey = opts.defaultTeamKey ?? DEFAULT_LINEAR_TEAM_KEY;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const minRefreshGapMs = opts.minRefreshGapMs ?? DEFAULT_MIN_REFRESH_GAP_MS;
  const requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxProjects = opts.maxProjects ?? DEFAULT_MAX_PROJECTS;
  const maxIssuesPerProject = opts.maxIssuesPerProject ?? MAX_ISSUES_PER_PROJECT;
  const keychainAccount = opts.keychainAccount?.trim() || getDefaultKeychainAccount();
  const readApiKey = opts.readApiKey ?? (() => readLinearApiKeyFromKeychain(keychainAccount));
  const fetcher: LinearGraphqlFetch =
    opts.fetcher ??
    ((url, init) => fetch(url, init));
  const now = opts.now ?? (() => Date.now());
  const onUpdated = opts.onUpdated;

  if (opts.fixture) {
    let fixed = opts.fixture;
    return {
      start() {},
      stop() {},
      getSnapshot: () => fixed,
      ensureLoaded: async () => fixed,
      refreshNow: async () => fixed,
      patchIssue(issueId, patch) {
        let changed = false;
        const projects = fixed.projects.map((p) => {
          let projChanged = false;
          const issues = p.issues.map((i) => {
            if (i.id !== issueId) return i;
            projChanged = true;
            changed = true;
            return { ...i, ...patch };
          });
          return projChanged ? { ...p, issues } : p;
        });
        if (!changed) return false;
        fixed = { ...fixed, updatedAt: now(), projects };
        try {
          onUpdated?.(fixed);
        } catch {
          // non-fatal
        }
        return true;
      },
    };
  }

  let cachedApiKey: string | null = null;
  let lastGoodSnapshot: LinearRoadmapSnapshot | null = null;
  let currentSnapshot: LinearRoadmapSnapshot = {
    ...EMPTY_LINEAR_ROADMAP_SNAPSHOT,
    defaultTeamKey,
  };
  let inFlight: Promise<LinearRoadmapSnapshot> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let rateLimitedUntilMs = 0;
  let stopped = false;
  let patchGeneration = 0;
  const recentPatches = new Map<
    string,
    { readonly gen: number; readonly patch: Partial<Pick<LinearIssue, "stateName" | "stateType" | "labels">> }
  >();

  const getApiKey = async (forceReload = false): Promise<string> => {
    if (!forceReload && cachedApiKey) return cachedApiKey;
    const key = (await readApiKey()).trim();
    if (!key) {
      throw new Error("Linear API key is empty.");
    }
    cachedApiKey = key;
    return key;
  };

  const executeGraphqlOnce = async (
    apiKey: string,
    query: string,
    variables: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const trimmedQuery = query.trim();
    if (!/^query\b/i.test(trimmedQuery) || /\bmutation\b/i.test(trimmedQuery)) {
      throw new Error("Only read-only Linear GraphQL queries are permitted.");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const res = await fetcher(LINEAR_GRAPHQL_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: apiKey,
        },
        body: JSON.stringify({ query: trimmedQuery, variables }),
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
          // ignore non-JSON error body
        }
        throw new LinearHttpError(res.status, `Linear API HTTP ${res.status}${detail}`);
      }
      let doc: unknown;
      try {
        doc = JSON.parse(text);
      } catch {
        throw new Error("Linear API returned invalid JSON.");
      }
      const parsed = doc as { data?: unknown; errors?: Array<{ message?: unknown }> };
      if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
        const msg = parsed.errors
          .map((e) => (typeof e?.message === "string" ? e.message : "GraphQL error"))
          .join("; ");
        throw new Error(`Linear GraphQL error: ${msg}`);
      }
      if (!parsed.data || typeof parsed.data !== "object") {
        throw new Error("Linear API response missing data.");
      }
      return parsed.data as Record<string, unknown>;
    } catch (err) {
      if (err instanceof LinearHttpError) throw err;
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
    variables: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> => {
    const key = await getApiKey(false);
    try {
      return await executeGraphqlOnce(key, query, variables);
    } catch (err) {
      if (err instanceof LinearHttpError && err.status === 401) {
        cachedApiKey = null;
        const reloadedKey = await getApiKey(true);
        try {
          return await executeGraphqlOnce(reloadedKey, query, variables);
        } catch (retryErr) {
          cachedApiKey = null;
          if (retryErr instanceof LinearHttpError && retryErr.status === 401) {
            throw new Error(
              "Linear API authentication failed (HTTP 401). Check linear-api-key in macOS Keychain."
            );
          }
          throw retryErr;
        }
      }
      throw err;
    }
  };

  const fetchViewerAndTeams = async (): Promise<{
    viewer: LinearViewer | null;
    teams: ReadonlyArray<LinearTeam>;
  }> => {
    let viewer: LinearViewer | null = null;
    const rawTeams: unknown[] = [];
    let after: string | null = null;

    for (let page = 0; page < MAX_TEAM_PAGES; page++) {
      const data = await executeGraphql(VIEWER_AND_TEAMS_QUERY, { after });
      if (!viewer) {
        viewer = parseLinearViewer(data.viewer);
      }
      const teamsConn = data.teams as
        | { nodes?: unknown[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } }
        | undefined;
      if (Array.isArray(teamsConn?.nodes)) {
        rawTeams.push(...teamsConn.nodes);
      }
      const hasNext = Boolean(teamsConn?.pageInfo?.hasNextPage);
      const nextCursor = teamsConn?.pageInfo?.endCursor ?? null;
      if (!hasNext || !nextCursor || nextCursor === after) break;
      after = nextCursor;
    }

    return {
      viewer,
      teams: parseLinearTeams(rawTeams, defaultTeamKey),
    };
  };

  const fetchProjectsRaw = async (): Promise<{
    readonly rawProjects: unknown[];
    readonly truncated: boolean;
  }> => {
    const rawProjects: unknown[] = [];
    const seenIds = new Set<string>();
    let truncated = false;

    // Fetch in strict priority order so personal (JND) and active/planned workspace projects
    // are never silently dropped behind completed/canceled archive projects:
    // 1) defaultTeamKey (JND) projects (all states)
    // 2) Active / planned / paused / backlog projects across the workspace
    // 3) Completed / canceled projects up to maxProjects
    const phases: ReadonlyArray<Record<string, unknown>> = [
      { accessibleTeams: { some: { key: { eq: defaultTeamKey } } } },
      { status: { type: { nin: ["completed", "canceled"] } } },
      { status: { type: { in: ["completed", "canceled"] } } },
    ];

    for (const filter of phases) {
      if (truncated) break;
      let after: string | null = null;
      for (let page = 0; page < MAX_PROJECT_PAGES_PER_PHASE; page++) {
        const data = await executeGraphql(PROJECTS_PAGE_QUERY, { after, filter });
        const conn = data.projects as
          | { nodes?: unknown[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } }
          | undefined;
        const nodes = Array.isArray(conn?.nodes) ? conn.nodes : [];
        for (const node of nodes) {
          const obj = node && typeof node === "object" ? (node as Record<string, unknown>) : null;
          const id = typeof obj?.id === "string" ? obj.id.trim() : "";
          if (id && seenIds.has(id)) continue;
          if (rawProjects.length >= maxProjects) {
            truncated = true;
            break;
          }
          if (id) seenIds.add(id);
          rawProjects.push(node);
        }
        if (truncated) break;
        const hasNext = Boolean(conn?.pageInfo?.hasNextPage);
        const nextCursor = conn?.pageInfo?.endCursor ?? null;
        if (!hasNext || !nextCursor || nextCursor === after) break;
        if (page === MAX_PROJECT_PAGES_PER_PHASE - 1) {
          truncated = true;
          break;
        }
        after = nextCursor;
      }
    }

    return { rawProjects, truncated };
  };

  const fetchProjectIssues = async (
    projectId: string,
    viewerId: string | null
  ): Promise<{ readonly issues: ReadonlyArray<LinearIssue>; readonly truncated: boolean }> => {
    const issues: LinearIssue[] = [];
    const seen = new Set<string>();
    let after: string | null = null;
    let truncated = false;

    for (let page = 0; page < MAX_ISSUE_PAGES_PER_PROJECT; page++) {
      const data = await executeGraphql(PROJECT_ISSUES_PAGE_QUERY, { projectId, after });
      const proj = data.project as
        | {
            issues?: {
              nodes?: unknown[];
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            };
          }
        | null
        | undefined;
      const conn = proj?.issues;
      if (Array.isArray(conn?.nodes)) {
        for (const node of conn.nodes) {
          const parsed = parseLinearIssue(node, viewerId, defaultTeamKey);
          if (parsed && !seen.has(parsed.id)) {
            if (issues.length >= maxIssuesPerProject) {
              truncated = true;
              break;
            }
            seen.add(parsed.id);
            issues.push(parsed);
          }
        }
      }
      if (truncated) break;
      const hasNext = Boolean(conn?.pageInfo?.hasNextPage);
      const nextCursor = conn?.pageInfo?.endCursor ?? null;
      if (!hasNext || !nextCursor || nextCursor === after) break;
      if (issues.length >= maxIssuesPerProject || page === MAX_ISSUE_PAGES_PER_PROJECT - 1) {
        truncated = true;
        break;
      }
      after = nextCursor;
    }

    return { issues, truncated };
  };

  const applyPatchesToProjects = (
    projects: ReadonlyArray<LinearProject>,
    minGenExclusive: number
  ): ReadonlyArray<LinearProject> => {
    const activeEntries = Array.from(recentPatches.entries()).filter(([, v]) => v.gen > minGenExclusive);
    if (activeEntries.length === 0) return projects;
    const byId = new Map(activeEntries.map(([id, v]) => [id, v.patch]));
    return projects.map((p) => {
      let changed = false;
      const issues = p.issues.map((i) => {
        const patch = byId.get(i.id);
        if (!patch) return i;
        changed = true;
        return { ...i, ...patch };
      });
      return changed ? { ...p, issues } : p;
    });
  };

  const performRefresh = async (): Promise<LinearRoadmapSnapshot> => {
    const startGen = patchGeneration;
    try {
      const { viewer, teams } = await fetchViewerAndTeams();
      const { rawProjects, truncated: projectsTruncated } = await fetchProjectsRaw();
      const viewerId = viewer?.id ?? null;

      const parsedProjects = await mapWithConcurrency(
        rawProjects,
        ISSUE_FETCH_CONCURRENCY,
        async (rawProj, isAborted): Promise<LinearProject | null> => {
          if (isAborted()) return null;
          if (!rawProj || typeof rawProj !== "object") return null;
          const obj = rawProj as Record<string, unknown>;
          const id = obj.id;
          if (typeof id !== "string" || !id.trim()) return null;
          // Skip issue queries for completed/canceled projects to conserve shared Linear API quota
          const statusObj =
            obj.status && typeof obj.status === "object"
              ? (obj.status as Record<string, unknown>)
              : null;
          const rawState = String(statusObj?.type ?? obj.state ?? "").trim().toLowerCase();
          const skipIssues =
            rawState === "completed" || rawState === "canceled" || rawState === "cancelled";
          const issueRes = skipIssues
            ? { issues: [] as ReadonlyArray<LinearIssue>, truncated: false }
            : await fetchProjectIssues(id.trim(), viewerId);
          return parseLinearProject(rawProj, issueRes.issues, viewerId, defaultTeamKey, {
            issuesTruncated: issueRes.truncated,
          });
        }
      );

      const rawParsedProjects = parsedProjects.filter((p): p is LinearProject => p !== null);
      const projects = applyPatchesToProjects(rawParsedProjects, startGen);
      for (const [patchId, entry] of Array.from(recentPatches.entries())) {
        if (entry.gen <= startGen) {
          recentPatches.delete(patchId);
        }
      }
      const fresh: LinearRoadmapSnapshot = {
        version: 1,
        available: true,
        updatedAt: now(),
        error: null,
        viewer,
        defaultTeamKey,
        teams,
        projects,
        projectsTruncated,
        totalProjectsFetched: projects.length,
        maxProjectsLimit: maxProjects,
      };
      lastGoodSnapshot = fresh;
      currentSnapshot = fresh;
      try {
        onUpdated?.(fresh);
      } catch {
        // non-fatal callback
      }
      return fresh;
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      if (
        (err instanceof LinearHttpError && err.status === 429) ||
        /RATELIMITED|rate limit/i.test(rawMsg)
      ) {
        rateLimitedUntilMs = now() + RATE_LIMIT_BACKOFF_MS;
      }
      const cleanError = scrubLinearError(rawMsg);
      const degraded: LinearRoadmapSnapshot = lastGoodSnapshot
        ? {
            ...lastGoodSnapshot,
            available: false,
            error: cleanError,
          }
        : {
            ...EMPTY_LINEAR_ROADMAP_SNAPSHOT,
            defaultTeamKey,
            available: false,
            error: cleanError,
          };
      currentSnapshot = degraded;
      return degraded;
    }
  };

  const refreshNow = (refreshOpts?: { readonly force?: boolean }): Promise<LinearRoadmapSnapshot> => {
    if (inFlight) return inFlight;
    const nowMs = now();
    if (rateLimitedUntilMs > nowMs) {
      return Promise.resolve(currentSnapshot);
    }
    if (
      !refreshOpts?.force &&
      minRefreshGapMs > 0 &&
      currentSnapshot.available &&
      currentSnapshot.updatedAt > 0 &&
      nowMs - currentSnapshot.updatedAt < minRefreshGapMs
    ) {
      return Promise.resolve(currentSnapshot);
    }
    const promise = performRefresh().finally(() => {
      if (inFlight === promise) {
        inFlight = null;
      }
    });
    inFlight = promise;
    return promise;
  };

  const patchIssue = (
    issueId: string,
    patch: Partial<Pick<LinearIssue, "stateName" | "stateType" | "labels">>
  ): boolean => {
    const applyOne = (snap: LinearRoadmapSnapshot): { changed: boolean; next: LinearRoadmapSnapshot } => {
      let changed = false;
      const projects = snap.projects.map((p) => {
        let projChanged = false;
        const issues = p.issues.map((i) => {
          if (i.id !== issueId) return i;
          projChanged = true;
          changed = true;
          return { ...i, ...patch };
        });
        return projChanged ? { ...p, issues } : p;
      });
      return changed ? { changed: true, next: { ...snap, updatedAt: now(), projects } } : { changed: false, next: snap };
    };

    patchGeneration += 1;
    setBoundedMapEntry(recentPatches, issueId, { gen: patchGeneration, patch }, MAX_RECENT_PATCHES);

    const curRes = applyOne(currentSnapshot);
    const goodRes = lastGoodSnapshot ? applyOne(lastGoodSnapshot) : null;
    if (!curRes.changed && !goodRes?.changed) return false;
    if (curRes.changed) currentSnapshot = curRes.next;
    if (goodRes?.changed) lastGoodSnapshot = goodRes.next;
    try {
      onUpdated?.(currentSnapshot);
    } catch {
      // non-fatal callback
    }
    return true;
  };

  return {
    start() {
      stopped = false;
      void refreshNow();
      if (pollMs > 0 && !pollTimer) {
        pollTimer = setInterval(() => {
          if (!stopped) {
            void refreshNow();
          }
        }, pollMs);
        pollTimer.unref?.();
      }
    },
    stop() {
      stopped = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    },
    getSnapshot: () => currentSnapshot,
    ensureLoaded: () => {
      if (currentSnapshot.updatedAt === 0 && currentSnapshot.error === null) {
        return refreshNow();
      }
      return Promise.resolve(currentSnapshot);
    },
    refreshNow,
    patchIssue,
  };
}
