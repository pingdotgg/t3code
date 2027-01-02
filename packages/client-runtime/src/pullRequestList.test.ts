import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import {
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  isSelectedPullRequestRow,
  pullRequestListKey,
  pullRequestSelectionKey,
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

describe("pullRequestListKey", () => {
  const azure = (url: string, repository = "web") =>
    pullRequestListKey({
      provider: SourceControlProviderKind.make("azure-devops"),
      host: new URL(url).host,
      repository,
      number: 7,
      url,
    });

  it("gives one key whatever the capitalization of host and repository", () => {
    const written = { ...entry(1, "", ""), host: "GitHub.com", repository: "T3/Code" };
    expect(pullRequestListKey(written)).toBe(pullRequestListKey(entry(1, "", "")));
  });

  it("tells Azure DevOps organizations apart and reads every spelling of one repository alike", () => {
    const row = azure("https://dev.azure.com/acme/platform/_git/web/pullrequest/7");
    expect(azure("https://dev.azure.com/other/platform/_git/web/pullrequest/7")).not.toBe(row);
    expect(azure("https://dev.azure.com/Acme/Platform/_git/Web/pullrequest/7", "Web")).toBe(row);
    expect(azure("https://acme.visualstudio.com/Platform/_git/Web/pullrequest/7", "Web")).toBe(row);
  });

  it("keys a plainly written Azure DevOps URL as the parsed legacy spelling of it", () => {
    for (const path of ["Acme-1/Plat.form/_git/web.git", "acme/DefaultCollection/_git/web"]) {
      const [organization, ...rest] = path.split("/");
      expect(azure(`https://dev.azure.com/${path}/pullrequest/7`)).toBe(
        azure(`https://${organization}.visualstudio.com/${rest.join("/")}/pullrequest/7`),
      );
    }
    expect(azure("https://dev.azure.com/acme/My%20Project/_git/web/pullrequest/7")).toBe(
      azure("https://acme.visualstudio.com/my%20project/_git/Web/pullrequest/7"),
    );
  });
});

describe("isSelectedPullRequestRow", () => {
  const row = (projectId: string, provider = "azure-devops") => ({
    ...entry(7, "", ""),
    provider: SourceControlProviderKind.make(provider),
    projectId: ProjectId.make(projectId),
    environmentId: "desktop",
  });
  const selection = { environmentId: "desktop", repository: "T3/Code", number: 7 };

  it("matches a row in any capitalization, with or without the route's host", () => {
    expect(isSelectedPullRequestRow(pullRequestSelectionKey(selection), row("a"))).toBe(true);
    const hosted = pullRequestSelectionKey({ ...selection, host: "GitHub.com" });
    expect(isSelectedPullRequestRow(hosted, row("a"))).toBe(true);
    const elsewhere = pullRequestSelectionKey({ ...selection, host: "example.com" });
    expect(isSelectedPullRequestRow(elsewhere, row("a"))).toBe(false);
    expect(isSelectedPullRequestRow(null, row("a"))).toBe(false);
  });

  it("selects one of two Azure DevOps rows that share a repository name and number", () => {
    const selected = pullRequestSelectionKey({ ...selection, projectId: "a" });
    expect(isSelectedPullRequestRow(selected, row("a"))).toBe(true);
    expect(isSelectedPullRequestRow(selected, row("b"))).toBe(false);
    expect(isSelectedPullRequestRow(selected, row("b", "github"))).toBe(true);
  });
});
