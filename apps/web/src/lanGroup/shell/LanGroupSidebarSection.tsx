import type { LanGroupId, LanGroupSummary } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { BotIcon, ChevronDownIcon, CloudOffIcon, PlusIcon, UsersIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { Button } from "../../components/ui/button";
import { useLocalStorage } from "../../hooks/useLocalStorage";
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

const COLLAPSED_KEY = "t3code:sidebar:lan-groups-collapsed";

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

/**
 * “局域网协作”: the groups I host or joined, with create and join, under the board link. It folds
 * away (remembered on this machine); alerts keep coming while it is folded.
 */
export function LanGroupSidebarSection() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { groups, pendingAiRequests } = useLanGroupList();
  const [dialog, setDialog] = useState<"create" | "join" | null>(null);
  const [collapsed, setCollapsed] = useLocalStorage(COLLAPSED_KEY, false, Schema.Boolean);
  const listId = useId();
  const unread = groups.reduce((total, group) => total + group.unread, 0);
  const mentioned = groups.some((group) => group.mentions > 0);
  // Collapsed, the title says what the hidden rows would.
  const toggleLabel = collapsed
    ? [
        gt("LAN groups"),
        ...(unread > 0 ? [gt("{count} unread", { count: unread })] : []),
        ...(mentioned ? [gt("you were mentioned")] : []),
        ...(pendingAiRequests > 0
          ? [
              gt(
                "{count, plural, =1 {one AI request waits for you} other {{count} AI requests wait for you}}",
                { count: pendingAiRequests },
              ),
            ]
          : []),
      ].join(", ")
    : gt("LAN groups");

  const go = (to: () => Promise<void>) => {
    if (isMobile) setOpenMobile(false);
    void to();
  };
  const openGroup = (groupId: LanGroupId) =>
    go(() => navigate({ to: "/lan-group/$groupId", params: { groupId } }));

  return (
    <div className="mt-1 flex flex-col">
      <div className="flex h-8 items-center gap-1 ps-2 pe-0.5">
        <h2 className="min-w-0 flex-1">
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-controls={collapsed ? undefined : listId}
            aria-label={toggleLabel}
            onClick={() => setCollapsed((current) => !current)}
            className="flex h-6 w-full min-w-0 cursor-pointer items-center gap-1 rounded-md text-start text-xs font-medium text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <span className="min-w-0 truncate">
              <T>LAN groups</T>
            </span>
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 shrink-0 transition-transform", collapsed && "-rotate-90")}
            />
            {collapsed ? (
              <span aria-hidden className="ms-auto flex shrink-0 items-center gap-1 pe-1">
                {mentioned ? (
                  <span className={cn(COUNT_BADGE, "gap-px bg-primary text-primary-foreground")}>
                    @{unread > 99 ? "99+" : unread}
                  </span>
                ) : unread > 0 ? (
                  <span className="text-xs font-normal tabular-nums">
                    {unread > 99 ? "99+" : unread}
                  </span>
                ) : null}
                {pendingAiRequests > 0 ? (
                  <span className={cn(COUNT_BADGE, "bg-warning text-white")}>
                    {pendingAiRequests > 99 ? "99+" : pendingAiRequests}
                  </span>
                ) : null}
              </span>
            ) : null}
          </button>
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
      {collapsed ? null : (
        <SidebarMenu id={listId}>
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
      )}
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
