import { useCreateFeatureBranchOnMain } from "../../../state/use-main-ref-action";
import { GitActionRow } from "./GitActionRow";
import { CiActivities } from "./CiActivities";
import { GitWorkflowProgressView } from "./GitWorkflowProgressView";
import { gitEnvironment } from "../../../state/git";
import { BranchStackControl } from "./BranchStackControl";
import { useGitActionProgress } from "../../../state/use-vcs-action-state";
import * as Dialog from "../../../components/ui/Dialog";
import { useOpenPullRequest } from "../../../native/useOpenPullRequest";
import {
  type GitActionRequestInput,
  buildMenuItems,
  getGitActionDisabledReason,
  requiresDefaultBranchConfirmation,
  requiresForcePushConfirmation,
} from "@t3tools/client-runtime/state/vcs";
import type { ThreadRepositorySection } from "@t3tools/client-runtime/state/thread-repositories";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../../../lib/changeRequestTerm";
import {
  CommonActions,
  StackActions,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useGT, useMessages, plural, part, select } from "gt-react-native";
import { use, useEffect, useState } from "react";
import { RefreshControl } from "../../../components/ui/RefreshControl";
import { NativeScrollView } from "../../../native/NativeScrollViewMarker";

import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../../components/ui/AppBar";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListRow } from "../../../components/ui/ListRow";
import { ListSection } from "../../../components/ui/ListSection";
import { groupedListInsets } from "../../../components/ui/listMetrics";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { SheetPane } from "../../../components/ui/SheetPane";
import { InspectorSheetContext } from "../../layout/workspace-inspector-sheet";
import { AppText as Text } from "../../../components/ui/AppText";
import { filesystemEnvironment } from "../../../state/filesystem";
import { useEnvironmentQuery } from "../../../state/query";
import {
  gitRepositoryRouteParams,
  gitRepositoryTargetFromRoute,
  type GitRepositoryRouteParams,
} from "../../../state/thread-git-target";
import {
  unpinRepositoryFromThread,
  useThreadRepositoryPins,
} from "../../../state/thread-repository-pins";
import { useThreadSelection } from "../../../state/use-thread-selection";
import { useSelectedThreadGitActions } from "../../../state/use-selected-thread-git-actions";
import { useSelectedThreadGitState } from "../../../state/use-selected-thread-git-state";
import { useSelectedThreadWorktree } from "../../../state/use-selected-thread-worktree";
import { vcsEnvironment } from "../../../state/vcs";
import { menuItemIconName, statusSummary } from "./gitSheetComponents";
import { ThreadRepositoryRows } from "./ThreadRepositoryRows";
import {
  LinkedPullRequestRow,
  linkedPullRequestKey,
  useLinkedPullRequestLines,
} from "../LinkedPullRequestList";
import { useLinkedPullRequestActions } from "../useLinkedPullRequestActions";

type GitOverviewSheetProps = StaticScreenProps<
  {
    readonly environmentId: string;
    readonly threadId: string;
  } & GitRepositoryRouteParams
> & {
  readonly presentation?: "sheet" | "inspector";
};

export function GitOverviewSheet(props: GitOverviewSheetProps) {
  const navigation = useNavigation();
  const { environmentId, threadId } = props.route.params;
  const isBlankLink = environmentId.trim().length === 0 || threadId.trim().length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator when the route link names a blank environment or thread
  useEffect(() => {
    if (isBlankLink) navigation.goBack();
  }, [isBlankLink, navigation]);
  if (isBlankLink) return null;
  return <GitOverviewSheetContent {...props} />;
}

function GitOverviewSheetContent(props: GitOverviewSheetProps) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const presentation = props.presentation ?? "sheet";
  const isInspector = presentation === "inspector";
  const closeInspectorSheet = use(InspectorSheetContext);
  const presentRoute = (present: () => void) =>
    closeInspectorSheet ? closeInspectorSheet(present) : present();
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const { selectedThread, selectedThreadProject, selectedEnvironmentRuntime } =
    useThreadSelection();
  const openPullRequest = useOpenPullRequest({
    replace: presentation === "sheet",
    context: selectedThread ?? undefined,
  });
  // A tracked repository instead of the thread's own folder: thread-only rows stay off for it.
  const repository = gitRepositoryTargetFromRoute(props.route.params);
  const repositoryParams = gitRepositoryRouteParams(repository);
  const threadWorktree = useSelectedThreadWorktree();
  const { selectedThreadWorktreePath } = threadWorktree;
  const selectedThreadCwd = repository?.cwd ?? threadWorktree.selectedThreadCwd;
  const threadRef = { environmentId, threadId };
  const pinnedRepositories = useThreadRepositoryPins(threadRef);
  const isPinnedRepository =
    repository !== undefined &&
    pinnedRepositories.some((pin) => pin.repositoryPath === repository.key);
  const linkedPrLines = useLinkedPullRequestLines(selectedThread, selectedEnvironmentRuntime);
  const linkedPrActions = useLinkedPullRequestActions({
    thread: selectedThread,
    project: selectedThreadProject,
    runtime: selectedEnvironmentRuntime,
  });
  const gitState = useSelectedThreadGitState(repository);
  const gitActions = useSelectedThreadGitActions(repository);
  const createFeatureBranchOnMain = useCreateFeatureBranchOnMain(
    selectedThread?.environmentId ?? null,
    selectedThread?.projectId ?? null,
  );
  const { canWriteSourceControl, canChangeThreadBranch } = gitActions;

  const gitStatus = useEnvironmentQuery(
    selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );

  const isRepo = gitStatus.data?.isRepo ?? true;
  // A plain folder that tracks repositories has no branch of its own; its turns still have diffs.
  const projectRepositoryCount = selectedThreadProject?.trackedFolders?.length ?? 0;
  const trackedRepositoryCount = isRepo || repository !== undefined ? 0 : projectRepositoryCount;
  // A worktree thread reaches tracked repositories only through its own task folder.
  const taskFolderQuery = useEnvironmentQuery(
    selectedThread !== null && selectedThreadWorktreePath !== null && projectRepositoryCount > 0
      ? filesystemEnvironment.taskFolder({
          environmentId: selectedThread.environmentId,
          input: { worktreePath: selectedThreadWorktreePath },
        })
      : null,
  );
  const taskFolder = taskFolderQuery.data?.taskFolder ?? null;
  // Also for a project that tracks nothing: a thread can change a submodule.
  const listsRepositories = repository === undefined && selectedThreadProject !== null;
  const reachesTracked =
    projectRepositoryCount > 0 && (selectedThreadWorktreePath === null || taskFolder !== null);
  const currentBranchLabel =
    repository !== undefined
      ? repository.name
      : trackedRepositoryCount > 0
        ? // A task folder's plain project folder has no branch; its repositories are on the thread's.
          ((taskFolder === null ? null : selectedThread?.branch) ??
          selectedThreadProject?.title ??
          gt`Repositories`)
        : (gitStatus.data?.refName ?? selectedThread?.branch ?? gt`Detached HEAD`);
  const currentStatusSummary =
    repository !== undefined
      ? gitStatus.data?.isRepo
        ? `${gitStatus.data.refName ?? gt`Detached HEAD`} · ${statusSummary(gitStatus.data, m)}`
        : statusSummary(gitStatus.data, m)
      : taskFolder !== null && trackedRepositoryCount > 0
        ? gt`${plural(
            { count: taskFolder.repositories.length },
            {
              one: part`${{ count: taskFolder.repositories.length }} repository worktree`,
              other: part`${{ count: taskFolder.repositories.length }} repository worktrees`,
            },
          )}`
        : trackedRepositoryCount > 0
          ? gt`${plural(
              { count: trackedRepositoryCount },
              {
                one: part`${{ count: trackedRepositoryCount }} repository`,
                other: part`${{ count: trackedRepositoryCount }} repositories`,
              },
            )}`
          : statusSummary(gitStatus.data, m);
  const currentWorktreePath = repository === undefined ? selectedThreadWorktreePath : null;
  const gitOperationLabel = gitState.gitOperationLabel;
  const workflowQuery = useEnvironmentQuery(
    selectedThreadCwd
      ? gitEnvironment.workflowProgress({ environmentId, input: { cwd: selectedThreadCwd } })
      : null,
  );
  const busy = gitOperationLabel !== null || workflowQuery.data?.state === "running";
  const progress = useGitActionProgress(
    { environmentId, cwd: selectedThreadCwd },
    { environmentId, threadId },
  );
  const hasPrimaryRemote = gitStatus.data?.hasPrimaryRemote ?? false;
  const isDefaultRef = gitStatus.data?.isDefaultRef ?? false;

  const stackQuery = useEnvironmentQuery(
    selectedThreadCwd
      ? gitEnvironment.stackStatus({ environmentId, input: { cwd: selectedThreadCwd } })
      : null,
  );
  const menuItems = isRepo
    ? buildMenuItems(
        gitStatus.data,
        busy,
        hasPrimaryRemote,
        stackQuery.data,
        createFeatureBranchOnMain,
        m,
      )
    : [];

  const sheetMenuItems = menuItems.map((item) => ({
    item: {
      ...item,
      disabled:
        item.disabled ||
        (!canWriteSourceControl && item.kind !== "open_pr") ||
        (item.featureBranch === true && !canChangeThreadBranch),
    },
    disabledReason:
      !canWriteSourceControl && item.kind !== "open_pr"
        ? gt`This connection cannot change source control.`
        : getGitActionDisabledReason(
            {
              item,
              gitStatus: gitStatus.data,
              isBusy: busy,
              hasOriginRemote: hasPrimaryRemote,
            },
            m,
          ),
  }));

  const term = changeRequestTermKind(
    sourceControlClients.get(gitStatus.data?.sourceControlProvider?.kind).changeRequest,
  );

  const openExistingPr = async () => {
    const prUrl = gitStatus.data?.pr?.state === "open" ? gitStatus.data.pr.url : null;
    if (!prUrl) {
      Dialog.alert(
        gt`${select(
          { term },
          {
            mr: "No open MR",
            cr: "No open change request",
            other: "No open PR",
          },
        )}`,
        gt`${select(
          { term },
          {
            mr: "This branch does not have an open merge request.",
            cr: "This branch does not have an open change request.",
            other: "This branch does not have an open pull request.",
          },
        )}`,
      );
      return;
    }
    if (!(await openPullRequest(prUrl))) {
      Dialog.alert(
        gt`${select(
          { term },
          {
            mr: "Unable to open MR",
            cr: "Unable to open change request",
            other: "Unable to open PR",
          },
        )}`,
        gt`${select(
          { term },
          {
            mr: "The merge request could not be opened.",
            cr: "The change request could not be opened.",
            other: "The pull request could not be opened.",
          },
        )}`,
      );
    }
  };

  const runActionWithPrompt = async (input: GitActionRequestInput) => {
    if (!canWriteSourceControl) return;
    const confirmableAction =
      input.action === "push" ||
      input.action === "create_pr" ||
      input.action === "commit_push" ||
      input.action === "commit_push_pr"
        ? input.action
        : null;
    const branchName = gitStatus.data?.refName;
    if (
      branchName &&
      confirmableAction &&
      !input.featureBranch &&
      createFeatureBranchOnMain &&
      requiresDefaultBranchConfirmation(input.action, isDefaultRef)
    ) {
      presentRoute(() =>
        navigation.navigate("GitConfirm", {
          environmentId: String(environmentId),
          threadId: String(threadId),
          ...repositoryParams,
          confirmAction: confirmableAction,
          ...(input.instructions ? { instructions: input.instructions } : {}),
          branchName,
          includesCommit: String(
            (input.action === "commit_push" || input.action === "commit_push_pr") &&
              gitStatus.data?.hasWorkingTreeChanges === true,
          ),
        }),
      );
      return;
    }

    if (!isInspector) navigation.goBack();
    await gitActions.onRunSelectedThreadGitAction(input);
  };

  const onPressMenuItem = async (item: (typeof menuItems)[number], instructions?: string) => {
    if (item.disabled) return;
    if (item.kind === "open_pr") {
      await openExistingPr();
      return;
    }
    if (!canWriteSourceControl) return;
    if (item.dialogAction === "create_branch") {
      await runActionWithPrompt({
        action: "create_branch",
        featureBranch: true,
        ...(instructions ? { instructions } : {}),
      });
      return;
    }
    if (item.dialogAction === "commit") {
      presentRoute(() =>
        navigation.navigate("GitCommit", {
          environmentId: String(environmentId),
          threadId: String(threadId),
          ...repositoryParams,
        }),
      );
      return;
    }
    if (item.dialogAction === "push") {
      const status = gitStatus.data;
      if (item.featureBranch !== true && status && requiresForcePushConfirmation(status)) {
        Dialog.alert(
          "Force push with lease?",
          `${status.refName} is ${status.aheadCount} ahead and ${status.behindCount} behind its upstream. This rewrites the upstream branch, but stops if it changed since this environment last fetched it.`,
          [
            { text: "Cancel", style: "cancel" },
            {
              text: status.hasWorkingTreeChanges
                ? "Commit & Force Push with Lease"
                : "Force Push with Lease",
              style: "destructive",
              onPress: () => {
                if (!isInspector) {
                  navigation.goBack();
                }
                void gitActions.onRunSelectedThreadGitAction({
                  action: status.hasWorkingTreeChanges ? "commit_push" : "push",
                  forceWithLease: true,
                  featureBranch: false,
                  ...(instructions ? { instructions } : {}),
                });
              },
            },
          ],
        );
        return;
      }
      await runActionWithPrompt({
        action: item.action ?? "commit_push",
        featureBranch: item.featureBranch,
        ...(instructions ? { instructions } : {}),
      });
      return;
    }
    if (item.dialogAction === "create_pr") {
      await runActionWithPrompt({
        action: item.action ?? "commit_push_pr",
        featureBranch: item.featureBranch,
        ...(instructions ? { instructions } : {}),
      });
    }
  };

  const configureAction = (item: (typeof menuItems)[number]) => {
    if (item.id === "commit") {
      void onPressMenuItem(item);
      return;
    }
    if ((item.id === "push" || item.id === "pr") && isDefaultRef) {
      presentRoute(() =>
        navigation.navigate("GitConfirm", {
          environmentId: String(environmentId),
          threadId: String(threadId),
          confirmAction: gitStatus.data?.hasWorkingTreeChanges
            ? item.id === "pr"
              ? "commit_push_pr"
              : "commit_push"
            : item.id === "pr"
              ? "create_pr"
              : "push",
          branchName: gitStatus.data?.refName ?? "",
          includesCommit: String(gitStatus.data?.hasWorkingTreeChanges === true),
        }),
      );
      return;
    }
    Dialog.prompt({
      title: item.label,
      message: "Add context for this action alongside your repository instructions.",
      initialValue: "",
      placeholder: "Additional context (optional)",
      confirmText: item.label,
      onConfirm: (value) => void onPressMenuItem(item, value.trim()),
    });
  };
  const rowStatusDetail = (item: (typeof menuItems)[number]): string | undefined => {
    const status = gitStatus.data;
    if (status == null) {
      return undefined;
    }
    if (item.dialogAction === "commit" && status.hasWorkingTreeChanges) {
      const fileCount = status.workingTree?.fileCount ?? status.workingTree?.files.length ?? 0;
      return gt`${plural(
        { count: fileCount },
        {
          one: part`${{ count: fileCount }} file changed`,
          other: part`${{ count: fileCount }} files changed`,
        },
      )}`;
    }
    if (item.dialogAction === "push" && (status.aheadCount ?? 0) > 0) {
      const ahead = status.aheadCount ?? 0;
      return gt`${plural(
        { count: ahead },
        {
          one: part`${{ count: ahead }} commit ahead`,
          other: part`${{ count: ahead }} commits ahead`,
        },
      )}`;
    }
    if (item.kind === "open_pr" && status.pr?.number != null) {
      return gt`${select(
        { term },
        {
          mr: part`MR #${{ number: status.pr.number }} ${select(
            { state: status.pr.state ?? "open" },
            {
              open: "open",
              closed: "closed",
              merged: "merged",
              other: part`${{ state: status.pr.state ?? "open" }}`,
            },
          )}`,
          cr: part`change request #${{ number: status.pr.number }} ${select(
            { state: status.pr.state ?? "open" },
            {
              open: "open",
              closed: "closed",
              merged: "merged",
              other: part`${{ state: status.pr.state ?? "open" }}`,
            },
          )}`,
          other: part`PR #${{ number: status.pr.number }} ${select(
            { state: status.pr.state ?? "open" },
            {
              open: "open",
              closed: "closed",
              merged: "merged",
              other: part`${{ state: status.pr.state ?? "open" }}`,
            },
          )}`,
        },
      )}`;
    }
    return undefined;
  };

  const behindCount = gitStatus.data?.behindCount ?? 0;

  const openRepository = (section: ThreadRepositorySection) => {
    const params = {
      environmentId: String(environmentId),
      threadId: String(threadId),
      repositoryCwd: section.cwd,
      repositoryName: section.name,
    };
    // A sheet swaps in place, so closing the repository or running an action lands on the thread.
    if (presentation === "sheet") {
      navigation.dispatch(StackActions.replace("GitOverview", params));
    } else {
      presentRoute(() => navigation.dispatch(StackActions.push("GitOverview", params)));
    }
  };

  // Background refreshes also report pending; using that query flag would stick the RefreshControl spinner.
  const [isRefreshing, setIsRefreshing] = useState(false);
  const handleRefresh = async () => {
    setIsRefreshing(true);
    await gitActions.refreshSelectedThreadGitStatus();
    setIsRefreshing(false);
  };

  const content = (
    <NativeScrollView
      nestedScrollEnabled
      alwaysBounceVertical
      className="flex-1 bg-screen"
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{
        ...groupedListInsets(isInspector),
        paddingTop: 8,
        paddingBottom: Math.max(insets.bottom, 18) + 18,
      }}
      refreshControl={
        <RefreshControl refreshing={isRefreshing} onRefresh={() => void handleRefresh()} />
      }
    >
      {progress.phase !== "idle" ? (
        <ListSection>
          <ListRowLayout
            icon="info.circle"
            label={progress.label ?? gt`Source control`}
            description={progress.description ?? undefined}
          />
          {progress.onCancel ? (
            <ListRow icon="xmark" label={gt`Cancel split`} onPress={progress.onCancel} />
          ) : null}
        </ListSection>
      ) : null}
      {workflowQuery.data ? <GitWorkflowProgressView progress={workflowQuery.data} /> : null}
      <CiActivities environmentId={environmentId} />
      <ListSection>
        {gitStatus.data?.localStatusError ? (
          <ListRowLayout
            icon="exclamationmark.triangle"
            label="Git status unavailable"
            description={gitStatus.data.localStatusError}
          />
        ) : null}
        {sheetMenuItems
          .filter(({ item }) => item.id === "branch")
          .map(({ item }) => (
            <GitActionRow
              onConfigure={() => configureAction(item)}
              key={item.id}
              icon="arrow.branch"
              label={item.label}
              disabled={item.disabled}
              onPress={() => void onPressMenuItem(item)}
            />
          ))}
        <GitActionRow
          onConfigure={() => {
            const item = menuItems.find((item) => item.id === "commit");
            if (item) configureAction(item);
          }}
          icon="checkmark.circle"
          label={gt`Commit`}
          description={gitStatus.data?.localStatusError}
          disabled={
            !canWriteSourceControl ||
            busy ||
            !isRepo ||
            Boolean(gitStatus.data?.localStatusError) ||
            !gitStatus.data?.hasWorkingTreeChanges ||
            ((!gitStatus.data?.refName || (isDefaultRef && createFeatureBranchOnMain)) &&
              !canChangeThreadBranch)
          }
          onPress={() => {
            if (!isInspector) navigation.goBack();
            void gitActions.onRunSelectedThreadGitAction({
              action: "commit",
              featureBranch:
                !gitStatus.data?.refName || (isDefaultRef && createFeatureBranchOnMain),
            });
          }}
        />
        <ListRow
          icon="arrow.branch"
          label={gt`Rewrite commits`}
          description="Split and regroup existing branch commits"
          disabled={!canWriteSourceControl || !canChangeThreadBranch || busy || !isRepo}
          onPress={() =>
            navigation.navigate("GitCommit", {
              environmentId: String(environmentId),
              threadId: String(threadId),
              workflow: true,
              ...repositoryParams,
            })
          }
        />
      </ListSection>

      {isRepo && selectedThreadCwd ? (
        <BranchStackControl
          environmentId={environmentId}
          cwd={selectedThreadCwd}
          busy={busy}
          canSwitch={canChangeThreadBranch && canWriteSourceControl}
          hasWorkingTreeChanges={gitStatus.data?.hasWorkingTreeChanges ?? null}
          currentPullRequest={gitStatus.data?.pr ?? null}
          onSwitchBranch={(branch) => {
            void gitActions.onCheckoutSelectedThreadBranch(branch, true);
          }}
          onStart={() => {
            if (!isInspector) navigation.goBack();
          }}
        />
      ) : null}

      {repository === undefined && linkedPrLines.length > 0 ? (
        <ListSection
          title={gt`${select(
            { term: changeRequestTermKind(linkedPrActions.terminology) },
            {
              mr: "Linked merge requests",
              cr: "Linked change requests",
              other: "Linked pull requests",
            },
          )}`}
        >
          {linkedPrLines.map((line, index) => (
            <LinkedPullRequestRow
              key={linkedPullRequestKey(line)}
              line={line}
              separator={index < linkedPrLines.length - 1}
              surfaceClassName="text-grouped-card"
              openPullRequest={openPullRequest}
              actions={linkedPrActions}
            />
          ))}
        </ListSection>
      ) : null}

      {sheetMenuItems.length > 0 || behindCount > 0 ? (
        <ListSection>
          {sheetMenuItems.map(({ item, disabledReason }) => (
            <ListRow
              key={`${item.id}-${item.label}`}
              icon={menuItemIconName(item.icon)}
              label={item.id === "commit" ? gt`Commit dialog…` : item.label}
              description={disabledReason ?? rowStatusDetail(item)}
              disabled={item.disabled}
              onPress={() => void onPressMenuItem(item)}
            />
          ))}
          {behindCount > 0 ? (
            <ListRow
              icon="arrow.down.circle"
              label={gt`Pull latest`}
              description={
                canWriteSourceControl
                  ? gt`${plural(
                      { count: behindCount },
                      {
                        one: part`${{ count: behindCount }} commit behind upstream`,
                        other: part`${{ count: behindCount }} commits behind upstream`,
                      },
                    )}`
                  : gt`This connection cannot change source control.`
              }
              disabled={!canWriteSourceControl || busy || !isRepo}
              onPress={() => void gitActions.onPullSelectedThreadBranch()}
            />
          ) : null}
        </ListSection>
      ) : null}

      {listsRepositories ? (
        <ThreadRepositoryRows
          threadRef={threadRef}
          projectId={selectedThreadProject.id}
          threadCwd={selectedThreadCwd}
          taskFolder={taskFolder}
          reachesTracked={reachesTracked}
          onTaskFolderChange={taskFolderQuery.refresh}
          explainsEmpty={!isRepo}
          onOpen={openRepository}
        />
      ) : null}

      {repository === undefined || isPinnedRepository ? (
        <ListSection>
          {repository === undefined ? (
            <>
              <ListRow
                icon="text.bubble"
                label={gt`Review changes`}
                description={
                  trackedRepositoryCount > 0
                    ? gt`Inspect turn diffs`
                    : gt`Inspect changes, uncommitted edits, and turn diffs`
                }
                disabled={busy || !(isRepo || trackedRepositoryCount > 0)}
                onPress={() => {
                  const params = { environmentId, threadId };
                  if (presentation === "sheet") {
                    navigation.dispatch(StackActions.replace("ThreadReview", params));
                  } else {
                    presentRoute(() =>
                      navigation.dispatch(CommonActions.navigate("ThreadReview", params)),
                    );
                  }
                }}
              />
              <ListRow
                icon="point.topleft.down.curvedto.point.bottomright.up"
                label={gt`Branches & worktrees`}
                description={
                  canChangeThreadBranch
                    ? gt`Switch branch, create branch, or move to a worktree`
                    : gt`View branches and worktrees`
                }
                disabled={busy || !isRepo}
                onPress={() =>
                  presentRoute(() =>
                    navigation.navigate("GitBranches", {
                      environmentId: String(environmentId),
                      threadId: String(threadId),
                    }),
                  )
                }
              />
              {linkedPrActions.canLink ? (
                <ListRow
                  icon="link"
                  label={gt`${select(
                    { term: changeRequestTermKind(linkedPrActions.terminology) },
                    {
                      mr: "Link merge request",
                      cr: "Link change request",
                      other: "Link pull request",
                    },
                  )}`}
                  description={gt`${select(
                    { term: changeRequestTermKind(linkedPrActions.terminology) },
                    {
                      mr: "Attach a merge request by URL or number",
                      cr: "Attach a change request by URL or number",
                      other: "Attach a pull request by URL or number",
                    },
                  )}`}
                  onPress={linkedPrActions.promptLink}
                />
              ) : null}
            </>
          ) : isPinnedRepository ? (
            <ListRow
              icon="pin.slash"
              label={gt`Remove from this thread`}
              description={gt`The repository stays tracked by the project`}
              disabled={busy}
              onPress={() => {
                unpinRepositoryFromThread(threadRef, repository.key);
                navigation.goBack();
              }}
            />
          ) : null}
        </ListSection>
      ) : null}

      {currentWorktreePath ? (
        <ListSection title={gt`Worktree`}>
          <Text selectable textRole="footnote" className="p-4 text-foreground-muted">
            {currentWorktreePath}
          </Text>
        </ListSection>
      ) : null}
    </NativeScrollView>
  );

  const refresh = {
    accessibilityLabel: gt`Refresh repository status`,
    disabled: busy || isRefreshing,
    onPress: () => void handleRefresh(),
  };

  return (
    <SheetPane surface={isInspector ? "screen" : "sheet"}>
      <AppBar
        title={currentBranchLabel}
        subtitle={currentStatusSummary}
        hideBottomBorder={!isInspector}
        onClose={isInspector ? undefined : () => navigation.goBack()}
        refresh={refresh}
      />
      <ScreenContent insetHorizontal={isInspector ? true : undefined}>{content}</ScreenContent>
    </SheetPane>
  );
}
