import { describe, expect, it } from "vite-plus/test";

import {
  activeWorkflowPaneTab,
  closeWorkflowPaneTab,
  openWorkflowPaneTab,
  type WorkflowPaneState,
} from "./workflowPane.logic";

const issue = { kind: "issue", key: "i412" };
const pullRequest = { kind: "pullRequest", key: "p418" };
const transcript = { thread: "workflow:ab", env: "env-2" };

describe("the pane beside a run", () => {
  it("opens a tab once, shows it, and closing one shows the tab beside it", () => {
    let state: WorkflowPaneState = {};
    state = openWorkflowPaneTab(state, issue);
    state = openWorkflowPaneTab(state, pullRequest);
    state = openWorkflowPaneTab(state, transcript);
    expect(state).toEqual({ pane: [issue, pullRequest, transcript] });
    state = openWorkflowPaneTab(state, { ...issue });
    expect(state).toEqual({ pane: [issue, pullRequest, transcript], tab: 0 });
    state = closeWorkflowPaneTab(state, 0);
    expect(activeWorkflowPaneTab(state)).toEqual(pullRequest);
    // Closing one that does not show leaves the one that does.
    state = closeWorkflowPaneTab(state, 1);
    expect(state).toEqual({ pane: [pullRequest] });
    expect(closeWorkflowPaneTab(state, 0)).toEqual({});
  });
});
