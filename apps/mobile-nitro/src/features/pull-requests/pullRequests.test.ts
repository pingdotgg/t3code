import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  type PullRequestActivity,
  type PullRequestComment,
  type PullRequestListEntry,
  type PullRequestListResult,
  SourceControlProviderKind,
} from "@t3tools/contracts";

import { mergePullRequestLists, pullRequestListInput } from "./pullRequestList.ts";
import {
  canPerformPullRequestAction,
  pullRequestReviewSummary,
  pullRequestTimeline,
  resolveMergeMethod,
} from "./pullRequestPresentation.ts";

const projectId = ProjectId.make("project");

function entry(number: number, updatedAt: string, repository = "t3/code"): PullRequestListEntry {
  return {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId,
    projectTitle: "code",
    repository,
    number,
    title: `PR ${number}`,
    url: `https://github.com/${repository}/pull/${number}`,
    author: null,
    headBranch: "feature",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt: updatedAt,
    updatedAt,
    viewerReviewRequested: false,
    labels: [],
  };
}

function listResult(
  entries: ReadonlyArray<PullRequestListEntry>,
  more: Partial<PullRequestListResult> = {},
): PullRequestListResult {
  return {
    viewers: {},
    providers: [],
    entries,
    errors: [],
    truncated: false,
    nextCursors: {},
    ...more,
  };
}

describe("pullRequestListInput", () => {
  it("moves search qualifiers into filters and keeps the free text", () => {
    expect(
      pullRequestListInput({ state: "open", involvement: "all" }, "author:octo flaky test", 30),
    ).toEqual({
      state: "open",
      involvement: "all",
      filters: { author: "octo" },
      limit: 30,
      query: "flaky test",
    });
  });
});

describe("mergePullRequestLists", () => {
  const first = EnvironmentId.make("env-a");
  const second = EnvironmentId.make("env-b");

  it("lists a pull request two environments share once, newest first", () => {
    const merged = mergePullRequestLists(
      [
        { environmentId: first, result: listResult([entry(1, "2026-11-01T00:00:00Z")]) },
        {
          environmentId: second,
          result: listResult([entry(1, "2026-11-01T00:00:00Z"), entry(2, "2026-11-02T00:00:00Z")]),
        },
      ],
      30,
    );
    expect(merged.entries.map((row) => [row.number, row.environmentId])).toEqual([
      [2, second],
      [1, first],
    ]);
    expect(merged.hasMore).toBe(false);
  });

  it("offers more while any host is truncated or has cursors, up to the cap", () => {
    const truncated = [{ environmentId: first, result: listResult([], { truncated: true }) }];
    const cursored = [
      { environmentId: first, result: listResult([], { nextCursors: { a: "1" } }) },
    ];
    expect(mergePullRequestLists(truncated, 30).hasMore).toBe(true);
    expect(mergePullRequestLists(cursored, 30).hasMore).toBe(true);
    expect(mergePullRequestLists(truncated, 300).hasMore).toBe(false);
  });
});

function comment(
  id: string,
  createdAt: string,
  overrides: Partial<PullRequestComment> = {},
): PullRequestComment {
  return {
    id,
    kind: "issue-comment",
    author: { login: id, name: null, avatarUrl: null },
    body: `body ${id}`,
    createdAt,
    url: null,
    path: null,
    reviewState: null,
    ...overrides,
  };
}

function activity(overrides: Partial<PullRequestActivity> = {}): PullRequestActivity {
  return {
    comments: [],
    commentCount: 0,
    commentsTruncated: false,
    reviewThreads: [],
    commits: [],
    ...overrides,
  };
}

const commit = (oid: string, committedDate: string) => ({
  oid,
  messageHeadline: oid,
  committedDate,
});

describe("pullRequestTimeline", () => {
  it("folds consecutive commits and orders everything by time", () => {
    const timeline = pullRequestTimeline(
      activity({
        comments: [comment("c1", "2026-11-01T02:00:00Z")],
        commits: [
          commit("a", "2026-11-01T01:00:00Z"),
          commit("b", "2026-11-01T01:30:00Z"),
          commit("c", "2026-11-01T03:00:00Z"),
        ],
      }),
    );
    expect(
      timeline.map((item) =>
        item.kind === "comment" ? item.comment.id : item.commits.map((c) => c.oid).join(""),
      ),
    ).toEqual(["ab", "c1", "c"]);
  });

  it("leaves out inline review comments and empty non-review comments", () => {
    const timeline = pullRequestTimeline(
      activity({
        comments: [
          comment("inline", "2026-11-01T01:00:00Z", { kind: "review-comment", path: "a.ts" }),
          comment("blank", "2026-11-01T02:00:00Z", { body: "  " }),
          comment("verdict", "2026-11-01T03:00:00Z", {
            kind: "review",
            body: "",
            reviewState: "APPROVED",
          }),
        ],
      }),
    );
    expect(timeline.map((item) => (item.kind === "comment" ? item.comment.id : "commits"))).toEqual(
      ["verdict"],
    );
  });
});

describe("pullRequestReviewSummary", () => {
  it("treats an approval older than the newest commit as outdated", () => {
    const approval = comment("reviewer", "2026-11-01T01:00:00Z", {
      kind: "review",
      reviewState: "approved",
    });
    const reviewers = [{ login: "reviewer", name: null, avatarUrl: null }];
    expect(pullRequestReviewSummary({ reviewers }, activity({ comments: [approval] })).title).toBe(
      "Approved by reviewer",
    );
    expect(
      pullRequestReviewSummary(
        { reviewers },
        activity({ comments: [approval], commits: [commit("late", "2026-11-01T02:00:00Z")] }),
      ).title,
    ).toBe("Awaiting review");
  });
});

type ActionDetail = Parameters<typeof canPerformPullRequestAction>[0];

function actionDetail(overrides: Partial<ActionDetail> = {}): ActionDetail {
  return {
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    autoMergeEnabled: false,
    capabilities: {
      actions: ["merge", "close", "ready", "draft", "enable-auto-merge"],
      mergeMethods: ["merge", "squash", "rebase"],
    },
    viewerPermissions: { actions: ["merge", "close", "ready", "draft", "enable-auto-merge"] },
    mergeCapabilities: { merge: true, squash: false, rebase: true },
    ...overrides,
  };
}

describe("pull request actions", () => {
  it("offers state actions only where they apply", () => {
    const open = actionDetail();
    expect(canPerformPullRequestAction(open, "merge")).toBe(true);
    expect(canPerformPullRequestAction(open, "draft")).toBe(true);
    expect(canPerformPullRequestAction(open, "ready")).toBe(false);
    expect(canPerformPullRequestAction(actionDetail({ isDraft: true }), "merge")).toBe(false);
    expect(
      canPerformPullRequestAction(actionDetail({ mergeability: "conflicting" }), "merge"),
    ).toBe(false);
    expect(canPerformPullRequestAction(actionDetail({ state: "merged" }), "close")).toBe(false);
  });

  it("falls back from a disallowed merge method to one the repository allows", () => {
    const detail = actionDetail();
    expect(resolveMergeMethod(detail, "rebase")).toBe("rebase");
    expect(resolveMergeMethod(detail, null)).toBe("merge");
  });
});
