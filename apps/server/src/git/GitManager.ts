import * as Context from "effect/Context";

import * as DateTime from "effect/DateTime";

import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as PubSub from "effect/PubSub";

import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Stream from "effect/Stream";
import {
  GitActionProgressEvent,
  GitCommandError,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  VcsStatusResult,
  type ProjectId,
  type PullRequestDetail,
  type PullRequestRef,
  type ThreadPullRequestKey,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
} from "@t3tools/contracts";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

import * as PullRequestService from "../pullRequest/PullRequestService.ts";

import { GitManagerServiceError } from "@t3tools/contracts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";

import * as LazyResource from "../LazyResource.ts";

export interface GitActionProgressReporter {
  readonly publish: (event: GitActionProgressEvent) => Effect.Effect<void, never>;
}

export interface GitRunStackedActionOptions {
  readonly actionId?: string;
  readonly progressReporter?: GitActionProgressReporter;
  /** Runs right before a feature branch is checked out, after its name is prepared. */
  readonly beforeCheckout?: Effect.Effect<void, GitManagerServiceError>;
}

export interface GitLocalStatusOptions {
  /** Defaults to true. The branch-wide totals cost about half of a local status read. */
  readonly includeBranchChanges?: boolean;
}

export interface GitRemoteStatusOptions extends GitVcsDriver.GitRemoteStatusOptions {
  readonly refreshMissingPullRequest?: boolean;
  /** Details the caller just read without fetching; used instead of reading them again. */
  readonly statusDetails?: GitVcsDriver.GitRemoteStatusDetails;
}

export type GitBranchPullRequest = NonNullable<VcsStatusResult["pr"]> & {
  readonly repositoryKey: string | null;
  readonly updatedAt: string | null;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly headSha?: string | null;
};

/** A push would run hooks nobody approved as they are now. Nothing was pushed. */
export class GitPushHooksUnapprovedError extends Schema.TaggedError<GitPushHooksUnapprovedError>()(
  "GitPushHooksUnapprovedError",
  {
    branch: Schema.String,
    files: Schema.Array(Schema.String),
    commands: Schema.Array(Schema.Struct({ name: Schema.String, command: Schema.String })),
    digest: Schema.String,
  },
) {
  override get message(): string {
    return `Pushing ${this.branch} would run repository hooks that were not approved.`;
  }
}

export interface GitCreatePullRequestResult {
  readonly status: "created" | "opened_existing";
  /** Absent when the host accepted the PR but did not list it back yet. */
  readonly url?: string;
  readonly number?: number;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly title: string;
  /** False when labels were asked for and could not be added; the pull request is open anyway. */
  readonly labelsAdded?: boolean;
  /** Why an open pull request asked for as a draft was not made one. */
  readonly notDrafted?: string;
}

export class GitManager extends Context.Service<
  GitManager,
  {
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    /** Checks out the submodules of a worktree of the repository at `cwd`, as creating it does. */
    readonly updateWorktreeSubmodules: (input: {
      readonly cwd: string;
      readonly worktreePath: string;
    }) => Effect.Effect<void>;
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
      options?: GitLocalStatusOptions,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitRemoteStatusOptions,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    /**
     * refresh queries the host; freshGitState rereads only git state and is required before persisting.
     * A merged or closed answer is confirmed against git state unless confirmTerminal is false;
     * callers that opt out confirm before acting on it.
     */
    readonly branchPullRequest: (
      input: { readonly cwd: string; readonly branch: string },
      options?: {
        readonly refresh?: boolean;
        /** With refresh, also retry a host failure still in its backoff, for user-started work. */
        readonly retryFailure?: boolean;
        readonly freshGitState?: boolean;
        readonly confirmTerminal?: boolean;
        /** Also accept a pull request merged inside a fork when the host searched upstream. */
        readonly includeHeadRepository?: boolean;
      },
    ) => Effect.Effect<GitBranchPullRequest | null, GitManagerServiceError>;
    /** Whether T3 checked this pull request out onto the branch, which ties it to later threads. */
    readonly checkedOutPullRequest: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly url: string;
    }) => Effect.Effect<boolean>;
    /**
     * A pull request's detail, read again when its cached head is one this checkout's own push
     * left behind. A shell `git push` clears no cache, but it moves the remote-tracking ref.
     */
    readonly pullRequestDetail: (input: {
      readonly cwd: string;
      readonly reference: PullRequestRef;
    }) => Effect.Effect<PullRequestDetail, PullRequestService.PullRequestError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
    /** Pushes the checkout's branch when needed, then opens its PR or returns the one already open. */
    readonly createPullRequest: (input: {
      readonly cwd: string;
      /**
       * Opens the PR from this branch's worktree of `cwd`'s repository instead of from `cwd`.
       * Fails when no worktree has the branch checked out.
       */
      readonly headBranch?: string | undefined;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly body: string;
      readonly baseBranch?: string | undefined;
      readonly draft?: boolean | undefined;
      /**
       * Opens it where only people with write access see it. The branch goes to the host's
       * private companion repository and never to the repository itself. Fails on a host
       * without private pull requests.
       */
      readonly private?: boolean | undefined;
      readonly labels?: ReadonlyArray<string> | undefined;
      /**
       * For a caller whose own commands wait for a person: the push runs the repository's hooks
       * only when `approvedDigest` is the digest of what it would run, and otherwise fails with
       * `GitPushHooksUnapprovedError` before pushing. "off", or no hook to run, pushes with none.
       */
      readonly pushHooks?: { readonly approvedDigest: string | null } | "off" | undefined;
    }) => Effect.Effect<
      GitCreatePullRequestResult,
      GitManagerServiceError | GitPushHooksUnapprovedError | GitPullRequestNotOpenedError
    >;
    readonly subscribePullRequestStateChanges: Effect.Effect<
      Stream.Stream<ThreadPullRequestKey>,
      never,
      Scope.Scope
    >;
  }
>()("t3/git/GitManager") {}

interface OpenPrInfo {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
}

export interface PullRequestInfo extends OpenPrInfo, PullRequestHeadRemoteInfo {
  state: "open" | "closed" | "merged";
  isDraft?: boolean;
  closedAt?: string | null;
  mergedAt?: string | null;
  updatedAt: Option.Option<DateTime.Utc>;
  headSha?: string | undefined;
}

export interface PullRequestHeadRemoteInfo {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}

export interface BranchHeadContext {
  localBranch: string;
  headBranch: string;
  headSelectors: ReadonlyArray<string>;
  preferredHeadSelector: string;
  remoteName: string | null;
  headRemoteUrlKey: string | null;
  targetRemoteUrlKey: string | null;
  headRepositoryNameWithOwner: string | null;
  headRepositoryOwnerLogin: string | null;
  isCrossRepository: boolean;
}

export function pullRequestRepositoryKey(value: string): string | null {
  const repositoryUrl = sourceControlDefinitions.parseChangeRequestUrl(value)?.link.repositoryUrl;
  return repositoryUrl === undefined
    ? null
    : sourceControlDefinitions.repositoryKeyFromRemote(repositoryUrl);
}

/** Null when the host did not name the repository the head lives in. */
export function resolveHeadRepositoryNameWithOwner(
  pullRequest: PullRequestHeadRemoteInfo,
): string | null {
  return normalizeOptionalString(pullRequest.headRepositoryNameWithOwner);
}

export function parseRepositoryNameWithOwnerFromRemoteUrl(
  url: string | null,
  provider?: Pick<
    SourceControlProvider.SourceControlProvider["Service"],
    "repositoryNameFromRemoteUrl"
  >,
): string | null {
  const trimmed = url?.trim() ?? "";
  if (trimmed.length === 0) return null;
  return (
    provider?.repositoryNameFromRemoteUrl?.(trimmed) ??
    SourceControlProvider.repositoryPathFromRemoteUrl(trimmed)
  );
}

export function parseRepositoryOwnerLogin(nameWithOwner: string | null): string | null {
  const trimmed = nameWithOwner?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  // The first segment only: a nested path's owner is its top-level group. The full path
  // distinguishes subgroups.
  const [ownerLogin] = trimmed.split("/");
  const normalizedOwnerLogin = ownerLogin?.trim() ?? "";
  return normalizedOwnerLogin.length > 0 ? normalizedOwnerLogin : null;
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOptionalRepositoryNameWithOwner(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  return normalized ? normalized.toLowerCase() : null;
}

function normalizeOptionalOwnerLogin(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  return normalized ? normalized.toLowerCase() : null;
}

interface PullRequestHeadIdentity {
  readonly repositoryNameWithOwner: string | null;
  readonly ownerLogin: string | null;
}

function resolveExpectedHeadIdentity(
  headContext: Pick<BranchHeadContext, "headRepositoryNameWithOwner" | "headRepositoryOwnerLogin">,
): PullRequestHeadIdentity {
  const repositoryNameWithOwner = normalizeOptionalRepositoryNameWithOwner(
    headContext.headRepositoryNameWithOwner,
  );
  return {
    repositoryNameWithOwner,
    ownerLogin:
      normalizeOptionalOwnerLogin(headContext.headRepositoryOwnerLogin) ??
      parseRepositoryOwnerLogin(repositoryNameWithOwner),
  };
}

function resolvePullRequestHeadIdentity(pr: PullRequestInfo): PullRequestHeadIdentity {
  const repositoryNameWithOwner = normalizeOptionalRepositoryNameWithOwner(
    resolveHeadRepositoryNameWithOwner(pr),
  );
  return {
    repositoryNameWithOwner,
    ownerLogin:
      normalizeOptionalOwnerLogin(pr.headRepositoryOwnerLogin) ??
      parseRepositoryOwnerLogin(repositoryNameWithOwner),
  };
}

export function matchesBranchHeadContext(
  pr: PullRequestInfo,
  headContext: Pick<
    BranchHeadContext,
    "headBranch" | "headRepositoryNameWithOwner" | "headRepositoryOwnerLogin" | "isCrossRepository"
  >,
): boolean {
  if (pr.headRefName !== headContext.headBranch) {
    return false;
  }

  const expectedHead = resolveExpectedHeadIdentity(headContext);
  const pullRequestHead = resolvePullRequestHeadIdentity(pr);
  // A same-repo PR's head is the repository the host listed it from; the remote URL may
  // still carry that repository's name from before a rename.
  const isSameRepository = !headContext.isCrossRepository && pr.isCrossRepository === false;

  if (expectedHead.repositoryNameWithOwner) {
    if (pullRequestHead.repositoryNameWithOwner && !isSameRepository) {
      if (expectedHead.repositoryNameWithOwner !== pullRequestHead.repositoryNameWithOwner) {
        return false;
      }
    }
    if (expectedHead.ownerLogin && pullRequestHead.ownerLogin) {
      if (expectedHead.ownerLogin !== pullRequestHead.ownerLogin) {
        return false;
      }
    }
  }

  if (expectedHead.ownerLogin && pullRequestHead.ownerLogin) {
    if (expectedHead.ownerLogin !== pullRequestHead.ownerLogin) {
      return false;
    }
  }

  if (headContext.isCrossRepository) {
    if (pr.isCrossRepository === false) {
      return false;
    }
    if (
      (expectedHead.repositoryNameWithOwner || expectedHead.ownerLogin) &&
      !pullRequestHead.repositoryNameWithOwner &&
      !pullRequestHead.ownerLogin
    ) {
      return false;
    }
    return true;
  }

  if (pr.isCrossRepository === true) {
    if (
      (!expectedHead.repositoryNameWithOwner && !expectedHead.ownerLogin) ||
      (!pullRequestHead.repositoryNameWithOwner && !pullRequestHead.ownerLogin)
    ) {
      return false;
    }
  }

  return true;
}

export class PullRequestStateChanges extends Context.Reference<
  PubSub.PubSub<ThreadPullRequestKey> | undefined
>("t3/git/PullRequestStateChanges", { defaultValue: () => undefined }) {}

export const layer = LazyResource.layer(
  GitManager,
  Effect.gen(function* () {
    const pullRequestStateChanges = yield* PubSub.sliding<ThreadPullRequestKey>(64);
    const { get } = yield* LazyResource.makeLayer(
      GitManager,
      Effect.map(
        Effect.promise(() => import("./GitManagerLive.ts")),
        (live) =>
          live.layer.pipe(
            Layer.provide(Layer.succeed(PullRequestStateChanges, pullRequestStateChanges)),
          ),
      ),
    );
    return GitManager.of({
      updateWorktreeSubmodules: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.updateWorktreeSubmodules(...args));
      }),
      pullRequestDetail: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.pullRequestDetail(...args));
      }),
      createWorktree: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.createWorktree(...args));
      }),
      status: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.status(...args));
      }),
      localStatus: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.localStatus(...args));
      }),
      remoteStatus: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.remoteStatus(...args));
      }),
      branchPullRequest: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.branchPullRequest(...args));
      }),
      checkedOutPullRequest: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.checkedOutPullRequest(...args));
      }),
      invalidateLocalStatus: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.invalidateLocalStatus(...args));
      }),
      invalidateRemoteStatus: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.invalidateRemoteStatus(...args));
      }),
      invalidateStatus: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.invalidateStatus(...args));
      }),
      resolvePullRequest: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.resolvePullRequest(...args));
      }),
      preparePullRequestThread: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.preparePullRequestThread(...args));
      }),
      runStackedAction: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.runStackedAction(...args));
      }),
      createPullRequest: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.createPullRequest(...args));
      }),
      subscribePullRequestStateChanges: PubSub.subscribe(pullRequestStateChanges).pipe(
        Effect.map(Stream.fromSubscription),
      ),
    });
  }),
);

export class GitPullRequestNotOpenedError extends Schema.TaggedError<GitPullRequestNotOpenedError>()(
  "GitPullRequestNotOpenedError",
  {
    cwd: Schema.String,
    branch: Schema.String,
    push: Schema.Literals(["pushed", "already_pushed", "not_needed"]),
    pushedTo: Schema.optional(Schema.String),
    cause: GitManagerServiceError,
  },
) {
  override get message(): string {
    const pushed =
      this.push === "pushed"
        ? `Pushed ${this.branch}${this.pushedTo === undefined ? "" : ` to ${this.pushedTo}`}`
        : this.push === "not_needed"
          ? `${this.branch} needed no push`
          : `${this.branch} was already pushed`;
    return `${pushed}, but could not open the pull request.`;
  }
}
