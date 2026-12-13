import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  GitRefName,
  ForwardCompatibleOptional,
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { SourceControlProviderError, SourceControlProviderInfo } from "./sourceControl.ts";
import { VcsDriverKind } from "./vcs.ts";

const TrimmedNonEmptyStringSchema = TrimmedNonEmptyString;
const GitFilePath = Schema.String.check(Schema.isNonEmpty());
const GIT_LIST_BRANCHES_MAX_LIMIT = 200;

export const GitStackedAction = Schema.Literals([
  "commit",
  "push",
  "create_pr",
  "commit_push",
  "commit_push_pr",
]);
export type GitStackedAction = typeof GitStackedAction.Type;
export const GitActionProgressPhase = Schema.Literals(["branch", "commit", "push", "pr"]);
export type GitActionProgressPhase = typeof GitActionProgressPhase.Type;
export const GitActionProgressKind = Schema.Literals([
  "action_started",
  "phase_started",
  "hook_started",
  "hook_output",
  "hook_finished",
  "action_finished",
  "action_failed",
]);
export type GitActionProgressKind = typeof GitActionProgressKind.Type;
export const GitActionProgressStream = Schema.Literals(["stdout", "stderr"]);
export type GitActionProgressStream = typeof GitActionProgressStream.Type;
const GitCommitStepStatus = Schema.Literals([
  "created",
  "skipped_no_changes",
  "skipped_not_requested",
]);
const GitPushStepStatus = Schema.Literals([
  "pushed",
  "skipped_not_requested",
  "skipped_up_to_date",
]);
const GitBranchStepStatus = Schema.Literals(["created", "skipped_not_requested"]);
const GitPrStepStatus = Schema.Literals(["created", "opened_existing", "skipped_not_requested"]);
const VcsStatusChangeRequestState = Schema.Literals(["open", "closed", "merged"]);
const GitPullRequestReference = TrimmedNonEmptyStringSchema;
const GitPullRequestState = Schema.Literals(["open", "closed", "merged"]);
const GitPreparePullRequestThreadMode = Schema.Literals(["local", "worktree"]);
export const GitRunStackedActionToastRunAction = Schema.Struct({
  kind: GitStackedAction,
});
export type GitRunStackedActionToastRunAction = typeof GitRunStackedActionToastRunAction.Type;
const GitRunStackedActionToastCta = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("none"),
  }),
  Schema.Struct({
    kind: Schema.Literal("open_pr"),
    label: TrimmedNonEmptyStringSchema,
    url: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("run_action"),
    label: TrimmedNonEmptyStringSchema,
    action: GitRunStackedActionToastRunAction,
  }),
]);
export type GitRunStackedActionToastCta = typeof GitRunStackedActionToastCta.Type;
const GitRunStackedActionToast = Schema.Struct({
  title: TrimmedNonEmptyStringSchema,
  description: Schema.optional(TrimmedNonEmptyStringSchema),
  cta: GitRunStackedActionToastCta,
});
export type GitRunStackedActionToast = typeof GitRunStackedActionToast.Type;

export const VcsRef = Schema.Struct({
  name: GitRefName,
  isRemote: Schema.optional(Schema.Boolean),
  remoteName: Schema.optional(GitRefName),
  // Full Git ref, for example refs/remotes/origin/feature.
  upstreamRef: Schema.optional(GitRefName),
  current: Schema.Boolean,
  isDefault: Schema.Boolean,
  worktreePath: NonBlankString.pipe(Schema.NullOr),
});
export type VcsRef = typeof VcsRef.Type;

const VcsWorktree = Schema.Struct({
  path: NonBlankString,
  refName: GitRefName,
});
const GitResolvedPullRequest = Schema.Struct({
  number: PositiveInt,
  title: TrimmedNonEmptyStringSchema,
  url: Schema.String,
  baseBranch: GitRefName,
  headBranch: GitRefName,
  state: GitPullRequestState,
});
export type GitResolvedPullRequest = typeof GitResolvedPullRequest.Type;

export const VcsStatusInput = Schema.Struct({
  cwd: NonBlankString,
});
export type VcsStatusInput = typeof VcsStatusInput.Type;

export const VcsBranchStatus = Schema.Struct({
  refName: Schema.NullOr(Schema.String),
  /** Absent from older servers, where a removed checkout looks like a detached HEAD. */
  isRepo: Schema.optional(Schema.Boolean),
});
export type VcsBranchStatus = typeof VcsBranchStatus.Type;

export const VcsStatusSubscriptionInput = Schema.Struct({
  ...VcsStatusInput.fields,
  /** Passive observers receive cached remote status without retaining its refresh loop. */
  includeRemote: Schema.optional(Schema.Boolean),
  /** Omit `workingTree.files` from stream payloads; summary counts and digest remain. */
  omitWorkingTreeFiles: Schema.optional(Schema.Boolean),
});
export type VcsStatusSubscriptionInput = typeof VcsStatusSubscriptionInput.Type;

const CommitObjectId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));

export const VcsPullInput = Schema.Struct({
  cwd: NonBlankString,
  expectedBranch: Schema.optionalKey(GitRefName),
  expectedUpstream: Schema.optionalKey(GitRefName),
  expectedHead: Schema.optionalKey(CommitObjectId),
});
export type VcsPullInput = typeof VcsPullInput.Type;

const CommitPaths = Schema.Array(GitFilePath).check(Schema.isMinLength(1));
const GitReviewVersion = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const GitCommitFile = Schema.Struct({
  path: GitFilePath,
  version: GitReviewVersion,
  /** A checked commit must acknowledge a staged version different from both HEAD and disk. */
  replacesStaged: Schema.optionalKey(Schema.Boolean),
});
export const GitCommitFiles = Schema.Array(GitCommitFile);
export type GitCommitFiles = typeof GitCommitFiles.Type;
const ReviewedCommitPaths = [
  Schema.Struct({ reviewed: GitCommitFiles.check(Schema.isMinLength(1)) }),
  Schema.Struct({ staged: GitCommitFiles.check(Schema.isMinLength(1)) }),
] as const;

export const GitPreviewPushInput = Schema.Struct({
  cwd: NonBlankString,
  featureBranch: Schema.optional(Schema.Boolean),
  featureBranchName: Schema.optional(GitRefName),
  commitMessage: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(10_000))),
  includeSubjects: Schema.optionalKey(Schema.Boolean),
  /** Request a single suggestion for an explicit selection before approving a new branch. */
  generateFor: Schema.optionalKey(
    Schema.Struct({
      expectedBranch: GitRefName,
      filePaths: Schema.Union(ReviewedCommitPaths),
      projectId: Schema.optionalKey(ProjectId),
    }),
  ),
});
export type GitPreviewPushInput = typeof GitPreviewPushInput.Type;
export const GitPushPreview = Schema.Struct({
  branch: GitRefName,
  remoteName: GitRefName,
  branchName: GitRefName,
  /** From the push destination's saved remote HEAD, when its fetch and push URLs agree. */
  isDefaultBranch: Schema.optionalKey(Schema.Boolean),
  head: Schema.NullOr(CommitObjectId),
  version: GitReviewVersion,
  generatedMessage: Schema.optionalKey(
    TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(10_000)),
  ),
  /** The local tracking ref may be absent or describe a different push URL. */
  outgoingCount: Schema.NullOr(NonNegativeInt),
  commits: Schema.Array(Schema.Struct({ sha: CommitObjectId, subject: Schema.String })),
});
export type GitPushPreview = typeof GitPushPreview.Type;

export const GitGetCommitFilesInput = Schema.Struct({
  cwd: NonBlankString,
  filePaths: Schema.Union([CommitPaths, Schema.Struct({ staged: CommitPaths })]),
  /** True shows the proposed commit. "staged" shows the same paths in the original index. */
  includePatch: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal("staged")])),
  /** Request a larger preview of one file after a truncated response. */
  expandPatch: Schema.optionalKey(Schema.Literal(true)),
});
export type GitGetCommitFilesInput = typeof GitGetCommitFilesInput.Type;
export const GitGetCommitFilesResult = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      ...GitCommitFile.fields,
      /** Only for a single working patch when the index matches HEAD or the disk copy. */
      stagingAction: Schema.optionalKey(Schema.Literals(["stage", "unstage"])),
      insertions: Schema.optionalKey(NonNegativeInt),
      deletions: Schema.optionalKey(NonNegativeInt),
    }),
  ),
  patch: Schema.optionalKey(Schema.String),
  truncated: Schema.optionalKey(Schema.Boolean),
  canExpandPatch: Schema.optionalKey(Schema.Literal(true)),
});
export type GitGetCommitFilesResult = typeof GitGetCommitFilesResult.Type;

export const GitSetFileStagedInput = Schema.Struct({
  cwd: NonBlankString,
  expectedBranch: GitRefName,
  path: GitFilePath,
  version: GitReviewVersion,
  staged: Schema.Boolean,
});
export type GitSetFileStagedInput = typeof GitSetFileStagedInput.Type;

export const GitRunStackedActionInput = Schema.Struct({
  actionId: TrimmedNonEmptyStringSchema,
  cwd: NonBlankString,
  action: GitStackedAction,
  commitMessage: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(10_000))),
  featureBranch: Schema.optional(Schema.Boolean),
  featureBranchName: Schema.optional(GitRefName),
  /** A detached checkout must still be detached at the commit the user confirmed. */
  expectedBranch: Schema.optional(
    Schema.Union([GitRefName, Schema.Struct({ detachedAt: CommitObjectId })]),
  ),
  /** Binds the approved history, branch and resolved remote before commit and again before push. */
  expectedPush: Schema.optionalKey(GitReviewVersion),
  // Older hosts must reject a checked commit instead of ignoring its versions.
  filePaths: Schema.optional(Schema.Union([CommitPaths, ...ReviewedCommitPaths])),
  /** Permit finishing a merge, cherry-pick or revert only within the listed files. */
  allFilesListed: Schema.optionalKey(Schema.Boolean),
  threadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
}).check(
  Schema.makeFilter((input) =>
    input.allFilesListed && !input.filePaths ? "List the reviewed files before committing." : true,
  ),
);
export type GitRunStackedActionInput = typeof GitRunStackedActionInput.Type;

export const VcsListRefsInput = Schema.Struct({
  cwd: NonBlankString,
  query: Schema.optional(GitRefName.check(Schema.isMaxLength(4_096))),
  cursor: Schema.optional(NonNegativeInt),
  includeMatchingRemoteRefs: Schema.optional(Schema.Boolean),
  refKind: Schema.optional(Schema.Literals(["all", "local", "remote"])),
  refresh: Schema.optional(Schema.Boolean),
  limit: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(GIT_LIST_BRANCHES_MAX_LIMIT)),
  ),
});
export type VcsListRefsInput = typeof VcsListRefsInput.Type;

export const VcsCreateWorktreeInput = Schema.Struct({
  cwd: NonBlankString,
  refName: GitRefName,
  newRefName: Schema.optional(GitRefName),
  baseRefName: Schema.optional(GitRefName),
  path: Schema.NullOr(NonBlankString),
});
export type VcsCreateWorktreeInput = typeof VcsCreateWorktreeInput.Type;

export const GitPullRequestRefInput = Schema.Struct({
  cwd: NonBlankString,
  reference: GitPullRequestReference,
});
export type GitPullRequestRefInput = typeof GitPullRequestRefInput.Type;

export const GitPreparePullRequestThreadInput = Schema.Struct({
  cwd: NonBlankString,
  reference: GitPullRequestReference,
  mode: GitPreparePullRequestThreadMode,
  threadId: Schema.optional(ThreadId),
});
export type GitPreparePullRequestThreadInput = typeof GitPreparePullRequestThreadInput.Type;

export const VcsRemoveWorktreeInput = Schema.Struct({
  cwd: NonBlankString,
  path: NonBlankString,
  force: Schema.optional(Schema.Boolean),
});
export type VcsRemoveWorktreeInput = typeof VcsRemoveWorktreeInput.Type;

const VcsRefChange = {
  cwd: NonBlankString,
  refName: GitRefName,
  expectedCheckout: Schema.optionalKey(
    Schema.Struct({
      refName: Schema.NullOr(GitRefName),
      head: Schema.NullOr(CommitObjectId),
    }),
  ),
};

export const VcsCreateRefInput = Schema.Struct({
  ...VcsRefChange,
  switchRef: Schema.optional(Schema.Boolean),
});
export type VcsCreateRefInput = typeof VcsCreateRefInput.Type;

export const VcsCreateRefResult = Schema.Struct({
  refName: GitRefName,
});
export type VcsCreateRefResult = typeof VcsCreateRefResult.Type;

export const VcsSwitchRefInput = Schema.Struct(VcsRefChange);
export type VcsSwitchRefInput = typeof VcsSwitchRefInput.Type;

export const VcsInitInput = Schema.Struct({
  cwd: NonBlankString,
  kind: Schema.optional(VcsDriverKind),
});
export type VcsInitInput = typeof VcsInitInput.Type;

const VcsStatusChangeRequest = Schema.Struct({
  number: PositiveInt,
  title: TrimmedNonEmptyStringSchema,
  url: Schema.String,
  baseRef: GitRefName,
  headRef: GitRefName,
  state: VcsStatusChangeRequestState,
  isDraft: Schema.optional(Schema.Boolean),
  updatedAt: Schema.optional(Schema.NullOr(Schema.String)),
});

const VcsStatusLocalShape = {
  isRepo: Schema.Boolean,
  sourceControlProvider: Schema.optional(SourceControlProviderInfo),
  hasPrimaryRemote: Schema.Boolean,
  isDefaultRef: Schema.Boolean,
  refName: Schema.NullOr(GitRefName),
  hasWorkingTreeChanges: Schema.Boolean,
  workingTree: Schema.Struct({
    // Absolute worktree root on the environment that every files[].path is
    // relative to. Absent when the server could not resolve it.
    rootPath: Schema.optional(GitFilePath),
    /** Null on an unborn branch. Hosts that cannot check ref changes omit this field. */
    head: Schema.optionalKey(Schema.NullOr(CommitObjectId)),
    detachedAt: Schema.optionalKey(CommitObjectId),
    /** A reviewed action stopped before pushing this commit on the current checkout. */
    heldCommit: Schema.optionalKey(CommitObjectId),
    files: Schema.Array(
      Schema.Struct({
        path: GitFilePath,
        insertions: NonNegativeInt,
        deletions: NonNegativeInt,
        /** There is a staged patch but no net working-tree patch for this path. */
        indexOnly: Schema.optionalKey(Schema.Boolean),
        /** Whether this staged path also has unstaged edits on disk. */
        staging: Schema.optionalKey(Schema.Literals(["staged", "mixed"])),
      }),
    ),
    filesOmitted: Schema.optional(Schema.Boolean),
    fileCount: Schema.optional(NonNegativeInt),
    filesDigest: Schema.optional(TrimmedNonEmptyString),
    /** Present while the index differs from HEAD, even when working file counts stay the same. */
    stagedDigest: Schema.optionalKey(TrimmedNonEmptyString),
    insertions: NonNegativeInt,
    deletions: NonNegativeInt,
  }),
  branchChanges: Schema.optional(
    Schema.Struct({
      baseRef: Schema.NullOr(GitRefName),
      insertions: NonNegativeInt,
      deletions: NonNegativeInt,
    }),
  ),
};

const VcsStatusRemoteShape = {
  hasUpstream: Schema.Boolean,
  upstreamRef: Schema.optionalKey(GitRefName),
  aheadCount: NonNegativeInt,
  behindCount: NonNegativeInt,
  aheadOfDefaultCount: Schema.optional(NonNegativeInt),
  pr: Schema.NullOr(VcsStatusChangeRequest),
  // Changes when the server sees the repository's refs move, including by a background fetch.
  refsRevision: Schema.optional(NonNegativeInt),
};

export const VcsStatusLocalResult = Schema.Struct(VcsStatusLocalShape);
export type VcsStatusLocalResult = typeof VcsStatusLocalResult.Type;

export const VcsStatusRemoteResult = Schema.Struct(VcsStatusRemoteShape);
export type VcsStatusRemoteResult = typeof VcsStatusRemoteResult.Type;

export const VcsStatusResult = Schema.Struct({
  ...VcsStatusLocalShape,
  ...VcsStatusRemoteShape,
});
export type VcsStatusResult = typeof VcsStatusResult.Type;

export const VcsRefreshStatusResult = Schema.Struct({
  ...VcsStatusResult.fields,
  // Digest of the repository's refs after the refresh; absent when they could not be read.
  refsDigest: Schema.optional(TrimmedNonEmptyString),
});
export type VcsRefreshStatusResult = typeof VcsRefreshStatusResult.Type;

const VcsRefreshStatusOmittedResult = Schema.Struct({
  omitted: Schema.Literal(true),
  refsDigest: Schema.optional(TrimmedNonEmptyString),
});

export const VcsRefreshStatusResponse = Schema.Union([
  VcsRefreshStatusResult,
  VcsRefreshStatusOmittedResult,
]);
export type VcsRefreshStatusResponse = typeof VcsRefreshStatusResponse.Type;

export const VcsStatusStreamEvent = Schema.Union([
  Schema.TaggedStruct("snapshot", {
    local: VcsStatusLocalResult,
    remote: Schema.NullOr(VcsStatusRemoteResult),
  }),
  Schema.TaggedStruct("localUpdated", {
    local: VcsStatusLocalResult,
  }),
  Schema.TaggedStruct("remoteUpdated", {
    remote: Schema.NullOr(VcsStatusRemoteResult),
  }),
]);
export type VcsStatusStreamEvent = typeof VcsStatusStreamEvent.Type;

export const VcsListRefsResult = Schema.Struct({
  isAtRepositoryRoot: Schema.optional(Schema.Boolean),
  refs: Schema.Array(VcsRef),
  isRepo: Schema.Boolean,
  hasPrimaryRemote: Schema.Boolean,
  nextCursor: NonNegativeInt.pipe(Schema.NullOr),
  totalCount: NonNegativeInt,
});
export type VcsListRefsResult = typeof VcsListRefsResult.Type;

export const VcsCreateWorktreeResult = Schema.Struct({
  worktree: VcsWorktree,
});
export type VcsCreateWorktreeResult = typeof VcsCreateWorktreeResult.Type;

export const GitResolvePullRequestResult = Schema.Struct({
  pullRequest: GitResolvedPullRequest,
});
export type GitResolvePullRequestResult = typeof GitResolvePullRequestResult.Type;

export const GitPreparePullRequestThreadResult = Schema.Struct({
  pullRequest: GitResolvedPullRequest,
  branch: GitRefName,
  worktreePath: NonBlankString.pipe(Schema.NullOr),
  /** False when local commits or edits prevented a reused worktree from reaching the PR head. */
  isOnPullRequestHead: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
});
export type GitPreparePullRequestThreadResult = typeof GitPreparePullRequestThreadResult.Type;

export const VcsSwitchRefResult = Schema.Struct({
  refName: Schema.NullOr(GitRefName),
});
export type VcsSwitchRefResult = typeof VcsSwitchRefResult.Type;

export const GitRunStackedActionResult = Schema.Struct({
  action: GitStackedAction,
  branch: Schema.Struct({
    status: GitBranchStepStatus,
    name: Schema.optional(GitRefName),
  }),
  commit: Schema.Struct({
    status: GitCommitStepStatus,
    commitSha: Schema.optional(TrimmedNonEmptyStringSchema),
    subject: Schema.optional(TrimmedNonEmptyStringSchema),
  }),
  push: Schema.Struct({
    status: GitPushStepStatus,
    branch: Schema.optional(GitRefName),
    upstreamBranch: Schema.optional(GitRefName),
    setUpstream: Schema.optional(Schema.Boolean),
  }),
  pr: Schema.Struct({
    status: GitPrStepStatus,
    url: Schema.optional(Schema.String),
    number: Schema.optional(PositiveInt),
    baseBranch: Schema.optional(GitRefName),
    headBranch: Schema.optional(GitRefName),
    title: Schema.optional(TrimmedNonEmptyStringSchema),
  }),
  toast: GitRunStackedActionToast,
});
export type GitRunStackedActionResult = typeof GitRunStackedActionResult.Type;

export const VcsPullResult = Schema.Struct({
  status: Schema.Literals(["pulled", "skipped_up_to_date"]),
  refName: GitRefName,
  upstreamRef: GitRefName.pipe(Schema.NullOr),
});
export type VcsPullResult = typeof VcsPullResult.Type;

// Git stderr can echo credentials from argv and remote URLs. Only a fixed
// reason reaches the error and its diagnostic suffix; newer, unknown reasons
// decode as absent through GitCommandError.
export const GitCommandFailureReason = Schema.Literals([
  "authentication_failed",
  "branch_already_exists",
  "branch_checked_out_in_worktree",
  "config_locked",
  "host_key_unverified",
  "not_a_repository",
  "path_already_exists",
  "push_changed",
  "push_rejected_by_remote",
  "push_rejected_non_fast_forward",
  "ref_name_conflict",
  "ref_not_found",
  "remote_unreachable",
  "selection_changed",
  "tag_would_be_clobbered",
]);
export type GitCommandFailureReason = typeof GitCommandFailureReason.Type;

export class GitCommandError extends Schema.TaggedError<GitCommandError>()("GitCommandError", {
  operation: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  argumentCount: Schema.optional(Schema.Number),
  exitCode: Schema.optional(Schema.Number),
  stdoutLength: Schema.optional(Schema.Number),
  stderrLength: Schema.optional(Schema.Number),
  outputLength: Schema.optional(Schema.Number),
  reason: ForwardCompatibleOptional(GitCommandFailureReason),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const reason = this.reason === undefined ? "" : ` (${this.reason})`;
    return `Git command failed in ${this.operation} (${this.cwd}): ${this.detail}${reason}`;
  }
}

export class TextGenerationError extends Schema.TaggedError<TextGenerationError>()(
  "TextGenerationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Text generation failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitManagerError extends Schema.TaggedError<GitManagerError>()("GitManagerError", {
  operation: Schema.String,
  cwd: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Git manager failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitPullRequestMaterializationError extends Schema.TaggedError<GitPullRequestMaterializationError>()(
  "GitPullRequestMaterializationError",
  {
    cwd: NonBlankString,
    pullRequestNumber: PositiveInt,
    headRepository: Schema.NullOr(TrimmedNonEmptyStringSchema),
    headBranch: GitRefName,
    localBranch: GitRefName,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to materialize pull request #${this.pullRequestNumber} branch ${this.headBranch} as ${this.localBranch}.`;
  }
}

export const GitManagerServiceError = Schema.Union([
  GitManagerError,
  GitPullRequestMaterializationError,
  GitCommandError,
  SourceControlProviderError,
  TextGenerationError,
]);
export type GitManagerServiceError = typeof GitManagerServiceError.Type;

const GitActionProgressBase = Schema.Struct({
  actionId: TrimmedNonEmptyStringSchema,
  cwd: NonBlankString,
  action: GitStackedAction,
});

const GitActionStartedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("action_started"),
  phases: Schema.Array(GitActionProgressPhase),
});
const GitActionPhaseStartedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("phase_started"),
  phase: GitActionProgressPhase,
  label: TrimmedNonEmptyStringSchema,
});
const GitActionHookStartedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("hook_started"),
  hookName: TrimmedNonEmptyStringSchema,
});
const GitActionHookOutputEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("hook_output"),
  hookName: Schema.NullOr(TrimmedNonEmptyStringSchema),
  stream: GitActionProgressStream,
  text: TrimmedNonEmptyStringSchema,
});
const GitActionHookFinishedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("hook_finished"),
  hookName: TrimmedNonEmptyStringSchema,
  exitCode: Schema.NullOr(Schema.Int),
  durationMs: Schema.NullOr(NonNegativeInt),
});
const GitActionFinishedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("action_finished"),
  result: GitRunStackedActionResult,
});
const GitActionFailedEvent = Schema.Struct({
  ...GitActionProgressBase.fields,
  kind: Schema.Literal("action_failed"),
  phase: Schema.NullOr(GitActionProgressPhase),
  message: TrimmedNonEmptyStringSchema,
  createdBranch: Schema.optional(GitRefName),
  createdCommit: Schema.optionalKey(CommitObjectId),
});

export const GitActionProgressEvent = Schema.Union([
  GitActionStartedEvent,
  GitActionPhaseStartedEvent,
  GitActionHookStartedEvent,
  GitActionHookOutputEvent,
  GitActionHookFinishedEvent,
  GitActionFinishedEvent,
  GitActionFailedEvent,
]);
export type GitActionProgressEvent = typeof GitActionProgressEvent.Type;
