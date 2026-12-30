import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link, useLocation } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";

import { useServerConfigs } from "~/state/entities";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../../ui/sidebar";
import { pingViewsOn } from "./pingViews";

/** Ping's own pages, above the conversation list. Nothing while every view's flag is off. */
export function PingViewsNav({
  environmentId,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { views } = pingViewsOn(useServerConfigs().get(environmentId));
  const pathname = useLocation({ select: (location) => location.pathname });
  if (views.length === 0) return null;
  return (
    <nav aria-label={gt`Ping views`} className="mb-4 w-full min-w-0">
      <SidebarMenu>
        {views.map(({ id, icon: Icon, label, to }) => (
          <SidebarMenuItem key={id}>
            <SidebarMenuButton
              variant="tinted"
              isActive={pathname === to}
              render={<Link to={to} onClick={onNavigate} />}
            >
              <Icon aria-hidden />
              <span className="flex-1 truncate">{m(label)}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
    </nav>
  );
}
