import { describe, expect, it } from "vite-plus/test";

import { sameChangeRequestRoute, selectedIssueRow } from "./changeRequestRoutes.ts";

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

describe("selectedIssueRow", () => {
  const row = {
    environmentId: "env-1",
    projectId: "project-a",
    host: "github.com",
    scope: "acme/app",
    key: "17",
    url: "https://github.com/acme/app/issues/17",
  };
  const { key: issueKey, host: _, url: __, ...identity } = row;
  const opened = { ...identity, issueKey };

  it("picks only the opened issue among rows sharing a scope and key", () => {
    const enterprise = { ...row, host: "ghe.example.com" };
    const otherProject = { ...row, projectId: "project-b" };
    const rows = [otherProject, enterprise, row];
    expect(selectedIssueRow({ ...opened, host: "GitHub.com", scope: "Acme/App" }, rows)).toBe(row);
    expect(selectedIssueRow({ ...opened, host: "github.com" }, [enterprise])).toBeNull();
    // A link to a public host omits it.
    expect(selectedIssueRow(opened, [row])).toBe(row);
  });

  it("follows the issue when the server lists it through another project", () => {
    const fromB = { ...opened, projectId: "project-b", host: row.host };
    expect(selectedIssueRow({ ...fromB, url: `${row.url}#issuecomment-1` }, [row])).toBe(row);
    // Another account's issue with the same team and key is not the open one.
    const url = "https://linear.app/staging/issue/ENG-1";
    expect(selectedIssueRow({ ...fromB, initialSummary: { url } }, [row])).toBeNull();
  });
});
