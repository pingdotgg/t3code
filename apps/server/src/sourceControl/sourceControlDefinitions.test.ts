import { expect, it } from "@effect/vitest";

import {
  changeRequestsClosedBy,
  isChangeRequestEditCommand,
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

it.each([
  ["gh pr edit 19 --body-file body.md", true],
  ['/bin/zsh -lc "gh pr comment 19 --body done"', true],
  ["glab mr update 7 --title Fix", true],
  ["glab mr comment 7 -m done", true],
  ["az repos pr update --id 19 --description Fix", true],
  ["tea pr edit 3 --title Fix", true],
  ["tea comment 3 done", true],
  ["fj pr comment 3 done", true],
  ["gt pr edit 3 --title Fix", true],
  ["cafe pr undraft 4", true],
  ["cafe pr comment-edit 8 --body Fix", true],
  ["origin pr edit 13 -t Fix", true],
  ["src pr ready 5", true],
  ["gh pr view 19 --json body", false],
  ["glab mr view 7", false],
  ["glab mr note list 7", false],
  ["az repos pr show --id 19", false],
  ["tea pr review-comments 3", false],
  ["tea comments list 3", false],
  ["cafe pr comments 4", false],
  ["cafe pr review-view 8", false],
  ["origin pr reviewer list", false],
] as const)("reads %s as a change request edit: %s", (command, edits) => {
  expect(isChangeRequestEditCommand(command)).toBe(edits);
});
