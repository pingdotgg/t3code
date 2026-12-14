import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useMessages } from "gt-react";
import { CalendarClockIcon } from "~/lib/appIcons";

import {
  useHiddenNavigationEntries,
  WEB_NAVIGATION_ENTRY_LABELS,
} from "../../hooks/useHiddenNavigationEntries";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { SidebarWorkflowsMenuItem } from "./SidebarWorkflowsEntry";

export function SidebarWorkspaceNav({
  scopedProjectName,
  pullRequestsScoped,
  issuesScoped,
  onOpenPullRequests,
  onOpenIssues,
}: {
  readonly scopedProjectName: string | null;
  readonly pullRequestsScoped: boolean;
  readonly issuesScoped: boolean;
  readonly onOpenPullRequests: () => void;
  readonly onOpenIssues: () => void;
}) {
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const workflowEnvironmentIds = useWorkflowEnvironmentIds();
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const m = useMessages();

  const showPullRequests = pullRequestsSupported && !hiddenEntries.includes("pullRequests");
  const showIssues = issuesSupported && !hiddenEntries.includes("issues");
  const showWorkflows = workflowEnvironmentIds.length > 0;
  const showAutomations = !hiddenEntries.includes("automations");

  if (!showPullRequests && !showIssues && !showWorkflows && !showAutomations) return null;

  const isPullRequestsActive = pathname === "/pull-requests";
  const isIssuesActive = pathname === "/issues";
  const isAutomationsActive = pathname === "/settings/scheduled-tasks";
  const automationsLabel = m(WEB_NAVIGATION_ENTRY_LABELS.automations);

  return (
    <div className="border-b border-sidebar-border/60 pb-2">
      <SidebarMenu>
        {showPullRequests ? (
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={isPullRequestsActive}
              aria-current={isPullRequestsActive ? "page" : undefined}
              tooltip={{ children: <T>Pull requests</T> }}
              onClick={onOpenPullRequests}
            >
              <PullRequestGlyph.pullRequest aria-hidden />
              <span className="min-w-0 flex-1 truncate">
                <T>Pull requests</T>
              </span>
              {pullRequestsScoped && scopedProjectName ? (
                <span
                  aria-hidden
                  className="max-w-28 shrink-0 truncate rounded-full bg-sidebar-control-surface px-1.5 py-0.5 text-2xs font-normal text-sidebar-muted-foreground group-data-[collapsible=icon]:hidden"
                >
                  {scopedProjectName}
                </span>
              ) : null}
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
        {showIssues ? (
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={isIssuesActive}
              aria-current={isIssuesActive ? "page" : undefined}
              tooltip={{
                children: <T context="sidebar link to the list of issues">Issues</T>,
              }}
              onClick={onOpenIssues}
            >
              <IssueGlyph.issue aria-hidden />
              <span className="min-w-0 flex-1 truncate">
                <T context="sidebar link to the list of issues">Issues</T>
              </span>
              {issuesScoped && scopedProjectName ? (
                <span
                  aria-hidden
                  className="max-w-28 shrink-0 truncate rounded-full bg-sidebar-control-surface px-1.5 py-0.5 text-2xs font-normal text-sidebar-muted-foreground group-data-[collapsible=icon]:hidden"
                >
                  {scopedProjectName}
                </span>
              ) : null}
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
        {showWorkflows ? <SidebarWorkflowsMenuItem /> : null}
        {showAutomations ? (
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={isAutomationsActive}
              aria-current={isAutomationsActive ? "page" : undefined}
              tooltip={{ children: automationsLabel }}
              onClick={() => {
                if (isMobile) setOpenMobile(false);
                void navigate({ to: "/settings/scheduled-tasks" });
              }}
            >
              <CalendarClockIcon aria-hidden />
              <span className="min-w-0 flex-1 truncate">{automationsLabel}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </SidebarMenu>
    </div>
  );
}
