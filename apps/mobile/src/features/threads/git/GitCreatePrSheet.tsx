import { PULL_REQUEST_CHANGE_BATCH_LIMIT, type PullRequestLabel } from "@t3tools/contracts";
import { requiresDefaultBranchConfirmation } from "@t3tools/client-runtime/state/vcs";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { FitSheet } from "../../../components/ui/FitSheet";
import { SelectionRow } from "../../../components/ui/SelectionRow";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { composerPullRequests } from "../../../state/pull-requests";
import { useEnvironmentQuery } from "../../../state/query";
import {
  gitRepositoryRouteParams,
  gitRepositoryTargetFromRoute,
  type GitRepositoryRouteParams,
} from "../../../state/thread-git-target";
import { useSelectedThreadGitActions } from "../../../state/use-selected-thread-git-actions";
import { useSelectedThreadGitState } from "../../../state/use-selected-thread-git-state";
import { useSelectedThreadWorktree } from "../../../state/use-selected-thread-worktree";
import { useThreadSelection } from "../../../state/use-thread-selection";
import { vcsEnvironment } from "../../../state/vcs";
import { PullRequestLabelDot } from "../../pull-requests/PullRequestLabelDot";
import { pullRequestLabelColor } from "../../pull-requests/pullRequestList";
import { useReturnToThread } from "../thread-inspector-navigation";

type GitCreatePrAction = "create_pr" | "commit_push_pr";

type GitCreatePrSheetProps = StaticScreenProps<
  {
    readonly environmentId: string;
    readonly threadId: string;
    readonly action?: GitCreatePrAction;
  } & GitRepositoryRouteParams
>;

export function GitCreatePrSheet(props: GitCreatePrSheetProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const returnToThread = useReturnToThread();
  const { environmentId, threadId } = props.route.params;
  const action: GitCreatePrAction =
    props.route.params.action === "commit_push_pr" ? "commit_push_pr" : "create_pr";
  const repository = gitRepositoryTargetFromRoute(props.route.params);
  const { selectedThread, selectedThreadProject } = useThreadSelection();
  const threadWorktree = useSelectedThreadWorktree();
  const cwd = repository?.cwd ?? threadWorktree.selectedThreadCwd;
  const gitState = useSelectedThreadGitState(repository);
  const gitActions = useSelectedThreadGitActions(repository);

  const gitStatus = useEnvironmentQuery(
    selectedThread !== null && cwd !== null
      ? vcsEnvironment.status({ environmentId: selectedThread.environmentId, input: { cwd } })
      : null,
  ).data;
  const labelsQuery = useEnvironmentQuery(
    selectedThread !== null && selectedThreadProject !== null && cwd !== null
      ? composerPullRequests.filterOptions({
          environmentId: selectedThread.environmentId,
          input: { kind: "labels", projectId: selectedThreadProject.id, repositoryCwd: cwd },
        })
      : null,
  );
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ReadonlyArray<PullRequestLabel>>([]);
  const needle = query.trim().toLowerCase();
  const candidates = (labelsQuery.data?.labels ?? []).filter((label) =>
    `${label.name} ${label.description ?? ""}`.toLowerCase().includes(needle),
  );
  const isSelected = (name: string) => selected.some((label) => label.name === name);
  const atLimit = selected.length >= PULL_REQUEST_CHANGE_BATCH_LIMIT;

  const shortLabel = sourceControlClients.get(gitStatus?.sourceControlProvider?.kind).changeRequest
    .shortLabel;
  const needsPush = !gitStatus?.hasUpstream || (gitStatus?.aheadCount ?? 0) > 0;
  const submitLabel =
    action === "commit_push_pr"
      ? gt("Commit, push & {shortLabel}", { shortLabel })
      : needsPush
        ? gt("Push & create {shortLabel}", { shortLabel })
        : gt("Create {shortLabel}", { shortLabel });
  const canSubmit = gitActions.canWriteSourceControl && gitState.gitOperationLabel === null;

  const handleSubmit = async () => {
    const labels = selected.map((label) => label.name);
    const withLabels = labels.length > 0 ? { labels } : {};
    if (
      gitStatus?.refName &&
      requiresDefaultBranchConfirmation(action, gitStatus.isDefaultRef ?? false)
    ) {
      navigation.navigate("GitConfirm", {
        environmentId,
        threadId,
        ...gitRepositoryRouteParams(repository),
        confirmAction: action,
        ...withLabels,
      });
      return;
    }
    returnToThread({ environmentId, threadId });
    await gitActions.onRunSelectedThreadGitAction({ action, ...withLabels });
  };

  return (
    <FitSheet
      header={
        <SheetHeader
          title={gt("Labels", { $context: "pull request labels sheet title" })}
          subtitle={[repository?.name, gitStatus?.refName].filter(Boolean).join(" · ")}
          onCancel={() => navigation.goBack()}
          accessibilityLabel={gt("Cancel")}
        />
      }
      footer={
        <Button
          label={submitLabel}
          tone="primary"
          fullWidth
          disabled={!canSubmit}
          onPress={() => void handleSubmit()}
        />
      }
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerClassName="px-4 pt-4 pb-4 gap-3"
    >
      <TextInput
        accessibilityLabel={gt("Search labels")}
        value={query}
        onChangeText={setQuery}
        placeholder={gt("Search labels")}
        returnKeyType="search"
        className="rounded-xl bg-subtle px-4 py-2.5 text-base"
      />
      {labelsQuery.isPending && labelsQuery.data === null ? (
        <AppActivityIndicator className="my-4" />
      ) : labelsQuery.data === null && labelsQuery.error !== null ? (
        <Text className="py-2 text-xs text-foreground-muted">
          {gt("Couldn't load labels")}: {labelsQuery.error}
        </Text>
      ) : candidates.length === 0 ? (
        <Text className="py-2 text-sm text-foreground-muted">
          {needle ? gt("No matching labels") : gt("This repository has no labels")}
        </Text>
      ) : (
        <View>
          {candidates.map((label, index) => (
            <SelectionRow
              key={label.name}
              title={label.name}
              {...(label.description ? { subtitle: label.description } : {})}
              role="checkbox"
              selected={isSelected(label.name)}
              disabled={atLimit && !isSelected(label.name)}
              isFirst={index === 0}
              isLast={index === candidates.length - 1}
              leading={<PullRequestLabelDot color={pullRequestLabelColor(label.color)} />}
              onPress={() =>
                setSelected((current) =>
                  isSelected(label.name)
                    ? current.filter((entry) => entry.name !== label.name)
                    : [...current, label],
                )
              }
            />
          ))}
        </View>
      )}
      {labelsQuery.data?.truncated ? (
        <Text className="text-xs text-foreground-muted">
          <T>
            This repository has more labels than are listed here. Apply the rest on the provider.
          </T>
        </Text>
      ) : null}
    </FitSheet>
  );
}
