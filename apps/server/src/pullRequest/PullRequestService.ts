import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import { parseDiffFilePaths } from "@t3tools/source-control-core/server/diffFileRevisions";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  PullRequestOperationError,
  PullRequestUnavailableError,
  resolvePullRequestAuthorFilter,
  PullRequestStack,
  PullRequestSummary,
  type PullRequestAction,
  type PullRequestActionInput,
  type PullRequestActivity,
  type PullRequestArtifactsInput,
  type PullRequestCommentInput,
  type PullRequestCommentUpdateInput,
  type PullRequestDetail,
  type PullRequestPreview,
  type PullRequestChecks,
  type PullRequestDiffFileContentsInput,
  type PullRequestDiffFileContentsResult,
  type PullRequestDiffStat,
  type PullRequestDiffInput,
  type PullRequestChangeBreakdown,
  type PullRequestFilesViewedResult,
  type PullRequestDiffResult,
  type PullRequestInvalidateInput,
  type PullRequestReportStateInput,
  type PullRequestListEntry,
  type PullRequestListFilters,
  type PullRequestListInput,
  type PullRequestListProjectError,
  type PullRequestListResult,
  type PullRequestListStatsInput,
  type PullRequestFilterOptions,
  type PullRequestFilterOptionsInput,
  type PullRequestActor,
  type PullRequestReferenceCandidate,
  type PullRequestLabel,
  type PullRequestListStatsResult,
  type PullRequestProviderSummary,
  type PullRequestReactionInput,
  type PullRequestRef,
  type PullRequestRefreshEvent,
  type PullRequestRefreshReason,
  type PullRequestRefreshRepository,
  type PullRequestRefreshScope,
  type PullRequestRoutingResult,
  type PullRequestRoutingIdentityInput,
  type PullRequestRoutingIdentityResult,
  type PullRequestReviewVerdict,
  type PullRequestReviewerCandidateList,
  type PullRequestReviewerCandidatesInput,
  type PullRequestReviewerRequestInput,
  type PullRequestLabelCandidateList,
  type PullRequestLabelChangeInput,
  type PullRequestSetFilesViewedInput,
  type PullRequestState,
  type PullRequestSubmitReviewInput,
  type PullRequestThreadReplyInput,
  type PullRequestThreadResolutionInput,
  type PullRequestThreadCommentsInput,
  type PullRequestThreadCommentsResult,
  type PullRequestUpdateInput,
} from "@t3tools/contracts/pullRequest";
import {
  type SourceControlProviderInfo,
  type SourceControlFailureReason,
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";
import { mergeListSlices, parseResumePoint } from "../sourceControl/mergedListPage.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import type { SourceControlProviderContext } from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  type ProviderArtifacts,
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type ProviderChangeRequestActivity,
  type ProviderRemarkCursor,
  type ProviderCheckLog,
  type ProviderCheckRerun,
  type ProviderDiffFilePaths,
  type ProviderFilterOptionPage,
  type ProviderListCursor,
  type ProviderChangeRequestStack,
  type ProviderChangeRequestSummary,
  type ProviderChangeRequestWatchFingerprint,
  type PullRequestProviderApi,
  type ProviderRepositoryRef,
  PullRequestProviderError,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";
import * as PullRequestProviderRegistry from "./PullRequestProviderRegistry.ts";
import * as ViewedFiles from "./pullRequestViewedFiles.ts";
import { toChangeBreakdown } from "./pullRequestChangeBreakdown.ts";

export interface PullRequestMergeEvent extends PullRequestRef {
  readonly mergedAt: string;
}

type PullRequestReading = Pick<
  PullRequestSummary,
  "state" | "isDraft" | "updatedAt" | "observedAt"
>;

function supersedesReading(current: PullRequestReading | undefined, next: PullRequestReading) {
  if (current === undefined) return true;
  if (current.state === "merged" && next.state !== "merged") return false;
  if (next.updatedAt !== current.updatedAt) return next.updatedAt > current.updatedAt;
  return (next.observedAt ?? -Infinity) >= (current.observedAt ?? -Infinity);
}

// Providers request one extra row; 99 stays within GitHub/GitLab's 100-row API limit.
const DEFAULT_REPOSITORY_LIST_LIMIT = 99;
const REPOSITORY_CONCURRENCY = 12;
const REPOSITORY_SEARCH_CHUNK = 100;
const FILTERED_LIST_READS = 5;

// Host reads spawn CLIs and hit low quotas; briefly share results and identical in-flight reads.
const LIST_CACHE_TTL = Duration.seconds(30);
const DETAIL_CACHE_TTL = Duration.seconds(60);
const MERGED_DETAIL_CACHE_TTL = Duration.minutes(10);
const detailTimeToLive = (state: PullRequestState | undefined) =>
  state === "merged" ? MERGED_DETAIL_CACHE_TTL : DETAIL_CACHE_TTL;
const CHECKS_CACHE_TTL = Duration.seconds(15);
const REPORTED_STATE_DEDUPE_MS = 5 * 60 * 1_000;
const DIFF_CACHE_TTL = Duration.seconds(60);
const EVERY_READ_SCOPE = "all";
const COMMIT_DIFF_CACHE_TTL = Duration.minutes(10);
const LIST_STATS_CACHE_TTL = Duration.seconds(60);
const FILES_VIEWED_CACHE_TTL = Duration.seconds(15);
const DIFF_STALE_WINDOW = Duration.minutes(10);
const DIFF_SWEEP_INTERVAL = Duration.minutes(1);
const VIEWER_CACHE_TTL = Duration.minutes(10);
const STALE_DETAIL_WINDOW = Duration.minutes(10);
const isPullRequestProviderError = Schema.is(PullRequestProviderError);
const PUBLIC_HOST_FAILURE_TTL = Duration.seconds(10);
const PUBLIC_HOST_WAIT = Duration.seconds(3);
const LIST_CACHE_CAPACITY = 64;
const PUBLIC_HOST_CACHE_CAPACITY = 512;
const TRANSIENT_LOOKUP_FAILURES = new Set<SourceControlFailureReason>([
  "unreachable",
  "rate-limited",
]);
const LIST_STATS_CACHE_CAPACITY = 32;
const DETAIL_CACHE_CAPACITY = 128;
const DIFF_CACHE_CAPACITY = 128;
// Each holder stays within this UTF-16 patch budget as well as its entry-count bound.
const DIFF_CACHE_PATCH_BUDGET_BYTES = 32 * 1024 * 1024;
const canCacheDiff = (value: PullRequestDiffResult) =>
  value.patch.length * 2 <= DIFF_CACHE_PATCH_BUDGET_BYTES;
const diffCacheEvictions = (entries: Iterable<readonly [string, PullRequestDiffResult]>) => {
  let bytes = 0;
  const evictions: string[] = [];
  for (const [key, value] of Array.from(entries).toReversed()) {
    const size = value.patch.length * 2;
    if (bytes + size > DIFF_CACHE_PATCH_BUDGET_BYTES) {
      evictions.push(key);
    } else {
      bytes += size;
    }
  }
  return evictions;
};
const FILES_VIEWED_CACHE_CAPACITY = 128;
const VIEWER_CACHE_CAPACITY = 32;

export type PullRequestError = PullRequestUnavailableError | PullRequestOperationError;

const routingCredential = Context.Reference<{
  readonly credentialFingerprint: string;
  readonly viewer: string;
} | null>("t3/PullRequestService/routingCredential", { defaultValue: () => null });
const credentialNamespace = Symbol("pullRequestCredentialNamespace");
const checksAskedAt = Symbol("pullRequestChecksAskedAt");
const refillFailed = Symbol("pullRequestListRefillFailed");
type CredentialRef = PullRequestRef & { readonly [credentialNamespace]?: string };

export class PullRequestService extends Context.Service<
  PullRequestService,
  {
    readonly list: (
      input: PullRequestListInput & {
        /** Holds the merged list to `limit`, which otherwise bounds each repository. */
        readonly cutToLimit?: boolean;
        /** Rows may lack mergeability, labels and review requests. Not for use with `filters`. */
        readonly brief?: boolean;
      },
    ) => Effect.Effect<
      PullRequestListResult & {
        /** Repositories with more rows that `nextCursors` cannot reach. */
        readonly ended?: ReadonlyArray<{ readonly host: string; readonly repository: string }>;
      },
      PullRequestError
    >;
    readonly listStats: (
      input: PullRequestListStatsInput,
    ) => Effect.Effect<PullRequestListStatsResult, PullRequestError>;
    readonly filterOptions: (
      input: PullRequestFilterOptionsInput,
    ) => Effect.Effect<PullRequestFilterOptions, PullRequestError>;
    readonly routing: (
      input: PullRequestRef,
    ) => Effect.Effect<PullRequestRoutingResult, PullRequestError>;
    readonly routingIdentity: (
      input: PullRequestRoutingIdentityInput,
    ) => Effect.Effect<PullRequestRoutingIdentityResult, PullRequestError>;
    readonly withRoutingCredential: <A, E, R>(
      input: PullRequestRef,
      operation: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | PullRequestError, R>;
    readonly summary: (
      input: PullRequestRef,
      options?: {
        readonly recoverTransientFailure?: boolean;
        /** Registration preflights must reach the provider despite a successful cached read. */
        readonly bypassCache?: boolean;
      },
    ) => Effect.Effect<PullRequestSummary, PullRequestError>;
    /** Whether the reference's host batches summary reads; false when it cannot be resolved. */
    readonly batchesReads: (input: PullRequestRef) => Effect.Effect<boolean>;
    /** Whether the host's plain merge also lands every open stack layer below; false when unknown. */
    readonly mergeLandsStack: (input: PullRequestRef) => Effect.Effect<boolean>;
    readonly stack: (
      input: PullRequestRef,
      options?: {
        readonly includeDetails?: boolean;
        /** A merge pins these heads, so it must not read them from the cache. */
        readonly bypassCache?: boolean;
      },
    ) => Effect.Effect<PullRequestStack | null, PullRequestError>;
    /**
     * Joins the PR to a native stack with the open PRs its base branch chain names, or reads the
     * one a host formed itself. Null when nothing sits below it, or the host has no stacks.
     */
    readonly linkStack: (
      input: PullRequestRef,
    ) => Effect.Effect<PullRequestStack | null, PullRequestError>;
    readonly subscribeMerges: Effect.Effect<
      Stream.Stream<PullRequestMergeEvent>,
      never,
      Scope.Scope
    >;
    readonly subscribeStateChanges: Effect.Effect<
      Stream.Stream<ThreadPullRequestKey>,
      never,
      Scope.Scope
    >;
    readonly reportState: (
      input: PullRequestReportStateInput,
    ) => Effect.Effect<void, PullRequestError>;
    readonly subscribeRefreshes: Stream.Stream<number>;
    readonly subscribeRefreshEvents: Stream.Stream<PullRequestRefreshEvent>;
    readonly subscribeLinkedThreadRefreshes: Stream.Stream<number>;
    /** Wakes linked-thread readers only; other pull request reads don't depend on thread links. */
    readonly notifyLinkedThreadsChanged: Effect.Effect<void>;
    readonly refreshAfterTurn: (
      projectId: ProjectId,
      options?: {
        readonly pushed?: boolean;
      },
    ) => Effect.Effect<void>;
    /** Project and remote lookups inside `effect` read once per filter, e.g. across one sync sweep. */
    readonly withSharedProjectReads: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly detail: (input: PullRequestRef) => Effect.Effect<PullRequestDetail, PullRequestError>;
    readonly preview: (
      input: PullRequestRef,
    ) => Effect.Effect<PullRequestPreview, PullRequestError>;
    readonly checks: (
      input: PullRequestRef,
    ) => Effect.Effect<PullRequestChecks | null, PullRequestError>;
    /** A dedicated checks read can stand in for host events while CI runs. */
    readonly pollsChecks: (kind: SourceControlProviderKind) => boolean;
    readonly watchFingerprint: (
      input: PullRequestRef,
    ) => Effect.Effect<ProviderChangeRequestWatchFingerprint | null, PullRequestError>;
    readonly activity: (
      input: PullRequestRef,
      mode?: "conversation" | ProviderRemarkCursor,
    ) => Effect.Effect<ProviderChangeRequestActivity, PullRequestError>;
    readonly artifacts: (
      input: PullRequestArtifactsInput,
    ) => Effect.Effect<ProviderArtifacts, PullRequestError>;
    /** Emits when the host reports a change; empty where the host has no event feed. */
    /** Resolves the project when run, so a caller's shared project reads cover it. */
    readonly changes: (input: PullRequestRef) => Effect.Effect<Stream.Stream<void>>;
    /** Whether the project's checkout is on a forge T3 reads change requests from. */
    readonly servesProject: (projectId: ProjectId) => Effect.Effect<boolean>;
    /** The project as `servesProject` sees it: identity resolved, its forge refined. */
    readonly addressedProject: (
      projectId: ProjectId,
    ) => Effect.Effect<OrchestrationProjectShell | undefined, PullRequestError>;
    /**
     * Whether the project's repository on one of the two hosts is the one on the other, reached
     * through a GitHub proxy. May ask the proxy, so call it only when both hosts are in play.
     */
    readonly sharesRepository: (
      projectId: ProjectId,
      named: Pick<ThreadPullRequestKey, "host" | "repository">,
      otherHost: string,
    ) => Effect.Effect<boolean>;
    /** The other host of a proxied repository, once something has asked. Never asks the host. */
    readonly knownOtherHost: (
      named: Pick<ThreadPullRequestKey, "host" | "repository">,
    ) => string | null;
    readonly threadComments: (
      input: PullRequestThreadCommentsInput,
      mode?: "conversation",
    ) => Effect.Effect<PullRequestThreadCommentsResult, PullRequestError>;
    readonly diff: (
      input: PullRequestDiffInput,
    ) => Effect.Effect<PullRequestDiffResult, PullRequestError>;
    readonly diffFileContents: (
      input: PullRequestDiffFileContentsInput,
    ) => Effect.Effect<PullRequestDiffFileContentsResult, PullRequestError>;
    readonly filesViewed: (
      input: PullRequestRef,
    ) => Effect.Effect<PullRequestFilesViewedResult, PullRequestError>;
    readonly setFilesViewed: (
      input: PullRequestSetFilesViewedInput,
    ) => Effect.Effect<void, PullRequestError>;
    readonly changeBreakdown: (
      input: PullRequestRef,
    ) => Effect.Effect<PullRequestChangeBreakdown, PullRequestError>;
    readonly runAction: (
      input: PullRequestActionInput,
    ) => Effect.Effect<PullRequestSummary | undefined, PullRequestError>;
    /** Tails of the failing checks' logs, or only the named check's. */
    readonly checkLogs: (
      input: PullRequestRef & { readonly check?: string; readonly tailLines: number },
    ) => Effect.Effect<ReadonlyArray<ProviderCheckLog>, PullRequestError>;
    /** Re-runs the failing checks, or only the named check. */
    readonly rerunChecks: (
      input: PullRequestRef & { readonly check?: string },
    ) => Effect.Effect<ReadonlyArray<ProviderCheckRerun>, PullRequestError>;
    readonly update: (input: PullRequestUpdateInput) => Effect.Effect<void, PullRequestError>;
    readonly comment: (input: PullRequestCommentInput) => Effect.Effect<void, PullRequestError>;
    readonly updateComment: (
      input: PullRequestCommentUpdateInput,
    ) => Effect.Effect<void, PullRequestError>;
    readonly submitReview: (
      input: PullRequestSubmitReviewInput,
    ) => Effect.Effect<void, PullRequestError>;
    readonly replyToThread: (
      input: PullRequestThreadReplyInput,
    ) => Effect.Effect<void, PullRequestError>;
    readonly setThreadResolution: (
      input: PullRequestThreadResolutionInput,
    ) => Effect.Effect<void, PullRequestError>;
    /**
     * Replies to a review conversation, sets whether it is resolved, or both on one permission
     * read. `resolutionError` is why resolving failed once the reply was already posted.
     */
    readonly respondToThread: (
      input: PullRequestRef &
        Pick<PullRequestThreadReplyInput, "threadId"> &
        Partial<
          Pick<PullRequestThreadReplyInput, "body"> &
            Pick<PullRequestThreadResolutionInput, "resolved">
        >,
    ) => Effect.Effect<{ readonly resolutionError?: PullRequestError }, PullRequestError>;
    readonly setReaction: (
      input: PullRequestReactionInput,
    ) => Effect.Effect<void, PullRequestError>;
    readonly reviewerCandidates: (
      input: PullRequestReviewerCandidatesInput,
    ) => Effect.Effect<PullRequestReviewerCandidateList, PullRequestError>;
    readonly requestReviewers: (
      input: PullRequestReviewerRequestInput,
    ) => Effect.Effect<void, PullRequestError>;
    readonly labelCandidates: (
      input: PullRequestRef,
    ) => Effect.Effect<PullRequestLabelCandidateList, PullRequestError>;
    readonly setLabels: (
      input: PullRequestLabelChangeInput,
    ) => Effect.Effect<void, PullRequestError>;
    readonly invalidate: (
      input: PullRequestInvalidateInput,
      options?: { readonly notifyReaders?: boolean },
    ) => Effect.Effect<void>;
  }
>()("t3/pullRequest/PullRequestService") {}

const VERDICT_LABELS: Record<PullRequestReviewVerdict, string> = {
  comment: "review",
  approve: "approve",
  "request-changes": "request changes on",
};

const ACTION_ACCESS_REFUSALS: Record<PullRequestAction, string> = {
  merge: "You need write access on this repository to merge.",
  ready:
    "You need write access on this repository, or to have opened this change request, to mark it ready for review.",
  draft:
    "You need write access on this repository, or to have opened this change request, to return it to a draft.",
  close:
    "You need write access on this repository, or to have opened this change request, to close it.",
  "update-branch":
    "You need write access on this repository, or to have opened this change request, to update its branch.",
  reopen:
    "You need write access on this repository, or to have opened this change request, to reopen it.",
  "enable-auto-merge":
    "Auto-merge needs write access on this repository, and the repository has to allow it.",
  "disable-auto-merge":
    "You need write access on this repository to stop it being merged for you once it is ready.",
  revert: "You need write access on this repository to open a revert pull request.",
  "delete-branch": "You need write access on the source repository to delete its branch.",
  "approve-workflows":
    "You need write access on this repository to approve workflows from a fork pull request.",
};

const REVIEWER_REQUEST_REFUSAL = "You need write access on this repository to ask for a review.";
const LABEL_CHANGE_REFUSAL = "You need triage access on this repository to change its labels.";

export interface SupportedProject {
  readonly cursorKey: string;
  readonly project: OrchestrationProjectShell;
  readonly api: PullRequestProviderApi;
  readonly kind: SourceControlProviderKind;
  readonly repository: string;
  readonly host: string;
  /** Unlike Azure repository names, remotes are unique across an organization. */
  readonly remote: string;
  readonly repositoryKey: string | null;
  /**
   * Which credential the repository is read with (the provider's `credentialScope`), empty for a
   * provider with one account per host. Repositories with one share a viewer and batched reads.
   */
  readonly credentialScope: string;
}

interface IndexedProjectRepo {
  readonly key: string;
  readonly host: string;
  readonly repository: string;
  readonly canonicalKey: string | null;
}

interface WorkspaceProjects {
  /** Every project read, with its repository identity resolved. */
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly supported: ReadonlyArray<SupportedProject>;
  readonly unimplemented: ReadonlyMap<
    string,
    { readonly kind: SourceControlProviderKind; readonly projectCount: number }
  >;
  readonly viewerRoots: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly refinedProjectIdsByHost: ReadonlyMap<string, ReadonlyArray<ProjectId>>;
  readonly projectIdsByRepoKey: ReadonlyMap<string, ReadonlyArray<ProjectId>>;
  readonly reposByProjectId: ReadonlyMap<ProjectId, ReadonlyArray<IndexedProjectRepo>>;
}

// Inherited by fibers forked inside the scope, so it is closed, not just dropped, when the scope ends.
const sharedProjectReads = Context.Reference<{
  open: boolean;
  readonly reads: Map<string, Effect.Effect<WorkspaceProjects, PullRequestError>>;
} | null>("t3/PullRequestService/sharedProjectReads", { defaultValue: () => null });

interface RepositoryBatch {
  readonly key: string;
  readonly entries: ReadonlyArray<PullRequestListEntry>;
  readonly errors: ReadonlyArray<PullRequestListProjectError>;
  readonly truncated: boolean;
  readonly thinned?: boolean | undefined;
  readonly refillFailed?: boolean;
  readonly nextCursor: string | null;
}

interface ListCursor extends ProviderListCursor {
  readonly seenAt: ReadonlyArray<number>;
}

const LIST_CURSOR_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))\|(\d{1,9})\|(\d{1,9}(?:,\d{1,9})*)?(?:\|([\w.:~+-]{1,128}))?$/;

function parseListCursor(raw: string): ListCursor | null {
  const match = LIST_CURSOR_PATTERN.exec(raw);
  if (match === null) return null;
  const seenAt = match[3];
  return {
    updatedBefore: match[1]!,
    delivered: Number(match[2]),
    seenAt: seenAt === undefined ? [] : seenAt.split(",").map(Number),
    ...(match[4] === undefined ? {} : { resumeAfter: match[4] }),
  };
}

function listCursorKey(host: string, repository: string): string {
  return `${host} ${repository.toLowerCase()}`;
}

function splitRepositoryKey(key: string): PullRequestRefreshRepository | null {
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) return null;
  return { host: key.slice(0, slash).toLowerCase(), repository: key.slice(slash + 1) };
}

function azureLegacyHost(canonicalRepo: PullRequestRefreshRepository): string | null {
  if (canonicalRepo.host.toLowerCase() !== "dev.azure.com") return null;
  const organization = /^([^./]+)\/[^/]+\/_git\/[^/]+$/u.exec(canonicalRepo.repository)?.[1];
  return organization === undefined ? null : `${organization.toLowerCase()}.visualstudio.com`;
}

// Preserve exclusions across slices sharing a timestamp to avoid redelivery.
function nextListCursor(
  previous: ListCursor | undefined,
  fetched: ReadonlyArray<ProviderChangeRequest>,
  delivered: ReadonlyArray<ProviderChangeRequest>,
  /** A provider may consume malformed offset-paged rows that never appear in `delivered`. */
  cursorAdvance = delivered.length,
  resumeAfter?: string,
  thinned = false,
): string | null {
  if (fetched.length === 0) {
    // A host that filters rows itself can empty a whole slice and still have a place to resume.
    if (resumeAfter === undefined && !thinned) return null;
    const boundary = previous?.updatedBefore ?? "1970-01-01T00:00:00.000Z";
    return listCursorAt(previous, boundary, fetched, cursorAdvance, resumeAfter);
  }
  // Use all fetched rows: a slice containing only duplicates must still advance to older rows.
  const oldest = fetched.reduce((left, right) => (right.updatedAt < left.updatedAt ? right : left));
  return listCursorAt(previous, oldest.updatedAt, fetched, cursorAdvance, resumeAfter);
}

function listCursorAt(
  previous: ListCursor | undefined,
  boundary: string,
  fetched: ReadonlyArray<ProviderChangeRequest>,
  deliveredCount: number,
  resumeAfter?: string,
): string {
  const seenAt = new Set([
    ...(previous?.updatedBefore === boundary ? previous.seenAt : []),
    ...fetched.filter((item) => item.updatedAt === boundary).map((item) => item.number),
  ]);
  const cursor = `${boundary}|${(previous?.delivered ?? 0) + deliveredCount}|${[...seenAt].join(",")}`;
  return resumeAfter === undefined ? cursor : `${cursor}|${resumeAfter}`;
}

function isProviderUnusable(error: PullRequestProviderError): boolean {
  return error.reason === "missing-tool" || error.reason === "unauthenticated";
}

type UnavailableRequirementOf = (
  kind: SourceControlProviderKind,
) => PullRequestProviderApi["unavailableRequirement"];

function unavailableRequirement(
  requirementOf: UnavailableRequirementOf,
  error: PullRequestProviderError,
): string | undefined {
  const requirement = requirementOf(error.provider);
  if (requirement === undefined) return undefined;
  if (error.reason === "missing-tool") return requirement.missing;
  return requirement.unauthenticated ?? error.detail;
}

function repositoryReadError(
  repository: string,
  error: PullRequestProviderError | null | undefined,
): string {
  if (error?.reason === "rate-limited" && error.retryAt !== undefined) {
    return `Reads of ${repository} are paused due to a rate limit. ${SourceControlRateLimit.retryHint(error.retryAt)}`;
  }
  if (error?.reason === "rate-limited") {
    return `${repository} could not be read due to a rate limit. Try again later.`;
  }
  return error?.accessHint === undefined
    ? `${repository} could not be read.`
    : `${repository} could not be read. ${error.accessHint}`;
}

function providerDetail(
  requirementOf: UnavailableRequirementOf,
  error: PullRequestProviderError,
): string {
  if (!isProviderUnusable(error)) return error.detail;
  return unavailableRequirement(requirementOf, error) ?? error.detail;
}

/**
 * Whether a write may have changed the change request: a host can apply part of a write it then
 * rejects, while a refusal before any host call carries no provider error.
 */
function mayHaveWritten(exit: Exit.Exit<unknown, PullRequestError>): boolean {
  if (Exit.isSuccess(exit) || Cause.hasInterrupts(exit.cause)) return true;
  return Option.exists(Cause.findErrorOption(exit.cause), (error) =>
    isPullRequestProviderError(error.cause),
  );
}

const toStack = (stack: ProviderChangeRequestStack | null): PullRequestStack | null =>
  stack === null
    ? null
    : {
        id: stack.id,
        number: stack.number,
        url: stack.url,
        base: stack.base,
        layers: stack.layers.map((layer) => ({
          ...layer,
          number: layer.number,
          headBranch: layer.headBranch,
          state: layer.state,
        })),
      };

function toPullRequestErrorWith(
  requirementOf: UnavailableRequirementOf,
): (operation: string) => (error: PullRequestProviderError) => PullRequestError {
  return (operation) => (error) => {
    if (isProviderUnusable(error)) {
      const requirement = unavailableRequirement(requirementOf, error);
      return new PullRequestUnavailableError({
        reason: error.reason === "missing-tool" ? "cli-missing" : "cli-unauthenticated",
        provider: error.provider,
        ...(requirement === undefined ? {} : { requirement }),
        cause: error,
      });
    }
    return new PullRequestOperationError({
      operation,
      detail: error.detail,
      ...(error.reason === "not-found" ? { reason: "not-found" as const } : {}),
      cause: error,
    });
  };
}

function withRateLimitBackoff(
  api: PullRequestProviderApi,
  host: string,
  limits: SourceControlRateLimit.SourceControlRateLimit["Service"],
  options?: { readonly viewerAllowsPause: boolean },
): PullRequestProviderApi {
  const key = { provider: api.kind, host };
  const protect = <A>(
    operation: string,
    effect: Effect.Effect<A, PullRequestProviderError>,
    alwaysInteractive: boolean,
  ) =>
    SourceControlRateLimit.Interactive.pipe(
      Effect.map((callerInteractive) => alwaysInteractive || callerInteractive),
      Effect.flatMap((allowPaused) =>
        limits.check(key, allowPaused ? { allowPaused: true } : undefined).pipe(
          Effect.mapError(
            (error) =>
              new PullRequestProviderError({
                provider: api.kind,
                operation,
                reason: "rate-limited",
                detail: error.detail,
                retryAt: error.retryAt,
                cause: error,
              }),
          ),
          Effect.flatMap((lease) =>
            effect.pipe(
              Effect.provideService(SourceControlRateLimit.Interactive, allowPaused),
              Effect.tap(() => limits.recordSuccess({ ...key, lease })),
              Effect.tapError((error) =>
                error.reason === "rate-limited" && error.rateLimitResource === undefined
                  ? limits.recordRateLimit({
                      ...key,
                      lease,
                      ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
                    })
                  : Effect.void,
              ),
            ),
          ),
        ),
      ),
    );
  const wrap =
    <Args extends ReadonlyArray<unknown>, A>(
      operation: string,
      call: (...args: Args) => Effect.Effect<A, PullRequestProviderError>,
      alwaysInteractive = false,
    ) =>
    (...args: Args) =>
      protect(operation, call(...args), alwaysInteractive);
  const interactive = <Args extends ReadonlyArray<unknown>, A>(
    operation: string,
    call: (...args: Args) => Effect.Effect<A, PullRequestProviderError>,
  ) => wrap(operation, call, true);

  const wrapped = {
    kind: api.kind,
    capabilities: api.capabilities,
    ...(api.mergeMessageRewrite === undefined
      ? {}
      : { mergeMessageRewrite: api.mergeMessageRewrite }),
    ...(api.readersMayComment === undefined ? {} : { readersMayComment: api.readersMayComment }),
    ...(api.unavailableRequirement === undefined
      ? {}
      : { unavailableRequirement: api.unavailableRequirement }),
    ...(api.repositoryKey === undefined ? {} : { repositoryKey: api.repositoryKey }),
    ...(api.credentialScope === undefined ? {} : { credentialScope: api.credentialScope }),
    ...(api.servesHost === undefined ? {} : { servesHost: api.servesHost }),
    ...(api.readsPublicHostWithoutCheckout === undefined
      ? {}
      : { readsPublicHostWithoutCheckout: api.readsPublicHostWithoutCheckout }),
    ...(api.batchesReads === undefined ? {} : { batchesReads: api.batchesReads }),
    getViewer:
      options?.viewerAllowsPause === true
        ? interactive("getViewer", api.getViewer)
        : wrap("getViewer", api.getViewer),
    ...(api.getRoutingIdentity === undefined ? {} : { getRoutingIdentity: api.getRoutingIdentity }),
    ...(api.withVerifiedCredential === undefined
      ? {}
      : { withVerifiedCredential: api.withVerifiedCredential }),
    listChangeRequests: wrap("listChangeRequests", api.listChangeRequests),
    ...(api.listChangeRequestsAcross === undefined
      ? {}
      : {
          listChangeRequestsAcross: wrap("listChangeRequestsAcross", api.listChangeRequestsAcross),
        }),
    ...(api.forgetListedChangeRequests === undefined
      ? {}
      : { forgetListedChangeRequests: api.forgetListedChangeRequests }),
    ...(api.listChangeRequestStats === undefined
      ? {}
      : {
          listChangeRequestStats: wrap("listChangeRequestStats", api.listChangeRequestStats),
        }),
    getChangeRequest: wrap("getChangeRequest", api.getChangeRequest),
    ...(api.forgetChangeRequestReads === undefined
      ? {}
      : { forgetChangeRequestReads: api.forgetChangeRequestReads }),
    ...(api.getChangeRequestPreview === undefined
      ? {}
      : { getChangeRequestPreview: wrap("getChangeRequestPreview", api.getChangeRequestPreview) }),
    ...(api.getChangeRequestChecks === undefined
      ? {}
      : { getChangeRequestChecks: wrap("getChangeRequestChecks", api.getChangeRequestChecks) }),
    ...(api.getChangeRequestSummary === undefined
      ? {}
      : {
          getChangeRequestSummary: wrap("getChangeRequestSummary", api.getChangeRequestSummary),
        }),
    ...(api.getChangeRequestStack === undefined
      ? {}
      : { getChangeRequestStack: wrap("getChangeRequestStack", api.getChangeRequestStack) }),
    ...(api.linkChangeRequestStack === undefined
      ? {}
      : {
          linkChangeRequestStack: interactive("linkChangeRequestStack", api.linkChangeRequestStack),
        }),
    ...(api.getChangeRequestWatchFingerprint === undefined
      ? {}
      : {
          getChangeRequestWatchFingerprint: wrap(
            "getChangeRequestWatchFingerprint",
            api.getChangeRequestWatchFingerprint,
          ),
        }),
    // A long-lived feed, not a read: the quota guard would hold its lease for hours.
    ...(api.changeRequestEvents === undefined
      ? {}
      : { changeRequestEvents: api.changeRequestEvents }),
    getChangeRequestActivity: wrap("getChangeRequestActivity", api.getChangeRequestActivity),
    ...(api.getChangeRequestArtifacts === undefined
      ? {}
      : {
          getChangeRequestArtifacts: wrap(
            "getChangeRequestArtifacts",
            api.getChangeRequestArtifacts,
          ),
        }),
    ...(api.getReviewThreadComments === undefined
      ? {}
      : {
          getReviewThreadComments: wrap("getReviewThreadComments", api.getReviewThreadComments),
        }),
    // Not through `wrap`: nothing is sent, so there is no success to record.
    admitsRead: (input: ProviderRepositoryRef) =>
      limits.check(key).pipe(
        Effect.andThen(api.admitsRead?.(input) ?? Effect.succeed(true)),
        Effect.orElseSucceed(() => false),
      ),
    getViewerPermissions: interactive("getViewerPermissions", api.getViewerPermissions),
    getDiff: wrap("getDiff", api.getDiff),
    ...(api.getDiffFilePaths === undefined
      ? {}
      : { getDiffFilePaths: wrap("getDiffFilePaths", api.getDiffFilePaths) }),
    ...(api.getDiffFileContents === undefined
      ? {}
      : { getDiffFileContents: wrap("getDiffFileContents", api.getDiffFileContents) }),
    ...(api.getFilesViewed === undefined
      ? {}
      : { getFilesViewed: wrap("getFilesViewed", api.getFilesViewed) }),
    ...(api.getFileStats === undefined
      ? {}
      : { getFileStats: wrap("getFileStats", api.getFileStats) }),
    ...(api.setFilesViewed === undefined
      ? {}
      : { setFilesViewed: interactive("setFilesViewed", api.setFilesViewed) }),
    ...(api.getFileRevisions === undefined
      ? {}
      : { getFileRevisions: wrap("getFileRevisions", api.getFileRevisions) }),
    runAction: interactive("runAction", api.runAction),
    ...(api.getCheckLogs === undefined
      ? {}
      : { getCheckLogs: interactive("getCheckLogs", api.getCheckLogs) }),
    ...(api.rerunChecks === undefined
      ? {}
      : { rerunChecks: interactive("rerunChecks", api.rerunChecks) }),
    ...(api.updateChangeRequest === undefined
      ? {}
      : {
          updateChangeRequest: interactive("updateChangeRequest", api.updateChangeRequest),
        }),
    comment: interactive("comment", api.comment),
    ...(api.updateComment === undefined
      ? {}
      : { updateComment: interactive("updateComment", api.updateComment) }),
    submitReview: interactive("submitReview", api.submitReview),
    listReviewerCandidates: interactive("listReviewerCandidates", api.listReviewerCandidates),
    setReviewerRequest: interactive("setReviewerRequest", api.setReviewerRequest),
    ...(api.listLabelCandidates === undefined
      ? {}
      : { listLabelCandidates: interactive("listLabelCandidates", api.listLabelCandidates) }),
    ...(api.setLabels === undefined ? {} : { setLabels: interactive("setLabels", api.setLabels) }),
    ...(api.listRepositoryLabels === undefined
      ? {}
      : { listRepositoryLabels: interactive("listRepositoryLabels", api.listRepositoryLabels) }),
    ...(api.searchRepositoryAuthors === undefined
      ? {}
      : {
          searchRepositoryAuthors: interactive(
            "searchRepositoryAuthors",
            api.searchRepositoryAuthors,
          ),
        }),
    ...(api.searchRepositoryReferences === undefined
      ? {}
      : {
          searchRepositoryReferences: interactive(
            "searchRepositoryReferences",
            api.searchRepositoryReferences,
          ),
        }),
    replyToThread: interactive("replyToThread", api.replyToThread),
    setReaction: interactive("setReaction", api.setReaction),
    setThreadResolution: interactive("setThreadResolution", api.setThreadResolution),
  };
  // Optional provider methods must be forwarded too; returning the interface alone permits omissions.
  return wrapped satisfies PullRequestProviderApi &
    Record<Exclude<keyof PullRequestProviderApi, keyof typeof wrapped>, never>;
}

const FILTER_OPTIONS_LIMIT = 100;
let filterOptionKeyComparator: ((left: string, right: string) => number) | undefined;
const compareFilterOptionKeys = (left: string, right: string) =>
  (filterOptionKeyComparator ??= new Intl.Collator(undefined, { sensitivity: "base" }).compare)(
    left,
    right,
  );

/**
 * Exact matches first, then names that begin with the query, then the rest, so a short query
 * still puts the obvious answer at the top of a long list.
 */
function rankFilterOptions<A>(
  pages: ReadonlyArray<ProviderFilterOptionPage<A>>,
  input: {
    readonly query: string | undefined;
    readonly keyOf: (item: A) => string;
    readonly textsOf: (item: A) => ReadonlyArray<string | null>;
    /** Ties keep the hosts' order instead of sorting by key. */
    readonly hostOrder?: boolean;
  },
): { readonly items: ReadonlyArray<A>; readonly truncated: boolean } {
  const query = foldPullRequestCompletionSearch(input.query?.trim() ?? "");
  const unique = new Map<string, A>();
  for (const page of pages) {
    for (const item of page.items) {
      const key = input.keyOf(item).toLowerCase();
      if (!unique.has(key)) unique.set(key, item);
    }
  }
  const rank = (item: A) => {
    if (query.length === 0) return 0;
    const texts = input
      .textsOf(item)
      .flatMap((text) => (text ? [foldPullRequestCompletionSearch(text)] : []));
    if (texts.includes(query)) return 0;
    if (texts.some((text) => text.startsWith(query))) return 1;
    if (texts.some((text) => text.includes(query))) return 2;
    return null;
  };
  const ranked = [...unique.values()]
    .flatMap((item) => {
      const score = rank(item);
      return score === null ? [] : [{ item, score, key: input.keyOf(item) }];
    })
    .toSorted(
      (left, right) =>
        left.score - right.score ||
        (input.hostOrder === true ? 0 : compareFilterOptionKeys(left.key, right.key)),
    );
  return {
    items: ranked.slice(0, FILTER_OPTIONS_LIMIT).map(({ item }) => item),
    truncated: ranked.length > FILTER_OPTIONS_LIMIT || pages.some((page) => page.truncated),
  };
}

const remoteHostKey = (recognized: SourceControlProviderInfo, remoteUrl: string) =>
  `${recognized.baseUrl}\n${isSshRemoteUrl(remoteUrl) ? "ssh" : "web"}`;

/** An HTTP remote names its server's web host, port included. */
function httpRemoteHost(remoteUrl: string): string | null {
  try {
    const remote = new URL(remoteUrl);
    return remote.protocol === "http:" || remote.protocol === "https:"
      ? remote.host.toLowerCase()
      : null;
  } catch {
    return null;
  }
}

/** Whether `expected` names `head`: the full SHA, or a hex prefix of at least 7 characters. */
export const isHeadSha = (head: string, expected: string) => {
  const wanted = expected.toLowerCase();
  return /^[0-9a-f]{7,}$/.test(wanted) ? head.toLowerCase().startsWith(wanted) : head === expected;
};

// Capture before the provider read so a slow response keeps its original freshness through caches.
const observeRead = Effect.fnUntraced(function* <A, E, R>(read: Effect.Effect<A, E, R>) {
  const observedAt = yield* Clock.currentTimeMillis;
  return { value: yield* read, observedAt };
});

const make = Effect.gen(function* () {
  const mergedPullRequests = yield* PubSub.sliding<PullRequestMergeEvent>(64);
  const stateChanges = yield* PubSub.sliding<ThreadPullRequestKey>(64);
  const pullRequestRefreshEvents = yield* PubSub.sliding<PullRequestRefreshEvent>(64);
  let latestRefreshEvent: PullRequestRefreshEvent | null = null;
  let refreshSequence = 0;
  const random = yield* SecureRandom.SecureRandom;
  const refreshStreamId = yield* random.uuidV4();
  const refreshReference = (ref: PullRequestRef): PullRequestRef => ({
    projectId: ref.projectId,
    ...(ref.host === undefined ? {} : { host: ref.host }),
    repository: ref.repository,
    number: ref.number,
  });
  const emitRefresh = (scope?: PullRequestRefreshScope, reason?: PullRequestRefreshReason) =>
    Effect.suspend(() => {
      const event: PullRequestRefreshEvent = {
        revision: ++refreshSequence,
        streamId: refreshStreamId,
        ...(scope === undefined ? {} : { scope }),
        ...(reason === undefined ? {} : { reason }),
      };
      latestRefreshEvent = event;
      return PubSub.publish(pullRequestRefreshEvents, event).pipe(Effect.asVoid);
    });
  const subscribeRefreshEvents: Stream.Stream<PullRequestRefreshEvent> = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(pullRequestRefreshEvents);
      const initial = latestRefreshEvent;
      let lastRevision = initial?.revision ?? 0;
      const live = Stream.fromSubscription(subscription).pipe(
        Stream.filter((event) => event.revision > lastRevision),
        Stream.map((event) => {
          const missed = event.revision > lastRevision + 1;
          lastRevision = event.revision;
          return missed ? { revision: event.revision, streamId: refreshStreamId } : event;
        }),
      );
      return initial === null ? live : Stream.concat(Stream.make(initial), live);
    }),
  );
  const linkedThreadRefreshes = yield* SubscriptionRef.make(0);
  const registry = yield* PullRequestProviderRegistry.PullRequestProviderRegistry;
  const requirementOf: UnavailableRequirementOf = (kind) =>
    registry.loaded().find((provider) => provider.kind === kind)?.unavailableRequirement;
  const toPullRequestError = toPullRequestErrorWith(requirementOf);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const rateLimits = yield* SourceControlRateLimit.SourceControlRateLimit;
  const filesViewedStore = yield* PullRequestFilesViewed.PullRequestFilesViewedRepository;
  const readCache = yield* PullRequestReadCache.PullRequestReadCache;
  const clock = yield* Clock.Clock;

  /**
   * Where each project's remote is served from, by the remote's recognised base URL: a remote no
   * definition placed is identified by the hosting CLIs, and a host whose remotes may not name
   * its web server says which one does. One project per base URL and transport answers for all
   * of them.
   */
  const resolveRemoteHosts = Effect.fn("PullRequestService.resolveRemoteHosts")(function* (
    projects: ReadonlyArray<OrchestrationProjectShell>,
    filter: Pick<PullRequestListInput, "projectId" | "host">,
  ) {
    type Candidate = {
      readonly project: OrchestrationProjectShell;
      readonly context: SourceControlProviderContext;
    };
    const candidatesByKey = new Map<string, Candidate[]>();
    for (const project of projects) {
      if (filter.projectId !== undefined && project.id !== filter.projectId) continue;
      const identity = project.repositoryIdentity;
      if (
        !identity ||
        identity.provider === undefined ||
        sourceControlDefinitions.repositorySelector(identity) === null
      )
        continue;
      if (identity.provider !== "unknown") {
        const provider = yield* sourceControlProviders
          .get(identity.provider)
          .pipe(Effect.orElseSucceed(() => null));
        if (provider?.resolveRemoteWebHost === undefined) continue;
      }
      const host = sourceControlDefinitions.changeRequestHost(identity, "unknown");
      if (
        filter.host !== undefined &&
        host !== "unknown" &&
        host !== filter.host.toLowerCase() &&
        httpRemoteHost(identity.locator.remoteUrl) !== filter.host.toLowerCase() &&
        !isSshRemoteUrl(identity.locator.remoteUrl)
      ) {
        continue;
      }
      const { remoteName, remoteUrl } = identity.locator;
      const recognized = sourceControlDefinitions.recognizeRemote(remoteUrl);
      if (recognized === null) continue;
      const candidate = {
        project,
        context: {
          provider:
            identity.provider === "unknown"
              ? recognized
              : { ...recognized, kind: identity.provider },
          remoteName,
          remoteUrl,
          ...(filter.host !== undefined && isSshRemoteUrl(remoteUrl)
            ? { requestedHost: filter.host }
            : {}),
        },
      };
      const key = remoteHostKey(recognized, remoteUrl);
      const candidates = candidatesByKey.get(key);
      if (candidates === undefined) candidatesByKey.set(key, [candidate]);
      else candidates.push(candidate);
    }

    const resolveContext = (input: {
      readonly cwd: string;
      readonly context: SourceControlProviderContext;
    }) => sourceControlProviders.resolveHandle(input).pipe(Effect.map((handle) => handle.context));
    type RemoteHost = { readonly kind: SourceControlProviderKind; readonly host: string | null };
    const resolveCandidate = ({ project, context }: Candidate) =>
      (context.provider.kind === "unknown"
        ? resolveContext({ cwd: project.workspaceRoot, context }).pipe(
            Effect.map((resolved) =>
              resolved === null || resolved.provider.kind === "unknown"
                ? null
                : { context: resolved, discovered: true },
            ),
          )
        : Effect.succeed({ context, discovered: false })
      ).pipe(
        Effect.flatMap((found) =>
          found === null
            ? Effect.succeed(null)
            : sourceControlProviders.get(found.context.provider.kind).pipe(
                Effect.flatMap(
                  (provider) =>
                    provider.resolveRemoteWebHost?.({
                      cwd: project.workspaceRoot,
                      context: found.context,
                      // A remote discovery just placed is not looked up a second time.
                      resolveContext: found.discovered
                        ? () => Effect.succeed(found.context)
                        : resolveContext,
                    }) ?? Effect.succeed(null),
                ),
                Effect.orElseSucceed(() => null),
                Effect.map((host): RemoteHost => ({ kind: found.context.provider.kind, host })),
              ),
        ),
        Effect.orElseSucceed(() => null),
      );

    // An SSH remote whose web host one checkout could not name may be named by the next; a
    // kind found without a host still stands if none can.
    const resolveKey = Effect.fn("PullRequestService.resolveRemoteHost")(function* (
      candidates: ReadonlyArray<Candidate>,
    ) {
      let fallback: RemoteHost | null = null;
      for (const candidate of candidates) {
        const resolved = yield* resolveCandidate(candidate);
        if (resolved === null) continue;
        if (resolved.host !== null || !isSshRemoteUrl(candidate.context.remoteUrl)) {
          return resolved;
        }
        fallback ??= resolved;
      }
      return fallback;
    });

    return yield* Effect.forEach(
      candidatesByKey,
      ([key, candidates]) =>
        resolveKey(candidates).pipe(Effect.map((resolved) => [key, resolved] as const)),
      { concurrency: REPOSITORY_CONCURRENCY },
    ).pipe(Effect.map((resolved) => new Map(resolved)));
  });

  const listWorkspaceProjects = (
    filter: Pick<PullRequestListInput, "projectId" | "projectIds" | "host">,
  ): Effect.Effect<WorkspaceProjects, PullRequestError> =>
    Effect.flatMap(sharedProjectReads, (shared) => {
      if (shared === null || !shared.open) return readWorkspaceProjects(filter);
      const key = JSON.stringify([filter.projectId, filter.projectIds, filter.host]);
      const existing = shared.reads.get(key);
      if (existing !== undefined) return existing;
      return Effect.cached(
        readWorkspaceProjects(filter).pipe(
          // Drop a failed read before any waiter sees it, so the next lookup reads again.
          Effect.tapCause(() => Effect.sync(() => shared.reads.delete(key))),
        ),
      ).pipe(
        Effect.tap((read) => Effect.sync(() => shared.reads.set(key, read))),
        Effect.flatten,
      );
    });

  const withSharedProjectReads = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const shared = { open: true, reads: new Map() };
      return effect.pipe(
        Effect.provideService(sharedProjectReads, shared),
        Effect.ensuring(
          Effect.sync(() => {
            shared.open = false;
            shared.reads.clear();
          }),
        ),
      );
    });

  const WORKSPACE_REPO_INDEX_TTL_MS = 60_000;
  let fullWorkspaceRepoIndexObservedAt: number | null = null;
  let fullWorkspaceRepoIndexTopologyRevision: number | null = null;
  let fullWorkspaceProjectSignatures = new Map<ProjectId, string>();
  let lastObservedTopologyRevision: number | null = null;
  let indexedReposByProjectId = new Map<ProjectId, ReadonlyArray<IndexedProjectRepo>>();

  const projectTopologySignature = (project: OrchestrationProjectShell) =>
    JSON.stringify([
      project.id,
      project.workspaceRoot,
      (project.trackedFolders ?? []).map((folder) => folder.path).toSorted(),
    ]);

  const indexedRepoSignature = (repo: IndexedProjectRepo) =>
    JSON.stringify([repo.key, repo.host, repo.repository, repo.canonicalKey]);

  const sameIndexedRepos = (
    left: ReadonlyArray<IndexedProjectRepo>,
    right: ReadonlyArray<IndexedProjectRepo>,
  ) => {
    if (left.length !== right.length) return false;
    if (left.length === 0) return true;
    if (left.length === 1)
      return indexedRepoSignature(left[0]!) === indexedRepoSignature(right[0]!);
    const leftSorted = left.map(indexedRepoSignature).toSorted();
    const rightSorted = right.map(indexedRepoSignature).toSorted();
    return leftSorted.every((signature, index) => signature === rightSorted[index]);
  };

  const clearFullWorkspaceRepoIndex = () => {
    fullWorkspaceRepoIndexObservedAt = null;
    fullWorkspaceRepoIndexTopologyRevision = null;
    fullWorkspaceProjectSignatures = new Map();
    indexedReposByProjectId.clear();
  };

  const syncTopologyRevision = (currentRevision: number) => {
    if (lastObservedTopologyRevision !== null && currentRevision !== lastObservedTopologyRevision) {
      clearFullWorkspaceRepoIndex();
    }
    lastObservedTopologyRevision = currentRevision;
  };

  // Shares the enclosing refresh or mutation span.
  const isWorkspaceRepoIndexFresh = Effect.fnUntraced(function* () {
    const topologyRevision = yield* projects.topologyRevision;
    syncTopologyRevision(topologyRevision);
    if (
      fullWorkspaceRepoIndexObservedAt === null ||
      fullWorkspaceRepoIndexTopologyRevision === null
    ) {
      return false;
    }
    const now = yield* Clock.currentTimeMillis;
    if (
      topologyRevision !== fullWorkspaceRepoIndexTopologyRevision ||
      now < fullWorkspaceRepoIndexObservedAt ||
      now - fullWorkspaceRepoIndexObservedAt > WORKSPACE_REPO_INDEX_TTL_MS
    ) {
      clearFullWorkspaceRepoIndex();
      return false;
    }
    return true;
  });

  const withCredentialScope = (
    project: Omit<SupportedProject, "credentialScope">,
  ): Effect.Effect<SupportedProject> =>
    (
      project.api.credentialScope?.({ host: project.host, repository: project.repository }) ??
      Effect.succeed("")
    ).pipe(Effect.map((credentialScope) => ({ ...project, credentialScope })));

  const readWorkspaceProjects = Effect.fn("PullRequestService.readWorkspaceProjects")(function* (
    filter: Pick<PullRequestListInput, "projectId" | "projectIds" | "host">,
  ): Effect.fn.Return<WorkspaceProjects, PullRequestError> {
    const topologyBefore = yield* projects.topologyRevision;
    syncTopologyRevision(topologyBefore);
    const rawShells = yield* (
      filter.projectId === undefined
        ? projects.listShells(
            filter.projectIds === undefined ? undefined : { projectIds: filter.projectIds },
          )
        : projects.getShell(filter.projectId).pipe(Effect.map(Option.toArray))
    ).pipe(
      Effect.mapError(
        (error) =>
          new PullRequestOperationError({
            operation: "listProjects",
            detail: "The project list could not be read.",
            cause: error,
          }),
      ),
    );
    const withIdentities = yield* Effect.forEach(
      rawShells,
      (project) =>
        project.repositoryIdentity != null
          ? Effect.succeed(project)
          : repositoryIdentities.resolve(project.workspaceRoot).pipe(
              Effect.orElseSucceed(() => null),
              Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity })),
            ),
      { concurrency: REPOSITORY_CONCURRENCY },
    );
    // A multi-repository project's folder is usually not a repository itself: each tracked
    // repository stands in as the project, checked out at its own folder.
    const expanded = (yield* Effect.forEach(
      withIdentities,
      (project) =>
        Effect.forEach(
          project.trackedFolders ?? [],
          (folder) =>
            repositoryIdentities.resolve(folder.path).pipe(
              Effect.orElseSucceed(() => null),
              Effect.map((repositoryIdentity) =>
                repositoryIdentity === null
                  ? []
                  : [{ ...project, workspaceRoot: folder.path, repositoryIdentity }],
              ),
            ),
          { concurrency: REPOSITORY_CONCURRENCY },
        ).pipe(Effect.map((folders) => [project, ...folders.flat()])),
      { concurrency: REPOSITORY_CONCURRENCY },
    )).flat();
    const remoteHosts = yield* resolveRemoteHosts(expanded, filter);
    const supported: Array<Omit<SupportedProject, "credentialScope">> = [];
    const unimplemented = new Map<
      string,
      { kind: SourceControlProviderKind; projectCount: number }
    >();
    const viewerRoots = new Map<string, string[]>();
    const refinedProjectIdsByHost = new Map<string, ProjectId[]>();
    const projectIdsByRepoKey = new Map<string, ProjectId[]>();
    const reposByProjectId = new Map<ProjectId, Array<IndexedProjectRepo>>();
    const seen = new Set<string>();
    for (const project of expanded) {
      if (filter.projectId !== undefined && project.id !== filter.projectId) continue;
      if (filter.projectIds !== undefined && !filter.projectIds.includes(project.id)) continue;
      const identity = project.repositoryIdentity;
      let kind = identity?.provider;
      if (!identity || kind === undefined) continue;
      const recognized = sourceControlDefinitions.recognizeRemote(identity.locator.remoteUrl);
      const remote =
        recognized === null
          ? undefined
          : remoteHosts.get(remoteHostKey(recognized, identity.locator.remoteUrl));
      kind = remote?.kind ?? kind;
      // The host just found may name the repository apart from the remote's path.
      const repository = sourceControlDefinitions.repositorySelector({
        ...identity,
        provider: kind,
      });
      if (repository === null) continue;
      const host = remote?.host ?? sourceControlDefinitions.changeRequestHost(identity, kind);
      if (filter.host !== undefined && host !== filter.host.toLowerCase()) {
        continue;
      }
      if (host !== sourceControlDefinitions.changeRequestHost(identity, identity.provider)) {
        const projectIds = refinedProjectIdsByHost.get(host);
        if (projectIds === undefined) refinedProjectIdsByHost.set(host, [project.id]);
        else projectIds.push(project.id);
      }
      const registered = yield* registry.get(kind);
      const api = registered?.servesHost?.(host) === false ? null : registered;
      if (api !== null) {
        const roots = viewerRoots.get(host);
        if (roots === undefined) viewerRoots.set(host, [project.workspaceRoot]);
        else if (!roots.includes(project.workspaceRoot)) roots.push(project.workspaceRoot);
      }
      const repositoryKey = api?.repositoryKey?.({ canonicalKey: identity.canonicalKey }) ?? null;
      const canonicalKey =
        repositoryKey === null
          ? null
          : sourceControlDefinitions.canonicalRepositoryKey(repositoryKey.toLowerCase());
      const key = listCursorKey(host, repositoryKey ?? repository);
      if (api !== null) {
        const repoProjects = projectIdsByRepoKey.get(key);
        if (repoProjects === undefined) projectIdsByRepoKey.set(key, [project.id]);
        else if (!repoProjects.includes(project.id)) repoProjects.push(project.id);
        const projectRepos = reposByProjectId.get(project.id);
        const repoEntry: IndexedProjectRepo = { key, host, repository, canonicalKey };
        if (projectRepos === undefined) reposByProjectId.set(project.id, [repoEntry]);
        else if (!projectRepos.some((existing) => existing.key === key)) {
          projectRepos.push(repoEntry);
        }
      }
      if (seen.has(key)) continue;
      seen.add(key);
      if (api === null) {
        const counted = unimplemented.get(host);
        if (counted === undefined) unimplemented.set(host, { kind, projectCount: 1 });
        else counted.projectCount += 1;
        continue;
      }
      supported.push({
        cursorKey: key,
        project,
        api: withRateLimitBackoff(api, host, rateLimits),
        kind,
        repository,
        host,
        remote:
          repositoryKey ??
          sourceControlDefinitions.repositoryKeyFromRemote(`https://${host}/${repository}`),
        repositoryKey: canonicalKey,
      });
    }
    const topologyAfter = yield* projects.topologyRevision;
    syncTopologyRevision(topologyAfter);
    const topologyStable = topologyBefore === topologyAfter;
    const normalizedFilterHost = filter.host?.toLowerCase();
    const projectReposMatchIndex = (projectId: ProjectId) => {
      const indexed = indexedReposByProjectId.get(projectId) ?? [];
      const expected =
        normalizedFilterHost === undefined
          ? indexed
          : indexed.filter((repo) => repo.host.toLowerCase() === normalizedFilterHost);
      return sameIndexedRepos(expected, reposByProjectId.get(projectId) ?? []);
    };
    if (filter.projectId === undefined && filter.projectIds === undefined) {
      if (filter.host === undefined) {
        if (topologyStable) {
          const observedAt = yield* Clock.currentTimeMillis;
          indexedReposByProjectId = new Map(reposByProjectId);
          fullWorkspaceRepoIndexObservedAt = observedAt;
          fullWorkspaceRepoIndexTopologyRevision = topologyAfter;
          fullWorkspaceProjectSignatures = new Map(
            rawShells.map((project) => [project.id, projectTopologySignature(project)]),
          );
        } else {
          clearFullWorkspaceRepoIndex();
        }
      } else if (fullWorkspaceRepoIndexObservedAt !== null) {
        const sameTopology =
          rawShells.length === fullWorkspaceProjectSignatures.size &&
          rawShells.every(
            (project) =>
              fullWorkspaceProjectSignatures.get(project.id) === projectTopologySignature(project),
          );
        const sameRepos = rawShells.every((project) => projectReposMatchIndex(project.id));
        if (!topologyStable || !sameTopology || !sameRepos) {
          clearFullWorkspaceRepoIndex();
        }
      }
    } else if (fullWorkspaceRepoIndexObservedAt !== null) {
      const requestedIds =
        filter.projectId !== undefined ? [filter.projectId] : (filter.projectIds ?? []);
      const returnedIds = new Set(rawShells.map((project) => project.id));
      const topologyChanged =
        !topologyStable ||
        rawShells.some(
          (project) =>
            fullWorkspaceProjectSignatures.get(project.id) !== projectTopologySignature(project),
        ) ||
        requestedIds.some(
          (projectId) =>
            fullWorkspaceProjectSignatures.has(projectId) && !returnedIds.has(projectId),
        );
      const reposChanged = rawShells.some((project) => !projectReposMatchIndex(project.id));
      if (topologyChanged || reposChanged) {
        clearFullWorkspaceRepoIndex();
      }
    }
    return {
      projects: expanded,
      supported: yield* Effect.forEach(supported, withCredentialScope, {
        concurrency: REPOSITORY_CONCURRENCY,
      }),
      unimplemented,
      viewerRoots,
      refinedProjectIdsByHost,
      projectIdsByRepoKey,
      reposByProjectId,
    };
  });

  const scope = yield* Effect.scope;
  // Holds only repositories found behind a proxy, under both of their hosts. Oldest leave first.
  const otherHosts = new Map<string, string>();
  const otherHostKey = ({ host, repository }: Pick<ThreadPullRequestKey, "host" | "repository">) =>
    `${host}/${repository}`.toLowerCase();
  const knownOtherHost = (named: Pick<ThreadPullRequestKey, "host" | "repository">) =>
    otherHosts.get(otherHostKey(named)) ?? null;
  /**
   * The public host a repository's own pages are on, when it is not the one serving the API: a
   * GitHub proxy says github.com, while an Enterprise server names itself. Null for the latter.
   */
  const publicHosts = yield* Cache.makeWith(
    (key: string) => {
      const [kind, host, repository, cwd] = JSON.parse(key) as [
        SourceControlProviderKind,
        string,
        string,
        string,
      ];
      return sourceControlProviders.get(kind).pipe(
        Effect.flatMap((provider) => provider.getRepositoryCloneUrls({ cwd, repository, host })),
        Effect.map(({ url }) => {
          const named = URL.parse(url)?.host.toLowerCase();
          return named !== undefined &&
            named !== host &&
            sourceControlDefinitions.findByPublicHost(named)?.kind === kind
            ? named
            : null;
        }),
        Effect.tap((named) =>
          Effect.sync(() => {
            if (named === null) return;
            otherHosts.set(otherHostKey({ host, repository }), named);
            otherHosts.set(otherHostKey({ host: named, repository }), host);
            for (const oldest of otherHosts.keys()) {
              if (otherHosts.size <= PUBLIC_HOST_CACHE_CAPACITY) break;
              otherHosts.delete(oldest);
            }
          }),
        ),
        Effect.tapError((error) =>
          Effect.logWarning("could not read a repository's public address", {
            host,
            repository,
            error,
          }),
        ),
      );
    },
    {
      capacity: PUBLIC_HOST_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : PUBLIC_HOST_FAILURE_TTL),
    },
  );
  const publicHostCacheKey = (project: SupportedProject) =>
    JSON.stringify([project.kind, project.host, project.repository, project.project.workspaceRoot]);
  // Asked on the first pull request call that needs it, never while projects are only listed.
  const askPublicHost = (project: SupportedProject) =>
    Cache.get(publicHosts, publicHostCacheKey(project)).pipe(
      // The cache drops a lookup nobody awaits, and a slow proxy would then never be known.
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
      Effect.timeoutOrElse({
        duration: PUBLIC_HOST_WAIT,
        orElse: () =>
          Effect.fail(
            new SourceControlProviderError({
              provider: project.kind,
              operation: "getRepositoryCloneUrls",
              cwd: project.project.workspaceRoot,
              repository: project.repository,
              reason: "unreachable",
              detail: `${project.host} did not answer in time.`,
            }),
          ),
      }),
    );
  const mayBeProxy = (project: SupportedProject) => {
    const publicHost = sourceControlDefinitions.find(project.kind)?.publicHost ?? null;
    return (
      project.api.credentialScope !== undefined &&
      publicHost !== null &&
      publicHost !== project.host &&
      !isSshRemoteUrl(project.project.repositoryIdentity?.locator.remoteUrl ?? "")
    );
  };

  /** The project among `candidates` that is a proxy to `host`, if any. */
  const proxyTo = Effect.fn("PullRequestService.proxyTo")(function* (
    host: string,
    candidates: ReadonlyArray<SupportedProject>,
  ) {
    let unanswered: PullRequestOperationError | undefined;
    for (const candidate of candidates) {
      if (!mayBeProxy(candidate)) continue;
      const known = yield* Cache.getSuccess(publicHosts, publicHostCacheKey(candidate));
      if (Option.isSome(known) && known.value !== host) continue;
      // A server signed in to `host` reads it directly, whatever state the other server is in.
      const signedIn = yield* (
        candidate.api.credentialScope?.({
          host,
          repository: candidate.repository,
        }) ?? Effect.succeed("")
      );
      if (signedIn !== "") return undefined;
      const named = yield* askPublicHost(candidate).pipe(
        Effect.catch((error) => {
          // Reading `host` during a proxy's outage would report a missing credential, which callers
          // take as lasting. Any other failure is no sign of a proxy.
          if (error.reason !== undefined && TRANSIENT_LOOKUP_FAILURES.has(error.reason)) {
            unanswered ??= new PullRequestOperationError({
              operation: "resolveRepository",
              detail: `Could not ask ${candidate.host} whether it is a proxy to ${host}. Try again shortly.`,
              // Watches end after repeated failures unless this names one that passes.
              cause: new PullRequestProviderError({
                provider: candidate.kind,
                operation: "resolveRepository",
                reason: error.reason === "rate-limited" ? "rate-limited" : "failed",
                detail: error.detail,
                cause: error,
              }),
            });
          }
          return Effect.succeed(null);
        }),
      );
      if (named === host) return candidate;
    }
    return unanswered === undefined ? undefined : yield* unanswered;
  });

  // Azure derives organization from the checkout; require the matching repository.
  const requireProject = (ref: PullRequestRef): Effect.Effect<SupportedProject, PullRequestError> =>
    listWorkspaceProjects({ projectId: ref.projectId }).pipe(
      Effect.flatMap(({ supported }): Effect.Effect<SupportedProject, PullRequestError> => {
        const own = supported[0];
        const repository = ref.repository.trim();
        const host = ref.host?.trim().toLowerCase();
        const match = supported.find(
          (candidate) =>
            candidate.repository.toLowerCase() === repository.toLowerCase() &&
            (host === undefined || host === candidate.host),
        );
        if (match !== undefined) return Effect.succeed(match);
        if (host === undefined) {
          if (own === undefined) {
            return Effect.fail(new PullRequestUnavailableError({ reason: "provider-unsupported" }));
          }
          return Effect.fail(
            new PullRequestOperationError({
              operation: "resolveRepository",
              detail: "The change request does not belong to the selected project.",
            }),
          );
        }
        const publicKind = sourceControlDefinitions.findByPublicHost(host)?.kind;
        const sameNamed = supported.filter(
          (candidate) =>
            candidate.kind === publicKind &&
            candidate.repository.toLowerCase() === repository.toLowerCase(),
        );
        const referenceKey = `${host}/${repository}`.toLowerCase();
        const repositoryKey = sourceControlDefinitions.canonicalRepositoryKey(referenceKey);
        // A host that spells one repository several ways (Azure's SSH and legacy clone hosts)
        // can differ from the browser URL's host. Compare the complete repository identity
        // before narrowing those checkouts by host.
        const elsewhere = listWorkspaceProjects(
          sourceControlDefinitions.findByRepositoryKey(referenceKey) ? {} : { host },
        ).pipe(
          Effect.flatMap(({ supported }) => {
            const onHost = supported.filter((candidate) => candidate.host === host);
            const route =
              supported.find(
                (candidate) =>
                  candidate.repositoryKey !== null && candidate.repositoryKey === repositoryKey,
              ) ??
              onHost.find(
                (candidate) =>
                  candidate.repositoryKey === null &&
                  candidate.repository.toLowerCase() === repository.toLowerCase(),
              ) ??
              onHost.find((candidate) => candidate.repositoryKey === null);
            if (route === undefined) {
              return Effect.gen(function* () {
                const publicHost = sourceControlDefinitions.findByPublicHost(host);
                const api = publicHost === undefined ? null : yield* registry.get(publicHost.kind);
                if (publicHost !== undefined && api?.readsPublicHostWithoutCheckout) {
                  const selected = yield* projects.getShell(ref.projectId).pipe(
                    Effect.mapError(
                      (cause) =>
                        new PullRequestOperationError({
                          operation: "resolveRepository",
                          detail: "The selected project could not be read.",
                          cause,
                        }),
                    ),
                  );
                  if (Option.isSome(selected)) {
                    return yield* withCredentialScope({
                      cursorKey: listCursorKey(host, repository),
                      project: selected.value,
                      api: withRateLimitBackoff(api, host, rateLimits),
                      kind: publicHost.kind,
                      repository,
                      host,
                      remote: sourceControlDefinitions.repositoryKeyFromRemote(
                        `https://${host}/${repository}`,
                      ),
                      repositoryKey: null,
                    });
                  }
                }
                const owner =
                  publicHost ?? sourceControlDefinitions.findByRepositoryKey(referenceKey);
                const readable = owner === undefined ? null : yield* registry.get(owner.kind);
                if (
                  readable !== null &&
                  !readable.readsPublicHostWithoutCheckout &&
                  readable.servesHost?.(host) !== false
                ) {
                  // Without repository keys, any checkout on the host routes the read.
                  return yield* new PullRequestUnavailableError(
                    readable.repositoryKey === undefined
                      ? { reason: "repository-without-project", host }
                      : { reason: "repository-without-project", repository },
                  );
                }
                return yield* new PullRequestUnavailableError({ reason: "provider-unsupported" });
              });
            }
            return route.repositoryKey !== null ||
              route.repository.toLowerCase() === repository.toLowerCase()
              ? Effect.succeed(route)
              : withCredentialScope({
                  ...route,
                  repository,
                  remote: sourceControlDefinitions.repositoryKeyFromRemote(
                    `https://${host}/${repository}`,
                  ),
                });
          }),
        );
        return Effect.gen(function* () {
          return (yield* proxyTo(host, sameNamed)) ?? (yield* elsewhere);
        });
      }),
    );

  const resolveCanonicalRef = Effect.fn("PullRequestService.canonicalRef")(function* <
    I extends PullRequestRef,
  >(input: I) {
    const project = yield* requireProject(input);
    return {
      project,
      ref: {
        ...input,
        projectId: project.project.id,
        host: project.host,
        repository: project.repository,
      },
    };
  });

  const canonicalRef = <I extends PullRequestRef>(input: I) =>
    resolveCanonicalRef(input).pipe(Effect.map(({ ref }) => ref));

  // A failed read keeps the tools: their calls report the failure.
  const servesProject: PullRequestService["Service"]["servesProject"] = (projectId) =>
    listWorkspaceProjects({ projectId }).pipe(
      Effect.map(({ supported }) => supported.length > 0),
      Effect.orElseSucceed(() => true),
    );

  const addressedProject: PullRequestService["Service"]["addressedProject"] = (projectId) =>
    listWorkspaceProjects({ projectId }).pipe(
      Effect.map(({ projects, supported }) => {
        const root = projects.find((project) => project.id === projectId);
        // One of several tracked repositories is no default for a pull request named by number.
        const own = supported.find((candidate) => candidate.project === root);
        if (own === undefined) return root;
        const identity = own.project.repositoryIdentity;
        return identity == null || identity.provider === own.kind
          ? own.project
          : { ...own.project, repositoryIdentity: { ...identity, provider: own.kind } };
      }),
    );

  // Signing in to the public host does not change which repository this is, so it is not checked.
  const sharesRepository: PullRequestService["Service"]["sharesRepository"] = (
    projectId,
    named,
    otherHost,
  ) => {
    const isPublic = sourceControlDefinitions.findByPublicHost(named.host) !== undefined;
    if (isPublic === (sourceControlDefinitions.findByPublicHost(otherHost) !== undefined)) {
      return Effect.succeed(false);
    }
    const [publicHost, proxyHost] = isPublic ? [named.host, otherHost] : [otherHost, named.host];
    return listWorkspaceProjects({ projectId }).pipe(
      Effect.flatMap(({ supported }) => {
        const own = supported.find(
          (candidate) =>
            candidate.host === proxyHost &&
            candidate.repository.toLowerCase() === named.repository.toLowerCase(),
        );
        return own === undefined || !mayBeProxy(own) ? Effect.succeed(null) : askPublicHost(own);
      }),
      Effect.map((host) => host === publicHost),
      Effect.orElseSucceed(() => false),
    );
  };

  const changes: PullRequestService["Service"]["changes"] = (input) =>
    requireProject(input).pipe(
      Effect.map((project) =>
        project.api.changeRequestEvents === undefined
          ? Stream.empty
          : project.api.changeRequestEvents({
              cwd: project.project.workspaceRoot,
              repository: project.repository,
              host: project.host,
              number: input.number,
            }),
      ),
      Effect.orElseSucceed(() => Stream.empty),
    );

  // Access can change after page load; recheck every write.
  const viewerPermissionsOf = (
    project: SupportedProject,
    ref: PullRequestRef & { readonly threadId?: string },
    operation: string,
    includeUpdateBranch = false,
  ) =>
    project.api
      .getViewerPermissions({
        cwd: project.project.workspaceRoot,
        repository: project.repository,
        host: project.host,
        number: ref.number,
        includeUpdateBranch,
        ...(ref.threadId === undefined ? {} : { threadId: ref.threadId }),
      })
      .pipe(Effect.mapError(toPullRequestError(operation)));

  const decodeCursors = (
    cursors: PullRequestListInput["cursors"],
  ): Effect.Effect<ReadonlyMap<string, ListCursor | undefined> | null, PullRequestError> => {
    if (cursors === undefined) return Effect.succeed(null);
    const decoded = new Map<string, ListCursor | undefined>();
    for (const [key, raw] of Object.entries(cursors)) {
      const from = parseResumePoint(raw);
      const cursor = from?.cursor === undefined ? undefined : parseListCursor(from.cursor);
      if (from === null || cursor === null) {
        return Effect.fail(
          new PullRequestOperationError({
            operation: "list",
            detail: "The list could not be carried on from where it left off.",
          }),
        );
      }
      decoded.set(key, cursor);
    }
    return Effect.succeed(decoded);
  };

  type ResolvedViewer = {
    readonly host: string;
    /** The provider's `credentialScope`, empty for a provider with one account per host. */
    readonly scope: string;
    readonly kind: SourceControlProviderKind;
    readonly viewer: string | null;
    readonly error: PullRequestProviderError | null;
  };
  // Every grouping of repositories goes through this key: a group is read with one credential, so
  // it can share a viewer, a batched search and a line-count read without mixing two accounts.
  const credentialKey = (host: string, scope: string) => `${host}\n${scope}`;
  let viewersByHost = new Map<string, { readonly at: number; readonly result: ResolvedViewer }>();
  const viewerFlights = yield* Cache.makeWith(
    (key: string): Effect.Effect<ResolvedViewer> => {
      // Invalidation replaces the map so a late lookup can only write to the old one.
      const viewersAtStart = viewersByHost;
      const [host, kind, scope, repository, roots, allowPaused] = JSON.parse(key) as [
        string,
        SourceControlProviderKind,
        string,
        string | null,
        ReadonlyArray<string>,
        boolean,
      ];
      return registry.get(kind).pipe(
        Effect.flatMap((registered) => {
          if (registered === null) {
            return Effect.die(new Error(`Missing pull request provider: ${kind}`));
          }
          const api = withRateLimitBackoff(registered, host, rateLimits, {
            viewerAllowsPause: allowPaused,
          });
          return Effect.firstSuccessOf(
            roots.map((cwd) =>
              api.getViewer({ cwd, host, ...(repository === null ? {} : { repository }) }),
            ),
          ).pipe(
            Effect.map((viewer) => ({
              host,
              scope,
              kind,
              viewer: viewer as string | null,
              error: null as PullRequestProviderError | null,
            })),
            Effect.tap((result) =>
              Effect.map(Clock.currentTimeMillis, (at) =>
                viewersAtStart.set(credentialKey(host, scope), { at, result }),
              ),
            ),
            Effect.catch((error) =>
              Effect.succeed({
                host,
                scope,
                kind,
                viewer: null,
                error,
              }),
            ),
          );
        }),
      );
    },
    {
      capacity: VIEWER_CACHE_CAPACITY,
      // Share cold-page lookups briefly; keep failures retryable.
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value.error === null ? Duration.seconds(1) : Duration.zero,
    },
  );

  const resolveViewers = (
    projects: ReadonlyArray<SupportedProject>,
    viewerRoots: WorkspaceProjects["viewerRoots"],
    options?: { readonly allowPaused?: boolean; readonly requests?: Semaphore.Semaphore },
  ) =>
    Effect.forEach(
      [...new Set(projects.map((project) => credentialKey(project.host, project.credentialScope)))],
      (accountKey) =>
        Effect.flatMap(Clock.currentTimeMillis, (now): Effect.Effect<ResolvedViewer> => {
          const held = viewersByHost.get(accountKey);
          if (held !== undefined && now - held.at <= Duration.toMillis(VIEWER_CACHE_TTL)) {
            return Effect.succeed(held.result);
          }
          const forAccount = projects.filter(
            (project) => credentialKey(project.host, project.credentialScope) === accountKey,
          );
          const { host, api, credentialScope: scope } = forAccount[0]!;
          // Include deduplicated checkouts too; one unreadable worktree must not mark the whole host signed out.
          const roots =
            viewerRoots.get(host) ?? forAccount.map(({ project }) => project.workspaceRoot);
          // A scoped provider names the account of the repository it is asked about.
          const repository =
            scope === "" ? null : forAccount.map((project) => project.repository).toSorted()[0]!;
          const allowPaused = options?.allowPaused === true;
          const key = JSON.stringify([
            host,
            api.kind,
            scope,
            repository,
            [...new Set(roots)].sort(),
            allowPaused,
          ]);
          const lookup = Cache.get(viewerFlights, key);
          const read = options?.requests ? options.requests.withPermit(lookup) : lookup;
          if (allowPaused) return read;
          // Check pauses outside the shared lookup so background reads cannot spawn repeated failing CLIs and extend the pause.
          return rateLimits.check({ provider: api.kind, host }).pipe(
            Effect.andThen(read),
            Effect.catch((error) =>
              Effect.succeed<ResolvedViewer>({
                host,
                scope,
                kind: api.kind,
                viewer: null,
                error: new PullRequestProviderError({
                  provider: api.kind,
                  operation: "getViewer",
                  reason: "rate-limited",
                  detail: error.detail,
                  retryAt: error.retryAt,
                  cause: error,
                }),
              }),
            ),
          );
        }),
      { concurrency: REPOSITORY_CONCURRENCY },
    );

  const matchesRowFilters = (
    item: ProviderChangeRequest,
    filters: PullRequestListFilters | undefined,
    viewer: string,
  ): boolean => {
    if (filters === undefined) return true;
    const labels = new Set(item.labels.map((label) => label.name.trim().toLowerCase()));
    const holds = (label: string) => labels.has(label.trim().toLowerCase());
    return (
      (filters.draft === undefined || item.isDraft === (filters.draft === "only")) &&
      (filters.review === undefined ||
        item.reviewDecision === undefined ||
        (filters.review === "none"
          ? item.reviewDecision === null
          : item.reviewDecision === filters.review)) &&
      (filters.checks === undefined ||
        item.checksState === undefined ||
        item.checksState === filters.checks) &&
      (filters.labels === undefined || filters.labels.every((group) => group.some(holds))) &&
      (filters.excludedLabels === undefined || !filters.excludedLabels.some(holds)) &&
      (filters.author === undefined ||
        item.author?.login.toLowerCase() ===
          resolvePullRequestAuthorFilter(filters.author, viewer).toLowerCase())
    );
  };

  const toEntry = (input: {
    readonly project: SupportedProject;
    readonly item: ProviderChangeRequest;
    readonly viewer: string;
    readonly observedAt: number;
  }): PullRequestListEntry => {
    const viewer = input.viewer.toLowerCase();
    return {
      ...(input.item.stack === undefined ? {} : { stack: input.item.stack }),
      viewer: input.viewer,
      provider: input.project.api.kind,
      host: input.project.host,
      projectId: input.project.project.id,
      projectTitle: input.project.project.title,
      repository: input.project.repository,
      number: input.item.number,
      title: input.item.title,
      url: input.item.url,
      author: input.item.author,
      headBranch: input.item.headBranch,
      baseBranch: input.item.baseBranch,
      state: input.item.state,
      isDraft: input.item.isDraft,
      mergeability: input.item.mergeability,
      ...(input.item.rebaseRequired === undefined
        ? {}
        : { rebaseRequired: input.item.rebaseRequired }),
      additions: input.item.additions,
      deletions: input.item.deletions,
      createdAt: input.item.createdAt,
      updatedAt: input.item.updatedAt,
      observedAt: input.observedAt,
      ...(input.item.checksState === undefined || input.item.checksState === null
        ? {}
        : { checksState: input.item.checksState }),
      ...(input.item.visibility === undefined ? {} : { visibility: input.item.visibility }),
      viewerReviewRequested:
        input.item.author?.login.toLowerCase() !== viewer &&
        input.item.reviewRequestLogins.some((login) => login.toLowerCase() === viewer),
      labels: input.item.labels,
      ...(input.item.reviewDecision === undefined || input.item.reviewDecision === null
        ? {}
        : { reviewDecision: input.item.reviewDecision }),
    };
  };

  const listUncached: PullRequestService["Service"]["list"] = Effect.fn(
    "PullRequestService.listUncached",
  )(function* (input) {
    const involvement = input.involvement ?? "all";
    const epochAtStart = epochCounter;
    const continuation = yield* decodeCursors(input.cursors);
    const {
      supported: projects,
      unimplemented,
      viewerRoots,
      refinedProjectIdsByHost,
    } = yield* listWorkspaceProjects(input);
    const projectCounts = new Map<string, number>();
    for (const { host } of projects) {
      projectCounts.set(host, (projectCounts.get(host) ?? 0) + 1);
    }

    const selected =
      continuation === null
        ? projects
        : projects.filter(({ cursorKey }) => continuation.has(cursorKey));
    const accountOf = (project: SupportedProject) =>
      credentialKey(project.host, project.credentialScope);
    // A batch must release its permit before its fallback repositories can acquire theirs.
    const requests = yield* Semaphore.make(REPOSITORY_CONCURRENCY);
    const accounts = new Map<string, Effect.Effect<ResolvedViewer>>();
    for (const [key, group] of Map.groupBy(projects, accountOf)) {
      accounts.set(
        key,
        yield* Effect.cached(
          resolveViewers(group, viewerRoots, { requests }).pipe(Effect.map(([viewer]) => viewer!)),
        ),
      );
    }
    const limit = input.limit ?? DEFAULT_REPOSITORY_LIST_LIMIT;
    const cursorOf = (project: SupportedProject): ListCursor | undefined =>
      continuation?.get(project.cursorKey);

    const readSlice = (
      project: SupportedProject,
      cursor: ListCursor | undefined,
      viewer: string,
    ): Effect.Effect<RepositoryBatch> => {
      {
        const key = project.cursorKey;
        return project.api
          .listChangeRequests({
            cwd: project.project.workspaceRoot,
            repository: project.repository,
            host: project.host,
            state: input.state,
            involvement,
            viewer,
            limit,
            query: input.query,
            filters: input.filters,
            brief: input.brief,
            ...(cursor === undefined
              ? {}
              : {
                  cursor: {
                    updatedBefore: cursor.updatedBefore,
                    delivered: cursor.delivered,
                    seenAt: cursor.seenAt,
                    resumeAfter: cursor.resumeAfter,
                  },
                }),
          })
          .pipe(
            observeRead,
            requests.withPermit,
            Effect.map(({ value: page, observedAt }): RepositoryBatch => {
              // The boundary instant was asked for inclusively, so the rows already sent at it
              // come back with the slice. Dropping them here rather than asking for strictly
              // older is what keeps their neighbours at the same instant from being skipped.
              const items =
                cursor === undefined
                  ? page.items
                  : page.items.filter(
                      (item) =>
                        item.updatedAt !== cursor.updatedBefore ||
                        !cursor.seenAt.includes(item.number),
                    );
              return {
                key,
                entries: items
                  .filter((item) => matchesRowFilters(item, input.filters, viewer))
                  .map((item) => toEntry({ project, item, viewer, observedAt })),
                errors: [],
                truncated: page.truncated,
                thinned: page.thinned,
                nextCursor:
                  page.continues && page.truncated
                    ? nextListCursor(
                        cursor,
                        page.items,
                        items,
                        page.cursorAdvance,
                        page.resumeAfter,
                        page.thinned,
                      )
                    : null,
              };
            }),
            Effect.catch((error): Effect.Effect<RepositoryBatch> =>
              Effect.succeed({
                key,
                entries: [],
                errors: [
                  {
                    projectId: project.project.id,
                    projectTitle: project.project.title,
                    message: repositoryReadError(project.repository, error),
                    ...(error.reason === "failed" ? {} : { reason: error.reason }),
                  },
                ],
                // A continuation keeps its cursor so the next load retries the slice that failed.
                truncated: input.cursors?.[key] !== undefined,
                nextCursor: input.cursors?.[key] ?? null,
              }),
            ),
          );
      }
    };

    // Filters a host cannot apply thin out the slices it hands over, so a repository keeps
    // reading until it has a page's worth or runs out. The reads are bounded: a filter that
    // matches nothing would otherwise walk the repository's whole history in one request.
    const readRepository = (
      project: SupportedProject,
      viewer: string,
    ): Effect.Effect<RepositoryBatch> => {
      const fill = (batch: RepositoryBatch, reads: number): Effect.Effect<RepositoryBatch> => {
        const cursor = batch.nextCursor === null ? null : parseListCursor(batch.nextCursor);
        if (
          (input.filters === undefined && batch.thinned !== true) ||
          cursor === null ||
          batch.errors.length > 0 ||
          batch.entries.length >= limit ||
          reads >= FILTERED_LIST_READS
        ) {
          return Effect.succeed(batch);
        }
        return readSlice(project, cursor, viewer).pipe(
          Effect.flatMap((next) =>
            // A slice that failed keeps the cursor before it, so the reader can try again.
            next.errors.length > 0
              ? Effect.succeed({ ...batch, errors: next.errors, refillFailed: true })
              : fill({ ...next, entries: [...batch.entries, ...next.entries] }, reads + 1),
          ),
        );
      };
      return readSlice(project, cursorOf(project), viewer).pipe(
        Effect.flatMap((batch) => fill(batch, 1)),
      );
    };

    const readTogether = (
      chunk: ReadonlyArray<SupportedProject>,
      viewer: string,
    ): Effect.Effect<ReadonlyArray<RepositoryBatch>> => {
      const first = chunk[0]!;
      const readAcross = first.api.listChangeRequestsAcross;
      const separately = () =>
        Effect.forEach(chunk, (project) => readRepository(project, viewer), {
          concurrency: REPOSITORY_CONCURRENCY,
        });
      if (readAcross === undefined) return separately();

      const cursor = cursorOf(first);
      return readAcross({
        cwd: first.project.workspaceRoot,
        host: first.host,
        repositories: chunk.map((project) => project.repository),
        state: input.state,
        involvement,
        viewer,
        limit,
        query: input.query,
        filters: input.filters,
        brief: input.brief,
        ...(cursor === undefined
          ? {}
          : {
              cursor: {
                updatedBefore: cursor.updatedBefore,
                delivered: cursor.delivered,
                seenAt: chunk.flatMap((project) =>
                  (cursorOf(project)?.seenAt ?? []).map((number) => ({
                    repository: project.repository,
                    number,
                  })),
                ),
              },
            }),
      }).pipe(
        observeRead,
        requests.withPermit,
        Effect.flatMap(({ value: page, observedAt }) => {
          const rows = new Map<string, Array<ProviderChangeRequest>>();
          for (const item of page.items) {
            const key = item.repository.trim().toLowerCase();
            const held = rows.get(key);
            if (held === undefined) rows.set(key, [item]);
            else held.push(item);
          }
          const unresolved = new Set(
            (page.unresolved ?? []).map((repository) => repository.trim().toLowerCase()),
          );
          const boundary = page.items.reduce<string | null>(
            (oldest, item) =>
              oldest === null || item.updatedAt < oldest ? item.updatedAt : oldest,
            null,
          );
          return Effect.forEach(
            chunk,
            (project): Effect.Effect<RepositoryBatch> => {
              const key = project.repository.trim().toLowerCase();
              const fetched = rows.get(key) ?? [];
              if (fetched.length === 0 && unresolved.has(key))
                return readRepository(project, viewer);
              const cursorHere = cursorOf(project);
              const items =
                cursorHere === undefined
                  ? fetched
                  : fetched.filter(
                      (item) =>
                        item.updatedAt !== cursorHere.updatedBefore ||
                        !cursorHere.seenAt.includes(item.number),
                    );
              return Effect.succeed({
                key: project.cursorKey,
                entries: items
                  .filter((item) => matchesRowFilters(item, input.filters, viewer))
                  .map((item) => toEntry({ project, item, viewer, observedAt })),
                errors: [],
                truncated: page.truncated,
                nextCursor:
                  page.truncated && boundary !== null
                    ? listCursorAt(cursorHere, boundary, fetched, items.length)
                    : null,
              });
            },
            { concurrency: REPOSITORY_CONCURRENCY },
          );
        }),
        Effect.catch(separately),
      );
    };

    const together = new Map<string, Array<SupportedProject>>();
    const separate: Array<SupportedProject> = [];
    for (const project of selected) {
      if (project.api.listChangeRequestsAcross === undefined) {
        separate.push(project);
        continue;
      }
      const key = `${credentialKey(project.host, project.credentialScope)}\n${cursorOf(project)?.updatedBefore ?? ""}`;
      const group = together.get(key);
      if (group === undefined) together.set(key, [project]);
      else group.push(project);
    }
    const chunks = separate.map((project) => [project]);
    for (const group of together.values()) {
      for (let start = 0; start < group.length; start += REPOSITORY_SEARCH_CHUNK) {
        chunks.push(group.slice(start, start + REPOSITORY_SEARCH_CHUNK));
      }
    }
    // Account lookups and searches share the same limit. A search waits only for its own viewer.
    const reads = chunks.map((chunk) =>
      accounts
        .get(accountOf(chunk[0]!))!
        .pipe(
          Effect.flatMap(({ viewer }) =>
            viewer === null ? Effect.succeed([]) : readTogether(chunk, viewer),
          ),
        ),
    );
    const results = yield* Effect.all([...accounts.values(), ...reads], {
      concurrency: REPOSITORY_CONCURRENCY,
    });
    const viewerResults: ResolvedViewer[] = [];
    const batches: RepositoryBatch[] = [];
    for (const result of results) {
      if ("viewer" in result) viewerResults.push(result);
      else batches.push(...result);
    }
    const viewerByAccount = new Map<string, string>();
    // The first account read on each host, for a client that predates rows carrying their own
    // viewer. Rows read as another account on the host name theirs.
    const viewers: Record<string, string> = {};
    for (const result of viewerResults) {
      if (result.viewer === null) continue;
      viewerByAccount.set(credentialKey(result.host, result.scope), result.viewer);
      viewers[result.host] ??= result.viewer;
    }
    const viewerFor = (project: SupportedProject): string | undefined =>
      viewerByAccount.get(credentialKey(project.host, project.credentialScope));
    const viewerErrorFor = (project: SupportedProject) =>
      viewerResults.find(
        (result) =>
          credentialKey(result.host, result.scope) ===
          credentialKey(project.host, project.credentialScope),
      )?.error;

    const providers: ReadonlyArray<PullRequestProviderSummary> = [
      ...[...new Set(viewerResults.map((result) => result.host))].map((host) => {
        const forHost = viewerResults.filter((result) => result.host === host);
        const configured = forHost.some((result) => result.viewer !== null);
        const error = configured
          ? null
          : (forHost.find((result) => result.error !== null)?.error ?? null);
        const capabilities = projects.find((project) => project.host === host)?.api.capabilities;
        return {
          host,
          kind: forHost[0]!.kind,
          searchesOnHost: capabilities?.search ?? false,
          actions: capabilities?.actions ?? [],
          projectCount: projectCounts.get(host) ?? 1,
          projectIds: refinedProjectIdsByHost.get(host),
          configured,
          detail: error === null ? null : providerDetail(requirementOf, error),
        };
      }),
      ...[...unimplemented].map(([host, { kind, projectCount }]) => ({
        host,
        kind,
        searchesOnHost: false,
        actions: [],
        projectCount,
        projectIds: refinedProjectIdsByHost.get(host),
        configured: false,
        detail: "This host cannot be browsed here yet.",
      })),
    ];

    const readable = selected.filter((project) => viewerFor(project) !== undefined);
    const unreadable = selected
      .filter((project) => viewerFor(project) === undefined)
      .map((project) => ({
        projectId: project.project.id,
        projectTitle: project.project.title,
        message: repositoryReadError(project.repository, viewerErrorFor(project)),
      }));
    if (readable.length === 0) {
      const listResult: PullRequestListResult = {
        viewers: viewers as PullRequestListResult["viewers"],
        providers,
        entries: [],
        errors: unreadable,
        truncated: false,
        nextCursors: {},
      };
      const errors = viewerResults.flatMap((result) =>
        result.error === null ||
        !selected.some(
          (project) =>
            credentialKey(project.host, project.credentialScope) ===
            credentialKey(result.host, result.scope),
        )
          ? []
          : [result.error],
      );
      const blocking = errors.find(isProviderUnusable) ?? errors[0];
      if (blocking) {
        // Preserve failure/retry semantics while letting clients try another server for these hosts.
        const error = toPullRequestError("list")(blocking);
        return yield* error._tag === "PullRequestUnavailableError"
          ? new PullRequestUnavailableError({ ...error, listResult })
          : new PullRequestOperationError({ ...error, listResult });
      }
      return listResult;
    }

    const nextCursors: Record<string, string> = {};
    // A repository whose host could not be read this time is retried from where it stopped.
    for (const project of selected) {
      const cursor = input.cursors?.[project.cursorKey];
      if (viewerFor(project) === undefined && cursor !== undefined) {
        nextCursors[project.cursorKey] = cursor;
      }
    }
    for (const batch of batches) {
      if (batch.errors.length > 0 && !batch.refillFailed && batch.nextCursor !== null) {
        nextCursors[batch.key] = batch.nextCursor;
      }
    }
    const merged = mergeListSlices(
      batches
        // A failed refill still has the rows read before it.
        .filter((batch) => batch.errors.length === 0 || batch.refillFailed)
        .map((batch) => ({
          key: batch.key,
          from: parseResumePoint(input.cursors?.[batch.key])!,
          rows: batch.entries,
          nextCursor: batch.nextCursor,
        })),
      {
        limit: input.cutToLimit === true ? limit : undefined,
        idOf: (entry) => String(entry.number),
        compare: (left, right) => right.updatedAt.localeCompare(left.updatedAt),
      },
    );
    const entries = merged.rows;
    Object.assign(nextCursors, merged.nextCursors);
    // Hover cards on listed rows read from here. A pinned account or a mid-read refresh is another
    // scope; half the cache stays free for previews read directly.
    if ((yield* routingCredential) === null && epochCounter === epochAtStart) {
      const seeds = entries
        .slice(0, DETAIL_CACHE_CAPACITY / 2)
        .map((entry) => {
          // Reads of a repository with its own account are cached under that account.
          const scope =
            projects.find(
              (project) =>
                project.project.id === entry.projectId &&
                project.host === entry.host.toLowerCase() &&
                project.repository.toLowerCase() === entry.repository.toLowerCase(),
            )?.credentialScope ?? "";
          return [
            refCacheKey(scope === "" ? entry : { ...entry, [credentialNamespace]: scope }),
            previewFields(entry),
          ] as const;
        })
        .toReversed();
      for (const [key, value] of seeds) {
        if (!(yield* Cache.has(previewCache, key))) yield* Cache.set(previewCache, key, value);
      }
    }

    return {
      viewers: viewers as PullRequestListResult["viewers"],
      providers,
      entries,
      errors: [...unreadable, ...batches.flatMap((batch) => batch.errors)],
      truncated:
        batches.some((batch) => batch.truncated) ||
        merged.ended.length > 0 ||
        Object.keys(nextCursors).length > 0,
      nextCursors,
      ...(batches.some((batch) => batch.refillFailed) ? { [refillFailed]: true } : {}),
      ...(merged.ended.length === 0
        ? {}
        : {
            ended: selected.flatMap((project) =>
              merged.ended.includes(project.cursorKey)
                ? [{ host: project.host, repository: project.repository }]
                : [],
            ),
          }),
    };
  });

  const viewerOf = (project: SupportedProject): Effect.Effect<string | null> =>
    routingCredential.pipe(
      Effect.flatMap((credential) =>
        credential !== null
          ? Effect.succeed(credential.viewer)
          : resolveViewers([project], new Map()).pipe(
              Effect.map(([resolved]) => resolved?.viewer ?? null),
            ),
      ),
    );

  const routingIdentity: PullRequestService["Service"]["routingIdentity"] = Effect.fn(
    "PullRequestService.routingIdentity",
  )(function* (input) {
    const host = input.host.toLowerCase();
    const { supported } = yield* listWorkspaceProjects({ host });
    const project = supported.find((candidate) => candidate.api.getRoutingIdentity !== undefined);
    const api = project === undefined ? null : yield* registry.get(project.api.kind);
    if (project === undefined || api?.getRoutingIdentity === undefined) {
      return yield* new PullRequestUnavailableError({ reason: "provider-unsupported" });
    }
    // The repository names whose account to verify, where a host has one per owner. An older
    // client leaves it out and is answered for the host's own account, which is what it compares.
    const repository = input.repository?.trim();
    const identity = yield* api
      .getRoutingIdentity({
        cwd: project.project.workspaceRoot,
        host,
        ...(repository ? { repository } : {}),
      })
      .pipe(Effect.mapError(toPullRequestError("routeIdentity")));
    return { ...identity, host, provider: api.kind };
  });

  const withRoutingCredential: PullRequestService["Service"]["withRoutingCredential"] = Effect.fn(
    "PullRequestService.withRoutingCredential",
  )(function* (input, operation) {
    if (input.expectedAccountId === undefined) return yield* operation;
    const rejected = () =>
      new PullRequestOperationError({
        operation: "routeIdentity",
        detail: "The signed-in account could not be verified before starting the operation.",
      });
    const project = yield* requireProject(input).pipe(Effect.mapError(rejected));
    const api = yield* registry.get(project.api.kind);
    if (
      api?.withVerifiedCredential === undefined ||
      input.host?.toLowerCase() !== project.host.toLowerCase()
    ) {
      return yield* rejected();
    }
    const result = yield* api
      .withVerifiedCredential(
        { cwd: project.project.workspaceRoot, host: project.host, repository: project.repository },
        (identity) =>
          identity.accountId === input.expectedAccountId
            ? operation.pipe(Effect.provideService(routingCredential, identity), Effect.result)
            : Effect.fail(rejected()),
      )
      .pipe(Effect.catchTags({ PullRequestProviderError: () => Effect.fail(rejected()) }));
    return yield* Effect.fromResult(result);
  });

  const routing = Effect.fn("PullRequestService.routing")(function* (input: PullRequestRef) {
    const project = yield* requireProject(input);
    const api = yield* registry.get(project.api.kind);
    if (api?.getRoutingIdentity === undefined) {
      return yield* new PullRequestUnavailableError({ reason: "provider-unsupported" });
    }
    const identity = yield* api
      .getRoutingIdentity({
        cwd: project.project.workspaceRoot,
        host: project.host,
        repository: project.repository,
      })
      .pipe(Effect.mapError(toPullRequestError("routeIdentity")));
    if (!identity.viewer.trim() || !identity.accountId.trim()) {
      return yield* new PullRequestOperationError({
        operation: "routeIdentity",
        detail: "The signed-in account could not be verified.",
      });
    }
    return {
      host: project.host,
      provider: project.api.kind,
      ...identity,
      projectTitle: project.project.title,
      workspaceRoot: project.project.workspaceRoot,
    };
  });

  const toSummary = (
    project: SupportedProject,
    changeRequest: ProviderChangeRequestSummary | ProviderChangeRequestDetail,
    observedAt: number,
    reply = false,
  ): PullRequestSummary => ({
    provider: project.api.kind,
    projectId: project.project.id,
    repository: project.repository,
    number: changeRequest.number,
    title: changeRequest.title,
    url: changeRequest.url,
    state: changeRequest.state,
    headBranch: changeRequest.headBranch,
    baseBranch: changeRequest.baseBranch,
    // An action reply may not carry these, and null would erase a time a client already holds.
    ...(changeRequest.closedAt === undefined && reply
      ? {}
      : { closedAt: changeRequest.closedAt ?? null }),
    ...(changeRequest.mergedAt === undefined && reply
      ? {}
      : { mergedAt: changeRequest.mergedAt ?? null }),
    updatedAt: changeRequest.updatedAt,
    observedAt,
    ...(changeRequest.isDraft === undefined ? {} : { isDraft: changeRequest.isDraft }),
    ...(changeRequest.author === undefined ? {} : { author: changeRequest.author }),
    ...(changeRequest.additions === undefined ? {} : { additions: changeRequest.additions }),
    ...(changeRequest.deletions === undefined ? {} : { deletions: changeRequest.deletions }),
    ...(changeRequest.changedFiles === undefined
      ? {}
      : { changedFiles: changeRequest.changedFiles }),
    ...(changeRequest.reviewDecision === undefined
      ? {}
      : { reviewDecision: changeRequest.reviewDecision }),
    ...(changeRequest.checksState === undefined ? {} : { checksState: changeRequest.checksState }),
    ...(changeRequest.mergeability === undefined
      ? {}
      : { mergeability: changeRequest.mergeability }),
    ...(changeRequest.rebaseRequired === undefined
      ? {}
      : { rebaseRequired: changeRequest.rebaseRequired }),
    ...(changeRequest.stack === undefined ? {} : { stack: changeRequest.stack }),
    ...(changeRequest.headSha?.trim() ? { headSha: changeRequest.headSha.trim() } : {}),
    ...(changeRequest.autoMergeEnabled === undefined
      ? {}
      : { autoMergeEnabled: changeRequest.autoMergeEnabled }),
    ...(changeRequest.autoMergeMethod === undefined
      ? {}
      : { autoMergeMethod: changeRequest.autoMergeMethod }),
    ...(changeRequest.mergeQueue === undefined ? {} : { mergeQueue: changeRequest.mergeQueue }),
  });

  const summaryUncached: PullRequestService["Service"]["summary"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) => {
        const providerInput = {
          cwd: project.project.workspaceRoot,
          repository: project.repository,
          host: project.host,
          number: input.number,
        };
        const read: Effect.Effect<
          ProviderChangeRequestSummary | ProviderChangeRequestDetail,
          PullRequestProviderError
        > =
          project.api.getChangeRequestSummary === undefined
            ? project.api.getChangeRequest(providerInput)
            : project.api.getChangeRequestSummary(providerInput);
        return read.pipe(
          Effect.mapError(toPullRequestError("summary")),
          observeRead,
          Effect.map(({ value, observedAt }) => toSummary(project, value, observedAt)),
        );
      }),
    );

  const stackUncached: PullRequestService["Service"]["stack"] = (input, options) =>
    requireProject(input).pipe(
      Effect.flatMap((project) => {
        const read = project.api.getChangeRequestStack;
        if (read === undefined) return Effect.succeed(null);
        return read({
          cwd: project.project.workspaceRoot,
          repository: project.repository,
          host: project.host,
          number: input.number,
          includeDetails: options?.includeDetails !== false,
        }).pipe(Effect.mapError(toPullRequestError("stack")), Effect.map(toStack));
      }),
    );

  const linkStack: PullRequestService["Service"]["linkStack"] = Effect.fn(
    "PullRequestService.linkStack",
  )(function* (input) {
    const { project, ref } = yield* resolveCanonicalRef(input);
    const link = project.api.linkChangeRequestStack;
    // Hosts without a link step stack a PR on another's head branch themselves.
    if (link === undefined) return yield* stackUncached(ref);
    const stack = yield* link({
      cwd: project.project.workspaceRoot,
      repository: project.repository,
      host: project.host,
      number: ref.number,
    }).pipe(Effect.mapError(toPullRequestError("linkStack")), Effect.map(toStack));
    // Every layer's cached stack read is now stale, not just this one's.
    for (const layer of stack?.layers ?? [])
      yield* invalidateRefAndEmit({ ...ref, number: layer.number }, "mutation", {
        project,
        bumpListings: true,
      });
    return stack;
  });

  const detailUncached: PullRequestService["Service"]["detail"] = (input) =>
    requireProject(input).pipe(
      // This read's answer is held for the detail TTL, so it has to be the host's: a provider's
      // own copy can be nearly as old again, kept warm by the checks reads that share it.
      Effect.tap(
        (project) =>
          project.api.forgetChangeRequestReads?.({
            repository: project.repository,
            number: input.number,
          }) ?? Effect.void,
      ),
      Effect.flatMap((project) =>
        Effect.all(
          [
            project.api
              .getChangeRequest({
                cwd: project.project.workspaceRoot,
                repository: project.repository,
                host: project.host,
                number: input.number,
              })
              .pipe(Effect.mapError(toPullRequestError("detail")), observeRead),
            viewerOf(project),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([{ value: changeRequest, observedAt }, viewer]): PullRequestDetail => ({
            provider: project.api.kind,
            capabilities: project.api.capabilities,
            projectId: project.project.id,
            projectTitle: project.project.title,
            workspaceRoot: project.project.workspaceRoot,
            repository: project.repository,
            number: changeRequest.number,
            title: changeRequest.title,
            body: changeRequest.body,
            url: changeRequest.url,
            author: changeRequest.author,
            state: changeRequest.state,
            isDraft: changeRequest.isDraft,
            mergeability: changeRequest.mergeability,
            ...(changeRequest.rebaseRequired === undefined
              ? {}
              : { rebaseRequired: changeRequest.rebaseRequired }),
            additions: changeRequest.additions,
            deletions: changeRequest.deletions,
            changedFiles: changeRequest.changedFiles,
            headBranch: changeRequest.headBranch,
            ...(changeRequest.headRepositoryNameWithOwner === undefined
              ? {}
              : { headRepositoryNameWithOwner: changeRequest.headRepositoryNameWithOwner }),
            ...(changeRequest.headSha ? { headSha: changeRequest.headSha } : {}),
            baseBranch: changeRequest.baseBranch,
            createdAt: changeRequest.createdAt,
            updatedAt: changeRequest.updatedAt,
            observedAt,
            mergedAt: changeRequest.mergedAt,
            ...(changeRequest.mergeCommitSha
              ? { mergeCommitSha: changeRequest.mergeCommitSha }
              : {}),
            ...(changeRequest.mergedBy ? { mergedBy: changeRequest.mergedBy } : {}),
            closedAt: changeRequest.closedAt,
            reviewers: changeRequest.reviewers,
            labels: changeRequest.labels,
            checks: changeRequest.checks.map(({ nativeId: _, ...check }) => check),
            mergeCapabilities: changeRequest.mergeCapabilities,
            viewerPermissions: changeRequest.viewerPermissions,
            ...(viewer === null || viewer.trim().length === 0 ? {} : { viewer }),
            ...(changeRequest.baseComparison === undefined
              ? {}
              : { baseComparison: changeRequest.baseComparison }),
            ...(changeRequest.behindBy === undefined ? {} : { behindBy: changeRequest.behindBy }),
            ...(changeRequest.autoMergeEnabled === undefined
              ? {}
              : { autoMergeEnabled: changeRequest.autoMergeEnabled }),
            ...(changeRequest.autoMergeMethod === undefined
              ? {}
              : { autoMergeMethod: changeRequest.autoMergeMethod }),
            ...(changeRequest.mergeQueue === undefined
              ? {}
              : { mergeQueue: changeRequest.mergeQueue }),
            ...(changeRequest.maintainerCanModify === undefined
              ? {}
              : { maintainerCanModify: changeRequest.maintainerCanModify }),
            ...(changeRequest.workflowApprovalsRequired === undefined
              ? {}
              : { workflowApprovalsRequired: changeRequest.workflowApprovalsRequired }),
            ...(changeRequest.mergeQueueRemoval === undefined
              ? {}
              : { mergeQueueRemoval: changeRequest.mergeQueueRemoval }),
            ...(changeRequest.reviewDecision === undefined
              ? {}
              : { reviewDecision: changeRequest.reviewDecision }),
            ...(changeRequest.visibility === undefined
              ? {}
              : { visibility: changeRequest.visibility }),
          })),
        ),
      ),
    );

  const previewFields = (value: PullRequestPreview): PullRequestPreview => ({
    projectId: value.projectId,
    repository: value.repository,
    number: value.number,
    title: value.title,
    url: value.url,
    author: value.author,
    state: value.state,
    isDraft: value.isDraft,
    createdAt: value.createdAt,
  });
  const previewUncached: PullRequestService["Service"]["preview"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        (project.api.getChangeRequestPreview ?? project.api.getChangeRequest)({
          cwd: project.project.workspaceRoot,
          repository: project.repository,
          host: project.host,
          number: input.number,
        }).pipe(
          Effect.mapError(toPullRequestError("preview")),
          Effect.map((value) =>
            previewFields({
              ...value,
              projectId: project.project.id,
              repository: project.repository,
            }),
          ),
        ),
      ),
    );

  const activityUncached: PullRequestService["Service"]["activity"] = (input, mode) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api
          .getChangeRequestActivity(
            {
              cwd: project.project.workspaceRoot,
              repository: project.repository,
              host: project.host,
              number: input.number,
            },
            mode,
          )
          .pipe(Effect.mapError(toPullRequestError("activity"))),
      ),
    );

  const threadComments: PullRequestService["Service"]["threadComments"] = (input, mode) =>
    requireProject(input).pipe(
      Effect.flatMap(
        (project): Effect.Effect<PullRequestThreadCommentsResult, PullRequestError> => {
          const read = project.api.getReviewThreadComments;
          if (read === undefined) {
            return Effect.fail(
              new PullRequestOperationError({
                operation: "threadComments",
                detail: "This host does not page review thread comments.",
              }),
            );
          }
          return read(
            {
              cwd: project.project.workspaceRoot,
              repository: project.repository,
              host: project.host,
              number: input.number,
              threadId: input.threadId,
              cursor: input.cursor,
            },
            mode,
          ).pipe(Effect.mapError(toPullRequestError("threadComments")));
        },
      ),
    );

  const diffUncached: PullRequestService["Service"]["diff"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        input.path !== undefined && project.api.capabilities.withheldFileDiff !== true
          ? Effect.fail(
              new PullRequestOperationError({
                operation: "diff",
                detail: "This host cannot read one file of a change request's diff.",
              }),
            )
          : project.api.capabilities.diff
            ? project.api
                .getDiff({
                  cwd: project.project.workspaceRoot,
                  repository: project.repository,
                  host: project.host,
                  number: input.number,
                  ...(input.path === undefined ? {} : { path: input.path }),
                  ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
                  ...(input.commit === undefined ? {} : { commit: input.commit }),
                })
                .pipe(Effect.mapError(toPullRequestError("diff")))
            : Effect.fail(
                new PullRequestOperationError({
                  operation: "diff",
                  detail: "This host cannot provide a diff for a change request.",
                }),
              ),
      ),
    );

  const readDiffFileContents: PullRequestService["Service"]["diffFileContents"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) => {
        const read = project.api.getDiffFileContents;
        return project.api.capabilities.diff && read
          ? read({
              cwd: project.project.workspaceRoot,
              repository: project.repository,
              host: project.host,
              number: input.number,
              ...(input.commit === undefined ? {} : { commit: input.commit }),
              changeType: input.changeType,
              oldPath: input.oldPath,
              newPath: input.newPath,
            }).pipe(Effect.mapError(toPullRequestError("diffFileContents")))
          : Effect.fail(
              new PullRequestOperationError({
                operation: "diffFileContents",
                detail: "This host cannot expand unchanged pull request lines.",
              }),
            );
      }),
    );

  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);

  // Refuse failed viewer lookups; unnamed fallbacks hide marks and orphan subsequent writes.
  const requiredViewerOf = (
    project: SupportedProject,
    operation: string,
  ): Effect.Effect<string | null, PullRequestError> =>
    resolveViewers([project], new Map(), { allowPaused: true }).pipe(
      Effect.flatMap(([resolved]) => {
        const error = resolved?.error ?? null;
        return error === null
          ? Effect.succeed(resolved?.viewer ?? null)
          : Effect.fail(toPullRequestError(operation)(error));
      }),
    );

  const setFilesViewed: PullRequestService["Service"]["setFilesViewed"] = (input) =>
    canonicalRef(input).pipe(
      Effect.flatMap((ref) =>
        viewedFiles.setFilesViewed(input).pipe(
          // Deliberately not `invalidatedByMutation`: ticking a file off says nothing about the
          // change request, and dropping a 300-file diff on every checkbox is the whole cost of
          // the feature.
          Effect.ensuring(
            Effect.sync(() => {
              bumpFilesViewedEpoch(ref);
              if (input.files.some((file) => file.viewed && file.revision !== undefined)) {
                bumpEpoch(fileRevisionEpochs, ref);
              }
            }),
          ),
        ),
      ),
    );

  type ActionOutcome = {
    readonly repository: string;
    readonly summary: PullRequestSummary | undefined;
  };
  const runAction = (
    input: PullRequestActionInput,
  ): Effect.Effect<ActionOutcome, PullRequestError> =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<ActionOutcome, PullRequestError> => {
        if (input.action === "delete-branch" && project.api.capabilities.deleteBranch !== true) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "runAction",
              detail: "This host cannot delete a change request's source branch.",
            }),
          );
        }
        const stackAutoMerge =
          input.action === "enable-auto-merge" || input.action === "disable-auto-merge";
        if (
          input.stackNumber !== undefined &&
          (project.api.capabilities.stackActions !== true ||
            !(
              ["merge", "update-branch"].includes(input.action) ||
              (stackAutoMerge && project.api.capabilities.stackAutoMerge === true)
            ) ||
            (input.expectedStackHeads === undefined && input.action !== "disable-auto-merge") ||
            (input.action === "update-branch" && input.updateMethod !== "rebase"))
        ) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "runAction",
              detail: "This stack action is not supported or has no expected head revision.",
            }),
          );
        }
        if (!project.api.capabilities.actions.includes(input.action)) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "runAction",
              detail: `This host cannot ${input.action} a change request.`,
            }),
          );
        }
        // Refuse unsupported strategies; providers silently map unrecognized methods to their default.
        if (
          input.mergeMethod !== undefined &&
          !project.api.capabilities.mergeMethods.includes(input.mergeMethod)
        ) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "runAction",
              detail: `This host cannot merge with the ${input.mergeMethod} strategy.`,
            }),
          );
        }
        if (
          input.updateMethod !== undefined &&
          !(project.api.capabilities.updateMethods ?? []).includes(input.updateMethod)
        ) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "runAction",
              detail: `This host cannot update a branch by ${input.updateMethod}.`,
            }),
          );
        }
        const operation = viewerPermissionsOf(
          project,
          input,
          "runAction",
          input.action === "update-branch",
        ).pipe(
          Effect.flatMap((viewer): Effect.Effect<ActionOutcome, PullRequestError> => {
            const stackRebase = input.stackNumber !== undefined && input.action === "update-branch";
            if (
              stackRebase ? viewer.stackRebase !== true : !viewer.actions.includes(input.action)
            ) {
              return Effect.fail(
                new PullRequestOperationError({
                  operation: "runAction",
                  detail: ACTION_ACCESS_REFUSALS[input.action],
                }),
              );
            }
            if (
              !stackRebase &&
              input.updateMethod !== undefined &&
              !(viewer.updateMethods ?? []).includes(input.updateMethod)
            ) {
              return Effect.fail(
                new PullRequestOperationError({
                  operation: "runAction",
                  detail: ACTION_ACCESS_REFUSALS["update-branch"],
                }),
              );
            }
            const mergeSettings =
              project.api.mergeMessageRewrite !== undefined &&
              input.stackNumber === undefined &&
              (input.action === "merge" || input.action === "enable-auto-merge")
                ? serverSettings.getSettings.pipe(
                    Effect.map(
                      (settings) =>
                        resolveProjectSettings(settings, project.project.id).settings
                          .removeAgentCreditsOnMerge,
                    ),
                    Effect.mapError(
                      (cause) =>
                        new PullRequestOperationError({
                          operation: "runAction",
                          detail: "Could not read merge settings.",
                          cause,
                        }),
                    ),
                  )
                : Effect.succeed(false);
            return pinnedHead(project, input, "runAction", viewer.headSha).pipe(
              Effect.zipWith(mergeSettings, (expectedHeadSha, removeAgentCreditsOnMerge) => ({
                expectedHeadSha,
                removeAgentCreditsOnMerge,
              })),
              Effect.flatMap(({ expectedHeadSha, removeAgentCreditsOnMerge }) =>
                project.api
                  .runAction({
                    cwd: project.project.workspaceRoot,
                    repository: project.repository,
                    host: project.host,
                    number: input.number,
                    action: input.action,
                    ...(removeAgentCreditsOnMerge ? { removeAgentCreditsOnMerge: true } : {}),
                    ...(input.stackNumber === undefined ? {} : { stackNumber: input.stackNumber }),
                    ...(input.expectedStackHeads === undefined
                      ? {}
                      : { expectedStackHeads: input.expectedStackHeads }),
                    ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }),
                    ...(input.mergeMethod === undefined ? {} : { mergeMethod: input.mergeMethod }),
                    ...(input.updateMethod === undefined
                      ? {}
                      : { updateMethod: input.updateMethod }),
                  })
                  .pipe(
                    Effect.ensuring(
                      input.stackNumber === undefined
                        ? Effect.void
                        : refreshProjectState(project.project.id, {
                            knownRepository: {
                              host: project.host,
                              repository: project.repository,
                              canonicalKey: project.repositoryKey,
                            },
                          }),
                    ),
                    Effect.mapError(toPullRequestError("runAction")),
                    observeRead,
                    Effect.map(({ value, observedAt }) => ({
                      repository:
                        project.repositoryKey !== null
                          ? input.repository.trim()
                          : project.repository,
                      summary:
                        value === undefined || input.stackNumber !== undefined
                          ? undefined
                          : toSummary(project, value, observedAt, true),
                    })),
                  ),
              ),
            );
          }),
        );
        return input.action === "delete-branch" && project.api.withVerifiedCredential !== undefined
          ? project.api
              .withVerifiedCredential(
                {
                  cwd: project.project.workspaceRoot,
                  host: project.host,
                  repository: project.repository,
                },
                () => operation.pipe(Effect.result),
              )
              .pipe(
                Effect.mapError(toPullRequestError("runAction")),
                Effect.flatMap(Effect.fromResult),
              )
          : operation;
      }),
    );

  // Hosts that cannot pin a write to a commit still refuse a head that already moved.
  // Shares the span of the write.
  const pinnedHead = Effect.fnUntraced(function* (
    project: SupportedProject,
    input: { readonly number: number; readonly expectedHeadSha?: string | undefined },
    operation: string,
    /** The head in the permission read just before this, from a host that answers with it. */
    seenHead: string | null | undefined,
  ) {
    const expected = input.expectedHeadSha;
    if (expected === undefined) return undefined;
    const ref = {
      cwd: project.project.workspaceRoot,
      repository: project.repository,
      host: project.host,
    };
    // A low quota or a pause refuses the full read and so stops the write. Keep it that way.
    const seen =
      typeof seenHead === "string" &&
      project.api.admitsRead !== undefined &&
      (yield* project.api.admitsRead(ref));
    const head = seen
      ? seenHead
      : (yield* project.api
          .getChangeRequest({ ...ref, number: input.number })
          .pipe(Effect.mapError(toPullRequestError(operation)))).headSha;
    if (typeof head === "string" && isHeadSha(head, expected)) return head;
    return yield* new PullRequestOperationError({
      operation,
      detail: `The head is now ${head ?? "unknown"}, not ${expected}. Review the new commits first.`,
    });
  });

  const comment: PullRequestService["Service"]["comment"] = (input) =>
    (input.body.trim().length === 0
      ? Effect.fail(
          new PullRequestOperationError({
            operation: "comment",
            detail: "A comment cannot be empty.",
          }),
        )
      : requireProject(input)
    ).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        if (!project.api.capabilities.comment) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "comment",
              detail: "This host cannot post a comment on a change request.",
            }),
          );
        }
        const send = project.api
          .comment({
            cwd: project.project.workspaceRoot,
            repository: project.repository,
            host: project.host,
            number: input.number,
            body: input.body,
          })
          .pipe(Effect.mapError(toPullRequestError("comment")));
        if (project.api.readersMayComment === true) return send;
        return viewerPermissionsOf(project, input, "comment").pipe(
          Effect.flatMap((viewer) =>
            viewer.comment
              ? send
              : Effect.fail(
                  new PullRequestOperationError({
                    operation: "comment",
                    detail:
                      "You need write access on this repository to comment on a change request.",
                  }),
                ),
          ),
        );
      }),
    );

  // Hosts let authors edit without reporting that permission; checking it would wrongly deny access.
  const update: PullRequestService["Service"]["update"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        const rewrite = project.api.updateChangeRequest;
        if (project.api.capabilities.edit?.changeRequest !== true || rewrite === undefined) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "update",
              detail: "This host cannot rewrite a change request.",
            }),
          );
        }
        if (
          input.maintainerCanModify !== undefined &&
          project.api.capabilities.edit?.maintainerEdits !== true
        ) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "update",
              detail: "This host does not support maintainer edits.",
            }),
          );
        }
        if (
          input.title === undefined &&
          input.body === undefined &&
          input.maintainerCanModify === undefined
        ) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "update",
              detail: "Nothing was changed.",
            }),
          );
        }
        return rewrite({
          cwd: project.project.workspaceRoot,
          repository: project.repository,
          host: project.host,
          number: input.number,
          ...(input.maintainerCanModify === undefined
            ? {}
            : { maintainerCanModify: input.maintainerCanModify }),
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
        }).pipe(Effect.mapError(toPullRequestError("update")));
      }),
    );

  const updateComment: PullRequestService["Service"]["updateComment"] = (input) =>
    (input.body.trim().length === 0
      ? Effect.fail(
          new PullRequestOperationError({
            operation: "updateComment",
            detail: "A comment cannot be empty.",
          }),
        )
      : requireProject(input)
    ).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        const rewrite = project.api.updateComment;
        if (project.api.capabilities.edit?.comment !== true || rewrite === undefined) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "updateComment",
              detail: "This host cannot rewrite a comment.",
            }),
          );
        }
        return rewrite({
          cwd: project.project.workspaceRoot,
          repository: project.repository,
          host: project.host,
          number: input.number,
          commentId: input.commentId,
          kind: input.kind,
          body: input.body,
        }).pipe(Effect.mapError(toPullRequestError("updateComment")));
      }),
    );

  const submitReview: PullRequestService["Service"]["submitReview"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        const review = project.api.capabilities.review;
        const refuse = (detail: string) =>
          Effect.fail(new PullRequestOperationError({ operation: "submitReview", detail }));
        if (!review.verdicts.includes(input.verdict)) {
          return refuse(`This host cannot ${VERDICT_LABELS[input.verdict]} a change request.`);
        }
        if (input.comments.length > 0 && !review.inlineComment) {
          return refuse("This host cannot comment on a line of a change request.");
        }
        if (
          input.verdict !== "approve" &&
          input.body.trim().length === 0 &&
          input.comments.length === 0
        ) {
          return refuse("A review needs a summary or at least one comment.");
        }
        return viewerPermissionsOf(project, input, "submitReview").pipe(
          Effect.flatMap((viewer): Effect.Effect<void, PullRequestError> => {
            if (!viewer.verdicts.includes(input.verdict)) {
              return refuse(
                `You need write access on this repository to ${
                  VERDICT_LABELS[input.verdict]
                } a change request.`,
              );
            }
            if (input.comments.length > 0 && !viewer.comment) {
              return refuse(
                "You need write access on this repository to comment on a line of a change request.",
              );
            }
            return pinnedHead(project, input, "submitReview", viewer.headSha).pipe(
              Effect.flatMap((expectedHeadSha) =>
                project.api
                  .submitReview({
                    cwd: project.project.workspaceRoot,
                    repository: project.repository,
                    host: project.host,
                    number: input.number,
                    verdict: input.verdict,
                    body: input.body,
                    comments: input.comments,
                    ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }),
                  })
                  .pipe(Effect.mapError(toPullRequestError("submitReview"))),
              ),
            );
          }),
        );
      }),
    );

  const respondToThread: PullRequestService["Service"]["respondToThread"] = Effect.fn(
    "PullRequestService.respondToThread",
  )(function* (input) {
    const { body, resolved } = input;
    if (body !== undefined && body.trim().length === 0) {
      return yield* new PullRequestOperationError({
        operation: "replyToThread",
        detail: "A reply cannot be empty.",
      });
    }
    const project = yield* requireProject(input);
    const { api } = project;
    const canResolve = Effect.suspend(() =>
      api.capabilities.review.resolve
        ? Effect.void
        : Effect.fail(
            new PullRequestOperationError({
              operation: "setThreadResolution",
              detail: "This host cannot resolve a review conversation.",
            }),
          ),
    );
    if (body === undefined) yield* canResolve;
    else if (!api.capabilities.review.reply) {
      return yield* new PullRequestOperationError({
        operation: "replyToThread",
        detail: "This host cannot reply to a review conversation.",
      });
    }
    const viewer = yield* viewerPermissionsOf(
      project,
      input,
      body === undefined ? "setThreadResolution" : "replyToThread",
    );
    const thread = {
      cwd: project.project.workspaceRoot,
      repository: project.repository,
      host: project.host,
      number: input.number,
      threadId: input.threadId,
      threadVerified: viewer.threadVerified,
    };
    if (body !== undefined) {
      if (!viewer.comment) {
        return yield* new PullRequestOperationError({
          operation: "replyToThread",
          detail: "You need write access on this repository to reply to a review conversation.",
        });
      }
      yield* api
        .replyToThread({ ...thread, body })
        .pipe(Effect.mapError(toPullRequestError("replyToThread")));
    }
    if (resolved === undefined) return {};
    // Not one request with the reply: GraphQL runs a request's later mutations even when an earlier
    // one fails, which would resolve a conversation whose reply was lost.
    const resolve = canResolve.pipe(
      Effect.andThen(
        viewer.resolve
          ? api
              .setThreadResolution({ ...thread, resolved })
              .pipe(Effect.mapError(toPullRequestError("setThreadResolution")))
          : Effect.fail(
              new PullRequestOperationError({
                operation: "setThreadResolution",
                detail:
                  "You need write access on this repository, or to have opened this change request, to resolve a review conversation.",
              }),
            ),
      ),
    );
    if (body === undefined) {
      yield* resolve;
      return {};
    }
    return yield* Effect.match(resolve, {
      onFailure: (resolutionError) => ({ resolutionError }),
      onSuccess: () => ({}),
    });
  });

  // Hosts permit reactions from any reader; reading the PR already checks access.
  const setReaction: PullRequestService["Service"]["setReaction"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        if (project.api.capabilities.reactions !== true) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "setReaction",
              detail: "This host has no reactions.",
            }),
          );
        }
        return project.api
          .setReaction({
            cwd: project.project.workspaceRoot,
            repository: project.repository,
            host: project.host,
            number: input.number,
            ...(input.subjectId === undefined ? {} : { subjectId: input.subjectId }),
            content: input.content,
            reacted: input.reacted,
          })
          .pipe(Effect.mapError(toPullRequestError("setReaction")));
      }),
    );

  const reviewerCandidates: PullRequestService["Service"]["reviewerCandidates"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap(
        (project): Effect.Effect<PullRequestReviewerCandidateList, PullRequestError> => {
          if (!project.api.capabilities.reviewers.listCandidates) {
            return Effect.fail(
              new PullRequestOperationError({
                operation: "reviewerCandidates",
                detail: "This host cannot say who may review a change request.",
              }),
            );
          }
          return viewerPermissionsOf(project, input, "reviewerCandidates").pipe(
            Effect.flatMap(
              (viewer): Effect.Effect<PullRequestReviewerCandidateList, PullRequestError> =>
                viewer.requestReviewers
                  ? project.api
                      .listReviewerCandidates({
                        cwd: project.project.workspaceRoot,
                        repository: project.repository,
                        host: project.host,
                        number: input.number,
                        query: input.query,
                      })
                      .pipe(Effect.mapError(toPullRequestError("reviewerCandidates")))
                  : Effect.fail(
                      new PullRequestOperationError({
                        operation: "reviewerCandidates",
                        detail: REVIEWER_REQUEST_REFUSAL,
                      }),
                    ),
            ),
          );
        },
      ),
    );

  const requestReviewers: PullRequestService["Service"]["requestReviewers"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        if (!project.api.capabilities.reviewers.request) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "requestReviewers",
              detail: "This host cannot ask somebody for a review.",
            }),
          );
        }
        return viewerPermissionsOf(project, input, "requestReviewers").pipe(
          Effect.flatMap((viewer): Effect.Effect<void, PullRequestError> => {
            if (!viewer.requestReviewers) {
              return Effect.fail(
                new PullRequestOperationError({
                  operation: "requestReviewers",
                  detail: REVIEWER_REQUEST_REFUSAL,
                }),
              );
            }
            return project.api
              .setReviewerRequest({
                cwd: project.project.workspaceRoot,
                repository: project.repository,
                host: project.host,
                number: input.number,
                reviewers: input.reviewers,
                requested: input.requested,
              })
              .pipe(Effect.mapError(toPullRequestError("requestReviewers")));
          }),
        );
      }),
    );

  const filterOptions: PullRequestService["Service"]["filterOptions"] = Effect.fn(
    "PullRequestService.filterOptions",
  )(function* (input) {
    const { supported } = yield* listWorkspaceProjects(input);
    // Worktrees of one checkout are separate projects over the same repository.
    const repositories = [
      ...new Map(supported.map((project) => [project.cursorKey, project])).values(),
    ];
    const refOf = (project: SupportedProject) => ({
      cwd: project.project.workspaceRoot,
      repository: project.repository,
      host: project.host,
      query: input.query,
    });
    // One repository the host cannot read leaves the others' options standing, as a listing does.
    const gather = <A>(
      read: (
        project: SupportedProject,
      ) => Effect.Effect<ProviderFilterOptionPage<A>, PullRequestProviderError> | undefined,
    ) =>
      Effect.forEach(
        repositories,
        (project): Effect.Effect<ReadonlyArray<ProviderFilterOptionPage<A>>> => {
          const page = read(project);
          return page === undefined
            ? Effect.succeed([])
            : page.pipe(
                Effect.map((answered) => [answered]),
                Effect.orElseSucceed(() => []),
              );
        },
        { concurrency: REPOSITORY_CONCURRENCY },
      ).pipe(Effect.map((pages) => pages.flat()));
    if (input.kind === "labels") {
      const pages = yield* gather<PullRequestLabel>((project) =>
        project.api.listRepositoryLabels?.(refOf(project)),
      );
      const { items, truncated } = rankFilterOptions(pages, {
        query: input.query,
        keyOf: (label) => label.name,
        textsOf: (label) => [label.name],
      });
      return { labels: items, authors: [], references: [], truncated };
    }
    if (input.kind === "references") {
      const pages = yield* gather<PullRequestReferenceCandidate>((project) =>
        project.api.searchRepositoryReferences?.({ ...refOf(project), sigil: input.sigil }),
      );
      const { items, truncated } = rankFilterOptions(pages, {
        query: input.query,
        keyOf: (candidate) => candidate.reference,
        textsOf: (candidate) => [String(candidate.number), candidate.title],
        hostOrder: true,
      });
      return { labels: [], authors: [], references: items, truncated };
    }
    const pages = yield* gather<PullRequestActor>((project) =>
      project.api.searchRepositoryAuthors?.(refOf(project)),
    );
    const { items, truncated } = rankFilterOptions(pages, {
      query: input.query,
      keyOf: (author) => author.login,
      textsOf: (author) => [author.login, author.name],
    });
    return { labels: [], authors: items, references: [], truncated };
  });

  const labelCandidates: PullRequestService["Service"]["labelCandidates"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<PullRequestLabelCandidateList, PullRequestError> => {
        const list = project.api.listLabelCandidates;
        if (project.api.capabilities.labels !== true || list === undefined) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "labelCandidates",
              detail: "This host cannot change the labels on a change request.",
            }),
          );
        }
        return viewerPermissionsOf(project, input, "labelCandidates").pipe(
          Effect.flatMap((viewer): Effect.Effect<PullRequestLabelCandidateList, PullRequestError> =>
            viewer.labels === false
              ? Effect.fail(
                  new PullRequestOperationError({
                    operation: "labelCandidates",
                    detail: LABEL_CHANGE_REFUSAL,
                  }),
                )
              : list({
                  cwd: project.project.workspaceRoot,
                  repository: project.repository,
                  host: project.host,
                  number: input.number,
                }).pipe(Effect.mapError(toPullRequestError("labelCandidates"))),
          ),
        );
      }),
    );

  const setLabels: PullRequestService["Service"]["setLabels"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        const change = project.api.setLabels;
        if (project.api.capabilities.labels !== true || change === undefined) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "setLabels",
              detail: "This host cannot change the labels on a change request.",
            }),
          );
        }
        return viewerPermissionsOf(project, input, "setLabels").pipe(
          Effect.flatMap((viewer): Effect.Effect<void, PullRequestError> =>
            viewer.labels === false
              ? Effect.fail(
                  new PullRequestOperationError({
                    operation: "setLabels",
                    detail: LABEL_CHANGE_REFUSAL,
                  }),
                )
              : change({
                  cwd: project.project.workspaceRoot,
                  repository: project.repository,
                  host: project.host,
                  number: input.number,
                  labels: input.labels,
                  applied: input.applied,
                }).pipe(Effect.mapError(toPullRequestError("setLabels"))),
          ),
        );
      }),
    );

  /**
   * The line counts for rows already on the page, which the listing left out because on GitHub
   * they cost more than everything else on the row put together.
   */
  const listStatsUncached: PullRequestService["Service"]["listStats"] = Effect.fn(
    "PullRequestService.listStatsUncached",
  )(function* (input) {
    if (input.refs.length === 0) return { stats: [] };
    // Read per project: a workspace-wide read keeps one project per repository, which would
    // leave another project with the same repository without counts.
    const supported = (yield* Effect.forEach(
      new Set(input.refs.map((ref) => ref.projectId)),
      (projectId) =>
        listWorkspaceProjects({ projectId }).pipe(Effect.map((read) => read.supported)),
      { concurrency: REPOSITORY_CONCURRENCY },
    )).flat();
    // A multi-repository project supports several repositories under one id, and can track a
    // same-named repository on more than one host; a ref without a host comes from an older client.
    const wanted = new Map<
      string,
      { readonly project: SupportedProject; readonly number: number }
    >();
    for (const ref of input.refs) {
      const repository = ref.repository.trim().toLowerCase();
      const host = ref.host?.trim().toLowerCase();
      const project = supported.find(
        (candidate) =>
          candidate.project.id === ref.projectId &&
          candidate.repository.toLowerCase() === repository &&
          (host === undefined || candidate.host === host),
      );
      if (project === undefined || project.api.listChangeRequestStats === undefined) continue;
      wanted.set(`${ref.projectId} ${project.host} ${repository} ${ref.number}`, {
        project,
        number: ref.number,
      });
    }
    const byAccount = new Map<string, Array<{ project: SupportedProject; number: number }>>();
    for (const entry of wanted.values()) {
      const key = credentialKey(entry.project.host, entry.project.credentialScope);
      const held = byAccount.get(key);
      if (held === undefined) byAccount.set(key, [entry]);
      else held.push(entry);
    }
    const stats = yield* Effect.forEach(
      [...byAccount.values()],
      (entries) => {
        const first = entries[0]!;
        const readStats = first.project.api.listChangeRequestStats;
        if (readStats === undefined) return Effect.succeed<ReadonlyArray<PullRequestDiffStat>>([]);
        // Several projects can ask for the same pull request; each gets its own row.
        const requesters = new Map<
          string,
          { readonly repository: string; readonly number: number; projects: SupportedProject[] }
        >();
        for (const entry of entries) {
          const key = `${entry.project.repository.toLowerCase()} ${entry.number}`;
          const held = requesters.get(key);
          if (held === undefined) {
            requesters.set(key, {
              repository: entry.project.repository,
              number: entry.number,
              projects: [entry.project],
            });
          } else held.projects.push(entry.project);
        }
        return readStats({
          cwd: first.project.project.workspaceRoot,
          host: first.project.host,
          changeRequests: [...requesters.values()].map(({ repository, number }) => ({
            repository,
            number,
          })),
        }).pipe(
          Effect.map((read) =>
            read.flatMap((stat): ReadonlyArray<PullRequestDiffStat> =>
              (
                requesters.get(`${stat.repository.toLowerCase()} ${stat.number}`)?.projects ?? []
              ).map((project) => ({
                projectId: project.project.id,
                host: project.host,
                repository: project.repository,
                number: stat.number,
                additions: stat.additions,
                deletions: stat.deletions,
              })),
            ),
          ),
          Effect.orElseSucceed((): ReadonlyArray<PullRequestDiffStat> => []),
        );
      },
      { concurrency: REPOSITORY_CONCURRENCY },
    );
    return { stats: stats.flat() };
  });

  const revalidate = <A, E>(read: Effect.Effect<A, E>) =>
    Effect.context<never>().pipe(
      Effect.flatMap((caller) =>
        Effect.sync(() => runFork(Effect.ignore(read).pipe(Effect.provideContext(caller)))),
      ),
    );

  const staleDiff = (() => {
    const staleMs = Duration.toMillis(DIFF_STALE_WINDOW);
    const held = new Map<string, { readonly at: number; readonly value: PullRequestDiffResult }>();
    const record = (key: string, value: PullRequestDiffResult) =>
      Effect.map(Clock.currentTimeMillis, (at) => {
        held.delete(key);
        if (!canCacheDiff(value)) return;
        if (held.size >= DIFF_CACHE_CAPACITY) {
          const oldest = held.keys().next().value;
          if (oldest !== undefined) held.delete(oldest);
        }
        held.set(key, { at, value });
        for (const evicted of diffCacheEvictions(
          Array.from(held, ([key, snapshot]) => [key, snapshot.value] as const),
        )) {
          held.delete(evicted);
        }
        armDiffSweep();
      });
    const serve = <E>(key: string, read: Effect.Effect<PullRequestDiffResult, E>) => {
      const recorded = read.pipe(Effect.tap((value) => record(key, value)));
      return Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const snapshot = held.get(key);
        if (snapshot === undefined || now - snapshot.at > staleMs) return recorded;
        // Use an independent fiber; refresh outlives the answered caller.
        return revalidate(recorded).pipe(Effect.as(snapshot.value));
      });
    };
    const dropExpired = Effect.map(Clock.currentTimeMillis, (now) => {
      for (const [key, snapshot] of held) {
        if (now - snapshot.at > staleMs) held.delete(key);
      }
      return held.size;
    });
    return { serve, dropExpired };
  })();

  const makeLastGoodRead = <A>(capacity: number) => {
    const held = new Map<string, { readonly at: number; readonly value: A }>();
    const record = (key: string, value: A) =>
      Effect.map(Clock.currentTimeMillis, (at) => {
        held.delete(key);
        if (held.size >= capacity) {
          const oldest = held.keys().next().value;
          if (oldest !== undefined) held.delete(oldest);
        }
        held.set(key, { at, value });
      });
    const read = (key: string, effect: Effect.Effect<A, PullRequestError>) =>
      effect.pipe(
        Effect.tap((value) => record(key, value)),
        Effect.catchTags({
          PullRequestOperationError: (error) => {
            if (!isPullRequestProviderError(error.cause)) {
              return Effect.fail(error);
            }
            const provider = error.cause;
            if (provider.reason !== "failed" && provider.reason !== "rate-limited") {
              return Effect.fail(error);
            }
            return Effect.flatMap(Clock.currentTimeMillis, (now) => {
              const snapshot = held.get(key);
              if (
                snapshot === undefined ||
                now - snapshot.at > Duration.toMillis(STALE_DETAIL_WINDOW)
              ) {
                return Effect.fail(error);
              }
              return Effect.logWarning("using recent pull request data after a failed refresh", {
                operation: error.operation,
                reason: provider.reason,
              }).pipe(Effect.as(snapshot.value));
            });
          },
        }),
      );
    const serveHeld = (key: string, effect: Effect.Effect<A, PullRequestError>) => {
      const snapshot = held.get(key);
      if (snapshot === undefined) return read(key, effect);
      return revalidate(read(key, effect)).pipe(Effect.as(snapshot.value));
    };
    return { peek: (key: string) => held.get(key)?.value, read, record, serveHeld };
  };
  const lastGoodSummary = makeLastGoodRead<PullRequestSummary>(DETAIL_CACHE_CAPACITY);
  const lastGoodDetail = makeLastGoodRead<PullRequestDetail>(DETAIL_CACHE_CAPACITY);

  // A shared monotonic counter prevents evicted scopes reusing epochs held by old entries.
  let epochCounter = 0;
  let listingsEpoch = 0;
  let everyRefEpoch = 0;
  const refEpochs = new Map<string, number>();
  let refEpochFloor = 0;
  const repoRefEpochs = new Map<string, number>();
  let repoRefEpochFloor = 0;
  const repoEpochs = new Map<string, number>();
  let repoEpochFloor = 0;
  const projectEpochs = new Map<ProjectId, number>();
  let projectEpochFloor = 0;
  const REF_EPOCH_CAPACITY = 2_048;
  const refScope = (ref: PullRequestRef) =>
    JSON.stringify([
      ref.projectId,
      ref.host?.toLowerCase() ?? "",
      ref.repository.toLowerCase(),
      ref.number,
    ]);
  const repoScopeKey = (ref: Pick<PullRequestRef, "host" | "repository">): string | null => {
    if (ref.host === undefined) return null;
    const host = ref.host.toLowerCase();
    const canonicalKey = sourceControlDefinitions.canonicalRepositoryKey(
      `${host}/${ref.repository.toLowerCase()}`,
    );
    return JSON.stringify(["repo", host, canonicalKey]);
  };
  const repoRefScope = (
    ref: Pick<PullRequestRef, "host" | "repository" | "number">,
  ): string | null => {
    if (ref.host === undefined) return null;
    const host = ref.host.toLowerCase();
    const canonicalKey = sourceControlDefinitions.canonicalRepositoryKey(
      `${host}/${ref.repository.toLowerCase()}`,
    );
    return JSON.stringify(["repoRef", host, canonicalKey, ref.number]);
  };
  const mergedEpochs = new Map<string, number>();
  const currentProjectOrRepoEpoch = (ref: PullRequestRef) => {
    const repo = repoScopeKey(ref);
    return Math.max(
      projectEpochs.get(ref.projectId) ?? projectEpochFloor,
      repo === null ? 0 : (repoEpochs.get(repo) ?? repoEpochFloor),
    );
  };
  const refEpoch = (ref: PullRequestRef) => {
    const scope = refScope(ref);
    const repoRef = repoRefScope(ref);
    return Math.max(
      everyRefEpoch,
      mergedEpochs.get(scope) ?? currentProjectOrRepoEpoch(ref),
      refEpochs.get(scope) ?? refEpochFloor,
      repoRef === null ? 0 : (repoRefEpochs.get(repoRef) ?? repoRefEpochFloor),
    );
  };
  const noteMerged = (ref: PullRequestRef) => {
    const scope = refScope(ref);
    if (mergedEpochs.has(scope)) return;
    if (mergedEpochs.size >= REF_EPOCH_CAPACITY) {
      const oldest = mergedEpochs.keys().next().value;
      if (oldest !== undefined) mergedEpochs.delete(oldest);
    }
    mergedEpochs.set(scope, currentProjectOrRepoEpoch(ref));
  };
  const refCacheKey = (ref: CredentialRef) =>
    JSON.stringify([
      refEpoch(ref),
      ref.projectId,
      ref.host?.toLowerCase() ?? null,
      ref.repository.toLowerCase(),
      ref.number,
      ref.expectedAccountId ?? null,
      ref[credentialNamespace] ?? null,
    ]);
  const refOfCacheKey = (key: string): PullRequestRef => {
    const [, projectId, host, repository, number, expectedAccountId, fingerprint] = JSON.parse(
      key,
    ) as [number, string, string | null, string, number, string | null, string | null];
    return {
      projectId,
      ...(host === null ? {} : { host }),
      ...(expectedAccountId === null ? {} : { expectedAccountId }),
      ...(fingerprint === null ? {} : { [credentialNamespace]: fingerprint }),
      repository,
      number,
    } as PullRequestRef;
  };
  const statsCacheKey = (key: string) => JSON.stringify([listingsEpoch, key]);
  const recentStats = new Map<
    string,
    { readonly at: number; readonly value: PullRequestDiffStat }
  >();
  const recordStats = (key: string, value: PullRequestDiffStat, at: number) => {
    recentStats.delete(key);
    recentStats.set(key, { at, value });
    if (recentStats.size > REF_EPOCH_CAPACITY) {
      const oldest = recentStats.keys().next().value;
      if (oldest !== undefined) recentStats.delete(oldest);
    }
  };
  const bumpEpoch = (
    epochs: Map<string, number>,
    ref: PullRequestRef,
    onEvict?: (evicted: number) => void,
  ): number => {
    const scope = refScope(ref);
    epochs.delete(scope);
    if (epochs.size >= REF_EPOCH_CAPACITY) {
      const oldest = epochs.keys().next().value;
      if (oldest !== undefined) {
        const evicted = epochs.get(oldest);
        if (evicted !== undefined) onEvict?.(evicted);
        epochs.delete(oldest);
      }
    }
    const next = ++epochCounter;
    epochs.set(scope, next);
    return next;
  };
  const bumpSingleRefEpoch = (ref: PullRequestRef): number =>
    bumpEpoch(refEpochs, ref, (evicted) => {
      refEpochFloor = Math.max(refEpochFloor, evicted);
    });
  const setMonotonicBoundedEpoch = <K>(
    epochs: Map<K, number>,
    key: K,
    epoch: number,
    floor: number,
    onEvict: (evicted: number) => number,
  ) => {
    const current = Math.max(epochs.get(key) ?? 0, floor);
    if (epoch <= current) return;
    epochs.delete(key);
    let nextFloor = floor;
    if (epochs.size >= REF_EPOCH_CAPACITY) {
      const oldest = epochs.keys().next().value;
      if (oldest !== undefined) {
        const evicted = epochs.get(oldest);
        if (evicted !== undefined) {
          nextFloor = onEvict(evicted);
        }
        epochs.delete(oldest);
      }
    }
    epochs.set(key, Math.max(nextFloor, epoch));
  };
  const bumpRepoRefEpoch = (
    ref: Pick<PullRequestRef, "host" | "repository" | "number">,
    epoch: number,
  ) => {
    const repoScope = repoRefScope(ref);
    if (repoScope === null) return;
    setMonotonicBoundedEpoch(repoRefEpochs, repoScope, epoch, repoRefEpochFloor, (evicted) => {
      repoRefEpochFloor = Math.max(repoRefEpochFloor, evicted);
      return repoRefEpochFloor;
    });
  };
  const bumpRefEpoch = (ref: PullRequestRef): number => {
    const next = bumpSingleRefEpoch(ref);
    bumpRepoRefEpoch(ref, next);
    return next;
  };
  const bumpRepoEpoch = (ref: Pick<PullRequestRef, "host" | "repository">, epoch: number) => {
    const scope = repoScopeKey(ref);
    if (scope === null) return;
    setMonotonicBoundedEpoch(repoEpochs, scope, epoch, repoEpochFloor, (evicted) => {
      repoEpochFloor = Math.max(repoEpochFloor, evicted);
      return repoEpochFloor;
    });
  };
  const filesViewedEpochs = new Map<string, number>();
  const filesViewedEpoch = (ref: PullRequestRef) => filesViewedEpochs.get(refScope(ref)) ?? 0;
  const bumpFilesViewedEpoch = (ref: PullRequestRef) => bumpEpoch(filesViewedEpochs, ref);

  const fileRevisionEpochs = new Map<string, number>();
  let everyFileRevisionEpoch = 0;
  const viewedFiles = ViewedFiles.make({
    filesViewedStore,
    requireProject,
    requiredViewerOf,
    toPullRequestError,
    runFork,
    refEpoch,
    fileRevisionsEpoch: (ref) =>
      `${everyFileRevisionEpoch}:${fileRevisionEpochs.get(refScope(ref)) ?? 0}`,
  });

  const filtersOfKey = (
    slots: ReadonlyArray<
      string | ReadonlyArray<string> | ReadonlyArray<ReadonlyArray<string>> | null
    >,
  ): PullRequestListFilters => {
    const [draft, review, checks, author, labels, excludedLabels] = slots;
    return {
      ...(typeof draft === "string" ? { draft: draft as "only" | "hide" } : {}),
      ...(typeof review === "string" ? { review: review as PullRequestListFilters["review"] } : {}),
      ...(typeof checks === "string" ? { checks: checks as PullRequestListFilters["checks"] } : {}),
      ...(typeof author === "string" ? { author } : {}),
      ...(Array.isArray(labels) ? { labels: labels as ReadonlyArray<ReadonlyArray<string>> } : {}),
      ...(Array.isArray(excludedLabels) ? { excludedLabels } : {}),
    };
  };

  const persistedRead = Effect.fn("PullRequestService.persistedRead")(function* <A>(
    input: CredentialRef,
    operation: string,
    codec: Schema.Codec<A, string>,
    read: Effect.Effect<A, PullRequestError>,
  ) {
    const project = yield* requireProject(input);
    const key = [
      operation,
      project.api.kind,
      project.host.toLowerCase(),
      project.repository.toLowerCase(),
      project.project.id,
      project.project.workspaceRoot,
      project.credentialScope,
      String(input.number),
      input.expectedAccountId ?? "",
      input[credentialNamespace] ?? "",
    ]
      .map(encodeURIComponent)
      .join(":");
    const lookup = yield* Effect.cached(read);
    const encodedRead = lookup.pipe(
      Effect.flatMap((value) =>
        Schema.encodeEffect(codec)(value).pipe(
          Effect.mapError(
            (cause) =>
              new PullRequestOperationError({
                operation: "cache",
                detail: "Could not encode PR cache data.",
                cause,
              }),
          ),
        ),
      ),
    );
    const repoRef = repoRefScope({
      host: project.host,
      repository: project.repository,
      number: input.number,
    });
    const repo = repoScopeKey({
      host: project.host,
      repository: project.repository,
    });
    const payload = yield* readCache.get(key, encodedRead, [
      EVERY_READ_SCOPE,
      `project:${input.projectId}`,
      refScope(input),
      ...(repoRef === null ? [] : [repoRef]),
      ...(repo === null ? [] : [repo]),
    ]);
    const decoded = yield* Schema.decodeEffect(codec)(payload).pipe(Effect.option);
    return Option.isSome(decoded) ? decoded.value : yield* lookup;
  });
  const summaryCodec = Schema.fromJsonString(PullRequestSummary);
  const stackCodec = Schema.fromJsonString(Schema.NullOr(PullRequestStack));

  const summary: PullRequestService["Service"]["summary"] = (input, options) => {
    const key = refCacheKey(input);
    const read =
      options?.bypassCache === true
        ? summaryUncached(input)
        : persistedRead(input, "summary", summaryCodec, summaryUncached(input));
    const held = lastGoodSummary.peek(key);
    return options?.bypassCache !== true &&
      held !== undefined &&
      input.allowStale !== false &&
      (options?.recoverTransientFailure !== false || held.state === "merged")
      ? Effect.succeed(held)
      : read.pipe(
          Effect.tap((value) =>
            shouldReplaceHeldSummary(key, value) ? lastGoodSummary.record(key, value) : Effect.void,
          ),
        );
  };

  const batchesReads: PullRequestService["Service"]["batchesReads"] = Effect.fn(
    "PullRequestService.batchesReads",
  )(
    function* (input) {
      const project = yield* requireProject(input);
      return project.api.batchesReads === true;
    },
    Effect.orElseSucceed(() => false),
  );

  const mergeLandsStack: PullRequestService["Service"]["mergeLandsStack"] = Effect.fn(
    "PullRequestService.mergeLandsStack",
  )(
    function* (input) {
      const { capabilities } = (yield* requireProject(input)).api;
      return capabilities.stacks === true && capabilities.stackActions !== true;
    },
    Effect.orElseSucceed(() => false),
  );

  const stack: PullRequestService["Service"]["stack"] = (input, options) =>
    options?.bypassCache === true
      ? stackUncached(input, options)
      : persistedRead(
          input,
          `stack:${options?.includeDetails !== false}`,
          stackCodec,
          stackUncached(input, options),
        );

  const listCache = yield* Cache.makeWith(
    (key: string) => {
      const [
        ,
        state,
        involvement,
        filters,
        projectId,
        projectIds,
        host,
        limit,
        query,
        cutToLimit,
        brief,
        cursorEntries,
      ] = JSON.parse(key) as [
        number,
        string,
        string | null,
        ReadonlyArray<string | ReadonlyArray<string> | null> | null,
        string | null,
        ReadonlyArray<string> | null,
        string | null,
        number | null,
        string | null,
        boolean,
        boolean,
        ReadonlyArray<[string, string]> | null,
      ];
      return listUncached({
        state,
        ...(involvement === null ? {} : { involvement }),
        ...(filters === null ? {} : { filters: filtersOfKey(filters) }),
        ...(projectId === null ? {} : { projectId }),
        ...(projectIds === null ? {} : { projectIds }),
        ...(host === null ? {} : { host }),
        ...(limit === null ? {} : { limit }),
        ...(query === null ? {} : { query }),
        cutToLimit,
        brief,
        ...(cursorEntries === null ? {} : { cursors: Object.fromEntries(cursorEntries) }),
      } as Parameters<typeof listUncached>[0]);
    },
    {
      capacity: LIST_CACHE_CAPACITY,
      // A failed continuation or refill is retried with the same key, so it must read again.
      timeToLive: (exit, key) =>
        Exit.isSuccess(exit) &&
        !(refillFailed in exit.value) &&
        (exit.value.errors.length === 0 ||
          (JSON.parse(key) as ReadonlyArray<unknown>).at(-1) === null)
          ? LIST_CACHE_TTL
          : Duration.zero,
    },
  );
  const list: PullRequestService["Service"]["list"] = (input) => {
    const key = JSON.stringify([
      listingsEpoch,
      input.state,
      input.involvement ?? null,
      input.filters === undefined
        ? null
        : [
            input.filters.draft ?? null,
            input.filters.review ?? null,
            input.filters.checks ?? null,
            input.filters.author ?? null,
            input.filters.labels ?? null,
            input.filters.excludedLabels ?? null,
          ],
      input.projectId ?? null,
      input.projectIds === undefined ? null : [...input.projectIds].sort(),
      input.host ?? null,
      input.limit ?? null,
      // Hosts' search answers canonically equivalent text differently (GitHub: "café" vs NFD).
      input.query?.normalize("NFC") ?? null,
      input.cutToLimit === true,
      input.brief === true,
      input.cursors === undefined
        ? null
        : Object.entries(input.cursors).toSorted(([left], [right]) => left.localeCompare(right)),
    ]);
    // A replacement reader can join a lookup still finishing its previous reader's cancellation.
    return Cache.get(listCache, key).pipe(
      Effect.catchCauseIf(
        (cause) => Cause.hasInterruptsOnly(cause),
        (_cause) => Cache.get(listCache, key),
      ),
    );
  };

  /** `checksAskedAt` only sets when the entry expires. Clients compare `observedAt`. */
  type HeldChecks = PullRequestChecks & {
    readonly observedAt: number;
    readonly [checksAskedAt]?: number;
  };
  type ChecksRead = Effect.Effect<HeldChecks, PullRequestError>;
  // GitHub's detail includes the same checks, so a read of them waits for a detail read that runs
  // and takes those. A refresh changes the key, so they never come from before it. A routed read
  // first asks for free whether they changed; skipped, that would only be paid in a later read.
  const orChecksOfRunningDetail: (kind: string, key: string, read: ChecksRead) => ChecksRead =
    Effect.fn("PullRequestService.orChecksOfRunningDetail")(function* (kind, key, read) {
      if (
        kind !== "github" ||
        (yield* routingCredential) !== null ||
        Option.isSome(yield* Cache.getSuccess(detailCache, key))
      )
        return yield* read;
      const askedAt = yield* Clock.currentTimeMillis;
      const detail = yield* Effect.exit(Cache.getOption(detailCache, key));
      if (Exit.isFailure(detail) || Option.isNone(detail.value)) return yield* read;
      const { state, checks, observedAt = askedAt, workflowApprovalsRequired } = detail.value.value;
      return {
        state,
        checks,
        observedAt,
        [checksAskedAt]: askedAt,
        ...(workflowApprovalsRequired === undefined ? {} : { workflowApprovalsRequired }),
      };
    });
  const checksCache = yield* Cache.makeWith(
    (key: string) => {
      const input = refOfCacheKey(key);
      return requireProject(input).pipe(
        Effect.flatMap((project) =>
          project.api.getChangeRequestChecks === undefined
            ? Effect.succeed(null)
            : project.api
                .getChangeRequestChecks({
                  cwd: project.project.workspaceRoot,
                  repository: project.repository,
                  host: project.host,
                  number: input.number,
                })
                .pipe(
                  Effect.mapError(toPullRequestError("checks")),
                  observeRead,
                  Effect.map(
                    ({
                      value,
                      observedAt,
                    }): PullRequestChecks & { readonly observedAt: number } => ({
                      ...value,
                      checks: value.checks.map(({ nativeId: _, ...check }) => check),
                      observedAt,
                    }),
                  ),
                  (read) => orChecksOfRunningDetail(project.api.kind, key, read),
                ),
        ),
      );
    },
    {
      capacity: DETAIL_CACHE_CAPACITY,
      // Expire from the read's start so checks seeded from a slow detail read keep their age.
      timeToLive: (exit) =>
        !Exit.isSuccess(exit)
          ? Duration.zero
          : exit.value === null
            ? CHECKS_CACHE_TTL
            : Duration.millis(
                Math.max(
                  0,
                  (exit.value[checksAskedAt] ?? exit.value.observedAt) +
                    Duration.toMillis(CHECKS_CACHE_TTL) -
                    clock.currentTimeMillisUnsafe(),
                ),
              ),
    },
  );

  const watchFingerprintCache = yield* Cache.makeWith(
    (key: string) => {
      const input = refOfCacheKey(key);
      return requireProject(input).pipe(
        Effect.flatMap((project) =>
          project.api.getChangeRequestWatchFingerprint === undefined
            ? Effect.succeed(null)
            : project.api
                .getChangeRequestWatchFingerprint({
                  cwd: project.project.workspaceRoot,
                  repository: project.repository,
                  host: project.host,
                  number: input.number,
                })
                .pipe(Effect.mapError(toPullRequestError("watchFingerprint"))),
        ),
      );
    },
    {
      capacity: DETAIL_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? CHECKS_CACHE_TTL : Duration.zero),
    },
  );

  const detailCache = yield* Cache.makeWith(
    (key: string) => {
      const statsKey = statsCacheKey(key);
      const ref = refOfCacheKey(key);
      return detailUncached(ref).pipe(
        Effect.tap(
          Effect.fn("PullRequestService.recordDetailStats")(function* (value: PullRequestDetail) {
            // GitHub and Azure detail include the same checks; the checks TTL counts from their observation.
            // Azure detail answers a failed policy read with no checks, which must not be cached.
            if (
              (value.provider === "github" ||
                (value.provider === "azure-devops" && value.checks.length > 0)) &&
              value.observedAt !== undefined &&
              !(yield* Cache.has(checksCache, key))
            ) {
              yield* Cache.set(checksCache, key, {
                state: value.state,
                checks: value.checks,
                observedAt: value.observedAt,
                ...(value.workflowApprovalsRequired === undefined
                  ? {}
                  : { workflowApprovalsRequired: value.workflowApprovalsRequired }),
              });
            }
            recordStats(
              statsKey,
              {
                projectId: value.projectId,
                ...(ref.host === undefined ? {} : { host: ref.host.toLowerCase() }),
                repository: value.repository,
                number: value.number,
                additions: value.additions,
                deletions: value.deletions,
              },
              yield* Clock.currentTimeMillis,
            );
          }),
        ),
      );
    },
    {
      capacity: DETAIL_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? detailTimeToLive(exit.value.state) : Duration.zero,
    },
  );
  const summaryFromDetail = (
    detail: PullRequestDetail,
    previous: PullRequestSummary | undefined,
  ): PullRequestSummary => ({
    // Detail does not carry review/check summaries. Keep the last summary observation.
    ...previous,
    provider: detail.provider,
    projectId: detail.projectId,
    repository: detail.repository,
    number: detail.number,
    title: detail.title,
    url: detail.url,
    state: detail.state,
    isDraft: detail.isDraft,
    author: detail.author,
    additions: detail.additions,
    deletions: detail.deletions,
    changedFiles: detail.changedFiles,
    mergeability: detail.mergeability,
    ...(detail.rebaseRequired === undefined ? {} : { rebaseRequired: detail.rebaseRequired }),
    headBranch: detail.headBranch,
    baseBranch: detail.baseBranch,
    closedAt: detail.closedAt,
    mergedAt: detail.mergedAt,
    updatedAt: detail.updatedAt,
    observedAt: detail.observedAt,
  });
  const shouldReplaceHeldSummary = (key: string, next: PullRequestSummary) =>
    supersedesReading(lastGoodSummary.peek(key), next);
  const publishStateChange = Effect.fn("PullRequestService.publishStateChange")(function* (
    ref: PullRequestRef & { readonly host: string },
  ) {
    const { repository, number } = ref;
    yield* PubSub.publish(stateChanges, { host: ref.host, repository, number });
    // Links may name a proxied pull request by its other host.
    const host = knownOtherHost(ref);
    if (host !== null) yield* PubSub.publish(stateChanges, { host, repository, number });
  });
  // Keep newest detail states across epochs/credentials; summary reads would mask subsequent detail changes.
  const detailStates = new Map<string, PullRequestReading>();
  const noteDetailReading = (ref: PullRequestRef, next: PullRequestSummary) =>
    Effect.suspend(() => {
      const scope = refScope(ref);
      const current = detailStates.get(scope);
      if (!supersedesReading(current, next)) return Effect.void;
      detailStates.delete(scope);
      if (detailStates.size >= REF_EPOCH_CAPACITY) {
        const oldest = detailStates.keys().next().value;
        if (oldest !== undefined) detailStates.delete(oldest);
      }
      detailStates.set(scope, {
        state: next.state,
        isDraft: next.isDraft,
        updatedAt: next.updatedAt,
        observedAt: next.observedAt,
      });
      return (current?.state !== next.state || current?.isDraft !== next.isDraft) &&
        ref.host !== undefined
        ? publishStateChange({ ...ref, host: ref.host })
        : Effect.void;
    });
  // Keep routed reports separate; unverified reports must not outrank this environment's reads.
  const reportedStates = new Map<
    string,
    {
      readonly state: PullRequestState;
      readonly isDraft: boolean | undefined;
      readonly atMs: number;
    }
  >();
  const reportState: PullRequestService["Service"]["reportState"] = ({
    reference,
    state,
    isDraft,
  }) =>
    Effect.all([canonicalRef(reference), Clock.currentTimeMillis]).pipe(
      Effect.flatMap(([ref, nowMs]) =>
        Effect.suspend(() => {
          const scope = refScope(ref);
          const reported = reportedStates.get(scope);
          if (
            reported?.state === state &&
            reported.isDraft === isDraft &&
            nowMs - reported.atMs < REPORTED_STATE_DEDUPE_MS
          )
            return Effect.void;
          reportedStates.delete(scope);
          if (reportedStates.size >= REF_EPOCH_CAPACITY) {
            const oldest = reportedStates.keys().next().value;
            if (oldest !== undefined) reportedStates.delete(oldest);
          }
          reportedStates.set(scope, { state, isDraft, atMs: nowMs });
          return ref.host === undefined
            ? Effect.void
            : publishStateChange({ ...ref, host: ref.host });
        }),
      ),
    );
  const detail: PullRequestService["Service"]["detail"] = (input) => {
    const key = refCacheKey(input);
    // Skip reads older than strict summaries; caching them would preserve regressions without asking the host again.
    const read = Cache.get(detailCache, key).pipe(
      Effect.tap((value) => {
        if (value.state === "merged") noteMerged(input);
        const summary = summaryFromDetail(value, lastGoodSummary.peek(key));
        return noteDetailReading(input, summary).pipe(
          Effect.andThen(
            shouldReplaceHeldSummary(key, summary)
              ? lastGoodSummary.record(key, summary)
              : Effect.void,
          ),
        );
      }),
    );
    return input.allowStale === false
      ? read.pipe(Effect.tap((value) => lastGoodDetail.record(key, value)))
      : lastGoodDetail.serveHeld(key, read);
  };

  const makeActivityCache = (mode?: "conversation") =>
    Cache.makeWith((key: string) => activityUncached(refOfCacheKey(key), mode), {
      capacity: DETAIL_CACHE_CAPACITY,
      timeToLive: (exit, key) =>
        Exit.isSuccess(exit) ? detailTimeToLive(lastGoodSummary.peek(key)?.state) : Duration.zero,
    });

  const activityCache = yield* makeActivityCache();
  const conversationCache = yield* makeActivityCache("conversation");

  const artifactsCache = yield* Cache.makeWith(
    Effect.fn("PullRequestService.artifacts")(function* ([reference, page, headSha]: readonly [
      string,
      number,
      string | undefined,
    ]) {
      const ref = refOfCacheKey(reference);
      const project = yield* requireProject(ref);
      const read = project.api.getChangeRequestArtifacts;
      if (!read) {
        return yield* new PullRequestOperationError({
          operation: "artifacts",
          detail: "This host does not support pull request artifacts.",
        });
      }
      return yield* read({
        cwd: project.project.workspaceRoot,
        host: project.host,
        repository: project.repository,
        number: ref.number,
        page,
        headSha,
      }).pipe(Effect.mapError(toPullRequestError("artifacts")));
    }),
    {
      capacity: 16,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? DETAIL_CACHE_TTL : Duration.zero),
    },
  );

  const changeBreakdownCache = yield* Cache.makeWith(
    (key: string) => {
      const ref = refOfCacheKey(key);
      return requireProject(ref).pipe(
        Effect.flatMap((project) => {
          const read = project.api.getFileStats;
          if (read === undefined) return Effect.succeed(null);
          return read({
            cwd: project.project.workspaceRoot,
            repository: project.repository,
            host: project.host,
            number: ref.number,
          }).pipe(
            Effect.map(toChangeBreakdown),
            Effect.mapError(toPullRequestError("changeBreakdown")),
          );
        }),
      );
    },
    {
      capacity: DETAIL_CACHE_CAPACITY,
      timeToLive: (exit, key) =>
        Exit.isSuccess(exit) ? detailTimeToLive(lastGoodSummary.peek(key)?.state) : Duration.zero,
    },
  );

  const previewCache = yield* Cache.makeWith(
    (key: string) => {
      return previewUncached(refOfCacheKey(key));
    },
    {
      capacity: DETAIL_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? detailTimeToLive(exit.value.state) : Duration.zero,
    },
  );
  const preview: PullRequestService["Service"]["preview"] = (input) => {
    const key = refCacheKey(input);
    return Cache.getSuccess(detailCache, key).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Cache.get(previewCache, key),
          onSome: (detail) => Effect.succeed(previewFields(detail)),
        }),
      ),
    );
  };
  const activity: PullRequestService["Service"]["activity"] = (input, mode) => {
    if (typeof mode === "object") return activityUncached(input, mode);
    const key = refCacheKey(input);
    return Cache.get(mode === "conversation" ? conversationCache : activityCache, key);
  };

  const diffCache = yield* Cache.makeWith(
    (key: string) => {
      const [reference, cursor, commit, , path] = JSON.parse(key) as [
        string,
        string | null,
        string | null,
        string | null,
        string | null,
      ];
      return diffUncached({
        ...refOfCacheKey(reference),
        ...(path === null ? {} : { path }),
        ...(cursor === null ? {} : { cursor }),
        ...(commit === null ? {} : { commit }),
      } as PullRequestDiffInput).pipe(
        observeRead,
        Effect.tap(({ value, observedAt }) => {
          // Keep the loader's epoch and read time if a refresh occurs during the provider read.
          // One withheld file is not the page's file list.
          if (path === null) {
            diffFiles.record(JSON.stringify([reference, cursor, commit]), value, observedAt);
          }
          return Effect.void;
        }),
      );
    },
    {
      capacity: DIFF_CACHE_CAPACITY,
      timeToLive: (exit, key) => {
        if (!Exit.isSuccess(exit)) return Duration.zero;
        const commit = (JSON.parse(key) as ReadonlyArray<unknown>)[2];
        const ttl = Duration.toMillis(commit === null ? DIFF_CACHE_TTL : COMMIT_DIFF_CACHE_TTL);
        return Duration.millis(
          Math.max(0, exit.value.observedAt + ttl - clock.currentTimeMillisUnsafe()),
        );
      },
    },
  );
  // Diffs expire only when their keys are reread; push-dependent keys leave closed pages' patches retained.
  let diffSweepPending = false;
  // Fork in service context atomically with the flag to avoid stranded flags and retained caller requests.
  const armDiffSweep = () => {
    if (diffSweepPending) return;
    diffSweepPending = true;
    runFork(Effect.forkIn(sweepDiffs, scope));
  };
  const sweepDiffs: Effect.Effect<void> = Effect.sleep(DIFF_SWEEP_INTERVAL).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        diffSweepPending = false;
        return staleDiff.dropExpired;
      }),
    ),
    Effect.zipWith(Cache.keys(diffCache), (stale, keys) => stale + Array.from(keys).length),
    Effect.map((held) => {
      if (held > 0) armDiffSweep();
    }),
  );
  const readDiff = (input: PullRequestDiffInput) => {
    const key = JSON.stringify([
      refCacheKey(input),
      input.cursor ?? null,
      input.commit ?? null,
      input.commit === undefined
        ? (lastGoodSummary.peek(refCacheKey(input))?.updatedAt ?? null)
        : null,
      input.path ?? null,
    ]);
    const evictDiffs = Cache.entries(diffCache).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          diffCacheEvictions(Array.from(entries, ([key, read]) => [key, read.value] as const)),
          (evicted) => Cache.invalidate(diffCache, evicted),
        ),
      ),
      Effect.uninterruptible,
    );
    const read = Cache.get(diffCache, key).pipe(
      Effect.ensuring(evictDiffs),
      Effect.ensuring(Effect.sync(armDiffSweep)),
    );
    return { key, read };
  };
  // A host reads a commit's diff from the repository, not from the change request, so a named
  // commit is forwarded only as the one oid the change request's own commit list gives for it.
  const withListedCommit = <I extends PullRequestRef & { readonly commit?: string | undefined }>(
    operation: string,
    input: I,
    read: (input: I) => Effect.Effect<PullRequestActivity, PullRequestError>,
  ): Effect.Effect<I, PullRequestError> => {
    const wanted = input.commit?.toLowerCase();
    if (wanted === undefined) return Effect.succeed(input);
    return read(input).pipe(
      Effect.flatMap(({ commits }) => {
        const listed = /^[0-9a-f]{7,64}$/.test(wanted)
          ? commits.filter((commit) => commit.oid.toLowerCase().startsWith(wanted))
          : [];
        const [commit] = listed;
        return commit !== undefined && listed.length === 1
          ? Effect.succeed({ ...input, commit: commit.oid })
          : Effect.fail(
              new PullRequestOperationError({
                operation,
                detail: "This commit is not part of the change request.",
                reason: "not-found",
              }),
            );
      }),
    );
  };
  const diff: PullRequestService["Service"]["diff"] = (input) =>
    withListedCommit("diff", input, activity).pipe(
      Effect.flatMap((input) => {
        const { key, read } = readDiff(input);
        return staleDiff.serve(key, read.pipe(Effect.map((read) => read.value)));
      }),
    );

  const filesViewedCache = yield* Cache.makeWith(
    (key: string) => {
      const [referenceKey] = JSON.parse(key) as [string, number];
      return viewedFiles.filesViewed(refOfCacheKey(referenceKey));
    },
    {
      capacity: FILES_VIEWED_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? FILES_VIEWED_CACHE_TTL : Duration.zero),
    },
  );
  // Key canonical refs to match epochs bumped with the remote's spelling.
  const filesViewed: PullRequestService["Service"]["filesViewed"] = (input) =>
    canonicalRef(input).pipe(
      Effect.flatMap((ref) =>
        Cache.get(filesViewedCache, JSON.stringify([refCacheKey(ref), filesViewedEpoch(ref)])),
      ),
    );

  const listStatsCache = yield* Cache.makeWith(
    (key: string) => {
      const [, refs] = JSON.parse(key) as [
        number,
        ReadonlyArray<[string, string, string, number, number]>,
      ];
      return listStatsUncached({
        refs: refs.map(([projectId, host, repository, number]) => ({
          projectId,
          ...(host === "" ? {} : { host }),
          repository,
          number,
        })),
      } as unknown as PullRequestListStatsInput).pipe(
        Effect.zipWith(Clock.currentTimeMillis, (result, at) => ({ result, at })),
      );
    },
    {
      capacity: LIST_STATS_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? LIST_STATS_CACHE_TTL : Duration.zero),
    },
  );
  const statsBatchKey = (refs: Iterable<PullRequestRef>) =>
    JSON.stringify([
      listingsEpoch,
      [...refs]
        .map(
          (ref) =>
            [
              ref.projectId,
              ref.host?.toLowerCase() ?? "",
              ref.repository,
              ref.number,
              refEpoch(ref),
            ] as const,
        )
        .toSorted((left, right) =>
          `${left[0]} ${left[1]} ${left[2]} ${left[3]}`.localeCompare(
            `${right[0]} ${right[1]} ${right[2]} ${right[3]}`,
          ),
        ),
    ]);
  const listStats: PullRequestService["Service"]["listStats"] = Effect.fn(
    "PullRequestService.listStats",
  )(function* (input: PullRequestListStatsInput) {
    if (input.refs.length === 0) return { stats: [] };
    const now = yield* Clock.currentTimeMillis;
    const held: PullRequestDiffStat[] = [];
    const missing = new Map<string, PullRequestRef>();
    for (const ref of input.refs) {
      const key = statsCacheKey(refCacheKey(ref));
      const cached = recentStats.get(key);
      if (cached !== undefined && now - cached.at < Duration.toMillis(LIST_STATS_CACHE_TTL)) {
        held.push(cached.value);
      } else {
        missing.set(key, ref);
      }
    }
    if (missing.size === 0) return { stats: held };
    const key = statsBatchKey(missing.values());
    const { result, at } = yield* Cache.get(listStatsCache, key).pipe(
      Effect.catchCauseIf(
        (cause) => Cause.hasInterruptsOnly(cause),
        (_cause) => Cache.get(listStatsCache, key),
      ),
    );
    for (const [key, ref] of missing) {
      const stat = result.stats.find(
        (stat) =>
          stat.projectId === ref.projectId &&
          (ref.host === undefined || stat.host === ref.host.toLowerCase()) &&
          stat.repository.toLowerCase() === ref.repository.toLowerCase() &&
          stat.number === ref.number,
      );
      if (stat !== undefined) recordStats(key, stat, at);
    }
    return { stats: [...held, ...result.stats] };
  });

  const forgetProviderReads = (scope?: { readonly repository: string; readonly number?: number }) =>
    Effect.forEach(
      registry.loaded(),
      (provider) => provider.forgetChangeRequestReads?.(scope) ?? Effect.void,
      { discard: true },
    );

  const invalidateRefCache = (ref: PullRequestRef) => {
    const repoScope = repoRefScope(ref);
    return repoScope === null
      ? readCache.invalidate(refScope(ref))
      : readCache.invalidate(refScope(ref)).pipe(Effect.andThen(readCache.invalidate(repoScope)));
  };

  const matchingProjectsForRepo = (
    reposByProjectId: ReadonlyMap<ProjectId, ReadonlyArray<IndexedProjectRepo>>,
    target: PullRequestRefreshRepository & {
      readonly key?: string;
      readonly canonicalKey?: string | null;
    },
    initialProjectIds: ReadonlyArray<ProjectId>,
  ): {
    readonly projectIds: ReadonlyArray<ProjectId>;
    readonly entries: ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly repo: IndexedProjectRepo;
    }>;
  } => {
    const targetHost = target.host.toLowerCase();
    const targetRepo = target.repository.toLowerCase();
    const targetCanonicalKey =
      target.canonicalKey ??
      sourceControlDefinitions.canonicalRepositoryKey(`${targetHost}/${targetRepo}`);
    const canonicalCursorKey = listCursorKey(targetHost, targetCanonicalKey);
    const affected = new Set<ProjectId>(initialProjectIds);
    const entries: Array<{ readonly projectId: ProjectId; readonly repo: IndexedProjectRepo }> = [];
    for (const [projectId, repos] of reposByProjectId) {
      let projectMatched = false;
      for (const repo of repos) {
        const matched =
          (target.key !== undefined && repo.key === target.key) ||
          (repo.canonicalKey !== null && repo.canonicalKey === targetCanonicalKey) ||
          repo.key === canonicalCursorKey ||
          (target.canonicalKey == null &&
            repo.host === targetHost &&
            repo.repository.toLowerCase() === targetRepo);
        if (matched) {
          projectMatched = true;
          entries.push({ projectId, repo });
        }
      }
      if (projectMatched) {
        affected.add(projectId);
      }
    }
    return { projectIds: [...affected], entries };
  };

  // Mutation completion stays off full workspace discovery: consult the passive repo index only
  // while topology and TTL confirm completeness, otherwise omit `projectIds` for same-host fallback.
  const lookupCachedSiblingProjectsForRef = Effect.fn(
    "PullRequestService.lookupCachedSiblingProjectsForRef",
  )(function* (ref: PullRequestRef, project?: SupportedProject) {
    if (ref.host === undefined || !(yield* isWorkspaceRepoIndexFresh())) {
      return undefined;
    }
    return matchingProjectsForRepo(
      indexedReposByProjectId,
      {
        host: ref.host,
        repository: ref.repository,
        ...(project === undefined
          ? {}
          : { key: project.cursorKey, canonicalKey: project.repositoryKey }),
      },
      [ref.projectId],
    );
  });

  const invalidateRefAndEmit = Effect.fn("PullRequestService.invalidateRefAndEmit")(function* (
    ref: PullRequestRef,
    reason: PullRequestRefreshReason,
    options?: {
      readonly bumpListings?: boolean;
      readonly emit?: boolean;
      readonly project?: SupportedProject;
      readonly inputRef?: PullRequestRef;
    },
  ) {
    const project = options?.project;
    const repositoryKey = project?.repositoryKey ?? null;
    const canonicalRepo = repositoryKey === null ? null : splitRepositoryKey(repositoryKey);
    const siblingMatch = yield* lookupCachedSiblingProjectsForRef(ref, project);
    const repositories: Array<PullRequestRefreshRepository> = [];
    const seenRepos = new Set<string>();
    const addRepository = (host: string, repository: string) => {
      const normalizedHost = host.trim().toLowerCase();
      const trimmedRepo = repository.trim();
      if (normalizedHost.length === 0 || trimmedRepo.length === 0) return;
      const dedupeKey = listCursorKey(normalizedHost, trimmedRepo);
      if (seenRepos.has(dedupeKey)) return;
      seenRepos.add(dedupeKey);
      repositories.push({ host: normalizedHost, repository: trimmedRepo });
    };
    if (repositoryKey !== null) {
      if (canonicalRepo !== null) {
        addRepository(canonicalRepo.host, canonicalRepo.repository);
      }
      const remoteRepo = project === undefined ? null : splitRepositoryKey(project.remote);
      if (remoteRepo !== null) {
        addRepository(remoteRepo.host, remoteRepo.repository);
      }
      if (ref.host !== undefined) {
        addRepository(ref.host, ref.repository);
      }
      if (canonicalRepo !== null) {
        addRepository(canonicalRepo.host, ref.repository);
        // Legacy `.visualstudio.com` selector panels cannot resolve bare repo names to `dev.azure.com`
        // without the sibling index; derive the deterministic org host alias up front.
        const legacyHost = azureLegacyHost(canonicalRepo);
        if (legacyHost !== null) {
          addRepository(legacyHost, ref.repository);
        }
      }
      if (options?.inputRef?.host !== undefined) {
        addRepository(options.inputRef.host, options.inputRef.repository);
      }
      for (const entry of siblingMatch?.entries ?? []) {
        addRepository(entry.repo.host, entry.repo.repository);
      }
    } else if (ref.host !== undefined) {
      addRepository(ref.host, ref.repository);
    }
    yield* invalidateRefCache(ref);
    const epoch = bumpRefEpoch(ref);
    const invalidatedRepoRefScopes = new Set<string>();
    const primaryRepoRefScope = repoRefScope(ref);
    if (primaryRepoRefScope !== null) {
      invalidatedRepoRefScopes.add(primaryRepoRefScope);
    }
    // Links and direct checkouts name a proxied repository by its public host.
    const linkedHost = project === undefined ? null : knownOtherHost(project);
    if (linkedHost !== null) addRepository(linkedHost, ref.repository);
    for (const repo of repositories) {
      const aliasRef = { host: repo.host, repository: repo.repository, number: ref.number };
      const aliasScope = repoRefScope(aliasRef);
      if (aliasScope === null || invalidatedRepoRefScopes.has(aliasScope)) continue;
      invalidatedRepoRefScopes.add(aliasScope);
      yield* readCache.invalidate(aliasScope);
      bumpRepoRefEpoch(aliasRef, epoch);
    }
    if (siblingMatch !== undefined) {
      for (const entry of siblingMatch.entries) {
        if (entry.projectId === ref.projectId) continue;
        const affectedRef = {
          ...ref,
          projectId: entry.projectId,
          host: entry.repo.host,
          repository: entry.repo.repository,
        };
        yield* readCache.invalidate(refScope(affectedRef));
        bumpSingleRefEpoch(affectedRef);
      }
    }
    if (options?.bumpListings === true) {
      listingsEpoch = ++epochCounter;
    }
    if (options?.emit !== false) {
      // Azure reduces `org/project/_git/web` to `web` for provider calls; emit the full key so
      // URL-based panels match while `repositories` keeps selector-addressed panels covered.
      const notificationRef =
        repositoryKey === null
          ? refreshReference(ref)
          : canonicalRepo === null
            ? undefined
            : refreshReference({
                projectId: ref.projectId,
                host: canonicalRepo.host,
                repository: canonicalRepo.repository,
                number: ref.number,
              });
      const scope: PullRequestRefreshScope | undefined =
        notificationRef === undefined && siblingMatch === undefined
          ? undefined
          : {
              projectId: ref.projectId,
              ...(siblingMatch === undefined ? {} : { projectIds: siblingMatch.projectIds }),
              ...(repositories.length === 0 ? {} : { repositories }),
              ...(notificationRef === undefined ? {} : { reference: notificationRef }),
            };
      yield* emitRefresh(scope, reason);
    }
  });

  const bumpProjectEpoch = (projectId: ProjectId, epoch: number) => {
    setMonotonicBoundedEpoch(projectEpochs, projectId, epoch, projectEpochFloor, (evicted) => {
      projectEpochFloor = Math.max(projectEpochFloor, evicted);
      return projectEpochFloor;
    });
  };

  const invalidate: PullRequestService["Service"]["invalidate"] = Effect.fn(
    "PullRequestService.invalidate",
  )(function* (input, options) {
    const reference = input.reference;
    if (input.filesViewedOnly === true) {
      return yield* reference === undefined
        ? Cache.invalidateAll(filesViewedCache)
        : canonicalRef(reference).pipe(
            Effect.flatMap((ref) => Effect.sync(() => bumpFilesViewedEpoch(ref))),
            Effect.ignore,
          );
    }
    if (reference !== undefined) {
      yield* resolveCanonicalRef(reference).pipe(
        Effect.flatMap(({ project, ref }) =>
          forgetProviderReads({ repository: ref.repository, number: ref.number }).pipe(
            Effect.andThen(
              invalidateRefAndEmit(ref, "invalidate", {
                emit: options?.notifyReaders === true,
                project,
                inputRef: reference,
              }),
            ),
          ),
        ),
        Effect.catch(() =>
          options?.notifyReaders === true
            ? emitRefresh(
                { projectId: reference.projectId, reference: refreshReference(reference) },
                "invalidate",
              )
            : Effect.void,
        ),
      );
      return;
    }
    yield* Effect.forEach(
      registry.loaded(),
      (provider) => provider.forgetListedChangeRequests ?? Effect.void,
      { discard: true },
    );
    yield* forgetProviderReads();
    yield* readCache.invalidate(EVERY_READ_SCOPE);
    listingsEpoch = ++epochCounter;
    everyRefEpoch = listingsEpoch;
    everyFileRevisionEpoch = ++epochCounter;
    clearFullWorkspaceRepoIndex();
    viewersByHost = new Map();
    yield* Cache.invalidateAll(viewerFlights);
    if (options?.notifyReaders) {
      yield* emitRefresh(undefined, "invalidate");
    }
  });

  // Shares the enclosing refreshAfterTurn or runAction span.
  const refreshProjectState = Effect.fnUntraced(function* (
    projectId: ProjectId,
    options?: {
      readonly pushed?: boolean;
      readonly knownRepository?: PullRequestRefreshRepository & {
        readonly canonicalKey?: string | null;
      };
    },
  ) {
    // Everything the provider holds, not just the project's repository: a turn can touch a
    // change request reached through another repository, and no epoch may move until those
    // reads are gone, or a reader in between keeps the old one under the new epoch.
    yield* forgetProviderReads();
    // The epochs below move only this project's repositories, and the pull request a turn
    // edited with the host's CLI can be in any other, also one this project has no remote for.
    yield* Cache.invalidateAll(detailCache);
    const indexFresh = yield* isWorkspaceRepoIndexFresh();
    const affectedProjectIds = new Set<ProjectId>([projectId]);
    const repositories: Array<PullRequestRefreshRepository> = [];
    const seenRepoKeys = new Set<string>();
    const recordRepository = (host: string, repository: string) => {
      const normalizedHost = host.toLowerCase();
      const dedupeKey = listCursorKey(normalizedHost, repository);
      if (!seenRepoKeys.has(dedupeKey)) {
        seenRepoKeys.add(dedupeKey);
        repositories.push({ host: normalizedHost, repository });
      }
    };
    const recordIndexedRepository = (repo: {
      readonly host: string;
      readonly repository: string;
      readonly canonicalKey?: string | null;
    }) => {
      if (repo.canonicalKey != null) {
        const canonicalRepo = splitRepositoryKey(repo.canonicalKey);
        if (canonicalRepo !== null) {
          recordRepository(canonicalRepo.host, canonicalRepo.repository);
          recordRepository(canonicalRepo.host, repo.repository);
          const legacyHost = azureLegacyHost(canonicalRepo);
          if (legacyHost !== null) {
            recordRepository(legacyHost, repo.repository);
          }
        }
      }
      recordRepository(repo.host, repo.repository);
    };
    if (indexFresh) {
      for (const repo of indexedReposByProjectId.get(projectId) ?? []) {
        recordIndexedRepository(repo);
        const matched = matchingProjectsForRepo(indexedReposByProjectId, repo, [projectId]);
        for (const siblingId of matched.projectIds) {
          affectedProjectIds.add(siblingId);
        }
        for (const entry of matched.entries) {
          recordIndexedRepository(entry.repo);
        }
      }
      if (options?.knownRepository !== undefined) {
        recordIndexedRepository(options.knownRepository);
        const matched = matchingProjectsForRepo(indexedReposByProjectId, options.knownRepository, [
          projectId,
        ]);
        for (const matchedId of matched.projectIds) {
          affectedProjectIds.add(matchedId);
        }
      }
    } else {
      // Without a confirmed full workspace index, avoid blocking on unrelated workspace discovery;
      // invalidate the known project and repository scopes and emit a conservative unscoped refresh.
      if (options?.knownRepository !== undefined) {
        recordIndexedRepository(options.knownRepository);
      } else {
        const single = yield* listWorkspaceProjects({ projectId }).pipe(
          Effect.orElseSucceed(() => null),
        );
        for (const repo of single?.reposByProjectId.get(projectId) ?? []) {
          recordIndexedRepository(repo);
        }
      }
    }
    const epoch = ++epochCounter;
    // A push can open or move a PR; a plain turn waits for the listing TTL to spare the API quota.
    if (options?.pushed === true) listingsEpoch = Math.max(listingsEpoch, epoch);
    for (const affectedProjectId of affectedProjectIds) {
      bumpProjectEpoch(affectedProjectId, epoch);
      yield* readCache.invalidate(`project:${affectedProjectId}`);
    }
    for (const repo of repositories) {
      bumpRepoEpoch(repo, epoch);
      const repoScope = repoScopeKey(repo);
      if (repoScope !== null) {
        yield* readCache.invalidate(repoScope);
      }
    }
    // Without confirmed workspace membership, or after a push that can touch any repository, emit
    // an unscoped refresh so every affected reader sees the new epoch without workspace discovery.
    const scope: PullRequestRefreshScope | undefined =
      !indexFresh || options?.pushed === true
        ? undefined
        : {
            projectId,
            projectIds: [...affectedProjectIds],
            ...(repositories.length === 0 ? {} : { repositories }),
          };
    yield* emitRefresh(scope, options?.pushed === true ? "turn-pushed" : "turn");
  });

  const refreshAfterTurn: PullRequestService["Service"]["refreshAfterTurn"] = Effect.fn(
    "PullRequestService.refreshAfterTurn",
  )(function* (projectId, options) {
    yield* refreshProjectState(projectId, options);
  });

  const notifyLinkedThreadsChanged = SubscriptionRef.update(
    linkedThreadRefreshes,
    (revision) => revision + 1,
  );

  const invalidatedByMutation =
    <I extends PullRequestRef, A>(
      method: (input: I) => Effect.Effect<A, PullRequestError>,
    ): ((input: I) => Effect.Effect<A, PullRequestError>) =>
    (input) =>
      Effect.gen(function* () {
        const { project, ref } = yield* resolveCanonicalRef(input);
        return yield* invalidateRefCache(ref).pipe(
          Effect.andThen(method(input)),
          Effect.onExit((exit) =>
            mayHaveWritten(exit)
              ? invalidateRefAndEmit(ref, "mutation", {
                  bumpListings: true,
                  project,
                  inputRef: input,
                })
              : invalidateRefCache(ref),
          ),
        );
      });
  const selectChecks = Effect.fn("PullRequestService.selectChecks")(function* (
    project: SupportedProject,
    input: PullRequestRef & { readonly check?: string },
    operation: string,
  ) {
    const ref = {
      cwd: project.project.workspaceRoot,
      repository: project.repository,
      host: project.host,
      number: input.number,
    };
    const { checks } = yield* (
      project.api.getChangeRequestChecks === undefined
        ? project.api.getChangeRequest(ref)
        : project.api.getChangeRequestChecks(ref)
    ).pipe(Effect.mapError(toPullRequestError(operation)));
    const named = input.check?.trim().toLowerCase();
    const matches =
      named === undefined
        ? checks.filter((check) => check.status === "failure" || check.status === "cancelled")
        : checks.filter((check) => check.name.toLowerCase() === named);
    if (named !== undefined && matches.length === 0) {
      return yield* new PullRequestOperationError({
        operation,
        detail: `No check is named ${input.check}. Checks: ${checks.map((check) => check.name).join(", ") || "none"}.`,
      });
    }
    return matches.map(({ name, url, nativeId }) => ({
      name,
      url,
      ...(nativeId === undefined ? {} : { nativeId }),
    }));
  });

  const DEFAULT_CHECK_LOGS = 5;
  const checkLogs: PullRequestService["Service"]["checkLogs"] = Effect.fn(
    "PullRequestService.checkLogs",
  )(function* (input) {
    const project = yield* requireProject(input);
    const read = project.api.getCheckLogs;
    if (read === undefined) {
      return yield* new PullRequestOperationError({
        operation: "checkLogs",
        detail: "This host cannot read check logs.",
      });
    }
    const checks = yield* selectChecks(project, input, "checkLogs");
    if (checks.length === 0) return [];
    // Many failing checks would flood the agent's context; the rest stay a name away.
    const [shown, rest] =
      input.check === undefined
        ? [checks.slice(0, DEFAULT_CHECK_LOGS), checks.slice(DEFAULT_CHECK_LOGS)]
        : [checks, []];
    const logs = yield* read({
      cwd: project.project.workspaceRoot,
      repository: project.repository,
      host: project.host,
      checks: shown,
      tailLines: input.tailLines,
    }).pipe(Effect.mapError(toPullRequestError("checkLogs")));
    return [
      ...logs,
      ...rest.map(({ name, url }) => ({
        name,
        url,
        log: null,
        truncated: false,
        detail: "Not read, to keep the reply short. Ask for this check by name.",
      })),
    ];
  });

  const rerunChecks: PullRequestService["Service"]["rerunChecks"] = Effect.fn(
    "PullRequestService.rerunChecks",
  )(function* (input) {
    const project = yield* requireProject(input);
    const rerun = project.api.rerunChecks;
    if (rerun === undefined) {
      return yield* new PullRequestOperationError({
        operation: "rerunChecks",
        detail: "This host cannot re-run checks.",
      });
    }
    // A cached failed job may have been retried or superseded since it was displayed.
    yield* (
      project.api.forgetChangeRequestReads?.({
        repository: project.repository,
        number: input.number,
      }) ?? Effect.void
    );
    const checks = yield* selectChecks(project, input, "rerunChecks");
    if (checks.length === 0) return [];
    const ref = {
      ...input,
      projectId: project.project.id,
      host: project.host,
      repository: project.repository,
    };
    // A failure can follow a run that already restarted, so readers refresh either way.
    return yield* rerun({
      cwd: project.project.workspaceRoot,
      repository: project.repository,
      host: project.host,
      checks,
    }).pipe(
      Effect.mapError(toPullRequestError("rerunChecks")),
      Effect.ensuring(
        invalidateRefAndEmit(ref, "checks-rerun", {
          bumpListings: true,
          project,
          inputRef: input,
        }),
      ),
    );
  });

  const runActionAndInvalidate: PullRequestService["Service"]["runAction"] = Effect.fn(
    "PullRequestService.runActionAndInvalidate",
  )(function* (input) {
    const { project, ref } = yield* resolveCanonicalRef(input);
    yield* invalidateRefCache(ref);
    // A refusal (e.g. a merge conflict) means readers hold stale state, so refresh them too.
    const { repository, summary } = yield* runAction(input).pipe(
      Effect.ensuring(invalidateRefCache(ref)),
      Effect.tapError(() =>
        invalidateRefAndEmit(ref, "mutation", {
          bumpListings: true,
          project,
          inputRef: input,
        }),
      ),
    );
    yield* invalidateRefAndEmit(ref, "mutation", {
      bumpListings: true,
      project,
      inputRef: input,
    });
    if (input.action === "merge") {
      // A successful merge action can merely enqueue the PR or enable auto-merge.
      const merged = summary?.state === "merged" ? summary : null;
      const confirmed =
        merged?.mergedAt != null
          ? merged
          : yield* summaryUncached({ ...input, repository }).pipe(
              Effect.map((reread) => (reread.state === "merged" ? reread : merged)),
              Effect.catch((error) =>
                Effect.logWarning("failed to confirm pull request merge", { error }).pipe(
                  Effect.as(merged),
                ),
              ),
            );
      if (confirmed?.state === "merged") {
        yield* PubSub.publish(mergedPullRequests, {
          projectId: input.projectId,
          repository,
          number: input.number,
          mergedAt: confirmed.mergedAt ?? DateTime.formatIso(yield* DateTime.now),
        });
        if (input.replyWithSummary === true) return confirmed;
      }
    }
    return input.replyWithSummary === true ? summary : undefined;
  });

  const credentialCached =
    <I extends PullRequestRef, Args extends ReadonlyArray<unknown>, A, E>(
      read: (input: I, ...args: Args) => Effect.Effect<A, E>,
    ) =>
    (input: I, ...args: Args) =>
      Effect.gen(function* () {
        const ref = yield* canonicalRef(input);
        const credential = yield* routingCredential;
        const fingerprint =
          credential?.credentialFingerprint ?? (yield* requireProject(ref)).credentialScope;
        return yield* read(
          fingerprint === "" ? ref : { ...ref, [credentialNamespace]: fingerprint },
          ...args,
        );
      });

  // Cache small filename lists even when patches exceed limits, avoiding diff refetches on file expansion.
  const diffFiles = (() => {
    const held = new Map<
      string,
      {
        readonly at: number;
        readonly files: ReadonlySet<string>;
        readonly nextCursor: string | null;
      }
    >();
    const ttlMs = Duration.toMillis(DIFF_CACHE_TTL);
    const fileKey = (oldPath: string, newPath: string) => JSON.stringify([oldPath, newPath]);
    const sliceKey = (input: PullRequestDiffInput) =>
      JSON.stringify([refCacheKey(input), input.cursor ?? null, input.commit ?? null]);
    const recordPaths = (key: string, slice: ProviderDiffFilePaths, at: number) => {
      const entry = {
        at,
        files: new Set(slice.files.map((file) => fileKey(file.oldPath, file.newPath))),
        nextCursor: slice.nextCursor,
      };
      held.delete(key);
      if (held.size >= DIFF_CACHE_CAPACITY) {
        const oldest = held.keys().next().value;
        if (oldest !== undefined) held.delete(oldest);
      }
      held.set(key, entry);
      return entry;
    };
    const record = (key: string, slice: PullRequestDiffResult, at: number) =>
      recordPaths(
        key,
        {
          files: parseDiffFilePaths(slice.patch).map((file) => ({
            oldPath: file.oldPath ?? file.newPath ?? "",
            newPath: file.newPath ?? file.oldPath ?? "",
          })),
          nextCursor: slice.nextCursor,
        },
        at,
      );
    const read = Effect.fn("PullRequestService.read")(function* (input: PullRequestDiffInput) {
      const key = sliceKey(input);
      const now = yield* Clock.currentTimeMillis;
      const cached = held.get(key);
      if (cached !== undefined && now - cached.at <= ttlMs) return cached;
      const project = yield* requireProject(input);
      if (project.api.capabilities.diff && project.api.getDiffFilePaths) {
        const slice = yield* project.api
          .getDiffFilePaths({
            cwd: project.project.workspaceRoot,
            repository: project.repository,
            host: project.host,
            number: input.number,
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
            ...(input.commit === undefined ? {} : { commit: input.commit }),
          })
          .pipe(Effect.mapError(toPullRequestError("diffFileContents")));
        return recordPaths(key, slice, now);
      }
      const { value, observedAt } = yield* readDiff(input).read;
      return record(key, value, observedAt);
    });
    return { read: credentialCached(read), record, fileKey };
  })();
  const changesFile = (input: PullRequestDiffFileContentsInput) => {
    const wanted = diffFiles.fileKey(input.oldPath, input.newPath);
    const walk = (cursor: string | undefined): Effect.Effect<boolean, PullRequestError> =>
      diffFiles
        .read({
          ...input,
          ...(cursor === undefined ? {} : { cursor }),
          ...(input.commit === undefined ? {} : { commit: input.commit }),
        })
        .pipe(
          Effect.flatMap((slice) =>
            slice.files.has(wanted)
              ? Effect.succeed(true)
              : slice.nextCursor === null
                ? Effect.succeed(false)
                : walk(slice.nextCursor),
          ),
        );
    return walk(undefined);
  };
  // PR read access does not grant arbitrary repository reads with the project credential; restrict to changed files.
  const listedActivity = credentialCached(activity);
  const diffFileContents: PullRequestService["Service"]["diffFileContents"] = (input) =>
    withListedCommit("diffFileContents", input, listedActivity).pipe(
      Effect.flatMap((input) =>
        changesFile(input).pipe(
          Effect.flatMap((changed) =>
            changed
              ? readDiffFileContents(input)
              : Effect.fail(
                  new PullRequestOperationError({
                    operation: "diffFileContents",
                    detail: "This file is not part of the change request.",
                    reason: "not-found",
                  }),
                ),
          ),
        ),
      ),
    );

  // Account choices decide who reads which repository, so a change to them drops everything read
  // as the previous account at once: held logins, listings, and every pull request's reads.
  const sourceControlHostsOf = (settings: { readonly sourceControlHosts: unknown }) =>
    JSON.stringify(settings.sourceControlHosts);
  const settingsChanges = yield* serverSettings.subscribeChanges;
  let sourceControlHosts = yield* serverSettings.getSettings.pipe(
    Effect.map(sourceControlHostsOf),
    Effect.orElseSucceed(() => null),
  );
  yield* settingsChanges.pipe(
    Stream.map(sourceControlHostsOf),
    Stream.filter((next) => {
      const changed = next !== sourceControlHosts;
      sourceControlHosts = next;
      return changed;
    }),
    Stream.runForEach(() => invalidate({}, { notifyReaders: true })),
    Effect.forkIn(scope),
  );

  const writeToThread = invalidatedByMutation(respondToThread);

  return PullRequestService.of({
    withSharedProjectReads,
    routing,
    routingIdentity,
    withRoutingCredential,
    list,
    filterOptions,
    // The local operation owns the span; this wrapper only canonicalizes refs.
    listStats: Effect.fnUntraced(function* (input) {
      const refs = yield* Effect.forEach(input.refs, (ref) =>
        canonicalRef(ref).pipe(Effect.option),
      );
      return yield* listStats({ ...input, refs: refs.flatMap(Option.toArray) });
    }),
    summary: credentialCached(summary),
    batchesReads,
    mergeLandsStack,
    stack: credentialCached(stack),
    linkStack: credentialCached(linkStack),
    subscribeMerges: PubSub.subscribe(mergedPullRequests).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
    subscribeStateChanges: PubSub.subscribe(stateChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
    reportState,
    subscribeRefreshes: subscribeRefreshEvents.pipe(Stream.map((event) => event.revision)),
    subscribeRefreshEvents,
    subscribeLinkedThreadRefreshes: SubscriptionRef.changes(linkedThreadRefreshes).pipe(
      Stream.filter((revision) => revision > 0),
    ),
    notifyLinkedThreadsChanged,
    refreshAfterTurn,
    detail: credentialCached(detail),
    checks: credentialCached((input) => Cache.get(checksCache, refCacheKey(input))),
    pollsChecks: (kind) =>
      registry
        .loaded()
        .some(
          (api) =>
            api.kind === kind &&
            api.changeRequestEvents === undefined &&
            api.getChangeRequestChecks !== undefined,
        ),
    watchFingerprint: credentialCached((input) =>
      Cache.get(watchFingerprintCache, refCacheKey(input)),
    ),
    activity: credentialCached(activity),
    artifacts: credentialCached((input: PullRequestArtifactsInput) =>
      Cache.get(artifactsCache, [refCacheKey(input), input.page, input.headSha] as const),
    ),
    changes,
    servesProject,
    addressedProject,
    sharesRepository,
    knownOtherHost,
    preview: credentialCached(preview),
    threadComments,
    diff: credentialCached(diff),
    diffFileContents,
    filesViewed: credentialCached(filesViewed),
    setFilesViewed,
    changeBreakdown: credentialCached((input) =>
      Cache.get(changeBreakdownCache, refCacheKey(input)),
    ),
    runAction: runActionAndInvalidate,
    checkLogs,
    rerunChecks,
    update: invalidatedByMutation(update),
    comment: invalidatedByMutation(comment),
    updateComment: invalidatedByMutation(updateComment),
    submitReview: invalidatedByMutation(submitReview),
    replyToThread: Function.flow(writeToThread, Effect.asVoid),
    setThreadResolution: Function.flow(writeToThread, Effect.asVoid),
    respondToThread: writeToThread,
    setReaction: invalidatedByMutation(setReaction),
    reviewerCandidates,
    requestReviewers: invalidatedByMutation(requestReviewers),
    labelCandidates,
    setLabels: invalidatedByMutation(setLabels),
    invalidate,
  });
});

export const layer = Layer.effect(PullRequestService, make);
