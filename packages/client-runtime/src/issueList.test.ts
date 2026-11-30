import type {
  EnvironmentId,
  IssueListEntry,
  IssueListResult,
  IssueTrackerKind,
  IssueTrackerSummary,
  ProjectId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  continueIssuePage,
  createIssuePageRereader,
  groupIssues,
  holdIssuePages,
  issueCursorsForHost,
  issueFilterScopes,
  issueMoreFailureForHost,
  rereadIssuePage,
  type HeldIssuePage,
} from "./issueList.ts";

const environmentId = "env-1" as EnvironmentId;
const api = "api" as ProjectId;

function entry(overrides: Partial<IssueListEntry> & { key: string }): IssueListEntry {
  return {
    tracker: "github" as IssueTrackerKind,
    host: "github.com",
    scope: "acme/api",
    displayKey: `#${overrides.key}`,
    title: `Issue ${overrides.key}`,
    url: `https://github.com/acme/api/issues/${overrides.key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: api,
    projectTitle: "api",
    ...overrides,
  };
}

function answer(overrides: Partial<IssueListResult>): IssueListResult {
  return { viewers: {}, trackers: [], entries: [], errors: [], nextCursors: {}, ...overrides };
}

function hold(first: IssueListResult) {
  return holdIssuePages([[environmentId, first]], new Map()).get(environmentId)!;
}

describe("continueIssuePage", () => {
  const failure = { projectId: api, projectTitle: "api", message: "rate limited" };
  const firstPageFailure = { projectId: "web" as ProjectId, projectTitle: "web", message: "boom" };
  const cursors = { "github.com acme/api": "c1", "linear.app ENG": "l1" };

  it("drops a continuation's error once a retry of the same cursors works", () => {
    const first = hold(answer({ errors: [firstPageFailure], nextCursors: cursors }));
    const failed = continueIssuePage(
      first,
      answer({ errors: [failure], nextCursors: cursors }),
      cursors,
    );
    expect(failed.errors.map((error) => error.message)).toEqual(["boom", "rate limited"]);
    // The server keeps a failed scope's cursor, so only a retry may ask for that page again.
    expect(failed.moreFailed).toBe(true);
    const retried = continueIssuePage(failed, answer({ entries: [entry({ key: "2" })] }), cursors);
    // The first page's failure has no cursor, so no continuation retried it.
    expect(retried.errors.map((error) => error.message)).toEqual(["boom"]);
    expect(retried.moreFailed).toBe(false);
  });

  it("moves only the cursors asked for and keeps the other trackers' errors", () => {
    const first = hold(answer({ nextCursors: cursors }));
    const linear = issueCursorsForHost(cursors, "linear.app");
    expect(linear).toEqual({ "linear.app ENG": "l1" });
    const linearFailed = continueIssuePage(
      first,
      answer({ errors: [failure], nextCursors: linear }),
      linear,
    );
    const github = issueCursorsForHost(linearFailed.nextCursors, "github.com");
    const next = continueIssuePage(
      linearFailed,
      answer({ entries: [entry({ key: "2" })], nextCursors: { "github.com acme/api": "c2" } }),
      github,
    );
    expect(next.nextCursors).toEqual({ "github.com acme/api": "c2", "linear.app ENG": "l1" });
    expect(next.errors).toEqual([failure]);
    const done = continueIssuePage(
      next,
      answer({}),
      issueCursorsForHost(next.nextCursors, "github.com"),
    );
    expect(done.nextCursors).toEqual({ "linear.app ENG": "l1" });
  });

  it("shows a failed Load more only under the tracker it asked for", () => {
    const both = { "github.com owner/repo": "g2", "linear.app team": "l2" };
    const first = hold(answer({ nextCursors: both }));
    const githubFailed = continueIssuePage(
      first,
      { failure: "GitHub page failed" },
      issueCursorsForHost(both, "github.com"),
    );
    expect(issueMoreFailureForHost(githubFailed, "github.com")).toBe("GitHub page failed");
    expect(issueMoreFailureForHost(githubFailed, "linear.app")).toBeNull();
    const linearFailed = continueIssuePage(
      githubFailed,
      { failure: "Linear page failed" },
      issueCursorsForHost(both, "linear.app"),
    );
    const linearRetried = continueIssuePage(
      linearFailed,
      answer({}),
      issueCursorsForHost(both, "linear.app"),
    );
    expect(issueMoreFailureForHost(linearRetried, "github.com")).toBe("GitHub page failed");
    expect(issueMoreFailureForHost(linearRetried, "linear.app")).toBeNull();
  });
});

describe("holdIssuePages", () => {
  it("keeps the loaded pages when a refresh after a ticket action changes the first page", () => {
    const cursors = { "github.com acme/api": "page-2" };
    const first = answer({ entries: [entry({ key: "3" })], nextCursors: cursors });
    const continued = continueIssuePage(
      hold(first),
      answer({ entries: [entry({ key: "2" }), entry({ key: "1" })] }),
      cursors,
    );
    // Closing #1 moves it to the top of the first page the refresh reads.
    const refreshed = answer({
      entries: [entry({ key: "1", updatedAt: "2026-10-02T00:00:00.000Z" }), entry({ key: "3" })],
      nextCursors: cursors,
    });
    const held = holdIssuePages(
      [[environmentId, refreshed]],
      new Map([[environmentId, continued]]),
    ).get(environmentId)!;
    expect(held.entries.map((issue) => issue.key)).toContain("2");
  });

  it("starts over when the list's filters change", () => {
    const cursors = { "github.com acme/api": "page-2" };
    const first = holdIssuePages(
      [[environmentId, answer({ entries: [entry({ key: "3" })], nextCursors: cursors })]],
      new Map(),
      "open",
    ).get(environmentId)!;
    const continued = continueIssuePage(first, answer({ entries: [entry({ key: "2" })] }), cursors);
    const closed = answer({ entries: [entry({ key: "1" })], nextCursors: cursors });
    const held = holdIssuePages(
      [[environmentId, closed]],
      new Map([[environmentId, continued]]),
      "closed",
    ).get(environmentId)!;
    expect(held.entries.map((issue) => issue.key)).toEqual(["1"]);
    expect(held.nextCursors).toEqual(cursors);
  });

  it("reads the loaded pages again, dropping a continuation ticket closed out of an open list", async () => {
    const cursors = { "github.com acme/api": "page-2" };
    const firstPage = [entry({ key: "4" }), entry({ key: "3" })];
    const continued = continueIssuePage(
      hold(answer({ entries: firstPage, nextCursors: cursors })),
      answer({ entries: [entry({ key: "2" }), entry({ key: "1" })] }),
      cursors,
    );
    // Closing #2 leaves the open first page as it was.
    const refreshed = answer({ entries: firstPage, nextCursors: cursors });
    const held = holdIssuePages(
      [[environmentId, refreshed]],
      new Map([[environmentId, continued]]),
    ).get(environmentId)!;
    expect(held.rereading).toBe(refreshed);
    const asked: unknown[] = [];
    const reread = await rereadIssuePage({ ...held, rereading: refreshed }, async (next) => {
      asked.push(next);
      return answer({ entries: [entry({ key: "1" })] });
    });
    expect(asked).toEqual([cursors]);
    expect(reread.entries.map((issue) => issue.key)).toEqual(["4", "3", "1"]);
    expect(reread.nextCursors).toEqual({});
    expect(
      holdIssuePages([[environmentId, refreshed]], new Map([[environmentId, reread]])).get(
        environmentId,
      ),
    ).toBe(reread);
  });

  describe("with a scope that keeps failing", () => {
    const github = "github.com acme/api";
    const linear = "linear.app ENG";
    const page2 = { [github]: "g2", [linear]: "l2" };
    const page3 = { [github]: "g3", [linear]: "l3" };
    const failure = { projectId: api, projectTitle: "api", message: "rate limited" };
    const first = answer({ entries: [entry({ key: "g1" })], nextCursors: page2 });

    it("does not count a failed Load more as a page to read again", () => {
      const failedMore = continueIssuePage(
        hold(first),
        answer({ errors: [failure], nextCursors: { [github]: "g2" } }),
        { [github]: "g2" },
      );
      const refreshedAfterFailure = holdIssuePages(
        [[environmentId, answer({ entries: [entry({ key: "g1-new" })], nextCursors: page2 })]],
        new Map([[environmentId, failedMore]]),
      ).get(environmentId)!;
      expect(refreshedAfterFailure.rereading).toBeNull();
      expect(refreshedAfterFailure.errors).toEqual([]);
      expect(refreshedAfterFailure.moreFailed).toBe(false);
    });

    it("rereads the healthy scopes, stops at the failing one and does not ask it again", async () => {
      const loaded2 = continueIssuePage(
        hold(first),
        answer({ entries: [entry({ key: "g2" }), entry({ key: "l2" })], nextCursors: page3 }),
        page2,
      );
      const loaded3 = continueIssuePage(
        loaded2,
        answer({ entries: [entry({ key: "g3" }), entry({ key: "l3" })] }),
        page3,
      );
      const refreshed = answer({ entries: [entry({ key: "g1-v2" })], nextCursors: page2 });
      const held = holdIssuePages(
        [[environmentId, refreshed]],
        new Map([[environmentId, loaded3]]),
      ).get(environmentId)!;
      const asked: unknown[] = [];
      const reread = await rereadIssuePage({ ...held, rereading: refreshed }, async (next) => {
        asked.push(next);
        return answer({
          entries: next[linear] ? [entry({ key: `${next[linear]}-v2` })] : [],
          errors: github in next ? [failure] : [],
          nextCursors: {
            ...(github in next ? { [github]: next[github]! } : {}),
            ...(next[linear] === "l2" ? { [linear]: "l3" } : {}),
          },
        });
      });
      expect(asked).toEqual([page2, { [linear]: "l3" }]);
      expect(reread.entries.map((issue) => issue.key)).toEqual(["g1-v2", "l2-v2", "l3-v2"]);
      expect(reread.errors).toEqual([failure]);
      expect(reread.moreFailed).toBe(true);
      expect(reread.nextCursors).toEqual({ [github]: "g2" });

      const refreshedAgain = answer({ entries: [entry({ key: "g1-v3" })], nextCursors: page2 });
      const heldAgain = holdIssuePages(
        [[environmentId, refreshedAgain]],
        new Map([[environmentId, reread]]),
      ).get(environmentId)!;
      expect(heldAgain.rereading).toBe(refreshedAgain);
      const askedAgain: unknown[] = [];
      const rereadAgain = await rereadIssuePage(
        { ...heldAgain, rereading: refreshedAgain },
        async (next) => {
          askedAgain.push(next);
          return answer({
            entries: next[linear] ? [entry({ key: `${next[linear]}-v3` })] : [],
            nextCursors: next[linear] === "l2" ? { [linear]: "l3" } : {},
          });
        },
      );
      expect(askedAgain).toEqual([{ [linear]: "l2" }, { [linear]: "l3" }]);
      expect(rereadAgain.errors).toEqual([]);
      expect(rereadAgain.moreFailed).toBe(false);
    });
  });
});

describe("createIssuePageRereader", () => {
  it("keeps the newest refresh when an older reread answers after it", async () => {
    const cursors = { "github.com acme/api": "page-2" };
    const continued = continueIssuePage(
      hold(answer({ entries: [entry({ key: "4" }), entry({ key: "3" })], nextCursors: cursors })),
      answer({ entries: [entry({ key: "2" }), entry({ key: "1" })] }),
      cursors,
    );
    // Closing #4, then #3: B still pages, C fits on one page.
    const b = answer({ entries: [entry({ key: "3" }), entry({ key: "2" })], nextCursors: cursors });
    const c = answer({ entries: [entry({ key: "2" }), entry({ key: "1" })] });
    let pages: ReadonlyMap<EnvironmentId, HeldIssuePage> = new Map([[environmentId, continued]]);
    const reread = createIssuePageRereader();
    const commit = (id: EnvironmentId, page: HeldIssuePage) => {
      pages = new Map(pages).set(id, page);
    };
    let answerB: (value: IssueListResult) => void = () => {};
    const slow = new Promise<IssueListResult>((resolve) => (answerB = resolve));
    reread(holdIssuePages([[environmentId, b]], pages), () => slow, commit);
    reread(holdIssuePages([[environmentId, c]], pages), () => slow, commit);
    await Promise.resolve();
    answerB(answer({ entries: [entry({ key: "1" })] }));
    await slow;
    await Promise.resolve();
    const held = holdIssuePages([[environmentId, c]], pages).get(environmentId)!;
    expect(held.rereading).toBeNull();
    expect(held.entries.map((issue) => issue.key)).toEqual(["2", "1"]);
  });
});

describe("issueFilterScopes", () => {
  const tracker = (overrides: Partial<IssueTrackerSummary>): IssueTrackerSummary =>
    ({
      tracker: "linear",
      host: "linear.app",
      projectCount: 1,
      capabilities: { labels: true, assignees: true },
      configured: true,
      detail: null,
      ...overrides,
    }) as IssueTrackerSummary;
  const linearRow = entry({
    key: "ENG-1",
    tracker: "linear" as IssueTrackerKind,
    host: "linear.app",
    scope: "ENG",
  });

  it("offers a bound standalone tracker's scope, named by the rows it listed", () => {
    const held = new Map([
      [
        environmentId,
        hold(
          answer({
            trackers: [tracker({})],
            entries: [linearRow, { ...linearRow, key: "ENG-2" }],
          }),
        ),
      ],
    ]);
    expect(issueFilterScopes(held, [])).toEqual([
      {
        environmentId,
        input: { projectId: api, tracker: "linear", host: "linear.app", scope: "ENG" },
      },
    ]);
  });

  it("offers a bound tracker's scope the answer names when a search matches nothing", () => {
    const scope = {
      projectId: api,
      tracker: "linear" as IssueTrackerKind,
      host: "linear.app",
      scope: "ENG",
    };
    const held = new Map([
      [environmentId, hold(answer({ trackers: [tracker({})], entries: [], scopes: [scope] }))],
    ]);
    expect(issueFilterScopes(held, [])).toEqual([{ environmentId, input: scope }]);
  });

  it("offers the same team key of two Linear accounts as two scopes", () => {
    const first = {
      projectId: api,
      tracker: "linear" as IssueTrackerKind,
      host: "linear.app",
      scope: "ENG",
    };
    const second = hold(
      answer({
        trackers: [tracker({})],
        scopes: [first, { ...first, projectId: "home" as ProjectId }],
      }),
    );
    const other = hold(
      answer({ trackers: [tracker({})], scopes: [{ ...first, projectId: "o" as ProjectId }] }),
    );
    // Older servers name no scopes; their rows stand in, once per team on that server.
    const older = hold(
      answer({ trackers: [tracker({})], entries: [linearRow, { ...linearRow, key: "ENG-2" }] }),
    );
    const count = (...pages: ReadonlyArray<ReturnType<typeof hold>>) =>
      issueFilterScopes(
        new Map(pages.map((page, index) => [`env-${index}` as EnvironmentId, page])),
        [],
      ).length;
    expect([count(second), count(second, other), count(other, second)]).toEqual([2, 3, 3]);
    expect([count(older), count(older, second), count(second, older)]).toEqual([1, 3, 3]);
  });

  it("skips a tracker that cannot be read", () => {
    const held = new Map([
      [
        environmentId,
        hold(answer({ trackers: [tracker({ configured: false })], entries: [linearRow] })),
      ],
    ]);
    expect(issueFilterScopes(held, [])).toEqual([]);
  });
});

describe("groupIssues", () => {
  it("lists an issue once when two environments hold the same repository", () => {
    const github = {
      tracker: "github",
      host: "github.com",
      projectCount: 1,
      capabilities: { labels: true, assignees: true },
      configured: true,
      detail: null,
    } as IssueTrackerSummary;
    const page = answer({
      trackers: [github],
      entries: [entry({ key: "1" }), entry({ key: "2" })],
    });
    const held = holdIssuePages(
      [
        [environmentId, page],
        [
          "env-2" as EnvironmentId,
          answer({
            ...page,
            entries: page.entries.map((row) => ({ ...row, projectId: "other" as ProjectId })),
          }),
        ],
      ],
      new Map(),
    );
    const [group] = groupIssues(held, "", []);
    expect(group!.rows.map((row) => row.displayKey)).toEqual(["#1", "#2"]);
  });

  it("keeps same-keyed issues from two Linear workspaces apart", () => {
    const linear = {
      tracker: "linear",
      host: "linear.app",
      projectCount: 1,
      capabilities: { labels: true, assignees: true },
      configured: true,
      detail: null,
    } as IssueTrackerSummary;
    const inWorkspace = (workspace: string) =>
      answer({
        trackers: [linear],
        entries: [
          entry({
            tracker: "linear" as IssueTrackerKind,
            host: "linear.app",
            scope: "ENG",
            key: "ENG-1",
            url: `https://linear.app/${workspace}/issue/ENG-1`,
          }),
        ],
      });
    const held = holdIssuePages(
      [
        [environmentId, inWorkspace("acme")],
        ["env-2" as EnvironmentId, inWorkspace("globex")],
      ],
      new Map(),
    );
    const [group] = groupIssues(held, "", []);
    expect(group!.rows.map((row) => row.url)).toEqual([
      "https://linear.app/acme/issue/ENG-1",
      "https://linear.app/globex/issue/ENG-1",
    ]);
  });
});
