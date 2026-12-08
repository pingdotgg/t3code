import * as Schema from "effect/Schema";
import { EnvironmentId, ThreadId, NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ModelSelection } from "../modelSelection.ts";
import { ThreadPullRequestLink } from "../threadPullRequest.ts";

export const WORKSTREAM_MODELS = [
  { driver: "codex", model: "gpt-6-luna", label: "Luna" },
  { driver: "claudeAgent", model: "claude-haiku-5-5", label: "Haiku" },
  { driver: "antigravity", model: "gemini-4-hydrogen", label: "Hydrogen" },
] as const;

export const MTALK_WORKSTREAM_WS_METHODS = {
  mtalkWorkstreamsEvidence: "mtalk.workstreams.evidence",
  mtalkWorkstreamsDigest: "mtalk.workstreams.digest",
  mtalkWorkstreamsStatus: "mtalk.workstreams.status",
  mtalkWorkstreamsRename: "mtalk.workstreams.rename",
  mtalkWorkstreamsForget: "mtalk.workstreams.forget",
  mtalkWorkstreamsPlace: "mtalk.workstreams.place",
  mtalkWorkstreamsBriefRead: "mtalk.workstreams.brief.read",
  mtalkWorkstreamsBriefWrite: "mtalk.workstreams.brief.write",
} as const;
// Stored identities can predate the 60-character cap on newly assigned names.
export const ExistingWorkstreamName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(61),
  Schema.isPattern(/^[^\r\n]+$/),
);
export const WorkstreamName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(60),
  Schema.isPattern(/^[^\r\n]+$/),
);
export const WorkstreamRef = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
export const WorkstreamEvidence = Schema.Struct({
  ...WorkstreamRef.fields,
  launchedBy: Schema.optionalKey(WorkstreamRef),
  scheduled: Schema.Boolean,
  defaultBranch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  stepHint: Schema.optionalKey(Schema.Literals(["dive", "architect", "full-send", "babysit"])),
});
export type WorkstreamEvidence = typeof WorkstreamEvidence.Type;
export const WorkstreamDigest = Schema.Struct({
  ...WorkstreamRef.fields,
  title: Schema.String,
  messageCount: NonNegativeInt,
  latestMessageId: Schema.String,
  firstUser: Schema.String,
  lastUser: Schema.String,
  ownerMessages: Schema.Array(Schema.String),
  lastAssistant: Schema.String,
  finished: Schema.Boolean,
  state: Schema.optionalKey(Schema.String),
});
export type WorkstreamDigest = typeof WorkstreamDigest.Type;
export const WorkstreamThread = Schema.Struct({
  ...WorkstreamRef.fields,
  title: Schema.String,
  project: Schema.String,
  repository: Schema.String,
  defaultBranch: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  tags: Schema.Array(Schema.String),
  automaticEligible: Schema.optionalKey(Schema.Boolean),
  personal: Schema.Boolean,
  excluded: Schema.Boolean,
  movedAway: Schema.optionalKey(Schema.Boolean),
  scheduled: Schema.Boolean,
  settledAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  snoozed: Schema.Boolean,
  waiting: Schema.Boolean,
  reply: Schema.Boolean,
  working: Schema.Boolean,
  failed: Schema.Boolean,
  interrupted: Schema.optionalKey(Schema.Boolean),
  pendingRequestId: Schema.optionalKey(Schema.String),
  plan: Schema.Boolean,
  pullRequests: Schema.Array(ThreadPullRequestLink),
  launchedBy: Schema.optionalKey(WorkstreamRef),
  stepHint: Schema.optionalKey(WorkstreamEvidence.fields.stepHint),
  messageCount: NonNegativeInt,
  latestMessageId: Schema.String,
  finished: Schema.Boolean,
});
export type WorkstreamThread = typeof WorkstreamThread.Type;
export const WorkstreamPlacement = Schema.Struct({
  ...WorkstreamRef.fields,
  name: Schema.NullOr(ExistingWorkstreamName),
  model: Schema.String,
  recordedAt: Schema.optionalKey(Schema.Number),
  nameSet: Schema.optionalKey(Schema.String),
  reason: Schema.Literals(["rule", "model"]),
  rule: Schema.optionalKey(Schema.Literals(["launch", "pr", "branch"])),
  via: Schema.optionalKey(WorkstreamRef),
  messageCount: NonNegativeInt,
});
export type WorkstreamPlacement = typeof WorkstreamPlacement.Type;
export const WorkstreamActivity = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      messageCount: NonNegativeInt,
      latestMessageId: Schema.String,
      waiting: Schema.Boolean,
    }),
  ),
  prs: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      state: Schema.String,
      review: Schema.optionalKey(Schema.NullOr(Schema.String)),
      checks: Schema.optionalKey(Schema.NullOr(Schema.String)),
      draft: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    }),
  ),
});
export type WorkstreamActivity = typeof WorkstreamActivity.Type;
export const WorkstreamBrief = Schema.Struct({
  name: ExistingWorkstreamName,
  goal: Schema.String,
  where: Schema.String,
  nextStep: Schema.String,
  replies: Schema.Array(
    Schema.Struct({ ...WorkstreamRef.fields, suggestions: Schema.Array(Schema.String) }),
  ),
  model: Schema.String,
  writtenAt: Schema.Number,
  activity: WorkstreamActivity,
});
export type WorkstreamBrief = typeof WorkstreamBrief.Type;
export const WorkstreamBriefWriteResult = Schema.Struct({
  brief: Schema.NullOr(WorkstreamBrief),
  written: Schema.Boolean,
});
export type WorkstreamBriefWriteResult = typeof WorkstreamBriefWriteResult.Type;
export const WorkstreamStatus = Schema.Struct({
  accounts: Schema.Array(Schema.String),
  state: Schema.Literals(["ready", "paused", "unconfigured"]),
  selection: Schema.NullOr(ModelSelection),
  model: Schema.NullOr(Schema.String),
  unavailableUntil: Schema.NullOr(Schema.String),
  placements: Schema.Array(WorkstreamPlacement),
});
export type WorkstreamStatus = typeof WorkstreamStatus.Type;
export const WorkstreamPlaceInput = Schema.Struct({
  threads: Schema.Array(WorkstreamThread),
  accounts: Schema.Array(Schema.String),
  digests: Schema.Array(WorkstreamDigest),
});
export type WorkstreamPlaceInput = typeof WorkstreamPlaceInput.Type;
export const WorkstreamBriefWriteInput = Schema.Struct({
  name: ExistingWorkstreamName,
  activity: WorkstreamActivity,
  digests: Schema.Array(WorkstreamDigest),
  prs: Schema.Array(ThreadPullRequestLink),
  refresh: Schema.Boolean,
  unavailable: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...WorkstreamRef.fields, title: Schema.String })),
  ),
});
export type WorkstreamBriefWriteInput = typeof WorkstreamBriefWriteInput.Type;
export class WorkstreamError extends Schema.TaggedError<WorkstreamError>()("WorkstreamError", {
  stage: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return "Workstreams could not complete the operation.";
  }
}

export const WorkstreamPlaceResult = Schema.Struct({
  placements: Schema.Array(WorkstreamPlacement),
  ran: Schema.Boolean,
  nextAt: Schema.optionalKey(Schema.Number),
});
export type WorkstreamPlaceResult = typeof WorkstreamPlaceResult.Type;
export const WorkstreamBriefReadResult = Schema.Struct({
  brief: Schema.NullOr(WorkstreamBrief),
  goal: Schema.NullOr(Schema.String),
});
export type WorkstreamBriefReadResult = typeof WorkstreamBriefReadResult.Type;
