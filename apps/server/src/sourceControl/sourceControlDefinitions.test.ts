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
  ['gh pr merge --squash --body "Line 1\nLine 2" 42', [42]],
  ["gh pr merge --squash --body $'it\\'s; line 1\nline 2' 42", [42]],
  ["gh pr merge --squash --body=$'it\\'s; fine' 42", [42]],
  ["gh pr merge \\\n  --squash \\\n  42", [42]],
  ["gh pr merge 1\\\n9", [19]],
  ["gh pr merge 4$'2'", [42]],
  [`/bin/zsh -lc "gh pr merge --squash --body \\"Fix A; fix B\\" 42"`, [42]],
  [`cd x && /bin/zsh -lc "gh pr merge --squash --body \\"Fix A; fix B\\" 42" > "merge.log"`, [42]],
  [`cd x && /bin/bash -lc "gh pr merge --body \\"it's done\\""'!'" 42" > "merge.log"`, [42]],
  [`cd . && /bin/bash -c "gh pr merge --body "'fix'" 42"`, [42]],
  [`cd . && bash --norc -c "gh pr merge 42"`, [42]],
  [`cd . && bash -c >log "gh pr merge 42"`, [42]],
  [`cd . && bash -c "gh pr merge 42" "gh pr merge 123"`, [42]],
  [`echo "foo && bash -c" "gh pr merge 123" && gh pr merge 42`, [42]],
  [`cd x && /bin/zsh -lc "gh pr merge --squash" && echo "x 99"`, "any"],
  ["gh pr merge --subject 2026$'-release' 42", [42]],
  ["gh pr merge --body $'https://github.com/o/r/pull/19' 42", [42]],
  ["gh pr merge -m 42", [42]],
  ['gh pr merge --body "gh pr merge 123" 42', [42]],
  [`cd x && /bin/zsh -lc "gh pr merge --body \\"gh pr merge 123\\" 42" > "merge.log"`, [42]],
  ['gh pr close -c "gh pr merge 123" 42', [42]],
  ["gh pr merge --body >log 19 42", [42]],
  ['glab mr merge -m "19" 7', [7]],
  ['gh pr merge --body "a;b" > 42', "any"],
  ["gh pr merge > 42 19", [19]],
  ["gh pr merge --squash 2>&1", "any"],
  ["gh pr merge 2>&1 19", [19]],
  ["gh pr merge --squash &> 42", "any"],
  ['gh pr merge --body "Fix A; fix B"; echo 99', "any"],
  ["gh pr merge --squash&&echo 99", "any"],
  ["gh pr merge 19&&gh pr merge 20", [19, 20]],
  ["# don't touch\ngh pr merge 42", [42]],
  [`# don't touch\nbash -c "gh pr merge 42"`, [42]],
  ['echo "gh pr merge 42"', []],
  ['echo -c "gh pr merge 42"', []],
  ["# gh pr merge 42", []],
  ["# gh pr merge 42\ngh pr merge 7", [7]],
  ['result="$(gh pr merge 42)"', [42]],
  ['result="`gh pr merge 42`"', [42]],
  ["cat <<'EOF'\ngh pr merge 42\nEOF", []],
  ["cat <<'EOF'\ndon't\nEOF\ngh pr merge 7", [7]],
  [`cd . && command bash -c "gh pr merge 42"`, [42]],
  ['az repos pr update --description "Line 1\nLine 2" --id 19 --status completed', [19]],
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
