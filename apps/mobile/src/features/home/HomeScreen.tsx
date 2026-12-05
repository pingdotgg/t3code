import { useGT, useMessages } from "gt-react-native";

import { useContentTopInset } from "../../components/ui/useBarInset";
import { usePaneRole } from "../../components/ui/Pane";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useActiveNewTask } from "../../state/active-new-task";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import type { ThreadMoveDestination } from "../threads/threadOrder";
import type { LegendListRef } from "@legendapp/list/react-native";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import { THREAD_LIST_ROW_LAYOUT } from "../threads/threadListAnimations";
import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import { type EnvironmentId, type SidebarProjectGroupingMode } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import {
  Platform,
  ScrollView,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
  type ScrollViewProps,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { NativeScrollViewMarker as ScrollViewMarker } from "../../native/NativeScrollViewMarker";
import { GestureDetector, useNativeGesture } from "react-native-gesture-handler";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { cn } from "../../lib/cn";
import {
  ANDROID_READING_MAX_WIDTH,
  deriveCenteredContentHorizontalPadding,
} from "../../lib/layout";
import { EmptyState } from "../../components/ui/EmptyState";
import { FloatingActionButton } from "../../components/ui/FloatingActionButton";
import type { WorkspaceEnvironment, WorkspaceState } from "../../state/workspaceModel";
import type { SavedRemoteConnection } from "../../lib/connection";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { nativeHeaderScrollEdgeEffects } from "../../native/scrollEdgeEffects";
import {
  useNativeColumnLayoutMetrics,
  useNativeLayoutMetrics,
} from "../../native/native-layout-metrics";
import { useWorkspaceListEmptyTopInset } from "../layout/workspace/workspace-list-insets";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import { requestThreadMessageJump } from "../threads/threadMessageJump";
import { useThreadListSearchMatches } from "../threads/useThreadListSearchMatches";
import { useThreadListV2, useThreadListV2SnoozePresets } from "../threads/useThreadListV2";
import { useSidebarRowThreadKey } from "../threads/useSidebarRowThreadKey";
import { useThreadListNow } from "../threads/use-thread-list-now";
import { useSearchScrollRestoration } from "../layout/workspace/useSearchScrollRestoration";
import { useThreadJumpShortcuts } from "../keyboard/threadKeyboardShortcuts";
import { usePendingThreadOrder } from "../../state/thread-order";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { threadRowPermissionsAtom } from "../../state/thread-row-permissions-atom";
import {
  DEFAULT_THREAD_ROW_PERMISSIONS,
  type ThreadRowPermissions,
} from "../../state/thread-row-permissions";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { showMoreOlderSettled } from "../../state/olderSettledShelf";
import { useThreadRowLayout } from "../threads/thread-row-layout";
import {
  ThreadListV2PendingRow,
  ThreadListV2Row,
  ThreadListV2SettledShelfHeader,
  ThreadListV2ShowMoreRow,
  ThreadListV2SnoozedShelfHeader,
  ThreadListV2WorkingShelfHeader,
} from "../threads/thread-list-v2-items";
import { useThreadRowProviderInstanceResolver } from "../threads/thread-provider-instance";
import { useOpenThreadPullRequests } from "../threads/use-open-thread-pull-requests";
import type { ThreadPrPresentation } from "../../state/thread-pr-presentation";
import { ThreadPrDemandProvider } from "../../state/thread-pr-demand";
import {
  isThreadListV2ListItem,
  threadListV2ListItemsAreEqual,
  THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  type ThreadListV2ListItem,
} from "../threads/threadListV2";
import {
  insertThreadListShelfSpacer,
  ThreadListV2ShelfSpacer,
  useThreadListShelfAnchor,
  type ThreadListV2ShelfSpacerItem,
} from "../threads/thread-list-shelf-anchor";
import { useThreadListV2ShelfPreferences } from "../threads/use-thread-list-v2-shelf-preferences";
import type { HomeListFilterMenuEnvironment } from "./home-list-filter-menu";
import {
  buildHomeProjectScopes,
  homeProjectIconFallbacksByKey,
  findHomeProjectScope,
  type HomeProjectScope,
  type HomeProjectSortOrder,
  sortHomeProjectScopes,
} from "./homeThreadList";
import { perfProbe } from "../development/perf-probe-hooks";
import {
  flushBootSnapshotSync,
  readBootSnapshotSync,
  updateBootSnapshot,
} from "../../persistence/boot-snapshot";
import { shellCachesReadAtom } from "../../state/shell";
import {
  applyBootFirstScreenShelfCounts,
  captureHomeFirstScreenSnapshot,
  homeFirstScreenFilterKey,
  homeFirstScreenSignature,
  shouldSkipHomeBootSnapshotCapture,
  type HydratedHomeBootFirstScreen,
} from "./home-boot-snapshot";
import {
  HomeFirstPaintReadyContext,
  markHomeFirstPaintReady,
  useHomeFirstPaintReady,
} from "./home-first-paint-gate";
import { createSwipeRowActivation } from "./swipe-row-activation";
import { SwipeableScrollGateProvider, useSwipeableScrollGate } from "./thread-swipe-actions";
import { FabTopContext, useFabScroll } from "./FabScrollContext";
import { useAndroidFloatingTabs } from "../settings/appearance/AppearancePreferencesProvider";
import {
  holdLaunchSplashForHomeRows,
  markLaunchSplashHomeBootSnapshotRowsRendered,
  settleLaunchSplashHomeRows,
  usePostSplashReady,
} from "./home-launch-splash";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { ThreadListFilters } from "./ThreadListFilters";
import { deriveHomeEmptyState } from "./home-empty-state";

interface HomeScreenProps {
  /** Whether this list is the one on screen; see `useHomeRouteVisible`. */
  readonly visible: boolean;
  /** How far above the bottom the list must end to stay clear of the notice pill. */
  readonly noticeClearance: number;
  readonly bootFirstScreen?: HydratedHomeBootFirstScreen | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly catalogState: WorkspaceState;
  readonly savedConnectionsById: Readonly<Record<string, SavedRemoteConnection>>;
  readonly environments: ReadonlyArray<
    HomeListFilterMenuEnvironment & Pick<WorkspaceEnvironment, "connectionState">
  >;
  readonly searchQuery: string;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly projectSortOrder: HomeProjectSortOrder;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
  readonly projectScopes?: ReadonlyArray<HomeProjectScope>;
  readonly projectFilterOptions?: ReadonlyArray<{ readonly key: string; readonly label: string }>;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
  readonly onProjectChange: (projectKey: string | null) => void;
  readonly onAddConnection: () => void;
  readonly onOpenSettings: () => void;
  readonly onStartNewTask: () => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onArchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly onDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly onSettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSnoozeThread: (
    thread: EnvironmentThreadShell,
    snoozedUntil: string,
  ) => Promise<boolean>;
  readonly onUnsnoozeThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onUnsettleThread: (thread: EnvironmentThreadShell) => void;
  readonly onPinThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onUnpinThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSetThreadAutoSettle: (
    thread: EnvironmentThreadShell,
    enabled: boolean,
  ) => Promise<boolean>;
  readonly onMoveThread: (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
  ) => Promise<boolean>;
  readonly onRenameThread: (thread: EnvironmentThreadShell) => void;
  readonly onRegenerateThreadTitle: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSelectPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
}

const ESTIMATED_THREAD_LIST_V2_ROW_HEIGHT = 72;
const THREAD_LIST_V2_INITIAL_DRAW_DISTANCE = 150;

type HomeListItem = ThreadListV2ListItem | ThreadListV2ShelfSpacerItem;
// Rows away from the viewport skip their swipe actions (see
// swipe-row-activation), so render further ahead: a fast fling then reaches
// rows that are already built instead of rows still being rebuilt.
const THREAD_LIST_V2_DRAW_DISTANCE = 1_000;
const FIRST_PAINT_SAFETY_TIMEOUT_MS = 2_000;
const LAYOUT_ANIMATIONS_IDLE_SETTLE_MS = 750;
const EMPTY_ENVIRONMENT_LABELS: ReadonlyMap<string, string | null> = new Map();
const EMPTY_SNOOZE_PRESETS: ReadonlyMap<EnvironmentId, undefined> = new Map();
const EMPTY_THREAD_LIST_V2_ITEMS: ReadonlyArray<ThreadListV2ListItem> = [];
const EMPTY_ROW_PERMISSIONS: ReadonlyMap<EnvironmentId, ThreadRowPermissions> = new Map();
const EMPTY_ROW_PERMISSIONS_ATOM = Atom.make<ReadonlyMap<EnvironmentId, ThreadRowPermissions>>(
  EMPTY_ROW_PERMISSIONS,
).pipe(Atom.keepAlive);

function HomeTopContentSpacer() {
  return <View className="h-4" />;
}

function HomeScrollView(props: ComponentProps<typeof ScrollView>) {
  const primaryColumn = use(NativePrimaryColumnContext);
  const sidebarSurface = usePaneRole() === "sidebar" && primaryColumn !== null;
  if (Platform.OS !== "ios") return <ScrollView {...props} />;

  // Register the scroll view explicitly; layout and header siblings hide it from UIKit.
  return (
    <ScrollViewMarker
      style={{ flex: 1 }}
      scrollEdgeEffects={{
        ...nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version),
        top: Number.parseInt(String(Platform.Version), 10) >= 27 ? "automatic" : "soft",
      }}
    >
      <ScrollView
        {...props}
        // UIKit's scroll-edge material needs the scroll view's own surface color.
        className={cn(props.className, sidebarSurface ? "bg-drawer" : "bg-screen")}
      />
    </ScrollViewMarker>
  );
}

function renderHomeScrollView(props: ScrollViewProps) {
  // The list passes its content and ref in these props; keep the marker inside the real ScrollView.
  return <HomeScrollView {...props} />;
}

export function HomeScreen(props: HomeScreenProps) {
  const gt = useGT();
  const rowLayout = useThreadRowLayout();
  const m = useMessages();
  const usesNativeWorkspaceColumns = useNativeWorkspaceColumnsSupported();
  const workspace = useWorkspaceTabControls();
  const threadsTab = useWorkspaceTabsSelector((state) => state.tabs.threads);
  const [initialScrollOffset] = useState(() => workspace?.getScrollOffset("threads") ?? 0);
  const primaryColumn = use(NativePrimaryColumnContext);
  const sidebarSurface = usePaneRole() === "sidebar" && primaryColumn !== null;
  const contentBackground = sidebarSurface ? "bg-drawer" : "bg-screen";
  const containerClassName = cn(
    "flex-1",
    Platform.OS === "android" ? "bg-header" : contentBackground,
  );
  const columnMetrics = useNativeColumnLayoutMetrics();
  const activeNewTask = useActiveNewTask();
  const sidebarRowThreadKey = useSidebarRowThreadKey(primaryColumn?.selectedThreadKey ?? null);
  const selectedThreadKey = activeNewTask ? null : sidebarRowThreadKey;
  const fullSwipeWidth = primaryColumn && columnMetrics ? columnMetrics.width - 20 : undefined;
  const queuedThreadKeys = useQueuedThreadKeys();
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);
  const homeScrollGesture = useNativeGesture();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const emptyTopInset = useWorkspaceListEmptyTopInset();
  const fabTop = use(FabTopContext);
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const screenMetrics = useNativeLayoutMetrics();
  const contentSideInsets = usesNativeWorkspaceColumns
    ? (columnMetrics ?? screenMetrics)?.safeArea
    : undefined;
  // Wide Android lists need reading-width gutters to clear edges and camera cutouts.
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const firstPaintReady = useHomeFirstPaintReady();
  const androidListGutter =
    Platform.OS === "android"
      ? deriveCenteredContentHorizontalPadding({
          viewportWidth: windowWidth,
          maxContentWidth: ANDROID_READING_MAX_WIDTH,
          minimumPadding: 0,
        })
      : 0;
  const iosBottomClearance = Math.max(
    columnMetrics?.safeArea.bottom ?? insets.bottom,
    24,
    workspace?.bottomClearance ?? 0,
  );
  const searchEnvironmentIds =
    props.selectedEnvironmentId === null
      ? props.environments
          .filter((environment) => environment.connectionState === "connected")
          .map((environment) => environment.environmentId)
      : props.environments.some(
            (environment) =>
              environment.environmentId === props.selectedEnvironmentId &&
              environment.connectionState === "connected",
          )
        ? [props.selectedEnvironmentId]
        : [];
  const handleSwipeableWillOpen = (methods: SwipeableMethods) => {
    if (openSwipeableRef.current !== methods) {
      openSwipeableRef.current?.close();
      openSwipeableRef.current = methods;
    }
  };

  const handleSwipeableClose = (methods: SwipeableMethods) => {
    if (openSwipeableRef.current === methods) {
      openSwipeableRef.current = null;
    }
  };

  const handleScrollBeginDrag = () => {
    openSwipeableRef.current?.close();
  };
  const openThreadPullRequests = useOpenThreadPullRequests();
  const handleOpenThreadPullRequests = (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => {
    openSwipeableRef.current?.close();
    openThreadPullRequests(thread, pr);
  };
  const onFabScroll = useFabScroll();
  const listRef = useRef<LegendListRef>(null);
  const searchMode = threadsTab?.searchMode;
  const restoredOffset = threadsTab?.scrollOffset;
  useSearchScrollRestoration(searchMode, () => {
    if (restoredOffset === undefined) return;
    void listRef.current?.scrollToOffset({
      offset: restoredOffset - contentTopInset,
      animated: false,
    });
  });
  const [swipeRowActivation] = useState(createSwipeRowActivation);
  const activateVisibleRows = useCallback(
    (rows: ReadonlyArray<HomeListItem>) => {
      const state = listRef.current?.getState();
      if (state === undefined || !(state.end >= 0)) return;
      swipeRowActivation.activate(
        rows.slice(Math.max(0, state.start - 2), state.end + 3).map((row) => row.key),
      );
    },
    [swipeRowActivation],
  );
  // Status-bar, accessibility and programmatic scrolls bypass the gate; activate visible rows after settling.
  const activationTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears any pending scroll-settle swipe-row activation timer on unmount
  useEffect(
    () => () => {
      clearTimeout(activationTimerRef.current);
    },
    [],
  );
  const handleListScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    onFabScroll?.(event);
    if (workspace)
      workspace.recordScrollOffset(
        "threads",
        Math.max(0, event.nativeEvent.contentOffset.y + contentTopInset),
      );
    clearTimeout(activationTimerRef.current);
    activationTimerRef.current = setTimeout(
      () => activateVisibleRows(listRef.current?.getState().data ?? []),
      200,
    );
  };
  const trackListTouches = (event: GestureResponderEvent, started: boolean) => {
    const { changedTouches, touches } = event.nativeEvent;
    swipeRowActivation.trackTouches(
      started ? changedTouches.map((touch) => String(touch.identifier)) : [],
      touches.map((touch) => String(touch.identifier)),
    );
  };
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScroll: handleListScroll,
    onScrollBeginDrag: handleScrollBeginDrag,
  });

  const {
    projects,
    selectedEnvironmentId,
    projectGroupingMode,
    projectScopes: providedProjectScopes,
    projectFilterOptions: providedProjectFilterOptions,
  } = props;
  const computedProjectScopes = useMemo(
    () =>
      providedProjectScopes !== undefined
        ? providedProjectScopes
        : buildHomeProjectScopes(
            {
              projects,
              environmentId: selectedEnvironmentId,
              projectGroupingMode,
            },
            m,
          ),
    [providedProjectScopes, projects, selectedEnvironmentId, projectGroupingMode, m],
  );
  const projectScopes = providedProjectScopes ?? computedProjectScopes;
  const projectFilterOptions = useMemo(
    () =>
      providedProjectFilterOptions !== undefined
        ? providedProjectFilterOptions
        : pickableProjectGroups(
            firstPaintReady
              ? sortHomeProjectScopes({
                  scopes: projectScopes,
                  threads: props.threads,
                  pendingTasks: [],
                  projectSortOrder: "updated_at",
                })
              : projectScopes,
          ).map((scope) => ({
            key: scope.key,
            label: scope.title,
          })),
    [firstPaintReady, providedProjectFilterOptions, projectScopes, props.threads],
  );
  const projectIconFallbacksByKey = useMemo(
    () => homeProjectIconFallbacksByKey(projectScopes),
    [projectScopes],
  );
  const hasSearchQuery = props.searchQuery.trim().length > 0;
  const projectByKey = useMemo(() => {
    const map = new Map<string, EnvironmentProject>();
    for (const project of projects) {
      map.set(scopedProjectKey(project.environmentId, project.id), project);
    }
    return map;
  }, [projects]);
  const multiEnvironmentLabelKey = (() => {
    const entries = Object.entries(props.savedConnectionsById);
    if (entries.length <= 1) return "";
    return entries
      .map(([id, connection]) => `${id}\u0000${connection.environmentLabel ?? ""}`)
      .sort()
      .join("\u0001");
  })();
  const environmentLabelById = useMemo(() => {
    if (multiEnvironmentLabelKey === "") return EMPTY_ENVIRONMENT_LABELS;
    const map = new Map<string, string | null>();
    for (const pair of multiEnvironmentLabelKey.split("\u0001")) {
      const separator = pair.indexOf("\u0000");
      if (separator === -1) continue;
      const id = pair.slice(0, separator);
      const label = pair.slice(separator + 1);
      map.set(id, label.length > 0 ? label : null);
    }
    return map;
  }, [multiEnvironmentLabelKey]);

  const v2ProjectScopeKey = props.selectedProjectKey;
  // An archived project's filter reads as all projects, matching the filter menu.
  const v2ScopedProjectGroup = findHomeProjectScope(
    pickableProjectGroups(projectScopes),
    v2ProjectScopeKey,
  );
  const {
    search: threadSearch,
    searchMatches: threadSearchMatchByKey,
    projectTitleByKey: searchProjectTitleByKey,
    environmentLabelById: searchEnvironmentLabelById,
  } = useThreadListSearchMatches({
    threads: props.threads,
    projects: props.projects,
    savedConnectionsById: props.savedConnectionsById,
    environmentIds: searchEnvironmentIds,
    projectRefs: v2ScopedProjectGroup?.projectRefs ?? null,
    query: props.searchQuery,
  });
  const handleSettleThread = props.onSettleThread;
  const handleSnoozeThread = props.onSnoozeThread;
  const handleUnsnoozeThread = props.onUnsnoozeThread;
  const handlePinThread = props.onPinThread;
  const handleMoveThread = props.onMoveThread;
  const handleUnpinThread = props.onUnpinThread;
  const handleSetThreadAutoSettle = props.onSetThreadAutoSettle;
  const handleRegenerateThreadTitle = props.onRegenerateThreadTitle;
  const handleRenameThread = props.onRenameThread;
  const handleDeleteThread = props.onDeleteThread;
  const handleUnsettleThread = props.onUnsettleThread;
  const [settledVisibleCount, setSettledVisibleCount] = useState(
    THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  );
  const settledResetKey = `${props.selectedEnvironmentId ?? "all"}:${v2ProjectScopeKey ?? "all"}:${props.searchQuery.trim()}`;
  const [lastSettledResetKey, setLastSettledResetKey] = useState(settledResetKey);
  if (lastSettledResetKey !== settledResetKey) {
    setLastSettledResetKey(settledResetKey);
    setSettledVisibleCount(THREAD_LIST_V2_SETTLED_INITIAL_COUNT);
  }
  const showMoreSettled = () =>
    setSettledVisibleCount((count) => count + THREAD_LIST_V2_SETTLED_PAGE_COUNT);
  const {
    loaded: shelfPreferencesLoaded,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
  } = useThreadListV2ShelfPreferences();
  const now = useThreadListNow(props.threads);
  const shellCachesRead = useAtomValue(shellCachesReadAtom);
  const postSplashReady = usePostSplashReady();
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const rowPermissionsByEnvironmentId = useAtomValue(
    firstPaintReady ? threadRowPermissionsAtom : EMPTY_ROW_PERMISSIONS_ATOM,
  );
  const {
    providersByEnvironmentId,
    machineByEnvironmentId,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    snoozePresetsByEnvironmentId,
    pinningEnvironmentIds,
    autoSettleOptOutEnvironmentIds,
    pinReorderEnvironmentIds,
    activeReorderEnvironmentIds,
    titleRegenerationEnvironmentIds,
  } = listEnvironments;
  const effectiveSettlementEnvironmentIds =
    props.bootFirstScreen && settlementEnvironmentIds.size === 0
      ? props.bootFirstScreen.settlementEnvironmentIds
      : settlementEnvironmentIds;
  // The boot snapshot saves one set for both: the environments whose config had loaded.
  const effectiveSnoozeEnvironmentIds =
    props.bootFirstScreen && snoozeEnvironmentIds.size === 0
      ? props.bootFirstScreen.settlementEnvironmentIds
      : snoozeEnvironmentIds;
  const { locale: snoozeMenuLocale, presetsByEnvironment: resolvedSnoozePresets } =
    useThreadListV2SnoozePresets(
      firstPaintReady ? snoozePresetsByEnvironmentId : EMPTY_SNOOZE_PRESETS,
      now,
    );
  const resolveProviderInstance = useThreadRowProviderInstanceResolver(providersByEnvironmentId);
  const pendingOrder = usePendingThreadOrder();
  const {
    layout: threadListV2Layout,
    items: rawThreadListV2Items,
    contentOnlyThreadKeys,
    olderSettledShelf,
  } = useThreadListV2({
    threads: props.threads,
    pendingTasks: props.pendingTasks,
    environmentId: props.selectedEnvironmentId,
    projectRefs: v2ScopedProjectGroup === null ? null : v2ScopedProjectGroup.projectRefs,
    searchQuery: props.searchQuery,
    searchMatches: threadSearchMatchByKey,
    projectTitleByKey: searchProjectTitleByKey,
    ...(searchEnvironmentLabelById === undefined
      ? {}
      : { environmentLabelById: searchEnvironmentLabelById }),
    settlementEnvironmentIds: effectiveSettlementEnvironmentIds,
    snoozeEnvironmentIds: effectiveSnoozeEnvironmentIds,
    pinReorderEnvironmentIds,
    activeReorderEnvironmentIds,
    queuedThreadKeys,
    settledLimit: settledVisibleCount,
    now,
    pendingOrder,
    shelfPreferencesLoaded,
    workingShelfEnabled,
    workingShelfExpanded,
    snoozedShelfExpanded,
    settledShelfExpanded,
    selectedThreadKey,
    deferSecondaryWork: !firstPaintReady,
  });
  const bootFirstScreenShelfCounts = props.bootFirstScreen?.shelfCounts;
  const threadListV2Items = useMemo(
    () =>
      bootFirstScreenShelfCounts
        ? applyBootFirstScreenShelfCounts(rawThreadListV2Items, bootFirstScreenShelfCounts, {
            workingShelfEnabled,
            workingShelfExpanded,
            snoozedShelfExpanded,
            settledShelfExpanded,
          })
        : rawThreadListV2Items,
    [
      bootFirstScreenShelfCounts,
      rawThreadListV2Items,
      settledShelfExpanded,
      snoozedShelfExpanded,
      workingShelfEnabled,
      workingShelfExpanded,
    ],
  );
  // Called as `props.onSelectThread(...)`, the compiler would cache this handler on the whole
  // props object, which is new on every render of Home's parent.
  const { onSelectThread } = props;
  // A row listed for a message match opens the thread at that message, by
  // tap or by shortcut.
  const selectThread = (thread: EnvironmentThreadShell) => {
    const key = threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id });
    const messageId = contentOnlyThreadKeys.has(key)
      ? threadSearchMatchByKey.get(key)?.messageId
      : undefined;
    if (messageId) {
      requestThreadMessageJump(scopedThreadKey(thread.environmentId, thread.id), messageId);
    }
    onSelectThread(thread);
  };
  const homeListItems = insertThreadListShelfSpacer(threadListV2Items);
  const hasAnyThreads =
    threadListV2Items.length > 0 ||
    props.pendingTasks.length > 0 ||
    threadListV2Layout.settledCount > 0 ||
    props.threads.some((thread) => thread.archivedAt === null);
  const listPaddingBottom = Math.max(
    props.noticeClearance,
    Platform.OS === "ios"
      ? iosBottomClearance
      : floatingTabsEnabled && workspace
        ? workspace.bottomClearance
        : Math.max(insets.bottom, 16, (fabTop ?? 0) + 12),
  );
  const shelfAnchor = useThreadListShelfAnchor({
    listRef,
    listMounted: hasAnyThreads && (Platform.OS !== "android" || threadListV2Items.length > 0),
    estimatedItemSize: ESTIMATED_THREAD_LIST_V2_ROW_HEIGHT,
    nativeTopInset: Platform.OS === "ios" ? contentTopInset : 0,
    paddingBottom: listPaddingBottom,
    hasShelves: homeListItems !== threadListV2Items,
  });
  useThreadJumpShortcuts(
    firstPaintReady ? threadListV2Items : EMPTY_THREAD_LIST_V2_ITEMS,
    selectThread,
    props.onSelectPendingTask,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the list's visible range after commit to enable swipe gestures on visible rows once interactive
  useEffect(() => {
    if (firstPaintReady && swipeEnabled) activateVisibleRows(homeListItems);
  }, [activateVisibleRows, firstPaintReady, homeListItems, swipeEnabled]);

  const effectiveRowPermissionsByEnvironmentId = firstPaintReady
    ? rowPermissionsByEnvironmentId
    : EMPTY_ROW_PERMISSIONS;

  const homeItemsAreEqual = (previous: HomeListItem, item: HomeListItem): boolean => {
    if (previous.type === "v2-shelf-spacer" && item.type === "v2-shelf-spacer") {
      return true;
    }
    if (isThreadListV2ListItem(previous) && isThreadListV2ListItem(item)) {
      return threadListV2ListItemsAreEqual(previous, item);
    }
    return false;
  };

  const renderV2Item = ({ item }: { readonly item: HomeListItem }) => {
    if (item.type === "v2-shelf-spacer") {
      return <ThreadListV2ShelfSpacer store={shelfAnchor.store} />;
    }
    if (item.type === "v2-pending") {
      const pendingScopeKey = scopedProjectKey(
        item.pendingTask.environmentId,
        item.pendingTask.projectId,
      );
      return (
        <ThreadListV2PendingRow
          pane={sidebarSurface ? "sidebar" : "screen"}
          pendingTask={item.pendingTask}
          selected={
            activeNewTask?.pendingKey === item.pendingTask.key ||
            (item.pendingTask.kind === "pending" &&
              scopedThreadKey(item.pendingTask.environmentId, item.pendingTask.message.threadId) ===
                selectedThreadKey)
          }
          project={projectByKey.get(pendingScopeKey) ?? null}
          projectIconFallbacks={projectIconFallbacksByKey.get(pendingScopeKey)}
          environmentLabel={environmentLabelById.get(item.pendingTask.environmentId) ?? null}
          environmentMachine={machineByEnvironmentId.get(item.pendingTask.environmentId)}
          showPendingDivider={item.showPendingDivider}
          showTrailingDivider={item.showTrailingDivider}
          onSelectPendingTask={props.onSelectPendingTask}
          onDeletePendingTask={props.onDeletePendingTask}
          fullSwipeWidth={fullSwipeWidth}
          onSwipeableClose={handleSwipeableClose}
          onSwipeableWillOpen={handleSwipeableWillOpen}
          activationKey={item.key}
          simultaneousSwipeGesture={homeScrollGesture}
        />
      );
    }
    if (item.type === "v2-working-shelf") {
      return (
        <ThreadListV2WorkingShelfHeader
          count={item.count}
          disabled={item.disabled}
          expanded={item.expanded}
          onToggle={toggleWorkingShelf}
          pane={sidebarSurface ? "sidebar" : "screen"}
        />
      );
    }
    if (item.type === "v2-snoozed-shelf") {
      return (
        <ThreadListV2SnoozedShelfHeader
          count={item.count}
          disabled={item.disabled}
          expanded={item.expanded}
          onToggle={toggleSnoozedShelf}
          pane={sidebarSurface ? "sidebar" : "screen"}
        />
      );
    }
    if (item.type === "v2-settled-shelf") {
      return (
        <ThreadListV2SettledShelfHeader
          count={item.count}
          disabled={item.disabled}
          expanded={item.expanded}
          onToggle={toggleSettledShelf}
          pane={sidebarSurface ? "sidebar" : "screen"}
        />
      );
    }
    const thread = item.item.thread;
    const rowPermissions =
      effectiveRowPermissionsByEnvironmentId.get(thread.environmentId) ??
      DEFAULT_THREAD_ROW_PERMISSIONS;
    return (
      <ThreadListV2Row
        rowLayout={rowLayout}
        pane={sidebarSurface ? "sidebar" : "screen"}
        selected={scopedThreadKey(thread.environmentId, thread.id) === selectedThreadKey}
        fullSwipeWidth={fullSwipeWidth}
        onNewThreadOnBranch={props.onNewThreadOnBranch}
        thread={thread}
        variant={item.item.variant}
        hasQueuedMessages={item.hasQueuedMessages}
        snoozed={item.item.snoozed}
        pinned={item.item.pinned}
        wokeAt={item.item.wokeAt}
        snoozePresetMinute={item.snoozePresetMinute}
        resolvedSnoozePresets={
          item.snoozePresetMinute === undefined
            ? undefined
            : resolvedSnoozePresets.get(thread.environmentId)
        }
        snoozeWakeLabelText={item.snoozeWakeLabelText}
        timeLabel={item.timeLabel}
        showTrailingDivider={item.showTrailingDivider}
        project={projectByKey.get(scopedProjectKey(thread.environmentId, thread.projectId)) ?? null}
        projectIconFallbacks={projectIconFallbacksByKey.get(
          scopedProjectKey(thread.environmentId, thread.projectId),
        )}
        providerInstance={resolveProviderInstance(thread)}
        providers={providersByEnvironmentId.get(thread.environmentId)}
        environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
        environmentMachine={machineByEnvironmentId.get(thread.environmentId)}
        searchMatch={
          // Only rows listed for their messages show one and open at it.
          contentOnlyThreadKeys.has(
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
          )
            ? threadSearchMatchByKey.get(
                threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
              )
            : undefined
        }
        searchQuery={threadSearch.query}
        onSelectThread={selectThread}
        onOpenThreadPullRequests={handleOpenThreadPullRequests}
        onDeleteThread={handleDeleteThread}
        onArchiveThread={props.onArchiveThread}
        onRenameThread={handleRenameThread}
        onRegenerateThreadTitle={handleRegenerateThreadTitle}
        titleRegenerationSupported={titleRegenerationEnvironmentIds.has(thread.environmentId)}
        canOperateThread={rowPermissions.canOperateThread}
        triageOnly={rowPermissions.triageOnly}
        canShareWithGuest={rowPermissions.canShareWithGuest}
        canMoveThreads={rowPermissions.canMoveThreads}
        settlementSupported={settlementEnvironmentIds.has(thread.environmentId)}
        onSettleThread={handleSettleThread}
        snoozeSupported={snoozeEnvironmentIds.has(thread.environmentId)}
        snoozePresets={snoozePresetsByEnvironmentId.get(thread.environmentId)}
        pinningSupported={pinningEnvironmentIds.has(thread.environmentId)}
        autoSettleOptOutSupported={autoSettleOptOutEnvironmentIds.has(thread.environmentId)}
        reorderSupported={
          item.item.pinned
            ? pinReorderEnvironmentIds.has(thread.environmentId)
            : !workingShelfEnabled && activeReorderEnvironmentIds.has(thread.environmentId)
        }
        canMoveUp={item.canMoveUp}
        canMoveDown={item.canMoveDown}
        onSnoozeThread={handleSnoozeThread}
        onUnsnoozeThread={handleUnsnoozeThread}
        onUnsettleThread={handleUnsettleThread}
        onPinThread={handlePinThread}
        onUnpinThread={handleUnpinThread}
        onSetThreadAutoSettle={handleSetThreadAutoSettle}
        onMoveThread={handleMoveThread}
        onSwipeableClose={handleSwipeableClose}
        onSwipeableWillOpen={handleSwipeableWillOpen}
        activationKey={item.key}
        simultaneousSwipeGesture={homeScrollGesture}
      />
    );
  };
  const v2KeyExtractor = (item: HomeListItem) => item.key;

  // extraData changes invalidate every visible row; keep all fields referentially stable across ticks.
  const v2ExtraData = useMemo(
    () => ({
      snoozeMenuLocale,
      activeNewTask,
      projectByKey,
      projectIconFallbacksByKey,
      listEnvironments,
      rowPermissionsByEnvironmentId: effectiveRowPermissionsByEnvironmentId,
      environmentLabelById,
      searchQuery: props.searchQuery,
      selectedThreadKey,
      threadSearchMatchByKey,
      workingShelfEnabled,
      rowLayout,
    }),
    [
      snoozeMenuLocale,
      activeNewTask,
      projectByKey,
      projectIconFallbacksByKey,
      listEnvironments,
      effectiveRowPermissionsByEnvironmentId,
      environmentLabelById,
      props.searchQuery,
      selectedThreadKey,
      threadSearchMatchByKey,
      workingShelfEnabled,
      rowLayout,
    ],
  );

  // A hidden list gets no layout, so it never reports its rows as laid out.
  const hasRowsToLayOut = props.visible && hasAnyThreads && threadListV2Items.length > 0;
  const usingBootFirstScreen = props.bootFirstScreen != null;
  const rowsCommittedMarkedRef = useRef(false);
  const rowsLoadedMarkedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the native launch splash, which is outside React, until the rows are gone or this list unmounts; a layout effect runs before the splash hides in this commit
  useLayoutEffect(() => {
    if (!hasRowsToLayOut) return undefined;
    if (!rowsCommittedMarkedRef.current) {
      rowsCommittedMarkedRef.current = true;
      perfProbe?.mark("home-rows-committed");
    }
    if (usingBootFirstScreen) {
      markLaunchSplashHomeBootSnapshotRowsRendered();
    }
    return holdLaunchSplashForHomeRows();
  }, [hasRowsToLayOut, usingBootFirstScreen]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- guarantees the post-first-paint gate opens even when the settled list is genuinely empty or onLoad does not fire
  useEffect(() => {
    if (firstPaintReady) return;
    if (!hasRowsToLayOut && shellCachesRead) {
      markHomeFirstPaintReady();
      return;
    }
    const timer = setTimeout(markHomeFirstPaintReady, FIRST_PAINT_SAFETY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [firstPaintReady, hasRowsToLayOut, shellCachesRead]);
  const [layoutAnimationsEnabled, setLayoutAnimationsEnabled] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- defers Reanimated itemLayoutAnimation until post-splash boot and shell hydration settle so UpdateLayoutAnimations/runOnUISync never runs mid-reopen
  useEffect(() => {
    if (layoutAnimationsEnabled || !postSplashReady || !firstPaintReady || !shellCachesRead) {
      return;
    }
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const scheduleTimeout = () => {
      timeoutId = setTimeout(() => {
        timeoutId = null;
        setLayoutAnimationsEnabled(true);
      }, LAYOUT_ANIMATIONS_IDLE_SETTLE_MS);
    };
    const frameId =
      typeof requestAnimationFrame === "function" ? requestAnimationFrame(scheduleTimeout) : null;
    if (frameId === null) scheduleTimeout();
    return () => {
      if (frameId !== null) cancelAnimationFrame(frameId);
      if (timeoutId !== null) clearTimeout(timeoutId);
    };
  }, [firstPaintReady, layoutAnimationsEnabled, postSplashReady, shellCachesRead]);
  const lastPersistedSnapshotSigRef = useRef<string | null>(null);
  const activeFilterKey = homeFirstScreenFilterKey(
    props.selectedEnvironmentId,
    props.selectedProjectKey,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the top-20 Home rows into the synchronous SQLite boot snapshot once first paint and shell caches settle
  useEffect(() => {
    if (!firstPaintReady || !shellCachesRead || usingBootFirstScreen || hasSearchQuery) return;
    const existingBootScreen = readBootSnapshotSync()?.homeFirstScreen;
    if (
      shouldSkipHomeBootSnapshotCapture({
        visible: props.visible,
        itemCount: threadListV2Items.length,
        isLoadingConnections: props.catalogState.isLoadingConnections,
        hasSyncingConnectedEnvironment: props.catalogState.hasSyncingConnectedEnvironment,
        hasConnections: props.catalogState.hasConnections,
        hasLoadedShellSnapshot: props.catalogState.hasLoadedShellSnapshot,
        existingBootFilterKey: existingBootScreen?.filterKey,
        existingBootRowCount: existingBootScreen?.rows.length ?? 0,
        activeFilterKey,
      })
    ) {
      return;
    }
    const snapshot = captureHomeFirstScreenSnapshot({
      filterKey: activeFilterKey,
      items: threadListV2Items,
      layout: threadListV2Layout,
      projectByKey,
      settlementEnvironmentIds,
    });
    const signature = homeFirstScreenSignature(snapshot);
    if (signature === lastPersistedSnapshotSigRef.current) return;
    lastPersistedSnapshotSigRef.current = signature;
    const isInitialCapture = (readBootSnapshotSync()?.homeFirstScreen?.rows.length ?? 0) === 0;
    updateBootSnapshot({ homeFirstScreen: snapshot });
    if (isInitialCapture && snapshot.rows.length > 0) {
      flushBootSnapshotSync();
    }
  }, [
    activeFilterKey,
    firstPaintReady,
    hasSearchQuery,
    projectByKey,
    props.catalogState.hasConnections,
    props.catalogState.hasLoadedShellSnapshot,
    props.catalogState.hasSyncingConnectedEnvironment,
    props.catalogState.isLoadingConnections,
    props.visible,
    settlementEnvironmentIds,
    shellCachesRead,
    threadListV2Items,
    threadListV2Layout,
    usingBootFirstScreen,
  ]);
  const selectedEnvironmentLabel =
    props.selectedEnvironmentId === null
      ? null
      : (props.savedConnectionsById[props.selectedEnvironmentId]?.environmentLabel ??
        "this environment");
  const emptyState = deriveHomeEmptyState(props.catalogState, props.projects.length, m);

  if (!hasAnyThreads) {
    return (
      <View className={containerClassName}>
        <ScreenContent surface={sidebarSurface ? "drawer" : "screen"}>
          <View
            className={cn(
              "flex-1 items-center justify-center px-8",
              Platform.OS !== "android" && contentBackground,
            )}
            style={{
              paddingBottom:
                Platform.OS === "ios" ? iosBottomClearance : Math.max(insets.bottom, 24),
              paddingTop: emptyTopInset,
              paddingLeft: 32 + (contentSideInsets?.left ?? 0),
              paddingRight: 32 + (contentSideInsets?.right ?? 0),
            }}
          >
            <View className="w-full max-w-[430px]">
              <EmptyState
                title={emptyState.title}
                detail={emptyState.detail}
                actionLabel={emptyState.showsAddEnvironment ? gt`Add environment` : undefined}
                onAction={emptyState.showsAddEnvironment ? props.onAddConnection : undefined}
                action={
                  Platform.OS === "android" && emptyState.showsAddEnvironment ? (
                    <FloatingActionButton
                      label={gt`Add environment`}
                      icon="plus"
                      variant="extended"
                      tone="primary"
                      onPress={props.onAddConnection}
                    />
                  ) : undefined
                }
                variant="plain"
              />
              {emptyState.loading ? (
                <View className="mt-4 items-center">
                  <AppActivityIndicator colorClassName="accent-icon-muted" />
                </View>
              ) : null}
            </View>
          </View>
        </ScreenContent>
      </View>
    );
  }

  const listHeader = Platform.OS === "ios" ? undefined : <HomeTopContentSpacer />;

  const v2ListHeader = (
    <>
      {listHeader}
      {Platform.OS === "ios" && workspace ? (
        <ThreadListFilters
          gutter={sidebarSurface ? 8 : 0}
          environments={props.environments}
          projects={projectFilterOptions}
          selectedEnvironmentId={props.selectedEnvironmentId}
          selectedProjectKey={props.selectedProjectKey}
          onEnvironmentChange={props.onEnvironmentChange}
          onProjectChange={props.onProjectChange}
        />
      ) : null}
    </>
  );

  const v2ListEmpty =
    hasSearchQuery && threadSearch.isPending ? (
      <EmptyState
        title={gt`Searching thread messages…`}
        detail={gt`Looking for "${{ query: props.searchQuery }}" in messages.`}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : hasSearchQuery && threadSearch.failed ? (
      <EmptyState
        title={gt`Search failed`}
        detail={gt`Couldn't search messages for "${{ query: props.searchQuery }}". Change the search to try again.`}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : hasSearchQuery ? (
      <EmptyState
        title={gt`No results`}
        detail={gt`No threads matching "${{ query: props.searchQuery }}".`}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : v2ScopedProjectGroup !== null ? (
      <EmptyState
        title={gt`No threads in ${{ name: v2ScopedProjectGroup.title }}`}
        detail={gt`Choose another project or create a new task.`}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : selectedEnvironmentLabel ? (
      <EmptyState
        title={gt`No threads in ${{ name: selectedEnvironmentLabel }}`}
        detail={gt`Choose another environment or create a new task.`}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : (
      <EmptyState
        title={gt`No threads yet`}
        detail={gt`Create a task to start a new coding session.`}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    );

  if (Platform.OS === "android" && threadListV2Items.length === 0) {
    return (
      <ScreenContent surface="screen">
        <View
          className="flex-1 items-center justify-center px-4"
          style={{ paddingBottom: insets.bottom }}
        >
          {v2ListEmpty}
        </View>
      </ScreenContent>
    );
  }

  const estimatedListWidth = Math.round(
    columnMetrics?.width ??
      (sidebarSurface ? Math.min(380, Math.round(windowWidth * 0.32)) : windowWidth),
  );
  const estimatedListHeight = Math.round(columnMetrics?.height ?? windowHeight);

  return (
    <View className={containerClassName}>
      <ScreenContent surface="screen">
        <View className={cn("flex-1", Platform.OS !== "android" && contentBackground)}>
          <ThreadPrDemandProvider visible={props.visible && firstPaintReady}>
            <HomeFirstPaintReadyContext value={firstPaintReady}>
              <SwipeableScrollGateProvider enabled={swipeEnabled} activation={swipeRowActivation}>
                <GestureDetector gesture={homeScrollGesture}>
                  <AnimatedLegendList
                    itemLayoutAnimation={
                      layoutAnimationsEnabled ? THREAD_LIST_ROW_LAYOUT : undefined
                    }
                    ref={listRef}
                    onLayout={shelfAnchor.sync}
                    onLoad={() => {
                      if (!rowsLoadedMarkedRef.current) {
                        rowsLoadedMarkedRef.current = true;
                        perfProbe?.mark("home-rows-loaded");
                      }
                      settleLaunchSplashHomeRows();
                      shelfAnchor.sync();
                      if (firstPaintReady) activateVisibleRows(homeListItems);
                    }}
                    onTouchStart={(event) => trackListTouches(event, true)}
                    onTouchEnd={(event) => trackListTouches(event, false)}
                    onTouchCancel={(event) => trackListTouches(event, false)}
                    renderScrollComponent={Platform.OS === "ios" ? renderHomeScrollView : undefined}
                    data={homeListItems}
                    renderItem={renderV2Item}
                    keyExtractor={v2KeyExtractor}
                    getItemType={(item) =>
                      item.type === "v2-thread" ? `v2-thread:${item.item.variant}` : item.type
                    }
                    itemsAreEqual={homeItemsAreEqual}
                    estimatedItemSize={ESTIMATED_THREAD_LIST_V2_ROW_HEIGHT}
                    {...(estimatedListWidth > 0 && estimatedListHeight > 0
                      ? {
                          estimatedListSize: {
                            width: estimatedListWidth,
                            height: estimatedListHeight,
                          },
                        }
                      : {})}
                    drawDistance={
                      firstPaintReady
                        ? THREAD_LIST_V2_DRAW_DISTANCE
                        : THREAD_LIST_V2_INITIAL_DRAW_DISTANCE
                    }
                    showImmediately
                    recycleItems
                    extraData={v2ExtraData}
                    ListHeaderComponent={v2ListHeader}
                    // Lifted above the rows so an iOS filter menu's dismissal morph is not covered.
                    ListHeaderComponentStyle={{ zIndex: 1 }}
                    ListFooterComponent={
                      settledShelfExpanded && threadListV2Layout.hiddenSettledCount > 0 ? (
                        <ThreadListV2ShowMoreRow
                          pane={sidebarSurface ? "sidebar" : "screen"}
                          hiddenCount={threadListV2Layout.hiddenSettledCount}
                          {...(olderSettledShelf.loading
                            ? { state: "loading" as const }
                            : olderSettledShelf.failed
                              ? { state: "failed" as const }
                              : {})}
                          onPress={() => showMoreOlderSettled(olderSettledShelf, showMoreSettled)}
                        />
                      ) : null
                    }
                    ListEmptyComponent={v2ListEmpty}
                    style={{ flex: 1 }}
                    automaticallyAdjustsScrollIndicatorInsets={Platform.OS === "ios"}
                    contentInsetAdjustmentBehavior="never"
                    contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
                    initialScrollOffset={
                      initialScrollOffset > 0 ? initialScrollOffset - contentTopInset : undefined
                    }
                    showsVerticalScrollIndicator={false}
                    keyboardDismissMode="on-drag"
                    keyboardShouldPersistTaps="handled"
                    {...scrollGateHandlers}
                    scrollEventThrottle={16}
                    contentContainerStyle={{
                      paddingLeft:
                        (contentSideInsets?.left ?? 0) +
                        (sidebarSurface ? 8 : 0) +
                        androidListGutter,
                      paddingRight:
                        (contentSideInsets?.right ?? 0) +
                        (sidebarSurface ? 8 : 0) +
                        androidListGutter,
                      paddingBottom: listPaddingBottom,
                    }}
                  />
                </GestureDetector>
              </SwipeableScrollGateProvider>
            </HomeFirstPaintReadyContext>
          </ThreadPrDemandProvider>
        </View>
      </ScreenContent>
    </View>
  );
}
