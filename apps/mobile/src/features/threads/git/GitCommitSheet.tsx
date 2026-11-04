import { CommandId, type GitStartCommitWorkflowInput } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { gitEnvironment } from "../../../state/git";
import { useAtomCommand } from "../../../state/use-atom-command";
import { uuidv4 } from "../../../lib/uuid";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { FitSheet } from "../../../components/ui/FitSheet";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { Button } from "../../../components/ui/Button";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, Var } from "gt-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";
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
  const isWorkflow = props.route.params.workflow === true;
  const repository = gitRepositoryTargetFromRoute(props.route.params);
  const gt = useGT();
  const navigation = useNavigation();
  const { selectedThread } = useThreadSelection();
  const threadWorktree = useSelectedThreadWorktree();
  const selectedThreadCwd = repository?.cwd ?? threadWorktree.selectedThreadCwd;
  const gitState = useSelectedThreadGitState(repository);
  const gitActions = useSelectedThreadGitActions(repository);
  const { canWriteSourceControl, canCreateFeatureBranch } = gitActions;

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


  const [workflowScope, setWorkflowScope] = useState<"working_tree" | "branch">("working_tree");
  const [baseRef, setBaseRef] = useState("");
  const [startingWorkflow, setStartingWorkflow] = useState(false);
  const [workflowError, setWorkflowError] = useState<string | null>(null);
  const [workflowResult, setWorkflowResult] = useState<string | null>(null);
  const [cancellingWorkflow, setCancellingWorkflow] = useState(false);
  const workflowRequest = useRef<{ key: string; input: GitStartCommitWorkflowInput } | null>(null);
  const startWorkflow = useAtomCommand(gitEnvironment.startCommitWorkflow, {
    reportFailure: false,
  });
  const cancelWorkflow = useAtomCommand(gitEnvironment.cancelCommitWorkflow, {
    reportFailure: false,
  });
  const inFlight = useRef<Parameters<typeof startWorkflow>[0] | null>(null);
  useEffect(
    () => () => {
      const active = inFlight.current;
      if (active)
        void cancelWorkflow({
          environmentId: active.environmentId,
          input: {
            commandId: active.input.commandId,
            cwd: active.input.cwd,
          },
        });
    },
    [cancelWorkflow],
  );
  const canStartWorkflow = useAtomValue(
    gitEnvironment.startCommitWorkflow.permissionAtom(selectedThread?.environmentId ?? null),
  );

  const selectedFiles = allFiles.filter((file) => !excludedFiles.has(file.path));
  const allSelected = selectedFiles.length === allFiles.length;
  const noneSelected = selectedFiles.length === 0;
  const selectedInsertions = selectedFiles.reduce((sum, file) => sum + file.insertions, 0);
  const selectedDeletions = selectedFiles.reduce((sum, file) => sum + file.deletions, 0);

  const workflowUnavailable =
    selectedThread?.id !== props.route.params.threadId ||
    selectedThread?.environmentId !== props.route.params.environmentId ||
    !commitStatus?.refName ||
    (workflowScope === "working_tree"
      ? noneSelected
      : isDefaultRef || commitStatus?.hasWorkingTreeChanges !== false);
  const runWorkflow = async () => {
    if (
      !selectedThread ||
      !selectedThreadCwd ||
      !canStartWorkflow ||
      startingWorkflow ||
      workflowUnavailable ||
      !commitStatus?.refName
    )
      return;
    const payload = {
      threadId: selectedThread.id,
      cwd: selectedThreadCwd,
      expectedBranch: commitStatus.refName,
      scope:
        workflowScope === "branch"
          ? { type: "branch" as const, ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}) }
          : {
              type: "working_tree" as const,
              ...(!allSelected ? { filePaths: selectedFiles.map((file) => file.path) } : {}),
            },
      ...(dialogCommitMessage.trim() ? { instructions: dialogCommitMessage.trim() } : {}),
    };
    const key = JSON.stringify(payload);
    if (workflowRequest.current?.key !== key)
      workflowRequest.current = {
        key,
        input: {
          ...payload,
          commandId: CommandId.make(uuidv4()),
        },
      };
    setStartingWorkflow(true);
    setWorkflowError(null);
    const target = {
      environmentId: selectedThread.environmentId,
      input: workflowRequest.current.input,
    };
    inFlight.current = target;
    const result = await startWorkflow(target);
    inFlight.current = null;
    setStartingWorkflow(false);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setWorkflowError(cause instanceof Error ? cause.message : "Could not split commits.");
      return;
    }
    setWorkflowResult(result.value.summary);
  };

  const cancelPendingWorkflow = async () => {
    if (!selectedThread || !workflowRequest.current || cancellingWorkflow) return;
    setCancellingWorkflow(true);
    const result = await cancelWorkflow({
      environmentId: selectedThread.environmentId,
      input: {
        commandId: workflowRequest.current.input.commandId,
        cwd: workflowRequest.current.input.cwd,
      },
    });
    setCancellingWorkflow(false);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setWorkflowError(
        cause instanceof Error ? cause.message : "Could not cancel commit splitting.",
      );
    } else workflowRequest.current = null;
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
          title={isWorkflow ? gt`Split into logical commits` : gt`Commit changes`}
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
          {isWorkflow && (
            <View className="gap-3 bg-card p-4 android:rounded-[20px] ios:rounded-[22px]">
              <Text className="text-foreground-secondary text-sm">
                Build and check a dependency-ordered commit sequence using your Source Control
                settings, independently without chat history. Final contents and a backup of the
                original history are preserved. Nothing is pushed.
              </Text>
              {(["working_tree", "branch"] as const).map((scope) => (
                <Pressable
                  key={scope}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: workflowScope === scope }}
                  disabled={startingWorkflow}
                  onPress={() => setWorkflowScope(scope)}
                  className="min-h-12 flex-row items-center gap-2"
                >
                  <Text className="text-foreground text-sm">
                    {workflowScope === scope ? "●" : "○"}{" "}
                    {scope === "working_tree" ? "Uncommitted changes" : "Existing branch commits"}
                  </Text>
                </Pressable>
              ))}
              {workflowScope === "branch" && (
                <>
                  <TextInput
                    accessibilityLabel="Base branch"
                    value={baseRef}
                    onChangeText={setBaseRef}
                    maxLength={256}
                    placeholder="Repository default branch"
                    autoCapitalize="none"
                    autoCorrect={false}
                    className="min-h-12 rounded-xl bg-subtle px-4"
                    editable={!startingWorkflow}
                  />
                  {workflowUnavailable && (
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
          {isWorkflow ? <T>Additional instructions (optional)</T> : <T>Commit message</T>}
        </Text>
        <TextInput
          multiline
          accessibilityLabel={isWorkflow ? gt`Additional instructions` : gt`Commit message`}
          value={dialogCommitMessage}
          onChangeText={setDialogCommitMessage}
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
              {workflowError && <Text className="text-destructive">{workflowError}</Text>}
              {workflowResult && <Text>{workflowResult}</Text>}
              {startingWorkflow && (
                <Button
                  label="Cancel splitting"
                  disabled={cancellingWorkflow}
                  onPress={() => void cancelPendingWorkflow()}
                />
              )}
              <Button
                label={
                  workflowResult
                    ? "Done"
                    : startingWorkflow
                      ? "Splitting…"
                      : "Split into logical commits"
                }
                tone="primary"
                fullWidth
                disabled={!canStartWorkflow || workflowUnavailable || startingWorkflow}
                onPress={() => (workflowResult ? navigation.goBack() : void runWorkflow())}
              />
            </View>
          ) : (
      <View className="gap-2">
        <Button
          label={gt`Commit changes`}
          icon="checkmark"
          tone="primary"
          fullWidth
          disabled={!canWriteSourceControl || noneSelected || busy}
          onPress={() => void runCommitAction(false)}
        />
        <Button
          label={gt`Commit on a new branch`}
          icon="arrow.branch"
          tone="text"
          fullWidth
          disabled={!canWriteSourceControl || !canCreateFeatureBranch || noneSelected || busy}
          onPress={() => void runCommitAction(true)}
        />
      </View>          )}

    </FitSheet>
  );
}
