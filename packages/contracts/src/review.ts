import * as Schema from "effect/Schema";
import { GitRefName, NonBlankString, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { GitCommandError } from "./git.ts";
import { VcsError } from "./vcs.ts";

// An object id or HEAD, never an option-looking ref, since it is passed to git as a revision.
const ReviewMergeBase = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64}|HEAD)$/),
);

export const ReviewDiffChangeType = Schema.Literals([
  "change",
  "rename-pure",
  "rename-changed",
  "new",
  "deleted",
]);
export type ReviewDiffChangeType = typeof ReviewDiffChangeType.Type;

const ReviewDiffFileInput = Schema.Struct({
  path: Schema.NonEmptyString,
  previousPath: Schema.NullOr(Schema.NonEmptyString),
  sourceKind: Schema.Literals(["working-tree", "branch-range", "commit"]),
  // The preview's change type; the server still confirms a tracked path before relying on it.
  changeType: Schema.optionalKey(ReviewDiffChangeType),
});
export type ReviewDiffFileInput = typeof ReviewDiffFileInput.Type;

export const REVIEW_FILE_GROUP_LIMIT = 32;

export const ReviewDiffPreviewInput = Schema.Struct({
  cwd: NonBlankString,
  baseRef: Schema.optional(GitRefName),
  // A branch-range file read reuses its preview's merge base instead of resolving it again.
  mergeBase: Schema.optionalKey(ReviewMergeBase),
  commitSha: Schema.optional(TrimmedNonEmptyString),
  ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
  sourceKind: Schema.optionalKey(Schema.Literals(["working-tree", "branch-range"])),
  trackedOnly: Schema.optionalKey(Schema.Boolean),
  /** From a trackedOnly result, so the complete read adds only the untracked files. */
  completionToken: Schema.optionalKey(Schema.String),
  /** Opt into delta completion responses instead of resending tracked files. */
  completionDelta: Schema.optionalKey(Schema.Boolean),
  /** Attach per-file content fingerprints so patch caches survive unchanged refreshes. */
  includeFileFingerprints: Schema.optionalKey(Schema.Boolean),
  metadataOnly: Schema.optionalKey(Schema.Boolean),
  file: Schema.optionalKey(ReviewDiffFileInput),
  /**
   * Files of one comparison, answered with one source each. A file with no source in the answer
   * needs a read of its own. Send it only to a server with the `reviewFileGroups` capability:
   * others ignore it and diff everything.
   */
  files: Schema.optionalKey(
    Schema.Array(ReviewDiffFileInput).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(REVIEW_FILE_GROUP_LIMIT),
    ),
  ),
});
export type ReviewDiffPreviewInput = typeof ReviewDiffPreviewInput.Type;

export const ReviewBranchCommitsInput = Schema.Struct({
  cwd: NonBlankString,
  baseRef: Schema.optional(GitRefName),
});
export type ReviewBranchCommitsInput = typeof ReviewBranchCommitsInput.Type;

export const ReviewBranchCommitsResult = Schema.Struct({
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.String,
      subject: Schema.String,
      committedAt: Schema.String,
    }),
  ),
  truncated: Schema.Boolean,
});
export type ReviewBranchCommitsResult = typeof ReviewBranchCommitsResult.Type;

export const ReviewCommitGraphScope = Schema.Literals(["head", "all"]);
export type ReviewCommitGraphScope = typeof ReviewCommitGraphScope.Type;

export const ReviewCommitGraphRefKind = Schema.Literals(["head", "branch", "remote", "tag"]);
export type ReviewCommitGraphRefKind = typeof ReviewCommitGraphRefKind.Type;

export const ReviewCommitGraphRef = Schema.Struct({
  name: TrimmedNonEmptyString,
  kind: ReviewCommitGraphRefKind,
  /** True when HEAD currently points to this ref. */
  isCurrent: Schema.optionalKey(Schema.Boolean),
});
export type ReviewCommitGraphRef = typeof ReviewCommitGraphRef.Type;

export const ReviewCommitGraphInput = Schema.Struct({
  cwd: NonBlankString,
  scope: Schema.optionalKey(ReviewCommitGraphScope),
  /** Zero-based offset into the commit log for incremental pagination. */
  skip: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100_000)),
  ),
  /** Snapshot token from page 0 so paged reads stay anchored or detect history drift. */
  expectedSnapshotToken: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ReviewCommitGraphInput = typeof ReviewCommitGraphInput.Type;

export const ReviewCommitGraphUncommitted = Schema.Struct({
  fileCount: Schema.Int,
  stagedCount: Schema.Int,
  unstagedCount: Schema.Int,
  untrackedCount: Schema.Int,
  /** True when git status exceeded the output cap and counts are a lower bound. */
  truncated: Schema.optionalKey(Schema.Boolean),
});
export type ReviewCommitGraphUncommitted = typeof ReviewCommitGraphUncommitted.Type;

export const ReviewCommitGraphCommit = Schema.Struct({
  sha: TrimmedNonEmptyString,
  parents: Schema.Array(TrimmedNonEmptyString),
  subject: Schema.String,
  author: Schema.String,
  committedAt: Schema.String,
  refs: Schema.Array(ReviewCommitGraphRef),
});
export type ReviewCommitGraphCommit = typeof ReviewCommitGraphCommit.Type;

export const ReviewCommitGraphResult = Schema.Struct({
  isRepo: Schema.Boolean,
  /** Resolved HEAD commit SHA, or null for non-repos and unborn checkouts. */
  headSha: Schema.NullOr(TrimmedNonEmptyString),
  /** Newest first in `git log --date-order`, so every commit precedes its parents. */
  commits: Schema.Array(ReviewCommitGraphCommit),
  truncated: Schema.Boolean,
  /** Token anchoring incremental pagination to a consistent ref snapshot. */
  snapshotToken: Schema.optionalKey(TrimmedNonEmptyString),
  /** True when `expectedSnapshotToken` no longer matches the repository's history. */
  snapshotStale: Schema.optionalKey(Schema.Boolean),
  /** Present on page 0 when the working tree has staged, unstaged, or untracked changes. */
  uncommitted: Schema.optionalKey(ReviewCommitGraphUncommitted),
});
export type ReviewCommitGraphResult = typeof ReviewCommitGraphResult.Type;

export const ReviewDiffPreviewSourceKind = Schema.Literals([
  "working-tree",
  "branch-range",
  "commit",
]);
export type ReviewDiffPreviewSourceKind = typeof ReviewDiffPreviewSourceKind.Type;

export const ReviewDiffFileStat = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.NullOr(Schema.String),
  // Older servers omit it.
  changeType: Schema.optionalKey(ReviewDiffChangeType),
  additions: Schema.Number,
  deletions: Schema.Number,
  // Content identity for patch cache invalidation; present only when requested.
  fingerprint: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ReviewDiffFileStat = typeof ReviewDiffFileStat.Type;

export const ReviewDiffPreviewSource = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: ReviewDiffPreviewSourceKind,
  title: TrimmedNonEmptyString,
  commitSubject: Schema.optionalKey(TrimmedNonEmptyString),
  baseRef: Schema.NullOr(GitRefName),
  headRef: Schema.NullOr(GitRefName),
  // Branch-range only; older servers omit it.
  mergeBase: Schema.optionalKey(ReviewMergeBase),
  diff: Schema.String,
  diffHash: TrimmedNonEmptyString,
  truncated: Schema.Boolean,
  patchesDeferred: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(Schema.Array(ReviewDiffFileStat)),
});
export type ReviewDiffPreviewSource = typeof ReviewDiffPreviewSource.Type;

export const ReviewDiffFileContentsInput = Schema.Struct({
  cwd: NonBlankString,
  sourceKind: ReviewDiffPreviewSourceKind,
  changeType: ReviewDiffChangeType,
  baseRef: Schema.NullOr(GitRefName),
  headRef: Schema.NullOr(GitRefName),
  oldPath: Schema.NonEmptyString,
  newPath: Schema.NonEmptyString,
});
export type ReviewDiffFileContentsInput = typeof ReviewDiffFileContentsInput.Type;

export const ReviewDiffFileContentsResult = Schema.Struct({
  oldContents: Schema.String,
  newContents: Schema.String,
});
export type ReviewDiffFileContentsResult = typeof ReviewDiffFileContentsResult.Type;

export const ReviewDiffPreviewResult = Schema.Struct({
  cwd: NonBlankString,
  generatedAt: Schema.DateTimeUtc,
  sources: Schema.Array(ReviewDiffPreviewSource),
  incomplete: Schema.optionalKey(Schema.Boolean),
  completionToken: Schema.optionalKey(Schema.String),
  completionMode: Schema.optionalKey(Schema.Literals(["unchanged", "append-files"])),
});
export type ReviewDiffPreviewResult = typeof ReviewDiffPreviewResult.Type;

export const ReviewDiffPreviewError = Schema.Union([VcsError, GitCommandError]);
export type ReviewDiffPreviewError = typeof ReviewDiffPreviewError.Type;
