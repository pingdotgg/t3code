import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import * as Schema from "effect/Schema";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import {
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useLocation, useMatches, useRouter, type AnyRouter } from "@tanstack/react-router";

import { moveWorkspaceFocus, workspaceAreaProps } from "../lib/workspaceFocus";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { isElectron } from "../env";
import {
  releaseThreadUndoShortcut,
  threadUndoClaimsShortcut,
  undoLatestThreadAction,
} from "../hooks/showThreadUndoNotice";
import { getLocalStorageItem, removeLocalStorageItem } from "../hooks/useLocalStorage";
import {
  isRichTextBoldShortcut,
  isSidebarToggleShortcut,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../keybindings";
import { isEditableFocused } from "../lib/editableFocus";
import { isPreviewFocused } from "../lib/previewFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { isRightPanelOpen, selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { cn, isMacPlatform } from "../lib/utils";
import { readPagePanelRef } from "../state/pagePanel";
import { primaryServerKeybindingsAtom } from "../state/server";
import { useNavigationPosition, usePageStyle } from "../workspaceLayoutPreference";
import { useClientSettings, useEnvironmentIdentificationMode } from "../hooks/useSettings";
import {
  PanelAnimationSuppressionProvider,
  usePanelAnimationSettings,
  usePanelNavigationSuppression,
} from "../panelAnimations";
import { BackgroundThreadAnnouncer } from "./BackgroundThreadAnnouncer";
import { HistorySwipeNavigation } from "./HistorySwipeNavigation";
import { RecentThreadSwitcher } from "./recentThreads/RecentThreadSwitcher";
import ThreadSidebar from "./Sidebar";
import { NavigationRail } from "./sidebar/NavigationRail";
import { SidebarBrandWidthProbe } from "./sidebar/SidebarChrome";
import { navigateHistory, useCanNavigateHistory } from "../navigationHistory";
import { isSettingsPage, navigateToMainApp } from "./sidebar/mainAppLocation";
import { SettingsSidebarTakeover } from "./settings/SettingsSidebarNav";
import type { SidebarRouteReveal } from "./sidebar/routeReveal";
import { useSidebarStageBackdropVariant } from "./SidebarStageBackdrop";
import {
  clampThreadSidebarWidth,
  resolveInitialThreadSidebarWidth,
  resolveThreadSidebarMaximumWidth,
  resolveThreadSidebarMinimumWidth,
  THREAD_MAIN_CONTENT_MIN_WIDTH,
  THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
} from "./threadSidebarWidth";
import {
  Sidebar,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useMobileSidebarSheetMounted,
  useSidebar,
  useSidebarMobile,
  useSidebarVisibility,
} from "./ui/sidebar";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { registerCommands, registerMenuAction } from "../shortcuts/dispatcher";
import { resolveThreadRouteRef } from "../threadRoutes";
import { Button } from "./ui/button";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import {
  SidebarAttentionBadge,
  useSidebarAttention,
  useSidebarAttentionSummary,
} from "./sidebar/SidebarAttentionBadge";

/** `--navigation-rail-width` in index.css. */
const NAVIGATION_RAIL_WIDTH_REM = 3;
const MACOS_TRAFFIC_LIGHTS_LEFT_INSET = "var(--desktop-window-controls-inset, 90px)";

function subscribeToViewportWidth(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function readViewportWidth(): number {
  return window.innerWidth;
}

// Cache the synchronous fullscreen IPC read until subscription.
let windowFullscreenSnapshot: boolean | null = null;

function macosDesktopBridge() {
  if (!isMacPlatform(navigator.platform)) return null;
  return window.desktopBridge ?? null;
}

function subscribeToWindowFullscreen(onChange: () => void): () => void {
  const bridge = macosDesktopBridge();
  if (
    typeof bridge?.getWindowFullscreenState !== "function" ||
    typeof bridge.onWindowFullscreenStateChange !== "function"
  ) {
    return () => {};
  }
  const unsubscribe = bridge.onWindowFullscreenStateChange((fullscreen) => {
    windowFullscreenSnapshot = fullscreen;
    onChange();
  });
  // The window may have changed state between the first render and this subscription.
  windowFullscreenSnapshot = bridge.getWindowFullscreenState();
  return () => {
    unsubscribe();
    windowFullscreenSnapshot = null;
  };
}

function readWindowFullscreen(): boolean {
  if (windowFullscreenSnapshot === null) {
    const getWindowFullscreenState = macosDesktopBridge()?.getWindowFullscreenState;
    windowFullscreenSnapshot =
      typeof getWindowFullscreenState === "function" ? getWindowFullscreenState() : false;
  }
  return windowFullscreenSnapshot;
}

function readInitialThreadSidebarWidth(): number {
  try {
    return resolveInitialThreadSidebarWidth(
      getLocalStorageItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, Schema.Finite),
    );
  } catch (error) {
    console.error("Could not read persisted thread sidebar width.", error);
    return resolveInitialThreadSidebarWidth(null);
  }
}

function readUsagePageOpen(router: AnyRouter) {
  return router.state.location.pathname === "/usage";
}

function isKeybindingCaptureTarget(event: KeyboardEvent) {
  return event.target instanceof HTMLElement && event.target.closest("[data-keybinding-capture]");
}

function readRoutePanelsOpen(router: AnyRouter) {
  const routeThreadRef = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  if (!routeThreadRef) {
    const rightPanelOpen = isRightPanelOpen(readPagePanelRef(router.state.location.pathname));
    return { terminalOpen: false, previewOpen: false, rightPanelOpen };
  }
  return {
    terminalOpen: selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      routeThreadRef,
    ).terminalOpen,
    previewOpen:
      selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, routeThreadRef) ===
      "preview",
    rightPanelOpen: isRightPanelOpen(routeThreadRef),
  };
}

function registerNavigationHistoryCommands(router: AnyRouter): () => void {
  return registerCommands(
    {
      "navigation.back": (event) => {
        event.preventDefault();
        event.stopPropagation();
        navigateHistory("back");
      },
      "navigation.forward": (event) => {
        event.preventDefault();
        event.stopPropagation();
        navigateHistory("forward");
      },
    },
    {
      capture: true,
      when: (event) => !isKeybindingCaptureTarget(event),
      context: () => ({
        ...readRoutePanelsOpen(router),
        usagePageOpen: readUsagePageOpen(router),
      }),
    },
  );
}

// Capture phase, so F6 also leaves widgets that swallow keys, such as the terminal.
function registerWorkspaceFocusCommands(router: AnyRouter): () => void {
  const move = (direction: 1 | -1) => (event: KeyboardEvent) => {
    if (event.isComposing) return false;
    // Inside a dialog the move is refused, but the key is still consumed.
    event.preventDefault();
    event.stopPropagation();
    moveWorkspaceFocus(direction);
  };
  const disposers = [
    registerCommands(
      { "workspace.focusNext": move(1), "workspace.focusPrevious": move(-1) },
      {
        capture: true,
        when: (event) => !isKeybindingCaptureTarget(event),
        context: () => readRoutePanelsOpen(router),
      },
    ),
    // A focused desktop browser forwards the keys; its renderer focus is stale.
    registerMenuAction("workspace.focusNext", () => moveWorkspaceFocus(1, "panel")),
    registerMenuAction("workspace.focusPrevious", () => moveWorkspaceFocus(-1, "panel")),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

// Escape leaves the pull requests page when no scope (a selection, a dialog,
// a drag) claimed it, so it observes after every other scope.
function registerPullRequestsEscapeCommand(router: AnyRouter): () => void {
  return registerCommands(
    {},
    {
      observe: (event, consumed) => {
        if (consumed || event.repeat || event.isComposing || event.key !== "Escape") return;
        if (router.state.location.pathname !== "/pull-requests") return;
        event.preventDefault();
        const activeElement = document.activeElement;
        if (activeElement instanceof HTMLElement) activeElement.blur();
        if (router.state.location.state.__TSR_index !== 0) {
          navigateHistory("back");
          return;
        }
        void router.navigate({ to: "/" });
      },
    },
  );
}

const MODIFIER_KEYS = new Set(["Alt", "Control", "Meta", "Shift"]);

// A held key undoes once. Module state: undoing an archive navigates, and the
// hold must survive whatever that re-renders.
let heldUndoKey: string | null = null;

// Undoes the thread actions in the sidebar's notice, unless Settings covers it.
// Captured so mod+z reaches it before the composer's own
// undo handler consumes the key.
function registerThreadUndoCommands(
  router: AnyRouter,
  readNoticeVisible: () => boolean,
): () => void {
  // On the navigation rail the notice stays in view, but Settings is no place to undo a thread.
  const threadSidebarShown = () => !isSettingsPage(router.state.location.pathname);
  const unregister = registerCommands(
    {},
    {
      capture: true,
      when: threadSidebarShown,
      onKeyDown: (event) => {
        // Cancel a held key's repeats so they cannot fall through to the
        // editor's own undo, even after the last notice is gone.
        if (event.repeat) {
          if (event.code !== heldUndoKey) return false;
          event.preventDefault();
          event.stopPropagation();
          return true;
        }
        // A modifier tapped mid-hold leaves the held key repeating.
        if (!MODIFIER_KEYS.has(event.key)) heldUndoKey = null;
        const command = resolveShortcutCommand(
          event,
          appAtomRegistry.get(primaryServerKeybindingsAtom),
          {
            matchCommand: (candidate) => candidate === "thread.undo",
            readContext: () => ({
              terminalFocus: isTerminalFocused(),
              previewFocus: isPreviewFocused(),
              ...readRoutePanelsOpen(router),
              // A closed sidebar without the rail hides the notice, so text fields keep their own undo.
              editableFocus:
                isEditableFocused(event.target) &&
                !(readNoticeVisible() && threadUndoClaimsShortcut()),
              modelPickerOpen: isModelPickerOpen(),
            }),
          },
        );
        if (command !== "thread.undo") {
          if (!MODIFIER_KEYS.has(event.key)) releaseThreadUndoShortcut();
          return false;
        }
        if (isCommandPaletteOpen() || isModelPickerOpen()) return false;
        if (!undoLatestThreadAction()) return false;
        heldUndoKey = event.code;
        event.preventDefault();
        event.stopPropagation();
        return true;
      },
    },
  );
  // Pastes from a menu, dictation and drops edit text without a keypress.
  const onInput = () => {
    if (threadSidebarShown()) releaseThreadUndoShortcut();
  };
  window.addEventListener("input", onInput, true);
  return () => {
    unregister();
    window.removeEventListener("input", onInput, true);
  };
}

/** Keyboard and menu commands that live as long as the app shell. */
function registerAppShellCommands(router: AnyRouter, shellElement: Element): () => void {
  // The rail always shows the notice. Without it, the provider mirrors the sidebar's visibility
  // onto its wrapper, so the committed state is readable when a key arrives.
  const readNoticeVisible = () => {
    const wrapper = shellElement.closest('[data-slot="sidebar-wrapper"]');
    return (
      wrapper?.getAttribute("data-sidebar-state") === "expanded" ||
      wrapper?.querySelector("[data-navigation-rail]") != null
    );
  };
  const disposers = [
    registerThreadUndoCommands(router, readNoticeVisible),
    registerNavigationHistoryCommands(router),
    registerWorkspaceFocusCommands(router),
    registerPullRequestsEscapeCommand(router),
    registerMenuAction("open-settings", () => {
      if (isSettingsPage(router.state.location.pathname)) {
        void navigateToMainApp(router, { fromKeyboard: true });
        return;
      }
      void router.navigate({ to: "/settings" });
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

function ToggleAttention({ id }: { readonly id: string }) {
  const attention = useSidebarAttention();
  const summary = useSidebarAttentionSummary(attention);
  return (
    <>
      <SidebarAttentionBadge attention={attention} />
      <span id={id} className="sr-only">
        {summary}
      </span>
    </>
  );
}

function SidebarControl({
  settingsTakeover,
  showSidebar,
  hasWindowButtons,
}: {
  readonly showSidebar: boolean;
  readonly settingsTakeover: boolean;
  readonly hasWindowButtons: boolean;
}) {
  const gt = useGT();
  const router = useRouter();
  const usagePageOpen = useLocation({ select: (location) => location.pathname === "/usage" });
  // Wrapped fills the window under the dialogs, where this control would sit on top of it.
  const wrappedOpen = useLocation({ select: (location) => location.pathname === "/wrapped" });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { toggleSidebar } = useSidebar();
  const { hasRail } = useSidebarMobile();
  const mobileSidebarSheetMounted = useMobileSidebarSheetMounted();
  const isSidebarVisible = useSidebarVisibility();
  const showsAttention = settingsTakeover || (!hasRail && !isSidebarVisible);
  const attentionId = useId();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const stageBackdropVariant = useSidebarStageBackdropVariant(environmentIdentificationMode);
  const shortcutLabel = shortcutLabelForCommand(keybindings, "sidebar.toggle", {
    context: { usagePageOpen },
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener that toggles the sidebar on its shortcut
  useEffect(() => {
    // A hidden sidebar would still save the toggle, so the shortcut does nothing without one.
    if (!showSidebar) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("[data-keybinding-capture]")
      ) {
        return;
      }
      if (
        isRichTextBoldShortcut(event, window.getSelection()) &&
        event.target instanceof HTMLElement &&
        event.target.closest('[data-composer-rich-text="true"]')
      ) {
        // The rich-text composer claims Mod+B only to bold selected text;
        // the toggle stays available everywhere else.
        return;
      }
      if (
        !isSidebarToggleShortcut(event, keybindings, {
          readContext: () => ({
            terminalFocus: isTerminalFocused(),
            previewFocus: isPreviewFocused(),
            ...readRoutePanelsOpen(router),
            usagePageOpen,
          }),
        })
      )
        return;

      event.preventDefault();
      event.stopPropagation();
      toggleSidebar();
    };

    window.addEventListener("keydown", onKeyDown, true);
    const unsubscribe = window.desktopBridge?.onMenuAction((action) => {
      if (action === "sidebar.toggle") toggleSidebar();
    });
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unsubscribe?.();
    };
  }, [keybindings, router, showSidebar, toggleSidebar, usagePageOpen]);

  // The control lives as long as the shell, so it carries the shell's commands. Created
  // once so re-renders never re-register them.
  const [appShellCommandsRef] = useState(
    () => (node: HTMLDivElement | null) =>
      node === null ? undefined : registerAppShellCommands(router, node),
  );

  return (
    <div
      ref={appShellCommandsRef}
      className={cn(
        "pointer-events-none fixed top-[calc(env(titlebar-area-y,0px)+var(--workspace-inset))] z-50 flex h-(--workspace-topbar-height) items-center left-(--workspace-controls-left) gap-0.5",
        "[[data-panel-animations=true]_&]:transition-[left] [[data-panel-animations=true]_&]:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:ease-slide",
        // Open, it sits at the sidebar's right edge over the new-thread button; closed, it
        // slides back over the rail. A resize drag sets --sidebar-width here live. Beside the
        // macOS buttons it never moves.
        "md:[[data-sidebar-state=expanded]:not([data-sidebar-drag-state=collapsed],[data-window-buttons])_&]:left-[calc(var(--navigation-rail-width)+var(--sidebar-width)-var(--sidebar-toggle-end)-var(--workspace-titlebar-control-size)/2)]",
        "md:[[data-sidebar-drag-state=expanded]:not([data-window-buttons])_&]:left-[calc(var(--navigation-rail-width)+var(--sidebar-width)-var(--sidebar-toggle-end)-var(--workspace-titlebar-control-size)/2)]",
        (mobileSidebarSheetMounted || wrappedOpen) && "hidden",
      )}
      data-sidebar-control=""
    >
      {showSidebar ? (
        <span className="relative inline-flex">
          <SharedTooltipTrigger
            render={
              <SidebarTrigger
                variant={isSidebarVisible && stageBackdropVariant ? "media-navigation" : "ghost"}
                className={cn(
                  "pointer-events-auto",
                  isSidebarVisible && stageBackdropVariant && "relative top-auto translate-y-0",
                )}
                aria-label={gt`Toggle main sidebar`}
                {...(showsAttention ? { "aria-describedby": attentionId } : {})}
              />
            }
            label={
              shortcutLabel
                ? gt`Toggle main sidebar (${{ shortcut: shortcutLabel }})`
                : gt`Toggle main sidebar`
            }
            side="bottom"
          />
          {/* Settings replaces the thread list, so its toggle carries the count. */}
          {showsAttention ? <ToggleAttention id={attentionId} /> : null}
        </span>
      ) : null}
      {showSidebar && hasWindowButtons ? (
        <HistoryControls
          variant={isSidebarVisible && stageBackdropVariant ? "media-navigation" : "ghost-muted"}
        />
      ) : null}
    </div>
  );
}

/** Back and Forward beside the macOS buttons, where they stay whether the sidebar is open or not. */
function HistoryControls({ variant }: { readonly variant: "media-navigation" | "ghost-muted" }) {
  const gt = useGT();
  const canNavigate = {
    back: useCanNavigateHistory("back"),
    forward: useCanNavigateHistory("forward"),
  };
  const directions = [
    ["back", gt({ context: "browser navigation" })`Back`, ChevronLeftIcon],
    ["forward", gt({ context: "browser navigation" })`Forward`, ChevronRightIcon],
  ] as const;
  return (
    <div className="flex max-md:hidden" data-history-controls="">
      {directions.map(([direction, label, Icon]) => (
        <SharedTooltipTrigger
          key={direction}
          render={
            <Button
              aria-label={label}
              className="pointer-events-auto relative top-auto translate-y-0 [-webkit-app-region:no-drag]"
              disabled={!canNavigate[direction]}
              onClick={() => navigateHistory(direction)}
              size="icon-sm"
              variant={variant}
            >
              <Icon className="size-4" />
            </Button>
          }
          label={label}
          side="bottom"
        />
      ))}
    </div>
  );
}

// Holds whichever page is open, so the card stays in place while pages change inside it.
function WorkspaceCard({
  framed,
  flat,
  hasRail,
  hasWindowButtons,
  children,
}: {
  readonly framed: boolean;
  readonly flat: boolean;
  readonly hasRail: boolean;
  readonly hasWindowButtons: boolean;
  readonly children: ReactNode;
}) {
  return (
    <>
      {framed && isElectron ? (
        <div
          aria-hidden
          className="drag-region fixed inset-x-0 top-0 hidden h-(--workspace-card-top) md:block"
        />
      ) : null}
      <div
        className={cn(
          "flex min-w-0 flex-1",
          framed && [
            "md:relative md:my-(--workspace-inset) md:me-(--workspace-inset) md:overflow-clip md:bg-background",
            flat
              ? [
                  // One line parts the page from the list, and leaves with it. The rail draws its own.
                  "md:before:pointer-events-none md:before:absolute md:before:inset-y-0 md:before:left-0 md:before:z-46 md:before:w-px md:before:bg-border/60 [[data-panel-animations=true]_&]:before:transition-opacity [[data-panel-animations=true]_&]:before:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:before:ease-slide",
                  "[[data-sidebar-state=collapsed]:not([data-sidebar-drag-state=expanded])_&]:before:opacity-0 [[data-sidebar-drag-state=collapsed]_&]:before:opacity-0",
                ]
              : [
                  "md:rounded-xl md:after:pointer-events-none md:after:absolute md:after:inset-0 md:after:z-46 md:after:rounded-xl md:after:inset-ring-1 md:after:inset-ring-border/60",
                  // An open sidebar or the rail is the gap on its side. A drag shows its outcome before release.
                  !hasRail &&
                    "md:[[data-sidebar-state=collapsed]:not([data-sidebar-drag-state=expanded])_&]:ms-(--workspace-inset) md:[[data-sidebar-drag-state=collapsed]_&]:ms-(--workspace-inset) [[data-panel-animations=true]_&]:transition-[margin] [[data-panel-animations=true]_&]:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:ease-slide",
                ],
          ],
        )}
        data-workspace-card={framed ? "" : undefined}
      >
        {children}
        {framed && hasRail && hasWindowButtons && !flat ? <WorkspaceCardNotch /> : null}
      </div>
    </>
  );
}

/** Curves the card around the macOS buttons. It holds still in the window while the card slides under it. */
function WorkspaceCardNotch() {
  const paint = "fill-sidebar";
  const line = "stroke-border/60";
  return (
    <div aria-hidden className="pointer-events-none max-md:hidden">
      <svg
        className="absolute top-0 left-[calc(var(--workspace-notch-end)-var(--navigation-rail-width)-240px)] z-47 h-[47px] w-[252px] [[data-panel-animations=true]_&]:transition-[left] [[data-panel-animations=true]_&]:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:ease-slide [[data-sidebar-state=expanded]:not([data-sidebar-drag-state=collapsed])_&]:left-[calc(var(--workspace-notch-end)-var(--navigation-rail-width)-var(--sidebar-width)-240px)] [[data-sidebar-drag-state=expanded]_&]:left-[calc(var(--workspace-notch-end)-var(--navigation-rail-width)-var(--sidebar-width)-240px)]"
        viewBox="0 0 252 47"
      >
        <path className={paint} d="M0 0H252A12 12 0 0 0 240 12V34A12 12 0 0 1 228 46H0Z" />
        <path
          fill="none"
          className={line}
          d="M252 .5A11.5 11.5 0 0 0 240.5 12V34A12.5 12.5 0 0 1 228 46.5H0"
        />
      </svg>
      <svg
        className="absolute top-[46px] left-0 z-47 size-3 opacity-0 [[data-panel-animations=true]_&]:transition-opacity [[data-panel-animations=true]_&]:duration-(--panel-animation-duration) [[data-sidebar-state=collapsed]:not([data-sidebar-drag-state=expanded])_&]:opacity-100 [[data-sidebar-drag-state=collapsed]_&]:opacity-100"
        viewBox="0 0 12 12"
      >
        <path className={paint} d="M0 0H12A12 12 0 0 0 0 12Z" />
        <path fill="none" className={line} d="M12 .5A11.5 11.5 0 0 0 .5 12" />
      </svg>
    </div>
  );
}

export function AppSidebarLayout({
  children,
  showSidebar = true,
}: {
  children: ReactNode;
  showSidebar?: boolean;
}) {
  const gt = useGT();
  const [sidebarRouteReveal] = useState<SidebarRouteReveal>(() => ({
    observedKey: null,
    pendingKey: null,
  }));
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  // The rendered route, not the location: a navigation moves the location one commit before
  // its route renders, and suppressing from there rendered the outgoing thread once more.
  const renderedPathname = useMatches({ select: (matches) => matches.at(-1)?.pathname ?? "" });
  const settingsTakeover = isSettingsPage(renderedPathname);
  const panelAnimationsSuppressed = usePanelNavigationSuppression(
    renderedPathname,
    panelAnimationsActive,
  );
  const routePanelAnimationsActive = panelAnimationsActive && !panelAnimationsSuppressed;
  const isMacosDesktop = macosDesktopBridge() !== null;
  const [sidebarWidth, setSidebarWidth] = useState(readInitialThreadSidebarWidth);
  // A clamped drag may not change width, so viewport changes need a separate subscription.
  const viewportWidth = useSyncExternalStore(subscribeToViewportWidth, readViewportWidth);
  const [brandWidth, setBrandWidth] = useState(0);
  const interfaceFontSize = useClientSettings((settings) => settings.fontSizeInterface);
  const sidebarMinimumWidth = resolveThreadSidebarMinimumWidth(brandWidth, interfaceFontSize);
  const [pageStyle] = usePageStyle();
  const [navigationPosition] = useNavigationPosition();
  const hasRail = showSidebar && navigationPosition === "left";
  const navigationRailWidth = hasRail ? NAVIGATION_RAIL_WIDTH_REM * interfaceFontSize : 0;
  const sidebarMaximumWidth = resolveThreadSidebarMaximumWidth(
    viewportWidth - navigationRailWidth,
    sidebarMinimumWidth,
  );
  const resetSidebarWidth = () => {
    try {
      removeLocalStorageItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY);
    } catch (error) {
      console.error("Could not clear persisted thread sidebar width.", error);
    }
    setSidebarWidth(resolveInitialThreadSidebarWidth(null));
  };
  const isWindowFullscreen = useSyncExternalStore(
    subscribeToWindowFullscreen,
    readWindowFullscreen,
  );
  const hasWindowButtons = isMacosDesktop && !isWindowFullscreen;
  const windowControlsInsetStyle = (
    hasWindowButtons ? { "--workspace-controls-left": MACOS_TRAFFIC_LIGHTS_LEFT_INSET } : {}
  ) as CSSProperties;
  const sidebarProviderStyle = {
    "--sidebar-width": `${clampThreadSidebarWidth(sidebarWidth, sidebarMinimumWidth, sidebarMaximumWidth)}px`,
    "--panel-animation-duration": `${panelAnimationDurationMs}ms`,
    ...windowControlsInsetStyle,
  } as CSSProperties;
  const threadsLabel = gt`Threads`;
  const sidebarArea = workspaceAreaProps("sidebar", 0, threadsLabel);
  const threadSidebar = <ThreadSidebar routeReveal={sidebarRouteReveal} />;

  return (
    <PanelAnimationSuppressionProvider value={panelAnimationsSuppressed}>
      <SidebarProvider
        className="h-dvh! min-h-0!"
        data-panel-animations={routePanelAnimationsActive ? "true" : "false"}
        framed={showSidebar}
        rail={hasRail}
        data-page-style={pageStyle}
        data-window-buttons={hasWindowButtons ? "" : undefined}
        data-window-fullscreen={isWindowFullscreen ? "" : undefined}
        storageKey="chat_thread_sidebar_open"
        style={sidebarProviderStyle}
      >
        {showSidebar ? (
          <>
            <SidebarBrandWidthProbe onWidthChange={setBrandWidth} />
            {hasRail ? <NavigationRail threadsHidden={settingsTakeover} /> : null}
            <Sidebar
              side="left"
              collapsible="offcanvas"
              data-app-sidebar=""
              {...sidebarArea}
              role="navigation"
              aria-label={threadsLabel}
              resizable={{
                collapseOnResize: true,
                maxWidth: sidebarMaximumWidth,
                minWidth: sidebarMinimumWidth,
                shouldAcceptWidth: ({ currentWidth, nextWidth, wrapper }) =>
                  nextWidth <= currentWidth ||
                  wrapper.clientWidth - navigationRailWidth - nextWidth >=
                    THREAD_MAIN_CONTENT_MIN_WIDTH,
                storageKey: THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
                onResize: setSidebarWidth,
              }}
              style={windowControlsInsetStyle}
            >
              {/* Stays mounted under the settings sections, so leaving them finds the list as it was. */}
              <div className="contents" inert={settingsTakeover}>
                {threadSidebar}
              </div>
              {settingsTakeover ? <SettingsSidebarTakeover pathname={renderedPathname} /> : null}
              <SidebarRail onDoubleClick={resetSidebarWidth} />
            </Sidebar>
          </>
        ) : null}
        <WorkspaceCard
          framed={showSidebar}
          flat={pageStyle === "flat"}
          hasRail={hasRail}
          hasWindowButtons={hasWindowButtons}
        >
          {children}
        </WorkspaceCard>
        <BackgroundThreadAnnouncer />
        <RecentThreadSwitcher />
        <SidebarControl
          settingsTakeover={settingsTakeover}
          showSidebar={showSidebar}
          hasWindowButtons={hasWindowButtons}
        />
        {isElectron ? <HistorySwipeNavigation /> : null}
      </SidebarProvider>
    </PanelAnimationSuppressionProvider>
  );
}
