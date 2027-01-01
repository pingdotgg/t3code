import { expect, it } from "@effect/vitest";

import {
  changeRequestsClosedBy,
  mayChangeChangeRequest,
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

it("keeps ended pull requests only after turns that left their host alone", () => {
  const command = (input: string) => mayChangeChangeRequest({ type: "command_execution", input });
  for (const input of [
    "gh pr edit 7 --body New",
    "gh --repo acme/web pr edit 7 --body New",
    `/bin/zsh -lc "cd web && gh pr reopen 7"`,
    "gh api -X PATCH repos/acme/web/pulls/7 -f body=New",
    "glab mr update 7 --description New",
    "az repos pr update --id 7 --description New",
    "curl -X PUT https://api.bitbucket.org/2.0/repositories/acme/web/pullrequests/7 -d @body.json",
  ]) {
    expect(command(input), input).toBe(true);
  }
  for (const input of [
    "vp test run",
    "git push origin main",
    "gh pr view 7",
    "gh -R acme/web pr view 7",
    "gh pr checks 7",
  ]) {
    expect(command(input), input).toBe(false);
  }
  const tool = (toolName: string, input: unknown = {}) =>
    mayChangeChangeRequest({ type: "dynamic_tool", toolName, input });
  expect(tool("mcp__github__update_pull_request")).toBe(true);
  expect(tool("shell", { command: "gh pr edit 7 --title New" })).toBe(true);
  expect(tool("mcp__t3-code__pull_request_update")).toBe(false);
});
