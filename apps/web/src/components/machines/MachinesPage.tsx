import { Link } from "@tanstack/react-router";
import { ServerCogIcon } from "lucide-react";

import { useSidebarMachines } from "../sidebar/useSidebarMachines";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { isElectron } from "../../env";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { MachinesTable } from "./MachinesTable";
import { t } from "~/i18n";

export function MachinesPage() {
  const machines = useSidebarMachines();
  return (
    <SidebarInset
      {...workspaceAreaProps("machines-page", 1, t("Machines"))}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <WorkspaceBreadcrumb ariaLabel={t("Machines breadcrumb")}>
          <WorkspaceBreadcrumbItem current>
            <h1>{t("Machines")}</h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <Button
          render={<Link to="/settings/connections" />}
          aria-label={t("Machines & access")}
          title={t("Machines & access")}
          variant="outline"
          size="xs"
          className="ml-auto"
        >
          <ServerCogIcon aria-hidden className="size-4 @min-[22rem]/page-header:hidden" />
          <span className="hidden @min-[22rem]/page-header:inline">{t("Machines & access")}</span>
        </Button>
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <WorkspacePageContainer width="full">
          {machines.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>{t("No machines connected")}</EmptyTitle>
                <EmptyDescription>
                  {t("Add a machine in Settings → Machines & access to see its resources.")}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <MachinesTable machines={machines} />
          )}
        </WorkspacePageContainer>
      </div>
    </SidebarInset>
  );
}
