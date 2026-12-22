import { useAtomValue } from "@effect/atom-react";
import { formatProjectDisplayName } from "@t3tools/shared/projectPresentation";
import { useProjectPresentation } from "../../lib/useProjectPresentation";
import { uuidv4 } from "../../lib/uuid";
import { use } from "react";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useMemo, useState } from "react";
import { Keyboard, Platform } from "react-native";
import { useGT, useMessages } from "gt-react-native";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import {
  exitThreadSelection,
  IDLE_THREAD_SELECTION,
  type ThreadSelectionState,
} from "@t3tools/client-runtime/state/thread-selection";
import { useThreadSearchHistory } from "./useThreadSearchHistory";

import { useUiTranslation } from "../../lib/useUiTranslation";
import { useProjects } from "../../state/entities";
import { readNewThreadProject } from "../../state/new-thread-project";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import {
  searchThreadShellsAtom,
  steadyNavigationThreadShellsAtom,
  useThreadListOnScreen,
} from "../../state/threads";
import { useLaunchingThreads, usePendingNewTasks } from "../../state/use-pending-new-tasks";
import { useWorkspaceState } from "../../state/workspace";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import { AndroidHomeFabLayout } from "./AndroidHomeFab";
import { HomeScreen } from "./HomeScreen";
import { useHomeListOptions } from "./home-list-options";
import {
  runWhenHomeCovered,
  useAtomValueWhileVisible,
  useHomeRouteVisible,
} from "./home-route-visibility";
import {
  buildHomeProjectScopes,
  resolveHomeProjectFilterSelection,
  shouldBatchThreadUpdates,
  sortHomeProjectScopes,
} from "./homeThreadList";
import { usePendingTaskListActions } from "./usePendingTaskListActions";
import { useThreadListActions } from "./useThreadListActions";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { openSettings } from "../settings/settings-navigation";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { WorkspaceListEmptyDetail } from "../layout/workspace/WorkspaceListEmptyDetail";
import { WorkspaceListHeader } from "../layout/workspace/WorkspaceListHeader";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { useOpenCommandPalette } from "../keyboard/HardwareKeyboardCommandProvider";
import { homeAddProjectTarget, homeListFilterEnvironments } from "./home-list-filter-menu";
import { filterMobileNonBotProjects, isMobileBotThread } from "../bot/bot.logic";

export function HomeRouteScreen() {
  const { capitalizeProjectNames } = useProjectPresentation();
  const gt = useGT();
  const m = useMessages();
  const t = useUiTranslation();
  const nativePrimaryColumn = use(NativePrimaryColumnContext);
  const { layout, setPrimarySidebarSearchQuery, startNewTask } = useAdaptiveWorkspaceLayout();
  const { primarySidebarSearchQuery } = useWorkspacePaneState();
  const selectDetail = useSelectWorkspaceDetail();
  const projects = useProjects();
  // Stop rebuilding the streaming thread list while Thread covers Home.
  const visible = useHomeRouteVisible();
  const threadsTab = useWorkspaceTabsSelector((state) => state.tabs.threads);
  const [localSearchQuery, setLocalSearchQuery] = useState("");
  const searchQuery =
    Platform.OS === "android" ? primarySidebarSearchQuery : (threadsTab?.query ?? localSearchQuery);
  // From the query, not its setters, which the native search bar and recents bypass. Results
  // read live rows, so the held list is off screen and catches up meanwhile.
  const searching = searchQuery.trim().length > 0;
  const threads = useLaunchingThreads(
    useAtomValueWhileVisible(
      searching ? searchThreadShellsAtom : steadyNavigationThreadShellsAtom,
      visible,
    ),
  );
  const { environments: workspaceEnvironments, state: catalogState } = useWorkspaceState();
  const navigation = useNavigation();
  const openCommandPalette = useOpenCommandPalette();
  const selectTab = useSelectWorkspaceTab();
  const workspace = useWorkspaceTabControls();
  const [selection, setSelection] = useState<ThreadSelectionState>(IDLE_THREAD_SELECTION);
  const setSearchQuery = (query: string) => {
    if (Platform.OS === "android") setPrimarySidebarSearchQuery(query);
    else if (workspace) workspace.dispatch({ type: "query", query, tab: "threads" });
    else setLocalSearchQuery(query);
  };
  const { remember: rememberQuery } = useThreadSearchHistory(setSearchQuery);
  // Split layouts keep the query; only the stacked layout opens the thread over the list.
  // Android's search field keeps its own open state, which a cleared query would leave open.
  const clearsSearchOnOpen = Platform.OS !== "android" && !layout.usesSplitView;
  const selectThreadRoute = (params: ReactNavigation.RootParamList["Thread"]) => {
    rememberQuery(searchQuery);
    if (searchQuery !== "" && clearsSearchOnOpen && workspace)
      runWhenHomeCovered(() => workspace.cancelSearch("threads"));
    selectDetail({ name: "Thread", params });
  };
  const handleSelectThread = (thread: EnvironmentThreadShell) =>
    selectThreadRoute({ environmentId: String(thread.environmentId), threadId: String(thread.id) });
  const handleNewThreadOnBranch = (thread: EnvironmentThreadShell) => {
    selectThreadRoute({
      draft: {
        requestId: uuidv4(),
        environmentId: String(thread.environmentId),
        projectId: String(thread.projectId),
        branch: thread.branch,
        worktreePath: thread.worktreePath,
      },
    });
  };

  const threadListActions = useThreadListActions();
  const {
    archiveThread,
    confirmDeleteThread,
    settleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    setThreadAutoSettle,
    moveThread,
    renameThread,
    regenerateThreadTitle,
    unsettleThread,
  } = threadListActions;
  const pendingTasks = usePendingNewTasks();
  const { openPendingTask, confirmDeletePendingTask } =
    usePendingTaskListActions(selectThreadRoute);
  const machines = useAtomValue(
    threadListEnvironmentsAtom,
    (state) => state.machineByEnvironmentId,
  );
  const environments = useMemo(
    () => homeListFilterEnvironments(workspaceEnvironments, machines),
    [machines, workspaceEnvironments],
  );
  const retryEnvironment = useRetryEnvironment();
  // The list streams from connected environments, so pulling refreshes the connections that
  // dropped instead of fetching rows again.
  const refreshThreads = async () => {
    await Promise.all(
      environments
        .filter((environment) => environment.connectionState !== "connected")
        .map((environment) => retryEnvironment(environment.environmentId)),
    );
  };
  const availableEnvironmentIds = useMemo(
    () => new Set(environments.map((environment) => environment.environmentId)),
    [environments],
  );
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const {
    options: listOptions,
    setSelectedEnvironmentId,
    setSelectedProjectKeys,
  } = useHomeListOptions(availableEnvironmentIds);
  const selectedEnvironmentId = listOptions.selectedEnvironmentId;
  const visibleThreads = threads.filter((thread) => !isMobileBotThread(thread, serverConfigs));
  const visibleProjects = useMemo(
    () => filterMobileNonBotProjects(projects, threads, serverConfigs),
    [projects, serverConfigs, threads],
  );
  const projectScopes = useMemo(
    () =>
      buildHomeProjectScopes(
        {
          projects: visibleProjects,
          environmentId: selectedEnvironmentId,
          projectGroupingMode: listOptions.projectGroupingMode,
        },
        m,
      ),
    [listOptions.projectGroupingMode, visibleProjects, selectedEnvironmentId, m],
  );
  const projectFilterOptions = useMemo(
    () =>
      pickableProjectGroups(
        sortHomeProjectScopes({
          scopes: projectScopes,
          threads: visibleThreads,
          pendingTasks: [],
          projectSortOrder: "updated_at",
        }),
      ).map((scope) => ({
        key: scope.key,
        label: scope.representative.isScratch
          ? gt`No project`
          : formatProjectDisplayName(scope.title, capitalizeProjectNames),
      })),
    [capitalizeProjectNames, gt, projectScopes, visibleThreads],
  );
  const { selectedProjectKeys, projectGroupingMode } = listOptions;
  const { selectedProjectScopes, hiddenProjectKeys } = useMemo(
    () =>
      resolveHomeProjectFilterSelection(projectScopes, visibleProjects, {
        selectedProjectKeys,
        projectGroupingMode,
      }),
    [projectScopes, visibleProjects, selectedProjectKeys, projectGroupingMode],
  );
  useThreadListOnScreen(
    visible &&
      !searching &&
      (!layout.usesSplitView || Boolean(nativePrimaryColumn)) &&
      shouldBatchThreadUpdates(
        selectedProjectScopes.length ? selectedProjectScopes : projectScopes,
      ),
  );
  const permittedProjectEnvironments = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const addProjectEnvironmentId = homeAddProjectTarget(
    environments,
    permittedProjectEnvironments,
    selectedEnvironmentId,
  );
  const selectionResetKey = JSON.stringify([
    selectedEnvironmentId,
    selectedProjectScopes.map((scope) => scope.key),
    searchQuery.trim(),
  ]);
  const [lastSelectionResetKey, setLastSelectionResetKey] = useState(selectionResetKey);
  const resetSelection = lastSelectionResetKey !== selectionResetKey;
  if (resetSelection) {
    setLastSelectionResetKey(selectionResetKey);
  }
  const effectiveSelection =
    (resetSelection || !visible) && selection.active ? exitThreadSelection() : selection;
  if (effectiveSelection !== selection) {
    setSelection(effectiveSelection);
  }

  if (layout.usesSplitView && !nativePrimaryColumn) {
    return (
      <WorkspaceListEmptyDetail
        hasConnections={catalogState.hasConnections}
        onAddConnection={() => openSettings(navigation, "SettingsEnvironmentNew")}
        onStartNewTask={startNewTask}
      />
    );
  }

  return (
    <AndroidHomeFabLayout onStartNewTask={startNewTask}>
      <>
        <WorkspaceListHeader
          accessibilityLabel={gt`${{ appName: "T3 Code" }}, Threads`}
          onOpenEnvironments={() => {
            if (Platform.OS === "android") Keyboard.dismiss();
            openSettings(navigation, "SettingsEnvironments");
          }}
          onOpenSettings={Platform.OS === "android" ? () => selectTab("settings") : undefined}
          homeActions={
            Platform.OS === "android"
              ? [
                  {
                    id: "command-palette",
                    title: t("Command palette"),
                    icon: "keyboard",
                    onPress: openCommandPalette,
                  },
                  {
                    id: "add-project",
                    title: t("Add project"),
                    icon: "folder.badge.plus",
                    disabled: addProjectEnvironmentId === null,
                    onPress: () => {
                      if (addProjectEnvironmentId === null) return;
                      Keyboard.dismiss();
                      navigation.dispatch(
                        StackActions.push("AddProject", { environmentId: addProjectEnvironmentId }),
                      );
                    },
                  },
                  {
                    id: "archive",
                    title: t("Archive"),
                    icon: "archivebox",
                    onPress: () => {
                      Keyboard.dismiss();
                      navigation.dispatch(
                        StackActions.push(
                          "SettingsArchive",
                          selectedEnvironmentId
                            ? { environmentId: selectedEnvironmentId }
                            : undefined,
                        ),
                      );
                    },
                  },
                ]
              : undefined
          }
          search={{
            value: searchQuery,
            onChangeText: setSearchQuery,
            placeholder: gt({ context: "search field placeholder" })`Search`,
            accessibilityLabel: gt`Search threads`,
          }}
          selection={{
            environments,
            projects: projectFilterOptions,
            selectedEnvironmentId,
            selectedProjectKeys: selectedProjectScopes.map((scope) => scope.key),
            hiddenProjectKeys,
            onEnvironmentChange: setSelectedEnvironmentId,
            onProjectsChange: setSelectedProjectKeys,
          }}
        />

        <HomeScreen
          bulkActions={threadListActions}
          catalogState={catalogState}
          environments={environments}
          onAddConnection={() => openSettings(navigation, "SettingsEnvironmentNew")}
          onArchiveThread={archiveThread}
          onDeleteThread={confirmDeleteThread}
          onSettleThread={settleThread}
          onSnoozeThread={snoozeThread}
          onUnsnoozeThread={unsnoozeThread}
          onUnsettleThread={unsettleThread}
          onPinThread={pinThread}
          onUnpinThread={unpinThread}
          onSetThreadAutoSettle={setThreadAutoSettle}
          onMoveThread={moveThread}
          onRenameThread={renameThread}
          onRegenerateThreadTitle={regenerateThreadTitle}
          onOpenSettings={() => selectTab("settings")}
          onOpenThread={selectThreadRoute}
          onSearchQueryChange={setSearchQuery}
          onSelectThread={handleSelectThread}
          onSelectPendingTask={openPendingTask}
          onDeletePendingTask={confirmDeletePendingTask}
          onNewThreadOnBranch={handleNewThreadOnBranch}
          onRefresh={refreshThreads}
          onNewThreadInProject={(folderProject) => {
            const project = readNewThreadProject(folderProject);
            selectThreadRoute({
              draft: {
                requestId: uuidv4(),
                environmentId: String(project.environmentId),
                projectId: String(project.id),
                title: project.title,
              },
            });
          }}
          onSelectionChange={setSelection}
          onStartNewTask={startNewTask}
          pendingTasks={pendingTasks}
          projectGroupingMode={listOptions.projectGroupingMode}
          projects={visibleProjects}
          projectSortOrder={listOptions.projectSortOrder}
          searchQuery={searchQuery}
          selectedEnvironmentId={selectedEnvironmentId}
          selectedProjectScopes={selectedProjectScopes}
          selection={effectiveSelection}
          threads={visibleThreads}
          visible={visible}
        />
      </>
    </AndroidHomeFabLayout>
  );
}
