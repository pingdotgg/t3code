import { expect, it } from "@effect/vitest";

import { changeRequestsClosedBy, sourceControlDefinitions } from "./sourceControlDefinitions.ts";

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
  ['gh pr merge --squash --subject "Auth & billing" --body="a; b | c" 42', [42]],
  ['gh pr merge --body "https://github.com/o/r/pull/19\nLine 2" 42 && echo 99', [42]],
  ["gh pr merge --squash --body $'it\\'s; fine' 42", [42]],
  ["gh pr merge --squash --body=$'a; b' 42", [42]],
  ['gh pr merge --subject "a; b" --body "https://github.com/o/r/pull/19"', "any"],
  ['gh pr merge --subject "a; b" --body "https://github.com/o/r/pull/19" 42', [42]],
  [`cd x && /bin/zsh -lc "gh pr merge --body \\"Fix A; fix B\\" 42" > "merge.log"`, [42]],
  ['gh pr close -c "dup; see 42" 19', [19]],
  [`bash.exe -lc "gh pr merge --squash --subject \\"Release 19 notes\\" 42"`, [42]],
  ["gh pr merge \\\n  --squash \\\n  42", [42]],
  ["gh pr merge 42;gh pr view 19", [42]],
  [`cd x && /bin/zsh -lc "gh pr merge --squash" && echo "x 99"`, "any"],
  [`cd x && /bin/zsh -lc "gh pr merge --squash " && echo "x 99"`, "any"],
  ['gh pr merge --squash --body "$(gh pr close 19 --comment superseded)" 42', [42, 19]],
  ['gh pr merge --squash -t"Fix login" 42', [42]],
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
