import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import { useStableCallback } from "~/hooks/useStableCallback";
import { type M, T, useGT, useMessages } from "gt-react";
import { PanelLeftIcon } from "lucide-react";
import * as React from "react";
import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { Input, type InputProps } from "~/components/ui/input";
import { closeOpenPopups } from "~/components/ui/open-popups";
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

type SidebarMobileContextProps = Pick<SidebarContextProps, "isMobile" | "setOpenMobile"> & {
  /** The navigation rail stands beside the sidebar, instead of a row in its footer. */
  hasRail: boolean;
};

const SidebarContext = React.createContext<SidebarContextProps | null>(null);
// Unchanged by open and close, so the thread list does not re-render every row on each toggle.
const SidebarMobileContext = React.createContext<SidebarMobileContextProps | null>(null);
const SidebarInstanceContext = React.createContext<SidebarInstanceContextProps | null>(null);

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

/**
 * Where a status button's popup opens: beside the navigation rail, or above the sidebar's footer
 * row when that holds the same buttons.
 */
function useSidebarStatusPopupPlacement() {
  const hasRail = React.use(SidebarMobileContext)?.hasRail ?? false;
  return hasRail
    ? ({ side: "right", align: "end" } as const)
    : ({ side: "top", align: "center" } as const);
}

/** Whether the mobile sidebar sheet covers the page; false outside a SidebarProvider. */
function useMobileSidebarSheetMounted() {
  const context = React.use(SidebarContext);
  return context !== null && context.isMobile && context.mobileSheetMounted;
}

/** Closes the mobile sidebar sheet when `open` turns true, so it cannot hide what just opened. */
function useCloseMobileSidebarOnOpen(open: boolean) {
  const setOpenMobile = React.use(SidebarMobileContext)?.setOpenMobile;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shortcuts, menus and agents all open panels through stores, so no single handler sees every open
  React.useEffect(() => {
    if (open) setOpenMobile?.(false);
  }, [open, setOpenMobile]);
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
  const listeners = new Set<() => void>();
  const collapseListeners = new Set<() => void>();
  const publish = (next: SidebarOpenState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const setOpen = (open: boolean) => {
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
    if (openMobile === state.openMobile) return;
    // Popups stack above the sheet, and a keyboard shortcut gives them no outside press.
    if (openMobile) closeOpenPopups();
    publish({ ...state, openMobile });
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      const mobileQuery = window.matchMedia(SIDEBAR_MOBILE_QUERY);
      // Otherwise a sheet left open reappears over the page when the window narrows again.
      const closeSheetWhenWidened = () => {
        if (!mobileQuery.matches) setOpenMobile(false);
      };
      mobileQuery.addEventListener("change", closeSheetWhenWidened);
      return () => {
        listeners.delete(listener);
        mobileQuery.removeEventListener("change", closeSheetWhenWidened);
      };
    },
    getSnapshot: () => state,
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

function SidebarProvider({
  defaultOpen = true,
  framed = false,
  rail = false,
  storageKey,
  className,
  style,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  defaultOpen?: boolean;
  /** Draw the page as a card on the sidebar's surface, with a gap around it. */
  framed?: boolean;
  /** Leave room for the navigation rail left of the sidebar. Phones never have one. */
  rail?: boolean;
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
  const mobileContextValue = {
    isMobile,
    setOpenMobile: store.setOpenMobile,
    hasRail: rail && !isMobile,
  };

  return (
    <SidebarContext value={contextValue}>
      <SidebarMobileContext value={mobileContextValue}>
        <div
          className={cn(
            "group/sidebar-wrapper flex min-h-svh w-full",
            framed && "md:bg-sidebar md:surface-grain",
            className,
          )}
          data-workspace-frame={framed ? "" : undefined}
          data-rail={rail ? "" : undefined}
          data-sidebar-state={state}
          data-slot="sidebar-wrapper"
          style={
            {
              "--sidebar-width": SIDEBAR_WIDTH,
              "--sidebar-width-icon": SIDEBAR_WIDTH_ICON,
              "--workspace-titlebar-content-left":
                "var(--workspace-titlebar-content-start, max(var(--workspace-gutter-start), calc(var(--workspace-controls-left) + var(--workspace-titlebar-control-size) + var(--workspace-titlebar-control-gap) - var(--workspace-page-start))))",
              ...style,
            } as React.CSSProperties
          }
          {...props}
        >
          {children}
        </div>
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
  className,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  side?: "left" | "right";
  variant?: "sidebar" | "floating" | "inset";
  collapsible?: "offcanvas" | "icon" | "none";
  resizable?: boolean | SidebarResizableOptions;
}) {
  const { isMobile, state, openMobile, setOpenMobile, setMobileSheetMounted } = useSidebar();
  const gt = useGT();
  // Not usePanelAnimationSettings: its navigation suppression would snap the sheet shut mid-exit when an item navigates.
  const panelAnimationDurationMs = useClientSettings(
    (settings) => settings.panelAnimationDurationMs,
  );
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const panelAnimationsActive = panelAnimationDurationMs > 0 && !prefersReducedMotion;
  const offcanvasCollapsed = !isMobile && collapsible === "offcanvas" && state === "collapsed";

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
            layer="navigation"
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
        inert={offcanvasCollapsed}
        data-side={side}
        data-slot="sidebar"
        data-state={state}
        data-variant={variant}
      >
        <div
          className={cn(
            "relative w-(--sidebar-width) bg-transparent",
            "[[data-panel-animations=true]_&]:transition-[width] [[data-panel-animations=true]_&]:[transition-duration:var(--panel-animation-duration)] [[data-panel-animations=true]_&]:ease-slide",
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
            "[[data-panel-animations=true]_&]:transition-[clip-path,opacity,visibility,right,width] [[data-panel-animations=true]_&]:[transition-duration:var(--panel-animation-duration)] [[data-panel-animations=true]_&]:ease-slide",
            side === "left"
              ? // The list holds still and fades while the page's edge closes over it. The clip follows
                // that edge, less the half of the resize handle outside it. Hidden, not only clipped,
                // or its window drag region would cover the page.
                cn(
                  "left-(--navigation-rail-width) [clip-path:inset(0_-0.5rem_0_0)]",
                  "[[data-sidebar-state=collapsed]:not([data-sidebar-drag-state=expanded])_&]:invisible [[data-sidebar-state=collapsed]:not([data-sidebar-drag-state=expanded])_&]:opacity-0 [[data-sidebar-state=collapsed]:not([data-sidebar-drag-state=expanded])_&]:[clip-path:inset(0_100%_0_0)]",
                  "[[data-sidebar-drag-state=collapsed]_&]:opacity-0 [[data-sidebar-drag-state=collapsed]_&]:[clip-path:inset(0_100%_0_0)]",
                )
              : "right-0 group-data-[collapsible=offcanvas]:right-[calc(var(--sidebar-width)*-1)]",
            variant === "floating" || variant === "inset"
              ? "p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]"
              : "group-data-[collapsible=icon]:w-(--sidebar-width-icon) group-data-[side=left]:border-r group-data-[side=right]:border-l [[data-workspace-frame]_&]:border-transparent!",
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
      {offcanvasCollapsed && side === "left" && resolvedResizable?.collapseOnResize && (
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
      <PanelLeftIcon className="size-4" />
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
      className="fixed top-1/2 left-[calc(var(--workspace-page-start)+2px)] z-41 h-16 w-[16px] -translate-y-1/2 [-webkit-app-region:no-drag]"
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
    // The app sidebar's toggle follows the edge; it reads only its own copy, so nothing else restyles.
    const control = wrapper.querySelector<HTMLElement>("[data-sidebar-control]");
    control?.style.setProperty("transition-duration", "0ms");
    const setTargetWidth = (value: number) => {
      control?.style.setProperty("--sidebar-width", `${value}px`);
      widthTargets.forEach((element) => {
        element.style.setProperty(
          "width",
          `${collapsePending && element !== sidebarContainer ? 0 : value}px`,
        );
      });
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
        if (canCollapse) delete wrapper.dataset.sidebarDragState;
        widthTargets.forEach((element) => {
          element.style.removeProperty("width");
          element.style.removeProperty("transition-duration");
        });
        control?.style.removeProperty("--sidebar-width");
        control?.style.removeProperty("transition-duration");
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
        "[[data-panel-animations=true]_&]:transition-all [[data-panel-animations=true]_&]:[transition-duration:var(--panel-animation-duration)] [[data-panel-animations=true]_&]:ease-slide",
        "touch-none [[data-page-style=inset]_&]:after:inset-y-[calc(50%-1.5rem)] [[data-page-style=inset]_&]:after:rounded-full [[data-page-style=inset]_&]:hover:after:bg-muted-foreground/40",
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

/** The search row at the top of a sidebar list: an icon, a `SidebarInput`, then a key or a clear button. */
function SidebarSearchRow({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex h-8 w-full min-w-0 items-center gap-(--sidebar-control-gap) rounded-md ps-(--sidebar-row-content-inset) pe-2 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-(--sidebar-icon-color)",
        className,
      )}
      data-slot="sidebar-search-row"
      {...props}
    />
  );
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
        // Pages ask for the window's height; inside the frame they get the card's.
        "relative flex max-h-[calc(100dvh-var(--workspace-card-top)-var(--workspace-inset))] min-w-0 w-full flex-1 flex-col bg-background surface-grain",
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
        // Levels the last row with the navigation rail's Settings.
        "md:[[data-rail]_&]:pb-4",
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

function SidebarMenu({
  className,
  fadeItems = false,
  roomy = false,
  ...props
}: React.ComponentProps<"ul"> & {
  /** For items that come and go: they fade in, and fade out once `inert`. */
  fadeItems?: boolean;
  /** For icon tiles on the navigation rail. */
  roomy?: boolean;
}) {
  return (
    <ul
      className={cn(
        "flex w-full min-w-0 flex-col",
        roomy ? "gap-1.5" : "gap-1",
        fadeItems &&
          "*:transition-[opacity,scale] *:duration-180 *:ease-drawer *:inert:opacity-0 *:starting:scale-90 *:starting:opacity-0 motion-reduce:*:transition-opacity",
        className,
      )}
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
  "peer/menu-button flex w-full cursor-pointer items-center gap-[var(--sidebar-control-gap)] overflow-hidden text-start focus-visible:outline-hidden ring-ring transition-[width,height,padding] hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset active:bg-sidebar-row-active active:text-sidebar-foreground disabled:pointer-events-none disabled:opacity-64 aria-disabled:pointer-events-none aria-disabled:opacity-64 data-[active=true]:bg-sidebar-row-selected data-[active=true]:font-medium data-[active=true]:text-sidebar-foreground data-[state=open]:hover:bg-sidebar-row-hover data-[state=open]:hover:text-sidebar-foreground group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-[var(--sidebar-content-inset)]! [&>span:last-child]:truncate [&>svg:not([class*='size-'])]:size-4 [&>svg]:shrink-0 [&>svg]:text-[var(--sidebar-icon-color)] hover:[&>svg]:text-sidebar-foreground active:[&>svg]:text-sidebar-foreground data-[active=true]:[&>svg]:text-sidebar-foreground forced-colors:data-[active=true]:bg-[Highlight] forced-colors:data-[active=true]:text-[HighlightText] forced-colors:data-[active=true]:forced-color-adjust-none forced-colors:data-[active=true]:[&_*]:text-[HighlightText] forced-colors:data-[active=true]:[&>svg]:text-[HighlightText]",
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
        "icon-pill": "size-8 justify-center rounded-full p-0",
        lg: "h-12 rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] py-2 text-sm group-data-[collapsible=icon]:p-0!",
        sm: "h-7 rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] py-2 text-xs",
      },
      variant: {
        default: "font-medium text-sidebar-muted-foreground/80",
        // For a list of pages, where every entry is a destination and a faint one reads as disabled.
        page: "font-medium text-sidebar-foreground/85",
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
  SidebarSearchRow,
  SidebarTrigger,
  useCloseMobileSidebarOnOpen,
  useMobileSidebarSheetMounted,
  useSidebar,
  useSidebarMobile,
  useSidebarStatusPopupPlacement,
  useSidebarVisibility,
};
