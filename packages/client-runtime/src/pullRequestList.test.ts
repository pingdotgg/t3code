import type { PullRequestListEntry } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { withLoadedPullRequestMatches } from "./pullRequestList.ts";

const row = (number: number, overrides: Partial<PullRequestListEntry> = {}) =>
  ({
    host: "bitbucket.org",
    repository: "team/app",
    number,
    title: "Unrelated work",
    url: `https://bitbucket.org/team/app/pull-requests/${number}`,
    author: null,
    headBranch: `feature-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    labels: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
    ...overrides,
  }) as PullRequestListEntry;

describe("withLoadedPullRequestMatches", () => {
  it("keeps a loaded target-branch match a host's text search left out", () => {
    const found = row(2, { title: "Stabilization notes" });
    const target = row(1, { title: "Fix typo", headBranch: "docs", baseBranch: "stabilization" });
    const keyOf = (entry: PullRequestListEntry) => String(entry.number);
    expect(
      withLoadedPullRequestMatches([found], [target, found, row(3)], "stabilization", keyOf).map(
        (entry) => entry.number,
      ),
    ).toEqual([2, 1]);
  });
});
