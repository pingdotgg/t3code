import type {
  PullRequestActivity,
  PullRequestActor,
  PullRequestComment,
  PullRequestReviewDecision,
  PullRequestReviewerCandidate,
  PullRequestReviewerCandidateList,
} from "@t3tools/contracts/pullRequest";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";

/** A host's current approver list takes precedence over commit dates in reviewer summaries. */
export function pullRequestReviewFreshness(review: PullRequestComment, newestCommitTime: number) {
  if (review.approvalConfirmed !== undefined) {
    return review.approvalConfirmed ? "current" : "historical";
  }
  return Date.parse(review.createdAt) < newestCommitTime ? "outdated" : "current";
}

interface ReviewSummaryEntry {
  readonly id: string;
  readonly author: PullRequestActor | null;
  readonly reviewState: string;
  readonly outdated: boolean;
}

export function newestPullRequestCommitTime(commits: PullRequestActivity["commits"]) {
  let newest = Number.NEGATIVE_INFINITY;
  for (const commit of commits) {
    const at = Date.parse(commit.committedDate);
    if (at > newest) newest = at;
  }
  return newest;
}

export function pullRequestReviewerEntries(
  activity: Pick<PullRequestActivity, "comments" | "commits" | "currentApprovers"> | null,
): ReadonlyArray<ReviewSummaryEntry> {
  if (!activity) return [];
  const latest = new Map<string, PullRequestComment>();
  const comments = new Map<string, PullRequestComment>();
  for (const review of activity.comments) {
    if (review.kind !== "review") continue;
    const state = review.reviewState?.trim().toUpperCase().replaceAll("-", "_");
    if (!state || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED", "COMMENTED"].includes(state))
      continue;
    const into = state === "COMMENTED" ? comments : latest;
    const key = review.author?.login.toLowerCase() ?? `ghost:${review.id}`;
    const previous = into.get(key);
    if (!previous || Date.parse(review.createdAt) >= Date.parse(previous.createdAt))
      into.set(key, { ...review, reviewState: state });
  }
  const newestCommit = newestPullRequestCommitTime(activity.commits);
  const entries = new Map<string, ReviewSummaryEntry>();
  for (const [key, review] of latest) {
    const freshness = pullRequestReviewFreshness(review, newestCommit);
    if (freshness === "historical" || !review.reviewState || review.reviewState === "DISMISSED")
      continue;
    entries.set(key, {
      id: review.id,
      author: review.author,
      reviewState: review.reviewState,
      outdated: freshness === "outdated",
    });
  }
  for (const author of activity.currentApprovers ?? []) {
    entries.set(author.login.toLowerCase(), {
      id: `approver:${author.login}`,
      author,
      reviewState: "APPROVED",
      outdated: false,
    });
  }
  for (const [key, review] of comments) {
    if (!latest.has(key) && !entries.has(key))
      entries.set(key, {
        id: review.id,
        author: review.author,
        reviewState: "COMMENTED",
        outdated: false,
      });
  }
  return [...entries.values()];
}

/**
 * What the reviews come to. The host's decision covers what the reviews cannot show: a verdict
 * whose review was not read, and approvals that do not yet meet its rules.
 */
export function pullRequestReviewStanding(
  reviews: ReadonlyArray<ReviewSummaryEntry>,
  decision: PullRequestReviewDecision | null | undefined,
) {
  const requested = reviews.filter((review) => review.reviewState === "CHANGES_REQUESTED");
  const approved = reviews.filter(
    (review) => review.reviewState === "APPROVED" && !review.outdated,
  );
  const verdict: PullRequestReviewDecision | null =
    requested.length > 0 || decision === "changes-requested"
      ? "changes-requested"
      : approved.length > 0 && decision === "review-required"
        ? "review-required"
        : approved.length > 0 || decision === "approved"
          ? "approved"
          : null;
  return { verdict, requested, approved };
}

// Loaded rows retain the request state updated by mutations.
export function mergeReviewerCandidates(
  loaded: ReadonlyArray<PullRequestReviewerCandidate>,
  searched: ReadonlyArray<PullRequestReviewerCandidate>,
  query: string,
): ReadonlyArray<PullRequestReviewerCandidate> {
  const needle = foldPullRequestCompletionSearch(query.trim());
  const key = (candidate: PullRequestReviewerCandidate) => `${candidate.kind}:${candidate.id}`;
  const known = new Set(loaded.map(key));
  const hostMatches = new Set(searched.map(key));
  return [
    ...loaded.filter(
      (candidate) =>
        hostMatches.has(key(candidate)) ||
        needle.length === 0 ||
        foldPullRequestCompletionSearch(candidate.login).includes(needle) ||
        foldPullRequestCompletionSearch(candidate.name ?? "").includes(needle),
    ),
    // The host matched these on its own terms, an email for one, so they are not narrowed again.
    ...searched.filter((candidate) => !known.has(key(candidate))),
  ];
}

export interface ReviewerSearchInput {
  readonly loaded: PullRequestReviewerCandidateList | null;
  /** The host declared `reviewers.searchCandidates`. */
  readonly searchable: boolean;
  readonly query: string;
  readonly debouncedQuery: string;
}

/** What to ask the host for, or null when the loaded page already answers the query. */
export function hostReviewerQuery(input: ReviewerSearchInput): string | null {
  const debounced = input.debouncedQuery.trim();
  return input.searchable && input.loaded?.truncated === true && debounced.length > 0
    ? debounced
    : null;
}

/**
 * Why the list may be missing people: `unsearchable` hosts cannot be asked, `searchable` ones
 * can once something is typed, and a search that ran either `failed` or was `truncated` itself.
 */
export type ReviewerTruncation =
  | "unsearchable"
  | "searchable"
  | "search-failed"
  | "search-truncated";

export function reviewerCandidateView(
  input: ReviewerSearchInput & {
    readonly search: {
      readonly data: PullRequestReviewerCandidateList | null;
      readonly isPending: boolean;
      readonly error: string | null;
    };
  },
): {
  readonly candidates: ReadonlyArray<PullRequestReviewerCandidate>;
  /** Nothing matches yet and the host has not answered, which is not "nobody matches". */
  readonly searchPending: boolean;
  readonly searchError: string | null;
  readonly truncation: ReviewerTruncation | null;
} {
  const query = input.query.trim();
  const hostQuery = hostReviewerQuery(input);
  // Only once the debounce has caught up, or rows matching the previous text would linger.
  const searched = hostQuery !== null && hostQuery === query;
  const candidates = mergeReviewerCandidates(
    input.loaded?.candidates ?? [],
    searched ? (input.search.data?.candidates ?? []) : [],
    query,
  );
  const searching = input.searchable && input.loaded?.truncated === true && query.length > 0;
  const searchError = searched ? input.search.error : null;
  const truncation: ReviewerTruncation | null =
    input.loaded?.truncated !== true
      ? null
      : !input.searchable
        ? "unsearchable"
        : query.length === 0
          ? "searchable"
          : !searched
            ? null
            : searchError !== null
              ? "search-failed"
              : input.search.data?.truncated === true
                ? "search-truncated"
                : null;
  return {
    candidates,
    searchPending: candidates.length === 0 && searching && (!searched || input.search.isPending),
    searchError,
    truncation,
  };
}
