import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
} from "@t3tools/client-runtime/pull-request-list";
import {
  EnvironmentId,
  ProjectId,
  type PullRequestActivity,
  type PullRequestComment,
  type PullRequestListEntry,
  type PullRequestListResult,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { mSource } from "gt-i18n";

import {
  appendPullRequestListPage,
  EMPTY_PULL_REQUEST_STATS_CACHE,
  mergeEnvironmentPullRequestPages,
  nextPullRequestListInput,
  pullRequestListHead,
  pullRequestListInput,
  pullRequestListNotices,
  pullRequestStatKey,
  readPullRequestStat,
  withAnsweredPullRequestStats,
  withListedPullRequests,
  withShownPullRequestStats,
} from "./pullRequestList.ts";
import type { PullRequestActionSubject } from "@t3tools/client-runtime/pull-request-actions";
import {
  canViewPullRequestCommitDiff,
  pullRequestCommitDiffSubtitle,
  pullRequestDiffTarget,
  pullRequestReviewSummary,
  resolveCommitDiffFileCount,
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

  it("keeps each environment copy so filtering prefers connected rows", () => {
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
    const filtered = filterPullRequestList(
      merged.entries,
      DEFAULT_PR_LIST_CONTROLS,
      merged.viewers,
      "",
      merged.localSearchHosts,
      new Set([second]),
    );
    expect(filtered.map((row) => [row.number, row.environmentId])).toEqual([
      [2, second],
      [1, second],
    ]);
  });

  it("shows each notice once when environments report the same project error", () => {
    const error = { projectId, projectTitle: "code", message: "GitHub sign-in expired" };
    const merged = mergeEnvironmentPullRequestPages(
      [first, second].map((environmentId) => ({
        environmentId,
        pages: pullRequestListHead(null, listResult([], { errors: [error] })),
      })),
    );
    expect(pullRequestListNotices(["Laptop: timed out"], merged.errors)).toEqual([
      "Laptop: timed out",
      "code: GitHub sign-in expired",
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
      pullRequestReviewSummary({ reviewers }, activity({ comments: [approval] }), mSource).title,
    ).toBe("Approved by reviewer");
    expect(
      pullRequestReviewSummary(
        { reviewers },
        activity({ comments: [approval], commits: [commit("late", "2026-11-01T02:00:00Z")] }),
        mSource,
      ).title,
    ).toBe("Awaiting review");
  });
});

type ActionDetail = PullRequestActionSubject;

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

describe("pull request merge method", () => {
  it("resolves merge method from selection, project default, saved preference, then allowed fallback", () => {
    const detail = actionDetail();
    expect(resolveMergeMethod(detail, "rebase", "merge", "merge")).toBe("rebase");
    expect(resolveMergeMethod(detail, null, "rebase", "merge")).toBe("rebase");
    expect(resolveMergeMethod(detail, null, "squash", "rebase")).toBe("rebase");
    expect(resolveMergeMethod(detail, null, null, null)).toBe("merge");
  });
});

describe("pullRequestDiffTarget", () => {
  const baseParams = {
    environmentId: EnvironmentId.make("env-1"),
    projectId,
    repository: "t3/code",
    number: 42,
    title: "Add commit diffs",
  };

  it("omits commit for PR diffs and blank commits, and preserves optional host", () => {
    expect(pullRequestDiffTarget(baseParams)).toEqual({
      environmentId: baseParams.environmentId,
      input: {
        projectId,
        repository: "t3/code",
        number: 42,
      },
    });
    expect(
      pullRequestDiffTarget({ ...baseParams, host: "github.example.com", commit: "   " }),
    ).toEqual({
      environmentId: baseParams.environmentId,
      input: {
        projectId,
        host: "github.example.com",
        repository: "t3/code",
        number: 42,
      },
    });
  });

  it("includes trimmed commit when provided", () => {
    expect(
      pullRequestDiffTarget({
        ...baseParams,
        host: "github.com",
        commit: "  abcdef1234567890  ",
      }),
    ).toEqual({
      environmentId: baseParams.environmentId,
      input: {
        projectId,
        host: "github.com",
        repository: "t3/code",
        number: 42,
        commit: "abcdef1234567890",
      },
    });
  });
});

describe("pullRequestCommitDiffSubtitle", () => {
  it("joins short SHA, file count, hidden test files, and trimmed headline", () => {
    expect(
      pullRequestCommitDiffSubtitle(
        {
          commit: "abcdef1234567890",
          fileCount: 3,
          headline: "  Fix race condition  ",
          hideTests: true,
          hiddenTestCount: 1,
        },
        mSource,
      ),
    ).toBe("abcdef1 · 3 files · test files hidden · Fix race condition");
  });

  it("uses singular file count and omits hidden-test notice when none are hidden", () => {
    expect(
      pullRequestCommitDiffSubtitle(
        {
          commit: "1234567890abcdef",
          fileCount: 1,
          headline: "Tighten types",
          hideTests: true,
          hiddenTestCount: 0,
        },
        mSource,
      ),
    ).toBe("1234567 · 1 file · Tighten types");
  });

  it("shows only the short SHA while loading without metadata", () => {
    expect(
      pullRequestCommitDiffSubtitle(
        {
          commit: "deadbeefcafebabe",
          fileCount: null,
          headline: "   ",
          hideTests: false,
          hiddenTestCount: 0,
        },
        mSource,
      ),
    ).toBe("deadbee");
  });
});

describe("canViewPullRequestCommitDiff", () => {
  const diffEnabled = {
    diff: true,
    comment: false,
    actions: [],
    mergeMethods: [],
    search: false,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  };

  it("allows providers with single-commit diff support and gates unsupported providers", () => {
    expect(canViewPullRequestCommitDiff(null)).toBe(false);
    expect(
      canViewPullRequestCommitDiff({
        provider: SourceControlProviderKind.make("github"),
        capabilities: diffEnabled,
      }),
    ).toBe(true);
    expect(
      canViewPullRequestCommitDiff({
        provider: SourceControlProviderKind.make("github"),
        capabilities: { ...diffEnabled, diff: false },
      }),
    ).toBe(false);
    expect(
      canViewPullRequestCommitDiff({
        provider: SourceControlProviderKind.make("tanstack-source"),
        capabilities: diffEnabled,
      }),
    ).toBe(false);
    expect(
      canViewPullRequestCommitDiff({
        provider: SourceControlProviderKind.make("gitcafe"),
        capabilities: diffEnabled,
      }),
    ).toBe(false);
  });
});

describe("resolveCommitDiffFileCount", () => {
  it("avoids reporting a partial first-page count as the filtered total while paginated", () => {
    expect(
      resolveCommitDiffFileCount({
        reportedFileCount: 100,
        visibleFileCount: 28,
        hideTests: true,
        hiddenTestCount: 2,
        hasMorePages: true,
      }),
    ).toBeNull();
    expect(
      resolveCommitDiffFileCount({
        reportedFileCount: 100,
        visibleFileCount: 30,
        hideTests: false,
        hiddenTestCount: 0,
        hasMorePages: true,
      }),
    ).toBe(100);
    expect(
      resolveCommitDiffFileCount({
        reportedFileCount: 100,
        visibleFileCount: 85,
        hideTests: true,
        hiddenTestCount: 15,
        hasMorePages: false,
      }),
    ).toBe(85);
    expect(
      resolveCommitDiffFileCount({
        reportedFileCount: 4,
        visibleFileCount: 5,
        hideTests: false,
        hiddenTestCount: 0,
        hasMorePages: false,
      }),
    ).toBe(5);
  });
});
