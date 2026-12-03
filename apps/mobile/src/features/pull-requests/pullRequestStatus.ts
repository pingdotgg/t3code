import type {
  PullRequestActivity,
  PullRequestCheck,
  PullRequestChecksState,
  PullRequestDetail,
  PullRequestListEntry,
  PullRequestMergeability,
} from "@t3tools/contracts";
import { msg, plural, part, type Msg } from "gt-react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { m, type MessageResolver } from "../../i18n/messages";
import { PullRequestGlyph } from "./pullRequestGlyphs";

const STATES = {
  open: {
    label: msg({ context: "pull request state" })`Open`,
    icon: PullRequestGlyph.pullRequest,
    tint: "accent-adaptive-emerald-600-400",
    text: "text-adaptive-emerald-600-400",
    background: "bg-adaptive-emerald-500-a12-a16",
  },
  merged: {
    label: msg({ context: "pull request state" })`Merged`,
    icon: PullRequestGlyph.merged,
    tint: "accent-adaptive-violet-600-400",
    text: "text-adaptive-violet-600-400",
    background: "bg-adaptive-violet-500-a12-a16",
  },
  closed: {
    label: msg({ context: "pull request state" })`Closed`,
    icon: PullRequestGlyph.closed,
    tint: "accent-danger-foreground",
    text: "text-danger-foreground",
    background: "bg-danger",
  },
  draft: {
    label: msg({ context: "pull request state" })`Draft`,
    icon: PullRequestGlyph.draft,
    tint: "accent-icon-muted",
    text: "text-foreground-muted",
    background: "bg-grouped-card",
  },
} satisfies Record<
  string,
  { label: string | Msg; icon: AppSymbolName; tint: string; text: string; background: string }
>;

export function pullRequestStatus(
  pr: Pick<PullRequestListEntry, "state" | "isDraft">,
  resolve: MessageResolver = m,
) {
  const status = STATES[pr.isDraft && pr.state === "open" ? "draft" : pr.state];
  return { ...status, label: resolve(status.label) };
}

export function pullRequestConflict(
  pr: {
    readonly state: PullRequestListEntry["state"];
    readonly isDraft: boolean;
    readonly mergeability?: PullRequestMergeability | undefined;
    readonly baseBranch?: string | undefined;
  },
  resolve: MessageResolver = m,
) {
  if (pr.state !== "open" || pr.isDraft || pr.mergeability !== "conflicting") return null;
  return {
    label: pr.baseBranch
      ? resolve(msg`Conflicts with ${{ branch: pr.baseBranch }}`)
      : resolve(msg("Has conflicts")),
  };
}

export function checkStatus(check: PullRequestCheck, resolve: MessageResolver = m) {
  switch (check.status) {
    case "success":
      return {
        label: resolve(msg({ context: "CI check status" })`Passed`),
        icon: "checkmark.circle",
        tint: "accent-adaptive-emerald-600-400",
      } as const;
    case "failure":
      return {
        label: resolve(msg({ context: "CI check status" })`Failed`),
        icon: "exclamationmark.circle",
        tint: "accent-danger-foreground",
      } as const;
    case "action-required":
      return {
        label: resolve(msg({ context: "CI check status" })`Action required`),
        icon: "exclamationmark.circle",
        tint: "accent-warning-foreground",
      } as const;
    case "pending":
      return {
        label: resolve(msg({ context: "CI check status" })`Pending`),
        icon: "clock",
        tint: "accent-warning-foreground",
      } as const;
    case "cancelled":
      return {
        label: resolve(msg({ context: "CI check status" })`Cancelled`),
        icon: "minus",
        tint: "accent-icon-muted",
      } as const;
    case "skipped":
      return {
        label: resolve(msg({ context: "CI check status" })`Skipped`),
        icon: "slash.circle",
        tint: "accent-icon-muted",
      } as const;
    case "neutral":
      return {
        label: resolve(msg({ context: "CI check status" })`Neutral`),
        icon: "minus",
        tint: "accent-icon-muted",
      } as const;
  }
}

export function isFailingCheck(check: PullRequestCheck) {
  return check.status === "failure" || check.status === "cancelled";
}

export function pullRequestChecksSummary(
  pr: Pick<PullRequestDetail, "checks">,
  resolve: MessageResolver = m,
) {
  const failed = pr.checks.filter(isFailingCheck).length;
  const required = pr.checks.filter((check) => check.status === "action-required").length;
  const pending = pr.checks.filter((check) => check.status === "pending").length;
  const passed = pr.checks.filter((check) => check.status === "success").length;
  const total = pr.checks.length;
  const count = total ? resolve(msg`${{ passed }} of ${{ total }}`) : undefined;
  if (failed) {
    const failing = resolve(
      msg`${plural(
        { count: failed },
        {
          one: part`${{ count: failed }} check failing`,
          other: part`${{ count: failed }} checks failing`,
        },
      )}`,
    );
    return {
      label: failing,
      title: failing,
      count,
      icon: "exclamationmark.circle",
      tint: "accent-danger-foreground",
    } as const;
  }
  if (required)
    return {
      label: resolve(
        msg`${plural(
          { count: required },
          {
            one: part`${{ count: required }} needs attention`,
            other: part`${{ count: required }} need attention`,
          },
        )}`,
      ),
      title: resolve(msg("Checks need attention")),
      count: resolve(
        msg`${plural(
          { count: required },
          {
            one: part`${{ count: required }} awaiting action`,
            other: part`${{ count: required }} awaiting action`,
          },
        )}`,
      ),
      icon: "exclamationmark.circle",
      tint: "accent-warning-foreground",
    } as const;
  if (pending)
    return {
      label: resolve(
        msg`${plural(
          { count: pending },
          {
            one: part`${{ count: pending }} pending`,
            other: part`${{ count: pending }} pending`,
          },
        )}`,
      ),
      title: resolve(msg("Checks running")),
      count: resolve(
        msg`${plural(
          { count: pending },
          {
            one: part`${{ count: pending }} pending`,
            other: part`${{ count: pending }} pending`,
          },
        )}`,
      ),
      icon: "clock",
      tint: "accent-warning-foreground",
    } as const;
  if (passed)
    return {
      label: resolve(msg`${{ passed }} of ${{ total }} passed`),
      title:
        passed === total ? resolve(msg("All checks passed")) : resolve(msg("Checks completed")),
      count,
      icon: "checkmark.circle",
      tint: "accent-adaptive-emerald-600-400",
    } as const;
  return {
    label: total
      ? resolve(
          msg`${plural(
            { count: total },
            {
              one: part`${{ count: total }} completed`,
              other: part`${{ count: total }} completed`,
            },
          )}`,
        )
      : resolve(msg("No checks reported")),
    title: total ? resolve(msg("Checks completed")) : resolve(msg("No checks reported")),
    count,
    icon: "minus",
    tint: "accent-icon-muted",
  } as const;
}

// GitHub and Forgejo send uppercase review states; Bitbucket and GitCafe send lowercase.
export function normalizedReviewState(reviewState: string | null) {
  return reviewState?.toUpperCase().replaceAll("-", "_");
}

export function pullRequestReviewSummary(
  pr: Pick<PullRequestDetail, "reviewers">,
  activity:
    | (Pick<PullRequestActivity, "comments" | "commits"> &
        Pick<Partial<PullRequestActivity>, "reviewers">)
    | null,
  resolve: MessageResolver = m,
) {
  const latest = new Map<string, PullRequestActivity["comments"][number]>();
  const comments = new Map<string, PullRequestActivity["comments"][number]>();
  for (const review of activity?.comments ?? []) {
    const state = normalizedReviewState(review.reviewState);
    if (review.kind !== "review" || !state) continue;
    const key = review.author?.login ?? review.id;
    if (state === "COMMENTED") {
      const previous = comments.get(key);
      if (!previous || Date.parse(review.createdAt) >= Date.parse(previous.createdAt))
        comments.set(key, { ...review, reviewState: state });
      continue;
    }
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(state)) continue;
    const previous = latest.get(key);
    if (!previous || Date.parse(review.createdAt) >= Date.parse(previous.createdAt))
      latest.set(key, { ...review, reviewState: state });
  }
  const newestCommit = Math.max(
    0,
    ...(activity?.commits.map((commit) => Date.parse(commit.committedDate)) ?? []),
  );
  const reviewers = activity?.reviewers ?? pr.reviewers;
  const historicalReviews = [
    ...[...latest.values()].filter((review) => review.reviewState !== "DISMISSED"),
    ...[...comments.entries()].filter(([key]) => !latest.has(key)).map(([, review]) => review),
  ].map((review) => ({
    ...review,
    outdated: review.reviewState === "APPROVED" && Date.parse(review.createdAt) < newestCommit,
  }));
  const reviews = [
    ...historicalReviews.filter(
      (review) =>
        !reviewers.some(
          (reviewer) =>
            reviewer.state !== undefined &&
            reviewer.login.toLowerCase() === review.author?.login.toLowerCase(),
        ),
    ),
    ...reviewers.flatMap((reviewer) =>
      reviewer.state === "approved" ||
      reviewer.state === "changes-requested" ||
      reviewer.state === "reviewed"
        ? [
            {
              id: `reviewer:${reviewer.login}`,
              author: reviewer,
              reviewState:
                reviewer.state === "approved"
                  ? "APPROVED"
                  : reviewer.state === "changes-requested"
                    ? "CHANGES_REQUESTED"
                    : "COMMENTED",
              outdated: false,
            },
          ]
        : [],
    ),
  ];
  const requested = reviews.filter((review) => review.reviewState === "CHANGES_REQUESTED");
  const approved = reviews.filter(
    (review) => review.reviewState === "APPROVED" && !review.outdated,
  );
  if (requested.length)
    return {
      title: resolve(msg("Changes requested")),
      count: resolve(
        msg`${plural(
          { count: requested.length },
          {
            one: part`${{ count: requested.length }} reviewer`,
            other: part`${{ count: requested.length }} reviewers`,
          },
        )}`,
      ),
      icon: "xmark.circle.fill",
      tint: "accent-danger-foreground",
      reviews,
    } as const;
  if (reviewers.some((reviewer) => reviewer.state === "reviewing"))
    return {
      title: resolve(msg("Review in progress")),
      count: "",
      icon: "clock",
      tint: "accent-icon-muted",
      reviews,
    } as const;
  if (approved.length)
    return {
      title:
        approved.length === 1 && approved[0]?.author
          ? resolve(msg`Approved by ${{ login: approved[0].author.login }}`)
          : resolve(msg("Reviews approved")),
      count: resolve(
        msg`${plural(
          { count: approved.length },
          {
            one: part`${{ count: approved.length }} approved`,
            other: part`${{ count: approved.length }} approved`,
          },
        )}`,
      ),
      icon: "checkmark.circle",
      tint: "accent-adaptive-emerald-600-400",
      reviews,
    } as const;
  const commented = reviews.filter((review) => review.reviewState === "COMMENTED");
  if (
    commented.length &&
    !reviewers.some((reviewer) => reviewer.state === undefined || reviewer.state === "requested")
  )
    return {
      title: resolve(msg("Reviews")),
      count: resolve(
        msg`${plural(
          { count: commented.length },
          {
            one: part`${{ count: commented.length }} commented`,
            other: part`${{ count: commented.length }} commented`,
          },
        )}`,
      ),
      icon: "bubble.left",
      tint: "accent-icon-muted",
      reviews,
    } as const;
  const awaiting = reviewers.filter(
    (reviewer) => reviewer.state === undefined || reviewer.state === "requested",
  ).length;
  return {
    title: reviewers.length ? resolve(msg("Awaiting review")) : resolve(msg("Request a review")),
    count: reviewers.length
      ? resolve(
          msg`${plural(
            { count: awaiting },
            {
              one: part`${{ count: awaiting }} requested`,
              other: part`${{ count: awaiting }} requested`,
            },
          )}`,
        )
      : resolve(msg("None assigned")),
    icon: "person.2",
    tint: "accent-icon-muted",
    reviews,
  } as const;
}

export function pullRequestBranchSummary(
  pr: Pick<PullRequestDetail, "mergeability" | "baseComparison" | "behindBy" | "baseBranch">,
  resolve: MessageResolver = m,
) {
  if (pr.mergeability === "conflicting") return resolve(msg("Has conflicts"));
  if (pr.baseComparison === "behind")
    return pr.behindBy == null
      ? resolve(msg`behind ${{ branch: pr.baseBranch }}`)
      : resolve(
          msg`${plural(
            { count: pr.behindBy },
            {
              one: part`${{ count: pr.behindBy }} behind ${{ branch: pr.baseBranch }}`,
              other: part`${{ count: pr.behindBy }} behind ${{ branch: pr.baseBranch }}`,
            },
          )}`,
        );
  if (pr.baseComparison === "up-to-date") return resolve(msg("Up to date"));
  return pr.mergeability === "mergeable"
    ? resolve(msg("No conflicts"))
    : resolve(msg("Not reported"));
}

export function pullRequestChecksStatus(state: PullRequestChecksState) {
  if (state === "passing")
    return { icon: "checkmark.circle", tint: "accent-adaptive-emerald-600-400" } as const;
  if (state === "failing")
    return { icon: "xmark.circle.fill", tint: "accent-danger-foreground" } as const;
  return { icon: "clock", tint: "accent-warning-foreground" } as const;
}
