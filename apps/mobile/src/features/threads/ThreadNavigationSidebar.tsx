import { useGT, useLocale, useMessages, plural, part } from "gt-react-native";
import { useActiveNewTask } from "../../state/active-new-task";
import { ThreadUndoNotice } from "../home/ThreadUndoNotice";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import type { EnvironmentId } from "@t3tools/contracts";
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
import { LiveActivityVisibleContext } from "./live-activity-dots";
import { THREAD_LIST_ROW_LAYOUT } from "./threadListAnimations";
import { useAtomValue } from "@effect/atom-react";
import { use, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { GestureDetector, useNativeGesture } from "react-native-gesture-handler";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { FLOATING_TABS } from "../layout/workspace/floating-workspace-tabs";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useNavigation } from "@react-navigation/native";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { openSettings } from "../settings/settings-navigation";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import {
  chronologicalDrawerItems,
  drawerListOptions,
  drawerProjectItems,
  showDrawerProjectGroups,
  type DrawerDateBucket,
  type DrawerProjectItem,
} from "./drawer-project-items";
import { Menu } from "../../components/ui/Menu";
import type { DrawerOrganization } from "../../persistence/mobile-preferences";
import { useProjectPin } from "../projects/useProjectPin";
import { Button } from "../../components/ui/Button";
import { useBarInset } from "../../components/ui/useBarInset";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { useProjects } from "../../state/entities";
import {
  searchThreadShellsAtom,
  steadyNavigationThreadShellsAtom,
  useThreadListOnScreen,
} from "../../state/threads";
import { useThreadListV2ShelfPreferences } from "./use-thread-list-v2-shelf-preferences";
import { useThreadListNow } from "./use-thread-list-now";
import { usePendingThreadOrder } from "../../state/thread-order";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { threadRowPermissionsAtom } from "../../state/thread-row-permissions-atom";
import { DEFAULT_THREAD_ROW_PERMISSIONS } from "../../state/thread-row-permissions";
import {
  useLaunchingThreads,
  usePendingNewTasks,
  type PendingNewTask,
} from "../../state/use-pending-new-tasks";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { useWorkspaceState } from "../../state/workspace";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import {
  useThreadListProjectFolders,
  useThreadListV2,
  useThreadListV2SnoozePresets,
} from "./useThreadListV2";
import { useSidebarRowThreadKey } from "./useSidebarRowThreadKey";
import { useThreadJumpShortcuts } from "../keyboard/threadKeyboardShortcuts";
import { requestThreadMessageJump } from "./threadMessageJump";
import { useThreadListSearchMatches } from "./useThreadListSearchMatches";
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
  type HomeProjectScope,
} from "../home/homeThreadList";
import { SwipeableScrollGateProvider, useSwipeableScrollGate } from "../home/thread-swipe-actions";
import { usePendingTaskListActions } from "../home/usePendingTaskListActions";
import { useThreadListActions } from "../home/useThreadListActions";
import { useFabScroll } from "../home/FabScrollContext";
import { WorkspaceListHeader } from "../layout/workspace/WorkspaceListHeader";
import { WorkspaceSidebarColumn } from "../layout/workspace/WorkspaceSidebarColumn";
import { useThreadRowLayout } from "./thread-row-layout";
import {
  renderThreadListV2ProjectFolderRow,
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
import { useDrawerHistory } from "./use-drawer-history";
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
import { useThreadListScrollAnchor } from "./thread-list-scroll-anchor";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useThreadSearchHistory } from "../home/useThreadSearchHistory";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";

type OriginalSidebarListItem =
  | ThreadListV2ListItem
  | ThreadListV2ShelfSpacerItem
  | {
      readonly type: "v2-show-more";
      readonly key: string;
      readonly hiddenCount: number;
      readonly state?: "loading" | "failed";
    };

const EMPTY_ENVIRONMENT_IDS: ReadonlyArray<EnvironmentId> = [];

type SidebarListItem = OriginalSidebarListItem | DrawerProjectItem;

function isOriginalSidebarListItem(item: SidebarListItem): item is OriginalSidebarListItem {
  return !item.type.startsWith("drawer-");
}

interface ThreadNavigationSidebarProps {
  readonly width: number;
  readonly visible: boolean;
  readonly showProjectGroups?: boolean;
  readonly expandedProjects?: ReadonlySet<string>;
  readonly onToggleProject?: (key: string) => void;
  /** How the iPhone drawer lists conversations; defaults to inside their projects. */
  readonly organization?: DrawerOrganization;
  readonly phoneDrawer?: boolean;
  readonly onNewChatInProject?: (project: HomeProjectScope) => void;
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
  const hostVisible = use(LiveActivityVisibleContext);
  return (
    <ThreadPrDemandProvider visible={props.visible}>
      <LiveActivityVisibleContext value={hostVisible && props.visible}>
        <WorkspaceSidebarColumn width={props.width} compact={props.showProjectGroups}>
          <ThreadNavigationSidebarPane {...props} />
        </WorkspaceSidebarColumn>
      </LiveActivityVisibleContext>
    </ThreadPrDemandProvider>
  );
}

function ThreadNavigationSidebarPane(props: ThreadNavigationSidebarProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const locale = useLocale();
  const searchHistory = useThreadSearchHistory(props.onSearchQueryChange);
  const rowLayout = useThreadRowLayout();
  const messages = useMessages();
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const { themeVariables: materialTheme } = useAppearancePreferences();
  const drawerColor = materialTheme["--color-drawer"];

  const insets = useSafeAreaInsets();
  const barInset = useBarInset();
  const { fabSize } = useAndroidControlSizing();
  const workspace = useWorkspaceTabControls();
  const listRef = useRef<LegendListRef>(null);
  const projects = useProjects();
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const searching = props.searchQuery.trim().length > 0;
  // The workspace keeps a hidden sidebar mounted. Search results read live rows, so the held
  // list is off screen and catches up meanwhile.
  useThreadListOnScreen(tabActive && props.visible && !searching);
  const threads = useAtomValueWhileVisible(
    searching ? searchThreadShellsAtom : steadyNavigationThreadShellsAtom,
    tabActive,
  );
  const selectedThreadKey = useSidebarRowThreadKey(props.selectedThreadKey);
  const { environments: workspaceEnvironments, state: catalogState } = useWorkspaceState();
  const environmentLabelsById = useSavedEnvironmentLabels();
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);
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
  const {
    options: savedOptions,
    setSelectedEnvironmentId,
    setSelectedProjectKey,
  } = useHomeListOptions(availableEnvironmentIds);
  const isProjectDrawer = props.showProjectGroups === true;
  const options = useMemo(
    () => drawerListOptions(savedOptions, isProjectDrawer),
    [savedOptions, isProjectDrawer],
  );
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
  const projectScopes = useMemo(
    () =>
      buildHomeProjectScopes(
        {
          projects,
          environmentId: options.selectedEnvironmentId,
          projectGroupingMode: options.projectGroupingMode,
        },
        messages,
      ),
    [projects, options.selectedEnvironmentId, options.projectGroupingMode, messages],
  );
  const projectFilterOptions = pickableProjectGroups(
    sortHomeProjectScopes({
      scopes: projectScopes,
      threads,
      pendingTasks: [],
      projectSortOrder: "updated_at",
    }),
  ).map((scope) => ({
    key: scope.key,
    label: scope.title,
  }));
  const projectIconFallbacksByKey = useMemo(
    () => homeProjectIconFallbacksByKey(projectScopes),
    [projectScopes],
  );
  const projectTitleByProjectKey = useMemo(
    () =>
      new Map(
        projectScopes.flatMap((scope) =>
          scope.projectRefs.map(
            (projectRef) =>
              [
                scopedProjectKey(projectRef.environmentId, projectRef.projectId),
                scope.title,
              ] as const,
          ),
        ),
      ),
    [projectScopes],
  );
  const selectedProjectScope = resolveHomeProjectFilterScope(projectScopes, projects, options);
  // This map reaches LegendList's extraData, which re-renders every row whenever it changes
  // identity; the hook keeps it stable.
  const {
    search: threadSearch,
    searchMatches: threadSearchMatchByKey,
    projectTitleByKey: searchProjectTitleByKey,
    environmentLabelById: searchEnvironmentLabelById,
  } = useThreadListSearchMatches({
    threads,
    projects,
    environmentLabelsById,
    environmentIds: props.visible ? searchEnvironmentIds : EMPTY_ENVIRONMENT_IDS,
    projectRefs: selectedProjectScope?.projectRefs ?? null,
    query: props.visible ? props.searchQuery : "",
  });
  const selectedProjectKey = selectedProjectScope?.key ?? null;
  const projectByKey = useMemo(() => {
    const map = new Map<string, EnvironmentProject>();
    for (const project of projects) {
      map.set(scopedProjectKey(project.environmentId, project.id), project);
    }
    return map;
  }, [projects]);

  const [localExpandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const expandedProjects = props.expandedProjects ?? localExpandedProjects;
  const [showAllProjects, setShowAllProjects] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedDrawerSections, setCollapsedDrawerSections] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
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
    boringSidebarEnabled,
    collapsedProjectFolderKeys,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
    toggleProjectFolder,
  } = useThreadListV2ShelfPreferences();
  const {
    projectFolders,
    scopeByKey: folderScopeByKey,
    preferredProjectKey: preferredFolderProjectKey,
    toggleShowAll: toggleProjectFolderShowAll,
    resolveNewThreadProject,
  } = useThreadListProjectFolders({
    enabled: boringSidebarEnabled,
    projectScopes,
    threads: launchingThreads,
    filterScope: selectedProjectScope,
    collapsedKeys: collapsedProjectFolderKeys,
    selectedThreadKey,
  });
  const now = useThreadListNow(threads);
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
  const rowPermissionsByEnvironmentId = useAtomValue(threadRowPermissionsAtom);
  const { locale: snoozeMenuLocale, presetsByEnvironment: resolvedSnoozePresets } =
    useThreadListV2SnoozePresets(snoozePresetsByEnvironmentId, now);
  const resolveProviderInstance = useThreadRowProviderInstanceResolver(providersByEnvironmentId);
  const pendingOrder = usePendingThreadOrder();
  const browseDrawer = showDrawerProjectGroups(props.showProjectGroups === true, props.searchQuery);
  const organization = props.organization ?? "project";
  const showProjects = browseDrawer && organization === "project";
  const {
    layout: threadListV2Layout,
    items: threadListV2Items,
    contentOnlyThreadKeys,
    olderSettledShelf,
  } = useThreadListV2({
    threads: launchingThreads,
    pendingTasks,
    environmentId: options.selectedEnvironmentId,
    projectRefs: selectedProjectScope === null ? null : selectedProjectScope.projectRefs,
    searchQuery: props.searchQuery,
    searchMatches: threadSearchMatchByKey,
    projectTitleByKey: searchProjectTitleByKey,
    ...(searchEnvironmentLabelById === undefined
      ? {}
      : { environmentLabelById: searchEnvironmentLabelById }),
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    pinReorderEnvironmentIds,
    activeReorderEnvironmentIds,
    queuedThreadKeys,
    settledLimit: showProjects ? Number.POSITIVE_INFINITY : settledVisibleCount,
    now,
    pendingOrder,
    shelfPreferencesLoaded,
    workingShelfEnabled: !browseDrawer && workingShelfEnabled,
    workingShelfExpanded,
    projectFolders,
    snoozedShelfExpanded: showProjects || snoozedShelfExpanded,
    settledShelfExpanded: showProjects || (!browseDrawer && settledShelfExpanded),
    deferOlderSettled: props.showProjectGroups === true,
    selectedThreadKey,
  });
  const baseListItems: readonly Exclude<OriginalSidebarListItem, ThreadListV2ShelfSpacerItem>[] =
    !browseDrawer &&
    !props.showProjectGroups &&
    settledShelfExpanded &&
    threadListV2Layout.hiddenSettledCount > 0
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
  const listItems: readonly OriginalSidebarListItem[] = insertThreadListShelfSpacer(baseListItems);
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
  const { bindContainer, maintainVisibleContentPosition } = useThreadListScrollAnchor(
    listItems,
    tabActive &&
      props.visible &&
      !searching &&
      pendingOrder === null &&
      activeNewTask === null &&
      shelfPreferencesLoaded,
    options.selectedEnvironmentId,
    selectedProjectKey,
    () => listRef.current?.getState(),
  );
  // Halo's drawer adds project rows upstream's anchor doesn't know; a list holding them never anchors.
  const sidebarContentPosition = {
    ...maintainVisibleContentPosition,
    shouldRestorePosition: (
      item: SidebarListItem,
      index: number,
      data: ReadonlyArray<SidebarListItem>,
    ) =>
      data === listItems &&
      isOriginalSidebarListItem(item) &&
      maintainVisibleContentPosition.shouldRestorePosition(item, index, listItems),
  };

  const drawerScopes = showProjects
    ? sortHomeProjectScopes({
        scopes: projectScopes.filter((scope) => !scope.archived),
        threads,
        pendingTasks,
        projectSortOrder: "updated_at",
      })
    : [];
  const drawerScopeByKey = new Map(drawerScopes.map((scope) => [scope.key, scope]));
  const drawerHistory = useDrawerHistory({
    visible: props.visible && showProjects,
    scopes: drawerScopes,
    expandedProjects,
    settlementEnvironmentIds,
    threads: launchingThreads,
    items: threadListV2Items,
    catalog: olderSettledShelf.environments,
  });

  let drawerItems: readonly SidebarListItem[] = listItems;
  if (showProjects) {
    drawerItems = drawerProjectItems(
      drawerScopes,
      threadListV2Items,
      expandedProjects,
      showAllProjects,
      (item) =>
        item.type === "v2-thread" &&
        scopedThreadKey(item.item.thread.environmentId, item.item.thread.id) === selectedThreadKey,
      drawerHistory.history,
    );
  } else if (browseDrawer) {
    drawerItems = [
      ...chronologicalDrawerItems(
        threadListV2Items,
        new Date(now),
        organization === "priority",
        collapsedDrawerSections,
      ),
      ...threadListV2Items.filter(
        (item) =>
          item.type === "v2-snoozed-shelf" || (item.type === "v2-thread" && item.item.snoozed),
      ),
    ];
  }
  const { canPin, togglePin } = useProjectPin();
  const dateBucketLabel = (bucket: DrawerDateBucket) => {
    switch (bucket.kind) {
      case "today":
        return gt`Today`;
      case "yesterday":
        return gt`Yesterday`;
      case "week":
        return gt`Previous 7 days`;
      case "month":
        return gt`Previous 30 days`;
      case "older":
        return gt({ context: "date heading for older chats" })`Older`;
      case "calendar":
        return new Date(bucket.year, bucket.month).toLocaleDateString(locale, {
          month: "long",
          ...(bucket.year === new Date(now).getFullYear() ? {} : { year: "numeric" }),
        });
    }
  };

  const toggleProject = (key: string) => {
    if (expandedProjects.has(key)) drawerHistory.close(key);
    if (expandedProjects.has(key) && showAllProjects.has(key)) {
      setShowAllProjects((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
    if (props.onToggleProject) {
      props.onToggleProject(key);
      return;
    }
    setExpandedProjects((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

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
  const { onSelectThread, onOpenThreadPullRequests, onNewThreadInProject, searchQuery } = props;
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
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScroll: onFabScroll,
    onScrollBeginDrag: handleScrollBeginDrag,
  });
  // Recycle equality needs project/search data for titles and favicons; keep reorder support and the minute clock on items to limit updates.
  const phoneDrawer = props.phoneDrawer === true;
  const listExtraData = {
    snoozeMenuLocale,
    activeNewTask,
    expandedProjects,
    showAllProjects,
    collapsedDrawerSections,
    phoneDrawer,
    selectedThreadKey: selectedThreadKey ?? "",
    preferredFolderProjectKey,
    folderScopeByKey,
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
  const visibleShortcutItems = browseDrawer
    ? drawerItems.flatMap((item) =>
        item.type === "drawer-project-thread" || item.type === "drawer-chrono-thread"
          ? [item.item]
          : isThreadListV2ListItem(item)
            ? [item]
            : [],
      )
    : threadListV2Items;
  useThreadJumpShortcuts(visibleShortcutItems, handleSelectThread, props.onOpenPendingTask);
  const sidebarItemsAreEqual = (previous: SidebarListItem, item: SidebarListItem): boolean => {
    if (previous.type === "v2-shelf-spacer" && item.type === "v2-shelf-spacer") {
      return true;
    }
    if (isThreadListV2ListItem(previous) && isThreadListV2ListItem(item)) {
      return threadListV2ListItemsAreEqual(previous, item);
    }
    if (previous.type === "drawer-project" && item.type === "drawer-project") {
      return (
        previous.key === item.key &&
        previous.title === item.title &&
        previous.pinned === item.pinned &&
        previous.expanded === item.expanded &&
        previous.count === item.count
      );
    }
    if (
      (previous.type === "drawer-project-thread" && item.type === "drawer-project-thread") ||
      (previous.type === "drawer-chrono-thread" && item.type === "drawer-chrono-thread")
    ) {
      return previous.key === item.key && threadListV2ListItemsAreEqual(previous.item, item.item);
    }
    if (
      (previous.type === "drawer-section-label" && item.type === "drawer-section-label") ||
      (previous.type === "drawer-date-label" && item.type === "drawer-date-label") ||
      (previous.type === "drawer-project-empty" && item.type === "drawer-project-empty")
    )
      return previous.key === item.key;
    if (previous.type === "drawer-project-more" && item.type === "drawer-project-more") {
      return (
        previous.key === item.key &&
        previous.hiddenCount === item.hiddenCount &&
        previous.showingAll === item.showingAll
      );
    }
    if (previous.type === "drawer-history" && item.type === "drawer-history") {
      return (
        previous.key === item.key &&
        previous.count === item.count &&
        previous.expanded === item.expanded
      );
    }
    if (previous.type === "drawer-history-more" && item.type === "drawer-history-more") {
      return (
        previous.key === item.key &&
        previous.hiddenCount === item.hiddenCount &&
        previous.state === item.state
      );
    }
    if (previous.type === "v2-show-more" && item.type === "v2-show-more") {
      return previous.hiddenCount === item.hiddenCount && previous.state === item.state;
    }
    return false;
  };
  const sectionLabels = {
    pinned: gt`Pinned`,
    projects: gt`Projects`,
    standalone: gt`Standalone chats`,
    priority: gt`Priority`,
  };
  const renderCollapsibleDrawerHeading = (key: string, label: string, prominent: boolean) => {
    const expanded = !collapsedDrawerSections.has(key);
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded }}
        onPress={() =>
          setCollapsedDrawerSections((current) => {
            const next = new Set(current);
            if (!next.delete(key)) next.add(key);
            return next;
          })
        }
        className={cn(
          "min-h-11 flex-row items-center gap-2 px-3 active:opacity-60",
          prominent && "mt-2",
        )}
      >
        <Text className="font-t3-medium text-base text-drawer-foreground-muted">{label}</Text>
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.right"}
          size={11}
          tintColorClassName="accent-drawer-foreground-muted"
        />
      </Pressable>
    );
  };
  const renderListItem = (
    { item }: { readonly item: SidebarListItem },
    placement?: "project",
  ): ReactNode => {
    switch (item.type) {
      case "drawer-section-label":
        if (item.section === "priority") {
          return renderCollapsibleDrawerHeading(item.key, sectionLabels.priority, true);
        }
        return (
          <Text
            className={cn(
              "px-3 font-t3-medium text-drawer-foreground-muted",
              phoneDrawer ? "pb-1.5 pt-6 text-base" : "pb-1 pt-4 text-xs",
            )}
          >
            {sectionLabels[item.section]}
          </Text>
        );
      case "drawer-date-label":
        return renderCollapsibleDrawerHeading(item.key, dateBucketLabel(item.bucket), false);
      case "drawer-project": {
        const scope = drawerScopeByKey.get(item.projectKey);
        const pinAllowed = scope !== undefined && canPin(scope);
        return (
          <View
            testID={item.key}
            className={cn(phoneDrawer ? "min-h-[52px]" : "min-h-11", "flex-row items-center")}
          >
            <Menu
              style={{ flex: 1 }}
              shouldOpenOnLongPress
              title={item.title}
              actions={[
                ...(props.onNewChatInProject
                  ? [{ id: "new-chat", title: gt`New chat`, image: "square.and.pencil" }]
                  : []),
                ...(pinAllowed
                  ? [
                      {
                        id: "pin",
                        title: item.pinned ? gt`Unpin project` : gt`Pin project`,
                        image: item.pinned ? "pin.slash" : "pin",
                      },
                    ]
                  : []),
              ]}
              onPressAction={({ nativeEvent }) => {
                if (!scope) return;
                if (nativeEvent.event === "new-chat") props.onNewChatInProject?.(scope);
                if (nativeEvent.event === "pin") void togglePin(scope);
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: item.expanded }}
                accessibilityLabel={
                  item.pinned
                    ? gt`${{ project: item.title }}, pinned, ${plural(
                        { count: item.count },
                        {
                          "=0": "no chats",
                          one: part`${{ count: item.count }} chat`,
                          other: part`${{ count: item.count }} chats`,
                        },
                      )}`
                    : gt`${{ project: item.title }}, ${plural(
                        { count: item.count },
                        {
                          "=0": "no chats",
                          one: part`${{ count: item.count }} chat`,
                          other: part`${{ count: item.count }} chats`,
                        },
                      )}`
                }
                accessibilityHint={gt`Shows this project's chats. Touch and hold for more.`}
                onPress={() => toggleProject(item.projectKey)}
                className={cn(
                  phoneDrawer ? "min-h-[52px]" : "min-h-11",
                  "flex-row items-center pl-3 active:opacity-60",
                )}
              >
                <SymbolView
                  name={item.expanded ? "folder.fill" : "folder"}
                  size={phoneDrawer ? 20 : 15}
                  tintColorClassName="accent-drawer-foreground-muted"
                />
                <Text
                  className={cn("ml-3 flex-1", phoneDrawer ? "text-lg" : "text-sm")}
                  numberOfLines={1}
                >
                  {item.title}
                </Text>
                <View className="ml-2 flex-row items-center gap-1.5">
                  {item.pinned ? (
                    <SymbolView
                      name="pin"
                      size={phoneDrawer ? 14 : 11}
                      tintColorClassName="accent-drawer-foreground-muted"
                    />
                  ) : null}
                  {item.count > 0 ? (
                    <Text
                      className={cn(
                        "tabular-nums text-drawer-foreground-muted",
                        phoneDrawer ? "text-sm" : "text-xs",
                      )}
                    >
                      {item.count}
                    </Text>
                  ) : null}
                  <SymbolView
                    name={item.expanded ? "chevron.down" : "chevron.right"}
                    size={phoneDrawer ? 12 : 10}
                    tintColorClassName="accent-drawer-foreground-muted"
                  />
                </View>
              </Pressable>
            </Menu>
            {props.onNewChatInProject && scope ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`New chat in ${{ project: item.title }}`}
                onPress={() => props.onNewChatInProject?.(scope)}
                hitSlop={4}
                className={cn(
                  phoneDrawer ? "h-12 w-12" : "h-11 w-11",
                  "items-center justify-center active:opacity-60",
                )}
              >
                <SymbolView
                  name="square.and.pencil"
                  size={phoneDrawer ? 19 : 15}
                  tintColorClassName="accent-drawer-foreground-muted"
                />
              </Pressable>
            ) : null}
          </View>
        );
      }
      case "drawer-project-thread":
        return <View testID={item.key}>{renderListItem({ item: item.item }, "project")}</View>;
      case "drawer-project-empty":
        return (
          <View
            testID={item.key}
            className={cn(phoneDrawer ? "min-h-[44px]" : "min-h-10", "justify-center pl-10 pr-3")}
          >
            <Text
              className={cn(phoneDrawer ? "text-base" : "text-sm", "text-drawer-foreground-muted")}
            >
              {gt`No chats yet`}
            </Text>
          </View>
        );
      case "drawer-chrono-thread":
        return <View testID={item.key}>{renderListItem({ item: item.item })}</View>;
      case "drawer-history":
        return (
          <Pressable
            testID={item.key}
            accessibilityRole="button"
            accessibilityState={{ expanded: item.expanded }}
            accessibilityLabel={gt`History, ${{ count: item.count }}`}
            onPress={() => drawerHistory.toggle(item.projectKey)}
            className="min-h-11 flex-row items-center gap-2 pl-10 pr-3 active:opacity-60"
          >
            <SymbolView
              name={item.expanded ? "chevron.down" : "chevron.right"}
              size={12}
              tintColorClassName="accent-drawer-foreground-muted"
            />
            <Text className="flex-1 text-base text-drawer-foreground-muted">
              {gt({ context: "completed chat history section" })`History`}
            </Text>
            <Text className="text-sm tabular-nums text-drawer-foreground-muted">{item.count}</Text>
          </Pressable>
        );
      case "drawer-history-more":
        return (
          <View className="pl-7">
            <ThreadListV2ShowMoreRow
              pane="sidebar"
              phoneDrawer={phoneDrawer}
              hiddenCount={item.hiddenCount}
              {...(item.state === undefined ? {} : { state: item.state })}
              onPress={drawerHistory.showMore}
            />
          </View>
        );
      case "drawer-project-more":
        return (
          <Pressable
            testID={item.key}
            accessibilityRole="button"
            onPress={() =>
              setShowAllProjects((current) => {
                const next = new Set(current);
                if (next.has(item.projectKey)) next.delete(item.projectKey);
                else next.add(item.projectKey);
                return next;
              })
            }
            className={cn(
              phoneDrawer ? "min-h-[52px]" : "min-h-11",
              "justify-center pl-10 pr-3 active:opacity-60",
            )}
          >
            <Text
              className={cn(phoneDrawer ? "text-base" : "text-sm", "text-drawer-foreground-muted")}
            >
              {item.showingAll ? gt`Show less` : gt`Show ${{ count: item.hiddenCount }} more`}
            </Text>
          </Pressable>
        );
      case "v2-shelf-spacer":
        return <ThreadListV2ShelfSpacer store={shelfAnchor.store} />;
      case "v2-pending": {
        const pendingScopeKey = scopedProjectKey(
          item.pendingTask.environmentId,
          item.pendingTask.projectId,
        );
        const project = projectByKey.get(pendingScopeKey) ?? null;
        const showContext = browseDrawer && !showProjects;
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
            project={project}
            compactContext={
              showContext && !project?.isScratch
                ? (projectTitleByProjectKey.get(pendingScopeKey) ?? project?.title ?? null)
                : null
            }
            projectIconFallbacks={projectIconFallbacksByKey.get(pendingScopeKey)}
            environmentLabel={
              showContext || environmentLabelsById.size > 1
                ? (environmentLabelsById.get(item.pendingTask.environmentId) ?? null)
                : null
            }
            environmentMachine={machineByEnvironmentId.get(item.pendingTask.environmentId)}
            pane="sidebar"
            phoneDrawer={phoneDrawer}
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
        const compact = !browseDrawer ? undefined : placement === "project" ? "indented" : "flush";
        const project = projectByKey.get(scopeKey) ?? null;
        const rowPermissions =
          rowPermissionsByEnvironmentId.get(thread.environmentId) ?? DEFAULT_THREAD_ROW_PERMISSIONS;
        return (
          <ThreadListV2Row
            compact={compact}
            phoneDrawer={phoneDrawer}
            compactContext={
              compact === "flush" && !project?.isScratch
                ? (projectTitleByProjectKey.get(scopeKey) ?? project?.title ?? null)
                : null
            }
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
            project={project}
            projectIconFallbacks={projectIconFallbacksByKey.get(scopeKey)}
            providerInstance={resolveProviderInstance(thread)}
            providers={providersByEnvironmentId.get(thread.environmentId)}
            environmentLabel={
              compact === "flush" || environmentLabelsById.size > 1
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
            simultaneousSwipeGesture={sidebarScrollGesture}
          />
        );
      }
      case "v2-project-folder":
      case "v2-project-folder-more":
        return renderThreadListV2ProjectFolderRow({
          item,
          scopeByKey: folderScopeByKey,
          resolveNewThreadProject: (scope) =>
            resolveNewThreadProject(
              scope,
              (id) => rowPermissionsByEnvironmentId.get(id)?.canOperateThread ?? false,
            ),
          onNewThreadInProject,
          onToggle: toggleProjectFolder,
          onToggleShowAll: toggleProjectFolderShowAll,
          pane: "sidebar",
        });
      case "v2-working-shelf":
        return (
          <ThreadListV2WorkingShelfHeader
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            onToggle={toggleWorkingShelf}
            pane="sidebar"
            phoneDrawer={phoneDrawer}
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
            phoneDrawer={phoneDrawer}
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
            phoneDrawer={phoneDrawer}
          />
        );
      case "v2-show-more":
        return (
          <ThreadListV2ShowMoreRow
            pane="sidebar"
            phoneDrawer={phoneDrawer}
            hiddenCount={item.hiddenCount}
            {...(item.state === undefined ? {} : { state: item.state })}
            onPress={() => showMoreOlderSettled(olderSettledShelf, showMoreSettled)}
          />
        );
    }
  };
  const header = (
    <WorkspaceListHeader
      accessibilityLabel={gt`${{ appName: "Halo" }}, Threads`}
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
  const sidebarEmptyLoading =
    catalogState.isLoadingConnections ||
    (props.searchQuery.trim().length > 0 && threadSearch.isPending);
  const showClearSidebarSearch =
    !showAddEnvironment && props.searchQuery.trim().length > 0 && !threadSearch.isPending;
  const listEmpty = (
    <View>
      <View
        className={cn(
          "flex-row items-center gap-2 py-4",
          Platform.OS === "android" ? "justify-center px-4" : "px-2",
        )}
      >
        {sidebarEmptyLoading ? (
          <AppActivityIndicator size="small" colorClassName="accent-drawer-foreground-muted" />
        ) : null}
        <Text
          className={
            Platform.OS === "android"
              ? "text-center text-sm text-drawer-foreground-muted"
              : "text-sm text-drawer-foreground-muted"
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
      </View>
      {showAddEnvironment ? (
        <View className={Platform.OS === "android" ? "self-center" : "px-2"}>
          <Button
            tone="primary"
            size="compact"
            icon="plus"
            label={gt`Add environment`}
            onPress={() => openSettings(navigation, "SettingsEnvironmentNew")}
          />
        </View>
      ) : showClearSidebarSearch ? (
        <View className={Platform.OS === "android" ? "self-center" : "px-2"}>
          <Button
            tone="secondary"
            size="compact"
            label={gt`Clear search`}
            onPress={() => props.onSearchQueryChange("")}
          />
        </View>
      ) : null}
    </View>
  );

  if (Platform.OS === "ios") {
    return (
      <>
        {props.showProjectGroups ? null : header}
        <View ref={bindContainer} className="flex-1">
          <SwipeableScrollGateProvider enabled={swipeEnabled && !phoneDrawer}>
            <GestureDetector gesture={sidebarScrollGesture}>
              <AnimatedLegendList<SidebarListItem>
                ref={listRef}
                onLayout={shelfAnchor.sync}
                onLoad={shelfAnchor.sync}
                renderScrollComponent={NativeScrollView}
                itemLayoutAnimation={THREAD_LIST_ROW_LAYOUT}
                data={drawerItems}
                drawDistance={500}
                estimatedItemSize={64}
                maintainVisibleContentPosition={sidebarContentPosition}
                extraData={listExtraData}
                getItemType={(item) =>
                  item.type === "drawer-project-thread" || item.type === "drawer-chrono-thread"
                    ? `${item.type}:${item.item.type}`
                    : item.type === "v2-thread"
                      ? `v2-thread:${item.item.variant}`
                      : item.type
                }
                itemsAreEqual={sidebarItemsAreEqual}
                keyExtractor={(item) => item.key}
                renderItem={(info) => renderListItem(info)}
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
        ref={bindContainer}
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
          <SwipeableScrollGateProvider enabled={swipeEnabled && !phoneDrawer}>
            <GestureDetector gesture={sidebarScrollGesture}>
              {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- The Android sidebar has no native header to register with. */}
              <AnimatedLegendList
                ref={listRef}
                onLayout={shelfAnchor.sync}
                onLoad={shelfAnchor.sync}
                itemLayoutAnimation={THREAD_LIST_ROW_LAYOUT}
                data={listItems}
                drawDistance={500}
                estimatedItemSize={64}
                maintainVisibleContentPosition={maintainVisibleContentPosition}
                extraData={listExtraData}
                getItemType={(item) =>
                  item.type === "v2-thread" ? `v2-thread:${item.item.variant}` : item.type
                }
                itemsAreEqual={sidebarItemsAreEqual}
                keyExtractor={(item) => item.key}
                renderItem={(info) => renderListItem(info)}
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
