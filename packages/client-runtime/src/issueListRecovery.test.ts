import type { EnvironmentId, IssueListEntry, IssueListResult } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  continueIssuePage,
  createIssuePageRereader,
  holdIssuePages,
  loadIssuePage,
  rereadIssuePage,
  type HeldIssuePage,
} from "./issueList.ts";

const environment = "env" as EnvironmentId;
const api = "github.com acme/api";
const team = "linear.app account/eng";
const cursors = { [api]: "a2", [team]: "b2" };

function issue(key: string, cursorKey = api): IssueListEntry {
  const linear = cursorKey === team;
  return {
    key,
    cursorKey,
    tracker: linear
      ? ("linear" as IssueListEntry["tracker"])
      : ("github" as IssueListEntry["tracker"]),
    host: linear ? "linear.app" : "github.com",
    scope: linear ? "ENG" : "acme/api",
    displayKey: key,
    title: key,
    url: `https://${linear ? "linear.app" : "github.com"}/issues/${key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: "project" as IssueListEntry["projectId"],
    projectTitle: "Project",
  };
}

function result(overrides: Partial<IssueListResult> = {}): IssueListResult {
  return { viewers: {}, trackers: [], entries: [], errors: [], nextCursors: {}, ...overrides };
}

const apiFirst = issue("api-first");
const apiSecond = issue("api-second");
const apiThird = issue("api-third");
const teamFirst = issue("team-first", team);
const teamSecond = issue("team-second", team);
const apiError = {
  projectId: apiFirst.projectId,
  projectTitle: "Project",
  message: "api failed",
  cursorKey: api,
};
const teamError = { ...apiError, message: "team failed", cursorKey: team };

function loaded() {
  const first = result({ entries: [apiFirst, teamFirst], nextCursors: cursors });
  return continueIssuePage(
    holdIssuePages([[environment, first]], new Map()).get(environment)!,
    result({ entries: [apiSecond, teamSecond], nextCursors: { [api]: "a3" } }),
  );
}

it("keeps the failed first-page scope when a sibling sharing its project answers", async () => {
  const page = loaded();
  const refreshed = result({ entries: [apiFirst], errors: [teamError] });
  const held = holdIssuePages([[environment, refreshed]], new Map([[environment, page]])).get(
    environment,
  )!;
  const reread = await rereadIssuePage({ ...held, rereading: refreshed }, async () => {
    throw new Error("The first-page failure has no continuation cursor");
  });
  expect(reread.entries.map(({ key }) => key)).toEqual(["api-first", "team-first", "team-second"]);
  expect(reread.errors).toEqual([teamError]);
});

it("keeps a displaced first-page row through a failed reread and removes it on retry", async () => {
  const refreshed = result({ entries: [issue("new"), teamFirst], nextCursors: cursors });
  const failed = await rereadIssuePage({ ...loaded(), rereading: refreshed }, async () =>
    result({ errors: [apiError, teamError], nextCursors: cursors }),
  );
  expect(failed.entries.map(({ key }) => key)).toContain(apiFirst.key);
  const retried = await loadIssuePage(failed, { [api]: cursors[api] }, async () =>
    result({ entries: [apiSecond] }),
  );
  expect(retried.entries.map(({ key }) => key)).toEqual([
    "new",
    "team-first",
    "api-second",
    "team-second",
  ]);
  expect(retried.errors).toEqual([teamError]);
});

it("a late request failure keeps rows that could have moved within that scope", async () => {
  const page = continueIssuePage(loaded(), result({ entries: [apiThird] }));
  const refreshed = result({ entries: [apiFirst, teamFirst], nextCursors: cursors });
  const reread = await rereadIssuePage({ ...page, rereading: refreshed }, async (asked) =>
    asked[api] === "a2" ? result({ nextCursors: { [api]: "a3" } }) : { failure: "offline" },
  );
  expect(reread.entries.map(({ key }) => key)).toEqual([
    "api-first",
    "team-first",
    "api-second",
    "api-third",
  ]);
  const retried = await loadIssuePage(reread, reread.nextCursors, async () =>
    result({ entries: [apiSecond], nextCursors: { [api]: "a4" } }),
  );
  expect(retried.entries.map(({ key }) => key)).toEqual(["api-first", "team-first", "api-second"]);
  expect(retried.nextCursors).toEqual({ [api]: "a4" });
  expect(retried.moreFailure).toBeNull();
});

it.each([false, true])(
  "reuses legacy account-scoped rows (ambiguous account: %s)",
  async (ambiguous) => {
    const { cursorKey: _firstKey, ...first } = teamFirst;
    const { cursorKey: _secondKey, ...second } = teamSecond;
    const { cursorKey: _errorKey, ...error } = teamError;
    const nextCursors = ambiguous
      ? { [team]: "b2", "linear.app another/eng": "c2" }
      : { [team]: "b2" };
    const failedCursor = ambiguous ? { "linear.app another/eng": "c2" } : { [team]: "b2" };
    const firstPage = result({ entries: [first], nextCursors });
    const previous = continueIssuePage(
      holdIssuePages([[environment, firstPage]], new Map()).get(environment)!,
      result({ entries: [second] }),
    );
    const failed = await rereadIssuePage(
      { ...previous, rereading: result({ entries: [first], nextCursors }) },
      async () => result({ errors: [error], nextCursors: failedCursor }),
    );
    expect(failed.entries.map(({ key }) => key)).toEqual(["team-first", "team-second"]);
    const recovered = await loadIssuePage(failed, failed.nextCursors, async () => result());
    expect(recovered.entries.map(({ key }) => key)).toEqual(["team-first"]);
  },
);

it("remembers a one-page list before any continuation and keeps it on a failed refresh", async () => {
  const reread = createIssuePageRereader();
  const pages = new Map<EnvironmentId, HeldIssuePage>();
  let resolveRefresh!: (page: HeldIssuePage) => void;
  const refreshed = new Promise<HeldIssuePage>((resolve) => {
    resolveRefresh = resolve;
  });
  const load = async () => {
    throw new Error("There is no continuation cursor");
  };
  const commit = (id: EnvironmentId, page: HeldIssuePage) => {
    pages.set(id, page);
    if (page.errors.length > 0) resolveRefresh(page);
  };
  const first = result({ entries: [apiFirst] });
  reread(holdIssuePages([[environment, first]], pages), load, commit);
  expect(pages.get(environment)?.entries).toEqual([apiFirst]);
  const failed = result({ errors: [apiError] });
  reread(holdIssuePages([[environment, failed]], pages), load, commit);
  expect((await refreshed).entries).toEqual([apiFirst]);
  expect(pages.get(environment)?.errors).toEqual([apiError]);
});

it("keeps a legacy one-page account when another project answers for the same team key", async () => {
  const { cursorKey: _firstKey, ...first } = teamFirst;
  const { cursorKey: _secondKey, ...second } = teamSecond;
  const other = {
    ...first,
    projectId: "other" as IssueListEntry["projectId"],
    url: "https://linear.app/other/issue/1",
  };
  const nextCursors = { [team]: "b2" };
  const initial = result({ entries: [first, other], nextCursors });
  const previous = continueIssuePage(
    holdIssuePages([[environment, initial]], new Map()).get(environment)!,
    result({ entries: [second] }),
  );
  const reread = await rereadIssuePage(
    {
      ...previous,
      rereading: result({
        entries: [first],
        errors: [{ projectId: other.projectId, projectTitle: "Other", message: "rate limited" }],
        nextCursors,
      }),
    },
    async () => result({ entries: [second] }),
  );
  expect(reread.entries.map(({ url }) => url)).toEqual([first.url, second.url, other.url]);
});
