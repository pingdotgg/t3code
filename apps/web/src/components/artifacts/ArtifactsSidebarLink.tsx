import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import { LayersIcon } from "lucide-react";

import { useServerConfigs } from "~/state/entities";

import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../ui/sidebar";

/** Opens the library. Hidden until a connected machine has one. */
export function ArtifactsSidebarLink(props: { readonly pathname: string }) {
  const { isMobile, setOpenMobile } = useSidebar();
  const supported = [...useServerConfigs().values()].some(
    (config) => config.environment.capabilities.artifacts === true,
  );
  if (!supported) return null;
  return (
    <SidebarGroup>
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton
            isActive={props.pathname.startsWith("/artifacts")}
            render={<Link to="/artifacts" search={{}} />}
            onClick={() => {
              if (isMobile) setOpenMobile(false);
            }}
          >
            <LayersIcon aria-hidden />
            <span>
              <T>Artifacts</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarGroup>
  );
}
