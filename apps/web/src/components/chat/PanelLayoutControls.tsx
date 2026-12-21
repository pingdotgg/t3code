import { ForwardCompatibleArray } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  LayoutGridIcon,
  PanelBottomIcon,
  PanelRightIcon,
  PinIcon,
  SquareMenuIcon,
  Maximize2Icon,
  Minimize2Icon,
} from "lucide-react";
import { useGT } from "gt-react";
import {
  memo,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { requestWorkspaceContentFocus } from "~/lib/workspaceFocus";
import { useUiTranslation } from "../../hooks/useUiTranslation";

import type { ThreadPanelPresentation } from "../../rightPanelLayout";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "../ui/menu";
import { PopoverCreateHandle, PopoverTrigger } from "../ui/popover";
import { useMobileSidebarSheetMounted } from "../ui/sidebar";
import { Toggle } from "../ui/toggle";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { preloadThreadTerminalDrawer } from "../PersistentThreadTerminals";
import { useChatCanvas } from "./ChatCanvasContext";

/** Stable ids let the header remember which split-panel tools a session pins. */
export type PanelShortcutId =
  | "browser"
  | "terminal"
  | "files"
  | "diff"
  | "pull-request"
  | "linked-items"
  | "device"
  | "subagents"
  | "side-chat";

export const CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY = "t3code:chat-header-pinned-shortcuts:v1";
export const CHAT_PANEL_DOCK_AUTO_HIDE_STORAGE_KEY = "t3code:chat-panel-dock-auto-hide:v1";

const DOCK_PROXIMITY_REVEAL_PAD_X = 24;
const DOCK_PROXIMITY_KEEP_PAD_X = 40;
const DOCK_PROXIMITY_PAD_Y = 48;
const DOCK_AUTO_HIDE_DELAY_MS = 180;

const PINNED_SHORTCUTS_SCHEMA = ForwardCompatibleArray(
  Schema.Literals([
    "browser",
    "terminal",
    "files",
    "diff",
    "pull-request",
    "linked-items",
    "device",
    "subagents",
    "side-chat",
  ]),
);
const DEFAULT_PINNED_SHORTCUTS: readonly PanelShortcutId[] = ["browser", "terminal", "side-chat"];

/** Pinned split-panel tools; unknown ids are dropped and a corrupt store falls back to the default. */
function usePinnedPanelShortcuts() {
  return useLocalStorage(
    CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY,
    DEFAULT_PINNED_SHORTCUTS,
    PINNED_SHORTCUTS_SCHEMA,
  );
}

/** Whether the right-edge floating panel dock hides until the pointer approaches (default: always visible). */
function usePanelDockAutoHide() {
  return useLocalStorage(CHAT_PANEL_DOCK_AUTO_HIDE_STORAGE_KEY, false, Schema.Boolean);
}

export interface PanelShortcutAction {
  readonly id: PanelShortcutId;
  readonly label: string;
  readonly icon: ReactNode;
  readonly available: boolean;
  readonly active?: boolean;
  /** Single-key hint shown in the menu, such as `B` for browser. */
  readonly shortcut?: string;
  readonly onClick: () => void;
}

export interface PanelLayoutControlsProps {
  shortcuts?: readonly PanelShortcutAction[] | undefined;
  showThreadPanelControl?: boolean;
  showTerminalControl?: boolean;
  showRightPanelControl?: boolean;
  terminalAvailable: boolean;
  terminalOpen: boolean;
  terminalShortcutLabel: string | null;
  threadPanelOpen: boolean;
  threadPanelPresentation: ThreadPanelPresentation;
  threadPanelPopoverHandle?: ReturnType<typeof PopoverCreateHandle>;
  threadPanelShortcutLabel: string | null;
  threadPanelBadge?: {
    readonly count: number;
    readonly tone: "default" | "warning" | "danger";
  } | null;
  rightPanelAvailable: boolean;
  rightPanelOpen: boolean;
  rightPanelShortcutLabel: string | null;
  rightPanelUnavailableLabel?: string;
  onToggleTerminal: () => void;
  onToggleThreadPanel: () => void;
  onToggleRightPanel: () => void;
}

function PanelShortcutsMenu({
  shortcuts,
  pinnedShortcutIds,
  autoHideDock,
  open,
  onOpenChange,
  onTogglePin,
  onAutoHideDockChange,
  buttonSize,
  tooltipSide,
  popupSide,
  popupAlign,
  popupSideOffset,
}: {
  readonly shortcuts: readonly PanelShortcutAction[];
  readonly pinnedShortcutIds: readonly PanelShortcutId[];
  readonly autoHideDock: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onTogglePin: (id: PanelShortcutId) => void;
  readonly onAutoHideDockChange: (autoHide: boolean) => void;
  readonly buttonSize: "icon" | "icon-sm";
  readonly tooltipSide: "bottom" | "left";
  readonly popupSide: "bottom" | "left";
  readonly popupAlign: "end" | "center";
  readonly popupSideOffset: number;
}) {
  const gt = useGT();
  const moreToolsLabel = gt`More panel tools`;
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.key.length !== 1) return;
    const key = event.key.toLowerCase();
    const action = shortcuts.find((item) => item.available && item.shortcut?.toLowerCase() === key);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    onOpenChange(false);
    action.onClick();
  };

  return (
    <Menu open={open} onOpenChange={onOpenChange}>
      <SharedTooltipTrigger
        label={moreToolsLabel}
        side={tooltipSide}
        render={
          <MenuTrigger
            render={
              <Button
                type="button"
                size={buttonSize}
                variant="ghost"
                className="shrink-0 [-webkit-app-region:no-drag]"
                aria-label={moreToolsLabel}
              />
            }
          />
        }
      >
        <LayoutGridIcon className="size-4" />
      </SharedTooltipTrigger>
      <MenuPopup
        align={popupAlign}
        side={popupSide}
        sideOffset={popupSideOffset}
        onKeyDownCapture={handleKeyDown}
      >
        {shortcuts.map((action) => {
          const pinned = pinnedShortcutIds.includes(action.id);
          const pinLabel = pinned
            ? gt`Unpin ${{ name: action.label }}`
            : gt`Pin ${{ name: action.label }}`;
          return (
            <div key={action.id} className="flex items-center gap-1">
              <MenuItem
                className="min-w-0 flex-1"
                disabled={!action.available}
                aria-keyshortcuts={action.shortcut}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowRight") return;
                  const pinBtn =
                    event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(
                      "[data-panel-shortcut-pin]",
                    );
                  if (!pinBtn) return;
                  event.preventDefault();
                  pinBtn.focus();
                }}
                onClick={action.onClick}
              >
                {action.icon}
                <span className="min-w-0 truncate">{action.label}</span>
                {action.shortcut ? <MenuShortcut>{action.shortcut}</MenuShortcut> : null}
              </MenuItem>
              <SharedTooltipTrigger
                label={pinLabel}
                render={
                  <Button
                    aria-label={pinLabel}
                    aria-pressed={pinned}
                    data-panel-shortcut-pin=""
                    size="icon-xs"
                    variant="ghost-muted"
                    onKeyDown={(event) => {
                      if (event.key !== "ArrowLeft") return;
                      const rowItem =
                        event.currentTarget.parentElement?.querySelector<HTMLElement>(
                          '[role="menuitem"]',
                        );
                      if (!rowItem) return;
                      event.preventDefault();
                      rowItem.focus();
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      onTogglePin(action.id);
                    }}
                  />
                }
              >
                <PinIcon
                  aria-hidden
                  className={
                    pinned ? "text-primary opacity-100" : "text-muted-foreground opacity-40"
                  }
                />
              </SharedTooltipTrigger>
            </div>
          );
        })}
        <MenuSeparator />
        <MenuCheckboxItem
          checked={autoHideDock}
          variant="switch"
          closeOnClick={false}
          onCheckedChange={(checked) => onAutoHideDockChange(Boolean(checked))}
        >
          {gt`Auto-hide toolbar`}
        </MenuCheckboxItem>
      </MenuPopup>
    </Menu>
  );
}

/** Floating right-edge vertical capsule for pinned thread panel tools on wide chat columns. */
export const PanelShortcutsFloatingDock = memo(function PanelShortcutsFloatingDock({
  shortcuts,
  inlineDetailsPanelOpen = false,
}: {
  readonly shortcuts: readonly PanelShortcutAction[];
  readonly inlineDetailsPanelOpen?: boolean | undefined;
}) {
  const gt = useGT();
  const canvas = useChatCanvas();
  const dockRef = useRef<HTMLDivElement>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pinnedShortcutIds, setPinnedShortcutIds] = usePinnedPanelShortcuts();
  const [autoHideDock, setAutoHideDock] = usePanelDockAutoHide();
  const [proximityRevealed, setProximityRevealed] = useState(false);
  const [dockHovered, setDockHovered] = useState(false);
  const [dockFocused, setDockFocused] = useState(false);
  const [touchRevealed, setTouchRevealed] = useState(false);
  const [detailsOffset, setDetailsOffset] = useState<{
    readonly top?: number;
    readonly right?: number;
  } | null>(null);
  const hasShortcuts = shortcuts.length > 0;
  const detailsPlacement = inlineDetailsPanelOpen ? (canvas?.detailsCardPlacement ?? null) : null;
  const detailsTop = detailsPlacement?.y ?? null;
  const detailsRight = detailsPlacement?.right ?? null;
  const detailsWidth = detailsPlacement?.width ?? null;
  const activeDetailsOffset =
    detailsTop !== null && detailsRight !== null && detailsWidth !== null ? detailsOffset : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the inline details card via ResizeObserver to keep the floating dock clear of it along the right edge
  useEffect(() => {
    if (!hasShortcuts || detailsTop === null || detailsRight === null || detailsWidth === null) {
      return;
    }
    const dock = dockRef.current;
    const canvasEl = dock?.closest<HTMLElement>("[data-chat-canvas]");
    if (!dock || !canvasEl) return;

    let observedDetailsEl: HTMLElement | null = null;
    let stopDetailsResize: (() => void) | null = null;

    const measure = () => {
      const detailsEl = canvasEl.querySelector<HTMLElement>('[data-thread-details-panel="inline"]');
      if (!detailsEl) {
        setDetailsOffset(null);
        return;
      }
      const canvasHeight = canvasEl.clientHeight;
      const dockHeight = dock.offsetHeight;
      if (canvasHeight <= 0 || dockHeight <= 0) return;
      const detailsBottom = detailsTop + detailsEl.offsetHeight;
      const defaultTop = Math.round(canvasHeight * 0.46 - dockHeight / 2);
      const belowCardTop = Math.ceil(detailsBottom + 12);
      const next =
        belowCardTop + dockHeight <= canvasHeight - 12
          ? { top: Math.max(defaultTop, belowCardTop) }
          : { right: detailsRight + detailsWidth + 12 };
      setDetailsOffset((current) =>
        current?.top === next.top && current?.right === next.right ? current : next,
      );
    };

    const syncDetailsObserver = () => {
      const nextDetailsEl = canvasEl.querySelector<HTMLElement>(
        '[data-thread-details-panel="inline"]',
      );
      if (nextDetailsEl === observedDetailsEl) return;
      stopDetailsResize?.();
      stopDetailsResize = null;
      observedDetailsEl = nextDetailsEl;
      if (nextDetailsEl !== null) {
        stopDetailsResize = observeResize(nextDetailsEl, measure);
      }
    };

    const stopCanvasResize = observeResize([canvasEl, dock], measure);
    syncDetailsObserver();
    const observer = new MutationObserver(() => {
      syncDetailsObserver();
      measure();
    });
    observer.observe(canvasEl, { childList: true });
    return () => {
      stopCanvasResize();
      stopDetailsResize?.();
      observer.disconnect();
    };
  }, [hasShortcuts, detailsTop, detailsRight, detailsWidth]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks pointer proximity to the right-edge dock when auto-hide is enabled
  useEffect(() => {
    if (!hasShortcuts || !autoHideDock) return;
    const dock = dockRef.current;
    const hostEl = dock?.closest<HTMLElement>("[data-chat-canvas]") ?? dock?.parentElement;
    if (!dock || !hostEl) return;

    let hideTimer: number | null = null;
    let isNear = false;
    const ownerWindow = dock.ownerDocument.defaultView ?? window;

    const clearHideTimer = () => {
      if (hideTimer !== null) {
        ownerWindow.clearTimeout(hideTimer);
        hideTimer = null;
      }
    };

    const scheduleHide = () => {
      if (hideTimer !== null) return;
      hideTimer = ownerWindow.setTimeout(() => {
        hideTimer = null;
        isNear = false;
        setProximityRevealed(false);
        setTouchRevealed(false);
      }, DOCK_AUTO_HIDE_DELAY_MS);
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const hostRect = hostEl.getBoundingClientRect();
      const shiftedFromRightEdge = dock.style.right !== "";
      // Fast-path skip dock layout reads when the cursor is far from the right edge.
      if (!isNear && !shiftedFromRightEdge && event.clientX < hostRect.right - 96) return;
      const dockWidth = dock.offsetWidth;
      const dockHeight = dock.offsetHeight;
      if (dockWidth <= 0 || dockHeight <= 0) return;
      const dockRect = dock.getBoundingClientRect();
      // offsetLeft ignores the horizontal hide transform, giving the dock's resting left edge.
      const anchorLeft = hostRect.left + dock.offsetLeft;
      const anchorRight = shiftedFromRightEdge ? anchorLeft + dockWidth + 16 : hostRect.right;
      const padX = isNear ? DOCK_PROXIMITY_KEEP_PAD_X : DOCK_PROXIMITY_REVEAL_PAD_X;
      const nearX = event.clientX >= anchorLeft - padX && event.clientX <= anchorRight;
      const nearY =
        event.clientY >= dockRect.top - DOCK_PROXIMITY_PAD_Y &&
        event.clientY <= dockRect.bottom + DOCK_PROXIMITY_PAD_Y;
      if (nearX && nearY) {
        clearHideTimer();
        if (!isNear) {
          isNear = true;
          setProximityRevealed(true);
        }
      } else if (isNear) {
        scheduleHide();
      }
    };

    const handlePointerLeave = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      if (isNear) {
        scheduleHide();
      }
    };

    hostEl.addEventListener("pointermove", handlePointerMove, { passive: true });
    hostEl.addEventListener("pointerleave", handlePointerLeave);
    return () => {
      clearHideTimer();
      hostEl.removeEventListener("pointermove", handlePointerMove);
      hostEl.removeEventListener("pointerleave", handlePointerLeave);
    };
  }, [hasShortcuts, autoHideDock]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses a touch-revealed auto-hidden dock when tapping outside it
  useEffect(() => {
    if (!autoHideDock || !touchRevealed) return;
    const dock = dockRef.current;
    if (!dock) return;
    const ownerDocument = dock.ownerDocument;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && dock.contains(target)) return;
      setTouchRevealed(false);
    };
    ownerDocument.addEventListener("pointerdown", handlePointerDown);
    return () => {
      ownerDocument.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [autoHideDock, touchRevealed]);

  if (!hasShortcuts) return null;
  const pinnedShortcuts = shortcuts.filter((action) => pinnedShortcutIds.includes(action.id));
  const togglePinnedShortcut = (id: PanelShortcutId) => {
    setPinnedShortcutIds((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );
  };
  const handleAutoHideChange = (next: boolean) => {
    setAutoHideDock(next);
    setProximityRevealed(false);
    setTouchRevealed(false);
    if (!next) {
      setDockHovered(false);
    }
  };
  const engaged = shortcuts.some((action) => action.active) || shortcutsOpen;
  const revealed =
    !autoHideDock ||
    proximityRevealed ||
    dockHovered ||
    dockFocused ||
    shortcutsOpen ||
    touchRevealed;
  const dockStyle: CSSProperties | undefined =
    activeDetailsOffset !== null
      ? {
          ...(activeDetailsOffset.top !== undefined ? { top: activeDetailsOffset.top } : {}),
          ...(activeDetailsOffset.right !== undefined ? { right: activeDetailsOffset.right } : {}),
        }
      : undefined;

  return (
    <>
      {autoHideDock && !revealed ? (
        <button
          type="button"
          data-panel-shortcuts-handle=""
          aria-label={gt`Show panel tools`}
          style={dockStyle}
          onClick={() => setTouchRevealed(true)}
          className={cn(
            "pointer-events-auto absolute right-0 z-30 hidden h-14 w-3 cursor-pointer items-center justify-end pr-0.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[28rem]/chat-column:flex",
            activeDetailsOffset?.top === undefined && "top-[46%] -translate-y-1/2",
          )}
        >
          <span
            aria-hidden="true"
            className="h-8 w-1 rounded-full bg-muted-foreground/30 transition-colors hover:bg-muted-foreground/60"
          />
        </button>
      ) : null}
      <div
        ref={dockRef}
        data-panel-shortcuts-dock=""
        data-dock-visibility={autoHideDock ? "auto-hide" : "always"}
        data-dock-revealed={revealed ? "true" : "false"}
        role="toolbar"
        aria-orientation="vertical"
        aria-label={gt`More panel tools`}
        style={dockStyle}
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") setDockHovered(true);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== "touch") setDockHovered(false);
        }}
        onFocus={(event) => {
          if (event.target instanceof HTMLElement && event.target.matches(":focus-visible")) {
            setDockFocused(true);
          }
        }}
        onBlur={(event) => {
          const nextTarget = event.relatedTarget;
          if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
          setDockFocused(false);
        }}
        className={cn(
          // Promote the translucent floating dock onto a transform layer so Chromium does not
          // drop its backdrop/border/menu-button paint across overlay or theme transitions.
          "absolute right-2 z-30 hidden flex-col items-center gap-1 rounded-xl border border-border/80 bg-card/90 p-1 shadow-xs backdrop-blur-md will-change-transform transition-[transform,opacity,top,right] duration-150 ease-out motion-reduce:transition-none @min-[28rem]/chat-column:flex @min-[42rem]/chat-column:right-3",
          activeDetailsOffset?.top === undefined && "top-[46%] -translate-y-1/2",
          revealed
            ? cn(
                "pointer-events-auto translate-x-0",
                engaged || autoHideDock
                  ? "opacity-100"
                  : "opacity-85 hover:opacity-100 focus-within:opacity-100",
              )
            : "pointer-events-none translate-x-[calc(100%+0.75rem)] opacity-0",
        )}
      >
        {pinnedShortcuts.map((action) => {
          const active = Boolean(action.active);
          return (
            <SharedTooltipTrigger
              key={action.id}
              label={action.label}
              side="left"
              render={<span className="flex shrink-0" />}
            >
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="shrink-0"
                disabled={!action.available}
                aria-label={action.label}
                aria-pressed={active}
                data-pressed={active ? "" : undefined}
                data-panel-shortcut={action.id}
                onClick={action.onClick}
              >
                {action.icon}
              </Button>
            </SharedTooltipTrigger>
          );
        })}
        {pinnedShortcuts.length > 0 ? (
          <div aria-hidden="true" className="my-0.5 h-px w-4 shrink-0 bg-border/60" />
        ) : null}
        <PanelShortcutsMenu
          shortcuts={shortcuts}
          pinnedShortcutIds={pinnedShortcutIds}
          autoHideDock={autoHideDock}
          open={shortcutsOpen}
          onOpenChange={setShortcutsOpen}
          onTogglePin={togglePinnedShortcut}
          onAutoHideDockChange={handleAutoHideChange}
          buttonSize="icon-sm"
          tooltipSide="left"
          popupSide="left"
          popupAlign="center"
          popupSideOffset={12}
        />
      </div>
    </>
  );
});

export const PanelLayoutControls = memo(function PanelLayoutControls({
  shortcuts,
  showThreadPanelControl = true,
  showTerminalControl = true,
  showRightPanelControl = true,
  terminalAvailable,
  terminalOpen,
  terminalShortcutLabel,
  threadPanelOpen,
  threadPanelPresentation,
  threadPanelPopoverHandle,
  threadPanelShortcutLabel,
  threadPanelBadge,
  rightPanelAvailable,
  rightPanelOpen,
  rightPanelShortcutLabel,
  rightPanelUnavailableLabel,
  onToggleTerminal,
  onToggleThreadPanel,
  onToggleRightPanel,
}: PanelLayoutControlsProps) {
  const t = useUiTranslation();
  const ownerDocument = useOwnerWindow().document;
  const closeFromPanelByPointer = useRef(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pinnedShortcutIds, setPinnedShortcutIds] = usePinnedPanelShortcuts();
  const [autoHideDock, setAutoHideDock] = usePanelDockAutoHide();
  const hasShortcuts = shortcuts !== undefined && shortcuts.length > 0;
  if (!hasShortcuts && shortcutsOpen) {
    setShortcutsOpen(false);
  }
  const togglePinnedShortcut = (id: PanelShortcutId) => {
    setPinnedShortcutIds((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );
  };
  const rightPanelUnavailable = rightPanelUnavailableLabel ?? t("Right panel is unavailable");
  const showThreadPanelBadge =
    !threadPanelOpen && threadPanelBadge != null && threadPanelBadge.count > 0;
  const threadPanelToggle = (
    <Toggle
      className="relative shrink-0 [-webkit-app-region:no-drag]"
      pressed={threadPanelOpen}
      onPressedChange={threadPanelPresentation === "popover" ? undefined : onToggleThreadPanel}
      aria-label={t("Toggle thread details panel")}
      variant="ghost"
      size="icon-sm"
    >
      <SquareMenuIcon className="size-4" />
      {showThreadPanelBadge ? (
        <span
          aria-hidden
          data-thread-panel-badge={threadPanelBadge.tone}
          className={cn(
            "pointer-events-none absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-1 text-3xs font-semibold leading-none tabular-nums ring-1 ring-background",
            threadPanelBadge.tone === "danger"
              ? "bg-destructive text-destructive-foreground"
              : threadPanelBadge.tone === "warning"
                ? "bg-warning text-background"
                : "bg-secondary text-foreground border border-border",
          )}
        >
          {threadPanelBadge.count > 99 ? "99+" : threadPanelBadge.count}
        </span>
      ) : null}
    </Toggle>
  );
  const threadPanelControl = (
    <SharedTooltipTrigger
      render={<span className="flex shrink-0" data-thread-panel-toggle />}
      label={
        threadPanelShortcutLabel
          ? t("Toggle thread details ({shortcut})", { shortcut: threadPanelShortcutLabel })
          : t("Toggle thread details")
      }
      side="bottom"
    >
      {threadPanelPresentation === "popover" ? (
        <PopoverTrigger handle={threadPanelPopoverHandle} render={threadPanelToggle} />
      ) : (
        threadPanelToggle
      )}
    </SharedTooltipTrigger>
  );

  return (
    <div
      className="flex h-full shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
      data-panel-layout-controls
    >
      {hasShortcuts ? (
        <div className="flex shrink-0 items-center gap-1 @min-[28rem]/chat-column:hidden">
          <PanelShortcutsMenu
            shortcuts={shortcuts}
            pinnedShortcutIds={pinnedShortcutIds}
            autoHideDock={autoHideDock}
            open={shortcutsOpen}
            onOpenChange={setShortcutsOpen}
            onTogglePin={togglePinnedShortcut}
            onAutoHideDockChange={setAutoHideDock}
            buttonSize="icon-sm"
            tooltipSide="bottom"
            popupSide="bottom"
            popupAlign="end"
            popupSideOffset={6}
          />
          {showThreadPanelControl || showTerminalControl || showRightPanelControl ? (
            <div aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border/60" />
          ) : null}
        </div>
      ) : null}
      {showThreadPanelControl ? threadPanelControl : null}
      {showTerminalControl ? (
        <SharedTooltipTrigger
          render={<span className="flex shrink-0" />}
          label={
            terminalAvailable
              ? terminalShortcutLabel
                ? t("Toggle terminal drawer ({shortcut})", { shortcut: terminalShortcutLabel })
                : t("Toggle terminal drawer")
              : t("Terminal drawer is unavailable")
          }
          side="bottom"
        >
          <Toggle
            className="shrink-0 [-webkit-app-region:no-drag]"
            pressed={terminalOpen}
            onPointerEnter={terminalAvailable ? preloadThreadTerminalDrawer : undefined}
            onFocus={terminalAvailable ? preloadThreadTerminalDrawer : undefined}
            onPressedChange={onToggleTerminal}
            aria-label={t("Toggle terminal drawer")}
            variant="ghost"
            size="icon-sm"
            disabled={!terminalAvailable}
          >
            <PanelBottomIcon className="size-4" />
          </Toggle>
        </SharedTooltipTrigger>
      ) : null}
      {showRightPanelControl ? (
        <SharedTooltipTrigger
          render={<span className="flex shrink-0" />}
          label={
            rightPanelAvailable
              ? rightPanelShortcutLabel
                ? t("Toggle right panel ({shortcut})", { shortcut: rightPanelShortcutLabel })
                : t("Toggle right panel")
              : rightPanelUnavailable
          }
          side="bottom"
        >
          <Toggle
            className="shrink-0 [-webkit-app-region:no-drag]"
            pressed={rightPanelOpen}
            onPointerDown={() => {
              // The press moves focus onto this button, so read where it was first.
              closeFromPanelByPointer.current =
                rightPanelOpen &&
                ownerDocument.activeElement?.closest('[data-workspace-area="panel"]') != null;
            }}
            onPressedChange={(_pressed, { event }) => {
              // Not `instanceof MouseEvent`: a click in a thread pop-out is that window's event.
              const isPointerClick =
                "detail" in event && typeof event.detail === "number" && event.detail > 0;
              const shouldFocusChat = isPointerClick && closeFromPanelByPointer.current;
              closeFromPanelByPointer.current = false;
              onToggleRightPanel();
              if (shouldFocusChat) requestWorkspaceContentFocus(ownerDocument);
            }}
            aria-label={t("Toggle right panel")}
            data-right-panel-toggle
            variant="ghost"
            size="icon-sm"
            disabled={!rightPanelAvailable}
          >
            <PanelRightIcon className="size-4" />
          </Toggle>
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
});

export const RightPanelMaximizeControl = memo(function RightPanelMaximizeControl({
  maximized,
  onToggle,
}: {
  maximized: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  const label = maximized ? gt`Restore panel size` : gt`Maximize panel`;
  return (
    <SharedTooltipTrigger
      render={
        <Toggle
          className="shrink-0 [-webkit-app-region:no-drag]"
          pressed={maximized}
          onPressedChange={onToggle}
          aria-label={label}
          variant="ghost"
          size="icon-sm"
        >
          {maximized ? <Minimize2Icon className="size-4" /> : <Maximize2Icon className="size-4" />}
        </Toggle>
      }
      label={label}
      side="bottom"
    />
  );
});

/** The window's top-right panel controls, with the maximize toggle while the panel is open. */
export function WorkspaceTitlebarControls(props: {
  readonly showMaximizeControl: boolean;
  readonly rightPanelOpen: boolean;
  readonly animationsActive: boolean;
  readonly maximized: boolean;
  readonly onToggleMaximized: () => void;
  readonly children: ReactNode;
}) {
  const mobileSidebarSheetMounted = useMobileSidebarSheetMounted();
  return (
    <div
      className={cn(
        "pointer-events-none fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] z-50 mr-px flex h-[var(--workspace-topbar-height)] items-center gap-1 [-webkit-app-region:no-drag]",
        mobileSidebarSheetMounted && "hidden",
      )}
      data-workspace-titlebar-controls
    >
      {props.showMaximizeControl ? (
        <span
          aria-hidden={!props.rightPanelOpen}
          // Fading out on close would show it beside the thread details toggle that replaces it.
          className={cn(
            "flex shrink-0",
            props.rightPanelOpen &&
              props.animationsActive &&
              "motion-safe:transition-opacity motion-safe:duration-(--panel-animation-duration) motion-safe:ease-out",
            props.rightPanelOpen
              ? "pointer-events-auto opacity-100"
              : "pointer-events-none absolute right-full mr-1 opacity-0",
          )}
          inert={!props.rightPanelOpen}
        >
          <RightPanelMaximizeControl
            maximized={props.maximized}
            onToggle={props.onToggleMaximized}
          />
        </span>
      ) : null}
      {props.children ? (
        <div className="pointer-events-auto flex h-full items-center">{props.children}</div>
      ) : null}
    </div>
  );
}
