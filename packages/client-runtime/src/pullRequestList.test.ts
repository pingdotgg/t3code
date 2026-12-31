import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import {
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  pullRequestViewMatches,
  type PullRequestListControls,
} from "./pullRequestList.ts";

function entry(
  number: number,
  createdAt: string,
  updatedAt: string,
  labels: ReadonlyArray<string> = [],
): PullRequestListEntry {
  return {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: ProjectId.make("project"),
    projectTitle: "code",
    repository: "t3/code",
    number,
    title: `PR ${number}`,
    url: `https://github.com/t3/code/pull/${number}`,
    author: null,
    headBranch: "feature",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt,
    updatedAt,
    viewerReviewRequested: false,
    labels: labels.map((name) => ({ name, color: null })),
  };
}

const entries = [
  entry(1, "2026-01-03T00:00:00Z", "2026-02-01T00:00:00Z", ["Bug"]),
  entry(2, "2026-01-01T00:00:00Z", "2026-02-03T00:00:00Z"),
  entry(3, "2026-01-02T00:00:00Z", "not a date", ["docs"]),
];

const numbers = (controls: Partial<PullRequestListControls>, query = "") =>
  filterPullRequestList(
    entries,
    { ...DEFAULT_PR_LIST_CONTROLS, ...controls },
    {},
    query,
    new Set(),
  ).map((pullRequest) => pullRequest.number);

describe("filterPullRequestList", () => {
  it("orders by each sort mode, treating unparsable dates as oldest", () => {
    expect(numbers({ sort: "updated" })).toEqual([2, 1, 3]);
    expect(numbers({ sort: "oldest" })).toEqual([3, 1, 2]);
    expect(numbers({ sort: "created" })).toEqual([1, 3, 2]);
  });

  it("matches included and excluded labels case-insensitively", () => {
    expect(numbers({ filters: { labels: [["bug", "DOCS"]] } })).toEqual([1, 3]);
    expect(numbers({}, "-label:BUG")).toEqual([2, 3]);
  });

  it("matches pull requests without a review decision only for no reviews", () => {
    const unreviewed = entry(1, "2026-01-01T00:00:00Z", "2026-02-02T00:00:00Z");
    const approved: PullRequestListEntry = {
      ...entry(2, "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"),
      reviewDecision: "approved",
    };
    const filtered = (query: string) =>
      filterPullRequestList(
        [unreviewed, approved],
        DEFAULT_PR_LIST_CONTROLS,
        {},
        query,
        new Set(),
      ).map((pullRequest) => pullRequest.number);

    expect(filtered("review:approved")).toEqual([2]);
    expect(filtered("review:changes-requested")).toEqual([]);
    expect(filtered("review:none")).toEqual([1]);
  });
});

describe("pullRequestViewMatches", () => {
  const scope = (query: string, filters: PullRequestListControls["filters"] = {}) => ({
    environmentId: null,
    controls: { ...DEFAULT_PR_LIST_CONTROLS, filters },
    query,
  });

  it("ignores case-only query and filter edits", () => {
    expect(pullRequestViewMatches(scope("Fix Bug"), scope("fix bug"))).toBe(true);
    expect(pullRequestViewMatches(scope("author:@me"), scope("author:me"))).toBe(true);
    expect(
      pullRequestViewMatches(scope("", { author: "Alice" }), scope("", { author: "alice" })),
    ).toBe(true);
  });

  it("keeps label case changes modified", () => {
    expect(pullRequestViewMatches(scope("label:Bug"), scope("label:bug"))).toBe(false);
    expect(
      pullRequestViewMatches(scope("", { labels: [["Bug"]] }), scope("", { labels: [["bug"]] })),
    ).toBe(false);
    expect(
      pullRequestViewMatches(
        scope("", { excludedLabels: ["Bug"] }),
        scope("", { excludedLabels: ["bug"] }),
      ),
    ).toBe(false);
  });

  it("preserves typed label spelling alongside menu filters", () => {
    const menuFilters = { labels: [["Bug"]] };
    expect(
      pullRequestViewMatches(scope("label:Bug", menuFilters), scope("label:bug", menuFilters)),
    ).toBe(false);
    expect(pullRequestViewMatches(scope("label:Bug", menuFilters), scope("", menuFilters))).toBe(
      true,
    );
    expect(
      pullRequestViewMatches(
        scope("-label:Bug", { excludedLabels: ["Bug"] }),
        scope("-label:bug", { excludedLabels: ["Bug"] }),
      ),
    ).toBe(false);
  });

  it("keeps accent changes in the query modified", () => {
    expect(pullRequestViewMatches(scope("espanol"), scope("español"))).toBe(false);
  });
});
