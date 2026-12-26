import {
  IsoDateTime,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import { TaskError } from "./tasks.ts";

export const ReleaseJobKind = Schema.Literals(["merge", "deploy"]);
export type ReleaseJobKind = typeof ReleaseJobKind.Type;

export const ReleaseJobStatus = Schema.Literals(["running", "succeeded", "failed"]);
export type ReleaseJobStatus = typeof ReleaseJobStatus.Type;

/** What a deploy really did, so a failed or skipped job never hides a build, push or install. */
export const ReleaseOutcome = Schema.Struct({
  build: Schema.Literals(["skipped", "succeeded", "failed"]),
  push: Schema.Literals(["skipped", "not_needed", "succeeded", "failed"]),
  app: Schema.Literals([
    "not_applicable",
    "needs_restart",
    "restarted",
    "restart_failed",
    "unverified",
  ]),
  installedSha: Schema.optional(Schema.NullOr(Schema.String)),
  runningSha: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ReleaseOutcome = typeof ReleaseOutcome.Type;

/** Who asked for a release; an automatic deploy skips builds that would not change anything. */
export const ReleaseTrigger = Schema.Literals(["manual", "auto"]);
export type ReleaseTrigger = typeof ReleaseTrigger.Type;

/** Independent background Merge or Deploy job running outside the coding thread. */
export const ReleaseJob = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  kind: ReleaseJobKind,
  status: ReleaseJobStatus,
  threadId: ThreadId,
  threadTitle: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(200)))),
  projectId: Schema.NullOr(ProjectId),
  projectTitle: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  branch: Schema.String.check(Schema.isMaxLength(160)),
  headSha: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  step: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  summary: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300))),
  error: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1200))),
  prUrl: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  canRestart: Schema.optional(Schema.Boolean),
  /** 1-based place in the project's deploy queue while the job waits; absent once it runs. */
  queuePosition: Schema.optional(Schema.Number),
  outcome: Schema.optional(ReleaseOutcome),
  startedAt: IsoDateTime,
  finishedAt: Schema.NullOr(IsoDateTime),
});
export type ReleaseJob = typeof ReleaseJob.Type;

export const ReleaseStartInput = Schema.Struct({
  kind: ReleaseJobKind,
  threadId: ThreadId,
  command: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(500)))),
  trigger: Schema.optional(ReleaseTrigger),
});
export type ReleaseStartInput = typeof ReleaseStartInput.Type;

export const ReleaseDismissInput = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
});
export type ReleaseDismissInput = typeof ReleaseDismissInput.Type;

export const ReleaseRestartInput = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
});
export type ReleaseRestartInput = typeof ReleaseRestartInput.Type;

export const ReleaseRestartResult = Schema.Struct({
  restarted: Schema.Boolean,
  detail: Schema.String,
});
export type ReleaseRestartResult = typeof ReleaseRestartResult.Type;

export const DeployStatusInput = Schema.Struct({
  threadId: ThreadId,
});
export type DeployStatusInput = typeof DeployStatusInput.Type;

export const DeployStatusResult = Schema.Struct({
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  projectTitle: Schema.String,
  branch: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  lastDeployedSha: Schema.NullOr(Schema.String),
  undeployedCommits: Schema.Number,
  hasDeployScript: Schema.Boolean,
  isSelfApp: Schema.Boolean,
  autoDeploy: Schema.Boolean,
  autoRestartApp: Schema.Boolean,
});
export type DeployStatusResult = typeof DeployStatusResult.Type;

export const ProjectReleasePrefsInput = Schema.Struct({
  projectId: ProjectId,
  autoDeploy: Schema.optional(Schema.Boolean),
  autoRestartApp: Schema.optional(Schema.Boolean),
});
export type ProjectReleasePrefsInput = typeof ProjectReleasePrefsInput.Type;

export const ProjectReleasePrefsResult = Schema.Struct({
  projectId: ProjectId,
  autoDeploy: Schema.Boolean,
  autoRestartApp: Schema.Boolean,
});
export type ProjectReleasePrefsResult = typeof ProjectReleasePrefsResult.Type;

export const RELEASES_RPC_NAMESPACE = "cue.releases.v1";
export const RELEASES_RPC_METHODS = {
  startRelease: `${RELEASES_RPC_NAMESPACE}.startRelease`,
  listReleases: `${RELEASES_RPC_NAMESPACE}.listReleases`,
  dismissRelease: `${RELEASES_RPC_NAMESPACE}.dismissRelease`,
  restartReleaseApp: `${RELEASES_RPC_NAMESPACE}.restartReleaseApp`,
  subscribeReleases: `${RELEASES_RPC_NAMESPACE}.subscribeReleases`,
  getDeployStatus: `${RELEASES_RPC_NAMESPACE}.getDeployStatus`,
  setProjectReleasePrefs: `${RELEASES_RPC_NAMESPACE}.setProjectReleasePrefs`,
} as const;
export const ReleasesRpcGroup = RpcGroup.make(
  Rpc.make(RELEASES_RPC_METHODS.startRelease, {
    payload: ReleaseStartInput,
    success: ReleaseJob,
    error: TaskError,
  }),
  Rpc.make(RELEASES_RPC_METHODS.listReleases, {
    payload: Schema.Struct({}),
    success: Schema.Array(ReleaseJob),
    error: TaskError,
  }),
  Rpc.make(RELEASES_RPC_METHODS.dismissRelease, {
    payload: ReleaseDismissInput,
    error: TaskError,
  }),
  Rpc.make(RELEASES_RPC_METHODS.restartReleaseApp, {
    payload: ReleaseRestartInput,
    success: ReleaseRestartResult,
    error: TaskError,
  }),
  Rpc.make(RELEASES_RPC_METHODS.subscribeReleases, {
    payload: Schema.Struct({}),
    success: Schema.Array(ReleaseJob),
    error: TaskError,
    stream: true,
  }),
  Rpc.make(RELEASES_RPC_METHODS.getDeployStatus, {
    payload: DeployStatusInput,
    success: DeployStatusResult,
    error: TaskError,
  }),
  Rpc.make(RELEASES_RPC_METHODS.setProjectReleasePrefs, {
    payload: ProjectReleasePrefsInput,
    success: ProjectReleasePrefsResult,
    error: TaskError,
  }),
);
