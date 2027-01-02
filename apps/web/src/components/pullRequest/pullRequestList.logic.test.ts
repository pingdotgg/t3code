import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestAction, PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  comparePullRequestsByRecency,
  mergePullRequestLists,
  type EnvironmentPullRequestEntry,
} from "@t3tools/client-runtime/pull-request-list-merge";
import { toSortableTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { pullRequestMergeReadinessTier } from "@t3tools/client-runtime/thread-pull-requests";
import { matchesPullRequestQuery } from "@t3tools/shared/pullRequestComposerTrigger";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  pullRequestHostActions,
  pullRequestQuickActions,
  filterPullRequestsByInvolvement,
  findProjectForRepository,
  matchesPullRequestFilters,
  samePullRequestListCursors,
  pullRequestEntryKey,
  groupPullRequestsByInvolvement,
  pullRequestStatsBatches,
  pullRequestStatsKeysToRequest,
  mergePullRequestDiffStats,
  partitionPullRequestsWithPriority,
  pullRequestAuthorChoices,
  rankPullRequestMatches,
  rankPullRequestsByMergeReadiness,
  sortPullRequestGroups,
  applyPullRequestOverrides,
  settlePullRequestOverrides,
  isPullRequestSearchShortcut,
  withDiffStat,
} from "./pullRequestList.logic";
import { pullRequestSurfaceId } from "~/rightPanelStore";
import { pullRequestGroups } from "./pullRequestListGroups.logic";

const VIEWERS = { "github.com": "Bilal" } as const;

function entry(
  overrides: Partial<EnvironmentPullRequestEntry> & Pick<PullRequestListEntry, "number">,
) {
  return {
    environmentId: "env-1",
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: "project-1",
    projectTitle: "t3code",
    repository: "pingdotgg/t3code",
    title: "Add the pull requests page",
    url: `https://github.com/pingdotgg/t3code/pull/${overrides.number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `feat/branch-${overrides.number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
    ...overrides,
  } as EnvironmentPullRequestEntry;
}

describe("visible pull request line-count targets", () => {
  it("does not request a row again after its received batch is pruned", () => {
    const entries = [
      entry({ additions: 0, deletions: 0, number: 1 }),
      entry({ additions: 0, deletions: 0, number: 2 }),
    ];
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const firstKey = pullRequestEntryKey(entries[0]!);
    const secondKey = pullRequestEntryKey(entries[1]!);
    const completedStats = mergePullRequestDiffStats(new Map(), [
      {
        environmentId: ENV_1,
        projectId: "project-1",
        repository: "pingdotgg/t3code",
        number: 1,
        additions: 1,
        deletions: 1,
      },
    ]);

    const keys = pullRequestStatsKeysToRequest(
      entriesByKey,
      new Set([firstKey, secondKey]),
      [],
      completedStats,
    );
    expect([...keys]).toEqual([secondKey]);
    expect(pullRequestStatsBatches(entriesByKey, keys)[0]?.input.refs).toEqual([
      { projectId: "project-1", host: "github.com", repository: "pingdotgg/t3code", number: 2 },
    ]);
  });
});

describe("rows with separately loaded line counts", () => {
  it("keeps a measured row until its own counts change", () => {
    const row = entry({ number: 1, additions: 0, deletions: 0 });
    const count = (number: number, additions: number, deletions: number) => ({
      environmentId: ENV_1,
      projectId: "project-1",
      host: "github.com",
      repository: "pingdotgg/t3code",
      number,
      additions,
      deletions,
    });
    const first = mergePullRequestDiffStats(new Map(), [count(1, 5, 2)]);
    const measured = withDiffStat(row, first);
    expect(measured).toEqual({ ...row, additions: 5, deletions: 2 });

    const unrelated = mergePullRequestDiffStats(first, [count(1, 5, 2), count(2, 1, 1)]);
    expect(withDiffStat(row, unrelated)).toBe(measured);

    const moreDeletions = mergePullRequestDiffStats(unrelated, [count(1, 5, 3)]);
    expect(withDiffStat(row, moreDeletions)).toEqual({ ...row, additions: 5, deletions: 3 });
    const moreAdditions = mergePullRequestDiffStats(moreDeletions, [count(1, 6, 3)]);
    expect(withDiffStat(row, moreAdditions)).toEqual({ ...row, additions: 6, deletions: 3 });
  });
});

describe("matchesPullRequestFilters", () => {
  it.each([["passing", [1, 4]]] as const)(
    "narrows rows by checks:%s and keeps unknown check state",
    (checks, kept) => {
      const rows = [
        entry({ number: 1, checksState: "passing" }),
        entry({ number: 2, checksState: "failing" }),
        entry({ number: 3, checksState: "pending" }),
        entry({ number: 4 }),
      ];
      expect(
        rows.filter((row) => matchesPullRequestFilters(row, { checks })).map((row) => row.number),
      ).toEqual(kept);
    },
  );
});

describe("ranking what a search found", () => {
  const row = (overrides: Partial<PullRequestListEntry> & { number?: number }) =>
    entry({ number: 1, ...overrides });

  it.each([["welcome wizard", "Add the welcome wizard"]])(
    "puts the pull request whose title says %j above one that merely mentions it",
    (query, title) => {
      const titled = row({ number: 1, title, updatedAt: "2026-07-01T00:00:00Z" });
      const mentioned = row({
        number: 2,
        title: "Unrelated work",
        updatedAt: "2026-08-01T00:00:00Z",
      });
      expect(
        rankPullRequestMatches([mentioned, titled], query).map((entry) => entry.number),
      ).toEqual([1, 2]);
    },
  );

  it("keeps loaded partial-word matches the host's whole-word search missed, after its answer", () => {
    const bilal = { login: "bilal", name: null, avatarUrl: null };
    const hosted = row({ number: 1, title: "Notifications match the body text", author: bilal });
    const toast = row({ number: 2, title: "Threads show a completed toast", author: bilal });
    const toaster = row({ number: 3, title: "Toaster fixtures cover retries", author: bilal });
    const theirs = row({ number: 4, title: "Toasted sidebar" });
    const unrelated = row({ number: 5, title: "Cursor no longer adds attribution", author: bilal });

    const { entries } = pullRequestGroups({
      known: [hosted, toast],
      baseline: [theirs, unrelated, toaster, toast],
      providers: [
        {
          host: "github.com",
          kind: SourceControlProviderKind.make("github"),
          searchesOnHost: true,
          projectCount: 1,
          configured: true,
          detail: null,
        },
      ],
      viewers: VIEWERS,
      involvement: "all",
      localFilters: { author: "bilal" },
      hasLocalFilters: true,
      text: "toa",
      answeredLocally: true,
      baselineEmpty: false,
      held: undefined,
      authored: undefined,
      reviewing: undefined,
      partitionsWanted: false,
    });

    expect(entries.map((entry) => entry.number)).toEqual([1, 2, 3]);
  });

  it("matches whitespace-separated terms anywhere in a pull request", () => {
    const pr = row({ number: 42, title: "Fix bitbucket pull request commit links" });
    expect(matchesPullRequestQuery(pr, "bitbucket comm")).toBe(true);
    expect(matchesPullRequestQuery(pr, "commit   octo")).toBe(true);
    expect(matchesPullRequestQuery(pr, "bitbucket missing")).toBe(false);
  });
});

describe("default merge-readiness ranking", () => {
  it("puts ready work first, finished work after open work, and every conflict last", () => {
    const conflict = entry({
      number: 1,
      mergeability: "conflicting",
      checksState: "passing",
      reviewDecision: "approved",
      updatedAt: "2026-09-01T00:00:00Z",
    });
    const other = entry({
      number: 2,
      checksState: "pending",
      updatedAt: "2026-08-01T00:00:00Z",
    });
    const green = entry({
      number: 3,
      checksState: "passing",
      reviewDecision: "review-required",
      updatedAt: "2026-07-01T00:00:00Z",
    });
    const approved = entry({
      number: 4,
      checksState: "passing",
      reviewDecision: "approved",
      additions: 1_000,
      updatedAt: "2026-06-01T00:00:00Z",
    });
    const draft = entry({
      number: 5,
      isDraft: true,
      checksState: "passing",
      reviewDecision: "approved",
      updatedAt: "2026-09-02T00:00:00Z",
    });
    const finished = entry({
      number: 6,
      state: "merged",
      checksState: "passing",
      reviewDecision: "approved",
      updatedAt: "2026-09-03T00:00:00Z",
    });

    expect(
      rankPullRequestsByMergeReadiness([conflict, other, green, approved, draft, finished]).map(
        (row) => row.number,
      ),
    ).toEqual([4, 3, 5, 2, 6, 1]);
  });
});

describe("sorting a large list", () => {
  const rows = Array.from({ length: 240 }, (_, index) =>
    entry({
      number: index + 1,
      mergeability: index % 11 === 0 ? "conflicting" : "mergeable",
      state: index % 13 === 0 ? "merged" : "open",
      isDraft: index % 7 === 0,
      checksState: index % 3 === 0 ? "passing" : "pending",
      reviewDecision: index % 2 === 0 ? "approved" : "review-required",
      additions: index % 5 === 0 ? 0 : index % 17,
      deletions: index % 4,
      createdAt: index % 9 === 0 ? "" : `2026-0${1 + (index % 6)}-0${1 + (index % 3)}T00:00:00Z`,
      updatedAt: index % 10 === 0 ? "" : `2026-07-0${1 + (index % 4)}T00:00:00Z`,
    }),
  );
  // Rows with no counts yet are measured when their number is a multiple of three: measured zero
  // beats unknown.
  const measured = (row: EnvironmentPullRequestEntry) =>
    row.additions + row.deletions > 0 || row.number % 3 === 0;
  const timestamp = (row: EnvironmentPullRequestEntry) =>
    toSortableTimestamp(row.updatedAt) ?? toSortableTimestamp(row.createdAt) ?? 0;
  const size = (row: EnvironmentPullRequestEntry) => row.additions + row.deletions;
  const created = (row: EnvironmentPullRequestEntry) => toSortableTimestamp(row.createdAt);
  const expected = {
    ready: rows.toSorted(
      (left, right) =>
        pullRequestMergeReadinessTier(left) - pullRequestMergeReadinessTier(right) ||
        Number(measured(right)) - Number(measured(left)) ||
        size(left) - size(right) ||
        comparePullRequestsByRecency(left, right),
    ),
    largest: rows.toSorted(
      (left, right) =>
        Number(measured(right)) - Number(measured(left)) ||
        size(right) - size(left) ||
        timestamp(right) - timestamp(left),
    ),
    smallest: rows.toSorted(
      (left, right) =>
        Number(measured(right)) - Number(measured(left)) ||
        size(left) - size(right) ||
        timestamp(right) - timestamp(left),
    ),
    newest: rows.toSorted(
      (left, right) =>
        Number(created(right) !== null) - Number(created(left) !== null) ||
        (created(right) ?? 0) - (created(left) ?? 0) ||
        timestamp(right) - timestamp(left),
    ),
    oldest: rows.toSorted(
      (left, right) =>
        Number(created(right) !== null) - Number(created(left) !== null) ||
        (created(left) ?? 0) - (created(right) ?? 0) ||
        timestamp(right) - timestamp(left),
    ),
  };

  it("orders each sort like a pairwise comparison, reading each row's keys once", () => {
    const parse = vi.spyOn(Date, "parse");
    for (const sort of ["ready", "largest", "smallest", "newest", "oldest"] as const) {
      let reads = 0;
      parse.mockClear();
      const [group] = sortPullRequestGroups(
        [{ key: "others", label: "Others", entries: rows }],
        sort,
        "",
        (row) => {
          reads += 1;
          return measured(row);
        },
      );
      const parses = parse.mock.calls.length;
      expect(group!.entries, sort).toHaveLength(rows.length);
      expect(
        group!.entries.every((row, index) => row === expected[sort][index]),
        sort,
      ).toBe(true);
      expect(reads, sort).toBe(sort === "newest" || sort === "oldest" ? 0 : rows.length);
      expect(parses, sort).toBeLessThanOrEqual(rows.length * 2);
    }
    parse.mockRestore();
  });
});

describe("partitioning with the hosts' own priority reads", () => {
  const authoredRow = (number: number, updatedAt: string) =>
    entry({ number, updatedAt, author: { login: "Bilal", name: null, avatarUrl: null } });

  it("gives authored precedence over review-requested and orders partitions by recency", () => {
    const both = authoredRow(1, "2026-07-01T00:00:00Z");
    const requested = entry({
      number: 2,
      viewerReviewRequested: true,
      updatedAt: "2026-07-02T00:00:00Z",
    });
    const requestedOlder = entry({
      number: 3,
      viewerReviewRequested: true,
      updatedAt: "2026-06-02T00:00:00Z",
    });
    const groups = partitionPullRequestsWithPriority([], [both], [both, requestedOlder, requested]);
    expect(groups.map((group) => group.key)).toEqual(["authored", "reviewRequested"]);
    expect(groups[0]!.entries.map((item) => item.number)).toEqual([1]);
    expect(groups[1]!.entries.map((item) => item.number)).toEqual([2, 3]);
  });

  it("matches URLs case-insensitively across lists while keeping original rows and distinct ports separate", () => {
    const feedRow = entry({
      number: 42,
      host: "git.cafe",
      repository: "Org/Repo",
      url: "https://git.cafe/Org/Repo/pulls/42",
      updatedAt: "2026-07-02T00:00:00Z",
    });
    const authoredRowLower = entry({
      number: 42,
      host: "git.cafe",
      repository: "org/repo",
      url: "https://git.cafe/org/repo/pulls/42",
      updatedAt: "2026-07-01T00:00:00Z",
      author: { login: "Bilal", name: null, avatarUrl: null },
    });
    const reviewRowUpper = entry({
      number: 42,
      host: "GIT.CAFE",
      repository: "ORG/REPO",
      url: "https://GIT.CAFE/ORG/REPO/pulls/42",
      updatedAt: "2026-07-01T00:00:00Z",
      viewerReviewRequested: true,
    });
    const feedReviewed = entry({
      number: 7,
      host: "git.cafe",
      repository: "Org/Repo",
      url: "https://git.cafe/Org/Repo/pulls/7",
      updatedAt: "2026-07-03T00:00:00Z",
    });
    const reviewLower = entry({
      number: 7,
      host: "git.cafe",
      repository: "org/repo",
      url: "https://git.cafe/org/repo/pulls/7",
      updatedAt: "2026-07-02T00:00:00Z",
      viewerReviewRequested: true,
    });
    const authoredPort8443 = entry({
      number: 42,
      host: "git.cafe",
      repository: "org/repo",
      url: "https://git.cafe:8443/org/repo/pulls/42",
      updatedAt: "2026-06-30T00:00:00Z",
      author: { login: "Bilal", name: null, avatarUrl: null },
    });
    const feedPort9443 = entry({
      number: 42,
      host: "git.cafe",
      repository: "org/repo",
      url: "https://git.cafe:9443/org/repo/pulls/42",
      updatedAt: "2026-06-29T00:00:00Z",
    });

    const groups = partitionPullRequestsWithPriority(
      [feedRow, feedReviewed, feedPort9443],
      [authoredRowLower, authoredPort8443],
      [reviewRowUpper, reviewLower],
    );

    expect(groups.map((group) => group.key)).toEqual(["authored", "reviewRequested", "others"]);
    expect(groups[0]!.entries).toEqual([feedRow, authoredPort8443]);
    expect(groups[1]!.entries).toEqual([feedReviewed]);
    expect(groups[2]!.entries).toEqual([feedPort9443]);
  });
});

const ENV_1 = "env-1" as EnvironmentId;
const ENV_2 = "env-2" as EnvironmentId;

describe("merging the environments' own listings", () => {
  const answer = (
    overrides: Partial<Parameters<typeof mergePullRequestLists>[0][number][1]> = {},
  ) =>
    ({
      viewers: { "github.com": "Bilal" },
      providers: [
        {
          host: "github.com",
          kind: "github",
          searchesOnHost: true,
          projectCount: 1,
          configured: true,
          detail: null,
        },
      ],
      entries: [],
      errors: [],
      truncated: false,
      nextCursors: {},
      ...overrides,
    }) as Parameters<typeof mergePullRequestLists>[0][number][1];

  it("tags every row with the environment that read it, newest first", () => {
    const merged = mergePullRequestLists([
      [ENV_1, answer({ entries: [entry({ number: 1, updatedAt: "2026-07-01T00:00:00Z" })] })],
      [ENV_2, answer({ entries: [entry({ number: 2, updatedAt: "2026-08-01T00:00:00Z" })] })],
    ]);
    expect(merged?.entries.map((row) => [row.environmentId, row.number])).toEqual([
      [ENV_2, 2],
      [ENV_1, 1],
    ]);
  });

  it("puts unreadable times last and keeps equal times in arrival order", () => {
    const merged = mergePullRequestLists([
      [
        ENV_1,
        answer({
          entries: [
            entry({ number: 1, updatedAt: "not a date" }),
            entry({ number: 2, updatedAt: "2026-07-01T00:00:00Z" }),
            entry({ number: 3, updatedAt: "" }),
            entry({ number: 4, updatedAt: "2026-07-01T00:00:00Z" }),
            entry({ number: 5, updatedAt: "2026-08-01T00:00:00Z" }),
          ],
        }),
      ],
    ]);
    expect(merged?.entries.map((row) => row.number)).toEqual([5, 2, 4, 1, 3]);
  });

  it.each([false])("merges worktree batches without duplicate rows (reversed: %s)", (reverse) => {
    const older = entry({
      projectId: "worktree-1" as ProjectId,
      number: 4,
      updatedAt: "2026-07-01T00:00:00Z",
    });
    const newer = entry({
      projectId: "worktree-101" as ProjectId,
      number: 4,
      updatedAt: "2026-07-01T00:00:00.500Z",
    });
    const rows = reverse ? [newer, older] : [older, newer];
    const merged = mergePullRequestLists([
      ...rows.map((row) => [ENV_1, answer({ entries: [row] })] as const),
      [ENV_2, answer({ entries: [older] })],
    ]);
    expect(merged?.entries).toEqual([{ ...newer, environmentId: ENV_1 }]);
  });

  it("deduplicates entries whose URLs differ only by case while keeping distinct ports separate", () => {
    const first = entry({
      number: 42,
      host: "GitHub.com",
      repository: "Org/Repo",
      url: "https://GitHub.com/Org/Repo/pull/42",
      updatedAt: "2026-07-01T00:00:00Z",
    });
    const otherEnv = entry({
      number: 42,
      host: "github.com",
      repository: "org/repo",
      url: "https://github.com/org/repo/pull/42",
      updatedAt: "2026-08-01T00:00:00Z",
    });
    const sameEnvNewer = entry({
      number: 42,
      host: "github.com",
      repository: "org/repo",
      url: "https://github.com/ORG/repo/pull/42",
      updatedAt: "2026-09-01T00:00:00Z",
    });
    const port8443 = entry({
      number: 42,
      host: "gitlab.example.com",
      repository: "org/repo",
      url: "https://gitlab.example.com:8443/org/repo/-/merge_requests/42",
      updatedAt: "2026-07-15T00:00:00Z",
    });
    const port9443 = entry({
      number: 42,
      host: "gitlab.example.com",
      repository: "org/repo",
      url: "https://gitlab.example.com:9443/org/repo/-/merge_requests/42",
      updatedAt: "2026-07-10T00:00:00Z",
    });
    const merged = mergePullRequestLists([
      [ENV_1, answer({ entries: [first] })],
      [ENV_2, answer({ entries: [otherEnv, port8443, port9443] })],
      [ENV_1, answer({ entries: [sameEnvNewer] })],
    ]);
    expect(merged?.entries).toEqual([
      { ...sameEnvNewer, environmentId: ENV_1 },
      { ...port8443, environmentId: ENV_2 },
      { ...port9443, environmentId: ENV_2 },
    ]);
  });

  it("tells a continuation answered with the cursors it asked with from one that moved on", () => {
    const asked = { [ENV_1]: { "github.com acme/docs": "a", "github.com acme/web": "b" } };

    expect(
      samePullRequestListCursors(
        { [ENV_1]: { "github.com acme/web": "b", "github.com acme/docs": "a" } },
        asked,
      ),
    ).toBe(true);
    expect(samePullRequestListCursors({ [ENV_1]: { "github.com acme/docs": "a" } }, asked)).toBe(
      false,
    );
    expect(
      samePullRequestListCursors(
        { [ENV_1]: { "github.com acme/docs": "a", "github.com acme/web": "c" } },
        asked,
      ),
    ).toBe(false);
    expect(samePullRequestListCursors(asked, null)).toBe(false);
  });

  it("keeps continuations from every project batch on the same environment", () => {
    const merged = mergePullRequestLists([
      [ENV_1, answer({ truncated: true, nextCursors: { "github.com acme/first": "cursor-1" } })],
      [ENV_1, answer({ truncated: true, nextCursors: { "github.com acme/second": "cursor-2" } })],
    ]);
    expect(merged?.nextCursors).toEqual({
      [ENV_1]: { "github.com acme/first": "cursor-1", "github.com acme/second": "cursor-2" },
    });
    expect(merged?.truncatedEnvironments).toEqual([ENV_1]);
  });
});

describe('who "I" am, per server', () => {
  const answer = (viewers: Record<string, string>, entries: ReadonlyArray<PullRequestListEntry>) =>
    ({
      viewers,
      providers: [],
      entries,
      errors: [],
      truncated: false,
      nextCursors: {},
    }) as Parameters<typeof mergePullRequestLists>[0][number][1];
  const byBilal = { login: "Bilal", name: null, avatarUrl: null };

  it("does not let one server's account decide who authored another server's rows", () => {
    const merged = mergePullRequestLists([
      [ENV_1, answer({ "github.com": "Bilal" }, [entry({ number: 1, author: byBilal })])],
      [ENV_2, answer({ "github.com": "Octocat" }, [entry({ number: 2, author: byBilal })])],
    ])!;

    const groups = groupPullRequestsByInvolvement(merged.entries, merged.viewers);
    expect(
      groups.find((group) => group.key === "authored")?.entries.map((row) => row.number),
    ).toEqual([1]);
    expect(
      filterPullRequestsByInvolvement(merged.entries, merged.viewers, "authored").map(
        (row) => row.number,
      ),
    ).toEqual([1]);
  });

  it("files each row under the account it was read as, two on one host", () => {
    const groups = groupPullRequestsByInvolvement(
      [
        entry({
          number: 1,
          repository: "company/api",
          viewer: "work-login",
          author: { login: "work-login", name: null, avatarUrl: null },
        }),
        entry({ number: 2, author: byBilal }),
        entry({ number: 3, repository: "company/web", viewer: "work-login", author: byBilal }),
      ],
      VIEWERS,
    );
    // The host's viewer is the personal login; the company's rows name their own.
    expect(
      groups.find((group) => group.key === "authored")?.entries.map((row) => row.number),
    ).toEqual([1, 2]);
  });
});

describe("the priority groups against a paginated feed", () => {
  const authoredRow = (number: number, updatedAt: string) =>
    entry({ number, updatedAt, author: { login: "Bilal", name: null, avatarUrl: null } });

  it("shows every authored row the host reported, not only the ones the feed page holds", () => {
    const newest = authoredRow(6039, "2026-08-11T08:00:00Z");
    const older = [
      authoredRow(5499, "2026-08-10T17:00:00Z"),
      authoredRow(5544, "2026-08-10T16:00:00Z"),
    ];
    const feed = [newest, entry({ number: 6123, updatedAt: "2026-08-11T09:00:00Z" })];

    const groups = partitionPullRequestsWithPriority(feed, [newest, ...older], []);

    expect(
      groups.find((group) => group.key === "authored")?.entries.map((row) => row.number),
    ).toEqual([6039, 5499, 5544]);
    expect(
      groups.find((group) => group.key === "others")?.entries.map((row) => row.number),
    ).toEqual([6123]);
  });

  it("seeds tab statuses for priority rows the feed page does not hold", () => {
    const newest = authoredRow(6039, "2026-08-11T08:00:00Z");
    const olderAuthored = { ...authoredRow(5499, "2026-08-10T17:00:00Z"), isDraft: true };
    const olderRequested = entry({
      number: 5321,
      updatedAt: "2026-08-09T12:00:00Z",
      state: "merged",
      viewerReviewRequested: true,
    });

    const { listedPullRequestTabStatuses } = pullRequestGroups({
      known: [newest],
      baseline: undefined,
      providers: [],
      viewers: VIEWERS,
      involvement: "all",
      localFilters: {},
      hasLocalFilters: false,
      text: "",
      answeredLocally: false,
      baselineEmpty: false,
      held: undefined,
      authored: [newest, olderAuthored],
      reviewing: [olderRequested],
      partitionsWanted: true,
    });

    expect(listedPullRequestTabStatuses[pullRequestSurfaceId(olderAuthored)]).toEqual({
      state: "open",
      isDraft: true,
    });
    expect(listedPullRequestTabStatuses[pullRequestSurfaceId(olderRequested)]).toEqual({
      state: "merged",
      isDraft: false,
    });
  });
});

describe("pull request list overrides", () => {
  const entry = (number: number, state: "open" | "closed" | "merged") =>
    ({
      host: "github.com",
      repository: "pingdotgg/t3code",
      number,
      state,
      isDraft: false,
      updatedAt: "2026-07-01T00:00:00Z",
      labels: [],
    }) as unknown as PullRequestListEntry;
  const key = (row: { number: number }) => `#${row.number}`;

  it("writes the override over the row and drops it from a list whose state it left", () => {
    const rows = [entry(1, "open"), entry(2, "open")];
    const overrides = new Map([
      ["#1", { state: "closed" as const, updatedAt: "2026-07-03T00:00:00Z", token: 1, at: 0 }],
    ]);
    expect(
      applyPullRequestOverrides(rows, overrides, key, "open").map((row) => row.number),
    ).toEqual([2]);
    const all = applyPullRequestOverrides(rows, overrides, key, "all");
    expect(all.map((row) => [row.number, row.state])).toEqual([
      [1, "closed"],
      [2, "open"],
    ]);
    expect(applyPullRequestOverrides(rows, new Map(), key, "open")).toBe(rows);
  });
});

describe("pull request list override settlement", () => {
  const entry = (number: number, state: "open" | "closed" | "merged") =>
    ({ number, state, isDraft: false, labels: [] }) as unknown as PullRequestListEntry;
  const key = (row: { number: number }) => `#${row.number}`;

  it("keeps an override until an answer agrees with it", () => {
    const at = 1_000_000;
    const closed = { state: "closed" as const, updatedAt: "2026-07-03T00:00:00Z", token: 1, at };
    const overrides = new Map([["#1", closed]]);
    expect(settlePullRequestOverrides(overrides, [entry(1, "open")], key, at + 5_000)).toBe(
      overrides,
    );
    expect(settlePullRequestOverrides(overrides, [entry(2, "open")], key, at + 5_000).size).toBe(1);
    expect(settlePullRequestOverrides(overrides, [entry(1, "closed")], key, at + 5_000).size).toBe(
      0,
    );
    expect(settlePullRequestOverrides(overrides, [entry(1, "open")], key, at + 90_000).size).toBe(
      0,
    );
  });
});

describe("pull request quick actions", () => {
  const summary = (host: string, kind: string, actions?: ReadonlyArray<PullRequestAction>) => ({
    host,
    kind: SourceControlProviderKind.make(kind),
    searchesOnHost: true,
    projectCount: 1,
    configured: true,
    detail: null,
    ...(actions === undefined ? {} : { actions }),
  });

  it("offers what each host reports, and the host's own set when a server reports none", () => {
    const actionsOf = pullRequestHostActions([
      summary("bitbucket.org", "bitbucket", ["merge", "close"]),
      summary("github.com", "github"),
      summary("gitlab.com", "gitlab"),
    ]);
    const bitbucket = actionsOf({
      host: "bitbucket.org",
      provider: SourceControlProviderKind.make("bitbucket"),
    });
    expect(pullRequestQuickActions({ state: "closed", isDraft: false }, bitbucket)).toEqual([]);
    const github = actionsOf({
      host: "github.com",
      provider: SourceControlProviderKind.make("github"),
    });
    expect(pullRequestQuickActions({ state: "open", isDraft: true }, github)).toEqual([
      "close",
      "ready",
    ]);
    const gitlab = actionsOf({
      host: "gitlab.com",
      provider: SourceControlProviderKind.make("gitlab"),
    });
    expect(pullRequestQuickActions({ state: "open", isDraft: false }, gitlab)).toEqual([]);
  });
});

describe("findProjectForRepository", () => {
  it("keeps repository matches on the selected environment when project IDs overlap", () => {
    const project = (id: string, environmentId: string, repository: string) => ({
      id,
      environmentId,
      repositoryIdentity: {
        canonicalKey: `github.com/${repository}`,
        locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl: "" },
        provider: SourceControlProviderKind.make("github"),
        displayName: repository,
      },
    });
    const unrelated = project("p1", ENV_1, "acme/web");
    const local = project("p2", ENV_1, "acme/api");
    const remote = project("p1", ENV_2, "acme/api");
    const projects = [unrelated, local, remote];

    expect(findProjectForRepository(projects, { repository: "acme/api" })).toBe(local);
    expect(
      findProjectForRepository(projects, {
        repository: "acme/api",
        selectedEnvironmentId: ENV_2,
      }),
    ).toBe(remote);
    expect(
      findProjectForRepository(projects, {
        repository: "acme/web",
        selectedEnvironmentId: ENV_2,
      }),
    ).toBeUndefined();
    expect(
      findProjectForRepository(projects, {
        repository: "acme/api",
        selectedEnvironmentId: "env-connecting",
      }),
    ).toBeUndefined();
  });
});

describe("filter picker choices", () => {
  const actor = (login: string, name: string | null = null) => ({ login, name, avatarUrl: null });

  it("offers authors the host found that no loaded row carries, after the loaded ones", () => {
    const loaded = [
      { actor: actor("julius", "Julius"), count: 4, mergedCount: 3 },
      { actor: actor("theo"), count: 1, mergedCount: 0 },
    ];

    const choices = pullRequestAuthorChoices(
      loaded,
      [actor("Julius"), actor("juliana", "Juliana")],
      "jul",
    );

    expect(choices.map((choice) => [choice.actor.login, choice.count])).toEqual([
      ["julius", 4],
      ["juliana", 0],
    ]);
  });

  it("matches loaded authors typed without their accents", () => {
    const authors = [{ actor: actor("rlefevre", "Ren\u00e9e"), count: 1, mergedCount: 0 }];

    expect(pullRequestAuthorChoices(authors, [], "Renee")).toEqual(authors);
  });
});

describe("isPullRequestSearchShortcut", () => {
  const plain = { key: "f", code: "KeyF", shiftKey: false, altKey: false };
  it.each([
    ["Ctrl+F", { ...plain, metaKey: false, ctrlKey: true }, true],
    ["Cmd+F on a Russian layout", { ...plain, key: "а", metaKey: true, ctrlKey: false }, true],
    [
      "Cmd on the Dvorak key that types u",
      { ...plain, key: "u", metaKey: true, ctrlKey: false },
      false,
    ],
  ] as const)("%s", (_, event, expected) => {
    expect(isPullRequestSearchShortcut(event)).toBe(expected);
  });
});
