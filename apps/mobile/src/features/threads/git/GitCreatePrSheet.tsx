import { PULL_REQUEST_CHANGE_BATCH_LIMIT, type PullRequestLabel } from "@t3tools/contracts";
import { requiresDefaultBranchConfirmation } from "@t3tools/client-runtime/state/vcs";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { FitSheet } from "../../../components/ui/FitSheet";
import { SelectionRow } from "../../../components/ui/SelectionRow";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { changeRequestTermKind } from "../../../lib/changeRequestTerm";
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

function labelKey(name: string): string {
  return name.trim().toLowerCase();
}

export function GitCreatePrSheet(props: GitCreatePrSheetProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const returnToThread = useReturnToThread();
  const repository = gitRepositoryTargetFromRoute(props.route.params);
  const repositoryParams = gitRepositoryRouteParams(repository);
  const { selectedThread, selectedThreadProject } = useThreadSelection();
  const threadWorktree = useSelectedThreadWorktree();
  const selectedThreadCwd = repository?.cwd ?? threadWorktree.selectedThreadCwd;
  const gitState = useSelectedThreadGitState(repository);
  const gitActions = useSelectedThreadGitActions(repository);
  const { canWriteSourceControl } = gitActions;

  const action: GitCreatePrAction =
    props.route.params.action === "commit_push_pr" ? "commit_push_pr" : "create_pr";
  const environmentId = props.route.params.environmentId;
  const threadId = props.route.params.threadId;

  const gitStatus = useEnvironmentQuery(
    selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );
  const providerKind =
    repository === undefined
      ? (gitStatus.data?.sourceControlProvider?.kind ??
        selectedThreadProject?.repositoryIdentity?.provider)
      : gitStatus.data?.sourceControlProvider?.kind;
  const definition = sourceControlClients.get(providerKind);
  const term = changeRequestTermKind(definition.changeRequest);
  const supportsLabels = definition.changeRequestLabels === true;

  const [query, setQuery] = useState("");
  const [selectedLabels, setSelectedLabels] = useState<ReadonlyArray<PullRequestLabel>>([]);
  const trimmedQuery = query.trim();

  const initialLabels = useEnvironmentQuery(
    supportsLabels && selectedThread !== null && selectedThreadProject !== null
      ? composerPullRequests.filterOptions({
          environmentId: selectedThread.environmentId,
          input: { kind: "labels", projectId: selectedThreadProject.id },
        })
      : null,
  );
  const needsRemoteSearch = initialLabels.data?.truncated === true && trimmedQuery.length > 0;
  const searchLabels = useEnvironmentQuery(
    supportsLabels && selectedThread !== null && selectedThreadProject !== null && needsRemoteSearch
      ? composerPullRequests.filterOptions({
          environmentId: selectedThread.environmentId,
          input: { kind: "labels", projectId: selectedThreadProject.id, query: trimmedQuery },
        })
      : null,
  );

  const activeQuery = needsRemoteSearch ? searchLabels : initialLabels;
  const needle = trimmedQuery.toLowerCase();
  const candidates = (activeQuery.data?.labels ?? initialLabels.data?.labels ?? []).filter(
    (label) =>
      needle.length === 0 ||
      label.name.toLowerCase().includes(needle) ||
      (label.description ?? "").toLowerCase().includes(needle),
  );
  const selectedKeys = new Set(selectedLabels.map((label) => labelKey(label.name)));
  const atLimit = selectedLabels.length >= PULL_REQUEST_CHANGE_BATCH_LIMIT;
  const busy = gitState.gitOperationLabel !== null;
  const isDefaultRef = gitStatus.data?.isDefaultRef ?? false;
  const needsPush =
    action === "commit_push_pr" ||
    !gitStatus.data?.hasUpstream ||
    (gitStatus.data?.aheadCount ?? 0) > 0;

  const toggleLabel = (label: PullRequestLabel) => {
    const key = labelKey(label.name);
    setSelectedLabels((current) => {
      if (current.some((entry) => labelKey(entry.name) === key)) {
        return current.filter((entry) => labelKey(entry.name) !== key);
      }
      if (current.length >= PULL_REQUEST_CHANGE_BATCH_LIMIT) return current;
      return [...current, label];
    });
  };

  const handleSubmit = async () => {
    if (!canWriteSourceControl || busy) return;
    const labels = selectedLabels.map((label) => label.name);
    const branchName = gitStatus.data?.refName;
    if (branchName && requiresDefaultBranchConfirmation(action, isDefaultRef)) {
      navigation.navigate("GitConfirm", {
        environmentId,
        threadId,
        ...repositoryParams,
        confirmAction: action,
        ...(labels.length > 0 ? { labels } : {}),
      });
      return;
    }
    returnToThread({ environmentId, threadId });
    await gitActions.onRunSelectedThreadGitAction({
      action,
      ...(labels.length > 0 ? { labels } : {}),
    });
  };

  const submitLabel =
    action === "commit_push_pr"
      ? gt("Commit, push & {term, select, mr {MR} cr {change request} other {PR}}", { term })
      : needsPush
        ? gt("Push & create {term, select, mr {MR} cr {change request} other {PR}}", { term })
        : gt("Create {term, select, mr {MR} cr {change request} other {PR}}", { term });

  return (
    <FitSheet
      header={
        <SheetHeader
          title={gt(
            "Create {term, select, mr {merge request} cr {change request} other {pull request}}",
            { term },
          )}
          subtitle={[repository?.name, gitStatus.data?.refName ?? gt("(detached HEAD)")]
            .filter(Boolean)
            .join(" · ")}
          onCancel={() => navigation.goBack()}
          accessibilityLabel={gt("Cancel")}
        />
      }
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      automaticallyAdjustKeyboardInsets
      contentContainerClassName="px-5 pt-4 gap-4"
    >
      {supportsLabels ? (
        <View className="gap-3">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="text-sm font-t3-medium text-foreground">
              <T>Labels (optional)</T>
            </Text>
            {selectedLabels.length > 0 ? (
              <Button
                label={gt("Clear", { $context: "verb, clears selected labels" })}
                tone="text"
                onPress={() => setSelectedLabels([])}
              />
            ) : null}
          </View>

          {selectedLabels.length > 0 ? (
            <View className="flex-row flex-wrap gap-2">
              {selectedLabels.map((label) => {
                const color = pullRequestLabelColor(label.color);
                return (
                  <Pressable
                    key={label.name}
                    accessibilityRole="button"
                    accessibilityLabel={gt("Remove {name}", { name: label.name })}
                    className="max-w-full flex-row items-center gap-1.5 rounded-2xl bg-grouped-card px-3 py-1"
                    style={color ? { backgroundColor: `${color}20` } : undefined}
                    onPress={() => toggleLabel(label)}
                  >
                    {color ? (
                      <View
                        style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }}
                      />
                    ) : null}
                    <Text
                      textRole="caption"
                      className="shrink text-foreground-muted"
                      numberOfLines={1}
                    >
                      {label.name}
                    </Text>
                    <SymbolView
                      name="xmark"
                      size={10}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          <TextInput
            accessibilityLabel={gt("Search labels")}
            value={query}
            onChangeText={setQuery}
            placeholder={gt("Search labels")}
            returnKeyType="search"
            className="rounded-xl bg-subtle px-4 py-2.5 text-base"
          />

          {activeQuery.isPending && activeQuery.data === null ? (
            <AppActivityIndicator className="my-4" />
          ) : activeQuery.error !== null && activeQuery.data === null ? (
            <Text className="py-2 text-xs text-foreground-muted">
              {gt("The labels could not be read.")} {activeQuery.error}
            </Text>
          ) : candidates.length === 0 ? (
            <Text className="py-2 text-sm text-foreground-muted">
              {needle ? gt("No label matches that.") : gt("This repository has no labels.")}
            </Text>
          ) : (
            <View>
              {candidates.map((item, index) => {
                const selected = selectedKeys.has(labelKey(item.name));
                return (
                  <SelectionRow
                    key={item.name}
                    title={item.name}
                    {...(item.description ? { subtitle: item.description } : {})}
                    role="checkbox"
                    selected={selected}
                    disabled={!selected && atLimit}
                    isFirst={index === 0}
                    isLast={index === candidates.length - 1}
                    leading={<PullRequestLabelDot color={pullRequestLabelColor(item.color)} />}
                    onPress={() => toggleLabel(item)}
                  />
                );
              })}
            </View>
          )}
          {atLimit ? (
            <Text className="text-xs text-foreground-muted">
              {gt("Up to {limit} labels can be added at creation.", {
                limit: PULL_REQUEST_CHANGE_BATCH_LIMIT,
              })}
            </Text>
          ) : null}
        </View>
      ) : null}

      <Button
        label={submitLabel}
        tone="primary"
        fullWidth
        disabled={!canWriteSourceControl || busy}
        onPress={() => void handleSubmit()}
      />
    </FitSheet>
  );
}
