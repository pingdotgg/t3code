import type { EnvironmentId, IssueListEntry, IssueListResult } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { continueIssuePage, holdIssuePages, loadIssuePage, rereadIssuePage } from "./issueList.ts";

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

it("a late request failure keeps only unread slices and retry finishes the old depth", async () => {
  const page = continueIssuePage(loaded(), result({ entries: [apiThird] }));
  const refreshed = result({ entries: [apiFirst, teamFirst], nextCursors: cursors });
  const reread = await rereadIssuePage({ ...page, rereading: refreshed }, async (asked) =>
    asked[api] === "a2" ? result({ nextCursors: { [api]: "a3" } }) : { failure: "offline" },
  );
  expect(reread.entries.map(({ key }) => key)).toEqual(["api-first", "team-first", "api-third"]);
  const retried = await loadIssuePage(reread, reread.nextCursors, async () =>
    result({ nextCursors: { [api]: "a4" } }),
  );
  expect(retried.entries.map(({ key }) => key)).toEqual(["api-first", "team-first"]);
  expect(retried.nextCursors).toEqual({ [api]: "a4" });
  expect(retried.moreFailure).toBeNull();
});
