import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as NodeUtil from "node:util";
import {
  GitActionProgressEvent,
  GitActionProgressPhase,
  GitCommandError,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  GitStackedAction,
  VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  VcsStatusResult,
  ModelSelection,
  type ProjectId,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type PullRequestDetail,
  type PullRequestDiffResult,
  type PullRequestRef,
  SourceControlProviderError,
  type SourceControlWritingStyleSettings,
  type ThreadId,
  type ThreadPullRequestKey,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
} from "@t3tools/contracts";
import {
  hasProjectSettingsOverrides,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import {
  mergeGitStatusParts,
  resolveAutoFeatureBranchName,
  sanitizeBranchFragment,
  sanitizeFeatureBranchName,
} from "@t3tools/shared/git";
import { routineSpan } from "@t3tools/shared/observability";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import {
  type ChangeRequestTerminology,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
} from "@t3tools/source-control-core/shared/definition";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

import {
  GitManagerError,
  GitPullRequestMaterializationError,
  trimAsciiWhitespace,
} from "@t3tools/contracts";
import {
  historicalMessage,
  renderHistory,
  limitCommandOutput,
  selectHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  conventionalCommitsTextGenerationPolicy,
  customTextGenerationPolicy,
  repositoryConventionsTextGenerationPolicy,
} from "../textGeneration/TextGenerationPresets.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import {
  applyCarriedCheckoutChanges,
  readCarriedCheckoutChanges,
} from "../workspace/carryCheckoutChanges.ts";
import * as WorkspaceAccess from "../workspace/WorkspaceAccess.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import type { ProviderChangeRequestActivity } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { createdPullRequestKey } from "./linkCreatedPullRequest.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { extractBranchNameFromRemoteRef } from "./remoteRefs.ts";
import { detachStackFrame } from "./detachStackFrame.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type GitManagerFailureReason, GitManagerServiceError } from "@t3tools/contracts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  isMainWorktreeBase,
  worktreeMainBranchError,
  worktreeMainBranchOnly,
} from "./worktreeBranchPolicy.ts";
import {
  directPullRequestUpstreamConfigKey,
  isNonRepositoryGitStderr,
  isPrivatePullRequestWorktreeBranchName,
} from "../vcs/GitVcsDriverCore.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import type { WithLocalChanges } from "../workspace/workspaceLease.ts";
import type { ChangeRequest, RepositoryIdentity } from "@t3tools/contracts";

export interface GitActionProgressReporter {
  readonly publish: (event: GitActionProgressEvent) => Effect.Effect<void, never>;
}

export interface GitRunStackedActionOptions {
  readonly withLocalChanges?: WithLocalChanges;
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

interface SourceControlTextGenerationSettings {
  readonly language?: GitRunStackedActionInput["language"];
  readonly modelSelection: ModelSelection;
  readonly sessionModelSelection?: ModelSelection | undefined;
  readonly projectId: ProjectId | null;
  readonly style: SourceControlWritingStyleSettings;
}

export interface GitCreateWorktreeOptions extends GitVcsDriver.CreateWorktreeOptions {
  readonly carryChangesFromCwd?: string;
  readonly childWorktree?: boolean;
  readonly projectId?: ProjectId;
}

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

/** The branch reached the remote, so a retry must not read this as a failed push. */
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

const isPushHooksUnapproved = Schema.is(GitVcsDriver.PushHooksUnapprovedError);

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
    readonly listRefs: (
      input: VcsListRefsInput,
    ) => Effect.Effect<VcsListRefsResult, GitCommandError>;
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitCreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    /** Completes a recovered worktree's submodules using the repository's settings. */
    readonly updateWorktreeSubmodules: (input: {
      readonly cwd: string;
      readonly worktreePath: string;
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, GitCommandError>;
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
    /**
     * The pull request whose head the primary remote publishes at this commit, for a checkout
     * that is on no branch. Null when the host publishes no such ref or none is at the commit.
     */
    readonly commitPullRequest: (
      input: {
        readonly cwd: string;
        readonly commit: string;
      },
      options?: { readonly refresh?: boolean },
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
    /** `pullRequestDetail` with the conversation, and the diff when given a cursor, read after it. */
    readonly pullRequestRead: (input: {
      readonly cwd: string;
      readonly reference: PullRequestRef;
      readonly diff: { readonly cursor: string | undefined } | undefined;
    }) => Effect.Effect<
      {
        readonly detail: PullRequestDetail;
        readonly activity: ProviderChangeRequestActivity;
        readonly diff: Option.Option<PullRequestDiffResult>;
      },
      PullRequestService.PullRequestError
    >;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Effect.Effect<
      GitPreparePullRequestThreadResult,
      GitManagerServiceError,
      WorkspaceAccess.WorkspaceAccess
    >;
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
      readonly checkoutOnly?: boolean | undefined;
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

const COMMIT_TIMEOUT_MS = 10 * 60_000;
const MAX_PROGRESS_TEXT_LENGTH = 500;
const SHORT_SHA_LENGTH = 7;
const TOAST_DESCRIPTION_MAX = 72;
const STATUS_RESULT_CACHE_TTL = Duration.seconds(1);
const STATUS_RESULT_CACHE_CAPACITY = 2_048;
const PR_LOOKUP_CACHE_TTL = Duration.seconds(60);
const PR_LOOKUP_NO_OPEN_PR_CACHE_TTL = Duration.minutes(5);
const PR_LOOKUP_FAILURE_BASE_TTL = Duration.seconds(20);
const PR_LOOKUP_FAILURE_MAX_TTL = Duration.minutes(15);

function isSourceControlAuthError(error: unknown): error is SourceControlProviderError {
  return (
    isSourceControlProviderError(error) &&
    /not authenticated|not been authenticated|auth login|no .*credential|signed out|refused the token|unauthorized|invalid token|token.*expired/iu.test(
      error.detail,
    )
  );
}
const PR_LOOKUP_CACHE_CAPACITY = 2_048;
const PR_LOOKUP_GIT_STATE_TTL = Duration.minutes(5);
// Turn end looks up the PR ~0.5 s after local status; older reads are read again.
const LOCAL_STATUS_GIT_READS_HANDOFF_TTL = Duration.seconds(5);
const SETTLED_PR_LOOKUP_RECHECK_INTERVAL = Duration.minutes(15);
const PR_THREAD_CONTEXT_BYTES = 16_000;
const NO_THREAD_CONTEXT = { history: undefined, producedBy: undefined };
const isSourceControlProviderError = Schema.is(SourceControlProviderError);

/**
 * Throttled lookups fail fast, so a flat failure TTL would retry faster than a healthy
 * lookup refreshes. Backing off per branch keeps a 429 from becoming sustained pressure.
 */
function prLookupFailureTtl(consecutiveFailures: number): Duration.Duration {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const backoffMs = Duration.toMillis(PR_LOOKUP_FAILURE_BASE_TTL) * Math.pow(2, exponent);
  return Duration.min(Duration.millis(backoffMs), PR_LOOKUP_FAILURE_MAX_TTL);
}
type StripProgressContext<T> = T extends any ? Omit<T, "actionId" | "cwd" | "action"> : never;
type GitActionProgressPayload = StripProgressContext<GitActionProgressEvent>;
type GitActionProgressEmitter = (event: GitActionProgressPayload) => Effect.Effect<void, never>;

function isNotGitRepositoryError(error: GitCommandError): boolean {
  return isNonRepositoryGitStderr(error.message);
}

function changeRequestHeadRefPattern(headRef: (number: number) => string): string | null {
  const sample = headRef(1);
  const first = sample.indexOf("1");
  if (first === -1 || sample.indexOf("1", first + 1) !== -1) return null;
  const prefix = sample.slice(0, first);
  const suffix = sample.slice(first + 1);
  return headRef(2) === `${prefix}2${suffix}` ? `${prefix}*${suffix}` : null;
}

interface RememberedPrLookupValue {
  readonly readAtMs: number;
  readonly value: string | null;
}

// Inherited by fibers forked inside one lookup (including prLookupCache loaders), so it is
// closed and cleared when the lookup ends and bypassed if invalidateStatus bumps the epoch.
interface SharedPrLookupGitReads {
  open: boolean;
  queriedProvider: boolean;
  readonly freshGitState: boolean;
  readonly useRememberedGitState: boolean;
  readonly cwd: string;
  readonly epoch: number;
  remotes: ReadonlyArray<string> | undefined;
  readonly configValues: Map<string, RememberedPrLookupValue>;
  readonly remoteUrls: Map<string, RememberedPrLookupValue>;
  readonly remoteTrackingRemotesByBranch: Map<string, ReadonlyArray<string>>;
}

const prLookupGitReads = Context.Reference<SharedPrLookupGitReads | null>(
  "t3/GitManager/prLookupGitReads",
  { defaultValue: () => null },
);

const bypassBranchPullRequestCache = Context.Reference<boolean>(
  "t3/GitManager/bypassBranchPullRequestCache",
  { defaultValue: () => false },
);

function parseRemoteNames(stdout: string): ReadonlyArray<string> {
  return stdout
    .split("\n")
    .map(trimAsciiWhitespace)
    .filter((name) => name.length > 0);
}

const BRANCH_REMOTE_OR_MERGE_CONFIG_KEY_PATTERN = /^branch\..+\.(?:remote|merge)$/;

function isBranchRemoteOrMergeConfigKey(key: string): boolean {
  return BRANCH_REMOTE_OR_MERGE_CONFIG_KEY_PATTERN.test(key);
}

function findBranchRemoteConfigValue(stdout: string, key: string): string | null {
  let value: string | null = null;
  for (const entry of stdout.split("\0")) {
    if (entry.length === 0) continue;
    const newlineIndex = entry.indexOf("\n");
    const entryKey = newlineIndex === -1 ? entry : entry.slice(0, newlineIndex);
    if (entryKey !== key) continue;
    const trimmed = newlineIndex === -1 ? "" : trimAsciiWhitespace(entry.slice(newlineIndex + 1));
    value = trimmed.length > 0 ? trimmed : null;
  }
  return value;
}

function findRefLine(raw: string, refName: string): string | null {
  if (raw.length === 0) return null;
  const prefix = `${refName}\u0000`;
  let lineStart: number;
  if (raw.startsWith(prefix)) {
    lineStart = 0;
  } else {
    const start = raw.indexOf(`\n${prefix}`);
    if (start === -1) return null;
    lineStart = start + 1;
  }
  const lineEnd = raw.indexOf("\n", lineStart);
  return lineEnd === -1 ? raw.slice(lineStart) : raw.slice(lineStart, lineEnd);
}

function findRefOid(raw: string, refName: string): string | undefined {
  const line = findRefLine(raw, refName);
  if (line === null) return undefined;
  const oid = line.slice(refName.length + 1);
  return oid.length > 0 ? oid : undefined;
}

// Git fetches from the first configured URL; from Git 2.46 an empty value clears the ones before it.
function configuredFetchUrl(urls: readonly string[], emptyResets: boolean): string | null {
  const start = emptyResets ? urls.lastIndexOf("") + 1 : 0;
  return urls[start]?.split("\n", 1)[0]?.trim() || null;
}

const gitResetsRemoteUrls = (versionOutput: string): boolean => {
  const match = /^git version (\d+)\.(\d+)/.exec(versionOutput);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2]) >= 46);
};

interface OpenPrInfo {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
}

interface PullRequestInfo extends OpenPrInfo, PullRequestHeadRemoteInfo {
  state: "open" | "closed" | "merged";
  isDraft?: boolean;
  closedAt?: string | null;
  mergedAt?: string | null;
  updatedAt: Option.Option<DateTime.Utc>;
  headSha?: string | undefined;
}

const CachedBranchPullRequest = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  baseRefName: Schema.String,
  headRefName: Schema.String,
  state: Schema.Literals(["open", "closed", "merged"]),
  isDraft: Schema.optional(Schema.Boolean),
  closedAt: Schema.optional(Schema.NullOr(Schema.String)),
  mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: Schema.NullOr(Schema.String),
  headSha: Schema.optional(Schema.String),
  isCrossRepository: Schema.optional(Schema.Boolean),
  headRepositoryNameWithOwner: Schema.optional(Schema.NullOr(Schema.String)),
  headRepositoryOwnerLogin: Schema.optional(Schema.NullOr(Schema.String)),
});
type CachedBranchPullRequest = typeof CachedBranchPullRequest.Type;
const encodeCachedBranchPullRequest = Schema.encodeEffect(
  Schema.fromJsonString(CachedBranchPullRequest),
);
const decodeCachedBranchPullRequest = Schema.decodeEffect(
  Schema.fromJsonString(CachedBranchPullRequest),
);

const cachedBranchPullRequestFields = (pr: PullRequestInfo) => ({
  number: pr.number,
  title: pr.title,
  url: pr.url,
  baseRefName: pr.baseRefName,
  headRefName: pr.headRefName,
  state: pr.state,
  ...(pr.isDraft === undefined ? {} : { isDraft: pr.isDraft }),
  ...(pr.closedAt === undefined ? {} : { closedAt: pr.closedAt }),
  ...(pr.mergedAt === undefined ? {} : { mergedAt: pr.mergedAt }),
  updatedAt: Option.match(pr.updatedAt, {
    onNone: () => null,
    onSome: (at) => DateTime.formatIso(at),
  }),
  ...(pr.headSha === undefined ? {} : { headSha: pr.headSha }),
  ...(pr.isCrossRepository === undefined ? {} : { isCrossRepository: pr.isCrossRepository }),
  ...(pr.headRepositoryNameWithOwner === undefined
    ? {}
    : { headRepositoryNameWithOwner: pr.headRepositoryNameWithOwner }),
  ...(pr.headRepositoryOwnerLogin === undefined
    ? {}
    : { headRepositoryOwnerLogin: pr.headRepositoryOwnerLogin }),
});

const pullRequestInfoFromCached = (value: CachedBranchPullRequest): PullRequestInfo => ({
  number: value.number,
  title: value.title,
  url: value.url,
  baseRefName: value.baseRefName,
  headRefName: value.headRefName,
  state: value.state,
  ...(value.isDraft === undefined ? {} : { isDraft: value.isDraft }),
  ...(value.closedAt === undefined ? {} : { closedAt: value.closedAt }),
  ...(value.mergedAt === undefined ? {} : { mergedAt: value.mergedAt }),
  updatedAt: value.updatedAt === null ? Option.none() : DateTime.make(value.updatedAt),
  ...(value.headSha === undefined ? {} : { headSha: value.headSha }),
  ...(value.isCrossRepository === undefined ? {} : { isCrossRepository: value.isCrossRepository }),
  ...(value.headRepositoryNameWithOwner === undefined
    ? {}
    : { headRepositoryNameWithOwner: value.headRepositoryNameWithOwner }),
  ...(value.headRepositoryOwnerLogin === undefined
    ? {}
    : { headRepositoryOwnerLogin: value.headRepositoryOwnerLogin }),
});

const meituanBranchRepositoryKey = (headContext: BranchHeadContext): string | null => {
  const remoteKey = headContext.headRemoteUrlKey ?? headContext.targetRemoteUrlKey;
  if (remoteKey !== null) {
    const repository = (remoteKey.split("\u0000").at(-1) ?? remoteKey).toLowerCase();
    if (repository.startsWith("git.sankuai.com/")) return repository;
  }
  const name = headContext.headRepositoryNameWithOwner;
  if (name === null) return null;
  const raw = name
    .trim()
    .toLowerCase()
    .replace(/\.git$/u, "");
  const candidate = raw.startsWith("git.sankuai.com/") ? raw : `git.sankuai.com/${raw}`;
  const canonical = sourceControlDefinitions.canonicalRepositoryKey(candidate);
  return canonical.startsWith("git.sankuai.com/") ? canonical : null;
};

const pullRequestUpdatedAtDescOrder: Order.Order<PullRequestInfo> = Order.mapInput(
  Order.flip(Option.makeOrder(DateTime.Order)),
  (pullRequest) => pullRequest.updatedAt,
);

interface ResolvedPullRequest {
  number: number;
  title: string;
  url: string;
  baseBranch: string;
  headBranch: string;
  state: "open" | "closed" | "merged";
}

interface PullRequestHeadRemoteInfo {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}

interface BranchHeadContext {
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
  const link = sourceControlDefinitions.parseChangeRequestUrl(value)?.link;
  return link
    ? sourceControlDefinitions.canonicalRepositoryKey(
        `${link.authority ?? link.host}/${link.repository}`,
      )
    : null;
}

export function branchPullRequestMatchesRepository(
  pullRequest: GitBranchPullRequest,
  identity?: RepositoryIdentity | null,
): boolean {
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(pullRequest.url);
  if (parsed === null || identity == null || parsed.definition.kind !== identity.provider) {
    return false;
  }
  const host = sourceControlDefinitions.changeRequestHost(identity, identity.provider);
  const linkHost = parsed.link.authority ?? parsed.link.host;
  const repository = sourceControlDefinitions.canonicalRepositoryKey;
  const path = identity.displayName ?? identity.canonicalKey.split("/").slice(1).join("/");
  if (repository(`${linkHost}/${parsed.link.repository}`) !== repository(`${host}/${path}`)) {
    return false;
  }
  const remote = URL.parse(identity.locator.remoteUrl);
  if (
    identity.provider === "gitlab" &&
    (remote?.protocol === "http:" || remote?.protocol === "https:")
  ) {
    return URL.parse(parsed.link.repositoryUrl)?.origin === remote.origin;
  }
  return true;
}

function branchLookupRemoteKey(remoteUrl: string): string | null {
  const repository = sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl);
  if (repository === null) return null;
  const url = URL.parse(remoteUrl);
  return url?.protocol === "http:" || url?.protocol === "https:"
    ? `${url.origin}\0${repository}`
    : repository;
}

/** Null when the host did not name the repository the head lives in. */
function resolveHeadRepositoryNameWithOwner(pullRequest: PullRequestHeadRemoteInfo): string | null {
  return normalizeOptionalString(pullRequest.headRepositoryNameWithOwner);
}

function isPullRequestWorktreeLocalBranchName(branch: string): boolean {
  return /^t3code[/-]pr-\d+[/-]/u.test(branch) || isPrivatePullRequestWorktreeBranchName(branch);
}

const isCommitSha = (value: string) => /^[0-9a-f]{7,64}$/i.test(value);

function resolvePullRequestWorktreeLocalBranchName(
  pullRequest: ResolvedPullRequest,
  localBranches: ReadonlySet<string>,
  stem: string,
): string {
  const sanitizedHeadBranch = sanitizeBranchFragment(pullRequest.headBranch).trim();
  const suffix = sanitizedHeadBranch.length > 0 ? sanitizedHeadBranch : "head";
  // Git cannot create a ref whose path is a parent or child of an existing one (`t3code` blocks `t3code/...`).
  const isCreatable = (name: string) =>
    !name
      .split("/")
      .slice(0, -1)
      .some((_, index, segments) => localBranches.has(segments.slice(0, index + 1).join("/"))) &&
    ![...localBranches].some((branch) => branch.startsWith(`${name}/`));
  const preferred = `t3code/${stem}/${suffix}`;
  if (isCreatable(preferred)) {
    return preferred;
  }
  const flat = `t3code-${stem}-${suffix.replaceAll("/", "-")}`;
  for (let attempt = 1; ; attempt++) {
    const candidate = attempt === 1 ? flat : `${flat}-${attempt}`;
    if (isCreatable(candidate)) {
      return candidate;
    }
  }
}

function parseRepositoryNameWithOwnerFromRemoteUrl(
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

function parseRepositoryOwnerLogin(nameWithOwner: string | null): string | null {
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

function toPullRequestInfo(summary: ChangeRequest): PullRequestInfo {
  return {
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    ...(summary.headSha !== undefined ? { headSha: summary.headSha } : {}),
    state: summary.state ?? "open",
    ...(summary.isDraft === true ? { isDraft: true } : {}),
    closedAt: summary.closedAt ?? null,
    mergedAt: summary.mergedAt ?? null,
    updatedAt: summary.updatedAt,
    ...(summary.isCrossRepository !== undefined
      ? { isCrossRepository: summary.isCrossRepository }
      : {}),
    ...(summary.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: summary.headRepositoryNameWithOwner }
      : {}),
    ...(summary.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: summary.headRepositoryOwnerLogin }
      : {}),
  };
}

function limitContext(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n\n[truncated]`;
}

function shortenSha(sha: string | undefined): string | null {
  if (!sha) return null;
  return sha.slice(0, SHORT_SHA_LENGTH);
}

const textGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Cut at a grapheme boundary: never a mark off its letter, half a flag or a joined emoji.
function cutText(value: string, end: number): string {
  const boundaries = [0];
  for (const { index, segment } of textGraphemes.segment(value)) {
    if (index + segment.length > end) break;
    boundaries.push(index + segment.length);
  }
  // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
  let cut = boundaries.pop() ?? 0;
  while (cut > 0 && /^\p{M}/u.test(value.slice(cut, cut + 2))) {
    cut = boundaries.pop() ?? 0;
  }
  return value.slice(0, cut);
}

function truncateText(
  value: string | undefined,
  maxLength = TOAST_DESCRIPTION_MAX,
): string | undefined {
  if (!value) return undefined;
  if (value.length <= maxLength) return value;
  if (maxLength <= 3) return "...".slice(0, maxLength);
  return `${cutText(value, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function withDescription(title: string, description: string | undefined) {
  return description ? { title, description } : { title };
}

const COMMIT_INDEX_SYNC_FAILED_DESCRIPTION =
  "Git could not update its index after the commit. Check git status before your next commit.";

function summarizeGitActionResult(
  result: Pick<GitRunStackedActionResult, "commit" | "push" | "pr">,
  terms: ChangeRequestTerminology,
): {
  title: string;
  description?: string;
} {
  if (result.pr.status === "created" || result.pr.status === "opened_existing") {
    const prNumber = result.pr.number ? ` #${result.pr.number}` : "";
    const title = `${result.pr.status === "created" ? "Created" : "Opened"} ${terms.shortLabel}${prNumber}`;
    return withDescription(title, truncateText(result.pr.title));
  }

  if (result.push.status === "pushed") {
    const shortSha = shortenSha(result.commit.commitSha);
    const branch = result.push.upstreamBranch ?? result.push.branch;
    const pushedCommitPart = shortSha ? ` ${shortSha}` : "";
    const branchPart = branch ? ` to ${branch}` : "";
    return withDescription(
      `Pushed${pushedCommitPart}${branchPart}`,
      truncateText(result.commit.subject),
    );
  }

  if (result.commit.status === "created") {
    const shortSha = shortenSha(result.commit.commitSha);
    const title = shortSha ? `Committed ${shortSha}` : "Committed changes";
    return withDescription(title, truncateText(result.commit.subject));
  }

  return { title: "Done" };
}

// A backstop for models that ignore the preset's lowercase instruction; acronyms and names like GitHub are left alone.
const CONVENTIONAL_CAPITALIZED_DESCRIPTION =
  /^([a-z]+(?:\([^)\n]*\))?!?: )([A-Z][a-z]*)(?![A-Za-z0-9])/;

function sanitizeCommitMessage(
  generated: {
    subject: string;
    body: string;
    branch?: string | undefined;
  },
  conventionalCommits: boolean,
): {
  subject: string;
  body: string;
  branch?: string | undefined;
} {
  const rawSubject = generated.subject.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  const trimmedSubject = rawSubject.replace(/[.]+$/g, "").trim();
  const subject = conventionalCommits
    ? trimmedSubject.replace(
        CONVENTIONAL_CAPITALIZED_DESCRIPTION,
        (_, prefix: string, word: string) => prefix + word.toLowerCase(),
      )
    : trimmedSubject;
  const safeSubject =
    subject
      .slice(0, 72)
      .replace(/[\uD800-\uDBFF]$/u, "")
      .trimEnd() || "Update project files";
  return {
    subject: safeSubject,
    body: generated.body.trim(),
    ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
  };
}

function sanitizeProgressText(value: string): string | null {
  // Hooks often colour their output; the progress line shows plain text.
  const trimmed = NodeUtil.stripVTControlCharacters(value).trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length <= MAX_PROGRESS_TEXT_LENGTH) {
    return trimmed;
  }
  return cutText(trimmed, MAX_PROGRESS_TEXT_LENGTH).trimEnd();
}

interface CommitAndBranchSuggestion {
  subject: string;
  body: string;
  branch?: string | undefined;
  commitMessage: string;
}

function isCommitAction(
  action: GitStackedAction,
): action is "commit" | "commit_push" | "commit_push_pr" {
  return action === "commit" || action === "commit_push" || action === "commit_push_pr";
}

function formatCommitMessage(subject: string, body: string): string {
  const trimmedBody = body.trim();
  if (trimmedBody.length === 0) {
    return subject;
  }
  return `${subject}\n\n${trimmedBody}`;
}

function parseCustomCommitMessage(raw: string): { subject: string; body: string } | null {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return null;
  }

  const [firstLine, ...rest] = normalized.split("\n");
  const subject = firstLine?.trim() ?? "";
  if (subject.length === 0) {
    return null;
  }

  return {
    subject,
    // Drop blank lines around the body, but keep its first line's indentation (indented code).
    body: rest
      .join("\n")
      .replace(/^(?:[ \t]*\n)+/, "")
      .trimEnd(),
  };
}

// A branch remote of "." tracks another local branch, which no change request can have as its head.
function publishedRemoteName(branchRemote: string | null): string | null {
  return branchRemote === "." ? null : branchRemote;
}

function headBranchProbe(
  provider: SourceControlProvider.SourceControlProvider["Service"],
  headSelectors: ReadonlyArray<string>,
  state: "open" | "all",
  ownerHeadSelector?: string,
) {
  return (
    provider.headBranchProbe?.({ headSelectors, state, ownerHeadSelector }) ?? {
      headSelectors,
      limit: state === "open" ? 1 : 20,
    }
  );
}

function appendUnique(values: string[], next: string | null | undefined): void {
  const trimmed = next?.trim() ?? "";
  if (trimmed.length === 0 || values.includes(trimmed)) {
    return;
  }
  values.push(trimmed);
}

function toStatusPr(pr: PullRequestInfo): {
  number: number;
  title: string;
  url: string;
  baseRef: string;
  headRef: string;
  state: "open" | "closed" | "merged";
  isDraft?: boolean;
  updatedAt: string | null;
} {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    baseRef: pr.baseRefName,
    headRef: pr.headRefName,
    state: pr.state,
    ...(pr.isDraft === true ? { isDraft: true } : {}),
    updatedAt: Option.match(pr.updatedAt, {
      onNone: () => null,
      onSome: (updatedAt) => DateTime.formatIso(updatedAt),
    }),
  };
}

function normalizePullRequestReference(reference: string): string {
  const trimmed = reference.trim();
  const hashNumber = /^#(\d+)$/.exec(trimmed);
  return hashNumber?.[1] ?? trimmed;
}

function toResolvedPullRequest(pr: {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
  state?: "open" | "closed" | "merged";
}): ResolvedPullRequest {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    baseBranch: pr.baseRefName,
    headBranch: pr.headRefName,
    state: pr.state ?? "open",
  };
}

function shouldPreferSshRemote(url: string | null): boolean {
  if (!url) return false;
  return isSshRemoteUrl(url);
}

function toPullRequestHeadRemoteInfo(pr: {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}): PullRequestHeadRemoteInfo {
  return {
    ...(pr.isCrossRepository !== undefined ? { isCrossRepository: pr.isCrossRepository } : {}),
    ...(pr.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: pr.headRepositoryNameWithOwner }
      : {}),
    ...(pr.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: pr.headRepositoryOwnerLogin }
      : {}),
  };
}

export const make = Effect.gen(function* () {
  const gitCore = yield* GitVcsDriver.GitVcsDriver;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projectSetupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const meituanCache = yield* Effect.serviceOption(
    MeituanExternalStatusCache.MeituanExternalStatusCache,
  );

  const sourceControlProvider = (cwd: string) => sourceControlProviders.resolve({ cwd });
  // A pull request URL on a forge's own public host (a TanStack Source PR in a checkout whose
  // origin is GitHub) is read by that forge, not the one the checkout's remotes name.
  const changeRequestProvider = Effect.fn("GitManager.changeRequestProvider")(function* (
    cwd: string,
    reference: string,
  ) {
    const parsed = sourceControlDefinitions.parseChangeRequestUrl(reference);
    const provider = yield* sourceControlProvider(cwd);
    return parsed !== null &&
      parsed.definition.kind !== provider.kind &&
      parsed.definition.publicHost === parsed.link.host
      ? yield* sourceControlProviders.get(parsed.definition.kind)
      : provider;
  });
  let emptyRemoteUrlResets: boolean | undefined;
  const fetchUrlFrom = Effect.fn("GitManager.fetchUrlFrom")(function* (
    cwd: string,
    urls: readonly string[],
  ) {
    if (!urls.includes("")) return configuredFetchUrl(urls, false);
    if (emptyRemoteUrlResets === undefined) {
      const version = yield* gitCore
        .execute({ operation: "GitManager.gitVersion", cwd, args: ["version"] })
        .pipe(Effect.option);
      if (Option.isNone(version)) return configuredFetchUrl(urls, false);
      emptyRemoteUrlResets = gitResetsRemoteUrls(version.value.stdout);
    }
    return configuredFetchUrl(urls, emptyRemoteUrlResets);
  });
  const readRemoteUrl = (cwd: string, remoteName: string) =>
    gitCore
      .execute({
        operation: "GitManager.readRemoteUrl",
        cwd,
        args: ["config", "-z", "--get-all", `remote.${remoteName}.url`],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(
        Effect.flatMap((result) =>
          result.stdoutTruncated
            ? Effect.succeed(null)
            : fetchUrlFrom(cwd, result.stdout.split("\0").slice(0, -1)),
        ),
      );
  const changeRequestTermsFor = Effect.fn("GitManager.changeRequestTermsFor")(function* (
    cwd: string,
  ) {
    return yield* sourceControlProvider(cwd).pipe(
      Effect.map((provider) => sourceControlDefinitions.get(provider.kind).changeRequest),
      Effect.orElseSucceed(() => UNKNOWN_SOURCE_CONTROL_CLIENT.changeRequest),
    );
  });
  const serverSettingsService = yield* ServerSettings.ServerSettingsService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectSettingsFor = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly threadId?: ThreadId | undefined;
    readonly projectId?: ProjectId | undefined;
  }) {
    const settings = yield* serverSettingsService.getSettings;
    if (!hasProjectSettingsOverrides(settings))
      return { settings, projectId: null as ProjectId | null };
    const threadProjectId =
      input.threadId === undefined
        ? null
        : yield* threads.getThreadShell(input.threadId).pipe(
            Effect.map((thread) => thread?.projectId ?? null),
            Effect.orElseSucceed(() => null),
          );
    const projectId =
      threadProjectId ??
      input.projectId ??
      (yield* projects.findActiveByWorkspaceRoot(input.cwd, { onAmbiguous: "none" }).pipe(
        Effect.map((project) => Option.getOrNull(project)?.projectId ?? null),
        Effect.orElseSucceed(() => null),
      ));
    return { settings: resolveProjectSettings(settings, projectId).settings, projectId };
  });
  const readThreadContext = Effect.fnUntraced(
    function* (threadId: ThreadId | undefined) {
      if (threadId === undefined) return NO_THREAD_CONTEXT;
      const { thread, runs, visibleTurnItems } = yield* threads.getThreadProjection(threadId);
      const selected = selectHistory({
        messages: visibleTurnItems.flatMap(
          ({ item }) => historicalMessage(limitCommandOutput(item)) ?? [],
        ),
        coverage: "Digest of the thread that made this change, oldest first.",
        budget: PR_THREAD_CONTEXT_BYTES,
      });
      // A thread can switch models mid-way, and a fork inherits its ancestors' history; credit
      // every model behind a turn still visible here. Ancestor runs are best-effort.
      const visibleRunIds = new Set(visibleTurnItems.flatMap(({ item }) => item.runId ?? []));
      const ancestorRuns = yield* Effect.forEach(
        new Set(
          visibleTurnItems.flatMap(({ item }) => (item.threadId === threadId ? [] : item.threadId)),
        ),
        (ancestorId) =>
          threads.getThreadRecords(ancestorId, ["runs"]).pipe(
            Effect.map((records) => records.runs),
            Effect.orElseSucceed(() => []),
          ),
      );
      // Visibility already hides local rollbacks; an ancestor's later rollback leaves the fork's
      // inherited work in place. A queued run shows its message before it starts.
      const runSelections = [...runs, ...ancestorRuns.flat()]
        .filter((run) => visibleRunIds.has(run.id) && run.startedAt !== null)
        .map((run) => run.modelSelection);
      const providers = yield* providerRegistry.getProviders;
      const producedBy = Arr.dedupeWith(
        (runSelections.length > 0 ? runSelections : [thread.modelSelection]).map(
          ({ instanceId, model }) => {
            // The instance's displayName is a user label (often an account), not the harness.
            // Default instances are named after their driver; a removed custom one names nothing.
            const harness =
              PROVIDER_DISPLAY_NAMES[
                providers.find((provider) => provider.instanceId === instanceId)?.driver ??
                  ProviderDriverKind.make(instanceId)
              ];
            return harness === undefined ? { model } : { model, harness };
          },
        ),
        (left, right) => left.model === right.model && left.harness === right.harness,
      );
      return {
        producedBy,
        history:
          selected.messages.length === 0
            ? undefined
            : renderHistory(selected.messages, selected.context),
      };
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.logWarning("GitManager.readThreadContext failed", {
            threadId,
            errorTag: error._tag,
          }).pipe(Effect.as(NO_THREAD_CONTEXT)),
        ),
      ),
  );
  // Hands the base T3 recorded for a branch to the host, whose own tools may keep it elsewhere.
  // Best-effort: nothing T3 does reads it back from there.
  const shareBranchBase = Effect.fn("GitManager.shareBranchBase")(function* (
    cwd: string,
    branch: string,
  ) {
    const baseBranch = yield* gitCore
      .readBranchBase(cwd, branch)
      .pipe(Effect.orElseSucceed(() => null));
    if (baseBranch === null) return;
    const provider = yield* sourceControlProvider(cwd).pipe(Effect.orElseSucceed(() => null));
    yield* provider?.recordBranchBase?.({ cwd, branch, baseBranch }) ?? Effect.void;
  });
  // Publishing a branch that tracks its base records that base first, even when the push then
  // fails, so the host hears of it after every successful push rather than the first attempt.
  const pushCurrentBranch = Effect.fn("GitManager.pushCurrentBranch")(function* (
    cwd: string,
    branch: string | null,
    expectedBranch?: string,
  ) {
    const result = yield* gitCore.pushCurrentBranch(cwd, branch, { expectedBranch });
    if (result.status === "pushed" && result.branch) {
      yield* shareBranchBase(cwd, result.branch);
    }
    return result;
  });
  /**
   * Before a push's first side effect: a caller that needs approval learns which hooks to ask
   * about. The driver reads them again as it starts the push, so this is only the early answer.
   */
  const requireApprovedPushHooks = Effect.fn("GitManager.requireApprovedPushHooks")(function* (
    cwd: string,
    branch: string,
  ) {
    const policy = yield* GitVcsDriver.RepositoryHooks;
    if (policy._tag !== "approved-push") return;
    const hooks = yield* gitCore.pushHooks(cwd).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "createPullRequest",
            cwd,
            reason: "push-hooks-unreadable",
            detail: "Could not read the repository's push hooks. Nothing was pushed.",
            cause,
          }),
      ),
    );
    if (hooks !== null && hooks.digest !== policy.digest) {
      return yield* new GitPushHooksUnapprovedError({ branch, ...hooks });
    }
  });
  /** The driver's refusal to start a push whose hooks changed, as the caller's cue to ask again. */
  const pushHooksUnapproved = (branch: string, cause: GitCommandError) =>
    isPushHooksUnapproved(cause.cause)
      ? new GitPushHooksUnapprovedError({
          branch,
          files: cause.cause.files,
          commands: cause.cause.commands,
          digest: cause.cause.digest,
        })
      : undefined;
  const createPrNeedsPush = Effect.fn("GitManager.createPrNeedsPush")(function* (
    cwd: string,
    status: {
      readonly branch: string | null;
      readonly hasUpstream: boolean;
      readonly aheadCount: number;
    },
  ) {
    if (!status.branch) return false;
    if (!status.hasUpstream || status.aheadCount > 0) return true;
    // A current upstream says nothing about a separate push remote, which may lack HEAD.
    const target = yield* gitCore
      .resolvePushTarget(cwd, { branch: status.branch, hasUpstream: true })
      .pipe(Effect.orElseSucceed(() => null));
    return target?.viaPushRemote === true;
  });
  const readWorktreeCreationSettings = serverSettingsService.getSettings.pipe(
    Effect.map((settings) => ({
      worktreesDirectory: settings.worktreesDirectory,
      fastCheckout: settings.fastWorktreeCheckout,
    })),
    Effect.orElseSucceed(() => ({ worktreesDirectory: "" })),
  );
  // Turning fast checkout off deletes its cache right away, not at the next worktree.
  yield* serverSettingsService.streamChanges.pipe(
    Stream.map((settings) => settings.fastWorktreeCheckout),
    Stream.changes,
    Stream.filter((enabled) => !enabled),
    Stream.runForEach(() => gitCore.clearWorktreeCheckoutCache),
    Effect.forkScoped,
  );
  const createWorktree: GitManager["Service"]["createWorktree"] = Effect.fn(
    "GitManager.createWorktree",
  )(
    function* (input, options) {
      const { settings } = yield* projectSettingsFor({
        cwd: input.cwd,
        projectId: options?.projectId,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "GitManager.createWorktree",
              command: "git worktree add",
              cwd: input.cwd,
              detail: "Unable to read the worktree creation policy.",
              cause,
            }),
        ),
      );
      if (
        input.newRefName &&
        worktreeMainBranchOnly(settings, options?.childWorktree) &&
        options?.carryChangesFromCwd === undefined
      ) {
        const base = input.baseRefName ?? input.refName;
        const [start, baseCommit] = yield* Effect.all([
          gitCore.resolveCommit({ cwd: input.cwd, revision: input.refName }),
          gitCore.resolveCommit({ cwd: input.cwd, revision: base }),
        ]);
        const allowed = yield* isMainWorktreeBase(gitCore, input.cwd, base, options?.childWorktree);
        if (!allowed || start.commitSha !== baseCommit.commitSha) {
          return yield* new GitCommandError({
            operation: "GitManager.createWorktree",
            command: "git worktree add",
            cwd: input.cwd,
            detail: worktreeMainBranchError(options?.childWorktree),
          });
        }
      }
      const carriedChanges =
        options?.carryChangesFromCwd === undefined
          ? null
          : yield* gitCore
              .resolveCommit({ cwd: options.carryChangesFromCwd, revision: input.refName })
              .pipe(
                Effect.flatMap(({ commitSha }) =>
                  readCarriedCheckoutChanges({
                    git: gitCore,
                    fs: fileSystem,
                    sourceCwd: options.carryChangesFromCwd!,
                    commit: commitSha,
                  }),
                ),
              );
      const submodules =
        options?.submodules !== undefined ? options.submodules : settings.worktreeSubmodules;
      const result = yield* gitCore.createWorktree(input, {
        ...(yield* readWorktreeCreationSettings),
        ...options,
        submodules,
        ...(carriedChanges !== null ? { refreshIndexBeforeReturning: true } : {}),
      });
      if (carriedChanges !== null) {
        yield* applyCarriedCheckoutChanges({
          git: gitCore,
          fs: fileSystem,
          path,
          targetCheckoutRoot: result.worktree.path,
          changes: carriedChanges,
        }).pipe(
          Effect.onError(() =>
            gitCore
              .removeWorktree({ cwd: input.cwd, path: result.worktree.path, force: true })
              .pipe(
                Effect.andThen(
                  input.newRefName
                    ? gitCore
                        .deleteLocalBranch({
                          cwd: input.cwd,
                          refName: result.worktree.refName,
                          force: true,
                        })
                        .pipe(Effect.ignore)
                    : Effect.void,
                ),
                Effect.ignore,
              ),
          ),
        );
      }
      if (input.newRefName && input.baseRefName) {
        yield* shareBranchBase(input.cwd, result.worktree.refName);
      }
      return result;
    },
    (effect, input) => Effect.scoped(withWorkspaceLease(input.cwd, effect)),
  );

  const updateWorktreeSubmodules: GitManager["Service"]["updateWorktreeSubmodules"] = Effect.fn(
    "GitManager.updateWorktreeSubmodules",
  )(function* (input) {
    const submodules = yield* projectSettingsFor(input).pipe(
      Effect.map(({ settings }) => settings.worktreeSubmodules),
      Effect.orElseSucceed(() => null),
    );
    yield* gitCore.updateWorktreeSubmodules(input.worktreePath, {
      submodules,
      failOnSubmoduleError: true,
    });
  });

  const readRepositoryInstructions = Effect.fn("GitManager.readRepositoryInstructions")(
    function* (cwd: string, fileName: string) {
      const root = yield* fileSystem.realPath(cwd);
      const instructionPath = yield* fileSystem.realPath(path.join(root, fileName));
      const relative = path.relative(root, instructionPath);
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
        return "";
      }
      const info = yield* fileSystem.stat(instructionPath);
      if (info.type !== "File" || info.size > ByteSize.bytes(20_000)) {
        return "";
      }
      return (yield* fileSystem.readFileString(instructionPath)).trim();
    },
    Effect.orElseSucceed(() => ""),
  );

  const readRecentCommitSubjects = (cwd: string) =>
    gitCore
      .execute({
        operation: "GitManager.readRecentCommitSubjects",
        cwd,
        args: [
          "log",
          "-n",
          "20",
          "--no-merges",
          "--no-show-signature",
          "--encoding=UTF-8",
          "--pretty=format:%s",
        ],
      })
      .pipe(
        Effect.map((result) =>
          result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        ),
        Effect.orElseSucceed(() => []),
      );

  const resolveStylePolicy = Effect.fn("GitManager.resolveStylePolicy")(
    function* (cwd: string, settings: SourceControlTextGenerationSettings) {
      switch (settings.style.mode) {
        case "conventional_commits":
          return conventionalCommitsTextGenerationPolicy;
        case "custom":
          return customTextGenerationPolicy(
            settings.style.customInstructions
              ? {
                  commitInstructions: settings.style.customInstructions,
                  changeRequestInstructions: settings.style.customInstructions,
                }
              : {},
          );
        case "repo_conventions": {
          const subjects = yield* readRecentCommitSubjects(cwd);
          const agentInstructions = yield* readRepositoryInstructions(cwd, "AGENTS.md");
          const isClaudeWriter =
            settings.modelSelection.instanceId === "claudeAgent" ||
            (yield* providerRegistry.getProviders).some(
              (provider) =>
                provider.instanceId === settings.modelSelection.instanceId &&
                provider.driver === "claudeAgent",
            );
          const claudeInstructions = isClaudeWriter
            ? yield* readRepositoryInstructions(cwd, "CLAUDE.md")
            : "";
          const examples = [
            ...(subjects.length > 0
              ? [["Recent commit subjects from this repository:", ...subjects].join("\n")]
              : []),
            ...(agentInstructions ? [`Local AGENTS.md:\n${agentInstructions}`] : []),
            // CLAUDE.md is often a symlink or copy of AGENTS.md; skip the duplicate.
            ...(claudeInstructions && claudeInstructions !== agentInstructions
              ? [`Local CLAUDE.md:\n${claudeInstructions}`]
              : []),
          ].join("\n\n");
          if (!examples) {
            return repositoryConventionsTextGenerationPolicy;
          }
          return {
            ...repositoryConventionsTextGenerationPolicy,
            commitInstructions: `${repositoryConventionsTextGenerationPolicy.commitInstructions}\n\n${examples}`,
            changeRequestInstructions: `${repositoryConventionsTextGenerationPolicy.changeRequestInstructions}\n\n${examples}`,
          };
        }
      }
    },
    (effect, _cwd, settings) =>
      effect.pipe(
        Effect.map((policy) => {
          if (!settings.language) return policy;
          const language = settings.language === "zh-CN" ? "Simplified Chinese" : "English";
          return {
            ...policy,
            commitInstructions: `${policy.commitInstructions ?? ""}\nWrite the commit subject and body in ${language}, regardless of the language of repository examples. Keep branch names in ASCII kebab-case.`,
            changeRequestInstructions: `${policy.changeRequestInstructions ?? ""}\nWrite the change request title and body in ${language}, regardless of the language of repository examples. Translate default Summary and Testing headings into that language; preserve repository template headings.`,
          };
        }),
      ),
  );
  const randomUUIDv4 = (cwd: string) =>
    random.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "randomUUIDv4",
            cwd,
            detail: "Failed to generate Git operation identifier.",
            cause,
          }),
      ),
    );

  const createProgressEmitter = (
    input: { cwd: string; action: GitStackedAction },
    options?: GitRunStackedActionOptions,
  ) =>
    (options?.actionId === undefined
      ? randomUUIDv4(input.cwd)
      : Effect.succeed(options.actionId)
    ).pipe(
      Effect.map((actionId) => {
        const reporter = options?.progressReporter;
        const emit = (event: GitActionProgressPayload) =>
          reporter
            ? reporter.publish({
                actionId,
                cwd: input.cwd,
                action: input.action,
                ...event,
              } as GitActionProgressEvent)
            : Effect.void;

        return {
          actionId,
          emit,
        };
      }),
    );

  const pullRequestHostOptions = (url: string) => {
    const host = URL.parse(url)?.host;
    return host ? { host } : {};
  };
  const checkedOutPullRequestKey = (branch: string) => `branch.${branch}.t3-pull-request`;

  const conflictingPullRequestBranch = (cwd: string, branch: string) =>
    new GitManagerError({
      operation: "preparePullRequestThread",
      cwd,
      detail: `Local branch ${branch} already belongs to different work. Rename it before opening this pull request.`,
    });

  const configurePrivatePullRequestHead = Effect.fn("GitManager.configurePrivatePullRequestHead")(
    function* (
      cwd: string,
      pullRequest: ResolvedPullRequest,
      companion: string,
      localBranch: string,
      createLocalBranch = false,
    ) {
      const ownerKey = checkedOutPullRequestKey(localBranch);
      const owner = createLocalBranch ? null : yield* gitCore.readConfigValue(cwd, ownerKey);
      if (owner !== null && owner !== pullRequest.url) {
        const recorded = sourceControlDefinitions.parseChangeRequestUrl(owner)?.link;
        if (
          recorded?.number !== pullRequest.number ||
          pullRequestRepositoryKey(owner) !== pullRequestRepositoryKey(pullRequest.url)
        ) {
          return yield* conflictingPullRequestBranch(cwd, localBranch);
        }
      }
      const { url } = yield* (yield* sourceControlProvider(cwd)).getRepositoryCloneUrls({
        cwd,
        repository: companion,
        ...pullRequestHostOptions(pullRequest.url),
      });
      const remoteName = yield* gitCore.ensureRemote({
        cwd,
        preferredName: companion.split("/")[0] || "private",
        url,
        requireMatchingPushUrl: true,
      });
      const remoteBranch = pullRequest.headBranch;
      yield* gitCore.fetchRemoteTrackingBranch({ cwd, remoteName, remoteBranch });
      const trackingRef = `refs/remotes/${remoteName}/${remoteBranch}`;
      if (!createLocalBranch && owner === null) {
        const [remote, mergeRef, pushRemote, localHead, privateHead] = yield* Effect.all([
          gitCore.readConfigValue(cwd, `branch.${localBranch}.remote`),
          gitCore.readConfigValue(cwd, `branch.${localBranch}.merge`),
          gitCore.readConfigValue(cwd, `branch.${localBranch}.pushRemote`),
          gitCore.resolveCommit({ cwd, revision: `refs/heads/${localBranch}` }),
          gitCore.resolveCommit({ cwd, revision: trackingRef }),
        ]);
        if (
          remote !== null ||
          mergeRef !== null ||
          pushRemote !== null ||
          localHead.commitSha !== privateHead.commitSha
        ) {
          return yield* conflictingPullRequestBranch(cwd, localBranch);
        }
      }
      yield* gitCore.writeConfigValue({
        cwd,
        key: SourceControlProvider.privateCompanionConfigKey(remoteName),
        value: url,
      });
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (createLocalBranch) {
            const { commitSha } = yield* gitCore.resolveCommit({ cwd, revision: trackingRef });
            yield* gitCore.createBranch({ cwd, branch: localBranch, startPoint: commitSha });
          }
          yield* gitCore.writeConfigValue({ cwd, key: ownerKey, value: pullRequest.url });
          yield* gitCore.writeConfigValue({
            cwd,
            key: SourceControlProvider.privatePullRequestPushConfigKey(localBranch),
            value: url,
          });
          yield* gitCore.writeConfigValue({
            cwd,
            key: `branch.${localBranch}.pushRemote`,
            value: remoteName,
          });
          yield* gitCore.setBranchUpstream({ cwd, branch: localBranch, remoteName, remoteBranch });
        }),
      );
    },
  );

  const ensurePullRequestHeadRemote = Effect.fn("GitManager.ensurePullRequestHeadRemote")(
    function* (
      cwd: string,
      pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
      repositoryNameWithOwner: string,
    ) {
      const cloneUrls = yield* (yield* changeRequestProvider(
        cwd,
        pullRequest.url,
      )).getRepositoryCloneUrls({
        cwd,
        repository: repositoryNameWithOwner,
        ...pullRequestHostOptions(pullRequest.url),
      });
      const originRemoteUrl = yield* readRemoteUrl(cwd, "origin");
      const remoteUrl = shouldPreferSshRemote(originRemoteUrl) ? cloneUrls.sshUrl : cloneUrls.url;
      const preferredRemoteName =
        pullRequest.headRepositoryOwnerLogin?.trim() ||
        repositoryNameWithOwner.split("/")[0]?.trim() ||
        "fork";
      return yield* gitCore.ensureRemote({
        cwd,
        preferredName: preferredRemoteName,
        url: remoteUrl,
      });
    },
  );

  const configurePullRequestHeadUpstreamBase = Effect.fn("configurePullRequestHeadUpstream")(
    function* (
      cwd: string,
      pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
      localBranch = pullRequest.headBranch,
    ) {
      const repositoryNameWithOwner = resolveHeadRepositoryNameWithOwner(pullRequest) ?? "";
      if (repositoryNameWithOwner.length === 0 && pullRequest.isCrossRepository !== true) {
        const remoteName = yield* gitCore.resolvePrimaryRemoteName(cwd);
        yield* gitCore.fetchRemoteTrackingBranch({
          cwd,
          remoteName,
          remoteBranch: pullRequest.headBranch,
        });
        yield* gitCore.setBranchUpstream({
          cwd,
          branch: localBranch,
          remoteName,
          remoteBranch: pullRequest.headBranch,
        });
        return `${remoteName}/${pullRequest.headBranch}`;
      }

      if (repositoryNameWithOwner.length === 0) {
        return null;
      }

      const remoteName = yield* ensurePullRequestHeadRemote(
        cwd,
        pullRequest,
        repositoryNameWithOwner,
      );

      yield* gitCore.fetchRemoteTrackingBranch({
        cwd,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
      yield* gitCore.setBranchUpstream({
        cwd,
        branch: localBranch,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
      return `${remoteName}/${pullRequest.headBranch}`;
    },
  );

  const configurePullRequestHeadUpstream = (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    localBranch = pullRequest.headBranch,
  ) =>
    configurePullRequestHeadUpstreamBase(cwd, pullRequest, localBranch).pipe(
      Effect.catch((error) =>
        Effect.logWarning("GitManager.configurePullRequestHeadUpstream failed", {
          cwd,
          localBranch,
          headBranch: pullRequest.headBranch,
          cause: error,
        }).pipe(Effect.as(null)),
      ),
    );

  // The kind comes from the provider, not the remote alone. A pull request on another forge
  // (a TanStack Source PR in a GitHub checkout) is fetched from a remote of its own
  // repository: the same number on the checkout's primary remote is an unrelated PR.
  const changeRequestHeadRef = Effect.fn("GitManager.changeRequestHeadRef")(function* (
    cwd: string,
    pullRequest: { readonly number: number; readonly url: string },
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const owner = yield* changeRequestProvider(cwd, pullRequest.url);
    const ref = sourceControlDefinitions.get(owner.kind).changeRequestHeadRef?.(pullRequest.number);
    const repository = sourceControlDefinitions.parseChangeRequestUrl(pullRequest.url)?.link
      .repository;
    if (ref !== undefined && owner.kind !== provider.kind && repository !== undefined) {
      const cloneUrls = yield* owner.getRepositoryCloneUrls({
        cwd,
        repository,
        ...pullRequestHostOptions(pullRequest.url),
      });
      const remoteName = yield* gitCore.ensureRemote({
        cwd,
        preferredName: repository.split("/")[0] || "pull-request",
        url: cloneUrls.url,
      });
      return { ref, remoteName };
    }
    if (ref === undefined || owner.kind !== provider.kind) {
      return yield* new GitManagerError({
        operation: "changeRequestHeadRef",
        cwd,
        detail: "This host publishes no ref for a change request's head.",
      });
    }
    return { ref };
  });

  const fetchChangeRequestHeadIntoBranch = Effect.fn("GitManager.fetchChangeRequestHeadIntoBranch")(
    function* (
      cwd: string,
      pullRequest: { readonly number: number; readonly url: string },
      branch: string,
    ) {
      const head = yield* changeRequestHeadRef(cwd, pullRequest);
      yield* gitCore.fetchRefIntoBranch({ cwd, ...head, branch });
    },
  );

  const fetchNewPullRequestBranch = Effect.fn("GitManager.fetchNewPullRequestBranch")(function* (
    cwd: string,
    remoteName: string,
    remoteBranch: string,
    localBranch: string,
  ) {
    yield* gitCore.fetchRemoteTrackingBranch({ cwd, remoteName, remoteBranch });
    yield* gitCore.createBranch({
      cwd,
      branch: localBranch,
      startPoint: `refs/remotes/${remoteName}/${remoteBranch}`,
    });
  });

  const materializePullRequestHeadBranchBase = Effect.fn("materializePullRequestHeadBranch")(
    function* (
      cwd: string,
      pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
      localBranch = pullRequest.headBranch,
    ) {
      const repositoryNameWithOwner = resolveHeadRepositoryNameWithOwner(pullRequest) ?? "";

      if (repositoryNameWithOwner.length === 0) {
        yield* fetchChangeRequestHeadIntoBranch(cwd, pullRequest, localBranch).pipe(
          // Fall back to a branch fetch only for an open PR in the primary remote's repository.
          // A host can resolve a PR number from another repository, so verify the repository first.
          // Closed PR branches may have moved past the head recorded at closure.
          Effect.catch((cause) =>
            pullRequest.isCrossRepository === true || pullRequest.state !== "open"
              ? Effect.fail(cause)
              : Effect.gen(function* () {
                  const remoteName = yield* gitCore.resolvePrimaryRemoteName(cwd);
                  const remoteUrl = yield* readRemoteUrl(cwd, remoteName);
                  const pullRequestKey = pullRequestRepositoryKey(pullRequest.url);
                  if (
                    remoteUrl === null ||
                    pullRequestKey === null ||
                    sourceControlDefinitions.canonicalRepositoryKey(pullRequestKey) !==
                      sourceControlDefinitions.canonicalRepositoryKey(
                        sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl),
                      )
                  ) {
                    return yield* cause;
                  }
                  yield* fetchNewPullRequestBranch(
                    cwd,
                    remoteName,
                    pullRequest.headBranch,
                    localBranch,
                  );
                }),
          ),
        );
        return;
      }

      const remoteName = yield* ensurePullRequestHeadRemote(
        cwd,
        pullRequest,
        repositoryNameWithOwner,
      );

      yield* fetchNewPullRequestBranch(cwd, remoteName, pullRequest.headBranch, localBranch);
      yield* gitCore.setBranchUpstream({
        cwd,
        branch: localBranch,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
    },
  );

  const materializePullRequestHeadBranch = (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    localBranch = pullRequest.headBranch,
  ) =>
    materializePullRequestHeadBranchBase(cwd, pullRequest, localBranch).pipe(
      Effect.catchIf(
        (cause) => cause._tag !== "GitCommandError" || cause.reason !== "branch_already_exists",
        (primaryCause) =>
          fetchChangeRequestHeadIntoBranch(cwd, pullRequest, localBranch).pipe(
            Effect.mapError(
              (fallbackCause) =>
                new GitPullRequestMaterializationError({
                  cwd,
                  pullRequestNumber: pullRequest.number,
                  headRepository: resolveHeadRepositoryNameWithOwner(pullRequest),
                  headBranch: pullRequest.headBranch,
                  localBranch,
                  cause: new AggregateError(
                    [primaryCause, fallbackCause],
                    `Repository-head and pull-request-ref fetches both failed for pull request #${pullRequest.number}.`,
                    { cause: primaryCause },
                  ),
                }),
            ),
          ),
      ),
    );

  // A closed or merged pull request's source branch can move on without it, so its branch starts
  // at the commit the host recorded, not at a tip. The host's head ref carries that commit until
  // the host drops the ref (GitLab does, 14 days on); the source branch still does unless it was
  // rewritten or deleted.
  const materializeSettledPullRequestHead = Effect.fn(
    "GitManager.materializeSettledPullRequestHead",
  )(function* (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    headSha: string,
    localBranch: string,
  ) {
    const recordedHead = gitCore.resolveCommit({ cwd, revision: headSha }).pipe(Effect.option);
    const fetchHeadRef = changeRequestHeadRef(cwd, pullRequest).pipe(
      Effect.flatMap((head) => gitCore.fetchRefCommit({ cwd, ...head })),
    );
    const fetchSourceBranch = Effect.gen(function* () {
      const repositoryNameWithOwner = resolveHeadRepositoryNameWithOwner(pullRequest);
      if (repositoryNameWithOwner === null && pullRequest.isCrossRepository === true) {
        return;
      }
      yield* gitCore.fetchRemoteTrackingBranch({
        cwd,
        remoteName:
          repositoryNameWithOwner === null
            ? yield* gitCore.resolvePrimaryRemoteName(cwd)
            : yield* ensurePullRequestHeadRemote(cwd, pullRequest, repositoryNameWithOwner),
        remoteBranch: pullRequest.headBranch,
      });
    });

    const fetchFailures: Array<unknown> = [];
    const noteFailure = (cause: unknown) => Effect.sync(() => void fetchFailures.push(cause));
    let head = yield* recordedHead;
    for (const fetch of [
      fetchHeadRef.pipe(Effect.catch(noteFailure)),
      fetchSourceBranch.pipe(Effect.catch(noteFailure)),
    ]) {
      if (Option.isSome(head)) break;
      yield* fetch;
      head = yield* recordedHead;
    }
    if (Option.isNone(head)) {
      return yield* new GitManagerError({
        operation: "preparePullRequestThread",
        cwd,
        detail: `Pull request #${pullRequest.number} is no longer open, and the commit it ended on is gone from its host, so it can't be checked out.`,
        cause: new AggregateError(fetchFailures),
      });
    }
    yield* gitCore.createBranch({ cwd, branch: localBranch, startPoint: head.value.commitSha });
    return head.value.commitSha;
  });
  const tempDir = yield* Config.String("TMPDIR").pipe(
    Config.orElse(() => Config.String("TEMP")),
    Config.orElse(() => Config.String("TMP")),
    Config.withDefault("/tmp"),
  );
  const canonicalizeExistingPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
  const normalizeStatusCacheKey = canonicalizeExistingPath;
  const nonRepositoryStatusDetails: GitVcsDriver.GitStatusDetails = {
    isRepo: false,
    hasOriginRemote: false,
    isDefaultBranch: false,
    branch: null,
    upstreamRef: null,
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
  };
  const readLocalStatus = Effect.fn("readLocalStatus")(function* (
    cwd: string,
    includeBranchChanges: boolean,
  ) {
    const details = yield* gitCore
      .statusDetailsLocal(cwd, { includeDivergence: false, includeBranchChanges })
      .pipe(
        Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(nonRepositoryStatusDetails)),
      );
    const hostingProvider = details.hasOriginRemote
      ? yield* resolveHostingProviderForLocalStatus(cwd, details.branch)
      : null;

    return {
      isRepo: details.isRepo,
      ...(details.repositoryId ? { repositoryId: details.repositoryId } : {}),
      ...(hostingProvider ? { sourceControlProvider: hostingProvider } : {}),
      hasPrimaryRemote: details.hasOriginRemote,
      isDefaultRef: details.isDefaultBranch,
      refName: details.branch,
      hasWorkingTreeChanges: details.hasWorkingTreeChanges,
      workingTree: details.workingTree,
      ...(details.branchChanges ? { branchChanges: details.branchChanges } : {}),
    } satisfies VcsStatusLocalResult;
  });
  const makeLocalStatusResultCache = (includeBranchChanges: boolean) =>
    Cache.makeWith((cwd: string) => readLocalStatus(cwd, includeBranchChanges), {
      capacity: STATUS_RESULT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? STATUS_RESULT_CACHE_TTL : Duration.zero),
    });
  // Separate entries, so a read without totals is never served to a caller that shows them.
  const localStatusResultCache = yield* makeLocalStatusResultCache(true);
  const localStatusWithoutBranchChangesCache = yield* makeLocalStatusResultCache(false);
  const invalidateLocalStatusResultCache = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheKey) =>
        Effect.all([
          Cache.invalidate(localStatusResultCache, cacheKey),
          Cache.invalidate(localStatusWithoutBranchChangesCache, cacheKey),
        ]),
      ),
    );
  const prLookupEpochByCwd = new Map<string, number>();
  const prLookupEpoch = (cwd: string) => prLookupEpochByCwd.get(cwd) ?? 0;
  const bumpPrLookupEpoch = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.map((cacheKey) => {
        prLookupEpochByCwd.set(cacheKey, prLookupEpoch(cacheKey) + 1);
      }),
    );
  const isActivePrLookupGitReads = (
    shared: SharedPrLookupGitReads | null,
    cwd: string,
  ): shared is SharedPrLookupGitReads =>
    shared !== null && shared.open && shared.cwd === cwd && prLookupEpoch(cwd) === shared.epoch;
  const canReuseRememberedPrLookupGitState = (
    shared: SharedPrLookupGitReads | null,
    cwd: string,
  ): shared is SharedPrLookupGitReads =>
    isActivePrLookupGitReads(shared, cwd) &&
    shared.useRememberedGitState &&
    !shared.freshGitState &&
    !shared.queriedProvider;
  // Branch remote and remote URLs that local status just read, reused by the PR lookups that
  // follow it (turn end runs the status lookup and the thread's PR backfill) instead of reading again.
  const localStatusGitReads = new Map<
    string,
    Pick<SharedPrLookupGitReads, "epoch" | "configValues" | "remoteUrls">
  >();
  const recentLocalStatusGitReads = (cwd: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        const handoff = localStatusGitReads.get(cwd);
        if (handoff === undefined || handoff.epoch !== prLookupEpoch(cwd)) return undefined;
        const isFresh = (entry: RememberedPrLookupValue) =>
          now - entry.readAtMs < Duration.toMillis(LOCAL_STATUS_GIT_READS_HANDOFF_TTL);
        return {
          configValues: new Map([...handoff.configValues].filter(([, entry]) => isFresh(entry))),
          remoteUrls: new Map([...handoff.remoteUrls].filter(([, entry]) => isFresh(entry))),
        };
      }),
    );
  const openPrLookupGitReads = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    cwd: string,
    handoff: Pick<SharedPrLookupGitReads, "configValues" | "remoteUrls"> | undefined,
    freshGitState = false,
    useRememberedGitState = false,
  ) =>
    Effect.suspend(() => {
      const shared: SharedPrLookupGitReads = {
        open: true,
        queriedProvider: false,
        freshGitState,
        useRememberedGitState,
        cwd,
        epoch: prLookupEpoch(cwd),
        remotes: undefined,
        configValues: handoff?.configValues ?? new Map(),
        remoteUrls: handoff?.remoteUrls ?? new Map(),
        remoteTrackingRemotesByBranch: new Map(),
      };
      return effect.pipe(
        Effect.provideService(prLookupGitReads, shared),
        Effect.ensuring(
          Effect.sync(() => {
            shared.open = false;
            shared.queriedProvider = false;
            shared.remotes = undefined;
            shared.configValues.clear();
            shared.remoteUrls.clear();
            shared.remoteTrackingRemotesByBranch.clear();
          }),
        ),
      );
    });
  const withPrLookupGitReads = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    cwd: string,
    freshGitState = false,
  ) => openPrLookupGitReads(effect, cwd, undefined, freshGitState);
  const withRecentLocalStatusGitReads = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    cwd: string,
    useRememberedGitState = false,
  ) =>
    Effect.flatMap(recentLocalStatusGitReads(cwd), (handoff) =>
      openPrLookupGitReads(effect, cwd, handoff, false, useRememberedGitState),
    );
  const withActivePrLookupGitReads = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(prLookupGitReads, (shared) =>
      isActivePrLookupGitReads(shared, cwd) ? effect : withRecentLocalStatusGitReads(effect, cwd),
    );
  // Closed PR results can settle threads or remove worktrees; confirm fresh git state before
  // persisting, and before acting when a caller skipped confirmation (`confirmTerminal: false`).
  // Cleanup holds a permit for the whole lookup. Background sweeps take one per local
  // read or unbatched request so a GitHub batch can collect more than four heads.
  const branchPrLookups = yield* Semaphore.make(4);
  const withCleanupPermit = <A, E, R>(lookup: Effect.Effect<A, E, R>) =>
    Effect.flatMap(GitVcsDriver.BackgroundGitWork, (background) =>
      background ? lookup : branchPrLookups.withPermit(lookup),
    );
  const withBackgroundPermit = <A, E, R>(read: Effect.Effect<A, E, R>) =>
    Effect.flatMap(GitVcsDriver.BackgroundGitWork, (background) =>
      background ? branchPrLookups.withPermit(read) : read,
    );
  const prLookupGitStateByKey = new Map<string, RememberedPrLookupValue>();
  const inFlightPrLookupGitStateByKey = new Map<
    string,
    Deferred.Deferred<Option.Option<RememberedPrLookupValue>>
  >();
  const storeRememberedPrLookupGitState = (
    entryKey: string,
    cwd: string,
    epoch: number,
    readAtMs: number,
    value: string | null,
  ) => {
    // invalidateStatus bumps the epoch. A read that started before a T3 git
    // action, or before a newer read finished, must not replace their state.
    const latest = prLookupGitStateByKey.get(entryKey);
    if (prLookupEpoch(cwd) !== epoch || (latest !== undefined && latest.readAtMs > readAtMs)) {
      return;
    }
    prLookupGitStateByKey.delete(entryKey);
    if (prLookupGitStateByKey.size >= PR_LOOKUP_CACHE_CAPACITY) {
      const oldestKey = prLookupGitStateByKey.keys().next().value;
      if (oldestKey !== undefined) prLookupGitStateByKey.delete(oldestKey);
    }
    prLookupGitStateByKey.set(entryKey, { readAtMs, value });
  };
  const rememberPrLookupGitStateEntry = Effect.fn("GitManager.rememberPrLookupGitState", {
    attributes: routineSpan,
  })(function* <E>(
    cwd: string,
    key: string,
    fresh: boolean,
    read: Effect.Effect<string | null, E>,
    getMemoized?: () => RememberedPrLookupValue | undefined,
  ) {
    const entryKey = `${cwd}\u0000${key}`;
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      const remembered = prLookupGitStateByKey.get(entryKey);
      if (
        !fresh &&
        remembered !== undefined &&
        now - remembered.readAtMs < Duration.toMillis(PR_LOOKUP_GIT_STATE_TTL)
      ) {
        return remembered;
      }
      const epoch = prLookupEpoch(cwd);
      const memoized = getMemoized?.();
      const useMemoized =
        memoized !== undefined &&
        (remembered === undefined || remembered.readAtMs <= memoized.readAtMs);
      if (useMemoized) {
        storeRememberedPrLookupGitState(entryKey, cwd, epoch, memoized.readAtMs, memoized.value);
        return memoized;
      }
      if (!fresh) {
        const background = yield* GitVcsDriver.BackgroundGitWork;
        // Partition flights by permit lane so withCleanupPermit holders never await a background
        // fiber blocked on branchPrLookups.
        const flightKey = `${entryKey}\u0000${epoch}\u0000${background ? "1" : "0"}`;
        const outcome = yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const existingFlight = inFlightPrLookupGitStateByKey.get(flightKey);
            if (existingFlight !== undefined) {
              return {
                _tag: "joined" as const,
                entry: yield* restore(Deferred.await(existingFlight)),
              };
            }
            const flight = Deferred.makeUnsafe<Option.Option<RememberedPrLookupValue>>();
            inFlightPrLookupGitStateByKey.set(flightKey, flight);
            let completedEntry: Option.Option<RememberedPrLookupValue> = Option.none();
            const entry = yield* restore(withBackgroundPermit(read)).pipe(
              Effect.map((loaded): RememberedPrLookupValue => ({ readAtMs: now, value: loaded })),
              Effect.tap((loaded) =>
                Effect.sync(() => {
                  completedEntry = Option.some(loaded);
                  storeRememberedPrLookupGitState(
                    entryKey,
                    cwd,
                    epoch,
                    loaded.readAtMs,
                    loaded.value,
                  );
                }),
              ),
              Effect.ensuring(
                Effect.suspend(() => {
                  if (inFlightPrLookupGitStateByKey.get(flightKey) === flight) {
                    inFlightPrLookupGitStateByKey.delete(flightKey);
                  }
                  return Deferred.succeed(flight, completedEntry).pipe(Effect.asVoid);
                }),
              ),
            );
            return { _tag: "loaded" as const, entry };
          }),
        );
        if (outcome._tag === "loaded") {
          return outcome.entry;
        }
        if (Option.isSome(outcome.entry)) {
          return outcome.entry.value;
        }
        continue;
      }
      const value = yield* withBackgroundPermit(read);
      const loaded: RememberedPrLookupValue = { readAtMs: now, value };
      storeRememberedPrLookupGitState(entryKey, cwd, epoch, loaded.readAtMs, loaded.value);
      return loaded;
    }
  });
  const rememberPrLookupGitState = <E>(
    cwd: string,
    key: string,
    fresh: boolean,
    read: Effect.Effect<string | null, E>,
    getMemoized?: () => RememberedPrLookupValue | undefined,
  ) =>
    rememberPrLookupGitStateEntry(cwd, key, fresh, read, getMemoized).pipe(
      Effect.map((entry) => entry.value),
    );
  const readAllLocalBranchRefs = (cwd: string) =>
    rememberPrLookupGitState(
      cwd,
      "localBranchRefs",
      false,
      gitCore
        .execute({
          operation: "GitManager.branchPullRequest.localBranchRefs",
          cwd,
          args: [
            "for-each-ref",
            "--format=%(refname)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(objectname)",
            "refs/heads",
          ],
          routine: true,
        })
        .pipe(Effect.map((result) => (result.stdoutTruncated ? null : result.stdout))),
    );
  const readAllRemoteTrackingRefOids = (cwd: string, fresh: boolean) =>
    rememberPrLookupGitState(
      cwd,
      "remoteTrackingRefOids",
      fresh,
      gitCore
        .execute({
          operation: "GitManager.branchPullRequest.remoteTrackingRefs",
          cwd,
          args: ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/remotes"],
          routine: true,
        })
        .pipe(
          Effect.map((result) =>
            result.stdoutTruncated
              ? null
              : result.stdout
                  .split("\n")
                  .map(trimAsciiWhitespace)
                  .filter((line) => line.length > 0)
                  .join("\n"),
          ),
        ),
    );
  const readAllBranchRemoteConfigs = (cwd: string) =>
    gitCore
      .execute({
        operation: "GitManager.branchPullRequest.branchRemoteConfigs",
        cwd,
        args: ["config", "-z", "--get-regexp", "^branch\\..*\\.(remote|merge)$"],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(
        Effect.map((result) =>
          result.exitCode > 1 || result.stdoutTruncated ? null : result.stdout,
        ),
      );
  const invalidateDriftedBranchRemoteBatch = (
    cwd: string,
    key: string,
    value: string | null,
    readAtMs: number,
  ) => {
    const batchKey = `${cwd}\u0000branchRemoteConfigs`;
    const cachedBatch = prLookupGitStateByKey.get(batchKey);
    if (
      cachedBatch !== undefined &&
      cachedBatch.readAtMs <= readAtMs &&
      cachedBatch.value !== null &&
      findBranchRemoteConfigValue(cachedBatch.value, key) !== value
    ) {
      prLookupGitStateByKey.delete(batchKey);
    }
  };
  // Shares the enclosing lookupBranchPullRequest / resolvePrLookupRepositoryIdentity span.
  const readRememberedBranchRemoteConfigEntry = Effect.fnUntraced(function* (
    cwd: string,
    key: string,
    fresh: boolean,
    getMemoized?: () => RememberedPrLookupValue | undefined,
  ) {
    const singleKey = `${cwd}\u0000config\u0000${key}`;
    const batchKey = `${cwd}\u0000branchRemoteConfigs`;
    const readSingle = () =>
      rememberPrLookupGitStateEntry(
        cwd,
        `config\u0000${key}`,
        fresh,
        gitCore.readConfigValue(cwd, key),
        getMemoized,
      );
    if (fresh) {
      const freshEntry = yield* readSingle();
      invalidateDriftedBranchRemoteBatch(cwd, key, freshEntry.value, freshEntry.readAtMs);
      return freshEntry;
    }
    const now = yield* Clock.currentTimeMillis;
    const ttlMs = Duration.toMillis(PR_LOOKUP_GIT_STATE_TTL);
    const cachedSingle = prLookupGitStateByKey.get(singleKey);
    const validSingle =
      cachedSingle !== undefined && now - cachedSingle.readAtMs < ttlMs ? cachedSingle : undefined;
    const cachedBatch = prLookupGitStateByKey.get(batchKey);
    const validBatch =
      cachedBatch !== undefined && cachedBatch.value !== null && now - cachedBatch.readAtMs < ttlMs
        ? { readAtMs: cachedBatch.readAtMs, value: cachedBatch.value }
        : undefined;
    const memoized = getMemoized?.();
    if (
      validSingle !== undefined &&
      (validBatch === undefined || validSingle.readAtMs >= validBatch.readAtMs) &&
      (memoized === undefined || validSingle.readAtMs >= memoized.readAtMs)
    ) {
      return validSingle;
    }
    if (
      validBatch !== undefined &&
      (memoized === undefined || validBatch.readAtMs >= memoized.readAtMs)
    ) {
      return {
        readAtMs: validBatch.readAtMs,
        value: findBranchRemoteConfigValue(validBatch.value, key),
      } satisfies RememberedPrLookupValue;
    }
    if (memoized !== undefined) {
      return yield* readSingle();
    }
    const allConfigs = yield* rememberPrLookupGitStateEntry(
      cwd,
      "branchRemoteConfigs",
      false,
      readAllBranchRemoteConfigs(cwd),
    );
    if (allConfigs.value === null) {
      return yield* readSingle();
    }
    return {
      readAtMs: allConfigs.readAtMs,
      value: findBranchRemoteConfigValue(allConfigs.value, key),
    } satisfies RememberedPrLookupValue;
  });
  const readRememberedBranchRemoteConfig = (
    cwd: string,
    key: string,
    fresh: boolean,
    getMemoized?: () => RememberedPrLookupValue | undefined,
  ) =>
    readRememberedBranchRemoteConfigEntry(cwd, key, fresh, getMemoized).pipe(
      Effect.map((entry) => entry.value),
    );
  const prLookupCacheKey = (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
      localBranchExists?: boolean;
      remoteName?: string | null;
    },
  ) =>
    [
      cwd,
      details.branch,
      details.upstreamRef ?? "",
      details.defaultBranch ?? "",
      details.localBranchExists === false ? "0" : "1",
      details.remoteName ?? "",
      String(prLookupEpoch(cwd)),
    ].join("\u0000");
  const prLookupFailureStreakByKey = new Map<string, number>();
  const nextPrLookupFailureTtl = (key: string) => {
    if (
      !prLookupFailureStreakByKey.has(key) &&
      prLookupFailureStreakByKey.size >= PR_LOOKUP_CACHE_CAPACITY
    ) {
      const oldestKey = prLookupFailureStreakByKey.keys().next().value;
      if (oldestKey !== undefined) {
        prLookupFailureStreakByKey.delete(oldestKey);
      }
    }
    const streak = (prLookupFailureStreakByKey.get(key) ?? 0) + 1;
    prLookupFailureStreakByKey.set(key, streak);
    return prLookupFailureTtl(streak);
  };
  const pullRequestStateChanges = yield* PubSub.sliding<ThreadPullRequestKey>(64);
  const lookupStates = new Map<
    string,
    { readonly state: PullRequestInfo["state"]; readonly isDraft: boolean }
  >();
  const noteLookupState = (pr: PullRequestInfo) =>
    Effect.suspend(() => {
      const parsed = sourceControlDefinitions.parseChangeRequestUrl(pr.url)?.link;
      if (parsed === undefined || parsed.number !== pr.number) return Effect.void;
      const key = normalizeThreadPullRequestKey(parsed);
      const id = threadPullRequestKeyOf(key);
      const previous = lookupStates.get(id);
      lookupStates.delete(id);
      if (lookupStates.size >= PR_LOOKUP_CACHE_CAPACITY) {
        const oldest = lookupStates.keys().next().value;
        if (oldest !== undefined) lookupStates.delete(oldest);
      }
      lookupStates.set(id, { state: pr.state, isDraft: pr.isDraft === true });
      return (previous?.state ?? "open") === pr.state &&
        (previous?.isDraft === true) === (pr.isDraft === true)
        ? Effect.void
        : PubSub.publish(pullRequestStateChanges, key);
    });
  const authFailedPrLookupKeys = new Set<string>();
  const trackAuthFailedPrLookupKey = (key: string) => {
    authFailedPrLookupKeys.delete(key);
    if (authFailedPrLookupKeys.size >= PR_LOOKUP_CACHE_CAPACITY) {
      const oldestKey = authFailedPrLookupKeys.keys().next().value;
      if (oldestKey !== undefined) authFailedPrLookupKeys.delete(oldestKey);
    }
    authFailedPrLookupKeys.add(key);
  };
  const prLookupCache = yield* Cache.makeWith(
    (key: string) => {
      const [
        cwd = "",
        branch = "",
        upstreamRef = "",
        defaultBranch = "",
        branchExists = "1",
        remoteName = "",
      ] = key.split("\u0000");
      const details = {
        branch,
        upstreamRef: upstreamRef.length > 0 ? upstreamRef : null,
        defaultBranch: defaultBranch.length > 0 ? defaultBranch : null,
        localBranchExists: branchExists !== "0",
        ...(remoteName.length > 0 ? { remoteName } : {}),
      };
      return withActivePrLookupGitReads(
        cwd,
        Effect.gen(function* () {
          const { headContext, lookup } = yield* resolveLookupHeadContext(cwd, details);
          if (!lookup) {
            return { latest: null, headContext, queriedProvider: false };
          }
          if (
            details.localBranchExists &&
            (details.upstreamRef === null || headContext.remoteName === null) &&
            (yield* isUnpublishedBranch(cwd, headContext))
          ) {
            return { latest: null, headContext, queriedProvider: false };
          }
          const shared = yield* prLookupGitReads;
          if (isActivePrLookupGitReads(shared, cwd)) {
            shared.queriedProvider = true;
          }
          const latest = yield* findLatestPrForHeadContext(cwd, headContext, details.defaultBranch);
          if (latest !== null) yield* noteLookupState(latest);
          return { latest, headContext, queriedProvider: true };
        }),
      );
    },
    {
      capacity: PR_LOOKUP_CACHE_CAPACITY,
      timeToLive: (exit, key) => {
        if (Exit.isSuccess(exit)) {
          prLookupFailureStreakByKey.delete(key);
          authFailedPrLookupKeys.delete(key);
          return exit.value.latest?.state === "open"
            ? PR_LOOKUP_CACHE_TTL
            : PR_LOOKUP_NO_OPEN_PR_CACHE_TTL;
        }
        if (isSourceControlAuthError(Cause.squash(exit.cause))) {
          trackAuthFailedPrLookupKey(key);
        } else {
          authFailedPrLookupKeys.delete(key);
        }
        return nextPrLookupFailureTtl(key);
      },
    },
  );
  const getPrLookup = (key: string) =>
    detachStackFrame(
      Cache.get(prLookupCache, key).pipe(
        Effect.tap((entry) =>
          entry.queriedProvider
            ? Effect.flatMap(prLookupGitReads, (shared) =>
                Effect.sync(() => {
                  if (shared !== null && isActivePrLookupGitReads(shared, shared.cwd)) {
                    shared.queriedProvider = true;
                  }
                }),
              )
            : Effect.void,
        ),
      ),
    );
  const commitPullRequestRemoteRefsCache = yield* Cache.makeWith(
    (key: string) =>
      Effect.gen(function* () {
        const [cacheCwd = "", remoteName = "", providerKind = "", pattern = ""] =
          key.split("\u0000");
        const headRef = sourceControlDefinitions.definitions.find(
          (definition) => definition.kind === providerKind,
        )?.changeRequestHeadRef;
        const numbersByCommit = new Map<string, number>();
        if (headRef === undefined) return numbersByCommit;
        // Git cannot ask a remote for the refs at a commit, so the listing is read line by line.
        yield* gitCore.execute({
          operation: "GitManager.commitPullRequest.remoteRefs",
          cwd: cacheCwd,
          args: ["ls-remote", "--refs", "--", remoteName, ...(pattern === "" ? [] : [pattern])],
          timeoutMs: 20_000,
          maxOutputBytes: 64 * 1024,
          appendTruncationMarker: true,
          keepLineCallbacksAfterTruncation: true,
          progress: {
            onStdoutLine: (line) =>
              Effect.sync(() => {
                const [objectName, ref] = line.trim().split("\t");
                if (
                  objectName === undefined ||
                  ref === undefined ||
                  numbersByCommit.has(objectName)
                ) {
                  return;
                }
                const candidate = Number(/\d+/.exec(ref)?.[0]);
                if (Number.isSafeInteger(candidate) && headRef(candidate) === ref) {
                  numbersByCommit.set(objectName, candidate);
                }
              }),
          },
        });
        return numbersByCommit;
      }),
    {
      capacity: 32,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? PR_LOOKUP_CACHE_TTL : Duration.zero),
    },
  );
  interface LastKnownPr {
    readonly pr: ReturnType<typeof toStatusPr> | null;
    readonly headSha: string | null;
    readonly upstreamRef: string | null;
    readonly headBranch: string;
    readonly remoteName: string | null;
    readonly headRemoteUrlKey: string | null;
  }
  const lastKnownPrByBranchKey = new Map<string, LastKnownPr>();
  const rememberLastKnownPr = (branchKey: string, entry: LastKnownPr) => {
    if (
      !lastKnownPrByBranchKey.has(branchKey) &&
      lastKnownPrByBranchKey.size >= PR_LOOKUP_CACHE_CAPACITY
    ) {
      const oldestKey = lastKnownPrByBranchKey.keys().next().value;
      if (oldestKey !== undefined) {
        lastKnownPrByBranchKey.delete(oldestKey);
      }
    }
    lastKnownPrByBranchKey.set(branchKey, entry);
  };
  const resolveLastKnownPr = (
    branchKey: string,
    current: Pick<LastKnownPr, "upstreamRef" | "headBranch" | "remoteName" | "headRemoteUrlKey">,
  ): LastKnownPr | null => {
    const lastKnown = lastKnownPrByBranchKey.get(branchKey);
    if (!lastKnown) return null;
    if (lastKnown.headBranch !== current.headBranch) {
      return null;
    }

    // Config read failures become null; require both remote URLs before treating a mismatch as real.
    if (lastKnown.headRemoteUrlKey !== null && current.headRemoteUrlKey !== null) {
      return lastKnown.headRemoteUrlKey === current.headRemoteUrlKey ? lastKnown : null;
    }

    if (
      lastKnown.upstreamRef !== null &&
      current.upstreamRef !== null &&
      lastKnown.remoteName !== null &&
      current.remoteName !== null
    ) {
      return lastKnown.remoteName === current.remoteName ? lastKnown : null;
    }
    return lastKnown;
  };
  const lookupStatusPr = Effect.fn("lookupStatusPr")(function* (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
      isDefaultBranch: boolean;
    },
    refreshMissingPullRequest = false,
  ) {
    // Upstream changes must not orphan the same branch's fallback value.
    const branchKey = `${cwd}\u0000${details.branch}`;
    const cacheKey = prLookupCacheKey(cwd, details);
    if (refreshMissingPullRequest) {
      yield* clearAuthFailures(cwd);
      const cached = yield* Cache.getOption(prLookupCache, cacheKey).pipe(
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isSome(cached) && cached.value.latest === null) {
        yield* Cache.invalidate(prLookupCache, cacheKey);
      }
    }
    return yield* getPrLookup(cacheKey).pipe(
      Effect.map(({ latest, headContext }) => {
        if (!latest) return { pr: null, headSha: null, headContext };
        // Merged/closed matches are usually reverse-merge history, not the thread's PR context.
        if (details.isDefaultBranch && latest.state !== "open") {
          return { pr: null, headSha: null, headContext };
        }
        return { pr: toStatusPr(latest), headSha: latest.headSha ?? null, headContext };
      }),
      Effect.tap(({ pr, headSha, headContext }) =>
        Effect.sync(() =>
          rememberLastKnownPr(branchKey, {
            pr,
            headSha,
            upstreamRef: details.upstreamRef,
            headBranch: headContext.headBranch,
            remoteName: headContext.remoteName,
            headRemoteUrlKey: headContext.headRemoteUrlKey,
          }),
        ),
      ),
      Effect.map(({ pr, headSha }) => ({ pr, headSha })),
      Effect.catch((error) => {
        const fallback = lastKnownPrByBranchKey.get(branchKey)?.pr
          ? resolveLookupHeadContext(cwd, details).pipe(
              Effect.map(({ headContext }) =>
                resolveLastKnownPr(branchKey, {
                  upstreamRef: details.upstreamRef,
                  headBranch: headContext.headBranch,
                  remoteName: headContext.remoteName,
                  headRemoteUrlKey: headContext.headRemoteUrlKey,
                }),
              ),
            )
          : Effect.succeed(null);
        return Effect.logWarning("PR lookup failed.").pipe(
          Effect.annotateLogs({
            operation: "lookupStatusPr",
            branch: details.branch,
            errorTag:
              typeof error === "object" && error !== null && "_tag" in error
                ? String(error._tag)
                : typeof error,
            ...(isSourceControlProviderError(error)
              ? {
                  provider: error.provider,
                  providerOperation: error.operation,
                  ...(error.command === undefined ? {} : { providerCommand: error.command }),
                  errorDetail: error.detail,
                }
              : {}),
          }),
          Effect.andThen(fallback),
          Effect.map((lastKnown) => ({
            pr: lastKnown?.pr ?? null,
            headSha: lastKnown?.headSha ?? null,
          })),
        );
      }),
    );
  });
  const readRemoteStatus = Effect.fn("readRemoteStatus")(function* (
    cwd: string,
    options?: GitRemoteStatusOptions,
  ) {
    const details =
      options?.statusDetails ??
      (yield* gitCore
        .statusDetailsRemote(cwd, options)
        .pipe(Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(null))));
    if (details === null || !details.isRepo) {
      return null;
    }

    const { pr, headSha } =
      details.branch !== null && details.hasPrimaryRemote
        ? yield* lookupStatusPr(
            cwd,
            {
              branch: details.branch,
              upstreamRef: details.upstreamRef,
              defaultBranch: details.defaultBranch,
              isDefaultBranch: details.isDefaultBranch,
            },
            options?.refreshMissingPullRequest,
          )
        : { pr: null, headSha: null };
    // Squash and rebase merges land new commits, so HEAD never becomes reachable from the base.
    let shippedByMergedPr = false;
    if (pr?.state === "merged" && headSha !== null) {
      const defaultBranch =
        details.defaultBranch ??
        (yield* gitCore.resolvePrimaryRemoteName(cwd).pipe(
          Effect.flatMap((remoteName) => gitCore.resolveDefaultBranchName(cwd, remoteName)),
          Effect.orElseSucceed(() => null),
        ));
      const mergedIntoDefault =
        defaultBranch === null
          ? pr.baseRef === "main" || pr.baseRef === "master"
          : pr.baseRef === defaultBranch;
      if (mergedIntoDefault) {
        shippedByMergedPr = yield* gitCore.resolveCommit({ cwd, revision: "HEAD" }).pipe(
          Effect.map(({ commitSha }) => commitSha === headSha),
          Effect.orElseSucceed(() => false),
        );
      }
    }

    return {
      hasUpstream: details.hasUpstream,
      // A real upstream delta stays; only the no-upstream fallback counts against the base.
      aheadCount: shippedByMergedPr && !details.hasUpstream ? 0 : details.aheadCount,
      behindCount: details.behindCount,
      aheadOfDefaultCount: shippedByMergedPr ? 0 : details.aheadOfDefaultCount,
      pr,
    } satisfies VcsStatusRemoteResult;
  });
  const remoteStatusResultCache = yield* Cache.makeWith((cwd: string) => readRemoteStatus(cwd), {
    capacity: STATUS_RESULT_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? STATUS_RESULT_CACHE_TTL : Duration.zero),
  });
  const invalidateRemoteStatusResultCache = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheKey) => Cache.invalidate(remoteStatusResultCache, cacheKey)),
    );

  const readLookupRemotes = (cwd: string, operation: string) =>
    Effect.flatMap(prLookupGitReads, (shared) => {
      if (isActivePrLookupGitReads(shared, cwd) && shared.remotes !== undefined) {
        return Effect.succeed(shared.remotes);
      }
      return gitCore
        .execute({
          operation,
          cwd,
          args: ["remote"],
          timeoutMs: 5_000,
          routine: true,
        })
        .pipe(
          Effect.map((result) => parseRemoteNames(result.stdout)),
          Effect.tap((remoteNames) =>
            Effect.sync(() => {
              if (isActivePrLookupGitReads(shared, cwd)) {
                shared.remotes = remoteNames;
              }
            }),
          ),
        );
    });
  const readRememberedLookupRemotes = (cwd: string, operation: string, reuseRemembered: boolean) =>
    reuseRemembered
      ? rememberPrLookupGitState(
          cwd,
          "remotes",
          false,
          readLookupRemotes(cwd, operation).pipe(Effect.map((names) => names.join("\n"))),
        ).pipe(Effect.map((remotes) => parseRemoteNames(remotes ?? "")))
      : readLookupRemotes(cwd, operation);
  const readLookupConfigValue = (cwd: string, key: string) =>
    Effect.flatMap(prLookupGitReads, (shared) => {
      if (isActivePrLookupGitReads(shared, cwd)) {
        const cached = shared.configValues.get(key);
        if (cached !== undefined) return Effect.succeed(cached.value);
      }
      const reuseRemembered = canReuseRememberedPrLookupGitState(shared, cwd);
      const readEntry = reuseRemembered
        ? isBranchRemoteOrMergeConfigKey(key)
          ? readRememberedBranchRemoteConfigEntry(cwd, key, false)
          : rememberPrLookupGitStateEntry(
              cwd,
              `config\u0000${key}`,
              false,
              gitCore.readConfigValue(cwd, key),
            )
        : Effect.zipWith(
            Clock.currentTimeMillis,
            gitCore.readConfigValue(cwd, key),
            (readAtMs, value): RememberedPrLookupValue => ({ readAtMs, value }),
          );
      return readEntry.pipe(
        Effect.tap((entry) =>
          Effect.sync(() => {
            if (!reuseRemembered) {
              const singleKey = `${cwd}\u0000config\u0000${key}`;
              const cachedSingle = prLookupGitStateByKey.get(singleKey);
              if (
                cachedSingle !== undefined &&
                cachedSingle.readAtMs <= entry.readAtMs &&
                cachedSingle.value !== entry.value
              ) {
                prLookupGitStateByKey.delete(singleKey);
              }
              if (isBranchRemoteOrMergeConfigKey(key)) {
                invalidateDriftedBranchRemoteBatch(cwd, key, entry.value, entry.readAtMs);
              }
            }
            if (isActivePrLookupGitReads(shared, cwd)) {
              shared.configValues.set(key, entry);
            }
          }),
        ),
        Effect.map((entry) => entry.value),
      );
    });
  const readLookupRemoteUrl = (cwd: string, remoteName: string) =>
    Effect.flatMap(prLookupGitReads, (shared) => {
      if (isActivePrLookupGitReads(shared, cwd)) {
        const cached = shared.remoteUrls.get(remoteName);
        if (cached !== undefined) return Effect.succeed(cached.value);
      }
      const reuseRemembered = canReuseRememberedPrLookupGitState(shared, cwd);
      const readEntry = reuseRemembered
        ? rememberPrLookupGitStateEntry(
            cwd,
            `remoteUrl\u0000${remoteName}`,
            false,
            readRemoteUrl(cwd, remoteName),
          )
        : Effect.zipWith(
            Clock.currentTimeMillis,
            readRemoteUrl(cwd, remoteName),
            (readAtMs, value): RememberedPrLookupValue => ({ readAtMs, value }),
          );
      return readEntry.pipe(
        Effect.tap((entry) =>
          Effect.sync(() => {
            if (!reuseRemembered) {
              const urlKey = `${cwd}\u0000remoteUrl\u0000${remoteName}`;
              const cachedUrl = prLookupGitStateByKey.get(urlKey);
              if (
                cachedUrl !== undefined &&
                cachedUrl.readAtMs <= entry.readAtMs &&
                cachedUrl.value !== entry.value
              ) {
                prLookupGitStateByKey.delete(urlKey);
              }
            }
            if (isActivePrLookupGitReads(shared, cwd)) {
              shared.remoteUrls.set(remoteName, entry);
            }
          }),
        ),
        Effect.map((entry) => entry.value),
      );
    });

  const readConfigValueNullable = (cwd: string, key: string) =>
    readLookupConfigValue(cwd, key).pipe(Effect.orElseSucceed(() => null));
  const readRemoteUrlNullable = (cwd: string, remoteName: string) =>
    readLookupRemoteUrl(cwd, remoteName).pipe(Effect.orElseSucceed(() => null));

  // Whether the remote's host creates change requests in this remote's repository. A host's tools
  // can let configuration, such as gh's default repository, name another one.
  const targetsRemote = Effect.fn("targetsRemote", { attributes: routineSpan })(function* (
    cwd: string,
    remoteName: string,
    remote: { readonly remoteUrl: string | null; readonly repositoryNameWithOwner: string | null },
  ) {
    const provider =
      remote.remoteUrl === null ? null : sourceControlDefinitions.recognizeRemote(remote.remoteUrl);
    if (remote.remoteUrl === null || provider === null) return true;
    const context = { provider, remoteName, remoteUrl: remote.remoteUrl };
    const handle = yield* sourceControlProviders
      .resolveHandle({ cwd, context })
      .pipe(Effect.orElseSucceed(() => null));
    const createsChangeRequestsIn = handle?.provider.createsChangeRequestsIn;
    if (createsChangeRequestsIn === undefined) return true;
    return yield* createsChangeRequestsIn({
      cwd,
      context: handle?.context ?? context,
      repository: remote.repositoryNameWithOwner,
    });
  });

  const resolveHostingProvider = Effect.fn("resolveHostingProvider", { attributes: routineSpan })(
    function* (cwd: string, branch: string | null) {
      const preferredRemoteName =
        branch === null
          ? "origin"
          : ((yield* readConfigValueNullable(cwd, `branch.${branch}.remote`)) ?? "origin");
      const remoteUrl =
        (yield* readRemoteUrlNullable(cwd, preferredRemoteName)) ??
        (yield* readRemoteUrlNullable(cwd, "origin"));

      const provider = remoteUrl ? sourceControlDefinitions.recognizeRemote(remoteUrl) : null;
      if (!remoteUrl || provider?.kind !== "unknown") return provider;
      const handle = yield* sourceControlProviders
        .resolveHandle({
          cwd,
          context: { provider, remoteName: preferredRemoteName, remoteUrl },
        })
        .pipe(Effect.orElseSucceed(() => null));
      return handle?.context?.provider ?? provider;
    },
  );
  const resolveHostingProviderForLocalStatus = (cwd: string, branch: string | null) =>
    Effect.suspend(() => {
      const reads: SharedPrLookupGitReads = {
        open: true,
        queriedProvider: false,
        freshGitState: false,
        useRememberedGitState: false,
        cwd,
        epoch: prLookupEpoch(cwd),
        remotes: undefined,
        configValues: new Map(),
        remoteUrls: new Map(),
        remoteTrackingRemotesByBranch: new Map(),
      };
      // One config read answers both the branch's remote and that remote's URL.
      const preload = Effect.gen(function* () {
        if (branch === null) return;
        const readAtMs = yield* Clock.currentTimeMillis;
        const result = yield* gitCore
          .execute({
            operation: "GitManager.readHostingConfig",
            cwd,
            args: ["config", "-z", "--get-regexp", "^(branch\\..*\\.remote|remote\\..*\\.url)$"],
            allowNonZeroExit: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        // Exit 1 means no key matched; anything else falls back to the individual reads.
        if (result === null || result.exitCode > 1 || result.stdoutTruncated) return;
        const entries = result.stdout.split("\0").map((entry) => entry.split(/\n([^]*)/, 2));
        const branchKey = `branch.${branch}.remote`;
        const remote = trimAsciiWhitespace(
          entries.findLast(([key]) => key === branchKey)?.[1] ?? "",
        );
        reads.configValues.set(branchKey, { readAtMs, value: remote || null });
        for (const name of new Set([remote || "origin", "origin"])) {
          const urlKey = `remote.${name}.url`;
          const urls = entries.filter(([key]) => key === urlKey).map(([, value]) => value ?? "");
          reads.remoteUrls.set(name, { readAtMs, value: yield* fetchUrlFrom(cwd, urls) });
        }
      });
      return Effect.andThen(preload, resolveHostingProvider(cwd, branch)).pipe(
        Effect.provideService(prLookupGitReads, reads),
        Effect.ensuring(
          Effect.sync(() => {
            reads.open = false;
            reads.remoteTrackingRemotesByBranch.clear();
            localStatusGitReads.delete(cwd);
            if (localStatusGitReads.size >= STATUS_RESULT_CACHE_CAPACITY) {
              const oldestCwd = localStatusGitReads.keys().next().value;
              if (oldestCwd !== undefined) localStatusGitReads.delete(oldestCwd);
            }
            localStatusGitReads.set(cwd, reads);
          }),
        ),
      );
    });

  const resolveRemoteRepositoryContext = Effect.fn("resolveRemoteRepositoryContext", {
    attributes: routineSpan,
  })(function* (cwd: string, remoteName: string | null) {
    if (!remoteName) {
      return {
        remoteUrl: null,
        remoteUrlKey: null,
        repositoryNameWithOwner: null,
        ownerLogin: null,
      };
    }

    const remoteUrl = yield* readRemoteUrlNullable(cwd, remoteName);
    let repositoryNameWithOwner = parseRepositoryNameWithOwnerFromRemoteUrl(remoteUrl);
    const knownKind =
      remoteUrl === null ? undefined : sourceControlDefinitions.recognizeRemote(remoteUrl)?.kind;
    // A URL path the generic parser can't settle (a mount, percent escapes, or a known host's own
    // spelling such as TanStack Source's `@owner`) is the host's to read.
    if (
      remoteUrl !== null &&
      /^https?:\/\//iu.test(remoteUrl) &&
      ((repositoryNameWithOwner?.split("/").length ?? 0) > 2 ||
        repositoryNameWithOwner?.includes("%") ||
        (knownKind !== undefined && knownKind !== "unknown"))
    ) {
      const kind = knownKind;
      const provider =
        kind === undefined
          ? undefined
          : yield* (
              kind === "unknown" ? sourceControlProvider(cwd) : sourceControlProviders.get(kind)
            ).pipe(Effect.orElseSucceed(() => undefined));
      repositoryNameWithOwner = parseRepositoryNameWithOwnerFromRemoteUrl(remoteUrl, provider);
    }
    return {
      remoteUrl,
      remoteUrlKey: remoteUrl ? branchLookupRemoteKey(remoteUrl) : null,
      repositoryNameWithOwner,
      ownerLogin: parseRepositoryOwnerLogin(repositoryNameWithOwner),
    };
  });

  const resolveHeadAndOriginContexts = (cwd: string, remoteName: string | null) =>
    remoteName === "origin"
      ? resolveRemoteRepositoryContext(cwd, "origin").pipe(
          Effect.map((origin) => [origin, origin] as const),
        )
      : Effect.all(
          [
            resolveRemoteRepositoryContext(cwd, remoteName),
            resolveRemoteRepositoryContext(cwd, "origin"),
          ],
          { concurrency: "unbounded" },
        );

  const resolveBranchHeadContext = Effect.fn("resolveBranchHeadContext", {
    attributes: routineSpan,
  })(function* (
    cwd: string,
    details: { branch: string; upstreamRef: string | null; remoteName?: string },
  ) {
    const branchRemote =
      details.remoteName ??
      (yield* readConfigValueNullable(cwd, `branch.${details.branch}.remote`));
    const remoteName = publishedRemoteName(branchRemote);
    const headBranchFromUpstream =
      details.upstreamRef && branchRemote !== "."
        ? extractBranchNameFromRemoteRef(details.upstreamRef, { remoteName })
        : "";
    const headBranch = headBranchFromUpstream.length > 0 ? headBranchFromUpstream : details.branch;
    const shouldProbeLocalBranchSelector =
      headBranchFromUpstream.length === 0 || headBranch === details.branch;

    const [remoteRepository, originRepository] = yield* resolveHeadAndOriginContexts(
      cwd,
      remoteName,
    );

    // With no origin to compare against, the only remote is the repository change requests
    // are created in unless the host's own configuration names another, so a branch on it is
    // not a fork. With several remotes, or with that other target, it may still be a fork.
    const isOnlyRemote =
      remoteName !== null &&
      remoteName !== "origin" &&
      originRepository.remoteUrlKey === null &&
      (yield* readLookupRemotes(cwd, "GitManager.resolveBranchHeadContext.remotes").pipe(
        Effect.map((remotes) => remotes.length),
        Effect.orElseSucceed(() => 0),
      )) === 1 &&
      (yield* targetsRemote(cwd, remoteName, remoteRepository));
    const isForeignRemote = remoteName !== null && remoteName !== "origin" && !isOnlyRemote;

    const isCrossRepository =
      (remoteRepository.repositoryNameWithOwner !== null &&
      originRepository.repositoryNameWithOwner !== null
        ? remoteRepository.repositoryNameWithOwner.toLowerCase() !==
          originRepository.repositoryNameWithOwner.toLowerCase()
        : isForeignRemote && remoteRepository.repositoryNameWithOwner !== null) ||
      // A fork as origin, with the host targeting another remote such as upstream.
      (remoteName !== null &&
        !isOnlyRemote &&
        remoteRepository.repositoryNameWithOwner !== null &&
        !(yield* targetsRemote(cwd, remoteName, remoteRepository)));

    const ownerHeadSelector =
      remoteRepository.ownerLogin && headBranch.length > 0
        ? `${remoteRepository.ownerLogin}:${headBranch}`
        : null;
    const remoteAliasHeadSelector =
      remoteName && headBranch.length > 0 ? `${remoteName}:${headBranch}` : null;
    const shouldProbeRemoteOwnedSelectors = isCrossRepository || isForeignRemote;

    const headSelectors: string[] = [];
    if (isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }
    if (shouldProbeLocalBranchSelector) {
      appendUnique(headSelectors, details.branch);
    }
    appendUnique(headSelectors, headBranch !== details.branch ? headBranch : null);
    if (!isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }

    return {
      localBranch: details.branch,
      headBranch,
      headSelectors,
      preferredHeadSelector:
        ownerHeadSelector && isCrossRepository ? ownerHeadSelector : headBranch,
      remoteName,
      headRemoteUrlKey:
        remoteRepository.remoteUrlKey ??
        (remoteName === null ? originRepository.remoteUrlKey : null),
      targetRemoteUrlKey: originRepository.remoteUrlKey,
      headRepositoryNameWithOwner: remoteRepository.repositoryNameWithOwner,
      headRepositoryOwnerLogin: remoteRepository.ownerLogin,
      isCrossRepository,
    } satisfies BranchHeadContext;
  });

  // Remote names can contain slashes; match refs literally.
  const findRemoteTrackingRemote = Effect.fn("findRemoteTrackingRemote", {
    attributes: routineSpan,
  })(function* (cwd: string, branch: string, preferredRemoteName: string | null) {
    if (branch.length === 0) return null;
    const selectPreferredRemote = (matching: ReadonlyArray<string>) => {
      if (preferredRemoteName !== null && matching.includes(preferredRemoteName)) {
        return preferredRemoteName;
      }
      if (matching.includes("origin")) return "origin";
      return matching[0] ?? null;
    };
    const shared = yield* prLookupGitReads;
    const canShare = isActivePrLookupGitReads(shared, cwd) && !shared.queriedProvider;
    if (canShare) {
      const cached = shared.remoteTrackingRemotesByBranch.get(branch);
      if (cached !== undefined) {
        return selectPreferredRemote(cached);
      }
    }
    const canReuseRemembered = canReuseRememberedPrLookupGitState(shared, cwd);
    const remoteNames = yield* readRememberedLookupRemotes(
      cwd,
      "GitManager.findRemoteTrackingRemote.remotes",
      canReuseRemembered,
    );
    if (remoteNames.length === 0) return null;

    let matching: ReadonlyArray<string> | undefined;
    if (canReuseRemembered) {
      const remoteTrackingRefOids = yield* readAllRemoteTrackingRefOids(cwd, false);
      if (remoteTrackingRefOids !== null) {
        matching =
          remoteTrackingRefOids.length === 0
            ? []
            : remoteNames.filter(
                (name) =>
                  findRefOid(remoteTrackingRefOids, `refs/remotes/${name}/${branch}`) !== undefined,
              );
      }
    }
    if (matching === undefined) {
      const refs = new Set(
        (yield* gitCore.execute({
          operation: "GitManager.findRemoteTrackingRemote.refs",
          cwd,
          args: [
            "for-each-ref",
            "--format=%(refname)",
            ...remoteNames.map((name) => `refs/remotes/${name}/${branch}`),
          ],
          timeoutMs: 5_000,
          routine: true,
        })).stdout
          .split("\n")
          .map(trimAsciiWhitespace)
          .filter((ref) => ref.length > 0),
      );
      matching = remoteNames.filter((name) => refs.has(`refs/remotes/${name}/${branch}`));
      if (!canReuseRemembered) {
        if (matching.length > 0) {
          const hasRemotesKey = `${cwd}\u0000hasRemoteTrackingRefs`;
          if (prLookupGitStateByKey.get(hasRemotesKey)?.value === "0") {
            prLookupGitStateByKey.delete(hasRemotesKey);
          }
        }
        const cachedRemotesKey = `${cwd}\u0000remoteTrackingRefOids`;
        const cachedRemotes = prLookupGitStateByKey.get(cachedRemotesKey);
        if (cachedRemotes !== undefined && cachedRemotes.value !== null) {
          const cachedRemoteOids = cachedRemotes.value;
          if (
            remoteNames.some((name) => {
              const remoteRef = `refs/remotes/${name}/${branch}`;
              return (
                (findRefOid(cachedRemoteOids, remoteRef) !== undefined) !== refs.has(remoteRef)
              );
            })
          ) {
            prLookupGitStateByKey.delete(cachedRemotesKey);
          }
        }
      }
    }
    if (isActivePrLookupGitReads(shared, cwd) && !shared.queriedProvider) {
      shared.remoteTrackingRemotesByBranch.set(branch, matching);
    }
    return selectPreferredRemote(matching);
  });

  const findPublishedBranchRemote = Effect.fn("findPublishedBranchRemote", {
    attributes: routineSpan,
  })(function* (cwd: string, branch: string) {
    const localRef = `refs/heads/${branch}`;
    const shared = yield* prLookupGitReads;
    const canReuseRemembered = canReuseRememberedPrLookupGitState(shared, cwd);
    const remoteNames = yield* readRememberedLookupRemotes(
      cwd,
      "GitManager.findPublishedBranchRemote.remotes",
      canReuseRemembered,
    );
    if (remoteNames.length === 0) return null;

    let oidByRef: Map<string, string> | undefined;
    if (canReuseRemembered) {
      const [localBranchRefs, remoteTrackingRefOids] = yield* Effect.all(
        [readAllLocalBranchRefs(cwd), readAllRemoteTrackingRefOids(cwd, false)],
        { concurrency: "unbounded" },
      );
      if (localBranchRefs !== null && remoteTrackingRefOids !== null) {
        oidByRef = new Map<string, string>();
        const localLine = findRefLine(localBranchRefs, localRef);
        const localOid =
          localLine === null ? "" : trimAsciiWhitespace(localLine.split("\u0000")[4] ?? "");
        if (localOid.length > 0) {
          oidByRef.set(localRef, localOid);
        }
        for (const name of remoteNames) {
          const remoteRef = `refs/remotes/${name}/${branch}`;
          const remoteOid = findRefOid(remoteTrackingRefOids, remoteRef);
          if (remoteOid !== undefined) {
            oidByRef.set(remoteRef, remoteOid);
          }
        }
      }
    }
    if (oidByRef === undefined) {
      const refs = yield* gitCore.execute({
        operation: "GitManager.findPublishedBranchRemote",
        cwd,
        args: [
          "for-each-ref",
          "--format=%(refname)%00%(objectname)",
          localRef,
          ...remoteNames.map((name) => `refs/remotes/${name}/${branch}`),
        ],
        timeoutMs: 5_000,
        routine: true,
      });
      const freshOidByRef = new Map(
        refs.stdout
          .split("\n")
          .map((line) => trimAsciiWhitespace(line).split("\u0000"))
          .filter((entry): entry is [string, string] => entry.length === 2),
      );
      oidByRef = freshOidByRef;
      if (!canReuseRemembered) {
        const cachedLocalKey = `${cwd}\u0000localBranchRefs`;
        const cachedLocal = prLookupGitStateByKey.get(cachedLocalKey);
        if (cachedLocal !== undefined && cachedLocal.value !== null) {
          const cachedLine = findRefLine(cachedLocal.value, localRef);
          const cachedLocalOid =
            cachedLine === null
              ? undefined
              : trimAsciiWhitespace(cachedLine.split("\u0000")[4] ?? "") || undefined;
          if (cachedLocalOid !== freshOidByRef.get(localRef)) {
            prLookupGitStateByKey.delete(cachedLocalKey);
          }
        }
        const cachedRemotesKey = `${cwd}\u0000remoteTrackingRefOids`;
        const cachedRemotes = prLookupGitStateByKey.get(cachedRemotesKey);
        if (cachedRemotes !== undefined && cachedRemotes.value !== null) {
          const cachedRemoteOids = cachedRemotes.value;
          if (
            remoteNames.some((name) => {
              const remoteRef = `refs/remotes/${name}/${branch}`;
              return findRefOid(cachedRemoteOids, remoteRef) !== freshOidByRef.get(remoteRef);
            })
          ) {
            prLookupGitStateByKey.delete(cachedRemotesKey);
          }
        }
      }
    }
    const matchingRemoteNames = remoteNames.filter((name) =>
      oidByRef.has(`refs/remotes/${name}/${branch}`),
    );
    if (isActivePrLookupGitReads(shared, cwd) && !shared.queriedProvider) {
      shared.remoteTrackingRemotesByBranch.set(branch, matchingRemoteNames);
    }
    const localOid = oidByRef.get(localRef);
    if (!localOid) return null;

    const remoteRefs = remoteNames.flatMap((name) => {
      const oid = oidByRef.get(`refs/remotes/${name}/${branch}`);
      return oid ? [{ name, oid }] : [];
    });
    const exactRemotes = remoteRefs.filter((remote) => remote.oid === localOid);
    if (exactRemotes.length > 1) return null;
    let remoteName = exactRemotes[0]?.name;
    if (remoteName === undefined) {
      const ancestorRemotes = yield* Effect.forEach(
        remoteRefs,
        (remote) =>
          gitCore
            .execute({
              operation: "GitManager.findPublishedBranchRemote.ancestor",
              cwd,
              args: ["merge-base", "--is-ancestor", remote.oid, localOid],
              allowNonZeroExit: true,
              timeoutMs: 5_000,
              routine: true,
            })
            .pipe(
              Effect.flatMap((result) => {
                // Exit 1 means non-ancestor; other failures must reject inference rather than pick another fork.
                if (result.exitCode === 0) return Effect.succeed(remote.name);
                if (result.exitCode === 1) return Effect.succeed(null);
                return new GitCommandError({
                  operation: "GitManager.findPublishedBranchRemote.ancestor",
                  command: "git merge-base --is-ancestor",
                  cwd,
                  exitCode: result.exitCode,
                  detail: "Ancestry probe failed; rejecting ancestry inference.",
                });
              }),
            ),
        { concurrency: "unbounded" },
      );
      const matches = ancestorRemotes.filter((name) => name !== null);
      if (matches.length !== 1) return null;
      remoteName = matches[0];
    }
    if (remoteName === undefined) return null;
    const remoteUrl = yield* readRemoteUrlNullable(cwd, remoteName);
    return remoteUrl === null ? null : remoteName;
  });

  // worktree add can set the branch's base as upstream; that is not its published PR head.
  const resolveLookupHeadContext = Effect.fn("resolveLookupHeadContext", {
    attributes: routineSpan,
  })(function* (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
      localBranchExists?: boolean;
      remoteName?: string;
    },
  ) {
    const headContext = yield* resolveBranchHeadContext(cwd, details);
    if (
      details.localBranchExists !== false &&
      (details.upstreamRef === null || headContext.remoteName === null)
    ) {
      const remoteName = yield* findPublishedBranchRemote(cwd, details.branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (remoteName !== null && remoteName !== headContext.remoteName) {
        return {
          headContext: yield* resolveBranchHeadContext(cwd, {
            branch: details.branch,
            upstreamRef: null,
            remoteName,
          }),
          lookup: true,
        };
      }
    }
    // A fork's default branch can be a PR head. When that fork is origin it is also where new
    // branches start, so only a branch made for a pull request takes it as its head.
    const tracksForkHead =
      headContext.isCrossRepository &&
      (headContext.remoteName !== "origin" || isPullRequestWorktreeLocalBranchName(details.branch));
    if (headContext.headBranch === details.branch || tracksForkHead) {
      return { headContext, lookup: true };
    }
    const upstreamHeadIsBase =
      headContext.headBranch === details.defaultBranch ||
      (details.defaultBranch === null &&
        (headContext.headBranch === "main" || headContext.headBranch === "master")) ||
      headContext.headBranch ===
        (yield* gitCore.readBranchBase(cwd, details.branch).pipe(Effect.orElseSucceed(() => null)));
    if (!upstreamHeadIsBase) {
      return { headContext, lookup: true };
    }
    const remoteName = yield* findRemoteTrackingRemote(
      cwd,
      details.branch,
      headContext.remoteName,
    ).pipe(Effect.orElseSucceed(() => null));
    if (remoteName === null) {
      return { headContext, lookup: false };
    }
    const ownNameContext = yield* resolveBranchHeadContext(cwd, {
      branch: details.branch,
      upstreamRef: null,
      remoteName,
    });
    return { headContext: ownNameContext, lookup: true };
  });

  const isUnpublishedBranch = Effect.fn("isUnpublishedBranch", {
    attributes: routineSpan,
  })(function* (cwd: string, headContext: Pick<BranchHeadContext, "headBranch" | "localBranch">) {
    if (headContext.headBranch.length === 0) {
      return false;
    }
    const readHasRemoteTrackingRefs = Effect.flatMap(prLookupGitReads, (shared) =>
      rememberPrLookupGitState(
        cwd,
        "hasRemoteTrackingRefs",
        isActivePrLookupGitReads(shared, cwd) && shared.freshGitState,
        gitCore
          .execute({
            operation: "GitManager.isUnpublishedBranch",
            cwd,
            args: ["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes"],
            timeoutMs: 15_000,
            routine: true,
          })
          .pipe(Effect.map((result) => (result.stdout.trim().length > 0 ? "1" : "0"))),
      ),
    ).pipe(Effect.map((value) => value === "1"));

    return yield* Effect.gen(function* () {
      const configuredRemote = yield* readLookupConfigValue(
        cwd,
        `branch.${headContext.localBranch}.remote`,
      );
      if (configuredRemote !== null && configuredRemote !== ".") {
        const configuredMerge = yield* readLookupConfigValue(
          cwd,
          `branch.${headContext.localBranch}.merge`,
        );
        if (configuredMerge !== null) {
          return false;
        }
      }

      const trackedRemote = yield* findRemoteTrackingRemote(cwd, headContext.headBranch, null);
      if (trackedRemote !== null) {
        return false;
      }

      const shared = yield* prLookupGitReads;
      if (canReuseRememberedPrLookupGitState(shared, cwd)) {
        const allRemoteTrackingRefOids = yield* readAllRemoteTrackingRefOids(cwd, false);
        if (allRemoteTrackingRefOids !== null) {
          return allRemoteTrackingRefOids.trim().length > 0;
        }
      }

      const tracksAnyRemote = yield* readHasRemoteTrackingRefs;
      if (isActivePrLookupGitReads(shared, cwd) && shared.freshGitState) {
        const cachedRemotesKey = `${cwd}\u0000remoteTrackingRefOids`;
        const cachedRemotes = prLookupGitStateByKey.get(cachedRemotesKey);
        if (
          cachedRemotes !== undefined &&
          cachedRemotes.value !== null &&
          cachedRemotes.value.trim().length > 0 !== tracksAnyRemote
        ) {
          prLookupGitStateByKey.delete(cachedRemotesKey);
        }
      }
      return tracksAnyRemote;
    }).pipe(Effect.orElseSucceed(() => false));
  });

  // A branch whose upstream is on another forge than the checkout's remotes name (a TanStack
  // Source companion in a GitHub checkout) has its pull request on that forge.
  const branchChangeRequestProvider = Effect.fn("GitManager.branchChangeRequestProvider")(
    function* (cwd: string, remoteName: string | null) {
      const provider = yield* sourceControlProvider(cwd);
      if (remoteName === null) return provider;
      const remoteUrl = yield* readRemoteUrlNullable(cwd, remoteName);
      const remoteProvider =
        remoteUrl === null ? null : sourceControlDefinitions.recognizeRemote(remoteUrl);
      if (
        remoteUrl === null ||
        remoteProvider === null ||
        remoteProvider.kind === "unknown" ||
        remoteProvider.kind === provider.kind
      )
        return provider;
      return (yield* sourceControlProviders.resolveHandle({
        cwd,
        context: { provider: remoteProvider, remoteName, remoteUrl },
      })).provider;
    },
  );

  const findOpenPr = Effect.fn("findOpenPr")(function* (
    cwd: string,
    headContext: Pick<
      BranchHeadContext,
      | "headBranch"
      | "headSelectors"
      | "headRepositoryNameWithOwner"
      | "headRepositoryOwnerLogin"
      | "isCrossRepository"
      | "remoteName"
    >,
    ownerHeadSelector?: string,
    resolvedProvider?: SourceControlProvider.SourceControlProvider["Service"],
    baseBranch?: string,
  ) {
    const provider =
      resolvedProvider ?? (yield* branchChangeRequestProvider(cwd, headContext.remoteName));
    const probe = headBranchProbe(provider, headContext.headSelectors, "open", ownerHeadSelector);
    for (const headSelector of probe.headSelectors) {
      const pullRequests = yield* provider.listChangeRequests({
        cwd,
        headSelector,
        state: "open",
        // Filtering by base happens after the host's limit, so one result can hide the match.
        limit: baseBranch === undefined ? probe.limit : Math.max(probe.limit, 20),
      });
      const normalizedPullRequests = pullRequests.map(toPullRequestInfo);

      const firstPullRequest = normalizedPullRequests.find(
        (pullRequest) =>
          matchesBranchHeadContext(pullRequest, headContext) &&
          (baseBranch === undefined || pullRequest.baseRefName === baseBranch),
      );
      if (firstPullRequest) {
        return {
          ...firstPullRequest,
          state: "open",
          updatedAt: Option.none(),
        } satisfies PullRequestInfo;
      }
    }

    return null;
  });

  // A host that targets another repository (gh's upstream) misses a pull request merged
  // inside the branch's own repository. Kept out of status so it cannot hide Create PR upstream.
  const findMergedPrInHeadRepository = Effect.fn("findMergedPrInHeadRepository")(function* (
    cwd: string,
    headContext: BranchHeadContext,
  ) {
    if (!headContext.isCrossRepository || headContext.headRepositoryNameWithOwner === null) {
      return null;
    }
    const provider = yield* sourceControlProviders.resolve({ cwd, refresh: true });
    if (provider.createsChangeRequestsIn === undefined) return null;
    const sameRepository = { ...headContext, isCrossRepository: false };
    const pullRequests = yield* provider.listChangeRequests({
      cwd,
      headSelector: headContext.headBranch,
      state: "all",
      limit: 20,
      repository: headContext.headRepositoryNameWithOwner,
    });
    const merged = pullRequests
      .map(toPullRequestInfo)
      .filter((pr) => pr.state === "merged" && matchesBranchHeadContext(pr, sameRepository));
    return Arr.sort(merged, pullRequestUpdatedAtDescOrder)[0] ?? null;
  });

  const authFailures = yield* Cache.make<string, SourceControlProviderError>({
    capacity: PR_LOOKUP_CACHE_CAPACITY,
    timeToLive: Duration.minutes(5),
    lookup: () => Effect.die("authFailures entries are populated via Cache.set"),
  });
  const clearAuthFailures = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheCwd) =>
        Cache.keys(authFailures).pipe(
          Effect.flatMap((keys) => {
            const normalizedSuffix = `\u0000${cacheCwd}`;
            const rawSuffix = `\u0000${cwd}`;
            const matching = [...keys].filter(
              (key) => key.endsWith(normalizedSuffix) || key.endsWith(rawSuffix),
            );
            return Effect.forEach(matching, (key) => Cache.invalidate(authFailures, key), {
              discard: true,
            });
          }),
        ),
      ),
    );
  const clearAuthFailedPrLookups = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheCwd) => {
        const prefix = `${cacheCwd}\u0000`;
        const rawPrefix = `${cwd}\u0000`;
        const matching = [...authFailedPrLookupKeys].filter(
          (key) => key.startsWith(prefix) || key.startsWith(rawPrefix),
        );
        return Effect.forEach(
          matching,
          (key) => {
            authFailedPrLookupKeys.delete(key);
            prLookupFailureStreakByKey.delete(key);
            return Cache.invalidate(prLookupCache, key);
          },
          { discard: true },
        );
      }),
    );
  const resolveLookupHeadSha = Effect.fnUntraced(function* (
    cwd: string,
    headContext: BranchHeadContext,
  ) {
    const read = (ref: string) =>
      gitCore
        .execute({
          operation: "GitManager.findLatestPrForHeadContext.headSha",
          cwd,
          args: ["rev-parse", "--verify", "--quiet", ref],
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          routine: true,
        })
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() || null : null)),
          Effect.orElseSucceed(() => null),
        );
    const local = yield* read(`refs/heads/${headContext.localBranch}`);
    if (local !== null) return local;
    if (headContext.remoteName === null) return null;
    return yield* read(`refs/remotes/${headContext.remoteName}/${headContext.headBranch}`);
  });
  const findLatestPrForHeadContext = Effect.fn("findLatestPrForHeadContext")(function* (
    cwd: string,
    headContext: BranchHeadContext,
    defaultBranch: string | null,
  ) {
    const parsedByNumber = new Map<number, PullRequestInfo>();

    const provider = yield* branchChangeRequestProvider(cwd, headContext.remoteName);
    const cacheCwd = yield* normalizeStatusCacheKey(cwd);
    const authKey = `${provider.kind}\u0000${cacheCwd}`;
    const authFailure = yield* Cache.getOption(authFailures, authKey);
    if (Option.isSome(authFailure)) return yield* authFailure.value;
    let branchCache: {
      readonly cache: MeituanExternalStatusCache.MeituanExternalStatusCache["Service"];
      readonly canonicalKey: string;
      readonly headSha: string;
    } | null = null;
    if (provider.kind === "meituan" && Option.isSome(meituanCache)) {
      const repositoryKey = meituanBranchRepositoryKey(headContext);
      if (repositoryKey !== null) {
        const headSha = yield* resolveLookupHeadSha(cwd, headContext);
        if (headSha !== null) {
          branchCache = {
            cache: meituanCache.value,
            canonicalKey: MeituanExternalStatusCache.meituanPrBranchCacheKey({
              repositoryKey,
              branch: headContext.headBranch,
              headSha,
            }),
            headSha,
          };
        }
      }
    }
    if (branchCache !== null && !(yield* bypassBranchPullRequestCache)) {
      const cached = yield* branchCache.cache.get({
        service: "sourceControl",
        kind: "pr_branch",
        canonicalKey: branchCache.canonicalKey,
        ttlMs: (entry) =>
          entry.state === "closed"
            ? MeituanExternalStatusCache.MEITUAN_PR_CLOSED_TTL_MS
            : MeituanExternalStatusCache.MEITUAN_PR_OPEN_TTL_MS,
      });
      if (Option.isSome(cached)) {
        const decoded = yield* decodeCachedBranchPullRequest(cached.value.payloadJson).pipe(
          Effect.option,
        );
        if (Option.isSome(decoded)) return pullRequestInfoFromCached(decoded.value);
      }
    }
    const rememberLatest = (pr: PullRequestInfo | null) => {
      if (pr === null || branchCache === null) return Effect.succeed(pr);
      const cache = branchCache;
      return encodeCachedBranchPullRequest(cachedBranchPullRequestFields(pr)).pipe(
        Effect.option,
        Effect.flatMap((encoded) =>
          Option.isSome(encoded)
            ? cache.cache.put({
                service: "sourceControl",
                kind: "pr_branch",
                canonicalKey: cache.canonicalKey,
                state: pr.state,
                isTerminal:
                  pr.state === "merged" &&
                  (pr.headSha === undefined ||
                    pr.headSha.toLowerCase() === cache.headSha.toLowerCase()),
                payloadJson: encoded.value,
              })
            : Effect.void,
        ),
        Effect.as(pr),
      );
    };
    const probe = headBranchProbe(
      provider,
      headContext.headSelectors,
      "all",
      headContext.headBranch === defaultBranch && headContext.headRepositoryOwnerLogin
        ? `${headContext.headRepositoryOwnerLogin}:${defaultBranch}`
        : undefined,
    );
    let pageWasFull = false;
    for (const headSelector of probe.headSelectors) {
      const read = provider
        .listChangeRequests({
          cwd,
          headSelector,
          state: "all",
          limit: probe.limit,
        })
        .pipe(
          Effect.tap(() => Cache.invalidate(authFailures, authKey)),
          Effect.tapError((error) =>
            isSourceControlAuthError(error) ? Cache.set(authFailures, authKey, error) : Effect.void,
          ),
        );
      const pullRequests = yield* probe.batches ? read : withBackgroundPermit(read);
      pageWasFull ||= pullRequests.length >= probe.limit;

      for (const pr of pullRequests.map(toPullRequestInfo)) {
        if (!matchesBranchHeadContext(pr, headContext)) {
          continue;
        }
        parsedByNumber.set(pr.number, pr);
      }
    }
    const parsed = Arr.sort(parsedByNumber.values(), pullRequestUpdatedAtDescOrder);

    const latestOpenPr = parsed.find((pr) => pr.state === "open");
    if (latestOpenPr) {
      return yield* rememberLatest(latestOpenPr);
    }
    // Forks reusing the head name can fill the page before the branch's own open PR.
    if (pageWasFull) {
      const read = findOpenPr(
        cwd,
        headContext,
        headContext.headRepositoryOwnerLogin
          ? `${headContext.headRepositoryOwnerLogin}:${headContext.headBranch}`
          : undefined,
        provider,
      );
      const openPr = yield* withBackgroundPermit(read);
      if (openPr) return yield* rememberLatest(openPr);
    }
    return yield* rememberLatest(parsed[0] ?? null);
  });
  const buildCompletionToast = Effect.fn("buildCompletionToast")(function* (
    cwd: string,
    result: Pick<GitRunStackedActionResult, "action" | "branch" | "commit" | "push" | "pr">,
  ) {
    const terms = yield* changeRequestTermsFor(cwd);
    const summary = summarizeGitActionResult(result, terms);
    let latestOpenPr: PullRequestInfo | null = null;
    let currentBranchIsDefault = false;
    let finalBranchContext: {
      branch: string;
      upstreamRef: string | null;
      hasUpstream: boolean;
    } | null = null;

    const finalStatus =
      result.action === "commit"
        ? null
        : yield* gitCore
            .statusDetailsRemote(cwd, { refreshUpstream: false, includeAheadOfDefault: false })
            .pipe(Effect.orElseSucceed(() => null));
    if (finalStatus?.branch) {
      finalBranchContext = {
        branch: finalStatus.branch,
        upstreamRef: finalStatus.upstreamRef,
        hasUpstream: finalStatus.hasUpstream,
      };
      currentBranchIsDefault = finalStatus.isDefaultBranch;
    }

    const explicitResultPr =
      (result.pr.status === "created" || result.pr.status === "opened_existing") && result.pr.url
        ? {
            url: result.pr.url,
            state: "open" as const,
          }
        : null;
    const shouldLookupExistingOpenPr =
      (result.action === "commit_push" || result.action === "push") &&
      result.push.status === "pushed" &&
      result.branch.status !== "created" &&
      !currentBranchIsDefault &&
      explicitResultPr === null &&
      finalBranchContext?.hasUpstream === true;

    if (shouldLookupExistingOpenPr && finalBranchContext) {
      latestOpenPr = yield* resolveBranchHeadContext(cwd, {
        branch: finalBranchContext.branch,
        upstreamRef: finalBranchContext.upstreamRef,
      }).pipe(
        Effect.flatMap((headContext) => findOpenPr(cwd, headContext)),
        Effect.orElseSucceed(() => null),
      );
    }

    const openPr = latestOpenPr ?? explicitResultPr;

    const cta =
      result.action === "commit" && result.commit.status === "created"
        ? {
            kind: "run_action" as const,
            label: "Push",
            action: { kind: "push" as const },
          }
        : (result.action === "push" ||
              result.action === "create_pr" ||
              result.action === "commit_push" ||
              result.action === "commit_push_pr") &&
            openPr?.url &&
            (!currentBranchIsDefault ||
              result.pr.status === "created" ||
              result.pr.status === "opened_existing")
          ? {
              kind: "open_pr" as const,
              label: `View ${terms.shortLabel}`,
              url: openPr.url,
            }
          : (result.action === "push" || result.action === "commit_push") &&
              result.push.status === "pushed" &&
              finalStatus !== null &&
              !currentBranchIsDefault
            ? {
                kind: "run_action" as const,
                label: `Create ${terms.shortLabel}`,
                action: { kind: "create_pr" as const },
              }
            : {
                kind: "none" as const,
              };

    return {
      ...summary,
      cta,
    };
  });

  const resolvePrBase = Effect.fn("resolvePrBase")(function* (
    cwd: string,
    branch: string,
    upstreamRef: string | null,
    headContext: Pick<BranchHeadContext, "isCrossRepository" | "remoteName">,
  ) {
    const configuredRef = yield* gitCore.readConfigValue(cwd, `branch.${branch}.t3-merge-base-ref`);
    if (configuredRef?.startsWith("refs/heads/") || configuredRef?.startsWith("refs/remotes/")) {
      const configuredBranch = yield* gitCore.resolveBranchName(cwd, configuredRef);
      if (configuredBranch) return { baseBranch: configuredBranch, baseRef: configuredRef };
    }

    const configured = yield* gitCore.readBranchBase(cwd, branch);
    if (configured) {
      const localRef = configured.startsWith("refs/") ? configured : `refs/heads/${configured}`;
      const localBranch = yield* gitCore.resolveBranchName(cwd, localRef);
      if (localBranch) {
        const shadowsRemote =
          configured.includes("/") &&
          !configured.startsWith("refs/") &&
          (yield* gitCore.resolveBranchName(cwd, `refs/remotes/${configured}`)) !== null;
        return {
          baseBranch: localBranch,
          baseRef: configured.startsWith("refs/") || shadowsRemote ? localRef : localBranch,
        };
      }
      if (configured.includes("/") && !configured.startsWith("refs/")) {
        const remoteRef = `refs/remotes/${configured}`;
        const remoteBranch = yield* gitCore.resolveBranchName(cwd, remoteRef);
        if (remoteBranch) return { baseBranch: remoteBranch, baseRef: remoteRef };
      }
      const configuredBranch = yield* gitCore.resolveBranchName(cwd, configured);
      if (configuredBranch) return { baseBranch: configuredBranch, baseRef: configuredBranch };
    }

    if (upstreamRef && !headContext.isCrossRepository) {
      const upstreamBranch = extractBranchNameFromRemoteRef(upstreamRef, {
        remoteName: headContext.remoteName,
      });
      if (upstreamBranch.length > 0 && upstreamBranch !== branch) {
        return { baseBranch: upstreamBranch, baseRef: upstreamBranch };
      }
    }

    const defaultFromProvider = yield* sourceControlProvider(cwd).pipe(
      Effect.flatMap((provider) => provider.getDefaultBranch({ cwd })),
      Effect.orElseSucceed(() => null),
    );
    if (defaultFromProvider) {
      return { baseBranch: defaultFromProvider, baseRef: defaultFromProvider };
    }

    const defaultFromRemote = yield* gitCore.resolvePrimaryRemoteName(cwd).pipe(
      Effect.flatMap((remoteName) => gitCore.resolveDefaultBranchName(cwd, remoteName)),
      Effect.orElseSucceed(() => null),
    );
    if (defaultFromRemote) {
      return { baseBranch: defaultFromRemote, baseRef: defaultFromRemote };
    }

    return { baseBranch: "main", baseRef: "main" };
  });

  const resolveBaseRangeRef = Effect.fn("resolveBaseRangeRef")(function* (
    cwd: string,
    baseBranch: string,
  ) {
    if (baseBranch.startsWith("refs/")) return baseBranch;
    const remoteName = yield* gitCore
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    if (!remoteName) return baseBranch;

    return yield* gitCore
      .resolveRemoteTrackingCommit({
        cwd,
        refName: baseBranch,
        fallbackRemoteName: remoteName,
      })
      .pipe(
        Effect.map((resolved) => resolved.commitSha),
        Effect.orElseSucceed(() => baseBranch),
      );
  });

  const resolveCommitAndBranchSuggestion = Effect.fn("resolveCommitAndBranchSuggestion")(
    function* (input: {
      cwd: string;
      branch: string | null;
      commitMessage?: string;
      includeBranch?: boolean;
      filePaths?: readonly string[];
      settings: SourceControlTextGenerationSettings;
    }) {
      const customCommit = parseCustomCommitMessage(input.commitMessage ?? "");
      const context = yield* gitCore.prepareCommitContext(input.cwd, input.filePaths, {
        includePatch: customCommit === null,
      });
      if (!context) {
        return null;
      }

      if (customCommit) {
        return {
          subject: customCommit.subject,
          body: customCommit.body,
          ...(input.includeBranch
            ? { branch: sanitizeFeatureBranchName(customCommit.subject) }
            : {}),
          commitMessage: formatCommitMessage(customCommit.subject, customCommit.body),
        };
      }

      const policy = yield* resolveStylePolicy(input.cwd, input.settings);

      const generated = yield* textGeneration
        .generateCommitMessage({
          cwd: input.cwd,
          branch: input.branch,
          stagedSummary: limitContext(context.stagedSummary, 8_000),
          stagedPatch: limitContext(context.stagedPatch, 50_000),
          ...(input.includeBranch ? { includeBranch: true } : {}),
          ...(policy ? { policy } : {}),
          modelSelection: input.settings.modelSelection,
          ...(input.settings.sessionModelSelection
            ? { sessionModelSelection: input.settings.sessionModelSelection }
            : {}),
          projectId: input.settings.projectId,
        })
        .pipe(
          Effect.map((result) =>
            sanitizeCommitMessage(result, policy?.kind === "conventional_commits"),
          ),
        );

      return {
        subject: generated.subject,
        body: generated.body,
        ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
        commitMessage: formatCommitMessage(generated.subject, generated.body),
      };
    },
  );

  const runCommitStep = Effect.fn("runCommitStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    action: "commit" | "commit_push" | "commit_push_pr",
    branch: string | null,
    commitMessage?: string,
    preResolvedSuggestion?: CommitAndBranchSuggestion,
    filePaths?: readonly string[],
    progressReporter?: GitActionProgressReporter,
    actionId?: string,
    expectedBranch?: string,
  ) {
    const emit = (event: GitActionProgressPayload) =>
      progressReporter && actionId
        ? progressReporter.publish({
            actionId,
            cwd,
            action,
            ...event,
          } as GitActionProgressEvent)
        : Effect.void;

    const customCommit = parseCustomCommitMessage(commitMessage ?? "");
    let suggestion: CommitAndBranchSuggestion | null | undefined =
      preResolvedSuggestion ??
      (customCommit && {
        ...customCommit,
        commitMessage: formatCommitMessage(customCommit.subject, customCommit.body),
      });
    if (!suggestion) {
      const needsGeneration = !commitMessage?.trim();
      if (needsGeneration) {
        yield* emit({
          kind: "phase_started",
          phase: "commit",
          label: "Generating commit message...",
        });
      }
      suggestion = yield* resolveCommitAndBranchSuggestion({
        cwd,
        branch,
        ...(commitMessage ? { commitMessage } : {}),
        ...(filePaths ? { filePaths } : {}),
        settings,
      });
    }
    if (!suggestion) {
      return { status: "skipped_no_changes" as const };
    }

    yield* emit({
      kind: "phase_started",
      phase: "commit",
      label: "Committing...",
    });

    let currentHookName: string | null = null;
    const commitProgress =
      progressReporter && actionId
        ? {
            onOutputLine: ({ stream, text }: { stream: "stdout" | "stderr"; text: string }) => {
              const sanitized = sanitizeProgressText(text);
              if (!sanitized) {
                return Effect.void;
              }
              return emit({
                kind: "hook_output",
                hookName: currentHookName,
                stream,
                text: sanitized,
              });
            },
            onHookStarted: (hookName: string) => {
              currentHookName = hookName;
              return emit({
                kind: "hook_started",
                hookName,
              });
            },
            onHookFinished: ({
              hookName,
              exitCode,
              durationMs,
            }: {
              hookName: string;
              exitCode: number | null;
              durationMs: number | null;
            }) => {
              if (currentHookName === hookName) {
                currentHookName = null;
              }
              return emit({
                kind: "hook_finished",
                hookName,
                exitCode,
                durationMs,
              });
            },
          }
        : null;
    const committed = yield* gitCore
      .commit(cwd, suggestion.subject, suggestion.body, {
        timeoutMs: COMMIT_TIMEOUT_MS,
        ...(expectedBranch !== undefined ? { expectedBranch } : {}),
        stage: {
          ...(filePaths ? { filePaths } : {}),
          ...(!preResolvedSuggestion && customCommit ? { unverified: true } : {}),
        },
        ...(commitProgress ? { progress: commitProgress } : {}),
      })
      .pipe(Effect.catchTags({ GitNothingToCommitError: () => Effect.succeed(null) }));
    if (!committed) {
      return { status: "skipped_no_changes" as const };
    }
    const { commitSha, indexSyncFailed = false } = committed;
    if (currentHookName !== null) {
      yield* emit({
        kind: "hook_finished",
        hookName: currentHookName,
        exitCode: 0,
        durationMs: null,
      });
      currentHookName = null;
    }
    return {
      status: "created" as const,
      commitSha,
      subject: suggestion.subject,
      indexSyncFailed,
    };
  });

  const ensurePrHeadIsNotBase = Effect.fn("ensurePrHeadIsNotBase")(function* (
    cwd: string,
    status: { branch: string; upstreamRef: string | null; hasUpstream: boolean },
    changeRequestLabel: string,
  ) {
    const target = yield* gitCore.resolvePushTarget(cwd, status);
    if (!target) return;
    const headContext = yield* resolveBranchHeadContext(cwd, {
      branch: status.branch,
      upstreamRef: `${target.remoteName}/${target.branchName}`,
      remoteName: target.remoteName,
    });
    if (headContext.isCrossRepository) return;
    const { baseBranch } = yield* resolvePrBase(
      cwd,
      status.branch,
      status.upstreamRef,
      headContext,
    );
    if (baseBranch !== target.branchName) return;
    if (yield* findOpenPr(cwd, headContext)) return;
    return yield* new GitManagerError({
      operation: "runStackedAction",
      cwd,
      reason: "head-is-base",
      detail: `${baseBranch} is the base branch. Check out a feature branch to create ${changeRequestLabel}.`,
    });
  });

  const verifyPublishedPrHead = Effect.fn("GitManager.verifyPublishedPrHead")(function* (
    cwd: string,
    branch: string,
    target: { readonly remoteName: string; readonly branchName: string } | null,
  ) {
    if (target) {
      const remoteRef = `refs/heads/${target.branchName}`;
      const { commitSha } = yield* gitCore.resolveCommit({ cwd, revision: `refs/heads/${branch}` });
      const result = yield* gitCore.execute({
        operation: "GitManager.verifyPublishedPrHead",
        cwd,
        args: ["ls-remote", "--refs", "--exit-code", "--", target.remoteName, remoteRef],
        allowNonZeroExit: true,
        timeoutMs: 20_000,
      });
      if (result.stdoutTruncated || (result.exitCode !== 0 && result.exitCode !== 2)) {
        return yield* new GitManagerError({
          operation: "runPrStep",
          cwd,
          detail: "Could not verify the remote branch for the pull request.",
        });
      }
      // Git can also return refs with the same suffix. Only the exact branch is the PR head.
      const published = result.stdout
        .split("\n")
        .map((line) => line.split("\t"))
        .find(([, ref]) => ref === remoteRef)?.[0];
      if (published === commitSha) {
        return {
          remoteName: target.remoteName,
          upstreamRef: `${target.remoteName}/${target.branchName}`,
        };
      }
      if (published !== undefined) {
        return yield* new GitManagerError({
          operation: "runPrStep",
          cwd,
          reason: "unpushed-commits",
          detail:
            "The remote branch points to a different commit. Push before opening the pull request.",
        });
      }
    }

    return yield* new GitManagerError({
      operation: "runPrStep",
      cwd,
      reason: "not-pushed",
      detail: "Current branch has not been pushed. Push before creating a PR.",
    });
  });

  const openPrFromBranch = Effect.fn("openPrFromBranch")(function* <E>(
    cwd: string,
    fallbackBranch: string | null,
    emit: GitActionProgressEmitter,
    pushRemoteRef: { readonly remoteName: string; readonly upstreamRef: string } | undefined,
    requestedBase: string | undefined,
    draft: boolean,
    content: (input: {
      readonly provider: SourceControlProvider.SourceControlProvider["Service"];
      readonly baseBranch: string;
      readonly baseRef: string;
      readonly headBranch: string;
    }) => Effect.Effect<{ readonly title: string; readonly body: string }, E>,
    expectedBranch?: string,
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const terms = sourceControlDefinitions.get(provider.kind).changeRequest;
    // The caller pushed or refreshed the upstream just before this, so the local refs are current.
    const details = yield* gitCore.statusDetailsRemote(cwd, {
      refreshUpstream: false,
      includeAheadOfDefault: false,
    });
    yield* requireHeadBranch({ cwd, headBranch: expectedBranch }, details.branch);
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        reason: "detached-head",
        detail: "Cannot create a pull request from detached HEAD.",
      });
    }
    // A restricted fetch refspec can leave a published branch without a local upstream.
    // In that case Git's ahead count is relative to the base, so verify the actual PR head.
    const headRef = details.hasUpstream
      ? pushRemoteRef
      : yield* verifyPublishedPrHead(
          cwd,
          branch,
          pushRemoteRef
            ? {
                remoteName: pushRemoteRef.remoteName,
                branchName: extractBranchNameFromRemoteRef(pushRemoteRef.upstreamRef, {
                  remoteName: pushRemoteRef.remoteName,
                }),
              }
            : yield* gitCore.resolvePushTarget(cwd, { branch, hasUpstream: false }),
        );

    // A separate push remote receives the commits while the branch keeps tracking its upstream.
    const headContext = yield* resolveBranchHeadContext(
      cwd,
      headRef ? { branch, ...headRef } : { branch, upstreamRef: details.upstreamRef },
    );

    // A head can have open PRs into several bases; only one into the requested base is this PR.
    const existing = yield* findOpenPr(cwd, headContext, undefined, undefined, requestedBase);
    if (existing) {
      return {
        status: "opened_existing" as const,
        openedAsDraft: false,
        url: existing.url,
        number: existing.number,
        baseBranch: existing.baseRefName,
        headBranch: existing.headRefName,
        title: existing.title,
      };
    }

    // A PR opened from the remote branch would leave out commits not pushed yet. The ahead
    // count is against the upstream, which a push to a separate push remote leaves behind.
    if (details.hasUpstream && !pushRemoteRef && details.aheadCount > 0) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        reason: "unpushed-commits",
        detail: `The branch has ${details.aheadCount} unpushed commit${details.aheadCount === 1 ? "" : "s"}. Push before opening the PR.`,
      });
    }
    const resolved = yield* resolvePrBase(cwd, branch, details.upstreamRef, headContext);
    const baseBranch = requestedBase ?? resolved.baseBranch;
    const generated = yield* content({
      provider,
      baseBranch,
      baseRef: requestedBase ?? resolved.baseRef,
      headBranch: headContext.headBranch,
    });
    const bodyFile = path.join(
      tempDir,
      `t3code-pr-body-${process.pid}-${yield* randomUUIDv4(cwd)}.md`,
    );
    yield* fileSystem.writeFileString(bodyFile, generated.body).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "runPrStep",
            cwd,
            reason: "body-not-written",
            detail: "Failed to write pull request body temp file.",
            cause,
          }),
      ),
    );
    yield* emit({
      kind: "phase_started",
      phase: "pr",
      label: `Creating ${terms.singular}...`,
    });
    const openedAsDraft = draft && provider.createsDraftChangeRequests === true;
    const createdDirectly = yield* provider
      .createChangeRequest({
        cwd,
        baseRefName: baseBranch,
        headSelector: headContext.preferredHeadSelector,
        ...(provider.kind === "gitlab" &&
        headContext.isCrossRepository &&
        headContext.headRepositoryNameWithOwner
          ? {
              source: {
                repository: headContext.headRepositoryNameWithOwner,
                refName: headContext.headBranch,
              },
            }
          : {}),
        title: generated.title,
        bodyFile,
        ...(draft ? { draft: true } : {}),
      })
      .pipe(Effect.ensuring(fileSystem.remove(bodyFile).pipe(Effect.ignore)));

    // The PR already exists at this point, so a failed lookup only loses its metadata.
    const created =
      createdDirectly ??
      (yield* findOpenPr(cwd, headContext, undefined, provider, baseBranch).pipe(
        Effect.catch((error) =>
          Effect.logWarning("GitManager.runPrStep lookup after create failed", {
            provider: provider.kind,
            errorTag: error._tag,
          }).pipe(Effect.as(null)),
        ),
      ));
    if (!created) {
      return {
        status: "created" as const,
        openedAsDraft,
        baseBranch,
        headBranch: headContext.headBranch,
        title: generated.title,
      };
    }

    return {
      status: "created" as const,
      openedAsDraft,
      url: created.url,
      number: created.number,
      baseBranch: created.baseRefName,
      headBranch: created.headRefName,
      title: created.title,
    };
  });

  const runPrStep = (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    fallbackBranch: string | null,
    threadId: ThreadId | undefined,
    emit: GitActionProgressEmitter,
    pushRemoteRef: { readonly remoteName: string; readonly upstreamRef: string } | undefined,
    expectedBranch: string | undefined,
  ) =>
    openPrFromBranch(
      cwd,
      fallbackBranch,
      emit,
      pushRemoteRef,
      undefined,
      false,
      ({ provider, baseBranch, baseRef, headBranch }) =>
        Effect.gen(function* () {
          const terms = sourceControlDefinitions.get(provider.kind).changeRequest;
          yield* emit({
            kind: "phase_started",
            phase: "pr",
            label: `Generating ${terms.shortLabel} content...`,
          });
          const baseRangeRef = yield* resolveBaseRangeRef(cwd, baseRef);
          const rangeContext = yield* gitCore.readRangeContext(cwd, baseRangeRef);
          const policy = yield* resolveStylePolicy(cwd, settings);
          const changeRequestTemplate =
            settings.style.followChangeRequestTemplates && provider.readChangeRequestTemplate
              ? Option.getOrUndefined(
                  yield* provider.readChangeRequestTemplate({ cwd, treeish: baseRangeRef }),
                )
              : undefined;
          const { history: threadContext, producedBy } = yield* readThreadContext(threadId);

          return yield* textGeneration.generatePrContent({
            cwd,
            baseBranch,
            headBranch,
            commitSummary: limitContext(rangeContext.commitSummary, 20_000),
            diffSummary: limitContext(rangeContext.diffSummary, 20_000),
            diffPatch: limitContext(rangeContext.diffPatch, 60_000),
            ...(changeRequestTemplate ? { changeRequestTemplate } : {}),
            ...(threadContext ? { threadContext } : {}),
            producedBy,
            ...(policy ? { policy } : {}),
            modelSelection: settings.modelSelection,
            ...(settings.sessionModelSelection
              ? { sessionModelSelection: settings.sessionModelSelection }
              : {}),
            projectId: settings.projectId,
          });
        }),
      expectedBranch,
    ).pipe(Effect.map(({ openedAsDraft: _, ...result }) => result));

  /** The worktree found for a named head can change branch before each read of its status. */
  const requireHeadBranch = Effect.fn("GitManager.requireHeadBranch")(function* (
    input: { readonly cwd: string; readonly headBranch?: string | undefined },
    branch: string | null,
  ) {
    if (input.headBranch === undefined || input.headBranch === branch) return;
    return yield* new GitManagerError({
      operation: "createPullRequest",
      cwd: input.cwd,
      reason: "head-moved",
      detail: `${input.headBranch} is no longer checked out at ${input.cwd}. No pull request was opened. Try again.`,
    });
  });

  const openPrivatePullRequest = Effect.fn("GitManager.openPrivatePullRequest")(function* (
    input: Parameters<GitManager["Service"]["createPullRequest"]>[0],
  ) {
    const { cwd } = input;
    const provider = yield* sourceControlProvider(cwd);
    const definition = sourceControlDefinitions.get(provider.kind);
    const terms = definition.changeRequest;
    const fail = (reason: GitManagerFailureReason, detail: string, cause?: unknown) =>
      new GitManagerError({
        operation: "createPullRequest",
        cwd,
        reason,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    if (provider.privateChangeRequestRemote === undefined) {
      return yield* fail(
        "private-unsupported",
        `${definition.label} has no private ${terms.plural}. Nothing was pushed. Leave out private to open a public one.`,
      );
    }
    const status = yield* gitCore.statusDetails(cwd, { includeNumstat: false });
    const branch = status.branch;
    yield* requireHeadBranch(input, branch);
    if (!branch) {
      return yield* fail("detached-head", "Cannot create a pull request from detached HEAD.");
    }
    const resolved = yield* resolvePrBase(cwd, branch, status.upstreamRef, {
      isCrossRepository: false,
      remoteName: publishedRemoteName(
        yield* readConfigValueNullable(cwd, `branch.${branch}.remote`),
      ),
    });
    const baseBranch = input.baseBranch ?? resolved.baseBranch;
    if (baseBranch === branch) {
      return yield* fail(
        "head-is-base",
        `${branch} is the base branch. Check out a feature branch to create ${terms.shortLabelWithArticle}.`,
      );
    }
    yield* requireApprovedPushHooks(cwd, branch);
    const companion = yield* provider.privateChangeRequestRemote({ cwd });
    const remoteName = yield* gitCore.ensureRemote({
      cwd,
      preferredName: companion.repository.split("/")[0] || "private",
      url: companion.url,
      requireMatchingPushUrl: true,
    });
    yield* gitCore.writeConfigValue({
      cwd,
      key: SourceControlProvider.privateCompanionConfigKey(remoteName),
      value: companion.url,
    });
    yield* gitCore.writeConfigValue({
      cwd,
      key: SourceControlProvider.privatePullRequestPushConfigKey(branch),
      value: companion.url,
    });
    // Recorded before the push, so a later push of this branch, by T3 or by plain `git push`,
    // goes to the companion too and never publishes the branch.
    const pushRemoteKey = `branch.${branch}.pushRemote`;
    const readPushRemote = gitCore
      .readConfigValue(cwd, pushRemoteKey)
      .pipe(Effect.orElseSucceed(() => null));
    const previousPushRemote = yield* readPushRemote;
    yield* gitCore.writeConfigValue({ cwd, key: pushRemoteKey, value: remoteName });
    // A push refused for its hooks never started, so the branch goes back to pushing where it
    // did, unless something else has set that since.
    const restorePushRemote = Effect.gen(function* () {
      if (previousPushRemote === remoteName || (yield* readPushRemote) !== remoteName) return;
      yield* previousPushRemote === null
        ? gitCore.execute({
            operation: "GitManager.openPrivatePullRequest.restorePushRemote",
            cwd,
            args: ["config", "--unset", pushRemoteKey],
          })
        : gitCore.writeConfigValue({ cwd, key: pushRemoteKey, value: previousPushRemote });
    }).pipe(Effect.ignore);
    yield* gitCore
      .execute({
        operation: "GitManager.openPrivatePullRequest.push",
        cwd,
        args: ["push", "--", remoteName, `refs/heads/${branch}:refs/heads/${branch}`],
        timeoutMs: null,
        pushes: true,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            pushHooksUnapproved(branch, cause) ??
            fail(
              "push-failed",
              `Could not push ${branch} to ${companion.repository}: ${cause.detail}`,
              cause,
            ),
        ),
        Effect.tapError((error) =>
          error._tag === "GitPushHooksUnapprovedError" ? restorePushRemote : Effect.void,
        ),
        Effect.tapError(() => invalidateStatus(cwd)),
      );
    const afterPush = notOpenedAfter({
      cwd,
      branch,
      push: "pushed",
      pushedTo: companion.repository,
    });
    // The companion branch is the pull request's head, so status finds it through the upstream.
    yield* gitCore
      .setBranchUpstream({ cwd, branch, remoteName, remoteBranch: branch })
      .pipe(Effect.ensuring(invalidateStatus(cwd)), afterPush);
    const findOpen = provider
      .listChangeRequests({ cwd, headSelector: branch, state: "open" })
      .pipe(
        Effect.map(
          (listed) =>
            listed.find(
              (pr) =>
                pr.headRefName === branch &&
                pr.headRepositoryNameWithOwner?.toLowerCase() ===
                  companion.repository.toLowerCase(),
            ) ?? null,
        ),
      );
    const existing = yield* findOpen.pipe(afterPush);
    if (existing) {
      return {
        openedAsDraft: false,
        result: {
          status: "opened_existing" as const,
          url: existing.url,
          number: existing.number,
          baseBranch: existing.baseRefName,
          headBranch: existing.headRefName,
          title: existing.title,
        },
      };
    }
    const bodyFile = path.join(
      tempDir,
      `t3code-pr-body-${process.pid}-${yield* randomUUIDv4(cwd)}.md`,
    );
    yield* fileSystem.writeFileString(bodyFile, input.body).pipe(
      Effect.mapError((cause) =>
        fail("body-not-written", "Failed to write pull request body temp file.", cause),
      ),
      afterPush,
    );
    const createdDirectly = yield* provider
      .createChangeRequest({
        cwd,
        baseRefName: baseBranch,
        headSelector: branch,
        title: input.title,
        bodyFile,
        private: true,
        ...(input.draft === true ? { draft: true } : {}),
      })
      .pipe(
        Effect.ensuring(fileSystem.remove(bodyFile).pipe(Effect.ignore)),
        Effect.ensuring(invalidateStatus(cwd)),
        afterPush,
      );
    // The PR already exists at this point, so a failed lookup only loses its metadata.
    const created = createdDirectly ?? (yield* findOpen.pipe(Effect.orElseSucceed(() => null)));
    return {
      openedAsDraft: input.draft === true && provider.createsDraftChangeRequests === true,
      result: {
        status: "created" as const,
        ...(created ? { url: created.url, number: created.number } : {}),
        baseBranch: created?.baseRefName ?? baseBranch,
        headBranch: created?.headRefName ?? branch,
        title: created?.title ?? input.title,
      },
    };
  });

  const notOpenedAfter =
    (attributes: Omit<ConstructorParameters<typeof GitPullRequestNotOpenedError>[0], "cause">) =>
    <A, R>(effect: Effect.Effect<A, GitManagerServiceError, R>) =>
      effect.pipe(
        Effect.mapError((cause) => new GitPullRequestNotOpenedError({ ...attributes, cause })),
      );

  const pushAndOpenPullRequest = Effect.fn("GitManager.pushAndOpenPullRequest")(function* (
    input: Parameters<GitManager["Service"]["createPullRequest"]>[0],
  ) {
    const status = yield* gitCore.statusDetails(input.cwd, { includeNumstat: false });
    yield* requireHeadBranch(input, status.branch);
    const needsPush = yield* createPrNeedsPush(input.cwd, status);
    if (needsPush && status.branch) {
      yield* ensurePrHeadIsNotBase(
        input.cwd,
        { ...status, branch: status.branch },
        (yield* changeRequestTermsFor(input.cwd)).shortLabelWithArticle,
      );
      yield* requireApprovedPushHooks(input.cwd, status.branch);
    }
    const push = needsPush
      ? yield* pushCurrentBranch(input.cwd, status.branch, input.headBranch).pipe(
          Effect.mapError(
            (cause) =>
              pushHooksUnapproved(status.branch ?? "HEAD", cause) ??
              new GitManagerError({
                operation: "createPullRequest",
                cwd: input.cwd,
                reason: "push-failed",
                detail: `Could not push ${status.branch}: ${cause.detail}${cause.reason === undefined ? "" : ` (${cause.reason})`}`,
                cause,
              }),
          ),
        )
      : null;
    const { openedAsDraft, ...result } = yield* Effect.gen(function* () {
      // Publishing records the upstream, which the PR step needs to find the head branch.
      if (!status.hasUpstream && push?.status === "pushed" && push.setUpstream === false) {
        return yield* new GitManagerError({
          operation: "createPullRequest",
          cwd: input.cwd,
          reason: "upstream-not-recorded",
          detail: `Pushed ${status.branch} to ${push.upstreamBranch}, but could not record it as the branch's upstream. Set the upstream, then try again.`,
        });
      }
      const opened = openPrFromBranch(
        input.cwd,
        null,
        () => Effect.void,
        push && "pushRemote" in push && push.pushRemote && push.upstreamBranch
          ? { remoteName: push.pushRemote, upstreamRef: push.upstreamBranch }
          : undefined,
        input.baseBranch,
        input.draft === true,
        () => Effect.succeed({ title: input.title, body: input.body }),
        input.headBranch,
      );
      if (!status.branch || (push === null && !status.hasUpstream)) return yield* opened;
      return yield* opened.pipe(
        notOpenedAfter({
          cwd: input.cwd,
          branch: push?.status === "pushed" && push.branch ? push.branch : status.branch,
          push:
            push?.status === "pushed" ? "pushed" : push === null ? "not_needed" : "already_pushed",
          pushedTo: push?.status === "pushed" ? push.upstreamBranch : undefined,
        }),
      );
    }).pipe(
      // A push changes the ahead count, and a new PR changes the branch's PR lookup, so
      // both leave cached status stale whatever the PR step does next.
      Effect.onExit((exit) =>
        push?.status === "pushed" || (Exit.isSuccess(exit) && exit.value.status === "created")
          ? invalidateStatus(input.cwd)
          : Effect.void,
      ),
    );
    return { result, openedAsDraft };
  });

  const worktreeOfBranch = Effect.fn("GitManager.worktreeOfBranch")(function* (
    cwd: string,
    branch: string,
    checkoutOnly: boolean,
  ) {
    const fail = (reason: GitManagerFailureReason, detail: string) =>
      new GitManagerError({ operation: "createPullRequest", cwd, reason, detail });
    const refName = `refs/heads/${branch}`;
    const listed = yield* gitCore.execute({
      operation: "GitManager.worktreeOfBranch",
      cwd,
      args: ["for-each-ref", "--format=%(refname)%00%(worktreepath)%00", refName],
    });
    // The pattern also matches refs under `<branch>/`, and a path may hold a newline.
    const fields = listed.stdout.split("\0").map((field) => field.replace(/^\n/, ""));
    const index = fields.findIndex((field, at) => at % 2 === 0 && field === refName);
    if (index === -1) {
      return yield* fail(
        "branch-missing",
        `This repository has no local branch ${branch}. Nothing was pushed.`,
      );
    }
    const worktree = fields[index + 1] ?? "";
    if (worktree === "") {
      return yield* fail(
        "branch-not-checked-out",
        `${branch} is not checked out in any worktree of this repository. Nothing was pushed. Check it out in a worktree, then try again.`,
      );
    }
    if (checkoutOnly) {
      const selected = yield* fileSystem.realPath(cwd).pipe(Effect.option);
      const requested = yield* fileSystem.realPath(worktree).pipe(Effect.option);
      if (
        Option.isNone(selected) ||
        Option.isNone(requested) ||
        selected.value !== requested.value
      ) {
        return yield* fail(
          "branch-not-checked-out",
          `${branch} is not checked out in the selected workspace repository.`,
        );
      }
      return cwd;
    }
    // Git keeps the path of a worktree that was moved by hand, and anything may be there now.
    const commonDir = Effect.fn("GitManager.worktreeOfBranch.commonDir")(
      function* (checkout: string) {
        const result = yield* gitCore.execute({
          operation: "GitManager.worktreeOfBranch.commonDir",
          cwd: checkout,
          args: ["rev-parse", "--git-common-dir"],
        });
        // Without --path-format, which Git before 2.31 lacks: absolute, or from the physical
        // `checkout`, so a symlinked subdirectory resolves `..` the way Git did.
        return yield* fileSystem.realPath(
          path.resolve(yield* fileSystem.realPath(checkout), result.stdout.replace(/\n$/, "")),
        );
      },
      Effect.orElseSucceed(() => null),
    );
    const own = yield* commonDir(cwd);
    if (own === null || own !== (yield* commonDir(worktree))) {
      return yield* fail(
        "worktree-stale",
        `${worktree}, where Git lists ${branch}, is not a worktree of this repository now. Nothing was pushed. Run git worktree repair or prune, then try again.`,
      );
    }
    return worktree;
  });

  // A user is waiting on these, so a host's background rate-limit pause must not refuse them.
  const asUserAction = Effect.provideService(SourceControlRateLimit.Interactive, true);

  const createPullRequest: GitManager["Service"]["createPullRequest"] = Effect.fn(
    "GitManager.createPullRequest",
  )(function* (request) {
    const input =
      request.headBranch === undefined
        ? request
        : {
            ...request,
            cwd: yield* worktreeOfBranch(
              request.cwd,
              request.headBranch,
              request.checkoutOnly === true,
            ),
          };
    const opening =
      input.private === true ? openPrivatePullRequest(input) : pushAndOpenPullRequest(input);
    const { result: opened, openedAsDraft } = yield* input.pushHooks === undefined
      ? opening
      : opening.pipe(
          Effect.provideService(
            GitVcsDriver.RepositoryHooks,
            input.pushHooks === "off"
              ? { _tag: "none" }
              : { _tag: "approved-push", digest: input.pushHooks.approvedDigest },
          ),
        );
    // The pull request is open either way, so a draft that could not be made is reported with it.
    const notDrafted =
      input.draft === true && !openedAsDraft ? yield* draftOpened(input, opened) : undefined;
    const result = notDrafted === undefined ? opened : { ...opened, notDrafted };
    if (input.labels === undefined) return result;
    const project = yield* projects.getShell(input.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const key = createdPullRequestKey({ pr: result }, project?.repositoryIdentity);
    const ref = { projectId: input.projectId, [PullRequestService.checkoutRoot]: input.cwd };
    const labelsAdded =
      key !== null &&
      (yield* pullRequests.setLabels({ ...ref, ...key, labels: input.labels, applied: true }).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("GitManager.createPullRequest labels failed", {
            errorTag: cause._tag,
          }).pipe(Effect.as(false)),
        ),
      ));
    return { ...result, labelsAdded };
  }, asUserAction);

  /**
   * Makes the pull request a draft, and answers why when it is not one. A host with no draft
   * conversion, such as Forgejo or Bitbucket, always answers why.
   */
  const draftOpened = Effect.fn("GitManager.draftOpened")(
    function* (
      input: { readonly cwd: string; readonly projectId: ProjectId },
      result: GitCreatePullRequestResult,
    ) {
      const project = yield* projects.getShell(input.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const key = createdPullRequestKey({ pr: result }, project?.repositoryIdentity);
      if (key === null) return "The host does not list it yet.";
      const ref = {
        projectId: input.projectId,
        ...key,
        [PullRequestService.checkoutRoot]: input.cwd,
      };
      const isDraft =
        result.status === "opened_existing" &&
        (yield* pullRequests.summary({ ...ref, allowStale: false })).isDraft;
      if (!isDraft) yield* pullRequests.runAction({ ...ref, action: "draft" });
      return undefined;
    },
    (effect) => effect.pipe(Effect.catch((cause) => Effect.succeed(cause.message))),
  );

  const localStatus: GitManager["Service"]["localStatus"] = Effect.fn("localStatus")(
    function* (input, options) {
      const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
      return yield* Cache.get(
        options?.includeBranchChanges === false
          ? localStatusWithoutBranchChangesCache
          : localStatusResultCache,
        cacheKey,
      );
    },
  );
  const remoteStatus: GitManager["Service"]["remoteStatus"] = Effect.fn("remoteStatus")(
    function* (input, options) {
      const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
      if (options?.refreshUpstream === false || options?.refreshMissingPullRequest) {
        return yield* readRemoteStatus(cacheKey, options);
      }
      return yield* Cache.get(remoteStatusResultCache, cacheKey);
    },
  );
  const status: GitManager["Service"]["status"] = Effect.fn("status")(function* (input) {
    const [local, remote] = yield* Effect.all([localStatus(input), remoteStatus(input)], {
      concurrency: "unbounded",
    });
    return mergeGitStatusParts(local, remote);
  });
  const settledPrLookupByBranchKey = new Map<
    string,
    { readonly url: string; readonly fingerprint: string; readonly confirmedAtMs: number }
  >();
  const forgetPrLookupGitState = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.map((cacheCwd) => {
        const prefix = `${cacheCwd}\u0000`;
        for (const key of prLookupGitStateByKey.keys()) {
          if (key.startsWith(prefix)) prLookupGitStateByKey.delete(key);
        }
      }),
    );
  const resolvePrLookupRepositoryIdentity = Effect.fn("resolvePrLookupRepositoryIdentity", {
    attributes: routineSpan,
  })(function* (
    cwd: string,
    branch: string,
    remoteNameOverride: string | undefined,
    fresh: boolean,
  ) {
    // Reads after a provider call must re-read git to catch external remote changes.
    const canReuseMemo = (
      shared: SharedPrLookupGitReads | null,
    ): shared is SharedPrLookupGitReads =>
      isActivePrLookupGitReads(shared, cwd) && !shared.queriedProvider;
    const readConfig = (key: string) =>
      Effect.flatMap(prLookupGitReads, (shared) =>
        isBranchRemoteOrMergeConfigKey(key)
          ? readRememberedBranchRemoteConfig(cwd, key, fresh, () =>
              canReuseMemo(shared) ? shared.configValues.get(key) : undefined,
            )
          : rememberPrLookupGitState(
              cwd,
              `config\u0000${key}`,
              fresh,
              gitCore.readConfigValue(cwd, key),
              () => (canReuseMemo(shared) ? shared.configValues.get(key) : undefined),
            ),
      ).pipe(Effect.orElseSucceed(() => null));
    const readRemoteUrlKey = (remoteName: string | null) =>
      remoteName === null
        ? Effect.succeed(null)
        : Effect.flatMap(prLookupGitReads, (shared) =>
            rememberPrLookupGitState(
              cwd,
              `remoteUrl\u0000${remoteName}`,
              fresh,
              readRemoteUrl(cwd, remoteName),
              () => (canReuseMemo(shared) ? shared.remoteUrls.get(remoteName) : undefined),
            ),
          ).pipe(
            Effect.orElseSucceed(() => null),
            Effect.map((remoteUrl) => (remoteUrl ? branchLookupRemoteKey(remoteUrl) : null)),
          );
    const remoteName = publishedRemoteName(
      remoteNameOverride ?? (yield* readConfig(`branch.${branch}.remote`)),
    );
    const [headRemoteUrlKey, targetRemoteUrlKey] =
      remoteName === "origin"
        ? yield* readRemoteUrlKey("origin").pipe(Effect.map((key) => [key, key] as const))
        : yield* Effect.all([readRemoteUrlKey(remoteName), readRemoteUrlKey("origin")], {
            concurrency: "unbounded",
          });
    return {
      remoteName,
      headRemoteUrlKey: headRemoteUrlKey ?? (remoteName === null ? targetRemoteUrlKey : null),
      targetRemoteUrlKey,
    };
  }); // objectname lets a settled PR result notice new commits on its branch.
  // Shares the enclosing lookupBranchPullRequest / fingerprint span.
  const readPrLookupBranchRef = Effect.fnUntraced(function* (
    cacheCwd: string,
    branch: string,
    fresh: boolean,
  ) {
    const refName = `refs/heads/${branch}`;
    const singleKey = `${cacheCwd}\u0000branchRef\u0000${branch}`;
    const batchKey = `${cacheCwd}\u0000localBranchRefs`;
    const readSingle = () =>
      rememberPrLookupGitState(
        cacheCwd,
        `branchRef\u0000${branch}`,
        fresh,
        gitCore
          .execute({
            operation: "GitManager.branchPullRequest.branchRef",
            cwd: cacheCwd,
            args: [
              "for-each-ref",
              "--format=%(refname)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(objectname)",
              refName,
            ],
            routine: true,
          })
          .pipe(Effect.map((result) => result.stdout)),
      );
    if (fresh) {
      const freshStdout = yield* readSingle();
      const cachedBatch = prLookupGitStateByKey.get(batchKey);
      if (
        cachedBatch !== undefined &&
        cachedBatch.value !== null &&
        findRefLine(cachedBatch.value, refName) !== findRefLine(freshStdout ?? "", refName)
      ) {
        prLookupGitStateByKey.delete(batchKey);
      }
      return freshStdout;
    }
    const now = yield* Clock.currentTimeMillis;
    const cachedSingle = prLookupGitStateByKey.get(singleKey);
    const cachedBatch = prLookupGitStateByKey.get(batchKey);
    if (
      cachedSingle !== undefined &&
      now - cachedSingle.readAtMs < Duration.toMillis(PR_LOOKUP_GIT_STATE_TTL) &&
      (cachedBatch === undefined || cachedSingle.readAtMs >= cachedBatch.readAtMs)
    ) {
      return cachedSingle.value;
    }
    const allLocalBranchRefs = yield* readAllLocalBranchRefs(cacheCwd);
    if (allLocalBranchRefs === null) return yield* readSingle();
    const line = findRefLine(allLocalBranchRefs, refName);
    return line === null ? "" : `${line}\n`;
  });
  const readSettledPrLookupFingerprint = (cacheCwd: string, branch: string) =>
    Effect.all(
      [
        readPrLookupBranchRef(cacheCwd, branch, true),
        gitCore
          .execute({
            operation: "GitManager.branchPullRequest.remoteUrls",
            cwd: cacheCwd,
            args: ["config", "--get-regexp", "^remote\\..*\\.url$"],
            allowNonZeroExit: true,
            routine: true,
          })
          .pipe(Effect.map((result) => result.stdout)),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map((parts) => parts.join("\u0000")));
  // A fresh identity check, which confirms terminal results, must read git itself.
  const withBranchPullRequestGitReads = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    cacheCwd: string,
    _branch: string,
    options: { readonly freshGitState: boolean; readonly refresh?: boolean },
  ) => {
    const withBypass = <X, Y, Z>(inner: Effect.Effect<X, Y, Z>) =>
      options.refresh === true
        ? Effect.provideService(inner, bypassBranchPullRequestCache, true)
        : inner;
    return options.freshGitState
      ? withPrLookupGitReads(withBypass(effect), cacheCwd, true)
      : withRecentLocalStatusGitReads(withBypass(effect), cacheCwd, true);
  };
  const lookupBranchPullRequest = Effect.fn("lookupBranchPullRequest", {
    attributes: routineSpan,
  })(function* (
    cacheCwd: string,
    branch: string,
    options: {
      readonly refresh: boolean;
      readonly retryFailure?: boolean | undefined;
      readonly freshGitState: boolean;
      readonly includeHeadRepository?: boolean | undefined;
    },
  ) {
    const remember = <E>(key: string, read: Effect.Effect<string | null, E>) =>
      rememberPrLookupGitState(cacheCwd, key, options.freshGitState, read);
    // Seed shared.remotes only when git remote actually runs, never from a TTL hit.
    const remotes = yield* remember(
      "remotes",
      readLookupRemotes(cacheCwd, "GitManager.branchPullRequest.remotes").pipe(
        Effect.map((names) => names.join("\n")),
      ),
    );
    const remoteNames = parseRemoteNames(remotes ?? "");
    const [firstRemoteName] = remoteNames;
    if (firstRemoteName === undefined) return null;
    const branchRef = yield* readPrLookupBranchRef(cacheCwd, branch, options.freshGitState);
    const expectedRefName = `refs/heads/${branch}`;
    const exactBranch = (branchRef ?? "")
      .split("\n")
      .find((line) => line.split("\u0000", 1)[0] === expectedRefName);
    const [refName = "", savedUpstream = "", savedRemoteName = "", savedRemoteRef = ""] =
      exactBranch?.split("\u0000") ?? [];
    const localBranchExists = refName.length > 0;
    let upstreamRef: string | null = null;
    let remoteName: string | null = null;
    if (savedUpstream.length > 0) {
      if (savedRemoteName.length === 0 || savedRemoteRef.length === 0) {
        return yield* new GitManagerError({
          operation: "branchPullRequest",
          cwd: cacheCwd,
          detail: `Saved upstream for ${branch} is incomplete.`,
        });
      }
      remoteName = publishedRemoteName(savedRemoteName);
      if (remoteName !== null) {
        const upstreamBranch = savedRemoteRef.replace(/^refs\/heads\//, "");
        upstreamRef = `${remoteName}/${upstreamBranch}`;
      }
    } else if (!localBranchExists) {
      const allRemoteTrackingRefOids = yield* readAllRemoteTrackingRefOids(
        cacheCwd,
        options.freshGitState,
      );
      let matchingRemoteNames: ReadonlyArray<string>;
      if (allRemoteTrackingRefOids !== null) {
        matchingRemoteNames =
          allRemoteTrackingRefOids.length === 0
            ? []
            : remoteNames.filter(
                (candidate) =>
                  findRefOid(allRemoteTrackingRefOids, `refs/remotes/${candidate}/${branch}`) !==
                  undefined,
              );
      } else {
        const trackingRemotes = yield* remember(
          `trackingRemotes\u0000${branch}`,
          gitCore
            .execute({
              operation: "GitManager.branchPullRequest.remoteTrackingRefs",
              cwd: cacheCwd,
              args: [
                "for-each-ref",
                "--format=%(refname)",
                ...remoteNames.map((candidate) => `refs/remotes/${candidate}/${branch}`),
              ],
              routine: true,
            })
            .pipe(
              Effect.map((trackingRefs) => {
                const refNames = new Set(
                  trackingRefs.stdout
                    .split("\n")
                    .map(trimAsciiWhitespace)
                    .filter((remoteRef) => remoteRef.length > 0),
                );
                return remoteNames
                  .filter((candidate) => refNames.has(`refs/remotes/${candidate}/${branch}`))
                  .join("\n");
              }),
            ),
        );
        matchingRemoteNames = (trackingRemotes ?? "")
          .split("\n")
          .filter((candidate) => candidate.length > 0);
      }
      if (matchingRemoteNames.length > 1) {
        return yield* new GitManagerError({
          operation: "branchPullRequest",
          cwd: cacheCwd,
          detail: `Multiple remotes track ${branch}. Its pull request is ambiguous.`,
        });
      }
      remoteName = matchingRemoteNames[0] ?? null;
      if (remoteName !== null) {
        upstreamRef = `${remoteName}/${branch}`;
      }
    }
    const defaultRemoteName = remoteNames.includes("origin") ? "origin" : firstRemoteName;
    const defaultBranch = yield* remember(
      `defaultBranch\u0000${defaultRemoteName}`,
      gitCore.resolveDefaultBranchName(cacheCwd, defaultRemoteName),
    ).pipe(Effect.orElseSucceed(() => null));
    const cacheKey = prLookupCacheKey(cacheCwd, {
      branch,
      upstreamRef,
      defaultBranch,
      localBranchExists,
      ...(localBranchExists ? {} : { remoteName }),
    });
    if (options.refresh) {
      yield* clearAuthFailures(cacheCwd);
      const cached = yield* Effect.exit(Cache.getOption(prLookupCache, cacheKey));
      if (Exit.isSuccess(cached) ? Option.isSome(cached.value) : options.retryFailure === true)
        yield* Cache.invalidate(prLookupCache, cacheKey);
    }
    let cached = yield* getPrLookup(cacheKey);
    // Lookup may use a fork instead of the saved upstream; verify the remote actually queried.
    const identityRemoteName = (headContext: BranchHeadContext) =>
      headContext.remoteName ?? remoteName ?? undefined;
    const currentIdentity = yield* resolvePrLookupRepositoryIdentity(
      cacheCwd,
      branch,
      identityRemoteName(cached.headContext),
      options.freshGitState,
    );
    const canVerifyIdentity = (headContext: BranchHeadContext, identity: typeof currentIdentity) =>
      !(
        (headContext.headRemoteUrlKey !== null && identity.headRemoteUrlKey === null) ||
        (headContext.targetRemoteUrlKey !== null && identity.targetRemoteUrlKey === null)
      );
    const hasSameIdentity = (headContext: BranchHeadContext, identity: typeof currentIdentity) =>
      headContext.headRemoteUrlKey === identity.headRemoteUrlKey &&
      headContext.targetRemoteUrlKey === identity.targetRemoteUrlKey;
    if (!canVerifyIdentity(cached.headContext, currentIdentity)) {
      return yield* new GitManagerError({
        operation: "branchPullRequest",
        cwd: cacheCwd,
        detail: `Repository identity for ${branch} could not be verified.`,
      });
    }
    const confirmInferredGitLabOrigin =
      options.freshGitState &&
      !options.refresh &&
      cached.latest !== null &&
      cached.latest.state !== "open" &&
      sourceControlDefinitions.parseChangeRequestUrl(cached.latest.url)?.definition.kind ===
        "gitlab" &&
      [currentIdentity.headRemoteUrlKey, currentIdentity.targetRemoteUrlKey].some(
        (remoteKey) => remoteKey !== null && !remoteKey.includes("\0"),
      );
    if (confirmInferredGitLabOrigin || !hasSameIdentity(cached.headContext, currentIdentity)) {
      yield* Cache.invalidate(prLookupCache, cacheKey);
      cached = yield* withPrLookupGitReads(getPrLookup(cacheKey), cacheCwd, true);
      const refreshedIdentity = yield* Effect.provideService(
        resolvePrLookupRepositoryIdentity(
          cacheCwd,
          branch,
          identityRemoteName(cached.headContext),
          true,
        ),
        prLookupGitReads,
        null,
      );
      if (
        !canVerifyIdentity(cached.headContext, refreshedIdentity) ||
        !hasSameIdentity(cached.headContext, refreshedIdentity)
      ) {
        return yield* new GitManagerError({
          operation: "branchPullRequest",
          cwd: cacheCwd,
          detail: `Repository identity for ${branch} changed during pull request lookup.`,
        });
      }
    }
    const latest =
      cached.latest ??
      (options.includeHeadRepository === true
        ? yield* withBackgroundPermit(findMergedPrInHeadRepository(cacheCwd, cached.headContext))
        : null);
    if (latest === null) return null;
    if (
      (branch === defaultBranch ||
        (defaultBranch === null && (branch === "main" || branch === "master"))) &&
      latest.state !== "open"
    ) {
      return null;
    }
    return {
      ...toStatusPr(latest),
      closedAt: latest.closedAt ?? null,
      mergedAt: latest.mergedAt ?? null,
      headSha: latest.headSha ?? null,
      // Hosting CLIs may target upstream; the PR URL identifies its actual repository.
      repositoryKey: pullRequestRepositoryKey(latest.url),
    };
  }, withBranchPullRequestGitReads);

  const commitPullRequest: GitManager["Service"]["commitPullRequest"] = Effect.fn(
    "GitManager.commitPullRequest",
  )(function* ({ cwd, commit }, options) {
    const cacheCwd = yield* normalizeStatusCacheKey(cwd);
    const provider = yield* sourceControlProvider(cacheCwd);
    const headRef = sourceControlDefinitions.get(provider.kind).changeRequestHeadRef;
    if (headRef === undefined) return null;
    const remoteName = yield* gitCore.resolvePrimaryRemoteName(cacheCwd);
    const pattern = changeRequestHeadRefPattern(headRef);
    const cacheKey = [
      cacheCwd,
      remoteName,
      provider.kind,
      pattern ?? "",
      String(prLookupEpoch(cacheCwd)),
    ].join("\u0000");
    if (options?.refresh === true) {
      yield* Cache.invalidate(commitPullRequestRemoteRefsCache, cacheKey);
    }
    const numbersByCommit = yield* Cache.get(commitPullRequestRemoteRefsCache, cacheKey);
    const number = numbersByCommit.get(commit) ?? null;
    if (number === null) return null;
    const pullRequest = toPullRequestInfo(
      yield* provider.getChangeRequest({ cwd: cacheCwd, reference: String(number) }),
    );
    return {
      ...toStatusPr(pullRequest),
      closedAt: pullRequest.closedAt ?? null,
      mergedAt: pullRequest.mergedAt ?? null,
      headSha: pullRequest.headSha ?? null,
      repositoryKey: pullRequestRepositoryKey(pullRequest.url),
    };
  });

  const branchPullRequest: GitManager["Service"]["branchPullRequest"] = Effect.fn(
    "branchPullRequest",
    { attributes: routineSpan },
  )(function* ({ cwd, branch }, options) {
    const cacheCwd = yield* normalizeStatusCacheKey(cwd);
    const refresh = options?.refresh === true;
    const freshGitState = refresh || options?.freshGitState === true;
    const pullRequest = yield* lookupBranchPullRequest(cacheCwd, branch, {
      refresh,
      retryFailure: options?.retryFailure,
      freshGitState,
      includeHeadRepository: options?.includeHeadRepository,
    });
    if (
      pullRequest === null ||
      pullRequest.state === "open" ||
      freshGitState ||
      options?.confirmTerminal === false
    ) {
      return pullRequest;
    }
    // A confirmed closed or merged result stays final until the branch or remotes change,
    // with a periodic fresh lookup so a new PR from a reused branch still shows up.
    const settledKey = `${cacheCwd}\u0000${branch}`;
    const now = yield* Clock.currentTimeMillis;
    const settled = settledPrLookupByBranchKey.get(settledKey);
    // Read before any fresh lookup, so a change made during it forces another one.
    const fingerprint = yield* readSettledPrLookupFingerprint(cacheCwd, branch);
    if (
      settled !== undefined &&
      settled.url === pullRequest.url &&
      settled.fingerprint === fingerprint &&
      now - settled.confirmedAtMs < Duration.toMillis(SETTLED_PR_LOOKUP_RECHECK_INTERVAL)
    ) {
      return pullRequest;
    }
    const confirmed = yield* lookupBranchPullRequest(cacheCwd, branch, {
      refresh: false,
      freshGitState: true,
      includeHeadRepository: options?.includeHeadRepository,
    });
    settledPrLookupByBranchKey.delete(settledKey);
    if (confirmed !== null && confirmed.state !== "open") {
      if (settledPrLookupByBranchKey.size >= PR_LOOKUP_CACHE_CAPACITY) {
        const oldestKey = settledPrLookupByBranchKey.keys().next().value;
        if (oldestKey !== undefined) settledPrLookupByBranchKey.delete(oldestKey);
      }
      settledPrLookupByBranchKey.set(settledKey, {
        url: confirmed.url,
        fingerprint,
        confirmedAtMs: now,
      });
    }
    return confirmed;
  }, withCleanupPermit);

  const checkedOutPullRequest: GitManager["Service"]["checkedOutPullRequest"] = Effect.fn(
    "checkedOutPullRequest",
  )(function* ({ cwd, branch, url }) {
    const checkedOutUrl = yield* gitCore
      .readConfigValue(cwd, checkedOutPullRequestKey(branch))
      .pipe(Effect.orElseSucceed(() => null));
    return checkedOutUrl === url;
  });

  // Whether this checkout holds `commit` and last saw its remotes hold `branch` elsewhere. A
  // commit it never fetched is someone else's push, which is newer than the checkout's view.
  const remoteBranchLeftCommit = Effect.fn("GitManager.remoteBranchLeftCommit")(
    function* (cwd: string, branch: string, commit: string) {
      if (!/^[0-9a-f]{7,64}$/i.test(commit)) return false;
      const remoteNames = yield* readLookupRemotes(
        cwd,
        "GitManager.remoteBranchLeftCommit.remotes",
      );
      if (remoteNames.length === 0) return false;
      const refs = new Set(remoteNames.map((name) => `refs/remotes/${name}/${branch}`));
      const listed = yield* gitCore.execute({
        operation: "GitManager.remoteBranchLeftCommit",
        cwd,
        args: ["for-each-ref", "--format=%(refname)%00%(objectname)", ...refs],
        timeoutMs: 5_000,
      });
      // for-each-ref also lists refs below a pattern, such as origin/feature/x for feature.
      const tracked = listed.stdout
        .split("\n")
        .map((line) => trimAsciiWhitespace(line).split("\u0000"))
        .flatMap(([ref, oid]) => (ref !== undefined && oid && refs.has(ref) ? [oid] : []));
      if (tracked.length === 0 || tracked.some((oid) => oid.startsWith(commit.toLowerCase()))) {
        return false;
      }
      yield* gitCore.resolveCommit({ cwd, revision: commit });
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const pullRequestDetail: GitManager["Service"]["pullRequestDetail"] = Effect.fn(
    "GitManager.pullRequestDetail",
  )(function* ({ cwd, reference }) {
    const startedAt = yield* Clock.currentTimeMillis;
    // Agents pin merges to this headSha, so it must not come from a stale snapshot.
    const read = pullRequests.detail({ ...reference, allowStale: false });
    const detail = yield* read;
    if (
      detail.state !== "open" ||
      detail.headSha === undefined ||
      detail.observedAt === undefined ||
      detail.observedAt >= startedAt ||
      !(yield* remoteBranchLeftCommit(cwd, detail.headBranch, detail.headSha))
    ) {
      return detail;
    }
    yield* pullRequests.invalidate({ reference });
    return yield* read;
  });

  const pullRequestRead: GitManager["Service"]["pullRequestRead"] = Effect.fn(
    "GitManager.pullRequestRead",
  )(function* ({ cwd, reference, diff }) {
    // Warms the conversation cache while the detail loads; the read below decides the result.
    yield* pullRequests.activity(reference, "conversation").pipe(Effect.ignore, Effect.forkScoped);
    // A detail refresh after this checkout's own push moves the cache keys, so the reads
    // below never get the warm read when it could be stale.
    const detail = yield* pullRequestDetail({ cwd, reference });
    const [activity, diffResult] = yield* Effect.all(
      [
        pullRequests.activity(reference, "conversation"),
        diff === undefined
          ? Effect.succeedNone
          : pullRequests
              .diff({ ...reference, ...(diff.cursor === undefined ? {} : { cursor: diff.cursor }) })
              .pipe(Effect.asSome),
      ],
      { concurrency: "unbounded" },
    );
    return { detail, activity, diff: diffResult };
  }, Effect.scoped);

  const invalidateLocalStatus: GitManager["Service"]["invalidateLocalStatus"] = Effect.fn(
    "invalidateLocalStatus",
    { attributes: routineSpan },
  )(function* (cwd) {
    yield* invalidateLocalStatusResultCache(cwd);
  });
  const invalidateRemoteStatus: GitManager["Service"]["invalidateRemoteStatus"] = Effect.fn(
    "invalidateRemoteStatus",
    { attributes: routineSpan },
  )(function* (cwd) {
    yield* invalidateRemoteStatusResultCache(cwd);
  });
  const invalidateStatus: GitManager["Service"]["invalidateStatus"] = Effect.fn("invalidateStatus")(
    function* (cwd) {
      yield* invalidateLocalStatusResultCache(cwd);
      yield* invalidateRemoteStatusResultCache(cwd);
      yield* bumpPrLookupEpoch(cwd);
      yield* forgetPrLookupGitState(cwd);
      yield* clearAuthFailures(cwd);
      yield* clearAuthFailedPrLookups(cwd);
    },
  );

  const resolvePullRequest: GitManager["Service"]["resolvePullRequest"] = Effect.fn(
    "resolvePullRequest",
  )(function* (input) {
    const reference = normalizePullRequestReference(input.reference);
    const pullRequest = yield* (yield* changeRequestProvider(input.cwd, reference))
      .getChangeRequest({ cwd: input.cwd, reference })
      .pipe(Effect.map((resolved) => toResolvedPullRequest(resolved)));
    yield* clearAuthFailures(input.cwd);

    return { pullRequest };
  }, asUserAction);

  const ensureNoTrackedChanges = Effect.fn("ensureNoTrackedChanges")(function* (
    cwd: string,
    pullRequestNumber: number,
  ) {
    const trackedChanges = yield* gitCore.execute({
      operation: "GitManager.preparePullRequestThread.trackedChanges",
      cwd,
      args: ["status", "--porcelain", "--untracked-files=no"],
    });
    if (trackedChanges.stdout.trim().length > 0) {
      return yield* new GitManagerError({
        operation: "preparePullRequestThread",
        cwd,
        detail: `This repository has uncommitted changes. Commit or stash them before checking out pull request #${pullRequestNumber} here, or check it out in its own folder.`,
      });
    }
  });

  // Some hosts only switch branches on checkout; use the existing lossless refresh to advance them.
  const moveToPullRequestHead = (cwd: string, headSha: string | undefined) =>
    headSha === undefined || !isCommitSha(headSha)
      ? Effect.succeed(false)
      : gitCore.resolveCommit({ cwd, revision: headSha }).pipe(
          Effect.flatMap(({ commitSha }) =>
            gitCore.refreshCheckedOutBranch({ cwd, targetCommit: commitSha }),
          ),
          Effect.map((refreshed) => refreshed.onTarget),
          Effect.orElseSucceed(() => false),
        );

  const preparePullRequestThread: GitManager["Service"]["preparePullRequestThread"] = Effect.fn(
    "preparePullRequestThread",
  )(function* (input) {
    const maybeRunSetupScript = (worktreePath: string) => {
      if (!input.threadId) {
        return Effect.void;
      }
      return projectSetupScriptRunner
        .runForThread({
          threadId: input.threadId,
          projectCwd: input.cwd,
          worktreePath,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("GitManager.preparePullRequestThread setup script failed", {
              threadId: input.threadId,
              worktreePath,
              cause: error,
            }).pipe(Effect.asVoid),
          ),
        );
    };
    return yield* Effect.gen(function* () {
      const normalizedReference = normalizePullRequestReference(input.reference);
      const provider = yield* changeRequestProvider(input.cwd, normalizedReference);
      const pullRequestSummary = yield* provider.getChangeRequest({
        cwd: input.cwd,
        reference: normalizedReference,
      });
      const pullRequest = toResolvedPullRequest(pullRequestSummary);
      const privateCompanion = pullRequestSummary.privateHeadRepository;
      const usesReservedHeadName = isPrivatePullRequestWorktreeBranchName(pullRequest.headBranch);
      if (privateCompanion === null) {
        return yield* new GitManagerError({
          operation: "preparePullRequestThread",
          cwd: input.cwd,
          detail: "The private pull request has no companion repository.",
        });
      }

      if (input.mode === "local") {
        if (usesReservedHeadName) {
          return yield* new GitManagerError({
            operation: "preparePullRequestThread",
            cwd: input.cwd,
            detail:
              "This head branch name is reserved for private pull request worktrees. Open the pull request in a worktree.",
          });
        }
        yield* ensureNoTrackedChanges(input.cwd, pullRequest.number);
        yield* provider.checkoutChangeRequest({
          cwd: input.cwd,
          reference: normalizedReference,
        });
        const details = yield* gitCore.statusDetails(input.cwd, { includeNumstat: false });
        const branch = details.branch ?? pullRequest.headBranch;
        if (privateCompanion === undefined) {
          yield* configurePullRequestHeadUpstream(
            input.cwd,
            { ...pullRequest, ...toPullRequestHeadRemoteInfo(pullRequestSummary) },
            branch,
          );
        }
        return {
          pullRequest,
          branch,
          worktreePath: null,
          isOnPullRequestHead: yield* moveToPullRequestHead(input.cwd, pullRequestSummary.headSha),
        };
      }

      // Branch worktree paths name the checkout root, which sits above a nested project's cwd.
      // Comparing against cwd would let the shared checkout pass as another worktree.
      const rootWorktreePath = yield* gitCore
        .execute({
          operation: "GitManager.preparePullRequestThread.worktreeRoot",
          cwd: input.cwd,
          args: ["rev-parse", "--show-toplevel"],
          timeoutMs: 5_000,
        })
        .pipe(
          Effect.flatMap((result) => canonicalizeExistingPath(result.stdout.replace(/\n$/, ""))),
        );

      const pullRequestWithRemoteInfo = {
        ...pullRequest,
        ...toPullRequestHeadRemoteInfo(pullRequestSummary),
      } as const;
      const needsWorktreeAlias =
        privateCompanion !== undefined ||
        pullRequestWithRemoteInfo.isCrossRepository ||
        usesReservedHeadName;
      const localBranches = needsWorktreeAlias
        ? new Set(
            (yield* gitCore.execute({
              operation: "GitManager.preparePullRequestThread.localBranches",
              cwd: input.cwd,
              args: ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
              timeoutMs: 5_000,
            })).stdout
              .split("\n")
              .filter((name) => name.length > 0),
          )
        : new Set<string>();
      const localPullRequestBranch = needsWorktreeAlias
        ? resolvePullRequestWorktreeLocalBranchName(
            pullRequest,
            localBranches,
            privateCompanion === undefined
              ? `pr-${pullRequest.number}`
              : `private-pr-${pullRequest.number}-${Hex.encode(
                  yield* digest.digest(
                    Digest.sha256,
                    new TextEncoder().encode(
                      pullRequestRepositoryKey(pullRequest.url) ?? pullRequest.url,
                    ),
                  ),
                ).slice(0, 16)}`,
          )
        : pullRequest.headBranch;
      const worktreeUpstreamRevision = `${localPullRequestBranch}@{upstream}`;
      if (
        privateCompanion === undefined &&
        (yield* gitCore.readConfigValue(
          input.cwd,
          SourceControlProvider.privatePullRequestPushConfigKey(localPullRequestBranch),
        )) !== null
      ) {
        return yield* conflictingPullRequestBranch(input.cwd, localPullRequestBranch);
      }

      const configurePublicWorktreeUpstream = Effect.fn("configurePublicWorktreeUpstream")(
        function* (cwd: string, branch: string) {
          const key = directPullRequestUpstreamConfigKey(branch);
          if ((yield* gitCore.readConfigValue(cwd, key)) !== null) {
            yield* gitCore.writeConfigValue({ cwd, key, value: "" });
          }
          const upstream = yield* configurePullRequestHeadUpstream(
            cwd,
            pullRequestWithRemoteInfo,
            branch,
          );
          if (
            upstream !== null &&
            usesReservedHeadName &&
            pullRequestWithRemoteInfo.isCrossRepository !== true
          ) {
            yield* gitCore.writeConfigValue({ cwd, key, value: upstream });
          }
        },
      );

      const ensureExistingWorktreeUpstream = Effect.fn("ensureExistingWorktreeUpstream")(function* (
        worktreePath: string,
      ) {
        if (privateCompanion !== undefined) {
          return yield* configurePrivatePullRequestHead(
            worktreePath,
            pullRequest,
            privateCompanion,
            localPullRequestBranch,
          );
        }
        yield* configurePublicWorktreeUpstream(worktreePath, localPullRequestBranch);
      });

      // Git refuses to move checked-out branches; advance reused checkouts from inside their worktree.
      const reuseExistingWorktree = Effect.fn("reuseExistingWorktree")(function* (
        worktreePath: string,
      ) {
        // Workspace access depends on orchestration, so resolve it after service construction.
        const workspaceAccess = yield* WorkspaceAccess.WorkspaceAccess;
        yield* workspaceAccess.validate({ cwd: worktreePath });

        // Capture upstream before its forced fetch so rewritten heads remain distinguishable from local commits.
        const upstreamCommitBeforeFetch = yield* gitCore
          .resolveCommit({ cwd: worktreePath, revision: worktreeUpstreamRevision })
          .pipe(
            Effect.map((resolved) => resolved.commitSha),
            Effect.orElseSucceed(() => null),
          );

        yield* ensureExistingWorktreeUpstream(worktreePath);

        // The pull request's own ref, because it is the only thing that certainly names its
        // head. The branch's upstream does not: configuring it is best-effort, so a branch cut
        // from `origin/main` whose head branch has since been deleted still resolves — and
        // following it would move the checkout onto main and call that the pull request.
        const getTarget =
          privateCompanion !== undefined
            ? gitCore.resolveCommit({ cwd: worktreePath, revision: worktreeUpstreamRevision })
            : changeRequestHeadRef(worktreePath, pullRequest).pipe(
                Effect.flatMap((head) => gitCore.fetchRefCommit({ cwd: worktreePath, ...head })),
                // A host that publishes no head ref leaves a settled request on its recorded head,
                // since the source branch can move on after a merge, and an open one on the
                // remote-tracking branch, taken only where it is the head branch's own rather than
                // whatever the checkout was cut from. Recorded heads of open requests can lag a push.
                Effect.catch((cause) =>
                  Effect.gen(function* () {
                    const recordedHead = pullRequestSummary.headSha;
                    if (pullRequest.state !== "open") {
                      if (recordedHead !== undefined && isCommitSha(recordedHead)) {
                        return yield* gitCore.resolveCommit({
                          cwd: worktreePath,
                          revision: recordedHead,
                        });
                      }
                      return yield* new GitManagerError({
                        operation: "preparePullRequestThread",
                        cwd: worktreePath,
                        detail: "The settled pull request has no recorded head for this checkout.",
                        cause,
                      });
                    }
                    const expectedBranchRef = `refs/heads/${localPullRequestBranch}`;
                    const upstreamLine = (yield* gitCore.execute({
                      operation: "GitManager.preparePullRequestThread.upstreamRef",
                      cwd: worktreePath,
                      args: [
                        "for-each-ref",
                        "--format=%(refname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)",
                        expectedBranchRef,
                      ],
                      timeoutMs: 5_000,
                    })).stdout
                      .split("\n")
                      .find((line) => line.split("\u0000", 1)[0] === expectedBranchRef);
                    const [, upstream = "", upstreamRemoteName = "", upstreamRemoteRef = ""] =
                      upstreamLine?.split("\u0000") ?? [];
                    if (
                      upstream.length === 0 ||
                      publishedRemoteName(
                        upstreamRemoteName.length > 0 ? upstreamRemoteName : null,
                      ) === null ||
                      upstreamRemoteRef !== `refs/heads/${pullRequest.headBranch}`
                    ) {
                      return yield* new GitManagerError({
                        operation: "preparePullRequestThread",
                        cwd: worktreePath,
                        detail: "The pull request head could not be resolved for this checkout.",
                        cause,
                      });
                    }
                    return yield* gitCore.resolveCommit({
                      cwd: worktreePath,
                      revision: upstream,
                    });
                  }),
                ),
              );
        const refreshed = yield* getTarget.pipe(
          Effect.flatMap((target) =>
            gitCore.refreshCheckedOutBranch({
              cwd: worktreePath,
              branch: localPullRequestBranch,
              targetCommit: target.commitSha,
              resetWhenHeadCommit: upstreamCommitBeforeFetch,
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning(
              "GitManager.preparePullRequestThread reused worktree refresh failed",
              {
                worktreePath,
                localBranch: localPullRequestBranch,
                cause: error,
              },
            ).pipe(Effect.as({ moved: false, onTarget: false })),
          ),
        );

        // Setup can disrupt other threads using this worktree; rerun only when the checkout moved.
        if (refreshed.moved) {
          yield* maybeRunSetupScript(worktreePath);
        }

        return {
          pullRequest,
          branch: localPullRequestBranch,
          worktreePath,
          isOnPullRequestHead: refreshed.onTarget,
        };
      });

      const findLocalHeadBranch = Effect.fn("findLocalHeadBranch")(function* (cwd: string) {
        let cursor: number | undefined;
        do {
          const result = yield* gitCore.listRefs({
            cwd,
            refKind: "local",
            query: localPullRequestBranch,
            cursor,
            refresh: cursor === undefined,
          });
          const branch = result.refs.find(({ name }) => name === localPullRequestBranch);
          if (branch) return branch;
          cursor = result.nextCursor ?? undefined;
        } while (cursor !== undefined);

        return null;
      });

      const settledHeadSha =
        pullRequest.state !== "open" &&
        pullRequestSummary.headSha !== undefined &&
        isCommitSha(pullRequestSummary.headSha)
          ? pullRequestSummary.headSha
          : null;

      // Claim the branch before refreshing, but initialize submodules only after selecting its head.
      const readUpstreamCommit = (cwd: string, revision: string) =>
        gitCore.resolveCommit({ cwd, revision }).pipe(
          Effect.map((resolved) => resolved.commitSha),
          Effect.orElseSucceed(() => null),
        );
      const refreshNewWorktree = Effect.fn("refreshNewWorktree")(function* (
        cwd: string,
        previousPrivateUpstream: string | null,
      ) {
        const upstreamCommitBeforeFetch =
          privateCompanion === undefined
            ? yield* readUpstreamCommit(cwd, worktreeUpstreamRevision)
            : previousPrivateUpstream;
        if (privateCompanion === undefined) {
          yield* configurePublicWorktreeUpstream(cwd, localPullRequestBranch);
        }
        const upstream = gitCore.resolveCommit({ cwd, revision: worktreeUpstreamRevision });
        const pullRequestHead =
          privateCompanion !== undefined
            ? upstream
            : changeRequestHeadRef(cwd, pullRequest).pipe(
                Effect.flatMap((head) => gitCore.fetchRefCommit({ cwd, ...head })),
              );
        const target = yield* pullRequestHead.pipe(
          Effect.filterOrFail(
            (resolved) =>
              pullRequestSummary.headSha === undefined ||
              resolved.commitSha === pullRequestSummary.headSha,
            () =>
              new GitManagerError({
                operation: "preparePullRequestThread",
                cwd,
                detail: "The fetched ref does not match the pull request head.",
              }),
          ),
          Effect.catch(() =>
            upstream.pipe(
              Effect.filterOrFail(
                (resolved) => resolved.commitSha === pullRequestSummary.headSha,
                () =>
                  new GitManagerError({
                    operation: "preparePullRequestThread",
                    cwd,
                    detail: "The configured upstream does not match the pull request head.",
                  }),
              ),
            ),
          ),
          // A settled request's recorded head only confirms a checkout already there; never move to it.
          Effect.catch((error) =>
            settledHeadSha === null
              ? Effect.fail(error)
              : Effect.all([
                  gitCore.resolveCommit({ cwd, revision: settledHeadSha }),
                  gitCore.resolveCommit({ cwd, revision: "HEAD" }),
                ]).pipe(
                  Effect.filterOrFail(
                    ([recorded, head]) => recorded.commitSha === head.commitSha,
                    () => error,
                  ),
                  Effect.map(([recorded]) => recorded),
                ),
          ),
        );
        const { commitSha: headCommit } = yield* gitCore.resolveCommit({ cwd, revision: "HEAD" });
        // A head that was ever published loses nothing when reset, even if a fetch already moved its upstream.
        const gitLines = (args: ReadonlyArray<string>) =>
          gitCore
            .execute({
              operation: "GitManager.preparePullRequestThread.publishedHead",
              cwd,
              args,
              allowNonZeroExit: true,
              timeoutMs: 5_000,
            })
            .pipe(
              Effect.map((result) =>
                result.exitCode === 0 ? result.stdout.split("\n").filter(Boolean) : [],
              ),
            );
        const publishedHead =
          (yield* gitLines(["for-each-ref", "--contains", headCommit, "refs/remotes"])).length >
            0 ||
          (yield* gitLines([
            "log",
            "--walk-reflogs",
            "--format=%H",
            worktreeUpstreamRevision,
          ])).includes(headCommit);
        return yield* gitCore
          .refreshCheckedOutBranch({
            cwd,
            branch: localPullRequestBranch,
            targetCommit: target.commitSha,
            resetWhenHeadCommit: publishedHead ? headCommit : upstreamCommitBeforeFetch,
          })
          .pipe(Effect.map((result) => result.onTarget));
      });

      const createPullRequestWorktree = Effect.fn("createPullRequestWorktree")(function* (
        onWorktreeClaimed?: (path: string) => Effect.Effect<void>,
      ) {
        return yield* gitCore.createWorktree(
          {
            cwd: input.cwd,
            refName: localPullRequestBranch,
            path: null,
          },
          {
            ...(onWorktreeClaimed ? { progress: { onWorktreeClaimed } } : {}),
            ...(yield* readWorktreeCreationSettings),
            submodules: yield* projectSettingsFor(input).pipe(
              Effect.map(({ settings }) => settings.worktreeSubmodules),
              Effect.orElseSucceed(() => null),
            ),
          },
        );
      });

      const existingBranchBeforeFetch = yield* findLocalHeadBranch(input.cwd);
      const existingBranchBeforeFetchPath = existingBranchBeforeFetch?.worktreePath
        ? yield* canonicalizeExistingPath(existingBranchBeforeFetch.worktreePath)
        : null;
      if (
        existingBranchBeforeFetch?.worktreePath &&
        existingBranchBeforeFetchPath !== rootWorktreePath
      ) {
        return yield* reuseExistingWorktree(existingBranchBeforeFetch.worktreePath);
      }
      if (existingBranchBeforeFetchPath === rootWorktreePath) {
        return yield* new GitManagerError({
          operation: "preparePullRequestThread",
          cwd: input.cwd,
          detail:
            "This PR branch is already checked out in the main repo. Use Local, or switch the main repo off that branch before creating a worktree thread.",
        });
      }
      // Materializing would force this branch onto the head.
      if (existingBranchBeforeFetch !== null) {
        const previousPrivateUpstream =
          privateCompanion === undefined
            ? null
            : yield* readUpstreamCommit(input.cwd, worktreeUpstreamRevision);
        if (privateCompanion !== undefined) yield* ensureExistingWorktreeUpstream(input.cwd);
        let isOnPullRequestHead = false;
        const worktree = yield* createPullRequestWorktree((cwd) =>
          refreshNewWorktree(cwd, previousPrivateUpstream).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "GitManager.preparePullRequestThread existing branch refresh failed",
                {
                  localBranch: localPullRequestBranch,
                  cause: error,
                },
              ).pipe(Effect.as(false)),
            ),
            Effect.tap((onTarget) =>
              Effect.sync(() => {
                isOnPullRequestHead = onTarget;
              }),
            ),
            Effect.asVoid,
          ),
        );
        yield* maybeRunSetupScript(worktree.worktree.path);
        return {
          pullRequest,
          branch: worktree.worktree.refName,
          worktreePath: worktree.worktree.path,
          isOnPullRequestHead,
        };
      }

      const settledHeadCommit =
        privateCompanion !== undefined || settledHeadSha === null
          ? null
          : yield* materializeSettledPullRequestHead(
              input.cwd,
              pullRequestWithRemoteInfo,
              settledHeadSha,
              localPullRequestBranch,
            );
      if (privateCompanion !== undefined) {
        yield* configurePrivatePullRequestHead(
          input.cwd,
          pullRequest,
          privateCompanion,
          localPullRequestBranch,
          true,
        );
      } else if (settledHeadCommit === null) {
        yield* materializePullRequestHeadBranch(
          input.cwd,
          pullRequestWithRemoteInfo,
          localPullRequestBranch,
        );
      }

      const existingBranchAfterFetch = yield* findLocalHeadBranch(input.cwd);
      const existingBranchAfterFetchPath = existingBranchAfterFetch?.worktreePath
        ? yield* canonicalizeExistingPath(existingBranchAfterFetch.worktreePath)
        : null;
      if (
        existingBranchAfterFetch?.worktreePath &&
        existingBranchAfterFetchPath !== rootWorktreePath
      ) {
        return yield* reuseExistingWorktree(existingBranchAfterFetch.worktreePath);
      }
      if (existingBranchAfterFetchPath === rootWorktreePath) {
        return yield* new GitManagerError({
          operation: "preparePullRequestThread",
          cwd: input.cwd,
          detail:
            "This PR branch is already checked out in the main repo. Use Local, or switch the main repo off that branch before creating a worktree thread.",
        });
      }

      const worktree = yield* createPullRequestWorktree();
      if (privateCompanion === undefined)
        yield* ensureExistingWorktreeUpstream(worktree.worktree.path);
      yield* maybeRunSetupScript(worktree.worktree.path);

      return {
        pullRequest,
        branch: worktree.worktree.refName,
        worktreePath: worktree.worktree.path,
        // A same-repository pull request's branch carries the head branch's name, which another
        // checkout of this repository can move between creating it and checking it out.
        isOnPullRequestHead:
          settledHeadCommit === null ||
          (yield* gitCore.resolveCommit({ cwd: worktree.worktree.path, revision: "HEAD" }).pipe(
            Effect.map((resolved) => resolved.commitSha === settledHeadCommit),
            Effect.orElseSucceed(() => false),
          )),
      };
    }).pipe(
      Effect.tap((result) =>
        gitCore
          .writeConfigValue({
            cwd: input.cwd,
            key: checkedOutPullRequestKey(result.branch),
            value: result.pullRequest.url,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("GitManager.preparePullRequestThread could not mark the branch", {
                branch: result.branch,
                cause,
              }),
            ),
          ),
      ),
      Effect.ensuring(invalidateStatus(input.cwd)),
      Effect.tap(({ branch, worktreePath }) =>
        Effect.gen(function* () {
          if (worktreePath === null) return;
          if ((yield* gitCore.readCurrentBranch(worktreePath)) !== branch) {
            return yield* new GitManagerError({
              operation: "preparePullRequestThread",
              cwd: worktreePath,
              detail: "The pull request worktree changed branches during checkout. Try again.",
            });
          }
        }),
      ),
    );
  }, asUserAction);

  const runFeatureBranchStep = Effect.fn("runFeatureBranchStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    branch: string | null,
    recordCheckout: (branch: string) => Effect.Effect<void>,
    beforeCheckout: Effect.Effect<void, GitManagerServiceError>,
    commitMessage?: string,
    filePaths?: readonly string[],
  ) {
    // A detached checkout is identified by its commit; an unborn one has neither.
    const readStartPoint = Effect.fn("GitManager.readStartPoint")(function* (
      checkedOutBranch: string | null,
    ) {
      const headCommit = yield* gitCore.resolveCommit({ cwd, revision: "HEAD" }).pipe(
        Effect.map((resolved): string | null => resolved.commitSha),
        Effect.orElseSucceed(() => null),
      );
      if (headCommit === null) return null;
      return checkedOutBranch !== null ? `refs/heads/${checkedOutBranch}` : headCommit;
    });
    const startPoint = yield* readStartPoint(branch);
    const suggestion = yield* resolveCommitAndBranchSuggestion({
      cwd,
      branch,
      ...(commitMessage ? { commitMessage } : {}),
      ...(filePaths ? { filePaths } : {}),
      includeBranch: true,
      settings,
    });
    if (!suggestion) {
      return yield* new GitManagerError({
        operation: "runFeatureBranchStep",
        cwd,
        detail: "Cannot create a feature branch because there are no changes to commit.",
      });
    }

    const preferredBranch = suggestion.branch ?? sanitizeFeatureBranchName(suggestion.subject);
    const existingBranchNames = yield* gitCore.listLocalBranchNames(cwd);
    const resolvedBranch = resolveAutoFeatureBranchName(
      startPoint === null && branch !== null
        ? [...existingBranchNames, branch]
        : existingBranchNames,
      preferredBranch,
    );

    yield* beforeCheckout;
    // Another checkout can switch HEAD while the branch name is generated.
    const checkedOutBranch = yield* gitCore.readCurrentBranch(cwd);
    if (checkedOutBranch !== branch || (yield* readStartPoint(checkedOutBranch)) !== startPoint) {
      return yield* new GitManagerError({
        operation: "runFeatureBranchStep",
        cwd,
        detail: `${branch ?? "The starting commit"} is no longer checked out at ${cwd}. Nothing was changed.`,
      });
    }
    if (startPoint !== null) {
      yield* gitCore.createRef({
        cwd,
        refName: resolvedBranch,
        startPoint,
      });
    }
    const checkout =
      startPoint === null
        ? gitCore
            .execute({
              operation: "GitManager.runFeatureBranchStep.unbornCheckout",
              cwd,
              args: ["checkout", "-b", resolvedBranch, "--"],
              timeoutMs: null,
            })
            .pipe(Effect.asVoid)
        : Effect.scoped(gitCore.switchRef({ cwd, refName: resolvedBranch })).pipe(Effect.asVoid);
    yield* checkout.pipe(
      Effect.tap(() => recordCheckout(resolvedBranch)),
      // A failing post-checkout hook can leave HEAD on the new branch.
      Effect.tapError(() =>
        gitCore.readCurrentBranch(cwd).pipe(
          Effect.flatMap((branch) =>
            branch === resolvedBranch ? recordCheckout(resolvedBranch) : Effect.void,
          ),
          Effect.ignore,
        ),
      ),
    );

    return {
      branchStep: { status: "created" as const, name: resolvedBranch },
      resolvedCommitMessage: suggestion.commitMessage,
      resolvedCommitSuggestion: suggestion,
    };
  });

  const runStackedAction: GitManager["Service"]["runStackedAction"] = Effect.fn("runStackedAction")(
    function* (input, options) {
      const progress = yield* createProgressEmitter(input, options);
      const currentPhase = yield* Ref.make<Option.Option<GitActionProgressPhase>>(Option.none());
      const createdBranch = yield* Ref.make<string | undefined>(undefined);
      const wantsPr = input.action === "create_pr" || input.action === "commit_push_pr";
      // A feature branch moves the checkout on purpose; otherwise later steps keep the same branch.
      const stepBranch = input.featureBranch ? undefined : input.expectedBranch;

      const prepare = Effect.fn("runStackedAction.prepare")(function* () {
        const initialStatus = yield* gitCore.statusDetails(input.cwd, { includeNumstat: false });
        const wantsCommit = isCommitAction(input.action);
        const wantsPush =
          input.action === "push" ||
          input.action === "commit_push" ||
          input.action === "commit_push_pr" ||
          (input.action === "create_pr" &&
            (!initialStatus.hasUpstream || (yield* createPrNeedsPush(input.cwd, initialStatus))));

        if (input.featureBranch && !wantsCommit) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "Feature-branch checkout is only supported for commit actions.",
          });
        }
        const phases: GitActionProgressPhase[] = [
          ...(input.featureBranch ? (["branch"] as const) : []),
          ...(wantsCommit ? (["commit"] as const) : []),
          ...(wantsPush ? (["push"] as const) : []),
          ...(wantsPr ? (["pr"] as const) : []),
        ];

        yield* progress.emit({
          kind: "action_started",
          phases,
        });

        if (!input.featureBranch && wantsPush && !initialStatus.branch) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "Cannot push from detached HEAD.",
          });
        }
        if (!input.featureBranch && wantsPr && !initialStatus.branch) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "Cannot create a pull request from detached HEAD.",
          });
        }
        if (input.expectedBranch !== undefined && initialStatus.branch !== input.expectedBranch) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: `${input.expectedBranch} is no longer checked out at ${input.cwd}. Nothing was changed.`,
          });
        }

        let branchStep: { status: "created" | "skipped_not_requested"; name?: string };
        let commitMessageForStep = input.commitMessage;
        let preResolvedCommitSuggestion: CommitAndBranchSuggestion | undefined = undefined;

        const threadShell =
          input.threadId !== undefined
            ? yield* threads.getThreadShell(input.threadId).pipe(Effect.orElseSucceed(() => null))
            : null;
        const sessionModelSelection = threadShell?.modelSelection
          ? {
              instanceId: threadShell.modelSelection.instanceId,
              model: threadShell.modelSelection.model,
            }
          : undefined;
        const textGenerationSettings = yield* projectSettingsFor(input).pipe(
          Effect.flatMap(({ settings, projectId }) =>
            settings.sourceControlWriterModelSelection === null
              ? Effect.succeed({
                  modelSelection: settings.textGenerationModelSelection,
                  ...(sessionModelSelection ? { sessionModelSelection } : {}),
                  projectId,
                  style: settings.sourceControlWritingStyle,
                  language: input.language,
                })
              : providerRegistry.getProviders.pipe(
                  Effect.map((providers) => ({
                    modelSelection: ServerSettings.selectSourceControlWriterModelSelection(
                      settings,
                      providers,
                      projectId,
                    ),
                    ...(sessionModelSelection ? { sessionModelSelection } : {}),
                    projectId,
                    style: settings.sourceControlWritingStyle,
                    language: input.language,
                  })),
                ),
          ),
          Effect.mapError(
            (cause) =>
              new GitManagerError({
                operation: "runStackedAction",
                cwd: input.cwd,
                detail: "Failed to get server settings.",
                cause,
              }),
          ),
        );

        if (input.featureBranch) {
          yield* Ref.set(currentPhase, Option.some("branch"));
          yield* progress.emit({
            kind: "phase_started",
            phase: "branch",
            label: "Preparing feature branch...",
          });
          const result = yield* runFeatureBranchStep(
            textGenerationSettings,
            input.cwd,
            initialStatus.branch,
            (branch) => Ref.set(createdBranch, branch),
            options?.beforeCheckout ?? Effect.void,
            input.commitMessage,
            input.filePaths,
          );
          branchStep = result.branchStep;
          commitMessageForStep = result.resolvedCommitMessage;
          preResolvedCommitSuggestion = result.resolvedCommitSuggestion;
        } else {
          branchStep = { status: "skipped_not_requested" as const };
        }

        const currentBranch = branchStep.name ?? initialStatus.branch;
        const commitAction = isCommitAction(input.action) ? input.action : null;
        const changeRequestTerms = wantsPr ? yield* changeRequestTermsFor(input.cwd) : null;
        // A stale or missing origin/HEAD hides the default branch from status, so check here
        // before anything is committed or pushed to it.
        if (changeRequestTerms && !input.featureBranch && initialStatus.branch) {
          yield* ensurePrHeadIsNotBase(
            input.cwd,
            { ...initialStatus, branch: initialStatus.branch },
            changeRequestTerms.shortLabelWithArticle,
          );
        }

        const commitStep = commitAction
          ? yield* Ref.set(currentPhase, Option.some("commit")).pipe(
              Effect.flatMap(() =>
                runCommitStep(
                  textGenerationSettings,
                  input.cwd,
                  commitAction,
                  currentBranch,
                  commitMessageForStep,
                  preResolvedCommitSuggestion,
                  input.filePaths,
                  options?.progressReporter,
                  progress.actionId,
                  stepBranch,
                ),
              ),
            )
          : { status: "skipped_not_requested" as const };
        return {
          branchStep,
          commitStep,
          currentBranch,
          wantsPush,
          changeRequestTerms,
          textGenerationSettings,
        };
      });

      const runAction = Effect.fn("runStackedAction.runAction")(function* (): Effect.fn.Return<
        GitRunStackedActionResult,
        GitManagerServiceError
      > {
        const {
          branchStep,
          commitStep,
          currentBranch,
          wantsPush,
          changeRequestTerms,
          textGenerationSettings,
        } = yield* options?.withLocalChanges ? options.withLocalChanges(prepare()) : prepare();
        const { indexSyncFailed, ...commit } = { indexSyncFailed: false, ...commitStep };

        const push = wantsPush
          ? yield* progress
              .emit({
                kind: "phase_started",
                phase: "push",
                label: "Pushing...",
              })
              .pipe(
                Effect.tap(() => Ref.set(currentPhase, Option.some("push"))),
                Effect.flatMap(() =>
                  pushCurrentBranch(
                    input.cwd,
                    currentBranch,
                    // The request is opened for the pushed branch, so push it by name.
                    stepBranch ?? (wantsPr ? (currentBranch ?? undefined) : undefined),
                  ),
                ),
              )
          : { status: "skipped_not_requested" as const };

        const pr = wantsPr
          ? yield* progress
              .emit({
                kind: "phase_started",
                phase: "pr",
                label: `Preparing ${changeRequestTerms?.shortLabel ?? "PR"}...`,
              })
              .pipe(
                Effect.tap(() => Ref.set(currentPhase, Option.some("pr"))),
                Effect.flatMap(() =>
                  runPrStep(
                    textGenerationSettings,
                    input.cwd,
                    currentBranch,
                    input.threadId,
                    progress.emit,
                    "pushRemote" in push && push.pushRemote && push.upstreamBranch
                      ? { remoteName: push.pushRemote, upstreamRef: push.upstreamBranch }
                      : undefined,
                    // The push sent this branch, so the request must not follow a later checkout.
                    currentBranch ?? undefined,
                  ),
                ),
              )
          : { status: "skipped_not_requested" as const };

        const completionToast = yield* buildCompletionToast(input.cwd, {
          action: input.action,
          branch: branchStep,
          commit,
          push,
          pr,
        });
        const toast = indexSyncFailed
          ? { ...completionToast, description: COMMIT_INDEX_SYNC_FAILED_DESCRIPTION }
          : completionToast;

        const result = {
          action: input.action,
          branch: branchStep,
          commit,
          push,
          pr,
          toast,
        };
        yield* progress.emit({
          kind: "action_finished",
          result,
        });
        return result;
      });

      return yield* runAction().pipe(
        Effect.ensuring(invalidateStatus(input.cwd)),
        Effect.tapError((error) =>
          Effect.gen(function* () {
            const phase = yield* Ref.get(currentPhase);
            const branch = yield* Ref.get(createdBranch);
            yield* progress.emit({
              kind: "action_failed",
              phase: Option.getOrNull(phase),
              message: error.message,
              ...(branch !== undefined ? { createdBranch: branch } : {}),
            });
          }),
        ),
      );
    },
    asUserAction,
  );

  return GitManager.of({
    listRefs: Effect.fn("GitManager.listRefs")(function* (input) {
      const { settings } = yield* projectSettingsFor({
        cwd: input.cwd,
        ...(input.repositoryTarget === undefined
          ? {}
          : { threadId: input.repositoryTarget.threadId }),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "GitManager.listRefs",
              command: "git for-each-ref",
              cwd: input.cwd,
              detail: "Unable to read the remote branch display settings.",
              cause,
            }),
        ),
      );
      return yield* gitCore.listRefs(input, {
        remoteBranchDisplayDays: settings.remoteBranchDisplayDays,
        hideMergedRemoteBranches: settings.hideMergedRemoteBranches,
      });
    }),
    createWorktree,
    updateWorktreeSubmodules,
    localStatus,
    remoteStatus,
    status,
    branchPullRequest,
    commitPullRequest,
    checkedOutPullRequest,
    pullRequestDetail,
    pullRequestRead,
    invalidateLocalStatus,
    invalidateRemoteStatus,
    invalidateStatus,
    resolvePullRequest,
    preparePullRequestThread,
    runStackedAction,
    createPullRequest,
    subscribePullRequestStateChanges: PubSub.subscribe(pullRequestStateChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
  });
});

export const layer = Layer.effect(GitManager, make);
