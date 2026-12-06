import * as NodeBuffer from "node:buffer";

import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import {
  GitCommandError,
  VcsCheckpointStorageError,
  VcsProcessExitError,
  VcsRepositoryDetectionError,
  VcsUnsupportedOperationError,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsError,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type ReviewBranchCommitsInput,
  type ReviewBranchCommitsResult,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileContentsResult,
  type VcsInitInput,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsPullResult,
  type VcsRemoveWorktreeInput,
  type VcsStatusInput,
  type VcsStatusResult,
  type WorktreeSubmodules,
} from "@t3tools/contracts";
import { isMissingExecutable } from "@t3tools/source-control-core/server/discovery";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import {
  makeGitVcsDriverCore,
  PATCH_RENDER_PREFIX_ARGS,
  splitNullSeparatedGitStdoutPaths,
} from "./GitVcsDriverCore.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import * as CheckpointCaptureIndex from "./checkpointCaptureIndex.ts";
import {
  assertNoNestedRepoBoundaryOverlap,
  captureRepoFidelity,
  getRepoFidelitySnapshot,
  inspectPathNoFollow,
  readRegularFileBytesNoFollow,
  restoreRepoFidelityIndex,
  restoreRepoFidelityWorktree,
  verifyRepoFidelity,
  type RecordedSubmoduleEntry,
  type RepoFidelitySnapshot,
  type TrackedOrTargetPathInfo,
  type VcsCheckpointRecoveryFidelity,
} from "./checkpointRecoveryFidelity.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

export interface ExecuteGitInput {
  readonly operation: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number | null;
  readonly maxOutputBytes?: number;
  readonly appendTruncationMarker?: boolean;
  /** With appendTruncationMarker, line callbacks continue beyond the buffer cap for progress-only consumers. */
  readonly keepLineCallbacksAfterTruncation?: boolean;
  readonly progress?: ExecuteGitProgress;
  /** Writes .git/config, which every worktree shares and Git locks without waiting. */
  readonly writesSharedConfig?: boolean;
  /** A push: the one command `RepositoryHooks` "approved-push" lets run the repository's hooks. */
  readonly pushes?: boolean;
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
  }) => Effect.Effect<void, never>;
}

export interface CreateWorktreeProgress {
  /**
   * Runs uninterruptibly once the worktree exists; from then on the caller owns its cleanup.
   * For new-branch calls on Git supporting add --reason, cancellation before the claim removes what it made.
   */
  readonly onWorktreeClaimed?: (path: string) => Effect.Effect<void, never>;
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
  /**
   * The caller writes the index right away, so finish the index refresh before returning instead
   * of swapping it in later under index.lock.
   */
  readonly refreshIndexBeforeReturning?: boolean;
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
  /** False skips the base-branch lookup and reports `aheadOfDefaultCount` as 0. */
  readonly includeAheadOfDefault?: boolean;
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

/** Set by background discovery so its Git commands run in their own small lane, not the user's. */
export const BackgroundGitWork = Context.Reference<boolean>("t3/vcs/BackgroundGitWork", {
  defaultValue: () => false,
});

export class GitVcsDriver extends Context.Service<
  GitVcsDriver,
  {
    readonly execute: (input: ExecuteGitInput) => Effect.Effect<ExecuteGitResult, GitCommandError>;
    readonly status: (input: VcsStatusInput) => Effect.Effect<VcsStatusResult, GitCommandError>;
    readonly readCurrentBranch: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
    readonly statusDetails: (cwd: string) => Effect.Effect<GitStatusDetails, GitCommandError>;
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
      input: VcsRemoveWorktreeInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly pruneWorktrees: (input: {
      readonly cwd: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly listWorktreePaths: (cwd: string) => Effect.Effect<string[], GitCommandError>;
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
const CHECKPOINT_RECOVERY_MAX_CANDIDATES = 64;
const CHECKPOINT_RECOVERY_TIMEOUT = "5 seconds";
const GIT_CHECK_IGNORE_MAX_STDIN_BYTES = 256 * 1024;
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
      readonly env?: NodeJS.ProcessEnv;
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
      readonly outputMode?: VcsProcess.VcsProcessInput["outputMode"];
      readonly appendTruncationMarker?: boolean;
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
    }),
);

const HEAD_MOVES_SCAN_LIMIT = 512;
const HEAD_MARK_TRAILER = "T3-Head-Moved-At";
const HEAD_MARK_TRAILER_PATTERN = new RegExp(`^${HEAD_MARK_TRAILER}: (\\d+) (\\d+)$`, "m");

// Parses "git version 2.34.1" or "git version 2.45.1.windows.1".
const gitSupportsRemergeDiff = (versionOutput: string): boolean => {
  const match = /^git version (\d+)\.(\d+)/.exec(versionOutput);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2]) >= 36);
};

export const makeVcsDriverShape = Effect.fn("makeGitVcsDriverShape")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const random = yield* SecureRandom.SecureRandom;
  const hostPlatform = yield* HostProcess.Platform;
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
      timeoutMs: 5_000,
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

  const resolveCheckpointCommit = (cwd: string, checkpointRef: string) =>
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
  ) {
    const result = yield* execute({
      operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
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
      operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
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

  // Stream NUL-delimited Git stdout records without buffering large outputs in memory.
  const streamNullSeparatedGitRecords = Effect.fnUntraced(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
    readonly allowNonZeroExit?: boolean;
    readonly onRecord: (record: Buffer) => void;
  }) {
    let chunks: Array<Buffer> = [];
    const result = yield* vcsProcess.run({
      operation: input.operation,
      command: "git",
      cwd: input.cwd,
      args: input.args,
      ...(input.env === undefined ? {} : { env: input.env }),
      ...(input.allowNonZeroExit === undefined ? {} : { allowNonZeroExit: input.allowNonZeroExit }),
      maxOutputBytes: 4_096,
      outputMode: "truncate",
      onStdoutChunk: (chunk) => {
        let start = 0;
        while (start < chunk.length) {
          const end = chunk.indexOf(0, start);
          if (end === -1) {
            chunks.push(Buffer.from(chunk.subarray(start)));
            break;
          }
          chunks.push(Buffer.from(chunk.subarray(start, end)));
          const full = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
          chunks = [];
          if (full.length > 0) {
            input.onRecord(full);
          }
          start = end + 1;
        }
      },
    });
    if (chunks.length > 0) {
      const trailing = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
      if (trailing.length > 0) {
        input.onRecord(trailing);
      }
    }
    return result;
  });

  interface SubmoduleTraversalContext {
    readonly workspaceRoot: string;
    readonly workspaceRootRealPath: string;
    readonly visitedRealPaths: ReadonlySet<string>;
    readonly visitedGitDirs: ReadonlySet<string>;
  }

  interface PopulatedSubmodule {
    readonly cwd: string;
    readonly realPath: string;
    readonly gitDirRealPath: string;
  }

  const isStrictDescendantPath = (parent: string, child: string): boolean => {
    const resolvedParent = path.resolve(parent);
    const resolvedChild = path.resolve(child);
    const relative = path.relative(resolvedParent, resolvedChild);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  const submodulePathError = (operation: string, cwd: string, detail: string) =>
    new VcsProcessExitError({
      operation,
      command: "git submodule",
      cwd,
      exitCode: 1,
      detail,
      failureKind: "command-failed",
    });

  const validateRawSubmoduleRelPath = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    rawPath: string,
  ) {
    if (rawPath.length === 0 || rawPath.includes("\0")) {
      return yield* submodulePathError(
        operation,
        cwd,
        "Submodule path is empty or contains a NUL byte.",
      );
    }
    if (
      rawPath.startsWith("/") ||
      rawPath.startsWith("\\") ||
      /^[A-Za-z]:/.test(rawPath) ||
      path.isAbsolute(rawPath)
    ) {
      return yield* submodulePathError(
        operation,
        cwd,
        "Submodule path must be relative to the repository.",
      );
    }
    if (rawPath.includes("\\")) {
      return yield* submodulePathError(operation, cwd, "Submodule path must use '/' separators.");
    }
    const segments = rawPath.split("/");
    if (segments.some((segment) => segment === "..")) {
      return yield* submodulePathError(
        operation,
        cwd,
        "Submodule path must not traverse parent directories.",
      );
    }
    if (segments.some((segment) => segment === "" || segment === ".")) {
      return yield* submodulePathError(
        operation,
        cwd,
        "Submodule path must be canonical without '.', empty, or trailing slash segments.",
      );
    }
    if (segments.some((segment) => segment.toLowerCase() === ".git")) {
      return yield* submodulePathError(
        operation,
        cwd,
        "Submodule path must not reference a .git directory.",
      );
    }
    return rawPath;
  });

  const isNotDirError = (cause: unknown): boolean => {
    if (typeof cause !== "object" || cause === null || !("reason" in cause)) return false;
    const reason = cause.reason;
    if (typeof reason !== "object" || reason === null || !("cause" in reason)) return false;
    const inner = reason.cause;
    return (
      typeof inner === "object" && inner !== null && "code" in inner && inner.code === "ENOTDIR"
    );
  };

  const resolveCanonicalPathOrDeepestAncestor = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    candidatePath: string,
  ) {
    let current = path.resolve(candidatePath);
    const missingSegments: Array<string> = [];
    while (true) {
      const resolved = yield* fileSystem.realPath(current).pipe(
        Effect.map((real) => ({ ok: true as const, real })),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            // realPath reports ENOENT for dangling symlinks; readLink distinguishes them from absent paths.
            const danglingTarget = yield* fileSystem.readLink(current).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
            if (danglingTarget) {
              return yield* submodulePathError(
                operation,
                cwd,
                "Submodule path contains a dangling symlink.",
              );
            }
            if (cause.reason._tag === "NotFound" || isNotDirError(cause)) {
              return { ok: false as const };
            }
            return yield* submodulePathError(
              operation,
              cwd,
              "Could not resolve canonical path for submodule containment check.",
            );
          }),
        ),
      );
      if (resolved.ok) {
        return {
          exists: missingSegments.length === 0,
          realPath:
            missingSegments.length === 0
              ? resolved.real
              : path.resolve(resolved.real, ...missingSegments.toReversed()),
        };
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return yield* submodulePathError(
          operation,
          cwd,
          "Could not resolve canonical ancestor for submodule containment check.",
        );
      }
      missingSegments.push(path.basename(current));
      current = parent;
    }
  });

  const normalizeCollisionPath = (value: string, caseInsensitive: boolean): string =>
    caseInsensitive ? value.toLowerCase() : value;

  const resolveGitDirsRealPaths = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    physicalCwd?: string,
  ) {
    const result = yield* execute({
      operation,
      cwd,
      args: ["rev-parse", "--absolute-git-dir", "--git-common-dir"],
    });
    const lines = result.stdout.replace(/\n$/, "").split("\n");
    const rawGitDir = lines[0] ?? "";
    const rawGitCommonDir = lines[1] ?? "";
    if (rawGitDir.length === 0 || rawGitCommonDir.length === 0) {
      return yield* submodulePathError(operation, cwd, "Could not resolve repository git dir.");
    }
    const baseCwd =
      physicalCwd ??
      (yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd))));
    const resolvedGitCommonDir = path.isAbsolute(rawGitCommonDir)
      ? path.resolve(rawGitCommonDir)
      : path.resolve(baseCwd, rawGitCommonDir);
    const gitDirRealPath = yield* fileSystem
      .realPath(rawGitDir)
      .pipe(
        Effect.mapError(() =>
          submodulePathError(operation, cwd, "Could not resolve canonical repository git dir."),
        ),
      );
    const gitCommonDirRealPath = yield* fileSystem
      .realPath(resolvedGitCommonDir)
      .pipe(
        Effect.mapError(() =>
          submodulePathError(
            operation,
            cwd,
            "Could not resolve canonical repository common git dir.",
          ),
        ),
      );
    return { gitDirRealPath, gitCommonDirRealPath };
  });

  const parseDotGitFileTarget = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    bytes: Uint8Array,
  ) {
    if (bytes.includes(0)) {
      return yield* submodulePathError(
        operation,
        cwd,
        "Submodule .git file contains embedded NUL bytes.",
      );
    }
    const buffer = Buffer.from(bytes);
    if (!NodeBuffer.isUtf8(buffer)) {
      return yield* submodulePathError(operation, cwd, "Submodule .git file is not valid UTF-8.");
    }
    const trimmed = buffer.toString("utf8").replace(/\r?\n$/, "");
    if (trimmed.includes("\n") || trimmed.includes("\r")) {
      return yield* submodulePathError(
        operation,
        cwd,
        "Submodule .git file contains multiple lines.",
      );
    }
    const match = /^gitdir:[ \t]*(.+)$/.exec(trimmed);
    const target = match?.[1] ?? "";
    if (target.length === 0 || target.trim().length === 0) {
      return yield* submodulePathError(
        operation,
        cwd,
        "Submodule .git file does not contain a valid gitdir pointer.",
      );
    }
    return target;
  });

  const assertGitBlobHasNoNul = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    blobSpec: string,
  ) {
    let hasNul = false;
    yield* vcsProcess.run({
      operation,
      command: "git",
      cwd,
      args: ["cat-file", "blob", blobSpec],
      maxOutputBytes: 1,
      outputMode: "truncate",
      onStdoutChunk: (chunk) => {
        if (!hasNul && chunk.includes(0)) {
          hasNul = true;
        }
      },
    });
    if (hasNul) {
      return yield* submodulePathError(operation, cwd, ".gitmodules contains embedded NUL bytes.");
    }
  });

  const assertNoKnownSymlinkPrefix = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    repoRelPath: string,
    knownSymlinkRepoPaths: ReadonlySet<string>,
  ) {
    if (knownSymlinkRepoPaths.size === 0) return;
    const segments = repoRelPath.split("/");
    let current = "";
    for (const segment of segments) {
      current = current.length === 0 ? segment : `${current}/${segment}`;
      if (knownSymlinkRepoPaths.has(current)) {
        return yield* submodulePathError(
          operation,
          cwd,
          "Submodule path or an ancestor is a symlink in the repository index, HEAD, or checkpoint tree.",
        );
      }
    }
  });

  const assertNoFilesystemSymlinkSegments = Effect.fnUntraced(function* (
    operation: string,
    parentRoot: string,
    parentRealPath: string,
    relFromCwd: string,
  ) {
    const segments = relFromCwd.split("/");
    let current = parentRealPath;
    for (let i = 0; i < segments.length; i += 1) {
      current = path.join(current, segments[i]!);
      const inspected = yield* inspectPathNoFollow(current, {
        operation,
        cwd: parentRoot,
        detail: "Could not inspect submodule path segments on disk.",
      });
      if (inspected.kind === "symlink") {
        return yield* submodulePathError(
          operation,
          parentRoot,
          "Submodule path or an ancestor is a symlink.",
        );
      }
      if (inspected.kind === "absent") {
        return { exists: false as const };
      }
      if (i < segments.length - 1 && inspected.kind !== "directory") {
        return { exists: false as const };
      }
      if (i === segments.length - 1) {
        return { exists: true as const, leafKind: inspected.kind };
      }
    }
    return { exists: false as const };
  });

  const createSubmoduleTraversal = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    existing: SubmoduleTraversalContext | undefined,
  ): Effect.fn.Return<SubmoduleTraversalContext, VcsError> {
    if (existing !== undefined) return existing;
    const workspaceRoot = path.resolve(cwd);
    const workspaceRootRealPath = yield* fileSystem
      .realPath(workspaceRoot)
      .pipe(
        Effect.mapError(() =>
          submodulePathError(operation, cwd, "Could not resolve canonical workspace root."),
        ),
      );
    const { gitDirRealPath, gitCommonDirRealPath } = yield* resolveGitDirsRealPaths(
      operation,
      cwd,
      workspaceRootRealPath,
    );
    return {
      workspaceRoot,
      workspaceRootRealPath,
      visitedRealPaths: new Set([workspaceRootRealPath]),
      visitedGitDirs: new Set([gitDirRealPath, gitCommonDirRealPath]),
    };
  });

  const childSubmoduleTraversal = (
    traversal: SubmoduleTraversalContext,
    sub: PopulatedSubmodule,
    siblingSubmodules?: ReadonlyArray<PopulatedSubmodule>,
  ): SubmoduleTraversalContext => ({
    workspaceRoot: traversal.workspaceRoot,
    workspaceRootRealPath: traversal.workspaceRootRealPath,
    visitedRealPaths: new Set([...traversal.visitedRealPaths, sub.realPath]),
    visitedGitDirs: new Set([
      ...traversal.visitedGitDirs,
      ...(siblingSubmodules ?? []).map((sibling) => sibling.gitDirRealPath),
      sub.gitDirRealPath,
    ]),
  });

  const validateAndInspectSubmoduleCandidate = Effect.fnUntraced(function* (input: {
    readonly operation: string;
    readonly parentRoot: string;
    readonly parentRealPath: string;
    readonly parentGitDirRealPath: string;
    readonly parentGitCommonDirRealPath: string;
    readonly prefix: string;
    readonly knownSymlinkRepoPaths: ReadonlySet<string>;
    readonly traversal: SubmoduleTraversalContext;
    readonly relFromCwd: string;
    readonly seenCanonical: Map<string, string>;
    readonly seenGitDirs: Set<string>;
  }): Effect.fn.Return<PopulatedSubmodule | null, VcsError> {
    yield* validateRawSubmoduleRelPath(input.operation, input.parentRoot, input.relFromCwd);
    const repoRelPath =
      input.prefix === "" ? input.relFromCwd : `${input.prefix}${input.relFromCwd}`;
    yield* assertNoKnownSymlinkPrefix(
      input.operation,
      input.parentRoot,
      repoRelPath,
      input.knownSymlinkRepoPaths,
    );
    const candidatePath = path.resolve(input.parentRoot, input.relFromCwd);
    if (
      !isStrictDescendantPath(input.parentRoot, candidatePath) ||
      !isStrictDescendantPath(input.traversal.workspaceRoot, candidatePath)
    ) {
      return yield* submodulePathError(
        input.operation,
        input.parentRoot,
        "Submodule path escapes the workspace root.",
      );
    }
    const fsSegments = yield* assertNoFilesystemSymlinkSegments(
      input.operation,
      input.parentRoot,
      input.parentRealPath,
      input.relFromCwd,
    );
    const { exists, realPath: candidateRealPath } = yield* resolveCanonicalPathOrDeepestAncestor(
      input.operation,
      input.parentRoot,
      candidatePath,
    );
    if (
      !isStrictDescendantPath(input.parentRealPath, candidateRealPath) ||
      !isStrictDescendantPath(input.traversal.workspaceRootRealPath, candidateRealPath)
    ) {
      return yield* submodulePathError(
        input.operation,
        input.parentRoot,
        "Submodule path escapes the workspace via symlink.",
      );
    }
    if (input.traversal.visitedRealPaths.has(candidateRealPath)) {
      return yield* submodulePathError(
        input.operation,
        input.parentRoot,
        "Detected symlink or worktree cycle while traversing submodules.",
      );
    }
    const priorLexical = input.seenCanonical.get(candidateRealPath);
    if (priorLexical !== undefined && priorLexical !== candidatePath) {
      return yield* submodulePathError(
        input.operation,
        input.parentRoot,
        "Detected duplicate submodule alias resolving to the same directory.",
      );
    }
    input.seenCanonical.set(candidateRealPath, candidatePath);
    if (!exists || !fsSegments.exists || fsSegments.leafKind !== "directory") return null;

    const dotGitPath = path.join(candidateRealPath, ".git");
    const dotGitEntry = yield* inspectPathNoFollow(dotGitPath, {
      operation: input.operation,
      cwd: input.parentRoot,
      detail: "Could not inspect submodule .git entry.",
    });
    if (dotGitEntry.kind === "absent") {
      return null;
    }
    if (dotGitEntry.kind === "symlink") {
      return yield* submodulePathError(
        input.operation,
        input.parentRoot,
        "Submodule .git entry must not be a symlink.",
      );
    }
    if (dotGitEntry.kind === "other") {
      return yield* submodulePathError(
        input.operation,
        input.parentRoot,
        "Submodule .git entry has an unsupported file type.",
      );
    }

    const parentModulesDir = path.join(input.parentGitDirRealPath, "modules");
    const parentCommonModulesDir = path.join(input.parentGitCommonDirRealPath, "modules");
    let expectedGitDirReal: string;

    if (dotGitEntry.kind === "directory") {
      expectedGitDirReal = yield* fileSystem
        .realPath(dotGitPath)
        .pipe(
          Effect.mapError(() =>
            submodulePathError(
              input.operation,
              input.parentRoot,
              "Could not resolve canonical submodule .git directory.",
            ),
          ),
        );
      if (expectedGitDirReal !== path.join(candidateRealPath, ".git")) {
        return yield* submodulePathError(
          input.operation,
          input.parentRoot,
          "Submodule .git directory does not match its validated directory.",
        );
      }
    } else {
      // Regular `.git` file: strictly validate gitdir ownership before running any Git command on it.
      const dotGitBytes = yield* readRegularFileBytesNoFollow(
        dotGitPath,
        {
          operation: input.operation,
          cwd: input.parentRoot,
          detail: "Could not read submodule .git file.",
        },
        64 * 1024,
      );
      const rawGitDirTarget = yield* parseDotGitFileTarget(
        input.operation,
        input.parentRoot,
        dotGitBytes,
      );
      const resolvedGitDir = path.isAbsolute(rawGitDirTarget)
        ? path.resolve(rawGitDirTarget)
        : path.resolve(candidateRealPath, rawGitDirTarget);
      expectedGitDirReal = yield* fileSystem
        .realPath(resolvedGitDir)
        .pipe(
          Effect.mapError(() =>
            submodulePathError(
              input.operation,
              input.parentRoot,
              "Could not resolve submodule gitdir target.",
            ),
          ),
        );
      const targetEntry = yield* inspectPathNoFollow(expectedGitDirReal, {
        operation: input.operation,
        cwd: input.parentRoot,
        detail: "Could not inspect submodule gitdir directory.",
      });
      if (targetEntry.kind !== "directory") {
        return yield* submodulePathError(
          input.operation,
          input.parentRoot,
          "Submodule gitdir target must be a directory.",
        );
      }
      const ownedByParent =
        isStrictDescendantPath(parentModulesDir, expectedGitDirReal) ||
        isStrictDescendantPath(parentCommonModulesDir, expectedGitDirReal);
      if (!ownedByParent) {
        return yield* submodulePathError(
          input.operation,
          input.parentRoot,
          "Submodule .git file points outside the parent repository's owned modules directory.",
        );
      }
    }

    if (
      input.traversal.visitedGitDirs.has(expectedGitDirReal) ||
      input.seenGitDirs.has(expectedGitDirReal)
    ) {
      return yield* submodulePathError(
        input.operation,
        candidatePath,
        "Submodule gitdir is already claimed by another repository or submodule.",
      );
    }

    const configuredWorktree = yield* execute({
      operation: input.operation,
      cwd: input.parentRoot,
      args: ["--git-dir", expectedGitDirReal, "config", "--get", "core.worktree"],
      allowNonZeroExit: true,
    });
    if (configuredWorktree.exitCode === 0) {
      const rawWorktree = configuredWorktree.stdout.replace(/\n$/, "");
      if (rawWorktree.length === 0) {
        return yield* submodulePathError(
          input.operation,
          candidatePath,
          "Submodule core.worktree is empty.",
        );
      }
      const resolvedWorktree = path.isAbsolute(rawWorktree)
        ? path.resolve(rawWorktree)
        : path.resolve(expectedGitDirReal, rawWorktree);
      const worktreeReal = yield* fileSystem
        .realPath(resolvedWorktree)
        .pipe(
          Effect.mapError(() =>
            submodulePathError(
              input.operation,
              candidatePath,
              "Could not resolve canonical submodule core.worktree.",
            ),
          ),
        );
      if (worktreeReal !== candidateRealPath) {
        return yield* submodulePathError(
          input.operation,
          candidatePath,
          "Submodule core.worktree does not match its validated directory.",
        );
      }
    } else if (configuredWorktree.exitCode !== 1) {
      return yield* submodulePathError(
        input.operation,
        candidatePath,
        "Could not inspect submodule core.worktree configuration.",
      );
    } else if (
      dotGitEntry.kind === "file" &&
      input.parentGitDirRealPath !== input.parentGitCommonDirRealPath &&
      !isStrictDescendantPath(parentModulesDir, expectedGitDirReal)
    ) {
      return yield* submodulePathError(
        input.operation,
        candidatePath,
        "Shared common-dir submodule gitdir must declare core.worktree matching this worktree.",
      );
    }

    const subRevParse = yield* execute({
      operation: input.operation,
      cwd: candidateRealPath,
      args: ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
    });
    const revLines = subRevParse.stdout.replace(/\n$/, "").split("\n");
    const subTopLevel = revLines[0] ?? "";
    const subGitDir = revLines[1] ?? "";
    const subGitCommonDir = revLines[2] ?? "";
    if (subTopLevel.length === 0 || subGitDir.length === 0 || subGitCommonDir.length === 0) {
      return yield* submodulePathError(
        input.operation,
        candidatePath,
        "Could not resolve submodule repository roots.",
      );
    }
    const subTopLevelReal = yield* fileSystem
      .realPath(subTopLevel)
      .pipe(
        Effect.mapError(() =>
          submodulePathError(
            input.operation,
            candidatePath,
            "Could not resolve canonical submodule worktree root.",
          ),
        ),
      );
    if (subTopLevelReal !== candidateRealPath) {
      return yield* submodulePathError(
        input.operation,
        candidatePath,
        "Submodule worktree root does not match its validated directory.",
      );
    }
    const subGitDirReal = yield* fileSystem
      .realPath(subGitDir)
      .pipe(
        Effect.mapError(() =>
          submodulePathError(
            input.operation,
            candidatePath,
            "Could not resolve canonical submodule git dir.",
          ),
        ),
      );
    const resolvedSubGitCommonDir = path.isAbsolute(subGitCommonDir)
      ? path.resolve(subGitCommonDir)
      : path.resolve(candidateRealPath, subGitCommonDir);
    const subGitCommonDirReal = yield* fileSystem
      .realPath(resolvedSubGitCommonDir)
      .pipe(
        Effect.mapError(() =>
          submodulePathError(
            input.operation,
            candidatePath,
            "Could not resolve canonical submodule common git dir.",
          ),
        ),
      );
    if (subGitDirReal !== expectedGitDirReal || subGitCommonDirReal !== expectedGitDirReal) {
      return yield* submodulePathError(
        input.operation,
        candidatePath,
        "Submodule gitdir or commondir does not match its validated ownership.",
      );
    }
    input.seenGitDirs.add(expectedGitDirReal);
    return {
      cwd: candidatePath,
      realPath: candidateRealPath,
      gitDirRealPath: subGitDirReal,
    };
  });

  // Populated indexed submodules under `cwd`, validated for containment and cycle safety.
  const listSubmodules = Effect.fn("GitVcsDriver.listSubmodules")(function* (
    cwd: string,
    existingTraversal?: SubmoduleTraversalContext,
  ) {
    const operation = "GitVcsDriver.checkpoints.listSubmodules";
    const traversal = yield* createSubmoduleTraversal(operation, cwd, existingTraversal);
    const parentRoot = path.resolve(cwd);
    const parentRealPath = yield* fileSystem
      .realPath(parentRoot)
      .pipe(
        Effect.mapError(() =>
          submodulePathError(operation, cwd, "Could not resolve canonical parent directory."),
        ),
      );
    const {
      gitDirRealPath: parentGitDirRealPath,
      gitCommonDirRealPath: parentGitCommonDirRealPath,
    } = yield* resolveGitDirsRealPaths(operation, cwd, parentRealPath);
    const prefixResult = yield* execute({
      operation,
      cwd,
      args: ["rev-parse", "--show-prefix"],
    });
    const prefix = prefixResult.stdout.replace(/\n$/, "");

    const candidateRelPaths = new Set<string>();
    const knownSymlinkRepoPaths = new Set<string>();
    let invalidUtf8 = false;
    const indexGitlinkPrefix = Buffer.from("160000 ");
    const indexSymlinkPrefix = Buffer.from("120000 ");
    yield* streamNullSeparatedGitRecords({
      operation,
      cwd,
      args: [...longPaths, "ls-files", "--full-name", "--stage", "-z", "--", "."],
      onRecord: (record) => {
        if (record.length < 7) return;
        const modePrefix = record.subarray(0, 7);
        const isGitlink = modePrefix.equals(indexGitlinkPrefix);
        const isSymlink = !isGitlink && modePrefix.equals(indexSymlinkPrefix);
        if (!isGitlink && !isSymlink) return;
        const tab = record.indexOf(9);
        if (tab === -1) return;
        const pathBytes = record.subarray(tab + 1);
        if (isSymlink) {
          if (NodeBuffer.isUtf8(pathBytes)) {
            knownSymlinkRepoPaths.add(pathBytes.toString("utf8"));
          }
          return;
        }
        if (!NodeBuffer.isUtf8(pathBytes)) {
          invalidUtf8 = true;
          return;
        }
        const repoRelPath = pathBytes.toString("utf8");
        if (prefix !== "" && !repoRelPath.startsWith(prefix)) return;
        const relFromCwd = repoRelPath.slice(prefix.length);
        if (relFromCwd.length > 0) {
          candidateRelPaths.add(relFromCwd);
        }
      },
    });
    if (invalidUtf8) {
      return yield* submodulePathError(
        operation,
        cwd,
        "Cannot enumerate submodules with non-UTF-8 paths.",
      );
    }

    const seenCanonical = new Map<string, string>();
    const seenGitDirs = new Set<string>();
    const populated: Array<PopulatedSubmodule> = [];
    for (const relFromCwd of Array.from(candidateRelPaths).toSorted()) {
      const sub = yield* validateAndInspectSubmoduleCandidate({
        operation,
        parentRoot,
        parentRealPath,
        parentGitDirRealPath,
        parentGitCommonDirRealPath,
        prefix,
        knownSymlinkRepoPaths,
        traversal,
        relFromCwd,
        seenCanonical,
        seenGitDirs,
      });
      if (sub !== null) {
        populated.push(sub);
      }
    }
    return { traversal, submodules: populated };
  });

  // A populated submodule may still be indexed when .gitmodules is absent from the worktree.
  const hasGitlinks = (cwd: string) =>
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

  const hasPopulatedSubmodules = Effect.fn("GitVcsDriver.hasPopulatedSubmodules")(function* (
    cwd: string,
  ) {
    if (!(yield* hasGitlinks(cwd))) return false;
    return (yield* listSubmodules(cwd)).submodules.length > 0;
  });

  const isExcludedRelativePath = (
    relativePath: string,
    excludePaths: ReadonlyArray<string> | undefined,
  ): boolean => {
    if (excludePaths === undefined || excludePaths.length === 0) return false;
    return excludePaths.some(
      (excluded) => relativePath === excluded || relativePath.startsWith(`${excluded}/`),
    );
  };

  // Union of populated submodules across current index, HEAD, checkpoint trees, and all .gitmodules sources.
  const listStrictSubmodules = Effect.fn("GitVcsDriver.listStrictSubmodules")(function* (input: {
    readonly cwd: string;
    readonly excludePaths?: ReadonlyArray<string>;
    readonly checkpointRefs?: ReadonlyArray<string>;
    readonly commitOids?: ReadonlyArray<string>;
    readonly traversal?: SubmoduleTraversalContext;
  }) {
    const operation = "GitVcsDriver.checkpoints.listSubmodules";
    const traversal = yield* createSubmoduleTraversal(operation, input.cwd, input.traversal);
    const parentRoot = path.resolve(input.cwd);
    const parentRealPath = yield* fileSystem
      .realPath(parentRoot)
      .pipe(
        Effect.mapError(() =>
          submodulePathError(operation, input.cwd, "Could not resolve canonical parent directory."),
        ),
      );
    const {
      gitDirRealPath: parentGitDirRealPath,
      gitCommonDirRealPath: parentGitCommonDirRealPath,
    } = yield* resolveGitDirsRealPaths(operation, input.cwd, parentRealPath);
    const scope = [".", ...excludedPathspecs(input.excludePaths)];
    const topLevelResult = yield* execute({
      operation,
      cwd: input.cwd,
      args: ["rev-parse", "--show-toplevel"],
    });
    const prefixResult = yield* execute({
      operation,
      cwd: input.cwd,
      args: ["rev-parse", "--show-prefix"],
    });
    const ignoreCaseConfig = yield* execute({
      operation,
      cwd: input.cwd,
      args: ["config", "--bool", "core.ignorecase"],
      allowNonZeroExit: true,
    });
    const caseInsensitive = ignoreCaseConfig.stdout.trim() === "true";
    const topLevel = topLevelResult.stdout.replace(/\n$/, "");
    const prefix = prefixResult.stdout.replace(/\n$/, "");
    const topLevelRealPath =
      topLevel.length === 0
        ? parentRealPath
        : yield* fileSystem
            .realPath(topLevel)
            .pipe(
              Effect.mapError(() =>
                submodulePathError(
                  operation,
                  input.cwd,
                  "Could not resolve canonical repository root.",
                ),
              ),
            );

    const rawRepoRelPaths: Array<string> = [];
    const knownSymlinkRepoPaths = new Set<string>();
    const stagedGitmodulesOids = new Set<string>();
    let invalidSubmoduleUtf8 = false;
    let invalidGitmodulesEntry = false;
    let invalidStagedGitmodulesMode = false;
    const indexGitlinkPrefix = Buffer.from("160000 ");
    const indexSymlinkPrefix = Buffer.from("120000 ");
    yield* streamNullSeparatedGitRecords({
      operation,
      cwd: input.cwd,
      args: [...longPaths, "ls-files", "--full-name", "--stage", "-z", "--", ...scope],
      onRecord: (record) => {
        if (record.length < 7) return;
        const modePrefix = record.subarray(0, 7);
        const isGitlink = modePrefix.equals(indexGitlinkPrefix);
        const isSymlink = !isGitlink && modePrefix.equals(indexSymlinkPrefix);
        if (!isGitlink && !isSymlink) return;
        const tab = record.indexOf(9);
        if (tab === -1) return;
        const pathBytes = record.subarray(tab + 1);
        if (isSymlink) {
          if (NodeBuffer.isUtf8(pathBytes)) {
            knownSymlinkRepoPaths.add(pathBytes.toString("utf8"));
          }
          return;
        }
        if (!NodeBuffer.isUtf8(pathBytes)) {
          invalidSubmoduleUtf8 = true;
          return;
        }
        rawRepoRelPaths.push(pathBytes.toString("utf8"));
      },
    });

    // Always inspect staged index `.gitmodules` (even when absent from worktree/HEAD or under a prefix).
    yield* streamNullSeparatedGitRecords({
      operation,
      cwd: input.cwd,
      args: [
        ...longPaths,
        "ls-files",
        "--full-name",
        "--stage",
        "-z",
        "--",
        ":(top,literal).gitmodules",
      ],
      onRecord: (record) => {
        const tab = record.indexOf(9);
        if (tab === -1) return;
        const meta = record.subarray(0, tab).toString("utf8").split(" ");
        const mode = meta[0] ?? "";
        const oid = meta[1] ?? "";
        if (mode === "120000" || (mode !== "100644" && mode !== "100755")) {
          invalidStagedGitmodulesMode = true;
          return;
        }
        if (oid.length > 0) {
          stagedGitmodulesOids.add(oid);
        }
      },
    });
    if (invalidStagedGitmodulesMode) {
      return yield* submodulePathError(
        operation,
        input.cwd,
        "Refusing symlinked or non-regular .gitmodules entry in Git index.",
      );
    }

    // When cwd is a subdirectory, also check all index entries at or above prefix for symlinks.
    if (prefix !== "") {
      const prefixSegments = prefix.replace(/\/+$/, "").split("/");
      const ancestorSpecs: Array<string> = [];
      let acc = "";
      for (const seg of prefixSegments) {
        acc = acc.length === 0 ? seg : `${acc}/${seg}`;
        ancestorSpecs.push(`:(top,literal)${acc}`);
      }
      if (ancestorSpecs.length > 0) {
        yield* streamNullSeparatedGitRecords({
          operation,
          cwd: input.cwd,
          args: [...longPaths, "ls-files", "--full-name", "--stage", "-z", "--", ...ancestorSpecs],
          onRecord: (record) => {
            if (record.length < 7 || !record.subarray(0, 7).equals(indexSymlinkPrefix)) return;
            const tab = record.indexOf(9);
            if (tab === -1) return;
            const pathBytes = record.subarray(tab + 1);
            if (NodeBuffer.isUtf8(pathBytes)) {
              knownSymlinkRepoPaths.add(pathBytes.toString("utf8"));
            }
          },
        });
      }
    }

    const treeCommits = new Set<string>(input.commitOids ?? []);
    const headCommit = yield* resolveHeadCommit(input.cwd);
    if (headCommit !== null) {
      treeCommits.add(headCommit);
    }
    for (const ref of input.checkpointRefs ?? []) {
      const resolved = yield* resolveCheckpointCommit(input.cwd, ref);
      if (resolved !== null) {
        treeCommits.add(resolved);
      }
    }
    const treeGitlinkPrefix = Buffer.from("160000 commit ");
    const treeSymlinkPrefix = Buffer.from("120000 blob ");
    const commitsWithGitmodules: Array<string> = [];
    let symlinkGitmodulesInCommit = false;
    for (const commitOid of treeCommits) {
      let sawGitmodules = false;
      yield* streamNullSeparatedGitRecords({
        operation,
        cwd: input.cwd,
        // --full-tree scans the entire tree from repo root so root .gitmodules and all 120000 symlinks are captured.
        args: [...longPaths, "ls-tree", "-r", "--full-tree", "-z", commitOid],
        onRecord: (record) => {
          const tab = record.indexOf(9);
          if (tab === -1) return;
          const pathBytes = record.subarray(tab + 1);
          const isSymlink = record.length >= 12 && record.subarray(0, 12).equals(treeSymlinkPrefix);
          if (pathBytes.length === 11 && pathBytes.toString("utf8") === ".gitmodules") {
            if (isSymlink) {
              symlinkGitmodulesInCommit = true;
            } else {
              sawGitmodules = true;
            }
          }
          if (isSymlink) {
            if (NodeBuffer.isUtf8(pathBytes)) {
              knownSymlinkRepoPaths.add(pathBytes.toString("utf8"));
            }
            return;
          }
          if (record.length < 14 || !record.subarray(0, 14).equals(treeGitlinkPrefix)) return;
          if (!NodeBuffer.isUtf8(pathBytes)) {
            invalidSubmoduleUtf8 = true;
            return;
          }
          rawRepoRelPaths.push(pathBytes.toString("utf8"));
        },
      });
      if (sawGitmodules) {
        commitsWithGitmodules.push(commitOid);
      }
    }

    if (symlinkGitmodulesInCommit) {
      return yield* submodulePathError(
        operation,
        input.cwd,
        "Refusing symlinked .gitmodules entry in commit tree.",
      );
    }

    const readGitmodulesPaths = Effect.fnUntraced(function* (configArgs: ReadonlyArray<string>) {
      const sourceEntries: Array<string> = [];
      const result = yield* streamNullSeparatedGitRecords({
        operation,
        cwd: input.cwd,
        args: ["config", ...configArgs, "--null", "--get-regexp", "^submodule\\..*\\.path$"],
        allowNonZeroExit: true,
        onRecord: (record) => {
          if (!NodeBuffer.isUtf8(record)) {
            invalidSubmoduleUtf8 = true;
            return;
          }
          const newline = record.indexOf(10);
          if (newline === -1) {
            invalidGitmodulesEntry = true;
            return;
          }
          sourceEntries.push(record.subarray(newline + 1).toString("utf8"));
        },
      });
      if (result.exitCode !== 0 && result.exitCode !== 1) {
        return yield* new VcsProcessExitError({
          operation,
          command: "git config",
          cwd: input.cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "Could not read .gitmodules.",
          failureKind: "command-failed",
        });
      }
      const seenInSource = new Set<string>();
      for (const rawEntry of sourceEntries) {
        const validated = yield* validateRawSubmoduleRelPath(operation, input.cwd, rawEntry);
        const normalizedKey = normalizeCollisionPath(validated, caseInsensitive);
        if (seenInSource.has(normalizedKey)) {
          return yield* submodulePathError(
            operation,
            input.cwd,
            "Detected duplicate canonical submodule path in .gitmodules.",
          );
        }
        seenInSource.add(normalizedKey);
        rawRepoRelPaths.push(validated);
      }
    });

    // Source 1: Worktree `.gitmodules` (regular file only, no symlinks, no embedded NUL bytes).
    if (topLevel.length > 0) {
      const gitmodulesPath = path.join(topLevel, ".gitmodules");
      const gitmodulesEntry = yield* inspectPathNoFollow(gitmodulesPath, {
        operation,
        cwd: input.cwd,
        detail: "Could not inspect .gitmodules.",
      });
      if (gitmodulesEntry.kind === "symlink") {
        return yield* submodulePathError(
          operation,
          input.cwd,
          ".gitmodules must not be a symlink.",
        );
      }
      if (gitmodulesEntry.kind === "directory" || gitmodulesEntry.kind === "other") {
        return yield* submodulePathError(
          operation,
          input.cwd,
          ".gitmodules must be a regular file.",
        );
      }
      if (gitmodulesEntry.kind === "file") {
        const realGitmodules = yield* fileSystem
          .realPath(gitmodulesPath)
          .pipe(
            Effect.mapError(() =>
              submodulePathError(operation, input.cwd, "Could not resolve .gitmodules path."),
            ),
          );
        if (!isStrictDescendantPath(topLevelRealPath, realGitmodules)) {
          return yield* submodulePathError(
            operation,
            input.cwd,
            ".gitmodules escapes the repository root.",
          );
        }
        const gitmodulesBytes = yield* readRegularFileBytesNoFollow(gitmodulesPath, {
          operation,
          cwd: input.cwd,
          detail: "Could not read .gitmodules.",
        });
        if (gitmodulesBytes.includes(0)) {
          return yield* submodulePathError(
            operation,
            input.cwd,
            ".gitmodules contains embedded NUL bytes.",
          );
        }
        yield* readGitmodulesPaths(["--file", gitmodulesPath]);
      }
    }

    // Source 2: Staged index `.gitmodules` blobs.
    for (const stagedOid of stagedGitmodulesOids) {
      yield* assertGitBlobHasNoNul(operation, input.cwd, stagedOid);
      yield* readGitmodulesPaths(["--blob", stagedOid]);
    }

    // Sources 3 & 4: HEAD and target/context checkpoint `.gitmodules` blobs.
    for (const commitOid of commitsWithGitmodules) {
      yield* assertGitBlobHasNoNul(operation, input.cwd, `${commitOid}:.gitmodules`);
      yield* readGitmodulesPaths(["--blob", `${commitOid}:.gitmodules`]);
    }

    if (invalidSubmoduleUtf8) {
      return yield* new VcsProcessExitError({
        operation,
        command: "git ls-tree",
        cwd: input.cwd,
        exitCode: 1,
        detail: "Cannot enumerate submodules with non-UTF-8 paths.",
        failureKind: "command-failed",
      });
    }
    if (invalidGitmodulesEntry) {
      return yield* submodulePathError(
        operation,
        input.cwd,
        ".gitmodules contains a submodule path entry without a value.",
      );
    }

    const candidateRelPaths = new Set<string>();
    for (const rawRepoRelPath of rawRepoRelPaths) {
      // Validate every discovered path against traversal, non-canonical aliases, and symlink ancestors before prefix filtering.
      yield* validateRawSubmoduleRelPath(operation, input.cwd, rawRepoRelPath);
      yield* assertNoKnownSymlinkPrefix(
        operation,
        input.cwd,
        rawRepoRelPath,
        knownSymlinkRepoPaths,
      );
      if (prefix !== "" && !rawRepoRelPath.startsWith(prefix)) continue;
      const relFromCwd = rawRepoRelPath.slice(prefix.length);
      if (relFromCwd.length === 0) {
        if (prefix !== "") continue;
        return yield* submodulePathError(
          operation,
          input.cwd,
          "Submodule path must point inside the workspace.",
        );
      }
      if (isExcludedRelativePath(relFromCwd, input.excludePaths)) continue;
      candidateRelPaths.add(relFromCwd);
    }

    const seenCanonical = new Map<string, string>();
    const seenGitDirs = new Set<string>();
    const populated: Array<PopulatedSubmodule> = [];
    for (const relFromCwd of Array.from(candidateRelPaths).toSorted()) {
      const sub = yield* validateAndInspectSubmoduleCandidate({
        operation,
        parentRoot,
        parentRealPath,
        parentGitDirRealPath,
        parentGitCommonDirRealPath,
        prefix,
        knownSymlinkRepoPaths,
        traversal,
        relFromCwd,
        seenCanonical,
        seenGitDirs,
      });
      if (sub !== null) {
        populated.push(sub);
      }
    }
    return { traversal, submodules: populated };
  });

  const inspectIgnoredFilesForRestore = Effect.fn(
    "GitVcsDriver.checkpoints.inspectIgnoredFilesForRestore",
  )(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly commitOid: string;
    readonly excludePaths?: ReadonlyArray<string>;
    readonly compensationSnapshot?: RepoFidelitySnapshot;
  }) {
    const scope = [".", ...excludedPathspecs(input.excludePaths)];
    const ignoredPaths: Array<string> = [];
    if (input.compensationSnapshot !== undefined) {
      // During compensation, protect pre-restore ignored files instead of letting a newly
      // introduced `.gitignore` rule from the failed target collide with our own recovery snapshot.
      for (const ignoredPath of input.compensationSnapshot.preRestoreIgnoredRepoPaths) {
        ignoredPaths.push(ignoredPath);
      }
    } else {
      let invalidIgnoredUtf8 = false;
      // Stream NUL-delimited ignored file paths without `--directory` (avoiding collapsed parent
      // directories) and without a fixed stdout buffer cap.
      yield* streamNullSeparatedGitRecords({
        operation: input.operation,
        cwd: input.cwd,
        args: [
          ...longPaths,
          "ls-files",
          "--full-name",
          "--others",
          "--ignored",
          "--exclude-standard",
          "-z",
          "--",
          ...scope,
        ],
        onRecord: (record) => {
          if (invalidIgnoredUtf8) return;
          if (!NodeBuffer.isUtf8(record)) {
            invalidIgnoredUtf8 = true;
            return;
          }
          const entry = record.toString("utf8");
          if (entry.length > 0) {
            ignoredPaths.push(entry);
          }
        },
      });
      if (invalidIgnoredUtf8) {
        return yield* new VcsProcessExitError({
          operation: input.operation,
          command: "git ls-files",
          cwd: input.cwd,
          exitCode: 1,
          detail:
            "Cannot safely preserve pre-existing ignored files with non-UTF-8 paths during checkpoint restore.",
          failureKind: "command-failed",
        });
      }
    }
    if (ignoredPaths.length === 0) {
      return ignoredPaths;
    }

    const ignoreCaseConfig = yield* execute({
      operation: input.operation,
      cwd: input.cwd,
      args: ["config", "--bool", "core.ignorecase"],
      allowNonZeroExit: true,
    });
    const caseInsensitive = ignoreCaseConfig.stdout.trim() === "true";

    // Without `--directory`, entries are actual ignored files (or embedded git repos ending in `/`),
    // never collapsed parent directories containing sibling tracked files.
    const ignoredFilesOrEmbeddedRepos = new Set<string>();
    const ignoredAncestors = new Set<string>();
    for (const ignoredPath of ignoredPaths) {
      const stripped = ignoredPath.endsWith("/") ? ignoredPath.slice(0, -1) : ignoredPath;
      const normalized = normalizeCollisionPath(stripped, caseInsensitive);
      ignoredFilesOrEmbeddedRepos.add(normalized);
      let slash = normalized.indexOf("/");
      while (slash !== -1) {
        ignoredAncestors.add(normalized.slice(0, slash));
        slash = normalized.indexOf("/", slash + 1);
      }
    }

    const prefix =
      input.excludePaths === undefined || input.excludePaths.length === 0
        ? ""
        : (yield* execute({
            operation: input.operation,
            cwd: input.cwd,
            args: ["rev-parse", "--show-prefix"],
          })).stdout.replace(/\n$/, "");

    let invalidTrackedUtf8 = false;
    let collided = false;
    yield* streamNullSeparatedGitRecords({
      operation: input.operation,
      cwd: input.cwd,
      // git ls-tree rejects :(exclude) pathspecs; excludePaths are filtered below.
      args: [
        ...longPaths,
        "ls-tree",
        "-r",
        "--full-name",
        "--name-only",
        "-z",
        input.commitOid,
        "--",
        ".",
      ],
      onRecord: (record) => {
        if (collided || invalidTrackedUtf8) return;
        if (!NodeBuffer.isUtf8(record)) {
          invalidTrackedUtf8 = true;
          return;
        }
        const rawTracked = record.toString("utf8");
        if (input.excludePaths !== undefined && input.excludePaths.length > 0) {
          const relFromCwd =
            prefix !== "" && rawTracked.startsWith(prefix)
              ? rawTracked.slice(prefix.length)
              : rawTracked;
          if (isExcludedRelativePath(relFromCwd, input.excludePaths)) return;
        }
        const tracked = normalizeCollisionPath(rawTracked, caseInsensitive);
        if (ignoredFilesOrEmbeddedRepos.has(tracked) || ignoredAncestors.has(tracked)) {
          collided = true;
          return;
        }
        let slash = tracked.indexOf("/");
        while (slash !== -1) {
          if (ignoredFilesOrEmbeddedRepos.has(tracked.slice(0, slash))) {
            collided = true;
            return;
          }
          slash = tracked.indexOf("/", slash + 1);
        }
      },
    });

    if (invalidTrackedUtf8) {
      return yield* new VcsProcessExitError({
        operation: input.operation,
        command: "git ls-tree",
        cwd: input.cwd,
        exitCode: 1,
        detail:
          "Cannot verify ignored-file safety against non-UTF-8 paths in the target checkpoint.",
        failureKind: "command-failed",
      });
    }
    if (collided) {
      return yield* new VcsProcessExitError({
        operation: input.operation,
        command: "git restore",
        cwd: input.cwd,
        exitCode: 1,
        detail:
          "Cannot restore checkpoint because pre-existing ignored files collide with tracked files in the target checkpoint.",
        failureKind: "command-failed",
      });
    }
    return ignoredPaths;
  });

  const checkNestedRepoBoundaryOverlap = Effect.fn(
    "GitVcsDriver.checkpoints.checkNestedRepoBoundaryOverlap",
  )(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly excludePaths?: ReadonlyArray<string>;
    readonly commitOids: ReadonlyArray<string>;
    readonly checkpointRefs?: ReadonlyArray<string>;
    readonly populatedSubmodules: ReadonlyArray<PopulatedSubmodule>;
  }) {
    const realCwd = yield* fileSystem.realPath(input.cwd).pipe(
      Effect.mapError(
        () =>
          new VcsProcessExitError({
            operation: input.operation,
            command: "git restore",
            cwd: input.cwd,
            exitCode: 1,
            detail: "Could not resolve canonical workspace path for nested repository check.",
            failureKind: "command-failed",
          }),
      ),
    );
    const prefixResult = yield* execute({
      operation: input.operation,
      cwd: input.cwd,
      args: ["rev-parse", "--show-prefix"],
    });
    const prefix = prefixResult.stdout.replace(/\n$/, "");
    const scope = [".", ...excludedPathspecs(input.excludePaths)];
    const populatedSubmoduleRelPaths = new Set<string>();
    for (const sub of input.populatedSubmodules) {
      const rel = path.relative(realCwd, sub.realPath).split(path.sep).join("/");
      if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        populatedSubmoduleRelPaths.add(rel);
      }
    }

    const commitsToScan = new Set<string>(input.commitOids);
    const headCommit = yield* resolveHeadCommit(input.cwd);
    if (headCommit !== null) {
      commitsToScan.add(headCommit);
    }
    for (const ref of input.checkpointRefs ?? []) {
      const resolved = yield* resolveCheckpointCommit(input.cwd, ref);
      if (resolved !== null) {
        commitsToScan.add(resolved);
      }
    }

    const paths = new Map<string, { hasNonGitlink: boolean; hasGitlink: boolean }>();
    let invalidUtf8 = false;
    const recordRepoPath = (rawRepoPath: string, isGitlink: boolean) => {
      if (rawRepoPath.length === 0) return;
      if (prefix !== "" && !rawRepoPath.startsWith(prefix)) return;
      const relFromCwd = rawRepoPath.slice(prefix.length);
      if (relFromCwd.length === 0 || isExcludedRelativePath(relFromCwd, input.excludePaths)) {
        return;
      }
      const existing = paths.get(relFromCwd);
      if (existing === undefined) {
        paths.set(relFromCwd, { hasNonGitlink: !isGitlink, hasGitlink: isGitlink });
      } else {
        if (isGitlink) existing.hasGitlink = true;
        else existing.hasNonGitlink = true;
      }
    };

    const indexGitlinkPrefix = Buffer.from("160000 ");
    yield* streamNullSeparatedGitRecords({
      operation: input.operation,
      cwd: input.cwd,
      args: [
        ...longPaths,
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--full-name",
        "--stage",
        "-z",
        "--",
        ...scope,
      ],
      env: { GIT_OPTIONAL_LOCKS: "0" },
      onRecord: (record) => {
        if (invalidUtf8) return;
        const tab = record.indexOf(9);
        if (tab === -1) return;
        const pathBytes = record.subarray(tab + 1);
        if (!NodeBuffer.isUtf8(pathBytes)) {
          invalidUtf8 = true;
          return;
        }
        const isGitlink = record.length >= 7 && record.subarray(0, 7).equals(indexGitlinkPrefix);
        recordRepoPath(pathBytes.toString("utf8"), isGitlink);
      },
    });

    const treeGitlinkPrefix = Buffer.from("160000 commit ");
    for (const commitOid of commitsToScan) {
      yield* streamNullSeparatedGitRecords({
        operation: input.operation,
        cwd: input.cwd,
        args: [...longPaths, "ls-tree", "-r", "--full-tree", "-z", commitOid],
        env: { GIT_OPTIONAL_LOCKS: "0" },
        onRecord: (record) => {
          if (invalidUtf8) return;
          const tab = record.indexOf(9);
          if (tab === -1) return;
          const pathBytes = record.subarray(tab + 1);
          if (!NodeBuffer.isUtf8(pathBytes)) {
            invalidUtf8 = true;
            return;
          }
          const isGitlink = record.length >= 14 && record.subarray(0, 14).equals(treeGitlinkPrefix);
          recordRepoPath(pathBytes.toString("utf8"), isGitlink);
        },
      });
    }

    if (invalidUtf8) {
      return yield* new VcsProcessExitError({
        operation: input.operation,
        command: "git ls-tree",
        cwd: input.cwd,
        exitCode: 1,
        detail: "Cannot verify nested repository boundaries for non-UTF-8 paths.",
        failureKind: "command-failed",
      });
    }

    yield* assertNoNestedRepoBoundaryOverlap({
      operation: input.operation,
      cwd: realCwd,
      paths,
      populatedSubmoduleRelPaths,
      excludePaths: input.excludePaths ?? [],
    });
    return paths as ReadonlyMap<string, TrackedOrTargetPathInfo>;
  });

  const collectUntrackedPathsForFidelity = Effect.fnUntraced(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly scope: ReadonlyArray<string>;
  }) {
    const paths: Array<string> = [];
    let invalidUtf8 = false;
    yield* streamNullSeparatedGitRecords({
      operation: input.operation,
      cwd: input.cwd,
      args: [
        ...longPaths,
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--full-name",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ...input.scope,
      ],
      env: { GIT_OPTIONAL_LOCKS: "0" },
      onRecord: (record) => {
        if (invalidUtf8) return;
        if (!NodeBuffer.isUtf8(record)) {
          invalidUtf8 = true;
          return;
        }
        const entry = record.toString("utf8");
        if (entry.length > 0) {
          paths.push(entry);
        }
      },
    });
    if (invalidUtf8) {
      return yield* new VcsProcessExitError({
        operation: input.operation,
        command: "git ls-files",
        cwd: input.cwd,
        exitCode: 1,
        detail: "Cannot capture recovery fidelity for non-UTF-8 untracked paths.",
        failureKind: "command-failed",
      });
    }
    return paths.toSorted();
  });

  const collectRepoFidelityStatus = Effect.fnUntraced(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly prefix: string;
    readonly scope: ReadonlyArray<string>;
    readonly excludePaths?: ReadonlyArray<string>;
  }) {
    const ignoredDirs = new Set<string>();
    const ignoredFiles = new Set<string>();
    const dirtyCwdPaths = new Set<string>();
    let invalidUtf8 = false;
    let expectRenameOrigin = false;
    const toCwdRel = (rawPath: string): string | null => {
      const cleaned = rawPath.replace(/\/+$/, "");
      if (cleaned.length === 0) return null;
      if (input.prefix !== "" && !cleaned.startsWith(input.prefix)) return null;
      const relFromCwd = cleaned.slice(input.prefix.length);
      if (relFromCwd.length === 0 || isExcludedRelativePath(relFromCwd, input.excludePaths)) {
        return null;
      }
      return relFromCwd;
    };
    yield* streamNullSeparatedGitRecords({
      operation: input.operation,
      cwd: input.cwd,
      args: [
        ...longPaths,
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignored=traditional",
        "--",
        ...input.scope,
      ],
      env: { GIT_OPTIONAL_LOCKS: "0" },
      onRecord: (record) => {
        if (invalidUtf8) return;
        if (!NodeBuffer.isUtf8(record)) {
          invalidUtf8 = true;
          return;
        }
        if (expectRenameOrigin) {
          expectRenameOrigin = false;
          const rel = toCwdRel(record.toString("utf8"));
          if (rel !== null) dirtyCwdPaths.add(rel);
          return;
        }
        if (record.length <= 3) return;
        const x = record[0]!;
        const y = record[1]!;
        // 'R' = 82, 'C' = 67: porcelain -z emits an extra NUL-terminated origin path next.
        expectRenameOrigin = x === 82 || x === 67 || y === 82 || y === 67;
        const rawPath = record.subarray(3).toString("utf8");
        // '!' = 33: with `--ignored=traditional`, files/symlinks emit `!! path` individually
        // while only embedded Git repos emit `!! path/` (plain ignored dirs are never collapsed).
        if (x === 33 && y === 33) {
          const rel = toCwdRel(rawPath);
          if (rel === null) return;
          if (rawPath.endsWith("/")) {
            ignoredDirs.add(rel);
          } else {
            ignoredFiles.add(rel);
          }
          return;
        }
        const rel = toCwdRel(rawPath);
        if (rel !== null) {
          dirtyCwdPaths.add(rel);
        }
      },
    });
    if (invalidUtf8) {
      return yield* new VcsProcessExitError({
        operation: input.operation,
        command: "git status",
        cwd: input.cwd,
        exitCode: 1,
        detail: "Cannot capture recovery fidelity for non-UTF-8 paths.",
        failureKind: "command-failed",
      });
    }
    const untrackedPaths = yield* collectUntrackedPathsForFidelity({
      operation: input.operation,
      cwd: input.cwd,
      scope: input.scope,
    });
    return { untrackedPaths, ignoredDirs, ignoredFiles, dirtyCwdPaths };
  });

  const collectPreRestoreIgnoredPaths = Effect.fnUntraced(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly prefix: string;
    readonly scope: ReadonlyArray<string>;
    readonly excludePaths?: ReadonlyArray<string>;
  }) {
    const repoPaths: Array<string> = [];
    const cwdPaths: Array<string> = [];
    let invalidUtf8 = false;
    yield* streamNullSeparatedGitRecords({
      operation: input.operation,
      cwd: input.cwd,
      args: [
        ...longPaths,
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--full-name",
        "--others",
        "--ignored",
        "--exclude-standard",
        "-z",
        "--",
        ...input.scope,
      ],
      env: { GIT_OPTIONAL_LOCKS: "0" },
      onRecord: (record) => {
        if (invalidUtf8) return;
        if (!NodeBuffer.isUtf8(record)) {
          invalidUtf8 = true;
          return;
        }
        const entry = record.toString("utf8");
        if (entry.length === 0) return;
        repoPaths.push(entry);
        if (input.prefix !== "" && !entry.startsWith(input.prefix)) return;
        const relFromCwd = entry.slice(input.prefix.length);
        const stripped = relFromCwd.endsWith("/") ? relFromCwd.slice(0, -1) : relFromCwd;
        if (stripped.length === 0 || isExcludedRelativePath(stripped, input.excludePaths)) {
          return;
        }
        cwdPaths.push(relFromCwd);
      },
    });
    if (invalidUtf8) {
      return yield* new VcsProcessExitError({
        operation: input.operation,
        command: "git ls-files",
        cwd: input.cwd,
        exitCode: 1,
        detail: "Cannot capture recovery fidelity for non-UTF-8 ignored paths.",
        failureKind: "command-failed",
      });
    }
    return { repoPaths, cwdPaths };
  });

  const collectRepoFidelityInputs = Effect.fn("GitVcsDriver.collectRepoFidelityInputs")(
    function* (input: {
      readonly operation: string;
      readonly cwd: string;
      readonly prefix: string;
      readonly commitOid: string;
      readonly headCommit: string | null;
      readonly indexExists: boolean;
      readonly excludePaths?: ReadonlyArray<string>;
      readonly submoduleContextRefs?: ReadonlyArray<string>;
    }) {
      const scope = [".", ...excludedPathspecs(input.excludePaths)];
      const preserveContentPaths = new Set<string>();
      let invalidUtf8 = false;
      const addRepoPath = (rawPath: string) => {
        const cleaned = rawPath.replace(/\/+$/, "");
        if (cleaned.length === 0) return;
        if (input.prefix !== "" && !cleaned.startsWith(input.prefix)) return;
        const relFromCwd = cleaned.slice(input.prefix.length);
        if (relFromCwd.length === 0 || isExcludedRelativePath(relFromCwd, input.excludePaths)) {
          return;
        }
        preserveContentPaths.add(relFromCwd);
      };
      const streamPaths = (args: ReadonlyArray<string>) =>
        streamNullSeparatedGitRecords({
          operation: input.operation,
          cwd: input.cwd,
          args: [...longPaths, "-c", "core.fsmonitor=false", "-c", "diff.relative=false", ...args],
          env: { GIT_OPTIONAL_LOCKS: "0" },
          onRecord: (record) => {
            if (invalidUtf8) return;
            if (!NodeBuffer.isUtf8(record)) {
              invalidUtf8 = true;
              return;
            }
            addRepoPath(record.toString("utf8"));
          },
        });

      const compareCommits = new Set<string>();
      if (input.headCommit !== null) {
        compareCommits.add(input.headCommit);
      }
      for (const ref of input.submoduleContextRefs ?? []) {
        const resolved = yield* resolveCheckpointCommit(input.cwd, ref);
        if (resolved !== null) {
          compareCommits.add(resolved);
        }
      }
      for (const compareOid of compareCommits) {
        yield* streamPaths([
          "diff-tree",
          "-r",
          "--no-renames",
          "--name-only",
          "-z",
          compareOid,
          input.commitOid,
        ]);
      }
      if (input.headCommit === null) {
        yield* streamPaths([
          "ls-tree",
          "-r",
          "--full-name",
          "--name-only",
          "-z",
          input.commitOid,
          "--",
          ".",
        ]);
      }

      const { untrackedPaths, ignoredDirs, ignoredFiles, dirtyCwdPaths } =
        yield* collectRepoFidelityStatus({
          operation: input.operation,
          cwd: input.cwd,
          prefix: input.prefix,
          scope,
          ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
        });
      for (const dirtyPath of dirtyCwdPaths) {
        preserveContentPaths.add(dirtyPath);
      }

      if (input.headCommit !== null) {
        yield* streamPaths([
          "diff",
          "--cached",
          "--name-only",
          "--no-renames",
          "--ita-visible-in-index",
          "-z",
          "--",
          ...scope,
        ]);
      } else if (input.indexExists) {
        yield* streamPaths(["ls-files", "--full-name", "--cached", "-z", "--", ...scope]);
      }

      if (input.indexExists) {
        yield* streamPaths(["diff-files", "--name-only", "-z", "--", ...scope]);
        yield* streamNullSeparatedGitRecords({
          operation: input.operation,
          cwd: input.cwd,
          args: [
            ...longPaths,
            "-c",
            "core.fsmonitor=false",
            "ls-files",
            "--full-name",
            "-v",
            "-z",
            "--",
            ...scope,
          ],
          env: { GIT_OPTIONAL_LOCKS: "0" },
          onRecord: (record) => {
            if (invalidUtf8 || record.length < 3) return;
            const tag = record[0]!;
            if (!((tag >= 97 && tag <= 122) || tag === 83)) return;
            const pathBytes = record.subarray(2);
            if (pathBytes.at(-1) === 47) return;
            if (!NodeBuffer.isUtf8(pathBytes)) {
              invalidUtf8 = true;
              return;
            }
            addRepoPath(pathBytes.toString("utf8"));
          },
        });
      }

      for (const untrackedPath of untrackedPaths) {
        addRepoPath(untrackedPath);
      }

      const { repoPaths: preRestoreIgnoredRepoPaths, cwdPaths: preRestoreIgnoredCwdPaths } =
        yield* collectPreRestoreIgnoredPaths({
          operation: input.operation,
          cwd: input.cwd,
          prefix: input.prefix,
          scope,
          ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
        });

      if (invalidUtf8) {
        return yield* new VcsProcessExitError({
          operation: input.operation,
          command: "git status",
          cwd: input.cwd,
          exitCode: 1,
          detail: "Cannot capture recovery fidelity for non-UTF-8 paths.",
          failureKind: "command-failed",
        });
      }
      return {
        preserveContentPaths,
        untrackedPaths,
        ignoredDirs,
        ignoredFiles,
        preRestoreIgnoredRepoPaths,
        preRestoreIgnoredCwdPaths,
      };
    },
  );

  const resolveIndexPath = Effect.fnUntraced(function* (operation: string, cwd: string) {
    const resolved = yield* execute({
      operation,
      cwd,
      args: ["rev-parse", "--path-format=absolute", "--git-path", "index"],
      allowNonZeroExit: true,
    });
    const indexPath = resolved.stdout.replace(/\n$/, "");
    if (resolved.exitCode === 0 && indexPath.length > 0 && path.isAbsolute(indexPath)) {
      return indexPath;
    }
    const fallback = yield* execute({
      operation,
      cwd,
      args: ["rev-parse", "--git-path", "index"],
    });
    const rel = fallback.stdout.replace(/\n$/, "");
    if (path.isAbsolute(rel)) return rel;
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    return path.resolve(physicalCwd, rel);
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

  // Checkpoints must handle existing paths beyond Windows MAX_PATH, even when
  // core.longpaths is disabled in the user's Git configuration.
  const longPaths = hostPlatform === "win32" ? ["-c", "core.longpaths=true"] : [];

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

  // Index files known to hold no assume-unchanged or skip-worktree entry, by their stat. Setting
  // either flag rewrites the index, so a matching stat spares the scan that looks for them.
  const unflaggedIndexes = new Map<string, string>();

  // Status hides edits to assume-unchanged and skip-worktree entries; a capture reads them.
  const hasFlaggedIndexEntries = Effect.fn("GitVcsDriver.hasFlaggedIndexEntries")(function* (
    cwd: string,
  ) {
    // A linked worktree keeps its index elsewhere; it is scanned every time.
    const indexStat = yield* fileSystem.stat(path.join(cwd, ".git", "index")).pipe(
      Effect.map((info) =>
        Option.isSome(info.mtime) ? `${info.mtime.value.getTime()}:${info.size}` : null,
      ),
      Effect.orElseSucceed(() => null),
    );
    if (indexStat !== null && unflaggedIndexes.get(cwd) === indexStat) return false;
    let flagged = false;
    let recordStart = true;
    yield* vcsProcess.run({
      operation: "GitVcsDriver.checkpoints.resolveCleanHead",
      command: "git",
      cwd,
      args: ["ls-files", "-v", "-z"],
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
    if (flagged) unflaggedIndexes.delete(cwd);
    else if (indexStat !== null) unflaggedIndexes.set(cwd, indexStat);
    return flagged;
  });
  const captureIndexes = CheckpointCaptureIndex.make(execute, fileSystem, path);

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
  const readCaptureConfig = (cwd: string) =>
    execute({
      operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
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

  type CaptureInput = VcsDriver.VcsCaptureCheckpointInput & {
    readonly rebuildIndex?: true;
    readonly traversal?: SubmoduleTraversalContext;
  };
  type HasCheckpointRefInput = Parameters<VcsDriver.VcsCheckpointOps["hasCheckpointRef"]>[0] & {
    readonly traversal?: SubmoduleTraversalContext;
    readonly recoveryFidelity?: VcsCheckpointRecoveryFidelity;
  };
  type RestoreCheckpointInternalInput = VcsDriver.VcsRestoreCheckpointInput & {
    readonly traversal?: SubmoduleTraversalContext;
  };
  type DeleteCheckpointRefsInternalInput = VcsDriver.VcsDeleteCheckpointRefsInput & {
    readonly traversal?: SubmoduleTraversalContext;
    readonly visitedGitDirs?: Set<string>;
  };
  type VerifyRecoveryFidelityInternalInput = VcsDriver.VcsVerifyRecoveryFidelityInput & {
    readonly traversal?: SubmoduleTraversalContext;
  };
  type CaptureHeadCheckpointInternalInput = VcsDriver.VcsCaptureHeadCheckpointInput & {
    readonly traversal?: SubmoduleTraversalContext;
  };
  type CopyIfUnchangedInternalInput = Parameters<
    VcsDriver.VcsCheckpointOps["copyCheckpointRefIfUnchanged"]
  >[0] & {
    readonly traversal?: SubmoduleTraversalContext;
  };

  // Annotated: recursive submodule helpers reference each other and close the inference loop.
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
      // git add rejects a pathspec naming an ignored folder, and skips that folder anyway.
      const exclusionPathspecs = excludedPathspecs(
        input.excludePaths === undefined || input.excludePaths.length === 0
          ? undefined
          : yield* filterIgnoredPaths(input.cwd, input.excludePaths),
      );
      const { gitCommonDir, indexPath, topLevel, prefix, headExists, head } =
        yield* resolveCaptureRepository(input.cwd);
      // Read before the snapshot and pinned to the same HEAD: a switch that lands while files are
      // being staged then belongs to the next checkpoint instead of being applied to this one.
      const headMoves = head === undefined ? [] : yield* readHeadMoves(input.cwd);
      const lastMove = headMoves.at(0);
      // Moves share a second, so the mark also counts how many of that second it has seen.
      const headMark =
        lastMove !== undefined && lastMove.to === head
          ? `${lastMove.at} ${headMoves.filter((move) => move.at === lastMove.at).length}`
          : undefined;
      const indexId = yield* random.uuidV4();
      const tempIndexPath = path.join(gitCommonDir, `t3-checkpoint-index-${indexId}`);
      const hostEnv = yield* HostProcess.Environment;
      // VcsProcess clears inherited object selectors, so every other command uses this store.
      const sharedObjects = path.join(gitCommonDir, "objects");
      const quotedObjects = quoteGitPatchPath(sharedObjects);
      // Isolate bulk-checkin packs so cleanup cannot remove another Git writer's objects.
      const privateObjects = yield* Effect.acquireRelease(
        fileSystem
          .makeTempDirectory({ directory: sharedObjects, prefix: "tmp_objdir-t3-checkpoint-" })
          .pipe(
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
          fileSystem.remove(directory, { recursive: true, force: true }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not remove private checkpoint objects", {
                reason: cause.reason._tag,
              }),
            ),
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
      const tempRealIndexPath = `${tempIndexPath}.real`;
      const cleanupTempIndex = Effect.forEach(
        [
          tempIndexPath,
          `${tempIndexPath}.lock`,
          keptIndexPath,
          tempRealIndexPath,
          `${tempRealIndexPath}.lock`,
        ],
        (indexFile) => fileSystem.remove(indexFile, { force: true }).pipe(Effect.ignore),
        { discard: true },
      );

      const captureResult = yield* Effect.gen(function* () {
        const config = yield* readCaptureConfig(input.cwd);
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
        const requireCompleteSnapshot = input.requireCompleteSnapshot === true;
        const workspaceIgnored = yield* isWorkspaceIgnored(input.cwd, prefix);
        const captureIndex =
          head === undefined ||
          topLevel === undefined ||
          sparseCheckout ||
          workspaceIgnored ||
          requireCompleteSnapshot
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
        const previousTree =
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
            yield* fileSystem.copyFile(userIndexPath, tempIndexPath);
            yield* execute({
              operation,
              cwd: input.cwd,
              args: [...indexConfig, "read-tree", "--reset", "HEAD"],
              env: commitEnv,
            });
            // read-tree can rewrite the index, so restore its racy timestamp afterward.
            yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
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
            yield* cleanupTempIndex;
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

        if (workspaceIgnored || requireCompleteSnapshot || input.indexCheckpointRef !== undefined) {
          // HEAD omits staged-only paths (including force-added ignored files). Seed this
          // workspace's staged additions so `git add` hashes their current working-tree blobs.
          const additions = yield* execute({
            operation,
            cwd: input.cwd,
            args: [
              "-c",
              "core.quotePath=true",
              "diff",
              "--cached",
              "--raw",
              "--no-abbrev",
              "--no-renames",
              "--no-relative",
              "--ignore-submodules=none",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--ita-visible-in-index",
              "--diff-filter=A",
              "--",
              ".",
              ...exclusionPathspecs,
            ],
            maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
            outputMode: "error",
          });
          if (additions.stdout.length > 0) {
            // Git's quoted paths round-trip through index-info, including non-UTF-8 names.
            yield* execute({
              operation,
              cwd: input.cwd,
              args: [...indexConfig, "-c", "index.sparse=false", "update-index", "--index-info"],
              stdin: additions.stdout.replace(
                /^:000000 ([0-7]{6}) 0+ ([0-9a-f]+) A\t/gm,
                "$1 $2\t",
              ),
              env: commitEnv,
            });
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
            if (tracked.stdout.length === 0) {
              return yield* new VcsUnsupportedOperationError({
                operation,
                kind: "git",
                detail: "The workspace directory is ignored by its Git repository.",
              });
            }
          }
        }

        const stageFiles = (exclusions: ReadonlyArray<string>, ignoreErrors = false) =>
          execute({
            operation,
            cwd: input.cwd,
            args: [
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
              ...exclusions,
            ],
            env: requireCompleteSnapshot ? { ...commitEnv, LC_ALL: "C" } : commitEnv,
          }).pipe(
            Effect.flatMap((result) =>
              requireCompleteSnapshot &&
              /^(?:warning: could not open |error:|fatal:)/m.test(result.stderr)
                ? Effect.fail(
                    new VcsProcessExitError({
                      operation,
                      command: "git add",
                      cwd: input.cwd,
                      exitCode: 1,
                      detail:
                        result.stderr.trim() || "Could not capture a complete workspace snapshot.",
                      failureKind: "command-failed",
                    }),
                  )
                : Effect.void,
            ),
            // With --ignore-errors, exit 1 only reports the files it skipped.
            Effect.catchIf(
              (error) =>
                ignoreErrors && error._tag === "VcsProcessExitError" && error.exitCode === 1,
              () => Effect.void,
            ),
          );
        yield* stageFiles([]).pipe(
          Effect.catchTags({
            VcsProcessExitError: (error) =>
              Effect.gen(function* () {
                // Recovery keeps indexed versions of unreadable files, which must be HEAD's.
                if (previousTree !== undefined) {
                  return yield* new CheckpointCaptureIndex.StaleCaptureIndex();
                }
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
                if (requireCompleteSnapshot && exclusions.length === 0) {
                  return yield* error;
                }
                return yield* stageFiles(exclusions, !requireCompleteSnapshot);
              }).pipe(
                Effect.timeoutOrElse({
                  duration: CHECKPOINT_RECOVERY_TIMEOUT,
                  orElse: () => Effect.fail(error),
                }),
              ),
          }),
        );

        const writeTreeResult = yield* execute({
          operation,
          cwd: input.cwd,
          args: [...indexConfig, ...durableWrite, "write-tree"],
          env: commitEnv,
        });
        const treeOid = writeTreeResult.stdout.trim();
        if (treeOid.length === 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git write-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "git write-tree returned an empty tree oid.",
          });
        }
        // Git converts a file whose stat is unchanged by the rules it was first hashed under.
        if (
          previousTree !== undefined &&
          (yield* captureIndexes.attributesChanged({
            cwd: input.cwd,
            previousTree,
            tree: treeOid,
            env: commitEnv,
          }))
        ) {
          return yield* new CheckpointCaptureIndex.StaleCaptureIndex();
        }
        // Hard-linked now: the branch-switch start below rewrites the scratch index.
        const keptIndex =
          captureIndex === undefined
            ? false
            : yield* fileSystem.link(tempIndexPath, keptIndexPath).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );

        // Read once: it is both where a branch switch is replayed from and the turn's range.
        const previousCheckpointRef = input.previousCheckpointRef;
        const previous =
          previousCheckpointRef === undefined
            ? null
            : yield* execute({
                operation,
                cwd: input.cwd,
                args: [
                  "-c",
                  "log.showSignature=false",
                  "log",
                  "--no-walk",
                  "--format=%H %T %ct %P%n%B",
                  `${previousCheckpointRef}^{commit}`,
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
                    cwd: input.cwd,
                    checkpointRef: previousCheckpointRef,
                    errorTag: cause._tag,
                  }).pipe(Effect.as(null)),
                ),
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

        const message = `t3 checkpoint ref=${input.checkpointRef}${
          headMark === undefined ? "" : `\n\n${HEAD_MARK_TRAILER}: ${headMark}`
        }`;
        // Git before 2.31 leaves `head` unread; a range names the parent the commit got.
        const parentHead =
          !headExists || head !== undefined
            ? (head ?? "")
            : previous === null
              ? ""
              : ((yield* resolveHeadCommit(input.cwd)) ?? "");
        // HEAD is the first parent so listAuthoredPaths can see how HEAD moved between checkpoints.
        const commitTreeResult = yield* execute({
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
        });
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

        let rootIndexCommitOid: string | null = null;
        if (input.indexCheckpointRef !== undefined) {
          // Copy the user's index to a scratch path so `write-tree` never locks or mutates `.git/index`.
          const userIndexPath = indexPath ?? (yield* resolveIndexPath(operation, input.cwd));
          if (yield* fileSystem.exists(userIndexPath).pipe(Effect.orElseSucceed(() => false))) {
            yield* fileSystem.copyFile(userIndexPath, tempRealIndexPath).pipe(
              Effect.mapError(
                (cause) =>
                  new VcsCheckpointStorageError({
                    operation,
                    cwd: input.cwd,
                    stage: "isolate",
                    cause,
                  }),
              ),
            );
          }
          const indexWriteEnv: NodeJS.ProcessEnv = {
            GIT_OPTIONAL_LOCKS: "0",
            GIT_INDEX_FILE: tempRealIndexPath,
            GIT_OBJECT_DIRECTORY: privateObjects,
            GIT_QUARANTINE_PATH: privateObjects,
            GIT_ALTERNATE_OBJECT_DIRECTORIES: commitEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES,
            GIT_AUTHOR_NAME: "T3 Code",
            GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
            GIT_COMMITTER_NAME: "T3 Code",
            GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
          };
          const indexTreeResult = yield* execute({
            operation,
            cwd: input.cwd,
            args: [...indexConfig, ...durableWrite, "write-tree"],
            env: indexWriteEnv,
            allowNonZeroExit: !requireCompleteSnapshot,
          });
          const indexTreeOid = indexTreeResult.stdout.trim();
          if (indexTreeResult.exitCode === 0 && indexTreeOid.length > 0) {
            const indexCommitResult = yield* execute({
              operation,
              cwd: input.cwd,
              args: [
                ...durableWrite,
                "commit-tree",
                indexTreeOid,
                "-m",
                `t3 checkpoint index ref=${input.indexCheckpointRef}`,
              ],
              env: indexWriteEnv,
              allowNonZeroExit: !requireCompleteSnapshot,
            });
            const candidateOid = indexCommitResult.stdout.trim();
            if (indexCommitResult.exitCode === 0 && candidateOid.length > 0) {
              rootIndexCommitOid = candidateOid;
            }
          }
          if (requireCompleteSnapshot && rootIndexCommitOid === null) {
            return yield* new VcsProcessExitError({
              operation,
              command: "git write-tree",
              cwd: input.cwd,
              exitCode: 1,
              detail: "Could not capture a complete index recovery snapshot.",
              failureKind: "command-failed",
            });
          }
        }

        yield* publishLfsObjects;
        // Git writers have exited; bound publication by fanout directory.
        yield* fileSystem.readDirectory(privateObjects).pipe(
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

        // Validate strict submodules before capturing fidelity or publishing refs so invalid
        // submodule layouts fail closed cleanly and fidelity knows every submodule boundary.
        const strictSubmodulesResult =
          input.strictSubmodules === true
            ? yield* listStrictSubmodules({
                cwd: input.cwd,
                commitOids: [commitOid],
                ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
                ...(input.submoduleContextRefs === undefined
                  ? {}
                  : { checkpointRefs: input.submoduleContextRefs }),
                ...(input.traversal === undefined ? {} : { traversal: input.traversal }),
              })
            : null;

        const nestedRepoForbiddenPaths =
          requireCompleteSnapshot || input.recoveryFidelity !== undefined
            ? yield* checkNestedRepoBoundaryOverlap({
                operation,
                cwd: input.cwd,
                ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
                commitOids: [commitOid],
                ...(input.submoduleContextRefs === undefined
                  ? {}
                  : { checkpointRefs: input.submoduleContextRefs }),
                populatedSubmodules: strictSubmodulesResult?.submodules ?? [],
              })
            : undefined;

        let rootFidelityCaptured = false;
        if (input.recoveryFidelity !== undefined) {
          const userIndexPath = indexPath ?? (yield* resolveIndexPath(operation, input.cwd));
          const indexExists = yield* fileSystem
            .exists(userIndexPath)
            .pipe(Effect.orElseSucceed(() => false));
          const resolvedTopLevel =
            topLevel ??
            (yield* execute({
              operation,
              cwd: input.cwd,
              args: ["rev-parse", "--show-toplevel"],
            })).stdout.replace(/\n$/, "");
          const realCwd = yield* fileSystem.realPath(input.cwd).pipe(
            Effect.mapError(
              () =>
                new VcsProcessExitError({
                  operation,
                  command: "capture-fidelity",
                  cwd: input.cwd,
                  exitCode: 1,
                  detail: "Could not resolve canonical workspace path for fidelity capture.",
                  failureKind: "command-failed",
                }),
            ),
          );
          const realTopLevel = yield* fileSystem.realPath(resolvedTopLevel).pipe(
            Effect.mapError(
              () =>
                new VcsProcessExitError({
                  operation,
                  command: "capture-fidelity",
                  cwd: input.cwd,
                  exitCode: 1,
                  detail: "Could not resolve canonical repository root for fidelity capture.",
                  failureKind: "command-failed",
                }),
            ),
          );
          const { gitDirRealPath, gitCommonDirRealPath } = yield* resolveGitDirsRealPaths(
            operation,
            input.cwd,
            realCwd,
          );
          const resolvedHead = headExists ? (head ?? (yield* resolveHeadCommit(input.cwd))) : null;
          const {
            preserveContentPaths,
            untrackedPaths,
            ignoredDirs,
            ignoredFiles,
            preRestoreIgnoredRepoPaths,
            preRestoreIgnoredCwdPaths,
          } = yield* collectRepoFidelityInputs({
            operation,
            cwd: input.cwd,
            prefix,
            commitOid,
            headCommit: resolvedHead,
            indexExists,
            ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
            ...(input.submoduleContextRefs === undefined
              ? {}
              : { submoduleContextRefs: input.submoduleContextRefs }),
          });
          const autocrlfValue = CheckpointCaptureIndex.lastConfigValue(
            config.stdout,
            "core.autocrlf",
          );
          const eolValue = CheckpointCaptureIndex.lastConfigValue(config.stdout, "core.eol");
          const attributesFileValue = CheckpointCaptureIndex.lastConfigValue(
            config.stdout,
            "core.attributesfile",
          );
          const hasFilterConfig = /(?:^|\0)filter\./.test(config.stdout);
          const hasRepoAttributes =
            (yield* fileSystem
              .exists(path.join(gitCommonDir, "info", "attributes"))
              .pipe(Effect.orElseSucceed(() => false))) ||
            (yield* execute({
              operation,
              cwd: input.cwd,
              args: [
                ...longPaths,
                "-c",
                "core.fsmonitor=false",
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
                "--",
                ":(top,literal).gitattributes",
                ":(top,glob)**/.gitattributes",
              ],
              env: { GIT_OPTIONAL_LOCKS: "0" },
              maxOutputBytes: 1,
              outputMode: "truncate",
              allowNonZeroExit: true,
            }).pipe(
              Effect.map((result) => result.exitCode === 0 && result.stdout.length > 0),
              Effect.orElseSucceed(() => true),
            ));
          const preserveAllContent =
            hasFilterConfig ||
            hasRepoAttributes ||
            (autocrlfValue != null &&
              (autocrlfValue.toLowerCase() === "input" ||
                CheckpointCaptureIndex.gitBool(autocrlfValue))) ||
            (eolValue != null && eolValue.trim().length > 0) ||
            (attributesFileValue != null && attributesFileValue.trim().length > 0);
          const submoduleRelPaths = new Set<string>();
          const submoduleRealPaths = new Set<string>();
          const recordedSubmodules: Array<RecordedSubmoduleEntry> = [];
          for (const sub of strictSubmodulesResult?.submodules ?? []) {
            submoduleRealPaths.add(sub.realPath);
            recordedSubmodules.push({
              realPath: sub.realPath,
              gitDirRealPath: sub.gitDirRealPath,
            });
            const rel = path.relative(realCwd, sub.realPath).split(path.sep).join("/");
            if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
              submoduleRelPaths.add(rel);
            }
          }
          yield* captureRepoFidelity({
            handle: input.recoveryFidelity,
            operation,
            cwd: input.cwd,
            realCwd,
            topLevel: realTopLevel,
            gitDirRealPath,
            gitCommonDirRealPath,
            headCommit: resolvedHead,
            indexPath: userIndexPath,
            preserveContentPaths,
            preserveAllContent,
            untrackedPaths,
            ignoredDirs,
            ignoredFiles,
            preRestoreIgnoredRepoPaths,
            preRestoreIgnoredCwdPaths,
            excludePaths: input.excludePaths ?? [],
            submoduleRelPaths,
            submoduleRealPaths,
            submodules: recordedSubmodules,
            ...(nestedRepoForbiddenPaths === undefined ? {} : { nestedRepoForbiddenPaths }),
          });
          rootFidelityCaptured = true;
        }

        yield* execute({
          operation,
          cwd: input.cwd,
          args: [...durableWrite, "update-ref", input.checkpointRef, commitOid],
        });
        if (input.indexCheckpointRef !== undefined && rootIndexCommitOid !== null) {
          yield* execute({
            operation,
            cwd: input.cwd,
            args: [...durableWrite, "update-ref", input.indexCheckpointRef, rootIndexCommitOid],
          }).pipe(
            Effect.onError(() =>
              execute({
                operation,
                cwd: input.cwd,
                args: ["update-ref", "-d", input.checkpointRef, commitOid],
                allowNonZeroExit: true,
              }).pipe(Effect.ignore),
            ),
          );
        }
        if (captureIndex !== undefined && keptIndex) {
          yield* captureIndexes.save({
            ...captureIndex,
            indexFile: keptIndexPath,
            tree: treeOid,
          });
        }
        if (previous === null) {
          return {
            range: null,
            commitOid,
            rootIndexCaptured: rootIndexCommitOid !== null,
            rootFidelityCaptured,
            strictSubmodulesResult,
          };
        }
        // A turn start is committed at the previous checkpoint's time, after `landedOn`.
        return {
          range: {
            from: turnStart?.commit ?? previous.commit,
            to: commitOid,
            fromCapturedAt: previous.capturedAt,
            startHead: turnStart?.landedOn ?? previous.head,
            endHead: parentHead,
            unchanged: treeOid === (turnStart?.tree ?? previous.tree),
          } satisfies VcsDriver.VcsCheckpointRange,
          commitOid,
          rootIndexCaptured: rootIndexCommitOid !== null,
          rootFidelityCaptured,
          strictSubmodulesResult,
        };
      }).pipe(Effect.ensuring(cleanupTempIndex));

      const { range, rootIndexCaptured, rootFidelityCaptured, strictSubmodulesResult } =
        captureResult;

      // The tree records only each submodule's HEAD, so submodules keep their own ref.
      if (input.strictSubmodules === true && strictSubmodulesResult !== null) {
        let allSubmodulesIndexCaptured = rootIndexCaptured;
        let allSubmodulesFidelityCaptured = rootFidelityCaptured;
        const { traversal, submodules } = strictSubmodulesResult;
        yield* Effect.forEach(
          submodules,
          (sub) => {
            let subIndexCaptured = false;
            let subFidelityCaptured = false;
            return captureCheckpointWithTraversal({
              cwd: sub.cwd,
              checkpointRef: input.checkpointRef,
              ...(input.indexCheckpointRef === undefined
                ? {}
                : {
                    indexCheckpointRef: input.indexCheckpointRef,
                    onConfirmedIndexCaptured: () => {
                      subIndexCaptured = true;
                    },
                  }),
              ...(input.recoveryFidelity === undefined
                ? {}
                : {
                    recoveryFidelity: input.recoveryFidelity,
                    onConfirmedFidelityCaptured: () => {
                      subFidelityCaptured = true;
                    },
                  }),
              ...(input.requireCompleteSnapshot === undefined
                ? {}
                : { requireCompleteSnapshot: input.requireCompleteSnapshot }),
              ...(input.submoduleContextRefs === undefined
                ? {}
                : { submoduleContextRefs: input.submoduleContextRefs }),
              strictSubmodules: true,
              traversal: childSubmoduleTraversal(traversal, sub, submodules),
            }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (input.indexCheckpointRef !== undefined && !subIndexCaptured) {
                    allSubmodulesIndexCaptured = false;
                  }
                  if (input.recoveryFidelity !== undefined && !subFidelityCaptured) {
                    allSubmodulesFidelityCaptured = false;
                  }
                }),
              ),
            );
          },
          { discard: true },
        ).pipe(
          Effect.onError(() =>
            deleteCheckpointRefsWithTraversal({
              cwd: input.cwd,
              checkpointRefs: [
                input.checkpointRef,
                ...(input.indexCheckpointRef === undefined ? [] : [input.indexCheckpointRef]),
              ],
              ...(input.submoduleContextRefs === undefined
                ? {}
                : { submoduleContextRefs: input.submoduleContextRefs }),
              ...(input.recoveryFidelity === undefined
                ? {}
                : { recoveryFidelity: input.recoveryFidelity }),
              ...(input.traversal === undefined ? {} : { traversal: input.traversal }),
            }).pipe(Effect.ignore),
          ),
        );
        if (input.indexCheckpointRef !== undefined && allSubmodulesIndexCaptured) {
          input.onConfirmedIndexCaptured?.();
        }
        if (input.recoveryFidelity !== undefined && allSubmodulesFidelityCaptured) {
          input.onConfirmedFidelityCaptured?.();
        }
        return range;
      }
      if (input.indexCheckpointRef !== undefined && rootIndexCaptured) {
        input.onConfirmedIndexCaptured?.();
      }
      if (input.recoveryFidelity !== undefined && rootFidelityCaptured) {
        input.onConfirmedFidelityCaptured?.();
      }
      const hasSubmodules =
        topLevel === undefined ||
        (yield* fileSystem
          .exists(path.join(topLevel, ".gitmodules"))
          .pipe(Effect.orElseSucceed(() => true)));
      if (!hasSubmodules) return range;
      // A submodule that cannot be captured drops its ref, so restore leaves it alone.
      yield* listSubmodules(input.cwd, input.traversal).pipe(
        Effect.flatMap(({ traversal, submodules }) =>
          Effect.forEach(
            submodules,
            (sub) =>
              captureCheckpointWithTraversal({
                cwd: sub.cwd,
                checkpointRef: input.checkpointRef,
                traversal: childSubmoduleTraversal(traversal, sub, submodules),
              }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("submodule checkpoint capture failed", {
                    cwd: sub.cwd,
                    cause,
                  }).pipe(
                    Effect.andThen(
                      deleteCheckpointRefsWithTraversal({
                        cwd: sub.cwd,
                        checkpointRefs: [input.checkpointRef],
                        traversal: childSubmoduleTraversal(traversal, sub, submodules),
                      }).pipe(Effect.ignore),
                    ),
                  ),
                ),
              ),
            { discard: true },
          ),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("submodule checkpoint capture failed", { cwd: input.cwd, cause }),
        ),
      );
      return range;
    }, Effect.scoped),
  };

  const captureCheckpointWithTraversal = (input: CaptureInput) =>
    capture.once(input).pipe(
      Effect.catchTags({
        StaleCaptureIndex: () => capture.once({ ...input, rebuildIndex: true }),
      }),
      // Without a kept index nothing can be stale.
      Effect.catchTags({ StaleCaptureIndex: (error) => Effect.die(error) }),
    );

  const captureHeadCheckpointWithTraversal: (
    input: CaptureHeadCheckpointInternalInput,
  ) => Effect.Effect<void, VcsError> = Effect.fn("GitVcsDriver.checkpoints.captureHeadCheckpoint")(
    function* (input) {
      const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
      // Where HEAD's reflog stood when the folder was seen: the next capture needs the mark to
      // tell a branch switch. Later moves in that same second count only if they end on `head`.
      const seenAt = input.seenAt;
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
        args: [...durableWrite, "update-ref", input.checkpointRef, commit.stdout.trim()],
      });
      if (!(yield* hasGitlinks(input.cwd))) return;
      const { traversal, submodules } = yield* listSubmodules(input.cwd, input.traversal);
      if (submodules.length === 0) return;
      yield* Effect.gen(function* () {
        const topLevelResult = yield* execute({
          operation,
          cwd: input.cwd,
          args: ["rev-parse", "--show-toplevel"],
        });
        const topLevel = yield* fileSystem
          .realPath(topLevelResult.stdout.trim())
          .pipe(Effect.orElseSucceed(() => path.resolve(topLevelResult.stdout.trim())));
        for (const sub of submodules) {
          const relPath = path.relative(topLevel, sub.realPath).split(path.sep).join("/");
          const subHeadResult = yield* execute({
            operation,
            cwd: input.cwd,
            args: ["rev-parse", "--verify", `${input.head}:${relPath}`],
          });
          const subHead = subHeadResult.stdout.trim();
          yield* captureHeadCheckpointWithTraversal({
            cwd: sub.cwd,
            checkpointRef: input.checkpointRef,
            head: subHead,
            ...(input.seenAt === undefined ? {} : { seenAt: input.seenAt }),
            traversal: childSubmoduleTraversal(traversal, sub, submodules),
          });
        }
      }).pipe(
        Effect.onError(() =>
          deleteCheckpointRefsWithTraversal({
            cwd: input.cwd,
            checkpointRefs: [input.checkpointRef],
            traversal,
          }).pipe(Effect.ignore),
        ),
      );
    },
  );

  const hasCheckpointRefWithTraversal: (
    input: HasCheckpointRefInput,
  ) => Effect.Effect<boolean, VcsError> = Effect.fn("GitVcsDriver.checkpoints.hasCheckpointRef")(
    function* (input) {
      const commit = yield* resolveCheckpointCommit(input.cwd, input.checkpointRef);
      if (commit === null) return false;
      const realCwd =
        input.recoveryFidelity === undefined
          ? undefined
          : yield* fileSystem
              .realPath(input.cwd)
              .pipe(Effect.orElseSucceed(() => path.resolve(input.cwd)));
      const compensationSnapshot =
        realCwd === undefined
          ? undefined
          : getRepoFidelitySnapshot(input.recoveryFidelity, realCwd);
      if (input.preserveIgnoredFiles === true) {
        yield* inspectIgnoredFilesForRestore({
          operation: "GitVcsDriver.checkpoints.hasCheckpointRef",
          cwd: input.cwd,
          commitOid: commit,
          ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
          ...(compensationSnapshot === undefined ? {} : { compensationSnapshot }),
        });
      }
      if (input.strictSubmodules !== true) {
        if (input.preserveIgnoredFiles === true) {
          yield* checkNestedRepoBoundaryOverlap({
            operation: "GitVcsDriver.checkpoints.hasCheckpointRef",
            cwd: input.cwd,
            ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
            commitOids: [commit],
            ...(input.submoduleContextRefs === undefined
              ? {}
              : { checkpointRefs: input.submoduleContextRefs }),
            populatedSubmodules: [],
          });
        }
        return true;
      }
      const { traversal, submodules } = yield* listStrictSubmodules({
        cwd: input.cwd,
        ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
        commitOids: [commit],
        ...(input.submoduleContextRefs === undefined
          ? {}
          : { checkpointRefs: input.submoduleContextRefs }),
        ...(input.traversal === undefined ? {} : { traversal: input.traversal }),
      });
      yield* checkNestedRepoBoundaryOverlap({
        operation: "GitVcsDriver.checkpoints.hasCheckpointRef",
        cwd: input.cwd,
        ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
        commitOids: [commit],
        ...(input.submoduleContextRefs === undefined
          ? {}
          : { checkpointRefs: input.submoduleContextRefs }),
        populatedSubmodules: submodules,
      });
      for (const sub of submodules) {
        const subExists = yield* hasCheckpointRefWithTraversal({
          cwd: sub.cwd,
          checkpointRef: input.checkpointRef,
          strictSubmodules: true,
          ...(input.submoduleContextRefs === undefined
            ? {}
            : { submoduleContextRefs: input.submoduleContextRefs }),
          ...(input.preserveIgnoredFiles === undefined
            ? {}
            : { preserveIgnoredFiles: input.preserveIgnoredFiles }),
          ...(input.recoveryFidelity === undefined
            ? {}
            : { recoveryFidelity: input.recoveryFidelity }),
          traversal: childSubmoduleTraversal(traversal, sub, submodules),
        });
        if (!subExists) return false;
      }
      return true;
    },
  );

  const copyCheckpointRefIfUnchangedWithTraversal: (
    input: CopyIfUnchangedInternalInput,
  ) => Effect.Effect<boolean, VcsError> = Effect.fn(
    "GitVcsDriver.checkpoints.copyCheckpointRefIfUnchanged",
  )(function* (input) {
    const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
    const from = input.fromCheckpointRef;
    // A checkpoint's first parent is the HEAD it was captured on; one without has no kept index.
    const resolved = yield* execute({
      operation,
      cwd: input.cwd,
      args: [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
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
    if (resolved.exitCode !== 0 || lines.length !== 7) return false;
    const [gitCommonDir = "", topLevel = "", prefix = "", commit = "", tree = "", head = ""] =
      lines;
    // A capture keeps no index for an ignored folder; one left from before must not be read.
    if (yield* isWorkspaceIgnored(input.cwd, prefix)) return false;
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
      indexConfig,
    });
    if (!unchanged) return false;
    // Submodules keep the checkpoint under the same ref, so each has to be unchanged as well.
    const hasSubmodules = yield* fileSystem
      .exists(path.join(topLevel, ".gitmodules"))
      .pipe(Effect.orElseSucceed(() => true));
    if (hasSubmodules) {
      const { traversal, submodules } = yield* listSubmodules(input.cwd, input.traversal);
      for (const sub of submodules) {
        const copied = yield* copyCheckpointRefIfUnchangedWithTraversal({
          cwd: sub.cwd,
          fromCheckpointRef: from,
          toCheckpointRef: input.toCheckpointRef,
          traversal: childSubmoduleTraversal(traversal, sub, submodules),
        });
        if (!copied) return false;
      }
    }
    yield* execute({
      operation,
      cwd: input.cwd,
      args: [...durableWrite, "update-ref", input.toCheckpointRef, commit],
    });
    return true;
  });

  const restoreCheckpointWithTraversal: (
    input: RestoreCheckpointInternalInput,
  ) => Effect.Effect<boolean, VcsError> = Effect.fn("GitVcsDriver.checkpoints.restoreCheckpoint")(
    function* (input) {
      const operation = "GitVcsDriver.checkpoints.restoreCheckpoint";
      let workspaceMayHaveChanged = false;
      let allIgnoredProtected = false;

      return yield* Effect.gen(function* () {
        let commitOid = yield* resolveCheckpointCommit(input.cwd, input.checkpointRef);

        if (!commitOid && input.fallbackToHead === true) {
          commitOid = yield* resolveHeadCommit(input.cwd);
        }

        if (!commitOid) {
          return false;
        }
        const indexCommitOid =
          input.indexCheckpointRef === undefined
            ? null
            : yield* resolveCheckpointCommit(input.cwd, input.indexCheckpointRef);
        if (input.indexCheckpointRef !== undefined && indexCommitOid === null) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git restore",
            cwd: input.cwd,
            exitCode: 1,
            detail: "Index checkpoint ref is unavailable.",
            failureKind: "command-failed",
          });
        }
        const realCwd = yield* fileSystem
          .realPath(input.cwd)
          .pipe(Effect.orElseSucceed(() => path.resolve(input.cwd)));
        const fidelitySnapshot =
          input.recoveryFidelity === undefined
            ? undefined
            : getRepoFidelitySnapshot(input.recoveryFidelity, realCwd);
        // Folders with checkpoints of their own are another restore's to change.
        const scope = [".", ...excludedPathspecs(input.excludePaths)];

        let ignoredPaths: ReadonlyArray<string> = [];
        if (input.preserveIgnoredFiles === true) {
          ignoredPaths = yield* inspectIgnoredFilesForRestore({
            operation,
            cwd: input.cwd,
            commitOid,
            ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
            ...(fidelitySnapshot === undefined ? {} : { compensationSnapshot: fidelitySnapshot }),
          });
          allIgnoredProtected = true;
        }

        const preRestoreResult =
          input.strictSubmodules === true
            ? yield* listStrictSubmodules({
                cwd: input.cwd,
                ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
                commitOids: [commitOid, ...(indexCommitOid === null ? [] : [indexCommitOid])],
                ...(input.submoduleContextRefs === undefined
                  ? {}
                  : { checkpointRefs: input.submoduleContextRefs }),
                ...(input.traversal === undefined ? {} : { traversal: input.traversal }),
              })
            : null;
        const preRestoreSubmodules = preRestoreResult?.submodules ?? [];
        if (input.strictSubmodules === true && preRestoreResult !== null) {
          for (const sub of preRestoreSubmodules) {
            const subTraversal = childSubmoduleTraversal(
              preRestoreResult.traversal,
              sub,
              preRestoreSubmodules,
            );
            const subExists = yield* hasCheckpointRefWithTraversal({
              cwd: sub.cwd,
              checkpointRef: input.checkpointRef,
              strictSubmodules: true,
              ...(input.submoduleContextRefs === undefined
                ? {}
                : { submoduleContextRefs: input.submoduleContextRefs }),
              ...(input.preserveIgnoredFiles === undefined
                ? {}
                : { preserveIgnoredFiles: input.preserveIgnoredFiles }),
              ...(input.recoveryFidelity === undefined
                ? {}
                : { recoveryFidelity: input.recoveryFidelity }),
              traversal: subTraversal,
            });
            if (!subExists) {
              return yield* new VcsProcessExitError({
                operation,
                command: "git restore",
                cwd: sub.cwd,
                exitCode: 1,
                detail: "Submodule checkpoint ref is unavailable.",
                failureKind: "command-failed",
              });
            }
            if (input.indexCheckpointRef !== undefined) {
              const subIndexExists = yield* hasCheckpointRefWithTraversal({
                cwd: sub.cwd,
                checkpointRef: input.indexCheckpointRef,
                strictSubmodules: true,
                ...(input.submoduleContextRefs === undefined
                  ? {}
                  : { submoduleContextRefs: input.submoduleContextRefs }),
                traversal: subTraversal,
              });
              if (!subIndexExists) {
                return yield* new VcsProcessExitError({
                  operation,
                  command: "git restore",
                  cwd: sub.cwd,
                  exitCode: 1,
                  detail: "Index checkpoint ref is unavailable.",
                  failureKind: "command-failed",
                });
              }
            }
          }
        }

        if (
          input.strictSubmodules === true ||
          input.preserveIgnoredFiles === true ||
          input.recoveryFidelity !== undefined
        ) {
          yield* checkNestedRepoBoundaryOverlap({
            operation,
            cwd: input.cwd,
            ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
            commitOids: [commitOid, ...(indexCommitOid === null ? [] : [indexCommitOid])],
            ...(input.submoduleContextRefs === undefined
              ? {}
              : { checkpointRefs: input.submoduleContextRefs }),
            populatedSubmodules: preRestoreSubmodules,
          });
        }

        const compensationGitConfig =
          input.recoveryFidelity === undefined
            ? []
            : [
                "-c",
                "core.autocrlf=false",
                "-c",
                "core.eol=lf",
                "-c",
                "core.safecrlf=false",
                "-c",
                "core.splitIndex=false",
                "-c",
                "splitIndex.sharedIndexExpire=never",
              ];

        const tracked = yield* execute({
          operation,
          cwd: input.cwd,
          args: ["ls-files", "--cached", `--with-tree=${commitOid}`, "-z", "--", ...scope],
        });
        const sparseConfig =
          tracked.stdout.length > 0
            ? yield* execute({
                operation,
                cwd: input.cwd,
                args: ["config", "--bool", "core.sparseCheckout"],
                allowNonZeroExit: true,
              })
            : null;
        const sparseCheckout = sparseConfig?.stdout.trim() === "true";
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
          if (indexCommitOid !== null) {
            const indexed = yield* execute({
              operation,
              cwd: input.cwd,
              args: ["ls-files", "--cached", `--with-tree=${indexCommitOid}`, "-z", "--", ...scope],
            });
            if (indexed.stdout.length > 0) {
              yield* execute({
                operation,
                cwd: input.cwd,
                args: [
                  ...compensationGitConfig,
                  ...longPaths,
                  "restore",
                  "--source",
                  indexCommitOid,
                  "--staged",
                  "--",
                  ...scope,
                ],
              });
            }
            return;
          }
          yield* execute({
            operation,
            cwd: input.cwd,
            args: [...compensationGitConfig, ...longPaths, "reset", "--quiet", "--", ...scope],
          });
        });
        let mutationStarted = false;
        const onSpawn = () => {
          mutationStarted = true;
        };
        // Queued commands preserve user staging; spawned children stop before this scope resets it.
        yield* Effect.addFinalizer((exit) =>
          mutationStarted && Exit.hasInterrupts(exit)
            ? resetIndex.pipe(Effect.ignore)
            : Effect.void,
        );
        // An empty index and checkpoint have nothing for git restore's pathspec to match.
        if (tracked.stdout.length > 0) {
          const restore = [
            ...compensationGitConfig,
            ...longPaths,
            "restore",
            "--source",
            commitOid,
            "--worktree",
            "--staged",
          ];
          // restore leaves skip-worktree paths alone. Outside a sparse checkout every such bit was
          // set by hand and capture recorded the file, so override them all.
          yield* execute({
            operation,
            cwd: input.cwd,
            args: [
              ...restore,
              ...(sparseCheckout ? [] : ["--ignore-skip-worktree-bits"]),
              "--",
              ...scope,
            ],
            onSpawn,
          }).pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                // git restore --staged acquires index.lock before writing worktree files.
                const failedBeforeWorkspaceWrite =
                  error._tag === "VcsProcessSpawnError" ||
                  (error._tag === "VcsProcessExitError" &&
                    error.detail === VcsProcess.GIT_INDEX_LOCKED_DETAIL);
                if (!failedBeforeWorkspaceWrite) {
                  workspaceMayHaveChanged = true;
                }
              }),
            ),
          );
          workspaceMayHaveChanged = true;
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
        workspaceMayHaveChanged = true;
        yield* recreateWorkspace;
        let cleanIndexPath: string | undefined;
        if (input.preserveIgnoredFiles === true && ignoredPaths.length > 0) {
          const realIndexPath = yield* resolveIndexPath(operation, input.cwd);
          const tempCleanIndexPath = yield* Effect.acquireRelease(
            Effect.map(random.uuidV4(), (id) => `${realIndexPath}.t3-clean-${id}`),
            (indexFile) =>
              Effect.forEach(
                [indexFile, `${indexFile}.lock`],
                (candidate) => fileSystem.remove(candidate, { force: true }).pipe(Effect.ignore),
                { discard: true },
              ),
          );
          if (yield* fileSystem.exists(realIndexPath).pipe(Effect.orElseSucceed(() => false))) {
            yield* fileSystem.copyFile(realIndexPath, tempCleanIndexPath).pipe(
              Effect.mapError(
                (cause) =>
                  new VcsCheckpointStorageError({
                    operation,
                    cwd: input.cwd,
                    stage: "isolate",
                    cause,
                  }),
              ),
            );
          }
          // Protect all pre-existing ignored files via a temporary index in bounded stdin chunks so
          // arbitrarily many paths survive `git clean` without argv limits or `.gitignore` negations.
          const protectedEntries = ignoredPaths.map((ignoredPath) =>
            ignoredPath.endsWith("/")
              ? `160000 ${commitOid}\t${ignoredPath.slice(0, -1)}`
              : `100644 ${commitOid}\t${ignoredPath}`,
          );
          for (const chunk of chunkPathsForGitCheckIgnore(protectedEntries)) {
            yield* execute({
              operation,
              cwd: input.cwd,
              args: [
                ...indexConfig,
                "-c",
                "index.sparse=false",
                "-c",
                "advice.sparseIndexExpanded=false",
                ...longPaths,
                "update-index",
                "-z",
                "--index-info",
              ],
              stdin: `${chunk.join("\0")}\0`,
              env: { GIT_INDEX_FILE: tempCleanIndexPath },
            });
          }
          cleanIndexPath = tempCleanIndexPath;
        }
        const cleanEnv: NodeJS.ProcessEnv = {
          LC_ALL: "C",
          ...(cleanIndexPath === undefined ? {} : { GIT_INDEX_FILE: cleanIndexPath }),
        };
        const clean = execute({
          operation,
          cwd: input.cwd,
          args: [...longPaths, "clean", "-fd", "--", ...scope],
          env: cleanEnv,
          allowNonZeroExit: true,
          onSpawn,
        });
        let cleaned = yield* clean;
        // Removing a new .gitignore exposes the files it hid; clean again until nothing is left.
        for (
          let pass = 1;
          pass < 4 && cleaned.exitCode === 0 && /^Removing /m.test(cleaned.stdout);
          pass++
        ) {
          yield* recreateWorkspace;
          cleaned = yield* clean;
        }
        if (cleaned.exitCode === 0 && /^Removing /m.test(cleaned.stdout)) {
          yield* recreateWorkspace;
          const remaining = yield* execute({
            operation,
            cwd: input.cwd,
            args: [...longPaths, "clean", "-dn", "--", ...scope],
            env: cleanEnv,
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

        let rootIndexRestored = indexCommitOid !== null;
        let rootFidelityRestored = false;
        if (fidelitySnapshot !== undefined) {
          yield* recreateWorkspace;
          yield* restoreRepoFidelityWorktree({
            operation,
            snapshot: fidelitySnapshot,
            platform: hostPlatform,
          });
          yield* restoreRepoFidelityIndex({
            operation,
            snapshot: fidelitySnapshot,
          });
          const currentHead = yield* resolveHeadCommit(input.cwd);
          const prefixResult = yield* execute({
            operation,
            cwd: input.cwd,
            args: ["rev-parse", "--show-prefix"],
          }).pipe(Effect.orElseSucceed(() => null));
          const currentStatus =
            prefixResult === null
              ? null
              : yield* collectRepoFidelityStatus({
                  operation,
                  cwd: input.cwd,
                  prefix: prefixResult.stdout.replace(/\n$/, ""),
                  scope,
                  ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
                }).pipe(Effect.orElseSucceed(() => null));
          rootFidelityRestored =
            currentStatus !== null &&
            (yield* verifyRepoFidelity({
              snapshot: fidelitySnapshot,
              currentHead,
              currentUntrackedPaths: currentStatus.untrackedPaths,
              currentIgnoredDirs: currentStatus.ignoredDirs,
              currentIgnoredFiles: currentStatus.ignoredFiles,
              requireExactIgnoredSets: true,
              platform: hostPlatform,
            }));
          rootIndexRestored = rootFidelityRestored;
        } else {
          yield* resetIndex;
        }

        if (input.strictSubmodules === true) {
          let allIndexRestored = rootIndexRestored;
          let allFidelityRestored = rootFidelityRestored;
          const postRestoreResult = yield* listStrictSubmodules({
            cwd: input.cwd,
            ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
            commitOids: [commitOid, ...(indexCommitOid === null ? [] : [indexCommitOid])],
            ...(input.submoduleContextRefs === undefined
              ? {}
              : { checkpointRefs: input.submoduleContextRefs }),
            ...(input.traversal === undefined ? {} : { traversal: input.traversal }),
          });
          const seenSubmodules = new Set<string>();
          const submodules: Array<PopulatedSubmodule> = [];
          for (const candidate of [...preRestoreSubmodules, ...postRestoreResult.submodules]) {
            if (seenSubmodules.has(candidate.realPath)) continue;
            if (
              !(yield* fileSystem
                .exists(path.join(candidate.cwd, ".git"))
                .pipe(Effect.orElseSucceed(() => false)))
            ) {
              continue;
            }
            seenSubmodules.add(candidate.realPath);
            submodules.push(candidate);
          }
          for (const sub of submodules) {
            let subIgnoredProtected = false;
            let subIndexRestored = false;
            let subFidelityRestored = false;
            let subUnchanged = false;
            const restored = yield* restoreCheckpointWithTraversal({
              cwd: sub.cwd,
              checkpointRef: input.checkpointRef,
              ...(input.indexCheckpointRef === undefined
                ? {}
                : {
                    indexCheckpointRef: input.indexCheckpointRef,
                    onConfirmedIndexRestored: () => {
                      subIndexRestored = true;
                    },
                  }),
              ...(input.recoveryFidelity === undefined
                ? {}
                : {
                    recoveryFidelity: input.recoveryFidelity,
                    onConfirmedFidelityRestored: () => {
                      subFidelityRestored = true;
                    },
                  }),
              ...(input.preserveIgnoredFiles === undefined
                ? {}
                : {
                    preserveIgnoredFiles: input.preserveIgnoredFiles,
                    onConfirmedIgnoredFilesPreserved: () => {
                      subIgnoredProtected = true;
                    },
                  }),
              ...(input.submoduleContextRefs === undefined
                ? {}
                : { submoduleContextRefs: input.submoduleContextRefs }),
              onConfirmedWorkspaceUnchanged: () => {
                subUnchanged = true;
              },
              fallbackToHead: false,
              strictSubmodules: true,
              traversal: childSubmoduleTraversal(postRestoreResult.traversal, sub, submodules),
            }).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  if (
                    input.preserveIgnoredFiles === true &&
                    !subUnchanged &&
                    !subIgnoredProtected
                  ) {
                    allIgnoredProtected = false;
                  }
                }),
              ),
            );
            if (!restored) {
              return yield* new VcsProcessExitError({
                operation,
                command: "git restore",
                cwd: sub.cwd,
                exitCode: 1,
                detail: "Submodule checkpoint ref is unavailable.",
                failureKind: "command-failed",
              });
            }
            if (input.preserveIgnoredFiles === true && !subIgnoredProtected) {
              allIgnoredProtected = false;
            }
            if (input.indexCheckpointRef !== undefined && !subIndexRestored) {
              allIndexRestored = false;
            }
            if (input.recoveryFidelity !== undefined && !subFidelityRestored) {
              allFidelityRestored = false;
            }
          }
          if (input.preserveIgnoredFiles === true && allIgnoredProtected) {
            input.onConfirmedIgnoredFilesPreserved?.();
          }
          if (input.indexCheckpointRef !== undefined && allIndexRestored) {
            input.onConfirmedIndexRestored?.();
          }
          if (input.recoveryFidelity !== undefined && allFidelityRestored) {
            input.onConfirmedFidelityRestored?.();
          }
          return true;
        }

        // A submodule without this ref was not captured, and restoring it to HEAD would lose edits.
        // The root is already restored, so a failing submodule must not hide that from the caller.
        yield* listSubmodules(input.cwd, input.traversal).pipe(
          Effect.flatMap(({ traversal, submodules }) =>
            Effect.forEach(
              submodules,
              (sub) =>
                restoreCheckpointWithTraversal({
                  cwd: sub.cwd,
                  checkpointRef: input.checkpointRef,
                  ...(input.indexCheckpointRef === undefined
                    ? {}
                    : { indexCheckpointRef: input.indexCheckpointRef }),
                  ...(input.recoveryFidelity === undefined
                    ? {}
                    : { recoveryFidelity: input.recoveryFidelity }),
                  ...(input.preserveIgnoredFiles === undefined
                    ? {}
                    : { preserveIgnoredFiles: input.preserveIgnoredFiles }),
                  fallbackToHead: false,
                  traversal: childSubmoduleTraversal(traversal, sub, submodules),
                }).pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("submodule checkpoint restore failed", {
                      cwd: sub.cwd,
                      cause,
                    }),
                  ),
                ),
              { discard: true },
            ),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("submodule checkpoint restore failed", { cwd: input.cwd, cause }),
          ),
        );

        if (input.preserveIgnoredFiles === true && allIgnoredProtected) {
          input.onConfirmedIgnoredFilesPreserved?.();
        }
        if (input.indexCheckpointRef !== undefined && rootIndexRestored) {
          input.onConfirmedIndexRestored?.();
        }
        if (input.recoveryFidelity !== undefined && rootFidelityRestored) {
          input.onConfirmedFidelityRestored?.();
        }
        return true;
      }).pipe(
        Effect.tapError(() =>
          !workspaceMayHaveChanged
            ? Effect.sync(() => {
                input.onConfirmedWorkspaceUnchanged?.();
              })
            : input.preserveIgnoredFiles === true && allIgnoredProtected
              ? Effect.sync(() => {
                  input.onConfirmedIgnoredFilesPreserved?.();
                })
              : Effect.void,
        ),
      );
    },
    Effect.scoped,
  );

  const validateOwnedSubmoduleGitDirForCleanup = Effect.fnUntraced(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly parentGitDirRealPath: string;
    readonly parentGitCommonDirRealPath: string;
    readonly candidateGitDirRealPath: string;
  }) {
    const candidateRoots = [
      path.join(input.parentGitDirRealPath, "modules"),
      ...(input.parentGitCommonDirRealPath === input.parentGitDirRealPath
        ? []
        : [path.join(input.parentGitCommonDirRealPath, "modules")]),
    ];
    for (const modulesRoot of candidateRoots) {
      if (!isStrictDescendantPath(modulesRoot, input.candidateGitDirRealPath)) continue;
      const rootEntry = yield* inspectPathNoFollow(modulesRoot, {
        operation: input.operation,
        cwd: input.cwd,
        detail: "Could not inspect parent modules directory.",
      }).pipe(Effect.orElseSucceed(() => null));
      if (rootEntry === null || rootEntry.kind !== "directory") continue;
      const modulesRootReal = yield* fileSystem
        .realPath(modulesRoot)
        .pipe(Effect.orElseSucceed(() => null));
      if (modulesRootReal === null || modulesRootReal !== modulesRoot) continue;
      const relFromModules = path
        .relative(modulesRootReal, input.candidateGitDirRealPath)
        .split(path.sep)
        .join("/");
      if (
        relFromModules.length === 0 ||
        relFromModules.startsWith("..") ||
        path.isAbsolute(relFromModules)
      ) {
        continue;
      }
      const segmentCheck = yield* assertNoFilesystemSymlinkSegments(
        input.operation,
        input.cwd,
        modulesRootReal,
        relFromModules,
      ).pipe(Effect.orElseSucceed(() => null));
      if (segmentCheck === null || !segmentCheck.exists || segmentCheck.leafKind !== "directory") {
        continue;
      }
      const resolvedReal = yield* fileSystem
        .realPath(input.candidateGitDirRealPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (
        resolvedReal === input.candidateGitDirRealPath &&
        isStrictDescendantPath(modulesRootReal, resolvedReal)
      ) {
        return resolvedReal;
      }
    }
    return null;
  });

  const cleanupRecordedSubmoduleGitDirs: (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly parentGitDirRealPath: string;
    readonly parentGitCommonDirRealPath: string;
    readonly submodules: ReadonlyArray<RecordedSubmoduleEntry>;
    readonly checkpointRefs: ReadonlyArray<string>;
    readonly recoveryFidelity: VcsCheckpointRecoveryFidelity;
    readonly visitedGitDirs: Set<string>;
  }) => Effect.Effect<void, never> = Effect.fnUntraced(function* (input) {
    for (const sub of input.submodules) {
      const validatedGitDir = yield* validateOwnedSubmoduleGitDirForCleanup({
        operation: input.operation,
        cwd: input.cwd,
        parentGitDirRealPath: input.parentGitDirRealPath,
        parentGitCommonDirRealPath: input.parentGitCommonDirRealPath,
        candidateGitDirRealPath: sub.gitDirRealPath,
      });
      if (validatedGitDir === null) continue;
      if (!input.visitedGitDirs.has(validatedGitDir)) {
        input.visitedGitDirs.add(validatedGitDir);
        yield* Effect.forEach(
          input.checkpointRefs,
          (checkpointRef) =>
            execute({
              operation: input.operation,
              cwd: input.cwd,
              args: ["--git-dir", validatedGitDir, "update-ref", "-d", checkpointRef],
              allowNonZeroExit: true,
            }).pipe(Effect.ignore),
          { discard: true },
        );
      }
      const childSnapshot = getRepoFidelitySnapshot(input.recoveryFidelity, sub.realPath);
      if (childSnapshot !== undefined && childSnapshot.submodules.length > 0) {
        yield* cleanupRecordedSubmoduleGitDirs({
          operation: input.operation,
          cwd: input.cwd,
          parentGitDirRealPath: validatedGitDir,
          parentGitCommonDirRealPath: validatedGitDir,
          submodules: childSnapshot.submodules,
          checkpointRefs: input.checkpointRefs,
          recoveryFidelity: input.recoveryFidelity,
          visitedGitDirs: input.visitedGitDirs,
        });
      }
    }
  });

  const deleteCheckpointRefsWithTraversal: (
    input: DeleteCheckpointRefsInternalInput,
  ) => Effect.Effect<void, VcsError> = Effect.fn("GitVcsDriver.checkpoints.deleteCheckpointRefs")(
    function* (input) {
      const operation = "GitVcsDriver.checkpoints.deleteCheckpointRefs";
      const visitedGitDirs = input.visitedGitDirs ?? new Set<string>();
      const listed = yield* listStrictSubmodules({
        cwd: input.cwd,
        checkpointRefs: [...input.checkpointRefs, ...(input.submoduleContextRefs ?? [])],
        ...(input.traversal === undefined ? {} : { traversal: input.traversal }),
      }).pipe(Effect.orElseSucceed(() => null));
      yield* Effect.forEach(
        input.checkpointRefs,
        (checkpointRef) =>
          execute({
            operation,
            cwd: input.cwd,
            args: ["update-ref", "-d", checkpointRef],
            allowNonZeroExit: true,
          }),
        { discard: true },
      );
      if (listed !== null) {
        for (const sub of listed.submodules) {
          visitedGitDirs.add(sub.gitDirRealPath);
          yield* deleteCheckpointRefsWithTraversal({
            cwd: sub.cwd,
            checkpointRefs: input.checkpointRefs,
            ...(input.submoduleContextRefs === undefined
              ? {}
              : { submoduleContextRefs: input.submoduleContextRefs }),
            ...(input.recoveryFidelity === undefined
              ? {}
              : { recoveryFidelity: input.recoveryFidelity }),
            traversal: childSubmoduleTraversal(listed.traversal, sub, listed.submodules),
            visitedGitDirs,
          });
        }
      }
      if (input.recoveryFidelity !== undefined) {
        const realCwd = yield* fileSystem
          .realPath(input.cwd)
          .pipe(Effect.orElseSucceed(() => path.resolve(input.cwd)));
        const snapshot = getRepoFidelitySnapshot(input.recoveryFidelity, realCwd);
        if (snapshot !== undefined && snapshot.submodules.length > 0) {
          const resolvedParentGitDirs = yield* resolveGitDirsRealPaths(
            operation,
            input.cwd,
            realCwd,
          ).pipe(Effect.orElseSucceed(() => null));
          if (
            resolvedParentGitDirs !== null &&
            resolvedParentGitDirs.gitDirRealPath === snapshot.gitDirRealPath &&
            resolvedParentGitDirs.gitCommonDirRealPath === snapshot.gitCommonDirRealPath
          ) {
            yield* cleanupRecordedSubmoduleGitDirs({
              operation,
              cwd: input.cwd,
              parentGitDirRealPath: resolvedParentGitDirs.gitDirRealPath,
              parentGitCommonDirRealPath: resolvedParentGitDirs.gitCommonDirRealPath,
              submodules: snapshot.submodules,
              checkpointRefs: input.checkpointRefs,
              recoveryFidelity: input.recoveryFidelity,
              visitedGitDirs,
            });
          }
        }
      }
    },
  );

  const verifyRecoveryFidelityWithTraversal: (
    input: VerifyRecoveryFidelityInternalInput,
  ) => Effect.Effect<boolean, VcsError> = Effect.fn(
    "GitVcsDriver.checkpoints.verifyRecoveryFidelity",
  )(function* (input) {
    const operation = "GitVcsDriver.checkpoints.verifyRecoveryFidelity";
    const realCwd = yield* fileSystem
      .realPath(input.cwd)
      .pipe(Effect.orElseSucceed(() => path.resolve(input.cwd)));
    const snapshot = getRepoFidelitySnapshot(input.recoveryFidelity, realCwd);
    if (snapshot === undefined) {
      return false;
    }
    const prefixResult = yield* execute({
      operation,
      cwd: input.cwd,
      args: ["rev-parse", "--show-prefix"],
    });
    const prefix = prefixResult.stdout.replace(/\n$/, "");
    const scope = [".", ...excludedPathspecs(input.excludePaths)];
    const currentHead = yield* resolveHeadCommit(input.cwd);
    const { untrackedPaths, ignoredDirs, ignoredFiles } = yield* collectRepoFidelityStatus({
      operation,
      cwd: input.cwd,
      prefix,
      scope,
      ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
    });
    const rootMatches = yield* verifyRepoFidelity({
      snapshot,
      currentHead,
      currentUntrackedPaths: untrackedPaths,
      currentIgnoredDirs: ignoredDirs,
      currentIgnoredFiles: ignoredFiles,
      requireExactIgnoredSets: true,
      platform: hostPlatform,
    });
    if (!rootMatches) {
      return false;
    }
    if (input.strictSubmodules !== true) {
      return true;
    }
    const { traversal, submodules } = yield* listStrictSubmodules({
      cwd: input.cwd,
      ...(input.excludePaths === undefined ? {} : { excludePaths: input.excludePaths }),
      ...(input.submoduleContextRefs === undefined
        ? {}
        : { checkpointRefs: input.submoduleContextRefs }),
      ...(input.traversal === undefined ? {} : { traversal: input.traversal }),
    });
    if (submodules.length !== snapshot.submoduleRealPaths.size) {
      return false;
    }
    for (const sub of submodules) {
      if (!snapshot.submoduleRealPaths.has(sub.realPath)) {
        return false;
      }
    }
    for (const sub of submodules) {
      const subMatches = yield* verifyRecoveryFidelityWithTraversal({
        cwd: sub.cwd,
        recoveryFidelity: input.recoveryFidelity,
        strictSubmodules: true,
        ...(input.submoduleContextRefs === undefined
          ? {}
          : { submoduleContextRefs: input.submoduleContextRefs }),
        traversal: childSubmoduleTraversal(traversal, sub, submodules),
      });
      if (!subMatches) {
        return false;
      }
    }
    return true;
  });

  const checkpoints: VcsDriver.VcsCheckpointOps = {
    // A kept index that turns out stale costs one more capture, rebuilt as before.
    captureCheckpoint: (input) => captureCheckpointWithTraversal(input),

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
      if (yield* hasPopulatedSubmodules(cwd).pipe(Effect.orElseSucceed(() => true))) return null;
      return head;
    }),

    captureHeadCheckpoint: (input) => captureHeadCheckpointWithTraversal(input),

    hasCheckpointRef: (input) => hasCheckpointRefWithTraversal(input),

    copyCheckpointRef: Effect.fn("GitVcsDriver.checkpoints.copyCheckpointRef")(function* (input) {
      const commit = yield* resolveCheckpointCommit(input.cwd, input.fromCheckpointRef);
      if (commit === null || (yield* listSubmodules(input.cwd)).submodules.length > 0) return false;
      return yield* execute({
        operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
        cwd: input.cwd,
        // An empty old value creates the ref only if it is absent.
        args: [...durableWrite, "update-ref", input.toCheckpointRef, commit, ""],
      }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.flatMap(resolveCheckpointCommit(input.cwd, input.toCheckpointRef), (existing) =>
            existing === null ? Effect.fail(error) : Effect.succeed(true),
          ),
        ),
      );
    }),

    copyCheckpointRefIfUnchanged: (input) => copyCheckpointRefIfUnchangedWithTraversal(input),

    restoreCheckpoint: (input) => restoreCheckpointWithTraversal(input),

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
      const { turnStart, to, capturedAt, startHead, endHead } =
        input.range === undefined
          ? yield* Effect.gen(function* () {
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
              return { turnStart, to: input.toCheckpointRef, capturedAt, startHead, endHead };
            })
          : {
              turnStart: input.range.from,
              to: input.range.to,
              capturedAt: input.range.fromCapturedAt,
              startHead: input.range.startHead,
              endHead: input.range.endHead,
            };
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
            "--no-ext-diff",
          ],
          ...(stdin === undefined ? {} : { stdin }),
          maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          outputMode: "error",
        }).pipe(Effect.map((result) => result.stdout.split("\0")));

      // Refs under `namespace` that contain any of `commits`. Only the oldest commits of the set
      // are passed on, since a ref containing a descendant also contains its ancestors.
      const listRefsContaining = Effect.fn("GitVcsDriver.checkpoints.listRefsContaining")(
        function* (commits: ReadonlySet<string>, namespace: "refs/remotes" | "refs/heads") {
          const roots = (yield* listLines(
            ["rev-list", "--no-walk=unsorted", "--parents", "--stdin"],
            `${[...commits].join("\n")}\n`,
          )).flatMap((line) => {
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
                namespace,
              ],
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

    deleteCheckpointRefs: (input) => deleteCheckpointRefsWithTraversal(input),

    verifyRecoveryFidelity: (input) => verifyRecoveryFidelityWithTraversal(input),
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
