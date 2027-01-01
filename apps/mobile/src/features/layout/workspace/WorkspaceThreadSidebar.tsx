import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import { use } from "react";

import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useStableCallback } from "../../../lib/useStableCallback";
import { uuidv4 } from "../../../lib/uuid";
import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { usePendingTaskListActions } from "../../home/usePendingTaskListActions";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "../adaptive-workspace-context";
import { openSettings } from "../../settings/settings-navigation";
import { ThreadNavigationSidebar } from "../../threads/ThreadNavigationSidebar";
import { useOpenThreadPullRequests } from "../../threads/use-open-thread-pull-requests";
import { useSelectWorkspaceDetail } from "./useSelectWorkspaceDetail";
import { readNewThreadProject } from "../../../state/new-thread-project";

type Route = { readonly name: string; readonly params?: object };

function selectedThreadKey(state: { readonly index: number; readonly routes: readonly Route[] }) {
  const params = state.routes
    .slice(0, state.index + 1)
    .findLast((route) => route.name.startsWith("Thread"))?.params;
  if (
    !params ||
    !("environmentId" in params) ||
    !("threadId" in params) ||
    typeof params.environmentId !== "string" ||
    typeof params.threadId !== "string"
  ) {
    return null;
  }
  try {
    return scopedThreadKey(
      EnvironmentId.make(params.environmentId),
      ThreadId.make(params.threadId),
    );
  } catch {
    return null;
  }
}

/** The thread list in the workspace's sidebar column. */
export function WorkspaceThreadSidebar() {
  const navigation = useNavigation();
  const { layout, setPrimarySidebarSearchQuery, revealPrimarySidebar, openWorkspaceTab } =
    useAdaptiveWorkspaceLayout();
  const { panes, primarySidebarSearchQuery } = useWorkspacePaneState();
  const selectDetail = useSelectWorkspaceDetail();
  const openThreadPullRequests = useOpenThreadPullRequests();
  const selectedThread = useNavigationState(selectedThreadKey);
  const selectThreadRoute = useStableCallback((params: ReactNavigation.RootParamList["Thread"]) =>
    selectDetail({ name: "Thread", params }),
  );
  const { openPendingTask } = usePendingTaskListActions(selectThreadRoute);
  const openSettingsPage = useStableCallback(() => openWorkspaceTab("settings"));
  const openEnvironmentSettings = useStableCallback(() =>
    openSettings(navigation, "SettingsEnvironments"),
  );
  const handleNewThreadInGroup = useStableCallback(
    (group: ThreadGroup, projectRef: ScopedProjectRef) =>
      selectThreadRoute({
        draft: {
          requestId: uuidv4(),
          environmentId: String(projectRef.environmentId),
          projectId: String(projectRef.projectId),
          group,
        },
      }),
  );
  const handleNewThreadInProject = useStableCallback((folderProject: EnvironmentProject) => {
    const project = readNewThreadProject(folderProject);
    selectThreadRoute({
      draft: {
        requestId: uuidv4(),
        environmentId: String(project.environmentId),
        projectId: String(project.id),
        title: project.title,
      },
    });
  });
  const handleNewThreadOnBranch = useStableCallback((thread: EnvironmentThreadShell) =>
    selectThreadRoute({
      draft: {
        requestId: uuidv4(),
        environmentId: String(thread.environmentId),
        projectId: String(thread.projectId),
        branch: thread.branch,
        worktreePath: thread.worktreePath,
      },
    }),
  );
  const handleSelectThread = useStableCallback((thread: EnvironmentThreadShell) =>
    selectThreadRoute({
      environmentId: String(thread.environmentId),
      threadId: String(thread.id),
    }),
  );
  const handleOpenPendingTask = useStableCallback(openPendingTask);
  const handleSearchQueryChange = useStableCallback(setPrimarySidebarSearchQuery);
  // A retained Android tab pane keeps this list mounted while another tab is shown.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  return (
    <ThreadNavigationSidebar
      width={layout.listPaneWidth ?? 0}
      visible={panes.primarySidebarVisible && tabActive}
      onRequestVisibility={revealPrimarySidebar}
      selectedThreadKey={selectedThread}
      onOpenSettings={openSettingsPage}
      onOpenEnvironmentSettings={openEnvironmentSettings}
      onNewThreadInGroup={handleNewThreadInGroup}
      onNewThreadInProject={handleNewThreadInProject}
      onNewThreadOnBranch={handleNewThreadOnBranch}
      onOpenPendingTask={handleOpenPendingTask}
      onSelectThread={handleSelectThread}
      onOpenThread={selectThreadRoute}
      onOpenThreadPullRequests={openThreadPullRequests}
      onSearchQueryChange={handleSearchQueryChange}
      searchQuery={primarySidebarSearchQuery}
    />
  );
}
