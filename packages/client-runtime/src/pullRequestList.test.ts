import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import {
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  rankPullRequestMatches,
  pullRequestMatchScorer,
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

describe("ranking what a pull request search found", () => {
  const julius = { login: "julius", name: null, avatarUrl: null };
  const row = (number: number, updatedAt: string, fields: Partial<PullRequestListEntry>) => ({
    ...entry(number, "2026-01-01T00:00:00Z", updatedAt),
    ...fields,
  });
  const ranked = (rows: ReadonlyArray<PullRequestListEntry>, query: string) =>
    rankPullRequestMatches(rows, query).map((pullRequest) => pullRequest.number);

  it("ranks a search whose words sit in different row fields as a visible match", () => {
    const hidden = row(1, "2026-08-03T00:00:00Z", { title: "Unrelated work" });
    const partial = row(2, "2026-08-02T00:00:00Z", { title: "Layout notes" });
    const spread = row(3, "2026-07-01T00:00:00Z", { title: "Fix sidebar layout", author: julius });
    const offTitle = row(47, "2026-06-01T00:00:00Z", {
      title: "Unrelated work",
      headBranch: "fix/layout",
      author: julius,
    });

    expect(ranked([hidden, partial, spread, offTitle], "layout julius")).toEqual([3, 47, 2, 1]);
    expect(pullRequestMatchScorer("layout julius")(offTitle)).toBeGreaterThan(10);
    expect(pullRequestMatchScorer("layout julius")(hidden)).toBe(10);
  });

  it("keeps the pull request a search names by number above ones that mention that number", () => {
    const named = row(1574, "2026-07-01T00:00:00Z", { title: "Update docs", author: julius });
    const mentions = row(1575, "2026-08-01T00:00:00Z", {
      title: "Fix #1574 columns",
      author: julius,
    });

    for (const query of ["#1574", "#1574 julius", "julius 1574"]) {
      expect(ranked([mentions, named], query)).toEqual([1574, 1575]);
    }
    expect(pullRequestMatchScorer("#1574 hidden")(named)).toBe(10);
  });

  it("keeps a title that says the search above a row that only has its number", () => {
    const numbered = row(2, "2026-08-01T00:00:00Z", { title: "Phase 1: schema" });
    const titled = row(3, "2026-07-01T00:00:00Z", { title: "Phase 2: API" });

    expect(ranked([numbered, titled], "phase 2")).toEqual([3, 2]);
  });

  it("leaves a mobile list in the date order its sort control names while searching", () => {
    const named = row(1574, "2026-07-01T00:00:00Z", { title: "Update docs" });
    const mentions = row(1575, "2026-08-01T00:00:00Z", { title: "Fix #1574 columns" });
    const filtered = (sort: PullRequestListControls["sort"]) =>
      filterPullRequestList(
        [named, mentions],
        { ...DEFAULT_PR_LIST_CONTROLS, sort },
        {},
        "#1574 code",
        new Set(["github.com"]),
      ).map((pullRequest) => pullRequest.number);

    expect(filtered("updated")).toEqual([1575, 1574]);
    expect(filtered("oldest")).toEqual([1574, 1575]);
  });
});
