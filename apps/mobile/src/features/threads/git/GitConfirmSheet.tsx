import {
  resolveDefaultBranchActionDialogCopy,
  type DefaultBranchConfirmableAction,
  type GitActionRequestInput,
} from "@t3tools/client-runtime/state/vcs";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { resolveAutoFeatureBranchName } from "@t3tools/shared/git";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useMemo } from "react";
import { View } from "react-native";

import { SheetHeader } from "../../../components/ui/SheetHeader";
import { FitSheet } from "../../../components/ui/FitSheet";
import { SheetIntro } from "../../../components/ui/SheetIntro";
import {
  useSelectedThreadGitActions,
  withChosenPushRemote,
} from "../../../state/use-selected-thread-git-actions";
import { useSelectedThreadWorktree } from "../../../state/use-selected-thread-worktree";
import { useThreadSelection } from "../../../state/use-thread-selection";
import { useEnvironmentQuery } from "../../../state/query";
import {
  gitRepositoryTargetFromRoute,
  type GitRepositoryRouteParams,
} from "../../../state/thread-git-target";
import { vcsEnvironment } from "../../../state/vcs";
import { useReturnToThread } from "../thread-inspector-navigation";
import { SheetActionButton } from "./gitSheetComponents";

type GitConfirmSheetProps = StaticScreenProps<
  {
    readonly environmentId: string;
    readonly threadId: string;
    readonly confirmAction?: string;
  } & GitRepositoryRouteParams
>;

const CONFIRMABLE_ACTIONS: ReadonlyArray<DefaultBranchConfirmableAction> = [
  "push",
  "create_pr",
  "commit_push",
  "commit_push_pr",
];

export function GitConfirmSheet(props: GitConfirmSheetProps) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const returnToThread = useReturnToThread();
  const repository = gitRepositoryTargetFromRoute(props.route.params);
  const gitActions = useSelectedThreadGitActions(repository);
  const { canWriteSourceControl, canCreateFeatureBranch } = gitActions;
  const { selectedThread, selectedThreadProject } = useThreadSelection();
  const threadWorktree = useSelectedThreadWorktree();
  const selectedThreadCwd = repository?.cwd ?? threadWorktree.selectedThreadCwd;
  // The Git controls that opened this sheet already hold the checkout's status subscription.
  const gitStatus = useEnvironmentQuery(
    selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );
  const terminology = sourceControlClients.get(
    repository === undefined
      ? selectedThreadProject?.repositoryIdentity?.provider
      : gitStatus.data?.sourceControlProvider?.kind,
  ).changeRequest;

  const params = props.route.params;

  // The route only names the action; what the sheet says about it comes from the checkout.
  const confirmAction = CONFIRMABLE_ACTIONS.find((action) => action === params.confirmAction);
  const branchName = gitStatus.data?.refName ?? null;
  const includesCommit = confirmAction === "commit_push" || confirmAction === "commit_push_pr";
  const environmentId = params.environmentId ?? "";
  const threadId = params.threadId ?? "";

  const copy = useMemo(
    () =>
      confirmAction && branchName
        ? resolveDefaultBranchActionDialogCopy(
            {
              action: confirmAction,
              branchName,
              includesCommit,
              terminology,
            },
            messages,
          )
        : null,
    [branchName, confirmAction, includesCommit, messages, terminology],
  );

  const continuePendingAction = async () => {
    if (!canWriteSourceControl || !confirmAction || !copy || !branchName) return;
    returnToThread({ environmentId, threadId });
    await gitActions.onRunSelectedThreadGitAction({
      action: confirmAction,
      expectedBranch: branchName,
    });
  };

  const movePendingActionToFeatureBranch = useCallback(async () => {
    if (!canCreateFeatureBranch || !confirmAction || !copy || !branchName) return;
    // Asked before the branch exists, so cancelling leaves the checkout as it was. The server
    // then refuses if the checkout left the confirmed branch while the question was open.
    const chosen = await withChosenPushRemote<GitActionRequestInput>(
      { action: confirmAction, featureBranch: true, expectedBranch: branchName },
      gitStatus.data,
    );
    if (chosen === null) return;
    returnToThread({ environmentId, threadId });

    if (includesCommit) {
      await gitActions.onRunSelectedThreadGitAction(chosen);
      return;
    }

    const branches = await gitActions.refreshSelectedThreadBranches();
    if (branches === null) return;
    const newBranchName = resolveAutoFeatureBranchName(branches.map((branch) => branch.name));
    const created = await gitActions.onCreateSelectedThreadBranch(newBranchName, branchName);
    if (created === null) return;
    await gitActions.onRunSelectedThreadGitAction({
      action: confirmAction,
      // The status this sheet read still describes the branch the new one was cut from.
      ...(chosen.pushRemote
        ? { pushRemote: chosen.pushRemote, expectedBranch: newBranchName }
        : {}),
    });
  }, [
    branchName,
    canCreateFeatureBranch,
    confirmAction,
    copy,
    gitActions,
    gitStatus.data,
    includesCommit,
    returnToThread,
    environmentId,
    threadId,
  ]);

  return (
    <FitSheet
      header={<SheetHeader title={gt`Confirm action`} onClose={() => navigation.goBack()} />}
      showsVerticalScrollIndicator={false}
    >
      <SheetIntro
        eyebrow={gt({ context: "eyebrow label above a confirmation title" })`Confirm`}
        title={copy?.title ?? gt`Run action on default branch?`}
        description={copy?.description ?? gt`Choose how to continue.`}
      />

      <View className="gap-3">
        <SheetActionButton
          icon="arrow.right.circle"
          label={copy?.continueLabel ?? gt`Continue`}
          disabled={!canWriteSourceControl || !copy}
          onPress={() => void continuePendingAction()}
        />
        <SheetActionButton
          icon="arrow.branch"
          label={gt`Feature branch & continue`}
          disabled={!canCreateFeatureBranch || !copy}
          tone="primary"
          onPress={() => void movePendingActionToFeatureBranch()}
        />
      </View>
    </FitSheet>
  );
}
