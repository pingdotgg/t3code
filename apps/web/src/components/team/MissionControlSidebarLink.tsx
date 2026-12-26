import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import { RadioIcon } from "lucide-react";

import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../ui/sidebar";

/** Opens Mission Control: live team presence, machine mesh, active runs, and inbox. */
export function MissionControlSidebarLink(props: { readonly pathname: string }) {
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <SidebarGroup>
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton
            isActive={props.pathname.startsWith("/team")}
            render={<Link to="/team" />}
            onClick={() => {
              if (isMobile) setOpenMobile(false);
            }}
          >
            <RadioIcon aria-hidden />
            <span>
              <T>Mission Control</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarGroup>
  );
}
