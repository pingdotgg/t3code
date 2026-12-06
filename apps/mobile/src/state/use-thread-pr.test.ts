import { ProjectId, type ThreadPullRequestLink } from "@t3tools/contracts";
import {
  pullRequestListLines,
  resolveThreadPullRequestChains,
} from "@t3tools/client-runtime/thread-pull-requests";
import { describe, expect, it } from "vite-plus/test";

import { PullRequestGlyph } from "../features/pull-requests/pullRequestGlyphs";
import {
  linkedPullRequestMenuIcon,
  linkedPullRequestMenuSubtitle,
  linkedPullRequestMenuTitle,
  selectInlineLinkedPullRequests,
} from "../features/threads/ThreadGitControls.logic";
import { resolveThreadPrSource } from "./thread-pr-presentation";

function linkedPr(
  number: number,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "t3tools/t3code",
    number,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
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

describe("resolveThreadPrSource compatibility", () => {
  const legacyRef = {
    projectId: ProjectId.make("project"),
    repository: "t3tools/t3code",
    number: 1,
    url: "https://github.com/t3tools/t3code/pull/1",
  };
  const branchRef = { ...legacyRef, number: 2, url: "https://github.com/t3tools/t3code/pull/2" };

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
});

describe("git menu linked pull requests", () => {
  it("caps inline items at three, counts open PRs, and suppresses a duplicate open_pr quick action", () => {
    const lines = pullRequestListLines(
      resolveThreadPullRequestChains([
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
      ]),
    );

    const plan = selectInlineLinkedPullRequests(
      lines,
      "https://github.com/t3tools/t3code/pull/10/",
      "open_pr",
    );
    expect(plan.inline.map((line) => line.link.number)).toEqual([10, 11, 12]);
    expect(plan.openCount).toBe(2);
    expect(plan.totalCount).toBe(4);
    expect(plan.hasOverflow).toBe(true);
    expect(plan.quickActionDuplicatesLinkedPr).toBe(true);

    const dirtyPlan = selectInlineLinkedPullRequests(
      lines,
      "https://github.com/t3tools/t3code/pull/10",
      "run_action",
    );
    expect(dirtyPlan.quickActionDuplicatesLinkedPr).toBe(false);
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
