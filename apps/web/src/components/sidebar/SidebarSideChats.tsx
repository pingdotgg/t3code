import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleDotDashedIcon,
  MessageCircleQuestionIcon,
  MessagesSquareIcon,
  ShieldQuestionIcon,
} from "lucide-react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { canPromoteSideChatThread, usePromoteSideChat } from "../../hooks/usePromoteSideChat";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { useSidebarSideChats } from "../../state/entities";
import { useUiStateStore } from "../../uiStateStore";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { partitionSidebarSideChats, type SidebarSideChatItem } from "./SidebarSideChats.logic";

export interface SidebarSideChatsProps {
  readonly environmentId: EnvironmentId;
  readonly parentThreadId: ThreadId;
  readonly parentRowKey: string;
  readonly inFolder: boolean;
  readonly allowOlderDisclosure: boolean;
  readonly routeThreadKey: string | null;
  readonly isDragging: boolean;
  readonly onNavigateToThread: (threadRef: ScopedThreadRef) => void;
  readonly onLayoutChange: (animate: boolean) => void;
}

function SideChatStatusIndicator(props: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
}) {
  const gt = useGT();
  switch (props.status) {
    case "approval":
      return (
        <ShieldQuestionIcon
          aria-label={gt`Approval needed`}
          className="size-3.5 shrink-0 text-warning-foreground"
        />
      );
    case "input":
    case "request":
      return (
        <MessageCircleQuestionIcon
          aria-label={gt`Input needed`}
          className="size-3.5 shrink-0 text-info-foreground"
        />
      );
    case "failed":
    case "limited":
      return (
        <CircleAlertIcon
          aria-label={props.status === "limited" ? gt`Usage limit reached` : gt`Failed`}
          className="size-3.5 shrink-0 text-destructive-foreground"
        />
      );
    case "preparing":
    case "working":
    case "waiting":
      return (
        <CircleDotDashedIcon aria-label={gt`Working`} className="size-3.5 shrink-0 text-primary" />
      );
    default:
      return props.isUnread ? (
        <span
          role="img"
          aria-label={gt`Unread`}
          className="size-2 shrink-0 rounded-full bg-primary"
        />
      ) : null;
  }
}

function SidebarSideChatRow(props: {
  readonly item: SidebarSideChatItem;
  readonly parentRef: ScopedThreadRef;
  readonly parentRowKey: string;
  readonly inFolder: boolean;
  readonly isDragging: boolean;
  readonly onNavigateToThread: (threadRef: ScopedThreadRef) => void;
  readonly onPromote: (sideChatRef: ScopedThreadRef) => void;
}) {
  const { item, parentRef, parentRowKey, inFolder, isDragging } = props;
  const trigger = useSideThreadTrigger();
  const sideChatRef = scopeThreadRef(item.thread.environmentId, item.thread.id);
  const promotable = canPromoteSideChatThread(sideChatRef);
  const triggerProps = trigger(
    (intent) => {
      openSideThread({
        threadRef: sideChatRef,
        panelRef: parentRef,
        intent,
        navigateToPanelHost: true,
        navigate: props.onNavigateToThread,
      });
    },
    {
      onPromote: promotable ? () => props.onPromote(sideChatRef) : undefined,
    },
  );

  return (
    <li
      data-sidebar-side-chat-item={item.threadKey}
      data-sidebar-side-chat-parent={parentRowKey}
      aria-hidden={isDragging || undefined}
      className={cn(
        "list-none [content-visibility:auto] [contain-intrinsic-size:auto_--spacing(9)]",
        inFolder ? "ps-11" : "ps-5",
        isDragging && "pointer-events-none opacity-0",
      )}
    >
      <div className="border-l border-sidebar-border/70 ps-2">
        <button
          type="button"
          data-sidebar-row={item.threadKey}
          data-sidebar-parent={parentRowKey}
          data-testid="sidebar-side-chat-row"
          aria-current={item.isSelected ? "page" : undefined}
          className={cn(
            "group/sidebar-side-chat flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            item.isSelected
              ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
              : item.isAttention || item.isUnread
                ? "text-sidebar-foreground hover:bg-sidebar-row-hover"
                : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
          )}
          {...triggerProps}
        >
          <MessagesSquareIcon
            aria-hidden
            className="size-3.5 shrink-0 text-sidebar-muted-foreground/80"
          />
          <span className="min-w-0 flex-1 truncate">{item.thread.title}</span>
          <SideChatStatusIndicator status={item.status} isUnread={item.isUnread} />
        </button>
      </div>
    </li>
  );
}

function SidebarSideChatsList(
  props: SidebarSideChatsProps & {
    readonly parentRef: ScopedThreadRef;
    readonly sideChats: ReadonlyArray<EnvironmentThreadShell>;
  },
) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const userToggledRef = useRef(false);
  const { promote: promoteSideChat } = usePromoteSideChat();
  const lastVisitedAtByThreadKey = useUiStateStore(
    useShallow((state) => {
      const relevant: Record<string, string> = {};
      for (const sideChat of props.sideChats) {
        if (sideChat.lastVisitedAt !== undefined) continue;
        const key = scopedThreadKey(scopeThreadRef(sideChat.environmentId, sideChat.id));
        const local = state.threadLastVisitedAtById[key];
        if (local !== undefined) {
          relevant[key] = local;
        }
      }
      return relevant;
    }),
  );
  const routeRef = props.routeThreadKey ? parseScopedThreadKey(props.routeThreadKey) : null;
  const activeRightPanelThreadId = useRightPanelStore((state) => {
    if (routeRef === null || routeRef.environmentId !== props.environmentId) return null;
    const surface = selectActiveRightPanelSurface(state.byThreadKey, routeRef);
    if (surface?.kind !== "thread") return null;
    return props.sideChats.some((sideChat) => sideChat.id === surface.threadId)
      ? surface.threadId
      : null;
  });

  const partition = partitionSidebarSideChats(props.sideChats, {
    localLastVisitedAtByKey: lastVisitedAtByThreadKey,
    routeThreadKey: props.routeThreadKey,
    activeRightPanelThreadId,
    allowOlderDisclosure: props.allowOlderDisclosure,
    expanded,
  });

  const visibleLayoutKey = [
    partition.visible.map((item) => item.threadKey).join(","),
    partition.showDisclosure ? `${partition.olderCount}:${expanded}` : "",
  ].join("|");
  const { onLayoutChange } = props;
  const previousLayoutKeyRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the sidebar's shift guard and FLIP motion controller when nested side chat rows appear, disappear, or expand
  useLayoutEffect(() => {
    const previous = previousLayoutKeyRef.current;
    previousLayoutKeyRef.current = visibleLayoutKey;
    if (previous === null || previous === visibleLayoutKey) return;
    const animate = !userToggledRef.current;
    userToggledRef.current = false;
    onLayoutChange(animate);
  }, [visibleLayoutKey, onLayoutChange]);

  if (partition.visible.length === 0 && !partition.showDisclosure) {
    return null;
  }

  const handlePromote = (sideChatRef: ScopedThreadRef) => {
    void promoteSideChat(sideChatRef, { panelRef: props.parentRef });
  };

  const toggleExpanded = () => {
    userToggledRef.current = true;
    setExpanded((current) => !current);
  };

  return (
    <>
      {partition.visible.map((item) => (
        <SidebarSideChatRow
          key={item.threadKey}
          item={item}
          parentRef={props.parentRef}
          parentRowKey={props.parentRowKey}
          inFolder={props.inFolder}
          isDragging={props.isDragging}
          onNavigateToThread={props.onNavigateToThread}
          onPromote={handlePromote}
        />
      ))}
      {partition.showDisclosure ? (
        <li
          data-sidebar-side-chat-parent={props.parentRowKey}
          aria-hidden={props.isDragging || undefined}
          className={cn(
            "list-none [content-visibility:auto] [contain-intrinsic-size:auto_--spacing(9)]",
            props.inFolder ? "ps-11" : "ps-5",
            props.isDragging && "pointer-events-none opacity-0",
          )}
        >
          <div className="border-l border-sidebar-border/70 ps-2">
            <button
              type="button"
              data-sidebar-row={`${props.parentRowKey}:side-chats-toggle`}
              data-sidebar-parent={props.parentRowKey}
              data-testid="sidebar-side-chats-toggle"
              aria-expanded={expanded}
              onClick={toggleExpanded}
              className="flex min-h-9 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs text-sidebar-muted-foreground outline-none select-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {expanded ? (
                <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
              ) : (
                <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
              )}
              <span className="truncate">
                {expanded
                  ? gt`Hide older side chats`
                  : gt`${plural(
                      { count: partition.olderCount },
                      {
                        one: part`${{ count: partition.olderCount }} older side chat`,
                        other: part`${{ count: partition.olderCount }} older side chats`,
                      },
                    )}`}
              </span>
            </button>
          </div>
        </li>
      ) : null}
    </>
  );
}

/**
 * Nested side chats under a parent sidebar row. Parents with no live side chats exit immediately
 * without subscribing to right-panel or visit-watermark stores.
 */
export const SidebarSideChats = memo(function SidebarSideChats(props: SidebarSideChatsProps) {
  const parentRef = scopeThreadRef(props.environmentId, props.parentThreadId);
  const sideChats = useSidebarSideChats(parentRef);
  const hasSideChats = sideChats.length > 0;
  const { onLayoutChange } = props;
  const hadSideChatsRef = useRef(hasSideChats);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies shift guard and list motion when a parent transitions between 0 and >=1 side chats
  useLayoutEffect(() => {
    if (hadSideChatsRef.current === hasSideChats) return;
    hadSideChatsRef.current = hasSideChats;
    onLayoutChange(true);
  }, [hasSideChats, onLayoutChange]);
  if (!hasSideChats) return null;
  return <SidebarSideChatsList {...props} parentRef={parentRef} sideChats={sideChats} />;
});
