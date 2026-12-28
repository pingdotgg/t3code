import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry, PullRequestListResult } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  appendPullRequestListPage,
  continuedReloadPullRequestListInput,
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  mergePullRequestListEntries,
  mergeEnvironmentPullRequestPages,
  nextPullRequestListInput,
  PR_LIST_PAGE_SIZE,
  pullRequestListCoveredRepositories,
  pullRequestListHead,
  pullRequestListInput,
  reloadPullRequestListInput,
  reloadedPullRequestListPages,
  scopedPullRequestListKey,
} from "./pullRequestList";

function entry(number: number, patch: Partial<PullRequestListEntry> = {}): PullRequestListEntry {
  const host = patch.host ?? "github.com";
  const repository = patch.repository ?? "org/repo";
  return {
    number,
    provider: SourceControlProviderKind.make("github"),
    host,
    repository,
    projectId: "project" as PullRequestListEntry["projectId"],
    projectTitle: "Project",
    title: `Change ${number}`,
    url: `https://${host}/${repository}/pull/${number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "unknown",
    additions: 0,
    deletions: 0,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: `2026-10-${String(number).padStart(2, "0")}T00:00:00Z`,
    observedAt: 1,
    viewerReviewRequested: false,
    labels: [],
    ...patch,
  };
}
function page(
  entries: readonly PullRequestListEntry[],
  nextCursors: PullRequestListResult["nextCursors"] = {},
): PullRequestListResult {
  return {
    entries,
    nextCursors,
    truncated: Object.keys(nextCursors).length > 0,
    viewers: { "github.com": "octocat" },
    providers: [],
    errors: [],
  };
}

describe("mobile PR list pagination", () => {
  it("continues only the repositories that have more, preserving the query and filters", () => {
    const first = pullRequestListHead(
      null,
      page([entry(3)], { "github.com org/repo": "opaque-boundary" }),
    );
    expect(
      nextPullRequestListInput(first, {
        state: "open",
        query: "fix",
        filters: { draft: "hide" },
        limit: 30,
      }),
    ).toEqual({
      state: "open",
      query: "fix",
      filters: { draft: "hide" },
      limit: 30,
      cursors: { "github.com org/repo": "opaque-boundary" },
    });
    const next = appendPullRequestListPage(first, page([entry(2), entry(1)]), {
      state: "open",
      cursors: first.nextCursors,
    });
    expect(next.entries.map((row) => row.number)).toEqual([3, 2, 1]);
    expect(nextPullRequestListInput(next, { state: "open" })).toBeNull();
  });
  it("deduplicates page boundaries and never overwrites a fresh row with an older slice", () => {
    const current = entry(2, { title: "Retitled", observedAt: 20 });
    expect(
      mergePullRequestListEntries([current], [entry(2, { observedAt: 10 }), entry(1)]),
    ).toEqual([current, entry(1)]);
    expect(
      mergePullRequestListEntries([entry(1)], [entry(2, { host: "enterprise.test" }), entry(2)]),
    ).toHaveLength(3);
  });
  it("refreshes the head without dropping older loaded pages or rewinding their cursor", () => {
    const first = pullRequestListHead(null, page([entry(3)], { repo: "first" }));
    const continued = appendPullRequestListPage(first, page([entry(2)], { repo: "second" }), {
      state: "open",
      cursors: first.nextCursors,
    });
    const updated = pullRequestListHead(
      continued,
      page([entry(4), entry(3, { title: "New title", observedAt: 2 })], { repo: "first-new" }),
    );
    expect(updated.entries.map((row) => row.number)).toEqual([4, 3, 2]);
    expect(updated.entries[1]?.title).toBe("New title");
    expect(updated.nextCursors).toEqual({ repo: "second" });
    expect(pullRequestListHead(updated, updated.head)).toBe(updated);
  });
  it("drops a row that left the refreshed head while older pages are loaded", () => {
    const first = pullRequestListHead(null, page([entry(4), entry(3)], { repo: "first" }));
    const continued = appendPullRequestListPage(first, page([entry(2), entry(1)]), {
      state: "open",
      cursors: first.nextCursors,
    });
    // #3 merged on the host, so the open list's head now reaches down to #2.
    const refreshed = pullRequestListHead(continued, page([entry(4), entry(2)], { repo: "next" }));
    expect(refreshed.entries.map((row) => row.number)).toEqual([4, 2, 1]);
  });
  it("keeps later-page rows a refreshed head lacks, whatever order the host lists in", () => {
    // A host that lists by creation: #2 is older than the head's rows but was updated after them.
    const late = entry(2, { updatedAt: "2026-10-27T00:00:00Z" });
    const first = pullRequestListHead(null, page([entry(9), entry(8)], { repo: "first" }));
    const continued = appendPullRequestListPage(
      first,
      page([late, entry(5, { repository: "org/other" })]),
      { state: "open", cursors: first.nextCursors },
    );
    const refreshed = pullRequestListHead(continued, page([entry(9), entry(8)], { repo: "next" }));
    expect(refreshed.entries.map((row) => row.number)).toEqual([2, 9, 8, 5]);
    expect(refreshed.stale).toBe(true);
    // #8 is gone from the head, which reaches no row from a later page: it may only have slid.
    const slid = pullRequestListHead(continued, page([entry(10), entry(9)], { repo: "next" }));
    expect(slid.entries.map((row) => row.number)).toEqual([2, 10, 9, 8, 5]);
  });
  it("reads the loaded pages again after a head refresh and drops the rows that left", () => {
    const first = pullRequestListHead(null, page([entry(4), entry(3)], { repo: "first" }));
    const continued = appendPullRequestListPage(first, page([entry(2), entry(1)]), {
      state: "open",
      cursors: first.nextCursors,
    });
    const stale = pullRequestListHead(continued, page([entry(4), entry(3)], { repo: "next" }));
    const input = reloadPullRequestListInput(stale, { state: "open", limit: PR_LIST_PAGE_SIZE });
    expect(input).toEqual({ state: "open", limit: PR_LIST_PAGE_SIZE });
    // #2 merged on the host: it was on the second page, which the head says nothing about.
    const reloaded = reloadedPullRequestListPages(
      stale,
      page([entry(4), entry(3), entry(1, { checksState: "failing" })]),
      PR_LIST_PAGE_SIZE,
    );
    expect(reloaded.entries.map((row) => [row.number, row.checksState])).toEqual([
      [4, undefined],
      [3, undefined],
      [1, "failing"],
    ]);
    expect(reloaded.stale).toBeUndefined();
    expect(pullRequestListHead(reloaded, stale.head)).toBe(reloaded);
  });
  it("keeps the rows past a re-read that stopped short of them", () => {
    const rows = Array.from({ length: 130 }, (_, index) =>
      entry(index + 1, { updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 130 - index)).toISOString() }),
    );
    const loaded = rows.slice(0, 120);
    const first = pullRequestListHead(null, page(loaded.slice(0, 30), { repo: "first" }));
    const continued = appendPullRequestListPage(first, page(loaded.slice(30), { repo: "end" }), {
      state: "open",
      cursors: first.nextCursors,
    });
    const stale = pullRequestListHead(continued, page(loaded.slice(0, 30), { repo: "next" }));
    // The host answers a hundred rows at most, and #50 merged.
    const answer = page(
      rows.slice(0, 100).filter((row) => row.number !== 50),
      { repo: "at-100" },
    );
    expect(continuedReloadPullRequestListInput(stale, answer, { state: "open" })).toEqual({
      state: "open",
      limit: 30,
      cursors: { repo: "at-100" },
    });
    // Had the continuation failed, the answer could not tell which of the 120 rows left.
    expect(reloadedPullRequestListPages(stale, answer, 120).entries).toHaveLength(120);
    // It reaches past what was loaded, so nothing is left to keep on trust.
    const whole = page([...answer.entries, ...rows.slice(100)], { repo: "at-130" });
    expect(continuedReloadPullRequestListInput(stale, whole, { state: "open" })).toBeNull();
    const reloaded = reloadedPullRequestListPages(stale, whole, 120);
    expect(reloaded.entries).toHaveLength(129);
    expect(reloaded.entries.map((row) => row.number)).not.toContain(50);
  });
  it("drops a row of a repository that ended while another still has more", () => {
    const a = { repository: "org/a" };
    const b = { repository: "org/b" };
    const keys = { a: "github.com org/a", b: "github.com org/b" };
    const first = pullRequestListHead(
      null,
      page([entry(9, a), entry(8, b)], { [keys.a]: "a1", [keys.b]: "b1" }),
    );
    const continued = appendPullRequestListPage(
      first,
      page([entry(7, a), entry(6, b)], { [keys.b]: "b2" }),
      { state: "open", cursors: first.nextCursors },
    );
    const stale = pullRequestListHead(
      continued,
      page([entry(9, a), entry(8, b)], { [keys.a]: "a1", [keys.b]: "b1" }),
    );
    // #7 merged. Read on their own, "a" ended one row short and only "b" goes on.
    const apart = page([entry(9, a), entry(8, b), entry(6, b), entry(5, b)], { [keys.b]: "b3" });
    expect(continuedReloadPullRequestListInput(stale, apart, { state: "open" })).toBeNull();
    expect(reloadedPullRequestListPages(stale, apart, 30).entries.map((row) => row.number)).toEqual(
      [9, 8, 6, 5],
    );
    // Read in one search, both go on: only "a", which is short, is continued.
    const together = page([entry(9, a), entry(8, b), entry(6, b)], {
      [keys.a]: "a2",
      [keys.b]: "b3",
    });
    expect(continuedReloadPullRequestListInput(stale, together, { state: "open" })).toEqual({
      state: "open",
      limit: 30,
      cursors: { [keys.a]: "a2" },
    });
    expect(reloadedPullRequestListPages(stale, together, 30).entries).toHaveLength(4);
  });
});

describe("all-environment PR list", () => {
  const cups = EnvironmentId.make("cups");
  const mbp = EnvironmentId.make("mbp");
  it("combines independent pages, collapses duplicate PRs, and keeps their source for navigation", () => {
    const first = pullRequestListHead(null, page([entry(3), entry(1)], { repo: "cups-next" }));
    const second = pullRequestListHead(null, page([entry(2), entry(1)], { repo: "mbp-next" }));
    const merged = mergeEnvironmentPullRequestPages([
      { environmentId: cups, pages: first },
      { environmentId: mbp, pages: second },
    ]);
    const rows = filterPullRequestList(
      merged.entries,
      DEFAULT_PR_LIST_CONTROLS,
      merged.viewers,
      "",
      merged.localSearchHosts,
    );
    expect(rows.map((row) => [row.number, row.environmentId])).toEqual([
      [3, cups],
      [2, mbp],
      [1, cups],
    ]);
    expect(scopedPullRequestListKey(rows[1]!)).toBe("mbp:github.com:org/repo:2");
    expect(nextPullRequestListInput(first, { state: "open" })?.cursors).toEqual({
      repo: "cups-next",
    });
    expect(nextPullRequestListInput(second, { state: "open" })?.cursors).toEqual({
      repo: "mbp-next",
    });
    const continued = appendPullRequestListPage(first, page([entry(4)]), {
      state: "open",
      cursors: first.nextCursors,
    });
    expect(nextPullRequestListInput(continued, { state: "open" })).toBeNull();
    expect(nextPullRequestListInput(second, { state: "open" })?.cursors).toEqual({
      repo: "mbp-next",
    });
  });
});

describe("mobile PR scan and filters", () => {
  it("matches local-search rows typed without their accents", () => {
    const rows = [entry(1, { title: "Fix Ren\u00e9e" }), entry(2)];
    const filtered = filterPullRequestList(
      rows,
      DEFAULT_PR_LIST_CONTROLS,
      {},
      "Renee",
      new Set(["github.com"]),
    );
    expect(filtered.map((row) => row.number)).toEqual([1]);
  });
  it("resolves authored and author:me per host rather than mixing account identities", () => {
    const rows = [entry(1), entry(2, { host: "enterprise.test" })];
    const viewers = { "github.com": "Octocat", "enterprise.test": "someone-else" };
    expect(
      filterPullRequestList(
        rows,
        { ...DEFAULT_PR_LIST_CONTROLS, involvement: "authored" },
        viewers,
        "",
        new Set(),
      ).map((row) => row.number),
    ).toEqual([1]);
    expect(
      filterPullRequestList(
        rows,
        { ...DEFAULT_PR_LIST_CONTROLS, filters: { author: "me" } },
        viewers,
        "",
        new Set(),
      ).map((row) => row.number),
    ).toEqual([1]);
    expect(
      filterPullRequestList(rows, DEFAULT_PR_LIST_CONTROLS, viewers, "author:@me", new Set()).map(
        (row) => row.number,
      ),
    ).toEqual([1]);
  });
  it("reads a typed draft qualifier as a filter and searches only the text left over", () => {
    expect(pullRequestListInput(DEFAULT_PR_LIST_CONTROLS, "draft:false fix")).toEqual({
      state: "open",
      involvement: "all",
      filters: { draft: "hide" },
      limit: PR_LIST_PAGE_SIZE,
      query: "fix",
    });
    const rows = [
      entry(1, { title: "Fix parser" }),
      entry(2, { title: "Fix drafts", isDraft: true }),
      entry(3),
    ];
    expect(
      filterPullRequestList(
        rows,
        DEFAULT_PR_LIST_CONTROLS,
        {},
        "draft:false fix",
        new Set(["github.com"]),
      ).map((row) => row.number),
    ).toEqual([1]);
  });
  it("lists a shared repository's row from a connected environment over an offline one", () => {
    const rows = [
      { ...entry(1), environmentId: "laptop" },
      { ...entry(1), environmentId: "server" },
    ];
    const pick = (connected: ReadonlySet<string>) =>
      filterPullRequestList(rows, DEFAULT_PR_LIST_CONTROLS, {}, "", new Set(), connected).map(
        (row) => row.environmentId,
      );
    expect(pick(new Set(["server"]))).toEqual(["server"]);
    expect(pick(new Set(["laptop", "server"]))).toEqual(["laptop"]);
    expect(pick(new Set())).toEqual(["laptop"]);

    // An offline environment's cached rows for a repository a connected environment listed are
    // stale (merged or closed PRs linger). Repositories that failed, live only offline, or sit in
    // another Azure DevOps organization under the same short name keep their offline rows.
    const connected = new Set(["desktop"]);
    const covered = pullRequestListCoveredRepositories(
      [
        {
          environmentId: "desktop",
          head: {
            viewers: { "github.com": "alice" },
            providers: [
              {
                host: "github.com",
                kind: SourceControlProviderKind.make("github"),
                searchesOnHost: true,
                projectCount: 2,
                configured: true,
                detail: null,
              },
              {
                host: "dev.azure.com",
                kind: SourceControlProviderKind.make("azure-devops"),
                searchesOnHost: false,
                projectCount: 1,
                configured: true,
                detail: null,
              },
            ],
            errors: [
              {
                projectId: "desktop-errored" as PullRequestListEntry["projectId"],
                projectTitle: "Errored",
                message: "Rate limited",
              },
            ],
          },
        },
      ],
      [
        {
          id: "desktop-shared",
          environmentId: "desktop",
          repositoryIdentity: { canonicalKey: "github.com/org/shared" },
        },
        {
          id: "desktop-errored",
          environmentId: "desktop",
          repositoryIdentity: { canonicalKey: "github.com/org/errored" },
        },
        {
          id: "desktop-azure",
          environmentId: "desktop",
          repositoryIdentity: { canonicalKey: "dev.azure.com/org-a/project/_git/web" },
        },
      ],
      connected,
    );
    const azure = (number: number, organization: string) => ({
      ...entry(number, {
        provider: SourceControlProviderKind.make("azure-devops"),
        host: "dev.azure.com",
        repository: "web",
        url: `https://dev.azure.com/${organization}/project/_git/web/pullrequest/${number}`,
      }),
      environmentId: "laptop",
    });
    const mixedRows = [
      { ...entry(1, { repository: "org/shared" }), environmentId: "desktop" },
      { ...entry(2, { repository: "org/shared" }), environmentId: "laptop" },
      { ...entry(3, { repository: "org/errored" }), environmentId: "laptop" },
      { ...entry(4, { repository: "org/only-laptop" }), environmentId: "laptop" },
      azure(5, "org-a"),
      azure(6, "org-b"),
    ];
    expect(
      filterPullRequestList(
        mixedRows,
        DEFAULT_PR_LIST_CONTROLS,
        {},
        "",
        new Set(),
        connected,
        covered,
      ).map((row) => row.number),
    ).toEqual([6, 4, 3, 1]);

    // "Authored by me" depends on who the offline environment is signed in as: only rows for the
    // same viewer are covered by the connected environment's answer.
    const authored = (number: number, login: string, environmentId: string) => ({
      ...entry(number, {
        repository: "org/shared",
        author: { login, name: null, avatarUrl: null },
      }),
      environmentId,
    });
    expect(
      filterPullRequestList(
        [authored(10, "alice", "laptop"), authored(11, "bob", "other-laptop")],
        { ...DEFAULT_PR_LIST_CONTROLS, involvement: "authored" },
        { "laptop github.com": "alice", "other-laptop github.com": "bob" },
        "",
        new Set(),
        connected,
        covered,
      ).map((row) => row.number),
    ).toEqual([11]);
  });
});
