import type {
  PullRequestAction,
  PullRequestActivity,
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
  PullRequestListEntry,
  PullRequestMergeMethod,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import type { Theme } from "../../ui/theme.ts";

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

/** `label` is a `msg()` string; resolve it where it renders. */
export function pullRequestStatus(pr: Pick<PullRequestListEntry, "state" | "isDraft">) {
  if (pr.state === "merged")
    return {
      label: msg("Merged", { $context: "pull request state" }),
      icon: "arrow.triangle.merge",
      tone: "merged",
    } as const;
  if (pr.state === "closed")
    return {
      label: msg("Closed", { $context: "pull request state" }),
      icon: "git.pull-request.closed",
      tone: "danger",
    } as const;
  if (pr.isDraft)
    return {
      label: msg("Draft", { $context: "pull request state" }),
      icon: "git.pull-request.draft",
      tone: "muted",
    } as const;
  return {
    label: msg("Open", { $context: "pull request state" }),
    icon: "arrow.triangle.pull",
    tone: "success",
  } as const;
}

export function checkStatus(check: PullRequestCheck, resolve: MessageResolver) {
  switch (check.status) {
    case "success":
      return {
        label: resolve(msg("Passed", { $context: "CI check status" })),
        icon: "checkmark.circle",
        tone: "success",
      } as const;
    case "failure":
      return {
        label: resolve(msg("Failed", { $context: "CI check status" })),
        icon: "exclamationmark.circle",
        tone: "danger",
      } as const;
    case "action-required":
      return {
        label: resolve(msg("Action required", { $context: "CI check status" })),
        icon: "exclamationmark.circle",
        tone: "warning",
      } as const;
    case "pending":
      return {
        label: resolve(msg("Pending", { $context: "CI check status" })),
        icon: "clock",
        tone: "warning",
      } as const;
    case "cancelled":
      return {
        label: resolve(msg("Cancelled", { $context: "CI check status" })),
        icon: "minus",
        tone: "muted",
      } as const;
    case "skipped":
      return {
        label: resolve(msg("Skipped", { $context: "CI check status" })),
        icon: "slash.circle",
        tone: "muted",
      } as const;
    case "neutral":
      return {
        label: resolve(msg("Neutral", { $context: "CI check status" })),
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
  const count = total ? resolve(msg("{passed} of {total}", { passed, total })) : undefined;
  if (failed)
    return {
      title: resolve(
        msg("{count, plural, one {{count} check failing} other {{count} checks failing}}", {
          count: failed,
        }),
      ),
      count,
      icon: "exclamationmark.circle",
      tone: "danger",
    } as const;
  if (required)
    return {
      title: resolve(msg("Checks need attention")),
      count: resolve(
        msg("{count, plural, one {{count} awaiting action} other {{count} awaiting action}}", {
          count: required,
        }),
      ),
      icon: "exclamationmark.circle",
      tone: "warning",
    } as const;
  if (pending)
    return {
      title: resolve(msg("Checks running")),
      count: resolve(
        msg("{count, plural, one {{count} pending} other {{count} pending}}", { count: pending }),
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
        msg("{count, plural, one {{count} reviewer} other {{count} reviewers}}", {
          count: requested.length,
        }),
      ),
      icon: "xmark.circle.fill",
      tone: "danger",
      reviews,
    } as const;
  if (approved.length)
    return {
      title:
        approved.length === 1 && approved[0]?.author
          ? resolve(msg("Approved by {login}", { login: approved[0].author.login }))
          : resolve(msg("Reviews approved")),
      count: resolve(
        msg("{count, plural, one {{count} approved} other {{count} approved}}", {
          count: approved.length,
        }),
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
        msg("{count, plural, one {{count} commented} other {{count} commented}}", {
          count: commented.length,
        }),
      ),
      icon: "bubble.left",
      tone: "muted",
      reviews,
    } as const;
  return {
    title: pr.reviewers.length ? resolve(msg("Awaiting review")) : resolve(msg("Request a review")),
    count: pr.reviewers.length
      ? resolve(
          msg("{count, plural, one {{count} requested} other {{count} requested}}", {
            count: pr.reviewers.length,
          }),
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
      ? resolve(msg("behind {branch}", { branch: pr.baseBranch }))
      : resolve(
          msg("{count, plural, one {{count} behind {branch}} other {{count} behind {branch}}}", {
            count: pr.behindBy,
            branch: pr.baseBranch,
          }),
        );
  if (pr.baseComparison === "up-to-date") return resolve(msg("Up to date"));
  return pr.mergeability === "mergeable"
    ? resolve(msg("No conflicts"))
    : resolve(msg("Not reported"));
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

/** `msg()` strings; resolve them where they render. */
export const MERGE_METHOD_LABELS = {
  squash: msg("Squash and merge"),
  merge: msg("Create a merge commit"),
  rebase: msg("Rebase and merge"),
  "fast-forward": msg("Fast-forward merge"),
} as const satisfies Record<PullRequestMergeMethod, string>;

export function allowedMergeMethods(pr: ActionDetail) {
  return pr.capabilities.mergeMethods.filter((method) => pr.mergeCapabilities[method]);
}

/** The chosen method, project default, saved preference, squash, or first allowed method. */
export function resolveMergeMethod(
  pr: ActionDetail,
  selected: PullRequestMergeMethod | null,
  projectDefault?: PullRequestMergeMethod | null,
  savedPreference?: PullRequestMergeMethod | null,
) {
  const methods = allowedMergeMethods(pr);
  return (
    [selected, projectDefault, savedPreference, "squash" as const].find(
      (method) => method != null && methods.includes(method),
    ) ?? methods[0]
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
export function mergeUnavailableReason(
  pr: ActionDetail,
  canWrite: boolean,
  /** `changeRequestTermKind` of the host's noun. */
  kind: "pr" | "mr" | "cr",
  resolve: MessageResolver,
) {
  if (pr.state === "merged")
    return resolve(
      msg(
        "This {term, select, mr {merge request} cr {change request} other {pull request}} has been merged.",
        { term: kind },
      ),
    );
  if (pr.state === "closed")
    return resolve(
      msg(
        "Reopen this {term, select, mr {merge request} cr {change request} other {pull request}} before merging.",
        { term: kind },
      ),
    );
  if (!canWrite) return resolve(msg("This environment connection is read-only."));
  if (!pr.capabilities.actions.includes("merge"))
    return resolve(msg("This provider does not support merging here."));
  if (!pr.viewerPermissions.actions.includes("merge"))
    return resolve(
      msg(
        "Your account cannot merge this {term, select, mr {merge request} cr {change request} other {pull request}}.",
        { term: kind },
      ),
    );
  if (pr.isDraft) return resolve(msg("Mark this draft ready for review before merging."));
  if (pr.mergeability === "conflicting")
    return resolve(msg("Resolve the branch conflicts before merging."));
  if (!allowedMergeMethods(pr).length)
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
