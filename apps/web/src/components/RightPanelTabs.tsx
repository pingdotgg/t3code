import { contextMenuSourceOf } from "../contextMenuSource";
import { preloadRightPanelSurface } from "./chat/rightPanelSurfacePreload";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { useQuietThreadShell } from "~/state/entities";
import { useLayoutPane, useLayoutPaneFocusedRef } from "../layout/layoutPaneContext";
import { closeLayoutTabOrSelectionByUser } from "../layout/layoutActions";
import { beginLayoutTabDrag } from "../layout/layoutDrag";
import {
  handlePaneTabClick,
  isLayoutTabSelected,
  isTabToggleModifier,
  useIsLayoutTabSelected,
} from "../layout/paneTabSelection";
import { useLayoutStore } from "../layout/layoutStore";
import { selectTabRange } from "../lib/tabSelection";
import {
  finishLayoutTabRename,
  LayoutNewTabButton,
  LayoutPaneTab,
  LayoutPaneTabStrip,
  showLayoutTabMenu,
  tabMuteMenuItem,
  useLayoutPaneSiblingTabs,
  useLayoutPaneTabs,
  useLayoutTabLabel,
  useLayoutTabRenameRequested,
} from "../layout/PaneTabs";
import { findLayoutTab, type LayoutTab } from "../layout/layoutModel";
import type {
  ContextMenuItem,
  EnvironmentId,
  PreviewSessionSnapshot,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import {
  horizontalListSortingStrategy,
  SortableContext,
  type SortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ChevronLeft,
  ChevronRight,
  EllipsisIcon,
  Plus,
  Volume2Icon,
  VolumeOffIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";

import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { isElectron } from "~/env";
import type { DesktopPreviewOverlay } from "~/previewStateStore";
import { isPreviewFileSurface, type RightPanelSurface } from "~/rightPanelStore";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "~/components/ui/button";
import { Menu, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { useBrowserDefaults } from "~/browser/browserDefaults";
import { ScrollArea } from "~/components/ui/scroll-area";
import { scrollLeftByWheel, scrollTabStripFromRow } from "../motion/gesture";
import { PanelTabCloseButton } from "~/components/ui/panel-tab-close-button";
import { useTheme } from "~/hooks/useTheme";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { useDeviceState } from "~/state/device";
import type { PreviewPanelInlineSize } from "~/hooks/usePreviewPanelInlineSize";
import { useRevealActiveTab } from "~/hooks/useRevealActiveTab";
import {
  COLLAPSED_SIDEBAR_INSET_EASE_CLASS,
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
} from "~/workspaceTitlebar";

import { PreviewPanelShell, type PreviewPanelMode } from "./preview/PreviewPanelShell";
import { PanelTabSlotsContext, usePanelTabActionsHost } from "./PanelTabBreadcrumb";
import {
  PANE_BODY_UNDER_HEADER_CLASS,
  PANE_GHOST_TAB_TITLE_CLASS,
  PANE_INACTIVE_TAB_TITLE_CLASS,
  PANE_TAB_TITLE_CLASS,
  PaneNotch,
} from "./PaneNotch";
import { previewBridge } from "./preview/previewBridge";
import { dispatchPreviewAction } from "./preview/previewActionBus";
import { preventThumbButtonFocus, takeThumbButtonNavigation } from "./preview/thumbButtons";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { textDirection } from "~/textDirection";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import {
  previewFaviconOf,
  SurfaceIcon,
  surfaceTitle,
  type PullRequestTabStatusSeed,
} from "./SurfaceTabIcon";
import {
  SurfaceLauncherRows,
  SurfaceMenuItems,
  surfaceMenuActions,
  surfaceShortcutActionForKey,
  useLauncherElement,
  useSurfaceLauncherKeys,
  type SurfaceLauncherAction,
} from "./SurfaceLauncher";

export { surfaceShortcutActionForKey } from "./SurfaceLauncher";

export interface RightPanelTabsHandle {
  openAddSurfaceMenu: () => void;
  closeSelectedTabs: () => boolean;
}

export interface RightPanelTabsProps {
  ref?: Ref<RightPanelTabsHandle>;
  mode: PreviewPanelMode;
  maximized?: boolean;
  open?: boolean;
  restoreFocusOnUnmount?: (origin: HTMLElement | null) => HTMLElement | null;
  keybindings: ResolvedKeybindingsConfig;
  widthStorageKey?: string;
  defaultWidth?: number;
  /**
   * An inline panel drawn as its own inset pane, notch and all, beside a page's pane (the
   * pull requests page's review, pen bETcv).
   */
  pane?: boolean;
  /** The page's list is maximized away, so this pane's notch carries the layout pane's own tabs. */
  holdsPaneTabs?: boolean;
  inlineSize?: PreviewPanelInlineSize;
  layoutControls?: ReactNode;
  selectionScope?: string | null;
  surfaces: readonly RightPanelSurface[];
  environmentId: EnvironmentId | null;
  activeSurfaceId: string | null;
  pendingSurfaceIds: ReadonlySet<string>;
  previewSessions: Readonly<Record<string, PreviewSessionSnapshot>>;
  desktopByTabId: Readonly<Record<string, DesktopPreviewOverlay>>;
  /** Maps server-local session ids to desktop runtime ids; session ids cannot address desktop operations. */
  previewRuntimeTabId?: ((tabId: string) => string) | undefined;
  terminalLabelsById: ReadonlyMap<string, string>;
  onActivate: (surface: RightPanelSurface) => void;
  onKeepFile?: (relativePath: string) => void;
  onRenameDevice?: (surfaceId: string, title: string) => void;
  onCloseSurface: (surface: RightPanelSurface) => void;
  onCloseSelectedSurfaces: (surfaces: readonly RightPanelSurface[]) => void;
  /** Moves a subagent, side chat or linked thread tab to the main screen. */
  onOpenInMainView?: (
    surface: Extract<RightPanelSurface, { kind: "thread" | "linked-thread" }>,
  ) => void;
  onCloseOtherSurfaces: (surface: RightPanelSurface) => void;
  onCloseSurfacesToRight: (surface: RightPanelSurface) => void;
  onCloseAllSurfaces: () => void;
  onMoveSurfaces?: (surfaceIds: readonly string[], targetId: string) => void;
  onCopyFilePath: (relativePath: string) => void;
  /** Escape on the empty pane's chooser closes the pane; the sheet closes itself. */
  onClose?: () => void;
  onDuplicateBrowser?: (surface: RightPanelSurface) => void;
  onAddBrowser: () => void;
  /** Keep separate from the DOM click handler so a MouseEvent cannot become a profile id. */
  onAddBrowserInProfile: (profileId: string) => void;
  /** The "+" menu's New thread, in the thread's project; omitted, it has none. */
  onNewThread?: (() => void) | undefined;
  onAddTerminal: () => void;
  onAddDiff: () => void;
  onAddFiles: () => void;
  onAddPullRequest: () => void;
  onAddPullRequests: () => void;
  onAddDevice: () => void;
  /** Absent where subagents are not offered (e.g. non-thread pages). */
  onAddSubagents?: (() => void) | undefined;
  /** Absent where side chats are not offered. */
  onAddSideChat?: (() => void) | undefined;
  browserAvailable: boolean;
  /** Why the browser cannot open, when it cannot. */
  browserUnavailableReason?: string | null;
  terminalAvailable: boolean;
  diffAvailable: boolean;
  filesAvailable: boolean;
  pullRequestAvailable: boolean;
  pullRequestsAvailable: boolean;
  deviceAvailable: boolean;
  subagentsAvailable?: boolean;
  subagentsStatus?: "approval" | "user_input" | "running" | null | undefined;
  sideChatAvailable?: boolean;
  /** Overrides the default reason while side chats are available but cannot start. */
  sideChatDisabledReason?: string | null;
  pullRequestStatusSeeds?: Readonly<Record<string, PullRequestTabStatusSeed>>;
  /** The linked thread stays in the tab's tooltip when its surface moves elsewhere. */
  threadTitle?: string | null;
  children: ReactNode;
}

const SURFACE_DISABLED_REASONS = {
  browser: msg("Browser previews are only available in the T3 Code desktop app."),
  terminal: msg("Terminal surfaces are only available from a project thread."),
  files: msg("Files are only available when a project is open."),
  diff: msg("Diff is only available for server threads in Git repositories."),
  pullRequest: msg("This thread's branch has no pull request yet."),
  pullRequests: msg("This thread has no linked items."),
  device: msg("Devices are only available from a thread."),
  subagents: msg("This thread has no subagents yet."),
  sideChat: msg("Side chats start after the first message."),
} as const;

type TabContextMenuAction =
  | "open-in-main-view"
  | "keep-open"
  | "rename"
  | "copy-path"
  | "duplicate"
  | "toggle-mute"
  | "close"
  | "close-selected"
  | "close-others"
  | "close-to-right"
  | "close-all";

const TAB_SCROLL_EDGE_TOLERANCE = 1;
const TAB_DRAG_MODIFIERS = [restrictToHorizontalAxis, restrictToFirstScrollableAncestor];

function tabScrollViewport(root: HTMLDivElement | null): HTMLDivElement | null {
  return root?.querySelector<HTMLDivElement>('[data-slot="scroll-area-viewport"]') ?? null;
}

function previewTabIdOf(
  surface: RightPanelSurface,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
): string | null {
  if (surface.kind !== "preview" || !surface.resourceId) return null;
  return sessions[surface.resourceId]?.tabId ?? null;
}

type TabAudioState = "none" | "audible" | "muted";

function tabAudioState(overlay: DesktopPreviewOverlay | null): TabAudioState {
  if (!overlay?.audible) return "none";
  return overlay.audioMuted ? "muted" : "audible";
}

/**
 * A layout pane's tabs sit in its notch with "+" as the notch's last child,
 * like a chat's and the terminal's; the sheet and inline panel keep a plain row.
 */
function PanelTabStrip({
  notched,
  noDrag,
  ref,
  onKeyDown,
  children,
}: {
  notched: boolean;
  noDrag: boolean;
  ref: Ref<HTMLDivElement>;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}) {
  if (notched) {
    return (
      <div
        ref={ref}
        className="flex shrink-0 items-center gap-1 max-md:min-w-0 max-md:shrink"
        data-right-panel-tab-list
        onKeyDown={onKeyDown}
      >
        {children}
      </div>
    );
  }
  return (
    <ScrollArea
      radius="none"
      ref={ref}
      hideScrollbars
      scrollFade
      className="min-w-0 flex-1"
      data-drag-region-clipped-no-drag={noDrag ? "" : undefined}
      data-right-panel-tab-list
      onKeyDown={onKeyDown}
    >
      <div className="flex h-full w-max min-w-full items-center gap-1 in-data-dragging-selection:overflow-x-clip">
        {children}
      </div>
    </ScrollArea>
  );
}

function PanelTabsNotch(props: {
  notched: boolean;
  /** A pane's second strip, beside its own (the pull request beside its list). */
  secondStrip: boolean;
  addButton: ReactNode;
  pinnedTab: ReactNode;
  children: ReactNode;
}) {
  if (!props.notched) return props.children;
  return (
    <PaneNotch>
      {props.pinnedTab}
      <LayoutPaneTabStrip role={props.secondStrip ? "panel" : undefined}>
        {props.children}
      </LayoutPaneTabStrip>
      {props.addButton ? (
        <span data-pane-notch-add="" className="flex shrink-0">
          {props.addButton}
        </span>
      ) : null}
    </PaneNotch>
  );
}

function PanelActionsNotch(props: { notched: boolean; hasActions: boolean; children: ReactNode }) {
  const gt = useGT();
  const isMobile = useMediaQuery("max-md");
  if (!props.notched) return props.children;
  if (!props.hasActions) return null;
  if (isMobile) {
    return (
      <Popover>
        <PopoverTrigger
          render={<Button size="icon-sm" variant="ghost" aria-label={gt`Surface controls`} />}
        >
          <EllipsisIcon />
        </PopoverTrigger>
        <PopoverPopup align="end" padding="compact">
          <div className="flex max-w-[calc(100vw-2rem)] flex-wrap items-center gap-2">
            {props.children}
          </div>
        </PopoverPopup>
      </Popover>
    );
  }
  return (
    <PaneNotch side="right" className="ms-auto shrink-0">
      {props.children}
    </PaneNotch>
  );
}

/**
 * Pane-wide letter shortcuts must yield to typing contexts.
 * The focused launcher also supports arrows and explains unavailable surfaces.
 */
function RightPanelEmptyState(props: {
  open: boolean;
  onClose: (() => void) | undefined;
  onAddBrowser: () => void;
  onAddBrowserInProfile: (profileId: string) => void;
  browserProfiles: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  onAddTerminal: () => void;
  onAddDiff: () => void;
  onAddFiles: () => void;
  onAddPullRequest: () => void;
  onAddPullRequests: () => void;
  onAddDevice: () => void;
  /** Absent where subagents are not offered. */
  onAddSubagents?: (() => void) | undefined;
  /** Absent where side chats are not offered. */
  onAddSideChat?: (() => void) | undefined;
  browserAvailable: boolean;
  browserUnavailableReason: string | null | undefined;
  terminalAvailable: boolean;
  diffAvailable: boolean;
  filesAvailable: boolean;
  pullRequestAvailable: boolean;
  pullRequestsAvailable: boolean;
  deviceAvailable: boolean;
  subagentsAvailable: boolean;
  sideChatAvailable: boolean;
  sideChatDisabledReason: string | null;
}) {
  const gt = useGT();
  const actions: SurfaceLauncherAction[] = [
    {
      kind: "browser",
      shortcut: "B",
      available: props.browserAvailable,
      ...(props.browserUnavailableReason ? { disabledReason: props.browserUnavailableReason } : {}),
      onClick: props.onAddBrowser,
    },
    {
      kind: "terminal",
      shortcut: "T",
      available: props.terminalAvailable,
      onClick: props.onAddTerminal,
    },
    { kind: "files", shortcut: "F", available: props.filesAvailable, onClick: props.onAddFiles },
    { kind: "diff", shortcut: "D", available: props.diffAvailable, onClick: props.onAddDiff },
    {
      kind: "pull-request",
      shortcut: "P",
      available: props.pullRequestAvailable,
      onClick: props.onAddPullRequest,
    },
    {
      kind: "pull-requests",
      shortcut: "L",
      available: props.pullRequestsAvailable,
      onClick: props.onAddPullRequests,
    },
    { kind: "device", shortcut: "M", available: props.deviceAvailable, onClick: props.onAddDevice },
    ...(props.onAddSubagents
      ? [
          {
            kind: "subagents" as const,
            shortcut: "A",
            available: props.subagentsAvailable,
            onClick: props.onAddSubagents,
          },
        ]
      : []),
    ...(props.onAddSideChat
      ? [
          {
            kind: "side-chat" as const,
            shortcut: "S",
            available: props.sideChatAvailable && !props.sideChatDisabledReason,
            onClick: props.onAddSideChat,
          },
        ]
      : []),
  ];
  const paneFocusedRef = useLayoutPaneFocusedRef();
  const [launcherRef, attachLauncher] = useLauncherElement(paneFocusedRef, false);
  useSurfaceLauncherKeys({
    launcherRef,
    activeRef: paneFocusedRef,
    actions,
    onClose: props.onClose,
    enabled: props.open,
  });

  return (
    <div
      data-workspace-focus-default
      ref={attachLauncher}
      tabIndex={0}
      aria-label={gt`Open a surface`}
      data-surface-launcher-keys={
        props.open
          ? actions
              .filter((action) => action.available)
              .map((action) => action.shortcut)
              .join("")
          : undefined
      }
      className={cn(
        "scrollbar-gutter-both flex min-h-0 flex-1 items-center-safe justify-center overflow-y-auto px-4 outline-none",
        "pb-(--workspace-topbar-height)",
      )}
    >
      <div
        role="list"
        aria-label={gt`Surfaces`}
        className="flex w-full max-w-110 flex-col gap-0.5 py-6"
      >
        <SurfaceLauncherRows
          actions={actions}
          browserProfiles={props.browserProfiles}
          onAddBrowserInProfile={props.onAddBrowserInProfile}
        />
      </div>
    </div>
  );
}

function tabSortingStrategy(selectionStart: number, selectionLength: number): SortingStrategy {
  if (selectionLength < 2) return horizontalListSortingStrategy;
  const selectionEnd = selectionStart + selectionLength - 1;
  return (input) => {
    const { activeIndex, overIndex, index, rects } = input;
    if (activeIndex < selectionStart || activeIndex > selectionEnd) {
      return horizontalListSortingStrategy(input);
    }
    const first = rects[selectionStart];
    const last = rects[selectionEnd];
    const second = rects[selectionStart + 1];
    if (!first || !last || !second) return null;
    const stride = last.right - first.left + (second.left - first.right);
    if (index > selectionEnd && index <= overIndex) {
      return { x: -stride, y: 0, scaleX: 1, scaleY: 1 };
    }
    if (index < selectionStart && index >= overIndex) {
      return { x: stride, y: 0, scaleX: 1, scaleY: 1 };
    }
    return null;
  };
}
function SortableTabList(props: {
  surfaces: readonly RightPanelSurface[];
  selectedIds: readonly string[];
  onClearSelection: () => void;
  onMove: RightPanelTabsProps["onMoveSurfaces"];
  children: ReactNode;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the document-level pointer sensor can finish after this list unmounts
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const surfaceIds = props.surfaces.map((surface) => surface.id);
  const { onMove, selectedIds } = props;
  const strategy = tabSortingStrategy(
    surfaceIds.findIndex((id) => id === selectedIds[0]),
    selectedIds.length,
  );
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!mounted.current || !over) return;
    const activeId = String(active.id);
    const targetId = String(over.id);
    const movingIds = selectedIds.includes(activeId) ? selectedIds : [activeId];
    if (!movingIds.includes(targetId)) onMove?.(movingIds, targetId);
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={TAB_DRAG_MODIFIERS}
      onDragStart={({ active }) => {
        if (mounted.current && !selectedIds.includes(String(active.id))) props.onClearSelection();
      }}
      onDragEnd={handleDragEnd}
    >
      <SortableContext items={surfaceIds} strategy={strategy}>
        {props.children}
      </SortableContext>
    </DndContext>
  );
}

interface RightPanelTabHandlers {
  onKeepFile: (relativePath: string) => void;
  onActivate: (surface: RightPanelSurface, event: ReactMouseEvent) => void;
  onClose: (surface: RightPanelSurface) => void;
  onAuxClick: (event: ReactMouseEvent, surface: RightPanelSurface) => void;
  onContextMenu: (event: ReactMouseEvent, surface: RightPanelSurface) => void;
  onStartRename: (surfaceId: string) => void;
  onFinishRename: (surfaceId: string, title: string) => void;
}

const NO_LAYOUT_TAB: LayoutTab = {
  id: "panel",
  content: { kind: "launcher", id: "panel", context: null },
};

// Chromium on Linux only suppresses primary-selection paste when mouseup is cancelled.
function preventTabMiddleButtonDefault(event: ReactMouseEvent) {
  if (event.button !== 1) return;
  event.preventDefault();
}

// Stable handlers and per-tab values let the compiler reuse tabs across parent renders.
function RightPanelTab(
  props: RightPanelTabHandlers & {
    surface: RightPanelSurface;
    dragDisabled: boolean;
    active: boolean;
    selected: boolean;
    tabListRef: RefObject<HTMLDivElement | null>;
    pending: boolean;
    title: string;
    audio: TabAudioState;
    audioRuntimeTabId: string | null;
    previewUrl: string | null;
    previewCapturedUrl: string | null;
    theme: "light" | "dark";
    environmentId: EnvironmentId | null;
    pullRequestStatusSeed: PullRequestTabStatusSeed | undefined;
    subagentsStatus?: "approval" | "user_input" | "running" | null | undefined;
    renaming: boolean;
    canRename: boolean;
    ownsDesktopTitleBar: boolean;
    notched: boolean;
    layoutTabId: string | null;
    threadTitle: string | null;
  },
) {
  const gt = useGT();
  const {
    dragDisabled,
    previewUrl,
    previewCapturedUrl,
    theme,
    environmentId,
    pullRequestStatusSeed,
    renaming,
    canRename,
    threadTitle,
    surface,
    audio,
    audioRuntimeTabId,
    active,
    pending,
    notched,
    layoutTabId,
    ownsDesktopTitleBar,
    onActivate,
    onKeepFile,
    onClose,
    onAuxClick,
    onContextMenu,
    onStartRename,
    onFinishRename,
  } = props;
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: surface.id,
    disabled: dragDisabled,
  });
  const translation = CSS.Translate.toString(transform);
  const { tabListRef } = props;
  const groupTranslation = props.selected && isDragging ? translation : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shares the applied drag transform with selected peers before paint, including during autoscroll
  useLayoutEffect(() => {
    if (groupTranslation === undefined) return;
    const strip = tabListRef.current;
    if (!strip) return;
    strip.setAttribute("data-dragging-selection", "");
    strip.style.setProperty("--selected-tab-drag-transform", groupTranslation);
    return () => {
      strip.removeAttribute("data-dragging-selection");
      strip.style.removeProperty("--selected-tab-drag-transform");
    };
  }, [groupTranslation, tabListRef]);
  const sideChatShell = useQuietThreadShell(
    surface.kind === "thread" && props.environmentId !== null
      ? scopeThreadRef(props.environmentId, surface.threadId)
      : null,
  );
  const layoutTab = useLayoutStore((state) =>
    layoutTabId === null
      ? null
      : (findLayoutTab(state.layout, (tab) => tab.id === layoutTabId)?.tab ?? null),
  );
  const layoutLabel = useLayoutTabLabel(layoutTab ?? NO_LAYOUT_TAB);
  const shellTitle =
    sideChatShell === null
      ? props.title
      : sideChatShell.lineage.sideChat === true
        ? sideChatShell.title
        : formatSubagentDisplayTitle(sideChatShell.title);
  const title = layoutTab ? layoutLabel.title : shellTitle;
  const tooltip = layoutTab
    ? layoutLabel.tooltip
    : [title, threadTitle, previewUrl, surface.kind === "file" ? surface.relativePath : null]
        .filter(Boolean)
        .join("\n");
  return (
    <div
      ref={setNodeRef}
      style={{ transform: translation, transition }}
      data-active-tab={active}
      data-selected-tab={props.selected || undefined}
      data-tab-key={surface.id}
      data-layout-pane-tab={layoutTabId ?? undefined}
      onPointerDown={
        layoutTabId !== null ? (event) => beginLayoutTabDrag(event, layoutTabId) : undefined
      }
      onClick={(event) => {
        if (event.target === event.currentTarget) onActivate(surface, event);
      }}
      onMouseDown={preventTabMiddleButtonDefault}
      onMouseUp={preventTabMiddleButtonDefault}
      onAuxClick={(event) => onAuxClick(event, surface)}
      onContextMenu={(event) => onContextMenu(event, surface)}
      {...listeners}
      className={cn(
        "cursor-pointer group/tab relative isolate flex shrink-0 items-center",
        notched && "max-md:min-w-0 max-md:shrink",
        props.selected &&
          !isDragging &&
          "in-data-dragging-selection:relative in-data-dragging-selection:z-10 in-data-dragging-selection:transform-(--selected-tab-drag-transform)! in-data-dragging-selection:transition-none!",
        isDragging && "relative z-10",
        // In the notch a tab is the chat's 28px notch tab (pen JiaZk).
        notched
          ? "h-7 gap-1.75 rounded-control px-2.5 text-label"
          : "h-6 gap-0.5 rounded-item pr-2 pl-1.5 text-xs",
        // The active tab title caps below.
        !active && !notched && "max-w-36",
        ownsDesktopTitleBar && "[-webkit-app-region:no-drag]",
        active && !notched && "font-medium",
        (active || props.selected) &&
          "forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
        props.selected && layoutTabId === null
          ? "surface-tint [--surface-tint:var(--primary)] text-strong-foreground"
          : active
            ? "text-strong-foreground"
            : "text-muted-foreground hover:surface-ghost-hover hover:text-foreground",
      )}
    >
      <>
        <PanelTabCloseButton
          label={gt`Close ${{ title }}`}
          onClick={() => onClose(surface)}
          showOnPhone={notched}
        >
          {surface.kind === "terminal" && layoutTab ? (
            layoutLabel.icon
          ) : (
            <SurfaceIcon
              surface={surface}
              previewUrl={previewUrl}
              previewCapturedUrl={previewCapturedUrl}
              theme={theme}
              environmentId={environmentId}
              pullRequestStatusSeed={pullRequestStatusSeed}
            />
          )}
          {pending ? (
            <span
              className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-current"
              aria-hidden
            />
          ) : null}
        </PanelTabCloseButton>
        {audio === "none" || !audioRuntimeTabId ? null : (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                className="cursor-pointer flex size-4 shrink-0 items-center justify-center rounded-kbd hover:surface-ghost-hover"
                aria-label={audio === "muted" ? gt`Unmute ${{ title }}` : gt`Mute ${{ title }}`}
                onClick={(event) => {
                  event.stopPropagation();
                  void previewBridge
                    ?.setAudioMuted(audioRuntimeTabId, audio !== "muted")
                    .catch(() => undefined);
                }}
              >
                {audio === "muted" ? (
                  <VolumeOffIcon className="size-3" />
                ) : (
                  <Volume2Icon className="size-3" />
                )}
              </button>
            }
            label={audio === "muted" ? gt`Unmute tab` : gt`Mute tab`}
          />
        )}
        {renaming ? (
          <input
            aria-label={gt`Device tab name`}
            className="w-24 min-w-0 rounded-kbd surface-well px-1 outline-none focus:surface-focus"
            defaultValue={title}
            ref={(element) => {
              element?.focus();
              element?.select();
            }}
            onBlur={(event) => onFinishRename(surface.id, event.currentTarget.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") {
                event.currentTarget.value = title;
                event.currentTarget.blur();
              }
            }}
          />
        ) : (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                onDoubleClick={(event) => {
                  if (
                    !event.shiftKey &&
                    !isTabToggleModifier(event) &&
                    isPreviewFileSurface(surface)
                  ) {
                    onKeepFile(surface.relativePath);
                  }
                  if (!event.shiftKey && surface.kind === "device" && canRename) {
                    onStartRename(surface.id);
                  }
                }}
                className={cn(
                  "cursor-pointer flex min-w-0 items-center outline-none before:absolute before:inset-0 before:-z-10 focus-visible:inset-ring-2 focus-visible:inset-ring-ring",
                  active && surface.kind === "diff" && "shrink-0",
                )}
                aria-pressed={active || props.selected}
                aria-label={
                  surface.kind === "terminal" && threadTitle
                    ? `${title}, ${threadTitle}`
                    : undefined
                }
                onPointerEnter={active ? undefined : () => preloadRightPanelSurface(surface.kind)}
                onFocus={active ? undefined : () => preloadRightPanelSurface(surface.kind)}
                onClick={(event) => {
                  if (
                    event.detail >= 2 &&
                    !event.shiftKey &&
                    !isTabToggleModifier(event) &&
                    isPreviewFileSurface(surface)
                  ) {
                    onKeepFile(surface.relativePath);
                  }
                  onActivate(surface, event);
                }}
              >
                <span
                  dir={textDirection(title)}
                  className={cn(
                    notched
                      ? active
                        ? PANE_TAB_TITLE_CLASS
                        : PANE_INACTIVE_TAB_TITLE_CLASS
                      : cn("truncate", active && "max-w-60"),
                    isPreviewFileSurface(surface) && PANE_GHOST_TAB_TITLE_CLASS,
                  )}
                >
                  {title}
                </span>
              </button>
            }
            className="whitespace-pre-line"
            label={
              surface.kind === "device" ? (
                <>
                  {threadTitle ? (
                    <>
                      {threadTitle}
                      <br />
                    </>
                  ) : null}
                  <DeviceTabTooltip surface={surface} environmentId={environmentId} title={title} />
                </>
              ) : (
                tooltip
              )
            }
          />
        )}
      </>
    </div>
  );
}

const PANE_BODY_SURFACE_CLASS: Partial<Record<RightPanelSurface["kind"], string>> = {
  "pull-request": "bg-(--code-surface)",
  "pull-requests": "bg-transparent",
  subagents: "bg-transparent",
  file: "bg-(--code-surface)",
  terminal: "bg-(--terminal-background)",
};

export function RightPanelTabs({ ref, ...props }: RightPanelTabsProps) {
  const view = useOwnerWindow();
  const gt = useGT();
  const messages = useMessages();
  const focusedSurface = props.surfaces.find((surface) => surface.id === props.activeSurfaceId);
  const ownsDesktopTitleBar = isElectron && props.mode === "inline";
  const browserProfiles = useBrowserDefaults().profiles;
  const { resolvedTheme } = useTheme();
  const tabListRef = useRef<HTMLDivElement>(null);
  // Embedded, this is one surface's tab in the layout: it drags like any tab
  // and its pane's other tabs sit around it in the notch.
  const { tabId: layoutPaneTabId, paneId: layoutPaneId, leadingEdge } = useLayoutPane();
  const layoutTabId = props.mode === "embedded" ? layoutPaneTabId : null;
  const paneTabSelected = useIsLayoutTabSelected(
    layoutTabId !== null ? layoutPaneId : null,
    layoutTabId,
  );
  const paneTabs = useLayoutPaneTabs();
  const siblingTabs = useLayoutPaneSiblingTabs();
  const pageTab = useLayoutStore((state) =>
    props.mode === "embedded" || !props.holdsPaneTabs || layoutPaneTabId === null
      ? null
      : (findLayoutTab(state.layout, (tab) => tab.id === layoutPaneTabId)?.tab ?? null),
  );
  const paneTabsId = layoutTabId ?? pageTab?.id ?? null;
  const isMobile = useMediaQuery("max-md");
  const pinnedChatTab =
    isMobile && layoutTabId !== null
      ? paneTabs.find((tab) => tab.id !== layoutTabId && tab.content.kind === "chat")
      : undefined;
  const [renamingDevice, setRenamingDevice] = useState<string | null>(null);
  const renameRequested = useLayoutTabRenameRequested(layoutTabId);
  const renamingDeviceId = renamingDevice ?? (renameRequested ? props.activeSurfaceId : null);
  const [selection, setSelection] = useState<{
    scope: RightPanelTabsProps["selectionScope"];
    anchorId: string;
    endId: string;
  } | null>(null);
  const [mobileBreadcrumbSlot, setMobileBreadcrumbSlot] = useState<HTMLSpanElement | null>(null);
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);
  const { hasActions, registerActions } = usePanelTabActionsHost();
  const mobileDiff = isMobile && props.mode === "embedded" && focusedSurface?.kind === "diff";
  // A layout pane's tabs sit in its notch (pen JiaZk), like a chat's.
  const notched = props.mode === "embedded" || props.pane === true;
  const tabSlots = {
    breadcrumb: mobileDiff ? mobileBreadcrumbSlot : null,
    actions: actionsSlot,
    registerActions,
  };
  const [addSurfaceMenuOpen, setAddSurfaceMenuOpen] = useState(false);
  const [tabScrollState, setTabScrollState] = useState({
    hasOverflow: false,
    canScrollLeft: false,
    canScrollRight: false,
  });
  const rangeSurfaces =
    selection !== null &&
    props.open !== false &&
    selection.scope === props.selectionScope &&
    selection.anchorId === props.activeSurfaceId
      ? selectTabRange(props.surfaces, (surface) => surface.id, selection.anchorId, selection.endId)
      : [];
  const hasSelection = rangeSurfaces.length > 0;
  if (selection !== null && !hasSelection) setSelection(null);
  const selectedSurfaces = rangeSurfaces;
  const selectedIds = selectedSurfaces.map((surface) => surface.id);
  const clearSelection = useStableCallback(() => setSelection(null));
  useImperativeHandle(ref, () => ({
    openAddSurfaceMenu: () => setAddSurfaceMenuOpen(true),
    closeSelectedTabs: () => {
      if (!hasSelection) return false;
      props.onCloseSelectedSurfaces(selectedSurfaces);
      return true;
    },
  }));

  const updateTabScrollState = (viewport: HTMLDivElement, availableWidth: number) => {
    // The arrows take up space in the strip only while the tabs overflow.
    const hasOverflow = viewport.scrollWidth - availableWidth > TAB_SCROLL_EDGE_TOLERANCE;
    const canScrollLeft = hasOverflow && viewport.scrollLeft > TAB_SCROLL_EDGE_TOLERANCE;
    const canScrollRight =
      hasOverflow &&
      viewport.scrollLeft + viewport.clientWidth < viewport.scrollWidth - TAB_SCROLL_EDGE_TOLERANCE;
    setTabScrollState((current) => {
      if (
        current.hasOverflow === hasOverflow &&
        current.canScrollLeft === canScrollLeft &&
        current.canScrollRight === canScrollRight
      ) {
        return current;
      }
      return { hasOverflow, canScrollLeft, canScrollRight };
    });
  };

  const scrollTabs = (direction: -1 | 1) => {
    const viewport = tabScrollViewport(tabListRef.current);
    if (!viewport) return;
    const reduceMotion = view.matchMedia("(prefers-reduced-motion: reduce)").matches;
    viewport.scrollBy({
      left: direction * Math.max(120, viewport.clientWidth * 0.75),
      behavior: reduceMotion ? "auto" : "smooth",
    });
  };

  const addSurfaceActions = surfaceMenuActions({
    onNewThread: props.onNewThread,
    surfaces: {
      browser: {
        available: props.browserAvailable,
        disabledReason:
          props.browserUnavailableReason ?? messages(SURFACE_DISABLED_REASONS.browser),
        onClick: props.onAddBrowser,
      },
      terminal: {
        available: props.terminalAvailable,
        disabledReason: messages(SURFACE_DISABLED_REASONS.terminal),
        onClick: props.onAddTerminal,
      },
      files: {
        available: props.filesAvailable,
        disabledReason: messages(SURFACE_DISABLED_REASONS.files),
        onClick: props.onAddFiles,
      },
      diff: {
        available: props.diffAvailable,
        disabledReason: messages(SURFACE_DISABLED_REASONS.diff),
        onClick: props.onAddDiff,
      },
      "pull-request": {
        available: props.pullRequestAvailable,
        disabledReason: messages(SURFACE_DISABLED_REASONS.pullRequest),
        onClick: props.onAddPullRequest,
      },
      "pull-requests": {
        available: props.pullRequestsAvailable,
        disabledReason: messages(SURFACE_DISABLED_REASONS.pullRequests),
        onClick: props.onAddPullRequests,
      },
      device: {
        available: props.deviceAvailable,
        disabledReason: messages(SURFACE_DISABLED_REASONS.device),
        onClick: props.onAddDevice,
      },
      ...(props.onAddSubagents
        ? {
            subagents: {
              available: props.subagentsAvailable === true,
              disabledReason: messages(SURFACE_DISABLED_REASONS.subagents),
              onClick: props.onAddSubagents,
            },
          }
        : {}),
      ...(props.onAddSideChat
        ? {
            "side-chat": {
              available: props.sideChatAvailable === true && !props.sideChatDisabledReason,
              disabledReason:
                props.sideChatDisabledReason ?? messages(SURFACE_DISABLED_REASONS.sideChat),
              onClick: props.onAddSideChat,
            },
          }
        : {}),
    },
  });
  const canAddSurface = addSurfaceActions.some((action) => action.available);

  if ((props.open === false || !canAddSurface) && addSurfaceMenuOpen) setAddSurfaceMenuOpen(false);

  const handleAddSurfaceMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const action = surfaceShortcutActionForKey(addSurfaceActions, event.nativeEvent);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    setAddSurfaceMenuOpen(false);
    action.onClick();
  };

  const handleTabContextMenu = async (event: ReactMouseEvent, surface: RightPanelSurface) => {
    event.preventDefault();
    event.stopPropagation();

    if (layoutTabId !== null) {
      void showLayoutTabMenu(
        layoutTabId,
        { x: event.clientX, y: event.clientY },
        props.keybindings,
        () => setRenamingDevice(surface.id),
        contextMenuSourceOf(event),
      );
      return;
    }

    const api = readLocalApi();
    if (!api) return;

    const surfaceIndex = props.surfaces.findIndex((entry) => entry.id === surface.id);
    if (surfaceIndex < 0) return;

    const items: ContextMenuItem<TabContextMenuAction>[] = [];
    if ((surface.kind === "thread" || surface.kind === "linked-thread") && props.onOpenInMainView) {
      items.push({
        id: "open-in-main-view",
        label: gt`Open in main view`,
        icon: "arrow-up-right",
      });
    }
    if (isPreviewFileSurface(surface) && props.onKeepFile) {
      items.push({ id: "keep-open", label: gt`Keep open` });
    }
    if (surface.kind === "device" && props.onRenameDevice)
      items.push({ id: "rename", label: gt`Rename`, icon: "pencil" });
    if (surface.kind === "file" && surface.attachment === undefined) {
      items.push({ id: "copy-path", label: gt`Copy path`, icon: "copy" });
    }
    const menuPreviewTabId = previewTabIdOf(surface, props.previewSessions);
    const menuOverlay = menuPreviewTabId ? (props.desktopByTabId[menuPreviewTabId] ?? null) : null;
    const menuMuted = menuOverlay?.audioMuted ?? false;
    if (surface.kind === "preview") {
      items.push({
        id: "duplicate",
        label: gt`Duplicate`,
        icon: "copy-plus",
        disabled: !props.browserAvailable || !menuPreviewTabId || !props.onDuplicateBrowser,
      });
      items.push({
        id: "toggle-mute",
        ...tabMuteMenuItem(
          {
            overlay: menuOverlay,
            canResolveRuntimeTabId: props.previewRuntimeTabId !== undefined,
          },
          messages,
        ),
      });
    }
    items.push(
      selectedIds.includes(surface.id)
        ? { id: "close-selected", label: gt`Close selected tabs`, icon: "x" }
        : { id: "close", label: gt`Close`, icon: "x" },
      {
        id: "close-others",
        label: gt`Close others`,
        icon: "copy-x",
        disabled: props.surfaces.length <= 1,
      },
      {
        id: "close-to-right",
        label: gt`Close to the right`,
        icon: "arrow-right-to-line",
        disabled: surfaceIndex >= props.surfaces.length - 1,
      },
      {
        id: "close-all",
        label: gt`Close all`,
        icon: "x",
        disabled: props.surfaces.length === 0,
      },
    );

    const action = await api.contextMenu.show(
      items,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    switch (action) {
      case "open-in-main-view":
        if (surface.kind === "thread" || surface.kind === "linked-thread") {
          props.onOpenInMainView?.(surface);
        }
        break;
      case "keep-open":
        if (isPreviewFileSurface(surface)) {
          props.onKeepFile?.(surface.relativePath);
        }
        break;
      case "rename":
        setRenamingDevice(surface.id);
        break;
      case "copy-path":
        if (surface.kind === "file" && surface.attachment === undefined) {
          props.onCopyFilePath(surface.relativePath);
        }
        break;
      case "duplicate":
        props.onDuplicateBrowser?.(surface);
        break;
      case "toggle-mute": {
        const runtimeTabId =
          menuPreviewTabId && menuOverlay
            ? (props.previewRuntimeTabId?.(menuPreviewTabId) ?? null)
            : null;
        if (runtimeTabId) {
          void previewBridge?.setAudioMuted(runtimeTabId, !menuMuted).catch(() => undefined);
        }
        break;
      }
      case "close":
        props.onCloseSurface(surface);
        break;
      case "close-selected":
        props.onCloseSelectedSurfaces(selectedSurfaces);
        break;
      case "close-others":
        props.onCloseOtherSurfaces(surface);
        break;
      case "close-to-right":
        props.onCloseSurfacesToRight(surface);
        break;
      case "close-all":
        props.onCloseAllSurfaces();
        break;
      case null:
        break;
    }
  };
  const handleTabAuxClick = (event: ReactMouseEvent, surface: RightPanelSurface) => {
    if (event.button !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    props.onCloseSurface(surface);
  };
  const onActivateTab = useStableCallback((surface: RightPanelSurface, event: ReactMouseEvent) => {
    if (layoutTabId !== null) {
      if (handlePaneTabClick(event, layoutTabId, { active: true })) return;
      props.onActivate(surface);
      return;
    }
    if (event.shiftKey && focusedSurface) {
      setSelection(
        surface.id === focusedSurface.id
          ? null
          : { scope: props.selectionScope, anchorId: focusedSurface.id, endId: surface.id },
      );
      return;
    }
    setSelection(null);
    props.onActivate(surface);
  });
  const onCloseTab = useStableCallback((surface: RightPanelSurface) => {
    if (layoutTabId !== null && isLayoutTabSelected(layoutTabId)) {
      closeLayoutTabOrSelectionByUser(layoutTabId);
      return;
    }
    props.onCloseSurface(surface);
  });
  const onKeepFileTab = useStableCallback((relativePath: string) => {
    props.onKeepFile?.(relativePath);
  });
  const onTabAuxClick = useStableCallback(handleTabAuxClick);
  const onTabContextMenu = useStableCallback(
    (event: ReactMouseEvent, surface: RightPanelSurface) => {
      void handleTabContextMenu(event, surface);
    },
  );
  const onStartRenameTab = useStableCallback((surfaceId: string) => setRenamingDevice(surfaceId));
  const onFinishRenameTab = useStableCallback((surfaceId: string, title: string) => {
    props.onRenameDevice?.(surfaceId, title);
    setRenamingDevice(null);
    finishLayoutTabRename(layoutTabId);
  });

  useRevealActiveTab(tabListRef, layoutTabId === null ? props.activeSurfaceId : null);

  const attachTabList = (root: HTMLDivElement | null) => {
    tabListRef.current = root;
    const viewport = tabScrollViewport(root);
    if (!viewport) return;

    const row = root?.closest<HTMLElement>("[data-right-panel-tabbar]");
    const update = () => {
      // The arrows take room from the strip only while the tabs overflow, so count it back.
      const arrows = row?.querySelector<HTMLElement>("[data-tab-scroll-arrows]");
      const arrowsRoom = arrows
        ? arrows.offsetWidth + (Number.parseFloat(getComputedStyle(row!).columnGap) || 0)
        : 0;
      updateTabScrollState(viewport, viewport.clientWidth + arrowsRoom);
      const overflow = viewport.scrollWidth > viewport.clientWidth;
      if (row && row.hasAttribute("data-tab-row-overflow") !== overflow) {
        row.toggleAttribute("data-tab-row-overflow", overflow);
      }
    };
    const rowWheel = (event: WheelEvent) => scrollTabStripFromRow(event, viewport);
    // Only a vertical mouse wheel is translated. Horizontal input scrolls natively, since
    // consuming it keeps Chromium from starting the gesture scroll that swipe navigation tracks.
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      let delta = event.deltaY;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= 16;
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= viewport.clientWidth;

      if (!scrollLeftByWheel(viewport, event, delta)) return;
      event.preventDefault();
    };

    const content = viewport.firstElementChild;
    const stopObserving = observeResize(
      content ? [row ?? viewport, viewport, content] : [row ?? viewport, viewport],
      update,
    );
    viewport.addEventListener("scroll", update, { passive: true });
    viewport.addEventListener("wheel", handleWheel, { passive: false });
    row?.addEventListener("wheel", rowWheel, { passive: false });
    update();

    return () => {
      tabListRef.current = null;
      stopObserving();
      viewport.removeEventListener("scroll", update);
      viewport.removeEventListener("wheel", handleWheel);
      row?.removeEventListener("wheel", rowWheel);
      row?.removeAttribute("data-tab-row-overflow");
    };
  };

  const addSurfaceMenu =
    paneTabsId !== null ? (
      <LayoutNewTabButton tabId={paneTabsId} />
    ) : // A notch keeps it while empty too: an empty notch reads as a broken corner.
    canAddSurface && (props.open !== false || props.surfaces.length > 0 || notched) ? (
      <Menu open={addSurfaceMenuOpen} onOpenChange={setAddSurfaceMenuOpen}>
        <MenuTrigger
          render={
            <Button
              aria-label={gt`Add panel surface`}
              className="shrink-0"
              size="icon-xs"
              variant="ghost-muted"
            />
          }
        >
          <Plus className="size-3.5" />
        </MenuTrigger>
        <MenuPopup
          align="start"
          side="bottom"
          sideOffset={6}
          onKeyDownCapture={handleAddSurfaceMenuKeyDown}
        >
          <SurfaceMenuItems
            actions={addSurfaceActions}
            browserProfiles={browserProfiles}
            onAddBrowserInProfile={props.onAddBrowserInProfile}
            onClose={() => setAddSurfaceMenuOpen(false)}
          />
        </MenuPopup>
      </Menu>
    ) : null;

  const activeTabStrip = (
    <PanelTabStrip
      key="__active__"
      notched={notched}
      // A scrolling strip in the title bar leaves the drag region, so trackpad scrolls reach it.
      noDrag={ownsDesktopTitleBar && tabScrollState.hasOverflow}
      ref={attachTabList}
      onKeyDown={(event) => {
        if (!hasSelection || event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        clearSelection();
      }}
    >
      <SortableTabList
        surfaces={props.surfaces}
        selectedIds={selectedIds}
        onClearSelection={clearSelection}
        onMove={props.onMoveSurfaces}
      >
        {props.surfaces.map((surface) => {
          const previewTabId = previewTabIdOf(surface, props.previewSessions);
          const favicon = previewFaviconOf(surface, props.previewSessions, props.desktopByTabId);
          return (
            <RightPanelTab
              key={surface.id}
              surface={surface}
              // A layout tab's strip drags the whole tab instead.
              dragDisabled={
                !props.onMoveSurfaces || renamingDeviceId === surface.id || layoutTabId !== null
              }
              active={surface.id === props.activeSurfaceId}
              selected={layoutTabId !== null ? paneTabSelected : selectedIds.includes(surface.id)}
              tabListRef={tabListRef}
              pending={props.pendingSurfaceIds.has(surface.id)}
              title={surfaceTitle(
                surface,
                props.previewSessions,
                props.terminalLabelsById,
                messages,
              )}
              audio={tabAudioState(
                previewTabId ? (props.desktopByTabId[previewTabId] ?? null) : null,
              )}
              audioRuntimeTabId={
                previewTabId ? (props.previewRuntimeTabId?.(previewTabId) ?? null) : null
              }
              previewUrl={favicon.url}
              previewCapturedUrl={favicon.capturedUrl}
              theme={resolvedTheme}
              environmentId={props.environmentId}
              pullRequestStatusSeed={props.pullRequestStatusSeeds?.[surface.id]}
              renaming={renamingDeviceId === surface.id}
              canRename={props.onRenameDevice !== undefined}
              ownsDesktopTitleBar={ownsDesktopTitleBar}
              notched={notched}
              layoutTabId={layoutTabId}
              threadTitle={props.threadTitle ?? null}
              onActivate={onActivateTab}
              onKeepFile={onKeepFileTab}
              onClose={onCloseTab}
              onAuxClick={onTabAuxClick}
              onContextMenu={onTabContextMenu}
              onStartRename={onStartRenameTab}
              onFinishRename={onFinishRenameTab}
            />
          );
        })}
      </SortableTabList>
      {notched ? null : addSurfaceMenu}
    </PanelTabStrip>
  );

  return (
    <PreviewPanelShell
      workspaceArea
      workspaceFocusKey={`panel:${props.environmentId}:${props.activeSurfaceId ?? "empty"}`}
      workspaceLabel={
        focusedSurface
          ? gt`Workspace panel: ${{
              title: surfaceTitle(
                focusedSurface,
                props.previewSessions,
                props.terminalLabelsById,
                messages,
              ),
            }}`
          : gt`Workspace panel`
      }
      mode={props.mode}
      {...(props.maximized !== undefined ? { maximized: props.maximized } : {})}
      {...(props.open !== undefined ? { open: props.open } : {})}
      {...(props.restoreFocusOnUnmount
        ? { restoreFocusOnUnmount: props.restoreFocusOnUnmount }
        : {})}
      {...(props.widthStorageKey !== undefined ? { widthStorageKey: props.widthStorageKey } : {})}
      {...(props.defaultWidth !== undefined ? { defaultWidth: props.defaultWidth } : {})}
      {...(props.pane ? { pane: true } : {})}
      {...(props.inlineSize ? { inlineSize: props.inlineSize } : {})}
      onMouseDown={preventThumbButtonFocus}
      onMouseUp={(event) =>
        takeThumbButtonNavigation(
          event,
          focusedSurface?.kind === "preview"
            ? (action) => dispatchPreviewAction(action, view)
            : undefined,
        )
      }
    >
      <div
        className={cn(
          // diff-toolbar: the active surface's actions sit in this row and fold
          // into a menu when the pane is narrow (DiffViewControls).
          "@container/diff-toolbar flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1",
          // A layout pane's row lines up with its chat's header and starts at
          // the pane's edge, under its notch.
          notched
            ? cn(
                "relative z-10 ps-1.5 pe-2 md:ps-0",
                COLLAPSED_SIDEBAR_INSET_EASE_CLASS,
                (focusedSurface && PANE_BODY_SURFACE_CLASS[focusedSurface.kind]) ?? "bg-background",
              )
            : "pl-2",
          !notched && (props.mode === "inline" && !props.layoutControls ? "pr-28" : "pr-3"),
          ownsDesktopTitleBar && "drag-region",
          ownsDesktopTitleBar && "wco:pr-(--workspace-native-controls-inset)",
          props.mode === "inline" && props.maximized && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
          // The leading embedded pane shares the mobile row with the shell toggle.
          notched && leadingEdge && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        )}
        data-right-panel-tabbar
        data-pane-header={notched ? "" : undefined}
      >
        <PanelTabsNotch
          notched={notched}
          secondStrip={paneTabsId === null}
          addButton={addSurfaceMenu}
          pinnedTab={
            pinnedChatTab ? (
              <span className="flex max-w-24 min-w-0 shrink-0">
                <LayoutPaneTab tab={pinnedChatTab} />
              </span>
            ) : null
          }
        >
          {layoutTabId !== null ? (
            paneTabs.some((tab) => tab.id === layoutTabId) ? (
              paneTabs
                .filter((tab) => tab.id !== pinnedChatTab?.id)
                .map((tab) =>
                  tab.id === layoutTabId ? (
                    activeTabStrip
                  ) : (
                    <LayoutPaneTab key={tab.id} tab={tab} />
                  ),
                )
            ) : (
              activeTabStrip
            )
          ) : (
            <>
              {paneTabsId !== null
                ? [...siblingTabs.before, ...(pageTab ? [pageTab] : [])]
                    .filter((tab) => tab.id !== pinnedChatTab?.id)
                    .map((tab) => <LayoutPaneTab key={tab.id} tab={tab} />)
                : null}
              {activeTabStrip}
              {paneTabsId !== null
                ? siblingTabs.after
                    .filter((tab) => tab.id !== pinnedChatTab?.id)
                    .map((tab) => <LayoutPaneTab key={tab.id} tab={tab} />)
                : null}
            </>
          )}
        </PanelTabsNotch>
        {/* In the notch the tabs scroll by wheel and ctrl+Tab; the actions need the room. */}
        {!notched && tabScrollState.hasOverflow ? (
          <div
            className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]"
            role="group"
            aria-label={gt`Scroll panel tabs`}
            data-tab-scroll-arrows
          >
            <SharedTooltipTrigger
              render={
                <span className="inline-flex">
                  <Button
                    aria-label={gt`Scroll tabs left`}
                    disabled={!tabScrollState.canScrollLeft}
                    onClick={() => scrollTabs(-1)}
                    size="icon-xs"
                    variant="ghost"
                  >
                    <ChevronLeft />
                  </Button>
                </span>
              }
              label={
                <>
                  <T>Scroll tabs left</T>
                </>
              }
            />
            <SharedTooltipTrigger
              render={
                <span className="inline-flex">
                  <Button
                    aria-label={gt`Scroll tabs right`}
                    disabled={!tabScrollState.canScrollRight}
                    onClick={() => scrollTabs(1)}
                    size="icon-xs"
                    variant="ghost"
                  >
                    <ChevronRight />
                  </Button>
                </span>
              }
              label={
                <>
                  <T>Scroll tabs right</T>
                </>
              }
            />
          </div>
        ) : null}
        <PanelActionsNotch
          notched={notched && props.activeSurfaceId !== null}
          hasActions={hasActions || props.layoutControls !== undefined}
        >
          {mobileDiff ? (
            <span ref={setMobileBreadcrumbSlot} className="flex min-w-0 items-center gap-1" />
          ) : null}
          <div
            ref={setActionsSlot}
            className="ms-auto flex shrink-0 items-center gap-0.5 empty:hidden [-webkit-app-region:no-drag]"
            data-right-panel-tab-actions
          />
          {props.layoutControls}
        </PanelActionsNotch>
        {ownsDesktopTitleBar && !props.layoutControls ? (
          <span aria-hidden className="hidden w-24 shrink-0 wco:block" />
        ) : null}
        {ownsDesktopTitleBar ? (
          <span
            aria-hidden
            className="pointer-events-none fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] h-[var(--workspace-topbar-height)] w-28 [-webkit-app-region:no-drag]"
          />
        ) : null}
      </div>
      <div
        className={cn("flex min-h-0 flex-1 flex-col", notched && PANE_BODY_UNDER_HEADER_CLASS)}
        data-right-panel-surface-content
        data-right-panel-surface-kind={focusedSurface?.kind}
      >
        {props.activeSurfaceId === null ? (
          <RightPanelEmptyState
            open={props.open !== false}
            onClose={props.onClose}
            onAddBrowser={props.onAddBrowser}
            onAddBrowserInProfile={props.onAddBrowserInProfile}
            browserProfiles={browserProfiles}
            onAddTerminal={props.onAddTerminal}
            onAddDiff={props.onAddDiff}
            onAddFiles={props.onAddFiles}
            onAddPullRequest={props.onAddPullRequest}
            onAddPullRequests={props.onAddPullRequests}
            onAddDevice={props.onAddDevice}
            onAddSubagents={props.onAddSubagents}
            onAddSideChat={props.onAddSideChat}
            browserAvailable={props.browserAvailable}
            browserUnavailableReason={props.browserUnavailableReason}
            terminalAvailable={props.terminalAvailable}
            diffAvailable={props.diffAvailable}
            filesAvailable={props.filesAvailable}
            pullRequestAvailable={props.pullRequestAvailable}
            pullRequestsAvailable={props.pullRequestsAvailable}
            deviceAvailable={props.deviceAvailable}
            subagentsAvailable={props.subagentsAvailable === true}
            sideChatAvailable={props.sideChatAvailable === true}
            sideChatDisabledReason={props.sideChatDisabledReason ?? null}
          />
        ) : (
          <PanelTabSlotsContext value={tabSlots}>{props.children}</PanelTabSlotsContext>
        )}
      </div>
    </PreviewPanelShell>
  );
}

function DeviceTabTooltip(props: {
  surface: Extract<RightPanelSurface, { kind: "device" }>;
  environmentId: EnvironmentId | null;
  title: string;
}) {
  const gt = useGT();
  const target = props.surface.target;
  const { state } = useDeviceState(target ? props.environmentId : null);
  const device = target
    ? state.devices.find((entry) => entry.hostId === target.hostId && entry.id === target.deviceId)
    : undefined;
  const host = target ? state.hosts.find((entry) => entry.id === target.hostId) : undefined;
  return (
    <div className="flex flex-col gap-0.5">
      <span>{props.title}</span>
      {target ? (
        <span className="flex flex-col gap-0.5 text-muted-foreground">
          <span>{host?.label ?? gt`Device host`}</span>
          <span>{device?.version ?? (target.platform === "ios" ? "iOS" : "Android")}</span>
        </span>
      ) : null}
    </div>
  );
}
