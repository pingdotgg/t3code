import * as Schema from "effect/Schema";

import { GitRefName, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Uses the managed worktree folder; handoff detaches the provider, ending this turn and resuming there next run. */
export const WorktreeMcpHandoffInput = Schema.Struct({
  branch: GitRefName,
  baseRef: Schema.optional(
    GitRefName.annotate({
      description: "Default: checked-out branch.",
    }),
  ),
  startFromOrigin: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "True: fetch, start from the remote ref; check `startedFromOrigin`. Default: server setting.",
    }),
  ),
  runSetupScript: Schema.optional(
    Schema.Boolean.annotate({
      description: "Default true.",
    }),
  ),
});
export type WorktreeMcpHandoffInput = typeof WorktreeMcpHandoffInput.Type;

export const WorktreeMcpSetupScriptStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("started"),
    scriptName: TrimmedNonEmptyString,
    terminalId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    status: Schema.Literal("no-script"),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpSetupScriptStatus = typeof WorktreeMcpSetupScriptStatus.Type;

export const WorktreeMcpContinuationStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("scheduled"),
    delivery: Schema.Literals(["started", "queued", "steered", "restarted"]),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpContinuationStatus = typeof WorktreeMcpContinuationStatus.Type;

export const WorktreeMcpHandoffResult = Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
  branch: GitRefName,
  baseRef: GitRefName,
  startedFromOrigin: Schema.Boolean,
  setupScript: WorktreeMcpSetupScriptStatus,
  continuation: WorktreeMcpContinuationStatus,
  note: Schema.String,
});
export type WorktreeMcpHandoffResult = typeof WorktreeMcpHandoffResult.Type;

export const WorktreeMcpStatusResult = Schema.Struct({
  attached: Schema.Boolean,
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(GitRefName),
  projectWorkspaceRoot: TrimmedNonEmptyString,
  defaultStartFromOrigin: Schema.Boolean.annotate({
    description: "`startFromOrigin` default for `t3_worktree_handoff`.",
  }),
});
export type WorktreeMcpStatusResult = typeof WorktreeMcpStatusResult.Type;

export const WorktreeDependencyManager = Schema.Literals(["bun", "pnpm", "yarn", "npm"]);
export type WorktreeDependencyManager = typeof WorktreeDependencyManager.Type;

export const WorktreeDependencyInstallResult = Schema.Struct({
  status: Schema.Literals(["installed", "reused", "no-dependencies", "failed"]),
  worktreePath: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  manager: Schema.NullOr(WorktreeDependencyManager),
  managerSource: Schema.String,
  cacheRoute: Schema.Literals(["pkg-route", "direct"]),
  frozenLock: Schema.Boolean,
  durationMs: Schema.Number,
  exitCode: Schema.NullOr(Schema.Number),
  detail: Schema.optionalKey(Schema.String),
  outputTail: Schema.optionalKey(Schema.String),
});
export type WorktreeDependencyInstallResult = typeof WorktreeDependencyInstallResult.Type;

export const WorktreeArtifactEntry = Schema.Struct({
  kind: Schema.Literals(["dependencies", "build"]),
  path: TrimmedNonEmptyString,
});
export type WorktreeArtifactEntry = typeof WorktreeArtifactEntry.Type;

export const WorktreeWorkPreservation = Schema.Struct({
  checked: Schema.Boolean,
  preserved: Schema.Boolean,
  reasons: Schema.Array(Schema.String),
});
export type WorktreeWorkPreservation = typeof WorktreeWorkPreservation.Type;

export const WorktreeArtifactReviewResult = Schema.Struct({
  attached: Schema.Boolean,
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  artifacts: Schema.Array(WorktreeArtifactEntry),
  workPreservation: WorktreeWorkPreservation,
  reviewOffered: Schema.Boolean,
  note: Schema.String,
});
export type WorktreeArtifactReviewResult = typeof WorktreeArtifactReviewResult.Type;

export class WorktreeMcpFailure extends Schema.TaggedError<WorktreeMcpFailure>()(
  "WorktreeMcpFailure",
  {
    code: Schema.Literals([
      "capability_denied",
      "thread_not_found",
      "project_not_found",
      "already_in_worktree",
      "handoff_in_progress",
      "invalid_request",
      "operation_failed",
      "thread_credential_required",
    ]),
    message: Schema.String,
  },
) {}
