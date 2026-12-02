import * as Schema from "effect/Schema";

import { IsoDateTime, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const GitHubActionsUrl = Schema.String.check(Schema.isPattern(/^https?:\/\/./i));

const GitHubActionsRunFilter = Schema.Literals([
  "queued",
  "in_progress",
  "waiting",
  "success",
  "failure",
  "cancelled",
]);
export type GitHubActionsRunFilter = typeof GitHubActionsRunFilter.Type;

export const GitHubActionsListRunsInput = Schema.Struct({
  projectId: ProjectId,
  repositoryKey: TrimmedNonEmptyString,
  branch: Schema.optionalKey(TrimmedNonEmptyString),
  status: Schema.optionalKey(GitHubActionsRunFilter),
  page: Schema.optionalKey(PositiveInt),
});
export type GitHubActionsListRunsInput = typeof GitHubActionsListRunsInput.Type;

export const GitHubActionsListJobsInput = Schema.Struct({
  projectId: ProjectId,
  repositoryKey: TrimmedNonEmptyString,
  runId: PositiveInt,
  attempt: PositiveInt,
  page: Schema.optionalKey(PositiveInt),
});
export type GitHubActionsListJobsInput = typeof GitHubActionsListJobsInput.Type;

export const GitHubActionsReadJobLogInput = Schema.Struct({
  projectId: ProjectId,
  repositoryKey: TrimmedNonEmptyString,
  jobId: PositiveInt,
});
export type GitHubActionsReadJobLogInput = typeof GitHubActionsReadJobLogInput.Type;

export const GitHubActionsJobLog = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(32_000)),
  excerpt: Schema.Literals(["full", "tail", "download-limit"]),
});
export type GitHubActionsJobLog = typeof GitHubActionsJobLog.Type;

const GitHubActionsRun = Schema.Struct({
  id: PositiveInt,
  number: PositiveInt,
  attempt: PositiveInt,
  name: Schema.String,
  branch: Schema.NullOr(Schema.String),
  commit: Schema.String,
  pullRequests: Schema.Array(PositiveInt),
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  url: GitHubActionsUrl,
});
export type GitHubActionsRun = typeof GitHubActionsRun.Type;

const GitHubActionsJob = Schema.Struct({
  id: PositiveInt,
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  url: Schema.NullOr(GitHubActionsUrl),
});

export const GitHubActionsRunsPage = Schema.Struct({
  repository: TrimmedNonEmptyString,
  runs: Schema.Array(GitHubActionsRun),
  nextPage: Schema.NullOr(PositiveInt),
});
export type GitHubActionsRunsPage = typeof GitHubActionsRunsPage.Type;

export const GitHubActionsJobsPage = Schema.Struct({
  jobs: Schema.Array(GitHubActionsJob),
  nextPage: Schema.NullOr(PositiveInt),
});
export type GitHubActionsJobsPage = typeof GitHubActionsJobsPage.Type;

export class GitHubActionsReadError extends Schema.TaggedError<GitHubActionsReadError>()(
  "GitHubActionsReadError",
  {
    reason: Schema.Literals([
      "unsupported",
      "sign-in",
      "access",
      "rate-limited",
      "request",
      "log-unavailable",
    ]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}
