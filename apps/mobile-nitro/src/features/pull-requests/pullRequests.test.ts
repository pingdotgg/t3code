import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  type PullRequestActivity,
  type PullRequestComment,
  type PullRequestDiffResult,
  type PullRequestListEntry,
  type PullRequestListResult,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { mFallback } from "gt-i18n";

import {
  reconcilePullRequestDiffState,
  type PullRequestDiffState,
} from "../review/pullRequestDiffPages.ts";

import {
  appendPullRequestListPage,
  EMPTY_PULL_REQUEST_STATS_CACHE,
  mergeEnvironmentPullRequestPages,
  nextPullRequestListInput,
  pullRequestListHead,
  pullRequestListInput,
  pullRequestStatKey,
  readPullRequestStat,
  withAnsweredPullRequestStats,
  withListedPullRequests,
  withShownPullRequestStats,
} from "./pullRequestList.ts";
import {
  canPerformPullRequestAction,
  pullRequestReviewSummary,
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
  it("moves search qualifiers into filters and keeps a stable head limit", () => {
    expect(
      pullRequestListInput(
        { state: "open", involvement: "all", filters: {}, sort: "updated" },
        "author:octo flaky test",
      ),
    ).toEqual({
      state: "open",
      involvement: "all",
      filters: { author: "octo" },
      limit: 30,
      query: "flaky test",
    });
  });

  it("applies picked labels alongside typed labels while bounding request qualifiers", () => {
    expect(
      pullRequestListInput(
        {
          state: "open",
          involvement: "all",
          filters: { labels: [["docs"]], excludedLabels: ["wip"] },
          sort: "updated",
        },
        "label:bug -label:stale",
      ).filters,
    ).toEqual({
      labels: [["docs"], ["bug"]],
      excludedLabels: ["wip", "stale"],
    });
  });
});

describe("pull request list pagination and stats cache", () => {
  const first = EnvironmentId.make("env-a");
  const second = EnvironmentId.make("env-b");

  it("merges environment pages once per PR, newest first", () => {
    const merged = mergeEnvironmentPullRequestPages([
      {
        environmentId: first,
        pages: pullRequestListHead(null, listResult([entry(1, "2026-11-01T00:00:00Z")])),
      },
      {
        environmentId: second,
        pages: pullRequestListHead(
          null,
          listResult([entry(1, "2026-11-01T00:00:00Z"), entry(2, "2026-11-02T00:00:00Z")]),
        ),
      },
    ]);
    expect(merged.entries.map((row) => [row.number, row.environmentId])).toEqual([
      [2, second],
      [1, first],
    ]);
  });

  it("advances via cursors first, then truncated limit up to the cap", () => {
    const baseInput = pullRequestListInput(
      { state: "open", involvement: "all", filters: {}, sort: "updated" },
      "",
    );
    const cursored = pullRequestListHead(null, listResult([], { nextCursors: { a: "cursor-1" } }));
    expect(nextPullRequestListInput(cursored, baseInput)).toEqual({
      ...baseInput,
      limit: 30,
      cursors: { a: "cursor-1" },
    });

    const appended = appendPullRequestListPage(
      cursored,
      listResult([entry(2, "2026-11-02T00:00:00Z")], { truncated: true }),
      { ...baseInput, limit: 30, cursors: { a: "cursor-1" } },
    );
    expect(appended.continued).toBe(true);
    expect(nextPullRequestListInput(appended, baseInput)).toEqual({ ...baseInput, limit: 60 });
    expect(nextPullRequestListInput({ ...appended, limit: 500 }, baseInput)).toBeNull();
  });

  it("caches diff stats and invalidates only rows whose updatedAt moved", () => {
    const pr1 = entry(1, "2026-11-01T00:00:00Z");
    const pr2 = entry(2, "2026-11-01T00:00:00Z");
    const listed = withListedPullRequests(EMPTY_PULL_REQUEST_STATS_CACHE, [pr1, pr2]);
    const statsInput = {
      refs: [{ projectId, host: "github.com", repository: "t3/code", number: 1 }],
    };
    const cached = withAnsweredPullRequestStats(listed.cache, statsInput, [
      {
        projectId,
        host: "github.com",
        repository: "t3/code",
        number: 1,
        additions: 12,
        deletions: 4,
      },
    ]);
    expect(cached.stats.get(pullRequestStatKey(pr1))?.additions).toBe(12);

    const moved = withListedPullRequests(cached, [entry(1, "2026-11-02T00:00:00Z"), pr2]);
    expect(moved.cache.stats.has(pullRequestStatKey(pr1))).toBe(false);
    expect(moved.refresh).toEqual([statsInput]);
  });

  it("keeps diff stats separate across hosts and falls back to hostless stats", () => {
    const githubEntry = { ...entry(7, "2026-11-01T00:00:00Z", "acme/web"), host: "github.com" };
    const gitlabEntry = { ...entry(7, "2026-11-01T00:00:00Z", "acme/web"), host: "gitlab.com" };
    const githubStat = {
      projectId,
      host: "github.com",
      repository: "acme/web",
      number: 7,
      additions: 5,
      deletions: 1,
    };
    const gitlabStat = {
      projectId,
      host: "gitlab.com",
      repository: "acme/web",
      number: 7,
      additions: 40,
      deletions: 9,
    };
    const legacyStat = {
      projectId,
      repository: "acme/web",
      number: 7,
      additions: 3,
      deletions: 2,
    };

    const filled = withShownPullRequestStats(
      [
        { ...githubEntry, environmentId: first },
        { ...gitlabEntry, environmentId: first },
      ],
      [{ environmentId: first, stats: [githubStat, gitlabStat] }],
    );
    expect(filled.map(({ host, additions, deletions }) => [host, additions, deletions])).toEqual([
      ["github.com", 5, 1],
      ["gitlab.com", 40, 9],
    ]);

    const withLegacy = withAnsweredPullRequestStats(
      EMPTY_PULL_REQUEST_STATS_CACHE,
      { refs: [{ projectId, host: "github.com", repository: "acme/web", number: 7 }] },
      [legacyStat],
    );
    expect(readPullRequestStat(withLegacy.stats, githubEntry)).toEqual(legacyStat);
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

describe("pullRequestReviewSummary", () => {
  it("treats an approval older than the newest commit as outdated", () => {
    const approval = comment("reviewer", "2026-11-01T01:00:00Z", {
      kind: "review",
      reviewState: "approved",
    });
    const reviewers = [{ login: "reviewer", name: null, avatarUrl: null }];
    expect(
      pullRequestReviewSummary({ reviewers }, activity({ comments: [approval] }), mFallback).title,
    ).toBe("Approved by reviewer");
    expect(
      pullRequestReviewSummary(
        { reviewers },
        activity({ comments: [approval], commits: [commit("late", "2026-11-01T02:00:00Z")] }),
        mFallback,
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

  it("resolves merge method from selection, project default, saved preference, then allowed fallback", () => {
    const detail = actionDetail();
    expect(resolveMergeMethod(detail, "rebase", "merge", "merge")).toBe("rebase");
    expect(resolveMergeMethod(detail, null, "rebase", "merge")).toBe("rebase");
    expect(resolveMergeMethod(detail, null, "squash", "rebase")).toBe("rebase");
    expect(resolveMergeMethod(detail, null, null, null)).toBe("merge");
  });
});

function diffPage(path: string, nextCursor: string | null, added: string): PullRequestDiffResult {
  return {
    patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${added}\n`,
    truncated: false,
    nextCursor,
  };
}

describe("reconcilePullRequestDiffState", () => {
  it("restarts on changed pages and ignores unsettled continuations", () => {
    const key = "pr:1";
    const firstOld = diffPage("first.ts", "second", "before");
    const secondOld = diffPage("second.ts", null, "before");
    const firstNew = diffPage("first.ts", "second", "after");
    const secondNew = diffPage("second.ts", null, "after");
    const ok = (value: PullRequestDiffResult) => AsyncResult.success(value);
    const busy = (value: PullRequestDiffResult) => AsyncResult.success(value, { waiting: true });
    const reconcile = reconcilePullRequestDiffState;
    const view = (s: PullRequestDiffState) => [s.cursor, s.staleContinuations, s.pages];

    const loaded: PullRequestDiffState = {
      key,
      cursor: "second",
      pages: [
        { cursor: null, result: firstOld },
        { cursor: "second", result: secondOld },
      ],
    };
    expect(reconcile(loaded, key, busy(firstOld), busy(secondNew))).toBe(loaded);

    const pageOneFirst = reconcile(loaded, key, ok(firstNew), busy(secondOld));
    expect(view(pageOneFirst)).toEqual([null, true, [{ cursor: null, result: firstNew }]]);

    const pageTwoFirst = reconcile(loaded, key, busy(firstOld), ok(secondNew));
    expect(view(pageTwoFirst)).toEqual([null, true, [{ cursor: null, result: firstOld }]]);

    const settled = reconcile(pageTwoFirst, key, ok(firstNew), ok(firstNew));
    expect(view(settled)).toEqual([null, true, [{ cursor: null, result: firstNew }]]);

    const changedOnFirst = reconcile(
      { key, cursor: null, pages: [{ cursor: null, result: firstOld }] },
      key,
      ok(firstNew),
      ok(firstNew),
    );
    expect(view(changedOnFirst)).toEqual([null, true, [{ cursor: null, result: firstNew }]]);

    const waitingSecond = reconcile(
      { ...changedOnFirst, cursor: "second" },
      key,
      ok(firstNew),
      busy(secondOld),
    );
    expect(waitingSecond.pages).toEqual([{ cursor: null, result: firstNew }]);
    expect(reconcile(waitingSecond, key, ok(firstNew), ok(secondNew)).pages).toEqual([
      { cursor: null, result: firstNew },
      { cursor: "second", result: secondNew },
    ]);
  });
});
