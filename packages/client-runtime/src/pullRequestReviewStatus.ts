import type { PullRequestActor, PullRequestReviewStatus } from "@t3tools/contracts/pullRequest";
import { msg, type M } from "gt-i18n";

const labels = {
  approved: msg("Approved"),
  "changes-requested": msg("Changes requested"),
  pending: msg({ context: "Status of an individual reviewer on a pull request" })`Review requested`,
  reviewed: msg("Reviewed"),
  "in-progress": msg("Review in progress"),
  failed: msg("Review failed"),
  withdrawn: msg("Approval withdrawn"),
};

export function presentPullRequestReviewStatus(
  status: PullRequestReviewStatus | undefined,
  requested: readonly PullRequestActor[],
  resolve: M,
) {
  if (!status) return undefined;
  const reviewers = new Map(
    status.reviewers.map((review) => [review.actor.login.toLowerCase(), review]),
  );
  for (const actor of requested) {
    const key = actor.login.toLowerCase();
    if (!reviewers.has(key)) reviewers.set(key, { actor, state: "pending" });
  }
  return {
    title: resolve(
      status.reviewers.some((r) => r.state === "changes-requested")
        ? msg("Changes requested")
        : msg("Reviews"),
    ),
    reviews: [...reviewers.values()].map(({ actor, state }) => ({
      id: actor.login,
      author: actor,
      reviewState:
        state === "approved"
          ? "APPROVED"
          : state === "changes-requested"
            ? "CHANGES_REQUESTED"
            : state,
      label: resolve(labels[state]),
      showLabel: state !== "approved" && state !== "changes-requested" && state !== "pending",
      outdated: false,
    })),
  };
}
