import { expect, it } from "@effect/vitest";

import {
  isChangeRequestCloseCommand,
  changeRequestsClosedBy,
  sourceControlDefinitions,
} from "./sourceControlDefinitions.ts";

it.each([
  ["https://github.com/Acme/Web/issues/42", "github", "github.com", "acme/web", "42"],
  [
    "https://gitlab.acme.test/group/sub/web/-/issues/7",
    "gitlab",
    "gitlab.acme.test",
    "group/sub/web",
    "7",
  ],
  ["https://codeberg.org/acme/web/issues/3", "forgejo", "codeberg.org", "acme/web", "3"],
  [
    "https://dev.azure.com/acme/Web%20App/_workitems/edit/9",
    "azure-devops",
    "dev.azure.com",
    "acme/web app",
    "9",
  ],
] as const)("reads %s as an issue on its host", (url, kind, host, scope, key) => {
  const parsed = sourceControlDefinitions.parseIssueUrl(url);
  expect(parsed?.definition.kind).toBe(kind);
  expect(parsed?.link).toEqual({ host, scope, key });
});

it.each(["https://github.com/acme/web/pull/42"])("does not read %s as an issue", (url) => {
  expect(sourceControlDefinitions.parseIssueUrl(url)).toBeNull();
});

it.each([
  [
    "aws --profile personal --region us-east-1 codecommit merge-pull-request-by-three-way --pull-request-id=19",
    [19],
  ],
  [
    "aws codecommit update-pull-request-status --pull-request-id 19 --pull-request-status CLOSED",
    [19],
  ],
  [
    "aws --cli-read-timeout 60 codecommit merge-pull-request-by-three-way --pull-request-id 19",
    [19],
  ],
  [
    'aws --cli-connect-timeout 60 codecommit merge-pull-request-by-squash --pull-request-id="19"',
    [19],
  ],
  [
    'aws --cli-read-timeout 60 codecommit merge-pull-request-by-squash --pull-request-id "$PR_ID"',
    "any",
  ],
  ['gh pr merge 19 --subject "--id=22"', [19]],
  ["gh pr merge 19 --squash", [19]],
  ['/bin/zsh -lc "gh pr merge 19"', [19]],
  ["gh pr close https://github.com/o/r/pull/19 && gh pr merge 20", [19, 20]],
  ["glab mr merge https://gitlab.com/o/r/-/merge_requests/7", [7]],
  ["az repos pr update --id 19 --status completed", [19]],
  ["gh pr merge --squash", "any"],
  [`/bin/zsh -lc "gh pr merge --squash --body \\"Closes #19 because it's done\\""`, "any"],
  [`/bin/bash -lc "gh pr merge --squash --body \\"Closes #19 it's done"'!"'`, "any"],
  [`/bin/bash -lc "gh pr merge --body \\"Fix for \\"19 42"`, [42]],
  [`/bin/zsh -lc "gh pr merge --subject \\"Revert \\\\\\"#19 fix\\\\\\": don't panic\\" 42"`, [42]],
] as const)("%s closes %j", (command, expected) => {
  const closed = changeRequestsClosedBy(command);
  expect(closed === "any" ? closed : [...closed]).toEqual(expected);
});

it.each([
  "gitlab.com/acme/projects/core/repos/web",
  "gitlab.acme.test/acme/projects/core/repos/web",
  "code.acme.test/acme/projects/core/repos/web",
])("keeps the GitLab repository %s below a group named projects", (key) => {
  expect(sourceControlDefinitions.canonicalRepositoryKey(key)).toBe(key);
});

it("ignores CodeCommit updates leaving a pull request open", () => {
  expect(
    isChangeRequestCloseCommand(
      "aws codecommit update-pull-request-status --pull-request-id 7 --pull-request-status OPEN",
    ),
  ).toBe(false);
});
it("matches regional CodeCommit remotes and console links without changing the repository name", () => {
  const host = "git-codecommit.us-east-1.amazonaws.com";
  const remoteUrl = "ssh://key@git-codecommit-fips.us-east-1.amazonaws.com/v1/repos/MyRepo";
  const key = sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl);
  const definition = sourceControlDefinitions.findByRepositoryKey(key)!;
  expect(definition.kind).toBe("aws-codecommit");
  expect(key).toBe(host + "/v1/repos/MyRepo");
  expect(sourceControlDefinitions.repositorySpelling(undefined, "Acme/Web")).toBe("acme/web");
  expect(sourceControlDefinitions.repositorySpelling(host, "MyRepo")).toBe("MyRepo");
  expect(sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl.toLowerCase())).not.toBe(key);
  const input = { host, repository: "v1/repos/MyRepo", remoteUrl };
  const url = definition.changeRequestUrl({ ...input, number: 7 })!;
  expect(url).toContain("/repositories/MyRepo/pull-requests/7/");
  const parsed = definition.parseChangeRequestUrl(new URL(url))!;
  expect(
    sourceControlDefinitions.canonicalRepositoryKey(parsed.host + "/" + parsed.repository),
  ).toBe(key);
  expect(
    definition.isChangeRequestInRepository(
      { canonicalKey: key, locator: { source: "git-remote", remoteName: "origin", remoteUrl } },
      parsed,
    ),
  ).toBe(true);
  expect(
    definition.isChangeRequestInRepository(
      {
        canonicalKey: key.toLowerCase(),
        locator: { source: "git-remote", remoteName: "origin", remoteUrl },
      },
      { ...parsed, repository: "myrepo" },
    ),
  ).toBe(false);
  expect(sourceControlDefinitions.repositoryUrlFromPage(url)).toBe(
    "https://" + host + "/v1/repos/MyRepo",
  );
  expect(definition.commitUrl!({ ...input, sha: "a".repeat(40) })).toContain(
    "/repositories/MyRepo/commit/",
  );
  expect(sourceControlDefinitions.findByRepositoryKey("github.com/acme/web")?.kind).not.toBe(
    "aws-codecommit",
  );
});
