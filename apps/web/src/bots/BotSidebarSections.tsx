import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { EllipsisIcon, InboxIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../components/ui/sidebar";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useQuietThreadShell } from "../state/entities";
import { useThreadRouteRef } from "../hooks/useThreadRouteTarget";
import { BotAvatar } from "./BotAvatar";
import { isThreadRoutePathname } from "../threadRoutes";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  botEnvironment,
  openBotDialog,
  primaryBotsAtom,
  primaryInboxPendingCountAtom,
  useOpenBotConversation,
} from "./state";
import { botsMessages } from "./messages";

export function SidebarBotInbox() {
  const m = useMessages();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const selected = useLocation({ select: ({ pathname }) => pathname === "/inbox" });
  const pendingCount = useAtomValue(primaryInboxPendingCountAtom);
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
          {pendingCount && AsyncResult.isSuccess(pendingCount) && (
            <span className="ml-auto rounded-md bg-accent px-1.5 text-xs tabular-nums">
              {pendingCount.value}
            </span>
          )}
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

const canCreateBotAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  return environmentId ? get(botEnvironment.create.permissionAtom(environmentId)) : false;
});

export function SidebarBotsSection() {
  const m = useMessages();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const result = useAtomValue(primaryBotsAtom);
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const conversation = useOpenBotConversation(environmentId);
  const pathname = useLocation({ select: (location) => location.pathname });
  const currentThread = useQuietThreadShell(useThreadRouteRef());
  const canCreateBot = useAtomValue(canCreateBotAtom);
  const bots = result ? AsyncResult.getOrElse(result, () => []) : [];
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
        <Button
          variant="ghost"
          size="xs"
          disabled={!canCreateBot}
          onClick={() => {
            if (isMobile) setOpenMobile(false);
            openBotDialog("new");
          }}
        >
          {m(botsMessages.newBot)}
        </Button>
      </div>
      <SidebarMenu>
        {bots.map((bot) => {
          const ref =
            environmentId && bot.conversationThreadId
              ? scopeThreadRef(environmentId, bot.conversationThreadId)
              : null;
          const selected =
            (ref !== null && isThreadRoutePathname(pathname, ref)) ||
            (currentThread?.environmentId === environmentId &&
              currentThread?.projectId === bot.homeProjectId);
          return (
            <SidebarMenuItem key={bot.id} className="flex items-center">
              <SidebarMenuButton
                aria-current={selected ? "page" : undefined}
                isActive={selected}
                disabled={!conversation.canOpen}
                onClick={() =>
                  void conversation.open(bot.id, () => {
                    if (isMobile) setOpenMobile(false);
                  })
                }
              >
                <BotAvatar avatar={bot.avatar} />
                <span className="truncate">{bot.name}</span>
                <span
                  className={
                    bot.status === "enabled"
                      ? "ms-auto size-1.5 rounded-full bg-success"
                      : "ms-auto size-1.5 rounded-full bg-muted-foreground/45"
                  }
                  aria-hidden="true"
                />
                <span className="sr-only">
                  {m(bot.status === "enabled" ? botsMessages.enabled : botsMessages.disabled)}
                </span>
              </SidebarMenuButton>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={m(botsMessages.manageBot)}
                onClick={() => {
                  if (isMobile) setOpenMobile(false);
                  openBotDialog("manage", { botId: bot.id });
                }}
              >
                <EllipsisIcon />
              </Button>
            </SidebarMenuItem>
          );
        })}
      </SidebarMenu>
    </section>
  );
}
