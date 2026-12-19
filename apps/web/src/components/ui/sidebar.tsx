import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import { useStableCallback } from "~/hooks/useStableCallback";
import { type M, T, useGT, useMessages } from "gt-react";
import { PanelLeftCloseIcon, PanelLeftIcon } from "lucide-react";
import * as React from "react";
import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { Input, type InputProps } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "~/components/ui/sheet";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useResizeDrag } from "~/hooks/useResizeDrag";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useClientSettings } from "~/hooks/useSettings";
import {
  getLocalStorageItem,
  setLocalStorageItem,
  writeLocalStorageValue,
} from "~/hooks/useLocalStorage";
import { resolveSidebarState, type ResponsiveSidebarState } from "./sidebarState";
import * as Schema from "effect/Schema";
import { announceSidebarVisibility } from "~/lib/accessibilityAnnouncements";

const SIDEBAR_WIDTH = "16rem";
const SIDEBAR_WIDTH_MOBILE = "calc(100vw - var(--spacing) * 3)";
const SIDEBAR_WIDTH_ICON = "3rem";
const SIDEBAR_RESIZE_DEFAULT_MIN_WIDTH = 16 * 16;
const SIDEBAR_COLLAPSE_DRAG_RATIO = 0.75;
const SIDEBAR_PEEK_EDGE_PX = 12;
const SIDEBAR_PEEK_OPEN_DELAY_MS = 100;
const SIDEBAR_PEEK_CLOSE_DELAY_MS = 220;
const SIDEBAR_PEEK_BLOCKING_MODAL_SELECTOR =
  '[data-open]:is([data-slot="dialog-popup"], [data-slot="alert-dialog-popup"], [data-slot="command-dialog-popup"], [data-slot="sheet-popup"])';
const SIDEBAR_PEEK_POPUP_SELECTOR =
  '[data-open]:is([data-slot="menu-popup"], [data-slot="select-popup"], [data-slot="popover-popup"], [data-slot="combobox-popup"]), [data-context-menu="true"]';
const SIDEBAR_PEEK_EDITABLE_SELECTOR = 'input, textarea, [contenteditable="true"]';

type SidebarContextProps = {
  state: ResponsiveSidebarState;
  open: boolean;
  setOpen: (open: boolean) => void;
  openMobile: boolean;
  mobileSheetMounted: boolean;
  setMobileSheetMounted: (mounted: boolean) => void;
  setOpenMobile: (open: boolean) => void;
  isMobile: boolean;
  toggleSidebar: () => void;
  /** Runs before the desktop sidebar collapses. */
  onCollapse: (listener: () => void) => () => void;
};

type SidebarResizableOptions = {
  collapseOnResize?: boolean;
  maxWidth?: number;
  minWidth?: number;
  onResize?: (width: number) => void;
  shouldAcceptWidth?: (context: {
    currentWidth: number;
    nextWidth: number;
    rail: HTMLButtonElement;
    side: "left" | "right";
    sidebarRoot: HTMLElement;
    wrapper: HTMLElement;
  }) => boolean;
  storageKey?: string;
};

type SidebarResolvedResizableOptions = {
  collapseOnResize: boolean;
  maxWidth: number;
  minWidth: number;
  onResize?: (width: number) => void;
  shouldAcceptWidth?: (context: {
    currentWidth: number;
    nextWidth: number;
    rail: HTMLButtonElement;
    side: "left" | "right";
    sidebarRoot: HTMLElement;
    wrapper: HTMLElement;
  }) => boolean;
  storageKey: string | null;
};

type SidebarInstanceContextProps = {
  resizable: SidebarResolvedResizableOptions | null;
  side: "left" | "right";
};

type SidebarMobileContextProps = Pick<SidebarContextProps, "isMobile" | "setOpenMobile">;

type SidebarPeekStore = {
  readonly getOpen: () => boolean;
  readonly getPeekSnapshot: () => boolean;
  readonly onCollapse: (listener: () => void) => () => void;
  readonly setPeeking: (peeking: boolean) => void;
  readonly subscribePeek: (listener: () => void) => () => void;
};

const SidebarContext = React.createContext<SidebarContextProps | null>(null);
// Unchanged by open and close, so the thread list does not re-render every row on each toggle.
const SidebarMobileContext = React.createContext<SidebarMobileContextProps | null>(null);
// Stable store reference so hovering the edge only re-renders peek subscribers, never the thread list.
const SidebarPeekContext = React.createContext<SidebarPeekStore | null>(null);
const SidebarInstanceContext = React.createContext<SidebarInstanceContextProps | null>(null);

const EMPTY_SUBSCRIBE = () => () => {};
const RETURN_FALSE = () => false;

function useSidebar() {
  const context = React.use(SidebarContext);
  if (!context) {
    throw new Error("useSidebar must be used within a SidebarProvider.");
  }

  return context;
}

function useSidebarMobile() {
  const context = React.use(SidebarMobileContext);
  if (!context) {
    throw new Error("useSidebarMobile must be used within a SidebarProvider.");
  }

  return context;
}

function useSidebarVisibility() {
  const { isMobile, open, openMobile } = useSidebar();
  return isMobile ? openMobile : open;
}

/** Whether the collapsed desktop sidebar is temporarily revealed on edge hover. */
function useSidebarPeeking(): boolean {
  const peekStore = React.use(SidebarPeekContext);
  return React.useSyncExternalStore(
    peekStore ? peekStore.subscribePeek : EMPTY_SUBSCRIBE,
    peekStore ? peekStore.getPeekSnapshot : RETURN_FALSE,
    RETURN_FALSE,
  );
}

/** Whether the mobile sidebar sheet covers the page; false outside a SidebarProvider. */
function useMobileSidebarSheetMounted() {
  const context = React.use(SidebarContext);
  return context !== null && context.isMobile && context.mobileSheetMounted;
}

// The `max-md` breakpoint, also read when a shortcut fires.
const SIDEBAR_MOBILE_QUERY = "(max-width: 767px)";

function isMobileViewport(): boolean {
  return typeof window !== "undefined" && window.matchMedia(SIDEBAR_MOBILE_QUERY).matches;
}

function readStoredSidebarOpen(storageKey: string | undefined): boolean | null {
  if (!storageKey) return null;
  try {
    return getLocalStorageItem(storageKey, Schema.Boolean);
  } catch (error) {
    console.error("Could not restore persisted sidebar state.", error);
    return null;
  }
}

// An offcanvas sidebar turns inert once collapsed, which drops focus to the body.
function moveFocusOutOfCollapsingSidebar() {
  const sidebar = document.activeElement?.closest<HTMLElement>(
    '[data-slot="sidebar"][data-collapsible-mode="offcanvas"]',
  );
  const wrapper = sidebar?.closest<HTMLElement>('[data-slot="sidebar-wrapper"]');
  if (!sidebar || !wrapper) return;
  const trigger = Array.from(
    wrapper.querySelectorAll<HTMLElement>('[data-sidebar="trigger"]'),
  ).find((element) => !sidebar.contains(element));
  trigger?.focus({ preventScroll: true });
}

interface SidebarOpenState {
  readonly open: boolean;
  readonly openMobile: boolean;
}

/** Per-provider open state, kept outside React so shortcuts can toggle it at event time. */
function createSidebarOpenStore(defaultOpen: boolean, storageKey: string | undefined, m: M) {
  let state: SidebarOpenState = {
    open: readStoredSidebarOpen(storageKey) ?? defaultOpen,
    openMobile: false,
  };
  let peeking = false;
  const listeners = new Set<() => void>();
  const peekListeners = new Set<() => void>();
  const collapseListeners = new Set<() => void>();
  const publish = (next: SidebarOpenState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const setPeeking = (next: boolean) => {
    if (next === peeking) return;
    peeking = next;
    for (const listener of peekListeners) listener();
  };
  const setOpen = (open: boolean) => {
    setPeeking(false);
    if (!open && state.open) {
      for (const listener of collapseListeners) listener();
      moveFocusOutOfCollapsingSidebar();
    }
    if (open !== state.open) {
      if (!isMobileViewport()) announceSidebarVisibility(open, m);
      publish({ ...state, open });
    }
    if (storageKey) writeLocalStorageValue(storageKey, open, defaultOpen, Schema.Boolean);
  };
  const setOpenMobile = (openMobile: boolean) => {
    if (openMobile) setPeeking(false);
    if (openMobile !== state.openMobile) publish({ ...state, openMobile });
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    getOpen: () => state.open,
    subscribePeek: (listener: () => void) => {
      peekListeners.add(listener);
      return () => {
        peekListeners.delete(listener);
      };
    },
    getPeekSnapshot: () => peeking,
    setPeeking,
    setOpen,
    setOpenMobile,
    toggle: () => (isMobileViewport() ? setOpenMobile(!state.openMobile) : setOpen(!state.open)),
    onCollapse: (listener: () => void) => {
      collapseListeners.add(listener);
      return () => {
        collapseListeners.delete(listener);
      };
    },
  };
}

function attachSidebarHoverPeek({
  peekStore,
  sidebarRef,
}: {
  peekStore: SidebarPeekStore;
  sidebarRef: React.RefObject<HTMLDivElement | null>;
}): () => void {
  const sidebar = sidebarRef.current;
  const wrapper = sidebar?.closest<HTMLElement>('[data-slot="sidebar-wrapper"]');
  const container = sidebar?.querySelector<HTMLElement>('[data-slot="sidebar-container"]');
  if (!sidebar || !wrapper || !container) return () => {};

  const controller = new AbortController();
  const { signal } = controller;
  let lastX: number | null = null;
  let lastY: number | null = null;
  let suppressUntilExit = false;
  let openTimer: number | null = null;
  let closeTimer: number | null = null;
  let settleTimer: number | null = null;
  let pointerDownInside = false;
  let fileDragActive = false;

  const clearTimer = (id: number | null) => {
    if (id !== null) window.clearTimeout(id);
    return null;
  };
  const clearAllTimers = () => {
    openTimer = clearTimer(openTimer);
    closeTimer = clearTimer(closeTimer);
    settleTimer = clearTimer(settleTimer);
  };

  const readTopbarBottom = () => {
    const edge = wrapper.querySelector<HTMLElement>('[data-slot="sidebar-hover-edge"]');
    if (edge) return edge.getBoundingClientRect().top;
    const control = wrapper.querySelector<HTMLElement>("[data-sidebar-control]");
    if (control) {
      const bottom = control.getBoundingClientRect().bottom;
      if (bottom > 0) return bottom;
    }
    const style = getComputedStyle(wrapper);
    const controlsTop = Number.parseFloat(style.getPropertyValue("--workspace-controls-top"));
    const topbarHeight = Number.parseFloat(style.getPropertyValue("--workspace-topbar-height"));
    return (
      (Number.isFinite(controlsTop) ? controlsTop : 0) +
      (Number.isFinite(topbarHeight) ? topbarHeight : 52)
    );
  };
  const isInLeftEdge = (x: number, y: number) => {
    const left = wrapper.getBoundingClientRect().left;
    if (x < left || x > left + SIDEBAR_PEEK_EDGE_PX) return false;
    return y >= readTopbarBottom();
  };
  const hasSidebarOwnedPopup = () =>
    container.querySelector("[data-popup-open]") !== null ||
    document.querySelector('[data-context-menu="true"]') !== null;
  const hasBlockingOverlay = () =>
    document.querySelector(
      `${SIDEBAR_PEEK_BLOCKING_MODAL_SELECTOR}, ${SIDEBAR_PEEK_POPUP_SELECTOR}`,
    ) !== null;
  const isDraggingSidebarResize = () => wrapper.dataset.sidebarDragState !== undefined;
  const isInsidePeekZone = (x: number, target: EventTarget | null) => {
    if (
      target instanceof Element &&
      (container.contains(target) ||
        target.closest(
          `[data-sidebar-control], ${SIDEBAR_PEEK_POPUP_SELECTOR}, [data-slot="tooltip-popup"][data-open]`,
        ) !== null)
    ) {
      return true;
    }
    const wrapperLeft = wrapper.getBoundingClientRect().left;
    // Count the full target width during slide-in so moving rightward toward a row never cancels peek.
    const sidebarRight = Math.max(
      container.getBoundingClientRect().right,
      wrapperLeft + container.offsetWidth,
    );
    return x >= wrapperLeft && x <= sidebarRight;
  };
  const isHeldOpen = () => {
    if (pointerDownInside || hasSidebarOwnedPopup()) return true;
    const active = document.activeElement;
    return (
      active instanceof HTMLElement &&
      container.contains(active) &&
      active.matches(SIDEBAR_PEEK_EDITABLE_SELECTOR)
    );
  };

  const closePeek = (returnFocusToTrigger: boolean) => {
    clearAllTimers();
    pointerDownInside = false;
    fileDragActive = false;
    if (!peekStore.getPeekSnapshot()) return;
    if (returnFocusToTrigger) {
      moveFocusOutOfCollapsingSidebar();
    } else {
      const active = document.activeElement;
      if (active instanceof HTMLElement && sidebar.contains(active)) active.blur();
    }
    peekStore.setPeeking(false);
  };

  const scheduleOpen = () => {
    if (openTimer !== null || peekStore.getPeekSnapshot()) return;
    openTimer = window.setTimeout(() => {
      openTimer = null;
      if (!peekStore.getOpen() && !isDraggingSidebarResize() && !hasBlockingOverlay()) {
        peekStore.setPeeking(true);
      }
    }, SIDEBAR_PEEK_OPEN_DELAY_MS);
  };

  const scheduleClose = () => {
    if (closeTimer !== null || !peekStore.getPeekSnapshot()) return;
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      if (peekStore.getPeekSnapshot() && !isHeldOpen()) closePeek(false);
    }, SIDEBAR_PEEK_CLOSE_DELAY_MS);
  };

  const evaluatePointer = (x: number, y: number, target: EventTarget | null, buttons: number) => {
    if (peekStore.getOpen()) return;
    if (!peekStore.getPeekSnapshot()) {
      const inEdge = isInLeftEdge(x, y);
      if (!inEdge) suppressUntilExit = false;
      if (!inEdge || buttons !== 0 || isDraggingSidebarResize() || hasBlockingOverlay()) {
        openTimer = clearTimer(openTimer);
        return;
      }
      if (!suppressUntilExit) scheduleOpen();
      return;
    }
    if (pointerDownInside && buttons === 0) pointerDownInside = false;
    if (isInsidePeekZone(x, target) || isHeldOpen()) {
      closeTimer = clearTimer(closeTimer);
      return;
    }
    scheduleClose();
  };

  const scheduleSettleCheck = () => {
    if (!peekStore.getPeekSnapshot()) return;
    settleTimer = clearTimer(settleTimer);
    settleTimer = window.setTimeout(() => {
      settleTimer = null;
      if (peekStore.getPeekSnapshot() && lastX !== null && lastY !== null) {
        evaluatePointer(lastX, lastY, null, 0);
      }
    }, 0);
  };

  window.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType !== "mouse") return;
      lastX = event.clientX;
      lastY = event.clientY;
      evaluatePointer(event.clientX, event.clientY, event.target, event.buttons);
    },
    { capture: true, passive: true, signal },
  );
  document.documentElement.addEventListener(
    "pointerleave",
    (event) => {
      if (event.pointerType !== "mouse") return;
      suppressUntilExit = false;
      openTimer = clearTimer(openTimer);
      if (peekStore.getPeekSnapshot() && !isHeldOpen()) scheduleClose();
    },
    { signal },
  );
  container.addEventListener(
    "pointerleave",
    (event) => {
      if (event.pointerType !== "mouse" || !peekStore.getPeekSnapshot() || isHeldOpen()) return;
      if (!isInsidePeekZone(event.clientX, event.relatedTarget)) scheduleClose();
    },
    { signal },
  );
  window.addEventListener(
    "pointerdown",
    (event) => {
      if (peekStore.getOpen()) return;
      openTimer = clearTimer(openTimer);
      if (!peekStore.getPeekSnapshot()) return;
      const target = event.target;
      if (target instanceof Node && container.contains(target)) {
        if (event.button === 0) pointerDownInside = true;
        closeTimer = clearTimer(closeTimer);
        return;
      }
      if (
        target instanceof Element &&
        target.closest(`[data-sidebar-control], ${SIDEBAR_PEEK_POPUP_SELECTOR}`) !== null
      ) {
        closeTimer = clearTimer(closeTimer);
        return;
      }
      if (!hasSidebarOwnedPopup()) closePeek(false);
      else scheduleSettleCheck();
    },
    { capture: true, signal },
  );
  const onPointerRelease = (event: PointerEvent) => {
    if (pointerDownInside) {
      pointerDownInside = false;
      if (peekStore.getPeekSnapshot() && lastX !== null && lastY !== null) {
        evaluatePointer(lastX, lastY, event.target, 0);
      }
      return;
    }
    scheduleSettleCheck();
  };
  window.addEventListener("pointerup", onPointerRelease, { capture: true, signal });
  window.addEventListener("pointercancel", onPointerRelease, { capture: true, signal });
  window.addEventListener("click", scheduleSettleCheck, { capture: true, signal });
  document.addEventListener("focusout", scheduleSettleCheck, { capture: true, signal });
  document.addEventListener(
    "focusin",
    (event) => {
      if (
        peekStore.getPeekSnapshot() &&
        event.target instanceof Element &&
        event.target.closest(SIDEBAR_PEEK_BLOCKING_MODAL_SELECTOR) !== null
      ) {
        closePeek(false);
      }
    },
    { capture: true, signal },
  );
  window.addEventListener(
    "input",
    (event) => {
      if (
        peekStore.getPeekSnapshot() &&
        event.target instanceof Node &&
        !container.contains(event.target)
      ) {
        closePeek(false);
      }
    },
    { capture: true, signal },
  );
  window.addEventListener(
    "keydown",
    (event) => {
      if (
        !peekStore.getPeekSnapshot() ||
        event.defaultPrevented ||
        event.isComposing ||
        event.key !== "Escape" ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        hasSidebarOwnedPopup()
      ) {
        return;
      }
      event.preventDefault();
      closePeek(true);
    },
    { signal },
  );
  window.addEventListener(
    "blur",
    () => {
      suppressUntilExit = false;
      openTimer = clearTimer(openTimer);
      pointerDownInside = false;
      if (peekStore.getPeekSnapshot() && !hasSidebarOwnedPopup()) closePeek(false);
    },
    { signal },
  );
  window.addEventListener(
    "dragover",
    (event) => {
      if (peekStore.getOpen() || !event.dataTransfer?.types.includes("Files")) return;
      lastX = event.clientX;
      lastY = event.clientY;
      if (!peekStore.getPeekSnapshot()) {
        if (isInLeftEdge(event.clientX, event.clientY) && !hasBlockingOverlay()) {
          fileDragActive = true;
          scheduleOpen();
        } else {
          openTimer = clearTimer(openTimer);
        }
        return;
      }
      if (isInsidePeekZone(event.clientX, event.target)) {
        fileDragActive = true;
        closeTimer = clearTimer(closeTimer);
      } else if (fileDragActive) {
        scheduleClose();
      }
    },
    { capture: true, passive: true, signal },
  );
  const onDragFinish = () => {
    openTimer = clearTimer(openTimer);
    if (!fileDragActive) return;
    fileDragActive = false;
    if (peekStore.getPeekSnapshot()) scheduleClose();
  };
  window.addEventListener("drop", onDragFinish, { capture: true, passive: true, signal });
  window.addEventListener("dragend", onDragFinish, { capture: true, passive: true, signal });

  const stopCollapse = peekStore.onCollapse(() => {
    clearAllTimers();
    pointerDownInside = false;
    fileDragActive = false;
    suppressUntilExit = lastX !== null && lastY !== null && isInLeftEdge(lastX, lastY);
  });

  return () => {
    stopCollapse();
    clearAllTimers();
    controller.abort();
    peekStore.setPeeking(false);
  };
}

function SidebarProvider({
  defaultOpen = true,
  storageKey,
  className,
  style,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  defaultOpen?: boolean;
  storageKey?: string;
}) {
  const isMobile = useMediaQuery(SIDEBAR_MOBILE_QUERY);
  const m = useStableCallback(useMessages());
  const [store] = React.useState(() => createSidebarOpenStore(defaultOpen, storageKey, m));
  const { open, openMobile } = React.useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  const [mobileSheetMounted, setMobileSheetMounted] = React.useState(false);
  if (openMobile && !mobileSheetMounted) {
    setMobileSheetMounted(true);
  }
  // Widening mid-close unmounts the sheet before its close completes.
  if (!isMobile && !openMobile && mobileSheetMounted) {
    setMobileSheetMounted(false);
  }

  const state = resolveSidebarState({ isMobile, open, openMobile });

  const contextValue: SidebarContextProps = {
    isMobile,
    open,
    openMobile,
    mobileSheetMounted,
    setMobileSheetMounted,
    setOpen: store.setOpen,
    setOpenMobile: store.setOpenMobile,
    state,
    toggleSidebar: store.toggle,
    onCollapse: store.onCollapse,
  };
  const mobileContextValue = { isMobile, setOpenMobile: store.setOpenMobile };

  return (
    <SidebarContext value={contextValue}>
      <SidebarMobileContext value={mobileContextValue}>
        <SidebarPeekContext value={store}>
          <div
            className={cn("group/sidebar-wrapper flex min-h-svh w-full", className)}
            data-sidebar-state={state}
            data-slot="sidebar-wrapper"
            style={
              {
                "--sidebar-width": SIDEBAR_WIDTH,
                "--sidebar-width-icon": SIDEBAR_WIDTH_ICON,
                "--workspace-titlebar-content-left":
                  "calc(var(--workspace-controls-left) + var(--workspace-titlebar-control-size) + var(--workspace-titlebar-control-gap))",
                ...style,
              } as React.CSSProperties
            }
            {...props}
          >
            {children}
          </div>
        </SidebarPeekContext>
      </SidebarMobileContext>
    </SidebarContext>
  );
}

function resolveSidebarResizable({
  collapsible,
  isMobile,
  resizable,
}: {
  collapsible: "offcanvas" | "icon" | "none";
  isMobile: boolean;
  resizable: boolean | SidebarResizableOptions;
}): SidebarResolvedResizableOptions | null {
  if (isMobile || collapsible === "none" || !resizable) {
    return null;
  }

  const options = typeof resizable === "boolean" ? {} : resizable;
  return {
    collapseOnResize: options.collapseOnResize ?? false,
    maxWidth: options.maxWidth ?? Number.POSITIVE_INFINITY,
    minWidth: options.minWidth ?? SIDEBAR_RESIZE_DEFAULT_MIN_WIDTH,
    storageKey: options.storageKey ?? null,
    ...(options.onResize ? { onResize: options.onResize } : {}),
    ...(options.shouldAcceptWidth ? { shouldAcceptWidth: options.shouldAcceptWidth } : {}),
  };
}

function Sidebar({
  side = "left",
  variant = "sidebar",
  collapsible = "offcanvas",
  resizable = false,
  hoverPeek = false,
  className,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  side?: "left" | "right";
  variant?: "sidebar" | "floating" | "inset";
  collapsible?: "offcanvas" | "icon" | "none";
  resizable?: boolean | SidebarResizableOptions;
  hoverPeek?: boolean;
}) {
  const { isMobile, state, openMobile, setOpenMobile, setMobileSheetMounted } = useSidebar();
  const peekStore = React.use(SidebarPeekContext);
  const rawPeeking = useSidebarPeeking();
  const sidebarRef = React.useRef<HTMLDivElement | null>(null);
  const gt = useGT();
  // Not usePanelAnimationSettings: its navigation suppression would snap the sheet shut mid-exit when an item navigates.
  const panelAnimationDurationMs = useClientSettings(
    (settings) => settings.panelAnimationDurationMs,
  );
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const panelAnimationsActive = panelAnimationDurationMs > 0 && !prefersReducedMotion;
  const offcanvasCollapsed = !isMobile && collapsible === "offcanvas" && state === "collapsed";
  const hoverPeekEnabled = hoverPeek && !isMobile && collapsible === "offcanvas" && side === "left";
  const peeking = hoverPeekEnabled && offcanvasCollapsed && rawPeeking;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window pointer and focus listeners reveal the collapsed sidebar on left-edge hover
  React.useEffect(() => {
    if (!hoverPeekEnabled || !peekStore) return;
    return attachSidebarHoverPeek({ peekStore, sidebarRef });
  }, [hoverPeekEnabled, peekStore]);

  const resolvedResizable = resolveSidebarResizable({ collapsible, isMobile, resizable });
  const instanceContextValue: SidebarInstanceContextProps = { side, resizable: resolvedResizable };

  if (collapsible === "none") {
    return (
      <SidebarInstanceContext value={instanceContextValue}>
        <div
          className={cn(
            "flex h-full w-(--sidebar-width) flex-col bg-sidebar surface-grain text-sidebar-foreground",
            className,
          )}
          data-slot="sidebar"
          {...props}
        >
          {children}
        </div>
      </SidebarInstanceContext>
    );
  }

  if (isMobile) {
    return (
      <SidebarInstanceContext value={instanceContextValue}>
        <Sheet
          onOpenChange={setOpenMobile}
          onOpenChangeComplete={(open) => {
            if (!open) setMobileSheetMounted(false);
          }}
          open={openMobile}
        >
          {/* Children stay mounted while closed so their window shortcuts, like thread jumps, keep working. */}
          <SheetPopup
            keepMounted
            {...(panelAnimationsActive ? {} : { transitionDurationMs: 0 })}
            className={cn(
              "w-(--sidebar-width) max-w-none bg-sidebar surface-grain p-0 text-sidebar-foreground",
              className,
            )}
            data-mobile="true"
            data-sidebar="sidebar"
            data-slot="sidebar"
            showCloseButton={false}
            side={side}
            style={
              {
                "--sidebar-width": SIDEBAR_WIDTH_MOBILE,
              } as React.CSSProperties
            }
          >
            <SheetHeader className="sr-only">
              <SheetTitle>{props["aria-label"] ?? gt`Sidebar`}</SheetTitle>
              <SheetDescription>
                <T>Displays the mobile sidebar.</T>
              </SheetDescription>
            </SheetHeader>
            <div
              className={cn(
                "flex h-full w-full flex-col pb-safe pt-safe",
                side === "left" ? "pl-safe" : "pr-safe",
              )}
              {...props}
            >
              {children}
            </div>
          </SheetPopup>
        </Sheet>
      </SidebarInstanceContext>
    );
  }

  return (
    <SidebarInstanceContext value={instanceContextValue}>
      <div
        className="group peer hidden text-sidebar-foreground md:block"
        data-collapsible={state === "collapsed" ? collapsible : ""}
        data-collapsible-mode={collapsible}
        data-peek={peeking ? "true" : undefined}
        inert={offcanvasCollapsed && !peeking}
        data-side={side}
        data-slot="sidebar"
        data-state={state}
        data-variant={variant}
        ref={sidebarRef}
      >
        <div
          className={cn(
            "relative w-(--sidebar-width) bg-transparent",
            "[[data-panel-animations=true]_&]:transition-[width] [[data-panel-animations=true]_&]:[transition-duration:var(--panel-animation-duration)] [[data-panel-animations=true]_&]:ease-out",
            "group-data-[collapsible=offcanvas]:w-0",
            "group-data-[side=right]:rotate-180",
            variant === "floating" || variant === "inset"
              ? "group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4)))]"
              : "group-data-[collapsible=icon]:w-(--sidebar-width-icon)",
          )}
          data-slot="sidebar-gap"
        />
        <div
          className={cn(
            "fixed inset-y-0 z-10 hidden h-svh w-(--sidebar-width) md:flex",
            "[[data-panel-animations=true]_&]:transition-[left,right,width,box-shadow] [[data-panel-animations=true]_&]:[transition-duration:var(--panel-animation-duration)] [[data-panel-animations=true]_&]:ease-out",
            "group-data-[collapsible=offcanvas]:z-(--z-sheet)",
            side === "left"
              ? peeking
                ? "left-0"
                : "left-0 group-data-[collapsible=offcanvas]:left-[calc(var(--sidebar-width)*-1)]"
              : peeking
                ? "right-0"
                : "right-0 group-data-[collapsible=offcanvas]:right-[calc(var(--sidebar-width)*-1)]",
            peeking &&
              "shadow-[12px_0_32px_-8px_rgb(0_0_0/0.22)] dark:shadow-[12px_0_40px_-4px_rgb(0_0_0/0.75)]",
            variant === "floating" || variant === "inset"
              ? "p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]"
              : "group-data-[collapsible=icon]:w-(--sidebar-width-icon) group-data-[side=left]:border-r group-data-[side=right]:border-l",
            className,
          )}
          data-slot="sidebar-container"
          {...props}
        >
          <div
            className="flex h-full w-full flex-col bg-sidebar surface-grain group-data-[variant=floating]:rounded-lg group-data-[variant=floating]:border group-data-[variant=floating]:border-sidebar-border group-data-[variant=floating]:shadow-sm/5"
            data-sidebar="sidebar"
            data-slot="sidebar-inner"
          >
            {children}
          </div>
        </div>
      </div>
      {offcanvasCollapsed && hoverPeekEnabled && !peeking && (
        // Captures left-edge mouse hover even over a maximized preview webview or iframe.
        <div
          aria-hidden="true"
          className="fixed bottom-0 left-0 top-[calc(var(--workspace-controls-top,0px)+var(--workspace-topbar-height,52px))] z-(--z-sheet) w-1.5 [-webkit-app-region:no-drag]"
          data-slot="sidebar-hover-edge"
        />
      )}
      {offcanvasCollapsed && !peeking && side === "left" && resolvedResizable?.collapseOnResize && (
        <SidebarRestoreHandle options={resolvedResizable} />
      )}
    </SidebarInstanceContext>
  );
}

function SidebarTrigger({ className, onClick, ...props }: React.ComponentProps<typeof Button>) {
  const { toggleSidebar } = useSidebar();
  const isOpen = useSidebarVisibility();

  return (
    <Button
      className={cn(
        "size-[var(--workspace-titlebar-control-size)]! [-webkit-app-region:no-drag]",
        className,
      )}
      data-sidebar="trigger"
      data-slot="sidebar-trigger"
      aria-pressed={isOpen}
      onClick={(event) => {
        onClick?.(event);
        toggleSidebar();
      }}
      size="icon"
      variant="ghost"
      {...props}
    >
      {isOpen ? <PanelLeftCloseIcon className="size-4" /> : <PanelLeftIcon className="size-4" />}
      <span className="sr-only">
        <T>Toggle Sidebar</T>
      </span>
    </Button>
  );
}

function clampSidebarWidth(width: number, options: SidebarResolvedResizableOptions): number {
  return Math.max(options.minWidth, Math.min(width, options.maxWidth));
}

function commitSidebarWidth(
  wrapper: HTMLElement,
  options: SidebarResolvedResizableOptions,
  width: number,
) {
  wrapper.style.setProperty("--sidebar-width", `${width}px`);
  if (options.storageKey) {
    try {
      setLocalStorageItem(options.storageKey, width, Schema.Finite);
    } catch (error) {
      console.error("Could not persist sidebar width.", error);
    }
  }
  options.onResize?.(width);
}

function SidebarRestoreHandle({ options }: { options: SidebarResolvedResizableOptions }) {
  const { setOpen } = useSidebar();
  const gt = useGT();
  const [near, setNear] = React.useState(false);
  const suppressClick = React.useRef(false);
  const resize = useResizeDrag<HTMLButtonElement>((event) => {
    if (event.pointerType !== "mouse") return null;
    const wrapper = event.currentTarget.closest<HTMLElement>('[data-slot="sidebar-wrapper"]');
    const sidebar = wrapper?.querySelector<HTMLElement>('[data-slot="sidebar"][data-side="left"]');
    const container = sidebar?.querySelector<HTMLElement>('[data-slot="sidebar-container"]');
    const gap = sidebar?.querySelector<HTMLElement>('[data-slot="sidebar-gap"]');
    if (!wrapper || !container || !gap) return null;
    let restorePending = false;
    wrapper.dataset.sidebarDragState = "collapsed";
    return {
      width: 0,
      edge: "right",
      bounds: { min: 0, max: options.maxWidth },
      cancelOnInterrupt: true,
      resize(nextWidth) {
        const shouldRestore = nextWidth >= 48;
        if (shouldRestore !== restorePending) {
          restorePending = shouldRestore;
          wrapper.dataset.sidebarDragState = restorePending ? "expanded" : "collapsed";
        }
        const width = clampSidebarWidth(nextWidth, options);
        container.style.left = restorePending ? "0px" : `${-width}px`;
        for (const element of [container, gap]) {
          element.style.width = `${restorePending || element === container ? width : 0}px`;
          element.style.transitionDuration = "0ms";
        }
        return width;
      },
      finish(width, moved) {
        suppressClick.current = moved;
        if (moved && restorePending) {
          commitSidebarWidth(wrapper, options, width);
          setOpen(true);
        }
      },
      cleanup() {
        delete wrapper.dataset.sidebarDragState;
        container.style.removeProperty("left");
        for (const element of [container, gap]) {
          element.style.removeProperty("width");
          element.style.removeProperty("transition-duration");
        }
      },
    };
  });
  const { ref: handleRef, ...drag } = resize;
  return (
    <div
      className="fixed top-1/2 left-[8px] z-41 h-16 w-[16px] -translate-y-1/2 [-webkit-app-region:no-drag]"
      data-slot="sidebar-restore-edge"
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") setNear(true);
      }}
      onPointerLeave={() => setNear(false)}
    >
      <button
        aria-label={gt`Show sidebar`}
        className={cn(
          "absolute inset-0 cursor-e-resize before:absolute before:inset-y-0 before:left-0 before:w-1/2 before:rounded-md before:bg-sidebar-border",
          !near && "opacity-0",
        )}
        data-slot="sidebar-restore-handle"
        tabIndex={-1}
        type="button"
        ref={handleRef}
        onPointerDown={drag.onPointerDown}
        onPointerMove={drag.onPointerMove}
        onPointerUp={drag.onPointerUp}
        onPointerCancel={drag.onPointerCancel}
        onLostPointerCapture={drag.onLostPointerCapture}
        onClick={(event) => {
          if (suppressClick.current) {
            suppressClick.current = false;
            return;
          }
          if (event.detail !== 0 && !near) return;
          setOpen(true);
        }}
      />
    </div>
  );
}

function SidebarRail({
  className,
  onClick,
  onPointerCancel,
  onLostPointerCapture,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  ...props
}: React.ComponentProps<"button">) {
  const { open, setOpen, toggleSidebar, onCollapse } = useSidebar();
  const gt = useGT();
  const sidebarInstance = React.use(SidebarInstanceContext);
  const suppressClickRef = React.useRef(false);
  const resolvedResizable = sidebarInstance?.resizable ?? null;
  const canResize = resolvedResizable !== null && open;
  const railLabel = canResize ? gt`Resize Sidebar` : gt`Toggle Sidebar`;
  const railTitle = canResize ? gt`Drag to resize sidebar` : gt`Toggle Sidebar`;
  const resize = useResizeDrag<HTMLButtonElement>((event) => {
    const options = resolvedResizable;
    if (!options || !open) return null;
    const rail = event.currentTarget;
    const wrapper = rail.closest<HTMLElement>("[data-slot='sidebar-wrapper']");
    const sidebarRoot = rail.closest<HTMLElement>("[data-slot='sidebar']");
    const sidebarContainer = sidebarRoot?.querySelector<HTMLElement>(
      "[data-slot='sidebar-container']",
    );
    if (!wrapper || !sidebarRoot || !sidebarContainer) return null;

    const side = sidebarInstance?.side ?? "left";
    const canCollapse = open && side === "left" && options.collapseOnResize;
    let collapsePending = false;
    if (canCollapse) wrapper.dataset.sidebarDragState = "expanded";
    let width = clampSidebarWidth(sidebarContainer.getBoundingClientRect().width, options);
    // Write width only to gap/container during drag; inherited --sidebar-width restyles the whole app, so
    // update it at commit.
    const widthTargets = [
      sidebarRoot.querySelector<HTMLElement>("[data-slot='sidebar-gap']"),
      sidebarContainer,
    ].filter((element): element is HTMLElement => element !== null);
    const setTargetWidth = (value: number) => {
      widthTargets.forEach((element) => {
        element.style.setProperty(
          "width",
          `${collapsePending && element !== sidebarContainer ? 0 : value}px`,
        );
      });
      // Match the offcanvas left offset so releasing a drag cannot restart the slide.
      if (canCollapse) sidebarContainer.style.left = collapsePending ? `${-value}px` : "0px";
    };
    widthTargets.forEach((element) => {
      element.style.setProperty("transition-duration", "0ms");
    });
    setTargetWidth(width);

    return {
      width,
      edge: side === "left" ? "right" : "left",
      bounds: { min: options.minWidth, max: options.maxWidth },
      cancelOnInterrupt: canCollapse,
      resize(nextWidth, rawWidth) {
        const shouldCollapse =
          canCollapse && rawWidth < options.minWidth * (1 - SIDEBAR_COLLAPSE_DRAG_RATIO);
        if (shouldCollapse !== collapsePending) {
          collapsePending = shouldCollapse;
          wrapper.dataset.sidebarDragState = collapsePending ? "collapsed" : "expanded";
        }
        const accepted =
          options.shouldAcceptWidth?.({
            currentWidth: width,
            nextWidth,
            rail,
            side,
            sidebarRoot,
            wrapper,
          }) ?? true;
        if (accepted) {
          width = nextWidth;
        }
        setTargetWidth(width);
        return width;
      },
      finish(finalWidth, moved) {
        suppressClickRef.current = moved;
        commitSidebarWidth(wrapper, options, finalWidth);
        if (moved && collapsePending) setOpen(false);
      },
      cleanup() {
        if (canCollapse) {
          delete wrapper.dataset.sidebarDragState;
          sidebarContainer.style.removeProperty("left");
        }
        widthTargets.forEach((element) => {
          element.style.removeProperty("width");
          element.style.removeProperty("transition-duration");
        });
      },
    };
  });
  // Collapsing mid-drag abandons the drag instead of committing a width to a hidden sidebar.
  // Created once: a new ref callback would run the old one's cleanup, which ends a live drag.
  const [railRef] = React.useState(() => {
    const { ref: dragRef, cancel } = resize;
    return (node: HTMLButtonElement | null) => {
      const releaseDrag = dragRef(node);
      if (!releaseDrag) return undefined;
      const stopCancelOnCollapse = onCollapse(cancel);
      return () => {
        stopCancelOnCollapse();
        releaseDrag();
      };
    };
  });

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      event.preventDefault();
      return;
    }
    if (resolvedResizable && open) {
      event.preventDefault();
      return;
    }
    toggleSidebar();
  };

  const rail = (
    <button
      aria-label={railLabel}
      className={cn(
        /* A collapsed offcanvas rail overlaps the native scrollbar on Windows and Linux. */
        "-translate-x-1/2 group-data-[side=left]:-right-4 absolute inset-y-0 z-20 hidden w-4 after:absolute after:inset-y-0 after:left-1/2 after:w-[2px] hover:after:bg-sidebar-border group-data-[side=right]:left-0 sm:flex [[data-collapsible=offcanvas][data-state=collapsed]_&]:pointer-events-none",
        "[[data-panel-animations=true]_&]:transition-all [[data-panel-animations=true]_&]:[transition-duration:var(--panel-animation-duration)] [[data-panel-animations=true]_&]:ease-out",
        "touch-none",
        canResize
          ? "cursor-col-resize"
          : "in-data-[side=left]:cursor-w-resize in-data-[side=right]:cursor-e-resize [[data-side=left][data-state=collapsed]_&]:cursor-e-resize [[data-side=right][data-state=collapsed]_&]:cursor-w-resize",
        "group-data-[collapsible=offcanvas]:translate-x-0 hover:group-data-[collapsible=offcanvas]:bg-sidebar group-data-[collapsible=offcanvas]:after:left-full",
        "[[data-side=left][data-collapsible=offcanvas]_&]:-right-2",
        "[[data-side=right][data-collapsible=offcanvas]_&]:-left-2",
        className,
      )}
      data-sidebar="rail"
      data-slot="sidebar-rail"
      onClick={handleClick}
      onLostPointerCapture={(event) => {
        onLostPointerCapture?.(event);
        if (!event.defaultPrevented) resize.onLostPointerCapture(event);
      }}
      onPointerCancel={(event) => {
        onPointerCancel?.(event);
        if (!event.defaultPrevented) resize.onPointerCancel(event);
      }}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        if (!event.defaultPrevented) resize.onPointerDown(event);
      }}
      onPointerMove={(event) => {
        onPointerMove?.(event);
        if (!event.defaultPrevented) resize.onPointerMove(event);
      }}
      onPointerUp={(event) => {
        onPointerUp?.(event);
        if (!event.defaultPrevented) resize.onPointerUp(event);
      }}
      ref={railRef}
      tabIndex={-1}
      type="button"
      {...props}
    />
  );
  if (canResize && resolvedResizable.collapseOnResize) return rail;

  return <SharedTooltipTrigger render={rail} label={railTitle} side="right" />;
}

function SidebarInput({ className, ...props }: Omit<InputProps, "unstyled" | "variant">) {
  return (
    <Input
      className={cn(
        "[&_[data-slot=input]]:h-auto [&_[data-slot=input]]:p-0 [&_[data-slot=input]]:font-medium [&_[data-slot=input]]:text-sidebar-foreground [&_[data-slot=input]]:text-sm [&_[data-slot=input]]:leading-normal [&_[data-slot=input]]:placeholder:text-sidebar-muted-foreground",
        className,
      )}
      unstyled
      {...props}
    />
  );
}

function SidebarInset({ className, ...props }: React.ComponentProps<"main">) {
  return (
    <main
      className={cn(
        "relative flex min-w-0 w-full flex-1 flex-col bg-background surface-grain",
        "md:peer-data-[variant=inset]:peer-data-[state=collapsed]:ms-2 md:peer-data-[variant=inset]:m-2 md:peer-data-[variant=inset]:ms-0 md:peer-data-[variant=inset]:rounded-xl md:peer-data-[variant=inset]:shadow-sm/5",
        className,
      )}
      data-slot="sidebar-inset"
      {...props}
    />
  );
}

function SidebarHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col gap-2 p-2", className)}
      data-sidebar="header"
      data-slot="sidebar-header"
      {...props}
    />
  );
}

function SidebarFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex flex-col gap-2 px-[var(--sidebar-content-inset)] pt-1 pb-[var(--sidebar-content-inset)]",
        className,
      )}
      data-sidebar="footer"
      data-slot="sidebar-footer"
      {...props}
    />
  );
}

function SidebarContent({
  className,
  fixedHeader,
  ...props
}: React.ComponentProps<"div"> & {
  fixedHeader?: React.ReactNode;
}) {
  return (
    <>
      {fixedHeader ? <div className="w-full shrink-0">{fixedHeader}</div> : null}
      <ScrollArea
        hideScrollbars
        scrollFade
        scrollFadePadding={false}
        // Rows provide keyboard access; exclude the viewport from tab order to flatten VoiceOver's WebKit
        // interaction boundary.
        viewportTabIndex={-1}
        className="h-auto min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]]:[--fade-size:0.75rem]"
      >
        {/* overflow-x-clip: touch hit areas (Button's 44px ::after) at the right edge must not give the list a sideways scroll. */}
        <div
          className={cn(
            "flex w-full min-w-0 flex-col overflow-x-clip [overflow-anchor:none] group-data-[collapsible=icon]:overflow-hidden [&>[data-sidebar=group]+[data-sidebar=group]]:pt-0",
            fixedHeader && "[&>[data-sidebar=group]:first-child]:pt-0",
            className,
          )}
          data-sidebar="content"
          data-slot="sidebar-content"
          {...props}
        />
      </ScrollArea>
    </>
  );
}

function SidebarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "relative flex w-full min-w-0 flex-col p-[var(--sidebar-content-inset)]",
        className,
      )}
      data-sidebar="group"
      data-slot="sidebar-group"
      {...props}
    />
  );
}

function SidebarMenu({ className, ...props }: React.ComponentProps<"ul">) {
  return (
    <ul
      className={cn("flex w-full min-w-0 flex-col gap-1", className)}
      data-sidebar="menu"
      data-slot="sidebar-menu"
      {...props}
    />
  );
}

function SidebarMenuItem({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      className={cn("group/menu-item relative", className)}
      data-sidebar="menu-item"
      data-slot="sidebar-menu-item"
      {...props}
    />
  );
}

const sidebarMenuButtonVariants = cva(
  "peer/menu-button flex w-full cursor-pointer items-center gap-[var(--sidebar-control-gap)] overflow-hidden text-left focus-visible:outline-hidden ring-ring transition-[width,height,padding] hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset active:bg-sidebar-row-active active:text-sidebar-foreground disabled:pointer-events-none disabled:opacity-64 aria-disabled:pointer-events-none aria-disabled:opacity-64 data-[active=true]:bg-sidebar-row-selected data-[active=true]:font-medium data-[active=true]:text-sidebar-foreground data-[state=open]:hover:bg-sidebar-row-hover data-[state=open]:hover:text-sidebar-foreground group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-[var(--sidebar-content-inset)]! [&>span:last-child]:truncate [&>svg:not([class*='size-'])]:size-4 [&>svg]:shrink-0 [&>svg]:text-[var(--sidebar-icon-color)] hover:[&>svg]:text-sidebar-foreground active:[&>svg]:text-sidebar-foreground data-[active=true]:[&>svg]:text-sidebar-foreground forced-colors:data-[active=true]:bg-[Highlight] forced-colors:data-[active=true]:text-[HighlightText] forced-colors:data-[active=true]:forced-color-adjust-none forced-colors:data-[active=true]:[&_*]:text-[HighlightText] forced-colors:data-[active=true]:[&>svg]:text-[HighlightText]",
  {
    defaultVariants: {
      size: "default",
      variant: "default",
    },
    variants: {
      size: {
        default:
          "h-8 rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] py-1.5 text-sm",
        icon: "size-8 justify-center rounded-[var(--control-radius)] p-0",
        lg: "h-12 rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] py-2 text-sm group-data-[collapsible=icon]:p-0!",
        sm: "h-7 rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] py-2 text-xs",
      },
      variant: {
        default: "font-medium text-sidebar-muted-foreground/80",
        outline: "bg-sidebar-control-surface ring-1 ring-sidebar-border",
      },
    },
  },
);

function SidebarMenuButton({
  isActive = false,
  variant = "default",
  size = "default",
  tooltip,
  className,
  render,
  ...props
}: useRender.ComponentProps<"button"> & {
  isActive?: boolean;
  tooltip?: string | React.ComponentProps<typeof TooltipPopup>;
} & VariantProps<typeof sidebarMenuButtonVariants>) {
  const { isMobile, state } = useSidebar();

  const defaultProps = {
    className: cn(sidebarMenuButtonVariants({ size, variant }), className),
    "data-active": isActive,
    "data-sidebar": "menu-button",
    "data-size": size,
    "data-slot": "sidebar-menu-button",
  };

  const buttonProps = mergeProps<"button">(defaultProps, props);

  const buttonElement = useRender({
    defaultTagName: "button",
    props: buttonProps,
    render,
  });

  if (!tooltip) {
    return buttonElement;
  }

  if (typeof tooltip === "string") {
    tooltip = {
      children: tooltip,
    };
  }

  return (
    <Tooltip>
      <TooltipTrigger render={buttonElement as React.ReactElement<Record<string, unknown>>} />
      <TooltipPopup
        align="center"
        hidden={state !== "collapsed" || isMobile}
        side="right"
        {...tooltip}
      />
    </Tooltip>
  );
}

function SidebarMenuSub({ className, ...props }: React.ComponentProps<"ul">) {
  return (
    <ul
      className={cn(
        "mx-3.5 flex min-w-0 translate-x-px flex-col gap-1 border-sidebar-border border-l px-2.5 py-0.5",
        "group-data-[collapsible=icon]:hidden",
        className,
      )}
      data-sidebar="menu-sub"
      data-slot="sidebar-menu-sub"
      {...props}
    />
  );
}

function SidebarMenuSubItem({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      className={cn("group/menu-sub-item relative", className)}
      data-sidebar="menu-sub-item"
      data-slot="sidebar-menu-sub-item"
      {...props}
    />
  );
}

function SidebarMenuSubButton({
  size = "md",
  isActive = false,
  className,
  render,
  ...props
}: useRender.ComponentProps<"a"> & {
  size?: "sm" | "md";
  isActive?: boolean;
}) {
  const defaultProps = {
    className: cn(
      "-translate-x-px flex h-7 min-w-0 cursor-pointer items-center gap-2 overflow-hidden rounded-lg px-2 text-sidebar-foreground focus-visible:outline-hidden ring-ring hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset active:bg-sidebar-row-active active:text-sidebar-foreground disabled:pointer-events-none disabled:opacity-64 aria-disabled:pointer-events-none aria-disabled:opacity-64 [&>span:last-child]:truncate [&>svg:not([class*='size-'])]:size-4 [&>svg]:shrink-0 [&>svg]:text-sidebar-muted-foreground",
      "data-[active=true]:bg-sidebar-row-selected data-[active=true]:text-sidebar-foreground",
      size === "sm" && "text-xs",
      size === "md" && "text-sm",
      "group-data-[collapsible=icon]:hidden",
      className,
    ),
    "data-active": isActive,
    "data-sidebar": "menu-sub-button",
    "data-size": size,
    "data-slot": "sidebar-menu-sub-button",
  };

  return useRender({
    defaultTagName: "a",
    props: mergeProps<"a">(defaultProps, props),
    render,
  });
}

export {
  SidebarInput,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useMobileSidebarSheetMounted,
  useSidebar,
  useSidebarMobile,
  useSidebarPeeking,
  useSidebarVisibility,
};
