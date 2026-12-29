import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import {
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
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

  it("puts the pull request a search names above a newer one that only mentions it", () => {
    const named = {
      ...entry(1, "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"),
      title: "Update docs",
    };
    const mention = {
      ...entry(2, "2026-01-02T00:00:00Z", "2026-02-02T00:00:00Z"),
      title: "Follow-up to #1",
    };
    const found = filterPullRequestList(
      [mention, named],
      DEFAULT_PR_LIST_CONTROLS,
      {},
      "#1 feature",
      new Set(["github.com"]),
    );
    expect(found.map((pullRequest) => pullRequest.number)).toEqual([1, 2]);
  });
});
