import { describe, expect, it } from "vite-plus/test";

import type { ThreadPullRequestKey, ThreadPullRequestLink } from "@t3tools/contracts";

import { matchComposerLinkedPullRequests } from "./composerPullRequestMatches.ts";

const keyOf = (entry: ThreadPullRequestKey) =>
  `${entry.host.trim().toLowerCase()}/${entry.repository.trim().toLowerCase()}#${entry.number}`;

const link = (
  repository: string,
  number: number,
  overrides: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>> = {},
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
    ...overrides,
  },
  stack: null,
});

const match = (
  threadLinks: ReadonlyArray<ThreadPullRequestLink>,
  projectThreadLinks: ReadonlyArray<ReadonlyArray<ThreadPullRequestLink>>,
  query: string,
) =>
  matchComposerLinkedPullRequests({
    projectId: "p1",
    threadLinks,
    projectThreadLinks,
    query,
    limit: 10,
    keyOf,
  }).map((entry) => `${entry.repository}#${entry.number}`);

describe("matchComposerLinkedPullRequests", () => {
  it("offers the thread's links first, then other threads' in any repository, newest first", () => {
    const own = link("owner/a", 1);
    expect(
      match(
        [own],
        [
          [link("owner/b", 2, { updatedAt: "2026-01-03T00:00:00.000Z" })],
          [own, link("owner/c", 3, { updatedAt: "2026-01-05T00:00:00.000Z" })],
        ],
        "",
      ),
    ).toEqual(["owner/a#1", "owner/c#3", "owner/b#2"]);
  });

  it("ranks the exact number above substring matches", () => {
    expect(
      match([link("owner/a", 1234), link("owner/a", 1230)], [[link("owner/b", 123)]], "123"),
    ).toEqual(["owner/b#123", "owner/a#1234", "owner/a#1230"]);
  });

  it("matches words of the title, repository and branch", () => {
    expect(
      match([], [[link("owner/b", 7, { title: "Fix login" }), link("owner/b", 8)]], "fix log"),
    ).toEqual(["owner/b#7"]);
  });
});
