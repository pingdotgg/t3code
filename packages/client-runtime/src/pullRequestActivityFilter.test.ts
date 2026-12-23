import { describe, expect, it } from "vite-plus/test";
import {
  IsoDateTime,
  type PullRequestActivity,
  type PullRequestActor,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { DEFAULT_ACTIVITY_FILTER, filterPullRequestActivity } from "./pullRequestActivityFilter.ts";

const date = IsoDateTime.make("2026-10-11T00:00:00.000Z");
const human: PullRequestActor = { login: "reader", name: null, avatarUrl: null };
const bot: PullRequestActor = { ...human, login: "reviewer[bot]", isBot: true };
const comment = (id: string, author = human, reviewState: string | null = null) => ({
  id,
  author,
  reviewState,
  kind: reviewState === null ? ("issue-comment" as const) : ("review" as const),
  body: reviewState === null ? "A comment" : "",
  createdAt: date,
  url: null,
  path: null,
});
const activity: PullRequestActivity = {
  comments: [
    comment("human"),
    comment("bot", bot),
    comment("dismissed", human, "DISMISSED"),
    comment("reply"),
  ],
  commentCount: 4,
  commentsTruncated: false,
  commits: [{ oid: "abcdef", messageHeadline: "A change", committedDate: date }],
  reviewThreads: [
    {
      id: "thread",
      path: "file.ts",
      line: 1,
      side: "right",
      isResolved: true,
      isOutdated: false,
      comments: [comment("reply")],
    },
  ],
};

describe("mobile activity filters", () => {
  it("keeps partially loaded bot discussions visible", () => {
    const thread = {
      ...activity.reviewThreads[0]!,
      isResolved: false,
      comments: [comment("bot-reply", bot)],
    };
    for (const incomplete of [{ commentCount: 2 }, { nextCommentsCursor: "next" }]) {
      const result = filterPullRequestActivity(
        { ...activity, reviewThreads: [{ ...thread, ...incomplete }] },
        DEFAULT_ACTIVITY_FILTER,
      );
      expect(result.activity.reviewThreads).toHaveLength(1);
    }
    expect(
      filterPullRequestActivity({ ...activity, reviewThreads: [thread] }, DEFAULT_ACTIVITY_FILTER)
        .activity.reviewThreads,
    ).toEqual([]);
  });

  it("keeps bot verdicts and GitLab withdrawals under the default filters", () => {
    const history: PullRequestActivity = {
      ...activity,
      commentCount: 5,
      comments: [
        comment("approved", bot, "APPROVED"),
        comment("changes", bot, "CHANGES_REQUESTED"),
        comment("commented", bot, "COMMENTED"),
        comment("withdrawn", bot, "DISMISSED"),
        comment("human", human, "DISMISSED"),
      ],
    };
    const visible = (provider: string) =>
      filterPullRequestActivity(
        history,
        DEFAULT_ACTIVITY_FILTER,
        SourceControlProviderKind.make(provider),
      ).activity.comments.map((entry) => entry.id);
    expect(visible("github")).toEqual(["approved", "changes"]);
    expect(visible("gitlab")).toEqual(["approved", "changes", "withdrawn", "human"]);
  });

  it("counts hidden comments, threads, and commits", () => {
    expect(filterPullRequestActivity(activity, DEFAULT_ACTIVITY_FILTER).hiddenCount).toBe(3);
    expect(
      filterPullRequestActivity(activity, { ...DEFAULT_ACTIVITY_FILTER, kind: "comments" })
        .hiddenCount,
    ).toBe(4);
  });
});
