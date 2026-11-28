import {
  pullRequestConversationThreads,
  type PullRequestAction,
  type PullRequestActivity,
  type PullRequestCheck,
  type PullRequestComment,
  type PullRequestCommit,
  type PullRequestDetail,
  type PullRequestListEntry,
  type PullRequestMergeMethod,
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

export function pullRequestListBadges(
  entry: Pick<
    PullRequestListEntry,
    | "state"
    | "isDraft"
    | "mergeability"
    | "checksState"
    | "reviewDecision"
    | "viewerReviewRequested"
  >,
) {
  const badges: Array<{ readonly label: string; readonly icon: string; readonly tone: Tone }> = [];
  if (entry.checksState === "failing")
    badges.push({ label: "Failing", icon: "xmark.circle.fill", tone: "danger" });
  else if (entry.checksState === "pending")
    badges.push({ label: "Running", icon: "clock", tone: "warning" });
  else if (entry.checksState === "passing")
    badges.push({ label: "Passing", icon: "checkmark.circle", tone: "success" });
  if (entry.reviewDecision === "changes-requested")
    badges.push({ label: "Changes", icon: "person.fill.xmark", tone: "danger" });
  else if (entry.reviewDecision === "approved")
    badges.push({ label: "Approved", icon: "person.fill.checkmark", tone: "success" });
  else if (entry.viewerReviewRequested)
    badges.push({ label: "Your review", icon: "person.badge.clock", tone: "warning" });
  else if (entry.reviewDecision === "review-required")
    badges.push({ label: "Review", icon: "person.badge.clock", tone: "muted" });
  if (entry.state === "open" && !entry.isDraft && entry.mergeability === "conflicting")
    badges.push({ label: "Conflicts", icon: "exclamationmark.triangle", tone: "danger" });
  return badges;
}

export function checkStatus(check: PullRequestCheck) {
  switch (check.status) {
    case "success":
      return { label: "Passed", icon: "checkmark.circle", tone: "success" } as const;
    case "failure":
      return { label: "Failed", icon: "xmark.circle", tone: "danger" } as const;
    case "action-required":
      return { label: "Action required", icon: "exclamationmark.circle", tone: "warning" } as const;
    case "pending":
      return { label: "Pending", icon: "clock", tone: "warning" } as const;
    case "cancelled":
      return { label: "Cancelled", icon: "minus.circle", tone: "danger" } as const;
    case "skipped":
      return { label: "Skipped", icon: "slash.circle", tone: "muted" } as const;
    case "neutral":
      return { label: "Neutral", icon: "minus.circle", tone: "muted" } as const;
  }
}

const plural = (count: number, one: string, other: string) =>
  `${count} ${count === 1 ? one : other}`;

export function pullRequestChecksSummary(checks: ReadonlyArray<PullRequestCheck>) {
  const failed = checks.filter((c) => c.status === "failure" || c.status === "cancelled").length;
  const required = checks.filter((c) => c.status === "action-required").length;
  const pending = checks.filter((c) => c.status === "pending").length;
  const passed = checks.filter((c) => c.status === "success").length;
  const total = checks.length;
  if (failed)
    return {
      title: plural(failed, "check failing", "checks failing"),
      detail: `${passed} of ${total} passed`,
      icon: "xmark.circle.fill",
      tone: "danger",
    } as const;
  if (required)
    return {
      title: "Checks need attention",
      detail: `${required} awaiting action`,
      icon: "exclamationmark.circle",
      tone: "warning",
    } as const;
  if (pending)
    return {
      title: "Checks running",
      detail: `${pending} pending`,
      icon: "clock",
      tone: "warning",
    } as const;
  if (passed)
    return {
      title: passed === total ? "All checks passed" : "Checks completed",
      detail: `${passed} of ${total}`,
      icon: "checkmark.circle",
      tone: "success",
    } as const;
  return {
    title: total ? "Checks completed" : "No checks reported",
    detail: total ? `${total} completed` : "",
    icon: "minus.circle",
    tone: "muted",
  } as const;
}

// GitHub and Forgejo send uppercase review states; Bitbucket and GitCafe send lowercase.
const normalizedReviewState = (state: string | null) => state?.toUpperCase().replaceAll("-", "_");

/** Each reviewer's latest verdict; an approval older than the newest commit is outdated. */
export function pullRequestReviewSummary(
  pr: Pick<PullRequestDetail, "reviewers">,
  activity: Pick<PullRequestActivity, "comments" | "commits"> | null,
) {
  const latest = new Map<string, PullRequestComment>();
  for (const review of activity?.comments ?? []) {
    const state = normalizedReviewState(review.reviewState);
    if (review.kind !== "review" || !state) continue;
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(state)) continue;
    const key = review.author?.login ?? review.id;
    const previous = latest.get(key);
    if (!previous || Date.parse(review.createdAt) >= Date.parse(previous.createdAt))
      latest.set(key, { ...review, reviewState: state });
  }
  const newestCommit = Math.max(
    0,
    ...(activity?.commits.map((commit) => Date.parse(commit.committedDate)) ?? []),
  );
  const verdicts = [...latest.values()].filter((review) => review.reviewState !== "DISMISSED");
  const requested = verdicts.filter((review) => review.reviewState === "CHANGES_REQUESTED");
  const approved = verdicts.filter(
    (review) => review.reviewState === "APPROVED" && Date.parse(review.createdAt) >= newestCommit,
  );
  if (requested.length)
    return {
      title: "Changes requested",
      detail: plural(requested.length, "reviewer", "reviewers"),
      icon: "xmark.circle.fill",
      tone: "danger",
    } as const;
  if (approved.length)
    return {
      title:
        approved.length === 1 && approved[0]?.author
          ? `Approved by ${approved[0].author.login}`
          : "Reviews approved",
      detail: `${approved.length} approved`,
      icon: "checkmark.circle",
      tone: "success",
    } as const;
  return {
    title: pr.reviewers.length ? "Awaiting review" : "No reviewers",
    detail: pr.reviewers.length
      ? pr.reviewers.map((reviewer) => reviewer.login).join(", ")
      : "None assigned",
    icon: "person.2",
    tone: "muted",
  } as const;
}

export function pullRequestBranchSummary(
  pr: Pick<PullRequestDetail, "mergeability" | "baseComparison" | "behindBy" | "baseBranch">,
) {
  if (pr.mergeability === "conflicting")
    return { title: "Has conflicts", icon: "exclamationmark.triangle", tone: "danger" } as const;
  if (pr.baseComparison === "behind")
    return {
      title:
        pr.behindBy == null
          ? `Behind ${pr.baseBranch}`
          : `${plural(pr.behindBy, "commit", "commits")} behind ${pr.baseBranch}`,
      icon: "arrow.down.circle",
      tone: "warning",
    } as const;
  if (pr.baseComparison === "up-to-date")
    return { title: "Up to date", icon: "checkmark.circle", tone: "success" } as const;
  return pr.mergeability === "mergeable"
    ? ({ title: "No conflicts", icon: "checkmark.circle", tone: "success" } as const)
    : ({ title: "Mergeability not reported", icon: "questionmark.circle", tone: "muted" } as const);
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

export type TimelineEntry =
  | { readonly kind: "comment"; readonly comment: PullRequestComment }
  | {
      readonly kind: "commits";
      readonly id: string;
      readonly commits: ReadonlyArray<PullRequestCommit>;
    };

/**
 * The conversation in reading order: comments and reviews, with each run of consecutive commits
 * folded into one entry. Comments that belong to a code review thread are left out; the trial
 * does not show code review.
 */
export function pullRequestTimeline(activity: PullRequestActivity): ReadonlyArray<TimelineEntry> {
  const threaded = new Set(
    pullRequestConversationThreads(activity).flatMap((thread) =>
      thread.comments.map((comment) => comment.id),
    ),
  );
  const events = [
    ...activity.comments
      .filter(
        (comment) =>
          !threaded.has(comment.id) &&
          comment.kind !== "review-comment" &&
          (comment.body.trim() !== "" || comment.kind === "review"),
      )
      .map((comment) => ({ at: Date.parse(comment.createdAt), comment, commit: null })),
    ...activity.commits.map((commit) => ({
      at: Date.parse(commit.committedDate),
      comment: null,
      commit,
    })),
  ].sort((left, right) => left.at - right.at);
  const entries: TimelineEntry[] = [];
  for (const event of events) {
    if (event.comment) {
      entries.push({ kind: "comment", comment: event.comment });
      continue;
    }
    const last = entries.at(-1);
    if (last?.kind === "commits")
      entries[entries.length - 1] = {
        ...last,
        commits: [...last.commits, event.commit],
      };
    else entries.push({ kind: "commits", id: event.commit.oid, commits: [event.commit] });
  }
  return entries;
}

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
