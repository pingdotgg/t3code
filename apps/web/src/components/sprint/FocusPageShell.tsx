import { useGT } from "gt-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";

import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer, type WorkspacePageWidth } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

/**
 * The My sprint and Daily pages' frame, as the Work items page draws its own: a titlebar header
 * with the page and project as a breadcrumb and the page's actions, over a scrolling body.
 */
export function FocusPageShell({
  area,
  title,
  projectTitle,
  actions,
  width = "expanded",
  children,
}: {
  area: string;
  title: string;
  projectTitle: string | null;
  actions?: ReactNode;
  width?: WorkspacePageWidth;
  children: ReactNode;
}) {
  const gt = useGT();
  return (
    <SidebarInset
      {...workspaceAreaProps(area, 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`${{ title }} breadcrumb`}>
            <WorkspaceBreadcrumbItem current={projectTitle === null}>
              <h1 className="truncate">{title}</h1>
            </WorkspaceBreadcrumbItem>
            {projectTitle === null ? null : (
              <>
                <WorkspaceBreadcrumbSeparator />
                <WorkspaceBreadcrumbItem current className="min-w-10">
                  <WorkspaceBreadcrumbText>{projectTitle}</WorkspaceBreadcrumbText>
                </WorkspaceBreadcrumbItem>
              </>
            )}
          </WorkspaceBreadcrumb>
          <div className="min-w-0 flex-1" />
          {actions ? (
            <div
              className="flex items-center gap-1.5 [-webkit-app-region:no-drag]"
              data-workspace-titlebar-controls
            >
              {actions}
            </div>
          ) : null}
        </WorkspacePageHeader>
        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width={width} className="min-h-full gap-6">
            {children}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}

/** A focus page's empty state, as the Work items page shows its own. */
export function FocusPageEmpty({
  icon: Icon,
  title,
  description,
}: {
  icon: LucideIcon;
  title: string;
  description?: ReactNode;
}) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <Icon aria-hidden />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        {description ? <EmptyDescription>{description}</EmptyDescription> : null}
      </EmptyHeader>
    </Empty>
  );
}
