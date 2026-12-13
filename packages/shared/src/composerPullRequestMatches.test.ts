import { describe, expect, it } from "vite-plus/test";

import type { ThreadPullRequestKey, ThreadPullRequestLink } from "@t3tools/contracts";

import {
  composerPullRequestSuggestions,
  composerPullRequestsFromLinks,
  filterComposerPullRequestMatches,
  withLinkedComposerPullRequestsFirst,
} from "./composerPullRequestMatches.ts";

const keyOf = (entry: ThreadPullRequestKey) =>
  `${entry.host.trim().toLowerCase()}/${entry.repository.trim().toLowerCase()}#${entry.number}`;

const entry = (number: number, updatedAt: string) => ({
  number,
  host: "github.com",
  projectId: "p1",
  repository: "owner/repo",
  updatedAt,
});

describe("filterComposerPullRequestMatches", () => {
  it("ranks the exact number above newer substring matches", () => {
    const result = filterComposerPullRequestMatches({
      keyOf,
      entries: [entry(1234, "2026-01-03"), entry(123, "2026-01-01"), entry(1230, "2026-01-02")],
      projectId: "p1",
      query: "123",
      limit: 10,
    });
    expect(result.map((match) => match.number)).toEqual([123, 1234, 1230]);
  });
});

describe("linked pull requests", () => {
  const link = (
    repository: string,
    number: number,
    overrides: Partial<ThreadPullRequestLink> = {},
  ): ThreadPullRequestLink => ({
    host: "github.com",
    repository,
    number,
    url: `https://github.com/${repository}/pull/${number}`,
    source: "agent",
    linkedAt: "2026-01-01T00:00:00.000Z",
    snapshot: {
      state: "open",
      title: `${repository} ${number}`,
      headBranch: "feature",
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-01-02T00:00:00.000Z",
      syncedAt: "2026-01-02T00:00:00.000Z",
    },
    stack: null,
    ...overrides,
  });

  it("offers a linked pull request from another repository above the project's own", () => {
    const result = filterComposerPullRequestMatches({
      keyOf,
      entries: [entry(4, "2026-01-03"), { ...entry(4, "2026-01-04"), projectId: "p2" }],
      linked: composerPullRequestsFromLinks([link("owner/repo-b", 4)], "p1"),
      projectId: "p1",
      query: "4",
      limit: 10,
    });
    expect(result.map((match) => `${match.repository}#${match.number}`)).toEqual([
      "owner/repo-b#4",
      "owner/repo#4",
    ]);
  });

  it("puts linked pull requests ahead of a text search, before and after it returns", () => {
    const linked = composerPullRequestsFromLinks(
      [
        link("owner/repo", 7, {
          snapshot: { ...link("owner/repo", 7).snapshot!, title: "Fix login" },
        }),
        link("owner/repo", 8),
        link("owner/repo", 8, {
          host: "gitlab.com",
          url: "https://gitlab.com/owner/repo/-/merge_requests/8",
          snapshot: { ...link("owner/repo", 8).snapshot!, title: "Fix CI" },
        }),
      ],
      "p1",
    );
    const searching = withLinkedComposerPullRequestsFirst({
      keyOf,
      matches: [],
      linked,
      query: "fix",
      limit: 10,
    });
    expect(searching.map((match) => match.number)).toEqual([7, 8]);
    const searched = withLinkedComposerPullRequestsFirst({
      keyOf,
      matches: [entry(9, "2026-01-05"), entry(8, "2026-01-03")],
      linked,
      query: "fix",
      limit: 10,
    });
    expect(searched).toEqual([
      linked[0],
      entry(8, "2026-01-03"),
      linked[2],
      entry(9, "2026-01-05"),
    ]);
  });

  it("suggests the thread's pull requests, then the project's other threads', from any repository", () => {
    const suggest = (query: string) =>
      composerPullRequestSuggestions({
        keyOf,
        threadLinks: [link("owner/repo", 12), link("owner/repo", 7, { snapshot: null })],
        projectLinks: [
          link("owner/repo-b", 2909, {
            snapshot: { ...link("owner/repo-b", 2909).snapshot!, title: "Fix login" },
          }),
          link("owner/repo", 12),
          link("owner/repo-c", 129, {
            snapshot: {
              ...link("owner/repo-c", 129).snapshot!,
              updatedAt: "2026-01-03T00:00:00.000Z",
            },
          }),
          link("owner/repo", 7),
          link("owner/repo-c", 5, { source: "stack-dismissed" }),
        ],
        projectId: "p1",
        query,
        limit: 10,
      }).map((match) => `${match.repository}#${match.number}`);

    expect(suggest("")).toEqual([
      "owner/repo#12",
      "owner/repo-c#129",
      "owner/repo-b#2909",
      "owner/repo#7",
    ]);
    expect(suggest("2909")).toEqual(["owner/repo-b#2909"]);
    expect(suggest("29")).toEqual(["owner/repo-c#129", "owner/repo-b#2909"]);
    expect(suggest("login")).toEqual(["owner/repo-b#2909"]);
    expect(suggest("repo")).toEqual([
      "owner/repo#12",
      "owner/repo-c#129",
      "owner/repo-b#2909",
      "owner/repo#7",
    ]);
  });
});
