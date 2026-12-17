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
  "create_branch",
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
const GitCommitSha = TrimmedNonEmptyStringSchema.check(Schema.isPattern(/^[0-9a-f]{40,64}$/));
export const WorktreeName = TrimmedNonEmptyStringSchema.check(
  Schema.isMaxLength(255),
  Schema.isPattern(/^(?!\.{1,2}$)[^/\\\p{Cc}]+$/u),
);
export type WorktreeName = typeof WorktreeName.Type;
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

export const VcsPullInput = Schema.Struct({
  cwd: NonBlankString,
});
export type VcsPullInput = typeof VcsPullInput.Type;

export const GitRunStackedActionInput = Schema.Struct({
  actionId: TrimmedNonEmptyStringSchema,
  cwd: NonBlankString,
  action: GitStackedAction,
  forceWithLease: Schema.optional(Schema.Boolean),
  commitMessage: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(10_000))),
  instructions: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(10_000))),
  splitCommits: Schema.optional(Schema.Boolean),
  featureBranch: Schema.optional(Schema.Boolean),
  branchName: Schema.optional(GitRefName),
  /** The branch the user confirmed; the action fails if the checkout has moved off it. */
  expectedBranch: Schema.optional(Schema.NullOr(GitRefName)),
  filePaths: Schema.optional(Schema.Array(GitFilePath).check(Schema.isMinLength(1))),
  threadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
});
export type GitRunStackedActionInput = typeof GitRunStackedActionInput.Type;

export const GitListRewriteableCommitsInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  baseRef: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(256))),
});
export type GitListRewriteableCommitsInput = typeof GitListRewriteableCommitsInput.Type;

export const GitRewriteCommitMessagesInput = Schema.Struct({
  instructions: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(10_000))),
  cwd: TrimmedNonEmptyStringSchema,
  expectedHeadSha: GitCommitSha,
  commitShas: Schema.Array(GitCommitSha).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
export type GitRewriteCommitMessagesInput = typeof GitRewriteCommitMessagesInput.Type;

export const GitRegeneratePullRequestDescriptionInput = Schema.Struct({
  instructions: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(10_000))),
  reference: Schema.optional(GitPullRequestReference),
  cwd: TrimmedNonEmptyStringSchema,
  projectId: ProjectId,
  threadId: Schema.optional(ThreadId),
});
export type GitRegeneratePullRequestDescriptionInput =
  typeof GitRegeneratePullRequestDescriptionInput.Type;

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

export const VcsListWorktreesInput = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
});
export type VcsListWorktreesInput = typeof VcsListWorktreesInput.Type;

export const VcsExistingWorktree = Schema.Struct({
  path: TrimmedNonEmptyStringSchema,
  refName: Schema.NullOr(TrimmedNonEmptyStringSchema),
});
export type VcsExistingWorktree = typeof VcsExistingWorktree.Type;

export const VcsListWorktreesResult = Schema.Struct({
  worktrees: Schema.Array(VcsExistingWorktree),
});
export type VcsListWorktreesResult = typeof VcsListWorktreesResult.Type;

export const VcsCreateWorktreeInput = Schema.Struct({
  cwd: NonBlankString,
  refName: GitRefName,
  newRefName: Schema.optional(GitRefName),
  baseRefName: Schema.optional(GitRefName),
  path: Schema.NullOr(NonBlankString),
  worktreeName: Schema.optional(WorktreeName),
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

export const VcsCreateRefInput = Schema.Struct({
  cwd: NonBlankString,
  refName: GitRefName,
  baseRefName: Schema.optional(GitRefName),
  switchRef: Schema.optional(Schema.Boolean),
});
export type VcsCreateRefInput = typeof VcsCreateRefInput.Type;

export const VcsCreateRefResult = Schema.Struct({
  refName: GitRefName,
});
export type VcsCreateRefResult = typeof VcsCreateRefResult.Type;

export const VcsSwitchRefInput = Schema.Struct({
  cwd: NonBlankString,
  refName: GitRefName,
  requireClean: Schema.optional(Schema.Boolean),
});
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
  localStatusError: Schema.optional(Schema.String),
  isRepo: Schema.Boolean,
  sourceControlProvider: Schema.optional(SourceControlProviderInfo),
  hasPrimaryRemote: Schema.Boolean,
  isDefaultRef: Schema.Boolean,
  refName: Schema.NullOr(GitRefName),
  headSha: Schema.optional(TrimmedNonEmptyString),
  hasWorkingTreeChanges: Schema.Boolean,
  workingTree: Schema.Struct({
    // Absolute worktree root on the environment that every files[].path is
    // relative to. Absent when the server could not resolve it.
    rootPath: Schema.optional(GitFilePath),
    files: Schema.Array(
      Schema.Struct({
        path: GitFilePath,
        insertions: NonNegativeInt,
        deletions: NonNegativeInt,
      }),
    ),
    filesOmitted: Schema.optional(Schema.Boolean),
    fileCount: Schema.optional(NonNegativeInt),
    filesDigest: Schema.optional(TrimmedNonEmptyString),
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
    commitCount: Schema.optional(PositiveInt),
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

const GitRewriteableCommit = Schema.Struct({
  sha: GitCommitSha,
  shortSha: TrimmedNonEmptyStringSchema,
  subject: TrimmedNonEmptyStringSchema,
  body: Schema.String,
  authoredAt: TrimmedNonEmptyStringSchema,
  files: Schema.Array(TrimmedNonEmptyStringSchema),
});
export type GitRewriteableCommit = typeof GitRewriteableCommit.Type;

export const GitListRewriteableCommitsResult = Schema.Struct({
  branch: TrimmedNonEmptyStringSchema,
  layerBase: Schema.optional(TrimmedNonEmptyStringSchema),
  headSha: GitCommitSha,
  commits: Schema.Array(GitRewriteableCommit),
});
export type GitListRewriteableCommitsResult = typeof GitListRewriteableCommitsResult.Type;

export const GitRewriteCommitMessagesResult = Schema.Struct({
  previousHeadSha: GitCommitSha,
  headSha: GitCommitSha,
  rewrittenCount: PositiveInt,
  subjects: Schema.Array(TrimmedNonEmptyStringSchema),
});
export type GitRewriteCommitMessagesResult = typeof GitRewriteCommitMessagesResult.Type;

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
  "index_locked",
  "not_a_repository",
  "path_already_exists",
  "push_hook_failed",
  "push_rejected_by_remote",
  "push_rejected_non_fast_forward",
  "ref_name_conflict",
  "ref_not_found",
  "remote_unreachable",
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

/** Why GitManager, not the host, refused a source control action. Reported in analytics. */
export const GitManagerFailureReason = Schema.Literals([
  "branch-missing",
  "branch-not-checked-out",
  "worktree-stale",
  "head-moved",
  "detached-head",
  "head-is-base",
  "not-pushed",
  "unpushed-commits",
  "push-failed",
  "force-push-required",
  "upstream-not-recorded",
  "push-hooks-unreadable",
  "private-unsupported",
  "body-not-written",
]);
export type GitManagerFailureReason = typeof GitManagerFailureReason.Type;

export class GitManagerError extends Schema.TaggedError<GitManagerError>()("GitManagerError", {
  operation: Schema.String,
  cwd: Schema.String,
  reason: ForwardCompatibleOptional(GitManagerFailureReason),
  detail: Schema.String,
  diagnostics: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const summary = `Git manager failed in ${this.operation}: ${this.detail}`;
    return this.diagnostics ? `${summary}\n\n${this.diagnostics}` : summary;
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
  createdBranch: Schema.optional(GitRefName),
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
