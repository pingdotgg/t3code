import { useGT } from "gt-react-native";
import {
  WorkspaceColumnsRendererContext,
  WorkspacePresentationHostContext,
  WorkspaceVisibleRouteContext,
} from "./workspace-presentation-context";
import { useAndroidFloatingTabs } from "../settings/appearance/AppearancePreferencesProvider";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  AdaptiveWorkspaceContext,
  WorkspacePaneStateContext,
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
  type AdaptiveWorkspaceActions,
} from "./adaptive-workspace-context";
import { threadSelectionDeferral } from "./deferred-navigation";
import { uuidv4 } from "../../lib/uuid";
import { EnvironmentId, ThreadId, type SidebarProjectGroupingMode } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  CommonActions,
  NavigationContext,
  NavigationRouteContext,
  useNavigation,
} from "@react-navigation/native";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  BackHandler,
  Keyboard,
  Platform,
  Pressable,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, {
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { AsyncResult } from "effect/reactivity";

import {
  ANDROID_WORKSPACE_CONTENT_END_GAP,
  constrainAuxiliaryPaneWidth,
  deriveFileInspectorPaneLayout,
  alignListPaneToHinge,
  deriveLayout,
  type VerticalHinge,
  type WorkspaceCarouselFocus,
  deriveWorkspacePaneLayout,
  isPrimarySidebarPinned,
  isWorkspaceListPath,
  nativeInspectorColumnWidth,
} from "../../lib/layout";
import type { ThreadListFilters } from "../../persistence/mobile-preferences";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects } from "../../state/entities";
import { environmentThreadShells } from "../../state/threads";
import { withKnownPullRequestSummary } from "../../state/use-thread-pr";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { savedConnectionsByIdAtom } from "../../state/use-remote-environment-registry";
import { workspaceConnections } from "../../state/workspace";
import {
  DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS,
  resolveMobileProjectGroupingSettings,
} from "../../state/project-grouping";
import {
  parseActiveThreadPath,
  useHardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { useEnabledNavigationTabs } from "./workspace/navigation-tabs";
import { FLOATING_TABS, floatingTabsMetrics } from "./workspace/floating-workspace-tabs";
import {
  AndroidWorkspaceNavigation,
  FloatingWorkspaceTabs,
  ANDROID_WORKSPACE_RAIL_WIDTH,
} from "./workspace/AndroidWorkspaceNavigation";
import {
  selectWorkspaceDetail,
  type WorkspaceDetail,
  type WorkspaceDetailSheet,
} from "./workspace/workspace-detail-selection";
import { startOpeningDetail } from "./workspace/useSelectWorkspaceDetail";
import { useWorkspaceTabs } from "./workspace/WorkspaceTabsContext";
import { HomeListOptionsProvider } from "../home/home-list-options";
import { buildHomeProjectScopes, resolveHomeProjectFilterScope } from "../home/homeThreadList";
import { newTaskDestination, newTaskFilteredProject } from "../threads/new-task-project-selection";
import { RenderErrorBoundary, RenderFailureView } from "../../components/RenderErrorBoundary";
import { PaneContext } from "../../components/ui/Pane";
import { WORKSPACE_PANE_SPRING, WORKSPACE_PANE_TIMING } from "./workspace-pane-animation";
import { WorkspaceInspectorPane } from "./workspace-inspector-pane";
import { WorkspacePeekEdge } from "./workspace-peek-edge";
import { WorkspaceInspectorSheet } from "./workspace-inspector-sheet";
import type { InspectorContent } from "./inspector-panes";
import {
  WorkspaceContentWidthContext,
  WorkspaceSettledContentWidthContext,
} from "./workspace-content-width";
import {
  NativeWorkspaceModeContext,
  NativeWorkspaceInspectorContext,
} from "../../native/v5-workspace-context";

import { useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import { AndroidHingeObserver } from "../../native/AndroidHingeObserver";
import { WindowHingeContext } from "../../native/window-hinge-context";
import { useAndroidWorkspaceRoot } from "./workspace/AndroidWorkspaceTabsProvider";
import { dispatchRootStackReset, rootStackState } from "../../lib/root-stack-reset";
import {
  currentWorkspaceSelections,
  workspaceSelectionCheck,
} from "./workspace/workspace-selection-store";
import {
  workspaceTabColumns,
  workspaceTabNavigationState,
} from "./workspace/workspace-tab-navigation";
import {
  workspaceTabOf,
  workspaceUsesColumns,
  type WorkspaceTab,
} from "./workspace/workspace-tabs-state";
import { workspaceRoutesOf } from "./workspace-overlay-routes";
import { SettingsWorkspaceLayout } from "../settings/SettingsWorkspaceLayout";
import { WorkspaceThreadSidebar } from "./workspace/WorkspaceThreadSidebar";

export { useAdaptiveWorkspaceLayout, useWorkspacePaneState };

/**
 * Shows these panes in the workspace's inspector while this screen is focused. Register on focus
 * events because frozen blurred screens may never clean up.
 */
export function Inspector(props: {
  readonly content: InspectorContent;
  /** Opens the column the first time this key registers while its route stays on the stack. */
  readonly revealKey?: string;
}) {
  const { registerWorkspaceInspector } = useAdaptiveWorkspaceLayout();
  const navigation = use(NavigationContext);
  const route = use(NavigationRouteContext);
  const visibleWorkspaceRoute = use(WorkspaceVisibleRouteContext);
  const content: InspectorContent = {
    ...props.content,
    resetKeys: [route?.key, ...(props.content.resetKeys ?? [])],
    panes: props.content.panes.map((pane) => ({
      ...pane,
      render: () => (
        <NavigationContext.Provider value={navigation}>
          <NavigationRouteContext.Provider value={route}>
            {pane.render()}
          </NavigationRouteContext.Provider>
        </NavigationContext.Provider>
      ),
    })),
  };
  const focusedRef = useRef(false);
  const deactivateRef = useRef<(() => void) | null>(null);

  const syncRegistration = useEffectEvent(() => {
    if (!focusedRef.current) {
      deactivateRef.current?.();
      return;
    }
    deactivateRef.current = registerWorkspaceInspector(content, route?.key, props.revealKey);
  });
  // An overlay (a maximized thread, a sheet) blurs the route but leaves it the visible workspace
  // page, so the column stays registered and the sidebar doesn't shift behind the overlay.
  const handleBlur = useEffectEvent(() => {
    if (route !== undefined && visibleWorkspaceRoute === route.key) return;
    focusedRef.current = false;
    syncRegistration();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Navigation focus events own the inspector registration lifetime.
  useEffect(() => {
    if (navigation === undefined) return;
    const focus = () => {
      if (focusedRef.current) return;
      focusedRef.current = true;
      syncRegistration();
    };
    if (navigation.isFocused()) focus();
    const unsubscribeFocus = navigation.addListener("focus", focus);
    const unsubscribeBlur = navigation.addListener("blur", handleBlur);
    return () => {
      unsubscribeFocus();
      unsubscribeBlur();
      focusedRef.current = false;
      deactivateRef.current?.();
      deactivateRef.current = null;
    };
  }, [navigation]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Changed column content replaces the focused inspector registration.
  useEffect(() => {
    if (focusedRef.current) {
      syncRegistration();
    }
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Changed column content replaces its existing native workspace registration.
  }, [props.content, props.revealKey]);
  return null;
}

/**
 * Actions whose identities never change, so a pane toggle doesn't re-render every screen that
 * holds one. Each call runs the latest render's handler.
 */
function useStableActions(actions: Required<AdaptiveWorkspaceActions>): AdaptiveWorkspaceActions {
  const latest = useRef(actions);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- points the stable actions at the handlers this commit rendered
  useLayoutEffect(() => {
    latest.current = actions;
  });
  const [stable] = useState((): AdaptiveWorkspaceActions => ({
    startNewTask: () => latest.current.startNewTask(),
    selectDetail: (detail, sheet) => latest.current.selectDetail(detail, sheet),
    registerWorkspaceInspector: (content, routeKey, revealKey) =>
      latest.current.registerWorkspaceInspector(content, routeKey, revealKey),
    setPrimarySidebarSearchQuery: (query) => latest.current.setPrimarySidebarSearchQuery(query),
    showInspector: () => latest.current.showInspector(),
    toggleAuxiliaryPane: () => latest.current.toggleAuxiliaryPane(),
    togglePrimarySidebar: () => latest.current.togglePrimarySidebar(),
    revealPrimarySidebar: () => latest.current.revealPrimarySidebar(),
    setPrimarySidebarVisible: (visible) => latest.current.setPrimarySidebarVisible(visible),
    openWorkspaceTab: (tab, options) => latest.current.openWorkspaceTab(tab, options),
    setAuxiliaryPaneWidth: (width) => latest.current.setAuxiliaryPaneWidth(width),
    setNativeInspectorWidth: (width) => latest.current.setNativeInspectorWidth(width),
  }));
  return stable;
}

export function AdaptiveWorkspaceLayout(props: {
  readonly children: ReactNode;
  readonly pathname: string;
  readonly workspaceRouteKey: string | undefined;
  readonly workspaceRouteName: string | undefined;
}) {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferencesResult)) {
    return AsyncResult.isFailure(preferencesResult) ? (
      <AdaptiveWorkspaceLayoutContent
        {...props}
        projectGroupingMode={DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS.sidebarProjectGroupingMode}
      />
    ) : null;
  }
  const groupingSettings = resolveMobileProjectGroupingSettings(preferencesResult.value);
  return (
    <AdaptiveWorkspaceLayoutContent
      {...props}
      projectGroupingMode={groupingSettings.sidebarProjectGroupingMode}
      savedThreadListFilters={preferencesResult.value.threadListFilters}
      inspectorPaneWidthFraction={preferencesResult.value.inspectorPaneWidthFraction}
    />
  );
}

function AdaptiveWorkspaceLayoutContent(
  props: {
    readonly children: ReactNode;
    readonly pathname: string;
    readonly workspaceRouteKey: string | undefined;
    readonly workspaceRouteName: string | undefined;
  } & {
    readonly projectGroupingMode: SidebarProjectGroupingMode;
    readonly savedThreadListFilters?: ThreadListFilters | undefined;
    readonly inspectorPaneWidthFraction?: number | null | undefined;
  },
) {
  const gt = useGT();
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const projectGroupingMode = props.projectGroupingMode;
  const nativeWorkspace = use(NativeWorkspaceModeContext);
  const usesPresentationHost = use(WorkspacePresentationHostContext);
  const windowDimensions = useWindowDimensions();
  const nativeMetrics = useNativeLayoutMetrics();
  const { width: viewportWidth, height } = nativeMetrics ?? windowDimensions;
  const pathname = props.pathname;
  const workspace = useWorkspaceTabs();
  // Settings and Usage occupy the workspace rather than a list/detail pair.
  const androidSettingsOpen = useAndroidWorkspaceRoot()?.settingsOpen ?? false;
  const safeAreaInsets = useSafeAreaInsets();
  const workspacePage =
    Platform.OS === "android" &&
    (androidSettingsOpen ||
      (workspace !== null &&
        workspace !== undefined &&
        !workspaceUsesColumns(workspace.state.selectedTab)));
  const navigation = useNavigation();
  const [primarySidebarPreferredVisible, setPrimarySidebarPreferredVisible] = useState(true);
  const [fileInspectorPreferredVisible, setFileInspectorPreferredVisible] = useState(true);
  const [carouselFocus, setCarouselFocus] = useState<WorkspaceCarouselFocus>("inspector");
  const [nativeInspectorWidthFraction, setNativeInspectorWidthFraction] = useState(0.4);
  const horizontalSafeArea =
    (nativeMetrics?.safeArea.left ?? 0) + (nativeMetrics?.safeArea.right ?? 0);
  const inspectorWidthFor = (fraction: number) =>
    nativeInspectorColumnWidth({ viewportWidth, horizontalSafeArea, fraction });
  const nativeInspectorWidth = inspectorWidthFor(nativeInspectorWidthFraction);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [localInspectorFraction, setLocalInspectorFraction] = useState<number | null>(null);
  const inspectorPaneWidthFraction = localInspectorFraction ?? props.inspectorPaneWidthFraction;
  const [primarySidebarSearchQuery, setPrimarySidebarSearchQuery] = useState("");
  const [railOverlay, setRailOverlay] = useState(false);
  // The compiler can't memoize these derivations: they stay live across later hook calls. Fresh
  // objects here change the workspace context on every render, so every workspace screen
  // re-renders on any layout state change, and the inspector registration then loops: each
  // re-register re-renders its screen, which hands over a new inspector renderer.
  const baseLayout = useMemo(
    () => deriveLayout({ width: viewportWidth, height, nativeMetrics, nativeWorkspace }),
    [height, viewportWidth, nativeMetrics, nativeWorkspace],
  );
  // The overlay sidebar closes when a page opens from it, and stays open on a list or on the
  // page a tab switch opened (`keepOpenFor`, set by that switch).
  const [overlaySidebar, setOverlaySidebar] = useState({
    active: baseLayout.variant === "medium",
    pathname,
    visible: isWorkspaceListPath(pathname),
    keepOpenFor: null as string | null,
  });
  if (
    overlaySidebar.active !== (baseLayout.variant === "medium") ||
    (overlaySidebar.active && overlaySidebar.pathname !== pathname)
  ) {
    setOverlaySidebar({
      active: baseLayout.variant === "medium",
      pathname,
      visible:
        isWorkspaceListPath(pathname) ||
        (overlaySidebar.keepOpenFor !== null &&
          overlaySidebar.keepOpenFor === props.workspaceRouteKey),
      keepOpenFor: null,
    });
  }
  const preferredSidebarVisible =
    baseLayout.variant === "medium" ? overlaySidebar.visible : primarySidebarPreferredVisible;
  const primarySidebarPinned = isPrimarySidebarPinned({
    pathname,
    nativeWorkspace,
    usesSplitView: baseLayout.usesSplitView,
  });
  const showPrimarySidebar = !workspacePage && (primarySidebarPinned || preferredSidebarVisible);
  // Medium windows float the sidebar over a page; beside a list it keeps its room.
  const sidebarFloatsBesidePage =
    baseLayout.variant === "medium" &&
    (nativeWorkspace || (!primarySidebarPinned && !workspacePage));
  const shouldRenderNavigationRail =
    Platform.OS === "android" && baseLayout.usesSplitView && !floatingTabsEnabled;
  const enabledTabs = useEnabledNavigationTabs();
  const { scale, fabSize } = useAndroidControlSizing();
  const floatingTabs = floatingTabsMetrics(enabledTabs.length + 1, scale, fabSize);
  // The rail stays whether or not the sidebar shows; only the list pane comes and goes.
  const navigationRailWidth = shouldRenderNavigationRail ? ANDROID_WORKSPACE_RAIL_WIDTH : 0;
  const [hinge, setHinge] = useState<VerticalHinge | null>(null);
  const [windowHinge, setWindowHinge] = useState<VerticalHinge | null>(null);
  const handleHingeChange = (next: VerticalHinge | null, nextWindow: VerticalHinge | null) => {
    setHinge(next);
    setWindowHinge(nextWindow);
  };
  const layout = useMemo(() => {
    const aligned = alignListPaneToHinge({
      layout: baseLayout,
      hinge,
      viewportWidth,
      leadingWidth: navigationRailWidth,
    });
    if (
      !floatingTabsEnabled ||
      !aligned.usesSplitView ||
      aligned.listPaneGap !== undefined ||
      aligned.listPaneWidth === null ||
      aligned.listPaneWidth >= floatingTabs.row ||
      viewportWidth - floatingTabs.row < 320
    )
      return aligned;
    return { ...aligned, listPaneWidth: floatingTabs.row };
  }, [
    baseLayout,
    hinge,
    navigationRailWidth,
    viewportWidth,
    floatingTabs.row,
    floatingTabsEnabled,
  ]);
  // The rail keeps its room even while the sidebar floats; only the list pane overlays the page.
  const width = viewportWidth - navigationRailWidth;
  // Android's split content is a rounded card: keep it off the screen edge like the list card.
  const contentEndGap =
    Platform.OS === "android" && layout.usesSplitView ? ANDROID_WORKSPACE_CONTENT_END_GAP : 0;
  // The sidebar stays mounted under a workspace page, so its list is ready on the way back.
  const shouldRenderPrimarySidebar = layout.usesSplitView;
  const fileInspector = useMemo(
    () =>
      deriveFileInspectorPaneLayout({
        layout,
        viewportWidth: width,
        contentEndGap,
        nativeWorkspace,
        hinge,
        leadingWidth: navigationRailWidth,
      }),
    [contentEndGap, hinge, layout, nativeWorkspace, navigationRailWidth, width],
  );
  const [workspaceInspector, setWorkspaceInspector] = useState<{
    readonly content: InspectorContent;
    readonly active: boolean;
    readonly routeKey: string | undefined;
  } | null>(null);
  // Without a column the inspector is a sheet, opened only on request for the route on top, and
  // shown again when that route returns to the top.
  const [inspectorSheetRoute, setInspectorSheetRoute] = useState<string | null>(null);
  const inspectorSheetOpen =
    !fileInspector.supported &&
    !workspacePage &&
    inspectorSheetRoute !== null &&
    workspaceInspector?.active === true &&
    workspaceInspector.routeKey === inspectorSheetRoute;
  const inspectorActive = workspaceInspector?.active ?? false;
  const panes = useMemo(
    () =>
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: width,
        horizontalSafeArea,
        nativeWorkspace,
        primarySidebarFloats: sidebarFloatsBesidePage,
        primarySidebarPreferredVisible: showPrimarySidebar,
        // Only a column a screen fills makes room, so a stale preference can't hide the sidebar.
        auxiliaryPanePreferredVisible:
          !workspacePage && inspectorActive && fileInspectorPreferredVisible,
        auxiliaryPaneWidthFraction: inspectorPaneWidthFraction,
        contentEndGap,
        nativeInspectorWidth,
        hinge,
        leadingWidth: navigationRailWidth,
        carouselFocus,
      }),
    [
      carouselFocus,
      hinge,
      navigationRailWidth,
      nativeInspectorWidth,
      horizontalSafeArea,
      fileInspectorPreferredVisible,
      inspectorPaneWidthFraction,
      contentEndGap,
      inspectorActive,
      layout,
      nativeWorkspace,
      showPrimarySidebar,
      sidebarFloatsBesidePage,
      width,
      workspacePage,
    ],
  );
  const setInspectorWidth = (width: number) => {
    const resize = panes.auxiliaryPaneResize;
    if (resize === null) return;
    const inspectorWidth = constrainAuxiliaryPaneWidth(width, resize);
    if (inspectorWidth === panes.auxiliaryPaneWidth) return;
    const fraction = inspectorWidth / resize.pairWidth;
    setLocalInspectorFraction(fraction);
    void savePreferences({ inspectorPaneWidthFraction: fraction });
  };
  // The next inspector opens beside the page; the sidebar end only lasts while one stays open.
  if (panes.carousel === "none" && carouselFocus !== "inspector") setCarouselFocus("inspector");
  // The carousel's sidebar joins the strip instead of floating, so both ends stay one tap away.
  const sidebarFloats = sidebarFloatsBesidePage && panes.carousel === "none";
  // Routes still on the stack remember their reveal, so going back to one keeps the user's choice.
  const revealedInspectors = useRef<ReadonlyMap<string, string>>(new Map());
  const workspaceInspectorOwner = useRef<symbol | null>(null);
  const registerWorkspaceInspector = (
    content: InspectorContent,
    routeKey: string | undefined,
    revealKey?: string,
  ) => {
    const owner = Symbol("workspace-inspector");
    workspaceInspectorOwner.current = owner;
    setWorkspaceInspector({ content, active: true, routeKey });
    if (
      routeKey !== undefined &&
      revealKey !== undefined &&
      revealedInspectors.current.get(routeKey) !== revealKey
    ) {
      const state = rootStackState(navigation);
      const live = new Set(state?.routes.slice(0, state.index + 1).map((route) => route.key));
      revealedInspectors.current = new Map(
        [...revealedInspectors.current, [routeKey, revealKey] as const].filter(
          ([key]) => live.has(key) || key === routeKey,
        ),
      );
      setFileInspectorPreferredVisible(true);
      setCarouselFocus("inspector");
    }

    return () => {
      // Outgoing screens deactivate after incoming registration; only the current owner may deactivate.
      if (workspaceInspectorOwner.current !== owner) {
        return;
      }
      setWorkspaceInspector((current) => (current === null ? null : { ...current, active: false }));
    };
  };
  const handleWorkspaceInspectorClosed = () => {
    setWorkspaceInspector((current) => (current !== null && !current.active ? null : current));
  };
  const setPrimarySidebarVisible = (visible: boolean) => {
    if (layout.variant === "medium") {
      setOverlaySidebar((current) => ({ ...current, visible }));
    } else {
      setPrimarySidebarPreferredVisible(visible);
    }
  };
  const togglePrimarySidebar = () => {
    if (primarySidebarPinned) {
      return;
    }
    if (panes.carousel !== "none") {
      setCarouselFocus(panes.carousel === "inspector" ? "sidebar" : "inspector");
      return;
    }
    if (!panes.primarySidebarVisible && panes.primarySidebarSuppressedByAuxiliary) {
      setFileInspectorPreferredVisible(false);
      setPrimarySidebarPreferredVisible(true);
      return;
    }
    setPrimarySidebarVisible(!preferredSidebarVisible);
  };
  const revealPrimarySidebar = () => {
    if (panes.carousel !== "none") {
      setCarouselFocus("sidebar");
      return;
    }
    if (panes.primarySidebarSuppressedByAuxiliary) {
      setFileInspectorPreferredVisible(false);
    }
    setPrimarySidebarVisible(true);
  };
  const handleToggleSidebarCommand = () => {
    togglePrimarySidebar();
    return true;
  };
  const sidebarCommands = primarySidebarPinned ? [] : (["toggleSidebar"] as const);
  useHardwareKeyboardCommand(sidebarCommands, handleToggleSidebarCommand);
  // Resizing into a column closes the sheet without this, so the inspector moves into the column.
  const dismissInspectorSheet = () => {
    setFileInspectorPreferredVisible(false);
    setInspectorSheetRoute(null);
  };
  const showInspector = () => {
    setFileInspectorPreferredVisible(true);
    setCarouselFocus("inspector");
    if (fileInspector.supported) {
      setInspectorSheetRoute(null);
      return;
    }
    const state = rootStackState(navigation);
    const top = workspaceRoutesOf(state?.routes.slice(0, state.index + 1) ?? []).workspace.at(-1);
    setInspectorSheetRoute(top?.key ?? null);
  };
  const handleOpenFilesCommand = () => {
    const activeThread = parseActiveThreadPath(pathname);
    if (!layout.usesSplitView || !fileInspector.supported || activeThread === null) {
      return false;
    }
    showInspector();
    if (props.workspaceRouteName === "ThreadFiles" || props.workspaceRouteName === "ThreadFile") {
      return true;
    }
    navigation.navigate("ThreadFiles", activeThread);
    return true;
  };
  useHardwareKeyboardCommand("files", handleOpenFilesCommand);
  const toggleAuxiliaryPane = () => {
    if (panes.carousel === "sidebar") {
      setCarouselFocus("inspector");
    } else if (fileInspector.supported) {
      setFileInspectorPreferredVisible((current) => !current);
      setInspectorSheetRoute(null);
    } else if (inspectorSheetOpen) dismissInspectorSheet();
    else showInspector();
  };
  /**
   * The one way to open a workspace tab: replaces the workspace with the tab's list and, when the
   * window has columns, the page it last showed, keeping any sheet on top. An overlay sidebar
   * stays open over that page.
   */
  const openWorkspaceTab = (
    tab: WorkspaceTab | "settings",
    options?: { readonly columns?: boolean },
  ) => {
    const state = rootStackState(navigation);
    if (!state) return;
    const { workspace, overlays } = workspaceRoutesOf(state.routes.slice(0, state.index + 1));
    const next = workspaceTabNavigationState(
      { ...state, routes: workspace },
      tab,
      currentWorkspaceSelections(),
      {
        columns: workspaceTabColumns(Platform.OS, tab, options?.columns ?? layout.usesSplitView),
        check: workspaceSelectionCheck,
        overlays,
        seedPullRequest: withKnownPullRequestSummary,
      },
    );
    if (layout.variant === "medium") {
      const opened = next.routes.at(-1 - overlays.length)?.key ?? null;
      setOverlaySidebar((current) => ({ ...current, visible: true, keepOpenFor: opened }));
    }
    dispatchRootStackReset(navigation, state, next);
  };
  const handleOpenSettings = () => openWorkspaceTab("settings");

  /** The one way to show a page in the detail column; see `selectWorkspaceDetail`. */
  function handleSelectDetail(detail: WorkspaceDetail, sheet?: WorkspaceDetailSheet) {
    threadSelectionDeferral.run(() => {
      if (Platform.OS === "android") Keyboard.dismiss();
      // A page picked from the carousel's sidebar keeps the sidebar it was picked from.
      if (panes.carousel === "sidebar" && layout.variant !== "medium") {
        setPrimarySidebarPreferredVisible(true);
      }
      setFileInspectorPreferredVisible(false);
      setInspectorSheetRoute(null);
      if (layout.variant === "medium") setPrimarySidebarVisible(false);
      workspace?.dispatch({ type: "select", tab: workspaceTabOf(detail.name) });
      startOpeningDetail(detail);
      navigation.dispatch(selectWorkspaceDetail(detail, sheet));
    });
  }
  const handleSelectThreadRoute = (params: ReactNavigation.RootParamList["Thread"]) =>
    handleSelectDetail({ name: "Thread", params });

  const projects = useProjects();
  const compactAndroidSettings =
    Platform.OS === "android" && androidSettingsOpen && !layout.usesSplitView;
  // Reads the open page when pressed, so the layout context doesn't change on every navigation.
  const handleStartNewTask = () => {
    const state = rootStackState(navigation);
    const currentRoute = workspaceRoutesOf(
      state?.routes.slice(0, state.index + 1) ?? [],
    ).workspace.at(-1);
    const params =
      currentRoute?.name === "Thread"
        ? (currentRoute.params as ReactNavigation.RootParamList["Thread"])
        : undefined;
    const first = (value: string | string[] | undefined) =>
      Array.isArray(value) ? value[0] : value;
    const environmentId = first(params?.environmentId);
    const threadId = first(params?.threadId);
    // The full index, not the sidebar list: subagent and archived threads are current threads too.
    const projectId =
      environmentId && threadId
        ? appAtomRegistry
            .get(
              environmentThreadShells.environmentThreadIndexAtom(EnvironmentId.make(environmentId)),
            )
            .get(ThreadId.make(threadId))?.projectId
        : undefined;
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
    // Resolve the thread list's filter as useHomeListOptions does: a removed connection's filter reads as all.
    const listFilters = saved?.threadListFilters;
    const listEnvironmentId =
      listFilters?.environmentId != null &&
      appAtomRegistry.get(savedConnectionsByIdAtom)[listFilters.environmentId] !== undefined
        ? listFilters.environmentId
        : null;
    const filteredScope = resolveHomeProjectFilterScope(
      buildHomeProjectScopes({ projects, environmentId: listEnvironmentId, projectGroupingMode }),
      projects,
      { selectedProjectKey: listFilters?.projectKey ?? null, projectGroupingMode },
    );
    const connectedEnvironmentIds = new Set(
      appAtomRegistry
        .get(workspaceConnections.environmentsAtom)
        .filter((environment) => environment.connectionState === "connected")
        .map((environment) => environment.environmentId),
    );
    const destination = newTaskDestination({
      projects,
      requestId: uuidv4(),
      useLastProject: saved?.useLastProjectForNewThreads,
      currentProject: environmentId && projectId ? { environmentId, projectId } : undefined,
      filteredProject: filteredScope
        ? newTaskFilteredProject(
            filteredScope,
            listEnvironmentId,
            connectedEnvironmentIds,
            saved?.lastThreadProject,
          )
        : undefined,
      lastProject: saved?.lastThreadProject,
    });
    // Without a project the draft would only push the picker over itself a frame later; open it directly.
    if (destination.draft.projectId === undefined) {
      navigation.dispatch(CommonActions.navigate("NewTaskProject"));
      return;
    }
    handleSelectThreadRoute(destination);
  };

  useHardwareKeyboardCommand("newTask", () => {
    handleStartNewTask();
    return true;
  });

  const inspectorColumnTargetWidth = panes.auxiliaryPaneRevealedWidth;
  // Android's split is one strip: a sidebar slot of fixed width, then the detail pane. The
  // sidebar never resizes; both slide by one offset, so together they always fill the width.
  const stripSidebar =
    Platform.OS === "android" &&
    layout.usesSplitView &&
    layout.listPaneWidth !== null &&
    !workspacePage &&
    !sidebarFloats;
  const sidebarSlotWidth = (layout.listPaneWidth ?? 0) + (layout.listPaneGap ?? 0);
  // The pane takes its new width in the commit that starts the sidebar moving, so it rewraps as
  // the strip starts to slide rather than after it lands.
  const contentTargetWidth = !layout.usesSplitView
    ? null
    : Math.max(
        0,
        panes.contentPaneWidth -
          inspectorColumnTargetWidth -
          panes.auxiliaryPaneGap -
          contentEndGap,
      );
  // A workspace page (Usage) lays out at this width even while hidden behind another tab, so
  // opening it widens nothing it measured.
  const workspacePageWidth = !layout.usesSplitView
    ? null
    : workspacePage
      ? contentTargetWidth
      : Math.max(
          0,
          viewportWidth -
            (shouldRenderNavigationRail ? ANDROID_WORKSPACE_RAIL_WIDTH : 0) -
            contentEndGap,
        );
  const [listPaneSizing, setListPaneSizing] = useState({
    viewportWidth,
    workspacePage,
    sidebarVisible: panes.primarySidebarVisible,
    listPaneTarget: layout.listPaneWidth,
    listPaneFloor: layout.listPaneWidth,
    listPaneCeiling: layout.listPaneWidth,
    revision: 0,
  });
  if (
    Platform.OS === "android" &&
    (listPaneSizing.viewportWidth !== viewportWidth ||
      listPaneSizing.workspacePage !== workspacePage ||
      listPaneSizing.sidebarVisible !== panes.primarySidebarVisible ||
      listPaneSizing.listPaneTarget !== layout.listPaneWidth)
  ) {
    // A book-posture hinge resizes the visible list pane instead of revealing it.
    const resizingSidebar =
      listPaneSizing.viewportWidth === viewportWidth &&
      listPaneSizing.workspacePage === workspacePage &&
      listPaneSizing.sidebarVisible &&
      panes.primarySidebarVisible &&
      listPaneSizing.listPaneTarget !== layout.listPaneWidth;
    setListPaneSizing({
      viewportWidth,
      workspacePage,
      sidebarVisible: panes.primarySidebarVisible,
      listPaneTarget: layout.listPaneWidth,
      // Retargets widen the list-width span because the animated hinge edge may still be inside it.
      listPaneFloor: resizingSidebar
        ? Math.min(listPaneSizing.listPaneFloor ?? 0, layout.listPaneWidth ?? 0)
        : layout.listPaneWidth,
      listPaneCeiling: resizingSidebar
        ? Math.max(listPaneSizing.listPaneCeiling ?? 0, layout.listPaneWidth ?? 0)
        : layout.listPaneWidth,
      revision: listPaneSizing.revision + 1,
    });
  }
  const settleListPane = (revision: number) => {
    setListPaneSizing((current) =>
      current.revision !== revision ||
      (current.listPaneFloor === current.listPaneTarget &&
        current.listPaneCeiling === current.listPaneTarget)
        ? current
        : {
            ...current,
            listPaneFloor: current.listPaneTarget,
            listPaneCeiling: current.listPaneTarget,
          },
    );
  };
  const listPaneFloor = listPaneSizing.listPaneFloor ?? 0;
  const listPaneCeiling = listPaneSizing.listPaneCeiling ?? 0;
  const listPaneRevision = listPaneSizing.revision;
  // Android lays the content out at its new width as soon as a pane toggles, then holds it
  // against the edge that stays put while the other one slides, so nothing reflows after the
  // panes land. A sliding sidebar uncovers the strip it is about to fill, or covers the content
  // until it is gone.
  const contentLeftTarget =
    navigationRailWidth +
    (sidebarFloats || !shouldRenderPrimarySidebar || workspacePage
      ? 0
      : panes.primarySidebarRevealedWidth);
  const [contentAnchor, setContentAnchor] = useState({
    viewportWidth,
    left: contentLeftTarget,
    inspector: inspectorColumnTargetWidth,
    end: false,
  });
  if (
    Platform.OS === "android" &&
    (contentAnchor.viewportWidth !== viewportWidth ||
      contentAnchor.left !== contentLeftTarget ||
      contentAnchor.inspector !== inspectorColumnTargetWidth)
  ) {
    setContentAnchor({
      viewportWidth,
      left: contentLeftTarget,
      inspector: inspectorColumnTargetWidth,
      end:
        contentAnchor.viewportWidth === viewportWidth &&
        contentAnchor.inspector === inspectorColumnTargetWidth,
    });
  }

  const renderedSidebarWidth = useSharedValue(panes.primarySidebarRevealedWidth);
  const renderedRailWidth = useSharedValue(navigationRailWidth);
  const leavingWorkspacePage = useRef(false);
  // The slide starts after the commit that lays the pane out, not in the press handler: Reanimated
  // commits the shadow tree every frame, and that starves a large React commit until it stops.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animates the Reanimated rail and sidebar width shared values toward the layout's targets
  useEffect(() => {
    if (nativeWorkspace) return;
    renderedRailWidth.set(withSpring(navigationRailWidth, WORKSPACE_PANE_SPRING));
    // A workspace page hides the sidebar through React instead, in the same commit that mounts
    // the page. Animating it here would hide it a few frames before the page appears.
    if (workspacePage) {
      leavingWorkspacePage.current = true;
      return;
    }
    const snap = leavingWorkspacePage.current;
    leavingWorkspacePage.current = false;
    // The content beside it already took its final width when the page closed.
    const onSettled = (finished?: boolean) => {
      "worklet";
      // Only a hinge resize widens the list's span; a toggle has nothing to settle.
      if (finished && Platform.OS === "android" && listPaneFloor !== listPaneCeiling) {
        runOnJS(settleListPane)(listPaneRevision);
      }
    };
    renderedSidebarWidth.set(
      snap
        ? withTiming(panes.primarySidebarRevealedWidth, { duration: 0 }, onSettled)
        : withSpring(panes.primarySidebarRevealedWidth, WORKSPACE_PANE_SPRING, onSettled),
    );
  }, [
    nativeWorkspace,
    navigationRailWidth,
    panes.primarySidebarRevealedWidth,
    renderedSidebarWidth,
    renderedRailWidth,
    settleListPane,
    listPaneFloor,
    listPaneCeiling,
    listPaneRevision,
    workspacePage,
  ]);
  const railAnimatedStyle = useAnimatedStyle(() => ({ width: renderedRailWidth.value }));
  const floatingSidebarAnimatedStyle = useAnimatedStyle(() => ({
    left: sidebarFloats ? renderedRailWidth.value : 0,
  }));
  const floatingSidebarOpen = sidebarFloats && panes.primarySidebarVisible;
  // Its own value, so a sidebar that was beside a list doesn't dim the page as it leaves.
  const scrimOpacity = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animates the Reanimated scrim with the floating sidebar
  useEffect(() => {
    scrimOpacity.set(withTiming(floatingSidebarOpen ? 0.32 : 0, WORKSPACE_PANE_TIMING));
  }, [floatingSidebarOpen, scrimOpacity]);
  const scrimAnimatedStyle = useAnimatedStyle(() => ({ opacity: scrimOpacity.value }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Back closes a floating sidebar before it leaves the page
  useEffect(() => {
    if (!floatingSidebarOpen || nativeWorkspace) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      // A sheet or modal over the workspace takes Back first.
      const state = rootStackState(navigation);
      if (state && workspaceRoutesOf(state.routes.slice(0, state.index + 1)).overlays.length > 0) {
        return false;
      }
      setPrimarySidebarVisible(false);
      return true;
    });
    return () => subscription.remove();
  }, [floatingSidebarOpen, nativeWorkspace, navigation, setPrimarySidebarVisible]);
  const carousel = panes.carousel;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Back slides the carousel to its inspector end, then closes the inspector
  useEffect(() => {
    if (carousel === "none") return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      const state = rootStackState(navigation);
      if (state && workspaceRoutesOf(state.routes.slice(0, state.index + 1)).overlays.length > 0) {
        return false;
      }
      if (carousel === "sidebar") setCarouselFocus("inspector");
      else setFileInspectorPreferredVisible(false);
      return true;
    });
    return () => subscription.remove();
  }, [carousel, navigation]);
  // Showing or hiding the sidebar clips a fixed-width list. A hinge resize instead tracks the
  // animated edge, so the header actions slide with it rather than jumping or being covered.
  const listPaneGap = layout.listPaneGap ?? 0;
  const listPaneAnimatedStyle = useAnimatedStyle(() => ({
    width: Math.min(
      listPaneCeiling,
      Math.max(
        listPaneFloor,
        (stripSidebar ? sidebarSlotWidth : renderedSidebarWidth.value) - listPaneGap,
      ),
    ),
  }));
  // How far the strip has slid: 0 with the sidebar shown, minus its width with it gone.
  const stripOffset = useDerivedValue(() =>
    stripSidebar ? renderedSidebarWidth.value - sidebarSlotWidth : 0,
  );
  const sidebarAnimatedStyle = useAnimatedStyle(() => ({
    // Fading a UIKit glass ancestor can leave remounted header effects missing.
    opacity:
      stripSidebar || Platform.OS === "ios" || floatingTabsEnabled
        ? 1
        : Math.min(1, renderedSidebarWidth.value / 80),
    width: stripSidebar ? sidebarSlotWidth : renderedSidebarWidth.value,
    flexShrink: stripSidebar ? 0 : 1,
    transform: [{ translateX: stripOffset.value }],
  }));

  const [resizingInspector, setResizingInspector] = useState(false);
  const settledInspectorWidth = useSharedValue(inspectorColumnTargetWidth);
  const inspectorDragWidth = useSharedValue<number | null>(null);
  const renderedInspectorWidth = useDerivedValue(
    () => inspectorDragWidth.get() ?? settledInspectorWidth.get(),
  );
  // Let the feed measure the actual pane during the drag. This changes its width source once
  // at either end of the gesture rather than pushing every width through the layout context.
  useAnimatedReaction(
    () => inspectorDragWidth.get() !== null,
    (resizing, previous) => {
      if (resizing !== previous) scheduleOnRN(setResizingInspector, resizing);
    },
  );
  const renderedContentWidth = useDerivedValue(() =>
    Math.max(
      0,
      viewportWidth -
        renderedRailWidth.value -
        (workspacePage || sidebarFloats ? 0 : renderedSidebarWidth.value) -
        renderedInspectorWidth.value,
    ),
  );
  // Android can resize the native row before React removes its split panes on a fold.
  const androidSplit = Platform.OS === "android" && layout.usesSplitView;
  // In the strip the column itself slides with the sidebar: Android only delivers touches inside a
  // parent's bounds, so content may not slide out of its column. Every branch sets every key:
  // Reanimated keeps a key a branch drops, so a fold mid-slide would leave the column shifted.
  const androidContentSlotStyle = useAnimatedStyle(() =>
    !androidSplit
      ? { width: "100%" as const, marginRight: 0, transform: [{ translateX: 0 }] }
      : stripSidebar
        ? {
            // Wide enough for the pane at either width; the margin gives the sidebar's share
            // back to the row, so a column after it stays put while the strip slides.
            width: Math.max(
              0,
              viewportWidth - renderedRailWidth.value - renderedInspectorWidth.value,
            ),
            marginRight: -sidebarSlotWidth,
            transform: [{ translateX: stripOffset.value }],
          }
        : { width: renderedContentWidth.value, marginRight: 0, transform: [{ translateX: 0 }] },
  );
  // While the sidebar animates, clip the settled navigator instead of reflowing its text every frame.
  // In the strip it lifts entirely: the content outgrows its column, and a cap that follows
  // React's width would clip the wider layout for the frame it lands.
  const contentNavigatorStyle = useAnimatedStyle(() => {
    // A divider drag reflows both panes together. The sidebar slide still clips a settled pane.
    if (inspectorDragWidth.get() !== null) {
      return {
        width: Math.max(0, renderedContentWidth.get() - contentEndGap),
        alignSelf: "flex-start",
        marginRight: 0,
        maxWidth: viewportWidth,
      };
    }
    return {
      width: contentTargetWidth ?? undefined,
      alignSelf:
        contentTargetWidth === null
          ? "stretch"
          : contentAnchor.end && !stripSidebar
            ? "flex-end"
            : "flex-start",
      marginRight: contentAnchor.end && !stripSidebar ? contentEndGap : 0,
      maxWidth: stripSidebar
        ? viewportWidth
        : androidSplit &&
            contentTargetWidth !== null &&
            renderedContentWidth.value < contentTargetWidth
          ? contentTargetWidth
          : ("100%" as const),
    };
  });

  // Rotating flips the overlay; until the new size reaches JS, predict the reset above.
  const sidebarOverRotates =
    nativeWorkspace && nativeMetrics?.hasHinge === true && layout.usesSplitView;
  // The current orientation's panes already account for an inspector that needs the sidebar's room.
  const sidebarInLandscape =
    baseLayout.variant === "medium"
      ? primarySidebarPinned || primarySidebarPreferredVisible
      : panes.primarySidebarVisible;
  const sidebarInPortrait =
    primarySidebarPinned ||
    (baseLayout.variant === "medium" ? overlaySidebar.visible : isWorkspaceListPath(pathname));
  const sidebarByOrientation = useMemo(
    () =>
      sidebarOverRotates ? { landscape: sidebarInLandscape, portrait: sidebarInPortrait } : null,
    [sidebarInLandscape, sidebarInPortrait, sidebarOverRotates],
  );

  const actions = useStableActions({
    startNewTask: handleStartNewTask,
    selectDetail: handleSelectDetail,
    registerWorkspaceInspector,
    setPrimarySidebarSearchQuery,
    showInspector,
    toggleAuxiliaryPane,
    togglePrimarySidebar,
    revealPrimarySidebar,
    setPrimarySidebarVisible,
    openWorkspaceTab,
    setAuxiliaryPaneWidth: setInspectorWidth,
    setNativeInspectorWidth: (width: number) =>
      setNativeInspectorWidthFraction(inspectorWidthFor(width / viewportWidth) / viewportWidth),
  });
  const contextValue = useMemo(
    () => ({ ...actions, layout, nativeInspectorWidth, workspacePageWidth }),
    [actions, layout, nativeInspectorWidth, workspacePageWidth],
  );
  const sidebarToggleable = layout.usesSplitView && !primarySidebarPinned && !workspacePage;
  const paneState = useMemo(
    () => ({
      panes,
      fileInspector,
      primarySidebarSearchQuery,
      sidebarToggleable,
      sidebarByOrientation,
    }),
    [panes, fileInspector, primarySidebarSearchQuery, sidebarToggleable, sidebarByOrientation],
  );

  const inspectorSheet = (
    <WorkspaceInspectorSheet
      open={inspectorSheetOpen}
      onClose={dismissInspectorSheet}
      content={workspaceInspector?.content}
    />
  );
  if (nativeWorkspace) {
    return (
      <HomeListOptionsProvider
        projectGroupingMode={projectGroupingMode}
        savedFilters={props.savedThreadListFilters}
      >
        <AdaptiveWorkspaceContext value={contextValue}>
          <WorkspacePaneStateContext value={paneState}>
            <NativeWorkspaceInspectorContext
              value={{
                // Without a column the sheet shows it; the hidden native column must not mount it too.
                content: fileInspector.supported ? workspaceInspector?.content : undefined,
                visible: inspectorColumnTargetWidth > 0,
              }}
            >
              {props.children}
              {inspectorSheet}
            </NativeWorkspaceInspectorContext>
          </WorkspacePaneStateContext>
        </AdaptiveWorkspaceContext>
      </HomeListOptionsProvider>
    );
  }
  const renderColumns = (children: ReactNode, sidebar?: ReactNode) => (
    <View
      testID="adaptive-workspace-layout"
      className={Platform.OS === "android" ? "flex-1 flex-row bg-header" : "flex-1 flex-row"}
    >
      <AndroidHingeObserver onChange={handleHingeChange} />
      {shouldRenderNavigationRail ? (
        <Animated.View className="shrink self-stretch" style={railAnimatedStyle} />
      ) : null}
      {shouldRenderPrimarySidebar && layout.listPaneWidth !== null ? (
        <Animated.View
          className="self-stretch overflow-hidden android:shrink"
          accessibilityElementsHidden={workspacePage || !panes.primarySidebarVisible}
          collapsable={false}
          importantForAccessibility={
            !workspacePage && panes.primarySidebarVisible ? "auto" : "no-hide-descendants"
          }
          pointerEvents={!workspacePage && panes.primarySidebarVisible ? "auto" : "none"}
          // Under a workspace page the sidebar leaves the row but keeps its size, so its
          // lists never lay out at zero size and are ready, unchanged, on the way back. The
          // content pane, laid out after it, covers it, in the same mount as the page.
          style={[
            workspacePage ? { position: "absolute", top: 0, bottom: 0, left: 0 } : null,
            sidebarFloats
              ? { position: "absolute", top: 0, bottom: 0, zIndex: 2, elevation: 8 }
              : null,
            floatingSidebarAnimatedStyle,
            sidebarAnimatedStyle,
          ]}
        >
          <Animated.View className="flex-1" style={listPaneAnimatedStyle}>
            <PaneContext value="sidebar">
              <RenderErrorBoundary
                renderFallback={(fallback) => (
                  <RenderFailureView
                    {...fallback}
                    title={gt("The sidebar couldn't be displayed")}
                    exit={{ label: gt("Open settings"), onPress: handleOpenSettings }}
                  />
                )}
              >
                {/* Without a sidebar route (iPadOS before 26) the columns draw the thread list. */}
                {sidebar ?? <WorkspaceThreadSidebar />}
              </RenderErrorBoundary>
            </PaneContext>
            {/* Keep the pill under the content throughout the sidebar's clipping animation. */}
            {floatingTabsEnabled && !workspacePage ? (
              <FloatingWorkspaceTabs
                paneWidth={layout.listPaneWidth}
                onNewThread={handleStartNewTask}
                onSelect={revealPrimarySidebar}
              />
            ) : null}
          </Animated.View>
        </Animated.View>
      ) : null}
      <Animated.View
        className={
          Platform.OS === "android"
            ? "max-w-full shrink-0 overflow-hidden bg-header"
            : "flex-1 overflow-hidden bg-screen"
        }
        style={Platform.OS === "android" ? androidContentSlotStyle : undefined}
        collapsable={false}
        importantForAccessibility={floatingSidebarOpen ? "no-hide-descendants" : "auto"}
        accessibilityElementsHidden={floatingSidebarOpen}
      >
        <Animated.View collapsable={false} className="flex-1" style={contentNavigatorStyle}>
          <WorkspaceContentWidthContext
            value={layout.usesSplitView && Platform.OS !== "android" ? renderedContentWidth : null}
          >
            <WorkspaceSettledContentWidthContext
              value={
                Platform.OS === "android" && layout.usesSplitView && !resizingInspector
                  ? contentTargetWidth
                  : null
              }
            >
              {/* Compact Settings keeps the bottom navigation under all of its pages. */}
              <SafeAreaInsetsContext
                value={
                  floatingTabsEnabled &&
                  (compactAndroidSettings || (layout.usesSplitView && workspacePage))
                    ? {
                        ...safeAreaInsets,
                        bottom:
                          safeAreaInsets.bottom +
                          FLOATING_TABS.bottom +
                          FLOATING_TABS.edge +
                          floatingTabs.height,
                      }
                    : compactAndroidSettings
                      ? { ...safeAreaInsets, bottom: 0 }
                      : safeAreaInsets
                }
              >
                <View className="flex-1">
                  <PaneContext value="content">
                    <SettingsWorkspaceLayout>{children}</SettingsWorkspaceLayout>
                  </PaneContext>
                </View>
              </SafeAreaInsetsContext>
              {floatingTabsEnabled &&
              (compactAndroidSettings || (layout.usesSplitView && workspacePage)) ? (
                <FloatingWorkspaceTabs
                  paneWidth={layout.usesSplitView ? (layout.listPaneWidth ?? undefined) : undefined}
                  fillWidth={compactAndroidSettings}
                  onNewThread={handleStartNewTask}
                />
              ) : compactAndroidSettings ? (
                <AndroidWorkspaceNavigation onNewThread={handleStartNewTask} />
              ) : null}
            </WorkspaceSettledContentWidthContext>
          </WorkspaceContentWidthContext>
        </Animated.View>
      </Animated.View>
      {sidebarFloats ? (
        <Animated.View
          className="absolute inset-0 bg-black"
          pointerEvents={floatingSidebarOpen ? "auto" : "none"}
          style={[{ zIndex: 1 }, scrimAnimatedStyle]}
        >
          <Pressable
            accessibilityLabel={gt("Hide sidebar")}
            className="flex-1"
            onPress={() => setPrimarySidebarVisible(false)}
          />
        </Animated.View>
      ) : null}
      <PaneContext value="inspector">
        <WorkspaceInspectorPane
          renderedInspectorWidth={renderedInspectorWidth}
          settledInspectorWidth={settledInspectorWidth}
          workspaceWidth={width}
          inspectorDragWidth={inspectorDragWidth}
          active={workspaceInspector?.active ?? false}
          panes={panes}
          content={workspaceInspector?.content}
          onResizeEnd={setInspectorWidth}
          onClose={() => setFileInspectorPreferredVisible(false)}
          onClosed={handleWorkspaceInspectorClosed}
        />
      </PaneContext>
      {inspectorSheet}
      {carousel === "inspector" ? (
        <WorkspacePeekEdge
          key="leading"
          accessibilityLabel={gt("Show chats")}
          edge="leading"
          offset={navigationRailWidth}
          onPress={() => setCarouselFocus("sidebar")}
        />
      ) : carousel === "sidebar" ? (
        <WorkspacePeekEdge
          key="trailing"
          accessibilityLabel={gt("Show detail pane")}
          edge="trailing"
          offset={0}
          onPress={() => setCarouselFocus("inspector")}
        />
      ) : null}
      {shouldRenderNavigationRail && navigationRailWidth > 0 ? (
        // Its trailing inset clips the old rail as soon as Android fits the workspace to a cover display.
        <View
          className="absolute inset-y-0 left-0 overflow-hidden"
          style={[
            railOverlay
              ? { right: 0 }
              : { right: viewportWidth - navigationRailWidth, maxWidth: navigationRailWidth },
            sidebarFloats ? { zIndex: 3, elevation: 8 } : null,
          ]}
        >
          <AndroidWorkspaceNavigation
            onNewThread={handleStartNewTask}
            rail
            onSelect={revealPrimarySidebar}
            onOverlayChange={setRailOverlay}
          />
        </View>
      ) : null}
    </View>
  );

  return (
    <HomeListOptionsProvider
      projectGroupingMode={projectGroupingMode}
      savedFilters={props.savedThreadListFilters}
    >
      <AdaptiveWorkspaceContext value={contextValue}>
        <WorkspacePaneStateContext value={paneState}>
          <WindowHingeContext value={windowHinge}>
            {usesPresentationHost ? (
              <WorkspaceColumnsRendererContext value={renderColumns}>
                {props.children}
              </WorkspaceColumnsRendererContext>
            ) : (
              renderColumns(props.children)
            )}
          </WindowHingeContext>
        </WorkspacePaneStateContext>
      </AdaptiveWorkspaceContext>
    </HomeListOptionsProvider>
  );
}
