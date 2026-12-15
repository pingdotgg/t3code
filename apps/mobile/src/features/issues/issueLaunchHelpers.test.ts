import type { ComposerContextRecord } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { issueDraftWorkspaceSelection, issueThreadCreationFields } from "./issueLaunchHelpers";

const issue = {
  issueId: "ATT-612",
  identifier: "ATT-612",
  title: "Add retry",
  url: "https://linear.app/acme/issue/ATT-612",
  tracker: "linear",
  host: "linear.app",
  scope: "ATT",
  projectId: "project-1",
  branchName: "ada/att-612-add-retry",
};
const chip = { kind: "linear-issue", issueId: "ATT-612" } as ComposerContextRecord;
const other = { kind: "mention", path: "src/index.ts" } as ComposerContextRecord;

describe("issue launch helpers", () => {
  it("starts a worktree off the project's base and a local task on the current checkout", () => {
    expect(
      issueDraftWorkspaceSelection({ envMode: "worktree", branch: null, worktreePath: null }),
    ).toEqual({ mode: "worktree", branch: null, worktreePath: null });
    expect(
      issueDraftWorkspaceSelection({ envMode: "local", branch: null, worktreePath: null }),
    ).toEqual({ mode: "local", branch: null, worktreePath: null, followsCurrentCheckout: true });
  });

  it("links and branches a new task only while its issue chip is attached", () => {
    const attached = { launchIssue: issue, context: { version: 1 as const, records: [chip] } };
    expect(issueThreadCreationFields(attached, "worktree")).toEqual({
      launchIssue: issue,
      worktreeBranchName: "ada/att-612-add-retry",
    });
    expect(issueThreadCreationFields(attached, "local")).toEqual({ launchIssue: issue });
    expect(
      issueThreadCreationFields(
        { launchIssue: { ...issue, branchName: "" }, context: attached.context },
        "worktree",
      ),
    ).toEqual({ launchIssue: { ...issue, branchName: "" } });
    expect(
      issueThreadCreationFields(
        { launchIssue: issue, context: { version: 1, records: [other] } },
        "worktree",
      ),
    ).toEqual({});
  });
});
