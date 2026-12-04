import type { LanGroupId, LanGroupSummary } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { BotIcon, CloudOffIcon, PlusIcon, UsersIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../../components/ui/sidebar";
import { useLanGroupList } from "../client/hooks";
import { LanGroupFormDialog } from "./LanGroupFormDialogs";
import { LanGroupMentionNotifier } from "./LanGroupMentionNotifier";

const COUNT_BADGE =
  "flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-3xs leading-none font-semibold tabular-nums";

function GroupRow({
  group,
  active,
  onOpen,
}: {
  readonly group: LanGroupSummary;
  readonly active: boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const label =
    group.mentions > 0
      ? gt("{name}, {count} unread, you were mentioned", {
          name: group.name,
          count: group.unread,
        })
      : group.unread > 0
        ? gt("{name}, {count} unread", { name: group.name, count: group.unread })
        : group.name;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={active} aria-label={label} onClick={onOpen}>
        <UsersIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
        <span className="min-w-0 flex-1 truncate">{group.name}</span>
        {group.connection === "offline" ? (
          <CloudOffIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        ) : null}
        {group.mentions > 0 ? (
          <span
            aria-hidden
            className={cn(COUNT_BADGE, "gap-px bg-primary text-primary-foreground")}
          >
            @{group.unread > 99 ? "99+" : group.unread}
          </span>
        ) : group.unread > 0 ? (
          <span aria-hidden className="shrink-0 text-xs font-normal tabular-nums">
            {group.unread > 99 ? "99+" : group.unread}
          </span>
        ) : null}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** “局域网协作”: the groups I host or joined, with create and join, under the board link. */
export function LanGroupSidebarSection() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { groups, pendingAiRequests } = useLanGroupList();
  const [dialog, setDialog] = useState<"create" | "join" | null>(null);

  const go = (to: () => Promise<void>) => {
    if (isMobile) setOpenMobile(false);
    void to();
  };
  const openGroup = (groupId: LanGroupId) =>
    go(() => navigate({ to: "/lan-group/$groupId", params: { groupId } }));

  return (
    <div className="mt-1 flex flex-col">
      <div className="flex h-8 items-center gap-1 ps-2 pe-0.5">
        <h2 className="min-w-0 flex-1 truncate text-xs font-medium text-sidebar-muted-foreground">
          <T>LAN groups</T>
        </h2>
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Create or join a group")}
              />
            }
          >
            <PlusIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => setDialog("create")}>
              <T>Create a group</T>
            </MenuItem>
            <MenuItem onClick={() => setDialog("join")}>
              <T>Join with an invite link</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
      <SidebarMenu>
        {groups.map((group) => (
          <GroupRow
            key={group.groupId}
            group={group}
            active={pathname === `/lan-group/${group.groupId}`}
            onOpen={() => openGroup(group.groupId)}
          />
        ))}
        {pendingAiRequests > 0 ? (
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={pathname === "/settings/personal-ai"}
              aria-label={gt(
                "{count, plural, =1 {One AI request waits for you} other {{count} AI requests wait for you}}",
                { count: pendingAiRequests },
              )}
              onClick={() => go(() => navigate({ to: "/settings/personal-ai" }))}
            >
              <BotIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
              <span className="min-w-0 flex-1 truncate">
                <T>AI requests</T>
              </span>
              <span aria-hidden className={cn(COUNT_BADGE, "bg-warning text-white")}>
                {pendingAiRequests > 99 ? "99+" : pendingAiRequests}
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </SidebarMenu>
      {dialog !== null ? (
        <LanGroupFormDialog
          kind={dialog}
          onClose={() => setDialog(null)}
          onDone={(groupId) => {
            setDialog(null);
            openGroup(groupId);
          }}
        />
      ) : null}
      <LanGroupMentionNotifier groupIds={groups.map((group) => group.groupId)} onOpen={openGroup} />
    </div>
  );
}
