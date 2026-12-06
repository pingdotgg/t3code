import { useGT, useMessages } from "gt-react-native";
import { useActiveNewTask } from "../../state/active-new-task";
import { ThreadUndoNotice } from "../home/ThreadUndoNotice";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import {
  useAppearancePreferences,
  useAndroidFloatingTabs,
} from "../settings/appearance/AppearancePreferencesProvider";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import type { OpenThread } from "../home/HostPressurePill";
import type { LegendListRef } from "@legendapp/list/react-native";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import { THREAD_LIST_ROW_LAYOUT } from "./threadListAnimations";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { use, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Platform,
  StyleSheet,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { GestureDetector, useNativeGesture } from "react-native-gesture-handler";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { FLOATING_TABS } from "../layout/workspace/floating-workspace-tabs";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useBarInset } from "../../components/ui/useBarInset";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import {
  flushBootSnapshotSync,
  readBootSnapshotSync,
  updateBootSnapshot,
} from "../../persistence/boot-snapshot";
import { useProjects } from "../../state/entities";
import { shellCachesReadAtom } from "../../state/shell";
import {
  steadyLiveNavigationThreadShellsAtom,
  steadyNavigationThreadShellsAtom,
} from "../../state/threads";
import { useThreadListV2ShelfPreferences } from "./use-thread-list-v2-shelf-preferences";
import { useThreadListNow } from "./use-thread-list-now";
import { usePendingThreadOrder } from "../../state/thread-order";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { threadRowPermissionsAtom } from "../../state/thread-row-permissions-atom";
import {
  DEFAULT_THREAD_ROW_PERMISSIONS,
  type ThreadRowPermissions,
} from "../../state/thread-row-permissions";
import {
  useLaunchingThreads,
  usePendingNewTasks,
  type PendingNewTask,
} from "../../state/use-pending-new-tasks";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { useWorkspaceState } from "../../state/workspace";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import { useThreadListV2, useThreadListV2SnoozePresets } from "./useThreadListV2";
import { useSidebarRowThreadKey } from "./useSidebarRowThreadKey";
import { useThreadJumpShortcuts } from "../keyboard/threadKeyboardShortcuts";
import { requestThreadMessageJump } from "./threadMessageJump";
import { useThreadListSearchMatches } from "./useThreadListSearchMatches";
import { perfProbe } from "../development/perf-probe-hooks";
import {
  applyBootFirstScreenShelfCounts,
  bootFirstScreenForEnvironments,
  captureHomeFirstScreenSnapshot,
  homeFirstScreenFilterKey,
  homeFirstScreenSignature,
  mergeBootFirstScreenProjects,
  readHomeBootFirstScreenSync,
  shouldSkipHomeBootSnapshotCapture,
} from "../home/home-boot-snapshot";
import {
  HomeFirstPaintReadyContext,
  markHomeFirstPaintReady,
  useHomeFirstPaintReady,
} from "../home/home-first-paint-gate";
import {
  holdLaunchSplashForHomeRows,
  markLaunchSplashHomeBootSnapshotRowsRendered,
  settleLaunchSplashHomeRows,
  usePostSplashReady,
} from "../home/home-launch-splash";
import { useHomeListOptions } from "../home/home-list-options";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import {
  buildHomeListFilterMenuItems,
  homeListFilterEnvironments,
} from "../home/home-list-filter-menu";
import {
  buildHomeProjectScopes,
  homeProjectIconFallbacksByKey,
  resolveHomeProjectFilterScope,
  sortHomeProjectScopes,
} from "../home/homeThreadList";
import { createSwipeRowActivation } from "../home/swipe-row-activation";
import { SwipeableScrollGateProvider, useSwipeableScrollGate } from "../home/thread-swipe-actions";
import { usePendingTaskListActions } from "../home/usePendingTaskListActions";
import { useThreadListActions } from "../home/useThreadListActions";
import { useFabScroll } from "../home/FabScrollContext";
import { WorkspaceListHeader } from "../layout/workspace/WorkspaceListHeader";
import { WorkspaceSidebarColumn } from "../layout/workspace/WorkspaceSidebarColumn";
import { useThreadRowLayout } from "./thread-row-layout";
import {
  ThreadListV2PendingRow,
  ThreadListV2Row,
  ThreadListV2SettledShelfHeader,
  ThreadListV2ShowMoreRow,
  ThreadListV2SnoozedShelfHeader,
  ThreadListV2WorkingShelfHeader,
} from "./thread-list-v2-items";
import { useThreadRowProviderInstanceResolver } from "./thread-provider-instance";
import type { ThreadPrPresentation } from "../../state/thread-pr-presentation";
import { ThreadPrDemandProvider } from "../../state/thread-pr-demand";
import { showMoreOlderSettled } from "../../state/olderSettledShelf";
import {
  isThreadListV2ListItem,
  threadListV2ListItemsAreEqual,
  THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  type ThreadListV2ListItem,
} from "./threadListV2";
import {
  insertThreadListShelfSpacer,
  ThreadListV2ShelfSpacer,
  useThreadListShelfAnchor,
  type ThreadListV2ShelfSpacerItem,
} from "./thread-list-shelf-anchor";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useThreadSearchHistory } from "../home/useThreadSearchHistory";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";

const SIDEBAR_INITIAL_DRAW_DISTANCE = 120;
const SIDEBAR_DRAW_DISTANCE = 500;
const FIRST_PAINT_SAFETY_TIMEOUT_MS = 2_000;
const LAYOUT_ANIMATIONS_IDLE_SETTLE_MS = 150;
const EMPTY_ROW_PERMISSIONS_ATOM = Atom.make<ReadonlyMap<EnvironmentId, ThreadRowPermissions>>(
  new Map(),
);
const EMPTY_SNOOZE_PRESETS: ReadonlyMap<EnvironmentId, undefined> = new Map();
const EMPTY_SIDEBAR_LIST_ITEMS: ReadonlyArray<ThreadListV2ListItem> = [];

type SidebarListItem =
  | ThreadListV2ListItem
  | ThreadListV2ShelfSpacerItem
  | {
      readonly type: "v2-show-more";
      readonly key: string;
      readonly hiddenCount: number;
      readonly state?: "loading" | "failed";
    };

interface ThreadNavigationSidebarProps {
  readonly width: number;
  readonly visible: boolean;
  readonly selectedThreadKey: string | null;
  readonly onOpenSettings: () => void;
  readonly onOpenEnvironmentSettings: () => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onOpenPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  /** Opens a thread by id, such as one named in a warning whose shell is not loaded. */
  readonly onOpenThread: OpenThread;
  readonly onOpenThreadPullRequests: (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => void;
  readonly onRequestVisibility: () => void;
  readonly searchQuery: string;
}

export function ThreadNavigationSidebar(props: ThreadNavigationSidebarProps) {
  return (
    <WorkspaceSidebarColumn width={props.width}>
      <ThreadNavigationSidebarPane {...props} />
    </WorkspaceSidebarColumn>
  );
}

function ThreadNavigationSidebarPane(props: ThreadNavigationSidebarProps) {
  const gt = useGT();
  const searchHistory = useThreadSearchHistory(props.onSearchQueryChange);
  const rowLayout = useThreadRowLayout();
  const messages = useMessages();
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const { themeVariables: materialTheme } = useAppearancePreferences();
  const drawerColor = materialTheme["--color-drawer"];

  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const barInset = useBarInset();
  const { fabSize } = useAndroidControlSizing();
  const workspace = useWorkspaceTabControls();
  const projects = useProjects();
  const threads = useAtomValueWhileVisible(
    props.searchQuery.trim().length > 0
      ? steadyLiveNavigationThreadShellsAtom
      : steadyNavigationThreadShellsAtom,
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
  );
  const selectedThreadKey = useSidebarRowThreadKey(props.selectedThreadKey);
  const { environments: workspaceEnvironments, state: catalogState } = useWorkspaceState();
  const environmentLabelsById = useSavedEnvironmentLabels();
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);
  const listRef = useRef<LegendListRef>(null);
  const activationTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const rowsCommittedMarkedRef = useRef(false);
  const rowsLoadedMarkedRef = useRef(false);
  const lastPersistedSnapshotSigRef = useRef<string | null>(null);
  const sidebarScrollGesture = useNativeGesture();
  const {
    archiveThread,
    confirmDeleteThread,
    settleThread,
    snoozeThread,
    unsnoozeThread,
    unsettleThread,
    pinThread,
    unpinThread,
    setThreadAutoSettle,
    moveThread,
    renameThread,
    regenerateThreadTitle,
  } = useThreadListActions();
  const pendingTasks = usePendingNewTasks();
  const launchingThreads = useLaunchingThreads(threads);
  const activeNewTask = useActiveNewTask();
  const queuedThreadKeys = useQueuedThreadKeys();
  const selectDetail = useSelectWorkspaceDetail();
  const { confirmDeletePendingTask } = usePendingTaskListActions((params) =>
    selectDetail({ name: "Thread", params }),
  );
  const environments = homeListFilterEnvironments(workspaceEnvironments);
  const availableEnvironmentIds = new Set(
    environments.map((environment) => environment.environmentId),
  );
  const { options, requestedOptions, setSelectedEnvironmentId, setSelectedProjectKey } =
    useHomeListOptions(availableEnvironmentIds);
  const shellCachesRead = useAtomValue(shellCachesReadAtom);
  const firstPaintReady = useHomeFirstPaintReady();
  const postSplashReady = usePostSplashReady();
  const hasSearchQuery = props.searchQuery.trim().length > 0;
  const requestedFilterKey = homeFirstScreenFilterKey(
    requestedOptions.selectedEnvironmentId,
    requestedOptions.selectedProjectKey,
  );
  // Hydrate Frame-1 rows synchronously from the persisted boot snapshot while SQLite shell caches
  // are still loading so Android and sidebar launches show real top threads on Frame 1.
  const bootFirstScreen = bootFirstScreenForEnvironments(
    !shellCachesRead && launchingThreads.length === 0 && !hasSearchQuery
      ? readHomeBootFirstScreenSync(requestedFilterKey)
      : null,
    availableEnvironmentIds,
    catalogState.isLoadingConnections,
  );
  const usingBootFirstScreen = bootFirstScreen !== null;
  const effectiveThreads = bootFirstScreen ? bootFirstScreen.threads : launchingThreads;
  const effectiveProjects = bootFirstScreen
    ? mergeBootFirstScreenProjects(bootFirstScreen.projects, projects)
    : projects;
  const searchEnvironmentIds =
    options.selectedEnvironmentId === null
      ? workspaceEnvironments
          .filter((environment) => environment.connectionState === "connected")
          .map((environment) => environment.environmentId)
      : workspaceEnvironments.some(
            (environment) =>
              environment.environmentId === options.selectedEnvironmentId &&
              environment.connectionState === "connected",
          )
        ? [options.selectedEnvironmentId]
        : [];
  const projectScopes = buildHomeProjectScopes(
    {
      projects: effectiveProjects,
      environmentId: options.selectedEnvironmentId,
      projectGroupingMode: options.projectGroupingMode,
    },
    messages,
  );
  const projectFilterOptions = pickableProjectGroups(
    firstPaintReady
      ? sortHomeProjectScopes({
          scopes: projectScopes,
          threads: effectiveThreads,
          pendingTasks: [],
          projectSortOrder: "updated_at",
        })
      : projectScopes,
  ).map((scope) => ({
    key: scope.key,
    label: scope.title,
  }));
  const projectIconFallbacksByKey = homeProjectIconFallbacksByKey(projectScopes);
  const projectTitleByProjectKey = new Map(
    projectScopes.flatMap((scope) =>
      scope.projectRefs.map(
        (projectRef) =>
          [scopedProjectKey(projectRef.environmentId, projectRef.projectId), scope.title] as const,
      ),
    ),
  );
  const selectedProjectScope = resolveHomeProjectFilterScope(
    projectScopes,
    effectiveProjects,
    options,
  );
  // This map reaches LegendList's extraData, which re-renders every row whenever it changes
  // identity; the hook keeps it stable.
  const {
    search: threadSearch,
    searchMatches: threadSearchMatchByKey,
    projectTitleByKey: searchProjectTitleByKey,
    environmentLabelById: searchEnvironmentLabelById,
  } = useThreadListSearchMatches({
    threads: effectiveThreads,
    projects: effectiveProjects,
    environmentLabelsById,
    environmentIds: searchEnvironmentIds,
    projectRefs: selectedProjectScope?.projectRefs ?? null,
    query: props.searchQuery,
  });
  const selectedProjectKey = selectedProjectScope?.key ?? null;
  const projectByKey = new Map<string, EnvironmentProject>();
  for (const project of effectiveProjects) {
    projectByKey.set(scopedProjectKey(project.environmentId, project.id), project);
  }

  const [noticeClearance, setNoticeClearance] = useState(0);
  const [settledVisibleCount, setSettledVisibleCount] = useState(
    THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  );
  const settledResetKey = `${options.selectedEnvironmentId ?? "all"}:${selectedProjectKey ?? "all"}:${props.searchQuery.trim()}`;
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
  const now = useThreadListNow(effectiveThreads);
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
  } = useAtomValue(threadListEnvironmentsAtom);
  const rowPermissionsByEnvironmentId = useAtomValue(
    firstPaintReady ? threadRowPermissionsAtom : EMPTY_ROW_PERMISSIONS_ATOM,
  );
  const effectiveSettlementEnvironmentIds =
    bootFirstScreen && settlementEnvironmentIds.size === 0
      ? bootFirstScreen.settlementEnvironmentIds
      : settlementEnvironmentIds;
  // The boot snapshot saves one set for both: the environments whose config had loaded.
  const effectiveSnoozeEnvironmentIds =
    bootFirstScreen && snoozeEnvironmentIds.size === 0
      ? bootFirstScreen.settlementEnvironmentIds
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
    threads: effectiveThreads,
    pendingTasks,
    environmentId: options.selectedEnvironmentId,
    projectRefs: selectedProjectScope === null ? null : selectedProjectScope.projectRefs,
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
  const bootFirstScreenShelfCounts = bootFirstScreen?.shelfCounts;
  const threadListV2Items = bootFirstScreenShelfCounts
    ? applyBootFirstScreenShelfCounts(rawThreadListV2Items, bootFirstScreenShelfCounts, {
        workingShelfEnabled,
        workingShelfExpanded,
        snoozedShelfExpanded,
        settledShelfExpanded,
      })
    : rawThreadListV2Items;
  const baseListItems: readonly Exclude<SidebarListItem, ThreadListV2ShelfSpacerItem>[] =
    settledShelfExpanded && threadListV2Layout.hiddenSettledCount > 0
      ? [
          ...threadListV2Items,
          {
            type: "v2-show-more",
            key: "v2-show-more",
            hiddenCount: threadListV2Layout.hiddenSettledCount,
            ...(olderSettledShelf.loading
              ? { state: "loading" as const }
              : olderSettledShelf.failed
                ? { state: "failed" as const }
                : {}),
          },
        ]
      : threadListV2Items;
  const listItems: readonly SidebarListItem[] = insertThreadListShelfSpacer(baseListItems);
  const iosListPaddingBottom = Math.max(noticeClearance, Math.max(insets.bottom, 16) + 16);
  const androidListPaddingBottom = Math.max(
    // The list ends this inset above the bottom the notice measures from.
    noticeClearance - insets.bottom,
    floatingTabsEnabled
      ? (workspace?.bottomClearance ??
          insets.bottom + FLOATING_TABS.bottom + FLOATING_TABS.edge + fabSize) - insets.bottom
      : 16,
  );
  const shelfAnchor = useThreadListShelfAnchor({
    listRef,
    listMounted: Platform.OS === "ios" || listItems.length > 0,
    estimatedItemSize: 64,
    nativeTopInset: Platform.OS === "ios" ? barInset : 0,
    paddingBottom: Platform.OS === "ios" ? iosListPaddingBottom : androidListPaddingBottom,
    hasShelves: listItems !== baseListItems,
  });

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
  // Destructure callback props; capturing all props would invalidate these row-closing handlers on unrelated changes.
  const { onSelectThread, onOpenThreadPullRequests, searchQuery } = props;
  // A row listed for a message match opens the thread at that message, by
  // tap or by shortcut.
  const handleSelectThread = (thread: EnvironmentThreadShell) => {
    const key = threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id });
    const messageId = contentOnlyThreadKeys.has(key)
      ? threadSearchMatchByKey.get(key)?.messageId
      : undefined;
    if (messageId) {
      requestThreadMessageJump(scopedThreadKey(thread.environmentId, thread.id), messageId);
    }
    searchHistory.remember(searchQuery);
    onSelectThread(thread);
    openSwipeableRef.current?.close();
  };
  const handleOpenThreadPullRequests = (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => {
    onOpenThreadPullRequests(thread, pr);
    openSwipeableRef.current?.close();
  };
  const handleScrollBeginDrag = () => {
    openSwipeableRef.current?.close();
  };
  const onFabScroll = useFabScroll();
  const [swipeRowActivation] = useState(createSwipeRowActivation);
  const activateVisibleRows = useCallback(
    (rows: ReadonlyArray<SidebarListItem>) => {
      const state = listRef.current?.getState();
      if (state === undefined || !(state.end >= 0)) return;
      swipeRowActivation.activate(
        rows.slice(Math.max(0, state.start - 2), state.end + 3).map((row) => row.key),
      );
    },
    [swipeRowActivation],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears any pending scroll-settle swipe-row activation timer on unmount
  useEffect(
    () => () => {
      clearTimeout(activationTimerRef.current);
    },
    [],
  );
  const handleListScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    onFabScroll?.(event);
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

  const hasRowsToLayOut = props.visible && listItems.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the native launch splash until visible Home/sidebar rows finish initial layout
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- guarantees the post-first-paint gate opens even when the settled list is empty or onLoad does not fire
  useEffect(() => {
    if (firstPaintReady) return;
    if (!hasRowsToLayOut && shellCachesRead) {
      markHomeFirstPaintReady();
      return;
    }
    const timer = setTimeout(markHomeFirstPaintReady, FIRST_PAINT_SAFETY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [firstPaintReady, hasRowsToLayOut, shellCachesRead]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- activates visible swipe gestures once post-first-paint settles so Frame 1 mounts zero ReanimatedSwipeable GestureDetectors
  useEffect(() => {
    if (!firstPaintReady || listItems.length === 0) return;
    activateVisibleRows(listItems);
  }, [activateVisibleRows, firstPaintReady, listItems]);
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
  const activeFilterKey = homeFirstScreenFilterKey(
    options.selectedEnvironmentId,
    selectedProjectKey,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the top-20 Home/sidebar rows into the synchronous SQLite boot snapshot once first paint and shell caches settle
  useEffect(() => {
    if (!firstPaintReady || !shellCachesRead || usingBootFirstScreen || hasSearchQuery) return;
    const existingBootScreen = readBootSnapshotSync()?.homeFirstScreen;
    if (
      shouldSkipHomeBootSnapshotCapture({
        visible: props.visible,
        itemCount: threadListV2Items.length,
        isLoadingConnections: catalogState.isLoadingConnections,
        hasSyncingConnectedEnvironment: catalogState.hasSyncingConnectedEnvironment,
        hasConnections: catalogState.hasConnections,
        hasLoadedShellSnapshot: catalogState.hasLoadedShellSnapshot,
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
    catalogState.hasConnections,
    catalogState.hasLoadedShellSnapshot,
    catalogState.hasSyncingConnectedEnvironment,
    catalogState.isLoadingConnections,
    firstPaintReady,
    hasSearchQuery,
    lastPersistedSnapshotSigRef,
    projectByKey,
    props.visible,
    settlementEnvironmentIds,
    shellCachesRead,
    threadListV2Items,
    threadListV2Layout,
    usingBootFirstScreen,
  ]);

  // Recycle equality needs project/search data for titles and favicons; keep reorder support and the minute clock on items to limit updates.
  const listExtraData = {
    snoozeMenuLocale,
    activeNewTask,
    selectedThreadKey: selectedThreadKey ?? "",
    projectByKey,
    projectIconFallbacksByKey,
    projectTitleByProjectKey,
    environmentLabelsById,
    providersByEnvironmentId,
    machineByEnvironmentId,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    pinningEnvironmentIds,
    autoSettleOptOutEnvironmentIds,
    titleRegenerationEnvironmentIds,
    snoozePresetsByEnvironmentId,
    rowPermissionsByEnvironmentId,
    threadSearchMatchByKey,
    rowLayout,
  };
  useThreadJumpShortcuts(
    firstPaintReady ? threadListV2Items : EMPTY_SIDEBAR_LIST_ITEMS,
    handleSelectThread,
    props.onOpenPendingTask,
  );
  const sidebarItemsAreEqual = (previous: SidebarListItem, item: SidebarListItem): boolean => {
    if (previous.type === "v2-shelf-spacer" && item.type === "v2-shelf-spacer") {
      return true;
    }
    if (isThreadListV2ListItem(previous) && isThreadListV2ListItem(item)) {
      return threadListV2ListItemsAreEqual(previous, item);
    }
    if (previous.type === "v2-show-more" && item.type === "v2-show-more") {
      return previous.hiddenCount === item.hiddenCount && previous.state === item.state;
    }
    return false;
  };
  const renderListItem = ({ item }: { readonly item: SidebarListItem }) => {
    switch (item.type) {
      case "v2-shelf-spacer":
        return <ThreadListV2ShelfSpacer store={shelfAnchor.store} />;
      case "v2-pending": {
        const pendingScopeKey = scopedProjectKey(
          item.pendingTask.environmentId,
          item.pendingTask.projectId,
        );
        return (
          <ThreadListV2PendingRow
            pendingTask={item.pendingTask}
            selected={
              activeNewTask?.pendingKey === item.pendingTask.key ||
              (item.pendingTask.kind === "pending" &&
                scopedThreadKey(
                  item.pendingTask.environmentId,
                  item.pendingTask.message.threadId,
                ) === selectedThreadKey)
            }
            project={projectByKey.get(pendingScopeKey) ?? null}
            projectIconFallbacks={projectIconFallbacksByKey.get(pendingScopeKey)}
            environmentLabel={
              environmentLabelsById.size > 1
                ? (environmentLabelsById.get(item.pendingTask.environmentId) ?? null)
                : null
            }
            environmentMachine={machineByEnvironmentId.get(item.pendingTask.environmentId)}
            pane="sidebar"
            showPendingDivider={item.showPendingDivider}
            onSelectPendingTask={props.onOpenPendingTask}
            onDeletePendingTask={confirmDeletePendingTask}
            fullSwipeWidth={props.width - 20}
            onSwipeableClose={handleSwipeableClose}
            onSwipeableWillOpen={handleSwipeableWillOpen}
            simultaneousSwipeGesture={sidebarScrollGesture}
          />
        );
      }
      case "v2-thread": {
        const thread = item.item.thread;
        const scopeKey = scopedProjectKey(thread.environmentId, thread.projectId);
        const rowPermissions =
          rowPermissionsByEnvironmentId.get(thread.environmentId) ?? DEFAULT_THREAD_ROW_PERMISSIONS;
        return (
          <ThreadListV2Row
            rowLayout={rowLayout}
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
            project={projectByKey.get(scopeKey) ?? null}
            projectIconFallbacks={projectIconFallbacksByKey.get(scopeKey)}
            providerInstance={resolveProviderInstance(thread)}
            providers={providersByEnvironmentId.get(thread.environmentId)}
            environmentLabel={
              environmentLabelsById.size > 1
                ? (environmentLabelsById.get(thread.environmentId) ?? null)
                : null
            }
            environmentMachine={machineByEnvironmentId.get(thread.environmentId)}
            searchMatch={
              // Only rows listed for their messages show one and open at it.
              contentOnlyThreadKeys.has(
                threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
              )
                ? threadSearchMatchByKey.get(
                    threadSearchMatchKey({
                      environmentId: thread.environmentId,
                      threadId: thread.id,
                    }),
                  )
                : undefined
            }
            searchQuery={threadSearch.query}
            pane="sidebar"
            selected={
              !activeNewTask &&
              scopedThreadKey(thread.environmentId, thread.id) === selectedThreadKey
            }
            fullSwipeWidth={props.width - 20}
            onSelectThread={handleSelectThread}
            onOpenThreadPullRequests={handleOpenThreadPullRequests}
            onDeleteThread={confirmDeleteThread}
            onArchiveThread={archiveThread}
            onRenameThread={renameThread}
            onRegenerateThreadTitle={regenerateThreadTitle}
            titleRegenerationSupported={titleRegenerationEnvironmentIds.has(thread.environmentId)}
            canOperateThread={rowPermissions.canOperateThread}
            triageOnly={rowPermissions.triageOnly}
            canShareWithGuest={rowPermissions.canShareWithGuest}
            canMoveThreads={rowPermissions.canMoveThreads}
            settlementSupported={settlementEnvironmentIds.has(thread.environmentId)}
            onSettleThread={settleThread}
            snoozeSupported={snoozeEnvironmentIds.has(thread.environmentId)}
            snoozePresets={snoozePresetsByEnvironmentId.get(thread.environmentId)}
            pinningSupported={pinningEnvironmentIds.has(thread.environmentId)}
            autoSettleOptOutSupported={autoSettleOptOutEnvironmentIds.has(thread.environmentId)}
            reorderSupported={item.reorderSupported}
            canMoveUp={item.canMoveUp}
            canMoveDown={item.canMoveDown}
            onSnoozeThread={snoozeThread}
            onUnsnoozeThread={unsnoozeThread}
            onUnsettleThread={unsettleThread}
            onPinThread={pinThread}
            onUnpinThread={unpinThread}
            onSetThreadAutoSettle={setThreadAutoSettle}
            onMoveThread={moveThread}
            onSwipeableClose={handleSwipeableClose}
            onSwipeableWillOpen={handleSwipeableWillOpen}
            activationKey={item.key}
            simultaneousSwipeGesture={sidebarScrollGesture}
          />
        );
      }
      case "v2-working-shelf":
        return (
          <ThreadListV2WorkingShelfHeader
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            onToggle={toggleWorkingShelf}
            pane="sidebar"
          />
        );
      case "v2-snoozed-shelf":
        return (
          <ThreadListV2SnoozedShelfHeader
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            onToggle={toggleSnoozedShelf}
            pane="sidebar"
          />
        );
      case "v2-settled-shelf":
        return (
          <ThreadListV2SettledShelfHeader
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            onToggle={toggleSettledShelf}
            pane="sidebar"
          />
        );
      case "v2-show-more":
        return (
          <ThreadListV2ShowMoreRow
            pane="sidebar"
            hiddenCount={item.hiddenCount}
            {...(item.state === undefined ? {} : { state: item.state })}
            onPress={() => showMoreOlderSettled(olderSettledShelf, showMoreSettled)}
          />
        );
    }
  };
  const header = (
    <WorkspaceListHeader
      accessibilityLabel={gt`${{ appName: "T3 Code" }}, Threads`}
      onOpenEnvironments={props.onOpenEnvironmentSettings}
      onOpenSettings={props.onOpenSettings}
      search={{
        value: props.searchQuery,
        onChangeText: props.onSearchQueryChange,
        placeholder: gt({ context: "search field placeholder" })`Search`,
        accessibilityLabel: gt`Search threads`,
      }}
      filter={{
        customized: options.selectedEnvironmentId !== null || selectedProjectKey !== null,
        items: buildHomeListFilterMenuItems(
          {
            environments,
            projects: projectFilterOptions,
            selectedEnvironmentId: options.selectedEnvironmentId,
            selectedProjectKey,
            onEnvironmentChange: setSelectedEnvironmentId,
            onProjectChange: setSelectedProjectKey,
          },
          messages,
        ),
      }}
      sidebar={{
        width: props.width,
        visible: props.visible,
        onRequestVisibility: props.onRequestVisibility,
      }}
    />
  );
  const showAddEnvironment =
    !catalogState.isLoadingConnections &&
    !catalogState.hasReadyEnvironment &&
    !catalogState.hasConnectingEnvironment;
  const listEmpty = (
    <View>
      <Text
        className={
          Platform.OS === "android"
            ? "px-4 py-4 text-center text-sm text-drawer-foreground-muted"
            : "px-2 py-4 text-sm text-drawer-foreground-muted"
        }
      >
        {catalogState.isLoadingConnections
          ? gt`Loading threads…`
          : showAddEnvironment
            ? gt`No environments connected`
            : props.searchQuery.trim().length > 0
              ? threadSearch.isPending
                ? gt`Searching thread messages…`
                : threadSearch.failed
                  ? gt`Couldn't search thread messages`
                  : gt`No matching threads`
              : selectedProjectScope !== null
                ? gt`No threads in ${{ project: selectedProjectScope.title }}`
                : gt`No threads yet`}
      </Text>
      {showAddEnvironment ? (
        <View className={Platform.OS === "android" ? "self-center" : "px-2"}>
          <Button
            tone="primary"
            size="compact"
            icon="plus"
            label={gt`Add environment`}
            onPress={props.onOpenEnvironmentSettings}
          />
        </View>
      ) : null}
    </View>
  );

  const visibleListItems = listItems;
  const estimatedListWidth = Math.round(props.width > 0 ? props.width : windowWidth);
  const estimatedListHeight = Math.round(windowHeight);
  const handleListLoad = () => {
    if (!rowsLoadedMarkedRef.current) {
      rowsLoadedMarkedRef.current = true;
      perfProbe?.mark("home-rows-loaded");
    }
    settleLaunchSplashHomeRows();
    shelfAnchor.sync();
    if (firstPaintReady) activateVisibleRows(listItems);
  };

  if (Platform.OS === "ios") {
    return (
      <>
        {header}
        <View className="flex-1">
          <ThreadPrDemandProvider visible={props.visible && firstPaintReady}>
            <HomeFirstPaintReadyContext value={firstPaintReady}>
              <SwipeableScrollGateProvider enabled={swipeEnabled} activation={swipeRowActivation}>
                <GestureDetector gesture={sidebarScrollGesture}>
                  <AnimatedLegendList
                    ref={listRef}
                    onLayout={shelfAnchor.sync}
                    renderScrollComponent={NativeScrollView}
                    itemLayoutAnimation={
                      layoutAnimationsEnabled ? THREAD_LIST_ROW_LAYOUT : undefined
                    }
                    onLoad={handleListLoad}
                    onTouchStart={(event) => trackListTouches(event, true)}
                    onTouchEnd={(event) => trackListTouches(event, false)}
                    onTouchCancel={(event) => trackListTouches(event, false)}
                    data={visibleListItems}
                    drawDistance={
                      firstPaintReady ? SIDEBAR_DRAW_DISTANCE : SIDEBAR_INITIAL_DRAW_DISTANCE
                    }
                    showImmediately
                    estimatedItemSize={64}
                    {...(estimatedListWidth > 0 && estimatedListHeight > 0
                      ? {
                          estimatedListSize: {
                            width: estimatedListWidth,
                            height: estimatedListHeight,
                          },
                        }
                      : {})}
                    extraData={listExtraData}
                    getItemType={(item) =>
                      item.type === "v2-thread" ? `v2-thread:${item.item.variant}` : item.type
                    }
                    itemsAreEqual={sidebarItemsAreEqual}
                    keyExtractor={(item) => item.key}
                    renderItem={renderListItem}
                    automaticallyAdjustsScrollIndicatorInsets
                    // The column lays the list under its bar, glass or solid; UIKit insets it past both.
                    contentInsetAdjustmentBehavior="automatic"
                    contentContainerStyle={[
                      styles.threadListContent,
                      {
                        paddingBottom: iosListPaddingBottom,
                        paddingTop: 6,
                      },
                    ]}
                    keyboardDismissMode="on-drag"
                    keyboardShouldPersistTaps="handled"
                    {...scrollGateHandlers}
                    recycleItems
                    scrollEventThrottle={16}
                    showsVerticalScrollIndicator={false}
                    style={styles.threadList}
                    ListEmptyComponent={listEmpty}
                  />
                </GestureDetector>
              </SwipeableScrollGateProvider>
            </HomeFirstPaintReadyContext>
          </ThreadPrDemandProvider>
          <ThreadUndoNotice
            visible={props.visible}
            onOpenThread={props.onOpenThread}
            onClearanceChange={setNoticeClearance}
          />
        </View>
      </>
    );
  }

  // Android: the bar floats below the list.
  return (
    <View testID="thread-navigation-sidebar" className="flex-1 bg-header">
      <View
        className="flex-1"
        style={{
          marginHorizontal: 4,
          paddingBottom: insets.bottom,
          backgroundColor: drawerColor,
          borderTopLeftRadius: 28,
          borderTopRightRadius: 28,
          overflow: "hidden",
        }}
      >
        {listItems.length === 0 ? (
          <View className="flex-1 items-center justify-center">{listEmpty}</View>
        ) : (
          <ThreadPrDemandProvider visible={props.visible && firstPaintReady}>
            <HomeFirstPaintReadyContext value={firstPaintReady}>
              <SwipeableScrollGateProvider enabled={swipeEnabled} activation={swipeRowActivation}>
                <GestureDetector gesture={sidebarScrollGesture}>
                  {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- The Android sidebar has no native header to register with. */}
                  <AnimatedLegendList
                    ref={listRef}
                    onLayout={shelfAnchor.sync}
                    itemLayoutAnimation={
                      layoutAnimationsEnabled ? THREAD_LIST_ROW_LAYOUT : undefined
                    }
                    onLoad={handleListLoad}
                    onTouchStart={(event) => trackListTouches(event, true)}
                    onTouchEnd={(event) => trackListTouches(event, false)}
                    onTouchCancel={(event) => trackListTouches(event, false)}
                    data={visibleListItems}
                    drawDistance={
                      firstPaintReady ? SIDEBAR_DRAW_DISTANCE : SIDEBAR_INITIAL_DRAW_DISTANCE
                    }
                    showImmediately
                    estimatedItemSize={64}
                    {...(estimatedListWidth > 0 && estimatedListHeight > 0
                      ? {
                          estimatedListSize: {
                            width: estimatedListWidth,
                            height: estimatedListHeight,
                          },
                        }
                      : {})}
                    extraData={listExtraData}
                    getItemType={(item) =>
                      item.type === "v2-thread" ? `v2-thread:${item.item.variant}` : item.type
                    }
                    itemsAreEqual={sidebarItemsAreEqual}
                    keyExtractor={(item) => item.key}
                    renderItem={renderListItem}
                    contentContainerStyle={{
                      paddingBottom: androidListPaddingBottom,
                      paddingTop: 6,
                    }}
                    keyboardDismissMode="on-drag"
                    keyboardShouldPersistTaps="handled"
                    {...scrollGateHandlers}
                    recycleItems
                    scrollEventThrottle={16}
                    showsVerticalScrollIndicator={false}
                    style={styles.threadList}
                    ListEmptyComponent={listEmpty}
                  />
                </GestureDetector>
              </SwipeableScrollGateProvider>
            </HomeFirstPaintReadyContext>
          </ThreadPrDemandProvider>
        )}
      </View>
      {header}
      <ThreadUndoNotice
        visible={props.visible}
        onOpenThread={props.onOpenThread}
        onClearanceChange={setNoticeClearance}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  threadList: {
    flex: 1,
  },
  threadListContent: {
    paddingHorizontal: 8,
  },
});
