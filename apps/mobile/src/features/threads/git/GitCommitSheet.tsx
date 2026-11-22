import { useCreateFeatureBranchOnMain } from "../../../state/use-main-ref-action";
import { useDebouncedValue } from "../../../state/queries";
import { CommandId } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { gitEnvironment } from "../../../state/git";
import { useAtomCommand } from "../../../state/use-atom-command";
import { uuidv4 } from "../../../lib/uuid";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { FitSheet } from "../../../components/ui/FitSheet";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { Button } from "../../../components/ui/Button";
import { CommitRangePicker } from "./CommitRangePicker";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, Var } from "gt-react-native";
import { useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, View } from "react-native";
import { AsyncResult } from "effect/reactivity";
import {
  buildCommitFileTree,
  flattenCommitFileTree,
  toggleCommitFiles,
} from "@t3tools/client-runtime/commit-file-tree";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../../state/preferences";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { useEnvironmentQuery } from "../../../state/query";
import {
  gitRepositoryTargetFromRoute,
  type GitRepositoryRouteParams,
} from "../../../state/thread-git-target";
import { useThreadSelection } from "../../../state/use-thread-selection";
import { useSelectedThreadGitActions } from "../../../state/use-selected-thread-git-actions";
import { useSelectedThreadGitState } from "../../../state/use-selected-thread-git-state";
import { useSelectedThreadWorktree } from "../../../state/use-selected-thread-worktree";
import { vcsEnvironment } from "../../../state/vcs";

type GitCommitSheetProps = StaticScreenProps<
  {
    readonly environmentId: string;
    readonly threadId: string;
    readonly workflow?: boolean;
  } & GitRepositoryRouteParams
>;

// The sheet unmounts on submit, but a reopened sheet needs to observe the action settling.
const retainedCommitDraftAtom = Atom.make<
  ReadonlyMap<
    string,
    {
      readonly refName: string | null;
      readonly excluded: ReadonlySet<string>;
      readonly commitMessage: string;
      readonly createdBranch: string | null | undefined;
    }
  >
>(new Map()).pipe(Atom.keepAlive);

export function GitCommitSheet(props: GitCommitSheetProps) {
  const rewriteHistory = props.route.params.workflow === true;
  const [commitMode, setCommitMode] = useState("logical");
  const isWorkflow = rewriteHistory || commitMode === "logical";
  const repository = gitRepositoryTargetFromRoute(props.route.params);
  const gt = useGT();
  const navigation = useNavigation();
  const { selectedThread } = useThreadSelection();
  const threadWorktree = useSelectedThreadWorktree();
  const selectedThreadCwd = repository?.cwd ?? threadWorktree.selectedThreadCwd;
  const gitState = useSelectedThreadGitState(repository);
  const gitActions = useSelectedThreadGitActions(repository);
  const { canWriteSourceControl, canCreateFeatureBranch } = gitActions;
  const createFeatureBranchOnMain = useCreateFeatureBranchOnMain(
    selectedThread?.environmentId ?? null,
    selectedThread?.projectId ?? null,
  );

  const slimGitStatus = useEnvironmentQuery(
    selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );
  const gitStatus = useEnvironmentQuery(
    selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd, omitWorkingTreeFiles: false },
        })
      : null,
  );

  // Retained full-file status can lag behind slim status across the idle TTL after a branch change.
  const hasStaleBranchFullStatus =
    gitStatus.data !== null &&
    slimGitStatus.data !== null &&
    gitStatus.data.refName !== slimGitStatus.data.refName;
  const commitStatus = hasStaleBranchFullStatus
    ? slimGitStatus.data
    : (gitStatus.data ?? slimGitStatus.data);
  const hasFullFiles = commitStatus !== null && commitStatus.workingTree.filesOmitted !== true;
  const isAwaitingBranchFiles = hasStaleBranchFullStatus && !hasFullFiles;
  const rawFilesError = gitStatus.error ?? (!hasFullFiles ? slimGitStatus.error : null) ?? null;
  const isFilesLoading =
    (Boolean(gitStatus.isPending) && (!hasFullFiles || rawFilesError !== null)) ||
    (commitStatus !== null && !hasFullFiles && rawFilesError === null);
  const filesError = isFilesLoading ? null : rawFilesError;
  const hasCurrentFiles = hasFullFiles && rawFilesError === null;
  const isDefaultRef = commitStatus?.isDefaultRef ?? false;
  const allFiles = hasCurrentFiles ? commitStatus.workingTree.files : [];

  const selectionKey =
    selectedThread !== null && selectedThreadCwd !== null
      ? `${selectedThread.environmentId}\u0000${selectedThreadCwd}`
      : null;
  const retained = useAtomValue(retainedCommitDraftAtom, (entries) =>
    selectionKey === null ? undefined : entries.get(selectionKey),
  );
  const setRetainedCommitDraft = useAtomSet(retainedCommitDraftAtom);
  const [dialogCommitMessage, setDialogCommitMessage] = useState(retained?.commitMessage ?? "");
  const [excludedFiles, setExcludedFiles] = useState<ReadonlySet<string>>(
    retained?.excluded ?? new Set(),
  );
  const [previousRetained, setPreviousRetained] = useState(retained);
  if (previousRetained !== retained) {
    setPreviousRetained(retained);
    if (retained === undefined) {
      if (previousRetained?.excluded === excludedFiles) {
        setExcludedFiles(new Set());
      }
      if (previousRetained?.commitMessage === dialogCommitMessage) {
        setDialogCommitMessage("");
      }
    }
  }
  const [selectionBranch, setSelectionBranch] = useState(
    retained !== undefined ? retained.refName : (commitStatus?.refName ?? null),
  );
  const [consumedTransfer, setConsumedTransfer] = useState<typeof retained>();
  const createdBranch =
    retained !== consumedTransfer && retained?.refName === selectionBranch
      ? retained.createdBranch
      : undefined;
  const busy = gitState.gitOperationLabel !== null || createdBranch === null;
  if (
    !isAwaitingBranchFiles &&
    commitStatus &&
    selectionBranch !== commitStatus.refName &&
    createdBranch !== null
  ) {
    setSelectionBranch(commitStatus.refName);
    setConsumedTransfer(retained);
    if (createdBranch !== commitStatus.refName) {
      setExcludedFiles(new Set());
    }
  }
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const groupByDirectory =
    AsyncResult.isSuccess(preferences) && preferences.value.gitFilesGroupByDirectory === true;
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const tree = useMemo(
    () => (groupByDirectory ? buildCommitFileTree(allFiles) : []),
    [allFiles, groupByDirectory],
  );
  const groupedRows = useMemo(() => flattenCommitFileTree(tree, collapsed), [tree, collapsed]);


  const workflowScope = rewriteHistory ? "branch" : "working_tree";
  const [baseRef, setBaseRef] = useState("");
  const queriedBaseRef = useDebouncedValue(baseRef.trim(), 250);
  const [startCommit, setStartCommit] = useState("");
  const [endCommit, setEndCommit] = useState("");
  const range = useEnvironmentQuery(
    rewriteHistory && selectedThread && selectedThreadCwd
      ? gitEnvironment.rewriteableCommits({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd, ...(queriedBaseRef ? { baseRef: queriedBaseRef } : {}) },
        })
      : null,
  );
  const commits = range.data?.commits ?? [];
  const startIndex = startCommit ? commits.findIndex((commit) => commit.sha === startCommit) : 0;
  const endIndex = endCommit
    ? commits.findIndex((commit) => commit.sha === endCommit)
    : commits.length - 1;
  const invalidRange =
    rewriteHistory &&
    (baseRef.trim() !== queriedBaseRef ||
      range.isPending ||
      range.error !== null ||
      commits.length === 0 ||
      startIndex < 0 ||
      endIndex < startIndex);

  const [workflowInstructions, setWorkflowInstructions] = useState("");
  const submittedWorkflow = useRef(false);
  const startWorkflow = useAtomCommand(gitEnvironment.startCommitWorkflow, {
    reportFailure: false,
  });
  const canStartWorkflow = useAtomValue(
    gitEnvironment.startCommitWorkflow.permissionAtom(selectedThread?.environmentId ?? null),
  );

  const selectedFiles = allFiles.filter((file) => !excludedFiles.has(file.path));
  const allSelected = selectedFiles.length === allFiles.length;
  const noneSelected = selectedFiles.length === 0;
  const selectedInsertions = selectedFiles.reduce((sum, file) => sum + file.insertions, 0);
  const selectedDeletions = selectedFiles.reduce((sum, file) => sum + file.deletions, 0);

  const workflowUnavailable =
    invalidRange ||
    selectedThread?.id !== props.route.params.threadId ||
    selectedThread?.environmentId !== props.route.params.environmentId ||
    !commitStatus?.isRepo ||
    (workflowScope === "working_tree"
      ? noneSelected
      : !commitStatus?.refName ||
        isDefaultRef ||
        commitStatus?.hasWorkingTreeChanges !== false);
  const runWorkflow = async (featureBranch = false) => {
    if (
      !selectedThread ||
      !selectedThreadCwd ||
      !canStartWorkflow ||
      (featureBranch && (!canChangeThreadBranch || rewriteHistory)) ||
      submittedWorkflow.current ||
      workflowUnavailable ||
      !commitStatus
    )
      return;
    const payload = {
      threadId: selectedThread.id,
      cwd: selectedThreadCwd,
      expectedBranch: commitStatus.refName,
      scope:
        workflowScope === "branch"
          ? {
              type: startCommit || endCommit ? ("branch_range" as const) : ("branch" as const),
              ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
              ...(startCommit ? { startCommit } : {}),
              ...(endCommit ? { endCommit } : {}),
              ...(range.data ? { expectedHeadSha: range.data.headSha } : {}),
            }
          : {
              type: featureBranch
                ? ("working_tree_new_branch" as const)
                : ("working_tree" as const),
              ...(!allSelected ? { filePaths: selectedFiles.map((file) => file.path) } : {}),
            },
      ...(workflowInstructions.trim() ? { instructions: workflowInstructions.trim() } : {}),
    };
    submittedWorkflow.current = true;
    const completion = startWorkflow({
      environmentId: selectedThread.environmentId,
      input: { ...payload, commandId: CommandId.make(uuidv4()) },
    });
    navigation.goBack();
    const result = await completion;
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      Alert.alert(
        "Commit splitting failed",
        cause instanceof Error ? cause.message : "Could not split commits.",
      );
      return;
    }
    Alert.alert("Commit splitting finished", result.value.summary);
  };

  const runCommitAction = async (featureBranch: boolean) => {
    if (
      !canWriteSourceControl ||
      (featureBranch && !canCreateFeatureBranch) ||
      !hasCurrentFiles ||
      noneSelected ||
      busy
    )
      return;
    const commitMessage = dialogCommitMessage.trim();
    const submitted = {
      refName: selectionBranch,
      excluded: excludedFiles,
      commitMessage: dialogCommitMessage,
      createdBranch: featureBranch ? null : createdBranch,
    };
    if (selectionKey !== null) {
      setRetainedCommitDraft((entries) => new Map(entries).set(selectionKey, submitted));
    }
    navigation.goBack();
    let checkedOutBranch: string | undefined;
    const result = await gitActions.onRunSelectedThreadGitAction({
      action: "commit",
      splitCommits: false,
      featureBranch,
      ...(commitMessage ? { commitMessage } : {}),
      ...(commitStatus?.refName ? { expectedBranch: commitStatus.refName } : {}),
      ...(excludedFiles.size > 0 ? { filePaths: selectedFiles.map((file) => file.path) } : {}),
      onProgress: (event) => {
        if (event.kind === "action_failed") checkedOutBranch = event.createdBranch;
      },
    });
    if (selectionKey !== null) {
      setRetainedCommitDraft((entries) => {
        if (entries.get(selectionKey) !== submitted) return entries;
        const next = new Map(entries);
        if (result?.commit.status === "created") {
          next.delete(selectionKey);
        } else {
          next.set(selectionKey, {
            ...submitted,
            createdBranch: checkedOutBranch ?? createdBranch,
          });
        }
        return next;
      });
    }
  };

  return (
    <FitSheet
      header={
        <SheetHeader
          title={rewriteHistory ? gt`Rewrite commits` : gt`Commit changes`}
          subtitle={[
            repository?.name,
            commitStatus !== null ? (commitStatus.refName ?? gt`(detached HEAD)`) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
          onCancel={() => navigation.goBack()}
          accessibilityLabel={gt`Cancel commit`}
        />
      }
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      automaticallyAdjustKeyboardInsets
      contentContainerClassName="px-5 pt-4 gap-5"
    >
      {!rewriteHistory && (
        <View accessibilityRole="radiogroup" accessibilityLabel="Commit mode" className="gap-2">
          {(["single", "logical"] as const).map((mode) => (
            <Pressable
              key={mode}
              accessibilityRole="radio"
              accessibilityState={{ checked: commitMode === mode }}
              onPress={() => setCommitMode(mode)}
              className="min-h-12 flex-row items-center gap-2"
            >
              <Text className="text-foreground text-sm">
                {commitMode === mode ? "●" : "○"}{" "}
                {mode === "single" ? "Single commit" : "Logical commits"}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      {isWorkflow && (
        <View className="gap-3 bg-card p-4 android:rounded-[20px] ios:rounded-[22px]">
          <Text className="text-foreground-secondary text-sm">
            The model groups changes and writes messages using your Source Control settings. T3
            stages and commits them in this checkout, keeping a backup of the original history.
            Nothing is pushed.
          </Text>
          {workflowScope === "working_tree" && gitStatus.data?.refName === null && (
            <Text className="text-foreground-secondary text-sm">
              Commits will be created on detached HEAD. Any paused rebase will stay paused.
            </Text>
          )}
          {workflowScope === "branch" && (
            <>
              {range.data?.layerBase ? (
                <Text className="text-xs text-foreground-secondary">
                  Current layer only · after {range.data.layerBase}
                </Text>
              ) : range.data || baseRef ? (
                <TextInput
                  accessibilityLabel="Base branch"
                  value={baseRef}
                  onChangeText={(value) => {
                    setBaseRef(value);
                    setStartCommit("");
                    setEndCommit("");
                  }}
                  maxLength={256}
                  placeholder="Repository default branch"
                  autoCapitalize="none"
                  autoCorrect={false}
                  className="min-h-12 rounded-xl bg-subtle px-4"
                />
              ) : null}
              {range.isPending ? (
                <Text className="text-sm text-foreground-secondary">Loading commits…</Text>
              ) : range.error ? (
                <Text className="text-sm text-danger-foreground">{range.error}</Text>
              ) : commits.length === 0 ? (
                <Text className="text-sm text-foreground-secondary">
                  No branch commits are available to regroup.
                </Text>
              ) : (
                <CommitRangePicker
                  commits={commits}
                  startIndex={startIndex}
                  endIndex={endIndex}
                  onReset={() => {
                    setStartCommit("");
                    setEndCommit("");
                  }}
                  onRangeChange={(first, last) => {
                    setStartCommit(commits[first]?.sha ?? "");
                    setEndCommit(commits[last]?.sha ?? "");
                  }}
                />
              )}
              <Text className="text-xs text-foreground-muted">
                Earlier commits keep their IDs. Later commits keep their contents and messages but
                receive new IDs.
              </Text>
              {(!gitStatus.data?.refName ||
                isDefaultRef ||
                gitStatus.data?.hasWorkingTreeChanges !== false) && (
                <Text className="text-warning-foreground text-sm">
                  Use a feature branch with a clean working tree to rebuild existing commits.
                </Text>
              )}
            </>
          )}
        </View>
      )}
      {isDefaultRef ? (
        <Text className="text-sm text-warning-foreground">
          You’re on the default branch. You can create a new branch when committing.
        </Text>
      ) : null}
      <View className="gap-2">
        <Text className="text-sm font-t3-medium text-foreground">
          {isWorkflow ? "Grouping instructions (optional)" : "Commit message"}
        </Text>
        <TextInput
          multiline
          accessibilityLabel={isWorkflow ? "Grouping instructions" : "Commit message"}
          value={isWorkflow ? workflowInstructions : dialogCommitMessage}
          onChangeText={isWorkflow ? setWorkflowInstructions : setDialogCommitMessage}
          placeholder={
            isWorkflow ? "Describe the desired commit sequence…" : "Describe your changes…"
          }
          textAlignVertical="top"
          className="min-h-24 rounded-xl bg-subtle px-4 py-3 text-base"
        />
        <Text className="text-xs text-foreground-muted">
          {isWorkflow
            ? "Leave empty to use Source Control settings."
            : "Leave empty to generate a message automatically."}
        </Text>
      </View>
      <View style={isWorkflow && workflowScope === "branch" ? { display: "none" } : undefined}>
        <View className="flex-row items-center justify-between gap-2 pb-2">
          <View className="flex-1 gap-1">
            <Text className="text-base font-t3-bold text-foreground">Changed files</Text>
            <Text className="text-xs text-foreground-muted">
              {selectedFiles.length} of {allFiles.length} selected · +
              {formatDiffCount(selectedInsertions)} −{formatDiffCount(selectedDeletions)}
            </Text>
          </View>
          {allFiles.length > 0 ? (
            <Button
              label={allSelected ? "Deselect all" : "Select all"}
              tone="text"
              onPress={() =>
                setExcludedFiles(
                  allSelected ? new Set(allFiles.map((file) => file.path)) : new Set(),
                )
              }
            />
          ) : null}
        </View>
        {allFiles.length > 0 && (
          <View className="flex-row items-center justify-between gap-3">
            <Text className="text-foreground-muted text-sm">Group by directory</Text>
            <ThemedSwitch
              accessibilityLabel="Group by directory"
              value={groupByDirectory}
              disabled={!AsyncResult.isSuccess(preferences)}
              onValueChange={(value) => savePreferences({ gitFilesGroupByDirectory: value })}
            />
          </View>
        )}
        {allFiles.length === 0 ? (
          <Text className="py-4 text-sm text-foreground-muted">No changed files to commit.</Text>
        ) : groupByDirectory ? (
          <View className="gap-1">
            {groupedRows.map(({ node, depth }) => {
              const files = node.kind === "directory" ? node.files : [node.file];
              const includedCount = files.filter((file) => !excludedFiles.has(file.path)).length;
              const checked =
                includedCount === files.length ? true : includedCount === 0 ? false : "mixed";
              return (
                <View
                  key={`${node.kind}:${node.path}`}
                  className="flex-row items-center gap-2"
                  style={{ paddingLeft: depth * 12 }}
                >
                  {
                    <Pressable
                      accessibilityRole="checkbox"
                      accessibilityLabel={`Include ${node.kind === "directory" ? "directory " : ""}${node.path}`}
                      accessibilityState={{ checked }}
                      className="min-h-11 w-8 items-center justify-center"
                      onPress={() =>
                        setExcludedFiles((current) => toggleCommitFiles(files, current))
                      }
                    >
                      <SymbolView
                        name={checked === "mixed" ? "minus" : checked ? "checkmark" : "circle"}
                        size={20}
                        tintColorClassName="accent-foreground"
                      />
                    </Pressable>
                  }
                  {node.kind === "directory" ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={node.path}
                      accessibilityState={{ expanded: !collapsed.has(node.path) }}
                      className="min-h-11 flex-1 flex-row items-center gap-2"
                      onPress={() =>
                        setCollapsed((current) => {
                          const next = new Set(current);
                          if (next.has(node.path)) next.delete(node.path);
                          else next.add(node.path);
                          return next;
                        })
                      }
                    >
                      <SymbolView
                        name={collapsed.has(node.path) ? "chevron.right" : "chevron.down"}
                        size={12}
                        tintColorClassName="accent-foreground-muted"
                      />
                      <SymbolView
                        name="folder"
                        size={16}
                        tintColorClassName="accent-foreground-muted"
                      />
                      <Text
                        className="text-foreground flex-1 text-sm font-medium"
                        numberOfLines={1}
                      >
                        {node.name}
                      </Text>
                      <Text className="text-foreground-muted text-xs">{files.length}</Text>
                    </Pressable>
                  ) : (
                    <View
                      accessibilityLabel={node.path}
                      className="min-h-11 flex-1 flex-row items-center gap-2 pl-4"
                    >
                      <Text
                        className={cn(
                          "flex-1 text-sm",
                          includedCount ? "text-foreground" : "text-foreground-muted",
                        )}
                        numberOfLines={1}
                      >
                        {node.name}
                      </Text>
                      {includedCount ? (
                        <>
                          <Text className="text-xs font-t3-bold text-adaptive-emerald-700-300">
                            +{formatDiffCount(node.file.insertions)}
                          </Text>
                          <Text className="text-xs font-t3-bold text-adaptive-rose-700-300">
                            -{formatDiffCount(node.file.deletions)}
                          </Text>
                        </>
                      ) : (
                        <Text className="text-foreground-muted text-xs">Excluded</Text>
                      )}
                    </View>
                  )}
                </View>
              );
            })}
          </View>
        ) : (
          allFiles.map((file) => {
            const included = !excludedFiles.has(file.path);
            const slash = file.path.lastIndexOf("/");
            const name = file.path.slice(slash + 1);
            const directory = slash >= 0 ? file.path.slice(0, slash) : null;
            return (
              <Pressable
                key={file.path}
                className="min-h-16 flex-row items-center gap-3 border-t border-border-subtle py-3"
                accessibilityRole="checkbox"
                accessibilityLabel={file.path}
                accessibilityState={{ checked: included }}
                onPress={() =>
                  setExcludedFiles((current) => {
                    const next = new Set(current);
                    if (next.has(file.path)) next.delete(file.path);
                    else next.add(file.path);
                    return next;
                  })
                }
              >
                <View
                  className={cn(
                    "size-5 items-center justify-center rounded-full",
                    included ? "bg-primary" : "border border-input-border",
                  )}
                >
                  {included ? (
                    <SymbolView
                      name="checkmark"
                      size={13}
                      tintColorClassName="accent-primary-foreground"
                    />
                  ) : null}
                  {range.isPending ? (
                    <Text className="text-sm text-foreground-secondary">Loading commits…</Text>
                  ) : range.error ? (
                    <Text className="text-sm text-danger-foreground">{range.error}</Text>
                  ) : commits.length === 0 ? (
                    <Text className="text-sm text-foreground-secondary">
                      No branch commits are available to regroup.
                    </Text>
                  ) : (
                    <CommitRangePicker
                      commits={commits}
                      startIndex={startIndex}
                      endIndex={endIndex}
                      onReset={() => {
                        setStartCommit("");
                        setEndCommit("");
                      }}
                      onRangeChange={(first, last) => {
                        setStartCommit(commits[first]?.sha ?? "");
                        setEndCommit(commits[last]?.sha ?? "");
                      }}
                    />
                  )}
                  <Text className="text-xs text-foreground-muted">
                    Earlier commits keep their IDs. Later commits keep their contents and messages
                    but receive new IDs.
                  </Text>
                  {(!gitStatus.data?.refName ||
                    isDefaultRef ||
                    gitStatus.data?.hasWorkingTreeChanges !== false) && (
                    <Text className="text-warning-foreground text-sm">
                      Use a feature branch with a clean working tree to rebuild existing commits.
                    </Text>
                  )}
                </>
              )}
            </View>
          )}
      {isDefaultRef ? (
        <Text className="text-sm text-warning-foreground">
          <T>You’re on the default branch. You can create a new branch when committing.</T>
        </Text>
      ) : null}
      <View className="gap-2">
        <Text className="text-sm font-t3-medium text-foreground">
          {isWorkflow ? <T>Grouping instructions (optional)</T> : <T>Commit message</T>}
        </Text>
        <TextInput
          multiline
          accessibilityLabel={isWorkflow ? gt`Grouping instructions` : gt`Commit message`}
          value={isWorkflow ? workflowInstructions : dialogCommitMessage}
          onChangeText={isWorkflow ? setWorkflowInstructions : setDialogCommitMessage}
          placeholder={isWorkflow ? gt`Describe the desired commit sequence…` : gt`Describe your changes…`}
          textAlignVertical="top"
          className="min-h-24 rounded-xl bg-subtle px-4 py-3 text-base"
        />
        <Text className="text-xs text-foreground-muted">
          {isWorkflow ? <T>Leave empty to use Source Control settings.</T> : <T>Leave empty to generate a message automatically.</T>}
        </Text>
      </View>
      <View style={isWorkflow && workflowScope === "branch" ? { display: "none" } : undefined}>
        <View className="flex-row items-center justify-between gap-2 pb-2">
          <View className="flex-1 gap-1">
            <Text className="text-base font-t3-bold text-foreground">
              <T>Changed files</T>
            </Text>
            {hasCurrentFiles ? (
              <Text className="text-xs text-foreground-muted">
                <T>
                  <Var>{selectedFiles.length}</Var> of <Var>{allFiles.length}</Var> selected · +
                  <Var>{formatDiffCount(selectedInsertions)}</Var> −
                  <Var>{formatDiffCount(selectedDeletions)}</Var>
                </T>
              </Text>
            ) : null}
          </View>
          {allFiles.length > 0 ? (
            <Button
              label={
                allSelected
                  ? gt`Deselect all`
                  : gt({ context: "selects every changed file to commit" })`Select all`
              }
              tone="text"
              onPress={() =>
                setExcludedFiles(
                  allSelected
                    ? new Set([...excludedFiles, ...allFiles.map((file) => file.path)])
                    : new Set(),
                )
              }
            />
          ) : null}
        </View>
            {allFiles.length > 0 && (
              <View className="flex-row items-center justify-between gap-3">
                <Text className="text-foreground-muted text-sm"><T>Group by directory</T></Text>
                <ThemedSwitch
                  accessibilityLabel={gt`Group by directory`}
                  value={groupByDirectory}
                  disabled={!AsyncResult.isSuccess(preferences)}
                  onValueChange={(value) => savePreferences({ gitFilesGroupByDirectory: value })}
                />
              </View>
            )}
        {isFilesLoading ? (
          <View className="items-center py-4">
            <ActivityIndicator />
          </View>
        ) : filesError !== null ? (
          <View className="gap-3 py-3">
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              {filesError}
            </Text>
            <Button
              label={gt`Try again`}
              tone="secondary"
              size="compact"
              onPress={() => {
                gitStatus.refresh();
                if (slimGitStatus.error !== null) slimGitStatus.refresh();
              }}
            />
          </View>
        ) : !hasCurrentFiles || allFiles.length === 0 ? (
          <Text className="py-4 text-sm text-foreground-muted">
            <T>No changed files to commit.</T>
          </Text>
        ) : groupByDirectory ? (
              <View className="gap-1">
                {groupedRows.map(({ node, depth }) => {
                  const files = node.kind === "directory" ? node.files : [node.file];
                  const includedCount = files.filter(
                    (file) => !excludedFiles.has(file.path),
                  ).length;
                  const checked =
                    includedCount === files.length ? true : includedCount === 0 ? false : "mixed";
                  return (
                    <View
                      key={`${node.kind}:${node.path}`}
                      className="flex-row items-center gap-2"
                      style={{ paddingLeft: depth * 12 }}
                    >
                      {
                        <Pressable
                          accessibilityRole="checkbox"
                          accessibilityLabel={`Include ${node.kind === "directory" ? "directory " : ""}${node.path}`}
                          accessibilityState={{ checked }}
                          className="min-h-11 w-8 items-center justify-center"
                          onPress={() =>
                            setExcludedFiles((current) => toggleCommitFiles(files, current))
                          }
                        >
                          <SymbolView
                            name={checked === "mixed" ? "minus" : checked ? "checkmark" : "circle"}
                            size={20}
                            tintColorClassName="accent-foreground"
                          />
                        </Pressable>
                      }
                      {node.kind === "directory" ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={node.path}
                          accessibilityState={{ expanded: !collapsed.has(node.path) }}
                          className="min-h-11 flex-1 flex-row items-center gap-2"
                          onPress={() =>
                            setCollapsed((current) => {
                              const next = new Set(current);
                              if (next.has(node.path)) next.delete(node.path);
                              else next.add(node.path);
                              return next;
                            })
                          }
                        >
                          <SymbolView
                            name={collapsed.has(node.path) ? "chevron.right" : "chevron.down"}
                            size={12}
                            tintColorClassName="accent-foreground-muted"
                          />
                          <SymbolView
                            name="folder"
                            size={16}
                            tintColorClassName="accent-foreground-muted"
                          />
                          <Text
                            className="text-foreground flex-1 text-sm font-medium"
                            numberOfLines={1}
                          >
                            {node.name}
                          </Text>
                          <Text className="text-foreground-muted text-xs">{files.length}</Text>
                        </Pressable>
                      ) : (
                        <View
                          accessibilityLabel={node.path}
                          className="min-h-11 flex-1 flex-row items-center gap-2 pl-4"
                        >
                          <Text
                            className={cn(
                              "flex-1 text-sm",
                              includedCount ? "text-foreground" : "text-foreground-muted",
                            )}
                            numberOfLines={1}
                          >
                            {node.name}
                          </Text>
                          {includedCount ? (
                            <>
                              <Text className="text-xs font-t3-bold text-adaptive-emerald-700-300">
                                +{formatDiffCount(node.file.insertions)}
                              </Text>
                              <Text className="text-xs font-t3-bold text-adaptive-rose-700-300">
                                -{formatDiffCount(node.file.deletions)}
                              </Text>
                            </>
                          ) : (
                            <Text className="text-foreground-muted text-xs"><T>Excluded</T></Text>
                          )}
                        </View>
                      )}
                    </View>
                  );
                })}
              </View>
        ) : (
          allFiles.map((file) => {
            const included = !excludedFiles.has(file.path);
            const slash = file.path.lastIndexOf("/");
            const name = file.path.slice(slash + 1);
            const directory = slash >= 0 ? file.path.slice(0, slash) : null;
            return (
              <Pressable
                key={file.path}
                className="min-h-16 flex-row items-center gap-3 border-t border-border-subtle py-3"
                accessibilityRole="checkbox"
                accessibilityLabel={file.path}
                accessibilityState={{ checked: included }}
                onPress={() =>
                  setExcludedFiles((current) => {
                    const next = new Set(current);
                    if (next.has(file.path)) next.delete(file.path);
                    else next.add(file.path);
                    return next;
                  })
                }
              >
                <View
                  className={cn(
                    "size-5 items-center justify-center rounded-full",
                    included ? "bg-primary" : "border border-input-border",
                  )}
                >
                  {included ? (
                    <SymbolView
                      name="checkmark"
                      size={13}
                      tintColorClassName="accent-primary-foreground"
                    />
                  ) : null}
                </View>
                <View className="flex-1 gap-1">
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="middle"
                    className="text-sm font-t3-medium text-foreground"
                  >
                    {name}
                  </Text>
                  {directory ? (
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="middle"
                      className="text-xs text-foreground-muted"
                    >
                      {directory}
                    </Text>
                  ) : null}
                </View>
                <View className="flex-row gap-2">
                  <Text className="text-xs text-adaptive-emerald-700-300">
                    +{formatDiffCount(file.insertions)}
                  </Text>
                  <Text className="text-xs text-adaptive-rose-700-300">
                    −{formatDiffCount(file.deletions)}
                  </Text>
                </View>
              </Pressable>
            );
          })
        )}
      </View>
      {isWorkflow ? (
        <View className="gap-2">
          <Button
            label={rewriteHistory ? gt`Rebuild history` : gt`Create logical commits`}
            icon="arrow.branch"
            tone="primary"
            fullWidth
            disabled={
              !canStartWorkflow ||
              (!rewriteHistory &&
                isDefaultRef &&
                createFeatureBranchOnMain &&
                !canCreateFeatureBranch) ||
              workflowUnavailable ||
              busy
            }
            onPress={() =>
              void runWorkflow(!rewriteHistory && isDefaultRef && createFeatureBranchOnMain)
            }
          />
          {!rewriteHistory && isDefaultRef ? (
            <Button
              label={
                createFeatureBranchOnMain
                  ? gt`Commit on current branch`
                  : gt`Create feature branch & commit`
              }
              icon="arrow.branch"
              tone="text"
              fullWidth
              disabled={
                !canStartWorkflow ||
                workflowUnavailable ||
                busy ||
                (!createFeatureBranchOnMain && !canChangeThreadBranch)
              }
              onPress={() => void runWorkflow(!createFeatureBranchOnMain)}
            />
          ) : null}
        </View>
      ) : (
        <View className="gap-2">
          <Button
            label={gt`Commit changes`}
            icon="checkmark"
            tone="primary"
            fullWidth
            disabled={
              !canWriteSourceControl ||
              (isDefaultRef && createFeatureBranchOnMain && !canCreateFeatureBranch) ||
              noneSelected ||
              busy
            }
            onPress={() => void runCommitAction(isDefaultRef && createFeatureBranchOnMain)}
          />
          {isDefaultRef ? (
            <Button
              label={
                createFeatureBranchOnMain
                  ? gt`Commit on current branch`
                  : gt`Create feature branch & commit`
              }
              icon="arrow.branch"
              tone="text"
              fullWidth
              disabled={
                !canWriteSourceControl ||
                noneSelected ||
                busy ||
                (!createFeatureBranchOnMain && !canChangeThreadBranch)
              }
              onPress={() => void runCommitAction(!createFeatureBranchOnMain)}
            />
          ) : null}
        </View>
      )}
    </FitSheet>
  );
}
