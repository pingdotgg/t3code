import {
  resolveDefaultBranchActionDialogCopy,
  type DefaultBranchConfirmableAction,
} from "@t3tools/client-runtime/state/vcs";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { resolveAutoFeatureBranchName } from "@t3tools/shared/git";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useMemo, useState } from "react";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { FitSheet } from "../../../components/ui/FitSheet";
import { SheetIntro } from "../../../components/ui/SheetIntro";
import { useSelectedThreadGitActions } from "../../../state/use-selected-thread-git-actions";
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
    readonly branchName?: string;
    readonly includesCommit?: string;
    readonly commitMessage?: string;
    readonly instructions?: string;
    readonly filePaths?: string;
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
  const [instructions, setInstructions] = useState(params.instructions ?? "");

  // The route only names the action; what the sheet says about it comes from the checkout.
  const confirmAction = CONFIRMABLE_ACTIONS.find((action) => action === params.confirmAction);
  const branchName = gitStatus.data?.refName ?? null;
  const includesCommit =
    (confirmAction === "commit_push" || confirmAction === "commit_push_pr") &&
    (gitStatus.data?.hasWorkingTreeChanges ?? false);
  const pushOnly = !includesCommit && (confirmAction === "push" || confirmAction === "commit_push");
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
      action:
        confirmAction === "commit_push_pr"
          ? "commit_push"
          : confirmAction === "create_pr"
            ? "push"
            : confirmAction,
      expectedBranch: branchName,
      ...(params.commitMessage ? { commitMessage: params.commitMessage } : {}),
      ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
      ...(params.filePaths ? { filePaths: params.filePaths.split(",") } : {}),
    });
  };

  const movePendingActionToFeatureBranch = useCallback(async () => {
    if (!canCreateFeatureBranch || !confirmAction || !copy) return;
    returnToThread({ environmentId, threadId });

    if (includesCommit) {
      await gitActions.onRunSelectedThreadGitAction({
        action: confirmAction,
        featureBranch: true,
        expectedBranch: branchName,
        ...(params.commitMessage ? { commitMessage: params.commitMessage } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        ...(params.filePaths ? { filePaths: params.filePaths.split(",") } : {}),
      });
      return;
    }

    const branches = await gitActions.refreshSelectedThreadBranches();
    if (branches === null) return;
    const newBranchName = resolveAutoFeatureBranchName(branches.map((branch) => branch.name));
    const created = await gitActions.onCreateSelectedThreadBranch(newBranchName);
    if (created === null) return;
    await gitActions.onRunSelectedThreadGitAction({
      action: confirmAction,
      ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
    });
  }, [
    canCreateFeatureBranch,
    confirmAction,
    copy,
    gitActions,
    includesCommit,
    returnToThread,
    instructions,
    params,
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
        description={
          confirmAction === "create_pr" || confirmAction === "commit_push_pr"
            ? gt`Push directly to ${{ branchName }} without creating a ${{ shortLabel: terminology.shortLabel }}, or create a feature branch for the full action.`
            : (copy?.description ?? gt`Choose how to continue.`)
        }
      />

      <View className="gap-3">
        <Text className="text-sm text-foreground-secondary">Additional context (optional)</Text>
        <TextInput
          multiline
          accessibilityLabel="Additional context"
          value={instructions}
          onChangeText={setInstructions}
          maxLength={10_000}
          className="min-h-24 rounded-xl border border-border bg-card p-3 text-foreground"
        />
        <SheetActionButton
          icon="arrow.right.circle"
          label={includesCommit ? gt`Commit & push on current branch` : gt`Push on current branch`}
          disabled={!canWriteSourceControl || !copy}
          onPress={() => void continuePendingAction()}
        />
        <SheetActionButton
          icon="arrow.branch"
          label={pushOnly ? gt`Push on new branch` : gt`Feature branch & continue`}
          disabled={!canCreateFeatureBranch || !copy}
          tone="primary"
          onPress={() => void movePendingActionToFeatureBranch()}
        />
      </View>
    </FitSheet>
  );
}
