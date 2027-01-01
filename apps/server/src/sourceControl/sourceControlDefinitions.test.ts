import { expect, it } from "@effect/vitest";

import {
  changeRequestsClosedBy,
  isChangeRequestCloseCommand,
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
  ["gh pr merge 4880 --auto --squash", undefined],
  ["gh pr merge --auto --squash", undefined],
  ["gh pr merge 4880 --auto=true --squash", undefined],
  ['gh pr merge 4880 "--auto"', undefined],
  [`/bin/zsh -lc "gh pr merge 4880 --auto=\\"true\\" --squash"`, undefined],
  ['cd repo && /bin/zsh -lc "gh pr merge 4880 --auto --squash"', undefined],
  ['gh pr merge 4880 --body "Fix A & B; C" --auto', undefined],
  ["gh pr merge 4880 --disable-auto", undefined],
  ["gh pr merge 4880 --auto=false --squash", [4880]],
  ["gh pr merge 4880 --disable-auto=false --squash", [4880]],
  ['gh pr merge 4880 --body "--auto"', [4880]],
  ["gh pr merge 4880 -- --auto", [4880]],
  ["gh pr merge 4880 # --auto", [4880]],
  ['cd repo && /bin/zsh -lc "gh pr merge 4880" && echo "use --auto"', [4880]],
  ["gh pr merge 4880 --auto && gh pr close 4881", [4881]],
  ["gh pr merge 4880 --auto && gh pr merge --squash", "any"],
  ["gh pr merge 4880 --auto && gh pr merge 4881 --auto", undefined],
  ["glab mr merge --auto-merge", undefined],
  ["glab mr merge 7 --auto-merge", undefined],
  ["glab mr merge 7 --auto-merge=true", undefined],
  ["glab mr accept 7 --when-pipeline-succeeds", undefined],
  ["glab mr merge 7 -a", undefined],
  ["glab mr merge 7 -ay", undefined],
  ["glab mr merge 7 --auto-merge=false", [7]],
  ["glab mr merge 7 --when-pipeline-succeeds=false", [7]],
  ["glab mr merge 7 -a=false", [7]],
  ['glab mr merge 7 -m "-a"', [7]],
  ["glab mr merge 7 -mauto", [7]],
  ["glab mr merge 7 -Rgitlab.com/acme/web", [7]],
  ["glab mr close 7 -a", [7]],
  ["az repos pr update --id 19 --status completed --auto-complete true", undefined],
  ["az repos pr update --id 19 --auto-complete true --status completed", undefined],
  ["az repos pr update --id 19 --status completed --auto-complete=true", undefined],
  ["az repos pr update --id 19 --status completed --auto-complete", undefined],
  ["az repos pr update --id 19 --auto-complete true", undefined],
  ["az repos pr update --id 19 --status completed --auto-complete false", [19]],
  ["az repos pr update --id 19 --status completed --auto-complete=false", [19]],
  ['az repos pr update --id 19 --status completed --description "--auto-complete"', [19]],
  ['gh pr merge 4880 -b"Fix bug" --auto', undefined],
  ["gh pr merge 4880 -b'Fix bug' --auto", undefined],
  ['gh pr merge 4880 -b "--auto"', [4880]],
  ["gh pr merge 4880 -Rowner/repo --auto", undefined],
  ["gh pr merge 4880 -s=b --auto", undefined],
  ['gh pr merge 4880 --"auto"', undefined],
  [`gh pr merge 4880 --auto="fa"'lse'`, [4880]],
  ['gh pr merge 4880 -b \\\n "--auto"', [4880]],
  ["gh pr close 4880 --auto", [4880]],
  ['gh pr merge 4880 --subject "Fix gh pr merge bug" --auto', undefined],
  ['gh pr merge 4880 --body "Follow-up to gh pr close 4870" --auto', undefined],
  ['gh pr merge 4880 --body "Fixes glab mr merge 7" --auto', undefined],
  ['cd repo && /bin/zsh -lc "gh pr merge 4880 --body \\"Fix A & B\\" --auto"', undefined],
  ['echo "a\\"b" && gh pr merge 4880 --body "x" --auto', undefined],
  [`#4880 don't\ngh pr merge 4880 --body "it's" --auto`, undefined],
  ["(cd repo && gh pr merge 4880 --auto)", undefined],
  ["(cd repo && gh pr merge --auto)", undefined],
  ["(gh pr merge 4880 --auto) && gh pr close 4881", [4881]],
  ["out=$(gh pr merge 4880 --auto)", undefined],
  ["out=`gh pr merge 4880 --auto`", undefined],
  ["(cd repo && gh pr merge 4880 --match-head-commit $(git rev-parse HEAD) --auto)", undefined],
  ["gh pr merge 4880 2>&1 --auto", undefined],
  ["gh pr merge 4880 &>/dev/null --auto", undefined],
  ["gh pr merge 4880 --auto>/tmp/out", undefined],
  ["gh pr merge --squash 2>&1", "any"],
  ["gh pr merge 4880 --auto # not gh pr close 4881", undefined],
  ["gh pr merge 4880 --auto # not gh pr close 4881\ngh pr close 4882", [4882]],
  ['glab mr merge 7 -m"Merge MR" -a', undefined],
  ['glab mr merge 7 -am"msg" --auto-merge=false', [7]],
  ['glab mr merge 7 --message "--auto-merge"', [7]],
  ["glab mr merge 7 -mfoo -a", undefined],
  ["glab mr merge 7 -y=a", [7]],
  ["(cd repo && glab mr merge 7 --auto-merge)", undefined],
  ["(az repos pr update --id 19 --status completed --auto-complete false)", [19]],
  ['az repos pr update --id 19 --status completed -d "--auto-complete"', [19]],
  [
    'az repos pr update --id 19 --status completed --bypass-policy true --bypass-policy-reason "--auto-complete"',
    [19],
  ],
  ["az repos pr update --id 19 --status abandoned --auto-complete true", [19]],
] as const)("%s closes %j", (command, expected) => {
  const closed = changeRequestsClosedBy(command);
  expect(closed === undefined || closed === "any" ? closed : [...closed]).toEqual(expected);
});

it.each([
  "gh pr merge 4880 --auto --squash",
  "gh pr merge --auto --squash",
  "glab mr merge 7 --auto-merge",
])("still treats %s as a close command for snapshot sync", (command) => {
  expect(isChangeRequestCloseCommand(command)).toBe(true);
});

it.each([
  "gitlab.com/acme/projects/core/repos/web",
  "gitlab.acme.test/acme/projects/core/repos/web",
  "code.acme.test/acme/projects/core/repos/web",
])("keeps the GitLab repository %s below a group named projects", (key) => {
  expect(sourceControlDefinitions.canonicalRepositoryKey(key)).toBe(key);
});
