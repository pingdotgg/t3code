import {
  attachedLaunchIssue,
  type IssueChatLaunchPlan,
} from "@t3tools/client-runtime/issue-launch";

import type {
  ComposerDraft,
  ComposerDraftWorkspaceSelection,
} from "../../state/use-composer-drafts";

export function issueDraftWorkspaceSelection(
  workspace: IssueChatLaunchPlan["workspace"],
): ComposerDraftWorkspaceSelection {
  return workspace.envMode === "worktree"
    ? { mode: "worktree", branch: workspace.branch, worktreePath: null }
    : { mode: "local", branch: null, worktreePath: null, followsCurrentCheckout: true };
}

/**
 * What a new task sent from a draft carries for its issue: the issue to link and the worktree
 * branch the tracker names. Nothing once the issue's chip is removed.
 */
export function issueThreadCreationFields(
  draft: Pick<ComposerDraft, "launchIssue" | "context">,
  workspaceMode: ComposerDraftWorkspaceSelection["mode"],
) {
  const launchIssue = attachedLaunchIssue(draft.launchIssue, draft.context?.records ?? []);
  if (launchIssue === null) return {};
  return {
    launchIssue,
    ...(workspaceMode === "worktree" && launchIssue.branchName.length > 0
      ? { worktreeBranchName: launchIssue.branchName }
      : {}),
  };
}
