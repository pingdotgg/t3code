import {
  IssueTrackerKind,
  ProjectId,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { threadSearchPullRequests } from "@t3tools/shared/threadPullRequests";

import {
  applyThreadPullRequestLinkUpdate,
  filterAndSortPullRequestListLines,
  filterLinkedIssues,
  linkedPullRequestRepositories,
  pullRequestListLines,
  threadPullRequestSearchTerms,
  resolveThreadCurrentPullRequest,
  resolveThreadPullRequestChains,
  resolveThreadPullRequestBadge,
  threadPullRequestKeysEqual,
} from "./threadPullRequests.ts";

// Remove ES2023 array methods to match Hermes on mobile.
beforeEach(() => {
  const methods = ["toSorted", "toReversed", "toSpliced"] as const;
  const descriptors = methods.map((method) =>
    Object.getOwnPropertyDescriptor(Array.prototype, method),
  );
  for (const method of methods) Reflect.deleteProperty(Array.prototype, method);
  return () => {
    for (const [index, method] of methods.entries()) {
      const descriptor = descriptors[index];
      if (descriptor) Reflect.defineProperty(Array.prototype, method, descriptor);
    }
  };
});

function snapshot(input: Partial<ThreadPullRequestSnapshot> = {}): ThreadPullRequestSnapshot {
  return {
    state: "open",
    title: "Change",
    headBranch: "feature",
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    syncedAt: "2026-01-01T00:00:00.000Z",
    ...input,
  };
}

function link(
  number: number,
  input: Partial<Omit<ThreadPullRequestLink, "number">> = {},
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "pingdotgg/t3code",
    number,
    url: `https://github.com/pingdotgg/t3code/pull/${number}`,
    source: "manual",
    linkedAt: `2026-01-01T00:00:${String(number).padStart(2, "0")}.000Z`,
    snapshot: null,
    stack: null,
    ...input,
  };
}

describe("applyThreadPullRequestLinkUpdate", () => {
  it("folds a TanStack Source companion link into its pull request", () => {
    const source = (repository: string) =>
      link(49038, {
        host: "source.tanstack.com",
        repository,
        url: `https://source.tanstack.com/@${repository}/pull/49038`,
      });
    const companion = source("pingdotgg/t3code.private");
    expect(threadPullRequestKeysEqual(companion, source("pingdotgg/t3code"))).toBe(true);
    const updated = { ...source("pingdotgg/t3code"), snapshot: snapshot() };
    const thread = {
      pullRequests: [link(1), companion, source("pingdotgg/t3code")],
    } as unknown as Parameters<typeof applyThreadPullRequestLinkUpdate>[0];
    expect(applyThreadPullRequestLinkUpdate(thread, updated).pullRequests).toEqual([
      link(1),
      updated,
    ]);
  });
});

describe("resolveThreadCurrentPullRequest", () => {
  it("prefers the single open link over terminal ones", () => {
    const current = resolveThreadCurrentPullRequest([
      link(1, { snapshot: snapshot({ state: "merged" }) }),
      link(2, { snapshot: snapshot({ state: "open" }) }),
      link(3, { snapshot: snapshot({ state: "closed" }) }),
    ]);
    expect(current).toMatchObject({ kind: "single", link: { number: 2 } });
  });

  it("reports a stack when several links are open and puts the highest layer on top", () => {
    const stack = {
      kind: "native" as const,
      id: "s1",
      number: 1,
      url: "https://github.com/pingdotgg/t3code/stacks/1",
      base: "main",
      layers: [
        { number: 10, headBranch: "a", state: "open" as const },
        { number: 11, headBranch: "b", state: "open" as const },
      ],
    };
    const current = resolveThreadCurrentPullRequest([
      link(11, { snapshot: snapshot(), stack }),
      link(10, { snapshot: snapshot(), stack }),
    ]);
    expect(current).toMatchObject({ kind: "stack", top: { number: 11 } });
    if (current?.kind === "stack") {
      expect(current.open.map((entry) => entry.number)).toEqual([11, 10]);
    }
  });
});

describe("resolveThreadPullRequestChains", () => {
  it("chains links by base → head within a repository, bottom to top", () => {
    const chains = resolveThreadPullRequestChains([
      link(3, { snapshot: snapshot({ headBranch: "c", baseBranch: "b" }) }),
      link(1, { snapshot: snapshot({ headBranch: "a", baseBranch: "main" }) }),
      link(2, { snapshot: snapshot({ headBranch: "b", baseBranch: "a" }) }),
      link(9, { snapshot: snapshot({ headBranch: "solo", baseBranch: "main" }) }),
    ]);
    expect(chains.map((chain) => [chain.kind, chain.layers.map((layer) => layer.number)])).toEqual([
      ["derived", [1, 2, 3]],
      ["derived", [9]],
    ]);
  });

  it("uses the native stack order when the host provides one", () => {
    const stack = {
      kind: "native" as const,
      id: "s1",
      number: 1,
      url: "https://github.com/pingdotgg/t3code/stacks/1",
      base: "main",
      layers: [
        { number: 5, headBranch: "a", state: "merged" as const },
        { number: 6, headBranch: "b", state: "open" as const },
      ],
    };
    const chains = resolveThreadPullRequestChains([
      link(6, { snapshot: snapshot({ headBranch: "b", baseBranch: "main" }), stack }),
      link(5, {
        snapshot: snapshot({ state: "merged", headBranch: "a", baseBranch: "main" }),
        stack,
      }),
      link(8),
    ]);
    expect(chains.map((chain) => [chain.kind, chain.layers.map((layer) => layer.number)])).toEqual([
      ["native", [5, 6]],
      ["derived", [8]],
    ]);
  });
});

describe("chain selection and badge state", () => {
  it.each(["open", "merged"] as const)(
    "targets the top of a derived %s chain despite a later bottom update and link",
    (state) => {
      const bottom = link(2, {
        snapshot: snapshot({ state, headBranch: "base", updatedAt: "2026-02-01T00:00:00.000Z" }),
      });
      const top = link(1, {
        snapshot: snapshot({ state, headBranch: "top", baseBranch: "base" }),
      });
      expect(resolveThreadCurrentPullRequest([bottom, top])).toMatchObject(
        state === "open"
          ? { kind: "stack", top: { number: 1 }, open: [top, bottom] }
          : { kind: "single", link: { number: 1 } },
      );
      expect(resolveThreadPullRequestBadge([bottom, top])).toEqual({
        kind: "stack",
        layers: 2,
        state,
      });
    },
  );

  it("uses aggregate state and distinguishes unrelated work from a stack", () => {
    const bottom = link(1, { snapshot: snapshot({ state: "merged", headBranch: "base" }) });
    const top = link(2, { snapshot: snapshot({ state: "closed", baseBranch: "base" }) });
    expect(resolveThreadPullRequestBadge([bottom, top])).toEqual({
      kind: "stack",
      layers: 2,
      state: "closed",
    });
    expect(resolveThreadPullRequestBadge([bottom, top, link(3)])).toEqual({
      kind: "pull-request",
      others: 2,
      state: "open",
    });
    expect(resolveThreadPullRequestBadge([link(3, { source: "stack-dismissed" })])).toBeNull();
  });
});

describe("threadSearchPullRequests", () => {
  const branchPullRequest = {
    projectId: ProjectId.make("project"),
    repository: "PingDotGG/T3Code",
    number: 42,
    url: "https://github.com/pingdotgg/t3code/pull/42",
  };

  it("drops a branch PR that duplicates a titled link", () => {
    expect(
      threadSearchPullRequests({
        branchPullRequest,
        pullRequests: [
          link(42, {
            source: "created",
            snapshot: snapshot({ title: "Fix login crash" }),
          }),
        ],
      }),
    ).toEqual([
      {
        number: 42,
        title: "Fix login crash",
        references: ["pingdotgg/t3code#42", "https://github.com/pingdotgg/t3code/pull/42"],
      },
    ]);
  });

  it("keeps a branch PR the links do not include", () => {
    expect(
      threadSearchPullRequests({
        branchPullRequest,
        pullRequests: [link(7, { snapshot: snapshot({ title: "Other change" }) })],
      }).map((entry) => [entry.number, entry.title]),
    ).toEqual([
      [42, null],
      [7, "Other change"],
    ]);
  });
});

describe("threadPullRequestSearchTerms", () => {
  it("includes completed and unsynced links but excludes dismissed links", () => {
    const terms = threadPullRequestSearchTerms({
      pullRequests: [
        link(12, { snapshot: snapshot({ title: "Fix login", state: "merged" }) }),
        link(34),
        link(56, { source: "stack-dismissed" }),
      ],
    });
    expect(terms).toContain("#12");
    expect(terms).toContain("pingdotgg/t3code#12");
    expect(terms).toContain("https://github.com/pingdotgg/t3code/pull/12");
    expect(terms).toContain("Fix login");
    expect(terms).toContain("#34");
    expect(terms.join(" ")).not.toContain("56");
  });
});

describe("pullRequestListLines and derived caching", () => {
  it("orders chains by latest layer update, preserves ties, and treats invalid timestamps as zero", () => {
    const base = link(1, {
      snapshot: snapshot({
        headBranch: "a",
        baseBranch: "main",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    });
    const top = link(2, {
      snapshot: snapshot({
        headBranch: "b",
        baseBranch: "a",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    });
    const tiedFirst = link(3, {
      snapshot: snapshot({ headBranch: "c", updatedAt: "2026-02-01T00:00:00.000Z" }),
    });
    const tiedSecond = link(4, {
      snapshot: snapshot({ headBranch: "d", updatedAt: "2026-02-01T00:00:00.000Z" }),
    });
    const invalid = link(5, {
      snapshot: snapshot({ headBranch: "e", updatedAt: "invalid" }),
    });
    const chains = resolveThreadPullRequestChains([invalid, tiedFirst, base, top, tiedSecond]);
    const lines = pullRequestListLines(chains);

    expect(lines.map((line) => [line.link.number, line.depth, line.stack])).toEqual([
      [1, 0, { kind: "derived", size: 2 }],
      [2, 1, null],
      [3, 0, null],
      [4, 0, null],
      [5, 0, null],
    ]);
  });
});

describe("linkedPullRequestRepositories, filterAndSortPullRequestListLines, and filterLinkedIssues", () => {
  it("groups repositories case-insensitively, excludes dismissed links, and disambiguates duplicate names across hosts", () => {
    const repos = linkedPullRequestRepositories([
      link(1, { repository: "PingDotGG/T3Code" }),
      link(2, { repository: "pingdotgg/t3code" }),
      link(3, { repository: "pingdotgg/relay", url: "https://github.com/pingdotgg/relay/pull/3" }),
      link(4, {
        host: "gitlab.com",
        repository: "pingdotgg/relay",
        url: "https://gitlab.com/pingdotgg/relay/-/merge_requests/4",
      }),
      link(5, {
        repository: "acme/dismissed",
        url: "https://github.com/acme/dismissed/pull/5",
        source: "stack-dismissed",
      }),
    ]);

    expect(repos).toEqual([
      {
        key: "github.com/pingdotgg/relay",
        host: "github.com",
        repository: "pingdotgg/relay",
        label: "github.com/pingdotgg/relay",
        count: 1,
      },
      {
        key: "gitlab.com/pingdotgg/relay",
        host: "gitlab.com",
        repository: "pingdotgg/relay",
        label: "gitlab.com/pingdotgg/relay",
        count: 1,
      },
      {
        key: "github.com/pingdotgg/t3code",
        host: "github.com",
        repository: "pingdotgg/t3code",
        label: "PingDotGG/T3Code",
        count: 2,
      },
    ]);

    const companionLinks = [
      link(49038, {
        host: "source.tanstack.com",
        repository: "pingdotgg/t3code.private",
        url: "https://source.tanstack.com/@pingdotgg/t3code.private/pull/49038",
      }),
      link(49038, {
        host: "source.tanstack.com",
        repository: "pingdotgg/t3code",
        url: "https://source.tanstack.com/@pingdotgg/t3code/pull/49038",
      }),
    ];
    expect(linkedPullRequestRepositories(companionLinks)).toEqual([
      {
        key: "source.tanstack.com/pingdotgg/t3code",
        host: "source.tanstack.com",
        repository: "pingdotgg/t3code",
        label: "pingdotgg/t3code.private",
        count: 1,
      },
    ]);
    expect(pullRequestListLines(resolveThreadPullRequestChains(companionLinks))).toHaveLength(1);
  });

  it("filters by multi-token search, state, repository, and live status overrides while preserving intact stacks and flattening partial matches", () => {
    const base = link(10, {
      repository: "pingdotgg/t3code",
      linkedAt: "2026-01-01T00:00:00.000Z",
      snapshot: snapshot({
        state: "merged",
        title: "Refactor auth core",
        headBranch: "auth-core",
        baseBranch: "main",
        updatedAt: "2026-01-05T00:00:00.000Z",
        author: { login: "maria", name: "Maria", avatarUrl: null },
      }),
    });
    const stackedDraft = link(11, {
      repository: "pingdotgg/t3code",
      linkedAt: "2026-01-02T00:00:00.000Z",
      snapshot: snapshot({
        state: "open",
        isDraft: true,
        title: "Add auth panel filters",
        headBranch: "auth-ui",
        baseBranch: "auth-core",
        updatedAt: "2026-01-06T00:00:00.000Z",
        author: { login: "julius", name: "Julius", avatarUrl: null },
      }),
    });
    const relayOpen = link(20, {
      repository: "pingdotgg/relay",
      url: "https://github.com/pingdotgg/relay/pull/20",
      linkedAt: "2026-01-04T00:00:00.000Z",
      snapshot: snapshot({
        state: "open",
        isDraft: false,
        title: "Coalesce heartbeat frames",
        headBranch: "perf/heartbeat",
        baseBranch: "main",
        updatedAt: "2026-01-04T00:00:00.000Z",
        author: { login: "theo", name: "Theo", avatarUrl: null },
      }),
    });
    const relayClosed = link(21, {
      repository: "pingdotgg/relay",
      url: "https://github.com/pingdotgg/relay/pull/21",
      linkedAt: "2026-01-03T00:00:00.000Z",
      snapshot: snapshot({
        state: "closed",
        title: "Experimental QUIC transport",
        headBranch: "exp/quic",
        baseBranch: "main",
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
    });
    const unsynced = link(30, {
      repository: "acme/docs",
      url: "https://github.com/acme/docs/pull/30",
      linkedAt: "2026-01-07T00:00:00.000Z",
      snapshot: null,
    });

    const chains = resolveThreadPullRequestChains([
      base,
      stackedDraft,
      relayOpen,
      relayClosed,
      unsynced,
    ]);

    expect(
      filterAndSortPullRequestListLines(chains, {
        repository: "github.com/pingdotgg/t3code",
      }).map((line) => [line.link.number, line.depth, line.stack?.size ?? null]),
    ).toEqual([
      [10, 0, 2],
      [11, 1, null],
    ]);

    expect(
      filterAndSortPullRequestListLines(chains, { state: "draft" }).map((line) => [
        line.link.number,
        line.depth,
        line.stack,
      ]),
    ).toEqual([[11, 0, null]]);

    expect(
      filterAndSortPullRequestListLines(chains, { state: "open" }).map((line) => line.link.number),
    ).toEqual([30, 11, 20]);

    expect(
      filterAndSortPullRequestListLines(chains, {
        state: "merged",
        getStatus: (entry) => (entry.number === 20 ? { state: "merged", isDraft: false } : null),
      }).map((line) => line.link.number),
    ).toEqual([10, 20]);

    expect(
      filterAndSortPullRequestListLines(chains, { query: "relay @theo heartbeat" }).map(
        (line) => line.link.number,
      ),
    ).toEqual([20]);
    expect(
      filterAndSortPullRequestListLines(chains, { query: "#11 auth-ui" }).map(
        (line) => line.link.number,
      ),
    ).toEqual([11]);
    expect(
      filterAndSortPullRequestListLines(chains, { query: "auth" }).map((line) => [
        line.link.number,
        line.depth,
        line.stack?.size ?? null,
      ]),
    ).toEqual([
      [10, 0, 2],
      [11, 1, null],
    ]);
  });

  it("sorts linked pull request lines by updated, linked, oldest, repository, and state", () => {
    const a = link(1, {
      repository: "zeta/api",
      url: "https://github.com/zeta/api/pull/1",
      linkedAt: "2026-01-05T00:00:00.000Z",
      snapshot: snapshot({
        state: "closed",
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
    });
    const b = link(2, {
      repository: "alpha/web",
      url: "https://github.com/alpha/web/pull/2",
      linkedAt: "2026-01-01T00:00:00.000Z",
      snapshot: snapshot({
        state: "open",
        isDraft: true,
        updatedAt: "2026-01-04T00:00:00.000Z",
      }),
    });
    const c = link(3, {
      repository: "mid/core",
      url: "https://github.com/mid/core/pull/3",
      linkedAt: "2026-01-03T00:00:00.000Z",
      snapshot: snapshot({
        state: "merged",
        updatedAt: "2026-01-05T00:00:00.000Z",
      }),
    });
    const d = link(4, {
      repository: "alpha/web",
      url: "https://github.com/alpha/web/pull/4",
      linkedAt: "2026-01-02T00:00:00.000Z",
      snapshot: snapshot({
        state: "open",
        isDraft: false,
        updatedAt: "2026-01-03T00:00:00.000Z",
      }),
    });

    const chains = resolveThreadPullRequestChains([a, b, c, d]);

    expect(
      filterAndSortPullRequestListLines(chains, { sort: "updated" }).map((l) => l.link.number),
    ).toEqual([3, 2, 4, 1]);
    expect(
      filterAndSortPullRequestListLines(chains, {
        sort: "updated",
        getStatus: (entry) => (entry.number === 1 ? { state: "closed", updatedAt: null } : null),
      }).map((l) => l.link.number),
    ).toEqual([3, 2, 4, 1]);
    expect(
      filterAndSortPullRequestListLines(chains, { sort: "updated", openFirst: true }).map(
        (l) => l.link.number,
      ),
    ).toEqual([2, 4, 3, 1]);
    expect(
      filterAndSortPullRequestListLines(chains, { sort: "linked" }).map((l) => l.link.number),
    ).toEqual([1, 3, 4, 2]);
    expect(
      filterAndSortPullRequestListLines(chains, { sort: "oldest" }).map((l) => l.link.number),
    ).toEqual([1, 4, 2, 3]);
    expect(
      filterAndSortPullRequestListLines(chains, { sort: "repository" }).map((l) => l.link.number),
    ).toEqual([2, 4, 3, 1]);
    expect(
      filterAndSortPullRequestListLines(chains, { sort: "state" }).map((l) => l.link.number),
    ).toEqual([4, 2, 3, 1]);
  });

  it("filters linked issues by search query, repository scope, and PR state filter", () => {
    const issues = [
      {
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "pingdotgg/t3code",
        key: "48210",
        projectId: ProjectId.make("p1"),
        url: "https://github.com/pingdotgg/t3code/issues/48210",
        source: "agent" as const,
        linkedAt: "2026-01-01T00:00:00.000Z",
        displayKey: "#48210",
        title: "Search linked items panel",
      },
      {
        tracker: IssueTrackerKind.make("linear"),
        host: "linear.app",
        scope: "INFRA",
        key: "INFRA-912",
        projectId: ProjectId.make("p1"),
        url: "https://linear.app/ping/issue/INFRA-912",
        source: "manual" as const,
        linkedAt: "2026-01-02T00:00:00.000Z",
        displayKey: "INFRA-912",
        title: "Relay backoff tuning",
      },
    ];

    expect(filterLinkedIssues(issues)).toBe(issues);
    expect(filterLinkedIssues(issues, { query: "infra backoff" }).map((i) => i.key)).toEqual([
      "INFRA-912",
    ]);
    expect(
      filterLinkedIssues(issues, { repository: "github.com/pingdotgg/t3code" }).map((i) => i.key),
    ).toEqual(["48210"]);
    expect(filterLinkedIssues(issues, { state: "open" })).toEqual([]);
    const repositories = linkedPullRequestRepositories([link(1)], issues);
    expect(repositories.map(({ key, count }) => ({ key, count }))).toEqual([
      { key: "linear.app/infra", count: 1 },
      { key: "github.com/pingdotgg/t3code", count: 2 },
    ]);
    for (const repository of repositories) {
      expect(filterLinkedIssues(issues, { repository: repository.key })).toHaveLength(1);
    }
    expect(linkedPullRequestRepositories([], issues)).toHaveLength(2);
  });
});
