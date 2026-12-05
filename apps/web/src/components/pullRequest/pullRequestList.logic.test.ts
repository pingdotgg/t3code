import { EnvironmentId, ProjectId, SourceControlProviderKind } from "@t3tools/contracts";
import type {
  PullRequestAction,
  PullRequestListEntry,
  PullRequestSummary,
  ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  pullRequestHostActions,
  largestPullRequestReadCount,
  pullRequestQuickActions,
  filterPullRequestsByInvolvement,
  findProjectForRepository,
  findScopedProject,
  linkedPullRequestRowDetails,
  UNDATED_PULL_REQUEST_UPDATED_AT,
  matchesPullRequestFilters,
  matchesPullRequestQuery,
  mergePullRequestLists,
  samePullRequestListCursors,
  pullRequestEntryKey,
  pullRequestListAnsweredEmpty,
  groupPullRequestsByInvolvement,
  pullRequestStatsBatches,
  pullRequestStatsKeysToRequest,
  pullRequestStatsRefreshBatches,
  mergePullRequestDiffStats,
  withDiffStat,
  partitionPullRequestsWithPriority,
  pullRequestAuthorChoices,
  selectedPullRequestAuthor,
  selectedPullRequestLabels,
  pullRequestLabelChoices,
  rememberPullRequestAuthors,
  rememberPullRequestLabels,
  rankPullRequestMatches,
  rankPullRequestsBlockedOnAuthor,
  rankPullRequestsByMergeReadiness,
  sortPullRequestGroups,
  displayPullRequestGroups,
  settlePullRequestSortStats,
  resolveQueryEnvironmentIds,
  resolveSelectedEnvironmentId,
  type EnvironmentPullRequestEntry,
  applyPullRequestOverrides,
  pullRequestOverrideAfterAction,
  reusePullRequestEntries,
  settlePullRequestOverrides,
} from "./pullRequestList.logic";
import { pullRequestGroups } from "./pullRequestListGroups.logic";
import {
  readPullRequestListPreferences,
  writePullRequestListPreferences,
} from "./pullRequestListPreferences";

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

  it("keeps diff stats apart by host, and lets an older server's host-less stat stand in", () => {
    const own = entry({ additions: 0, deletions: 0, number: 42 });
    const stat = {
      environmentId: ENV_1,
      projectId: "project-1",
      repository: "pingdotgg/t3code",
      number: 42,
      deletions: 0,
    };
    const mirrored = mergePullRequestDiffStats(new Map(), [
      { ...stat, host: "gitlab.com", additions: 20 },
    ]);
    expect(withDiffStat(own, mirrored)).toEqual(own);
    expect(
      withDiffStat(
        own,
        mergePullRequestDiffStats(mirrored, [{ ...stat, host: "github.com", additions: 10 }]),
      ),
    ).toMatchObject({ additions: 10 });
    expect(
      withDiffStat(own, mergePullRequestDiffStats(new Map(), [{ ...stat, additions: 5 }])),
    ).toMatchObject({ additions: 5 });
  });

  it("matches diff stats by repository, ignoring case", () => {
    const own = entry({ additions: 0, deletions: 0, number: 42 });
    const stat = { environmentId: ENV_1, projectId: "project-1", number: 42, deletions: 2 };
    const stats = mergePullRequestDiffStats(new Map(), [
      { ...stat, repository: "other/lib", additions: 120 },
    ]);

    expect(withDiffStat(own, stats)).toEqual(own);
    expect(
      withDiffStat(
        own,
        mergePullRequestDiffStats(stats, [
          { ...stat, repository: "PingDotGG/T3Code", additions: 7 },
        ]),
      ),
    ).toMatchObject({ additions: 7, deletions: 2 });
  });

  it("keeps every per-environment batch within the stats contract limit", () => {
    const entries = Array.from({ length: 501 }, (_, index) =>
      entry({ additions: 0, deletions: 0, number: index + 1 }),
    );
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const batches = pullRequestStatsBatches(
      entriesByKey,
      new Set(entries.map(pullRequestEntryKey)),
    );

    expect(batches.map((batch) => batch.input.refs.length)).toEqual([500, 1]);
    expect(batches.flatMap((batch) => [...batch.keys])).toEqual(entries.map(pullRequestEntryKey));
  });

  it("ignores a late refresh after the filter or stats policy changes", () => {
    const entries = [
      entry({ additions: 0, deletions: 0, number: 1 }),
      entry({ additions: 0, deletions: 0, number: 2 }),
    ];
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const visibleKeys = new Set([pullRequestEntryKey(entries[1]!)]);
    const requestedScope = { key: "open", policy: "visible" } as const;
    const refresh = (currentScope: { key: string; policy: "visible" | "eager" }) =>
      pullRequestStatsRefreshBatches({
        requestedScope,
        currentScope,
        entriesByKey,
        candidateKeys: visibleKeys,
        statsByRow: new Map(),
      });

    expect(refresh(requestedScope)?.[0]?.input.refs.map((ref) => ref.number)).toEqual([2]);
    expect(refresh({ key: "closed", policy: "visible" })).toBeNull();
    expect(refresh({ key: "open", policy: "eager" })).toBeNull();
  });
});

describe("pull request involvement filtering", () => {
  it("does not treat a matching login on another host as the viewer", () => {
    const mixed = [
      entry({ number: 1, author: { login: "Bilal", name: null, avatarUrl: null } }),
      entry({
        number: 2,
        provider: SourceControlProviderKind.make("gitlab"),
        host: "gitlab.com",
        author: { login: "Bilal", name: null, avatarUrl: null },
      }),
    ];
    expect(
      filterPullRequestsByInvolvement(mixed, VIEWERS, "authored").map((item) => item.number),
    ).toEqual([1]);
  });
});

describe("matchesPullRequestFilters", () => {
  it.each([
    ["passing", [1, 4]],
    ["failing", [2, 4]],
  ] as const)("narrows rows by checks:%s and keeps unknown check state", (checks, kept) => {
    const rows = [
      entry({ number: 1, checksState: "passing" }),
      entry({ number: 2, checksState: "failing" }),
      entry({ number: 3, checksState: "pending" }),
      entry({ number: 4 }),
    ];
    expect(
      rows.filter((row) => matchesPullRequestFilters(row, { checks })).map((row) => row.number),
    ).toEqual(kept);
  });
});

describe("ranking what a search found", () => {
  const row = (overrides: Partial<PullRequestListEntry> & { number?: number }) =>
    entry({ number: 1, ...overrides });

  it.each([
    ["welcome wizard", "Add the welcome wizard"],
    ["24", "Upgrade Node to 24"],
    ["cafe\u0301", "Fix caf\u00e9"],
    ["έλεγχοσ", "Έλεγχος σύνδεσης"],
  ])(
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

  it.each([
    ["cafe\u0301", "Fix caf\u00e9"],
    ["caf\u00e9", "Fix cafe\u0301"],
    ["έλεγχοσ", "Έλεγχος σύνδεσης"],
  ])("matches a pull request title for query %s", (query, title) => {
    expect(matchesPullRequestQuery(row({ title }), query)).toBe(true);
  });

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

  it("distinguishes measured empty diffs from missing counts when sorting groups", () => {
    const unknown = entry({ number: 1, additions: 0, deletions: 0 });
    const measured = entry({ number: 2 });
    const empty = entry({ number: 3, additions: 0, deletions: 0 });
    const groups = [
      { key: "others", label: "Others", entries: [unknown, measured, empty] },
    ] as const;

    const sorted = sortPullRequestGroups(groups, "ready", "", (row) => row.number !== 1);

    expect(sorted[0]!.entries.map((row) => row.number)).toEqual([3, 2, 1]);
    expect(sortPullRequestGroups(groups, "ready", "sidebar", (row) => row.number !== 1)).toEqual(
      groups,
    );
  });

  it.each(["ready", "largest", "smallest"] as const)(
    "%s uses loaded counts but keeps late detail counts in place",
    (sort) => {
      const rows = [1, 2, 3].map((number) => entry({ number, additions: 0, deletions: 0 }));
      const groups = [{ key: "others", label: "Others", entries: rows }] as const;
      const batches = [
        { ...rows[0]!, additions: 100, deletions: 0 },
        { ...rows[1]!, additions: 10, deletions: 0 },
      ];
      const loadedStats = mergePullRequestDiffStats(new Map(), batches);
      const initial = settlePullRequestSortStats(null, sort, new Map(), null, false);
      const partialStats = mergePullRequestDiffStats(new Map(), batches.slice(0, 1));
      const partial = settlePullRequestSortStats(
        initial,
        sort,
        partialStats,
        batches.slice(0, 1),
        false,
      );
      expect(partial).toBe(initial);
      const settling = displayPullRequestGroups(
        groups,
        sort,
        "",
        partialStats,
        partial.stats,
        "all",
      )[0]!.entries;
      expect(settling.map((row) => row.number)).toEqual([1, 2, 3]);
      expect(settling[0]!.additions).toBe(100);

      const settled = settlePullRequestSortStats(partial, sort, loadedStats, batches, true);
      const display = (stats: typeof loadedStats) =>
        displayPullRequestGroups(groups, sort, "", stats, settled.stats, "all")[0]!.entries;
      const expected = sort === "largest" ? [1, 2, 3] : [2, 1, 3];
      expect(display(loadedStats).map((row) => row.number)).toEqual(expected);
      const shown = display(loadedStats);
      display(mergePullRequestDiffStats(loadedStats, batches)).forEach((row, index) =>
        expect(row).toBe(shown[index]),
      );

      const detail = { ...rows[2]!, additions: sort === "largest" ? 1_000 : 1, deletions: 0 };
      const detailStats = mergePullRequestDiffStats(loadedStats, [detail]);
      expect(
        settlePullRequestSortStats(settled, sort, detailStats, [...batches, detail], true),
      ).toBe(settled);
      const filled = display(detailStats);
      expect(filled.map((row) => row.number)).toEqual(expected);
      expect(filled.find((row) => row.number === 3)?.additions).toBe(detail.additions);
      const reset = settlePullRequestSortStats(
        settled,
        `${sort}:refetched`,
        detailStats,
        null,
        false,
      );
      expect(
        displayPullRequestGroups(groups, sort, "", detailStats, reset.stats, "all")[0]!.entries.map(
          (row) => row.number,
        ),
      ).toEqual(sort === "largest" ? [3, 1, 2] : [3, 2, 1]);
    },
  );

  // regression: #9453 authored pull requests were not prioritized
  it("keeps authored work first and ranks each group by readiness", () => {
    const authoredWaiting = entry({ number: 1, checksState: "pending" });
    const authoredReady = entry({
      number: 2,
      checksState: "passing",
      reviewDecision: "approved",
    });
    const otherReady = entry({
      number: 3,
      checksState: "passing",
      reviewDecision: "approved",
    });
    const sorted = sortPullRequestGroups(
      [
        { key: "authored", label: "Authored", entries: [authoredWaiting, authoredReady] },
        { key: "others", label: "Others", entries: [otherReady] },
      ],
      "ready",
      "",
    );

    expect(sorted.map((group) => group.key)).toEqual(["authored", "others"]);
    expect(sorted.flatMap((group) => group.entries).map((row) => row.number)).toEqual([2, 1, 3]);
  });
});

describe("blocked-on-me ranking", () => {
  it("ranks authored work by how surely it is the author's to unblock, newest first within a tier", () => {
    const conflict = entry({
      number: 1,
      mergeability: "conflicting",
      checksState: "failing",
      updatedAt: "2026-08-01T00:00:00Z",
    });
    const olderFailing = entry({
      number: 2,
      checksState: "failing",
      updatedAt: "2026-08-01T00:00:00Z",
    });
    const changesRequested = entry({
      number: 3,
      reviewDecision: "changes-requested",
      checksState: "failing",
      updatedAt: "2026-08-02T00:00:00Z",
    });
    const approved = entry({ number: 4, checksState: "passing", reviewDecision: "approved" });
    const draft = entry({ number: 5, isDraft: true, checksState: "passing" });
    const waiting = entry({ number: 6 });
    const merged = entry({ number: 7, state: "merged", updatedAt: "2026-08-01T00:00:00Z" });
    const newerClosed = entry({ number: 8, state: "closed", updatedAt: "2026-08-03T00:00:00Z" });
    const newerFailing = entry({
      number: 9,
      checksState: "failing",
      updatedAt: "2026-08-03T00:00:00Z",
    });

    expect(
      rankPullRequestsBlockedOnAuthor([
        waiting,
        merged,
        olderFailing,
        draft,
        approved,
        changesRequested,
        newerClosed,
        conflict,
        newerFailing,
      ]).map((row) => row.number),
    ).toEqual([1, 3, 9, 2, 5, 6, 4, 8, 7]);
  });
});

describe("partitioning with the hosts' own priority reads", () => {
  const authoredRow = (number: number, updatedAt: string) =>
    entry({ number, updatedAt, author: { login: "Bilal", name: null, avatarUrl: null } });

  it("keeps Others in feed order when a continuation lands an authored row already partitioned", () => {
    const older = entry({ number: 1, updatedAt: "2026-07-05T00:00:00Z" });
    const newer = entry({ number: 2, updatedAt: "2026-07-06T00:00:00Z" });
    const mine = authoredRow(3, "2026-07-04T00:00:00Z");
    const groups = partitionPullRequestsWithPriority([newer, older, mine], [mine], []);
    expect(groups.map((group) => group.key)).toEqual(["authored", "others"]);
    expect(groups[1]!.entries.map((item) => item.number)).toEqual([2, 1]);
    expect(groups[0]!.entries.map((item) => item.number)).toEqual([3]);
  });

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

  it("lists a pull request once when another environment's authored read supplies it", () => {
    const mine = authoredRow(4, "2026-07-01T00:00:00Z");
    const groups = partitionPullRequestsWithPriority(
      [{ ...mine, environmentId: ENV_1 }],
      [{ ...mine, environmentId: ENV_2 }],
      [],
    );
    expect(groups.map((group) => [group.key, group.entries])).toEqual([
      ["authored", [{ ...mine, environmentId: ENV_1 }]],
    ]);
  });
});

describe("remembered pull request list controls", () => {
  const makeStorage = () => {
    const held = new Map<string, string>();
    return {
      getItem: (key: string) => held.get(key) ?? null,
      setItem: (key: string, value: string) => void held.set(key, value),
    };
  };

  it("remembers the selected project member independently of the server scope", () => {
    const storage = makeStorage();
    const preferences = {
      involvement: "all",
      state: "open",
      projectId: ProjectId.make("main"),
      projectEnvironmentId: EnvironmentId.make("cups"),
    } as const;
    writePullRequestListPreferences(preferences, storage);
    expect(readPullRequestListPreferences(storage)).toEqual(preferences);
  });

  // regression: #9188 corrupt stored list controls broke the page
  it("falls back to the default controls when storage is corrupt", () => {
    const storage = makeStorage();
    storage.setItem("t3.pullRequests.preferences", "{not json");
    expect(readPullRequestListPreferences(storage)).toEqual({ involvement: "all", state: "open" });
  });

  // regression: a pasted search over 200 characters reset every remembered control
  it("keeps every control when long text is remembered", () => {
    const storage = makeStorage();
    const [long, kept] = [`${"a".repeat(198)}🇺🇸 rest`, "a".repeat(198)];
    const labels = Array.from({ length: 11 }, (_, index) => `label-${index}`);
    const text = (value: string) => ({ host: value, q: value, author: value });
    const controls = { involvement: "authored", state: "merged" } as const;
    writePullRequestListPreferences(
      { ...controls, ...text(long), labels: [long, ...labels] },
      storage,
    );
    expect(readPullRequestListPreferences(storage)).toEqual({
      ...controls,
      ...text(kept),
      labels: [kept, ...labels.slice(0, 9)],
    });
  });

  it("falls back when browser policy denies storage", () => {
    const denied = {
      getItem: () => {
        throw new Error("storage denied");
      },
      setItem: () => {
        throw new Error("storage denied");
      },
    };
    expect(readPullRequestListPreferences(denied)).toEqual({ involvement: "all", state: "open" });
    expect(() =>
      writePullRequestListPreferences({ involvement: "all", state: "open" }, denied),
    ).not.toThrow();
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

  it("orders host timestamps by instant across offsets and fractional seconds", () => {
    const entries = [
      entry({ number: 1, updatedAt: "2026-07-05T01:00:00+02:00" }),
      entry({ number: 2, updatedAt: "2026-07-05T00:30:00Z" }),
      entry({ number: 3, updatedAt: "2026-07-05T00:30:00.5Z" }),
    ];
    const merged = mergePullRequestLists([
      [ENV_1, answer({ entries: entries.slice(0, 2) })],
      [ENV_2, answer({ entries: entries.slice(2) })],
    ]);

    expect(merged?.entries.map((row) => row.number)).toEqual([3, 2, 1]);
  });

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

  it.each([false, true])(
    "merges worktree batches without duplicate rows (reversed: %s)",
    (reverse) => {
      const older = entry({
        projectId: "worktree-1" as ProjectId,
        number: 4,
        updatedAt: "2026-07-01T00:00:00Z",
      });
      const newer = entry({
        projectId: "worktree-101" as ProjectId,
        number: 4,
        updatedAt: "2026-07-02T00:00:00Z",
      });
      const rows = reverse ? [newer, older] : [older, newer];
      const merged = mergePullRequestLists([
        ...rows.map((row) => [ENV_1, answer({ entries: [row] })] as const),
        [ENV_2, answer({ entries: [older] })],
      ]);
      expect(merged?.entries).toEqual([{ ...newer, environmentId: ENV_1 }]);
    },
  );

  it("keeps a pull request two environments read on the first environment that answered", () => {
    const older = entry({ number: 4, updatedAt: "2026-07-01T00:00:00Z" });
    const newer = entry({ number: 4, updatedAt: "2026-07-02T00:00:00Z" });
    const merged = mergePullRequestLists([
      [ENV_1, answer({ entries: [older] })],
      [ENV_2, answer({ entries: [newer] })],
    ]);
    expect(merged?.entries).toEqual([{ ...older, environmentId: ENV_1 }]);
  });

  it("keeps Azure pull requests from distinct projects with the same repository name and number", () => {
    const first = entry({
      provider: SourceControlProviderKind.make("azure-devops"),
      host: "dev.azure.com",
      repository: "web",
      number: 4,
      projectId: "azure-first" as ProjectId,
      url: "https://dev.azure.com/acme/first/_git/web/pullrequest/4",
    });
    const second = {
      ...first,
      projectId: "azure-second" as ProjectId,
      url: "https://dev.azure.com/acme/second/_git/web/pullrequest/4",
    };
    const merged = mergePullRequestLists([[ENV_1, answer({ entries: [first, second] })]]);
    expect(merged?.entries).toEqual(
      [first, second].map((entry) => ({ ...entry, environmentId: ENV_1 })),
    );
  });

  // regression: #6490 one environment's error showed on every environment
  it("keeps project errors scoped to the environment that reported them", () => {
    const error = {
      projectId: "project-1" as ProjectId,
      projectTitle: "Web",
      message: "Not signed in",
    } as const;
    const merged = mergePullRequestLists([
      [ENV_1, answer({ errors: [error] })],
      [ENV_2, answer()],
    ]);

    expect(merged?.errors).toEqual([{ ...error, environmentId: ENV_1 }]);
  });

  it("counts a listing with no rows as empty even when a project could not be read", () => {
    const error = {
      projectId: "project-1" as ProjectId,
      projectTitle: "Web",
      message: "acme/web could not be read.",
    } as const;
    const data = mergePullRequestLists([[ENV_1, answer({ errors: [error] })]]);

    expect(pullRequestListAnsweredEmpty({ data, isPending: false, error: null })).toBe(true);
    expect(pullRequestListAnsweredEmpty({ data, isPending: true, error: null })).toBe(false);
  });

  it("folds a host reached from two environments into one switcher row", () => {
    const merged = mergePullRequestLists([
      [ENV_1, answer()],
      [
        ENV_2,
        answer({
          providers: [
            {
              host: "github.com",
              kind: SourceControlProviderKind.make("github"),
              searchesOnHost: false,
              projectCount: 2,
              configured: false,
              detail: "Not signed in.",
            },
          ],
        }),
      ],
    ]);
    expect(merged?.providers).toEqual([
      {
        host: "github.com",
        kind: "github",
        searchesOnHost: false,
        projectCount: 3,
        configured: true,
        detail: null,
      },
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
});

describe("the project an id names", () => {
  const projects = [
    { id: "project-1", environmentId: ENV_1 },
    { id: "project-1", environmentId: ENV_2 },
    { id: "project-2", environmentId: ENV_2 },
  ];

  it("answers a bare id only where one server has it", () => {
    expect(findScopedProject(projects, null, "project-2")?.environmentId).toBe(ENV_2);
    expect(findScopedProject(projects, null, "project-1")).toBeUndefined();
  });
});

describe("which environments a listing should ask", () => {
  const ENV_3 = "env-3" as EnvironmentId;
  const environmentIds = [ENV_1, ENV_2, ENV_3];

  it("asks only the environments that actually hold an ambiguous bare id, never a third that doesn't", () => {
    const projects = [
      { id: "project-1", environmentId: ENV_1 },
      { id: "project-1", environmentId: ENV_2 },
    ];
    expect(
      resolveQueryEnvironmentIds(environmentIds, projects, undefined, "project-1", true),
    ).toEqual([ENV_1, ENV_2]);
  });
});

describe("the server a saved selection names", () => {
  const known = new Set([ENV_1, ENV_2]);

  it("resolves to nothing yet for a server that is known but not ready, rather than falling back", () => {
    expect(resolveSelectedEnvironmentId(ENV_2, known, ENV_1)).toBe(ENV_2);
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

  it("shows a reply's queued merge as open and never un-merges a merged row", () => {
    const reply = { state: "open", updatedAt: "2026-07-03T00:00:00Z", observedAt: 300 } as const;
    const override = pullRequestOverrideAfterAction(
      entry(1, "open"),
      "merge",
      new Date(900),
      1,
      reply as unknown as PullRequestSummary,
    )!;
    const overrides = new Map([["#1", override]]);
    expect(applyPullRequestOverrides([entry(1, "open")], overrides, key, "open")).toMatchObject([
      { state: "open", updatedAt: reply.updatedAt, observedAt: 300 },
    ]);
    expect(
      applyPullRequestOverrides([entry(1, "merged")], overrides, key, "all").map(
        (row) => row.state,
      ),
    ).toEqual(["merged"]);
  });

  it("keeps a confirmed close hidden when its override is cleared", () => {
    const at = 1_000_000;
    const rows = [entry(1, "closed"), entry(2, "open"), entry(3, "merged")];
    const overrides = new Map([
      ["#1", { state: "closed" as const, updatedAt: "2026-07-03T00:00:00Z", token: 1, at }],
    ]);
    const settled = settlePullRequestOverrides(overrides, rows, key, at + 5_000);
    expect(settled.size).toBe(0);
    expect(applyPullRequestOverrides(rows, settled, key, "open").map((row) => row.number)).toEqual([
      2,
    ]);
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

  it("does not hand back the old order when only the order changed", () => {
    const previous = [entry(1, "open"), entry(2, "open")];
    const swapped = reusePullRequestEntries(previous, [entry(2, "open"), entry(1, "open")], key);
    expect(swapped).not.toBe(previous);
    expect(swapped.map((row) => row.number)).toEqual([2, 1]);
  });
});

describe("linked pull request row details", () => {
  const alice = { login: "alice", name: null, avatarUrl: null };
  const bob = { login: "bob", name: null, avatarUrl: null };
  const snapshot: ThreadPullRequestSnapshot = {
    state: "open",
    title: "Saved",
    headBranch: "feat",
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-07-01T00:00:00Z",
    syncedAt: "2026-07-01T00:00:00Z",
    author: alice,
    additions: 1,
    deletions: 2,
    checksState: "pending",
    reviewDecision: "review-required",
  };
  const live = (overrides: Partial<PullRequestSummary>): PullRequestSummary => ({
    provider: SourceControlProviderKind.make("github"),
    projectId: "project-1" as ProjectId,
    repository: "pingdotgg/t3code",
    number: 1,
    url: "https://github.com/pingdotgg/t3code/pull/1",
    title: "Live",
    headBranch: "feat",
    baseBranch: "main",
    state: "open",
    updatedAt: "2026-07-02T00:00:00Z",
    ...overrides,
  });

  it("prefers the live summary, honours its explicit clears, and falls back to the snapshot", () => {
    expect(
      linkedPullRequestRowDetails(
        live({
          author: bob,
          additions: 10,
          deletions: 20,
          checksState: "passing",
          reviewDecision: "approved",
        }),
        snapshot,
      ),
    ).toEqual({
      checksState: "passing",
      reviewDecision: "approved",
      author: bob,
      additions: 10,
      deletions: 20,
      updatedAt: "2026-07-02T00:00:00Z",
    });
    expect(
      linkedPullRequestRowDetails(
        live({ author: null, additions: 0, deletions: 0, checksState: null, reviewDecision: null }),
        snapshot,
      ),
    ).toEqual({
      checksState: null,
      reviewDecision: null,
      author: null,
      additions: 0,
      deletions: 0,
      updatedAt: "2026-07-02T00:00:00Z",
    });
    expect(
      linkedPullRequestRowDetails(live({ updatedAt: UNDATED_PULL_REQUEST_UPDATED_AT }), {
        ...snapshot,
        updatedAt: null,
      }),
    ).toEqual({
      checksState: "pending",
      reviewDecision: "review-required",
      author: alice,
      additions: 1,
      deletions: 2,
      updatedAt: null,
    });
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

describe("refresh page size", () => {
  const twoPagesAcrossFourRepositories = (provider: "github" | "gitlab") =>
    ["a", "b", "c", "d"].flatMap((name) =>
      Array.from({ length: 198 }, (_, index) =>
        entry({
          number: index + 1,
          provider: SourceControlProviderKind.make(provider),
          repository: `pingdotgg/${name}`,
        }),
      ),
    );

  it("asks each repository for its own rows where repositories are read one at a time", () => {
    expect(largestPullRequestReadCount(twoPagesAcrossFourRepositories("gitlab"))).toBe(198);
  });

  // regression: #19403 refreshes were not bounded by each tracker read
  it("asks for the whole host where one search reads every repository", () => {
    expect(largestPullRequestReadCount(twoPagesAcrossFourRepositories("github"))).toBe(792);
  });
});

describe("findProjectForRepository", () => {
  it("resolves Azure bare names using matching project and environment scope", () => {
    const azure = (id: string, environmentId: string, path: string) => ({
      id,
      environmentId,
      repositoryIdentity: {
        canonicalKey: `dev.azure.com/${path}`,
        locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl: "" },
        provider: SourceControlProviderKind.make("azure-devops"),
        displayName: path,
        owner: "contoso",
        name: path.split("/").at(-1)!,
      },
    });
    const payments = azure("p1", ENV_1, "contoso/payments/_git/api");
    const billing = azure("p2", ENV_1, "contoso/billing/_git/api");
    const remoteBilling = azure("p2", ENV_2, "contoso/billing/_git/api");
    const unrelated = azure("p3", ENV_2, "contoso/billing/_git/web");
    const projects = [payments, billing, remoteBilling, unrelated];

    expect(findProjectForRepository(projects, { repository: "api" })).toBe(payments);
    expect(
      findProjectForRepository(projects, {
        repository: "api",
        scopedProjectId: "p2",
        scopedEnvironmentId: ENV_2,
      }),
    ).toBe(remoteBilling);
    expect(
      findProjectForRepository(projects, {
        repository: "api",
        scopedProjectId: "p3",
        scopedEnvironmentId: ENV_2,
      }),
    ).toBe(payments);
  });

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

  it("keeps showing an author picked from the host's search once the search clears", () => {
    const loaded = [{ actor: actor("julius"), count: 4, mergedCount: 3 }];
    const hosted = [actor("Juliana", "Juliana")];

    expect(selectedPullRequestAuthor(loaded, hosted, "juliana")?.actor).toEqual(
      actor("Juliana", "Juliana"),
    );
    expect(selectedPullRequestAuthor(loaded, [], "juliana")?.actor.login).toBe("juliana");
    expect(selectedPullRequestAuthor(loaded, hosted, "JULIUS")?.count).toBe(4);
    expect(selectedPullRequestAuthor(loaded, hosted, undefined)).toBeUndefined();
  });

  it("puts the host's authors after the first loaded matches rather than after all of them", () => {
    const loaded = Array.from({ length: 40 }, (_, index) => ({
      actor: actor(`dev-${index}`),
      count: 1,
      mergedCount: 0,
    }));

    const choices = pullRequestAuthorChoices(loaded, [actor("dev-from-host")], "dev");

    expect(choices.slice(0, 30).map((choice) => choice.actor.login)).toContain("dev-from-host");
  });

  it("keeps a loaded label's count when only the host's search found it", () => {
    const loaded = [{ name: "size:XL", color: "d93f0b", count: 7 }];

    const choices = pullRequestLabelChoices(
      loaded,
      [
        { name: "size:XL", color: "d93f0b" },
        { name: "bug", color: null },
      ],
      "xl-ish",
    );

    expect(choices).toEqual([
      { name: "size:XL", color: "d93f0b", count: 7 },
      { name: "bug", color: null, count: 0 },
    ]);
  });

  it("matches loaded authors and labels when the search types accents as combining marks", () => {
    const authors = [{ actor: actor("renee", "Ren\u00e9e"), count: 1, mergedCount: 0 }];
    const labels = [{ name: "am\u00e9lioration", color: null, count: 1 }];

    expect(pullRequestAuthorChoices(authors, [], "Rene\u0301e")).toEqual(authors);
    expect(pullRequestLabelChoices(labels, [], "ame\u0301lioration")).toEqual(labels);
  });

  it("keeps matching a decomposed loaded label by the letters before its combining mark", () => {
    const labels = [{ name: "cafe\u0301", color: null, count: 1 }];

    expect(pullRequestLabelChoices(labels, [], "cafe")).toEqual(labels);
  });

  it("restores a selected label's color and count from loaded facets or host labels", () => {
    const loaded = [{ name: "bug", color: "d73a4a", count: 5 }];
    const hosted = [{ name: "size:XL", color: "d93f0b" }];

    expect(selectedPullRequestLabels(loaded, hosted, ["BUG", "size:xl", "custom"])).toEqual([
      { name: "bug", color: "d73a4a", count: 5 },
      { name: "size:XL", color: "d93f0b", count: 0 },
      { name: "custom", color: null, count: 0 },
    ]);
  });

  it("keeps a host-only label's color after the host answers a new search without it", () => {
    const first = rememberPullRequestLabels([], [{ name: "release-blocker", color: "b60205" }]);
    const next = rememberPullRequestLabels(first, [{ name: "docs", color: "0075ca" }]);

    expect(selectedPullRequestLabels([], next, ["release-blocker"])).toEqual([
      { name: "release-blocker", color: "b60205", count: 0 },
    ]);
    expect(rememberPullRequestLabels(next, [{ name: "docs", color: "0075ca" }])).toBe(next);
  });

  it("keeps a host-only author's avatar after the host answers a new search without them", () => {
    const juliana = { login: "Juliana", name: "Juliana", avatarUrl: "https://host/juliana.png" };
    const first = rememberPullRequestAuthors([], [juliana]);
    const next = rememberPullRequestAuthors(first, [actor("theo")]);

    expect(selectedPullRequestAuthor([], next, "juliana")?.actor).toEqual(juliana);
    expect(rememberPullRequestAuthors(next, [actor("theo")])).toBe(next);
    expect(rememberPullRequestAuthors(next, [])).toBe(next);

    const moved = { ...juliana, avatarUrl: "https://host/juliana-new.png" };
    expect(
      selectedPullRequestAuthor([], rememberPullRequestAuthors(first, [moved]), "juliana")?.actor,
    ).toEqual(moved);
  });
});
