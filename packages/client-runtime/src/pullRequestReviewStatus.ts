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
  // `requested` updates as soon as a reviewer is removed, so it decides who is still pending.
  const reviewers = new Map(
    status.reviewers
      .filter((review) => review.state !== "pending")
      .map((review) => [review.actor.login.toLowerCase(), review]),
  );
  const changesRequested = status.reviewers.some((review) => review.state === "changes-requested");
  const title = changesRequested
    ? resolve(msg("Changes requested"))
    : reviewers.size > 0
      ? resolve(msg("Reviews"))
      : null;
  for (const actor of requested) {
    const key = actor.login.toLowerCase();
    if (!reviewers.has(key)) reviewers.set(key, { actor, state: "pending" });
  }
  return {
    /** Null while nobody has reviewed: the client's own title for that applies. */
    title,
    changesRequested,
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
