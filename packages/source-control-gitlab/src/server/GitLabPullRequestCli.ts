import { removeAgentCredits } from "@t3tools/source-control-core/server/mergeMessage";
import { isCommitSha } from "@t3tools/source-control-core/server/pullRequestUtils";
import {
  diffFileSection,
  truncateLongDiffLines,
} from "@t3tools/source-control-core/server/diffFileRevisions";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  resolvePullRequestAuthorFilter,
  type PullRequestAction,
  type PullRequestActor,
  type PullRequestReferenceCandidate,
  type PullRequestReferenceSigil,
  type PullRequestCheck,
  type PullRequestComment,
  type PullRequestCommit,
  type PullRequestInvolvement,
  type PullRequestLabel,
  type PullRequestLabelCandidateList,
  type PullRequestListFilters,
  type PullRequestListState,
  type PullRequestMergeMethod,
  type PullRequestMergeQueueEntry,
  type PullRequestOmittedFileStat,
  type PullRequestReaction,
  type PullRequestReactionContent,
  type PullRequestReviewCommentDraft,
  type PullRequestReviewPosition,
  type PullRequestConversationThread,
  type PullRequestReviewVerdict,
  type PullRequestReviewerCandidateList,
} from "@t3tools/contracts/pullRequest";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";

import * as GitLabCli from "./GitLabCli.ts";
import {
  AWARD_EMOJI_GRAPHQL_QUERY,
  PIPELINE_STAGES_GRAPHQL_QUERY,
  decodeAwardEmojiJson,
  decodeBranchJson,
  decodeCommitDiffRefsJson,
  decodeCommitsJson,
  decodeDiffRefsJson,
  decodeRevertTargetJson,
  decodeDiscussionsJson,
  decodeMaintainerEditsPermissionJson,
  decodeLabelNameJson,
  decodeLabelPermissionJson,
  decodeMergeMessagesJson,
  decodeMergeRequestDetailJson,
  decodeMergeRequestDiffsJson,
  decodeMergeRequestChangesJson,
  decodeGraphqlListSupportJson,
  decodeMergeRequestGraphqlListJson,
  decodeMergeRequestListJson,
  decodeMergeRequestFileStatsJson,
  decodeMergeRequestWatchFingerprintJson,
  decodeMergeRequestStatsJson,
  decodeMutationErrorsJson,
  decodeNotesJson,
  decodeOwnAwardIdJson,
  decodePipelineStageChecksJson,
  decodeMergeTrainEntryJson,
  decodeProjectMergeCapabilitiesJson,
  decodeProjectLabelsJson,
  decodeProjectUsersJson,
  decodeReferenceCandidatesJson,
  decodeRepositoryBlobsJson,
  decodeListStatesJson,
  decodeSourceBranchJson,
  decodeTriggerJobChecksJson,
  decodeViewerJson,
  gitLabAwardName,
  MAINTAINER_EDITS_PERMISSION_GRAPHQL_QUERY,
  LABEL_PERMISSION_GRAPHQL_QUERY,
  MERGE_MESSAGES_GRAPHQL_QUERY,
  MERGE_REQUEST_FILE_STATS_GRAPHQL_QUERY,
  MERGE_REQUEST_WATCH_FINGERPRINT_GRAPHQL_QUERY,
  MERGE_REQUEST_STATS_GRAPHQL_QUERY,
  REPOSITORY_BLOBS_GRAPHQL_QUERY,
  LIST_ITEM_GRAPHQL_FIELDS,
  LIST_STATES_GRAPHQL_QUERY,
  SERVER_VERSION_GRAPHQL_QUERY,
  SOURCE_BRANCH_GRAPHQL_QUERY,
  type GitLabDiffRefs,
  type GitLabAwardEmojiPage,
  type GitLabMergeRequestDetail,
  type GitLabMergeRequestListItem,
  type GitLabMergeRequestListState,
  type GitLabProjectMergeCapabilities,
  type GitLabProjectUsers,
} from "./gitLabMergeRequestJson.ts";
import {
  type ProviderCheck,
  type ProviderCheckLog,
  type ProviderCheckReference,
  type ProviderCheckRerun,
  type ProviderChangeRequestSummary,
  type ProviderChangeRequestWatchFingerprint,
  type ProviderFileStats,
  type ProviderListCursor,
  type ProviderRepositoryRef,
  tailLogLines,
} from "@t3tools/source-control-core/server/PullRequestProvider";

export class GitLabMergeRequestReadError extends Schema.TaggedError<GitLabMergeRequestReadError>()(
  "GitLabMergeRequestReadError",
  {
    command: Schema.Literal("glab"),
    cwd: Schema.String,
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  get detail(): string {
    return `GitLab CLI returned an unreadable ${this.operation} response.`;
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabViewerUnavailableError extends Schema.TaggedError<GitLabViewerUnavailableError>()(
  "GitLabViewerUnavailableError",
  {
    command: Schema.Literal("glab"),
    cwd: Schema.String,
  },
) {
  get detail(): string {
    return "GitLab CLI returned no username for the authenticated account.";
  }

  override get message(): string {
    return `GitLab CLI failed in getViewerUsername: ${this.detail}`;
  }
}

export class GitLabDiffRefsUnavailableError extends Schema.TaggedError<GitLabDiffRefsUnavailableError>()(
  "GitLabDiffRefsUnavailableError",
  {
    command: Schema.Literal("glab"),
    cwd: Schema.String,
    number: Schema.Int,
  },
) {
  get detail(): string {
    return "The merge request reported no diff revisions.";
  }

  override get message(): string {
    return `GitLab CLI failed in getDiffRefs: ${this.detail}`;
  }
}

export class GitLabRevertUnavailableError extends Schema.TaggedError<GitLabRevertUnavailableError>()(
  "GitLabRevertUnavailableError",
  {
    command: Schema.Literal("glab"),
    cwd: Schema.String,
    number: Schema.Int,
    reason: Schema.Literals(["not-merged", "several-commits"]),
  },
) {
  get detail(): string {
    return this.reason === "not-merged"
      ? "Only a merged merge request can be reverted."
      : "This merge request landed as several commits, so there is no single commit to revert.";
  }

  override get message(): string {
    return `GitLab CLI failed in runMergeRequestAction: ${this.detail}`;
  }
}

export class GitLabDiffCursorError extends Schema.TaggedError<GitLabDiffCursorError>()(
  "GitLabDiffCursorError",
  {
    command: Schema.Literal("glab"),
    cwd: Schema.String,
  },
) {
  get detail(): string {
    return "The diff cursor was not one this merge request handed out.";
  }

  override get message(): string {
    return `GitLab CLI failed in getMergeRequestDiff: ${this.detail}`;
  }
}

export class GitLabDiffCommitError extends Schema.TaggedError<GitLabDiffCommitError>()(
  "GitLabDiffCommitError",
  {
    command: Schema.Literal("glab"),
    cwd: Schema.String,
  },
) {
  get detail(): string {
    return "The named commit was not a commit sha.";
  }

  override get message(): string {
    return `GitLab CLI failed in getMergeRequestDiff: ${this.detail}`;
  }
}

export class GitLabDiffCommitParentUnavailableError extends Schema.TaggedError<GitLabDiffCommitParentUnavailableError>()(
  "GitLabDiffCommitParentUnavailableError",
  {
    command: Schema.Literal("glab"),
    cwd: Schema.String,
    commit: Schema.String,
  },
) {
  get detail(): string {
    return `Commit ${this.commit} reported no parent revision.`;
  }

  override get message(): string {
    return `GitLab CLI failed in getMergeRequestDiffFileContents: ${this.detail}`;
  }
}

export class GitLabDiffFileContentsUnavailableError extends Schema.TaggedError<GitLabDiffFileContentsUnavailableError>()(
  "GitLabDiffFileContentsUnavailableError",
  {
    command: Schema.Literal("glab"),
    cwd: Schema.String,
    path: Schema.String,
    reason: Schema.Literals(["oversized", "binary"]),
  },
) {
  get detail(): string {
    return this.reason === "oversized"
      ? `The diff file '${this.path}' exceeds the 1 MB expansion limit.`
      : `The diff file '${this.path}' is binary.`;
  }

  override get message(): string {
    return `GitLab CLI failed in getMergeRequestDiffFileContents: ${this.detail}`;
  }
}

export class GitLabMutationRefusedError extends Schema.TaggedError<GitLabMutationRefusedError>()(
  "GitLabMutationRefusedError",
  {
    command: Schema.Literal("glab"),
    cwd: Schema.String,
    operation: Schema.String,
    reasons: Schema.Array(Schema.String),
  },
) {
  get detail(): string {
    return `GitLab refused it: ${this.reasons.join("; ")}`;
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

const SET_SELF_AS_REVIEWER_MUTATION = `mutation($projectPath: ID!, $iid: String!, $reviewers: [String!]!) {
  mergeRequestSetReviewers(
    input: { projectPath: $projectPath, iid: $iid, reviewerUsernames: $reviewers, operationMode: APPEND }
  ) { errors }
}`;

const REQUEST_CHANGES_MUTATION = `mutation($projectPath: ID!, $iid: String!) {
  mergeRequestRequestChanges(input: { projectPath: $projectPath, iid: $iid }) { errors }
}`;

export class GitLabBranchDeletionRefusedError extends Schema.TaggedError<GitLabBranchDeletionRefusedError>()(
  "GitLabBranchDeletionRefusedError",
  {
    command: Schema.Literal("glab"),
    cwd: Schema.String,
    number: Schema.Int,
    reason: Schema.Literals([
      "open",
      "not-allowed",
      "source-unavailable",
      "default-branch",
      "head-changed",
    ]),
  },
) {
  get detail(): string {
    switch (this.reason) {
      case "open":
        return `Close or merge merge request !${this.number} before deleting its source branch.`;
      case "not-allowed":
        return "GitLab does not let you delete this source branch. It may be protected, or you may not be able to push to it.";
      case "source-unavailable":
        return `GitLab did not report a source project for merge request !${this.number}.`;
      case "default-branch":
        return "The source branch is its project's default branch and cannot be deleted here.";
      case "head-changed":
        return "The source branch has new commits and was not deleted.";
    }
  }

  override get message(): string {
    return `GitLab CLI failed in deleteSourceBranch: ${this.detail}`;
  }
}

export class GitLabUnknownLabelError extends Schema.TaggedError<GitLabUnknownLabelError>()(
  "GitLabUnknownLabelError",
  {
    command: Schema.Literal("glab"),
    cwd: Schema.String,
    labels: Schema.Array(Schema.String),
  },
) {
  get detail(): string {
    return `The project has no label named ${this.labels.map((label) => `"${label}"`).join(", ")}.`;
  }

  override get message(): string {
    return `GitLab CLI failed in setLabels: ${this.detail}`;
  }
}

export type GitLabPullRequestCliError =
  | GitLabCli.GitLabCliError
  | GitLabBranchDeletionRefusedError
  | GitLabMergeRequestReadError
  | GitLabUnknownLabelError
  | GitLabDiffCursorError
  | GitLabDiffCommitError
  | GitLabDiffCommitParentUnavailableError
  | GitLabDiffFileContentsUnavailableError
  | GitLabDiffRefsUnavailableError
  | GitLabRevertUnavailableError
  | GitLabViewerUnavailableError
  | GitLabMutationRefusedError;

/** GitLab's `per_page` limit. */
const MAX_PAGE_SIZE = 100;
const COMMIT_PAGE_SIZE = 100;
/**
 * GitLab 15.7 through 17.10 answer the merge request `/diffs` endpoint with a 500 for any
 * `per_page` above 30 (fixed in 17.11), so those pages stay at a size every version accepts.
 * A commit's own diff endpoint never had that bug and keeps the full page.
 */
const MERGE_REQUEST_DIFF_PAGE_SIZE = 30;
const diffPageSize = (commit: string | undefined) =>
  commit === undefined ? MERGE_REQUEST_DIFF_PAGE_SIZE : MAX_PAGE_SIZE;
const CONVERSATION_PAGES = 10;
const DIFF_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DIFF_TIMEOUT_MS = 60_000;
const WITHHELD_FILE_DIFF_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
// Withheld files are often generated or minified, where one line can be megabytes.
const WITHHELD_FILE_MAX_LINE_LENGTH = 1_000;
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const DIFF_FILE_MAX_OUTPUT_BYTES = 1024 * 1024;
// REST list rows carry full descriptions, so a page can pass the 1 MB default output cap.
const MERGE_REQUEST_LIST_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const CHECK_LOG_MAX_BYTES = 16 * 1024 * 1024;
const NULL_PROJECT = /^\s*\{\s*"data"\s*:\s*\{\s*"project"\s*:\s*null/;
const CHECK_IS_NOT_A_JOB = "This check does not identify a native GitLab job.";

export interface GitLabDiscussionThreads {
  readonly threads: ReadonlyArray<PullRequestConversationThread>;
  readonly diffRefsByThreadId: ReadonlyMap<string, GitLabDiffRefs>;
  readonly overviewFindingIds: ReadonlyArray<string>;
  readonly truncated: boolean;
}

export interface GitLabMergeRequestListBatch {
  readonly items: ReadonlyArray<GitLabMergeRequestListItem>;
  readonly truncated: boolean;
  readonly cursorAdvance: number;
  /** GitLab's GraphQL cursor past the last row, when the page was read through GraphQL. */
  readonly resumeAfter?: string;
  /** Present when the read already carried each row's approval and pipeline state. */
  readonly listStates?: ReadonlyMap<number, GitLabMergeRequestListState>;
}

export interface GitLabMergeRequestDiffSlice {
  readonly patch: string;
  readonly truncated: boolean;
  readonly nextCursor: string | null;
  readonly omittedFileStats?: ReadonlyArray<PullRequestOmittedFileStat>;
  readonly withheldFilesReadable?: boolean;
}

export class GitLabPullRequestCli extends Context.Service<
  GitLabPullRequestCli,
  {
    readonly getViewerUsername: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
    }) => Effect.Effect<string, GitLabPullRequestCliError>;

    readonly listMergeRequests: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly state: PullRequestListState;
      readonly involvement: PullRequestInvolvement;
      readonly viewer: string;
      readonly limit: number;
      readonly query?: string | undefined;
      readonly cursor?: ProviderListCursor | undefined;
      readonly filters?: PullRequestListFilters | undefined;
      /**
       * Read a first page through GraphQL, which narrows more filters; see `supportsGraphqlList`.
       * A cursor keeps the API that handed it out.
       */
      readonly graphql?: boolean;
    }) => Effect.Effect<GitLabMergeRequestListBatch, GitLabPullRequestCliError>;

    /** Whether this host's GraphQL list takes every filter the REST list does. */
    readonly supportsGraphqlList: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
    }) => Effect.Effect<boolean, GitLabPullRequestCliError>;

    readonly getMergeRequestDetail: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      /** `false` skips the stage and trigger job reads, as write permission checks do. */
      readonly downstreamChecks?: boolean;
      /** `false` skips a fork's maintainer edits permission read, for views that never show it. */
      readonly maintainerEdits?: boolean;
      /** `true` reads only the project a write would reach; see `ProjectPathPurpose`. */
      readonly beforeWrite?: boolean;
      /** Waits a few seconds for GitLab to work out conflicts, for answers that are then held. */
      readonly settleMergeability?: boolean;
    }) => Effect.Effect<GitLabMergeRequestDetail, GitLabPullRequestCliError>;

    readonly readCheckLogs: (
      input: ProviderRepositoryRef & {
        readonly checks: ReadonlyArray<ProviderCheckReference>;
        readonly tailLines: number;
      },
    ) => Effect.Effect<ReadonlyArray<ProviderCheckLog>, GitLabPullRequestCliError>;

    readonly rerunChecks: (
      input: ProviderRepositoryRef & { readonly checks: ReadonlyArray<ProviderCheckReference> },
    ) => Effect.Effect<ReadonlyArray<ProviderCheckRerun>, GitLabPullRequestCliError>;

    /** Approval and head pipeline state, read in one GraphQL request per 100 merge requests. */
    readonly getListStates: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly numbers: ReadonlyArray<number>;
    }) => Effect.Effect<
      ReadonlyMap<number, GitLabMergeRequestListState>,
      GitLabPullRequestCliError
    >;

    /** Line counts for the given merge requests; one with no answer is left out. */
    readonly listMergeRequestStats: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly changeRequests: ReadonlyArray<{
        readonly repository: string;
        readonly number: number;
      }>;
    }) => Effect.Effect<
      ReadonlyArray<{
        readonly repository: string;
        readonly number: number;
        readonly additions: number;
        readonly deletions: number;
      }>,
      GitLabPullRequestCliError
    >;

    readonly getMergeRequestFileStats: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
    }) => Effect.Effect<ProviderFileStats, GitLabPullRequestCliError>;

    readonly getMergeRequestWatchFingerprint: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
    }) => Effect.Effect<ProviderChangeRequestWatchFingerprint | null, GitLabPullRequestCliError>;

    readonly listNotes: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
    }) => Effect.Effect<
      { readonly comments: ReadonlyArray<PullRequestComment>; readonly truncated: boolean },
      GitLabPullRequestCliError
    >;

    readonly listCommits: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
    }) => Effect.Effect<ReadonlyArray<PullRequestCommit>, GitLabPullRequestCliError>;

    readonly getMergeRequestDiff: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly cursor?: string | undefined;
      readonly commit?: string | undefined;
      /** Reads one file a page withheld as too large; ignores `cursor`. */
      readonly path?: string | undefined;
    }) => Effect.Effect<GitLabMergeRequestDiffSlice, GitLabPullRequestCliError>;

    readonly getMergeRequestDiffFileContents: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly commit?: string | undefined;
      readonly changeType: "change" | "rename-pure" | "rename-changed" | "new" | "deleted";
      readonly oldPath: string;
      readonly newPath: string;
    }) => Effect.Effect<
      { readonly oldContents: string; readonly newContents: string },
      GitLabPullRequestCliError
    >;

    readonly getProjectMergeCapabilities: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
    }) => Effect.Effect<GitLabProjectMergeCapabilities, GitLabPullRequestCliError>;

    readonly getMergeTrainEntry: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly targetBranch: string;
    }) => Effect.Effect<PullRequestMergeQueueEntry | undefined, GitLabPullRequestCliError>;

    readonly getFileRevisions: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly paths: ReadonlyArray<string>;
    }) => Effect.Effect<ReadonlyMap<string, string>, GitLabPullRequestCliError>;

    readonly listReviewerCandidates: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly query?: string | undefined;
    }) => Effect.Effect<PullRequestReviewerCandidateList, GitLabPullRequestCliError>;

    readonly listProjectLabels: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly search?: string | undefined;
    }) => Effect.Effect<
      { readonly items: ReadonlyArray<PullRequestLabel>; readonly truncated: boolean },
      GitLabPullRequestCliError
    >;

    readonly listLabelCandidates: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
    }) => Effect.Effect<PullRequestLabelCandidateList, GitLabPullRequestCliError>;

    readonly setLabels: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly labels: ReadonlyArray<string>;
      readonly applied: boolean;
    }) => Effect.Effect<void, GitLabPullRequestCliError>;

    readonly listProjectUsers: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly search?: string | undefined;
    }) => Effect.Effect<
      { readonly items: ReadonlyArray<PullRequestActor>; readonly truncated: boolean },
      GitLabPullRequestCliError
    >;

    readonly searchProjectReferences: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly search?: string | undefined;
      readonly sigil?: PullRequestReferenceSigil | undefined;
    }) => Effect.Effect<
      {
        readonly items: ReadonlyArray<PullRequestReferenceCandidate>;
        readonly truncated: boolean;
      },
      GitLabPullRequestCliError
    >;

    readonly setReviewerRequest: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly reviewers: ReadonlyArray<{ readonly id: string }>;
      readonly requested: boolean;
    }) => Effect.Effect<void, GitLabPullRequestCliError>;

    readonly runMergeRequestAction: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly action: PullRequestAction;
      readonly mergeMethod?: PullRequestMergeMethod;
      readonly mergeTrainsEnabled?: boolean;
      readonly removeAgentCreditsOnMerge?: boolean;
      /** The head the caller reviewed; a merge refuses any other. */
      readonly expectedHeadSha?: string;
    }) => Effect.Effect<ProviderChangeRequestSummary | void, GitLabPullRequestCliError>;

    readonly updateMergeRequest: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly title?: string | undefined;
      readonly description?: string | undefined;
      readonly allowCollaboration?: boolean | undefined;
    }) => Effect.Effect<void, GitLabPullRequestCliError>;

    readonly commentOnMergeRequest: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly body: string;
    }) => Effect.Effect<void, GitLabPullRequestCliError>;

    readonly updateNote: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly noteId: string;
      readonly body: string;
    }) => Effect.Effect<void, GitLabPullRequestCliError>;

    readonly listDiscussions: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
    }) => Effect.Effect<GitLabDiscussionThreads, GitLabPullRequestCliError>;

    readonly submitReview: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly verdict: PullRequestReviewVerdict;
      readonly body: string;
      readonly comments: ReadonlyArray<PullRequestReviewCommentDraft>;
      /** The head the caller reviewed; an approval refuses any other. */
      readonly expectedHeadSha?: string;
    }) => Effect.Effect<void, GitLabPullRequestCliError>;

    readonly replyToDiscussion: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly discussionId: string;
      readonly body: string;
    }) => Effect.Effect<void, GitLabPullRequestCliError>;

    readonly setDiscussionResolution: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly discussionId: string;
      readonly resolved: boolean;
    }) => Effect.Effect<void, GitLabPullRequestCliError>;

    readonly listReactions: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
    }) => Effect.Effect<
      Omit<GitLabAwardEmojiPage, "nextCursor" | "nextApproverCursor">,
      GitLabPullRequestCliError
    >;

    readonly setReaction: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly noteId?: string | undefined;
      readonly content: PullRequestReactionContent;
      readonly reacted: boolean;
    }) => Effect.Effect<void, GitLabPullRequestCliError>;
  }
>()("@t3tools/source-control-gitlab/server/GitLabPullRequestCli") {}

function projectPath(repository: string): string {
  return encodeURIComponent(repository.trim());
}

function checkJobPath(check: ProviderCheckReference): string | null {
  const [, projectId, jobId] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(check.nativeId ?? "") ?? [];
  return projectId === undefined || jobId === undefined
    ? null
    : `projects/${projectId}/jobs/${jobId}`;
}

function gitLabReviewPositionLines(
  position: PullRequestReviewPosition,
):
  | { readonly new_line: number }
  | { readonly old_line: number }
  | { readonly old_line: number; readonly new_line: number } {
  switch (position.kind) {
    case "added":
      return { new_line: position.newLine };
    case "deleted":
      return { old_line: position.oldLine };
    case "context":
      return { old_line: position.oldLine, new_line: position.newLine };
  }
}

function gitLabDiffHeader(oldPath: string, newPath: string): string {
  return `diff --git ${quoteGitPatchPath(`a/${oldPath}`)} ${quoteGitPatchPath(`b/${newPath}`)}\n`;
}

/**
 * The old and new line counters GitLab's diff parser holds at a changed line. An added line
 * keeps the old counter where it stands, and a removed line the new one, so neither side of a
 * changed line's `line_code` is known without walking its hunk.
 */
function gitLabLineCounters(
  patch: string,
  header: string,
  position: PullRequestReviewPosition,
): { readonly old: number; readonly new: number } | undefined {
  if (position.kind === "context") return { old: position.oldLine, new: position.newLine };
  const start = `\n${patch}`.indexOf(`\n${header}`);
  if (start === -1) return undefined;
  const end = patch.indexOf("\ndiff --git ", start + header.length - 1);
  const section = patch.slice(start, end === -1 ? undefined : end);
  const firstHunk = section.indexOf("\n@@ ");
  if (firstHunk === -1) return undefined;
  let oldLine = 0;
  let newLine = 0;
  for (const line of section.slice(firstHunk + 1).split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
    } else if (line.startsWith("+")) {
      if (position.kind === "added" && newLine === position.newLine) {
        return { old: oldLine, new: newLine };
      }
      newLine += 1;
    } else if (line.startsWith("-")) {
      if (position.kind === "deleted" && oldLine === position.oldLine) {
        return { old: oldLine, new: newLine };
      }
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      oldLine += 1;
      newLine += 1;
    }
  }
  return undefined;
}

/**
 * One end of a ranged comment. GitLab labels the range from `old_line`/`new_line` and `type`,
 * the way its own UI sends them (`type` is null on a context line), and finds the lines to
 * highlight by `line_code`, which needs both counters from the diff.
 */
function gitLabLineRangeEnd(
  fileHash: string,
  position: PullRequestReviewPosition,
  counters: { readonly old: number; readonly new: number } | undefined,
) {
  const lines = gitLabReviewPositionLines(position);
  const oldLine = counters?.old ?? ("old_line" in lines ? lines.old_line : 0);
  const newLine = counters?.new ?? ("new_line" in lines ? lines.new_line : 0);
  return {
    line_code: `${fileHash}_${oldLine}_${newLine}`,
    type: position.kind === "added" ? "new" : position.kind === "deleted" ? "old" : null,
    ...lines,
  };
}

const gitLabLineRange = Effect.fn("GitLabPullRequestCli.lineRange")(function* (
  patch: string,
  comment: PullRequestReviewCommentDraft,
) {
  const start = comment.startPosition;
  if (start === undefined) return {};
  const digest = yield* Digest.Digest;
  const fileHash = yield* digest.digestHex(Digest.sha1, new TextEncoder().encode(comment.path));
  const header = gitLabDiffHeader(comment.oldPath ?? comment.path, comment.path);
  const first = gitLabLineRangeEnd(fileHash, start, gitLabLineCounters(patch, header, start));
  const last = gitLabLineRangeEnd(
    fileHash,
    comment.position,
    gitLabLineCounters(patch, header, comment.position),
  );
  return first.line_code === last.line_code ? {} : { line_range: { start: first, end: last } };
});

function stateParam(state: PullRequestListState): string {
  return state === "open" ? "opened" : state;
}

function involvementParams(input: {
  readonly involvement: PullRequestInvolvement;
  readonly viewer: string;
}): ReadonlyArray<readonly [string, string]> {
  switch (input.involvement) {
    case "authored":
      return [["author_username", input.viewer]];
    case "reviewing":
      return [["reviewer_username", input.viewer]];
    case "all":
      return [];
  }
}

/**
 * GitLab's `labels` asks for every label it names, so only groups of one go to it; a group of
 * alternatives is left for the service to narrow. A comma would split a name in two, and `None`
 * and `Any` mean "unlabeled" and "labeled" to GitLab rather than labels of those names.
 * Review filters go only where GitLab returns every row the service's exact filter keeps.
 */
function listableLabels(filters: PullRequestListFilters) {
  const listable = (names: ReadonlyArray<string>) =>
    names.filter((name) => !name.includes(",") && !/^(?:none|any)$/iu.test(name.trim()));
  return {
    required: listable(
      (filters.labels ?? []).flatMap((group) => (group.length === 1 ? group : [])),
    ),
    excluded: listable(filters.excludedLabels ?? []),
  };
}

function filterParams(input: {
  readonly filters?: PullRequestListFilters | undefined;
  readonly involvement: PullRequestInvolvement;
  readonly viewer: string;
}): ReadonlyArray<readonly [string, string]> {
  const filters = input.filters;
  if (filters === undefined) return [];
  const { required, excluded } = listableLabels(filters);
  return [
    ...(required.length === 0 ? [] : [["labels", required.join(",")] as const]),
    ...(excluded.length === 0 ? [] : [["not[labels]", excluded.join(",")] as const]),
    ...(filters.author === undefined || input.involvement === "authored"
      ? []
      : [
          [
            "author_username",
            resolvePullRequestAuthorFilter(filters.author, input.viewer),
          ] as const,
        ]),
    ...(filters.draft === undefined
      ? []
      : [["wip", filters.draft === "only" ? "yes" : "no"] as const]),
    ...(filters.review === "approved"
      ? [["approved_by_usernames[]", "Any"] as const]
      : filters.review === "none"
        ? [["approved_by_ids[]", "None"] as const]
        : []),
  ];
}

/**
 * The GraphQL list takes the REST filters and narrows two review filters exactly: `approvedBy`
 * Any for approved, and reviewer states for changes requested. Only arguments in use are
 * declared, since GraphQL rejects a declared variable the query never reads.
 */
function graphqlListQuery(input: {
  readonly repository: string;
  readonly state: PullRequestListState;
  readonly involvement: PullRequestInvolvement;
  readonly viewer: string;
  readonly query?: string | undefined;
  readonly filters?: PullRequestListFilters | undefined;
  readonly first: number;
  readonly after: string | undefined;
}): { readonly query: string; readonly variables: Record<string, unknown> } {
  const filters = input.filters ?? {};
  const { required, excluded } = listableLabels(filters);
  const search = input.query?.trim() ?? "";
  const author =
    input.involvement === "authored"
      ? input.viewer
      : filters.author === undefined
        ? undefined
        : resolvePullRequestAuthorFilter(filters.author, input.viewer);
  const args: ReadonlyArray<readonly [name: string, type: string, value: unknown]> = [
    ["state", "MergeRequestState", stateParam(input.state)],
    ...(author === undefined ? [] : [["authorUsername", "String", author] as const]),
    ...(input.involvement === "reviewing"
      ? [["reviewerUsername", "String", input.viewer] as const]
      : []),
    ...(search.length === 0 ? [] : [["search", "String", search] as const]),
    ...(required.length === 0 ? [] : [["labels", "[String!]", required] as const]),
    ...(filters.draft === undefined
      ? []
      : [["draft", "Boolean", filters.draft === "only"] as const]),
    ...(filters.review === "approved" ? [["approvedBy", "[String!]", ["Any"]] as const] : []),
    // Beside `reviewerUsername`, GitLab matches review states on that reviewer alone.
    ...(filters.review === "changes-requested" && input.involvement !== "reviewing"
      ? [["reviewStates", "[MergeRequestReviewState!]", ["REQUESTED_CHANGES"]] as const]
      : []),
  ];
  const declarations = [
    "$fullPath: ID!",
    "$first: Int!",
    "$after: String",
    ...args.map(([name, type]) => `$${name}: ${type}`),
    ...(excluded.length === 0 ? [] : ["$notLabels: [String!]"]),
  ];
  const usages = [
    "sort: UPDATED_DESC",
    "first: $first",
    "after: $after",
    ...args.map(([name]) => `${name}: $${name}`),
    ...(excluded.length === 0 ? [] : ["not: { labels: $notLabels }"]),
  ];
  return {
    query: `query(${declarations.join(", ")}) {
  metadata { enterprise }
  project(fullPath: $fullPath) {
    mergeRequests(${usages.join(", ")}) {
      pageInfo { hasNextPage endCursor }
      nodes { ${LIST_ITEM_GRAPHQL_FIELDS} }
    }
  }
}`,
    variables: {
      fullPath: input.repository.trim(),
      first: input.first,
      after: input.after ?? null,
      ...Object.fromEntries(args.map(([name, , value]) => [name, value])),
      ...(excluded.length === 0 ? {} : { notLabels: excluded }),
    },
  };
}

/** The list cursor carries GitLab's own position only when it fits the cursor's alphabet. */
const RESUME_AFTER_PATTERN = /^[\w.:~+-]{1,128}$/u;

function diffCursorPage(cursor: string): number | null {
  return /^[1-9][0-9]{0,6}$/.test(cursor) ? Number(cursor) : null;
}

function searchParams(search: string | undefined): ReadonlyArray<readonly [string, string]> {
  const trimmed = search?.trim() ?? "";
  return trimmed.length === 0 ? [] : [["search", trimmed]];
}

// GitLab's user, issue and merge request searches answer nothing under three characters, so
// shorter text reads the unsearched page, which the server narrows.
function hostSearchParams(search: string | undefined): ReadonlyArray<readonly [string, string]> {
  return (search?.trim().length ?? 0) >= 3 ? searchParams(search) : [];
}

const REFERENCE_PAGE_SIZE = 20;

const MERGEABILITY_RECHECK_DELAYS = ["500 millis", "1 second", "2 seconds"] as const;

/**
 * Recently updated issues and merge requests, by title for text. Issue and MR search cannot match
 * a number, so a numeric query also asks for that iid of each.
 */
export function referenceSearches(
  search: string | undefined,
  sigil?: PullRequestReferenceSigil | undefined,
): ReadonlyArray<{
  readonly kind: PullRequestReferenceCandidate["kind"];
  readonly params: ReadonlyArray<readonly [string, string]>;
}> {
  const text = search?.trim() ?? "";
  const numeric = /^\d+$/.test(text);
  const recent: ReadonlyArray<readonly [string, string]> = [
    ["order_by", "updated_at"],
    ["sort", "desc"],
    ...(numeric || hostSearchParams(text).length === 0
      ? []
      : ([...hostSearchParams(text), ["in", "title"]] as const)),
  ];
  const kinds =
    sigil === "#"
      ? (["issue"] as const)
      : sigil === "!"
        ? (["change-request"] as const)
        : (["issue", "change-request"] as const);
  return [
    ...(numeric ? kinds.map((kind) => ({ kind, params: [["iids[]", text]] as const })) : []),
    ...kinds.map((kind) => ({ kind, params: recent })),
  ];
}

function mergeReferencePages(
  pages: ReadonlyArray<{
    readonly items: ReadonlyArray<PullRequestReferenceCandidate>;
    readonly rawCount: number;
  }>,
) {
  return {
    items: pages.flatMap((page) => page.items),
    truncated: pages.some((page) => page.rawCount >= REFERENCE_PAGE_SIZE),
  };
}

function query(params: ReadonlyArray<readonly [string, string]>): string {
  return params.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
}

/** REST names every label; GraphQL's `labels(first: 100)` only colours the ones on its page. */
function colourLabels(
  rest: ReadonlyArray<PullRequestLabel>,
  graphql: ReadonlyArray<PullRequestLabel> | null,
): ReadonlyArray<PullRequestLabel> {
  if (graphql === null) return rest;
  const byName = new Map(graphql.map((label) => [label.name, label]));
  return rest.map((label) => byName.get(label.name) ?? label);
}

function actionArgs(
  action: PullRequestAction,
  mergeMethod: PullRequestMergeMethod | undefined,
  mergeTrainsEnabled = false,
): ReadonlyArray<string> {
  switch (action) {
    case "merge":
      return [
        "merge",
        // Merge trains only enqueue through auto-merge; an immediate merge is refused or skips the train.
        mergeTrainsEnabled ? "--auto-merge=true" : "--auto-merge=false",
        "--yes",
        ...(mergeMethod === "squash" ? ["--squash"] : []),
      ];
    case "enable-auto-merge":
      return [
        "merge",
        "--auto-merge=true",
        "--yes",
        ...(mergeMethod === "squash" ? ["--squash"] : []),
      ];
    case "disable-auto-merge":
      return [];
    case "ready":
      return ["update", "--ready"];
    case "draft":
      return ["update", "--draft"];
    case "close":
      return ["close"];
    case "update-branch":
      return ["rebase"];
    case "reopen":
      return ["reopen"];
    case "revert":
      return [];
    case "approve-workflows":
    case "delete-branch":
      throw new Error(`GitLab merge request action ${action} is unsupported`);
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const gitlab = yield* GitLabCli.GitLabCli;
  const digest = yield* Digest.Digest;

  const api = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly path: string;
    readonly method?: string;
    readonly stdin?: string;
    readonly headers?: ReadonlyArray<string>;
    readonly maxOutputBytes?: number;
    readonly timeoutMs?: number;
  }) =>
    gitlab.execute({
      cwd: input.cwd,
      host: input.host,
      args: [
        "api",
        input.path,
        ...(input.method === undefined ? [] : ["--method", input.method]),
        // glab --input keeps payloads out of argv/logs but omits GitLab's required Content-Type.
        ...(input.stdin === undefined
          ? []
          : ["--input", "-", "--header", "Content-Type: application/json"]),
        ...(input.headers ?? []).flatMap((header) => ["--header", header]),
      ],
      ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
      ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    });

  const listPage = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly state: PullRequestListState;
    readonly involvement: PullRequestInvolvement;
    readonly viewer: string;
    readonly limit: number;
    readonly query?: string | undefined;
    readonly cursor?: ProviderListCursor | undefined;
    readonly filters?: PullRequestListFilters | undefined;
    readonly page: number;
    readonly collected: ReadonlyArray<GitLabMergeRequestListItem>;
    readonly cursorAdvance: number;
  }): Effect.Effect<GitLabMergeRequestListBatch, GitLabPullRequestCliError> => {
    // GitLab's timestamp filter can repeat equal-time pages forever; use offsets.
    const delivered = input.cursor?.delivered ?? 0;
    const perPage = Math.min(input.limit + 1, MAX_PAGE_SIZE);
    const firstPage = Math.floor(delivered / perPage) + 1;
    const skipOnFirstPage = input.page === firstPage ? delivered % perPage : 0;
    // Bound raw pages to stop recursion on entirely malformed results.
    const lastPage = Math.floor((delivered + input.limit) / perPage) + 1;
    return api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/merge_requests?${query([
        ["state", stateParam(input.state)],
        ...involvementParams(input),
        ...searchParams(input.query),
        ...filterParams(input),
        ["order_by", "updated_at"],
        ["sort", "desc"],
        ["with_labels_details", "true"],
        ["per_page", String(perPage)],
        ["page", String(input.page)],
      ])}`,
      maxOutputBytes: MERGE_REQUEST_LIST_MAX_OUTPUT_BYTES,
    }).pipe(
      Effect.flatMap((result) => {
        const raw = result.stdout.trim();
        if (raw.length === 0) {
          return Effect.succeed({
            items: input.collected,
            truncated: false,
            cursorAdvance: input.cursorAdvance,
          });
        }
        const decoded = decodeMergeRequestListJson(raw);
        if (!Result.isSuccess(decoded)) {
          return Effect.fail(
            new GitLabMergeRequestReadError({
              command: "glab",
              cwd: input.cwd,
              operation: "listMergeRequests",
              cause: decoded.failure,
            }),
          );
        }
        const pageItems: GitLabMergeRequestListItem[] = [];
        const pageRawIndexes: number[] = [];
        for (const [index, item] of decoded.success.items.entries()) {
          const rawIndex = decoded.success.rawIndexes[index]!;
          if (rawIndex < skipOnFirstPage) continue;
          pageItems.push(item);
          pageRawIndexes.push(rawIndex);
        }
        const remaining = input.limit - input.collected.length;
        const lastItemRawIndex = pageRawIndexes[remaining - 1];
        if (lastItemRawIndex !== undefined) {
          const consumed = lastItemRawIndex + 1 - skipOnFirstPage;
          return Effect.succeed({
            items: [...input.collected, ...pageItems.slice(0, remaining)],
            truncated:
              lastItemRawIndex + 1 < decoded.success.rawCount ||
              decoded.success.rawCount === perPage,
            cursorAdvance: input.cursorAdvance + consumed,
          });
        }
        const collected = [...input.collected, ...pageItems];
        const consumed = Math.max(0, decoded.success.rawCount - skipOnFirstPage);
        // Count malformed rows to avoid ending pagination early.
        const exhausted = decoded.success.rawCount < perPage;
        if (exhausted) {
          return Effect.succeed({
            items: collected,
            truncated: false,
            cursorAdvance: input.cursorAdvance + consumed,
          });
        }
        if (input.page >= lastPage) {
          return Effect.succeed({
            items: collected,
            truncated: true,
            cursorAdvance: input.cursorAdvance + consumed,
          });
        }
        return listPage({
          ...input,
          page: input.page + 1,
          collected,
          cursorAdvance: input.cursorAdvance + consumed,
        });
      }),
    );
  };

  const diffPage = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
    readonly page: number;
    readonly commit?: string | undefined;
  }): Effect.Effect<
    GitLabMergeRequestDiffSlice & {
      readonly withheldPaths: ReadonlyArray<string>;
      readonly legacy: boolean;
    },
    GitLabPullRequestCliError
  > =>
    api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/${
        input.commit === undefined
          ? `merge_requests/${input.number}/diffs`
          : `repository/commits/${input.commit}/diff`
      }?${query([
        ["per_page", String(diffPageSize(input.commit))],
        ["page", String(input.page)],
      ])}`,
      maxOutputBytes: DIFF_MAX_OUTPUT_BYTES,
      timeoutMs: DIFF_TIMEOUT_MS,
    }).pipe(
      Effect.map((result) => ({ result, legacy: false })),
      Effect.catchTags({
        GitLabCliCommandError: (error) => {
          if (
            input.commit !== undefined ||
            input.page !== 1 ||
            !isVcsProcessExitError(error.cause) ||
            error.cause.failureKind !== "not-found"
          ) {
            return Effect.fail(error);
          }
          // GitLab before 15.7 has no /diffs endpoint. /changes returns one complete slice.
          return api({
            cwd: input.cwd,
            host: input.host,
            path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}/changes?access_raw_diffs=true`,
            maxOutputBytes: DIFF_MAX_OUTPUT_BYTES,
            timeoutMs: DIFF_TIMEOUT_MS,
          }).pipe(Effect.map((result) => ({ result, legacy: true })));
        },
      }),
      Effect.flatMap(({ result, legacy }) => {
        // Returning no cursor for byte-truncated JSON would lose subsequent pages.
        if (result.stdoutTruncated) {
          return Effect.fail(
            new GitLabMergeRequestReadError({
              command: "glab",
              cwd: input.cwd,
              operation: "getMergeRequestDiff",
              cause: new Error(
                `Page ${input.page} of the merge request diff was too large to read.`,
              ),
            }),
          );
        }
        const decoded = (legacy ? decodeMergeRequestChangesJson : decodeMergeRequestDiffsJson)(
          result.stdout.trim(),
        );
        if (!Result.isSuccess(decoded)) {
          return Effect.fail(
            new GitLabMergeRequestReadError({
              command: "glab",
              cwd: input.cwd,
              operation: "getMergeRequestDiff",
              cause: decoded.failure,
            }),
          );
        }
        const patch = decoded.success.patch;
        // Counted before decoding, so a page whose files all failed to decode still moves on
        // rather than pointing the reader back at the page it just read.
        const morePages = !legacy && decoded.success.rawCount >= diffPageSize(input.commit);
        return Effect.succeed({
          // Terminate slices so a hunkless header cannot run into the next slice.
          patch: patch.length === 0 ? patch : patch.replace(/\n?$/, "\n"),
          truncated: decoded.success.truncated,
          nextCursor: morePages ? String(input.page + 1) : null,
          withheldPaths: decoded.success.withheldPaths,
          legacy,
        });
      }),
    );

  /** Reads diff pages only until every header is found, for the files ranged comments sit on. */
  const patchCovering = (
    input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
    },
    headers: ReadonlyArray<string>,
    page: number,
    collected: string,
  ): Effect.Effect<string, GitLabPullRequestCliError> =>
    headers.every((header) => `\n${collected}`.includes(`\n${header}`))
      ? Effect.succeed(collected)
      : diffPage({ ...input, page }).pipe(
          Effect.flatMap((slice) =>
            slice.nextCursor === null
              ? Effect.succeed(collected + slice.patch)
              : patchCovering(input, headers, page + 1, collected + slice.patch),
          ),
        );

  const notesPage = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
    readonly page: number;
    readonly collected: ReadonlyArray<PullRequestComment>;
  }): Effect.Effect<
    { readonly comments: ReadonlyArray<PullRequestComment>; readonly truncated: boolean },
    GitLabPullRequestCliError
  > =>
    api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}/notes?${query(
        [
          ["per_page", String(MAX_PAGE_SIZE)],
          ["page", String(input.page)],
          ["order_by", "created_at"],
          ["sort", "asc"],
        ],
      )}`,
    }).pipe(
      Effect.flatMap((result) => {
        const decoded = decodeNotesJson(result.stdout.trim());
        if (!Result.isSuccess(decoded)) {
          return Effect.fail(
            new GitLabMergeRequestReadError({
              command: "glab",
              cwd: input.cwd,
              operation: "listNotes",
              cause: decoded.failure,
            }),
          );
        }
        const collected = [...input.collected, ...decoded.success.comments];
        if (decoded.success.rawCount < MAX_PAGE_SIZE) {
          return Effect.succeed({ comments: collected, truncated: false });
        }
        return input.page >= CONVERSATION_PAGES
          ? Effect.succeed({ comments: collected, truncated: true })
          : notesPage({ ...input, page: input.page + 1, collected });
      }),
    );

  const discussionsPage = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
    readonly page: number;
    readonly collected: ReadonlyArray<PullRequestConversationThread>;
    readonly collectedDiffRefs: ReadonlyMap<string, GitLabDiffRefs>;
    readonly collectedFindingIds: ReadonlyArray<string>;
  }): Effect.Effect<GitLabDiscussionThreads, GitLabPullRequestCliError> =>
    api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}/discussions?${query(
        [
          ["per_page", String(MAX_PAGE_SIZE)],
          ["page", String(input.page)],
        ],
      )}`,
    }).pipe(
      Effect.flatMap((result) => {
        const decoded = decodeDiscussionsJson(result.stdout.trim());
        if (!Result.isSuccess(decoded)) {
          return Effect.fail(
            new GitLabMergeRequestReadError({
              command: "glab",
              cwd: input.cwd,
              operation: "listDiscussions",
              cause: decoded.failure,
            }),
          );
        }
        const collected = [...input.collected, ...decoded.success.threads];
        const collectedDiffRefs = new Map([
          ...input.collectedDiffRefs,
          ...decoded.success.diffRefsByThreadId,
        ]);
        const collectedFindingIds = [
          ...input.collectedFindingIds,
          ...decoded.success.overviewFindingIds,
        ];
        const read = (truncated: boolean) => ({
          threads: collected,
          diffRefsByThreadId: collectedDiffRefs,
          overviewFindingIds: collectedFindingIds,
          truncated,
        });
        // Plain notes count toward the page size even when no positioned threads survive decoding.
        if (decoded.success.rawCount < MAX_PAGE_SIZE) return Effect.succeed(read(false));
        return input.page >= CONVERSATION_PAGES
          ? Effect.succeed(read(true))
          : discussionsPage({
              ...input,
              page: input.page + 1,
              collected,
              collectedDiffRefs,
              collectedFindingIds,
            });
      }),
    );

  /** GitLab reverts a fast-forward merge without squash only when it landed as one commit. */
  const soleCommitSha = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }) =>
    api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}/commits?per_page=2`,
    }).pipe(
      Effect.flatMap((result) => {
        const decoded = decodeCommitsJson(result.stdout.trim());
        if (!Result.isSuccess(decoded)) {
          return Effect.fail(
            new GitLabMergeRequestReadError({
              command: "glab",
              cwd: input.cwd,
              operation: "runMergeRequestAction",
              cause: decoded.failure,
            }),
          );
        }
        const [only, ...rest] = decoded.success;
        return Effect.succeed(only !== undefined && rest.length === 0 ? only.oid : null);
      }),
    );

  /** What GitLab's own Revert button does: revert onto a new branch and open a merge request. */
  const revertMergeRequest = Effect.fn("GitLabPullRequestCli.revertMergeRequest")(
    function* (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
    }) {
      const project = `projects/${projectPath(input.repository)}`;
      const write = (path: string, body: object) =>
        api({
          cwd: input.cwd,
          host: input.host,
          path: `${project}/${path}`,
          method: "POST",
          stdin: JSON.stringify(body),
        });
      const raw = yield* api({
        cwd: input.cwd,
        host: input.host,
        path: `${project}/merge_requests/${input.number}`,
      });
      const decoded = decodeRevertTargetJson(raw.stdout.trim());
      if (!Result.isSuccess(decoded)) {
        return yield* new GitLabMergeRequestReadError({
          command: "glab",
          cwd: input.cwd,
          operation: "runMergeRequestAction",
          cause: decoded.failure,
        });
      }
      const target = decoded.success;
      if (!target.merged) {
        return yield* new GitLabRevertUnavailableError({
          command: "glab",
          cwd: input.cwd,
          number: input.number,
          reason: "not-merged",
        });
      }
      const commitSha = target.commitSha ?? (yield* soleCommitSha(input));
      if (commitSha === null) {
        return yield* new GitLabRevertUnavailableError({
          command: "glab",
          cwd: input.cwd,
          number: input.number,
          reason: "several-commits",
        });
      }
      const branch = `revert-${commitSha.slice(0, 8)}`;
      yield* write("repository/branches", { branch, ref: target.targetBranch });
      yield* Effect.andThen(
        write(`repository/commits/${commitSha}/revert`, { branch }),
        write("merge_requests", {
          source_branch: branch,
          target_branch: target.targetBranch,
          title: `Revert "${target.title}"`,
          description: `This reverts merge request !${input.number}`,
          remove_source_branch: true,
        }),
      ).pipe(
        // Leaving the branch behind would make every retry fail on creating it again. Runs on
        // interruption too, which a cancelled request or a dropped socket causes.
        Effect.onError(() =>
          api({
            cwd: input.cwd,
            host: input.host,
            path: `${project}/repository/branches/${encodeURIComponent(branch)}`,
            method: "DELETE",
          }).pipe(Effect.ignore),
        ),
      );
    },
  );

  const getDiffRefs = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }): Effect.Effect<GitLabDiffRefs, GitLabPullRequestCliError> =>
    api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}`,
    }).pipe(
      Effect.flatMap((result): Effect.Effect<GitLabDiffRefs, GitLabPullRequestCliError> => {
        const decoded = decodeDiffRefsJson(result.stdout.trim());
        if (!Result.isSuccess(decoded)) {
          return Effect.fail(
            new GitLabMergeRequestReadError({
              command: "glab",
              cwd: input.cwd,
              operation: "getDiffRefs",
              cause: decoded.failure,
            }),
          );
        }
        return decoded.success === null
          ? Effect.fail(
              new GitLabDiffRefsUnavailableError({
                command: "glab",
                cwd: input.cwd,
                number: input.number,
              }),
            )
          : Effect.succeed(decoded.success);
      }),
    );

  const getCommitDiffRefs = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly commit: string;
    readonly allowRoot: boolean;
  }): Effect.Effect<GitLabDiffRefs, GitLabPullRequestCliError> =>
    api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/repository/commits/${input.commit}`,
    }).pipe(
      Effect.flatMap((result): Effect.Effect<GitLabDiffRefs, GitLabPullRequestCliError> => {
        const decoded = decodeCommitDiffRefsJson(result.stdout.trim());
        if (!Result.isSuccess(decoded)) {
          return Effect.fail(
            new GitLabMergeRequestReadError({
              command: "glab",
              cwd: input.cwd,
              operation: "getMergeRequestDiffFileContents",
              cause: decoded.failure,
            }),
          );
        }
        return decoded.success === null
          ? input.allowRoot
            ? Effect.succeed({
                baseSha: "",
                headSha: input.commit,
                startSha: "",
              })
            : Effect.fail(
                new GitLabDiffCommitParentUnavailableError({
                  command: "glab",
                  cwd: input.cwd,
                  commit: input.commit,
                }),
              )
          : Effect.succeed(decoded.success);
      }),
    );

  const mergeRequestDetail = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }): Effect.Effect<GitLabMergeRequestDetail, GitLabPullRequestCliError> =>
    api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}?${query([
        ["include_diverged_commits_count", "true"],
      ])}`,
    }).pipe(
      Effect.flatMap((result) => {
        const decoded = decodeMergeRequestDetailJson(result.stdout.trim());
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(
              new GitLabMergeRequestReadError({
                command: "glab",
                cwd: input.cwd,
                operation: "getMergeRequestDetail",
                cause: decoded.failure,
              }),
            );
      }),
    );

  // Reading a merge request is what makes GitLab work out its conflicts, so the first answer can
  // come before the result. GitLab can leave it unchecked for someone who cannot merge, so only a
  // viewer who can waits. A failed recheck keeps the answer already read.
  const settledMergeRequestDetail = Effect.fnUntraced(function* (
    input: Parameters<typeof mergeRequestDetail>[0],
  ) {
    let detail = yield* mergeRequestDetail(input);
    for (const delay of MERGEABILITY_RECHECK_DELAYS) {
      if (!detail.mergeabilityPending || !detail.viewerCanMerge) break;
      yield* Effect.sleep(delay);
      const next = yield* Effect.option(mergeRequestDetail(input));
      if (Option.isNone(next)) break;
      detail = next.value;
    }
    return detail;
  });

  // Best-effort: an unanswered trigger job read, or a full page that may have left out the one
  // whose pipeline failed, adds no rows and leaves the detail as it was.
  const triggerJobChecks = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly pipeline: { readonly id: number; readonly projectId: number };
  }): Effect.Effect<ReadonlyArray<PullRequestCheck>, GitLabPullRequestCliError> =>
    orWhenUnanswered(
      api({
        cwd: input.cwd,
        host: input.host,
        // `bridges` rather than `trigger_jobs`: GitLab 19.2 deprecates it but still serves it, and
        // older self-managed installs know no other name.
        path: `projects/${input.pipeline.projectId}/pipelines/${input.pipeline.id}/bridges?${query([
          ["per_page", String(MAX_PAGE_SIZE)],
        ])}`,
      }).pipe(
        Effect.map((result) => {
          const decoded = decodeTriggerJobChecksJson(result.stdout.trim());
          return Result.isSuccess(decoded) && decoded.success.rawCount < MAX_PAGE_SIZE
            ? decoded.success.checks
            : [];
        }),
      ),
      [],
    );

  // Best-effort: an unanswered stage read keeps the merge request's single pipeline check.
  const pipelineStageChecks = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
    readonly url: string;
  }): Effect.Effect<ReadonlyArray<ProviderCheck> | null, GitLabPullRequestCliError> =>
    URL.canParse(input.url)
      ? orWhenUnanswered(
          graphqlRead({
            cwd: input.cwd,
            host: input.host,
            operation: "getPipelineStageChecks",
            query: PIPELINE_STAGES_GRAPHQL_QUERY,
            variables: { fullPath: input.repository, iid: String(input.number) },
            decode: (raw) => decodePipelineStageChecksJson(raw, new URL(input.url).origin),
          }),
          null,
        )
      : Effect.succeed(null);

  const projectUsers = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly search?: string | undefined;
  }): Effect.Effect<GitLabProjectUsers, GitLabPullRequestCliError> =>
    api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/users?${query([
        ["per_page", String(MAX_PAGE_SIZE)],
        ...hostSearchParams(input.search),
      ])}`,
    }).pipe(
      Effect.flatMap((result) => {
        const decoded = decodeProjectUsersJson(result.stdout.trim());
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(
              new GitLabMergeRequestReadError({
                command: "glab",
                cwd: input.cwd,
                operation: "listReviewerCandidates",
                cause: decoded.failure,
              }),
            );
      }),
    );

  const projectReferences = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly kind: PullRequestReferenceCandidate["kind"];
    readonly params: ReadonlyArray<readonly [string, string]>;
  }) =>
    api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/${
        input.kind === "issue" ? "issues" : "merge_requests"
      }?${query([...input.params, ["per_page", String(REFERENCE_PAGE_SIZE)]])}`,
    }).pipe(
      Effect.flatMap((result) => {
        const decoded = decodeReferenceCandidatesJson(result.stdout.trim(), input.kind);
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(
              new GitLabMergeRequestReadError({
                command: "glab",
                cwd: input.cwd,
                operation: "searchProjectReferences",
                cause: decoded.failure,
              }),
            );
      }),
    );

  const awardSubjectPath = (input: {
    readonly repository: string;
    readonly number: number;
    readonly noteId?: string | undefined;
  }) => {
    const mergeRequest = `projects/${projectPath(input.repository)}/merge_requests/${input.number}`;
    return input.noteId === undefined
      ? `${mergeRequest}/award_emoji`
      : `${mergeRequest}/notes/${encodeURIComponent(input.noteId)}/award_emoji`;
  };

  /** The stats connection hands back one page, so a repository's rows are asked for 100 at a time. */
  const STAT_IIDS_PER_REQUEST = 100;

  const projectLabels = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly search?: string | undefined;
  }) =>
    api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/labels?${query([
        ["per_page", String(MAX_PAGE_SIZE)],
        ["include_ancestor_groups", "true"],
        ...searchParams(input.search),
      ])}`,
    }).pipe(
      Effect.flatMap((result) => {
        const decoded = decodeProjectLabelsJson(result.stdout.trim());
        return Result.isSuccess(decoded)
          ? Effect.succeed({
              labels: decoded.success.labels,
              truncated: decoded.success.rawCount >= MAX_PAGE_SIZE,
            })
          : Effect.fail(
              new GitLabMergeRequestReadError({
                command: "glab",
                cwd: input.cwd,
                operation: "listProjectLabels",
                cause: decoded.failure,
              }),
            );
      }),
    );

  const graphqlRead = <A>(input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly operation: string;
    readonly query: string;
    readonly variables: Record<string, unknown>;
    /** For a read of its own only: a write must not follow the guess to another project. */
    readonly mayGuessProject?: boolean;
    readonly decode: (raw: string) => Result.Result<A, unknown>;
  }) => {
    const request = (variables: typeof input.variables) =>
      api({
        cwd: input.cwd,
        host: input.host,
        path: "graphql",
        method: "POST",
        stdin: JSON.stringify({ query: input.query, variables }),
      });
    return request(input.variables).pipe(
      // GraphQL answers a path it has no project at with a null project, not with an error.
      Effect.filterOrElse(
        (result) => input.mayGuessProject !== true || !NULL_PROJECT.test(result.stdout),
        (result) => {
          const { fullPath } = input.variables;
          if (typeof fullPath !== "string") return Effect.succeed(result);
          return gitlab
            .projectPath({ cwd: input.cwd, host: input.host, repository: fullPath }, "read")
            .pipe(
              Effect.flatMap((path) =>
                path === fullPath
                  ? Effect.succeed(result)
                  : request({ ...input.variables, fullPath: path }),
              ),
            );
        },
      ),
      Effect.flatMap((result) => {
        const decoded = input.decode(result.stdout.trim());
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(
              new GitLabMergeRequestReadError({
                command: "glab",
                cwd: input.cwd,
                operation: input.operation,
                cause: decoded.failure,
              }),
            );
      }),
    );
  };

  // A read GitLab could not answer (an older host, a field it rejects) is not worth failing the
  // surrounding operation for. An unusable CLI or account still reaches the caller.
  const isOptionalReadFailure = (cause: GitLabPullRequestCliError) =>
    cause._tag !== "GitLabCliUnavailableError" &&
    cause._tag !== "GitLabCliAuthenticationError" &&
    cause._tag !== "GitLabCliRateLimitError";

  const orWhenUnanswered = <A>(
    read: Effect.Effect<A, GitLabPullRequestCliError>,
    fallback: A,
  ): Effect.Effect<A, GitLabPullRequestCliError> =>
    read.pipe(Effect.catchIf(isOptionalReadFailure, () => Effect.succeed(fallback)));

  const mergeRequestFileStats = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }) =>
    graphqlRead({
      cwd: input.cwd,
      host: input.host,
      operation: "getMergeRequestFileStats",
      mayGuessProject: true,
      query: MERGE_REQUEST_FILE_STATS_GRAPHQL_QUERY,
      variables: { fullPath: input.repository, iid: String(input.number) },
      decode: decodeMergeRequestFileStatsJson,
    });

  // GitLab has no per-file diff, so a withheld file is cut from the whole raw diff here and
  // only its section reaches the client. `/raw_diffs` needs GitLab 17.9 or newer.
  const withheldFileDiff = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
    readonly commit?: string | undefined;
    readonly path: string;
  }): Effect.Effect<GitLabMergeRequestDiffSlice, GitLabPullRequestCliError> => {
    const readError = (message: string) =>
      new GitLabMergeRequestReadError({
        command: "glab",
        cwd: input.cwd,
        operation: "getMergeRequestDiff",
        cause: new Error(message),
      });
    if (input.commit !== undefined) {
      return Effect.fail(readError("A commit's withheld files cannot be read one at a time."));
    }
    return api({
      cwd: input.cwd,
      host: input.host,
      path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}/raw_diffs`,
      maxOutputBytes: WITHHELD_FILE_DIFF_MAX_OUTPUT_BYTES,
      timeoutMs: DIFF_TIMEOUT_MS,
    }).pipe(
      Effect.flatMap((result) => {
        const section = result.stdoutTruncated ? null : diffFileSection(result.stdout, input.path);
        return section === null
          ? Effect.fail(
              readError(
                result.stdoutTruncated
                  ? `The diff for ${input.path} is too large to load.`
                  : `GitLab's diff does not include ${input.path}.`,
              ),
            )
          : Effect.succeed({
              patch: truncateLongDiffLines(section, WITHHELD_FILE_MAX_LINE_LENGTH),
              truncated: false,
              nextCursor: null,
            });
      }),
    );
  };

  const graphqlMutation = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly operation: string;
    readonly query: string;
    readonly variables: Record<string, unknown>;
  }) =>
    graphqlRead({ ...input, decode: decodeMutationErrorsJson }).pipe(
      Effect.flatMap((reasons) =>
        reasons.length === 0
          ? Effect.void
          : Effect.fail(
              new GitLabMutationRefusedError({
                command: "glab",
                cwd: input.cwd,
                operation: input.operation,
                reasons,
              }),
            ),
      ),
    );

  const graphqlListPage = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly state: PullRequestListState;
    readonly involvement: PullRequestInvolvement;
    readonly viewer: string;
    readonly limit: number;
    readonly query?: string | undefined;
    readonly filters?: PullRequestListFilters | undefined;
    readonly after: string | undefined;
    readonly collected: ReadonlyArray<GitLabMergeRequestListItem>;
    readonly states: ReadonlyMap<number, GitLabMergeRequestListState>;
    readonly cursorAdvance: number;
    /** Bounds the walk when whole pages fail to decode. */
    readonly reads: number;
  }): Effect.Effect<GitLabMergeRequestListBatch, GitLabPullRequestCliError> =>
    graphqlRead({
      cwd: input.cwd,
      host: input.host,
      operation: "listMergeRequests",
      mayGuessProject: true,
      ...graphqlListQuery({
        ...input,
        first: Math.max(1, Math.min(input.limit - input.collected.length, MAX_PAGE_SIZE)),
      }),
      decode: decodeMergeRequestGraphqlListJson,
    }).pipe(
      Effect.flatMap((page) => {
        const collected = [...input.collected, ...page.items];
        const states = new Map([...input.states, ...page.states]);
        const cursorAdvance = input.cursorAdvance + page.rawCount;
        const resumeAfter =
          page.endCursor !== null && RESUME_AFTER_PATTERN.test(page.endCursor)
            ? page.endCursor
            : undefined;
        if (
          page.hasNextPage &&
          resumeAfter !== undefined &&
          collected.length < input.limit &&
          input.reads > 1
        ) {
          return graphqlListPage({
            ...input,
            after: resumeAfter,
            collected,
            states,
            cursorAdvance,
            reads: input.reads - 1,
          });
        }
        return Effect.succeed({
          items: collected,
          truncated: page.hasNextPage,
          cursorAdvance,
          ...(resumeAfter === undefined ? {} : { resumeAfter }),
          listStates: states,
        });
      }),
    );

  const labelPermission = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }) =>
    orWhenUnanswered(
      graphqlRead({
        cwd: input.cwd,
        host: input.host,
        operation: "getLabelPermission",
        query: LABEL_PERMISSION_GRAPHQL_QUERY,
        variables: { fullPath: input.repository, iid: String(input.number) },
        decode: decodeLabelPermissionJson,
      }),
      { viewerCanEditLabels: false, labels: null },
    );

  const sourceBranch = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }) =>
    graphqlRead({
      cwd: input.cwd,
      host: input.host,
      operation: "getSourceBranch",
      query: SOURCE_BRANCH_GRAPHQL_QUERY,
      variables: { fullPath: input.repository, iid: String(input.number) },
      decode: decodeSourceBranchJson,
    });

  const deleteSourceBranch = Effect.fn("GitLabPullRequestCli.deleteSourceBranch")(
    function* (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
    }) {
      const refuse = (reason: GitLabBranchDeletionRefusedError["reason"]) =>
        new GitLabBranchDeletionRefusedError({
          command: "glab",
          cwd: input.cwd,
          number: input.number,
          reason,
        });
      const source = yield* sourceBranch(input);
      if (source === null) {
        return yield* new GitLabMergeRequestReadError({
          command: "glab",
          cwd: input.cwd,
          operation: "getSourceBranch",
          cause: new Error("GitLab reported no merge request."),
        });
      }
      if (source.open) return yield* refuse("open");
      if (!source.canDelete) return yield* refuse("not-allowed");
      if (source.sourceProject === null || source.headSha === null) {
        return yield* refuse("source-unavailable");
      }
      const path = `projects/${projectPath(source.sourceProject)}/repository/branches/${encodeURIComponent(source.branch)}`;
      const branch = yield* api({ cwd: input.cwd, host: input.host, path }).pipe(
        Effect.flatMap((result) => {
          const decoded = decodeBranchJson(result.stdout.trim());
          return Result.isSuccess(decoded)
            ? Effect.succeed(decoded.success)
            : Effect.fail(
                new GitLabMergeRequestReadError({
                  command: "glab",
                  cwd: input.cwd,
                  operation: "getSourceBranch",
                  cause: decoded.failure,
                }),
              );
        }),
      );
      if (branch.isDefault) return yield* refuse("default-branch");
      if (branch.headSha !== source.headSha) return yield* refuse("head-changed");
      // GitLab's branch delete takes no expected SHA. It answers 412 when the head's authored
      // date is newer than If-Unmodified-Since, which catches a commit pushed after this read but
      // not a force-push of an older-dated commit (a rebase keeps author dates).
      const authoredAt =
        branch.headAuthoredDate === null ? Option.none() : DateTime.make(branch.headAuthoredDate);
      yield* api({
        cwd: input.cwd,
        host: input.host,
        path,
        method: "DELETE",
        ...(Option.isNone(authoredAt)
          ? {}
          : {
              headers: [
                `If-Unmodified-Since: ${DateTime.toDateUtc(authoredAt.value).toUTCString()}`,
              ],
            }),
      });
    },
  );

  const mergeRequestStats = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly numbers: ReadonlyArray<number>;
  }) =>
    graphqlRead({
      cwd: input.cwd,
      host: input.host,
      operation: "listMergeRequestStats",
      mayGuessProject: true,
      query: MERGE_REQUEST_STATS_GRAPHQL_QUERY,
      variables: { fullPath: input.repository, iids: input.numbers.map(String) },
      decode: decodeMergeRequestStatsJson,
    });

  const STAT_REQUEST_CONCURRENCY = 4;

  const listMergeRequestStats: GitLabPullRequestCli["Service"]["listMergeRequestStats"] = (
    input,
  ) => {
    const byRepository = new Map<string, Set<number>>();
    for (const { repository, number } of input.changeRequests) {
      const numbers = byRepository.get(repository) ?? new Set<number>();
      numbers.add(number);
      byRepository.set(repository, numbers);
    }
    const reads: Array<{ readonly repository: string; readonly numbers: ReadonlyArray<number> }> =
      [];
    for (const [repository, numberSet] of byRepository) {
      const numbers = [...numberSet];
      for (let start = 0; start < numbers.length; start += STAT_IIDS_PER_REQUEST) {
        reads.push({ repository, numbers: numbers.slice(start, start + STAT_IIDS_PER_REQUEST) });
      }
    }
    return Effect.forEach(
      reads,
      (read) =>
        gitlab
          .knownProjectPath(
            { cwd: input.cwd, host: input.host, repository: read.repository },
            "read",
          )
          .pipe(
            Effect.flatMap((repository) =>
              mergeRequestStats({
                cwd: input.cwd,
                host: input.host,
                repository,
                numbers: read.numbers,
              }),
            ),
            Effect.map((stats) =>
              read.numbers.flatMap((number) => {
                const stat = stats.get(number);
                return stat === undefined ? [] : [{ repository: read.repository, number, ...stat }];
              }),
            ),
            // One failed read costs its own rows their counts, not every other read's on the page.
            Effect.catchIf(isOptionalReadFailure, (cause) =>
              Effect.logWarning("GitLab merge request line count read failed", {
                repository: read.repository,
                reason: cause._tag,
              }).pipe(Effect.as([])),
            ),
          ),
      { concurrency: STAT_REQUEST_CONCURRENCY },
    ).pipe(Effect.map((results) => results.flat()));
  };

  // GitLab charges by path count and returns one connection page; respect both limits.
  const BLOB_PATHS_PER_REQUEST = 100;

  const blobsAt = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly ref: string;
    readonly paths: ReadonlyArray<string>;
  }): Effect.Effect<ReadonlyMap<string, string> | null, GitLabPullRequestCliError> =>
    api({
      cwd: input.cwd,
      host: input.host,
      path: "graphql",
      method: "POST",
      stdin: JSON.stringify({
        query: REPOSITORY_BLOBS_GRAPHQL_QUERY,
        variables: { fullPath: input.repository, ref: input.ref, paths: input.paths },
      }),
    }).pipe(
      Effect.flatMap(
        (result): Effect.Effect<ReadonlyMap<string, string> | null, GitLabPullRequestCliError> => {
          const decoded = decodeRepositoryBlobsJson(result.stdout.trim());
          return Result.isSuccess(decoded)
            ? Effect.succeed(decoded.success)
            : Effect.fail(
                new GitLabMergeRequestReadError({
                  command: "glab",
                  cwd: input.cwd,
                  operation: "getFileRevisions",
                  cause: decoded.failure,
                }),
              );
        },
      ),
    );

  const fileRevisions = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
    readonly paths: ReadonlyArray<string>;
  }): Effect.Effect<ReadonlyMap<string, string>, GitLabPullRequestCliError> =>
    input.paths.length === 0
      ? Effect.succeed(new Map())
      : getDiffRefs(input).pipe(
          Effect.flatMap((refs) => {
            const batches: Array<ReadonlyArray<string>> = [];
            for (let at = 0; at < input.paths.length; at += BLOB_PATHS_PER_REQUEST) {
              batches.push(input.paths.slice(at, at + BLOB_PATHS_PER_REQUEST));
            }
            return Effect.forEach(
              batches,
              (paths) =>
                blobsAt({ ...input, ref: refs.headSha, paths }).pipe(
                  Effect.map((page) => ({ paths, page })),
                ),
              { concurrency: 2 },
            ).pipe(
              Effect.map((pages) => {
                const revisions = new Map<string, string>();
                for (const { paths, page } of pages) {
                  // Unanswered paths are unknown; omit them to preserve viewed marks.
                  if (page === null) continue;
                  for (const [path, oid] of page) revisions.set(path, oid);
                  for (const path of paths) {
                    if (!revisions.has(path)) revisions.set(path, "");
                  }
                }
                return revisions as ReadonlyMap<string, string>;
              }),
            );
          }),
        );

  const listStatesOf = (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly numbers: ReadonlyArray<number>;
  }): Effect.Effect<ReadonlyMap<number, GitLabMergeRequestListState>, GitLabPullRequestCliError> =>
    graphqlRead({
      cwd: input.cwd,
      host: input.host,
      operation: "getListStates",
      mayGuessProject: true,
      query: LIST_STATES_GRAPHQL_QUERY,
      variables: { fullPath: input.repository, iids: input.numbers.map(String) },
      decode: decodeListStatesJson,
    });

  const viewerUsername = (input: { readonly cwd: string; readonly host?: string | undefined }) =>
    api({ cwd: input.cwd, host: input.host, path: "user" }).pipe(
      Effect.flatMap((result): Effect.Effect<string, GitLabPullRequestCliError> => {
        const decoded = decodeViewerJson(result.stdout.trim());
        if (!Result.isSuccess(decoded)) {
          return Effect.fail(
            new GitLabMergeRequestReadError({
              command: "glab",
              cwd: input.cwd,
              operation: "getViewerUsername",
              cause: decoded.failure,
            }),
          );
        }
        return decoded.success === null
          ? Effect.fail(new GitLabViewerUnavailableError({ command: "glab", cwd: input.cwd }))
          : Effect.succeed(decoded.success);
      }),
    );

  const cli = GitLabPullRequestCli.of({
    getViewerUsername: viewerUsername,

    readCheckLogs: Effect.fn("GitLabPullRequestCli.readCheckLogs")(function* (input) {
      return yield* Effect.forEach(
        input.checks,
        (check): Effect.Effect<ProviderCheckLog, GitLabPullRequestCliError> => {
          const { name, url } = check;
          const path = checkJobPath(check);
          if (path === null) {
            return Effect.succeed({
              name,
              url,
              log: null,
              truncated: false,
              detail: CHECK_IS_NOT_A_JOB,
            });
          }
          return api({
            cwd: input.cwd,
            host: input.host,
            path: `${path}/trace`,
            maxOutputBytes: CHECK_LOG_MAX_BYTES,
            timeoutMs: 60_000,
          }).pipe(
            Effect.map((response) => {
              if (response.stdout === "" && !response.stdoutTruncated) {
                return {
                  name,
                  url,
                  log: null,
                  truncated: false,
                  detail: "GitLab returned an empty log for this job.",
                };
              }
              const tail = tailLogLines(response.stdout, input.tailLines);
              return {
                name,
                url,
                log: tail.log,
                truncated: tail.truncated || response.stdoutTruncated,
                detail: response.stdoutTruncated
                  ? "The log is too large; this is from its start."
                  : null,
              };
            }),
            Effect.catchTags({
              GitLabCliCommandError: (error) =>
                Effect.succeed({ name, url, log: null, truncated: false, detail: error.detail }),
            }),
          );
        },
        { concurrency: 4 },
      );
    }),

    rerunChecks: Effect.fn("GitLabPullRequestCli.rerunChecks")(function* (input) {
      const located = input.checks.map((check) => ({
        check,
        path: checkJobPath(check),
      }));
      const paths = new Set(located.flatMap(({ path }) => (path === null ? [] : [path])));
      const outcomes = new Map<string, string | null>();
      yield* Effect.forEach(
        paths,
        (path) =>
          api({ cwd: input.cwd, host: input.host, path: `${path}/retry`, method: "POST" }).pipe(
            Effect.as<string | null>(null),
            Effect.catchTags({ GitLabCliCommandError: (error) => Effect.succeed(error.detail) }),
            Effect.tap((detail) => Effect.sync(() => outcomes.set(path, detail))),
          ),
        { discard: true },
      );
      return located.map(({ check, path }) => {
        const detail = path === null ? CHECK_IS_NOT_A_JOB : (outcomes.get(path) ?? null);
        return { name: check.name, rerun: detail === null, detail };
      });
    }),

    listMergeRequests: Effect.fn("GitLabPullRequestCli.listMergeRequests")(function (input) {
      const perPage = Math.min(input.limit + 1, MAX_PAGE_SIZE);
      const page = Math.floor((input.cursor?.delivered ?? 0) / perPage) + 1;
      const rest = Effect.suspend(() =>
        listPage({ ...input, page, collected: [], cursorAdvance: 0 }),
      );
      // A cursor's offset means something only to the API that handed it out.
      const viaGraphql =
        input.cursor === undefined
          ? input.graphql === true
          : input.cursor.resumeAfter !== undefined;
      if (!viaGraphql) return rest;
      const graphql = graphqlListPage({
        ...input,
        after: input.cursor?.resumeAfter,
        collected: [],
        states: new Map(),
        cursorAdvance: 0,
        reads: Math.ceil(input.limit / MAX_PAGE_SIZE) + 1,
      });
      // GraphQL counts only filtered rows, so its `delivered` is no REST offset once resumed.
      if (input.cursor !== undefined) return graphql;
      return graphql.pipe(
        Effect.catchIf(
          (cause) =>
            cause._tag !== "GitLabCliUnavailableError" &&
            cause._tag !== "GitLabCliAuthenticationError" &&
            cause._tag !== "GitLabCliRateLimitError",
          (cause) =>
            Effect.logWarning("GitLab GraphQL merge request list failed; reading REST instead", {
              repository: input.repository,
              reason: cause._tag,
            }).pipe(Effect.andThen(rest)),
        ),
      );
    }),

    supportsGraphqlList: Effect.fn("GitLabPullRequestCli.supportsGraphqlList")((input) =>
      graphqlRead({
        cwd: input.cwd,
        host: input.host,
        operation: "supportsGraphqlList",
        query: SERVER_VERSION_GRAPHQL_QUERY,
        variables: {},
        decode: decodeGraphqlListSupportJson,
      }),
    ),

    getMergeRequestDetail: Effect.fn("GitLabPullRequestCli.getMergeRequestDetail")(
      function* (input) {
        const [read, extras] = yield* Effect.all(
          [
            input.settleMergeability === true
              ? settledMergeRequestDetail(input)
              : mergeRequestDetail(input),
            labelPermission(input),
          ],
          { concurrency: 2 },
        );
        const labeled = { ...read, labels: colourLabels(read.labels, extras.labels) };
        const viewerCanEditLabels = extras.viewerCanEditLabels;
        // Only a closed or merged merge request offers its branch for deletion, and only an open
        // fork's has maintainer edits to change, so each extra read is skipped elsewhere.
        const detail =
          labeled.state === "open"
            ? input.maintainerEdits === false || labeled.maintainerCanModify === undefined
              ? { ...labeled, viewerCanEditLabels }
              : {
                  ...labeled,
                  viewerCanEditLabels,
                  viewerCanEditMaintainerEdits: yield* orWhenUnanswered(
                    graphqlRead({
                      cwd: input.cwd,
                      host: input.host,
                      operation: "getMaintainerEditsPermission",
                      query: MAINTAINER_EDITS_PERMISSION_GRAPHQL_QUERY,
                      variables: { fullPath: input.repository, iid: String(input.number) },
                      decode: decodeMaintainerEditsPermissionJson,
                    }),
                    false,
                  ),
                }
            : {
                ...labeled,
                viewerCanEditLabels,
                viewerCanDeleteBranch: yield* orWhenUnanswered(
                  sourceBranch(input).pipe(Effect.map((source) => source?.canDelete === true)),
                  false,
                ),
              };
        if (input.downstreamChecks === false || detail.headPipeline === undefined) return detail;
        // The stages already carry each trigger job's downstream pipeline.
        const stages = yield* pipelineStageChecks({ ...input, url: detail.url });
        if (stages !== null) return { ...detail, checks: stages };
        const downstream = yield* triggerJobChecks({
          cwd: input.cwd,
          host: input.host,
          pipeline: detail.headPipeline,
        });
        return downstream.length === 0
          ? detail
          : { ...detail, checks: [...detail.checks, ...downstream] };
      },
    ),

    getListStates: Effect.fn("GitLabPullRequestCli.getListStates")(function (input) {
      const batches: Array<ReadonlyArray<number>> = [];
      for (let at = 0; at < input.numbers.length; at += MAX_PAGE_SIZE) {
        batches.push(input.numbers.slice(at, at + MAX_PAGE_SIZE));
      }
      return Effect.forEach(batches, (numbers) => listStatesOf({ ...input, numbers }), {
        concurrency: 2,
      }).pipe(Effect.map((pages) => new Map(pages.flatMap((page) => [...page]))));
    }),

    listMergeRequestStats,

    getMergeRequestFileStats: Effect.fn("GitLabPullRequestCli.getMergeRequestFileStats")(
      mergeRequestFileStats,
    ),

    getMergeRequestWatchFingerprint: Effect.fn(
      "GitLabPullRequestCli.getMergeRequestWatchFingerprint",
    )((input) =>
      graphqlRead({
        cwd: input.cwd,
        host: input.host,
        operation: "getMergeRequestWatchFingerprint",
        mayGuessProject: true,
        query: MERGE_REQUEST_WATCH_FINGERPRINT_GRAPHQL_QUERY,
        variables: { fullPath: input.repository, iid: String(input.number) },
        decode: decodeMergeRequestWatchFingerprintJson,
      }),
    ),

    listNotes: Effect.fn("GitLabPullRequestCli.listNotes")(function (input) {
      return notesPage({ ...input, page: 1, collected: [] });
    }),

    listReactions: Effect.fn("GitLabPullRequestCli.listReactions")(function* (input) {
      const reactionsByNoteId = new Map<string, ReadonlyArray<PullRequestReaction>>();
      const editedAtByNoteId = new Map<string, string>();
      const botLogins = new Set<string>();
      const approvers = new Map<string, PullRequestActor>();
      let reactions: ReadonlyArray<PullRequestReaction> = [];
      let approvalHeadSha: string | null = null;
      let cursor: string | null = null;
      let approverCursor: string | null = null;
      const seenApproverCursors = new Set<string>();
      for (let page = 1; ; page++) {
        const data: GitLabAwardEmojiPage = yield* graphqlRead({
          cwd: input.cwd,
          host: input.host,
          operation: "listReactions",
          mayGuessProject: true,
          query: AWARD_EMOJI_GRAPHQL_QUERY,
          variables: {
            fullPath: input.repository,
            iid: String(input.number),
            cursor,
            approverCursor,
            readNotes: page === 1 || cursor !== null,
            readApprovers: page === 1 || approverCursor !== null,
          },
          decode: decodeAwardEmojiJson,
        });
        if (page === 1) {
          reactions = data.reactions;
          approvalHeadSha = data.approvalHeadSha;
        } else if (approvalHeadSha !== data.approvalHeadSha) {
          approvalHeadSha = null;
        }
        for (const [id, values] of data.reactionsByNoteId) reactionsByNoteId.set(id, values);
        for (const [id, editedAt] of data.editedAtByNoteId) editedAtByNoteId.set(id, editedAt);
        for (const login of data.botLogins) botLogins.add(login);
        for (const [login, actor] of data.approvers) approvers.set(login, actor);
        cursor = page < CONVERSATION_PAGES ? data.nextCursor : null;
        approverCursor = data.nextApproverCursor;
        if (approverCursor !== null) {
          if (seenApproverCursors.has(approverCursor)) {
            approvalHeadSha = null;
            approverCursor = null;
          } else {
            seenApproverCursors.add(approverCursor);
          }
        }
        if (cursor === null && approverCursor === null) break;
      }
      return {
        reactions,
        reactionsByNoteId,
        editedAtByNoteId,
        botLogins,
        approvers,
        approvalHeadSha,
      };
    }),

    getFileRevisions: fileRevisions,

    setReaction: Effect.fn("GitLabPullRequestCli.setReaction")(function* (input) {
      const subject = awardSubjectPath(input);
      if (input.reacted) {
        yield* api({
          cwd: input.cwd,
          host: input.host,
          path: `${subject}?${query([["name", gitLabAwardName(input.content)]])}`,
          method: "POST",
        });
        return;
      }
      // GitLab deletes an award by its id and takes no emoji name there, so the reader's own
      // award of that name is looked up first.
      const viewer = yield* viewerUsername(input);
      for (let page = 1; ; page++) {
        const listed = yield* api({
          cwd: input.cwd,
          host: input.host,
          path: `${subject}?${query([
            ["per_page", String(MAX_PAGE_SIZE)],
            ["page", String(page)],
          ])}`,
        });
        const own = decodeOwnAwardIdJson(listed.stdout.trim(), {
          content: input.content,
          viewer,
        });
        if (!Result.isSuccess(own)) {
          return yield* new GitLabMergeRequestReadError({
            command: "glab",
            cwd: input.cwd,
            operation: "setReaction",
            cause: own.failure,
          });
        }
        if (own.success.id !== null) {
          yield* api({
            cwd: input.cwd,
            host: input.host,
            path: `${subject}/${own.success.id}`,
            method: "DELETE",
          });
          return;
        }
        // An empty raw page establishes exhaustion even when the host caps page size.
        if (own.success.empty) return;
      }
    }),

    listCommits: Effect.fn("GitLabPullRequestCli.listCommits")(function (input) {
      return api({
        cwd: input.cwd,
        host: input.host,
        path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}/commits?${query(
          [
            ["per_page", String(COMMIT_PAGE_SIZE)],
            ["with_stats", "true"],
          ],
        )}`,
      }).pipe(
        Effect.flatMap((result) => {
          const decoded = decodeCommitsJson(result.stdout.trim());
          return Result.isSuccess(decoded)
            ? Effect.succeed(decoded.success)
            : Effect.fail(
                new GitLabMergeRequestReadError({
                  command: "glab",
                  cwd: input.cwd,
                  operation: "listCommits",
                  cause: decoded.failure,
                }),
              );
        }),
      );
    }),

    getMergeRequestDiff: Effect.fn("GitLabPullRequestCli.getMergeRequestDiff")(function* (input) {
      if (input.commit !== undefined && !isCommitSha(input.commit)) {
        return yield* new GitLabDiffCommitError({ command: "glab", cwd: input.cwd });
      }
      const target = {
        cwd: input.cwd,
        host: input.host,
        repository: input.repository,
        number: input.number,
        ...(input.commit === undefined ? {} : { commit: input.commit }),
      };
      if (input.path !== undefined) {
        return yield* withheldFileDiff({ ...target, path: input.path });
      }
      const page = input.cursor === undefined ? 1 : diffCursorPage(input.cursor);
      if (page === null)
        return yield* new GitLabDiffCursorError({ command: "glab", cwd: input.cwd });
      const { withheldPaths, legacy, ...slice } = yield* diffPage({ ...target, page });
      // A commit's diff has no per-file counts or raw diff to read a withheld file from.
      if (input.commit !== undefined) return slice;
      const readable = page === 1 && !legacy ? { withheldFilesReadable: true } : {};
      if (withheldPaths.length === 0) return { ...slice, ...readable };
      const stats = yield* orWhenUnanswered(mergeRequestFileStats(target), {
        files: [],
        truncated: true,
      });
      const statsByPath = new Map(stats.files.map((file) => [file.path, file]));
      const omittedFileStats = withheldPaths.flatMap((path) => {
        const stat = statsByPath.get(path);
        return stat === undefined
          ? []
          : [{ path, additions: stat.additions, deletions: stat.deletions }];
      });
      return {
        ...slice,
        ...readable,
        ...(omittedFileStats.length === 0 ? {} : { omittedFileStats }),
      };
    }),

    getMergeRequestDiffFileContents: Effect.fn(
      "GitLabPullRequestCli.getMergeRequestDiffFileContents",
    )(function* (input) {
      if (input.commit !== undefined && !isCommitSha(input.commit)) {
        return yield* new GitLabDiffCommitError({ command: "glab", cwd: input.cwd });
      }
      const refs = yield* input.commit === undefined
        ? getDiffRefs(input)
        : getCommitDiffRefs({
            cwd: input.cwd,
            host: input.host,
            repository: input.repository,
            commit: input.commit,
            allowRoot: input.changeType === "new",
          });

      const readFile = (revision: string, filePath: string) =>
        api({
          cwd: input.cwd,
          host: input.host,
          path: `projects/${projectPath(input.repository)}/repository/files/${encodeURIComponent(
            filePath,
          )}/raw?ref=${encodeURIComponent(revision)}`,
          maxOutputBytes: DIFF_FILE_MAX_OUTPUT_BYTES,
          timeoutMs: DIFF_TIMEOUT_MS,
        }).pipe(
          Effect.flatMap((result) =>
            result.stdoutTruncated ||
            result.stdout.includes("\0") ||
            result.stdoutInvalidUtf8 === true
              ? Effect.fail(
                  new GitLabDiffFileContentsUnavailableError({
                    command: "glab",
                    cwd: input.cwd,
                    path: filePath,
                    reason: result.stdoutTruncated ? "oversized" : "binary",
                  }),
                )
              : Effect.succeed(result.stdout),
          ),
        );

      const [oldContents, newContents] = yield* Effect.all(
        [
          input.changeType === "new" ? Effect.succeed("") : readFile(refs.baseSha, input.oldPath),
          input.changeType === "deleted"
            ? Effect.succeed("")
            : readFile(refs.headSha, input.newPath),
        ],
        { concurrency: 2 },
      );
      return { oldContents, newContents };
    }),

    getProjectMergeCapabilities: Effect.fn("GitLabPullRequestCli.getProjectMergeCapabilities")(
      function (input) {
        return api({
          cwd: input.cwd,
          host: input.host,
          path: `projects/${projectPath(input.repository)}?license=false`,
        }).pipe(
          Effect.flatMap((result) => {
            const decoded = decodeProjectMergeCapabilitiesJson(result.stdout.trim());
            return Result.isSuccess(decoded)
              ? Effect.succeed(decoded.success)
              : Effect.fail(
                  new GitLabMergeRequestReadError({
                    command: "glab",
                    cwd: input.cwd,
                    operation: "getProjectMergeCapabilities",
                    cause: decoded.failure,
                  }),
                );
          }),
        );
      },
    ),

    getMergeTrainEntry: Effect.fn("GitLabPullRequestCli.getMergeTrainEntry")(function* (input) {
      const basePath = `projects/${projectPath(input.repository)}/merge_trains/${encodeURIComponent(input.targetBranch)}`;
      let offset = 0;
      for (let page = 1; page <= CONVERSATION_PAGES; page++) {
        const result = yield* api({
          cwd: input.cwd,
          host: input.host,
          path: `${basePath}?${query([
            ["scope", "active"],
            ["sort", "asc"],
            ["per_page", String(MAX_PAGE_SIZE)],
            ["page", String(page)],
          ])}`,
        });
        const decoded = decodeMergeTrainEntryJson(result.stdout.trim(), input.number, offset);
        if (!Result.isSuccess(decoded)) {
          return yield* new GitLabMergeRequestReadError({
            command: "glab",
            cwd: input.cwd,
            operation: "getMergeTrainEntry",
            cause: decoded.failure,
          });
        }
        if (decoded.success.matched) return decoded.success.entry;
        if (decoded.success.rawCount < MAX_PAGE_SIZE) return undefined;
        offset += decoded.success.rawCount;
      }
      return undefined;
    }),

    listProjectLabels: Effect.fn("GitLabPullRequestCli.listProjectLabels")(function (input) {
      return projectLabels(input).pipe(
        Effect.map(({ labels, truncated }) => ({
          items: labels.map(({ name, color }) => ({ name, color })),
          truncated,
        })),
      );
    }),

    listLabelCandidates: Effect.fn("GitLabPullRequestCli.listLabelCandidates")(function* (input) {
      const [mergeRequest, project] = yield* Effect.all(
        [mergeRequestDetail(input), projectLabels(input)],
        { concurrency: 2 },
      );
      const applied = new Set(mergeRequest.labels.map((label) => label.name));
      const listed = new Set(project.labels.map((label) => label.name));
      return {
        // GitLab's own picker hides archived labels. Applied ones stay so they can be removed,
        // as do applied labels past the project's first page.
        candidates: [
          ...mergeRequest.labels
            .filter((label) => !listed.has(label.name))
            .map((label) => ({ ...label, description: null, isApplied: true })),
          ...project.labels
            .filter((label) => !label.archived || applied.has(label.name))
            .map(({ archived: _archived, ...label }) => ({
              ...label,
              isApplied: applied.has(label.name),
            })),
        ],
        truncated: project.truncated,
      };
    }),

    setLabels: Effect.fn("GitLabPullRequestCli.setLabels")(function* (input) {
      if (input.applied) {
        // GitLab creates any label it is asked to add that the project does not have yet.
        const found = yield* Effect.forEach(
          input.labels,
          (label) =>
            api({
              cwd: input.cwd,
              host: input.host,
              path: `projects/${projectPath(input.repository)}/labels/${encodeURIComponent(label)}?${query(
                [["include_ancestor_groups", "true"]],
              )}`,
            }).pipe(
              // The lookup also matches a numeric id, so the returned name must be the one asked for.
              Effect.map((result) => {
                const decoded = decodeLabelNameJson(result.stdout.trim());
                return Result.isSuccess(decoded) && decoded.success === label;
              }),
              Effect.catchTags({
                GitLabCliCommandError: (error) =>
                  isVcsProcessExitError(error.cause) && error.cause.failureKind === "not-found"
                    ? Effect.succeed(false)
                    : Effect.fail(error),
              }),
            ),
          { concurrency: 4 },
        );
        const unknown = input.labels.filter((_, index) => !found[index]);
        if (unknown.length > 0) {
          return yield* new GitLabUnknownLabelError({
            command: "glab",
            cwd: input.cwd,
            labels: unknown,
          });
        }
      }
      yield* api({
        cwd: input.cwd,
        host: input.host,
        path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}`,
        method: "PUT",
        // GitLab label names cannot contain a comma.
        // oxlint-disable-next-line effecttsgo/global-json-in-effect
        stdin: JSON.stringify({
          [input.applied ? "add_labels" : "remove_labels"]: input.labels.join(","),
        }),
      });
    }),

    listProjectUsers: Effect.fn("GitLabPullRequestCli.listProjectUsers")(function (input) {
      return projectUsers(input).pipe(
        Effect.map(({ candidates, rawCount }) => ({
          items: candidates.map(({ login, name, avatarUrl }) => ({ login, name, avatarUrl })),
          truncated: rawCount >= MAX_PAGE_SIZE,
        })),
      );
    }),

    searchProjectReferences: Effect.fn("GitLabPullRequestCli.searchProjectReferences")(
      function (input) {
        return Effect.forEach(
          referenceSearches(input.search, input.sigil),
          ({ kind, params }) =>
            projectReferences({ ...input, kind, params }).pipe(
              // A project with issues turned off answers 403 for issues; its merge requests still
              // complete. An unusable CLI or account still reaches the caller.
              Effect.catchIf(
                (cause) =>
                  cause._tag !== "GitLabCliUnavailableError" &&
                  cause._tag !== "GitLabCliAuthenticationError" &&
                  cause._tag !== "GitLabCliRateLimitError",
                (cause) =>
                  Effect.logWarning("GitLab reference search failed", {
                    repository: input.repository,
                    kind,
                    reason: cause._tag,
                  }).pipe(Effect.as({ items: [], rawCount: 0 })),
              ),
            ),
          { concurrency: "unbounded" },
        ).pipe(Effect.map(mergeReferencePages));
      },
    ),

    listReviewerCandidates: Effect.fn("GitLabPullRequestCli.listReviewerCandidates")(
      function (input) {
        return Effect.all(
          [mergeRequestDetail(input), projectUsers({ ...input, search: input.query })],
          {
            concurrency: 2,
          },
        ).pipe(
          Effect.map(([mergeRequest, users]) => {
            const author = mergeRequest.author?.login;
            const requested = (input.query?.trim() ? [] : mergeRequest.reviewerUsers).map(
              ({ id, ...actor }) => ({
                ...actor,
                id: String(id),
                kind: "user" as const,
                isRequested: true,
              }),
            );
            const listed = new Set(requested.map((reviewer) => reviewer.id));
            // Every reviewer id, not just the ones shown above: a reviewer GitLab sent without a
            // username can still turn up on the users page, and must read as requested there or
            // choosing them would ask again instead of taking the request back.
            const requestedIds = new Set(mergeRequest.reviewerIds.map(String));
            return {
              // The reviewers lead, and come from the merge request rather than the users page:
              // that page stops at a hundred, and somebody missing from it could not be taken off.
              // The author is dropped rather than shown unusable: GitLab refuses to make the person
              // who opened a merge request its reviewer.
              candidates: [
                ...requested,
                ...users.candidates
                  .filter((candidate) => candidate.login !== author && !listed.has(candidate.id))
                  .map((candidate) =>
                    requestedIds.has(candidate.id)
                      ? { ...candidate, isRequested: true }
                      : candidate,
                  ),
              ],
              truncated: users.rawCount >= MAX_PAGE_SIZE,
            };
          }),
        );
      },
    ),

    setReviewerRequest: Effect.fn("GitLabPullRequestCli.setReviewerRequest")(function (input) {
      return mergeRequestDetail(input).pipe(
        Effect.flatMap((mergeRequest) => {
          // GitLab replaces reviewer_ids wholesale.
          const ids = new Set(mergeRequest.reviewerIds);
          for (const reviewer of input.reviewers) {
            const id = Number(reviewer.id);
            if (!Number.isSafeInteger(id) || id <= 0) continue;
            if (input.requested) ids.add(id);
            else ids.delete(id);
          }
          return api({
            cwd: input.cwd,
            host: input.host,
            path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}`,
            method: "PUT",
            stdin: JSON.stringify({ reviewer_ids: [...ids] }),
          });
        }),
        Effect.asVoid,
      );
    }),

    runMergeRequestAction: Effect.fn("GitLabPullRequestCli.runMergeRequestAction")(
      function* (input) {
        // `glab mr merge` arms auto-merge and never disarms it, so the one direction the CLI has
        // no flag for is asked of GitLab directly through the same `api` passthrough the rest of
        // this module writes with.
        if (input.action === "delete-branch") return yield* deleteSourceBranch(input);
        if (input.action === "disable-auto-merge") {
          const result = yield* api({
            cwd: input.cwd,
            host: input.host,
            path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}/cancel_merge_when_pipeline_succeeds`,
            method: "POST",
          });
          // The other actions run `glab mr`, which prints prose rather than the merge request.
          const decoded = decodeMergeRequestDetailJson(result.stdout.trim());
          if (Result.isFailure(decoded)) return;
          // The decoder fills absent counts with zeros, which would be guesses here.
          const {
            additions: _additions,
            deletions: _deletions,
            changedFiles: _changedFiles,
            ...summary
          } = decoded.success;
          return summary;
        }
        if (input.action === "revert") return yield* revertMergeRequest(input);
        const executeMr = (subcommand: string, ...flags: ReadonlyArray<string>) =>
          gitlab.execute({
            cwd: input.cwd,
            host: input.host,
            args: ["mr", subcommand, String(input.number), "--repo", input.repository, ...flags],
          });
        const [subcommand, ...flags] = actionArgs(
          input.action,
          input.mergeMethod,
          input.mergeTrainsEnabled,
        );
        if (input.action === "merge" || input.action === "enable-auto-merge") {
          if (input.mergeMethod === "rebase") {
            // GitLab's rebase takes no SHA, so the reviewed head is checked just before it.
            if (input.expectedHeadSha !== undefined) {
              const current = yield* getDiffRefs(input);
              if (current.headSha !== input.expectedHeadSha) {
                return yield* new GitLabMutationRefusedError({
                  command: "glab",
                  cwd: input.cwd,
                  operation: "runMergeRequestAction",
                  reasons: [`the head is now ${current.headSha}, not ${input.expectedHeadSha}`],
                });
              }
            }
            // A rebase changes the source SHA, so wait for it before reading the merge guard.
            yield* executeMr("rebase");
          }
          const refs = yield* getDiffRefs(input);
          // After a rebase, the head checked above is replaced by its rebased commits.
          flags.push(
            "--sha",
            input.mergeMethod === "rebase" ? refs.headSha : (input.expectedHeadSha ?? refs.headSha),
          );
          if (input.removeAgentCreditsOnMerge === true) {
            // Read after the SHA guard, so a push since then fails the merge instead of
            // merging commits whose credits these messages don't cover.
            const messages = yield* graphqlRead({
              cwd: input.cwd,
              host: input.host,
              operation: "getMergeMessages",
              query: MERGE_MESSAGES_GRAPHQL_QUERY,
              variables: { fullPath: input.repository, iid: String(input.number) },
              decode: decodeMergeMessagesJson,
            });
            // glab drops an empty message, which would bring the credits back.
            const clean = (message: string) => {
              const cleaned = removeAgentCredits(message);
              return cleaned.trim() === "" ? (messages.title ?? message) : cleaned;
            };
            const merge = messages.merge === null ? null : clean(messages.merge);
            if (merge !== null && merge !== messages.merge) flags.push("--message", merge);
            const squashes = input.mergeMethod === "squash" || messages.squashOnMerge;
            const squash = messages.squash === null || !squashes ? null : clean(messages.squash);
            if (squash !== null && squash !== messages.squash) {
              // glab takes a squash message only alongside --squash, which changes nothing here.
              if (!flags.includes("--squash")) flags.push("--squash");
              flags.push("--squash-message", squash);
            }
          }
        }
        yield* executeMr(subcommand!, ...flags);
      },
    ),

    updateMergeRequest: Effect.fn("GitLabPullRequestCli.updateMergeRequest")(function (input) {
      return api({
        cwd: input.cwd,
        host: input.host,
        path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}`,
        method: "PUT",
        // Omitted fields remain unchanged; empty values clear them.
        stdin: JSON.stringify({
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.allowCollaboration === undefined
            ? {}
            : { allow_collaboration: input.allowCollaboration }),
        }),
      }).pipe(Effect.asVoid);
    }),

    commentOnMergeRequest: Effect.fn("GitLabPullRequestCli.commentOnMergeRequest")(
      function (input) {
        return api({
          cwd: input.cwd,
          host: input.host,
          path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}/notes`,
          method: "POST",
          // JSON avoids glab's coercion of numeric/boolean comment bodies.
          stdin: JSON.stringify({ body: input.body }),
        }).pipe(Effect.asVoid);
      },
    ),

    updateNote: Effect.fn("GitLabPullRequestCli.updateNote")(function (input) {
      return api({
        cwd: input.cwd,
        host: input.host,
        path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}/notes/${encodeURIComponent(
          input.noteId,
        )}`,
        method: "PUT",
        stdin: JSON.stringify({ body: input.body }),
      }).pipe(Effect.asVoid);
    }),

    listDiscussions: Effect.fn("GitLabPullRequestCli.listDiscussions")(function (input) {
      return discussionsPage({
        ...input,
        page: 1,
        collected: [],
        collectedDiffRefs: new Map(),
        collectedFindingIds: [],
      });
    }),

    submitReview: Effect.fn("GitLabPullRequestCli.submitReview")(function* (input) {
      const project = projectPath(input.repository);
      const mergeRequest = `projects/${project}/merge_requests/${input.number}`;
      // GitLab has no pending review, so a review is replayed as separate requests and a failure
      // leaves earlier ones posted. Requesting changes (GitLab 18.9+) goes first so an older
      // server fails before any comment lands; approval goes last so a half-sent review never
      // approves.
      if (input.verdict === "request-changes") {
        // GitLab keeps the verdict on the reviewer, so the viewer joins the reviewers first.
        const viewer = yield* viewerUsername(input);
        const target = { projectPath: input.repository, iid: String(input.number) };
        yield* graphqlMutation({
          cwd: input.cwd,
          host: input.host,
          operation: "submitReview",
          query: SET_SELF_AS_REVIEWER_MUTATION,
          variables: { ...target, reviewers: [viewer] },
        });
        yield* graphqlMutation({
          cwd: input.cwd,
          host: input.host,
          operation: "submitReview",
          query: REQUEST_CHANGES_MUTATION,
          variables: target,
        });
      }
      if (input.comments.length > 0) {
        const refs = yield* getDiffRefs(input);
        // Line comments are placed on the head read here, so it must be the one reviewed.
        if (input.expectedHeadSha !== undefined && refs.headSha !== input.expectedHeadSha) {
          return yield* new GitLabMutationRefusedError({
            command: "glab",
            cwd: input.cwd,
            operation: "submitReview",
            reasons: [`the head is now ${refs.headSha}, not ${input.expectedHeadSha}`],
          });
        }
        const rangedFileHeaders = input.comments.flatMap((comment) =>
          comment.startPosition !== undefined &&
          (comment.startPosition.kind !== "context" || comment.position.kind !== "context")
            ? [gitLabDiffHeader(comment.oldPath ?? comment.path, comment.path)]
            : [],
        );
        // Line codes only steer GitLab's highlight of a range, so an unreadable diff falls back
        // to codes without the other side's counter rather than blocking the review.
        const patch = yield* patchCovering(input, rangedFileHeaders, 1, "").pipe(
          Effect.orElseSucceed(() => ""),
        );
        yield* Effect.forEach(
          input.comments,
          (comment) =>
            gitLabLineRange(patch, comment).pipe(
              Effect.provideService(Digest.Digest, digest),
              Effect.flatMap((lineRange) =>
                api({
                  cwd: input.cwd,
                  host: input.host,
                  path: `${mergeRequest}/discussions`,
                  method: "POST",
                  stdin: JSON.stringify({
                    body: comment.body,
                    position: {
                      base_sha: refs.baseSha,
                      head_sha: refs.headSha,
                      start_sha: refs.startSha,
                      position_type: "text",
                      // Both paths are sent because GitLab resolves a position against both
                      // sides of the diff. They differ only for a renamed file, which is why the
                      // draft carries the name the file had before the change.
                      old_path: comment.oldPath ?? comment.path,
                      new_path: comment.path,
                      ...gitLabReviewPositionLines(comment.position),
                      ...lineRange,
                    },
                  }),
                }),
              ),
            ),
          { discard: true },
        );
      }
      if (input.body.trim().length > 0) {
        yield* api({
          cwd: input.cwd,
          host: input.host,
          path: `${mergeRequest}/notes`,
          method: "POST",
          // oxlint-disable-next-line effecttsgo/global-json-in-effect -- serializes a fixed literal body from an already typed string for the CLI's stdin
          stdin: JSON.stringify({ body: input.body }),
        });
      }
      if (input.verdict === "approve") {
        yield* api({
          cwd: input.cwd,
          host: input.host,
          path: `${mergeRequest}/approve`,
          method: "POST",
          // GitLab answers 409 when `sha` is no longer the merge request's head.
          ...(input.expectedHeadSha === undefined
            ? {}
            : // oxlint-disable-next-line effecttsgo/global-json-in-effect -- serializes a fixed literal body from an already typed string for the CLI's stdin
              { stdin: JSON.stringify({ sha: input.expectedHeadSha }) }),
        });
      }
    }),

    replyToDiscussion: Effect.fn("GitLabPullRequestCli.replyToDiscussion")(function (input) {
      return api({
        cwd: input.cwd,
        host: input.host,
        path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}/discussions/${encodeURIComponent(
          input.discussionId,
        )}/notes`,
        method: "POST",
        stdin: JSON.stringify({ body: input.body }),
      }).pipe(Effect.asVoid);
    }),

    setDiscussionResolution: Effect.fn("GitLabPullRequestCli.setDiscussionResolution")(
      function (input) {
        return api({
          cwd: input.cwd,
          host: input.host,
          path: `projects/${projectPath(input.repository)}/merge_requests/${input.number}/discussions/${encodeURIComponent(
            input.discussionId,
          )}`,
          method: "PUT",
          stdin: JSON.stringify({ resolved: input.resolved }),
        }).pipe(Effect.asVoid);
      },
    ),
  });

  // Callers name a project by its web path, which can start with the installation's URL prefix.
  const reading =
    <I extends GitLabCli.GitLabProjectRef, A>(
      run: (input: I) => Effect.Effect<A, GitLabPullRequestCliError>,
      purposeOf: (input: I) => GitLabCli.ProjectPathPurpose = () => "read",
    ) =>
    (input: I): Effect.Effect<A, GitLabPullRequestCliError> =>
      GitLabCli.onProjectRead(gitlab, input, (repository) => run({ ...input, repository }), {
        isNotFound: GitLabCli.isNotFound,
        fromCli: (error) => error,
        purpose: purposeOf(input),
      });
  const writing =
    <I extends GitLabCli.GitLabProjectRef, A>(
      run: (input: I) => Effect.Effect<A, GitLabPullRequestCliError>,
    ) =>
    (input: I): Effect.Effect<A, GitLabPullRequestCliError> =>
      gitlab
        .projectPath(input, "write")
        .pipe(Effect.flatMap((repository) => run({ ...input, repository })));

  return GitLabPullRequestCli.of({
    ...cli,
    listMergeRequests: reading(cli.listMergeRequests),
    getMergeRequestDetail: reading(
      (input) =>
        // Every view, watch and write permission check reads this first.
        cli.getMergeRequestDetail(input).pipe(Effect.tap(() => gitlab.confirmProjectPath(input))),
      (input) => (input.beforeWrite === true ? "write" : "read"),
    ),
    getListStates: reading(cli.getListStates),
    getMergeRequestFileStats: reading(cli.getMergeRequestFileStats),
    getMergeRequestWatchFingerprint: reading(cli.getMergeRequestWatchFingerprint),
    listNotes: reading(cli.listNotes),
    listReactions: reading(cli.listReactions),
    getFileRevisions: reading(cli.getFileRevisions),
    setReaction: writing(cli.setReaction),
    listCommits: reading(cli.listCommits),
    getMergeRequestDiff: reading(cli.getMergeRequestDiff),
    getMergeRequestDiffFileContents: reading(cli.getMergeRequestDiffFileContents),
    getProjectMergeCapabilities: reading(cli.getProjectMergeCapabilities),
    getMergeTrainEntry: reading(cli.getMergeTrainEntry),
    listProjectLabels: reading(cli.listProjectLabels),
    listLabelCandidates: reading(cli.listLabelCandidates),
    setLabels: writing(cli.setLabels),
    listProjectUsers: reading(cli.listProjectUsers),
    searchProjectReferences: reading(cli.searchProjectReferences),
    listReviewerCandidates: reading(cli.listReviewerCandidates),
    setReviewerRequest: writing(cli.setReviewerRequest),
    runMergeRequestAction: writing(cli.runMergeRequestAction),
    updateMergeRequest: writing(cli.updateMergeRequest),
    commentOnMergeRequest: writing(cli.commentOnMergeRequest),
    updateNote: writing(cli.updateNote),
    listDiscussions: reading(cli.listDiscussions),
    submitReview: writing(cli.submitReview),
    replyToDiscussion: writing(cli.replyToDiscussion),
    setDiscussionResolution: writing(cli.setDiscussionResolution),
  });
});

export const layer = Layer.effect(GitLabPullRequestCli, make);
