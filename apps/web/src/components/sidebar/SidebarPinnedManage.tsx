import { teamRelayBotState } from "@t3tools/contracts/teamRelay";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link, useLocation, useSearch } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  BuildingIcon,
  ClipboardCheckIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { COMMS_TAB_PATHS, isRelayAdminRole } from "../comms/comms.logic";
import { useCommsTabs } from "../comms/useCommsTabs";
import {
  handleSplitAltClick,
  handleSplitAuxClick,
  handleSplitKeyDown,
  showSplitContextMenu,
} from "../split/openInSplit";
import { splitDragSourceProps } from "../split/useSplitDrag";
import type { PaneTarget } from "../split/paneTargets";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import type { AppSection } from "./mainAppLocation";

interface PinnedManageEntry {
  readonly key: string;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly to: "/messaging/people" | "/messaging/org" | "/messaging/compliance" | "/bots/org";
  readonly search?: { readonly tab?: "approvals" };
  readonly target: PaneTarget;
  readonly isActive: boolean;
  readonly trailing?: ReactNode;
}

/**
 * Zone 5: Mode-scoped Manage tray pinned directly above the persistent sidebar footer, outside
 * ScrollArea. Code mode renders nothing (0px); unauthorized entries are omitted from the DOM.
 */
export function SidebarPinnedManage({
  mode,
  onNavigate,
}: {
  readonly mode: AppSection;
  readonly onNavigate: () => void;
}) {
  if (mode === "code") return null;
  if (mode === "messaging") return <MessagingPinnedManage onNavigate={onNavigate} />;
  return <BotsPinnedManage onNavigate={onNavigate} />;
}

function MessagingPinnedManage({ onNavigate }: { readonly onNavigate: () => void }) {
  const gt = useGT();
  const environmentId = useTeamRelayChatEnvironmentId();
  const { status, tabs } = useCommsTabs(environmentId);
  const pathname = useLocation({ select: (location) => location.pathname });

  if (status?.state !== "connected" || environmentId === null) return null;
  const isAdmin = isRelayAdminRole(status.identity?.orgRole ?? null);
  const complianceActive = status.complianceSession !== null;

  const entries: PinnedManageEntry[] = [];
  if (tabs.includes("people")) {
    entries.push({
      key: "people",
      label: isAdmin
        ? gt({ context: "Messaging sidebar entry" })`People`
        : gt({ context: "Messaging sidebar entry" })`Invite requests`,
      icon: UsersIcon,
      to: COMMS_TAB_PATHS.people,
      target: { kind: "messaging-manage", environmentId, tab: "people" },
      isActive: pathname === COMMS_TAB_PATHS.people,
    });
  }
  if (tabs.includes("org")) {
    entries.push({
      key: "org",
      label: gt({ context: "Messaging sidebar entry" })`Org & migration`,
      icon: BuildingIcon,
      to: COMMS_TAB_PATHS.org,
      target: { kind: "messaging-manage", environmentId, tab: "org" },
      isActive: pathname === COMMS_TAB_PATHS.org,
    });
  }
  if (tabs.includes("compliance")) {
    entries.push({
      key: "compliance",
      label: gt({ context: "Messaging sidebar entry" })`Compliance`,
      icon: ShieldIcon,
      to: COMMS_TAB_PATHS.compliance,
      target: { kind: "messaging-manage", environmentId, tab: "compliance" },
      isActive: pathname === COMMS_TAB_PATHS.compliance,
      trailing: complianceActive ? (
        <span
          aria-label={gt`Compliance session active`}
          className="ms-auto size-1.5 shrink-0 rounded-full bg-success"
        />
      ) : null,
    });
  }

  return (
    <PinnedManageTray ariaLabel={gt`Manage Messaging`} entries={entries} onNavigate={onNavigate} />
  );
}

function BotsPinnedManage({ onNavigate }: { readonly onNavigate: () => void }) {
  const environmentId = useTeamRelayChatEnvironmentId();
  if (environmentId === null) return null;
  return <BotsPinnedManageConnected environmentId={environmentId} onNavigate={onNavigate} />;
}

function BotsPinnedManageConnected({
  environmentId,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { status, tabs } = useCommsTabs(environmentId);
  const pathname = useLocation({ select: (location) => location.pathname });
  const search = useSearch({ strict: false }) as { readonly tab?: string };
  const isConnected = status?.state === "connected";
  const relayBots = useEnvironmentQuery(
    isConnected ? teamRelayEnvironment.bots({ environmentId, input: {} }) : null,
    messages,
  );

  if (!isConnected) return null;
  const isAdmin = isRelayAdminRole(status.identity?.orgRole ?? null);
  const bots = relayBots.data ?? [];
  const pendingApprovals = bots.filter(
    (bot) => bot.kind === "team" && teamRelayBotState(bot) === "pending",
  ).length;
  const hasFleetTools = tabs.includes("bots") || bots.length > 0;
  const onBotsOrg = pathname === COMMS_TAB_PATHS.bots;

  const entries: PinnedManageEntry[] = [];
  if (isAdmin) {
    entries.push({
      key: "approvals",
      label: gt({ context: "Bots sidebar entry" })`Team bot approvals`,
      icon: ClipboardCheckIcon,
      to: COMMS_TAB_PATHS.bots,
      search: { tab: "approvals" },
      target: { kind: "bot-org", tab: "approvals" },
      isActive: onBotsOrg && search.tab === "approvals",
      trailing:
        pendingApprovals > 0 ? (
          <span
            aria-label={gt`${{ count: pendingApprovals }} pending`}
            className="ms-auto inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning/20 px-1 text-2xs font-semibold text-warning-foreground tabular-nums"
          >
            {pendingApprovals > 99 ? "99+" : pendingApprovals}
          </span>
        ) : null,
    });
  }
  if (hasFleetTools) {
    entries.push({
      key: "fleet",
      label: gt({ context: "Bots sidebar entry" })`Fleet tools`,
      icon: SlidersHorizontalIcon,
      to: COMMS_TAB_PATHS.bots,
      search: {},
      target: { kind: "bot-org", tab: "fleet" },
      isActive: onBotsOrg && search.tab !== "approvals",
    });
  }

  return <PinnedManageTray ariaLabel={gt`Manage Bots`} entries={entries} onNavigate={onNavigate} />;
}

function PinnedManageTray({
  ariaLabel,
  entries,
  onNavigate,
}: {
  readonly ariaLabel: string;
  readonly entries: ReadonlyArray<PinnedManageEntry>;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  if (entries.length === 0) return null;

  return (
    <div
      data-sidebar-zone="manage"
      className="shrink-0 border-t border-sidebar-border/60 border-b border-b-sidebar-border/40 px-(--sidebar-content-inset) pt-2 pb-1.5"
    >
      <p className="px-2 pb-1 text-2xs font-medium tracking-wide text-sidebar-muted-foreground">
        {gt`Manage`}
      </p>
      <SidebarMenu aria-label={ariaLabel}>
        {entries.map((entry) => {
          const Icon = entry.icon;
          const dragProps = splitDragSourceProps({
            kind: "target",
            target: entry.target,
            title: entry.label,
          });
          const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
            if (handleSplitAltClick(event, entry.target, entry.label)) return;
            onNavigate();
          };
          const handleAuxClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
            handleSplitAuxClick(event, entry.target, entry.label);
          };
          const handleKeyDown = (event: React.KeyboardEvent<HTMLAnchorElement>) => {
            handleSplitKeyDown(event, entry.target, entry.label);
          };
          const handleContextMenu = (event: React.MouseEvent<HTMLAnchorElement>) => {
            void showSplitContextMenu(event, entry.target, entry.label);
          };
          const link =
            entry.to === "/bots/org" ? (
              <Link
                to="/bots/org"
                search={entry.search ?? {}}
                {...dragProps}
                onClick={handleClick}
                onAuxClick={handleAuxClick}
                onKeyDown={handleKeyDown}
                onContextMenu={handleContextMenu}
                data-sidebar-row={`manage:${entry.key}`}
              />
            ) : (
              <Link
                to={entry.to}
                {...dragProps}
                onClick={handleClick}
                onAuxClick={handleAuxClick}
                onKeyDown={handleKeyDown}
                onContextMenu={handleContextMenu}
                data-sidebar-row={`manage:${entry.key}`}
              />
            );
          return (
            <SidebarMenuItem key={entry.key}>
              <SidebarMenuButton
                variant="utility"
                isActive={entry.isActive}
                aria-current={entry.isActive ? "page" : undefined}
                render={link}
              >
                <Icon className="mx-px size-3.5" />
                <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                {entry.trailing}
              </SidebarMenuButton>
            </SidebarMenuItem>
          );
        })}
      </SidebarMenu>
    </div>
  );
}
