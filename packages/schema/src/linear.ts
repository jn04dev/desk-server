import { Schema } from "effect";

export const LinearViewer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
});
export type LinearViewer = typeof LinearViewer.Type;

export const LinearTeam = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  name: Schema.String,
  isPersonal: Schema.Boolean,
});
export type LinearTeam = typeof LinearTeam.Type;

export const LinearDateResolution = Schema.Literal("month", "quarter", "halfYear", "year");
export type LinearDateResolution = typeof LinearDateResolution.Type;

export const LinearProjectHealth = Schema.Literal("onTrack", "atRisk", "offTrack");
export type LinearProjectHealth = typeof LinearProjectHealth.Type;

export const LinearMilestoneStatus = Schema.Literal("done", "next", "overdue", "unstarted");
export type LinearMilestoneStatus = typeof LinearMilestoneStatus.Type;

export const LinearMilestone = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  targetDate: Schema.NullOr(Schema.String),
  sortOrder: Schema.Number,
  status: Schema.optional(Schema.NullOr(LinearMilestoneStatus)),
  progress: Schema.optional(Schema.NullOr(Schema.Number)),
  baselineDate: Schema.optional(Schema.NullOr(Schema.String)),
  slipCount: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type LinearMilestone = typeof LinearMilestone.Type;

export const LinearIssue = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  title: Schema.String,
  url: Schema.String,
  teamKey: Schema.String,
  stateName: Schema.String,
  stateType: Schema.String,
  priority: Schema.Number,
  priorityLabel: Schema.String,
  assigneeId: Schema.NullOr(Schema.String),
  assigneeName: Schema.NullOr(Schema.String),
  isMine: Schema.Boolean,
  milestoneId: Schema.NullOr(Schema.String),
  parentId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
  dueDate: Schema.NullOr(Schema.String),
  cycleStartsAt: Schema.NullOr(Schema.String),
  cycleEndsAt: Schema.NullOr(Schema.String),
  blockedByIds: Schema.Array(Schema.String),
  blocksIds: Schema.optional(Schema.Array(Schema.String)),
  labels: Schema.optional(Schema.Array(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});
export type LinearIssue = typeof LinearIssue.Type;

export const LinearStagingAction = Schema.Literal(
  "overnight_goal",
  "stretch_goal",
  "staged_next",
  "backlog"
);
export type LinearStagingAction = typeof LinearStagingAction.Type;

export const LinearStageIssueRequest = Schema.Struct({
  action: LinearStagingAction,
});
export type LinearStageIssueRequest = typeof LinearStageIssueRequest.Type;

export const LinearStageIssueResponse = Schema.Struct({
  ok: Schema.Boolean,
  issueId: Schema.optional(Schema.String),
  identifier: Schema.optional(Schema.String),
  teamKey: Schema.optional(Schema.String),
  action: Schema.optional(LinearStagingAction),
  stateName: Schema.optional(Schema.String),
  stateType: Schema.optional(Schema.String),
  labels: Schema.optional(Schema.Array(Schema.String)),
  error: Schema.optional(Schema.String),
});
export type LinearStageIssueResponse = typeof LinearStageIssueResponse.Type;

export const LinearProject = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  url: Schema.String,
  state: Schema.String,
  progress: Schema.Number,
  color: Schema.NullOr(Schema.String),
  startDate: Schema.NullOr(Schema.String),
  targetDate: Schema.NullOr(Schema.String),
  startDateResolution: Schema.optional(Schema.NullOr(LinearDateResolution)),
  targetDateResolution: Schema.optional(Schema.NullOr(LinearDateResolution)),
  health: Schema.optional(Schema.NullOr(LinearProjectHealth)),
  healthUpdatedAt: Schema.optional(Schema.NullOr(Schema.String)),
  baselineDate: Schema.optional(Schema.NullOr(Schema.String)),
  slipCount: Schema.optional(Schema.NullOr(Schema.Number)),
  issuesTruncated: Schema.optional(Schema.Boolean),
  teamIds: Schema.Array(Schema.String),
  teamKeys: Schema.Array(Schema.String),
  leadId: Schema.NullOr(Schema.String),
  leadName: Schema.NullOr(Schema.String),
  isMine: Schema.Boolean,
  milestones: Schema.Array(LinearMilestone),
  issues: Schema.Array(LinearIssue),
});
export type LinearProject = typeof LinearProject.Type;

export const LinearRoadmapSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  available: Schema.Boolean,
  updatedAt: Schema.Number,
  error: Schema.NullOr(Schema.String),
  viewer: Schema.NullOr(LinearViewer),
  defaultTeamKey: Schema.String,
  teams: Schema.Array(LinearTeam),
  projects: Schema.Array(LinearProject),
  projectsTruncated: Schema.optional(Schema.Boolean),
  totalProjectsFetched: Schema.optional(Schema.Number),
  maxProjectsLimit: Schema.optional(Schema.Number),
});
export type LinearRoadmapSnapshot = typeof LinearRoadmapSnapshot.Type;

export const DEFAULT_LINEAR_TEAM_KEY = "DESK";

export const EMPTY_LINEAR_ROADMAP_SNAPSHOT: LinearRoadmapSnapshot = {
  version: 1,
  available: false,
  updatedAt: 0,
  error: null,
  viewer: null,
  defaultTeamKey: DEFAULT_LINEAR_TEAM_KEY,
  teams: [],
  projects: [],
  projectsTruncated: false,
  totalProjectsFetched: 0,
};
