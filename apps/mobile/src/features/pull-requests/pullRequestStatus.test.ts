import type {
  PullRequestActivity,
  PullRequestCheck,
  PullRequestComment,
} from "@t3tools/contracts/pullRequest";
import { describe, expect, it } from "vite-plus/test";
import {
  pullRequestChecksStatus,
  pullRequestChecksSummary,
  pullRequestReviewSummary,
} from "./pullRequestStatus";

const author = { login: "julius", name: null, avatarUrl: null };
function review(state: string, at: string): PullRequestComment {
  return {
    id: `${state}:${at}`,
    kind: "review",
    author,
    body: "",
    createdAt: at,
    url: null,
    path: null,
    reviewState: state,
  };
}
function activity(
  comments: readonly PullRequestComment[],
): Pick<PullRequestActivity, "comments" | "commits"> {
  return { comments, commits: [] };
}
function check(status: PullRequestCheck["status"]): PullRequestCheck {
  return { name: status, status, url: null, description: null };
}

describe("mobile overview review status", () => {
  it("uses each reviewer's latest verdict even when history arrives out of order", () => {
    const result = pullRequestReviewSummary(
      { reviewers: [] },
      activity([
        review("CHANGES_REQUESTED", "2026-10-10T10:00:00Z"),
        review("APPROVED", "2026-10-10T09:00:00Z"),
      ]),
    );
    expect(result.title).toBe("Changes requested");
    expect(result.reviews).toHaveLength(1);
  });

  it("does not claim a dismissed approval or an approval preceding the latest commit", () => {
    const approved = review("APPROVED", "2026-10-10T09:00:00Z");
    expect(
      pullRequestReviewSummary(
        { reviewers: [] },
        activity([approved, review("DISMISSED", "2026-10-10T10:00:00Z")]),
      ).reviews,
    ).toEqual([]);
    const partial = pullRequestReviewSummary(
      { reviewers: [author] },
      { ...activity([{ ...approved, approvalConfirmed: false }]), currentApprovers: [author] },
    );
    expect(partial.title).toBe("Approved by julius");
    const result = pullRequestReviewSummary(
      { reviewers: [author] },
      {
        comments: [approved],
        commits: [
          { oid: "abc123", messageHeadline: "Update", committedDate: "2026-10-10T10:00:00Z" },
        ],
      },
    );
    expect(result.title).toBe("Awaiting review");
    expect(result.reviews.map((review) => review.outdated)).toEqual([true]);
  });

  it("keeps an approval when a later review only comments, and normalizes provider spelling", () => {
    const result = pullRequestReviewSummary(
      { reviewers: [] },
      activity([
        review("approved", "2026-10-10T09:00:00Z"),
        review("COMMENTED", "2026-10-10T10:00:00Z"),
      ]),
    );
    expect(result.title).toBe("Approved by julius");
    expect(result.reviews).toHaveLength(1);
    expect(
      pullRequestReviewSummary(
        { reviewers: [] },
        activity([review("changes-requested", "2026-10-10T11:00:00Z")]),
      ).title,
    ).toBe("Changes requested");
  });
});

describe("mobile overview check status", () => {
  it("prioritizes failed checks while others are running", () => {
    expect(
      pullRequestChecksSummary({ checks: [check("success"), check("pending"), check("failure")] }),
    ).toMatchObject({ title: "1 check failing", count: "1 of 3" });
    expect(
      pullRequestChecksSummary({ checks: [check("success"), check("cancelled")] }),
    ).toMatchObject({ title: "1 check failing", tint: "accent-danger-foreground" });
  });

  it("draws pending checks as waiting only while none of them runs", () => {
    const queued = { ...check("pending"), waiting: true };
    const waiting = { title: "Checks waiting", icon: "circle.dashed.inset.filled" };
    const running = { title: "Checks running", icon: "clock" };
    expect(pullRequestChecksSummary({ checks: [check("success"), queued] })).toMatchObject(waiting);
    expect(pullRequestChecksSummary({ checks: [queued, check("pending")] })).toMatchObject(running);
    // A summary without the flag comes from a host that cannot tell, so it stays as it was.
    expect(
      [true, false, undefined].map((flag) => pullRequestChecksStatus("pending", flag).icon),
    ).toEqual([waiting.icon, running.icon, running.icon]);
    expect(pullRequestChecksStatus("failing", true).icon).toBe("xmark.circle.fill");
  });
});
