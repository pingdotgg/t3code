import { describe, expect, it } from "vite-plus/test";
import {
  IsoDateTime,
  SourceControlProviderKind,
  type PullRequestActivity,
  type PullRequestActor,
} from "@t3tools/contracts";
import { DEFAULT_ACTIVITY_FILTER, filterPullRequestActivity } from "./pullRequestActivityFilter.ts";

const date = IsoDateTime.make("2026-10-11T00:00:00.000Z");
const human: PullRequestActor = { login: "reader", name: null, avatarUrl: null };
const bot: PullRequestActor = { ...human, login: "reviewer[bot]", isBot: true };
const comment = (id: string, author = human, reviewState: string | null = null) => ({
  id,
  author,
  reviewState,
  kind: "issue-comment" as const,
  body: "A comment",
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
  it("keeps bot review verdicts when bot comments are hidden", () => {
    const result = filterPullRequestActivity(
      {
        ...activity,
        comments: [
          comment("approved", bot, "APPROVED"),
          comment("changes", bot, "CHANGES_REQUESTED"),
          comment("commented", bot, "COMMENTED"),
        ],
      },
      DEFAULT_ACTIVITY_FILTER,
    );
    expect(result.activity.comments.map((entry) => entry.id)).toEqual(["approved", "changes"]);
  });

  it("keeps GitLab approval withdrawals beside the original verdict even for bots", () => {
    const history = {
      ...activity,
      comments: [
        { ...comment("approved", bot, "APPROVED"), kind: "review", body: "" },
        { ...comment("withdrawn", bot, "DISMISSED"), kind: "review", body: "" },
        { ...comment("human", human, "DISMISSED"), kind: "review", body: "" },
      ],
    } as const;
    const visible = (provider: string) =>
      filterPullRequestActivity(
        history,
        DEFAULT_ACTIVITY_FILTER,
        SourceControlProviderKind.make(provider),
      ).activity.comments.map((entry) => entry.id);
    expect(visible("gitlab")).toEqual(["approved", "withdrawn", "human"]);
    expect(visible("github")).toEqual(["approved"]);
  });

  it("counts hidden comments, threads, and commits", () => {
    expect(filterPullRequestActivity(activity, DEFAULT_ACTIVITY_FILTER).hiddenCount).toBe(3);
    expect(
      filterPullRequestActivity(activity, { ...DEFAULT_ACTIVITY_FILTER, kind: "comments" })
        .hiddenCount,
    ).toBe(4);
  });
});
