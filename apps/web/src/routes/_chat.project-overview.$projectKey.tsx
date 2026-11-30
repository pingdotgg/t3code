import { createFileRoute, Link } from "@tanstack/react-router";
import { T } from "gt-react";

import { ProjectDashboard } from "../components/ProjectDashboard";
import { WorkspacePageContainer } from "../components/WorkspacePageContainer";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { isElectron } from "../env";
import { useClientSettings } from "../hooks/useSettings";

export const Route = createFileRoute("/_chat/project-overview/$projectKey")({
  component: ProjectDashboardRoute,
});

function ProjectDashboardRoute() {
  const { projectKey } = Route.useParams();
  const projectOverviewEnabled = useClientSettings((settings) => settings.projectOverviewEnabled);
  if (!projectOverviewEnabled) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            <T>Project overview</T>
          </span>
        </WorkspacePageHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="wide" className="gap-4 sm:pt-9">
            <p className="text-sm text-muted-foreground">
              <T>Project overview is off. Turn it on in Labs to see this project's activity.</T>
            </p>
            <div>
              <Button variant="outline" size="sm" render={<Link to="/settings/labs" />}>
                <T>Open Labs settings</T>
              </Button>
            </div>
          </WorkspacePageContainer>
        </div>
      </SidebarInset>
    );
  }
  return <ProjectDashboard key={projectKey} projectKey={projectKey} />;
}
