import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import type {
  PullRequestStackMembership,
  PullRequestAction,
  PullRequestStackHead,
  PullRequestActor,
  PullRequestReferenceCandidate,
  PullRequestReferenceSigil,
  PullRequestBaseComparison,
  PullRequestCapabilities,
  PullRequestChecksState,
  PullRequestCheck,
  PullRequestChecks,
  PullRequestComment,
  PullRequestFileViewed,
  PullRequestCommit,
  PullRequestInvolvement,
  PullRequestLabel,
  PullRequestListFilters,
  PullRequestListState,
  PullRequestMergeCapabilities,
  PullRequestMergeMethod,
  PullRequestMergeQueueRemoval,
  PullRequestMergeability,
  PullRequestOmittedFileStat,
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestReviewCommentDraft,
  PullRequestReviewDecision,
  PullRequestOverviewThread,
  PullRequestReviewThread,
  PullRequestThreadCommentsResult,
  PullRequestReviewVerdict,
  PullRequestReviewerCandidateList,
  PullRequestReviewerKind,
  PullRequestLabelCandidateList,
  PullRequestState,
  PullRequestPreview,
  PullRequestUpdateMethod,
  PullRequestViewerPermissions,
  PullRequestVisibility,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { SourceControlProviderKind as SourceControlProviderKindSchema } from "@t3tools/contracts";

export class PullRequestProviderError extends Schema.TaggedError<PullRequestProviderError>()(
  "PullRequestProviderError",
  {
    provider: SourceControlProviderKindSchema,
    operation: Schema.String,
    reason: Schema.Literals([
      "missing-tool",
      "unauthenticated",
      "forbidden",
      "rate-limited",
      "not-found",
      "failed",
    ]),
    detail: Schema.String,
    retryAt: Schema.optional(Schema.Number),
    /**
     * Why the host would not return a repository and what to change, in the reader's terms.
     * Shown beside that repository in the list; `detail` is about the failed call instead.
     */
    accessHint: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.provider} failed in ${this.operation}: ${this.detail}`;
  }
}

export interface ProviderChangeRequestWatchFingerprint {
  readonly status: string;
  readonly remarks: string;
  /** True when `status` changes with every check and mergeability change, so pending work needs no detail read. */
  readonly coversDetail?: boolean;
}

export interface PullRequestProviderFailure {
  readonly reason: PullRequestProviderError["reason"];
  readonly retryAt?: number | undefined;
  readonly accessHint?: string | undefined;
}

export interface ProviderChangeRequest {
  readonly stack?: PullRequestStackMembership;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author: PullRequestActor | null;
  readonly headBranch: string;
  readonly headRepositoryNameWithOwner?: string | null;
  readonly baseBranch: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly mergeability: PullRequestMergeability;
  readonly rebaseRequired?: boolean | undefined;
  readonly additions: number;
  readonly deletions: number;
  readonly createdAt: string;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly updatedAt: string;
  readonly reviewRequestLogins: ReadonlyArray<string>;
  readonly labels: ReadonlyArray<PullRequestLabel>;
  readonly reviewDecision?: PullRequestReviewDecision | null | undefined;
  readonly checksState?: PullRequestChecksState | null | undefined;
  /** Absent where the host has no private change requests or names no visibility. */
  readonly visibility?: PullRequestVisibility;
}

export interface ProviderChangeRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly state: PullRequestState;
  readonly isDraft?: boolean;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly updatedAt: string;
  readonly author?: PullRequestActor | null | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  readonly changedFiles?: number | undefined;
  readonly reviewDecision?: PullRequestReviewDecision | null | undefined;
  readonly checksState?: PullRequestChecksState | null | undefined;
  readonly mergeability?: PullRequestMergeability | undefined;
  readonly rebaseRequired?: boolean | undefined;
  /** Null means no stack; absent means not requested. */
  readonly stack?: PullRequestStackMembership | null | undefined;
  readonly headSha?: string | undefined;
  /** Absent means the read did not report auto-merge state, not that it is off. */
  readonly autoMergeEnabled?: boolean | undefined;
  readonly autoMergeMethod?: PullRequestMergeMethod | undefined;
}

export interface ProviderChangeRequestStackLayer {
  readonly title?: string;
  readonly isDraft?: boolean;
  readonly headSha?: string;
  readonly number: number;
  readonly headBranch: string;
  readonly state: PullRequestState;
}

export interface ProviderChangeRequestStack {
  readonly id: string;
  readonly number: number;
  readonly url: string;
  readonly base: string;
  readonly layers: ReadonlyArray<ProviderChangeRequestStackLayer>;
}

export interface ProviderChangeRequestPage {
  readonly items: ReadonlyArray<ProviderChangeRequest>;
  readonly truncated: boolean;
  /** Offset-paged hosts must include malformed raw rows in their advance count. */
  readonly cursorAdvance?: number;
  /**
   * Where a host that can only page from the top carries on: an opaque position past the last
   * row delivered, handed back as the cursor's `resumeAfter`. Unlike a count of rows it survives
   * rows above it closing between reads.
   */
  readonly resumeAfter?: string;
  readonly continues: boolean;
}

export interface ProviderListCursor {
  /** Inclusive boundary: equal-time rows can span pages and must not be skipped. */
  readonly updatedBefore: string;
  readonly delivered: number;
  /**
   * Rows already handed over at `updatedBefore`. Timestamp-paged hosts can exclude these before
   * applying their limit so a full page of tied updates does not repeat the same prefix.
   */
  readonly seenAt?: ReadonlyArray<number> | undefined;
  readonly resumeAfter?: string | undefined;
}

/** One search spans several repositories, so the rows seen at the boundary name theirs. */
export interface ProviderAcrossListCursor extends Omit<ProviderListCursor, "seenAt"> {
  readonly seenAt?: ReadonlyArray<ProviderRepositoryNumber> | undefined;
}

export interface ProviderRepositoryNumber {
  readonly repository: string;
  readonly number: number;
}

export interface ProviderBatchedChangeRequest extends ProviderChangeRequest {
  readonly repository: string;
}

export interface ProviderBatchedChangeRequestPage {
  readonly items: ReadonlyArray<ProviderBatchedChangeRequest>;
  readonly truncated: boolean;
  /**
   * Repositories asked about that the page cannot vouch for: its silence about them may be an
   * omission rather than an empty answer, so the caller reads each on its own.
   */
  readonly unresolved?: ReadonlyArray<string>;
}

/** A check as the change request's checks name it, with its host-specific identity when available. */
export interface ProviderCheckReference {
  readonly name: string;
  readonly url: string | null;
  /** Opaque provider identity obtained from the host, not from the caller or the display URL. */
  readonly nativeId?: string;
}

export type ProviderCheck = PullRequestCheck & ProviderCheckReference;

export interface ProviderCheckLog {
  readonly name: string;
  readonly url: string | null;
  /** Null when the host holds no log for this check; `detail` says why. */
  readonly log: string | null;
  readonly truncated: boolean;
  readonly detail: string | null;
}

export interface ProviderCheckRerun {
  readonly name: string;
  readonly rerun: boolean;
  readonly detail: string | null;
}

/** The job id of a GitHub Actions check run, from its run link or its job link. */
export function gitHubActionsJobId(url: string | null): string | null {
  if (url === null) return null;
  return (
    /\/runs\/\d+\/jobs?\/(\d+)(?:[/?#]|$)/.exec(url)?.[1] ??
    /^https:\/\/[^/]+\/[^/]+\/[^/]+\/runs\/(\d+)(?:[/?#]|$)/.exec(url)?.[1] ??
    null
  );
}

/** Maximum serialized UTF-8 JSON bytes for a `pullRequests.checkLogs` response (`{ checks }`). */
export const CHECK_LOGS_MAX_WIRE_BYTES = 32_768;

/** Keeps one minified or progress-bar line from filling the agent's context or wire budget. */
const LOG_TAIL_MAX_JSON_BYTES = 32_000;

function jsonCodePointByteLength(codePoint: number): number {
  if (
    codePoint === 0x22 ||
    codePoint === 0x5c ||
    codePoint === 0x08 ||
    codePoint === 0x09 ||
    codePoint === 0x0a ||
    codePoint === 0x0c ||
    codePoint === 0x0d
  ) {
    return 2;
  }
  if (codePoint < 0x20) return 6;
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  // Well-formed JSON.stringify escapes lone surrogates as \udxxx (6 ASCII bytes).
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 6;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function jsonStringContentBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
}

/** Keeps the longest suffix of `text` fitting within `maxJsonBytes` JSON UTF-8 bytes without splitting surrogate pairs. */
function sliceTailByJsonBytes(
  text: string,
  maxJsonBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length === 0) return { text: "", truncated: false };
  if (maxJsonBytes <= 0) return { text: "", truncated: true };
  if (jsonStringContentBytes(text) <= maxJsonBytes) return { text, truncated: false };
  let index = text.length;
  let used = 0;
  while (index > 0) {
    let step = 1;
    let codePoint = text.charCodeAt(index - 1);
    if (codePoint >= 0xdc00 && codePoint <= 0xdfff && index >= 2) {
      const high = text.charCodeAt(index - 2);
      if (high >= 0xd800 && high <= 0xdbff) {
        codePoint = ((high - 0xd800) << 10) + (codePoint - 0xdc00) + 0x10000;
        step = 2;
      }
    }
    const cost = jsonCodePointByteLength(codePoint);
    if (used + cost > maxJsonBytes) break;
    used += cost;
    index -= step;
  }
  return { text: text.slice(index), truncated: index > 0 };
}

/** Keeps the longest prefix of `text` fitting within `maxJsonBytes` JSON UTF-8 bytes without splitting surrogate pairs. */
export function sliceHeadByJsonBytes(
  text: string,
  maxJsonBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length === 0) return { text: "", truncated: false };
  if (maxJsonBytes <= 0) return { text: "", truncated: true };
  if (jsonStringContentBytes(text) <= maxJsonBytes) return { text, truncated: false };
  let index = 0;
  let used = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index)!;
    const step = codePoint > 0xffff ? 2 : 1;
    const cost = jsonCodePointByteLength(codePoint);
    if (used + cost > maxJsonBytes) break;
    used += cost;
    index += step;
  }
  return { text: text.slice(0, index), truncated: index < text.length };
}

/** The last `lines` lines of a log, where a failure usually is. */
export function tailLogLines(
  text: string,
  lines: number,
): { readonly log: string; readonly truncated: boolean } {
  const all = text.replace(/\n$/, "").split("\n");
  const tailed = all.slice(-lines).join("\n");
  const bounded = sliceTailByJsonBytes(tailed, LOG_TAIL_MAX_JSON_BYTES);
  return { log: bounded.text, truncated: all.length > lines || bounded.truncated };
}

/** Enforces a strict total serialized UTF-8 JSON byte cap on `{ checks }`. */
export function boundCheckLogsWireBytes(
  checks: ReadonlyArray<ProviderCheckLog>,
  maxWireBytes = CHECK_LOGS_MAX_WIRE_BYTES,
): ReadonlyArray<ProviderCheckLog> {
  const projected = checks.map(({ name, url, log, truncated, detail }): ProviderCheckLog => ({
    name,
    url,
    log,
    truncated,
    detail,
  }));
  if (Buffer.byteLength(JSON.stringify({ checks: projected }), "utf8") <= maxWireBytes) {
    return projected;
  }
  const skeletonBytes = (items: ReadonlyArray<ProviderCheckLog>) =>
    Buffer.byteLength(
      JSON.stringify({
        checks: items.map((item) => ({
          name: item.name,
          url: item.url,
          log: item.log === null ? null : "",
          truncated: item.truncated,
          detail: item.detail === null ? null : "",
        })),
      }),
      "utf8",
    );
  const kept = [...projected];
  let lastLogIndex = -1;
  for (let i = kept.length - 1; i >= 0; i -= 1) {
    if (kept[i]!.log !== null) {
      lastLogIndex = i;
      break;
    }
  }
  if (lastLogIndex >= 0 && lastLogIndex < kept.length - 1) {
    // Count a bounded detail footprint per trailing stub so unread stubs cannot starve actual logs
    // without dropping an annotation-heavy provider entry.
    const STUB_DETAIL_FOOTPRINT_BYTES = 256;
    const WRAPPER_BYTES = Buffer.byteLength('{"checks":[]}', "utf8");
    const entryFootprint = (item: ProviderCheckLog) =>
      Buffer.byteLength(
        JSON.stringify(
          item.log !== null
            ? {
                name: item.name,
                url: item.url,
                log: "",
                truncated: item.truncated,
                detail: item.detail === null ? null : "",
              }
            : {
                name: item.name,
                url: item.url,
                log: null,
                truncated: item.truncated,
                detail:
                  item.detail === null
                    ? null
                    : sliceHeadByJsonBytes(item.detail, STUB_DETAIL_FOOTPRINT_BYTES).text,
              },
        ),
        "utf8",
      );
    const footprints = kept.map(entryFootprint);
    let prefixFootprint = WRAPPER_BYTES + lastLogIndex;
    let desiredLogContentBytes = 0;
    for (let i = 0; i <= lastLogIndex; i += 1) {
      prefixFootprint += footprints[i]!;
      const entry = kept[i]!;
      if (entry.log !== null) {
        desiredLogContentBytes +=
          jsonStringContentBytes(entry.log) +
          (entry.detail === null ? 0 : jsonStringContentBytes(entry.detail));
      }
    }
    let totalFootprint = prefixFootprint;
    for (let i = lastLogIndex + 1; i < footprints.length; i += 1) {
      totalFootprint += footprints[i]! + 1;
    }
    const availableAfterPrefix = Math.max(0, maxWireBytes - prefixFootprint);
    const maxTrailingStubBytes = Math.floor(availableAfterPrefix / 8);
    const reservedForLogs = Math.min(
      desiredLogContentBytes,
      availableAfterPrefix - maxTrailingStubBytes,
    );
    const maxKeptFootprint = maxWireBytes - reservedForLogs;
    while (kept.length > lastLogIndex + 1 && totalFootprint > maxKeptFootprint) {
      kept.pop();
      totalFootprint -= footprints.pop()! + 1;
    }
  }
  // Skeleton bytes are additive per entry (plus one comma), so trimming stays linear.
  const emptySkeletonBytes = skeletonBytes([]);
  const entrySkeletonBytes = kept.map((item) => skeletonBytes([item]) - emptySkeletonBytes);
  let keptSkeletonBytes = skeletonBytes(kept);
  while (kept.length > 1 && keptSkeletonBytes > maxWireBytes) {
    kept.pop();
    keptSkeletonBytes -= entrySkeletonBytes.pop()! + 1;
  }
  if (kept.length === 1 && skeletonBytes(kept) > maxWireBytes) {
    kept[0] = { ...kept[0]!, url: null };
  }
  if (kept.length === 1 && skeletonBytes(kept) > maxWireBytes) {
    const overhead = Buffer.byteLength(
      JSON.stringify({
        checks: [{ name: "", url: null, log: null, truncated: true, detail: null }],
      }),
      "utf8",
    );
    const name = sliceHeadByJsonBytes(
      kept[0]!.name.trim(),
      Math.max(1, maxWireBytes - overhead),
    ).text.trim();
    return [{ name: name || "check", url: null, log: null, truncated: true, detail: null }];
  }
  const remainingBytes = Math.max(0, maxWireBytes - skeletonBytes(kept));
  const metrics = kept.map((entry, index) => {
    const logBytes = entry.log === null ? 0 : jsonStringContentBytes(entry.log);
    const detailBytes = entry.detail === null ? 0 : jsonStringContentBytes(entry.detail);
    return { index, logBytes, detailBytes, total: logBytes + detailBytes };
  });
  const sorted = [...metrics].sort((a, b) => a.total - b.total);
  const allocations = new Array<number>(kept.length).fill(0);
  let budgetLeft = remainingBytes;
  for (let i = 0; i < sorted.length; i += 1) {
    const item = sorted[i]!;
    const remainingCount = sorted.length - i;
    const fairShare = Math.floor(budgetLeft / remainingCount);
    const granted = Math.min(item.total, fairShare);
    allocations[item.index] = granted;
    budgetLeft -= granted;
  }
  return kept.map((entry, index) => {
    const metric = metrics[index]!;
    const budget = allocations[index]!;
    if (budget >= metric.total) return entry;
    if (entry.log === null) {
      const boundedDetail =
        entry.detail === null ? null : sliceHeadByJsonBytes(entry.detail, budget);
      return {
        ...entry,
        detail: boundedDetail?.text ?? null,
        truncated: entry.truncated || boundedDetail?.truncated === true,
      };
    }
    if (entry.detail === null) {
      const boundedLog = sliceTailByJsonBytes(entry.log, budget);
      return {
        ...entry,
        log: boundedLog.text,
        truncated: entry.truncated || boundedLog.truncated,
      };
    }
    const detailBudget = Math.min(metric.detailBytes, Math.floor(budget / 4));
    const boundedDetail = sliceHeadByJsonBytes(entry.detail, detailBudget);
    const usedDetail = jsonStringContentBytes(boundedDetail.text);
    const boundedLog = sliceTailByJsonBytes(entry.log, Math.max(0, budget - usedDetail));
    return {
      ...entry,
      detail: boundedDetail.text,
      log: boundedLog.text,
      truncated: entry.truncated || boundedDetail.truncated || boundedLog.truncated,
    };
  });
}

export interface ProviderChangeRequestStat {
  readonly repository: string;
  readonly number: number;
  readonly additions: number;
  readonly deletions: number;
}

export interface ProviderChangeRequestDetail extends ProviderChangeRequest {
  readonly maintainerCanModify?: boolean;
  readonly headSha?: string | null;
  readonly body: string;
  readonly changedFiles: number;
  readonly mergedAt: string | null;
  readonly mergeCommitSha?: string | null;
  readonly mergedBy?: PullRequestActor | null;
  readonly closedAt: string | null;
  readonly reviewers: ReadonlyArray<PullRequestActor>;
  readonly checks: ReadonlyArray<ProviderCheck>;
  readonly mergeCapabilities: PullRequestMergeCapabilities;
  readonly viewerPermissions: PullRequestViewerPermissions;
  readonly baseComparison?: PullRequestBaseComparison;
  readonly behindBy?: number;
  readonly autoMergeEnabled?: boolean;
  readonly autoMergeMethod?: PullRequestMergeMethod;
  readonly workflowApprovalsRequired?: number;
  readonly mergeQueueRemoval?: PullRequestMergeQueueRemoval;
}

export interface ProviderChangeRequestActivity {
  readonly author?: PullRequestActor | null;
  readonly reviewers?: ReadonlyArray<PullRequestActor>;
  readonly comments: ReadonlyArray<PullRequestComment>;
  readonly commentCount: number;
  readonly commentsTruncated: boolean;
  readonly reviewThreadsTruncated?: boolean;
  readonly reviewThreads: ReadonlyArray<PullRequestReviewThread>;
  readonly overviewThreads?: ReadonlyArray<PullRequestOverviewThread>;
  readonly commits: ReadonlyArray<PullRequestCommit>;
  readonly reactions?: ReadonlyArray<PullRequestReaction>;
}

export interface ProviderDiffSlice {
  readonly patch: string;
  /** Content was omitted within this slice. */
  readonly truncated: boolean;
  readonly nextCursor: string | null;
  readonly omittedFileStats?: ReadonlyArray<PullRequestOmittedFileStat>;
  readonly withheldFilesReadable?: boolean;
}

export interface ProviderDiffFileContents {
  readonly oldContents: string;
  readonly newContents: string;
}

export interface ProviderDiffFilePaths {
  readonly files: ReadonlyArray<{ readonly oldPath: string; readonly newPath: string }>;
  readonly nextCursor: string | null;
}

export interface ProviderFilesViewed {
  readonly files: ReadonlyArray<PullRequestFileViewed>;
  /** More files exist; missing entries are unknown, not "unviewed". */
  readonly truncated: boolean;
}

export interface ProviderFileStats {
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly additions: number;
    readonly deletions: number;
  }>;
  /** The host has more files than were read. */
  readonly truncated: boolean;
}

/**
 * Opaque strings, compared only against one another, where the empty string is the answer for a
 * file the change request deletes rather than a gap. A path is absent only where the read could
 * not say, so a provider converts its host's own absences on the way here.
 */
export interface ProviderFileRevisions {
  readonly revisions: ReadonlyMap<string, string>;
  /** All revisions were read and can be reused for other paths. */
  readonly complete?: boolean;
}

export interface ProviderFilterOptionPage<A> {
  readonly items: ReadonlyArray<A>;
  readonly truncated: boolean;
}

export interface ProviderRepositoryRef {
  readonly cwd: string;
  readonly repository: string;
  readonly host: string;
}

export interface PullRequestProviderApi {
  readonly withVerifiedCredential?: <A, E, R>(
    /** `repository` lets a host pick the credential that can reach it. */
    input: { readonly cwd: string; readonly host: string; readonly repository?: string },
    use: (identity: {
      readonly accountId: string;
      readonly viewer: string;
      readonly credentialFingerprint: string;
    }) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | PullRequestProviderError, R>;
  readonly getRoutingIdentity?: (input: {
    readonly cwd: string;
    readonly host: string;
  }) => Effect.Effect<
    { readonly accountId: string; readonly viewer: string },
    PullRequestProviderError
  >;
  readonly kind: SourceControlProviderKind;
  readonly capabilities: PullRequestCapabilities;
  /**
   * What a reader is told when this host cannot be read on the server: `missing` for no tool or
   * credential, `unauthenticated` for one the host refused. Absent means a generic sentence.
   */
  readonly unavailableRequirement?: {
    readonly missing: string;
    readonly unauthenticated: string;
  };
  readonly mergeMessageRewrite?: (message: string) => string;
  /** Use matching checkout keys instead of `owner/name`. */
  readonly repositoryKey?: (input: { readonly canonicalKey: string }) => string;
  /**
   * Names the repository in every request and authenticates by host, so a change request on the
   * definition's `publicHost` can be read from a project with no checkout of its repository.
   */
  readonly readsPublicHostWithoutCheckout?: boolean;
  /** Concurrent summary reads share requests, so callers may keep many in flight. */
  readonly batchesReads?: boolean;
  /**
   * Absent means every host detected as this kind is read. A host it refuses is listed as one that
   * cannot be browsed here, and nothing is sent for it.
   */
  readonly servesHost?: (host: string) => boolean;

  readonly getViewer: (input: {
    readonly cwd: string;
    readonly host?: string;
  }) => Effect.Effect<string, PullRequestProviderError>;

  readonly listChangeRequests: (
    input: ProviderRepositoryRef & {
      readonly state: PullRequestListState;
      readonly involvement: PullRequestInvolvement;
      readonly viewer: string;
      readonly limit: number;
      /** Hosts may ignore unsupported search; the caller filters returned rows. */
      readonly query?: string | undefined;
      readonly cursor?: ProviderListCursor | undefined;
      /** The caller applies any filters the host ignores. */
      readonly filters?: PullRequestListFilters | undefined;
    },
  ) => Effect.Effect<ProviderChangeRequestPage, PullRequestProviderError>;

  /** Newest `limit` rows total across repositories, under one cursor boundary. */
  readonly listChangeRequestsAcross?: (input: {
    readonly cwd: string;
    readonly host: string;
    readonly repositories: ReadonlyArray<string>;
    readonly state: PullRequestListState;
    readonly involvement: PullRequestInvolvement;
    readonly viewer: string;
    readonly limit: number;
    readonly query?: string | undefined;
    readonly cursor?: ProviderAcrossListCursor | undefined;
    readonly filters?: PullRequestListFilters | undefined;
  }) => Effect.Effect<ProviderBatchedChangeRequestPage, PullRequestProviderError>;

  readonly listChangeRequestStats?: (input: {
    readonly cwd: string;
    readonly host: string;
    readonly changeRequests: ReadonlyArray<{
      readonly repository: string;
      readonly number: number;
    }>;
  }) => Effect.Effect<ReadonlyArray<ProviderChangeRequestStat>, PullRequestProviderError>;

  readonly getChangeRequestChecks?: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<
    Omit<PullRequestChecks, "observedAt" | "checks"> & {
      readonly checks: ReadonlyArray<ProviderCheck>;
    },
    PullRequestProviderError
  >;

  readonly getChangeRequest: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<ProviderChangeRequestDetail, PullRequestProviderError>;

  /**
   * For a provider that holds change request reads of its own: called when the service drops its
   * reads, so a refresh or a finished turn reaches the host. No scope forgets everything; a scope
   * without a number forgets the repository's change requests.
   */
  readonly forgetChangeRequestReads?: (scope?: {
    readonly repository: string;
    readonly number?: number;
  }) => Effect.Effect<void>;

  readonly getChangeRequestPreview?: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<
    Omit<PullRequestPreview, "projectId" | "repository">,
    PullRequestProviderError
  >;

  readonly getChangeRequestSummary?: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<ProviderChangeRequestSummary, PullRequestProviderError>;

  /** Null means unknown; an absent method requires full watch reads. */
  readonly getChangeRequestWatchFingerprint?: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<ProviderChangeRequestWatchFingerprint | null, PullRequestProviderError>;

  /**
   * Emits whenever the host says the change request may have changed, and once on connecting.
   * Ends where the host or account offers no such feed; readers then rely on polling alone.
   */
  readonly changeRequestEvents?: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Stream.Stream<void>;

  readonly getChangeRequestStack?: (
    input: ProviderRepositoryRef & { readonly includeDetails?: boolean; readonly number: number },
  ) => Effect.Effect<ProviderChangeRequestStack | null, PullRequestProviderError>;

  readonly getChangeRequestActivity: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<ProviderChangeRequestActivity, PullRequestProviderError>;

  readonly getReviewThreadComments?: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly threadId: string;
      readonly cursor: string;
    },
  ) => Effect.Effect<PullRequestThreadCommentsResult, PullRequestProviderError>;

  /** Read fresh before writes; client permissions may be stale or bypassed. */
  readonly getViewerPermissions: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly includeUpdateBranch?: boolean;
    },
  ) => Effect.Effect<PullRequestViewerPermissions, PullRequestProviderError>;

  readonly getDiff: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly cursor?: string | undefined;
      readonly commit?: string | undefined;
      readonly path?: string | undefined;
    },
  ) => Effect.Effect<ProviderDiffSlice, PullRequestProviderError>;

  /** Exact changed path pairs, including renames, without fetching patch contents. */
  readonly getDiffFilePaths?: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly cursor?: string | undefined;
      readonly commit?: string | undefined;
    },
  ) => Effect.Effect<ProviderDiffFilePaths, PullRequestProviderError>;

  readonly getDiffFileContents?: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly commit?: string | undefined;
      readonly changeType: "change" | "rename-pure" | "rename-changed" | "new" | "deleted";
      readonly oldPath: string;
      readonly newPath: string;
    },
  ) => Effect.Effect<ProviderDiffFileContents, PullRequestProviderError>;

  readonly getFilesViewed?: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<ProviderFilesViewed, PullRequestProviderError>;

  /** Line counts for every changed file. Optional: a host without one shows no breakdown. */
  readonly getFileStats?: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<ProviderFileStats, PullRequestProviderError>;

  /**
   * A host with no bulk form is still owed one round trip for the batch rather than one per
   * file, since the point of gathering presses is that the host is asked once.
   */
  readonly setFilesViewed?: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly files: ReadonlyArray<{ readonly path: string; readonly viewed: boolean }>;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  /** Required for `environment` viewed marks to invalidate them after changes. */
  readonly getFileRevisions?: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly paths: ReadonlyArray<string>;
    },
  ) => Effect.Effect<ProviderFileRevisions, PullRequestProviderError>;

  /** Returns the change request as the host's reply left it, or void when the reply lacks it. */
  readonly runAction: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly action: PullRequestAction;
      readonly stackNumber?: number;
      readonly expectedStackHeads?: ReadonlyArray<PullRequestStackHead>;
      /** Hosts that can pin a merge to a head commit do; the caller has already checked it. */
      readonly expectedHeadSha?: string;
      readonly removeAgentCreditsOnMerge?: boolean;
      readonly mergeMethod?: PullRequestMergeMethod;
      readonly updateMethod?: PullRequestUpdateMethod;
    },
  ) => Effect.Effect<ProviderChangeRequestSummary | void, PullRequestProviderError>;

  /** Tails of the named checks' logs. A check the host holds no log for gets a `detail`. */
  readonly getCheckLogs?: (
    input: ProviderRepositoryRef & {
      readonly checks: ReadonlyArray<ProviderCheckReference>;
      readonly tailLines: number;
    },
  ) => Effect.Effect<ReadonlyArray<ProviderCheckLog>, PullRequestProviderError>;

  /** Re-runs the named checks' jobs. A check the host cannot re-run gets a `detail`. */
  readonly rerunChecks?: (
    input: ProviderRepositoryRef & { readonly checks: ReadonlyArray<ProviderCheckReference> },
  ) => Effect.Effect<ReadonlyArray<ProviderCheckRerun>, PullRequestProviderError>;

  /** Requires edit capability and at least one field. */
  readonly updateChangeRequest?: (
    input: ProviderRepositoryRef & {
      readonly maintainerCanModify?: boolean | undefined;
      readonly number: number;
      readonly title?: string | undefined;
      readonly body?: string | undefined;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  readonly comment: (
    input: ProviderRepositoryRef & { readonly number: number; readonly body: string },
  ) => Effect.Effect<void, PullRequestProviderError>;

  readonly updateComment?: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly commentId: string;
      readonly kind: "issue-comment" | "review-comment";
      readonly body: string;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  readonly submitReview: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly verdict: PullRequestReviewVerdict;
      readonly body: string;
      readonly comments: ReadonlyArray<PullRequestReviewCommentDraft>;
      /** Hosts that can pin a review to a head commit do; the caller has already checked it. */
      readonly expectedHeadSha?: string;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  /** Exclude the author using host-specific account identities. */
  readonly listReviewerCandidates: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      /** Asks the host to search past its first page of candidates. */
      readonly query?: string | undefined;
    },
  ) => Effect.Effect<PullRequestReviewerCandidateList, PullRequestProviderError>;

  readonly setReviewerRequest: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly reviewers: ReadonlyArray<{
        readonly id: string;
        readonly kind: PullRequestReviewerKind;
      }>;
      readonly requested: boolean;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  readonly listLabelCandidates?: (
    input: ProviderRepositoryRef & { readonly number: number },
  ) => Effect.Effect<PullRequestLabelCandidateList, PullRequestProviderError>;

  /**
   * The labels a repository offers, for narrowing a listing by. `query` narrows by name as far as
   * the host can; the caller still matches the answer against it.
   */
  readonly listRepositoryLabels?: (
    input: ProviderRepositoryRef & { readonly query?: string | undefined },
  ) => Effect.Effect<ProviderFilterOptionPage<PullRequestLabel>, PullRequestProviderError>;

  /**
   * People who could have opened a change request in the repository, for narrowing a listing by
   * author. A host that can only search its whole user base answers from that.
   */
  readonly searchRepositoryAuthors?: (
    input: ProviderRepositoryRef & { readonly query?: string | undefined },
  ) => Effect.Effect<ProviderFilterOptionPage<PullRequestActor>, PullRequestProviderError>;

  /**
   * Issues and change requests a composer can reference, recently updated first. A numeric
   * `query` also finds that number exactly; other text matches titles as far as the host can.
   */
  readonly searchRepositoryReferences?: (
    input: ProviderRepositoryRef & {
      readonly query?: string | undefined;
      readonly sigil?: PullRequestReferenceSigil | undefined;
    },
  ) => Effect.Effect<
    ProviderFilterOptionPage<PullRequestReferenceCandidate>,
    PullRequestProviderError
  >;

  readonly setLabels?: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly labels: ReadonlyArray<string>;
      readonly applied: boolean;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  readonly replyToThread: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly threadId: string;
      readonly body: string;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  /** `subjectId` is the conversation's remark ID; absent targets the change request description. */
  readonly setReaction: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly subjectId?: string | undefined;
      readonly content: PullRequestReactionContent;
      readonly reacted: boolean;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;

  readonly setThreadResolution: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly threadId: string;
      readonly resolved: boolean;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;
}
