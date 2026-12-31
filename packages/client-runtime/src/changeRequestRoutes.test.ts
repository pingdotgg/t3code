import { describe, expect, it } from "vite-plus/test";

import {
  isSelectedIssueRow,
  sameChangeRequestRoute,
  selectedIssueKeyOf,
} from "./changeRequestRoutes.ts";

describe("sameChangeRequestRoute", () => {
  const pullRequest = {
    environmentId: "env-1",
    projectId: "project-a",
    repository: "acme/app",
    number: 42,
  };
  const issue = {
    environmentId: "env-1",
    projectId: "project-a",
    tracker: "github",
    scope: "acme/app",
    issueKey: "17",
  };

  it("reuses a page only for the same project, host and tracker", () => {
    expect(
      sameChangeRequestRoute(
        "PullRequest",
        { ...pullRequest, title: "Fix it" },
        { ...pullRequest, title: "#42" },
      ),
    ).toBe(true);
    expect(
      sameChangeRequestRoute("PullRequest", pullRequest, {
        ...pullRequest,
        projectId: "project-b",
      }),
    ).toBe(false);
    expect(
      sameChangeRequestRoute("PullRequest", pullRequest, {
        ...pullRequest,
        host: "ghe.example.com",
      }),
    ).toBe(false);
    expect(sameChangeRequestRoute("Issue", issue, { ...issue, tracker: "gitlab" })).toBe(false);
  });
});

describe("isSelectedIssueRow", () => {
  it("marks only the opened issue among rows sharing a scope and key", () => {
    const opened = {
      environmentId: "env-1",
      projectId: "project-a",
      host: "github.com",
      scope: "acme/app",
      key: "17",
    };
    const rows = [
      opened,
      { ...opened, host: "ghe.example.com" },
      { ...opened, projectId: "project-b" },
    ];
    const { key: issueKey, host: _, ...route } = opened;
    const marked = (params: object) =>
      rows.filter((row) => isSelectedIssueRow(selectedIssueKeyOf(params), row));

    expect(marked({ ...route, issueKey, host: "GitHub.com", scope: "Acme/App" })).toEqual([opened]);
    // A link to a public host omits it.
    expect(isSelectedIssueRow(selectedIssueKeyOf({ ...route, issueKey }), opened)).toBe(true);
  });
});
