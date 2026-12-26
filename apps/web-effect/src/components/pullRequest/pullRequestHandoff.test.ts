import { assert, it } from "@effect/vitest";

import { addSelectionToAgentHandoff, askAboutPullRequestHandoff } from "./pullRequestHandoff.ts";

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

it("a long request about selected lines reaches the agent whole, as apps/web (#65163)", () => {
  const request = `what is this for? ${"x".repeat(1_000)}`;
  const comment = {
    id: "comment-1",
    sectionId: "src/app.ts",
    sectionTitle: "src/app.ts",
    filePath: "src/app.ts",
    startIndex: 1,
    endIndex: 2,
    rangeLabel: "Lines 1-2",
    text: request,
    diff: "+const a = 1;",
  };
  assert.strictEqual(
    addSelectionToAgentHandoff({ ...pullRequest, comment, request }).prompt,
    request,
  );
});
