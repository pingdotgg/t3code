import * as NodeBuffer from "node:buffer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's file info has no change time.
import * as NodeFSP from "node:fs/promises";

import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import type { WorktreeSubmodules } from "@t3tools/contracts/environment";
import {
  GitCommandError,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsInitInput,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsPullResult,
  type VcsRemoveWorktreeInput,
  type VcsStatusInput,
  type VcsStatusResult,
} from "@t3tools/contracts/git";
import type {
  ReviewBranchCommitsInput,
  ReviewBranchCommitsResult,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
} from "@t3tools/contracts/review";
import {
  VcsCheckpointLinkRemovalError,
  VcsCheckpointSizeLimitError,
  VcsCheckpointStorageError,
  VcsProcessExitError,
  VcsRepositoryDetectionError,
  VcsUnsupportedOperationError,
  type VcsError,
} from "@t3tools/contracts/vcs";
import { isMissingExecutable } from "@t3tools/source-control-core/server/discovery";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { quoteGitPatchPath, unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { parseGitfileTarget } from "../project/worktreeContainer.ts";
import {
  makeGitVcsDriverCore,
  PATCH_RENDER_PREFIX_ARGS,
  splitNullSeparatedGitStdoutPaths,
} from "./GitVcsDriverCore.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import * as CheckpointCaptureIndex from "./checkpointCaptureIndex.ts";
import * as CheckpointMovedFiles from "./checkpointMovedFiles.ts";
import {
  IN_PROCESS_INDEX_DIFF_MAX_BYTES,
  IN_PROCESS_INDEX_MAX_BYTES,
  indexHasAdditionalEntries,
  type IndexMetadata,
  inspectIndex,
} from "./gitIndexStat.ts";
import * as CheckpointTargetedRestore from "./checkpointTargetedRestore.ts";
import { releaseIndexLock } from "./gitIndexLock.ts";
import { indexRefreshCreatedAt } from "./gitIndexRefreshCopy.ts";
import { makeLooseCheckpointRefs } from "./gitLooseCheckpointRef.ts";
import { EXCLUDE_NUL_FILES, isNulFileFailure } from "./gitNulFiles.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";
import type { PreparedCheckout } from "./worktreeCheckoutCache.ts";

export interface ExecuteGitInput {
  readonly operation: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string | Uint8Array;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number | null;
  readonly maxOutputBytes?: number;
  readonly decodeStdout?: (bytes: Uint8Array) => string;
  readonly appendTruncationMarker?: boolean;
  /** With appendTruncationMarker, line callbacks continue beyond the buffer cap for progress-only consumers. */
  readonly keepLineCallbacksAfterTruncation?: boolean;
  /** With appendTruncationMarker, ends Git at the cap instead of reading the rest; exits 0. */
  readonly stopAtOutputLimit?: boolean;
  readonly progress?: ExecuteGitProgress;
  /** Writes .git/config, which every worktree shares and Git locks without waiting. */
  readonly writesSharedConfig?: boolean;
  /** A push: the one command `RepositoryHooks` "approved-push" lets run the repository's hooks. */
  readonly pushes?: boolean;
  /** Background work the server could skip: on Linux the OOM killer takes it before agents. */
  readonly raisesOomScore?: boolean;
}

export interface ExecuteGitResult {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export class GitNothingToCommitError extends Schema.TaggedError<GitNothingToCommitError>()(
  "GitNothingToCommitError",
  {
    operation: Schema.String,
    cwd: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Nothing to commit in ${this.operation} (${this.cwd}): ${this.detail}`;
  }
}

export interface GitStatusDetails {
  isRepo: boolean;
  sourceControlProvider?: VcsStatusResult["sourceControlProvider"];
  hasOriginRemote: boolean;
  isDefaultBranch: boolean;
  branch: string | null;
  headSha?: string;
  upstreamRef: string | null;
  hasWorkingTreeChanges: boolean;
  workingTree: VcsStatusResult["workingTree"];
  branchChanges?: VcsStatusResult["branchChanges"];
  hasUpstream: boolean;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
}

export interface GitLocalStatusOptions {
  readonly includeDivergence?: boolean;
  readonly includeBranchChanges?: boolean;
  /** Git actions can skip line counts. Branch totals still need the shared diff. */
  readonly includeNumstat?: boolean;
  /** Guards that act on a clean tree must not use the relaxed drive-mount check. */
  readonly fullStatCheck?: boolean;
}

export interface GitRemoteStatusDetails {
  isRepo: boolean;
  hasPrimaryRemote: boolean;
  defaultBranch: string | null;
  isDefaultBranch: boolean;
  branch: string | null;
  upstreamRef: string | null;
  hasUpstream: boolean;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
}

export interface GitPreparedCommitContext {
  stagedSummary: string;
  stagedPatch: string;
}

export interface ExecuteGitProgress {
  readonly onStdoutLine?: (line: string) => Effect.Effect<void, never>;
  readonly onStderrLine?: (line: string) => Effect.Effect<void, never>;
  readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
  readonly onHookFinished?: (input: {
    hookName: string;
    exitCode: number | null;
    durationMs: number | null;
    /** Run by a Git that one of this command's hooks started, not by the command itself. */
    nested: boolean;
  }) => Effect.Effect<void, never>;
}

export interface CreateWorktreeProgress {
  /**
   * Runs uninterruptibly once the worktree exists; from then on the caller owns its cleanup.
   * For new-branch calls on Git supporting add --reason, cancellation before the claim removes what it made.
   */
  readonly onWorktreeClaimed?: (path: string) => Effect.Effect<void, never>;
  /** Runs uninterruptibly once this call has made the new branch, before the checkout starts. */
  readonly onBranchCreated?: () => Effect.Effect<void, never>;
  readonly onCheckoutProgress?: (input: {
    percent: number;
    completed: number;
    total: number;
  }) => Effect.Effect<void, never>;
  readonly onSubmodulesStarted?: () => Effect.Effect<void, never>;
  readonly onSubmodulesDisabled?: (input: {
    source: "settings" | "t3.json";
  }) => Effect.Effect<void, never>;
  readonly onSubmoduleLine?: (line: string) => Effect.Effect<void, never>;
  readonly onSubmodulesFinished?: (input: {
    ok: boolean;
    detail: string | null;
  }) => Effect.Effect<void, never>;
}

export interface CreateWorktreeOptions {
  readonly progress?: CreateWorktreeProgress;
  /** Null or omitted defers to the checkout's t3.json. */
  readonly submodules?: WorktreeSubmodules | null;
  readonly worktreesDirectory?: string;
  /** Clone the checkout from the macOS worktree checkout cache. */
  readonly fastCheckout?: boolean;
  /** From `prepareWorktreeCheckout`; its scope must stay open until the worktree exists. */
  readonly preparedCheckout?: PreparedCheckout | undefined;
  /**
   * The caller writes the index right away, so finish the index refresh before returning instead
   * of swapping it in later under index.lock.
   */
  readonly refreshIndexBeforeReturning?: boolean;
  /** Repeat it on a retry: a checkout that this launch made and whose hook failed is used again. */
  readonly launchId?: string;
  /** Whether somebody else works in that checkout by now, so the retry must leave it alone. */
  readonly checkoutIsTaken?: (worktreePath: string) => Effect.Effect<boolean>;
}

export interface GitCommitProgress {
  readonly onOutputLine?: (input: {
    stream: "stdout" | "stderr";
    text: string;
  }) => Effect.Effect<void, never>;
  readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
  readonly onHookFinished?: (input: {
    hookName: string;
    exitCode: number | null;
    durationMs: number | null;
  }) => Effect.Effect<void, never>;
}

export interface GitCommitOptions {
  readonly timeoutMs?: number;
  readonly progress?: GitCommitProgress;
  /** Fails, committing and staging nothing, when the checkout is on another branch. */
  readonly expectedBranch?: string;
  readonly stage?: {
    readonly filePaths?: readonly string[];
    /** The caller has not run `prepareCommitContext`, so an empty result must keep the index. */
    readonly unverified?: boolean;
  };
}

export interface GitDeleteLocalBranchInput {
  readonly cwd: string;
  readonly refName: string;
  readonly force?: boolean;
}

export interface GitPushResult {
  status: "pushed" | "skipped_up_to_date";
  branch: string;
  upstreamBranch?: string | undefined;
  /** Set when `upstreamBranch` is on a configured push remote instead of the tracked upstream. */
  pushRemote?: string | undefined;
  setUpstream?: boolean | undefined;
}

export interface GitPushTarget {
  remoteName: string;
  branchName: string;
  /** The tracked upstream is current, yet pushes go to this configured push remote. */
  viaPushRemote: boolean;
}

export interface GitRangeContext {
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
}

export interface GitRenameBranchInput {
  exactName?: boolean;
  cwd: string;
  oldBranch: string;
  newBranch: string;
}

export interface GitRenameBranchResult {
  branch: string;
}

export interface GitFetchRefInput {
  cwd: string;
  /** A ref on the primary remote, or on `remoteName`, such as a host's change request head ref. */
  ref: string;
  remoteName?: string;
}

export interface GitResolveCommitInput {
  cwd: string;
  revision: string;
}

export interface GitResolveCommitResult {
  commitSha: string;
}

export interface GitRefreshCheckedOutBranchInput {
  cwd: string;
  targetCommit: string;
  /** Branch the caller expects checked out; another branch switched in meanwhile is left alone. */
  branch?: string | undefined;
  /** Pre-fetch upstream commit; resetting away is safe only if HEAD stayed here. */
  resetWhenHeadCommit?: string | null | undefined;
}

export interface GitRefreshCheckedOutBranchResult {
  headCommit: string;
  moved: boolean;
  onTarget: boolean;
}

export interface GitEnsureRemoteInput {
  cwd: string;
  preferredName: string;
  url: string;
}

export interface GitFetchRemoteBranchInput {
  cwd: string;
  remoteName: string;
  remoteBranch: string;
  localBranch: string;
}

export interface GitFetchRemoteTrackingBranchInput {
  cwd: string;
  remoteName: string;
  remoteBranch: string;
}

export interface GitFetchRemoteInput {
  cwd: string;
  remoteName: string;
  refName?: string;
}

export interface GitRemoteExistsInput {
  cwd: string;
  remoteName: string;
}

export interface GitRemoteBranchExistsInput extends GitRemoteExistsInput {
  refName: string;
}

export interface GitResolveRemoteTrackingCommitInput {
  cwd: string;
  refName: string;
  fallbackRemoteName: string;
}

export interface GitResolveRemoteTrackingCommitResult {
  commitSha: string;
  remoteRefName: string;
}

export interface GitFetchWorktreeBaseCommitInput {
  cwd: string;
  refName: string;
}

export interface GitCreateBranchInput {
  readonly cwd: string;
  readonly branch: string;
  readonly startPoint: string;
}

export interface GitWriteConfigValueInput {
  readonly cwd: string;
  readonly key: string;
  readonly value: string;
}

export interface GitWorktreeBaseRemote {
  remoteName: string;
  branchName: string;
}

export interface GitSetBranchUpstreamInput {
  cwd: string;
  branch: string;
  remoteName: string;
  remoteBranch: string;
}

export interface GitRemoteStatusOptions {
  readonly refreshUpstream?: boolean;
  /** False skips the base-branch lookups and reports `aheadOfDefaultCount`, and `aheadCount` without an upstream, as 0. */
  readonly includeAheadOfDefault?: boolean;
  /** Fail if Git cannot compare a tracked branch, so a failed read cannot suppress a push. */
  readonly requireUpstreamDivergence?: boolean;
}

/**
 * Set by a one-time reader, such as the startup automatic pull, that has no later poll to see a
 * slow status fetch land. Its status read waits for a running fetch instead of using the last
 * fetched references after five seconds. The fetch keeps its own safety limit.
 */
export const AwaitStatusFetch = Context.Reference<boolean>("t3/vcs/AwaitStatusFetch", {
  defaultValue: () => false,
});

/**
 * The hooks Git would run for a push from a checkout, and a digest of what the named files hold.
 * What those files go on to run is not part of it.
 */
export interface PushHooks {
  /**
   * The files the digest covers: each hook file Git starts and, where that is the shim husky 9
   * and Vite+ install, the runner `h` beside it and the script of the hook's name one directory up.
   */
  readonly files: ReadonlyArray<string>;
  /** The hooks Git's configuration defines for a push (`hook.<name>.command`), which Git 2.54 runs too. */
  readonly commands: ReadonlyArray<{ readonly name: string; readonly command: string }>;
  /**
   * Changes when one of `files` is added, removed, moved or edited, or one of `commands` changes
   * or is started at another point of the push.
   */
  readonly digest: string;
}

/** A push was about to run hooks other than the ones approved; `hooks` is what would run now. */
export class PushHooksUnapprovedError extends Schema.TaggedError<PushHooksUnapprovedError>()(
  "PushHooksUnapprovedError",
  {
    files: Schema.Array(Schema.String),
    commands: Schema.Array(Schema.Struct({ name: Schema.String, command: Schema.String })),
    digest: Schema.String,
  },
) {
  override get message(): string {
    return "The repository's push hooks are not the ones that were approved.";
  }
}

/**
 * Which repository hooks Git runs for the calling work. "approved-push" runs them for the push
 * alone, while they are what `digest` was taken from (null: none approved): the driver reads them
 * again as its last step before starting that push and lets it start those and no other.
 * Everything else runs with hooks off: no hooks directory and no configured hook.
 */
export type RepositoryHooksPolicy =
  | { readonly _tag: "all" }
  | { readonly _tag: "none" }
  | { readonly _tag: "approved-push"; readonly digest: string | null };

export const RepositoryHooks = Context.Reference<RepositoryHooksPolicy>("t3/vcs/RepositoryHooks", {
  defaultValue: () => ({ _tag: "all" }),
});

export const BackgroundGitWork = VcsProcess.BackgroundGitWork;

export interface SavedWorktreeHead {
  readonly savedRef: string;
  /** What to check out: the branch, or `savedRef` for a detached HEAD or a branch since deleted. */
  readonly refName: string;
}

export const STAGED_RESTORE = ".t3-restore-";

export class GitVcsDriver extends Context.Service<
  GitVcsDriver,
  {
    readonly execute: (input: ExecuteGitInput) => Effect.Effect<ExecuteGitResult, GitCommandError>;
    readonly status: (input: VcsStatusInput) => Effect.Effect<VcsStatusResult, GitCommandError>;
    readonly readNonDefaultBranch: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
    readonly readCurrentBranch: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
    readonly statusDetails: (
      cwd: string,
      options?: Pick<GitLocalStatusOptions, "includeNumstat">,
    ) => Effect.Effect<GitStatusDetails, GitCommandError>;
    readonly statusDetailsLocal: (
      cwd: string,
      options?: GitLocalStatusOptions,
    ) => Effect.Effect<GitStatusDetails, GitCommandError>;
    readonly statusDetailsRemote: (
      cwd: string,
      options?: GitRemoteStatusOptions,
    ) => Effect.Effect<GitRemoteStatusDetails, GitCommandError>;
    /** Refs used by an explicit refresh and its branch-picker digest. */
    readonly readStatusRefreshRefs: (cwd: string) => Effect.Effect<string | null>;
    readonly readStatusPoll: (
      cwd: string,
      branch: string | null,
      refreshUpstream: boolean,
    ) => Effect.Effect<{
      readonly inputStamp: string;
      readonly inputStampAfterLookup: Effect.Effect<string | null>;
      readonly details: GitRemoteStatusDetails;
      /** Changes whenever the repository's refs may have moved, including by a background fetch. */
      readonly refsGeneration: number;
    } | null>;
    /** Branch-picker digest input, including worktree paths. */
    readonly readRefSnapshot: (cwd: string, refs?: string) => Effect.Effect<string | null>;
    readonly prepareCommitContext: (
      cwd: string,
      filePaths?: readonly string[],
      options?: { readonly includePatch?: boolean },
    ) => Effect.Effect<GitPreparedCommitContext | null, GitCommandError>;
    readonly commit: (
      cwd: string,
      subject: string,
      body: string,
      options?: GitCommitOptions,
    ) => Effect.Effect<
      {
        commitSha: string;
        /** Git recorded the commit, but the real index still holds the pre-commit selection. */
        indexSyncFailed?: boolean;
      },
      GitCommandError | GitNothingToCommitError
    >;
    readonly pushCurrentBranch: (
      cwd: string,
      fallbackBranch: string | null,
      options?: {
        readonly remoteName?: string | null;
        /** Fails, pushing nothing, when the checkout is on another branch. */
        readonly expectedBranch?: string | undefined;
      },
    ) => Effect.Effect<GitPushResult, GitCommandError>;
    /** The hooks a push from `cwd` would run now; null when it would run none. */
    readonly pushHooks: (cwd: string) => Effect.Effect<PushHooks | null, GitCommandError>;
    /** Where `pushCurrentBranch` would push the checked-out branch; null with no remote or when Git picks. */
    readonly resolvePushTarget: (
      cwd: string,
      current: { readonly branch: string; readonly hasUpstream: boolean },
    ) => Effect.Effect<GitPushTarget | null, GitCommandError>;
    readonly readRangeContext: (
      cwd: string,
      baseRef: string,
    ) => Effect.Effect<GitRangeContext, GitCommandError>;
    readonly getReviewBranchCommits: (
      input: ReviewBranchCommitsInput,
    ) => Effect.Effect<ReviewBranchCommitsResult, GitCommandError>;
    readonly getReviewDiffPreview: (
      input: ReviewDiffPreviewInput,
    ) => Effect.Effect<ReviewDiffPreviewResult, GitCommandError>;
    readonly getReviewDiffFileContents: (
      input: ReviewDiffFileContentsInput,
    ) => Effect.Effect<ReviewDiffFileContentsResult, GitCommandError>;
    readonly readConfigValue: (
      cwd: string,
      key: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    /**
     * The branch, named as on the host, that T3 recorded `branch` was cut from. Null when none
     * was recorded.
     */
    readonly readBranchBase: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly resolveBranchName: (
      cwd: string,
      refName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly listRefs: (
      input: VcsListRefsInput,
    ) => Effect.Effect<VcsListRefsResult, GitCommandError>;
    readonly pullCurrentBranch: (cwd: string) => Effect.Effect<VcsPullResult, GitCommandError>;
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    /**
     * Starts cloning the cached checkout nearest `refName`, so a caller that must first fetch the
     * worktree's commit has the files by then. Returns at once, and closing the scope deletes a
     * clone no worktree took. The commit itself is still only read by `createWorktree`.
     */
    readonly prepareWorktreeCheckout: (
      cwd: string,
      refName: string,
    ) => Effect.Effect<PreparedCheckout, never, Scope.Scope>;
    /**
     * Checks out a worktree's submodules as worktree creation does, honoring the same setting.
     * Best effort: a failure is logged and leaves them incomplete.
     */
    readonly updateWorktreeSubmodules: (
      worktreePath: string,
      options?: Pick<CreateWorktreeOptions, "progress" | "submodules">,
    ) => Effect.Effect<void>;
    /** Deletes the macOS worktree checkout cache in the background. */
    readonly clearWorktreeCheckoutCache: Effect.Effect<void>;
    /** Force-updates local `branch` to the primary remote's `ref`. */
    readonly fetchRefIntoBranch: (
      input: GitFetchRefInput & { readonly branch: string },
    ) => Effect.Effect<void, GitCommandError>;
    readonly fetchRefCommit: (
      input: GitFetchRefInput,
    ) => Effect.Effect<GitResolveCommitResult, GitCommandError>;
    readonly resolveCommit: (
      input: GitResolveCommitInput,
    ) => Effect.Effect<GitResolveCommitResult, GitCommandError>;
    readonly refreshCheckedOutBranch: (
      input: GitRefreshCheckedOutBranchInput,
    ) => Effect.Effect<GitRefreshCheckedOutBranchResult, GitCommandError>;
    readonly ensureRemote: (input: GitEnsureRemoteInput) => Effect.Effect<string, GitCommandError>;
    readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
    readonly resolvePublishedBranchRef: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly resolveDefaultBranchName: (
      cwd: string,
      remoteName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly fetchRemote: (input: GitFetchRemoteInput) => Effect.Effect<void, GitCommandError>;
    readonly remoteExists: (input: GitRemoteExistsInput) => Effect.Effect<boolean, GitCommandError>;
    readonly remoteBranchExists: (
      input: GitRemoteBranchExistsInput,
    ) => Effect.Effect<boolean, GitCommandError>;
    readonly resolveRemoteTrackingCommit: (
      input: GitResolveRemoteTrackingCommitInput,
    ) => Effect.Effect<GitResolveRemoteTrackingCommitResult, GitCommandError>;
    readonly resolveWorktreeBaseRemote: (
      input: GitFetchWorktreeBaseCommitInput,
    ) => Effect.Effect<GitWorktreeBaseRemote | null, GitCommandError>;
    /**
     * Fetches the configured upstream, explicit remote ref, or origin; null uses the local base.
     * A caller that already ran `resolveWorktreeBaseRemote` passes its result as `remote`.
     */
    readonly fetchWorktreeBaseCommit: (
      input: GitFetchWorktreeBaseCommitInput & { readonly remote?: GitWorktreeBaseRemote },
    ) => Effect.Effect<GitResolveRemoteTrackingCommitResult | null, GitCommandError>;
    readonly fetchRemoteBranch: (
      input: GitFetchRemoteBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly fetchRemoteTrackingBranch: (
      input: GitFetchRemoteTrackingBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly setBranchUpstream: (
      input: GitSetBranchUpstreamInput,
    ) => Effect.Effect<void, GitCommandError>;
    /** Tracks the start point like `git branch` does. */
    readonly createBranch: (input: GitCreateBranchInput) => Effect.Effect<void, GitCommandError>;
    readonly writeConfigValue: (
      input: GitWriteConfigValueInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly removeWorktree: (
      input: VcsRemoveWorktreeInput & {
        readonly allowUntracked?: boolean;
        readonly headState?: string | undefined;
      },
    ) => Effect.Effect<void, GitCommandError>;
    /**
     * Forgets the worktree at `path` when its folder is missing or empty, and the one on `branch`
     * when its folder is missing. Keeps registrations whose index cannot be verified clean.
     */
    readonly pruneWorktrees: (input: {
      readonly cwd: string;
      readonly path: string;
      readonly branch?: string;
      /** Also forgets one whose folder has files but no `.git`. */
      readonly keepsFiles?: boolean;
    }) => Effect.Effect<void, GitCommandError>;
    /**
     * Records what the worktree at `path` has checked out, then runs `removal`, for a thread that
     * can resume there. `branch` is the one it would come back on, so that needs no record.
     * `removal` passes `headState` on, so that a worktree whose detached HEAD moved after this
     * stays. A branch outlasts its worktree, so on one it is undefined.
     */
    readonly removeKeepingHead: <A, E, R>(
      input: { readonly path: string; readonly branch: string | null },
      removal: (headState: string | undefined) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | GitCommandError, R>;
    readonly findSavedWorktreeHead: (input: {
      readonly cwd: string;
      readonly path: string;
    }) => Effect.Effect<SavedWorktreeHead | null, GitCommandError>;
    /** Whether `restoreDeletedWorktree` can. Not with submodules. */
    readonly holdsDeletedWorktreeHead: (input: {
      readonly cwd: string;
      readonly path: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    /**
     * Checks a worktree whose folder is gone out on what Git still holds for it. What is in the
     * folder stays, and `.git` comes last. `AlreadyExists` names what has to be moved away first.
     * False with nothing to restore.
     * A failure can leave a `STAGED_RESTORE` folder beside it, which only a person removes.
     */
    readonly restoreDeletedWorktree: (input: {
      readonly cwd: string;
      readonly path: string;
    }) => Effect.Effect<
      boolean,
      GitCommandError | PlatformError.PlatformError | Cause.UnknownError | Cause.NoSuchElementError
    >;
    readonly forgetWorktreeHead: (input: {
      readonly cwd: string;
      readonly saved: SavedWorktreeHead;
    }) => Effect.Effect<void, GitCommandError>;
    /** `include` skips registrations before their per-worktree Git probe. */
    readonly listWorktreePaths: (
      cwd: string,
      include?: (worktree: string) => boolean,
    ) => Effect.Effect<string[], GitCommandError>;
    /** The checkout holding this local branch, "" when free, null when Git cannot tell. */
    readonly readBranchWorktree: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    /** The path Git registered for the repository's worktree at `worktree`, or null. */
    readonly findWorktreePath: (
      cwd: string,
      worktree: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly deleteLocalBranch: (
      input: GitDeleteLocalBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly renameBranch: (
      input: GitRenameBranchInput,
    ) => Effect.Effect<GitRenameBranchResult, GitCommandError>;
    readonly createRef: (
      input: VcsCreateRefInput & { readonly startPoint?: string },
    ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
    readonly switchRef: (
      input: VcsSwitchRefInput,
    ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
    readonly initRepo: (input: VcsInitInput) => Effect.Effect<void, GitCommandError>;
    /** Drops cached refs after something outside this driver changed them, such as a clone into `cwd`. */
    readonly invalidateRefs: (cwd: string) => Effect.Effect<void>;
    readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
  }
>()("t3/vcs/GitVcsDriver") {}

const WORKSPACE_FILES_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const FLAGGED_INDEX_ENTRIES_MAX_BYTES = 1024 * 1024;
const CHECKPOINT_NEW_OBJECTS_MAX_BYTES = 256 * 1024 * 1024;
// Each submodule takes several Git processes, and VcsProcess runs eight at once for everyone.
const SUBMODULE_CAPTURE_CONCURRENCY = 4;
const CHECKPOINT_RECOVERY_MAX_CANDIDATES = 64;
const CHECKPOINT_RECOVERY_TIMEOUT = "5 seconds";
const CHECKPOINT_PREPARATION_TIMEOUT_MS = 5 * 60_000;
const STALE_CHECKPOINT_SCRATCH_MAX_AGE_MS = 60 * 60_000;
const CHECKPOINT_INDEX_PREFIX = "t3-checkpoint-index-t";
const parseCheckpointIndexCreatedAt = (name: string): number | null => {
  if (!name.startsWith(CHECKPOINT_INDEX_PREFIX)) return null;
  const rest = name.slice(CHECKPOINT_INDEX_PREFIX.length);
  const dash = rest.indexOf("-");
  if (dash <= 0) return null;
  const raw = rest.slice(0, dash);
  if (!/^\d+$/.test(raw)) return null;
  const ms = Number(raw);
  return Number.isSafeInteger(ms) ? ms : null;
};
const GIT_CHECK_IGNORE_MAX_STDIN_BYTES = 256 * 1024;
const isTransientRemovalError = (error: PlatformError.PlatformError) =>
  error.reason._tag === "Busy" ||
  error.reason._tag === "PermissionDenied" ||
  error.reason._tag === "DirectoryNotEmpty";
// Reflog subjects that only point a ref at an existing commit. Anything else counts as creating
// one, so an unknown subject keeps its commit attributed.
const REF_MOVE_REFLOG_SUBJECT =
  /^(?:$|(?:checkout|reset|branch|clone|fetch)\b|[^:]*\((?:start|finish|abort|reset)\): |(?:merge|pull|rebase|cherry-pick)\b[^()]*: fast-forward$)/i;

function parseCheckpointReflogEntry(line: string) {
  const [commit = "", selector = "", ...subject] = line.split(" ");
  return {
    commit,
    fetched: selector.startsWith("refs/remotes/"),
    subject: subject.join(" "),
  };
}

function isLocalReflogCreation(entry: ReturnType<typeof parseCheckpointReflogEntry>) {
  return !entry.fetched && !REF_MOVE_REFLOG_SUBJECT.test(entry.subject);
}

// A reflog file's line: "<old> <new> <name> <<email>> <seconds> <zone>\t<subject>".
const REFLOG_FILE_LINE = /^[0-9a-f]+ ([0-9a-f]+) [^>]*> (\d+) [+-]\d{4}/;
// U+FFFD replaces bytes that are not UTF-8. Git allows none of the others in a ref name, and
// for-each-ref would read some as a pattern.
const UNLISTABLE_REF_NAME = /[\uFFFD\x00-\x20\x7f*?[\\]/;
// Past this many refs, searching the whole namespace costs about as much as naming each.
const MOVED_REFS_LIMIT = 1_000;

// Whether a reflog file may hold an entry from `since` on that moved its ref to one of `commits`,
// or to any commit when null. --max-age skips older entries and reads on, so every line counts.
// A line in an unexpected shape is left for Git to judge.
function reflogMayHaveMoved(reflog: string, since: number, commits: ReadonlySet<string> | null) {
  for (const line of reflog.split("\n")) {
    if (line === "") continue;
    const [, commit = "", seconds] = REFLOG_FILE_LINE.exec(line) ?? [];
    if (seconds === undefined) return true;
    if (Number(seconds) >= since && (commits === null || commits.has(commit))) return true;
  }
  return false;
}

const nowFreshness = Effect.fn("GitVcsDriver.nowFreshness")(function* () {
  const now = yield* DateTime.now;
  return {
    source: "live-local" as const,
    observedAt: now,
    expiresAt: Option.none(),
  };
});

function chunkPathsForGitCheckIgnore(relativePaths: ReadonlyArray<string>): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let chunkBytes = 0;

  for (const relativePath of relativePaths) {
    const relativePathBytes = Buffer.byteLength(relativePath) + 1;
    if (chunk.length > 0 && chunkBytes + relativePathBytes > GIT_CHECK_IGNORE_MAX_STDIN_BYTES) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }

    chunk.push(relativePath);
    chunkBytes += relativePathBytes;

    if (chunkBytes >= GIT_CHECK_IGNORE_MAX_STDIN_BYTES) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
  }

  if (chunk.length > 0) {
    chunks.push(chunk);
  }

  return chunks;
}

function parseGitRemoteVerboseOutput(
  output: string,
): Map<string, { url?: string; pushUrl?: string }> {
  const remotes = new Map<string, { url?: string; pushUrl?: string }>();
  for (const line of output.split(/\r?\n/)) {
    // Git uses a tab before the URL and one space before the direction; both can occur in URLs.
    // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
    const match = /^([^\t]+)\t(.+) \((fetch|push)\)(?:\s+\[[^\]]+\])?$/.exec(line);
    if (!match) {
      continue;
    }

    const name = match[1];
    const url = match[2];
    const direction = match[3];
    if (!name || !url || !direction) {
      continue;
    }
    const remote = remotes.get(name) ?? {};
    if (direction === "fetch") {
      remote.url = url;
    } else {
      remote.pushUrl = url;
    }
    remotes.set(name, remote);
  }
  return remotes;
}

// Trace output and deprecation warnings can precede Git's own message, so check every line.
const hasStderrLine = (stderr: string, prefixes: ReadonlyArray<string>) =>
  stderr.split("\n").some((line) => prefixes.some((prefix) => line.startsWith(prefix)));

/** Operation of the error raised when Git cannot say whether a cwd is a work tree. */
export const WORK_TREE_PROBE_OPERATION = "GitVcsDriver.probeWorkTree";

const gitCommand = Effect.fn("GitVcsDriver.gitCommand")(
  (
    process: VcsProcess.VcsProcess["Service"],
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly stdin?: string;
      readonly onSpawn?: () => void;
      readonly onStdoutChunk?: (chunk: Uint8Array) => void;
      readonly env?: NodeJS.ProcessEnv;
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
      readonly outputMode?: VcsProcess.VcsProcessInput["outputMode"];
      readonly appendTruncationMarker?: boolean;
      readonly classifyFailure?: VcsProcess.VcsProcessInput["classifyFailure"];
    },
  ) =>
    process.run({
      operation,
      command: "git",
      args: ["-C", cwd, ...args],
      cwd,
      spawnCwd: globalThis.process.cwd(),
      ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options?.onSpawn !== undefined ? { onSpawn: options.onSpawn } : {}),
      ...(options?.onStdoutChunk !== undefined ? { onStdoutChunk: options.onStdoutChunk } : {}),
      ...(options?.env !== undefined ? { env: options.env } : {}),
      ...(options?.allowNonZeroExit !== undefined
        ? { allowNonZeroExit: options.allowNonZeroExit }
        : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options?.outputMode !== undefined ? { outputMode: options.outputMode } : {}),
      ...(options?.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: options.appendTruncationMarker }
        : {}),
      ...(options?.classifyFailure !== undefined
        ? { classifyFailure: options.classifyFailure }
        : {}),
    }),
);

const HEAD_MOVES_SCAN_LIMIT = 512;
const HEAD_MARK_TRAILER = "T3-Head-Moved-At";
const HEAD_MARK_TRAILER_PATTERN = new RegExp(`^${HEAD_MARK_TRAILER}: (\\d+) (\\d+)$`, "m");
// Epoch milliseconds. The commit's own date has only seconds, and links made just before and just
// after a snapshot have to be told apart.
const CAPTURED_AT_TRAILER = "T3-Captured-At";
const CAPTURED_AT_TRAILER_PATTERN = new RegExp(`^${CAPTURED_AT_TRAILER}: (\\d+)$`, "m");

// Parses "git version 2.34.1" or "git version 2.45.1.windows.1".
const gitSupportsRemergeDiff = (versionOutput: string): boolean => {
  const match = /^git version (\d+)\.(\d+)/.exec(versionOutput);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2]) >= 36);
};

export const makeVcsDriverShape = Effect.fn("makeGitVcsDriverShape")(function* (options?: {
  readonly checkpointNewObjectsMaxBytes?: number;
}) {
  const checkpointNewObjectsMaxBytes =
    options?.checkpointNewObjectsMaxBytes ?? CHECKPOINT_NEW_OBJECTS_MAX_BYTES;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const random = yield* SecureRandom.SecureRandom;
  const hostPlatform = yield* HostProcess.Platform;
  const looseCheckpointRefs = yield* makeLooseCheckpointRefs;
  // Returns stdout, or null when there is no work tree. A non-repository exits 128 like a broken
  // one, so only Git's message (pinned to the C locale) or a missing cwd tells them apart.
  const probeWorkTree = Effect.fn("GitVcsDriver.probeWorkTree")(function* (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    maxOutputBytes: number,
  ) {
    const result = yield* gitCommand(vcsProcess, operation, cwd, args, {
      env: { LC_ALL: "C" },
      allowNonZeroExit: true,
      maxOutputBytes,
    }).pipe(Effect.catchIf(isMissingExecutable, () => Effect.succeed(null)));
    if (result === null) return null;
    if (result.exitCode === 0) return result.stdout;
    // Git before 2.38 answers "false" for a bare repo, then fails on --show-toplevel.
    // Match line prefixes only: a path inside a diagnostic may contain the same words.
    if (
      result.stdout.startsWith("false") ||
      hasStderrLine(result.stderr, [
        "fatal: not a git repository",
        "fatal: cannot use bare repository",
      ]) ||
      !(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))
    ) {
      return null;
    }
    return yield* new VcsProcessExitError({
      operation: WORK_TREE_PROBE_OPERATION,
      command: "git rev-parse",
      cwd,
      exitCode: result.exitCode,
      detail: result.stderr.trim() || "git rev-parse failed",
    });
  });

  // Shares detectRepository's answer, so a work tree Git redirects elsewhere fails here too.
  const isInsideWorkTree: VcsDriver.VcsDriver["Service"]["isInsideWorkTree"] = (cwd) =>
    detectRepository(cwd).pipe(Effect.map((repository) => repository !== null));

  const execute: VcsDriver.VcsDriver["Service"]["execute"] = (input) =>
    gitCommand(vcsProcess, input.operation, input.cwd, input.args, {
      ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      ...(input.onSpawn !== undefined ? { onSpawn: input.onSpawn } : {}),
      ...(input.onStdoutChunk !== undefined ? { onStdoutChunk: input.onStdoutChunk } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.allowNonZeroExit !== undefined ? { allowNonZeroExit: input.allowNonZeroExit } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
      ...(input.outputMode !== undefined ? { outputMode: input.outputMode } : {}),
      ...(input.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: input.appendTruncationMarker }
        : {}),
    });

  // --diff-merges=remerge needs Git 2.36.
  let remergeDiffSupported: boolean | undefined;
  const supportsRemergeDiff = Effect.fn("GitVcsDriver.supportsRemergeDiff")(function* (
    cwd: string,
  ) {
    if (remergeDiffSupported === undefined) {
      const version = yield* execute({
        operation: "GitVcsDriver.version",
        cwd,
        args: ["version"],
      }).pipe(Effect.option);
      if (Option.isNone(version)) return false;
      remergeDiffSupported = gitSupportsRemergeDiff(version.value.stdout);
    }
    return remergeDiffSupported;
  });

  const detectRepository: VcsDriver.VcsDriver["Service"]["detectRepository"] = Effect.fn(
    "detectRepository",
  )(function* (cwd) {
    // One spawn answers all three; outside a work tree it exits non-zero or prints "false".
    const stdout = yield* probeWorkTree(
      "GitVcsDriver.detectRepository",
      cwd,
      ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-common-dir"],
      16_384,
    );
    if (stdout === null) return null;
    const lines = stdout.replace(/\n$/, "").split("\n");
    if (lines[0]?.trim() !== "true") {
      const gitDir = yield* gitCommand(vcsProcess, "GitVcsDriver.detectRepository", cwd, [
        "rev-parse",
        "--absolute-git-dir",
      ]);
      const metadata = gitDir.stdout.replace(/\n$/, "");
      const metadataReal = yield* fileSystem
        .realPath(metadata)
        .pipe(Effect.orElseSucceed(() => metadata));
      const cwdReal = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
      const relative = path.relative(metadataReal, cwdReal);
      if (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      ) {
        return null;
      }
      return yield* new VcsRepositoryDetectionError({
        operation: "GitVcsDriver.detectRepository",
        cwd,
        detail:
          "Git reports that this directory is outside its work tree. Check core.worktree and the GIT_WORK_TREE environment variable.",
      });
    }
    // A newline inside a path breaks the line framing; ask for each path on its own.
    if (lines.length !== 3) {
      const root = yield* gitCommand(vcsProcess, "GitVcsDriver.detectRepository", cwd, [
        "rev-parse",
        "--show-toplevel",
      ]);
      const gitCommonDir = yield* gitCommand(vcsProcess, "GitVcsDriver.detectRepository", cwd, [
        "rev-parse",
        "--git-common-dir",
      ]).pipe(Effect.orElseSucceed(() => null));
      return {
        kind: "git" as const,
        rootPath: root.stdout.replace(/\n$/, ""),
        metadataPath: gitCommonDir?.stdout.replace(/\n$/, "") || null,
        freshness: yield* nowFreshness(),
      };
    }

    return {
      kind: "git" as const,
      rootPath: lines[1]!,
      metadataPath: lines[2] || null,
      freshness: yield* nowFreshness(),
    };
  });

  const listWorkspaceFiles: VcsDriver.VcsDriver["Service"]["listWorkspaceFiles"] = (cwd) =>
    gitCommand(
      vcsProcess,
      "GitVcsDriver.listWorkspaceFiles",
      cwd,
      [
        ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      {
        allowNonZeroExit: true,
        timeoutMs: 20_000,
        maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    ).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.gen(function* () {
              const freshness = yield* nowFreshness();
              return {
                paths: splitNullSeparatedGitStdoutPaths(result),
                truncated: result.stdoutTruncated,
                freshness,
              };
            })
          : Effect.fail(
              new VcsProcessExitError({
                operation: "GitVcsDriver.listWorkspaceFiles",
                command: "git ls-files",
                cwd,
                exitCode: result.exitCode,
                detail: result.stderr.trim() || "git ls-files failed",
              }),
            ),
      ),
    );

  const listRemotes: VcsDriver.VcsDriver["Service"]["listRemotes"] = Effect.fn("listRemotes")(
    function* (cwd) {
      const result = yield* gitCommand(
        vcsProcess,
        "GitVcsDriver.listRemotes",
        cwd,
        ["remote", "-v"],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 64 * 1024,
        },
      );

      if (result.exitCode !== 0) {
        return yield* new VcsProcessExitError({
          operation: "GitVcsDriver.listRemotes",
          command: "git remote -v",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "git remote -v failed",
        });
      }

      const parsed = parseGitRemoteVerboseOutput(result.stdout);
      const remotes = Array.from(parsed.entries()).flatMap(([name, remote]) => {
        if (!remote.url) {
          return [];
        }
        return [
          {
            name,
            url: remote.url,
            pushUrl: remote.pushUrl ? Option.some(remote.pushUrl) : Option.none(),
            isPrimary: name === "origin",
          },
        ];
      });

      return {
        remotes,
        freshness: yield* nowFreshness(),
      };
    },
  );

  const filterIgnoredPaths: VcsDriver.VcsDriver["Service"]["filterIgnoredPaths"] = Effect.fn(
    "filterIgnoredPaths",
  )(function* (cwd, relativePaths) {
    if (relativePaths.length === 0) {
      return relativePaths;
    }

    const ignoredPaths = new Set<string>();
    // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
    const chunks = chunkPathsForGitCheckIgnore(
      relativePaths.map((relativePath) => `./${relativePath}`),
    );

    for (const chunk of chunks) {
      const result = yield* gitCommand(
        vcsProcess,
        "GitVcsDriver.filterIgnoredPaths",
        cwd,
        [
          ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "check-ignore",
          "--no-index",
          "-z",
          "--stdin",
        ],
        {
          stdin: `${chunk.join("\0")}\0`,
          allowNonZeroExit: true,
          timeoutMs: 20_000,
          maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
          appendTruncationMarker: true,
        },
      );

      if (result.exitCode !== 0 && result.exitCode !== 1) {
        return yield* new VcsProcessExitError({
          operation: "GitVcsDriver.filterIgnoredPaths",
          command: "git check-ignore",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "git check-ignore failed",
        });
      }

      for (const ignoredPath of splitNullSeparatedGitStdoutPaths(result)) {
        ignoredPaths.add(ignoredPath.slice(2));
      }
    }

    if (ignoredPaths.size === 0) {
      return relativePaths;
    }

    return relativePaths.filter((relativePath) => !ignoredPaths.has(relativePath));
  });

  const initRepository: VcsDriver.VcsDriver["Service"]["initRepository"] = (input) =>
    gitCommand(vcsProcess, "GitVcsDriver.initRepository", input.cwd, ["init"], {
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    }).pipe(Effect.asVoid);

  const resolveHeadCommit = (cwd: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveHeadCommit",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        const commit = result.stdout.trim();
        return commit.length > 0 ? commit : null;
      }),
    );

  const hasHeadCommit = (cwd: string, env?: NodeJS.ProcessEnv) =>
    execute({
      operation: "GitVcsDriver.checkpoints.hasHeadCommit",
      cwd,
      args: ["rev-parse", "--verify", "HEAD"],
      allowNonZeroExit: true,
      ...(env !== undefined ? { env } : {}),
    }).pipe(Effect.map((result) => result.exitCode === 0));

  const resolveCheckpointCommitWithGit = (cwd: string, checkpointRef: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveCheckpointCommit",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", `${checkpointRef}^{commit}`],
      env: { LC_ALL: "C" },
      allowNonZeroExit: true,
    }).pipe(
      Effect.flatMap((result) => {
        // --quiet reports an absent ref as exit 1 with no error; an unreadable object also exits 1
        // but reports an error line.
        if (result.exitCode === 1 && !hasStderrLine(result.stderr, ["error:", "fatal:"])) {
          return Effect.succeed(null);
        }
        if (result.exitCode !== 0) {
          return Effect.fail(
            new VcsProcessExitError({
              operation: "GitVcsDriver.checkpoints.resolveCheckpointCommit",
              command: "git rev-parse",
              cwd,
              exitCode: result.exitCode,
              detail: result.stderr.trim() || "git rev-parse failed",
            }),
          );
        }
        const commit = result.stdout.trim();
        return Effect.succeed(commit.length > 0 ? commit : null);
      }),
    );

  const resolveCheckpointCommit = Effect.fnUntraced(function* (cwd: string, checkpointRef: string) {
    const commit = yield* looseCheckpointRefs.resolve(cwd, checkpointRef);
    return commit ?? (yield* resolveCheckpointCommitWithGit(cwd, checkpointRef));
  });

  // Git reports relative paths from the physical cwd, which can differ from a symlink.
  const resolveGitCommonDir = Effect.fn("GitVcsDriver.resolveGitCommonDir")(function* (
    cwd: string,
  ) {
    const result = yield* execute({
      operation: "GitVcsDriver.checkpoints.resolveGitCommonDir",
      cwd,
      args: ["rev-parse", "--git-common-dir"],
    });
    const gitCommonDir = result.stdout.replace(/\n$/, "");
    if (path.isAbsolute(gitCommonDir)) return gitCommonDir;
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    return path.resolve(physicalCwd, gitCommonDir);
  });

  // --verify prints HEAD after the paths; --quiet leaves only paths for an unborn HEAD.
  const resolveCaptureRepository = Effect.fn("GitVcsDriver.resolveCaptureRepository")(function* (
    cwd: string,
    operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
  ) {
    const result = yield* execute({
      operation,
      cwd,
      args: [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--git-path",
        "index",
        "--show-toplevel",
        "--show-prefix",
        "--verify",
        "--quiet",
        "HEAD",
      ],
      allowNonZeroExit: true,
    });
    const headExists = result.exitCode === 0;
    const headChecked = headExists || result.exitCode === 1;
    const lines = result.stdout.split("\n");
    const [gitCommonDir = "", indexPath = "", topLevel = "", prefix = "", head = ""] = lines;
    if (headChecked && lines.length === (headExists ? 6 : 5) && lines.at(-1) === "") {
      return {
        gitCommonDir,
        indexPath,
        topLevel,
        prefix,
        headExists,
        head: headExists ? head : undefined,
      };
    }
    // Git before 2.31 echoes --path-format, and a path containing a newline spans lines.
    // Separate commands read the paths as before and report a failure the same way.
    const fallbackCommonDir = yield* resolveGitCommonDir(cwd);
    const prefixResult = yield* execute({
      operation,
      cwd,
      args: ["rev-parse", "--show-prefix"],
    });
    return {
      gitCommonDir: fallbackCommonDir,
      indexPath: undefined,
      topLevel: undefined,
      prefix: prefixResult.stdout.replace(/\n$/, ""),
      headExists: headChecked ? headExists : yield* hasHeadCommit(cwd),
      head: undefined,
    };
  });

  const REMOVED_GITIGNORE_LINE =
    /^Removing (?:".*[\\/]|"|.*[\\/])?\.[gG][iI][tT][iI][gG][nN][oO][rR][eE]"?$/m;
  const TARGETED_RESTORE_MAX_OUTPUT_BYTES = 256 * 1024;
  const WORKSPACE_CACHE_CAPACITY = 256;

  // Git can still find populated submodules in the index when .gitmodules is missing on disk.
  const scanGitlinks = (cwd: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.hasGitlinks",
      cwd,
      args: ["ls-files", "--format=%(objectmode)", "-z"],
      outputMode: "truncate",
    }).pipe(
      Effect.match({
        onFailure: () => true,
        onSuccess: (result) => result.stdoutTruncated || result.stdout.includes("160000\0"),
      }),
    );

  // $displaypath is relative to cwd, so "../" marks submodules outside a nested workspace.
  const listSubmodules = Effect.fn("GitVcsDriver.listSubmodules")(function* (cwd: string) {
    const result = yield* execute({
      operation: "GitVcsDriver.checkpoints.listSubmodules",
      cwd,
      args: ["submodule", "foreach", "--quiet", 'printf "%s\\0" "$displaypath"'],
    });
    return result.stdout
      .split("\0")
      .filter((entry) => entry !== "" && !entry.startsWith("../"))
      .map((entry) => path.join(cwd, entry));
  });

  // Git defaults and macOS writeout-only can leave empty refs after crashes; flush before publication.
  // Set fsync first: Git 2.36 ignores unknown batch without resetting the method.
  // Batch fully flushes refs and equals fsync on macOS HFS+/APFS and Windows NTFS/ReFS.
  // Keep per-object fsync elsewhere; VcsProcess retries unsupported macOS full flushes with plain fsync.
  const durableWrite = [
    "-c",
    "core.fsync=objects,reference",
    "-c",
    "core.fsyncMethod=fsync",
    ...(hostPlatform === "darwin" || hostPlatform === "win32"
      ? ["-c", "core.fsyncMethod=batch"]
      : []),
  ] as const;

  // A checkpoint is not the user's Git command, so its ref writes don't run their hooks.
  const updateRef = ["-c", "core.hooksPath=/dev/null", "update-ref"] as const;

  // Checkpoints must handle existing paths beyond Windows MAX_PATH, even when
  // core.longpaths is disabled in the user's Git configuration.
  const longPaths = hostPlatform === "win32" ? ["-c", "core.longpaths=true"] : [];
  // Folders where staging has failed on a file named NUL; only they pay for its exclusion.
  const nulFileFolders = new Set<string>();
  // As an ignore rule, clean also passes over the file inside a folder it would otherwise remove.
  const keepDeviceFiles = hostPlatform === "win32" ? ["-e", "[nN][uU][lL]"] : [];

  // Callers set core.quotePath: it keeps paths ASCII, so a chunk boundary cannot split a character.
  const streamLines = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    onLine: (line: string) => void,
    env?: NodeJS.ProcessEnv,
  ) => {
    let pending = "";
    return vcsProcess
      .run({
        operation,
        command: "git",
        cwd,
        args,
        env: { GIT_OPTIONAL_LOCKS: "0", ...env },
        maxOutputBytes: 1,
        outputMode: "truncate",
        onStdoutChunk: (chunk) => {
          const lines = (pending + Buffer.from(chunk).toString("latin1")).split("\n");
          pending = lines.pop() ?? "";
          lines.forEach(onLine);
        },
      })
      .pipe(Effect.andThen(Effect.sync(() => onLine(pending))));
  };

  // Quoted, from the repository root. Lists committed ignored paths too, so it streams rather than
  // buffering.
  const listIgnoredIndexPaths = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    excludePaths: ReadonlyArray<string> | undefined,
    workTree?: string,
    env?: NodeJS.ProcessEnv,
  ) {
    const paths = new Set<string>();
    yield* streamLines(
      operation,
      cwd,
      [
        ...(workTree === undefined ? [] : [...longPaths, `--work-tree=${workTree}`]),
        "-c",
        "core.quotePath=true",
        "ls-files",
        "--cached",
        "--ignored",
        "--exclude-standard",
        "--full-name",
        "--",
        ".",
        ...excludedPathspecs(excludePaths),
      ],
      (line) => {
        if (line.length > 0) paths.add(line);
      },
      env,
    );
    return paths;
  });

  // The files clean would delete. Quoted, from the repository root; nested repositories end in "/".
  const listUntrackedPaths = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    scope: ReadonlyArray<string>,
  ) {
    const paths = new Set<string>();
    yield* streamLines(
      operation,
      cwd,
      [
        ...longPaths,
        "-c",
        "core.quotePath=true",
        "ls-files",
        "--others",
        "--exclude-standard",
        "--full-name",
        "--",
        ...scope,
      ],
      (line) => {
        if (line.length > 0 && !/\/"?$/.test(line)) paths.add(line);
      },
    );
    return paths;
  });

  // Whether an untracked ignore file governs any of `paths`, given from the repository root. One can
  // ignore itself, so ask about those above the paths rather than search ignored folders.
  const hasUntrackedRules = Effect.fnUntraced(function* (
    operation: string,
    topLevel: string,
    paths: Iterable<string>,
  ) {
    const folders = new Set([""]);
    for (const entry of paths) {
      let end = entry.lastIndexOf("/");
      while (end > 0 && !folders.has(entry.slice(0, end + 1))) {
        folders.add(entry.slice(0, end + 1));
        end = entry.lastIndexOf("/", end - 1);
      }
    }
    // A name that is not UTF-8 decodes to one that is not on disk.
    if ([...folders].some((folder) => folder.includes("\uFFFD"))) return true;
    const ruleFiles = yield* Effect.filter(
      Array.from(folders, (folder) => `${folder}.gitignore`),
      (file) => fileSystem.exists(path.join(topLevel, file)).pipe(Effect.orElseSucceed(() => true)),
      { concurrency: 32 },
    );
    if (ruleFiles.length === 0) return false;
    const pathspecs = ruleFiles.map((file) => `:(top,literal)${file}`);
    // Windows allows 32,767 characters for the whole command line.
    if (pathspecs.join(" ").length > 16_000) return true;
    const untracked = yield* execute({
      operation,
      cwd: topLevel,
      args: [...longPaths, "ls-files", "--others", "-z", "--", ...pathspecs],
      maxOutputBytes: 1,
      outputMode: "truncate",
    });
    return untracked.stdoutTruncated;
  });

  // Entries that only hold names in an index; no command here reads their object.
  const placeholderEntries = (oid: string, paths: Iterable<string>) =>
    Array.from(paths, (entry) => `100644 ${oid}\t${entry}\n`).join("");

  const listIgnoredAtCheckpoint = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    commitOid: string,
    excludePaths: ReadonlyArray<string> | undefined,
    prepared: GitPreparedRestore | undefined,
  ) {
    // Include the workspace's parents without checking out unrelated siblings' ignore files.
    const prefix =
      prepared?.prefix ??
      (yield* execute({
        operation,
        cwd,
        args: ["rev-parse", "--show-prefix"],
      })).stdout.replace(/\n$/, "");
    const ignoreFiles = [":(glob,icase)**/.gitignore", ...excludedPathspecs(excludePaths)];
    let parent = "";
    for (const folder of prefix.split("/")) {
      if (!folder) break;
      ignoreFiles.push(`:(top,literal,icase)${parent}.gitignore`);
      parent += `${folder}/`;
    }
    // Even ls-files --cached reads ignore rules from disk. An unstaged edit can expose a
    // local file to an ordinary git add.
    const changes = yield* execute({
      operation,
      cwd,
      args: [
        ...longPaths,
        "diff-index",
        "--no-renames",
        "--name-only",
        commitOid,
        "--",
        ...ignoreFiles,
      ],
      maxOutputBytes: 1,
      outputMode: "truncate",
    });
    const untracked = yield* listUntrackedPaths(operation, cwd, [
      ".",
      ...excludedPathspecs(excludePaths),
    ]);
    const topLevel =
      prepared?.topLevel ??
      (yield* execute({
        operation,
        cwd,
        args: ["rev-parse", "--show-toplevel"],
      })).stdout.replace(/\n$/, "");
    if (
      !changes.stdoutTruncated &&
      !(yield* hasUntrackedRules(operation, topLevel, Array.from(untracked, unquoteGitPatchPath)))
    ) {
      return undefined;
    }

    // A required checkout filter can run a script relative to the repository root.
    // Keep Git there and redirect only the output of checking out the ignore files.
    const gitCommonDir = yield* resolveGitCommonDir(cwd);
    const directory = yield* fileSystem
      .makeTempDirectoryScoped({
        directory: gitCommonDir,
        prefix: "t3-checkpoint-ignore-",
      })
      .pipe(
        Effect.tap((dir) => fileSystem.makeDirectory(path.join(dir, "rules"))),
        Effect.mapError(
          (cause) =>
            new VcsCheckpointStorageError({
              operation,
              cwd,
              stage: "isolate",
              cause,
            }),
        ),
      );
    const workTree = path.join(directory, "rules");
    const env = {
      GIT_INDEX_FILE: path.join(directory, "index"),
    };
    const config = [...longPaths, ...indexConfig, "-c", "core.sparseCheckout=false"];
    yield* execute({
      operation,
      cwd,
      args: [...config, "reset", "--quiet", commitOid, "--", ...ignoreFiles],
      env,
    });
    yield* execute({
      operation,
      cwd: topLevel,
      args: [...config, "checkout-index", "--all", `--prefix=${workTree}/`],
      env,
    });
    const paths = yield* listIgnoredIndexPaths(operation, cwd, undefined, workTree);
    if (untracked.size > 0) {
      const untrackedEnv = { GIT_INDEX_FILE: path.join(directory, "untracked") };
      yield* execute({
        operation,
        cwd,
        args: [...config, "update-index", "--add", "--index-info"],
        stdin: placeholderEntries(commitOid, untracked),
        env: untrackedEnv,
      });
      const ignored = yield* listIgnoredIndexPaths(
        operation,
        cwd,
        undefined,
        workTree,
        untrackedEnv,
      );
      for (const entry of ignored) paths.add(entry);
    }
    // A pathspec excluding a file also excludes everything below it. A checkpoint directory
    // must replace the turn's file at that name, including in a nested workspace.
    if (prefix && paths.size > 0) {
      yield* streamLines(
        operation,
        cwd,
        [
          "-c",
          "core.quotePath=true",
          "ls-tree",
          "-dr",
          "--name-only",
          "--full-name",
          commitOid,
          "--",
          ".",
        ],
        (directory) => paths.delete(directory),
      );
    }
    return {
      paths,
      prefix,
    };
  }, Effect.scoped);

  // Newest first: the commit each HEAD move landed on, when, and Git's reason for it.
  const readHeadMoves = (cwd: string) =>
    execute({
      operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
      cwd,
      args: [
        "-c",
        "log.showSignature=false",
        "log",
        "--walk-reflogs",
        "-n",
        String(HEAD_MOVES_SCAN_LIMIT),
        "--date=unix",
        "--format=%H %gd %gs",
        "HEAD",
        "--",
      ],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) =>
        result.exitCode !== 0
          ? []
          : result.stdout.split("\n").flatMap((line) => {
              const [, to, at, reason] = /^([0-9a-f]+) HEAD@\{(\d+)\} (.*)$/.exec(line) ?? [];
              return to === undefined || at === undefined || reason === undefined
                ? []
                : [{ to, at, reason }];
            }),
      ),
      Effect.orElseSucceed(() => []),
    );

  // Null when there is none, or when it cannot be read.
  const readPreviousCheckpoint = (cwd: string, checkpointRef: string) =>
    execute({
      operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
      cwd,
      args: [
        "-c",
        "log.showSignature=false",
        "log",
        "--no-walk",
        "--format=%H %T %ct %P%n%B",
        `${checkpointRef}^{commit}`,
      ],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) return null;
        const [commit = "", tree = "", capturedAt = "", head = ""] = result.stdout
          .slice(0, result.stdout.indexOf("\n"))
          .split(" ");
        return commit === "" || tree === ""
          ? null
          : { commit, tree, capturedAt, head, message: result.stdout };
      }),
      Effect.catch((cause) =>
        Effect.logWarning("previous checkpoint lookup failed", {
          cwd,
          checkpointRef,
          errorTag: cause._tag,
        }).pipe(Effect.as(null)),
      ),
    );

  // A checkpoint taken after a branch switch has a second parent: the checkpoint before it with
  // the switch applied, which is where that turn started. Other ranges start at `from` itself.
  const resolveTurnStart = (input: VcsDriver.VcsListAuthoredPathsInput) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveTurnStart",
      cwd: input.cwd,
      args: [
        "-c",
        "log.showSignature=false",
        "log",
        "--no-walk=unsorted",
        "--format=%H %P",
        `${input.fromCheckpointRef}^{commit}`,
        `${input.toCheckpointRef}^2`,
      ],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result): string => {
        const [fromLine = "", startLine = ""] = result.stdout.trimEnd().split("\n");
        const [start = "", , startedFrom] = startLine.split(" ");
        return result.exitCode === 0 && startedFrom === fromLine.split(" ")[0]
          ? start
          : input.fromCheckpointRef;
      }),
    );

  // Nested checkouts have their own checkpoints; unexcluded, the outer one records them as gitlinks.
  const excludedPathspecs = (excludePaths: ReadonlyArray<string> | undefined) =>
    (excludePaths ?? []).map((relativePath) => `:(exclude,literal)${relativePath}`);

  const checkpointIdentity: NodeJS.ProcessEnv = {
    GIT_AUTHOR_NAME: "T3 Code",
    GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
    GIT_COMMITTER_NAME: "T3 Code",
    GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
  };

  const captureIndexes = CheckpointCaptureIndex.make(execute, fileSystem, path);
  const movedFiles = CheckpointMovedFiles.make(streamLines, fileSystem, path, hostPlatform);
  /** The commit each clean folder's index was last linked for. */
  const rememberedHeads = new Map<string, string>();

  // Index metadata (assume-unchanged / skip-worktree flags, gitlinks) keyed by cwd and the
  // checksum Git writes at the end of the index over its whole content. A stat can match a
  // rewritten index (recycled inode, coarse mtime); the checksum cannot.
  const indexMetadataCache = new Map<string, IndexMetadata & { readonly checksum: string }>();
  // Trees of recent exact captures, so a restore right after one can diff against it.
  const capturedRefTrees = new Map<string, string>();
  const refTreeKey = (cwd: string, checkpointRef: string) => `${cwd}\0${checkpointRef}`;
  const forgetCapturedRefTree = (cwd: string, checkpointRef: string) => {
    capturedRefTrees.delete(refTreeKey(cwd, checkpointRef));
  };
  const setBounded = <A>(cache: Map<string, A>, key: string, value: A) => {
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > WORKSPACE_CACHE_CAPACITY) cache.delete(cache.keys().next().value!);
  };

  // A linked worktree keeps `.git` as a file naming its git directory; its index is there, not
  // beside the gitfile. Reading the gitfile costs no Git process, so worktrees cache like checkouts.
  const resolveDirectIndexPath = Effect.fnUntraced(function* (cwd: string) {
    const gitEntry = path.join(cwd, ".git");
    const gitEntryInfo = yield* fileSystem.stat(gitEntry).pipe(Effect.option);
    if (Option.isNone(gitEntryInfo)) return null;
    if (gitEntryInfo.value.type === "Directory") {
      return path.join(gitEntry, "index");
    }
    const target = yield* fileSystem.readFileString(gitEntry).pipe(
      Effect.map(parseGitfileTarget),
      Effect.orElseSucceed(() => undefined),
    );
    return target === undefined ? null : path.join(path.resolve(cwd, target), "index");
  });

  // Null when the index is too large or in a format only Git reads.
  const readIndexMetadata = Effect.fnUntraced(
    function* (indexPath: string) {
      const { size } = yield* fileSystem.stat(indexPath);
      if (size > IN_PROCESS_INDEX_MAX_BYTES) return null;
      return inspectIndex(yield* fileSystem.readFile(indexPath));
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => null)),
  );

  const readIndexFlags = (indexPath: string) =>
    readIndexMetadata(indexPath).pipe(Effect.map((meta) => meta?.flagged ?? null));

  const inspectWorkspaceIndex = Effect.fnUntraced(function* (cwd: string) {
    const indexPath = yield* resolveDirectIndexPath(cwd);
    if (indexPath === null) return null;
    const indexKey = yield* captureIndexes.checksum(indexPath);
    if (indexKey !== null) {
      const cached = indexMetadataCache.get(cwd);
      if (cached?.checksum === indexKey) return cached;
    }
    const meta = yield* readIndexMetadata(indexPath);
    if (meta === null) return null;
    if (indexKey !== null) {
      setBounded(indexMetadataCache, cwd, { checksum: indexKey, ...meta });
    }
    return meta;
  });

  const hasGitlinks = Effect.fnUntraced(function* (cwd: string) {
    const meta = yield* inspectWorkspaceIndex(cwd);
    if (meta !== null) return meta.hasGitlinks;
    return yield* scanGitlinks(cwd);
  });

  // Status hides edits to assume-unchanged and skip-worktree entries; a capture reads them.
  const hasFlaggedIndexEntries = Effect.fn("GitVcsDriver.hasFlaggedIndexEntries")(function* (
    cwd: string,
  ) {
    const meta = yield* inspectWorkspaceIndex(cwd);
    if (meta !== null) return meta.flagged;
    return yield* scanIndexFlags(cwd);
  });

  const prepareOperation = "GitVcsDriver.checkpoints.prepareCheckpoint";
  const scanIndexFlags = Effect.fn("GitVcsDriver.scanIndexFlags")(function* (
    cwd: string,
    scratch?: { args: readonly string[]; env: NodeJS.ProcessEnv },
  ) {
    let flagged = false;
    let recordStart = true;
    yield* vcsProcess.run({
      operation: scratch ? prepareOperation : "GitVcsDriver.checkpoints.resolveCleanHead",
      command: "git",
      cwd,
      args: [...(scratch?.args ?? []), "ls-files", "-v", "-z"],
      ...(scratch ? { env: scratch.env } : {}),
      maxOutputBytes: 1,
      outputMode: "truncate",
      // Only each record's leading tag matters; scan NUL-delimited records.
      onStdoutChunk: (chunk) => {
        let start = 0;
        while (start < chunk.length && !flagged) {
          if (recordStart) {
            const tag = chunk[start]!;
            flagged = (tag >= 97 && tag <= 122) || tag === 83;
          }
          const end = chunk.indexOf(0, start);
          recordStart = end !== -1;
          if (!recordStart) break;
          start = end + 1;
        }
      },
    });
    return flagged;
  });

  // Scratch split-index writes can expire sharedindex files still used by the real index.
  const indexConfig = [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "sparse.expectFilesOutsideOfPatterns=false",
    "-c",
    "core.splitIndex=false",
    "-c",
    "splitIndex.sharedIndexExpire=never",
    // ignorestat marks entries update-index or add writes assume-unchanged, so a kept index
    // would hide later edits of them from add -A.
    "-c",
    "core.ignorestat=false",
  ];

  // One read for sparse checkout and the config deciding the blobs of unchanged files.
  const readCaptureConfig = (cwd: string, operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION) =>
    execute({
      operation,
      cwd,
      args: [
        "config",
        "--null",
        "--get-regexp",
        "^(core\\.(sparsecheckout|autocrlf|eol|filemode|symlinks|ignorecase|precomposeunicode|checkstat|trustctime|ignorestat|attributesfile|checkroundtripencoding)|filter\\..*)$",
      ],
      allowNonZeroExit: true,
    });

  // The working-tree root is never ignored. Probe a subdirectory without the trailing slash
  // Git adds to ".", which a blank or whitespace-only ignore line matches as an empty pattern.
  const isWorkspaceIgnored = Effect.fnUntraced(function* (cwd: string, prefix: string) {
    return (
      prefix !== "" &&
      (yield* filterIgnoredPaths(cwd, [`../${prefix.slice(0, -1).split("/").at(-1)}`])).length === 0
    );
  });

  // One bounded, disposable index per server. Only its HEAD entries and stat cache are reusable.
  // A composer can disappear or submit immediately, so captures never wait for this work.
  let prepared:
    | {
        cwd: string;
        indexPath: string;
        head: string;
        config: string;
        checksum: string;
        indexTime: number;
        bytes: Uint8Array;
      }
    | undefined;
  const prepareCheckpoint = Effect.fn(prepareOperation)(
    function* (cwd: string) {
      const { head, indexPath, gitCommonDir, prefix } = yield* resolveCaptureRepository(
        cwd,
        prepareOperation,
      );
      if (!head || !indexPath || prefix !== "") return;
      const source = yield* fileSystem.open(indexPath, { flag: "r" });
      const { size, mtime } = yield* source.stat;
      if (size < 44n || size > IN_PROCESS_INDEX_MAX_BYTES || Option.isNone(mtime)) return;
      const indexTime = Math.floor((mtime.value.getTime() - 1) / 1000);
      if (indexTime <= 0) return;
      const config = yield* readCaptureConfig(cwd, prepareOperation);
      if (
        config.exitCode > 1 ||
        CheckpointCaptureIndex.lastConfigValue(config.stdout, "core.sparsecheckout") !== undefined
      )
        return;

      // Even a Git index rewrite can run a hook or inspect racy files. Keep it away from
      // the working tree and never fetch missing objects on behalf of an unsent prompt.
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        // TMPDIR can be inside the project and get staged by a concurrent capture.
        directory: gitCommonDir,
        prefix: "t3-checkpoint-prep-",
      });
      const workTree = path.join(directory, "worktree");
      yield* fileSystem.makeDirectory(workTree);
      const scratch = path.join(directory, "index");
      const contents = yield* source.readAlloc(Number(size));
      if (Option.isNone(contents) || contents.value.length !== Number(size)) return;
      yield* fileSystem.writeFile(scratch, contents.value);
      const checksum = yield* captureIndexes.checksum(scratch);
      if (checksum === null) return;
      // Git 2.54 can run configured hooks independently of hooksPath. Only git config
      // honors GIT_CONFIG, so clear it to see the same settings as read-tree.
      const hooks = yield* execute({
        operation: prepareOperation,
        cwd,
        args: ["config", "--name-only", "--get-regexp", "^hook\\."],
        env: { GIT_CONFIG: undefined },
        allowNonZeroExit: true,
      });
      if (hooks.exitCode !== 1 || hooks.stdout !== "") return;
      const args = [
        ...indexConfig,
        "-c",
        "core.hooksPath=" + workTree,
        "-c",
        "hook.post-index-change.enabled=false",
      ];
      const env = {
        GIT_INDEX_FILE: scratch,
        GIT_WORK_TREE: workTree,
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
      };
      yield* execute({
        operation: prepareOperation,
        cwd,
        args: [...args, "read-tree", "--reset", head],
        env,
      });
      if ((yield* fileSystem.stat(scratch)).size > IN_PROCESS_INDEX_MAX_BYTES) return;
      const bytes = yield* fileSystem.readFile(scratch);
      const directFlagged = inspectIndex(bytes)?.flagged ?? null;
      if (directFlagged === true) return;
      if (directFlagged === null && (yield* scanIndexFlags(cwd, { args, env }))) return;
      prepared = { cwd, indexPath, head, config: config.stdout, checksum, indexTime, bytes };
    },
    (effect) => effect.pipe(Effect.scoped, Effect.ignore),
  );

  const activeScratch = new Set<string>();
  const abandonedScratch = new Set<string>();
  const lastScratchSweepAt = new Map<string, number>();
  const removeScratch = (target: string, recursive: boolean, warn?: boolean, defer = true) =>
    Effect.suspend(() => fileSystem.remove(target, { recursive, force: true })).pipe(
      Effect.retry({
        times: 5,
        while: isTransientRemovalError,
        schedule: Schedule.exponential("50 millis"),
      }),
      Effect.tap(() => Effect.sync(() => abandonedScratch.delete(target))),
      Effect.catch((cause) => {
        if (isTransientRemovalError(cause)) {
          if (defer && abandonedScratch.size < 64) abandonedScratch.add(target);
        } else {
          abandonedScratch.delete(target);
        }
        return warn
          ? Effect.logWarning("Could not remove private checkpoint objects", {
              reason: cause.reason._tag,
            })
          : Effect.void;
      }),
    );
  const claimScratchSweep = (key: string, now: number) => {
    const lastSweep = lastScratchSweepAt.get(key);
    if (lastSweep !== undefined && now - lastSweep < STALE_CHECKPOINT_SCRATCH_MAX_AGE_MS) {
      return false;
    }
    if (lastScratchSweepAt.size >= 128) lastScratchSweepAt.clear();
    lastScratchSweepAt.set(key, now);
    return true;
  };
  const isOldScratch = (now: number, entry: string, fileOnly = false) =>
    fileSystem.stat(entry).pipe(
      Effect.map(
        (s) =>
          (!fileOnly || s.type === "File") &&
          Option.isSome(s.mtime) &&
          now - s.mtime.value.getTime() > STALE_CHECKPOINT_SCRATCH_MAX_AGE_MS,
      ),
      Effect.orElseSucceed(() => false),
    );
  // A server that crashed during an index refresh leaves its copy and Git's lock beside the index.
  // Untraced: runs inside captureCheckpoint's span.
  const reclaimIndexRefreshCopies = Effect.fnUntraced(function* (indexDirectory: string) {
    const now = yield* Clock.currentTimeMillis;
    if (!claimScratchSweep(path.join(indexDirectory, "index"), now)) return;
    const entries = yield* fileSystem
      .readDirectory(indexDirectory)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    for (const name of entries) {
      const createdAt = indexRefreshCreatedAt(name);
      if (createdAt === null || now - createdAt <= STALE_CHECKPOINT_SCRATCH_MAX_AGE_MS) continue;
      const target = path.join(indexDirectory, name);
      if (!(yield* isOldScratch(now, target, true))) continue;
      yield* fileSystem.remove(target, { force: true }).pipe(Effect.ignore);
    }
  });
  // Untraced: runs inside captureCheckpoint's span before acquiring new scratch paths.
  const reclaimCheckpointScratch = Effect.fnUntraced(function* (
    gitCommonDir: string,
    sharedObjects: string,
  ) {
    for (const target of abandonedScratch) {
      if (activeScratch.has(target)) continue;
      const done = yield* fileSystem.remove(target, { recursive: true, force: true }).pipe(
        Effect.as(true),
        Effect.catch((cause) => Effect.succeed(!isTransientRemovalError(cause))),
      );
      if (done) abandonedScratch.delete(target);
    }
    const now = yield* Clock.currentTimeMillis;
    if (!claimScratchSweep(gitCommonDir, now)) return;
    for (const [dir, prefix, recursive] of [
      [sharedObjects, "tmp_objdir-t3-checkpoint-", true],
      [gitCommonDir, CHECKPOINT_INDEX_PREFIX, false],
    ] as const) {
      const entries = yield* fileSystem
        .readDirectory(dir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const name of entries) {
        const target = path.join(dir, name);
        if (!name.startsWith(prefix) || activeScratch.has(target)) continue;
        if (!recursive) {
          const createdAt = parseCheckpointIndexCreatedAt(name);
          if (createdAt === null || now - createdAt <= STALE_CHECKPOINT_SCRATCH_MAX_AGE_MS)
            continue;
        }
        if (!(yield* isOldScratch(now, target, !recursive))) continue;
        if (recursive) {
          const kids = yield* fileSystem
            .readDirectory(target, { recursive: true })
            .pipe(Effect.orElseSucceed(() => null));
          if (
            kids === null ||
            (yield* Effect.forEach(kids, (c) => isOldScratch(now, path.join(target, c)), {
              concurrency: 16,
            })).includes(false)
          )
            continue;
        }
        yield* fileSystem.remove(target, { recursive, force: true }).pipe(Effect.ignore);
      }
    }
  });

  const findSavedRef = (cwd: string, checkpointRef: string) =>
    execute({
      operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
      cwd,
      args: [
        "for-each-ref",
        "--count=1",
        "--format=%(refname)",
        checkpointRef.slice(0, checkpointRef.lastIndexOf("/")),
      ],
    }).pipe(Effect.map((refs) => refs.stdout.trim() || null));

  // Git skips objects the repository already has, so this measures only content no checkpoint holds.
  const checkNewObjectsBudget = Effect.fn("GitVcsDriver.checkpoints.checkNewObjectsBudget")(
    function* (input: {
      readonly cwd: string;
      readonly privateObjects: string;
      readonly checkpointRef: string;
    }) {
      const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
      const totalBytes = yield* Effect.gen(function* () {
        const directories = (yield* fileSystem.readDirectory(input.privateObjects)).filter(
          (directory) => directory === "pack" || /^[0-9a-f]{2}$/.test(directory),
        );
        let bytes = 0;
        for (const directory of directories) {
          const source = path.join(input.privateObjects, directory);
          const stats = yield* Effect.forEach(
            yield* fileSystem.readDirectory(source),
            (name) => fileSystem.lstat(path.join(source, name)),
            { concurrency: 16 },
          );
          for (const stat of stats) if (stat.type === "File") bytes += Number(stat.size);
          if (bytes > checkpointNewObjectsMaxBytes) break;
        }
        return bytes;
      }).pipe(
        // An object that cannot be measured must not slip past the limit.
        Effect.mapError(
          (cause) =>
            new VcsCheckpointStorageError({ operation, cwd: input.cwd, stage: "publish", cause }),
        ),
      );
      if (totalBytes <= checkpointNewObjectsMaxBytes) return;
      // A scope's first checkpoint records the workspace as it is, so a large but stable file
      // costs one copy instead of disabling checkpoints; later captures are budgeted.
      if ((yield* findSavedRef(input.cwd, input.checkpointRef)) === null) return;
      return yield* new VcsCheckpointSizeLimitError({
        operation,
        cwd: input.cwd,
        limit: checkpointNewObjectsMaxBytes,
        observed: totalBytes,
      });
    },
  );

  interface UnchangedCheckpoint {
    readonly cwd: string;
    readonly commit: string;
    readonly tree: string;
    readonly head: string;
    readonly checkedAt: number;
  }

  /**
   * The checkpoints a capture of the folder and its submodules would write again, submodules first.
   * Null when any of them changed or Git cannot say. It only reads.
   */
  const findUnchangedCheckpoints = Effect.fn("GitVcsDriver.checkpoints.findUnchangedCheckpoints")(
    function* (
      input: Parameters<VcsDriver.VcsCheckpointOps["copyCheckpointRefIfUnchanged"]>[0],
    ): Effect.fn.Return<ReadonlyArray<UnchangedCheckpoint> | null, VcsError> {
      const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
      const from = input.fromCheckpointRef;
      const checkedAt = yield* Clock.currentTimeMillis;
      // A checkpoint's first parent is the HEAD it was captured on; one without has no kept index.
      const resolved = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
          "--git-path",
          "index",
          "--show-toplevel",
          "--show-prefix",
          `${from}^{commit}`,
          `${from}^{tree}`,
          `${from}^1`,
        ],
        allowNonZeroExit: true,
      });
      // Git before 2.31 echoes --path-format, and a path containing a newline spans lines.
      const lines = resolved.stdout.split("\n");
      if (resolved.exitCode !== 0 || lines.length !== 8) return null;
      const [
        gitCommonDir = "",
        userIndexPath = "",
        topLevel = "",
        prefix = "",
        commit = "",
        tree = "",
        head = "",
      ] = lines;
      // A capture keeps no index for an ignored folder; one left from before must not be read.
      if (yield* isWorkspaceIgnored(input.cwd, prefix)) return null;
      const unchanged = yield* captureIndexes.unchanged({
        location: captureIndexes.locate({
          gitCommonDir,
          checkpointRef: input.toCheckpointRef,
          cwd: input.cwd,
        }),
        fingerprint: Effect.gen(function* () {
          const config = yield* readCaptureConfig(input.cwd);
          return yield* captureIndexes.fingerprint({
            cwd: input.cwd,
            config: `${config.exitCode}\0${config.stdout}`,
            gitCommonDir,
            topLevel,
            prefix,
            hostEnv: yield* HostProcess.Environment,
          });
        }),
        topLevel,
        prefix,
        excludePaths: input.excludePaths ?? [],
        head,
        tree,
        userIndexPath,
        indexConfig,
      });
      if (!unchanged) return null;
      // Submodules keep the checkpoint under the same ref, so each has to be unchanged as well.
      const hasSubmodules = yield* fileSystem
        .exists(path.join(topLevel, ".gitmodules"))
        .pipe(Effect.orElseSucceed(() => true));
      const found: UnchangedCheckpoint[] = [];
      if (hasSubmodules) {
        for (const cwd of yield* listSubmodules(input.cwd)) {
          const nested = yield* findUnchangedCheckpoints({
            cwd,
            fromCheckpointRef: from,
            toCheckpointRef: input.toCheckpointRef,
          });
          if (nested === null) return null;
          found.push(...nested);
        }
      }
      found.push({ cwd: input.cwd, commit, tree, head, checkedAt });
      return found;
    },
  );

  /** The populated submodules, each with what a capture can keep of its previous checkpoint. */
  const readSubmodules = Effect.fnUntraced(function* (
    input: VcsDriver.VcsCaptureCheckpointInput,
    topLevel: string | undefined,
  ) {
    const hasSubmodules =
      topLevel === undefined ||
      (yield* fileSystem
        .exists(path.join(topLevel, ".gitmodules"))
        .pipe(Effect.orElseSucceed(() => true)));
    if (!hasSubmodules) return [];
    const fromCheckpointRef = input.previousCheckpointRef;
    return yield* Effect.forEach(
      yield* listSubmodules(input.cwd),
      (cwd) =>
        (fromCheckpointRef === undefined
          ? Effect.succeed(null)
          : findUnchangedCheckpoints({
              cwd,
              fromCheckpointRef,
              toCheckpointRef: input.checkpointRef,
            }).pipe(Effect.orElseSucceed(() => null))
        ).pipe(Effect.map((unchanged) => ({ cwd, unchanged }))),
      { concurrency: SUBMODULE_CAPTURE_CONCURRENCY },
    );
  });

  /**
   * Checkpoints the same trees again without staging them. Not the same commits: restore takes a
   * file saved after the capture time for the turn's and may convert its line endings.
   */
  const renewCheckpoints = Effect.fnUntraced(function* (
    unchanged: ReadonlyArray<UnchangedCheckpoint>,
    checkpointRef: CheckpointRef,
  ) {
    const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
    for (const { cwd, tree, head, checkedAt } of unchanged) {
      const commit = yield* execute({
        operation,
        cwd,
        args: [
          ...durableWrite,
          "commit-tree",
          tree,
          "-p",
          head,
          "-m",
          `t3 checkpoint ref=${checkpointRef}\n\n${CAPTURED_AT_TRAILER}: ${checkedAt}`,
        ],
        env: checkpointIdentity,
      });
      yield* execute({
        operation,
        cwd,
        args: [...durableWrite, ...updateRef, checkpointRef, commit.stdout.trim()],
      });
      forgetCapturedRefTree(cwd, checkpointRef);
    }
  });

  type CaptureInput = VcsDriver.VcsCaptureCheckpointInput & {
    readonly rebuildIndex?: true;
    readonly prepareObjectsIn?: string;
  };
  // Annotated: the body captures submodules through `checkpoints`, which closes the inference loop.
  const capture: {
    readonly once: (
      input: CaptureInput,
    ) => Effect.Effect<
      VcsDriver.VcsCheckpointRange | null,
      VcsError | CheckpointCaptureIndex.StaleCaptureIndex
    >;
  } = {
    once: Effect.fn("GitVcsDriver.checkpoints.captureCheckpoint")(function* (input: CaptureInput) {
      const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
      const preparing = input.prepareObjectsIn !== undefined;
      // git add rejects a pathspec naming an ignored folder, and skips that folder anyway. Only a
      // folder with nested repositories has exclusions, so this rarely starts a process.
      const exclusionPathspecs = excludedPathspecs(
        yield* filterIgnoredPaths(input.cwd, input.excludePaths ?? []),
      );
      // Alone: after a branch switch the reflog and config read below must be at least as new as
      // this HEAD, or the switch would count as the turn's own edits.
      const { gitCommonDir, indexPath, topLevel, prefix, headExists, head } =
        yield* resolveCaptureRepository(input.cwd);
      if (preparing && input.prepareObjectsIn !== gitCommonDir) return null;
      // Read while this repository is captured, so a submodule the turn edited does not wait for a
      // check that fails. Refs are written only after this repository's own.
      const submodules = preparing
        ? undefined
        : yield* readSubmodules(input, topLevel).pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
      // On a busy server every process a capture waits for in turn can take a second, so what does
      // not depend on another answer is read side by side. The reflog has to be read before staging:
      // a branch switch during staging belongs to the next checkpoint.
      const { headMoves, config, workspaceIgnored, previous } = yield* Effect.all(
        {
          headMoves:
            preparing || head === undefined ? Effect.succeed([]) : readHeadMoves(input.cwd),
          config: readCaptureConfig(input.cwd),
          workspaceIgnored: isWorkspaceIgnored(input.cwd, prefix),
          // Both where a branch switch is replayed from and the turn's range.
          previous:
            input.previousCheckpointRef === undefined
              ? Effect.succeed(null)
              : readPreviousCheckpoint(input.cwd, input.previousCheckpointRef),
        },
        { concurrency: "unbounded" },
      );
      const hostEnv = yield* HostProcess.Environment;
      // VcsProcess clears inherited object selectors, so every other command uses this store.
      const sharedObjects = path.join(gitCommonDir, "objects");
      const quotedObjects = quoteGitPatchPath(sharedObjects);
      yield* reclaimCheckpointScratch(gitCommonDir, sharedObjects);
      // A linked worktree's index is outside the common directory. Forked so staging does not wait;
      // uninterruptible so a started sweep finishes, as the next one is an hour away.
      yield* reclaimIndexRefreshCopies(
        indexPath === undefined ? gitCommonDir : path.dirname(indexPath),
      ).pipe(Effect.uninterruptible, Effect.forkScoped({ startImmediately: true }));
      if (indexPath !== undefined && !preparing) {
        // Beside staging: the capture waits for one started step at most.
        yield* movedFiles
          .settleAtLimit(input.cwd, indexPath)
          .pipe(Effect.forkScoped({ startImmediately: true }));
      }
      const indexId = yield* random.uuidV4();
      const indexCreatedAt = yield* Clock.currentTimeMillis;
      const tempIndexPath = path.join(
        gitCommonDir,
        `${CHECKPOINT_INDEX_PREFIX}${indexCreatedAt}-${indexId}`,
      );
      // Once: a removal that failed was already retried and left for a later capture.
      let privateObjectsRemoved = false;
      const removePrivateObjects = (directory: string) =>
        Effect.suspend(() =>
          privateObjectsRemoved
            ? Effect.void
            : Effect.andThen(
                removeScratch(directory, true, true),
                Effect.sync(() => {
                  privateObjectsRemoved = true;
                }),
              ),
        );
      // Isolate bulk-checkin packs so cleanup cannot remove another Git writer's objects.
      const privateObjects = yield* Effect.acquireRelease(
        fileSystem
          .makeTempDirectory({ directory: sharedObjects, prefix: "tmp_objdir-t3-checkpoint-" })
          .pipe(
            Effect.tap((directory) =>
              Effect.sync(() => {
                abandonedScratch.delete(directory);
                activeScratch.add(directory);
              }),
            ),
            Effect.mapError(
              (cause) =>
                new VcsCheckpointStorageError({
                  operation,
                  cwd: input.cwd,
                  stage: "isolate",
                  cause,
                }),
            ),
          ),
        (directory) =>
          removePrivateObjects(directory).pipe(
            Effect.ensuring(Effect.sync(() => activeScratch.delete(directory))),
          ),
      );
      // git-lfs's clean filter copies each file into <lfs.storage>/tmp while hashing it and strands
      // that copy when killed. Give it storage that is removed with the capture's private objects.
      const privateLfs = path.join(privateObjects, "lfs");
      const publishLfsObjects = Effect.gen(function* () {
        const source = path.join(privateLfs, "objects");
        const objects = (yield* fileSystem.readDirectory(source, { recursive: true }).pipe(
          // Absent when no file went through the filter; any other failure must stop publication.
          Effect.catchIf(
            (cause) => cause.reason._tag === "NotFound",
            () => Effect.succeed([]),
          ),
          Effect.mapError(
            (cause) =>
              new VcsCheckpointStorageError({
                operation,
                cwd: input.cwd,
                stage: "publish",
                cause,
              }),
          ),
        )).filter((entry) => /^[0-9a-f]{2}[\\/][0-9a-f]{2}[\\/][0-9a-f]{64}$/.test(entry));
        if (objects.length === 0) return;
        const configured = yield* execute({
          operation,
          cwd: input.cwd,
          args: ["config", "--null", "--get", "lfs.storage"],
          allowNonZeroExit: true,
        });
        // git-lfs reads config with -z and uses the value verbatim, spaces and tabs included.
        // It resolves a relative lfs.storage against the common Git directory.
        const configuredStorage = configured.stdout.split("\0", 1)[0] ?? "";
        const storage = path.resolve(gitCommonDir, configuredStorage || "lfs");
        yield* Effect.forEach(
          objects,
          (entry) =>
            Effect.gen(function* () {
              const from = path.join(source, entry);
              const to = path.join(storage, "objects", entry);
              if (yield* fileSystem.exists(to)) return;
              yield* fileSystem.makeDirectory(path.dirname(to), { recursive: true });
              // Identical oids are interchangeable, so losing a race to another writer is fine.
              // lfs.storage may be on another volume, where only a copy can move the object.
              const partial = `${to}.${indexId}`;
              yield* fileSystem.rename(from, to).pipe(
                Effect.catch((cause) =>
                  Effect.flatMap(fileSystem.exists(to), (exists) =>
                    exists
                      ? Effect.void
                      : fileSystem.copyFile(from, partial).pipe(
                          Effect.andThen(fileSystem.rename(partial, to)),
                          Effect.ensuring(
                            fileSystem.remove(partial, { force: true }).pipe(Effect.ignore),
                          ),
                          Effect.mapError(() => cause),
                        ),
                  ),
                ),
              );
            }),
          { concurrency: 16, discard: true },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new VcsCheckpointStorageError({ operation, cwd: input.cwd, stage: "publish", cause }),
          ),
        );
      });
      const commitEnv: NodeJS.ProcessEnv = {
        GIT_INDEX_FILE: tempIndexPath,
        GIT_OBJECT_DIRECTORY: privateObjects,
        // A filter must not publish refs that depend on our disposable store.
        GIT_QUARANTINE_PATH: privateObjects,
        // Git accepts C-quoted alternate paths, including path-list separators.
        GIT_ALTERNATE_OBJECT_DIRECTORIES: quotedObjects.startsWith('"')
          ? quotedObjects
          : `"${quotedObjects}"`,
        GIT_AUTHOR_NAME: "T3 Code",
        GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
        GIT_COMMITTER_NAME: "T3 Code",
        GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
        // Any command on the scratch index can run the clean filter, not just add.
        ...VcsProcess.gitConfigEnv(hostEnv, "lfs.storage", privateLfs, hostPlatform),
      };

      const keptIndexPath = `${tempIndexPath}.keep`;
      const tempIndexFiles = [tempIndexPath, `${tempIndexPath}.lock`, keptIndexPath] as const;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          tempIndexFiles.forEach((f) => {
            abandonedScratch.delete(f);
            activeScratch.add(f);
          }),
        ),
        () => Effect.sync(() => tempIndexFiles.forEach((f) => activeScratch.delete(f))),
      );
      const cleanupTempIndex = (defer: boolean) =>
        Effect.forEach(tempIndexFiles, (f) => removeScratch(f, false, false, defer), {
          concurrency: "unbounded",
          discard: true,
        });

      const range = yield* Effect.gen(function* () {
        const sparseValue = CheckpointCaptureIndex.lastConfigValue(
          config.stdout,
          "core.sparsecheckout",
        );
        let sparseCheckout =
          sparseValue !== undefined && CheckpointCaptureIndex.gitBool(sparseValue);
        if (sparseCheckout) {
          const help = yield* execute({
            operation,
            cwd: input.cwd,
            args: ["add", "-h"],
            allowNonZeroExit: true,
          });
          sparseCheckout = /--(?:\[no-\])?sparse\b/.test(`${help.stdout}${help.stderr}`);
        }
        const captureIndex =
          head === undefined || topLevel === undefined || sparseCheckout || workspaceIgnored
            ? undefined
            : {
                location: captureIndexes.locate({
                  gitCommonDir,
                  checkpointRef: input.checkpointRef,
                  cwd: input.cwd,
                }),
                fingerprint: yield* captureIndexes.fingerprint({
                  cwd: input.cwd,
                  config: `${config.exitCode}\0${config.stdout}`,
                  gitCommonDir,
                  topLevel,
                  prefix,
                  hostEnv,
                }),
              };
        const claimed =
          captureIndex === undefined || input.rebuildIndex === true
            ? undefined
            : yield* captureIndexes.claim({
                ...captureIndex,
                topLevel: topLevel!,
                prefix,
                excludePaths: input.excludePaths ?? [],
                head: head!,
                indexFile: tempIndexPath,
                env: commitEnv,
                indexConfig,
              });
        const previousTree = claimed?.tree;
        if (headExists && previousTree === undefined) {
          const reusedIndex = yield* Effect.gen(function* () {
            const userIndexPath =
              indexPath ??
              (yield* execute({
                operation,
                cwd: input.cwd,
                args: ["rev-parse", "--path-format=absolute", "--git-path", "index"],
              })).stdout.trim();
            const { mtime } = yield* fileSystem.stat(userIndexPath);
            if (Option.isNone(mtime)) return false;
            // Stay below the source timestamp even if Date rounded up, preserving Git's racy check.
            const indexTime = Math.floor((mtime.value.getTime() - 1) / 1000);
            if (indexTime <= 0) return false;
            const ready = prepared;
            if (
              ready &&
              ready.cwd === input.cwd &&
              ready.indexPath === userIndexPath &&
              ready.head === head &&
              ready.config === config.stdout &&
              captureIndex !== undefined &&
              !input.rebuildIndex &&
              ready.checksum === (yield* captureIndexes.checksum(userIndexPath))
            ) {
              yield* fileSystem.writeFile(tempIndexPath, ready.bytes);
              const at = Math.min(indexTime, ready.indexTime);
              yield* fileSystem.utimes(tempIndexPath, at, at);
              yield* Effect.annotateCurrentSpan("checkpoint.prepared", true);
              return true;
            }
            yield* fileSystem.copyFile(userIndexPath, tempIndexPath);
            yield* execute({
              operation,
              cwd: input.cwd,
              args: [...indexConfig, "read-tree", "--reset", "HEAD"],
              env: commitEnv,
            });
            // read-tree can rewrite the index, so restore its racy timestamp afterward.
            yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
            if (!sparseCheckout && (yield* readIndexFlags(tempIndexPath)) === false) return true;
            // Manually flagged entries hide edits from add -A, so they are re-added below
            // with no stat cache. Every other entry keeps its stat data and is not rehashed.
            let fallback = false;
            let flaggedBytes = 0;
            let recordStart = true;
            let collect: "flagged" | "skipped" | undefined;
            let record: Uint8Array[] = [];
            const flagged: string[] = [];
            const skipped: string[] = [];
            yield* vcsProcess.run({
              operation,
              command: "git",
              cwd: input.cwd,
              args: [...indexConfig, "ls-files", "--full-name", "--sparse", "--stage", "-v", "-z"],
              env: commitEnv,
              maxOutputBytes: 4_096,
              outputMode: "truncate",
              // Only tags and flagged or skip-worktree records matter; scan NUL-delimited records.
              onStdoutChunk: (chunk) => {
                let start = 0;
                while (start < chunk.length && !fallback) {
                  const end = chunk.indexOf(0, start);
                  if (recordStart) {
                    const tag = chunk[start]!;
                    record = [];
                    // Sparse skip-worktree bits are expected; only in-cone ones are manual.
                    collect =
                      tag === 83 && sparseCheckout
                        ? "skipped"
                        : (tag >= 97 && tag <= 122) || tag === 83
                          ? "flagged"
                          : undefined;
                    // index-info cannot keep skip-worktree while dropping assume-unchanged.
                    if (tag === 115 && sparseCheckout) fallback = true;
                  }
                  if (collect !== undefined && !fallback) {
                    const piece = chunk.subarray(start, end === -1 ? undefined : end);
                    record.push(Buffer.from(piece));
                    if (
                      collect === "flagged" &&
                      (flaggedBytes += piece.length) > FLAGGED_INDEX_ENTRIES_MAX_BYTES
                    )
                      fallback = true;
                    if (end !== -1 && !fallback) {
                      const full = Buffer.concat(record);
                      record = [];
                      // Sparse directory entries stay collapsed.
                      if (collect === "flagged" || full.at(-1) !== 47) {
                        // Drop the "<tag> " prefix, leaving index-info's "<mode> <oid> <stage>\t<path>".
                        const entry = full.subarray(2);
                        if (!NodeBuffer.isUtf8(entry)) fallback = true;
                        else
                          (collect === "flagged" ? flagged : skipped).push(entry.toString("utf8"));
                      }
                    }
                  }
                  recordStart = end !== -1;
                  if (!recordStart) break;
                  start = end + 1;
                }
              },
            });
            if (fallback) return false;
            if (skipped.length > 0) {
              const paths = skipped.map((entry) => entry.slice(entry.indexOf("\t") + 1));
              const stdin = paths.join("\0") + "\0";
              // check-rules echoes a subset of its input, so the input size bounds its output.
              const rules = yield* execute({
                operation,
                cwd: input.cwd,
                args: [...indexConfig, "sparse-checkout", "check-rules", "-z"],
                stdin,
                env: commitEnv,
                maxOutputBytes: Buffer.byteLength(stdin),
                outputMode: "error",
              });
              const selected = new Set(rules.stdout.split("\0"));
              skipped.forEach((entry, index) => {
                if (selected.has(paths[index]!)) flagged.push(entry);
              });
            }
            if (flagged.length > 0) {
              // Flagged gitlinks keep the fresh-index behaviour rather than a guessed one.
              if (flagged.some((entry) => entry.startsWith("160000 "))) return false;
              yield* execute({
                operation,
                cwd: input.cwd,
                args: [...indexConfig, "update-index", "-z", "--index-info"],
                stdin: flagged.join("\0") + "\0",
                env: commitEnv,
              });
              yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
            }
            return true;
          }).pipe(Effect.orElseSucceed(() => false));
          if (!reusedIndex) {
            if (sparseCheckout) {
              const cone = yield* execute({
                operation,
                cwd: input.cwd,
                args: ["config", "--bool", "core.sparseCheckoutCone"],
                allowNonZeroExit: true,
              });
              // Rebuilding a non-cone index loses exclusions; do not publish false deletions.
              if (cone.stdout.trim() !== "true") {
                return yield* new VcsProcessExitError({
                  operation,
                  command: "git read-tree",
                  cwd: input.cwd,
                  exitCode: 1,
                  detail: "Cannot rebuild a checkpoint index for non-cone sparse checkout.",
                });
              }
            }
            yield* cleanupTempIndex(false);
            yield* execute({
              operation,
              cwd: input.cwd,
              args: sparseCheckout
                ? [...indexConfig, "-c", "index.sparse=true", "read-tree", "--reset", "HEAD"]
                : [...indexConfig, "read-tree", "HEAD"],
              env: commitEnv,
            });
          }
        }

        const ignoreCaseValue = CheckpointCaptureIndex.lastConfigValue(
          config.stdout,
          "core.ignorecase",
        );
        const ignoreCase =
          ignoreCaseValue !== undefined && CheckpointCaptureIndex.gitBool(ignoreCaseValue);
        const stagedDiffArgs = (filter: string) => [
          "-c",
          "core.quotePath=true",
          // Not --no-relative, which Git before 2.28 rejects.
          "-c",
          "diff.relative=false",
          "diff",
          "--cached",
          "--raw",
          "--no-abbrev",
          "--no-renames",
          "--ignore-submodules=none",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--ita-visible-in-index",
          `--diff-filter=${filter}`,
          "--",
          ".",
          ...excludedPathspecs(input.excludePaths),
        ];
        // Rebuilding or claiming can omit staged-only additions (e.g. git add -f on an ignored
        // file) that git add -A would skip and git restore --staged would then delete.
        const needsStagedAdditions = workspaceIgnored
          ? true
          : yield* Effect.gen(function* () {
              const userIndex = indexPath ?? (yield* resolveDirectIndexPath(input.cwd));
              if (userIndex === null) return null;
              const userSize = yield* fileSystem.stat(userIndex).pipe(
                Effect.map((info): bigint | null => info.size),
                Effect.catchIf(
                  (cause) => cause.reason._tag === "NotFound",
                  () => Effect.succeed(null),
                ),
              );
              if (userSize === null) return false;
              if (userSize > IN_PROCESS_INDEX_DIFF_MAX_BYTES) return null;
              const userBytes = yield* fileSystem.readFile(userIndex);
              if (!headExists && previousTree === undefined) {
                return indexHasAdditionalEntries(userBytes, null, { prefix, ignoreCase });
              }
              const baseSize = (yield* fileSystem.stat(tempIndexPath)).size;
              if (baseSize > IN_PROCESS_INDEX_DIFF_MAX_BYTES) return null;
              const baseBytes = yield* fileSystem.readFile(tempIndexPath);
              return indexHasAdditionalEntries(userBytes, baseBytes, { prefix, ignoreCase });
            }).pipe(
              Effect.orElseSucceed(() => null),
              // Git answers for an index this process cannot compare. Usually nothing is staged that
              // HEAD lacks, and listing a large repository's ignored paths costs ten times as much.
              Effect.filterOrElse(
                (needed) => needed !== null,
                () =>
                  execute({
                    operation,
                    cwd: input.cwd,
                    args: stagedDiffArgs("A"),
                    env: { GIT_OPTIONAL_LOCKS: "0" },
                    maxOutputBytes: 1,
                    outputMode: "truncate",
                  }).pipe(Effect.map((staged) => staged.stdout.length > 0)),
              ),
              Effect.orElseSucceed(() => true),
            );

        if (needsStagedAdditions) {
          // HEAD omits staged-only paths. Seed just this workspace's additions—only ignored ones
          // outside ignored workspaces so case-only renames do not collide and sparse indexes
          // stay collapsed.
          let ignoredPaths: Set<string> | undefined;
          if (!workspaceIgnored) {
            ignoredPaths = yield* listIgnoredIndexPaths(operation, input.cwd, input.excludePaths);
          }
          if (ignoredPaths === undefined || ignoredPaths.size > 0) {
            // Git's core.ignorecase folds ASCII letters only.
            const fold = (value: string) => value.replace(/[A-Z]/g, (c) => c.toLowerCase());
            const decodePath = (quoted: string) => {
              if (!quoted.startsWith('"')) return quoted;
              const decoded = unquoteGitPatchPath(quoted);
              return decoded.includes("\uFFFD") ? null : decoded;
            };
            const ignoredFolded =
              ignoreCase && ignoredPaths !== undefined
                ? new Set(
                    [...ignoredPaths].flatMap((quoted) => {
                      const decoded = decodePath(quoted);
                      return decoded === null ? [] : [fold(decoded)];
                    }),
                  )
                : undefined;
            const additions: Array<{
              readonly mode: string;
              readonly oid: string;
              readonly quoted: string;
              readonly decoded: string | null;
            }> = [];
            const deletions: Array<{
              readonly oid: string;
              readonly quoted: string;
              readonly decoded: string | null;
            }> = [];
            const collect = (line: string) => {
              const added = /^:000000 ([0-7]{6}) 0+ ([0-9a-f]+) A\t(.*)$/.exec(line);
              if (added !== null) {
                const [, mode = "", oid = "", quoted = ""] = added;
                if (ignoredPaths !== undefined && !ignoredPaths.has(quoted)) return;
                additions.push({ mode, oid, quoted, decoded: decodePath(quoted) });
                return;
              }
              if (!ignoreCase) return;
              const deleted = /^:[0-7]{6} 000000 ([0-9a-f]+) 0+ D\t(.*)$/.exec(line);
              if (deleted === null) return;
              const [, oid = "", quoted = ""] = deleted;
              const decoded = decodePath(quoted);
              if (
                ignoredFolded !== undefined &&
                (decoded === null || !ignoredFolded.has(fold(decoded)))
              )
                return;
              deletions.push({ oid, quoted, decoded });
            };
            const diffArgs = stagedDiffArgs(ignoreCase ? "AD" : "A");
            if (ignoredPaths === undefined) {
              const diff = yield* execute({
                operation,
                cwd: input.cwd,
                args: diffArgs,
                env: { GIT_OPTIONAL_LOCKS: "0" },
                maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
                outputMode: "error",
              });
              diff.stdout.split("\n").forEach(collect);
            } else {
              // Stream so a large import of ordinary files is never buffered; only ignored ones are kept.
              yield* streamLines(operation, input.cwd, diffArgs, collect);
            }
            if (additions.length > 0) {
              const updates: Array<string> = [];
              if (deletions.length > 0) {
                const seededFolded = new Set(
                  additions.flatMap((entry) =>
                    entry.decoded === null ? [] : [fold(entry.decoded)],
                  ),
                );
                for (const entry of deletions) {
                  if (entry.decoded !== null && seededFolded.has(fold(entry.decoded))) {
                    updates.push(`0 ${entry.oid}\t${entry.quoted}`);
                  }
                }
              }
              for (const entry of additions) {
                updates.push(`${entry.mode} ${entry.oid}\t${entry.quoted}`);
              }
              // Restore the scratch index's mtime after update-index so Git's racy check stays intact.
              const indexTime = yield* fileSystem.stat(tempIndexPath).pipe(
                Effect.map((info) =>
                  Option.match(info.mtime, {
                    onNone: () => 0,
                    onSome: (mtime) => Math.floor(mtime.getTime() / 1000),
                  }),
                ),
                Effect.orElseSucceed(() => 0),
              );
              // Git's quoted paths round-trip through index-info, including non-UTF-8 names.
              yield* execute({
                operation,
                cwd: input.cwd,
                args: [...indexConfig, "-c", "index.sparse=false", "update-index", "--index-info"],
                stdin: `${updates.join("\n")}\n`,
                env: commitEnv,
              });
              if (indexTime > 0) {
                yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime).pipe(Effect.ignore);
              }
            }
          }
        }
        if (workspaceIgnored) {
          const tracked = yield* execute({
            operation,
            cwd: input.cwd,
            args: [...indexConfig, "ls-files", "--cached", "-z", "--", "."],
            env: commitEnv,
            maxOutputBytes: 1,
            outputMode: "truncate",
          });
          if (!tracked.stdoutTruncated) {
            return yield* new VcsUnsupportedOperationError({
              operation,
              kind: "git",
              detail: "The workspace directory is ignored by its Git repository.",
            });
          }
        }

        // Git writers have exited; bound publication by fanout directory.
        const publishObjects = fileSystem.readDirectory(privateObjects).pipe(
          Effect.flatMap((directories) =>
            Effect.forEach(
              directories.filter(
                (directory) => directory === "pack" || /^[0-9a-f]{2}$/.test(directory),
              ),
              (directory) =>
                Effect.gen(function* () {
                  const source = path.join(privateObjects, directory);
                  const destination = path.join(sharedObjects, directory);
                  // Most fanouts already exist; avoid constructing an EEXIST error
                  // for each of them on every capture. mkdir still handles the race.
                  if (!(yield* fileSystem.exists(destination)))
                    yield* fileSystem.makeDirectory(destination).pipe(
                      Effect.andThen(
                        Effect.gen(function* () {
                          // Git has already applied core.sharedRepository to the source.
                          // chmod bypasses umask, but never changes a pre-existing bucket.
                          const { mode } = yield* fileSystem.stat(source);
                          yield* fileSystem.chmod(destination, mode & 0o7777);
                        }),
                      ),
                      Effect.catchIf(
                        (cause) => cause.reason._tag === "AlreadyExists",
                        () => Effect.void,
                      ),
                      Effect.uninterruptible,
                    );
                  const names = yield* fileSystem.readDirectory(source);
                  // Per-object spans would swamp the capture span for large workspaces.
                  const linkObject = Effect.fnUntraced(function* (name: string) {
                    const from = path.join(source, name);
                    const to = path.join(destination, name);
                    yield* fileSystem.link(from, to).pipe(
                      Effect.catchIf(
                        (cause) =>
                          cause.reason._tag === "PermissionDenied" ||
                          cause.reason._tag === "Unknown",
                        () =>
                          Effect.gen(function* () {
                            if (yield* fileSystem.exists(to)) return;
                            // Git also falls back to rename without hardlinks; identical object names are interchangeable.
                            yield* fileSystem.rename(from, to);
                          }),
                      ),
                      Effect.catchIf(
                        (cause) => cause.reason._tag === "AlreadyExists",
                        () => Effect.void,
                      ),
                    );
                  });
                  if (directory !== "pack") {
                    yield* Effect.forEach(
                      names.filter((name) => /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/.test(name)),
                      linkObject,
                      { discard: true },
                    );
                    return;
                  }
                  const files = new Set(names);
                  for (const name of names) {
                    if (!/^pack-(?:[0-9a-f]{40}|[0-9a-f]{64})\.pack$/.test(name)) continue;
                    const base = name.slice(0, -5);
                    if (!files.has(`${base}.idx`)) continue;
                    // Link metadata before the pack so an I/O error cannot strand a
                    // large unindexed pack. Defer cancellation across this short group
                    // of links. Never roll back shared links: a concurrent writer may
                    // already depend on them. Ref publication still happens last.
                    yield* Effect.forEach(
                      [".keep", ".promisor", ".rev", ".idx", ".pack"]
                        .map((extension) => `${base}${extension}`)
                        .filter((file) => files.has(file)),
                      linkObject,
                      { discard: true },
                    ).pipe(Effect.uninterruptible);
                  }
                }),
              { concurrency: 16, discard: true },
            ),
          ),
          Effect.mapError(
            (cause) =>
              new VcsCheckpointStorageError({ operation, cwd: input.cwd, stage: "publish", cause }),
          ),
        );

        let captureIncomplete = false;
        const addFiles = (exclusions: ReadonlyArray<string>, ignoreErrors: boolean) =>
          gitCommand(
            vcsProcess,
            operation,
            input.cwd,
            [
              ...indexConfig,
              ...durableWrite,
              ...longPaths,
              // safecrlf=true refuses LF files under CRLF conversion; capture them as Git's default does.
              "-c",
              "core.safecrlf=false",
              "add",
              // Unreadable files keep their indexed version and unreadable new files are left out.
              ...(ignoreErrors ? ["--ignore-errors"] : []),
              ...(sparseCheckout ? ["--sparse"] : []),
              // add -A rejects ignored directories even when they contain tracked files.
              workspaceIgnored ? "-u" : "-A",
              "--",
              ".",
              ...exclusionPathspecs,
              ...(nulFileFolders.has(input.cwd) ? [EXCLUDE_NUL_FILES] : []),
              ...exclusions,
            ],
            {
              env: commitEnv,
              ...(preparing ? { timeoutMs: CHECKPOINT_PREPARATION_TIMEOUT_MS } : {}),
              classifyFailure: (stderr) => {
                if (isNulFileFailure(stderr, hostPlatform)) nulFileFolders.add(input.cwd);
                return null;
              },
            },
          );
        const stageFiles = (exclusions: ReadonlyArray<string>, ignoreErrors = false) =>
          Effect.suspend(() => {
            const excluded = nulFileFolders.has(input.cwd);
            return addFiles(exclusions, ignoreErrors).pipe(
              Effect.catchIf(
                (error) =>
                  error._tag === "VcsProcessExitError" &&
                  !excluded &&
                  nulFileFolders.has(input.cwd),
                () => addFiles(exclusions, ignoreErrors),
              ),
            );
          }).pipe(
            Effect.tapErrorTag("VcsProcessTimeoutError", () =>
              Effect.sync(() => {
                input.onStagingTimeout?.(
                  capture
                    .once({
                      cwd: input.cwd,
                      checkpointRef: input.checkpointRef,
                      ...(input.excludePaths ? { excludePaths: input.excludePaths } : {}),
                      prepareObjectsIn: gitCommonDir,
                      // The kept index is what staging just timed out on.
                      rebuildIndex: true,
                    })
                    .pipe(
                      Effect.catchTags({ StaleCaptureIndex: (error) => Effect.die(error) }),
                      Effect.asVoid,
                    ),
                );
              }),
            ),
            // With --ignore-errors, exit 1 only reports the files it skipped.
            Effect.catchIf(
              (error) =>
                ignoreErrors && error._tag === "VcsProcessExitError" && error.exitCode === 1,
              () =>
                Effect.sync(() => {
                  captureIncomplete = true;
                }),
            ),
          );
        const lastMove = headMoves.at(0);
        // Moves share a second, so the mark also counts how many of that second it has seen.
        const headMark =
          lastMove !== undefined && lastMove.to === head
            ? `${lastMove.at} ${headMoves.filter((move) => move.at === lastMove.at).length}`
            : undefined;

        yield* stageFiles([]).pipe(
          Effect.catchTags({
            VcsProcessExitError: (error) =>
              Effect.gen(function* () {
                // Recovery keeps indexed versions of unreadable files, which must be HEAD's.
                if (previousTree !== undefined) {
                  return yield* new CheckpointCaptureIndex.StaleCaptureIndex();
                }
                captureIncomplete = true;
                // Git cannot stage uncommitted embedded repos; scan for them only after staging fails.
                const untracked = yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: [
                    ...longPaths,
                    "ls-files",
                    "--others",
                    "--exclude-standard",
                    "-z",
                    "--",
                    ".",
                  ],
                  env: commitEnv,
                  maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
                });
                if (untracked.stdoutTruncated) return yield* error;
                const candidates = splitNullSeparatedGitStdoutPaths(untracked).filter((entry) =>
                  entry.endsWith("/"),
                );
                if (candidates.length > CHECKPOINT_RECOVERY_MAX_CANDIDATES) return yield* error;
                const nestedRepoEnv: NodeJS.ProcessEnv = {
                  ...hostEnv,
                  GIT_DIR: undefined,
                  GIT_WORK_TREE: undefined,
                  GIT_COMMON_DIR: undefined,
                  GIT_INDEX_FILE: undefined,
                  GIT_OBJECT_DIRECTORY: undefined,
                  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
                  GIT_QUARANTINE_PATH: undefined,
                };
                const exclusions: Array<string> = [];
                for (const entry of candidates) {
                  const nestedCwd = path.join(input.cwd, entry);
                  if (
                    (yield* fileSystem
                      .exists(path.join(nestedCwd, ".git"))
                      .pipe(Effect.mapError(() => error))) &&
                    !(yield* hasHeadCommit(nestedCwd, nestedRepoEnv))
                  ) {
                    exclusions.push(`:(exclude,literal)${entry}`);
                  }
                }
                return yield* stageFiles(exclusions, true);
              }).pipe(
                Effect.timeoutOrElse({
                  duration: preparing
                    ? CHECKPOINT_PREPARATION_TIMEOUT_MS
                    : CHECKPOINT_RECOVERY_TIMEOUT,
                  orElse: () => Effect.fail(error),
                }),
              ),
          }),
        );

        // Also before preparing publishes: a later capture finds those stored and measures nothing.
        if (!input.anySize) {
          yield* checkNewObjectsBudget({
            cwd: input.cwd,
            privateObjects,
            checkpointRef: input.checkpointRef,
          });
        }

        // Files can change while preparing, so only a new capture at a turn boundary may write a
        // ref. The index is safe to keep: that capture checks its stat data against the files.
        if (preparing) {
          if (captureIndex === undefined) {
            yield* publishObjects;
            return null;
          }
          const tree = (yield* execute({
            operation,
            cwd: input.cwd,
            args: [...indexConfig, ...durableWrite, "write-tree"],
            env: commitEnv,
          })).stdout.trim();
          // A capture trusting this index does not filter its files again, so their Git LFS
          // objects have to be stored now.
          yield* publishLfsObjects;
          yield* publishObjects;
          yield* captureIndexes.save({
            ...captureIndex,
            indexFile: tempIndexPath,
            tree,
            excludePaths: input.excludePaths ?? [],
          });
          return null;
        }

        // A claim can repair entries and add always rescans the workspace. Only the exact
        // index that wrote the saved tree can still use it, including after those repairs.
        const treeOid =
          claimed?.checksum && claimed.checksum === (yield* captureIndexes.checksum(tempIndexPath))
            ? claimed.tree
            : (yield* execute({
                operation,
                cwd: input.cwd,
                args: [...indexConfig, ...durableWrite, "write-tree"],
                env: commitEnv,
              })).stdout.trim();
        if (treeOid.length === 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git write-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "git write-tree returned an empty tree oid.",
          });
        }
        const treeWrittenAt = yield* Clock.currentTimeMillis;
        // Git converts a file whose stat is unchanged by the rules it was first hashed under.
        const attributesChanged = yield* Effect.cached(
          previousTree === undefined || previousTree === treeOid
            ? Effect.succeed(false)
            : captureIndexes.attributesChanged({
                cwd: input.cwd,
                previousTree,
                tree: treeOid,
                env: commitEnv,
              }),
        );
        // Hard-linked now: the branch-switch start below rewrites the scratch index.
        const keptIndex =
          captureIndex === undefined && indexPath === undefined
            ? false
            : yield* fileSystem.link(tempIndexPath, keptIndexPath).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );

        // Switching branches rewrites files the turn never wrote, and only HEAD's reflog tells a
        // switch from a reset. The trailer marks where that reflog stood for the next checkpoint.
        const turnStart =
          headMark === undefined || previous === null
            ? null
            : yield* Effect.gen(function* () {
                const { commit, tree, capturedAt, head: previousHead } = previous;
                const [, markedAt, markedCount] =
                  HEAD_MARK_TRAILER_PATTERN.exec(previous.message) ?? [];
                const oldestMarked = headMoves.findLastIndex((move) => move.at === markedAt);
                // -1 when the scan ended inside the marked second, so the count cannot be placed.
                const since =
                  oldestMarked === HEAD_MOVES_SCAN_LIMIT - 1
                    ? -1
                    : oldestMarked - Number(markedCount) + 1;
                if (headMoves[since]?.to !== previousHead) return null;
                const switches = headMoves
                  .slice(0, since)
                  .map((move, index) => ({ ...move, from: headMoves[index + 1]!.to }))
                  .filter(
                    (move) =>
                      move.reason.startsWith("checkout: moving from ") && move.from !== move.to,
                  )
                  .toReversed();
                const landedOn = switches.at(-1)?.to;
                if (landedOn === undefined) return null;
                // A stale index rejects the capture below, so nothing read here would be used.
                if (yield* attributesChanged) return null;

                yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: [...indexConfig, "-c", "index.sparse=false", "read-tree", tree],
                  env: commitEnv,
                });
                for (const { from, to } of switches) {
                  const changes = yield* execute({
                    operation,
                    cwd: input.cwd,
                    args: [
                      "-c",
                      "core.quotePath=true",
                      "diff-tree",
                      "-r",
                      "--no-renames",
                      from,
                      to,
                    ],
                    maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
                    outputMode: "error",
                  });
                  // A switch succeeds only where the files it replaces were unmodified, so each
                  // changed path takes the destination's version. Mode 000000 drops the path.
                  const entries = changes.stdout
                    .split("\n")
                    // A switch leaves a submodule's own checkout where it was.
                    .filter((line) => line !== "" && !/^:(?:160000 |[0-7]{6} 160000 )/.test(line))
                    .map((line) =>
                      line.replace(
                        /^:[0-7]{6} ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) [A-Z]\t/,
                        "$1 $2\t",
                      ),
                    );
                  if (entries.length === 0) continue;
                  yield* execute({
                    operation,
                    cwd: input.cwd,
                    args: [
                      ...indexConfig,
                      "-c",
                      "index.sparse=false",
                      "update-index",
                      "--index-info",
                    ],
                    stdin: `${entries.join("\n")}\n`,
                    env: commitEnv,
                  });
                }
                const startTree = (yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: [...indexConfig, ...durableWrite, "write-tree"],
                  env: commitEnv,
                })).stdout.trim();
                if (startTree === "" || startTree === tree) return null;
                const startCommit = yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: [
                    ...durableWrite,
                    "commit-tree",
                    startTree,
                    "-p",
                    landedOn,
                    "-p",
                    commit,
                    "-m",
                    `t3 checkpoint turn start ref=${input.checkpointRef}`,
                  ],
                  // listAuthoredPaths reads commits newer than the start as the turn's own.
                  env: { ...commitEnv, GIT_COMMITTER_DATE: `${capturedAt} +0000` },
                });
                const startOid = startCommit.stdout.trim();
                return startOid === "" ? null : { commit: startOid, tree: startTree, landedOn };
              }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("checkpoint branch switch turn start failed", {
                    cwd: input.cwd,
                    checkpointRef: input.checkpointRef,
                    cause: String(cause),
                  }).pipe(Effect.as(null)),
                ),
              );

        const message = `t3 checkpoint ref=${input.checkpointRef}\n\n${CAPTURED_AT_TRAILER}: ${treeWrittenAt}${
          headMark === undefined ? "" : `\n${HEAD_MARK_TRAILER}: ${headMark}`
        }`;
        // Git before 2.31 leaves `head` unread; a range names the parent the commit got.
        const parentHead =
          !headExists || head !== undefined
            ? (head ?? "")
            : previous === null
              ? ""
              : ((yield* resolveHeadCommit(input.cwd)) ?? "");
        // The commit stays in the private store until it is published, so it can be written while
        // the index is still being checked.
        const { staleIndex, committed } = yield* Effect.all(
          {
            staleIndex: attributesChanged,
            // HEAD is the first parent so listAuthoredPaths can see how HEAD moved between checkpoints.
            committed: execute({
              operation,
              cwd: input.cwd,
              args: [
                ...durableWrite,
                "commit-tree",
                treeOid,
                ...(headExists ? ["-p", parentHead || "HEAD"] : []),
                ...(turnStart === null ? [] : ["-p", turnStart.commit]),
                "-m",
                message,
              ],
              env: commitEnv,
            }).pipe(Effect.result),
          },
          { concurrency: "unbounded" },
        );
        // Before a failed commit: a stale index is rebuilt and captured again.
        if (staleIndex) return yield* new CheckpointCaptureIndex.StaleCaptureIndex();
        const commitTreeResult = yield* Effect.fromResult(committed);
        const commitOid = commitTreeResult.stdout.trim();
        if (commitOid.length === 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git commit-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "git commit-tree returned an empty commit oid.",
          });
        }

        yield* publishLfsObjects;
        yield* publishObjects;

        yield* execute({
          operation,
          cwd: input.cwd,
          args: [...durableWrite, ...updateRef, input.checkpointRef, commitOid],
        });
        // A skipped NUL file is in the folder but not in the tree.
        if (captureIncomplete || nulFileFolders.has(input.cwd)) {
          forgetCapturedRefTree(input.cwd, input.checkpointRef);
        } else {
          setBounded(capturedRefTrees, refTreeKey(input.cwd, input.checkpointRef), treeOid);
        }
        // Everything is published, so the private copies can go while the index is kept.
        yield* Effect.all(
          [
            removePrivateObjects(privateObjects),
            keptIndex && indexPath !== undefined
              ? movedFiles.remember({ indexPath, source: keptIndexPath, oid: treeOid }).pipe(
                  Effect.andThen(
                    captureIndex === undefined
                      ? Effect.void
                      : captureIndexes.save({
                          ...captureIndex,
                          indexFile: keptIndexPath,
                          tree: treeOid,
                          excludePaths: input.excludePaths ?? [],
                        }),
                  ),
                )
              : Effect.void,
          ],
          { concurrency: "unbounded", discard: true },
        );
        if (previous === null) return null;
        // A turn start is committed at the previous checkpoint's time, after `landedOn`.
        return {
          from: turnStart?.commit ?? previous.commit,
          to: commitOid,
          fromCapturedAt: previous.capturedAt,
          startHead: turnStart?.landedOn ?? previous.head,
          endHead: parentHead,
          unchanged: treeOid === (turnStart?.tree ?? previous.tree),
        } satisfies VcsDriver.VcsCheckpointRange;
      }).pipe(
        Effect.ensuring(
          cleanupTempIndex(true).pipe(
            Effect.ensuring(
              Effect.sync(() => tempIndexFiles.forEach((f) => activeScratch.delete(f))),
            ),
          ),
        ),
      );

      if (submodules === undefined) return null;

      // The tree records only each submodule's HEAD, so submodules keep their own ref.
      // A submodule that cannot be captured drops its ref, so restore leaves it alone.
      yield* Fiber.join(submodules).pipe(
        Effect.flatMap(
          Effect.forEach(
            ({ cwd, unchanged }) => {
              const captureSubmodule = checkpoints.captureCheckpoint({
                cwd,
                checkpointRef: input.checkpointRef,
                ...(input.anySize ? { anySize: true } : {}),
              });
              return (
                unchanged === null
                  ? captureSubmodule
                  : renewCheckpoints(unchanged, input.checkpointRef).pipe(
                      Effect.catch(() => captureSubmodule),
                    )
              ).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("submodule checkpoint capture failed", { cwd, cause }).pipe(
                    Effect.andThen(
                      checkpoints
                        .deleteCheckpointRefs({ cwd, checkpointRefs: [input.checkpointRef] })
                        .pipe(Effect.ignore),
                    ),
                  ),
                ),
              );
            },
            { concurrency: SUBMODULE_CAPTURE_CONCURRENCY, discard: true },
          ),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("submodule checkpoint capture failed", { cwd: input.cwd, cause }),
        ),
      );
      return range;
    }, Effect.scoped),
  };

  interface GitPreparedRestore {
    readonly cwd: string;
    readonly checkpointRef: string;
    readonly excludeKey: string;
    readonly topLevel: string;
    readonly prefix: string;
    readonly targetCommitOid: string;
    readonly targetTreeOid: string;
    readonly checkpointRefPath: string;
    readonly sparseCheckout: boolean;
    readonly ignoreCase: boolean;
    readonly submoduleRecurse: boolean;
    readonly indexLockPath: string;
    readonly ignoreRulesInWorkspace: boolean;
    readonly cleanDryRunDirs: ReadonlyArray<string> | undefined;
    readonly rewritePaths: ReadonlyArray<string>;
    readonly untrackedPaths: ReadonlySet<string>;
    /** Kept as an exit: failing the probe would drop the token, and with it the guard against links. */
    readonly capturedAt: Exit.Exit<number, VcsError>;
  }

  const preparedRestores = new WeakMap<VcsDriver.VcsPreparedRestore, GitPreparedRestore>();

  const readRestoreConfig = (operation: string, cwd: string) =>
    execute({
      operation,
      cwd,
      args: [
        "config",
        "--null",
        "--get-regexp",
        "^(core\\.(sparsecheckout|ignorecase|excludesfile)|submodule\\.recurse)$",
      ],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map(({ stdout }) => {
        const enabled = (key: string) => {
          const value = CheckpointCaptureIndex.lastConfigValue(stdout, key);
          return value !== undefined && CheckpointCaptureIndex.gitBool(value);
        };
        return {
          sparseCheckout: enabled("core.sparsecheckout"),
          ignoreCase: enabled("core.ignorecase"),
          submoduleRecurse: enabled("submodule.recurse"),
          excludesFile: CheckpointCaptureIndex.lastConfigValue(stdout, "core.excludesfile"),
        };
      }),
    );

  // The parent restore runs without Git's recursion, which is also what recreated a submodule
  // checkout removed since the capture. Under submodule.recurse this puts back the ones whose
  // folder is missing or empty, from their local clone, at the commit the checkpoint recorded.
  const repopulateSubmodules = Effect.fn("GitVcsDriver.checkpoints.repopulateSubmodules")(
    function* (
      cwd: string,
      source: string,
      checkpointRef: string,
      excludePaths: ReadonlyArray<string> = [],
    ): Effect.fn.Return<void, VcsError> {
      const operation = "GitVcsDriver.checkpoints.repopulateSubmodules";
      const configured = yield* execute({
        operation,
        cwd,
        args: [
          "config",
          "--null",
          `--blob=${source}:.gitmodules`,
          "--get-regexp",
          "^submodule\\..*\\.path$",
        ],
        allowNonZeroExit: true,
      });
      const names = new Map(
        configured.stdout.split("\0").flatMap((record) => {
          const newline = record.indexOf("\n");
          const name = record.slice("submodule.".length, newline - ".path".length);
          return newline === -1 ? [] : [[record.slice(newline + 1), name] as const];
        }),
      );
      if (names.size === 0) return;
      const { located, listed } = yield* Effect.all(
        {
          // Both options predate Git 2.31, which the driver still supports.
          located: execute({
            operation,
            cwd,
            args: ["rev-parse", "--show-prefix", "--absolute-git-dir"],
          }),
          listed: execute({
            operation,
            cwd,
            // Literal: a path may start with ":" or hold a glob character.
            args: [
              "--literal-pathspecs",
              "ls-tree",
              "--full-tree",
              "-z",
              source,
              "--",
              ...names.keys(),
            ],
          }),
        },
        { concurrency: "unbounded" },
      );
      const [prefix = "", gitDir = ""] = located.stdout.split("\n");
      for (const record of listed.stdout.split("\0")) {
        const fullPath = record.slice(record.indexOf("\t") + 1);
        const name = names.get(fullPath);
        if (!record.startsWith("160000 ") || name === undefined) continue;
        if (!fullPath.startsWith(prefix)) continue;
        const entry = fullPath.slice(prefix.length);
        if (excludePaths.some((folder) => `${entry}/`.startsWith(`${folder}/`))) continue;
        const checkout = path.join(cwd, entry);
        yield* Effect.gen(function* () {
          if (yield* fileSystem.exists(path.join(checkout, ".git"))) {
            // A submodule's own checkpoint names the commits of the ones nested in it. One without
            // a checkpoint keeps its files, and its HEAD still records the nested commits.
            const captured = yield* resolveCheckpointCommit(checkout, checkpointRef);
            return yield* repopulateSubmodules(checkout, captured ?? "HEAD", checkpointRef);
          }
          // Without a local clone, Git would fail and leave a broken .git file behind.
          const clone = path.join(gitDir, "modules", name);
          if (!(yield* fileSystem.exists(clone))) return;
          // Files without a checkout are in no checkpoint when the submodule was not populated at
          // the capture, as after a deinit. One that was has the ref, and they took its place since.
          if (
            (yield* fileSystem.exists(checkout)) &&
            (yield* fileSystem.readDirectory(checkout)).length > 0
          ) {
            const captured = yield* execute({
              operation,
              cwd,
              args: [
                `--git-dir=${clone}`,
                "rev-parse",
                "--verify",
                "--quiet",
                `${checkpointRef}^{commit}`,
              ],
              allowNonZeroExit: true,
            });
            if (captured.exitCode !== 0) return;
          }
          yield* execute({
            operation,
            cwd,
            args: [
              ...longPaths,
              "-c",
              "submodule.recurse=true",
              "restore",
              "--source",
              source,
              "--worktree",
              "--",
              `:(top,literal)${fullPath}`,
            ],
          });
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("submodule checkout restore failed", { cwd: checkout, cause }),
          ),
        );
      }
    },
  );

  const listRewritePaths = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    execute({
      operation,
      cwd,
      args: [...longPaths, "-c", "diff.relative=false", ...args],
      env: { GIT_OPTIONAL_LOCKS: "0" },
      allowNonZeroExit: true,
      maxOutputBytes: TARGETED_RESTORE_MAX_OUTPUT_BYTES,
      outputMode: "truncate",
    }).pipe(
      Effect.map((listed) =>
        listed.exitCode === 0 && !listed.stdoutTruncated
          ? listed.stdout.split("\0").filter((entry) => entry !== "")
          : undefined,
      ),
    );

  // Without the exact time, the start of the second, so that a later change always counts as newer.
  const readCapturedAt = (operation: string, cwd: string, checkpointRef: string) =>
    execute({
      operation,
      cwd,
      args: [
        "-c",
        "log.showSignature=false",
        "log",
        "--no-walk",
        "--format=%ct%n%B",
        checkpointRef,
      ],
    }).pipe(
      Effect.map(({ stdout }) =>
        Number(CAPTURED_AT_TRAILER_PATTERN.exec(stdout)?.[1] ?? `${stdout.split("\n", 1)[0]}000`),
      ),
    );

  /**
   * Git converts line endings when it writes, so a restore would change files nobody touched. With
   * their stat in the index, it passes over them. Old times only select them, since a copy on
   * Windows can keep its source's: adding hashes the content, so restore still writes what differs.
   * Untraced: the restore has the span.
   */
  const stageUntouched = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    {
      topLevel,
      prefix,
      targetCommitOid,
      rewritePaths,
      untrackedPaths,
      capturedAt,
    }: GitPreparedRestore,
    onSpawn: () => void,
  ) {
    if (Exit.isFailure(capturedAt)) return false;
    const old = yield* Effect.filter(
      // cat-file reads one path per line and drops a carriage return at its end.
      rewritePaths.filter((entry) => !/[\r\n]/.test(entry)),
      (entry) =>
        Effect.promise(() =>
          NodeFSP.lstat(path.join(topLevel, entry)).then(
            (info) => info.isFile() && Math.max(info.mtimeMs, info.ctimeMs) < capturedAt.value,
            () => false,
          ),
        ),
      { concurrency: 32 },
    );
    if (old.length === 0) return false;
    // Only files the checkpoint has: restore deletes any other from disk once the index lists it,
    // even an ignored one from before the turn that the turn staged. It has every untracked path.
    const tracked = old.filter((entry) => !untrackedPaths.has(entry));
    const types =
      tracked.length === 0
        ? []
        : yield* execute({
            operation,
            cwd,
            args: ["cat-file", "--batch-check=%(objecttype)"],
            stdin: tracked.map((entry) => `${targetCommitOid}:${entry}\n`).join(""),
          }).pipe(
            Effect.map(({ stdout }) => stdout.split("\n")),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          );
    const untouched = [
      ...old.filter((entry) => untrackedPaths.has(entry)),
      ...tracked.filter((_, index) => types[index] === "blob"),
    ];
    if (untouched.length === 0) return false;
    return yield* execute({
      operation,
      cwd,
      args: [
        ...longPaths,
        "-c",
        "core.safecrlf=false",
        "update-index",
        "--add",
        "--replace",
        "-z",
        "--stdin",
      ],
      stdin: untouched.map((entry) => `${entry.slice(prefix.length)}\0`).join(""),
      allowNonZeroExit: true,
      // It runs the capture's clean filters. A timeout fails the restore: on Windows the stopped
      // Git leaves the index locked, so writing the files could not work either.
      timeoutMs: CHECKPOINT_PREPARATION_TIMEOUT_MS,
      onSpawn,
    }).pipe(
      Effect.map(({ exitCode }) => exitCode === 0),
      Effect.catchIf(
        (error) => error._tag !== "VcsProcessTimeoutError",
        () => Effect.succeed(false),
      ),
    );
  });

  // A restore can change or remove a global ignore file kept inside the workspace, which exposes
  // the files it hid. Errs towards true.
  const hasIgnoreRulesInWorkspace = Effect.fnUntraced(function* (
    cwd: string,
    excludesFile: string | null | undefined,
  ) {
    const hostEnv = yield* HostProcess.Environment;
    const home = hostEnv.HOME ?? hostEnv.USERPROFILE;
    const configHome = hostEnv.XDG_CONFIG_HOME || (home && path.join(home, ".config"));
    const file =
      excludesFile == null
        ? configHome && path.join(configHome, "git", "ignore")
        : excludesFile.startsWith("~/") && home
          ? path.join(home, excludesFile.slice(2))
          : excludesFile;
    if (!file) return false;
    if (!path.isAbsolute(file)) return true;
    const [realCwd, realFile] = yield* Effect.all([
      fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd))),
      fileSystem.realPath(file).pipe(Effect.orElseSucceed(() => file)),
    ]);
    const inside = (root: string, target: string) => {
      const relative = path.relative(root, target);
      return (
        relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      );
    };
    return inside(realCwd, realFile) || inside(path.resolve(cwd), file);
  });

  // Bottom-up removal of empty directories; never removes files or follows symlinks.
  // Untraced: it recurses per directory inside the restore's span.
  const removeEmptyDirs: (directory: string) => Effect.Effect<void> = Effect.fnUntraced(
    function* (directory: string) {
      const info = yield* fileSystem.lstat(directory);
      if (info.type !== "Directory") return;
      for (const entry of yield* fileSystem.readDirectory(directory)) {
        yield* removeEmptyDirs(path.join(directory, entry));
      }
      yield* fileSystem.remove(directory);
    },
    (effect) => Effect.ignore(effect),
  );

  const realPathOrSelf = (directory: string) =>
    fileSystem.realPath(directory).pipe(Effect.orElseSucceed(() => path.resolve(directory)));

  /** `folders` and every folder above them, below `cwd` only, outermost first. */
  const withParents = (cwd: string, topLevel: string, folders: Iterable<string>) => {
    const directories = new Set<string>();
    for (const folder of folders) {
      let directory = path.join(topLevel, folder);
      while (directory.startsWith(`${cwd}${path.sep}`) && !directories.has(directory)) {
        directories.add(directory);
        directory = path.dirname(directory);
      }
    }
    return [...directories].toSorted((a, b) => a.length - b.length);
  };

  /**
   * Git for Windows lists the files behind a junction as the repository's own, so deleting or
   * writing them changes the originals. Removes the links among `folders` and above that were made
   * since the checkpoint. True if there was any: only the full restore puts back what one replaced.
   */
  const removeNewLinks = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    { topLevel, capturedAt }: GitPreparedRestore,
    folders: Iterable<string>,
  ) {
    const roots = yield* Effect.all([realPathOrSelf(cwd), realPathOrSelf(topLevel)]);
    const links = (yield* Effect.forEach(
      withParents(...roots, folders),
      (folder) =>
        fileSystem.lstat(folder).pipe(
          Effect.map(({ type, birthtime }) =>
            type === "SymbolicLink" ? [{ folder, birthtime }] : [],
          ),
          Effect.orElseSucceed(() => []),
        ),
      { concurrency: 32 },
    )).flat();
    if (links.length === 0) return false;
    const since = yield* capturedAt;
    // Inside an older link too: the full restore goes through that one to undo the turn's edits.
    for (const { folder, birthtime } of links) {
      if (Option.exists(birthtime, (madeAt) => madeAt.getTime() >= since)) {
        // Forced: a link inside one already removed is no longer there.
        yield* fileSystem
          .remove(folder, { force: true })
          .pipe(
            Effect.mapError(
              (cause) =>
                new VcsCheckpointLinkRemovalError({ operation, cwd, linkPath: folder, cause }),
            ),
          );
      }
    }
    return true;
  });

  /**
   * Files older than the checkpoint that it does not hold, such as an ignored folder the turn
   * renamed: deleted, nothing could bring them back. `renamed` are exact renames, whose contents the
   * checkpoint holds. A merely similar file can have lines no other copy has, unless `isRecorded`
   * knows it as a recorded file, moved and edited. `kept` are those found before.
   */
  const findOlder = Effect.fnUntraced(function* (
    { topLevel, capturedAt, checkpointRefPath }: GitPreparedRestore,
    changed: ReadonlyArray<{ readonly entry: string; readonly deleted: boolean }>,
    renamed: ReadonlySet<string>,
    isRecorded: (file: string) => Effect.Effect<boolean>,
    kept: ReadonlySet<string>,
  ) {
    const older = new Set<string>();
    const since = Exit.getSuccess(yield* capturedAt.pipe(Effect.exit));
    if (Option.isNone(since)) return older;
    // On macOS a copy, clone or extracted archive can carry the creation time of its source. APFS
    // numbers files in order, so one made after the checkpoint has a higher inode than its ref.
    const refFile =
      hostPlatform === "darwin" && changed.length > 0
        ? yield* fileSystem.lstat(checkpointRefPath).pipe(Effect.option)
        : Option.none();
    const isAfterRef = ({ dev, ino }: FileSystem.File.Info) =>
      Option.exists(
        refFile,
        (ref) =>
          ref.dev === dev &&
          Option.exists(ino, (id) => Option.exists(ref.ino, (refId) => id > refId)),
      );
    // SQLite keeps recent writes beside the database, in files it makes again. A rule can hide them
    // from `changed`.
    const databaseOf = (entry: string) => entry.replace(/-(?:wal|shm|journal)("?)$/, "$1");
    const hasWritesBeside = (file: string) =>
      Effect.forEach(["-wal", "-shm", "-journal"], (suffix) =>
        fileSystem.exists(file + suffix).pipe(Effect.orElseSucceed(() => false)),
      ).pipe(Effect.map((found) => found.includes(true)));
    const onDisk = (yield* Effect.forEach(
      changed,
      Effect.fnUntraced(
        function* ({ entry, deleted }) {
          const file = path.join(topLevel, unquoteGitPatchPath(entry));
          const info = yield* fileSystem.lstat(file);
          const { type, birthtime, nlink, dev, ino } = info;
          // A file system that keeps no creation time reports zero.
          const madeAt = Option.match(birthtime, { onNone: () => 0, onSome: (at) => at.getTime() });
          const links = Option.getOrElse(nlink, () => 1n);
          const inode = Option.match(ino, { onNone: () => "", onSome: (id) => `${dev}:${id}` });
          const isOld =
            type !== "Directory" && madeAt > 0 && madeAt < since.value && !isAfterRef(info);
          const recorded = isOld && (renamed.has(entry) || (deleted && (yield* isRecorded(file))));
          const isDatabase =
            isOld && (recorded || (deleted && links > 1n)) && (yield* hasWritesBeside(file));
          const old = isDatabase || (isOld && deleted && !recorded);
          return [{ entry, links, inode, isDatabase, old }];
        },
        Effect.orElseSucceed(() => []),
      ),
      { concurrency: 32 },
    )).flat();
    const names = new Map<string, bigint>();
    for (const { inode } of onDisk) names.set(inode, (names.get(inode) ?? 0n) + 1n);
    // An installed package is a link to an older file. It can go while the restore leaves a name
    // for that file elsewhere, as it can when the inode is unknown. A database's recent writes are in
    // no other name.
    for (const { entry, links, inode, isDatabase, old } of onDisk) {
      const isLastName = links <= 1n || (inode !== "" && names.get(inode)! >= links);
      if (old && (isLastName || isDatabase)) older.add(entry);
    }
    for (const { entry, deleted } of changed)
      if (
        (deleted || renamed.has(entry)) &&
        (older.has(databaseOf(entry)) || kept.has(databaseOf(entry)))
      )
        older.add(entry);
    return older;
  });

  const listOlderUnrecorded = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    prepared: GitPreparedRestore,
    diffArgs: ReadonlyArray<string>,
  ) {
    const changed: Array<{ readonly entry: string; readonly deleted: boolean }> = [];
    const renamed = new Set<string>();
    yield* streamLines(operation, cwd, diffArgs, (line) => {
      const [header = "", entry] = line.split("\t");
      if (entry !== undefined) changed.push({ entry, deleted: header.endsWith(" D") });
      if (entry !== undefined && header.endsWith(" R100")) renamed.add(entry);
    });
    // Cached and lazy: most restores find no older file that needs it. Without an answer, files stay.
    const readRecorded = yield* Effect.cached(
      Effect.gen(function* () {
        const names = new Set<string>();
        yield* streamLines(
          operation,
          cwd,
          [
            "-c",
            "core.quotePath=true",
            "ls-tree",
            "-r",
            "--name-only",
            "--full-tree",
            prepared.targetTreeOid,
          ],
          (line) => names.add(line),
        );
        const indexPath = prepared.indexLockPath.slice(0, -".lock".length);
        return yield* movedFiles.readRecorded(cwd, indexPath, names);
      }).pipe(Effect.orElseSucceed(() => () => Effect.succeed(false))),
    );
    const isRecorded = (file: string) => Effect.flatMap(readRecorded, (isKnown) => isKnown(file));
    const older = yield* findOlder(prepared, changed, renamed, isRecorded, new Set());
    return { older, renamed, isRecorded };
  });

  /** Deletes what the checkpoint lacks. False when a file could not be removed. */
  const removeTargeted = Effect.fnUntraced(function* (
    cwd: string,
    topLevel: string,
    toDelete: ReadonlyArray<string>,
    cleanDirs: ReadonlyArray<string>,
  ) {
    const [realCwd, realTopLevel] = yield* Effect.all([
      realPathOrSelf(cwd),
      realPathOrSelf(topLevel),
    ]);
    const removed = yield* Effect.forEach(
      toDelete,
      (entryPath) => fileSystem.remove(path.join(realTopLevel, entryPath), { force: true }),
      { concurrency: 32, discard: true },
    ).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!removed) return false;
    // Removing a directory fails unless it is empty.
    const parents = toDelete.map((entryPath) => path.dirname(entryPath));
    for (const directory of withParents(realCwd, realTopLevel, parents).toReversed()) {
      yield* fileSystem.remove(directory).pipe(Effect.ignore);
    }
    yield* Effect.forEach(cleanDirs, (dir) => removeEmptyDirs(path.join(realCwd, dir)), {
      discard: true,
    });
    return true;
  });

  const checkpoints: VcsDriver.VcsCheckpointOps = {
    prepareCheckpoint,
    // A kept index that turns out stale costs one more capture, rebuilt as before.
    captureCheckpoint: (input) =>
      capture.once(input).pipe(
        Effect.catchTags({
          StaleCaptureIndex: () => capture.once({ ...input, rebuildIndex: true }),
        }),
        // Without a kept index nothing can be stale.
        Effect.catchTags({ StaleCaptureIndex: (error) => Effect.die(error) }),
      ),

    resolveCleanHead: Effect.fn("GitVcsDriver.checkpoints.resolveCleanHead")(function* (cwd) {
      // One status reads both, so a moving HEAD cannot pair one commit with another's cleanliness.
      const status = yield* execute({
        operation: "GitVcsDriver.checkpoints.resolveCleanHead",
        cwd,
        args: [
          "-c",
          "core.fsmonitor=false",
          "status",
          "--porcelain=v2",
          "--branch",
          "--no-ahead-behind",
          "--untracked-files=normal",
          "--ignore-submodules=none",
        ],
        // A status that refreshes the index would take the lock a user's Git command needs.
        env: { GIT_OPTIONAL_LOCKS: "0" },
        maxOutputBytes: 4_096,
        outputMode: "truncate",
      });
      if (status.stdoutTruncated) return null;
      const lines = status.stdout.split("\n").filter((line) => line.length > 0);
      if (lines.some((line) => !line.startsWith("# "))) return null;
      const head = lines.find((line) => line.startsWith("# branch.oid "))?.slice(13);
      if (head === undefined || !/^[0-9a-f]{40,64}$/.test(head)) return null;
      if (yield* hasFlaggedIndexEntries(cwd)) return null;
      // A clean folder gets its checkpoint only once a turn changed it, when files may have moved.
      if (rememberedHeads.get(cwd) !== head) {
        const indexPath = yield* resolveDirectIndexPath(cwd);
        if (indexPath !== null) {
          yield* movedFiles.remember({ indexPath, source: indexPath, oid: head });
          setBounded(rememberedHeads, cwd, head);
        }
      }
      return head;
    }),

    captureHeadCheckpoint: Effect.fn("GitVcsDriver.checkpoints.captureHeadCheckpoint")(function* (
      input,
    ) {
      const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
      // Where HEAD's reflog stood when the folder was seen: the next capture needs the mark to
      // tell a branch switch. Later moves in that same second count only if they end on `head`.
      const seenAt = input.seenAt;
      const indexPath = yield* resolveDirectIndexPath(input.cwd);
      if (indexPath !== null) {
        yield* movedFiles
          .settleAtLimit(input.cwd, indexPath)
          .pipe(Effect.forkScoped({ startImmediately: true }));
      }
      const headMoves = (yield* readHeadMoves(input.cwd)).filter(
        (move) => seenAt === undefined || Number(move.at) <= seenAt,
      );
      const lastMove = headMoves.at(0);
      const headMark =
        lastMove !== undefined && lastMove.to === input.head
          ? `${lastMove.at} ${headMoves.filter((move) => move.at === lastMove.at).length}`
          : undefined;
      const commit = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          ...durableWrite,
          "commit-tree",
          `${input.head}^{tree}`,
          "-p",
          input.head,
          "-m",
          `t3 checkpoint ref=${input.checkpointRef}${
            headMark === undefined ? "" : `\n\n${HEAD_MARK_TRAILER}: ${headMark}`
          }`,
        ],
        env:
          input.seenAt === undefined
            ? checkpointIdentity
            : { ...checkpointIdentity, GIT_COMMITTER_DATE: `@${input.seenAt} +0000` },
      });
      yield* execute({
        operation,
        cwd: input.cwd,
        args: [...durableWrite, ...updateRef, input.checkpointRef, commit.stdout.trim()],
      });
      forgetCapturedRefTree(input.cwd, input.checkpointRef);
    }, Effect.scoped),

    markCheckpointScope: Effect.fn("GitVcsDriver.checkpoints.markCheckpointScope")(
      function* (input) {
        const savedRef = yield* findSavedRef(input.cwd, input.checkpointRef);
        if (savedRef === null) return;
        yield* execute({
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          cwd: input.cwd,
          args: [...durableWrite, ...updateRef, input.markRef, savedRef],
        });
      },
    ),

    hasCheckpointRef: (input) =>
      resolveCheckpointCommit(input.cwd, input.checkpointRef).pipe(
        Effect.map((commit) => commit !== null),
      ),

    listCheckpointRefs: ({ cwd, prefix }) =>
      execute({
        operation: "GitVcsDriver.checkpoints.listCheckpointRefs",
        cwd,
        args: ["for-each-ref", "--format=%(committerdate:unix) %(refname)", `${prefix}*`],
        // A cut-off list would pass for one without the ref the caller looks for.
        outputMode: "error",
      }).pipe(
        Effect.map(({ stdout }) =>
          stdout
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => {
              const space = line.indexOf(" ");
              return {
                checkpointRef: CheckpointRef.make(line.slice(space + 1)),
                committedAtSeconds: Number(line.slice(0, space)),
              };
            }),
        ),
      ),

    copyCheckpointRef: Effect.fn("GitVcsDriver.checkpoints.copyCheckpointRef")(function* (input) {
      const commit = yield* resolveCheckpointCommit(input.cwd, input.fromCheckpointRef);
      if (commit === null || (yield* listSubmodules(input.cwd)).length > 0) return false;
      forgetCapturedRefTree(input.cwd, input.toCheckpointRef);
      return yield* execute({
        operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
        cwd: input.cwd,
        // An empty old value creates the ref only if it is absent.
        args: [...durableWrite, ...updateRef, input.toCheckpointRef, commit, ""],
      }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.flatMap(resolveCheckpointCommit(input.cwd, input.toCheckpointRef), (existing) =>
            existing === null ? Effect.fail(error) : Effect.succeed(true),
          ),
        ),
      );
    }),

    copyCheckpointRefIfUnchanged: Effect.fn(
      "GitVcsDriver.checkpoints.copyCheckpointRefIfUnchanged",
    )(function* (input) {
      const unchanged = yield* findUnchangedCheckpoints(input);
      if (unchanged === null) return false;
      for (const { cwd, commit } of unchanged) {
        yield* execute({
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          cwd,
          args: [...durableWrite, ...updateRef, input.toCheckpointRef, commit],
        });
        forgetCapturedRefTree(cwd, input.toCheckpointRef);
      }
      return true;
    }),

    isIndexLocked: Effect.fn("GitVcsDriver.checkpoints.isIndexLocked")(
      function* (cwd) {
        const realCwd = yield* fileSystem.realPath(cwd);
        const indexPath =
          (yield* resolveDirectIndexPath(realCwd)) ??
          path.resolve(
            realCwd,
            (yield* execute({
              operation: "GitVcsDriver.checkpoints.isIndexLocked",
              cwd: realCwd,
              args: ["rev-parse", "--git-path", "index"],
            })).stdout.replace(/\r?\n$/, ""),
          );
        return yield* fileSystem.exists(`${indexPath}.lock`);
      },
      Effect.orElseSucceed(() => false),
    ),

    prepareRestore: Effect.fn("GitVcsDriver.checkpoints.prepareRestore")(
      function* (input) {
        const operation = "GitVcsDriver.checkpoints.prepareRestore";
        const scope = [".", ...excludedPathspecs(input.excludePaths)];
        const probe = yield* Effect.all(
          {
            resolved: execute({
              operation,
              cwd: input.cwd,
              args: [
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
                "--show-prefix",
                "--git-path",
                "index",
                "--git-path",
                input.checkpointRef,
                `${input.checkpointRef}^{commit}`,
                `${input.checkpointRef}^{tree}`,
              ],
              allowNonZeroExit: true,
            }),
            config: readRestoreConfig(operation, input.cwd),
            // Trees hold content after clean filters and line-ending conversion, so a file can
            // change on disk and keep its blob. Like a full restore, rewrite every tracked file
            // whose stat left the index and every checkpoint file the index does not track.
            touched: listRewritePaths(operation, input.cwd, [
              "diff-files",
              "--ignore-submodules=all",
              "--diff-filter=AMT",
              "-z",
              "--name-only",
              "--",
              ...scope,
            ]),
            untracked: listRewritePaths(operation, input.cwd, [
              "diff-index",
              "--cached",
              "--diff-filter=D",
              "-z",
              "--name-only",
              input.checkpointRef,
              "--",
              ...scope,
            ]),
            // diff-files passes over assume-unchanged and skip-worktree files.
            flagged: hasFlaggedIndexEntries(input.cwd),
            capturedAt: readCapturedAt(operation, input.cwd, input.checkpointRef).pipe(Effect.exit),
            cleanDryRun: execute({
              operation,
              cwd: input.cwd,
              args: [
                ...longPaths,
                "-c",
                "core.quotePath=true",
                "clean",
                "-dn",
                ...keepDeviceFiles,
                "--",
                ...scope,
              ],
              env: { LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
              allowNonZeroExit: true,
              maxOutputBytes: TARGETED_RESTORE_MAX_OUTPUT_BYTES,
              outputMode: "truncate",
            }),
          },
          { concurrency: "unbounded" },
        );
        const { resolved, config, cleanDryRun, touched, untracked, flagged, capturedAt } = probe;
        const lines = resolved.stdout.split("\n");
        if (resolved.exitCode !== 0 || lines.length !== 7 || lines[6] !== "") {
          return undefined;
        }
        const [
          topLevel = "",
          prefix = "",
          indexPath = "",
          checkpointRefPath = "",
          targetCommitOid = "",
          targetTreeOid = "",
        ] = lines;
        const ignoreRulesInWorkspace = yield* hasIgnoreRulesInWorkspace(
          input.cwd,
          config.excludesFile,
        );
        const workspaceIgnored = prefix !== "" && (yield* isWorkspaceIgnored(input.cwd, prefix));
        const cleanDryRunDirs =
          config.sparseCheckout ||
          ignoreRulesInWorkspace ||
          workspaceIgnored ||
          flagged ||
          touched === undefined ||
          untracked === undefined ||
          cleanDryRun.exitCode !== 0 ||
          cleanDryRun.stdoutTruncated
            ? undefined
            : CheckpointTargetedRestore.parseCleanDryRunDirs(cleanDryRun.stdout);
        const token: VcsDriver.VcsPreparedRestore = { _brand: "VcsPreparedRestore" };
        preparedRestores.set(token, {
          cwd: input.cwd,
          checkpointRef: input.checkpointRef,
          excludeKey: (input.excludePaths ?? []).join("\0"),
          topLevel,
          prefix,
          targetCommitOid,
          targetTreeOid,
          checkpointRefPath,
          sparseCheckout: config.sparseCheckout,
          ignoreCase: config.ignoreCase,
          submoduleRecurse: config.submoduleRecurse,
          ignoreRulesInWorkspace,
          indexLockPath: `${indexPath}.lock`,
          cleanDryRunDirs,
          rewritePaths: [...(touched ?? []), ...(untracked ?? [])],
          untrackedPaths: new Set(untracked),
          capturedAt,
        });
        return token;
      },
      (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
    ),

    restoreCheckpoint: Effect.fn("GitVcsDriver.checkpoints.restoreCheckpoint")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.restoreCheckpoint";
      const excludeKey = (input.excludePaths ?? []).join("\0");
      const rawPrepared =
        input.prepared === undefined ? undefined : preparedRestores.get(input.prepared);
      const token =
        rawPrepared !== undefined &&
        rawPrepared.cwd === input.cwd &&
        rawPrepared.checkpointRef === input.checkpointRef &&
        rawPrepared.excludeKey === excludeKey
          ? input.prepared
          : yield* checkpoints.prepareRestore!(input);
      const prepared = token === undefined ? undefined : preparedRestores.get(token);

      let commitOid =
        prepared?.targetCommitOid ??
        (yield* resolveCheckpointCommit(input.cwd, input.checkpointRef));

      const isCheckpoint = Boolean(commitOid);
      if (!commitOid && input.fallbackToHead === true) {
        commitOid = yield* resolveHeadCommit(input.cwd);
      }

      if (!commitOid) {
        return false;
      }
      // Folders with checkpoints of their own are another restore's to change.
      const scope = [".", ...excludedPathspecs(input.excludePaths)];

      // Restoring away the last tracked file can remove a nested workspace directory.
      const recreateWorkspace = fileSystem.makeDirectory(input.cwd, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new VcsProcessExitError({
              operation,
              command: "git restore",
              cwd: input.cwd,
              exitCode: 0,
              detail: `Could not recreate the checkpoint workspace: ${cause.message}`,
            }),
        ),
      );
      const resetIndex = Effect.gen(function* () {
        // On Windows clean can remove './' and exit 0.
        yield* recreateWorkspace;
        yield* execute({
          operation,
          cwd: input.cwd,
          args: [...longPaths, "reset", "--quiet", "--", ...scope],
        });
      });
      let mutationStarted = false;
      const onSpawn = () => {
        mutationStarted = true;
      };
      let indexNeedsReset = false;
      const keepUntouched = Effect.gen(function* () {
        if (prepared === undefined) return;
        if (yield* stageUntouched(operation, input.cwd, prepared, onSpawn)) indexNeedsReset = true;
      });
      // Queued commands preserve user staging; spawned children stop before this scope resets it.
      yield* Effect.addFinalizer((exit) =>
        (indexNeedsReset && Exit.isFailure(exit)) || (mutationStarted && Exit.hasInterrupts(exit))
          ? resetIndex.pipe(Effect.ignore)
          : Effect.void,
      );

      // Submodules restore from their own checkpoints below. Under the user's submodule.recurse, Git
      // would detach their HEADs and overwrite edits, even in one without a checkpoint.
      const restore = [
        ...longPaths,
        "-c",
        "submodule.recurse=false",
        "restore",
        "--source",
        commitOid,
        "--worktree",
        // Records the written size; status reports a file whose size left the index.
        "--staged",
      ];
      const restoreSubmodules = Effect.fnUntraced(function* (submoduleRecurse: boolean) {
        if (submoduleRecurse) {
          yield* repopulateSubmodules(
            input.cwd,
            commitOid,
            input.checkpointRef,
            input.excludePaths,
          ).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("submodule checkout restore failed", { cwd: input.cwd, cause }),
            ),
          );
        }
        if (!(yield* hasGitlinks(input.cwd))) return;
        // A submodule without this ref was not captured, and restoring it to HEAD would lose edits.
        // The root is already restored, so a failing submodule must not hide that from the caller.
        yield* listSubmodules(input.cwd).pipe(
          Effect.flatMap((submodules) =>
            Effect.forEach(
              submodules,
              (cwd) =>
                // Its own snapshot from before the restore names the local files to keep. One that
                // could not be captured has none.
                (input.currentCheckpointRef === undefined
                  ? Effect.succeed(null)
                  : resolveCheckpointCommit(cwd, input.currentCheckpointRef)
                ).pipe(
                  Effect.flatMap((current) =>
                    checkpoints.restoreCheckpoint({
                      cwd,
                      checkpointRef: input.checkpointRef,
                      fallbackToHead: false,
                      ...(current === null || input.currentCheckpointRef === undefined
                        ? {}
                        : { currentCheckpointRef: input.currentCheckpointRef }),
                    }),
                  ),
                  Effect.catch((cause) =>
                    Effect.logWarning("submodule checkpoint restore failed", { cwd, cause }),
                  ),
                ),
              { discard: true },
            ),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("submodule checkpoint restore failed", { cwd: input.cwd, cause }),
          ),
        );
      });

      const checkpointIgnores = yield* Effect.cached(
        listIgnoredAtCheckpoint(operation, input.cwd, commitOid, input.excludePaths, prepared),
      );
      // Right after an exact capture, the two trees and the prepared rewrites name every path to
      // change, so the restore need not scan the whole repository.
      const currentTree =
        input.currentCheckpointRef === undefined
          ? undefined
          : capturedRefTrees.get(refTreeKey(input.cwd, input.currentCheckpointRef));
      let older: ReadonlySet<string> = new Set();
      let renamed: ReadonlySet<string> = new Set();
      let isRecorded: (file: string) => Effect.Effect<boolean> = () => Effect.succeed(false);
      const diffTreeArgs = (from: string, to: string, ...format: ReadonlyArray<string>) => [
        "-c",
        "core.quotePath=true",
        "-c",
        "diff.relative=false",
        "diff-tree",
        "-r",
        "--raw",
        "--no-renames",
        ...format,
        from,
        to,
        "--",
        ...scope,
      ];
      if (
        prepared !== undefined &&
        currentTree === undefined &&
        input.currentCheckpointRef !== undefined
      ) {
        // An incomplete capture cannot plan the restore, but it still names files to keep.
        ({ older, renamed, isRecorded } = yield* listOlderUnrecorded(
          operation,
          input.cwd,
          prepared,
          diffTreeArgs(input.currentCheckpointRef, prepared.targetTreeOid, "--find-renames=100%"),
        ));
      }
      if (
        prepared !== undefined &&
        currentTree !== undefined &&
        // Git reports a held lock before it changes anything; the full restore leaves that to it.
        !(yield* fileSystem.exists(prepared.indexLockPath).pipe(Effect.orElseSucceed(() => true)))
      ) {
        const diffTree = (...format: ReadonlyArray<string>) =>
          diffTreeArgs(currentTree, prepared.targetTreeOid, ...format);
        const diff =
          currentTree === prepared.targetTreeOid
            ? undefined
            : yield* execute({
                operation,
                cwd: input.cwd,
                args: diffTree("-z"),
                maxOutputBytes: TARGETED_RESTORE_MAX_OUTPUT_BYTES,
                outputMode: "truncate",
              });
        const changedFolders = new Set(prepared.rewritePaths.map((entry) => path.dirname(entry)));
        // Git sees no file at a link to another repository, or to a folder of ignored files.
        const noteChange = (header: string, entry: string) =>
          changedFolders.add(/^:(?:000000|160000) /.test(header) ? entry : path.dirname(entry));
        if (diff?.stdoutTruncated) {
          // Too long to plan with, but the full restore must not go through a link either.
          yield* streamLines(operation, input.cwd, diffTree(), (line) => {
            const tab = line.indexOf("\t");
            if (tab !== -1) noteChange(line, unquoteGitPatchPath(line.slice(tab + 1)));
          });
        } else {
          const fields = (diff?.stdout ?? "").split("\0");
          for (let index = 0; index + 1 < fields.length; index += 2) {
            noteChange(fields[index]!, fields[index + 1]!);
          }
        }
        const linked = yield* removeNewLinks(operation, input.cwd, prepared, changedFolders);
        ({ older, renamed, isRecorded } = yield* listOlderUnrecorded(
          operation,
          input.cwd,
          prepared,
          diffTree("--find-renames=100%"),
        ));
        const cleanDirs = prepared.cleanDryRunDirs ?? [];
        const plan =
          prepared.cleanDryRunDirs === undefined ||
          linked ||
          older.size > 0 ||
          diff?.stdoutTruncated
            ? undefined
            : CheckpointTargetedRestore.planTargetedRestore({
                diff: diff?.stdout ?? "",
                rewritePaths: prepared.rewritePaths,
                prefix: prepared.prefix,
                ignoreCase: prepared.ignoreCase,
                cleanDirs,
              });
        // The full restore below keeps ignored files.
        const deletions = plan?.toDelete.map((entry) => entry.slice(prepared.prefix.length)) ?? [];
        const deletesIgnored =
          (yield* filterIgnoredPaths(input.cwd, deletions).pipe(Effect.orElseSucceed(() => [])))
            .length < deletions.length;
        // A parent .gitignore, or one that ignores itself, is not in the scoped tree diff but still
        // governs these paths.
        const deletesCheckpointIgnored =
          deletions.length > 0 &&
          (prepared.prefix !== "" ||
            (yield* hasUntrackedRules(operation, prepared.topLevel, plan?.toDelete ?? []))) &&
          ((yield* checkpointIgnores)?.paths.size ?? 0) > 0;
        if (plan !== undefined && !deletesIgnored && !deletesCheckpointIgnored) {
          // Before the first deletion, so that a failure leaves the files as they are.
          yield* keepUntouched;
          mutationStarted = true;
          if (yield* removeTargeted(input.cwd, prepared.topLevel, plan.toDelete, cleanDirs)) {
            const written =
              plan.toRestore.length === 0 ||
              (yield* execute({
                operation,
                cwd: input.cwd,
                args: [
                  ...restore,
                  "--ignore-skip-worktree-bits",
                  "--pathspec-from-file=-",
                  "--pathspec-file-nul",
                ],
                stdin: plan.toRestore.map((entry) => `:(top,literal)${entry}\0`).join(""),
                allowNonZeroExit: true,
                onSpawn,
              })).exitCode === 0;
            if (written) {
              yield* resetIndex;
              yield* restoreSubmodules(prepared.submoduleRecurse);
              return true;
            }
          }
        }
      }

      // restore deletes indexed files the checkpoint lacks, even an ignored one from before the turn
      // that the turn staged. Untracked, it stays like any ignored file. A new .gitignore must still
      // go, or clean would apply its rules. A failed listing stops the restore before it deletes any.
      const ignoredAtCheckpoint = yield* checkpointIgnores;
      const stagedIgnored = new Set<string>();
      let nestedIgnored: ReadonlySet<string> | undefined;
      const addedArgs = [
        "-c",
        "core.quotePath=true",
        "-c",
        "diff.relative=false",
        "diff-index",
        "--cached",
        "--name-only",
        "--diff-filter=A",
        commitOid,
        "--",
        ...scope,
      ];
      const added = yield* execute({
        operation,
        cwd: input.cwd,
        args: addedArgs,
        maxOutputBytes: 1,
        outputMode: "truncate",
      });
      // Listing ignored paths costs ten times as much, and usually nothing is added.
      if (added.stdout.length > 0) {
        const ignored = yield* listIgnoredIndexPaths(operation, input.cwd, input.excludePaths);
        if (ignoredAtCheckpoint?.prefix) nestedIgnored = ignoredAtCheckpoint.paths;
        yield* streamLines(operation, input.cwd, addedArgs, (line) => {
          if (!ignored.has(line) && !ignoredAtCheckpoint?.paths.has(line) && !older.has(line))
            return;
          if (older.has(line) || !/(?:^"?|\/)\.git[^/]*$/i.test(line)) stagedIgnored.add(line);
        });
      }
      // A checkpoint's first parent is HEAD at capture. A file only that parent has was tracked but
      // already deleted, so the turn wrote the one there now. log also accepts a parentless commit.
      const dropRecordedDeletions = (paths: Set<string>) =>
        paths.size === 0 || !isCheckpoint
          ? Effect.void
          : streamLines(
              operation,
              input.cwd,
              [
                "-c",
                "core.quotePath=true",
                "-c",
                "diff.relative=false",
                "-c",
                "log.showSignature=false",
                "log",
                "--no-walk",
                "--format=",
                "--first-parent",
                "-m",
                "--no-renames",
                "--name-only",
                "--diff-filter=D",
                commitOid,
              ],
              (line) => older.has(line) || paths.delete(line),
            );
      yield* dropRecordedDeletions(stagedIgnored);
      // A nested restore leaves parent rules untouched. Keep these entries indexed through
      // clean so a rule removed outside the workspace cannot expose them to deletion.
      const keepIndexed: string[] = [];
      if (nestedIgnored !== undefined) {
        for (const entry of stagedIgnored) {
          if (!nestedIgnored.has(entry)) continue;
          stagedIgnored.delete(entry);
          const exclude = ":(top,exclude,literal)";
          keepIndexed.push(
            entry.startsWith('"') ? `"${exclude}${entry.slice(1)}` : exclude + entry,
          );
        }
      }
      if (stagedIgnored.size > 0) {
        const absent = `0 ${"0".repeat(commitOid.length)}`;
        yield* execute({
          operation,
          cwd: input.cwd,
          args: [...longPaths, "update-index", "--index-info"],
          stdin: Array.from(stagedIgnored, (entry) => `${absent}\t${entry}\n`).join(""),
          onSpawn,
        });
      }

      const { tracked, config } = yield* Effect.all(
        {
          tracked: execute({
            operation,
            cwd: input.cwd,
            args: ["ls-files", "--cached", `--with-tree=${commitOid}`, "-z", "--", ...scope],
            maxOutputBytes: 1,
            outputMode: "truncate",
          }),
          config:
            prepared === undefined ? readRestoreConfig(operation, input.cwd) : Effect.undefined,
        },
        { concurrency: "unbounded" },
      );
      const {
        sparseCheckout = false,
        ignoreCase = false,
        submoduleRecurse = false,
      } = prepared ?? config ?? {};
      const ignoreRulesInWorkspace =
        prepared?.ignoreRulesInWorkspace ??
        (yield* hasIgnoreRulesInWorkspace(input.cwd, config?.excludesFile));

      // An empty index and checkpoint have nothing for git restore's pathspec to match. The byte
      // that is kept decodes to "" when it starts a longer character, so ask whether more was cut.
      if (tracked.stdoutTruncated) {
        yield* keepUntouched;
        // restore leaves skip-worktree paths alone. Outside a sparse checkout every such bit was
        // set by hand and capture recorded the file, so override them all.
        const restoreArgs = sparseCheckout ? restore : [...restore, "--ignore-skip-worktree-bits"];
        const restoreAll = execute({
          operation,
          cwd: input.cwd,
          ...(keepIndexed.length > 0
            ? {
                args: [...restoreArgs, "--pathspec-from-file=-"],
                stdin: [...scope.map(quoteGitPatchPath), ...keepIndexed].join("\n") + "\n",
              }
            : {
                args: [...restoreArgs, "--", ...scope],
              }),
          onSpawn,
        });
        yield* restoreAll;
        yield* recreateWorkspace;
        // restore writes and removes in one pass in index order, so on a case-insensitive volume
        // removing `components/a` deletes the `Components/a` it just wrote. The index now matches
        // the checkpoint, so a second pass only writes back what is missing.
        if (ignoreCase) {
          const missing = yield* execute({
            operation,
            cwd: input.cwd,
            args: [...longPaths, "ls-files", "--deleted", "-z", "--", ...scope],
            maxOutputBytes: 1,
            outputMode: "truncate",
          });
          if (missing.stdoutTruncated) yield* restoreAll;
        }
        if (sparseCheckout) {
          // Sparse exclusions stay excluded; only skip-worktree paths the rules select are manual.
          const manual = yield* Effect.gen(function* () {
            const skipped: string[] = [];
            let recordStart = true;
            let keep = false;
            let record: Uint8Array[] = [];
            yield* vcsProcess.run({
              operation,
              command: "git",
              cwd: input.cwd,
              args: ["ls-files", "--full-name", "--sparse", "-v", "-z", "--", ...scope],
              maxOutputBytes: 4_096,
              outputMode: "truncate",
              // The index can be huge; keep only the "S "/"s " records of the NUL-delimited list.
              onStdoutChunk: (chunk) => {
                let start = 0;
                while (start < chunk.length) {
                  const end = chunk.indexOf(0, start);
                  if (recordStart) {
                    keep = chunk[start] === 83 || chunk[start] === 115;
                    record = [];
                  }
                  if (keep) {
                    record.push(Buffer.from(chunk.subarray(start, end === -1 ? undefined : end)));
                    if (end !== -1) {
                      const entry = Buffer.concat(record).subarray(2);
                      record = [];
                      // Sparse directory entries are exclusions; stdin cannot carry non-UTF-8.
                      if (entry.at(-1) !== 47 && NodeBuffer.isUtf8(entry))
                        skipped.push(entry.toString("utf8"));
                    }
                  }
                  recordStart = end !== -1;
                  if (!recordStart) break;
                  start = end + 1;
                }
              },
            });
            if (skipped.length === 0) return skipped;
            const stdin = skipped.join("\0") + "\0";
            // check-rules echoes a subset of its input, so the input size bounds its output.
            const rules = yield* execute({
              operation,
              cwd: input.cwd,
              args: ["sparse-checkout", "check-rules", "-z"],
              stdin,
              maxOutputBytes: Buffer.byteLength(stdin),
              outputMode: "error",
            });
            return rules.stdout.split("\0").filter((entry) => entry.length > 0);
          }).pipe(
            // A Git without ls-files --sparse or check-rules keeps the plain restore's result.
            Effect.orElseSucceed((): string[] => []),
          );
          if (manual.length > 0) {
            yield* execute({
              operation,
              cwd: input.cwd,
              args: [
                ...restore,
                "--ignore-skip-worktree-bits",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
              ],
              stdin: manual.map((entry) => `:(top,literal)${entry}\0`).join(""),
            });
          }
        }
      }
      const keepThroughClean = Effect.fnUntraced(function* (entries: ReadonlySet<string>) {
        if (entries.size === 0) return;
        indexNeedsReset = true;
        yield* execute({
          operation,
          cwd: input.cwd,
          args: [...longPaths, "update-index", "--add", "--index-info"],
          stdin: placeholderEntries(commitOid, entries),
          onSpawn,
        });
      });
      // The capture before the restore has no file that a rule of the turn hid. It shows up once the
      // restore or clean has removed that rule.
      const findShownOlder = Effect.fnUntraced(function* (shown: ReadonlySet<string>) {
        if (prepared === undefined || input.currentCheckpointRef === undefined) return older;
        const changed = Array.from(shown, (entry) => ({ entry, deleted: !renamed.has(entry) }));
        const found = yield* findOlder(prepared, changed, renamed, isRecorded, older);
        older = new Set([...older, ...found]);
        return found;
      });
      // The turn's ignore rules can still apply here: in a new file clean has yet to remove, or above
      // a nested workspace. A file they expose is in no checkpoint, so it stays indexed through clean.
      if ((ignoredAtCheckpoint?.paths.size ?? 0) > 0 || input.currentCheckpointRef !== undefined) {
        const shown = yield* listUntrackedPaths(operation, input.cwd, scope);
        yield* findShownOlder(shown);
        const since = prepared === undefined ? undefined : Exit.getSuccess(prepared.capturedAt);
        const exposed = new Set(
          yield* Effect.filter(
            shown,
            (entry) => {
              if (older.has(entry)) return Effect.succeed(true);
              if (!ignoredAtCheckpoint?.paths.has(entry)) return Effect.succeed(false);
              if (!/(?:^"?|\/)\.gitignore"?$/i.test(entry)) return Effect.succeed(true);
              // Kept, the turn's own rule file would go on hiding its other files.
              return fileSystem
                .lstat(path.join(prepared?.topLevel ?? input.cwd, unquoteGitPatchPath(entry)))
                .pipe(
                  Effect.map(
                    ({ birthtime }) =>
                      since === undefined ||
                      Option.isNone(since) ||
                      !Option.exists(birthtime, (madeAt) => madeAt.getTime() >= since.value),
                  ),
                  Effect.orElseSucceed(() => true),
                );
            },
            { concurrency: 32 },
          ),
        );
        yield* dropRecordedDeletions(exposed);
        yield* keepThroughClean(exposed);
      }
      const clean = execute({
        operation,
        cwd: input.cwd,
        args: [...longPaths, "clean", "-fd", ...keepDeviceFiles, "--", ...scope],
        env: { LC_ALL: "C" },
        allowNonZeroExit: true,
        onSpawn,
      });
      let cleaned = yield* clean;
      const mayExposeHidden = (output: typeof cleaned) =>
        output.stdoutTruncated ||
        (ignoreRulesInWorkspace ? /^Removing /m : REMOVED_GITIGNORE_LINE).test(output.stdout);
      // Removing ignore rules exposes the files they hid; clean again until nothing is left.
      for (let pass = 1; pass < 4 && cleaned.exitCode === 0 && mayExposeHidden(cleaned); pass++) {
        yield* recreateWorkspace;
        if (input.currentCheckpointRef !== undefined) {
          const shown = yield* listUntrackedPaths(operation, input.cwd, scope);
          yield* keepThroughClean(yield* findShownOlder(shown));
        }
        cleaned = yield* clean;
      }
      if (cleaned.exitCode === 0 && mayExposeHidden(cleaned)) {
        yield* recreateWorkspace;
        const remaining = yield* execute({
          operation,
          cwd: input.cwd,
          args: [...longPaths, "clean", "-dn", ...keepDeviceFiles, "--", ...scope],
          env: { LC_ALL: "C" },
        });
        if (/^Would remove /m.test(remaining.stdout)) {
          yield* resetIndex;
          return yield* new VcsProcessExitError({
            operation,
            command: "git clean",
            cwd: input.cwd,
            exitCode: 0,
            detail: "Could not clean the checkpoint workspace: untracked files remain.",
          });
        }
      }
      if (cleaned.exitCode !== 0) {
        // Git can remove every child, then fail trying to remove './' itself.
        const emptiedWorkspace =
          cleaned.exitCode === 1 &&
          /^warning: failed to remove \.\/: [^\n]+$/.test(cleaned.stderr.trim()) &&
          (yield* fileSystem.readDirectory(input.cwd).pipe(
            Effect.map((entries) => entries.length === 0),
            Effect.orElseSucceed(() => false),
          ));
        if (!emptiedWorkspace) {
          yield* resetIndex;
          return yield* new VcsProcessExitError({
            operation,
            command: "git clean",
            cwd: input.cwd,
            exitCode: cleaned.exitCode,
            detail: cleaned.stderr.trim() || "Could not clean the checkpoint workspace.",
          });
        }
      }
      yield* resetIndex;
      yield* restoreSubmodules(submoduleRecurse);

      return true;
    }, Effect.scoped),

    saveIndex: Effect.fn("GitVcsDriver.checkpoints.saveIndex")(
      function* (cwd) {
        const operation = "GitVcsDriver.checkpoints.saveIndex";
        const submodules = (yield* hasGitlinks(cwd))
          ? yield* listSubmodules(cwd).pipe(Effect.orElseSucceed(() => []))
          : [];
        const putSubmodulesBack = yield* Effect.forEach(submodules, checkpoints.saveIndex);
        const realCwd = yield* fileSystem.realPath(cwd);
        const directIndex = yield* resolveDirectIndexPath(realCwd);
        const index =
          directIndex ??
          path.resolve(
            realCwd,
            (yield* execute({
              operation,
              cwd,
              args: ["rev-parse", "--git-path", "index"],
            })).stdout.replace(/\n$/, ""),
          );
        const directory = yield* Effect.acquireRelease(
          fileSystem.makeTempDirectory({ directory: path.dirname(index), prefix: "t3-index-" }),
          (created) =>
            fileSystem.remove(created, { recursive: true }).pipe(Effect.ignore({ log: "Warn" })),
        );
        // The file keeps what a tree cannot: conflicts, intent-to-add and entry flags.
        const copy = path.join(directory, "index");
        const mtime = yield* Effect.fromOption((yield* fileSystem.stat(index)).mtime);
        yield* fileSystem.copyFile(index, copy);
        // Git's racy-entry check needs a copy no newer than the original.
        const at = Math.floor(mtime.getTime() / 1000);
        yield* fileSystem.utimes(copy, at, at);
        // inspectIndex rejects split (`link`) indexes, so a valid checksum hit or scan proves the
        // copy is already self-contained and needs no `update-index --no-split-index` rewrite.
        const copyChecksum = yield* captureIndexes.checksum(copy);
        const selfContained =
          (copyChecksum !== null && indexMetadataCache.get(cwd)?.checksum === copyChecksum) ||
          (yield* readIndexMetadata(copy)) !== null;
        if (!selfContained) {
          // The shared half of a split index can expire while the copy still needs it.
          yield* execute({
            operation,
            cwd,
            args: [...longPaths, "-c", "core.splitIndex=false", "update-index", "--no-split-index"],
            env: { GIT_INDEX_FILE: copy },
          });
        }
        const lock = `${index}.lock`;
        // Hold Git's own lock, so a Git command running now is not overwritten.
        const putBack = Effect.acquireUseRelease(
          fileSystem.writeFileString(lock, "", { flag: "wx" }),
          () => fileSystem.rename(copy, index),
          () => releaseIndexLock(lock),
        ).pipe(
          Effect.catch((cause) => Effect.logWarning("Could not put staging back", { cwd, cause })),
        );
        return Effect.all([putBack, ...putSubmodulesBack], { discard: true });
      },
      (effect, cwd) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not save staging before a rewind", { cwd, cause }).pipe(
              Effect.as(Effect.void),
            ),
          ),
        ),
    ),

    diffCheckpoints: Effect.fn("GitVcsDriver.checkpoints.diffCheckpoints")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.diffCheckpoints";
      if (input.filePaths?.length === 0) return "";
      yield* Effect.annotateCurrentSpan({
        "checkpoint.cwd": input.cwd,
        "checkpoint.from_ref": input.fromCheckpointRef,
        "checkpoint.to_ref": input.toCheckpointRef,
        "checkpoint.ignore_whitespace": input.ignoreWhitespace,
        "checkpoint.format": input.format ?? "patch",
        "checkpoint.fallback_from_to_head": input.fallbackFromToHead,
      });

      const diffExclusions = excludedPathspecs(input.excludePaths);
      let fromRevision = input.range?.from ?? (yield* resolveTurnStart(input));
      if (input.fallbackFromToHead === true && input.range === undefined) {
        const resolvedFromCommit = yield* resolveCheckpointCommit(
          input.cwd,
          input.fromCheckpointRef,
        );
        if (!resolvedFromCommit) {
          const headCommit = yield* resolveHeadCommit(input.cwd);
          if (!headCommit) {
            return yield* new VcsProcessExitError({
              operation,
              command: "git diff",
              cwd: input.cwd,
              exitCode: 1,
              detail: "Checkpoint ref is unavailable for diff operation.",
            });
          }
          fromRevision = headCommit;
        }
      }

      const result = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          // Not --no-relative, which Git before 2.28 rejects.
          "-c",
          "diff.relative=false",
          "-c",
          "diff.suppressBlankEmpty=false",
          "diff",
          ...(input.format === "numstat" ? ["--numstat", "-z"] : ["--patch"]),
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--ignore-submodules=none",
          "--submodule=short",
          ...PATCH_RENDER_PREFIX_ARGS,
          ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
          `${fromRevision}^{commit}`,
          `${input.range?.to ?? input.toCheckpointRef}^{commit}`,
          // Paths are repository-relative, while cwd can be a subdirectory.
          ...(input.filePaths
            ? ["--", ...input.filePaths.map((file) => `:(top,literal)${file}`), ...diffExclusions]
            : diffExclusions.length > 0
              ? ["--", ":(top)", ...diffExclusions]
              : []),
        ],
        allowNonZeroExit: true,
        maxOutputBytes: input.maxOutputBytes ?? VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
        outputMode: input.format === "numstat" ? "error" : "truncate",
      });

      if (result.exitCode !== 0) {
        return yield* new VcsProcessExitError({
          operation,
          command: "git diff",
          cwd: input.cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "Checkpoint ref is unavailable for diff operation.",
        });
      }

      return result.stdout;
    }),

    listAuthoredPaths: Effect.fn("GitVcsDriver.checkpoints.listAuthoredPaths")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.listAuthoredPaths";
      let range;
      if (input.range === undefined) {
        const turnStart = yield* resolveTurnStart(input);
        const heads = yield* execute({
          operation,
          cwd: input.cwd,
          args: [
            "log",
            "--no-walk=unsorted",
            "--format=%ct %P",
            `${turnStart}^{commit}`,
            `${input.toCheckpointRef}^{commit}`,
          ],
        });
        const [fromLine = "", toLine = ""] = heads.stdout.trimEnd().split("\n");
        const [capturedAt = "", startHead = ""] = fromLine.split(" ");
        const [, endHead = ""] = toLine.split(" ");
        range = { turnStart, to: input.toCheckpointRef, capturedAt, startHead, endHead };
      } else {
        range = {
          turnStart: input.range.from,
          to: input.range.to,
          capturedAt: input.range.fromCapturedAt,
          startHead: input.range.startHead,
          endHead: input.range.endHead,
        };
      }
      const { turnStart, to, capturedAt, startHead, endHead } = range;
      if (startHead === "" || endHead === "" || startHead === endHead) {
        return null;
      }

      const listLines = (args: ReadonlyArray<string>, stdin?: string, timeoutMs?: number) =>
        execute({
          operation,
          cwd: input.cwd,
          // log.showSignature prints verification text into the output.
          args: ["-c", "log.showSignature=false", ...args],
          ...(stdin === undefined ? {} : { stdin }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          outputMode: "error",
        }).pipe(Effect.map((result) => result.stdout.split("\n").filter((line) => line !== "")));
      const listPaths = (args: ReadonlyArray<string>, stdin?: string) =>
        execute({
          operation,
          cwd: input.cwd,
          args: [
            "-c",
            "diff.relative=false",
            // log.showSignature prints verification text into the path list.
            "-c",
            "log.showSignature=false",
            ...args,
            "--name-only",
            "-z",
            "--no-renames",
            "--ignore-submodules=none",
            "--no-ext-diff",
          ],
          ...(stdin === undefined ? {} : { stdin }),
          maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          outputMode: "error",
        }).pipe(Effect.map((result) => result.stdout.split("\0")));

      // The shared Git folder when Git keeps each reflog in a file there. Null for reftable, for
      // refs stored elsewhere, and before Git 2.45. Newer Git renamed the flag and deprecates the
      // old one; rev-parse echoes a flag it does not know.
      const reflogCommonDir = yield* Effect.cached(
        execute({
          operation,
          cwd: input.cwd,
          args: [
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
            "--show-ref-storage-format",
            "--show-ref-format",
          ],
        }).pipe(
          Effect.map(({ stdout, stdoutInvalidUtf8 }) => {
            const lines = stdout.split("\n");
            const [commonDir = "", renamed, original] = lines;
            const format = renamed === "--show-ref-storage-format" ? original : renamed;
            return lines.length === 4 &&
              format === "files" &&
              !stdoutInvalidUtf8 &&
              path.isAbsolute(commonDir)
              ? commonDir
              : null;
          }),
        ),
      );
      const listedRefs = yield* Effect.cached(
        listLines(["for-each-ref", "--format=%(refname)", "refs/remotes", "refs/heads"]).pipe(
          Effect.map((refs) => new Set(refs)),
        ),
      );
      // Refs under `namespace` whose reflog may have an entry since the previous checkpoint; the
      // others add nothing to walkReflogs. Null when Git should search the whole namespace.
      // Untraced: runs inside listRefsContaining's span.
      const listMovedRefs = Effect.fnUntraced(
        function* (namespace: string, commits: ReadonlySet<string> | null) {
          // Reading thousands of small files is costly off Linux: on macOS it slowed down
          // repositories with a short history.
          if (hostPlatform !== "linux" || !/^\d+$/.test(capturedAt)) return null;
          const since = Number(capturedAt);
          const commonDir = yield* reflogCommonDir;
          if (commonDir === null) return null;
          const logs = `${commonDir}/logs`;
          const folders = [namespace];
          const refs: Array<string> = [];
          for (const folder of folders) {
            const entries = yield* fileSystem.readDirectoryEntries(`${logs}/${folder}`).pipe(
              Effect.catchReason("PlatformError", "NotFound", () =>
                // A repository may have no reflogs here, but Git's folder must be readable.
                fileSystem.stat(`${commonDir}/refs`).pipe(Effect.as([])),
              ),
            );
            for (const { name, type } of entries) {
              if (UNLISTABLE_REF_NAME.test(name)) return null;
              if (type === "Directory") folders.push(`${folder}/${name}`);
              else if (type === "File") refs.push(`${folder}/${name}`);
              else return null;
            }
          }
          const moved = yield* Effect.filter(
            refs,
            (ref) =>
              Effect.map(fileSystem.readFile(`${logs}/${ref}`), (bytes) =>
                reflogMayHaveMoved(
                  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1"),
                  since,
                  commits,
                ),
              ),
            { concurrency: 16 },
          );
          if (moved.length > MOVED_REFS_LIMIT) return null;
          if (moved.length === 0) return moved;
          // A volume that ignores case, such as a Windows drive under WSL, can spell a reflog's
          // folder differently from its ref. Git's filter would then miss that ref.
          const listed = yield* listedRefs;
          return moved.every((ref) => listed.has(ref)) ? moved : null;
        },
        Effect.orElseSucceed(() => null),
      );

      // Refs under `namespace` that contain any of `commits` and may have moved since the previous
      // checkpoint. Only the oldest commits of the set are passed on, since a ref containing a
      // descendant also contains its ancestors.
      const listRefsContaining = Effect.fn("GitVcsDriver.checkpoints.listRefsContaining")(
        function* (commits: ReadonlySet<string>, namespace: "refs/remotes" | "refs/heads") {
          const [moved, lineage] = yield* Effect.all(
            [
              // From a local branch's reflog, only entries naming one of `commits` are used.
              listMovedRefs(namespace, namespace === "refs/heads" ? commits : null),
              commits.size === 1
                ? Effect.succeed([...commits])
                : listLines(
                    ["rev-list", "--no-walk=unsorted", "--parents", "--stdin"],
                    `${[...commits].join("\n")}\n`,
                  ),
            ],
            { concurrency: 2 },
          );
          // for-each-ref takes an empty list of patterns to mean every ref.
          if (moved?.length === 0) return { revisionArgs: [], refs: [] };
          const roots = lineage.flatMap((line) => {
            const [commit = "", ...parents] = line.split(" ");
            return parents.some((parent) => commits.has(parent)) ? [] : [commit];
          });
          const outputs = yield* Effect.forEach(Arr.chunksOf(roots, 256), (chunk) =>
            execute({
              operation,
              cwd: input.cwd,
              args: [
                "for-each-ref",
                "--format=%(refname)",
                ...chunk.flatMap((commit) => ["--contains", commit]),
                moved === null ? namespace : "--stdin",
              ],
              ...(moved === null ? {} : { stdin: `${moved.join("\n")}\n` }),
              maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
              outputMode: "error",
            }),
          );
          // A ref name that is not UTF-8 would not survive the round trip, so Git lists them.
          if (outputs.some((output) => output.stdoutInvalidUtf8)) {
            return {
              revisionArgs: [namespace === "refs/heads" ? "--branches" : "--remotes"],
              refs: [],
            };
          }
          const refs = outputs.flatMap((output) => output.stdout.split("\n"));
          return { revisionArgs: [], refs: [...new Set(refs.filter((ref) => ref !== ""))] };
        },
      );
      // With --walk-reflogs, --max-age compares each entry's own time; --since would guess at a
      // date and reads a timestamp before 1973 as now. Walking many reflogs at once slows down
      // quadratically with the refs passed: --all took 40 s in a repository with 29k refs.
      const walkReflogs = Effect.fn("GitVcsDriver.checkpoints.walkReflogs")(function* (
        revisionArgs: ReadonlyArray<string>,
        refs: ReadonlyArray<string>,
      ) {
        const lines = yield* listLines(
          [
            "log",
            "--walk-reflogs",
            ...revisionArgs,
            `--max-age=${capturedAt}`,
            "--format=%H %gD %gs",
            // A listed ref may be pruned before this walk reads it.
            "--ignore-missing",
            "--stdin",
          ],
          `${refs.join("\n")}\n`,
        );
        return lines.map(parseCheckpointReflogEntry);
      });

      // A commit is an import when a fetch delivered it since the previous checkpoint and no
      // reflog shows this repository creating it. Only refs containing a turn commit are read;
      // a remote-tracking ref force-moved off one after the fetch is missed, which keeps that
      // commit attributed to the turn.
      const listImportedCommits = Effect.fn("GitVcsDriver.checkpoints.listImportedCommits")(
        function* (candidates: ReadonlySet<string>) {
          const remote = yield* listRefsContaining(candidates, "refs/remotes");
          if (remote.revisionArgs.length === 0 && remote.refs.length === 0) {
            return new Set<string>();
          }
          // A push records commits this repository already had.
          const fetchedTips = new Set(
            (yield* walkReflogs(remote.revisionArgs, remote.refs))
              .filter((entry) => entry.fetched && entry.subject !== "update by push")
              .map((entry) => entry.commit),
          );
          if (fetchedTips.size === 0) return fetchedTips;
          const fetched = new Set(
            (yield* listLines(
              ["rev-list", `--max-age=${capturedAt}`, "--stdin"],
              `${[...fetchedTips, `^${startHead}`].join("\n")}\n`,
            )).filter((commit) => candidates.has(commit)),
          );
          if (fetched.size === 0) return fetched;
          // Fetching another branch can deliver a commit that was made here and pushed. Every
          // worktree's HEAD reflog is read, since a detached HEAD may have moved off the commit
          // it made; --all with refs/* excluded yields exactly those HEADs.
          const local = yield* listRefsContaining(fetched, "refs/heads");
          const createdHere = new Set(
            (yield* walkReflogs(["--exclude=refs/*", "--all", ...local.revisionArgs], local.refs))
              .filter(isLocalReflogCreation)
              .map((entry) => entry.commit),
          );
          return new Set([...fetched].filter((commit) => !createdHere.has(commit)));
        },
      );

      // Remerge diffs retain merge conflict fixes while excluding clean upstream changes.
      // Older Git gets dense combined diffs, which miss a conflict resolved to one side's
      // version, so it also keeps every path more than one parent changed since the merge base.
      const remerge = yield* supportsRemergeDiff(input.cwd);
      const listMergeSharedPaths = (args: ReadonlyArray<string>, stdin?: string) =>
        listLines(["rev-list", "--merges", "--parents", ...args], stdin).pipe(
          Effect.flatMap((merges) =>
            Effect.forEach(
              merges,
              Effect.fnUntraced(function* (merge) {
                const parents = merge.split(" ").slice(1);
                const [base] = yield* listLines(["merge-base", "--octopus", ...parents]).pipe(
                  // Unrelated histories have no merge base; the combined diff still applies.
                  Effect.orElseSucceed((): ReadonlyArray<string> => []),
                );
                if (base === undefined) return [];
                const changed = yield* Effect.forEach(
                  parents,
                  (parent) => listPaths(["diff", base, parent]),
                  { concurrency: "unbounded" },
                );
                const counts = new Map<string, number>();
                for (const path of changed.flatMap((paths) => [...new Set(paths)])) {
                  if (path === "") continue;
                  counts.set(path, (counts.get(path) ?? 0) + 1);
                }
                return [...counts].flatMap(([path, count]) => (count > 1 ? [path] : []));
              }),
              { concurrency: 4 },
            ),
          ),
          Effect.map((lists) => lists.flat()),
        );
      const listCommitPaths = (args: ReadonlyArray<string>, stdin?: string) =>
        remerge
          ? listPaths(["log", ...args, "--format=", "--diff-merges=remerge"], stdin)
          : Effect.all(
              [
                listPaths(["log", ...args, "--format=", "--cc"], stdin),
                listMergeSharedPaths(args, stdin),
              ],
              { concurrency: "unbounded" },
            ).pipe(Effect.map((lists) => lists.flat()));
      const [recentCommits, ...pathLists] = yield* Effect.all(
        [
          listLines(["rev-list", `--max-age=${capturedAt}`, `${startHead}..${endHead}`]),
          listPaths(["diff", startHead, `${turnStart}^{commit}`]),
          listPaths(["diff", endHead, `${to}^{commit}`]),
          listCommitPaths([`${endHead}..${startHead}`]),
        ],
        { concurrency: "unbounded" },
      );
      // Local creation evidence already overrides fetched history in the full scan.
      const unprovenCommits = new Set(recentCommits);
      if (recentCommits.length > 0 && recentCommits.length <= HEAD_MOVES_SCAN_LIMIT) {
        yield* listLines(
          [
            "log",
            "--walk-reflogs",
            `--max-count=${HEAD_MOVES_SCAN_LIMIT}`,
            "HEAD",
            `--since=@${capturedAt}`,
            "--format=%H %gD %gs",
          ],
          undefined,
          1_000,
        ).pipe(
          Effect.map((lines) => {
            for (const line of lines) {
              const entry = parseCheckpointReflogEntry(line);
              if (isLocalReflogCreation(entry)) unprovenCommits.delete(entry.commit);
            }
          }),
          Effect.catch((error) =>
            Effect.logDebug("local authorship probe failed; using full reflogs", {
              operation,
              errorTag: error._tag,
            }),
          ),
        );
      }
      // Without readable reflogs every recent commit stays attributed, as before.
      const importedCommits =
        unprovenCommits.size === 0
          ? new Set<string>()
          : yield* listImportedCommits(unprovenCommits).pipe(
              Effect.orElseSucceed(() => new Set<string>()),
            );
      const ownCommits = recentCommits.filter((commit) => !importedCommits.has(commit));
      const ownCommitPaths =
        ownCommits.length === 0
          ? []
          : yield* listCommitPaths(["--no-walk=unsorted", "--stdin"], `${ownCommits.join("\n")}\n`);
      return new Set([...pathLists.flat(), ...ownCommitPaths].filter((path) => path.length > 0));
    }),

    deleteCheckpointRefs: Effect.fn("GitVcsDriver.checkpoints.deleteCheckpointRefs")(
      function* (input) {
        if (input.checkpointRefs.length === 0) return;
        const uniqueRefs = [...new Set(input.checkpointRefs)];
        for (const checkpointRef of uniqueRefs) {
          forgetCapturedRefTree(input.cwd, checkpointRef);
        }
        const batchSize = 4_096;
        for (let start = 0; start < uniqueRefs.length; start += batchSize) {
          const chunk = uniqueRefs.slice(start, start + batchSize);
          const batchResult = yield* execute({
            operation: "GitVcsDriver.checkpoints.deleteCheckpointRefs",
            cwd: input.cwd,
            args: [...updateRef, "--stdin", "-z"],
            stdin: chunk.map((ref) => `delete ${ref}\0\0`).join(""),
            allowNonZeroExit: true,
          });
          // Fall back per ref if a locked or invalid ref aborted the batch transaction.
          if (batchResult.exitCode !== 0) {
            yield* Effect.forEach(
              chunk,
              (checkpointRef) =>
                execute({
                  operation: "GitVcsDriver.checkpoints.deleteCheckpointRefs",
                  cwd: input.cwd,
                  args: [...updateRef, "-d", checkpointRef],
                  allowNonZeroExit: true,
                }),
              { discard: true },
            );
          }
        }
        if (!(yield* hasGitlinks(input.cwd))) return;
        const submodules = yield* listSubmodules(input.cwd).pipe(Effect.orElseSucceed(() => []));
        for (const cwd of submodules) {
          yield* checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: uniqueRefs });
        }
      },
    ),
  };

  return {
    execute,
    checkpoints,
    detectRepository,
    isInsideWorkTree,
    listWorkspaceFiles,
    listRemotes,
    filterIgnoredPaths,
    initRepository,
  };
});

export const makeVcsDriver = Effect.gen(function* () {
  const driver = yield* makeVcsDriverShape();
  return VcsDriver.VcsDriver.of(driver);
});

export const make = Effect.gen(function* () {
  const git = yield* makeGitVcsDriverCore();
  return GitVcsDriver.of(git);
});

export const layerVcs = Layer.effect(VcsDriver.VcsDriver, makeVcsDriver);
export const layer = Layer.effect(GitVcsDriver, make).pipe(Layer.provide(CheckoutCloner.layer));
