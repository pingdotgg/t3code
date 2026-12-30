import {
  matchSharedThreadRows,
  type SharedThreadRow,
} from "@t3tools/client-runtime/state/team-relay-shared-threads";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import * as Schema from "effect/Schema";
import type { ReactNode } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useNowMinuteSeconds } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { useSharedThreadMenu } from "../sharedThread/useSharedThreadMenu";
import { useSharedThreadRows } from "../sharedThread/useSharedThreadRows";
import { handleSplitAltClick, handleSplitAuxClick, handleSplitKeyDown } from "../split/openInSplit";
import { paneTargetKey, type PaneTarget } from "../split/paneTargets";
import { splitDragSourceProps } from "../split/useSplitDrag";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

const EXPANDED_KEY = "t3code:sidebar:shared-threads-expanded";

/**
 * Threads other people shared, in the Threads list. Folded, it keeps the open thread and unread
 * ones. `fallback` shows when a search finds none of them.
 */
export function SidebarSharedThreads({
  searchQuery = "",
  fallback = null,
  onNavigate,
}: {
  readonly searchQuery?: string;
  readonly fallback?: ReactNode;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const { environmentId, openGroupId, rows } = useSharedThreadRows();
  const [expanded, setExpanded] = useLocalStorage(EXPANDED_KEY, true, Schema.Boolean);
  const searching = searchQuery.trim() !== "";
  const matching = matchSharedThreadRows(rows, searchQuery);
  if (environmentId === null || matching.length === 0) return fallback;
  const open = searching || expanded;
  const shown = open
    ? matching
    : matching.filter((row) => row.unread || row.groupId === openGroupId);
  return (
    <section aria-label={gt`Shared threads`} className="mb-2 grid gap-px">
      <CollapsibleSectionHeader
        {...(!searching ? { expanded, onClick: () => setExpanded(!expanded) } : {})}
        accessory={
          <span className="shrink-0 text-2xs tabular-nums opacity-75">{matching.length}</span>
        }
      >
        <T>Shared threads</T>
      </CollapsibleSectionHeader>
      <SidebarMenu>
        {shown.map((row) => (
          <SharedThreadLink
            key={row.key}
            environmentId={environmentId}
            row={row}
            active={row.groupId === openGroupId}
            onNavigate={onNavigate}
          />
        ))}
      </SidebarMenu>
    </section>
  );
}

function SharedThreadLink({
  environmentId,
  row,
  active,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly row: SharedThreadRow;
  readonly active: boolean;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteSeconds();
  const { openMenu } = useSharedThreadMenu(environmentId);
  const target: PaneTarget = { kind: "shared-thread", environmentId, groupId: row.groupId };
  const time =
    row.lastActivityAt === 0
      ? ""
      : formatRelativeTimeLabel(
          new Date(row.lastActivityAt * 1000).toISOString(),
          m,
          Math.max(now, row.lastActivityAt) * 1000,
        );
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="lg"
        variant="tinted"
        isActive={active}
        data-sidebar-row={`shared:${row.groupId}`}
        data-pane-target-key={paneTargetKey(target)}
        data-unread={row.unread || undefined}
        render={
          <Link
            to="/shared/$groupId"
            params={{ groupId: row.groupId }}
            {...splitDragSourceProps({ kind: "target", target, title: row.title })}
            onClick={(event) => {
              if (handleSplitAltClick(event, target, row.title)) return;
              onNavigate();
            }}
            onAuxClick={(event) => {
              handleSplitAuxClick(event, target, row.title);
            }}
            onKeyDown={(event) => {
              handleSplitKeyDown(event, target, row.title);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              void openMenu(
                { groupId: row.groupId, title: row.title, canLeave: row.sharedBy !== null },
                { x: event.clientX, y: event.clientY },
                contextMenuSourceOf(event),
              );
            }}
          />
        }
      >
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span
              dir="auto"
              className={cn(
                "min-w-0 flex-1 truncate",
                row.unread && "font-semibold text-sidebar-foreground",
              )}
            >
              {row.title}
            </span>
            {row.unread ? (
              <span
                role="img"
                aria-label={gt`Unread`}
                className="size-1.5 shrink-0 rounded-full bg-info"
              />
            ) : null}
          </span>
          <span className="flex min-w-0 items-center gap-2 font-normal text-sidebar-muted-foreground text-xs">
            <span className="min-w-0 flex-1 truncate">
              {row.sharedBy === null ? gt`Shared by you` : gt`Shared by ${{ name: row.sharedBy }}`}
            </span>
            <span className="shrink-0 tabular-nums">{time}</span>
          </span>
        </span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
