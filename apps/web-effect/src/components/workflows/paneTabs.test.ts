import { assert, it } from "@effect/vitest";

import { activeWorkflowPaneTab, workflowPaneFromSearch } from "./paneTabs.ts";

const issue = { kind: "issue", key: "github:acme/app#7" };
const pullRequest = { kind: "pullRequest", key: "github:acme/app#9" };
const transcript = { thread: "thread-1" };

// A link's selected tab stays selected when tabs before it are dropped.
it("keeps the selected tab of a Workflows link", () => {
  for (const [pane, tab, expected] of [
    [[issue, issue, pullRequest, transcript], 2, pullRequest],
    [[issue, issue, pullRequest], 1, issue],
    [[{ thread: " " }, issue, pullRequest], 0, pullRequest],
  ] as const) {
    const state = workflowPaneFromSearch({ pane: JSON.stringify(pane), tab: String(tab) });
    assert.deepStrictEqual(activeWorkflowPaneTab(state), expected);
  }
});
