import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { MessageSquareIcon } from "lucide-react";
import type { ReactNode } from "react";

import { resolveThreadLastVisitedAt, resolveThreadStatusPill } from "../components/Sidebar.logic";
import { ThreadStatusLabel } from "../components/ThreadStatusIndicators";
import { SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import { contextMenuSourceOf } from "../contextMenuSource";
import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import { useUiStateStore } from "../uiStateStore";

/** A conversation row with T3's status pill and thread menu, in Plana's plain sidebar style. */
export function PlanaThreadRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly projectCwd: string | null;
  readonly isActive: boolean;
  readonly onOpen: () => void;
}): ReactNode {
  const { thread } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const localLastVisitedAt = useUiStateStore(
    (state) => state.threadLastVisitedAtById[scopedThreadKey(threadRef)],
  );
  const status = resolveThreadStatusPill({
    thread: {
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt),
    },
  });
  const { openMenu } = useThreadActionMenu({
    threadRef,
    projectCwd: props.projectCwd,
    canShareWithGuest: false,
  });

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={props.isActive}
        onClick={props.onOpen}
        onContextMenu={(event) => {
          event.preventDefault();
          openMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
        }}
      >
        <MessageSquareIcon className="size-4" />
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- Plana Swedish domain label */}
        <span className="flex-1 truncate">{thread.title || "Nytt samtal"}</span>
        {status ? <ThreadStatusLabel status={status} /> : null}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
