import { useNavigate } from "@tanstack/react-router";
import { ActivityIcon } from "lucide-react";

import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../../components/ui/sidebar";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";

const LABEL = "System";

/** Sidebar footer button that opens the System monitor modal. */
export function SidebarSystemMonitorItem() {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const open = () => {
    if (isMobile) setOpenMobile(false);
    void navigate({ to: "/system" });
  };
  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton aria-label={LABEL} onClick={open} size="icon">
            <ActivityIcon />
          </SidebarMenuButton>
        }
        label={LABEL}
      />
    </SidebarMenuItem>
  );
}
