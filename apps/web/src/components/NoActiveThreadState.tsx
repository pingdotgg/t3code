import { useEffect, useRef } from "react";
import { PanelLeftIcon } from "lucide-react";
import { T } from "gt-react";

import { Button } from "./ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset, useSidebar, useSidebarVisibility } from "./ui/sidebar";
import { isElectron } from "../env";
import { NotificationBell } from "./notifications/NotificationBell";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

export function NoActiveThreadState() {
  const { isMobile, setOpen, setOpenMobile } = useSidebar();
  const sidebarVisible = useSidebarVisibility();
  // On mobile the sidebar is an off-canvas sheet that defaults closed, which
  // leaves a phone user staring at an empty pane with no visible project list.
  // Open it once on arrival so the projects/threads list is the primary
  // surface; if the user dismisses it we don't force it back open.
  const autoOpenedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the mobile sidebar sheet once when a phone lands here, not on every mobile render
  useEffect(() => {
    if (!isMobile || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    setOpenMobile(true);
  }, [isMobile, setOpenMobile]);

  const openSidebar = () => {
    if (isMobile) {
      setOpenMobile(true);
    } else {
      void setOpen(true);
    }
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          {isElectron ? (
            <span className="text-xs text-muted-foreground/50">
              <T>No active thread</T>
            </span>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-foreground md:text-muted-foreground/60">
                <T>No active thread</T>
              </span>
            </div>
          )}
          <div className="ml-auto">
            <NotificationBell />
          </div>
        </WorkspacePageHeader>

        <Empty className="flex-1">
          <div className="w-full max-w-lg px-8 py-12">
            <EmptyHeader className="max-w-none">
              <EmptyTitle>
                <T>Pick a thread to continue</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Select an existing thread or create a new one to get started.</T>
              </EmptyDescription>
            </EmptyHeader>
            {!sidebarVisible && (
              <div className="mt-6 flex justify-center">
                <Button variant="outline" data-testid="browse-projects" onClick={openSidebar}>
                  <PanelLeftIcon />
                  Browse projects
                </Button>
              </div>
            )}
          </div>
        </Empty>
      </div>
    </SidebarInset>
  );
}
