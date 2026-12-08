import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import { use } from "react";

import type { DrawerOrganization } from "../../../persistence/mobile-preferences";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { uuidv4 } from "../../../lib/uuid";
import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { usePendingTaskListActions } from "../../home/usePendingTaskListActions";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "../adaptive-workspace-context";
import { openSettings } from "../../settings/settings-navigation";
import { ThreadNavigationSidebar } from "../../threads/ThreadNavigationSidebar";
import { useOpenThreadPullRequests } from "../../threads/use-open-thread-pull-requests";
import { useSelectWorkspaceDetail } from "./useSelectWorkspaceDetail";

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
export function WorkspaceThreadSidebar(
  props: {
    readonly width?: number;
    readonly visible?: boolean;
    readonly onNavigate?: () => void;
    readonly showProjectGroups?: boolean;
    readonly expandedProjects?: ReadonlySet<string>;
    readonly onToggleProject?: (key: string) => void;
    readonly organization?: DrawerOrganization;
    readonly phoneDrawer?: boolean;
    readonly listBottomInset?: number;
  } = {},
) {
  const navigation = useNavigation();
  const {
    layout,
    setPrimarySidebarSearchQuery,
    revealPrimarySidebar,
    openWorkspaceTab,
    startNewTaskIn,
  } = useAdaptiveWorkspaceLayout();
  const { panes, primarySidebarSearchQuery } = useWorkspacePaneState();
  const selectDetail = useSelectWorkspaceDetail();
  const openThreadPullRequests = useOpenThreadPullRequests();
  const selectedThread = useNavigationState(selectedThreadKey);
  const selectThreadRoute = (params: ReactNavigation.RootParamList["Thread"]) => {
    selectDetail({ name: "Thread", params });
    props.onNavigate?.();
  };
  const { openPendingTask } = usePendingTaskListActions(selectThreadRoute);
  // A retained Android tab pane keeps this list mounted while another tab is shown.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  return (
    <ThreadNavigationSidebar
      showProjectGroups={props.showProjectGroups}
      expandedProjects={props.expandedProjects}
      onToggleProject={props.onToggleProject}
      organization={props.organization}
      phoneDrawer={props.phoneDrawer}
      listBottomInset={props.listBottomInset}
      onNewChatInProject={
        props.showProjectGroups
          ? (project) => {
              props.onNavigate?.();
              startNewTaskIn(project);
            }
          : undefined
      }
      width={props.width ?? layout.listPaneWidth ?? 0}
      visible={(props.visible ?? panes.primarySidebarVisible) && tabActive}
      onRequestVisibility={revealPrimarySidebar}
      selectedThreadKey={selectedThread}
      onOpenSettings={() => {
        props.onNavigate?.();
        openWorkspaceTab("settings");
      }}
      onOpenEnvironmentSettings={() => {
        props.onNavigate?.();
        openSettings(navigation, "SettingsEnvironments");
      }}
      onNewThreadInProject={(project: EnvironmentProject) =>
        selectThreadRoute({
          draft: {
            requestId: uuidv4(),
            environmentId: String(project.environmentId),
            projectId: String(project.id),
            title: project.title,
          },
        })
      }
      onNewThreadOnBranch={(thread: EnvironmentThreadShell) =>
        selectThreadRoute({
          draft: {
            requestId: uuidv4(),
            environmentId: String(thread.environmentId),
            projectId: String(thread.projectId),
            branch: thread.branch,
            worktreePath: thread.worktreePath,
          },
        })
      }
      onOpenPendingTask={openPendingTask}
      onSelectThread={(thread) =>
        selectThreadRoute({
          environmentId: String(thread.environmentId),
          threadId: String(thread.id),
        })
      }
      onOpenThread={selectThreadRoute}
      onOpenThreadPullRequests={(thread, pr) => {
        props.onNavigate?.();
        openThreadPullRequests(thread, pr);
      }}
      onSearchQueryChange={setPrimarySidebarSearchQuery}
      searchQuery={primarySidebarSearchQuery}
    />
  );
}
