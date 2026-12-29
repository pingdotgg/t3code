import { describe, expect, it } from "vite-plus/test";

import type {
  ThreadPullRequestKey,
  ThreadPullRequestLink,
  ThreadPullRequestSnapshot,
} from "@t3tools/contracts/threadPullRequest";

import { matchComposerPullRequests } from "./composerPullRequestMatches.ts";

const keyOf = (entry: ThreadPullRequestKey) =>
  `${entry.host.trim().toLowerCase()}/${entry.repository.trim().toLowerCase()}#${entry.number}`;

const link = (
  repository: string,
  number: number,
  overrides: Omit<Partial<ThreadPullRequestLink>, "snapshot"> & {
    snapshot?: Partial<ThreadPullRequestSnapshot> | null;
  } = {},
): ThreadPullRequestLink => {
  const { snapshot, ...rest } = overrides;
  const baseSnapshot: ThreadPullRequestSnapshot = {
    state: "open",
    title: `${repository} ${number}`,
    headBranch: "feature",
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-01-02T00:00:00.000Z",
    syncedAt: "2026-01-02T00:00:00.000Z",
  };
  return {
    host: "github.com",
    repository,
    number,
    url: `https://github.com/${repository}/pull/${number}`,
    source: "agent",
    linkedAt: "2026-01-01T00:00:00.000Z",
    snapshot: snapshot === null ? null : { ...baseSnapshot, ...snapshot },
    stack: null,
    ...rest,
  };
};

describe("matchComposerPullRequests", () => {
  it("lists active-thread links first, then other threads in the same project across all repos, without leaking other projects or environments", () => {
    const active = link("owner/repo-a", 10, {
      snapshot: { updatedAt: "2026-01-01T00:00:00.000Z" },
    });
    const dismissed = link("owner/repo-a", 11, { source: "stack-dismissed" });
    const unsynced = link("owner/repo-a", 12, { snapshot: null });
    const siblingOlder = link("owner/repo-b", 20, {
      snapshot: { updatedAt: "2026-01-03T00:00:00.000Z" },
    });
    const siblingNewer = link("owner/repo-c", 21, {
      snapshot: { updatedAt: "2026-01-05T00:00:00.000Z" },
    });
    const otherProject = link("owner/repo-d", 30, {
      snapshot: { updatedAt: "2026-01-09T00:00:00.000Z" },
    });
    const otherEnv = link("owner/repo-e", 31, {
      snapshot: { updatedAt: "2026-01-09T00:00:00.000Z" },
    });

    const result = matchComposerPullRequests({
      environmentId: "env-1",
      projectId: "proj-1",
      threadPullRequests: [active, dismissed, unsynced],
      projectThreads: [
        { environmentId: "env-1", projectId: "proj-1", pullRequests: [active, dismissed] },
        {
          environmentId: "env-1",
          projectId: "proj-1",
          pullRequests: [siblingOlder, siblingNewer],
        },
        { environmentId: "env-1", projectId: "proj-2", pullRequests: [otherProject] },
        { environmentId: "env-2", projectId: "proj-1", pullRequests: [otherEnv] },
      ],
      query: "",
      limit: 10,
      keyOf,
    });

    expect(result.map((match) => `${match.repository}#${match.number}`)).toEqual([
      "owner/repo-a#10",
      "owner/repo-c#21",
      "owner/repo-b#20",
    ]);
  });

  it("deduplicates across threads, keeping active-thread priority and the freshest snapshot", () => {
    const staleActive = link("owner/repo-a", 42, {
      snapshot: {
        state: "open",
        title: "Old title",
        updatedAt: "2026-01-01T00:00:00.000Z",
        syncedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const fresherSibling = link("owner/repo-a", 42, {
      snapshot: {
        state: "merged",
        title: "Updated merged title",
        updatedAt: "2026-01-04T00:00:00.000Z",
        syncedAt: "2026-01-05T00:00:00.000Z",
      },
    });
    const otherSibling = link("owner/repo-b", 99, {
      snapshot: {
        title: "Very recent sibling PR",
        updatedAt: "2026-01-09T00:00:00.000Z",
      },
    });

    const result = matchComposerPullRequests({
      environmentId: "env-1",
      projectId: "proj-1",
      threadPullRequests: [staleActive],
      projectThreads: [
        {
          environmentId: "env-1",
          projectId: "proj-1",
          pullRequests: [fresherSibling, otherSibling],
        },
      ],
      query: "",
      limit: 10,
      keyOf,
    });

    expect(result.map((match) => `${match.repository}#${match.number}`)).toEqual([
      "owner/repo-a#42",
      "owner/repo-b#99",
    ]);
    expect(result[0]?.title).toBe("Updated merged title");
    expect(result[0]?.state).toBe("merged");

    const undatedStale = link("owner/repo-a", 43, {
      snapshot: {
        title: "Undated stale",
        updatedAt: null,
        syncedAt: "2026-01-06T00:00:00.000Z",
      },
    });
    const datedFresh = link("owner/repo-a", 43, {
      snapshot: {
        title: "Dated fresh",
        updatedAt: "2026-01-05T00:00:00.000Z",
        syncedAt: "2026-01-10T00:00:00.000Z",
      },
    });
    const undatedVsDated = matchComposerPullRequests({
      environmentId: "env-1",
      projectId: "proj-1",
      threadPullRequests: [datedFresh],
      projectThreads: [
        { environmentId: "env-1", projectId: "proj-1", pullRequests: [undatedStale] },
      ],
      query: "43",
      limit: 10,
      keyOf,
    });
    expect(undatedVsDated[0]?.title).toBe("Dated fresh");
  });

  it("ranks exact numeric matches (including zero-padded) above newer substring matches and prioritizes active-thread links", () => {
    const result = matchComposerPullRequests({
      environmentId: "env-1",
      projectId: "proj-1",
      threadPullRequests: [
        link("owner/repo-b", 42, { snapshot: { updatedAt: "2026-01-01T00:00:00.000Z" } }),
        link("owner/repo-a", 420, { snapshot: { updatedAt: "2026-01-05T00:00:00.000Z" } }),
      ],
      projectThreads: [
        {
          environmentId: "env-1",
          projectId: "proj-1",
          pullRequests: [
            link("owner/repo-a", 42, { snapshot: { updatedAt: "2026-01-06T00:00:00.000Z" } }),
            link("owner/repo-c", 421, { snapshot: { updatedAt: "2026-01-07T00:00:00.000Z" } }),
          ],
        },
      ],
      query: "42",
      limit: 10,
      keyOf,
    });

    expect(result.map((match) => `${match.repository}#${match.number}`)).toEqual([
      "owner/repo-b#42",
      "owner/repo-a#42",
      "owner/repo-a#420",
      "owner/repo-c#421",
    ]);

    const zeroPadded = matchComposerPullRequests({
      environmentId: "env-1",
      projectId: "proj-1",
      projectThreads: [
        {
          environmentId: "env-1",
          projectId: "proj-1",
          pullRequests: [link("owner/repo-a", 42), link("owner/repo-a", 420)],
        },
      ],
      query: "0042",
      limit: 10,
      keyOf,
    });
    expect(zeroPadded.map((match) => match.number)).toEqual([42]);
  });

  it("matches text queries with diacritic/case folding across number, title, repository, and branches with active-thread links first", () => {
    const activeMatch = link("owner/repo-a", 7, {
      snapshot: {
        title: "Fix café login",
        baseBranch: "release-2026",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const siblingMatch = link("owner/other-repo", 8, {
      host: "gitlab.com",
      url: "https://gitlab.com/owner/other-repo/-/merge_requests/8",
      snapshot: {
        title: "Cafe CI",
        headBranch: "fix/cafe",
        baseBranch: "release-2026",
        updatedAt: "2026-01-05T00:00:00.000Z",
      },
    });

    const byWord = matchComposerPullRequests({
      environmentId: "env-1",
      projectId: "proj-1",
      threadPullRequests: [activeMatch],
      projectThreads: [
        { environmentId: "env-1", projectId: "proj-1", pullRequests: [siblingMatch] },
      ],
      query: "cafe release-2026",
      limit: 10,
      keyOf,
    });
    expect(byWord.map((match) => `${match.repository}#${match.number}`)).toEqual([
      "owner/repo-a#7",
      "owner/other-repo#8",
    ]);

    const byRepo = matchComposerPullRequests({
      environmentId: "env-1",
      projectId: "proj-1",
      threadPullRequests: [activeMatch],
      projectThreads: [
        { environmentId: "env-1", projectId: "proj-1", pullRequests: [siblingMatch] },
      ],
      query: "other-repo",
      limit: 10,
      keyOf,
    });
    expect(byRepo.map((match) => `${match.repository}#${match.number}`)).toEqual([
      "owner/other-repo#8",
    ]);
  });
});
