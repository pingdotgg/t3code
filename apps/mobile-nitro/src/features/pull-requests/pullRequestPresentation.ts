import type {
  PullRequestAction,
  PullRequestActivity,
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
  PullRequestListEntry,
  PullRequestMergeMethod,
} from "@t3tools/contracts";

import type { Theme } from "../../ui/theme.ts";

export type Tone = "success" | "merged" | "danger" | "warning" | "muted";

export function toneColor(theme: Theme, tone: Tone): string {
  switch (tone) {
    case "success":
      return theme.done;
    case "merged":
      return theme.merged;
    case "danger":
      return theme.danger;
    case "warning":
      return theme.warning;
    case "muted":
      return theme.secondary;
  }
}

// SF Symbols only: the RN app's custom git glyphs are not in the trial's asset catalog.
export function pullRequestStatus(pr: Pick<PullRequestListEntry, "state" | "isDraft">) {
  if (pr.state === "merged")
    return { label: "Merged", icon: "arrow.triangle.merge", tone: "merged" } as const;
  if (pr.state === "closed")
    return { label: "Closed", icon: "xmark.circle", tone: "danger" } as const;
  if (pr.isDraft) return { label: "Draft", icon: "circle.dashed", tone: "muted" } as const;
  return { label: "Open", icon: "arrow.triangle.pull", tone: "success" } as const;
}

export function checkStatus(check: PullRequestCheck) {
  switch (check.status) {
    case "success":
      return { label: "Passed", icon: "checkmark.circle", tone: "success" } as const;
    case "failure":
      return { label: "Failed", icon: "exclamationmark.circle", tone: "danger" } as const;
    case "action-required":
      return { label: "Action required", icon: "exclamationmark.circle", tone: "warning" } as const;
    case "pending":
      return { label: "Pending", icon: "clock", tone: "warning" } as const;
    case "cancelled":
      return { label: "Cancelled", icon: "minus", tone: "muted" } as const;
    case "skipped":
      return { label: "Skipped", icon: "slash.circle", tone: "muted" } as const;
    case "neutral":
      return { label: "Neutral", icon: "minus", tone: "muted" } as const;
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

const plural = (count: number, one: string, other: string) =>
  `${count} ${count === 1 ? one : other}`;

export const isFailingCheck = (check: PullRequestCheck) =>
  check.status === "failure" || check.status === "cancelled";

/** apps/mobile's pullRequestChecksSummary: the row's title and its trailing count. */
export function pullRequestChecksSummary(checks: ReadonlyArray<PullRequestCheck>) {
  const failed = checks.filter(isFailingCheck).length;
  const required = checks.filter((c) => c.status === "action-required").length;
  const pending = checks.filter((c) => c.status === "pending").length;
  const passed = checks.filter((c) => c.status === "success").length;
  const total = checks.length;
  const count = total ? `${passed} of ${total}` : undefined;
  if (failed)
    return {
      title: plural(failed, "check failing", "checks failing"),
      count,
      icon: "exclamationmark.circle",
      tone: "danger",
    } as const;
  if (required)
    return {
      title: "Checks need attention",
      count: `${required} awaiting action`,
      icon: "exclamationmark.circle",
      tone: "warning",
    } as const;
  if (pending)
    return {
      title: "Checks running",
      count: `${pending} pending`,
      icon: "clock",
      tone: "warning",
    } as const;
  if (passed)
    return {
      title: passed === total ? "All checks passed" : "Checks completed",
      count,
      icon: "checkmark.circle",
      tone: "success",
    } as const;
  return {
    title: total ? "Checks completed" : "No checks reported",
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
      title: "Changes requested",
      count: plural(requested.length, "reviewer", "reviewers"),
      icon: "xmark.circle.fill",
      tone: "danger",
      reviews,
    } as const;
  if (approved.length)
    return {
      title:
        approved.length === 1 && approved[0]?.author
          ? `Approved by ${approved[0].author.login}`
          : "Reviews approved",
      count: `${approved.length} approved`,
      icon: "checkmark.circle",
      tone: "success",
      reviews,
    } as const;
  const commented = reviews.filter((review) => review.reviewState === "COMMENTED");
  if (commented.length && !pr.reviewers.length)
    return {
      title: "Reviews",
      count: `${commented.length} commented`,
      icon: "bubble.left",
      tone: "muted",
      reviews,
    } as const;
  return {
    title: pr.reviewers.length ? "Awaiting review" : "Request a review",
    count: pr.reviewers.length ? `${pr.reviewers.length} requested` : "None assigned",
    icon: "person.2",
    tone: "muted",
    reviews,
  } as const;
}

/** apps/mobile's pullRequestBranchSummary: the branch row's trailing value. */
export function pullRequestBranchSummary(
  pr: Pick<PullRequestDetail, "mergeability" | "baseComparison" | "behindBy" | "baseBranch">,
) {
  if (pr.mergeability === "conflicting") return "Has conflicts";
  if (pr.baseComparison === "behind")
    return pr.behindBy == null
      ? `behind ${pr.baseBranch}`
      : `${pr.behindBy} behind ${pr.baseBranch}`;
  if (pr.baseComparison === "up-to-date") return "Up to date";
  return pr.mergeability === "mergeable" ? "No conflicts" : "Not reported";
}

type ActionDetail = Pick<
  PullRequestDetail,
  "state" | "isDraft" | "mergeability" | "autoMergeEnabled" | "workflowApprovalsRequired"
> & {
  readonly capabilities: Pick<
    PullRequestDetail["capabilities"],
    "actions" | "mergeMethods" | "updateMethods" | "deleteBranch"
  >;
  readonly viewerPermissions: Pick<
    PullRequestDetail["viewerPermissions"],
    "actions" | "updateMethods"
  >;
  readonly mergeCapabilities: PullRequestDetail["mergeCapabilities"];
};

export const MERGE_METHOD_LABELS = {
  squash: "Squash and merge",
  merge: "Create a merge commit",
  rebase: "Rebase and merge",
  "fast-forward": "Fast-forward merge",
} as const satisfies Record<PullRequestMergeMethod, string>;

export const MERGE_METHOD_DESCRIPTIONS = {
  squash: "Combine the commits into one commit.",
  merge: "Keep the commits and add a merge commit.",
  rebase: "Add the commits without a merge commit.",
  "fast-forward": "Add the commits as they are. Needs the branch to contain the base.",
} as const satisfies Record<PullRequestMergeMethod, string>;

export function allowedMergeMethods(pr: ActionDetail) {
  return pr.capabilities.mergeMethods.filter((method) => pr.mergeCapabilities[method]);
}

/** The chosen method if the host still allows it, else squash, else the first it allows. */
export function resolveMergeMethod(pr: ActionDetail, selected: PullRequestMergeMethod | null) {
  const methods = allowedMergeMethods(pr);
  return (
    [selected, "squash" as const].find((method) => method != null && methods.includes(method)) ??
    methods[0]
  );
}

export const allowedUpdateMethods = (pr: ActionDetail) =>
  (pr.capabilities.updateMethods ?? []).filter((method) =>
    pr.viewerPermissions.updateMethods?.includes(method),
  );

/** Mirrors `apps/mobile`'s `canPerformPullRequestAction`. */
export function canPerformPullRequestAction(pr: ActionDetail, action: PullRequestAction) {
  if (!pr.capabilities.actions.includes(action) || !pr.viewerPermissions.actions.includes(action))
    return false;
  if (action === "reopen") return pr.state === "closed";
  if (action === "revert") return pr.state === "merged";
  if (action === "delete-branch")
    return pr.state !== "open" && pr.capabilities.deleteBranch === true;
  if (pr.state !== "open") return false;
  switch (action) {
    case "update-branch":
      return allowedUpdateMethods(pr).length > 0;
    case "approve-workflows":
      return (pr.workflowApprovalsRequired ?? 0) > 0;
    case "ready":
      return pr.isDraft;
    case "draft":
      return !pr.isDraft;
    case "merge":
      return !pr.isDraft && pr.mergeability !== "conflicting" && allowedMergeMethods(pr).length > 0;
    case "enable-auto-merge":
      return !pr.isDraft && pr.autoMergeEnabled === false && allowedMergeMethods(pr).length > 0;
    case "disable-auto-merge":
      return pr.autoMergeEnabled === true;
    default:
      return true;
  }
}

/** The first thing keeping the pull request from merging, or null when it can. */
export function mergeUnavailableReason(pr: ActionDetail, canWrite: boolean) {
  if (pr.state === "merged") return "This pull request has been merged.";
  if (pr.state === "closed") return "Reopen this pull request before merging.";
  if (!canWrite) return "This device can't change source control on this environment.";
  if (!pr.capabilities.actions.includes("merge"))
    return "This provider does not support merging here.";
  if (!pr.viewerPermissions.actions.includes("merge"))
    return "Your account cannot merge this pull request.";
  if (pr.isDraft) return "Mark this draft ready for review before merging.";
  if (pr.mergeability === "conflicting") return "Resolve the branch conflicts before merging.";
  if (!allowedMergeMethods(pr).length) return "This repository has no available merge methods.";
  return null;
}

/** State actions shown under merge, in the RN app's order. Merge and auto-merge have their own. */
export const STATE_ACTIONS = [
  { action: "ready", label: "Mark ready for review", icon: "checkmark.circle" },
  { action: "update-branch", label: "Update branch", icon: "arrow.up.circle" },
  { action: "approve-workflows", label: "Approve workflows", icon: "checkmark" },
  { action: "draft", label: "Convert to draft", icon: "pencil" },
  { action: "reopen", label: "Reopen pull request", icon: "arrow.clockwise" },
  { action: "close", label: "Close pull request", icon: "xmark", destructive: true },
  { action: "delete-branch", label: "Delete branch", icon: "trash", destructive: true },
] as const satisfies ReadonlyArray<{
  action: PullRequestAction;
  label: string;
  icon: string;
  destructive?: true;
}>;

export function reviewVerdictLabel(reviewState: string | null) {
  switch (normalizedReviewState(reviewState)) {
    case "APPROVED":
      return { label: "approved", icon: "checkmark.circle", tone: "success" } as const;
    case "CHANGES_REQUESTED":
      return { label: "requested changes", icon: "xmark.circle", tone: "danger" } as const;
    case "DISMISSED":
      return { label: "review dismissed", icon: "minus.circle", tone: "muted" } as const;
    case "COMMENTED":
      return { label: "reviewed", icon: "eye", tone: "muted" } as const;
    default:
      return null;
  }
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
    return { icon: "person.fill.xmark", tone: "danger" } as const;
  if (entry.reviewDecision === "approved")
    return { icon: "person.fill.checkmark", tone: "success" } as const;
  if (entry.viewerReviewRequested) return { icon: "person.badge.clock", tone: "warning" } as const;
  if (entry.reviewDecision === "review-required")
    return { icon: "person.badge.clock", tone: "muted" } as const;
  return null;
}

/** apps/mobile's `pullRequestConflict`: open, ready pull requests that conflict with their base. */
export const pullRequestHasConflict = (
  entry: Pick<PullRequestListEntry, "state" | "isDraft" | "mergeability">,
) => entry.state === "open" && !entry.isDraft && entry.mergeability === "conflicting";
