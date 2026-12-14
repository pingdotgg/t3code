import { vcsActionLabelText } from "@t3tools/client-runtime/state/vcs";
import { useMessages } from "gt-react-native";
import { useMemo } from "react";

import { dedupeRemoteBranchesWithLocalMatches } from "@t3tools/shared/git";

import { useBranches } from "./queries";
import { useEnvironmentQuery } from "./query";
import { sourceControlEnvironment } from "./sourceControl";
import { useVcsActionState } from "./use-vcs-action-state";
import { worktreePromotionActionId, type GitRepositoryTarget } from "./thread-git-target";
import { useThreadSelection } from "./use-thread-selection";
import { useSelectedThreadWorktree } from "./use-selected-thread-worktree";

/** Git state for the selected thread's own folder, or for `repository` when given. */
export function useSelectedThreadGitState(repository?: GitRepositoryTarget) {
  const messages = useMessages();
  const { selectedThread, selectedThreadProject } = useThreadSelection();
  const threadWorktree = useSelectedThreadWorktree();
  const selectedThreadCwd = repository?.cwd ?? threadWorktree.selectedThreadCwd;

  // Promotion stays on the project root while setup runs in the newly bound worktree.
  const rootTarget = {
    environmentId: selectedThread?.environmentId ?? null,
    cwd: repository === undefined ? (selectedThreadProject?.workspaceRoot ?? null) : null,
  };
  const rootAction = useVcsActionState(rootTarget);
  const gitActionTarget =
    selectedThread !== null &&
    rootAction.isRunning &&
    rootAction.actionId === worktreePromotionActionId(selectedThread.id)
      ? rootTarget
      : { environmentId: selectedThread?.environmentId ?? null, cwd: selectedThreadCwd };
  const gitActionState = useVcsActionState(gitActionTarget);
  const sourceControlDiscovery = useEnvironmentQuery(
    selectedThread === null
      ? null
      : sourceControlEnvironment.discovery({
          environmentId: selectedThread.environmentId,
          input: {},
        }),
  );

  const selectedThreadBranchTarget = {
    environmentId: selectedThread?.environmentId ?? null,
    cwd: selectedThreadCwd,
    query: null,
  };
  const selectedThreadBranchState = useBranches(selectedThreadBranchTarget);
  const selectedThreadBranches = useMemo(
    () =>
      dedupeRemoteBranchesWithLocalMatches(selectedThreadBranchState.data?.refs ?? []).filter(
        (branch) => !branch.isRemote,
      ),
    [selectedThreadBranchState.data?.refs],
  );

  return {
    gitActionTarget,
    gitOperationLabel: vcsActionLabelText(gitActionState, messages),
    sourceControlDiscovery,
    selectedThreadBranches,
  };
}
