import { expect, it } from "vite-plus/test";

import { normalizeGitHubPullRequestRecord } from "./gitHubPullRequests.ts";

// gh before 2.47 names the head repository without its owner, and a fork's checkout needs both.
it("names a fork's head repository from its owner when gh leaves nameWithOwner out", () => {
  expect(
    normalizeGitHubPullRequestRecord({
      number: 642,
      title: "fix: use commit as the default git action without origin",
      url: "https://github.com/ashutoshpw/t2code/pull/642",
      baseRefName: "main",
      headRefName: "fix/git-action-default-without-origin",
      isCrossRepository: true,
      headRepository: { name: "t2code" },
      headRepositoryOwner: { login: "binbandit" },
    }),
  ).toMatchObject({
    headRepositoryNameWithOwner: "binbandit/t2code",
    headRepositoryOwnerLogin: "binbandit",
  });
});

it("reads lowercase closed and merged states", () => {
  const row = (number: number, state: string) => ({
    number,
    title: "PR",
    url: `https://github.com/pingdotgg/codething-mvp/pull/${number}`,
    baseRefName: "main",
    headRefName: "feature/status-lowercase-state",
    state,
  });
  expect(
    [row(16, "closed"), row(17, "merged"), row(18, "open")].map(
      (input) => normalizeGitHubPullRequestRecord(input).state,
    ),
  ).toEqual(["closed", "merged", "open"]);
});
