import {
  allowedPullRequestMergeMethods,
  type PullRequestActionSubject,
} from "@t3tools/client-runtime/pull-request-actions";
import type {
  PullRequestActivity,
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
  PullRequestListEntry,
  PullRequestMergeMethod,
} from "@t3tools/contracts";
import { msg, plural, part, select } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import type { Theme } from "../../ui/theme.ts";

export type PullRequestParams = DetailRoutes["PullRequest"];
export type PullRequestDiffParams = PullRequestParams & { readonly commit?: string };

export function pullRequestTarget(
  params: Pick<PullRequestParams, "environmentId" | "projectId" | "repository" | "number" | "host">,
) {
  return {
    environmentId: params.environmentId,
    input: {
      projectId: params.projectId,
      repository: params.repository,
      number: params.number,
      ...(params.host ? { host: params.host } : {}),
    },
  };
}

export function pullRequestDiffTarget(
  params: Pick<
    PullRequestDiffParams,
    "environmentId" | "projectId" | "repository" | "number" | "host" | "commit"
  >,
) {
  const target = pullRequestTarget(params);
  const commit = params.commit?.trim();
  return commit ? { ...target, input: { ...target.input, commit } } : target;
}

// Providers whose `getDiff` rejects `commit`.
const COMMIT_DIFF_UNSUPPORTED_PROVIDERS = new Set<string>(["tanstack-source", "gitcafe"]);

export function canViewPullRequestCommitDiff(
  pr: Pick<PullRequestDetail, "provider" | "capabilities"> | null,
): boolean {
  if (pr === null) return false;
  return pr.capabilities.diff && !COMMIT_DIFF_UNSUPPORTED_PROVIDERS.has(pr.provider);
}

export function resolveCommitDiffFileCount(input: {
  readonly reportedFileCount: number | undefined;
  readonly visibleFileCount: number | null;
  readonly hideTests: boolean;
  readonly hiddenTestCount: number;
  readonly hasMorePages: boolean;
}): number | null {
  const hidingTests = input.hideTests && input.hiddenTestCount > 0;
  if (input.hasMorePages) {
    return hidingTests ? null : (input.reportedFileCount ?? null);
  }
  if (hidingTests) return input.visibleFileCount;
  if (input.reportedFileCount !== undefined && input.visibleFileCount !== null) {
    return Math.max(input.reportedFileCount, input.visibleFileCount);
  }
  return input.reportedFileCount ?? input.visibleFileCount;
}

export function pullRequestCommitDiffSubtitle(
  input: {
    readonly commit: string;
    readonly fileCount: number | null;
    readonly headline: string | null | undefined;
    readonly hideTests: boolean;
    readonly hiddenTestCount: number;
  },
  resolve: MessageResolver,
): string {
  const count = input.fileCount;
  const headline = input.headline?.trim();
  return [
    input.commit.slice(0, 7),
    count !== null
      ? resolve(
          msg`${plural({ count }, { one: part`${{ count }} file`, other: part`${{ count }} files` })}`,
        )
      : null,
    input.hideTests && input.hiddenTestCount > 0 ? resolve(msg("test files hidden")) : null,
    headline || null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Select key for `{term, select, mr {…} cr {…} other {…}}` messages; takes the host's noun. */
export function changeRequestTermKind(term: string): "pr" | "mr" | "cr" {
  if (term === "merge request") return "mr";
  if (term === "change request") return "cr";
  return "pr";
}

/** apps/mobile's `mergeMethodKind`: the ICU select key for a merge method. */
export function mergeMethodKind(method: PullRequestMergeMethod | undefined) {
  return method === "fast-forward" ? "fastForward" : (method ?? "other");
}

export type Tone = "success" | "merged" | "danger" | "warning" | "muted";

export function toneColor(theme: Theme, tone: Tone): string {
  switch (tone) {
    case "success":
      return theme.online;
    case "merged":
      return theme.merged;
    case "danger":
      return theme.danger;
    case "warning":
      return theme.warningForeground;
    case "muted":
      return theme.secondary;
  }
}

/** `label` is a `msg()` string; resolve it where it renders. */
export function pullRequestStatus(pr: Pick<PullRequestListEntry, "state" | "isDraft">) {
  if (pr.state === "merged")
    return {
      label: msg({ context: "pull request state" })`Merged`,
      icon: "arrow.triangle.merge",
      tone: "merged",
    } as const;
  if (pr.state === "closed")
    return {
      label: msg({ context: "pull request state" })`Closed`,
      icon: "git.pull-request.closed",
      tone: "danger",
    } as const;
  if (pr.isDraft)
    return {
      label: msg({ context: "pull request state" })`Draft`,
      icon: "git.pull-request.draft",
      tone: "muted",
    } as const;
  return {
    label: msg({ context: "pull request state" })`Open`,
    icon: "arrow.triangle.pull",
    tone: "success",
  } as const;
}

export function checkStatus(check: PullRequestCheck, resolve: MessageResolver) {
  switch (check.status) {
    case "success":
      return {
        label: resolve(msg({ context: "CI check status" })`Passed`),
        icon: "checkmark.circle",
        tone: "success",
      } as const;
    case "failure":
      return {
        label: resolve(msg({ context: "CI check status" })`Failed`),
        icon: "exclamationmark.circle",
        tone: "danger",
      } as const;
    case "action-required":
      return {
        label: resolve(msg({ context: "CI check status" })`Action required`),
        icon: "exclamationmark.circle",
        tone: "warning",
      } as const;
    case "pending":
      return {
        label: resolve(msg({ context: "CI check status" })`Pending`),
        icon: "clock",
        tone: "warning",
      } as const;
    case "cancelled":
      return {
        label: resolve(msg({ context: "CI check status" })`Cancelled`),
        icon: "minus",
        tone: "muted",
      } as const;
    case "skipped":
      return {
        label: resolve(msg({ context: "CI check status" })`Skipped`),
        icon: "slash.circle",
        tone: "muted",
      } as const;
    case "neutral":
      return {
        label: resolve(msg({ context: "CI check status" })`Neutral`),
        icon: "minus",
        tone: "muted",
      } as const;
  }
}

/** apps/mobile's order in the expanded checks list: what needs attention first. */
export const CHECK_PRIORITY = {
  failure: 0,
  "action-required": 1,
  pending: 2,
  cancelled: 3,
  neutral: 4,
  skipped: 5,
  success: 6,
} as const satisfies Record<PullRequestCheck["status"], number>;

export const isFailingCheck = (check: PullRequestCheck) =>
  check.status === "failure" || check.status === "cancelled";

/** apps/mobile's pullRequestChecksSummary: the row's title and its trailing count. */
export function pullRequestChecksSummary(
  checks: ReadonlyArray<PullRequestCheck>,
  resolve: MessageResolver,
) {
  const failed = checks.filter(isFailingCheck).length;
  const required = checks.filter((c) => c.status === "action-required").length;
  const pending = checks.filter((c) => c.status === "pending").length;
  const passed = checks.filter((c) => c.status === "success").length;
  const total = checks.length;
  const count = total ? resolve(msg`${{ passed }} of ${{ total }}`) : undefined;
  if (failed)
    return {
      title: resolve(
        msg`${plural({ count: failed }, { one: part`${{ count: failed }} check failing`, other: part`${{ count: failed }} checks failing` })}`,
      ),
      count,
      icon: "exclamationmark.circle",
      tone: "danger",
    } as const;
  if (required)
    return {
      title: resolve(msg("Checks need attention")),
      count: resolve(
        msg`${plural({ count: required }, { one: part`${{ count: required }} awaiting action`, other: part`${{ count: required }} awaiting action` })}`,
      ),
      icon: "exclamationmark.circle",
      tone: "warning",
    } as const;
  if (pending)
    return {
      title: resolve(msg("Checks running")),
      count: resolve(
        msg`${plural({ count: pending }, { one: part`${{ count: pending }} pending`, other: part`${{ count: pending }} pending` })}`,
      ),
      icon: "clock",
      tone: "warning",
    } as const;
  if (passed)
    return {
      title:
        passed === total ? resolve(msg("All checks passed")) : resolve(msg("Checks completed")),
      count,
      icon: "checkmark.circle",
      tone: "success",
    } as const;
  return {
    title: total ? resolve(msg("Checks completed")) : resolve(msg("No checks reported")),
    count,
    icon: "minus",
    tone: "muted",
  } as const;
}

// GitHub and Forgejo send uppercase review states; Bitbucket and GitCafe send lowercase.
export const normalizedReviewState = (state: string | null) =>
  state?.toUpperCase().replaceAll("-", "_");

export type ReviewEntry = PullRequestComment & { readonly outdated: boolean };

/**
 * apps/mobile's pullRequestReviewSummary: each reviewer's latest verdict (an approval older than
 * the newest commit is outdated), then reviewers who only commented.
 */
export function pullRequestReviewSummary(
  pr: Pick<PullRequestDetail, "reviewers">,
  activity: Pick<PullRequestActivity, "comments" | "commits"> | null,
  resolve: MessageResolver,
) {
  const latest = new Map<string, PullRequestComment>();
  const comments = new Map<string, PullRequestComment>();
  for (const review of activity?.comments ?? []) {
    const state = normalizedReviewState(review.reviewState);
    if (review.kind !== "review" || !state) continue;
    if (state !== "COMMENTED" && !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(state))
      continue;
    const into = state === "COMMENTED" ? comments : latest;
    const key = review.author?.login ?? review.id;
    const previous = into.get(key);
    if (!previous || Date.parse(review.createdAt) >= Date.parse(previous.createdAt))
      into.set(key, { ...review, reviewState: state });
  }
  const newestCommit = Math.max(
    0,
    ...(activity?.commits.map((commit) => Date.parse(commit.committedDate)) ?? []),
  );
  const reviews: ReadonlyArray<ReviewEntry> = [
    ...[...latest.values()].filter((review) => review.reviewState !== "DISMISSED"),
    ...[...comments.entries()].filter(([key]) => !latest.has(key)).map(([, review]) => review),
  ].map((review) => ({
    ...review,
    outdated: review.reviewState === "APPROVED" && Date.parse(review.createdAt) < newestCommit,
  }));
  const requested = reviews.filter((review) => review.reviewState === "CHANGES_REQUESTED");
  const approved = reviews.filter(
    (review) => review.reviewState === "APPROVED" && !review.outdated,
  );
  if (requested.length)
    return {
      title: resolve(msg("Changes requested")),
      count: resolve(
        msg`${plural({ count: requested.length }, { one: part`${{ count: requested.length }} reviewer`, other: part`${{ count: requested.length }} reviewers` })}`,
      ),
      icon: "xmark.circle.fill",
      tone: "danger",
      reviews,
    } as const;
  if (approved.length)
    return {
      title:
        approved.length === 1 && approved[0]?.author
          ? resolve(msg`Approved by ${{ login: approved[0].author.login }}`)
          : resolve(msg("Reviews approved")),
      count: resolve(
        msg`${plural({ count: approved.length }, { one: part`${{ count: approved.length }} approved`, other: part`${{ count: approved.length }} approved` })}`,
      ),
      icon: "checkmark.circle",
      tone: "success",
      reviews,
    } as const;
  const commented = reviews.filter((review) => review.reviewState === "COMMENTED");
  if (commented.length && !pr.reviewers.length)
    return {
      title: resolve(msg("Reviews")),
      count: resolve(
        msg`${plural({ count: commented.length }, { one: part`${{ count: commented.length }} commented`, other: part`${{ count: commented.length }} commented` })}`,
      ),
      icon: "bubble.left",
      tone: "muted",
      reviews,
    } as const;
  return {
    title: pr.reviewers.length ? resolve(msg("Awaiting review")) : resolve(msg("Request a review")),
    count: pr.reviewers.length
      ? resolve(
          msg`${plural({ count: pr.reviewers.length }, { one: part`${{ count: pr.reviewers.length }} requested`, other: part`${{ count: pr.reviewers.length }} requested` })}`,
        )
      : resolve(msg("None assigned")),
    icon: "person.2",
    tone: "muted",
    reviews,
  } as const;
}

/** apps/mobile's pullRequestBranchSummary: the branch row's trailing value. */
export function pullRequestBranchSummary(
  pr: Pick<PullRequestDetail, "mergeability" | "baseComparison" | "behindBy" | "baseBranch">,
  resolve: MessageResolver,
) {
  if (pr.mergeability === "conflicting") return resolve(msg("Has conflicts"));
  if (pr.baseComparison === "behind")
    return pr.behindBy == null
      ? resolve(msg`behind ${{ branch: pr.baseBranch }}`)
      : resolve(
          msg`${plural({ count: pr.behindBy }, { one: part`${{ count: pr.behindBy }} behind ${{ branch: pr.baseBranch }}`, other: part`${{ count: pr.behindBy }} behind ${{ branch: pr.baseBranch }}` })}`,
        );
  if (pr.baseComparison === "up-to-date") return resolve(msg("Up to date"));
  return pr.mergeability === "mergeable"
    ? resolve(msg("No conflicts"))
    : resolve(msg("Not reported"));
}

/** `msg()` strings; resolve them where they render. */
export const MERGE_METHOD_LABELS = {
  squash: msg("Squash and merge"),
  merge: msg("Create a merge commit"),
  rebase: msg("Rebase and merge"),
  "fast-forward": msg("Fast-forward merge"),
} as const satisfies Record<PullRequestMergeMethod, string>;

/** The chosen method, project default, saved preference, squash, or first allowed method. */
export function resolveMergeMethod(
  pr: PullRequestActionSubject,
  selected: PullRequestMergeMethod | null,
  projectDefault?: PullRequestMergeMethod | null,
  savedPreference?: PullRequestMergeMethod | null,
) {
  const methods = allowedPullRequestMergeMethods(pr);
  return (
    [selected, projectDefault, savedPreference, "squash" as const].find(
      (method) => method != null && methods.includes(method),
    ) ?? methods[0]
  );
}

/** The first thing keeping the pull request from merging, or null when it can. */
export function mergeUnavailableReason(
  pr: PullRequestActionSubject,
  canWrite: boolean,
  /** `changeRequestTermKind` of the host's noun. */
  kind: "pr" | "mr" | "cr",
  resolve: MessageResolver,
) {
  if (pr.state === "merged")
    return resolve(
      msg`This ${select({ term: kind }, { mr: "merge request", cr: "change request", other: "pull request" })} has been merged.`,
    );
  if (pr.state === "closed")
    return resolve(
      msg`Reopen this ${select({ term: kind }, { mr: "merge request", cr: "change request", other: "pull request" })} before merging.`,
    );
  if (!canWrite) return resolve(msg("This environment connection is read-only."));
  if (!pr.capabilities.actions.includes("merge"))
    return resolve(msg("This provider does not support merging here."));
  if (!pr.viewerPermissions.actions.includes("merge"))
    return resolve(
      msg`Your account cannot merge this ${select({ term: kind }, { mr: "merge request", cr: "change request", other: "pull request" })}.`,
    );
  if (pr.isDraft) return resolve(msg("Mark this draft ready for review before merging."));
  if (pr.mergeability === "conflicting")
    return resolve(msg("Resolve the branch conflicts before merging."));
  if (!allowedPullRequestMergeMethods(pr).length)
    return resolve(msg("This repository has no available merge methods."));
  return null;
}

/** A list row's checks glyph, like apps/mobile's `pullRequestChecksStatus`. */
export function pullRequestListChecks(state: PullRequestListEntry["checksState"]) {
  if (state === "passing") return { icon: "checkmark.circle", tone: "success" } as const;
  if (state === "failing") return { icon: "xmark.circle.fill", tone: "danger" } as const;
  if (state === "pending") return { icon: "clock", tone: "warning" } as const;
  return null;
}

/** A list row's review glyph, like apps/mobile's `pullRequestListReviewStatus`. */
export function pullRequestListReview(
  entry: Pick<PullRequestListEntry, "reviewDecision" | "viewerReviewRequested">,
) {
  if (entry.reviewDecision === "changes-requested")
    return {
      icon: "person.fill.xmark",
      tone: "danger",
      label: msg("Changes requested"),
    } as const;
  if (entry.reviewDecision === "approved")
    return {
      icon: "person.fill.checkmark",
      tone: "success",
      label: msg("Reviews approved"),
    } as const;
  if (entry.viewerReviewRequested)
    return {
      icon: "person.badge.clock",
      tone: "warning",
      label: msg("Your review requested"),
    } as const;
  if (entry.reviewDecision === "review-required")
    return {
      icon: "person.badge.clock",
      tone: "muted",
      label: msg("Review required"),
    } as const;
  return null;
}

/** apps/mobile's `pullRequestConflict`: open, ready pull requests that conflict with their base. */
export const pullRequestHasConflict = (
  entry: Pick<PullRequestListEntry, "state" | "isDraft" | "mergeability">,
) => entry.state === "open" && !entry.isDraft && entry.mergeability === "conflicting";
