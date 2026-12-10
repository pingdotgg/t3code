import { useLocation, useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { InboxIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../components/ui/sidebar";
import { botsMessages } from "./messages";

export function SidebarBotInbox() {
  const m = useMessages();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const selected = useLocation({ select: ({ pathname }) => pathname === "/inbox" });
  return (
    <SidebarMenu className="mt-2" data-sidebar-inbox>
      <SidebarMenuItem>
        <SidebarMenuButton
          aria-current={selected ? "page" : undefined}
          isActive={selected}
          onClick={() => {
            if (isMobile) setOpenMobile(false);
            void navigate({ to: "/inbox" });
          }}
        >
          <InboxIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
          <span>{m(botsMessages.inbox)}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

export function SidebarBotsSection() {
  const m = useMessages();
  return (
    <section
      aria-label={m(botsMessages.name)}
      data-sidebar-bots
      className="mt-2 border-t border-sidebar-border pt-2"
    >
      <div className="flex items-center justify-between gap-1 px-2">
        <h3 className="text-xs font-medium text-sidebar-muted-foreground/80">
          {m(botsMessages.name)}
        </h3>
        <Button variant="ghost" size="xs" disabled>
          {m(botsMessages.newBot)}
        </Button>
      </div>
      <SidebarMenu />
    </section>
  );
}
