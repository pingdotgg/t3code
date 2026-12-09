import { ProjectId } from "@t2code/contracts/baseSchemas";
import type { ThreadPullRequestLink } from "@t2code/contracts/threadPullRequest";
import { type PullRequestSummary, SourceControlProviderKind } from "@t2code/contracts";
import { reconcileThreadPullRequestSnapshots } from "@t2code/client-runtime/state/pull-requests";
import { linkedPullRequestMenuTitle, openFirstPullRequestListLines, selectInlineLinkedPullRequests } from "@t2code/client-runtime/thread-pull-requests";
import { describe, expect, it } from "vite-plus/test";

import { PullRequestGlyph } from "../features/pull-requests/pullRequestGlyphs";
import { linkedPullRequestMenuIcon, linkedPullRequestMenuSubtitle } from "../features/threads/ThreadGitControls.logic";
import { knownPullRequestSummary, presentThreadLinkedPullRequests, rememberBounded, resolveThreadPrSource } from "./thread-pr-presentation";

function linkedPr(
  number: number,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "ashutoshpw/t2code",
    number,
    url: `https://github.com/ashutoshpw/t2code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-09-08T00:00:00.000Z",
    stack: null,
    snapshot: {
      state: "open",
      title: `Change ${number}`,
      headBranch: `change-${number}`,
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: "2026-09-08T00:00:00.000Z",
    },
    ...overrides,
  };
}

describe("presentThreadLinkedPullRequests", () => {
  it("uses the top of a derived stack even when its bottom was linked later", () => {
    const bottom = linkedPr(1, { linkedAt: "2026-09-09T00:00:00.000Z" });
    const top = linkedPr(2);
    expect(
      presentThreadLinkedPullRequests([
        bottom,
        {
          ...top,
          snapshot: { ...top.snapshot!, baseBranch: "change-1" },
        },
      ]),
    ).toMatchObject({ kind: "stack", label: "2", number: 2, url: top.url });
  });

  it("names a single link with its host's term", () => {
    expect(presentThreadLinkedPullRequests([linkedPr(7)])?.accessibilityLabel).toBe(
      "#7 pull request open",
    );
    expect(
      presentThreadLinkedPullRequests([
        linkedPr(7, {
          host: "gitlab.com",
          repository: "ashutoshpw/t2code",
          url: "https://gitlab.com/ashutoshpw/t2code/-/merge_requests/7",
        }),
      ])?.accessibilityLabel,
    ).toBe("#7 merge request open");
  });
});

describe("linked pull requests reconciled with host answers", () => {
  it("shows a merge answered after the link was saved, and never reopens a saved merge", () => {
    const saved = [linkedPr(3)];
    const merged = {
      state: "merged" as const,
      isDraft: false,
      title: "Change 3",
      updatedAt: "2026-09-10T00:00:00.000Z",
    };
    const reconciled = reconcileThreadPullRequestSnapshots(saved, () => merged);
    expect(
      resolveThreadPrSource(
        { pullRequests: reconciled, linkedPullRequest: null, branchPullRequest: null },
        true,
      ),
    ).toMatchObject({
      linkedPresentation: { number: 3, state: "merged" },
    });
    expect(
      reconcileThreadPullRequestSnapshots(reconciled, () => ({
        ...merged,
        state: "open",
        updatedAt: "2026-09-11T00:00:00.000Z",
      })),
    ).toBe(reconciled);
  });
});

describe("resolveThreadPrSource compatibility", () => {
  const legacyRef = {
    projectId: ProjectId.make("project"),
    repository: "ashutoshpw/t2code",
    number: 1,
    url: "https://github.com/ashutoshpw/t2code/pull/1",
  };
  const branchRef = { ...legacyRef, number: 2, url: "https://github.com/ashutoshpw/t2code/pull/2" };

  it("polls the stored reference before the server config loads", () => {
    expect(
      resolveThreadPrSource(
        { pullRequests: [], linkedPullRequest: legacyRef, branchPullRequest: branchRef },
        false,
      ),
    ).toEqual({ linkedPresentation: null, pullRequestRef: legacyRef });
  });

  it("uses snapshots without polling once the server config loads", () => {
    expect(
      resolveThreadPrSource(
        { pullRequests: [linkedPr(3)], linkedPullRequest: legacyRef, branchPullRequest: branchRef },
        true,
      ),
    ).toMatchObject({ linkedPresentation: { number: 3 }, pullRequestRef: null });
  });

  it("does not revive a removed modern link from the compatibility reference", () => {
    expect(
      resolveThreadPrSource(
        { pullRequests: [], linkedPullRequest: legacyRef, branchPullRequest: branchRef },
        true,
      ),
    ).toEqual({ linkedPresentation: null, pullRequestRef: branchRef });
  });

  it("does not poll when a modern link is waiting for its first snapshot", () => {
    expect(
      resolveThreadPrSource(
        {
          pullRequests: [linkedPr(3, { snapshot: null })],
          linkedPullRequest: legacyRef,
          branchPullRequest: branchRef,
        },
        true,
      ),
    ).toMatchObject({ linkedPresentation: { number: 3, state: null }, pullRequestRef: null });
  });
});
describe("git menu linked pull requests", () => {
  it("caps inline items at three, counts open PRs, and suppresses a duplicate open_pr quick action", () => {
    const links = [
      linkedPr(10),
      linkedPr(11, {
        snapshot: {
          state: "open",
          title: "Draft work",
          headBranch: "change-11",
          baseBranch: "main",
          isDraft: true,
          updatedAt: null,
          syncedAt: "2026-09-08T00:00:00.000Z",
        },
      }),
      linkedPr(12, {
        snapshot: {
          state: "merged",
          title: "Merged change",
          headBranch: "change-12",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-09-08T00:00:00.000Z",
        },
      }),
      linkedPr(13, {
        snapshot: {
          state: "closed",
          title: "Closed change",
          headBranch: "change-13",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-09-08T00:00:00.000Z",
        },
      }),
    ];

    const plan = selectInlineLinkedPullRequests(
      links,
      "https://github.com/ashutoshpw/t2code/pull/10/",
      "open_pr",
    );
    expect(plan.inline.map((line) => line.link.number)).toEqual([10, 11, 12]);
    expect(plan.openCount).toBe(2);
    expect(plan.totalCount).toBe(4);
    expect(plan.hasOverflow).toBe(true);
    expect(plan.quickActionDuplicatesLinkedPr).toBe(true);

    const dirtyPlan = selectInlineLinkedPullRequests(
      links,
      "https://github.com/ashutoshpw/t2code/pull/10",
      "run_action",
    );
    expect(dirtyPlan.quickActionDuplicatesLinkedPr).toBe(false);
  });

  it("keeps an open stack tip inline after three merged layers without reordering the full list", () => {
    const links = [20, 21, 22, 23].map((number) => {
      const link = linkedPr(number);
      return linkedPr(number, {
        snapshot: {
          ...link.snapshot!,
          state: number === 23 ? "open" : "merged",
          baseBranch: number === 20 ? "main" : `change-${number - 1}`,
        },
      });
    });
    const lines = openFirstPullRequestListLines(links);
    expect(lines.map((line) => line.link.number)).toEqual([20, 21, 22, 23]);
    const plan = selectInlineLinkedPullRequests(links, links[3]!.url, "open_pr");
    expect(plan.inline.map((line) => line.link.number)).toEqual([23, 20, 21]);
    expect(plan.openCount).toBe(1);
    expect(plan.hasOverflow).toBe(true);
    expect(plan.quickActionDuplicatesLinkedPr).toBe(true);
    expect(lines.map((line) => line.link.number)).toEqual([20, 21, 22, 23]);
  });

  it.each(["#discussion_r123", "/files"])("deduplicates a linked PR ending in %s", (suffix) => {
    const link = linkedPr(10);
    const links = [{ ...link, url: `${link.url}${suffix}` }];
    expect(
      selectInlineLinkedPullRequests(links, link.url, "open_pr").quickActionDuplicatesLinkedPr,
    ).toBe(true);
    for (const url of [
      "https://github.example.com/ashutoshpw/t2code/pull/10",
      "https://github.com/other/repo/pull/10",
      "https://github.com/ashutoshpw/t2code/pull/11",
    ]) {
      expect(
        selectInlineLinkedPullRequests(links, url, "open_pr").quickActionDuplicatesLinkedPr,
      ).toBe(false);
    }
  });

  it("formats native menu titles, subtitles, and SF Symbol icons by PR state", () => {
    const open = linkedPr(42);
    const merged = linkedPr(43, {
      snapshot: {
        state: "merged",
        title: "Shipped fix",
        headBranch: "change-43",
        baseBranch: "main",
        isDraft: false,
        updatedAt: null,
        syncedAt: "2026-09-08T00:00:00.000Z",
      },
    });
    const pending = linkedPr(44, { snapshot: null });

    expect(linkedPullRequestMenuTitle(open)).toBe("PR #42");
    expect(linkedPullRequestMenuIcon(open)).toBe(PullRequestGlyph.pullRequest);
    expect(linkedPullRequestMenuSubtitle(open)).toBe("Open · Change 42");

    expect(linkedPullRequestMenuIcon(merged)).toBe(PullRequestGlyph.merged);
    expect(linkedPullRequestMenuSubtitle(merged)).toBe("Merged · Shipped fix");

    expect(
      linkedPullRequestMenuIcon(linkedPr(46, { snapshot: { ...open.snapshot!, isDraft: true } })),
    ).toBe("pencil.circle");
    expect(
      linkedPullRequestMenuIcon(
        linkedPr(47, { snapshot: { ...merged.snapshot!, state: "closed", isDraft: true } }),
      ),
    ).toBe("xmark.circle");

    expect(linkedPullRequestMenuIcon(pending)).toBe(PullRequestGlyph.pullRequest);
    expect(linkedPullRequestMenuSubtitle(pending)).toBe("Waiting for host state");

    const longTitle = linkedPr(45, {
      snapshot: {
        state: "open",
        title: "fix(client-runtime): highlight Node eval scripts after DNS, ICU, and V8 options",
        headBranch: "change-45",
        baseBranch: "main",
        isDraft: false,
        updatedAt: null,
        syncedAt: "2026-09-08T00:00:00.000Z",
      },
    });
    const truncated = linkedPullRequestMenuSubtitle(longTitle);
    expect(truncated.length).toBeLessThanOrEqual(44);
    expect(truncated.endsWith("…")).toBe(true);
  });
});

describe("knownPullRequestSummary", () => {
  it("seeds from the newest summary of the same pull request, never another's", () => {
    const projectId = ProjectId.make("project");
    const link = linkedPr(7);
    const threads = [
      {
        projectId,
        pullRequests: [
          { ...link, snapshot: { ...link.snapshot!, updatedAt: "2026-09-08T00:00:00.000Z" } },
        ],
      },
    ];
    const listed: PullRequestSummary = {
      provider: SourceControlProviderKind.make("github"),
      projectId,
      repository: "ashutoshpw/t2code",
      number: 7,
      title: "Listed title",
      url: "https://github.com/ashutoshpw/t2code/pull/7",
      state: "open",
      headBranch: "change-7",
      baseBranch: "main",
      updatedAt: "2026-09-09T00:00:00.000Z",
    };
    const lookup = (host: string, number: number, summaries = [listed]) =>
      knownPullRequestSummary(
        { host, repository: "ashutoshpw/t2code", number },
        threads,
        summaries,
      );

    expect(lookup("github.com", 7, [])?.title).toBe("Change 7");
    expect(lookup("github.com", 7)?.title).toBe("Listed title");
    expect(lookup("github.com", 8)).toBeUndefined();
    expect(lookup("gitlab.com", 7)).toBeUndefined();

    const sameVersion = { ...listed, updatedAt: "2026-09-08T00:00:00.000Z" };
    const syncedAt = Date.parse(link.snapshot!.syncedAt);
    expect(lookup("github.com", 7, [{ ...sameVersion, observedAt: syncedAt - 1 }])?.title).toBe(
      "Change 7",
    );
    expect(lookup("github.com", 7, [{ ...sameVersion, observedAt: syncedAt + 1 }])?.title).toBe(
      "Listed title",
    );
  });
});

describe("rememberBounded", () => {
  it("moves a re-answered entry to the newest slot and evicts the oldest past the limit", () => {
    let snapshots: ReadonlyMap<string, number> = new Map();
    snapshots = rememberBounded(snapshots, "a", 1, 2);
    snapshots = rememberBounded(snapshots, "b", 2, 2);
    snapshots = rememberBounded(snapshots, "a", 3, 2);
    snapshots = rememberBounded(snapshots, "c", 4, 2);
    expect([...snapshots]).toEqual([
      ["a", 3],
      ["c", 4],
    ]);
  });
});
