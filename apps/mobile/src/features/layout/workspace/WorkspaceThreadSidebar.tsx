import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { ThreadListTab } from "@t3tools/client-runtime/state/thread-list";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import { use, useState } from "react";

import { scopedThreadKey } from "../../../lib/scopedEntities";
import { uuidv4 } from "../../../lib/uuid";
import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { usePendingTaskListActions } from "../../home/usePendingTaskListActions";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "../adaptive-workspace-context";
import { openSettings } from "../../settings/settings-navigation";
import { ThreadNavigationSidebar } from "../../threads/ThreadNavigationSidebar";
import { openNoProjectDraft } from "../../threads/open-no-project-draft";
import { draftRouteIdentity } from "../../threads/thread-route-state";
import { useOpenThreadPullRequests } from "../../threads/use-open-thread-pull-requests";
import { useSelectWorkspaceDetail } from "./useSelectWorkspaceDetail";

type Route = { readonly name: string; readonly params?: object };
type ThreadRouteParams = ReactNavigation.RootParamList["Thread"];

function shownThreadRoute(state: {
  readonly index: number;
  readonly routes: readonly Route[];
}): ThreadRouteParams | null {
  const route = state.routes.slice(0, state.index + 1).findLast((entry) => entry.name === "Thread");
  return (route?.params as ThreadRouteParams | undefined) ?? null;
}

function threadRouteKey(params: ThreadRouteParams) {
  return params.draft
    ? draftRouteIdentity(params.draft)
    : JSON.stringify([params.environmentId, params.threadId]);
}

function rememberTabDetail(
  details: Map<ThreadListTab, ThreadRouteParams>,
  tab: ThreadListTab,
  params: ThreadRouteParams | null,
) {
  if (params === null) details.delete(tab);
  else details.set(tab, params);
}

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
  const selectThreadRoute = (params: ReactNavigation.RootParamList["Thread"]) =>
    selectDetail({ name: "Thread", params });
  const { openPendingTask } = usePendingTaskListActions(selectThreadRoute);
  // A retained Android tab pane keeps this list mounted while another tab is shown.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  // Each list tab returns to the page it showed last; No project opens a draft the first time.
  const [tabDetails] = useState(() => new Map<ThreadListTab, ThreadRouteParams>());
  const followThreadListTab = (
    from: ThreadListTab,
    to: ThreadListTab,
    environmentId: EnvironmentId | null,
  ) => {
    // A medium window floats the sidebar over the page, and selecting a page closes it.
    if (layout.variant !== "expanded") return;
    const state = navigation.getState();
    const shown = state === undefined ? null : shownThreadRoute(state);
    rememberTabDetail(tabDetails, from, shown);
    const kept = tabDetails.get(to);
    if (kept === undefined) {
      if (to === "no-project") {
        void openNoProjectDraft({ environmentId, focusComposer: false, selectThreadRoute });
      }
      return;
    }
    if (shown === null || threadRouteKey(kept) !== threadRouteKey(shown)) selectThreadRoute(kept);
  };
  return (
    <ThreadNavigationSidebar
      width={layout.listPaneWidth ?? 0}
      visible={panes.primarySidebarVisible && tabActive}
      onRequestVisibility={revealPrimarySidebar}
      selectedThreadKey={selectedThread}
      onOpenSettings={() => openWorkspaceTab("settings")}
      onOpenEnvironmentSettings={() => openSettings(navigation, "SettingsEnvironments")}
      onOpenProjectFilter={() => navigation.navigate("ThreadProjectFilter")}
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
      onOpenThreadPullRequests={openThreadPullRequests}
      onSearchQueryChange={setPrimarySidebarSearchQuery}
      onThreadListTabChange={followThreadListTab}
      searchQuery={primarySidebarSearchQuery}
    />
  );
}
