import { useLocation, useNavigate } from "@tanstack/react-router";
import { T } from "gt-react";
import { MonitorIcon } from "lucide-react";

import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";

export function SidebarMachinesLink() {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const active = useLocation({ select: (location) => location.pathname === "/machines" });
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={active}
          onClick={() => {
            if (isMobile) setOpenMobile(false);
            void navigate({ to: "/machines" });
          }}
        >
          <MonitorIcon />
          <span>
            <T context="sidebar link to the list of connected computers">Machines</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
