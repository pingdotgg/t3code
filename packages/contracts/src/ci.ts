import * as Schema from "effect/Schema";
import { ThreadId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CiWatchTarget = Schema.Struct({
  host: TrimmedNonEmptyString.check(Schema.isPattern(/^[a-zA-Z0-9.-]+$/u)),
  repository: TrimmedNonEmptyString.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/u)),
  kind: Schema.Literals(["run", "job"]),
  id: TrimmedNonEmptyString.check(Schema.isPattern(/^[1-9]\d*$/u)),
  attempt: Schema.optionalKey(PositiveInt),
});
export type CiWatchTarget = typeof CiWatchTarget.Type;

export const CiWatchStatus = Schema.Struct({
  kind: CiWatchTarget.fields.kind,
  id: Schema.String,
  name: Schema.String,
  url: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  sha: Schema.String,
  attempt: Schema.Number,
  finished: Schema.Boolean,
});
export type CiWatchStatus = typeof CiWatchStatus.Type;

export const CiJob = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: Schema.String,
  url: Schema.NullOr(Schema.String),
  allowFailure: Schema.Boolean,
});
export type CiJob = typeof CiJob.Type;
export const CiPipeline = Schema.Struct({
  id: Schema.String,
  sha: Schema.String,
  status: Schema.String,
  url: Schema.String,
  jobs: Schema.Array(CiJob),
  changeRequest: Schema.optionalKey(Schema.Struct({ number: Schema.Number, url: Schema.String })),
});
export type CiPipeline = typeof CiPipeline.Type;
export const CiPipelineExpectation = Schema.Struct({
  state: Schema.Literals(["expected", "not-expected", "unknown"]),
  reason: TrimmedNonEmptyString,
});
export type CiPipelineExpectation = typeof CiPipelineExpectation.Type;
export const CiActivity = Schema.Struct({
  id: Schema.String,
  cwd: Schema.String,
  host: Schema.String,
  repository: Schema.String,
  branch: Schema.String,
  localBranch: Schema.String,
  sha: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  state: Schema.Literals([
    "waiting",
    "running",
    "recovering",
    "passed",
    "failed",
    "superseded",
    "cancelled",
    "skipped",
  ]),
  label: Schema.String,
  startedAt: Schema.Number,
  updatedAt: Schema.Number,
  pipeline: Schema.NullOr(CiPipeline),
  expectation: Schema.optionalKey(CiPipelineExpectation),
  attempts: Schema.Record(Schema.String, Schema.Number),
});
export type CiActivity = typeof CiActivity.Type;

export function ciProgressJobs(jobs: ReadonlyArray<CiJob>): ReadonlyArray<CiJob> {
  return jobs.filter(
    (job) => job.status !== "created" && job.status !== "manual" && job.status !== "skipped",
  );
}

export function isCiActivityFinished(activity: Pick<CiActivity, "state">): boolean {
  return ["passed", "failed", "superseded", "cancelled", "skipped"].includes(activity.state);
}
