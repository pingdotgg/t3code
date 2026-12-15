import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestListEntry,
  type PullRequestListResult,
} from "@t3tools/contracts";
import {
  appendPullRequestListPage,
  DEFAULT_PR_LIST_CONTROLS,
  EMPTY_PULL_REQUEST_STATS_CACHE,
  filterPullRequestList,
  mergePullRequestListEntries,
  mergeEnvironmentPullRequestPages,
  nextPullRequestListInput,
  PR_LIST_PAGE_SIZE,
  pullRequestFilterChoices,
  pullRequestLabelColors,
  pullRequestListFacets,
  pullRequestListCoveredRepositories,
  pullRequestListHead,
  pullRequestListInput,
  readPullRequestStat,
  scopedPullRequestListKey,
  pullRequestStatKey,
  withAnsweredPullRequestStats,
  withListedPullRequests,
  withShownPullRequestStats,
  withoutScratchProjectScope,
  pullRequestProjectChoices,
  toggledPullRequestLabels,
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
    const rows = [entry(1, { title: "Fix Renée" }), entry(2)];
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
    // another organization under the same short name keep their offline rows.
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
          id: "desktop-org-a",
          environmentId: "desktop",
          repositoryIdentity: { canonicalKey: "github.com/org-a/web" },
        },
      ],
      connected,
    );
    // The server names an unselected repository by its short name, so two organizations can
    // report the same `repository`; only the URL distinguishes them.
    const github = (number: number, organization: string) => ({
      ...entry(number, {
        provider: SourceControlProviderKind.make("github"),
        host: "github.com",
        repository: "web",
        url: `https://github.com/${organization}/web/pull/${number}`,
      }),
      environmentId: "laptop",
    });
    const mixedRows = [
      { ...entry(1, { repository: "org/shared" }), environmentId: "desktop" },
      { ...entry(2, { repository: "org/shared" }), environmentId: "laptop" },
      { ...entry(3, { repository: "org/errored" }), environmentId: "laptop" },
      { ...entry(4, { repository: "org/only-laptop" }), environmentId: "laptop" },
      github(5, "org-a"),
      github(6, "org-b"),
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

describe("withoutScratchProjectScope", () => {
  const projects = [
    { id: "repo", environmentId: "env-a" },
    { id: "scratch", environmentId: "env-a", isScratch: true as const },
  ];

  it("reads a scope saved on the Scratch folder as all projects", () => {
    const controls = withoutScratchProjectScope(
      { ...DEFAULT_PR_LIST_CONTROLS, projectId: "scratch", projectEnvironmentId: "env-a" },
      projects,
    );
    expect(controls.projectId).toBeUndefined();
    expect(controls.projectEnvironmentId).toBeUndefined();
  });

  it("keeps a repository scope, and one whose projects have not arrived yet", () => {
    const repository = {
      ...DEFAULT_PR_LIST_CONTROLS,
      projectId: "repo",
      projectEnvironmentId: "env-a",
    };
    expect(withoutScratchProjectScope(repository, projects)).toBe(repository);
    const pending = { ...repository, projectId: "scratch" };
    expect(withoutScratchProjectScope(pending, [])).toBe(pending);
  });

  it("keeps another server's project that shares the Scratch folder's id", () => {
    const elsewhere = {
      ...DEFAULT_PR_LIST_CONTROLS,
      projectId: "scratch",
      projectEnvironmentId: "env-b",
    };
    expect(withoutScratchProjectScope(elsewhere, projects)).toBe(elsewhere);
  });
});

describe("pullRequestLabelColors", () => {
  it("keeps own colors for labels named constructor or __proto__", () => {
    const colors = pullRequestLabelColors([
      { name: "constructor", color: "ff0000" },
      { name: "__proto__", color: "00ff00" },
      { name: "normal", color: "112233" },
      { name: "CONSTRUCTOR", color: "000000" },
      { name: "__PROTO__", color: "000000" },
    ]);
    expect(Object.keys(colors)).toEqual(["constructor", "__proto__", "normal"]);
    expect(colors.constructor).toBe("#ff0000");
    expect(colors.__proto__).toBe("#00ff00");
    expect(colors.normal).toBe("#112233");
  });

  it("keeps the first usable color each label name carries", () => {
    expect(
      pullRequestLabelColors([
        { name: "Bug", color: null },
        { name: "bug", color: "d73a4a" },
        { name: "BUG", color: "#000000" },
        { name: "docs", color: "not-a-color" },
        { name: "size:S", color: "#69C35F" },
      ]),
    ).toEqual({ bug: "#d73a4a", "size:s": "#69C35F" });
  });
});

describe("filter menu values ignore case", () => {
  const label = (name: string) => ({ name, color: null });

  it("lists each loaded author and label once whatever its case", () => {
    const facets = pullRequestListFacets([
      entry(1, {
        author: { login: "Octocat", name: null, avatarUrl: null },
        labels: [label("Bug")],
      }),
      entry(2, { labels: [label("bug"), label("docs")] }),
    ]);
    expect(facets.authors).toEqual(["Octocat"]);
    expect(facets.labels).toEqual(["Bug", "docs"]);
  });

  it("drops a picked label when a differently-cased one is tapped", () => {
    expect(toggledPullRequestLabels(["bug", "docs"], "Bug")).toEqual(["docs"]);
    expect(toggledPullRequestLabels(["bug"], "docs")).toEqual(["bug", "docs"]);
  });
});

describe("pullRequestFilterChoices", () => {
  it("keeps the picked value in view and adds host answers no loaded row carries, once", () => {
    expect(
      pullRequestFilterChoices({
        selected: ["size:XL"],
        suggestions: ["bug", "size:XL", "docs"],
        hosted: ["Bug", "backend"],
        query: "b",
      }),
    ).toEqual(["size:XL", "bug", "backend"]);
  });

  it("leaves room for the host's answers when loaded matches alone would fill the list", () => {
    const loaded = Array.from({ length: 120 }, (_, index) => `label-${index}`);
    const rows = pullRequestFilterChoices({
      selected: [],
      suggestions: loaded,
      hosted: ["label-from-host"],
      query: "label",
    });
    expect(rows).toHaveLength(100);
    expect(rows[50]).toBe("label-from-host");
  });
});

describe("pullRequestProjectChoices", () => {
  const laptop = EnvironmentId.make("env-laptop");
  const desktop = EnvironmentId.make("env-desktop");
  const project = (id: string, environmentId: EnvironmentId) => ({
    id: ProjectId.make(id),
    environmentId,
    title: "t3code",
    workspaceRoot: `/work/${id}`,
    repositoryIdentity: { canonicalKey: "github.com/pingdotgg/t3code" },
  });
  const projects = [project("main", laptop), project("worktree", laptop), project("main", desktop)];
  const choices = (
    servesPullRequests: (environmentId: EnvironmentId) => boolean,
    scope: { projectId?: string; projectEnvironmentId?: string } = {},
  ) =>
    pullRequestProjectChoices(projects, {
      environmentId: null,
      controls: { ...DEFAULT_PR_LIST_CONTROLS, ...scope },
      environmentLabels: new Map([
        [laptop, "laptop"],
        [desktop, "desktop"],
      ]),
      servesPullRequests,
    }).map(({ id, environmentId, title }) => ({ id, environmentId, title }));

  it("lists each repository once per environment that serves pull requests", () => {
    expect(choices(() => true)).toEqual([
      { id: "main", environmentId: desktop, title: "t3code · desktop" },
      { id: "main", environmentId: laptop, title: "t3code · laptop" },
    ]);
    expect(choices((environmentId) => environmentId === desktop)).toEqual([
      { id: "main", environmentId: desktop, title: "t3code" },
    ]);
  });

  it("keeps the saved scope when its environment stops serving or has not loaded", () => {
    const scope = { projectId: "worktree", projectEnvironmentId: laptop };
    expect(choices((environmentId) => environmentId === desktop, scope)).toEqual([
      { id: "main", environmentId: desktop, title: "t3code · desktop" },
      { id: "worktree", environmentId: laptop, title: "t3code · laptop" },
    ]);
    expect(choices(() => false, scope)).toEqual([
      { id: "worktree", environmentId: laptop, title: "t3code" },
    ]);
  });
});

describe("shown PR diff stats", () => {
  const cups = EnvironmentId.make("cups");
  const stat = (number: number, additions: number, deletions: number) => ({
    projectId: "project" as PullRequestListEntry["projectId"],
    repository: "org/repo",
    number,
    additions,
    deletions,
  });
  const rows = [
    { ...entry(1), environmentId: cups },
    { ...entry(2, { additions: 4, deletions: 1 }), environmentId: cups },
  ];

  it("keeps the same list when the answers change no row", () => {
    expect(withShownPullRequestStats(rows, [])).toBe(rows);
    expect(withShownPullRequestStats(rows, [{ environmentId: cups, stats: [stat(1, 0, 0)] }])).toBe(
      rows,
    );
    expect(withShownPullRequestStats(rows, [{ environmentId: cups, stats: [stat(2, 9, 9)] }])).toBe(
      rows,
    );
  });

  it("fills only rows without stats, in their own environment", () => {
    const filled = withShownPullRequestStats(rows, [
      { environmentId: EnvironmentId.make("mbp"), stats: [stat(1, 7, 7)] },
      { environmentId: cups, stats: [stat(1, 3, 2), stat(2, 9, 9)] },
    ]);
    expect(filled.map(({ additions, deletions }) => [additions, deletions])).toEqual([
      [3, 2],
      [4, 1],
    ]);
    expect(filled[1]).toBe(rows[1]);
  });

  it("keeps same-number merge request stats separate for two inferred GitLab hosts", () => {
    const hosts = ["first.gitlab.test", "second.gitlab.test"] as const;
    const requests = hosts.map((host) => ({
      ...entry(1, { host, provider: SourceControlProviderKind.make("gitlab") }),
      environmentId: cups,
    }));
    const answer = [
      { ...stat(1, 3, 2), host: hosts[0] },
      { ...stat(1, 11, 4), host: hosts[1] },
    ];
    const refs = requests.map(({ projectId, host, repository, number }) => ({
      projectId,
      host,
      repository,
      number,
    }));
    const input = { refs };
    expect(
      withShownPullRequestStats(requests, [{ environmentId: cups, input, stats: answer }]).map(
        ({ additions }) => additions,
      ),
    ).toEqual([3, 11]);
    const listed = withListedPullRequests(EMPTY_PULL_REQUEST_STATS_CACHE, requests);
    const cached = withAnsweredPullRequestStats(listed.cache, input, answer);
    expect(requests.map((row) => cached.stats.get(pullRequestStatKey(row))?.additions)).toEqual([
      3, 11,
    ]);
    expect(
      withShownPullRequestStats(requests, [{ environmentId: cups, input, stats: [stat(1, 9, 9)] }]),
    ).toBe(requests);
    expect(
      withShownPullRequestStats(requests, [
        { environmentId: cups, input: { refs: refs.slice(0, 1) }, stats: [stat(1, 9, 9)] },
      ]).map(({ additions }) => additions),
    ).toEqual([9, 0]);
  });

  it("keeps diff stats separate across hosts and falls back to hostless stats", () => {
    const dev = EnvironmentId.make("dev");
    const projectId = ProjectId.make("p1");
    const base = { projectId, repository: "acme/web" };
    const githubRow = { ...entry(7, { ...base, host: "github.com" }), environmentId: dev };
    const gitlabRow = { ...entry(7, { ...base, host: "gitlab.com" }), environmentId: dev };
    const filled = withShownPullRequestStats(
      [githubRow, gitlabRow],
      [
        {
          environmentId: dev,
          stats: [
            { ...base, host: "github.com", number: 7, additions: 5, deletions: 1 },
            { ...base, host: "gitlab.com", number: 7, additions: 40, deletions: 9 },
          ],
        },
      ],
    );
    expect(filled.map(({ host, additions, deletions }) => [host, additions, deletions])).toEqual([
      ["github.com", 5, 1],
      ["gitlab.com", 40, 9],
    ]);

    const legacy = withShownPullRequestStats(
      [githubRow],
      [{ environmentId: dev, stats: [{ ...base, number: 7, additions: 3, deletions: 2 }] }],
    );
    expect(legacy.map(({ additions, deletions }) => [additions, deletions])).toEqual([[3, 2]]);
  });
});

describe("cached PR diff stats", () => {
  const stat = (number: number, additions: number) => ({
    projectId: "project" as PullRequestListEntry["projectId"],
    repository: "org/repo",
    number,
    additions,
    deletions: 0,
  });

  it("drops a row's stat and refreshes its stats query when its updatedAt moves", () => {
    const query = {
      refs: [1, 2].map((number) => ({
        projectId: stat(number, 0).projectId,
        repository: "org/repo",
        number,
      })),
    };
    const listed = withListedPullRequests(EMPTY_PULL_REQUEST_STATS_CACHE, [entry(1), entry(2)]);
    expect(listed.refresh).toEqual([]);
    const answered = withAnsweredPullRequestStats(listed.cache, query, [stat(1, 5), stat(2, 7)]);
    expect(withListedPullRequests(answered, [entry(1), entry(2)])).toEqual({
      cache: answered,
      refresh: [],
    });

    const pushed = withListedPullRequests(answered, [
      entry(1, { updatedAt: "2026-10-20T00:00:00Z" }),
      entry(2),
    ]);
    expect([...pushed.cache.stats.values()]).toEqual([stat(2, 7)]);
    expect(pushed.refresh).toEqual([query]);
  });

  it("keeps cached stats and invalidation separate across hosts", () => {
    const projectId = ProjectId.make("p1");
    const base = { projectId, repository: "acme/web" };
    const githubEntry = entry(7, { ...base, host: "github.com" });
    const gitlabEntry = entry(7, { ...base, host: "gitlab.com" });
    const sharedQuery = {
      refs: [
        { ...base, host: "github.com", number: 7 },
        { ...base, host: "gitlab.com", number: 7 },
      ],
    };
    const githubStat = { ...base, host: "github.com", number: 7, additions: 5, deletions: 1 };
    const gitlabStat = { ...base, host: "gitlab.com", number: 7, additions: 40, deletions: 9 };
    const legacyStat = { ...base, number: 7, additions: 3, deletions: 2 };

    const listed = withListedPullRequests(EMPTY_PULL_REQUEST_STATS_CACHE, [
      githubEntry,
      gitlabEntry,
    ]);
    const answered = withAnsweredPullRequestStats(listed.cache, sharedQuery, [
      githubStat,
      gitlabStat,
    ]);
    expect([...answered.stats.values()]).toEqual([githubStat, gitlabStat]);
    expect(readPullRequestStat(answered.stats, githubEntry)).toEqual(githubStat);
    expect(readPullRequestStat(answered.stats, gitlabEntry)).toEqual(gitlabStat);

    const withLegacy = withAnsweredPullRequestStats(EMPTY_PULL_REQUEST_STATS_CACHE, sharedQuery, [
      legacyStat,
    ]);
    expect(readPullRequestStat(withLegacy.stats, githubEntry)).toBeUndefined();
    expect(readPullRequestStat(withLegacy.stats, gitlabEntry)).toBeUndefined();
    const singleHost = withAnsweredPullRequestStats(
      withLegacy,
      { refs: [{ ...base, host: "github.com", number: 7 }] },
      [legacyStat],
    );
    expect(readPullRequestStat(singleHost.stats, githubEntry)).toEqual({
      ...legacyStat,
      host: "github.com",
    });
    expect(
      readPullRequestStat(
        withAnsweredPullRequestStats(withLegacy, sharedQuery, [githubStat]).stats,
        githubEntry,
      ),
    ).toEqual(githubStat);

    const pushed = withListedPullRequests(answered, [
      { ...githubEntry, updatedAt: "2026-10-20T00:00:00Z" },
      gitlabEntry,
    ]);
    expect([...pushed.cache.stats.values()]).toEqual([gitlabStat]);
    expect(pushed.refresh).toEqual([sharedQuery]);
  });
});
