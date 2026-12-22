import { assert, it } from "@effect/vitest";

import { askAboutPullRequestHandoff } from "./pullRequestHandoff.ts";

const pullRequest = {
  number: 142,
  title: "Fix the sidebar",
  url: "https://github.com/pingdotgg/t3code/pull/142",
  headBranch: "fix/sidebar",
  baseBranch: "main",
  state: "open",
  isDraft: false,
} as const;

it("a long field is cut on a whole flag, not half of one, as apps/web (#56048)", () => {
  const title = `${"a".repeat(995)}🇺🇸${"b".repeat(10)}`;
  const text = askAboutPullRequestHandoff({ ...pullRequest, title }).reviewComments[0]?.text ?? "";
  assert.include(text, `titled \`${"a".repeat(995)}...\``);
  assert.notInclude(text, "🇺...");
});
