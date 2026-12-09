import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";

import type { IssuesSearch } from "../issue/IssuesPage";
import { readIssueListPreferences, type IssueListPreferences } from "../issue/issueListPreferences";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useSidebarMobile } from "../ui/sidebar";
import { useNavigateToMainApp } from "./mainAppLocation";

interface FocusProjectRef {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/** Opens the app's pages from the rail and the sidebar footer, closing the phone sheet first. */
export function useAppPageNavigation() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const closeMobileSidebar = () => {
    if (isMobile) setOpenMobile(false);
  };

  return {
    openSettings: () => {
      closeMobileSidebar();
      void navigate({ to: "/settings" });
    },
    openUsage: () => {
      closeMobileSidebar();
      void navigate({ to: "/usage" });
    },
    openPullRequests: () => {
      closeMobileSidebar();
      void navigate({ to: "/pull-requests", search: readPullRequestListPreferences() });
    },
    /** Work items with the remembered list, or with `search` such as a saved view's. */
    openWorkItems: (search?: IssueListPreferences | IssuesSearch) => {
      closeMobileSidebar();
      if (search) {
        void navigate({ to: "/issues", search });
        return;
      }
      const { who, status, order, azureDevOps } = readIssueListPreferences();
      void navigate({
        to: "/issues",
        search: { who, status, order, azureDevOps, host: "dev.azure.com" },
      });
    },
    /** The My sprint page, with its Today summary, for the project. */
    openMySprint: (project: FocusProjectRef) => {
      closeMobileSidebar();
      void navigate({
        to: "/my-sprint",
        search: { environmentId: project.environmentId, projectId: project.projectId },
      });
    },
    /** The Daily page for the project: the latest update unless `date` names a day. */
    openDaily: (
      project: FocusProjectRef,
      options: { readonly date?: string | null; readonly standup?: boolean } = {},
    ) => {
      closeMobileSidebar();
      void navigate({
        to: "/daily",
        search: {
          environmentId: project.environmentId,
          projectId: project.projectId,
          ...(options.date ? { date: options.date } : {}),
          ...(options.standup ? { standup: true as const } : {}),
        },
      });
    },
    openThread: (ref: ScopedThreadRef) => {
      closeMobileSidebar();
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    },
    backToMainApp: () => {
      closeMobileSidebar();
      void navigateToMainApp();
    },
  };
}
