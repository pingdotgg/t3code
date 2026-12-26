import { T, useGT, useLocale, useMessages } from "gt-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  hasUnseenCompletion,
  resolveThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import type { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { EllipsisIcon } from "lucide-react";
import {
  memo,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { makeWorkspaceFileDropHandlers } from "../components/chat/workspaceFileDrop";
import { useThreadIntentPrefetch } from "../components/sidebar/useThreadIntentPrefetch";
import { useThreadHasUnsentDraft } from "../composerDraftStore";
import { useNowMinute } from "../hooks/useNowMinute";
import {
  resolveSidebarRowAccessibility,
  resolveThreadLastVisitedAt,
} from "../components/Sidebar.logic";
import { snoozeWakeLabel } from "../components/Sidebar.snooze";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { contextMenuSourceOf } from "../contextMenuSource";
import { cn } from "../lib/utils";
import { ProductThreadRowAccessory } from "../product/ProductSlots";
import {
  SIDEBAR_LIST_ROW_INTRINSIC_SIZE,
  SIDEBAR_LIST_ROW_SPACING,
} from "../sidebarMetrics/sidebarMetrics";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { relativeTimeElapsedMs } from "@t3tools/client-runtime/relative-time";
import type { SidebarThreadSummary } from "../types";
import { useUiStateStore } from "../uiStateStore";
import {
  SIDEBAR_LIST_ROW,
  SIDEBAR_LIST_ROW_ACTIVE,
  SIDEBAR_LIST_ROW_REST,
  SidebarListRowEnd,
  sidebarListRowActionClassName,
  sidebarListRowFadingLabelClassName,
  sidebarListRowTitleClassName,
} from "./sidebarListRow";
import { SidebarThreadProjectIcons } from "./SidebarThreadProjectIcons";
import { resolveThreadStatusLabel, ThreadStatusLabel } from "./ThreadStatusLabel";

type SweepAction = "settle" | "unsettle" | "unsnooze";

/**
 * The props of upstream's `SidebarThreadRow` this row reads. Upstream's list
 * passes the same props to either row, so it stays the one list.
 */
export interface SidebarCompactThreadRowProps {
  readonly thread: SidebarThreadSummary;
  readonly preview?: boolean | undefined;
  /** "unsnooze" marks a row in the Snoozed shelf. */
  readonly variantAction: SweepAction;
  readonly sortable?:
    | Pick<
        ReturnType<typeof useSortable>,
        "listeners" | "setNodeRef" | "transform" | "transition" | "isDragging"
      >
    | undefined;
  readonly sweepAction: SweepAction | null;
  readonly snoozeWakeLabelText?: string | null | undefined;
  readonly snoozedUntil?: string | null | undefined;
  readonly isActive: boolean;
  /** The thread the route shows, open or not: its unsent message is the composer's. */
  readonly isRouteThread?: boolean | undefined;
  readonly jumpLabel: string | null;
  readonly project: EnvironmentProject | null;
  readonly projectDisplayName: string | null;
  readonly onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  readonly onThreadActivate: (threadRef: ScopedThreadRef) => void;
  readonly onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onRenameTitleChange: (title: string) => void;
  readonly onCommitRename: (
    threadRef: ScopedThreadRef,
    title: string,
    originalTitle: string,
  ) => void;
  readonly onCancelRename: () => void;
  readonly isRenaming: boolean;
  readonly renamingTitle: string;
  /** Upstream's thread actions menu, the same one right-click opens. */
  readonly onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  readonly onFileDropThreads?: ((threadRef: ScopedThreadRef, files: File[]) => void) | undefined;
  /** Upstream's route reveal: until the open thread's row mounts, its project scope may widen. */
  readonly revealRef?: ((row: HTMLElement, threadKey: string) => void) | undefined;
}

const MENU_CLOSING_KEYS = new Set(["Escape", "Enter", " ", "Tab"]);

/**
 * Upstream's compact relative time ("3h", "now"), in the UI locale. It
 * subscribes to the minute tick itself, so it advances inside the memoized rows.
 */
export function CompactRelativeTime(props: { readonly timestamp: string }) {
  const gt = useGT();
  const locale = useLocale();
  const nowMinute = useNowMinute();
  const elapsedMs = relativeTimeElapsedMs(props.timestamp, Date.parse(`${nowMinute}:00.000Z`));
  if (elapsedMs === null) return "";
  if (elapsedMs < 60_000) return gt({ context: "compact relative time of a sidebar row" })`now`;
  const [value, unit] =
    elapsedMs < 3_600_000
      ? [elapsedMs / 60_000, "minute"]
      : elapsedMs < 86_400_000
        ? [elapsedMs / 3_600_000, "hour"]
        : [elapsedMs / 86_400_000, "day"];
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }).format(
    Math.floor(value),
  );
}

function CompactSnoozeWakeLabel(props: { readonly snoozedUntil: string }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return snoozeWakeLabel(props.snoozedUntil, { now: `${nowMinute}:00.000Z` }, m);
}

/**
 * A one-line sidebar thread row: project icons, status, title, and the time,
 * which hover or keyboard focus swaps for a "…" button that opens upstream's
 * thread actions. The thread row accessory (task runs) keeps its place next
 * to the time. Selection, rename, drag and drop and jump hints work as on
 * upstream's row.
 */
export const SidebarCompactThreadRow = memo(function SidebarCompactThreadRow(
  props: SidebarCompactThreadRowProps,
) {
  const {
    thread,
    isRenaming,
    renamingTitle,
    sortable,
    onCancelRename,
    onCommitRename,
    onContextMenu,
    onFileDropThreads,
    onRenameTitleChange,
    onStartRename,
    onThreadActivate,
    onThreadClick,
  } = props;
  const gt = useGT();
  const m = useMessages();
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const intent = useThreadIntentPrefetch(threadRef);
  const prefetch = props.preview || props.isRouteThread || isRenaming ? undefined : intent;
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  const hasUnsentDraft = useThreadHasUnsentDraft(threadRef) && !props.isRouteThread;
  const statusLabel = resolveThreadStatusLabel({
    status: resolveThreadListStatus(thread),
    isUnread,
    isWoke: false,
    hasUnsentDraft,
  });
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: statusLabel ? m(statusLabel.label) : null,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });

  // Upstream's menu is a native (or DOM fallback) menu that reports no close,
  // so the row stays highlighted until the next pointer press or a key that
  // closes a menu. Arrow keys move through the web fallback menu and keep it.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    const closeOnKey = (event: KeyboardEvent) => {
      if (MENU_CLOSING_KEYS.has(event.key)) close();
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", closeOnKey, true);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("keydown", closeOnKey, true);
    };
  }, [menuOpen]);
  const openMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    setMenuOpen(true);
    onContextMenu(threadRef, { x: rect.left, y: rect.bottom + 4 }, contextMenuSourceOf(event));
  };

  const [titleTruncated, setTitleTruncated] = useState(false);
  const titleRef = useRef<HTMLSpanElement>(null);
  const measureTitle = () => {
    const element = titleRef.current;
    setTitleTruncated(element !== null && element.scrollWidth > element.clientWidth);
  };

  const renameCommittedRef = useRef(false);
  useEffect(() => {
    if (isRenaming) renameCommittedRef.current = false;
  }, [isRenaming]);
  const handleRenameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      renameCommittedRef.current = true;
      onCommitRename(threadRef, renamingTitle, thread.title);
    } else if (event.key === "Escape") {
      event.preventDefault();
      renameCommittedRef.current = true;
      onCancelRename();
    }
  };

  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const fileDropHandlers = onFileDropThreads
    ? makeWorkspaceFileDropHandlers({
        setDragActive: setIsFileDragOver,
        addFiles: (files) => onFileDropThreads(threadRef, files),
        addFolders: () => {},
      })
    : null;
  useEffect(() => {
    if (!isFileDragOver) return;
    const clearFileDrag = () => setIsFileDragOver(false);
    window.addEventListener("dragend", clearFileDrag);
    return () => window.removeEventListener("dragend", clearFileDrag);
  }, [isFileDragOver]);

  const { revealRef } = props;
  const rootRef = (row: HTMLElement | null) => {
    if (row !== null) revealRef?.(row, threadKey);
    sortable?.setNodeRef(row);
  };
  const sortableRootProps = sortable
    ? {
        style: {
          transform: CSS.Translate.toString(sortable.transform),
          transition: sortable.transition,
          // Same sentinel as upstream's row: projected peers scale to zero.
          visibility:
            !sortable.isDragging && sortable.transform?.scaleY === 0
              ? ("hidden" as const)
              : undefined,
        },
        ...sortable.listeners,
      }
    : {};
  const isSnoozedRow =
    props.variantAction === "unsnooze" &&
    (props.snoozeWakeLabelText != null || props.snoozedUntil != null);

  return (
    <li
      ref={rootRef}
      data-thread-item={threadKey}
      {...sortableRootProps}
      {...(fileDropHandlers ?? {})}
      className={cn(
        "list-none [content-visibility:auto]",
        SIDEBAR_LIST_ROW_INTRINSIC_SIZE,
        SIDEBAR_LIST_ROW_SPACING,
        sortable?.isDragging && "relative z-20",
      )}
    >
      <Tooltip disabled={!titleTruncated || menuOpen || isRenaming || sortable?.isDragging}>
        <TooltipTrigger
          render={
            <div
              role="button"
              tabIndex={0}
              aria-label={accessibility.label}
              aria-current={accessibility.current}
              aria-busy={thread.titleRegeneration != null || undefined}
              data-testid="sidebar-row-compact"
              className={cn(
                SIDEBAR_LIST_ROW,
                props.isActive
                  ? SIDEBAR_LIST_ROW_ACTIVE
                  : isSelected || props.sweepAction !== null
                    ? "bg-sidebar-row-selected text-sidebar-foreground"
                    : menuOpen || isFileDragOver
                      ? "bg-sidebar-row-hover text-sidebar-foreground"
                      : SIDEBAR_LIST_ROW_REST,
                isFileDragOver && "ring-1 ring-inset ring-primary/70",
                sortable?.isDragging &&
                  "bg-sidebar bg-linear-to-b from-sidebar-row-active to-sidebar-row-active opacity-100 shadow-lg",
              )}
              onPointerEnter={(event) => {
                measureTitle();
                prefetch?.onPointerEnter(event);
              }}
              onPointerLeave={intent.onPointerLeave}
              onPointerDown={prefetch?.onPointerDown}
              onFocus={measureTitle}
              onClick={(event) => onThreadClick(event, threadRef)}
              onDoubleClick={(event) => {
                if (isRenaming || event.metaKey || event.ctrlKey || event.shiftKey) return;
                if (event.altKey) return;
                if ((event.target as HTMLElement).closest("button, a, input")) return;
                event.preventDefault();
                onStartRename(threadRef, thread.title);
              }}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                onThreadActivate(threadRef);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                onContextMenu(
                  threadRef,
                  { x: event.clientX, y: event.clientY },
                  contextMenuSourceOf(event),
                );
              }}
            />
          }
        >
          <SidebarThreadProjectIcons thread={thread} project={props.project} />
          <ThreadStatusLabel status={statusLabel} />
          {isRenaming ? (
            <input
              autoFocus
              value={renamingTitle}
              aria-label={gt`Thread title`}
              onChange={(event) => onRenameTitleChange(event.target.value)}
              onFocus={(event) => event.currentTarget.select()}
              onKeyDown={handleRenameKeyDown}
              onBlur={() => {
                if (!renameCommittedRef.current) {
                  onCommitRename(threadRef, renamingTitle, thread.title);
                }
              }}
              onClick={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              className="min-w-0 flex-1 rounded-sm border border-input bg-card px-1 text-sm text-card-foreground outline-none focus:border-foreground"
            />
          ) : (
            <span
              ref={titleRef}
              aria-hidden
              className={cn(
                sidebarListRowTitleClassName(props.isActive),
                thread.titleRegeneration != null && "opacity-55",
              )}
            >
              {thread.title}
            </span>
          )}
          <SidebarListRowEnd
            pinned={menuOpen}
            action={
              <button
                type="button"
                data-thread-selection-safe
                aria-label={gt`Thread actions for ${{ title: thread.title }}`}
                className={sidebarListRowActionClassName(menuOpen)}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={openMenu}
              >
                <EllipsisIcon />
              </button>
            }
          >
            {props.jumpLabel ? (
              // Held jump keys name the shortcut where the time is, in the time's style.
              <span data-fading-label className={sidebarListRowFadingLabelClassName(menuOpen)}>
                {props.jumpLabel}
              </span>
            ) : isSnoozedRow ? (
              <span
                data-fading-label
                className={cn("text-info-foreground", sidebarListRowFadingLabelClassName(menuOpen))}
              >
                {props.snoozeWakeLabelText ??
                  (props.snoozedUntil ? (
                    <CompactSnoozeWakeLabel snoozedUntil={props.snoozedUntil} />
                  ) : null)}
              </span>
            ) : (
              <ProductThreadRowAccessory
                environmentId={thread.environmentId}
                threadId={thread.id}
                fallback={
                  <span data-fading-label className={sidebarListRowFadingLabelClassName(menuOpen)}>
                    <CompactRelativeTime
                      timestamp={thread.latestUserMessageAt ?? thread.updatedAt}
                    />
                  </span>
                }
              />
            )}
          </SidebarListRowEnd>
          {thread.titleRegeneration != null ? (
            <span role="status" className="sr-only">
              <T>Regenerating title</T>
            </span>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup side="top">{thread.title}</TooltipPopup>
      </Tooltip>
    </li>
  );
});
