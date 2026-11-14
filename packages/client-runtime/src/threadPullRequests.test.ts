import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadPullRequestLink, ThreadPullRequestSnapshot } from "@t3tools/contracts/threadPullRequest";
import { ProjectId, type ThreadPullRequestLink, type ThreadPullRequestSnapshot } from "@t2code/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { foldSearchQuery, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import { threadSearchPullRequests } from "@t3tools/shared/threadPullRequests";

import { applyThreadPullRequestLinkUpdate, isBranchPullRequestLinkedElsewhere, legacyThreadPullRequestKey, linkedPullRequestMenuIcon, linkedPullRequestMenuTitle, openFirstPullRequestListLines, pullRequestListLines, threadPullRequestSearchTerms, resolveThreadCurrentPullRequest, resolveThreadPullRequestChains, resolveThreadPullRequestBadge, threadPullRequestKeysEqual, visibleThreadPullRequests } from "./threadPullRequests.ts";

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
    url: `https://github.com/ashutoshpw/t2code/pull/${number}`,
    source: "manual",
    linkedAt: `2026-01-01T00:00:${String(number).padStart(2, "0")}.000Z`,
    snapshot: null,
    stack: null,
    ...input,
  };
}

describe("threadPullRequestKeysEqual", () => {
  it("recovers Forgejo ports from old stored URLs and keeps separate servers distinct", () => {
    const old = link(1, {
      host: "forge.example",
      repository: "team/repo",
      url: "http://forge.example:3000/team/repo/pulls/1",
    });
    expect(threadPullRequestKeysEqual(old, { ...old, host: "forge.example:3000" })).toBe(true);
    expect(
      threadPullRequestKeysEqual(old, {
        host: "forge.example:3000",
        repository: "team/repo",
        number: 1,
      }),
    ).toBe(true);
    expect(
      threadPullRequestKeysEqual(old, {
        ...old,
        url: "http://forge.example:4000/team/repo/pulls/1",
      }),
    ).toBe(false);
  });

  it("recovers Azure repository keys from stored URLs", () => {
    const own = link(7, {
      host: "dev.azure.com",
      repository: "org-a/project/_git/web",
      url: "https://dev.azure.com/org-a/project/_git/web/pullrequest/7",
    });
    expect(legacyThreadPullRequestKey({ ...own, repository: "web" })).toEqual({
      host: "dev.azure.com",
      repository: "org-a/project/_git/web",
      number: 7,
    });
    expect(
      threadPullRequestKeysEqual(own, {
        host: "org-a.visualstudio.com",
        repository: "DefaultCollection/project/_git/web",
        number: 7,
      }),
    ).toBe(true);
  });
});

describe("applyThreadPullRequestLinkUpdate", () => {
  it("folds a TanStack Source companion link into its pull request", () => {
    const source = (repository: string) =>
      link(49038, {
        host: "source.tanstack.com",
        repository,
        url: `https://source.tanstack.com/@${repository}/pull/49038`,
      });
    const companion = source("pingdotgg/t2code.private");
    expect(threadPullRequestKeysEqual(companion, source("pingdotgg/t2code"))).toBe(true);
    const updated = { ...source("pingdotgg/t2code"), snapshot: snapshot() };
    const thread = {
      pullRequests: [link(1), companion, source("pingdotgg/t2code")],
    } as unknown as Parameters<typeof applyThreadPullRequestLinkUpdate>[0];
    expect(applyThreadPullRequestLinkUpdate(thread, updated).pullRequests).toEqual([
      link(1),
      updated,
    ]);
  });

  it("keys a Cursor Origin branch pull request under its git host like a pasted link", () => {
    const url = "https://cursor.com/codebase/acme/widgets/pull/42";
    const branch = legacyThreadPullRequestKey({ repository: "acme/widgets", number: 42, url });
    expect(branch).toEqual({ host: "origin.cursor.com", repository: "acme/widgets", number: 42 });
    expect(
      threadPullRequestKeysEqual(branch, {
        host: "origin.cursor.com",
        repository: "acme/widgets",
        number: 42,
        url,
      }),
    ).toBe(true);
  });
});

describe("resolveThreadCurrentPullRequest", () => {
  it("selects the same terminal link as stable sorting across input orders", () => {
    const dates = ["invalid", "1969-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"];
    for (let offset = 0; offset < dates.length; offset++) {
      const links = Array.from({ length: 12 }, (_, index) =>
        link(index + 1, {
          snapshot: snapshot({
            state: "merged",
            updatedAt: dates[(index + offset) % dates.length]!,
          }),
        }),
      );
      for (const input of [links, [...links].sort((left, right) => right.number - left.number)]) {
        const expected = [...input].sort(
          (left, right) =>
            (Date.parse(right.snapshot?.updatedAt ?? right.linkedAt) || 0) -
            (Date.parse(left.snapshot?.updatedAt ?? left.linkedAt) || 0),
        )[0];
        expect(resolveThreadCurrentPullRequest(input)).toEqual({ kind: "single", link: expected });
      }
    }
  });

  it("preserves input order when open chains have equal link dates", () => {
    const linkedAt = "2026-01-01T00:00:00.000Z";
    const current = resolveThreadCurrentPullRequest([
      link(3, { linkedAt }),
      link(1, { linkedAt }),
      link(2, { linkedAt }),
    ]);
    expect(current?.kind === "stack" ? current.open.map((entry) => entry.number) : null).toEqual([
      3, 1, 2,
    ]);
  });

  it("keeps the first terminal link on ties and treats invalid update dates as zero", () => {
    const first = link(3, { snapshot: snapshot({ state: "merged", updatedAt: "invalid" }) });
    const second = link(1, {
      snapshot: snapshot({ state: "closed", updatedAt: "1970-01-01T00:00:00.000Z" }),
    });
    expect(resolveThreadCurrentPullRequest([first, second])).toEqual({
      kind: "single",
      link: first,
    });
    expect(resolveThreadCurrentPullRequest([second, first])).toEqual({
      kind: "single",
      link: second,
    });
  });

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
      url: "https://github.com/ashutoshpw/t2code/stacks/1",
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

  it("orders an open set without stack data by most recent link", () => {
    const current = resolveThreadCurrentPullRequest([link(1), link(2)]);
    expect(current).toMatchObject({ kind: "stack", top: { number: 2 } });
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

  it("keeps every link built on the same parent under it", () => {
    const links = [
      link(3, { snapshot: snapshot({ headBranch: "c", baseBranch: "a" }) }),
      link(5, { snapshot: snapshot({ headBranch: "p", baseBranch: "main" }) }),
      link(6, { snapshot: snapshot({ headBranch: "q", baseBranch: "p" }) }),
      link(1, { snapshot: snapshot({ headBranch: "a", baseBranch: "p" }) }),
      link(2, { snapshot: snapshot({ headBranch: "b", baseBranch: "a" }) }),
      link(9, { snapshot: snapshot({ headBranch: "solo", baseBranch: "main" }) }),
    ];
    const chains = resolveThreadPullRequestChains(links);
    expect(
      chains.map((chain) => [chain.layers.map((layer) => layer.number), chain.depths]),
    ).toEqual([
      [
        [5, 6, 1, 3, 2],
        [0, 1, 1, 2, 2],
      ],
      [[9], [0]],
    ]);
    expect(resolveThreadPullRequestBadge(links.slice(0, 5))).toEqual({
      kind: "stack",
      layers: 5,
      state: "open",
    });
  });

  it("points at the highest layer of a branched stack, not the last sibling listed", () => {
    const branched = (state: ThreadPullRequestSnapshot["state"]) => [
      link(1, { snapshot: snapshot({ state, headBranch: "a" }) }),
      link(2, { snapshot: snapshot({ state, headBranch: "b", baseBranch: "a" }) }),
      link(3, { snapshot: snapshot({ state, headBranch: "c", baseBranch: "b" }) }),
      link(4, { snapshot: snapshot({ state, headBranch: "d", baseBranch: "a" }) }),
    ];
    const open = resolveThreadCurrentPullRequest(branched("open"));
    expect(open?.kind === "stack" ? open.open.map((entry) => entry.number) : null).toEqual([
      3, 4, 2, 1,
    ]);
    expect(resolveThreadCurrentPullRequest(branched("merged"))).toMatchObject({
      kind: "single",
      link: { number: 3 },
    });
  });

  it("uses a later complete native snapshot for layer order and the current pull request", () => {
    const links = [18, 20, 83, 84].map((number) =>
      link(number, {
        linkedAt: "2026-01-01T00:00:00.000Z",
        snapshot: snapshot(),
        stack: {
          kind: "native",
          id: "80",
          number: 80,
          url: "https://github.com/ashutoshpw/t2code/stacks/80",
          base: "main",
          layers: (number < 83
            ? [79, 37, 38, 39, 76, 18, 20]
            : [79, 37, 38, 39, 76, 18, 20, 83, 84]
          ).map((number) => ({ number, headBranch: `pr-${number}`, state: "open" })),
        },
      }),
    );
    expect
      .soft(
        resolveThreadPullRequestChains(links).map((chain) =>
          chain.layers.map((layer) => layer.number),
        ),
      )
      .toEqual([[18, 20, 83, 84]]);
    expect(resolveThreadCurrentPullRequest(links)).toMatchObject({
      kind: "stack",
      top: { number: 84 },
      open: [{ number: 84 }, { number: 83 }, { number: 20 }, { number: 18 }],
    });
  });

  it("uses the earliest longest partial snapshot and appends missing members in stored order", () => {
    const links = [
      [3, 2],
      [9, 2, 3],
      [9, 3, 2],
      [9, 3, 2],
    ].map((numbers, index) =>
      link(index + 1, {
        stack: {
          kind: "native",
          id: "s1",
          number: 1,
          url: "https://github.com/ashutoshpw/t2code/stacks/1",
          base: "main",
          layers: numbers.map((number) => ({ number, headBranch: `pr-${number}`, state: "open" })),
        },
      }),
    );
    expect(
      resolveThreadPullRequestChains(links).map((chain) =>
        chain.layers.map((layer) => layer.number),
      ),
    ).toEqual([[2, 3, 1, 4]]);
  });

  it("uses the native stack order when the host provides one", () => {
    const stack = {
      kind: "native" as const,
      id: "s1",
      number: 1,
      url: "https://github.com/ashutoshpw/t2code/stacks/1",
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

  it("nests a follow-up under the open PR when a closed PR shares its head branch", () => {
    const chains = resolveThreadPullRequestChains([
      link(1, { snapshot: snapshot({ state: "closed", headBranch: "feat", baseBranch: "main" }) }),
      link(2, { snapshot: snapshot({ state: "open", headBranch: "feat", baseBranch: "main" }) }),
      link(3, { snapshot: snapshot({ state: "open", headBranch: "feat2", baseBranch: "feat" }) }),
    ]);
    expect(chains.map((chain) => [chain.kind, chain.layers.map((layer) => layer.number)])).toEqual([
      ["derived", [1]],
      ["derived", [2, 3]],
    ]);
  });

  it("keeps a follow-up flat when two open PRs share its base branch", () => {
    const chains = resolveThreadPullRequestChains([
      link(1, { snapshot: snapshot({ state: "open", headBranch: "feat", baseBranch: "main" }) }),
      link(2, { snapshot: snapshot({ state: "open", headBranch: "feat", baseBranch: "main" }) }),
      link(3, { snapshot: snapshot({ state: "open", headBranch: "feat2", baseBranch: "feat" }) }),
    ]);
    expect(chains.map((chain) => chain.layers.map((layer) => layer.number))).toEqual([
      [1],
      [2],
      [3],
    ]);
  });
});

describe("chain selection and badge state", () => {
  it.each(["open", "merged", "closed"] as const)(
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

  it("keeps the top native layer after completion and treats an unsynced layer as open", () => {
    const stack = {
      kind: "native" as const,
      id: "native-1",
      number: 1,
      url: "https://github.com/ashutoshpw/t2code/stacks/1",
      base: "main",
      layers: [
        { number: 2, headBranch: "base", state: "merged" as const },
        { number: 1, headBranch: "top", state: "merged" as const },
      ],
    };
    const bottom = link(2, {
      stack,
      snapshot: snapshot({ state: "merged", updatedAt: "2026-02-01T00:00:00.000Z" }),
    });
    const top = link(1, { stack, snapshot: snapshot({ state: "merged" }) });
    expect(resolveThreadCurrentPullRequest([bottom, top])).toMatchObject({
      kind: "single",
      link: { number: 1 },
    });
    expect(resolveThreadPullRequestBadge([bottom, { ...top, snapshot: null }])).toEqual({
      kind: "stack",
      layers: 2,
      state: "open",
    });
  });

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

  it("keeps branch matching case-sensitive while ignoring repository case", () => {
    const bottom = link(1, {
      repository: "PingDotGG/T3code",
      snapshot: snapshot({ headBranch: "Base" }),
    });
    const top = link(2, { snapshot: snapshot({ headBranch: "top", baseBranch: "base" }) });
    expect(resolveThreadPullRequestChains([bottom, top])).toHaveLength(2);
    expect(
      resolveThreadPullRequestChains([
        bottom,
        { ...top, snapshot: snapshot({ headBranch: "top", baseBranch: "Base" }) },
      ])[0]?.layers,
    ).toEqual([bottom, { ...top, snapshot: snapshot({ headBranch: "top", baseBranch: "Base" }) }]);
  });

  it("preserves cyclic links without presenting a guessed stack order", () => {
    const links = [
      link(1, { snapshot: snapshot({ headBranch: "a", baseBranch: "b" }) }),
      link(2, { snapshot: snapshot({ headBranch: "b", baseBranch: "a" }) }),
    ];
    expect(resolveThreadPullRequestChains(links).map((chain) => chain.layers)).toEqual(
      links.map((entry) => [entry]),
    );
    expect(resolveThreadCurrentPullRequest(links)).toMatchObject({
      kind: "stack",
      top: { number: 2 },
    });
    expect(resolveThreadPullRequestBadge(links)).toEqual({
      kind: "pull-request",
      others: 1,
      state: "open",
    });
  });

  it("lists a pull request once when two links share its identity", () => {
    const links = [
      link(1, { snapshot: snapshot({ headBranch: "a" }) }),
      link(1, { snapshot: snapshot({ headBranch: "b", baseBranch: "a" }) }),
      link(1, { snapshot: snapshot({ headBranch: "c" }) }),
    ];
    expect(resolveThreadPullRequestChains(links).map((chain) => chain.layers)).toEqual([
      [links[0]],
    ]);
  });

  it("does not guess a parent when a head branch was reused", () => {
    const links = [
      link(1, { snapshot: snapshot({ state: "merged", headBranch: "reused" }) }),
      link(2, { snapshot: snapshot({ headBranch: "reused" }) }),
      link(3, { snapshot: snapshot({ headBranch: "top", baseBranch: "reused" }) }),
    ];
    expect(resolveThreadPullRequestChains(links).map((chain) => chain.layers)).toEqual(
      links.map((entry) => [entry]),
    );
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

  it("keeps a branch PR whose repository and number match a link on another host", () => {
    for (const source of ["manual", "stack-dismissed"] as const) {
      expect(
        threadSearchPullRequests({
          branchPullRequest,
          pullRequests: [
            link(42, {
              host: "gitlab.com",
              source,
              url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/42",
            }),
          ],
        }).flatMap((entry) => entry.references),
      ).toContain(branchPullRequest.url);
    }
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

  it("drops a branch PR the user unlinked", () => {
    expect(
      threadSearchPullRequests({
        branchPullRequest,
        pullRequests: [link(42, { source: "stack-dismissed" }), link(7)],
      }).map((entry) => entry.number),
    ).toEqual([7]);
  });

  it("drops a branch PR the user unlinked through a comment or files-tab link", () => {
    for (const url of [
      "https://github.com/pingdotgg/t3code/pull/42#issuecomment-42",
      "https://github.com/pingdotgg/t3code/pull/42/files#r123",
    ]) {
      expect(
        threadSearchPullRequests({
          branchPullRequest,
          pullRequests: [link(42, { source: "stack-dismissed", url })],
        }),
      ).toEqual([]);
    }
  });

  it.each(["#issuecomment-42", "/files#r123"])(
    "keeps the branch PR search title and references when linked through %s",
    (suffix) => {
      const url = `${branchPullRequest.url}${suffix}`;
      const pullRequests = threadSearchPullRequests({
        branchPullRequest,
        pullRequests: [link(42, { url, snapshot: snapshot({ title: "Fix auth" }) })],
      });
      const subject = { title: "Unrelated", activityAt: null, pullRequests };
      expect(scoreThreadSearch(foldSearchQuery("#42"), subject, 0)?.explain?.()?.text).toBe(
        "#42 Fix auth",
      );
      expect(pullRequests).toEqual([
        {
          number: 42,
          title: "Fix auth",
          references: ["pingdotgg/t3code#42", url, branchPullRequest.url],
        },
      ]);
      expect(
        scoreThreadSearch(
          foldSearchQuery(`${branchPullRequest.url}/files`),
          subject,
          0,
        )?.explain?.()?.field,
      ).toBe("reference");
    },
  );
});

describe("isBranchPullRequestLinkedElsewhere", () => {
  const thread = (
    pullRequests: ReadonlyArray<ThreadPullRequestLink>,
    worktreePath: string | null = null,
  ) => ({ projectId: "project", worktreePath, pullRequests });
  const elsewhere = (
    target: ReturnType<typeof thread>,
    ...others: ReadonlyArray<ReturnType<typeof thread>>
  ) =>
    isBranchPullRequestLinkedElsewhere([target, ...others], target, {
      url: "https://github.com/pingdotgg/t3code/pull/42",
      number: 42,
    });

  it("leaves a shared checkout's branch pull request to the thread that linked it", () => {
    const owner = thread([link(42)]);
    const bystander = thread([]);
    expect(elsewhere(bystander, owner)).toBe(true);
    expect(elsewhere(owner, bystander)).toBe(false);
    expect(elsewhere(bystander)).toBe(false);
    expect(elsewhere(thread([], "/worktrees/feature"), owner)).toBe(false);
    expect(elsewhere(bystander, { ...owner, projectId: "other" })).toBe(false);
    expect(elsewhere(bystander, thread([link(42, { source: "stack" })]))).toBe(false);
    expect(elsewhere(bystander, thread([link(42, { source: "stack-dismissed" })]))).toBe(false);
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
    expect(terms).toContain("https://github.com/ashutoshpw/t2code/pull/12");
    expect(terms).toContain("Fix login");
    expect(terms).toContain("#34");
    expect(terms.join(" ")).not.toContain("56");
  });
});

it("searches the legacy projection when old environments decode to an empty links list", () => {
  const linkedPullRequest = {
    projectId: ProjectId.make("project"),
    repository: "pingdotgg/t3code",
    number: 12,
    url: "https://github.com/ashutoshpw/t2code/pull/12",
  };
  expect(threadPullRequestSearchTerms({ pullRequests: [], linkedPullRequest })).toContain("#12");
  expect(
    threadPullRequestSearchTerms({ pullRequests: [link(34)], linkedPullRequest }),
  ).not.toContain("#12");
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

  it("reuses cached derived results for the same immutable links array", () => {
    const links = [
      link(1, { snapshot: snapshot({ headBranch: "a", baseBranch: "main" }) }),
      link(2, { snapshot: snapshot({ headBranch: "b", baseBranch: "a" }) }),
      link(3, { source: "stack-dismissed" }),
    ];

    const undismissed = links.slice(0, 2);
    expect(visibleThreadPullRequests(undismissed)).toBe(undismissed);
    const chains = resolveThreadPullRequestChains(links);
    expect(resolveThreadPullRequestChains(links)).toBe(chains);
    expect(pullRequestListLines(chains)).toBe(pullRequestListLines(chains));
    expect(resolveThreadCurrentPullRequest(links)).toBe(resolveThreadCurrentPullRequest(links));
    expect(resolveThreadPullRequestBadge(links)).toBe(resolveThreadPullRequestBadge(links));

    const updated = [...links.slice(0, 2), link(4)];
    expect(resolveThreadPullRequestChains(updated)).not.toBe(chains);
    expect(resolveThreadPullRequestBadge(updated)).toEqual({
      kind: "pull-request",
      others: 2,
      state: "open",
    });
  });
});
describe("selectInlineLinkedPullRequests", () => {
  it("orders open chains ahead of done-only chains, caps inline at 3, and ignores dismissed tombstones", () => {
    const openChainBase = link(10, {
      snapshot: snapshot({
        state: "merged",
        headBranch: "stack-a",
        baseBranch: "main",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    });
    const openChainTip = link(11, {
      snapshot: snapshot({
        state: "open",
        headBranch: "stack-b",
        baseBranch: "stack-a",
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
    });
    const newerMerged = link(12, {
      snapshot: snapshot({
        state: "merged",
        headBranch: "solo-merged",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    });
    const newerClosed = link(13, {
      snapshot: snapshot({
        state: "closed",
        headBranch: "solo-closed",
        updatedAt: "2026-02-01T00:00:00.000Z",
      }),
    });
    const dismissed = link(14, {
      source: "stack-dismissed",
      snapshot: snapshot({ state: "open", headBranch: "dismissed" }),
    });

    const allLinks = [newerMerged, newerClosed, openChainBase, openChainTip, dismissed];
    expect(openFirstPullRequestListLines(allLinks).map((line) => line.link.number)).toEqual([
      10, 11, 12, 13,
    ]);

    const plan = selectInlineLinkedPullRequests(
      allLinks,
      "https://github.com/pingdotgg/t2code/pull/11/",
      "open_pr",
    );
    expect(plan.inline.map((line) => line.link.number)).toEqual([11, 10, 12]);
    expect(plan.openCount).toBe(1);
    expect(plan.totalCount).toBe(4);
    expect(plan.hasOverflow).toBe(true);
    expect(plan.quickActionDuplicatesLinkedPr).toBe(true);

    expect(
      selectInlineLinkedPullRequests(allLinks, openChainTip.url, "run_action")
        .quickActionDuplicatesLinkedPr,
    ).toBe(false);
    expect(selectInlineLinkedPullRequests([dismissed], null, "open_pr")).toMatchObject({
      inline: [],
      openCount: 0,
      totalCount: 0,
      hasOverflow: false,
      quickActionDuplicatesLinkedPr: false,
    });
  });

  it("keeps an open stack tip inline after three merged layers", () => {
    const links = [20, 21, 22, 23].map((number) =>
      link(number, {
        snapshot: snapshot({
          state: number === 23 ? "open" : "merged",
          headBranch: `change-${number}`,
          baseBranch: number === 20 ? "main" : `change-${number - 1}`,
        }),
      }),
    );
    const plan = selectInlineLinkedPullRequests(links, links[3]!.url, "open_pr");
    expect(plan.inline.map((line) => line.link.number)).toEqual([23, 20, 21]);
    expect(plan.openCount).toBe(1);
    expect(plan.totalCount).toBe(4);
    expect(plan.hasOverflow).toBe(true);
    expect(plan.quickActionDuplicatesLinkedPr).toBe(true);
  });

  it.each(["#discussion_r123", "/files"])("deduplicates a linked PR ending in %s", (suffix) => {
    const entry = link(10, { snapshot: snapshot() });
    const suffixed = { ...entry, url: `${entry.url}${suffix}` };
    expect(
      selectInlineLinkedPullRequests([suffixed], entry.url, "open_pr")
        .quickActionDuplicatesLinkedPr,
    ).toBe(true);
    for (const url of [
      "https://github.example.com/pingdotgg/t2code/pull/10",
      "https://github.com/other/repo/pull/10",
      "https://github.com/pingdotgg/t2code/pull/11",
    ]) {
      expect(
        selectInlineLinkedPullRequests([suffixed], url, "open_pr").quickActionDuplicatesLinkedPr,
      ).toBe(false);
    }
  });
  it("maps PR states to native Apple SF Symbols and formats short labels", () => {
    expect(linkedPullRequestMenuTitle(link(42))).toBe("PR #42");
    expect(linkedPullRequestMenuIcon(link(42, { snapshot: snapshot({ state: "open" }) }))).toBe(
      "arrow.triangle.pull",
    );
    expect(
      linkedPullRequestMenuIcon(link(43, { snapshot: snapshot({ state: "open", isDraft: true }) })),
    ).toBe("pencil.circle");
    expect(linkedPullRequestMenuIcon(link(44, { snapshot: snapshot({ state: "merged" }) }))).toBe(
      "arrow.triangle.merge",
    );
    expect(
      linkedPullRequestMenuIcon(
        link(45, { snapshot: snapshot({ state: "closed", isDraft: true }) }),
      ),
    ).toBe("xmark.circle");
    expect(linkedPullRequestMenuIcon(link(46, { snapshot: null }))).toBe("arrow.triangle.pull");
  });
  it("truncates long strings without splitting surrogate pairs, combining marks, or flags", () => {
    expect(truncateEnd("short", 10)).toBe("short");
    expect(truncateEnd("hello world", 0)).toBe("");
    expect(truncateEnd("hello world", 6)).toBe("hello…");
    expect(truncateEnd("abc👩‍👩‍👧‍👦xyz", 7)).toBe("abc…");
    expect(truncateEnd("abc🇺🇸def", 6)).toBe("abc…");
    expect(truncateEnd("cafe\u0301 test", 5)).toBe("caf…");
  });


});

